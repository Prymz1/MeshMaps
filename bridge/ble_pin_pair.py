import asyncio
import atexit
import ctypes
import os
import re
import subprocess
import sys
import threading
import time

PAIR_ENGINE_VERSION = "v12-exclusive"
_RE_MAC = re.compile(r"^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$")

_state_lock = threading.RLock()
_auth_failed_addrs = set()
_recently_paired = {}
_bluez_paired_cache = {}
_active_session = None
_live_deferral_sessions = {}
_pairing_guard_until = 0.0

_pair_loop = None
_pair_loop_ready = threading.Event()
_pair_ceremony_lock = None


def _norm_mac(addr: str) -> str:
    return str(addr or "").strip().upper()


def _is_mac(addr: str) -> bool:
    return bool(_RE_MAC.match(_norm_mac(addr)))


def _mac_to_u64(addr: str) -> int:
    return int(_norm_mac(addr).replace(":", ""), 16)


def _get_raw_scanner():
    main_mod = sys.modules.get("__main__")
    orig = getattr(main_mod, "_OrigBleakScanner", None) if main_mod else None
    if orig is not None:
        return orig
    from bleak import BleakScanner
    return BleakScanner


def _ensure_pair_loop():
    global _pair_loop
    if _pair_loop is not None and _pair_loop_ready.is_set():
        return _pair_loop

    with _state_lock:
        if _pair_loop is not None and _pair_loop_ready.is_set():
            return _pair_loop

        def _runner():
            global _pair_loop
            try:
                ctypes.windll.ole32.CoInitializeEx(None, 0)
            except Exception:
                pass
            lp = asyncio.new_event_loop()
            asyncio.set_event_loop(lp)
            _pair_loop = lp
            _pair_loop_ready.set()
            lp.run_forever()

        t = threading.Thread(target=_runner, name="MeshMaps-BLE-PairLoop", daemon=True)
        t.start()

    _pair_loop_ready.wait(timeout=5.0)
    return _pair_loop


def _load_winrt_ble():
    for pkg in ("winrt.windows", "winsdk.windows", "bleak_winrt.windows"):
        try:
            wf = __import__(f"{pkg}.foundation", fromlist=["Deferral"])
            wbt = __import__(f"{pkg}.devices.bluetooth", fromlist=["BluetoothLEDevice"])
            wde = __import__(
                f"{pkg}.devices.enumeration",
                fromlist=[
                    "DeviceInformation",
                    "DevicePairingKinds",
                    "DevicePairingProtectionLevel",
                    "DevicePairingResultStatus",
                ],
            )
            return wf, wbt, wde
        except Exception:
            continue
    return None, None, None


def _enum_val(enum_cls, *names):
    for n in names:
        v = getattr(enum_cls, n, None)
        if v is not None:
            return v
    return None


def _reset_windows_bt_radio() -> bool:
    if os.name != "nt":
        return False
    ps_script = (
        "Add-Type -AssemblyName System.Runtime.WindowsRuntime; "
        "$m = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]; "
        "function Aw($o, $t) { $k = $m.MakeGenericMethod($t).Invoke($null, @($o)); $k.Wait(8000) | Out-Null; return $k.Result }; "
        "[Windows.Devices.Radios.Radio, Windows.System.Devices, ContentType = WindowsRuntime] | Out-Null; "
        "[Windows.Devices.Radios.RadioAccessStatus, Windows.System.Devices, ContentType = WindowsRuntime] | Out-Null; "
        "[Windows.Devices.Radios.RadioState, Windows.System.Devices, ContentType = WindowsRuntime] | Out-Null; "
        "Aw ([Windows.Devices.Radios.Radio]::RequestAccessAsync()) ([Windows.Devices.Radios.RadioAccessStatus]) | Out-Null; "
        "$rs = Aw ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]]); "
        "$bt = @($rs | Where-Object { $_.Kind.ToString() -eq 'Bluetooth' }); "
        "foreach ($r in $bt) { Aw ($r.SetStateAsync([Windows.Devices.Radios.RadioState]::Off)) ([Windows.Devices.Radios.RadioAccessStatus]) | Out-Null }; "
        "Start-Sleep -Milliseconds 2200; "
        "foreach ($r in $bt) { Aw ($r.SetStateAsync([Windows.Devices.Radios.RadioState]::On)) ([Windows.Devices.Radios.RadioAccessStatus]) | Out-Null }; "
        "Write-Output 'CYCLED'"
    )
    try:
        r = subprocess.run(["powershell", "-NoProfile", "-Command", ps_script], capture_output=True, text=True, timeout=15)
        return "CYCLED" in (r.stdout or "")
    except Exception:
        return False


def mark_auth_failed(address: str):
    mac = _norm_mac(address)
    if _is_mac(mac):
        with _state_lock:
            _auth_failed_addrs.add(mac)
            _recently_paired.pop(mac, None)
            _bluez_paired_cache.pop(mac, None)


def clear_auth_failed(address: str):
    mac = _norm_mac(address)
    with _state_lock:
        _auth_failed_addrs.discard(mac)
        _bluez_paired_cache.pop(mac, None)


def is_pairing_active() -> bool:
    with _state_lock:
        if time.time() < _pairing_guard_until:
            if _active_session and _active_session.get("state") in ("starting", "awaiting_pin", "submitting"):
                return True
        return False


def is_pairing_active_for_other(address: str) -> bool:
    mac = _norm_mac(address)
    with _state_lock:
        if not _active_session:
            return False
        if _active_session.get("state") in ("starting", "awaiting_pin", "submitting", "paired"):
            if time.time() < _pairing_guard_until and _active_session.get("address") != mac:
                return True
    return False


async def _open_winrt_ble_device(mac: str, scan_if_needed: bool = True):
    _, wbt, wde = _load_winrt_ble()
    if wbt is None:
        return None, None

    BluetoothLEDevice = wbt.BluetoothLEDevice
    BluetoothAddressType = getattr(wbt, "BluetoothAddressType", None)
    DeviceInformation = wde.DeviceInformation
    mac_int = _mac_to_u64(mac)
    first_byte = int(mac.split(":")[0], 16)
    is_random_static = (first_byte & 0xC0) == 0xC0

    async def _try_open():
        dev = await BluetoothLEDevice.from_bluetooth_address_async(mac_int)
        if dev is None and BluetoothAddressType is not None and hasattr(BluetoothLEDevice, "from_bluetooth_address_with_bluetooth_address_type_async"):
            addr_type = _enum_val(BluetoothAddressType, "RANDOM", "Random") if is_random_static else _enum_val(BluetoothAddressType, "PUBLIC", "Public")
            if addr_type is not None:
                dev = await BluetoothLEDevice.from_bluetooth_address_with_bluetooth_address_type_async(mac_int, addr_type)
        if dev is None:
            return None, None
        dinfo = getattr(dev, "device_information", None)
        if dinfo is None or getattr(dinfo, "pairing", None) is None:
            dinfo = await DeviceInformation.create_from_id_async(dev.device_id)
        return dev, dinfo

    dev, dinfo = await _try_open()
    if dev is None and scan_if_needed:
        try:
            await _get_raw_scanner().find_device_by_address(mac, timeout=7.5)
        except Exception:
            pass
        dev, dinfo = await _try_open()

    return dev, dinfo


async def _query_is_paired_async(mac: str) -> bool:
    dev = None
    try:
        dev, dinfo = await _open_winrt_ble_device(mac, scan_if_needed=False)
        if dev is None or dinfo is None:
            return False
        return bool(dinfo.pairing.is_paired)
    except Exception:
        return False
    finally:
        if dev is not None:
            try:
                dev.close()
            except Exception:
                pass


def _has_bluez_dbus() -> bool:
    if not sys.platform.startswith("linux"):
        return False
    if not (os.path.exists("/var/run/dbus/system_bus_socket") or os.path.exists("/run/dbus/system_bus_socket")):
        return False
    try:
        import dbus_fast  # noqa: F401
        return True
    except Exception:
        return False


def _unwrap_dbus_props(props: dict) -> dict:
    out = {}
    for k, v in (props or {}).items():
        out[k] = v.value if hasattr(v, "value") else v
    return out


def _find_bluez_device_in_managed(managed: dict, mac: str, preferred_adapter: str = ""):
    mac_up = _norm_mac(mac)
    pref_prefix = f"/org/bluez/{preferred_adapter}/" if preferred_adapter else ""
    fallback = (None, None)
    for path, ifaces in (managed or {}).items():
        d_raw = ifaces.get("org.bluez.Device1") if isinstance(ifaces, dict) else None
        if not d_raw:
            continue
        props = _unwrap_dbus_props(d_raw)
        if str(props.get("Address") or "").strip().upper() == mac_up:
            if pref_prefix and str(path).startswith(pref_prefix):
                return path, props
            if fallback[0] is None:
                fallback = (path, props)
    return fallback


def _find_bluez_adapter_path(managed: dict, preferred_adapter: str = "") -> str:
    target = f"/org/bluez/{preferred_adapter}" if preferred_adapter else ""
    if target and isinstance((managed or {}).get(target), dict) and "org.bluez.Adapter1" in managed[target]:
        return target
    for path, ifaces in sorted((managed or {}).items()):
        if isinstance(ifaces, dict) and "org.bluez.Adapter1" in ifaces:
            return path
    return ""


async def _query_is_paired_bluez_async(mac: str) -> bool:
    from dbus_fast import BusType
    from dbus_fast.aio import MessageBus

    bus = None
    try:
        bus = await MessageBus(bus_type=BusType.SYSTEM).connect()
        intro = await bus.introspect("org.bluez", "/")
        obj = bus.get_proxy_object("org.bluez", "/", intro)
        om = obj.get_interface("org.freedesktop.DBus.ObjectManager")
        managed = await om.call_get_managed_objects()
        adapter_name = os.environ.get("MESHMAPS_BLE_ADAPTER", "").strip()
        _, props = _find_bluez_device_in_managed(managed, mac, adapter_name)
        return bool(props and props.get("Paired"))
    except Exception:
        return False
    finally:
        if bus is not None:
            try:
                bus.disconnect()
            except Exception:
                pass


def is_device_paired_windows(address: str) -> bool:
    mac = _norm_mac(address)
    if not _is_mac(mac):
        return True
    now_t = time.time()
    with _state_lock:
        if mac in _auth_failed_addrs:
            return False
        if mac in _recently_paired and (now_t - _recently_paired[mac]) < 300.0:
            return True
    _, wbt, _ = _load_winrt_ble()
    if wbt is None:
        if not _has_bluez_dbus():
            return True
        with _state_lock:
            cached_bz = _bluez_paired_cache.get(mac)
            if cached_bz is not None and (now_t - cached_bz[1]) < 2.5:
                return bool(cached_bz[0])
        lp = _ensure_pair_loop()
        try:
            fut = asyncio.run_coroutine_threadsafe(_query_is_paired_bluez_async(mac), lp)
            res = bool(fut.result(timeout=4.0))
            with _state_lock:
                _bluez_paired_cache[mac] = (res, time.time())
            return res
        except Exception:
            return False
    lp = _ensure_pair_loop()
    try:
        fut = asyncio.run_coroutine_threadsafe(_query_is_paired_async(mac), lp)
        return bool(fut.result(timeout=3.5))
    except Exception:
        return False


def needs_pin_before_connect(address: str) -> bool:
    mac = _norm_mac(address)
    if not _is_mac(mac):
        return False
    with _state_lock:
        if mac in _auth_failed_addrs:
            return True
    return not is_device_paired_windows(mac)


def check_paired_map(addresses) -> dict:
    paired_dict = {}
    auth_failed_list = []
    for raw in (addresses or []):
        mac = _norm_mac(raw)
        if not _is_mac(mac):
            continue
        is_p = is_device_paired_windows(mac)
        paired_dict[mac] = is_p
        with _state_lock:
            if mac in _auth_failed_addrs:
                auth_failed_list.append(mac)
    out = {"ok": True, "pair_engine": PAIR_ENGINE_VERSION, "paired": paired_dict, "auth_failed": auth_failed_list}
    for k, v in paired_dict.items():
        out[k] = v
    return out


def _serialize_session(sess: dict) -> dict:
    if not sess:
        return {"ok": True, "pair_engine": PAIR_ENGINE_VERSION, "active": False, "state": "idle"}
    now = time.time()
    exp = float(sess.get("expires_at") or 0)
    rem = max(0, int(round(exp - now))) if exp > 0 else 0
    return {
        "ok": sess.get("state") not in ("failed", "timeout"),
        "pair_engine": PAIR_ENGINE_VERSION,
        "active": sess.get("state") in ("starting", "awaiting_pin", "submitting"),
        "address": sess.get("address", ""),
        "state": sess.get("state", "idle"),
        "paired": sess.get("state") == "paired",
        "awaiting_pin": sess.get("state") == "awaiting_pin",
        "display_pin": sess.get("display_pin", ""),
        "seconds_remaining": rem,
        "message": sess.get("message", ""),
        "error": sess.get("error", ""),
    }


def _safe_complete_deferral(d):
    try:
        d.complete()
    except Exception:
        pass


def _abort_session_internal(sess: dict, reason: str = "cancelled"):
    if not sess:
        return
    sess["cancelled"] = True
    if sess.get("state") in ("starting", "awaiting_pin"):
        sess["state"] = reason
    mac = sess.get("address", "")
    with _state_lock:
        if mac and _live_deferral_sessions.get(mac) is sess:
            _live_deferral_sessions.pop(mac, None)
    tmr = sess.pop("watchdog_handle", None)
    if tmr is not None:
        try:
            tmr.cancel()
        except Exception:
            pass
    def_obj = sess.pop("deferral", None)
    if def_obj is not None:
        lp = _pair_loop
        if lp is not None and _pair_loop_ready.is_set():
            lp.call_soon_threadsafe(lambda d=def_obj: _safe_complete_deferral(d))
        else:
            _safe_complete_deferral(def_obj)
    bz_fut = sess.pop("bluez_pin_future", None)
    if bz_fut is not None:
        lp = _pair_loop
        def _cancel_bz(f=bz_fut):
            if not f.done():
                f.cancel()
        if lp is not None and _pair_loop_ready.is_set():
            lp.call_soon_threadsafe(_cancel_bz)
        else:
            _cancel_bz()
    ready_ev = sess.get("ready_event")
    if ready_ev:
        ready_ev.set()


def _cleanup_all_deferrals_atexit():
    with _state_lock:
        items = list(_live_deferral_sessions.values())
        if _active_session and _active_session not in items:
            items.append(_active_session)
    for s in items:
        _abort_session_internal(s, "cancelled")


atexit.register(_cleanup_all_deferrals_atexit)


async def _run_interactive_pair_ceremony(sess: dict, re_pair: bool):
    global _pair_ceremony_lock
    if _pair_ceremony_lock is None:
        _pair_ceremony_lock = asyncio.Lock()
    async with _pair_ceremony_lock:
        if sess.get("cancelled"):
            sess["ready_event"].set()
            sess["done_event"].set()
            return
        await _run_interactive_pair_ceremony_locked(sess, re_pair)


async def _run_bluez_pair_ceremony_locked(sess: dict, re_pair: bool):
    global _pairing_guard_until, _active_session
    from dbus_fast import BusType, Variant
    from dbus_fast.aio import MessageBus
    from dbus_fast.service import ServiceInterface, method
    try:
        from dbus_fast import DBusError
    except ImportError:
        from dbus_fast.errors import DBusError

    mac = sess["address"]
    cur_loop = asyncio.get_running_loop()
    main_mod = sys.modules.get("__main__")
    open_win_fn = getattr(main_mod, "_open_ble_window", None) if main_mod else None
    if callable(open_win_fn):
        try:
            open_win_fn(65.0)
        except Exception:
            pass

    bus = None
    agent = None
    agent_path = None
    am_iface = None
    discovering_started = False
    adapter_iface = None

    def _watchdog_expire():
        if sess.get("state") == "awaiting_pin":
            print(f"[PAIR-V12] Auto-releasing expired 28s BlueZ PIN prompt on {mac}.", flush=True)
            sess["error"] = "PIN window expired (28s BLE limit). Select PIN and click Pair & Connect to retry."
            _abort_session_internal(sess, "timeout")

    async def _wait_user_pin(kind: str, disp_pin: str = "") -> str:
        global _pairing_guard_until, _active_session
        if sess.get("cancelled"):
            raise DBusError("org.bluez.Error.Canceled", "Pairing cancelled")
        if disp_pin:
            sess["display_pin"] = disp_pin
        if sess.get("prefill_pin"):
            pin_s = str(sess["prefill_pin"])
            print(f"[PAIR-V12] Submitting prefilled PIN ({len(pin_s)} digits) via BlueZ Agent1 to {mac}...", flush=True)
            sess["pin_shown_at"] = time.time()
            sess["submitted_pin"] = True
            sess["last_pin_tried"] = pin_s
            sess["state"] = "submitting"
            sess["ready_event"].set()
            return pin_s

        fut = cur_loop.create_future()
        sess["bluez_pin_future"] = fut
        sess["kind"] = kind
        sess["state"] = "awaiting_pin"
        sess["pin_shown_at"] = time.time()
        sess["expires_at"] = time.time() + 28.0
        sess["message"] = (
            f"Confirm PIN {disp_pin} and click Pair & Connect."
            if kind == "confirm_match" and disp_pin
            else "Ready! Enter screen PIN or select fixed PIN (123456 / 1234 / 0000 for ThinkNode M6)."
        )
        sess["watchdog_handle"] = cur_loop.call_later(28.0, _watchdog_expire)
        with _state_lock:
            _pairing_guard_until = time.time() + 34.0
            _live_deferral_sessions[mac] = sess
            _active_session = sess
        sess["ready_event"].set()
        try:
            pin_res = await fut
        except asyncio.CancelledError:
            raise DBusError("org.bluez.Error.Canceled", "Pairing cancelled or timed out")
        finally:
            sess.pop("bluez_pin_future", None)
        return str(pin_res)

    class _BlueZPairAgent(ServiceInterface):
        def __init__(self):
            super().__init__("org.bluez.Agent1")

        @method(name="Release")
        def release(self):
            pass

        @method(name="Cancel")
        def cancel(self):
            if sess.get("state") in ("starting", "awaiting_pin"):
                _abort_session_internal(sess, "cancelled")

        @method(name="RequestPinCode")
        async def request_pin_code(self, device: "o") -> "s":
            return await _wait_user_pin("provide_pin")

        @method(name="DisplayPinCode")
        def display_pin_code(self, device: "o", pincode: "s"):
            sess["display_pin"] = str(pincode or "")

        @method(name="RequestPasskey")
        async def request_passkey(self, device: "o") -> "u":
            p_str = await _wait_user_pin("provide_pin")
            digits = re.sub(r"\D", "", str(p_str or "")) or "123456"
            return int(digits)

        @method(name="DisplayPasskey")
        def display_passkey(self, device: "o", passkey: "u", entered: "q"):
            sess["display_pin"] = f"{int(passkey):06d}"

        @method(name="RequestConfirmation")
        async def request_confirmation(self, device: "o", passkey: "u"):
            await _wait_user_pin("confirm_match", f"{int(passkey):06d}")

        @method(name="RequestAuthorization")
        def request_authorization(self, device: "o"):
            return

        @method(name="AuthorizeService")
        def authorize_service(self, device: "o", uuid: "s"):
            return

    try:
        bus = await MessageBus(bus_type=BusType.SYSTEM).connect()
        root_intro = await bus.introspect("org.bluez", "/")
        om = bus.get_proxy_object("org.bluez", "/", root_intro).get_interface("org.freedesktop.DBus.ObjectManager")
        managed = await om.call_get_managed_objects()
        adapter_name = os.environ.get("MESHMAPS_BLE_ADAPTER", "").strip() or "hci0"
        adapter_path = _find_bluez_adapter_path(managed, adapter_name)
        if not adapter_path:
            sess["state"] = "failed"
            sess["error"] = "No BlueZ Bluetooth adapter found on /org/bluez."
            sess["ready_event"].set()
            return

        adapter_intro = await bus.introspect("org.bluez", adapter_path)
        adapter_iface = bus.get_proxy_object("org.bluez", adapter_path, adapter_intro).get_interface("org.bluez.Adapter1")

        dev_path, dev_props = _find_bluez_device_in_managed(managed, mac, adapter_path.rsplit("/", 1)[-1])
        with _state_lock:
            force_unpair = bool(re_pair or (mac in _auth_failed_addrs))

        if dev_path and dev_props and dev_props.get("Paired") and not force_unpair:
            print(f"[PAIR-V12] {mac} is already paired in BlueZ.", flush=True)
            try:
                d_intro = await bus.introspect("org.bluez", dev_path)
                d_props_iface = bus.get_proxy_object("org.bluez", dev_path, d_intro).get_interface("org.freedesktop.DBus.Properties")
                await d_props_iface.call_set("org.bluez.Device1", "Trusted", Variant("b", True))
            except Exception:
                pass
            with _state_lock:
                _recently_paired[mac] = time.time()
                _auth_failed_addrs.discard(mac)
                _bluez_paired_cache[mac] = (True, time.time())
            sess["state"] = "paired"
            sess["error"] = ""
            sess["message"] = "Already paired in BlueZ."
            sess["ready_event"].set()
            return

        if dev_path and force_unpair:
            print(f"[PAIR-V12] Removing stale BlueZ BLE bond on {mac} before fresh PIN pairing...", flush=True)
            try:
                await adapter_iface.call_remove_device(dev_path)
            except Exception as ue:
                print(f"[PAIR-V12] BlueZ remove_device note for {mac}: {ue}", flush=True)
            dev_path = None
            dev_props = None
            with _state_lock:
                _bluez_paired_cache[mac] = (False, time.time())
            await asyncio.sleep(1.2)

        if not dev_path:
            print(f"[PAIR-V12] Scanning BlueZ on {adapter_path} for {mac} before pairing...", flush=True)
            try:
                await adapter_iface.call_set_discovery_filter({"Transport": Variant("s", "le")})
            except Exception:
                pass
            try:
                await adapter_iface.call_start_discovery()
                discovering_started = True
            except Exception:
                pass
            deadline = time.time() + 10.0
            while time.time() < deadline and not sess.get("cancelled"):
                await asyncio.sleep(0.35)
                managed = await om.call_get_managed_objects()
                dev_path, dev_props = _find_bluez_device_in_managed(managed, mac, adapter_path.rsplit("/", 1)[-1])
                if dev_path:
                    break
            if discovering_started:
                discovering_started = False
                try:
                    await adapter_iface.call_stop_discovery()
                except Exception:
                    pass
                await asyncio.sleep(0.45)

        if sess.get("cancelled"):
            sess["state"] = "cancelled"
            sess["ready_event"].set()
            return

        if not dev_path:
            sess["state"] = "failed"
            sess["error"] = f"Radio {mac} was not seen advertising over BLE. Ensure it is powered and not connected to another device."
            sess["ready_event"].set()
            return

        d_intro = await bus.introspect("org.bluez", dev_path)
        d_obj = bus.get_proxy_object("org.bluez", dev_path, d_intro)
        dev_iface = d_obj.get_interface("org.bluez.Device1")
        dev_props_iface = d_obj.get_interface("org.freedesktop.DBus.Properties")

        if dev_props and dev_props.get("Connected"):
            try:
                await dev_iface.call_disconnect()
                await asyncio.sleep(0.8)
            except Exception:
                pass

        agent = _BlueZPairAgent()
        agent_path = f"/com/meshmaps/agent_{int(time.time() * 1000)}"
        bus.export(agent_path, agent)
        bz_intro = await bus.introspect("org.bluez", "/org/bluez")
        am_iface = bus.get_proxy_object("org.bluez", "/org/bluez", bz_intro).get_interface("org.bluez.AgentManager1")
        await am_iface.call_register_agent(agent_path, "KeyboardDisplay")
        try:
            await am_iface.call_request_default_agent(agent_path)
        except Exception:
            pass

        print(f"[PAIR-V12] Starting BlueZ Device1.Pair() ceremony on {mac} ({dev_path})...", flush=True)
        try:
            await asyncio.wait_for(dev_iface.call_pair(), timeout=50.0)
        except DBusError as de:
            if "AlreadyExists" not in str(getattr(de, "type", "")) and "AlreadyExists" not in str(de):
                raise

        try:
            await dev_props_iface.call_set("org.bluez.Device1", "Trusted", Variant("b", True))
        except Exception:
            pass
        try:
            await dev_iface.call_disconnect()
        except Exception:
            pass
        await asyncio.sleep(1.0)

        with _state_lock:
            _recently_paired[mac] = time.time()
            _auth_failed_addrs.discard(mac)
            _bluez_paired_cache[mac] = (True, time.time())
        sess["state"] = "paired"
        sess["error"] = ""
        sess["message"] = f"Successfully paired {mac}!"
        print(f"[PAIR-V12] BlueZ pairing succeeded for {mac}!", flush=True)
        sess["ready_event"].set()
    except asyncio.TimeoutError:
        sess["state"] = "failed"
        sess["error"] = "BlueZ BLE pairing timed out waiting for radio."
        sess["ready_event"].set()
    except Exception as e:
        err_s = str(e)
        print(f"[PAIR-V12] BlueZ pairing failed for {mac}: {err_s}", flush=True)
        if sess.get("state") in ("cancelled", "timeout"):
            if not sess.get("error"):
                sess["error"] = "Pairing cancelled or timed out."
        else:
            sess["state"] = "failed"
            sess["error"] = f"BlueZ BLE pairing failed ({err_s}). For ThinkNode M6, try PIN 123456, 1234, or 0000."
        sess["ready_event"].set()
    finally:
        tmr = sess.pop("watchdog_handle", None)
        if tmr is not None:
            try:
                tmr.cancel()
            except Exception:
                pass
        if discovering_started and adapter_iface is not None:
            try:
                await adapter_iface.call_stop_discovery()
            except Exception:
                pass
        if am_iface is not None and agent_path is not None:
            try:
                await am_iface.call_unregister_agent(agent_path)
            except Exception:
                pass
        if bus is not None and agent is not None and agent_path is not None:
            try:
                bus.unexport(agent_path, agent)
            except Exception:
                pass
        if bus is not None:
            try:
                bus.disconnect()
            except Exception:
                pass
        with _state_lock:
            if _live_deferral_sessions.get(mac) is sess:
                _live_deferral_sessions.pop(mac, None)
        sess.pop("bluez_pin_future", None)
        sess["done_event"].set()
        with _state_lock:
            _pairing_guard_until = min(_pairing_guard_until, time.time() + 2.5)


async def _run_interactive_pair_ceremony_locked(sess: dict, re_pair: bool):
    global _pairing_guard_until, _active_session
    mac = sess["address"]
    wf, wbt, wde = _load_winrt_ble()
    if wbt is None or wde is None:
        if _has_bluez_dbus():
            return await _run_bluez_pair_ceremony_locked(sess, re_pair)
        sess["state"] = "failed"
        sess["error"] = "Neither WinRT BLE nor Linux BlueZ D-Bus libraries are available."
        sess["ready_event"].set()
        sess["done_event"].set()
        return

    DevicePairingKinds = wde.DevicePairingKinds
    DevicePairingProtectionLevel = wde.DevicePairingProtectionLevel

    kind_provide_pin = _enum_val(DevicePairingKinds, "PROVIDE_PIN", "ProvidePin")
    kind_confirm_only = _enum_val(DevicePairingKinds, "CONFIRM_ONLY", "ConfirmOnly")
    kind_confirm_match = _enum_val(DevicePairingKinds, "CONFIRM_PIN_MATCH", "ConfirmPinMatch")
    prot_enc_auth = _enum_val(DevicePairingProtectionLevel, "ENCRYPTION_AND_AUTHENTICATION", "EncryptionAndAuthentication")
    prot_default = _enum_val(DevicePairingProtectionLevel, "DEFAULT", "Default") or prot_enc_auth

    kinds = kind_provide_pin | kind_confirm_only
    if kind_confirm_match is not None:
        kinds = kinds | kind_confirm_match

    ble_dev = None
    custom_pairing = None
    event_token = None
    did_bt_radio_reset = False
    cur_loop = asyncio.get_running_loop()

    try:
        try:
            print(f"[PAIR-V12] Scanning for {mac} advertisement before opening PIN session...", flush=True)
            await _get_raw_scanner().find_device_by_address(mac, timeout=8.0)
        except Exception:
            pass

        ble_dev, dev_info = await _open_winrt_ble_device(mac, scan_if_needed=True)
        if ble_dev is None or dev_info is None:
            sess["state"] = "failed"
            sess["error"] = f"Radio {mac} was not seen advertising over BLE. Ensure it is powered and not connected to another device."
            sess["ready_event"].set()
            return

        pairing_obj = dev_info.pairing
        with _state_lock:
            force_unpair = bool(re_pair or (mac in _auth_failed_addrs))

        if pairing_obj.is_paired and not force_unpair:
            print(f"[PAIR-V12] {mac} is already paired in Windows.", flush=True)
            with _state_lock:
                _recently_paired[mac] = time.time()
                _auth_failed_addrs.discard(mac)
            sess["state"] = "paired"
            sess["message"] = "Already paired in Windows."
            sess["ready_event"].set()
            return

        if pairing_obj.is_paired and force_unpair:
            print(f"[PAIR-V12] Removing stale Windows BLE bond on {mac} before fresh PIN pairing...", flush=True)
            try:
                await pairing_obj.unpair_async()
            except Exception as ue:
                print(f"[PAIR-V12] Unpair note for {mac}: {ue}", flush=True)
            try:
                ble_dev.close()
            except Exception:
                pass
            ble_dev = None
            await asyncio.sleep(1.4)
            try:
                await _get_raw_scanner().find_device_by_address(mac, timeout=7.0)
            except Exception:
                pass
            ble_dev, dev_info = await _open_winrt_ble_device(mac, scan_if_needed=True)
            if ble_dev is None or dev_info is None:
                sess["state"] = "failed"
                sess["error"] = f"Radio {mac} stopped advertising after unpair — try again in 2 seconds."
                sess["ready_event"].set()
                return
            pairing_obj = dev_info.pairing

        use_prot = prot_enc_auth
        for attempt in range(3):
            if sess.get("cancelled"):
                sess["state"] = "cancelled"
                sess["ready_event"].set()
                return

            custom_pairing = pairing_obj.custom
            sess["_keep_alive"] = [ble_dev, dev_info, pairing_obj, custom_pairing]

            def _watchdog_expire():
                if sess.get("state") == "awaiting_pin":
                    print(f"[PAIR-V12] Auto-releasing expired 28s BLE deferral on {mac} (prevents Windows lock).", flush=True)
                    sess["error"] = "PIN window expired (28s BLE limit). Select PIN and click Pair & Connect to retry."
                    _abort_session_internal(sess, "timeout")

            def _on_pairing_requested(sender, args):
                global _pairing_guard_until, _active_session
                try:
                    p_kind = args.pairing_kind
                    deferral = args.get_deferral()
                    sess["_keep_alive"].extend([sender, args, deferral])
                    if sess.get("cancelled"):
                        deferral.complete()
                        sess["ready_event"].set()
                        return

                    if p_kind == kind_confirm_only:
                        print(f"[PAIR-V12] Headless Just-Works pairing accepted for {mac}!", flush=True)
                        args.accept()
                        deferral.complete()
                        sess["ready_event"].set()
                        return

                    if kind_confirm_match is not None and p_kind == kind_confirm_match:
                        shown = str(getattr(args, "pin", "") or "").strip()
                        sess["display_pin"] = shown
                        sess["args"] = args
                        sess["deferral"] = deferral
                        sess["kind"] = "confirm_match"
                        sess["state"] = "awaiting_pin"
                        sess["pin_shown_at"] = time.time()
                        sess["expires_at"] = time.time() + 28.0
                        sess["message"] = f"Confirm PIN {shown} and click Pair & Connect."
                        with _state_lock:
                            _pairing_guard_until = time.time() + 34.0
                            _live_deferral_sessions[mac] = sess
                            _active_session = sess
                        if sess.get("prefill_pin"):
                            args.accept()
                            sess.pop("deferral", None)
                            deferral.complete()
                            sess["state"] = "submitting"
                        else:
                            sess["watchdog_handle"] = cur_loop.call_later(28.0, _watchdog_expire)
                        sess["ready_event"].set()
                        return

                    if sess.get("prefill_pin"):
                        p_val = sess["prefill_pin"]
                        print(f"[PAIR-V12] Submitting prefilled PIN ({len(p_val)} digits) directly to {mac}...", flush=True)
                        sess["pin_shown_at"] = time.time()
                        sess["submitted_pin"] = True
                        sess["last_pin_tried"] = p_val
                        sess["state"] = "submitting"
                        if hasattr(args, "accept_with_pin"):
                            args.accept_with_pin(p_val)
                        else:
                            args.accept(p_val)
                        deferral.complete()
                        sess["ready_event"].set()
                        return

                    print(f"[PAIR-V12] {mac} is ready for PIN entry! Holding deferral open (auto-releases in 28s)...", flush=True)
                    sess["args"] = args
                    sess["deferral"] = deferral
                    sess["kind"] = "provide_pin"
                    sess["state"] = "awaiting_pin"
                    sess["pin_shown_at"] = time.time()
                    sess["expires_at"] = time.time() + 28.0
                    sess["message"] = "Ready! Enter screen PIN or select fixed PIN (123456 / 1234 / 0000 for ThinkNode M6)."
                    sess["watchdog_handle"] = cur_loop.call_later(28.0, _watchdog_expire)
                    with _state_lock:
                        _pairing_guard_until = time.time() + 34.0
                        _live_deferral_sessions[mac] = sess
                        _active_session = sess
                    sess["ready_event"].set()
                except Exception as cb_err:
                    print(f"[PAIR-V12] PairingRequested callback error on {mac}: {cb_err}", flush=True)
                    sess["error"] = str(cb_err)
                    sess["ready_event"].set()

            sess["_keep_alive"].append(_on_pairing_requested)
            event_token = custom_pairing.add_pairing_requested(_on_pairing_requested)
            sess["_keep_alive"].append(event_token)

            print(f"[PAIR-V12] Starting WinRT CustomPairing ceremony on {mac} (attempt {attempt + 1}/3)...", flush=True)
            t0 = time.time()
            result = await custom_pairing.pair_async(kinds, use_prot)
            elapsed = time.time() - t0

            tmr = sess.pop("watchdog_handle", None)
            if tmr is not None:
                try:
                    tmr.cancel()
                except Exception:
                    pass

            try:
                custom_pairing.remove_pairing_requested(event_token)
                event_token = None
            except Exception:
                pass

            status_code = int(result.status)
            status_name = getattr(result.status, "name", str(status_code))
            print(f"[PAIR-V12] WinRT PairAsync finished for {mac}: status={status_name} ({status_code}) in {elapsed:.1f}s", flush=True)

            if status_code in (0, 2):
                with _state_lock:
                    _recently_paired[mac] = time.time()
                    _auth_failed_addrs.discard(mac)
                sess["state"] = "paired"
                sess["error"] = ""
                sess["message"] = f"Successfully paired {mac}!"
                sess["ready_event"].set()
                return

            if status_code == 15 and not sess.get("pin_shown_at") and not did_bt_radio_reset:
                did_bt_radio_reset = True
                print(f"[PAIR-V12] Windows OS reported status=15 on {mac} — cycling Bluetooth adapter to clear OS lock...", flush=True)
                try:
                    await pairing_obj.unpair_async()
                except Exception:
                    pass
                try:
                    ble_dev.close()
                except Exception:
                    pass
                ble_dev = None
                await cur_loop.run_in_executor(None, _reset_windows_bt_radio)
                await asyncio.sleep(2.5)
                try:
                    await _get_raw_scanner().find_device_by_address(mac, timeout=8.0)
                except Exception:
                    pass
                ble_dev, dev_info = await _open_winrt_ble_device(mac, scan_if_needed=True)
                if ble_dev is not None and dev_info is not None:
                    pairing_obj = dev_info.pairing
                    continue

            if status_code == 9 and use_prot != prot_default:
                use_prot = prot_default
                continue

            if attempt < 2 and elapsed < 1.8 and not sess.get("pin_shown_at"):
                print(f"[PAIR-V12] Transient status={status_name} on {mac}; refreshing BLE handle and retrying...", flush=True)
                try:
                    ble_dev.close()
                except Exception:
                    pass
                ble_dev = None
                await asyncio.sleep(1.8)
                try:
                    await _get_raw_scanner().find_device_by_address(mac, timeout=7.0)
                except Exception:
                    pass
                ble_dev, dev_info = await _open_winrt_ble_device(mac, scan_if_needed=True)
                if ble_dev is not None and dev_info is not None:
                    pairing_obj = dev_info.pairing
                    continue

            if sess.get("state") in ("cancelled", "timeout"):
                if not sess.get("error"):
                    sess["error"] = "Pairing cancelled or timed out."
            else:
                sess["state"] = "failed"
                sess["error"] = f"BLE pairing failed ({status_name}). For screenless ThinkNode M6, try 123456, 1234, or 0000."
            sess["ready_event"].set()
            return

    except Exception as e:
        print(f"[PAIR-V12] Exception during pairing ceremony for {mac}: {e}", flush=True)
        sess["state"] = "failed"
        sess["error"] = str(e)
        sess["ready_event"].set()
    finally:
        tmr = sess.pop("watchdog_handle", None)
        if tmr is not None:
            try:
                tmr.cancel()
            except Exception:
                pass
        if custom_pairing is not None and event_token is not None:
            try:
                custom_pairing.remove_pairing_requested(event_token)
            except Exception:
                pass
        if ble_dev is not None:
            try:
                ble_dev.close()
            except Exception:
                pass
        with _state_lock:
            if _live_deferral_sessions.get(mac) is sess:
                _live_deferral_sessions.pop(mac, None)
        sess.pop("deferral", None)
        sess.pop("args", None)
        sess["_keep_alive"] = []
        sess["done_event"].set()
        with _state_lock:
            _pairing_guard_until = min(_pairing_guard_until, time.time() + 2.5)


def _find_session_for_mac(mac: str):
    with _state_lock:
        live = _live_deferral_sessions.get(mac)
        if live and live.get("state") in ("awaiting_pin", "submitting", "paired"):
            return live
        if _active_session and (not mac or _active_session.get("address") == mac):
            return _active_session
        return None


def start_pair_session(address: str, re_pair: bool = False, prefill_pin: str = "") -> dict:
    global _active_session, _pairing_guard_until
    mac = _norm_mac(address)
    if not _is_mac(mac):
        return {"ok": False, "pair_engine": PAIR_ENGINE_VERSION, "state": "failed", "error": f"Invalid BLE MAC: {address}"}

    clean_prefill = re.sub(r"\D", "", str(prefill_pin or ""))
    join_existing = None
    abort_prev = None

    with _state_lock:
        existing = _find_session_for_mac(mac)
        if existing and not existing.get("cancelled"):
            st_now = existing.get("state")
            if st_now == "awaiting_pin" and (existing.get("expires_at", 0) - time.time()) > 5.0 and not clean_prefill:
                return _serialize_session(existing)
            if st_now == "starting" and (time.time() - existing.get("started_at", 0)) < 28.0:
                if clean_prefill:
                    existing["prefill_pin"] = clean_prefill
                join_existing = existing

        if join_existing is None:
            if _active_session and _active_session.get("state") in ("starting", "awaiting_pin"):
                abort_prev = _active_session
                _abort_session_internal(abort_prev, "cancelled")

            _pairing_guard_until = time.time() + 50.0
            sess = {
                "address": mac,
                "state": "starting",
                "cancelled": False,
                "message": f"Connecting to {mac} over BLE...",
                "error": "",
                "display_pin": "",
                "prefill_pin": clean_prefill,
                "last_pin_tried": "",
                "submitted_pin": False,
                "started_at": time.time(),
                "pin_shown_at": 0.0,
                "expires_at": time.time() + 45.0,
                "ready_event": threading.Event(),
                "done_event": threading.Event(),
                "_keep_alive": [],
            }
            _active_session = sess

    if join_existing is not None:
        join_existing["ready_event"].wait(timeout=22.0)
        return _serialize_session(join_existing)

    if abort_prev is not None:
        abort_prev["done_event"].wait(timeout=2.5)

    lp = _ensure_pair_loop()
    asyncio.run_coroutine_threadsafe(_run_interactive_pair_ceremony(sess, bool(re_pair)), lp)

    sess["ready_event"].wait(timeout=22.0)
    return _serialize_session(sess)


def get_pair_session_status(address: str = "") -> dict:
    mac = _norm_mac(address)
    with _state_lock:
        sess = _find_session_for_mac(mac)
        if not sess:
            return {"ok": True, "pair_engine": PAIR_ENGINE_VERSION, "active": False, "state": "idle", "address": mac}
        if sess.get("state") == "awaiting_pin" and time.time() > float(sess.get("expires_at") or 0):
            _abort_session_internal(sess, "timeout")
            sess["error"] = "PIN window expired on radio. Click Pair & Connect or Refresh to retry."
        return _serialize_session(sess)


def cancel_pair_session(address: str = "") -> dict:
    global _pairing_guard_until
    mac = _norm_mac(address)
    sess = _find_session_for_mac(mac)
    if sess:
        _abort_session_internal(sess, "cancelled")
        with _state_lock:
            _pairing_guard_until = 0.0
        sess["done_event"].wait(timeout=1.5)
    return {"ok": True, "pair_engine": PAIR_ENGINE_VERSION, "state": "cancelled"}


def _submit_pin_once(mac: str, clean_pin: str, re_pair: bool = False) -> dict:
    sess = _find_session_for_mac(mac)

    if sess and sess.get("state") == "starting" and not sess.get("cancelled"):
        sess["prefill_pin"] = clean_pin
        sess["ready_event"].wait(timeout=22.0)
        if sess.get("state") in ("submitting", "paired"):
            sess["done_event"].wait(timeout=16.0)
            if sess.get("state") == "paired":
                time.sleep(1.2)
            return _serialize_session(sess)
        sess = _find_session_for_mac(mac)

    if not sess or sess.get("address") != mac or sess.get("state") in ("failed", "timeout", "cancelled", "idle"):
        start_pair_session(mac, re_pair=re_pair, prefill_pin=clean_pin)
        sess = _find_session_for_mac(mac)
        if sess:
            sess["done_event"].wait(timeout=24.0)
            if sess.get("state") == "paired":
                time.sleep(1.2)
            return _serialize_session(sess)
        return {"ok": False, "pair_engine": PAIR_ENGINE_VERSION, "state": "failed", "error": "Could not open BLE pairing session."}

    if sess.get("state") == "paired":
        return _serialize_session(sess)

    if sess.get("state") == "submitting":
        sess["done_event"].wait(timeout=16.0)
        if sess.get("state") == "paired":
            time.sleep(1.2)
        return _serialize_session(sess)

    bz_fut = sess.pop("bluez_pin_future", None)
    if bz_fut is not None:
        tmr = sess.pop("watchdog_handle", None)
        if tmr is not None:
            try:
                tmr.cancel()
            except Exception:
                pass
        sess["submitted_pin"] = True
        sess["last_pin_tried"] = clean_pin
        sess["state"] = "submitting"
        lp = _ensure_pair_loop()
        def _resolve_bz(f=bz_fut, p_val=clean_pin):
            if not f.done():
                f.set_result(p_val)
        lp.call_soon_threadsafe(_resolve_bz)
        sess["done_event"].wait(timeout=18.0)
        if sess.get("state") == "paired":
            time.sleep(1.2)
        return _serialize_session(sess)

    args = sess.get("args")
    deferral = sess.pop("deferral", None)
    tmr = sess.pop("watchdog_handle", None)
    if tmr is not None:
        try:
            tmr.cancel()
        except Exception:
            pass
    if args is None or deferral is None:
        start_pair_session(mac, re_pair=re_pair, prefill_pin=clean_pin)
        sess2 = _find_session_for_mac(mac)
        if sess2:
            sess2["done_event"].wait(timeout=24.0)
            if sess2.get("state") == "paired":
                time.sleep(1.2)
            return _serialize_session(sess2)
        return {"ok": False, "pair_engine": PAIR_ENGINE_VERSION, "state": "failed", "error": "PIN session expired."}

    sess["submitted_pin"] = True
    sess["last_pin_tried"] = clean_pin
    sess["state"] = "submitting"

    def _complete_on_loop():
        try:
            if sess.get("kind") == "confirm_match":
                args.accept()
            elif hasattr(args, "accept_with_pin"):
                args.accept_with_pin(clean_pin)
            else:
                args.accept(clean_pin)
        except Exception as e:
            sess["error"] = f"Failed to submit PIN: {e}"
        finally:
            _safe_complete_deferral(deferral)

    lp = _ensure_pair_loop()
    lp.call_soon_threadsafe(_complete_on_loop)

    sess["done_event"].wait(timeout=16.0)
    if sess.get("state") == "paired":
        time.sleep(1.2)
    return _serialize_session(sess)


def submit_pair_pin(address: str, pin: str, re_pair: bool = False) -> dict:
    mac = _norm_mac(address)
    clean_pin = re.sub(r"\D", "", str(pin or ""))
    if len(clean_pin) < 4:
        return {"ok": False, "pair_engine": PAIR_ENGINE_VERSION, "state": "awaiting_pin", "error": "Enter a 4 to 6 digit PIN."}

    # BLE SMP passkeys are 6 digits (000000-999999); try 6-digit zero-padded first for 4-digit fixed PINs (e.g. 1234 -> 001234, 0000 -> 000000), then raw fallback
    candidates = [clean_pin]
    if len(clean_pin) < 6:
        padded = clean_pin.zfill(6)
        candidates = [padded, clean_pin] if padded != clean_pin else [clean_pin]

    last_res = None
    for idx, cand in enumerate(candidates):
        if idx > 0:
            print(f"[PAIR-V12] Retrying alternate PIN format '{cand}' on {mac}...", flush=True)
            time.sleep(1.0)
        last_res = _submit_pin_once(mac, cand, re_pair=(re_pair if idx == 0 else False))
        if last_res.get("paired"):
            return last_res
    return last_res


def pair_ble_device(address: str, pin: str = "", re_pair: bool = False) -> dict:
    clean_pin = re.sub(r"\D", "", str(pin or ""))
    if not clean_pin:
        return start_pair_session(address, re_pair=re_pair)
    return submit_pair_pin(address, clean_pin, re_pair=re_pair)


PIN_UI_JS = r"""(function () {
  "use strict";
  if (window.__meshmapsPinUiV12) return;
  window.__meshmapsPinUiV12 = true;

  var MAC_RE = /([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}/;
  var pairedMap = {};
  var authFailedSet = {};
  var modalState = { open: false, addr: "", label: "", rePair: false, pollTimer: null, startingFor: "" };
  var origFetch = window.fetch;

  function notifyParentRadioSwitched(addr) {
    try {
      if (window.parent && window.parent !== window) {
        var tgt = (window.location && window.location.origin && window.location.origin !== "null") ? window.location.origin : "*";
        window.parent.postMessage({ type: "meshmaps-radio-switched", address: addr || "", ts: Date.now() }, tgt);
      }
    } catch (e) {}
  }

  function injectStyles() {
    if (document.getElementById("mm-pin-ui-v12-css")) return;
    var st = document.createElement("style");
    st.id = "mm-pin-ui-v12-css";
    st.textContent =
      "#mm-ble-pin-backdrop { position:fixed; inset:0; z-index:99999; background:rgba(2,6,23,0.78); backdrop-filter:blur(6px); display:none; align-items:center; justify-content:center; font-family:system-ui,-apple-system,sans-serif; }\n" +
      "#mm-ble-pin-backdrop.mm-show { display:flex; }\n" +
      "#mm-ble-pin-card { width:92%; max-width:430px; background:#0f172a; border:1px solid rgba(56,189,248,0.45); border-radius:16px; padding:20px 22px; color:#f8fafc; box-shadow:0 20px 50px rgba(0,0,0,0.7); }\n" +
      ".mm-pin-status { margin:12px 0; padding:10px 12px; border-radius:10px; font-size:12.5px; line-height:1.4; background:#1e293b; border:1px solid #334155; color:#e2e8f0; }\n" +
      ".mm-pin-status.mm-ready { background:rgba(16,185,129,0.12); border-color:rgba(16,185,129,0.5); color:#a7f3d0; }\n" +
      ".mm-pin-status.mm-warn { background:rgba(245,158,11,0.14); border-color:rgba(245,158,11,0.55); color:#fde68a; }\n" +
      ".mm-pin-status.mm-err { background:rgba(239,68,68,0.15); border-color:rgba(239,68,68,0.55); color:#fecaca; }\n" +
      "#mm-ble-pin-input { width:100%; box-sizing:border-box; text-align:center; font-size:26px; font-weight:700; letter-spacing:0.32em; padding:10px 12px; border-radius:10px; border:1.5px solid #38bdf8; background:#020617; color:#f8fafc; outline:none; font-family:ui-monospace,Consolas,monospace; }\n" +
      "#mm-ble-pin-input:focus { box-shadow:0 0 0 3px rgba(56,189,248,0.28); }\n" +
      ".mm-pin-btn { padding:9px 14px; border-radius:9px; border:1px solid transparent; font-size:13px; font-weight:600; cursor:pointer; transition:opacity 0.15s; }\n" +
      ".mm-pin-btn:disabled { opacity:0.5; cursor:not-allowed; }\n" +
      ".mm-pin-chip { background:#1e293b; border:1px solid #475569; color:#cbd5e1; border-radius:999px; padding:4px 10px; font-size:11.5px; cursor:pointer; }\n" +
      ".mm-pin-chip:hover { border-color:#38bdf8; color:#fff; }\n" +
      ".pin-pair-btn { background:#2563eb; color:#fff; border:none; border-radius:6px; padding:6px 10px; font-weight:600; cursor:pointer; display:inline-flex; align-items:center; gap:4px; margin-right:6px; font-size:12px; }\n" +
      ".pin-pair-btn.mm-paired { background:#334155; color:#cbd5e1; }\n";
    document.head.appendChild(st);
  }

  function ensureModal() {
    injectStyles();
    var bd = document.getElementById("mm-ble-pin-backdrop");
    if (bd) return bd;
    bd = document.createElement("div");
    bd.id = "mm-ble-pin-backdrop";
    bd.innerHTML =
      '<div id="mm-ble-pin-card">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;">' +
          '<div style="font-size:16px;font-weight:700;">\uD83D\uDD11 Bluetooth PIN Pairing</div>' +
          '<button id="mm-pin-close" style="background:none;border:none;color:#94a3b8;font-size:20px;cursor:pointer;">\u00D7</button>' +
        '</div>' +
        '<div id="mm-pin-sub" style="font-size:12px;color:#94a3b8;margin-top:3px;"></div>' +
        '<div style="font-size:11.5px;color:#7dd3fc;margin-top:6px;">Screenless node (ThinkNode M6)? Click its fixed PIN chip below and hit <b>Pair &amp; Connect</b>:</div>' +
        '<div id="mm-pin-status" class="mm-pin-status">Opening BLE link to radio...</div>' +
        '<input id="mm-ble-pin-input" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="\u2022\u2022\u2022\u2022\u2022\u2022" />' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-top:9px;gap:5px;flex-wrap:wrap;">' +
          '<div style="display:flex;gap:5px;flex-wrap:wrap;">' +
            '<button type="button" class="mm-pin-chip" data-fill-pin="123456">123456</button>' +
            '<button type="button" class="mm-pin-chip" data-fill-pin="1234">1234</button>' +
            '<button type="button" class="mm-pin-chip" data-fill-pin="0000">0000</button>' +
            '<button type="button" class="mm-pin-chip" data-fill-pin="000000">000000</button>' +
          '</div>' +
          '<button type="button" id="mm-pin-refresh" class="mm-pin-chip">\uD83D\uDD04 Refresh</button>' +
        '</div>' +
        '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px;">' +
          '<button type="button" id="mm-pin-cancel" class="mm-pin-btn" style="background:#1e293b;border-color:#334155;color:#cbd5e1;">Cancel</button>' +
          '<button type="button" id="mm-pin-submit" class="mm-pin-btn" style="background:#0284c7;color:#fff;">Pair &amp; Connect</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(bd);

    var inp = document.getElementById("mm-ble-pin-input");
    inp.addEventListener("input", function () {
      inp.value = inp.value.replace(/\D/g, "").slice(0, 6);
    });
    inp.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        submitPinModal();
      } else if (ev.key === "Escape") {
        closePinModal(true);
      }
    });
    var chips = bd.querySelectorAll("[data-fill-pin]");
    for (var i = 0; i < chips.length; i++) {
      chips[i].onclick = function () {
        inp.value = this.getAttribute("data-fill-pin") || "123456";
        inp.focus();
      };
    }
    document.getElementById("mm-pin-refresh").onclick = function () {
      modalState.startingFor = "";
      requestHeldPinOnNode(modalState.addr, true, null);
    };
    document.getElementById("mm-pin-close").onclick = function () { closePinModal(true); };
    document.getElementById("mm-pin-cancel").onclick = function () { closePinModal(true); };
    document.getElementById("mm-pin-submit").onclick = submitPinModal;
    return bd;
  }

  function setStatus(text, kind) {
    var el = document.getElementById("mm-pin-status");
    if (!el) return;
    el.className = "mm-pin-status" + (kind ? (" mm-" + kind) : "");
    el.textContent = text;
  }

  function stopSessionPoll() {
    if (modalState.pollTimer) {
      clearInterval(modalState.pollTimer);
      modalState.pollTimer = null;
    }
  }

  function closePinModal(sendCancel) {
    stopSessionPoll();
    var addr = modalState.addr;
    modalState.open = false;
    modalState.startingFor = "";
    var bd = document.getElementById("mm-ble-pin-backdrop");
    if (bd) bd.classList.remove("mm-show");
    if (sendCancel && addr) {
      origFetch("api/pair/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: addr })
      }).catch(function () {});
    }
  }

  async function finishConnectAfterPair(addr) {
    setStatus("\u2705 Paired! Opening Meshtastic GATT link...", "ready");
    pairedMap[addr] = true;
    statusKnownMap[addr] = true;
    delete authFailedSet[addr];
    try {
      await origFetch("api/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: addr, skip_pin_intercept: true })
      });
    } catch (e) {}
    notifyParentRadioSwitched(addr);
    setTimeout(function () {
      closePinModal(false);
      decorateBleRows();
    }, 450);
  }

  function startSessionPoll(addr) {
    stopSessionPoll();
    modalState.pollTimer = setInterval(async function () {
      if (!modalState.open || modalState.addr !== addr) return stopSessionPoll();
      try {
        var r = await origFetch("api/pair/session?address=" + encodeURIComponent(addr) + "&_=" + Date.now(), { cache: "no-store" });
        if (!r.ok) return;
        var s = await r.json();
        if (s.state === "paired") {
          stopSessionPoll();
          await finishConnectAfterPair(addr);
        } else if (s.state === "starting") {
          setStatus("\uD83D\uDCE1 Connecting over BLE (for headless nodes, pick a PIN chip & click Pair & Connect now)...", "");
        } else if (s.state === "awaiting_pin") {
          var extra = s.display_pin ? (" [Code: " + s.display_pin + "]") : "";
          setStatus("\uD83D\uDCDF Radio ready for PIN!" + extra + " Enter screen PIN or click fixed PIN (" + (s.seconds_remaining || 0) + "s left)", "ready");
        } else if (s.state === "timeout" || s.state === "failed") {
          stopSessionPoll();
          setStatus(s.error || "PIN window expired — select PIN and click Pair & Connect to retry.", "warn");
        }
      } catch (e) {}
    }, 1000);
  }

  async function requestHeldPinOnNode(addr, rePair, existingSession) {
    var submitBtn = document.getElementById("mm-pin-submit");
    var inp = document.getElementById("mm-ble-pin-input");
    if (submitBtn) submitBtn.disabled = false;

    if (existingSession && existingSession.state === "paired") {
      await finishConnectAfterPair(addr);
      return;
    }
    if (existingSession && existingSession.state === "awaiting_pin") {
      setStatus("\uD83D\uDCDF Radio ready for PIN! (" + (existingSession.seconds_remaining || 28) + "s left)", "ready");
      if (inp) inp.focus();
      startSessionPoll(addr);
      return;
    }
    if (modalState.startingFor === addr) {
      startSessionPoll(addr);
      return;
    }
    modalState.startingFor = addr;
    setStatus("\uD83D\uDCE1 Connecting over BLE (for headless nodes, pick a PIN chip & click Pair & Connect now)...", "");
    startSessionPoll(addr);

    try {
      var r = await origFetch("api/pair/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: addr, re_pair: Boolean(rePair) })
      });
      var d = await r.json();
      if (!modalState.open || modalState.addr !== addr) return;
      if (d.state === "paired") {
        await finishConnectAfterPair(addr);
        return;
      }
      if (d.state === "awaiting_pin") {
        if (d.display_pin && inp) inp.value = d.display_pin;
        setStatus("\uD83D\uDCDF Radio ready! Enter screen PIN or click fixed PIN (" + (d.seconds_remaining || 28) + "s left).", "ready");
        if (inp) inp.focus();
      } else if (d.state === "failed") {
        setStatus(d.error || "Could not reach radio over BLE — select fixed PIN and click Pair & Connect to retry.", "err");
      }
    } catch (e) {
      if (modalState.open) setStatus("Request error: " + e.message, "err");
    } finally {
      modalState.startingFor = "";
    }
  }

  async function submitPinModal() {
    var addr = modalState.addr;
    var inp = document.getElementById("mm-ble-pin-input");
    var submitBtn = document.getElementById("mm-pin-submit");
    var pin = (inp && inp.value || "").replace(/\D/g, "");
    if (pin.length < 4) {
      setStatus("Click a fixed PIN chip (123456 / 1234 / 0000) or enter the 6-digit PIN from your radio screen.", "warn");
      if (inp) inp.focus();
      return;
    }
    stopSessionPoll();
    if (submitBtn) submitBtn.disabled = true;
    setStatus("\uD83D\uDD10 Pairing " + addr + " with PIN " + pin + "...", "");
    try {
      var r = await origFetch("api/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: addr, pin: pin, re_pair: Boolean(modalState.rePair) })
      });
      var d = await r.json();
      if (d.paired || d.state === "paired") {
        await finishConnectAfterPair(addr);
      } else {
        if (submitBtn) submitBtn.disabled = false;
        setStatus(d.error || "PIN rejected — try 123456, 1234, or 0000.", "err");
      }
    } catch (e) {
      if (submitBtn) submitBtn.disabled = false;
      setStatus("Pairing error: " + e.message, "err");
    }
  }

  window.openMeshMapsPinModal = function (addr, label, rePair, existingSession) {
    var mac = String(addr || "").trim().toUpperCase();
    if (!MAC_RE.test(mac)) return;
    var bd = ensureModal();
    modalState.open = true;
    modalState.addr = mac;
    modalState.label = label || mac;
    modalState.rePair = Boolean(rePair);
    document.getElementById("mm-pin-sub").textContent = (label && label !== mac ? (label + " \u00B7 ") : "") + mac;
    var inp = document.getElementById("mm-ble-pin-input");
    inp.value = "";
    bd.classList.add("mm-show");
    setTimeout(function () { inp.focus(); }, 40);
    requestHeldPinOnNode(mac, Boolean(rePair), existingSession || null);
  };

  if (typeof origFetch === "function") {
    window.fetch = async function (input, init) {
      var url = typeof input === "string" ? input : (input && input.url ? input.url : "");
      var method = String((init && init.method) || "GET").toUpperCase();
      var isConnectCall = method === "POST" && /(?:^|\/)api\/(?:connect|switch)(?:\?|$)/.test(url);

      if (isConnectCall && init && typeof init.body === "string") {
        var reqObj = null;
        try { reqObj = JSON.parse(init.body); } catch (e) {}
        if (reqObj && !reqObj.skip_pin_intercept) {
          var targetAddr = String(reqObj.address || reqObj.addr || reqObj.id || "").trim().toUpperCase();
          var res = await origFetch.apply(this, arguments);
          try {
            var cloneData = await res.clone().json();
            if (cloneData && cloneData.needs_pin && MAC_RE.test(targetAddr)) {
              window.openMeshMapsPinModal(targetAddr, reqObj.name || targetAddr, Boolean(authFailedSet[targetAddr]), cloneData.pair_session || null);
              return new Response(JSON.stringify({ ok: true, pairing_started: true }), {
                status: 200,
                headers: { "Content-Type": "application/json" }
              });
            }
          } catch (e) {}
          if (res.ok && targetAddr) {
            setTimeout(function () { notifyParentRadioSwitched(targetAddr); }, 700);
          }
          return res;
        }
      }
      if (method === "POST" && /(?:^|\/)api\/disconnect(?:\?|$)/.test(url)) {
        var dres = await origFetch.apply(this, arguments);
        setTimeout(function () { notifyParentRadioSwitched(""); }, 400);
        return dres;
      }
      return origFetch.apply(this, arguments);
    };
  }

  function findRadioRow(btn) {
    var el = btn.parentElement, best = el;
    while (el && el !== document.body) {
      var cCnt = 0, bs = el.querySelectorAll("button");
      for (var i = 0; i < bs.length; i++) {
        var t = (bs[i].textContent || "").trim();
        if (t === "Connect" || t === "Reconnect" || t === "Disconnect") cCnt++;
      }
      if (cCnt > 1) break;
      best = el;
      if (/\b(BLE|USB|TCP|Serial)\s*[\u00B7|:-]/i.test(el.textContent || "")) break;
      el = el.parentElement;
    }
    return best;
  }

  var statusKnownMap = {};
  var decoratingRows = false;

  function decorateBleRows() {
    if (!document.body || decoratingRows) return;
    decoratingRows = true;
    try {
      injectStyles();
      var bs = document.querySelectorAll("button");
      for (var i = 0; i < bs.length; i++) {
        var btn = bs[i], t = (btn.textContent || "").trim();
        if (t !== "Connect" && t !== "Reconnect") continue;
        var row = findRadioRow(btn);
        if (!row) continue;
        var rt = row.textContent || "";
        var nonBle = /\b(USB|TCP|Serial)\s*[\u00B7|:-]/i.test(rt) || /\bCOM\d+\b/i.test(rt);
        if (nonBle || !/\bBLE\b/i.test(rt)) continue;
        var m = rt.match(MAC_RE);
        if (!m) continue;
        var mac = m[0].toUpperCase();
        var needsPinBtn = Boolean(statusKnownMap[mac]) && (!pairedMap[mac] || Boolean(authFailedSet[mac]));
        var existing = row.querySelector('[data-pin-btn="1"]');
        if (!needsPinBtn) {
          if (existing) existing.remove();
          continue;
        }
        if (!existing) {
          existing = document.createElement("button");
          existing.type = "button";
          existing.setAttribute("data-pin-btn", "1");
          existing.className = "pin-pair-btn";
          existing.textContent = "\uD83D\uDD11 Pair PIN";
          var lbl = (rt.split("\n").map(function (s) { return s.trim(); }).filter(Boolean)[0]) || mac;
          (function (mAddr, mLbl) {
            existing.onclick = function (ev) {
              ev.preventDefault();
              ev.stopPropagation();
              window.openMeshMapsPinModal(mAddr, mLbl, Boolean(authFailedSet[mAddr]), null);
            };
          })(mac, lbl);
          btn.insertAdjacentElement("beforebegin", existing);
        }
      }
    } finally {
      decoratingRows = false;
    }
  }

  async function refreshPairedBadges() {
    if (modalState.open) return;
    var textNodes = document.body ? document.body.innerText : "";
    var matches = textNodes.match(/([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}/g) || [];
    var uniq = [];
    matches.forEach(function (m) {
      var u = m.toUpperCase();
      if (uniq.indexOf(u) === -1) uniq.push(u);
    });
    if (!uniq.length) return;
    try {
      var r = await origFetch("api/pair-status?addresses=" + encodeURIComponent(uniq.join(",")) + "&_=" + Date.now(), { cache: "no-store" });
      if (!r.ok) return;
      var d = await r.json();
      if (d && d.paired) {
        Object.keys(d.paired).forEach(function (k) {
          var ku = k.toUpperCase();
          pairedMap[ku] = Boolean(d.paired[k]);
          statusKnownMap[ku] = true;
        });
      }
      authFailedSet = {};
      (d.auth_failed || []).forEach(function (a) {
        var au = a.toUpperCase();
        authFailedSet[au] = true;
        statusKnownMap[au] = true;
      });
      decorateBleRows();
    } catch (e) {}
  }

  function bindPinRowObserver() {
    if (!document.body || window.__mmPinRowObsBound) return;
    window.__mmPinRowObsBound = true;
    var obs = new MutationObserver(function () {
      if (!decoratingRows) decorateBleRows();
    });
    ["savedBox", "ls"].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) obs.observe(el, { childList: true });
    });
    refreshPairedBadges();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindPinRowObserver);
  } else {
    bindPinRowObserver();
  }
  setInterval(refreshPairedBadges, 5000);
})();
"""

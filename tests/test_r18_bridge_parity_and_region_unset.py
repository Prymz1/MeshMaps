import base64
import io
import json
import os
import sys
import time
import unittest

from meshtastic.protobuf import channel_pb2, localonly_pb2, mesh_pb2

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge_test_helper import REPO_ROOT, load_bridge_modules


class _InProcessSock:
    def __init__(self, raw_req: bytes):
        self._rfile = io.BytesIO(raw_req)
        self.wfile = io.BytesIO()

    def settimeout(self, timeout):
        pass

    def makefile(self, mode, *args, **kwargs):
        return self._rfile if "r" in mode else self.wfile

    def sendall(self, data):
        self.wfile.write(data)

    def close(self):
        pass


class _MockLocalNode:
    def __init__(self):
        ch0 = channel_pb2.Channel()
        ch0.index = 0
        ch0.role = 1
        ch0.settings.name = "LongFast"
        ch0.settings.psk = b"\x01"
        self.channels = [ch0]
        self.localConfig = localonly_pb2.LocalConfig()
        self.moduleConfig = localonly_pb2.LocalModuleConfig()
        self.written_configs = []
        self.reboot_calls = []

    def beginSettingsTransaction(self):
        pass

    def commitSettingsTransaction(self):
        pass

    def writeConfig(self, section):
        self.written_configs.append(section)

    def reboot(self, secs=2):
        self.reboot_calls.append(int(secs))


class _MockIface:
    def __init__(self, my_num=0x13755075, local_node=None):
        self._my_num = int(my_num)
        self.localNode = local_node if local_node is not None else _MockLocalNode()
        self.nodesByNum = {
            self._my_num: {
                "num": self._my_num,
                "user": {"id": f"!{self._my_num:08x}", "shortName": "PRY2", "longName": "Prymz Node 2"},
                "lastHeard": int(time.time()),
            }
        }

    def getMyNodeInfo(self):
        return {"num": self._my_num}


class TestR18BridgeParityAndRegionUnset(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mt, cls.hub = load_bridge_modules()
        cls.hub.wrap_http_handler(cls.mt.MeshMapsHandler)

    def _reset(self):
        with self.mt.lock:
            self.mt.sessions.clear()
            self.mt.active_addr = None
            self.mt.mode = "auto"
            self.mt._last_connect_error = ""
            self.mt._last_connect_error_addr = None
        with self.mt.CACHE._lock:
            self.mt.CACHE.data.clear()
            self.mt.CACHE._dirty = True
        self.mt.CACHE.flush_disk()
        with self.hub._lock:
            self.hub._chat_store.clear()
            self.hub._raw_cfg_by_addr.clear()
            self.hub._ifaces_by_addr.clear()
            self.hub._status_hint.clear()

    def setUp(self):
        self._reset()

    def tearDown(self):
        self._reset()

    def _request(self, method, path, body=None):
        data = json.dumps(body).encode("utf-8") if body is not None else b""
        hdrs = f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n"
        if data:
            hdrs += f"Content-Type: application/json\r\nContent-Length: {len(data)}\r\n"
        hdrs += "Connection: close\r\n\r\n"
        sock = _InProcessSock(hdrs.encode("ascii") + data)
        srv = type("Srv", (), {"server_name": "127.0.0.1", "server_port": 8651})()
        self.mt.MeshMapsHandler(sock, ("127.0.0.1", 55555), srv)
        raw_resp = sock.wfile.getvalue()
        head_b, _, body_b = raw_resp.partition(b"\r\n\r\n")
        code = int(head_b.split(b"\r\n", 1)[0].split()[1])
        return code, json.loads(body_b.decode("utf-8"))

    def _attach(self, iface, addr="DF:55:13:75:50:75", name="Prymz Node 2"):
        with self.mt.lock:
            self.mt.active_addr = addr
            self.mt.sessions[addr] = {
                "iface": iface,
                "info": {"name": name, "address": addr, "type": "ble"},
                "started": time.time(),
            }
        with self.hub._lock:
            self.hub._status_hint["connected"] = True
            self.hub._status_hint["active_addr"] = addr
            self.hub._ifaces_by_addr[addr] = iface

    def test_status_exposes_lora_region_unset_and_clear_on_region_save(self):
        iface = _MockIface()
        self._attach(iface)

        # 1. Unconfigured localConfig and no cache -> None / False, default radio-config region=0
        code, st_none = self._request("GET", "/api/status")
        self.assertEqual(code, 200)
        self.assertIsNone(st_none.get("lora_region"))
        self.assertIsNone(st_none.get("lora_tx_enabled"))
        self.assertFalse(st_none.get("lora_region_unset"))

        code, cfg_def = self._request("GET", "/api/radio-config")
        self.assertEqual(code, 200)
        self.assertEqual((cfg_def.get("config") or {}).get("lora", {}).get("region"), 0)

        # 2. Cached FromRadio LoRa UNSET + non-zero txPower must NOT be clobbered by empty LocalConfig()
        fr = mesh_pb2.FromRadio()
        fr.config.lora.region = 0
        fr.config.lora.tx_enabled = True
        fr.config.lora.tx_power = 22
        with self.mt.CACHE._lock:
            ce = self.mt.CACHE._ensure("DF:55:13:75:50:75")
            ce["configs"]["lora"] = base64.b64encode(fr.SerializeToString()).decode("ascii")

        code, st_cache_unset = self._request("GET", "/api/status")
        self.assertEqual(code, 200)
        self.assertEqual(st_cache_unset.get("lora_region"), 0)
        self.assertEqual(st_cache_unset.get("lora_tx_enabled"), True)
        self.assertTrue(st_cache_unset.get("lora_region_unset"))

        code, cfg_cached = self._request("GET", "/api/radio-config")
        self.assertEqual(code, 200)
        lora_cached = (cfg_cached.get("config") or {}).get("lora") or {}
        self.assertEqual(lora_cached.get("region"), 0)
        self.assertEqual(lora_cached.get("txPower"), 22)

        # 3. Live localConfig.lora with UNSET (0)
        with self.mt.CACHE._lock:
            self.mt.CACHE.data.clear()
        iface.localNode.localConfig.lora.region = 0
        iface.localNode.localConfig.lora.tx_enabled = True
        code, st_live_unset = self._request("GET", "/api/status")
        self.assertEqual(code, 200)
        self.assertEqual(st_live_unset.get("lora_region"), 0)
        self.assertEqual(st_live_unset.get("lora_tx_enabled"), True)
        self.assertTrue(st_live_unset.get("lora_region_unset"))

        # 4. 1-tap US (902-928 MHz) recovery via POST /api/radio-config clears unset & triggers reboot
        code, post_res = self._request("POST", "/api/radio-config", {"lora": {"region": 1}, "rebootAfter": True})
        self.assertEqual(code, 200)
        self.assertTrue(post_res.get("ok"))
        self.assertTrue(post_res.get("rebooting"))
        self.assertEqual(iface.localNode.localConfig.lora.region, 1)
        self.assertIn(2, iface.localNode.reboot_calls)

        code, st_us = self._request("GET", "/api/status")
        self.assertEqual(code, 200)
        self.assertEqual(st_us.get("lora_region"), 1)
        self.assertEqual(st_us.get("lora_tx_enabled"), True)
        self.assertFalse(st_us.get("lora_region_unset"))

    def test_switcher_ui_and_bluez_pairing_parity_markers(self):
        for marker in ("swRegionCard", "btnSwSetRegionUs", "setRegionUs", "openLoraCfg", "swNoticeCard"):
            self.assertIn(marker, self.mt.UI_HTML, f"Radio Switcher UI_HTML missing {marker}")

        ui_index = os.path.join(REPO_ROOT, "ui", "index.html")
        with open(ui_index, "r", encoding="utf-8") as f:
            ui_src = f.read()
        self.assertIn("meshmaps-open-config-lora", ui_src)

        pair_py = os.path.join(REPO_ROOT, "bridge", "ble_pin_pair.py")
        with open(pair_py, "r", encoding="utf-8") as f:
            pair_src = f.read()
        self.assertIn("open_win_fn(65.0)", pair_src)
        self.assertIn("await asyncio.wait_for(dev_iface.call_pair(), timeout=50.0)", pair_src)


if __name__ == "__main__":
    unittest.main(verbosity=2)

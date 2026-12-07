import concurrent.futures
import json
import subprocess
import sys
import time
import urllib.request

from meshtastic.protobuf import mesh_pb2, portnums_pb2

UI_BASE = "http://127.0.0.1:8613"
BRIDGE_DIRECT = "http://127.0.0.1:8651"

passed = 0
failed = 0

def record(name: str, ok: bool, detail: str = ""):
    global passed, failed
    if ok:
        passed += 1
        print(f"  [PASS] {name}" + (f" — {detail}" if detail else ""))
    else:
        failed += 1
        print(f"  [FAIL] {name}" + (f" — {detail}" if detail else ""))

def http_req(url: str, method: str = "GET", data: bytes = None, headers: dict = None, timeout: float = 15.0):
    req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
    t0 = time.perf_counter()
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = resp.read()
        ms = (time.perf_counter() - t0) * 1000.0
        return resp.status, dict(resp.headers), body, ms

print("\n================================================================")
print("  MESHMAPS AUTOMATED PRESSURE & END-TO-END VERIFICATION SUITE")
print("================================================================")

# STAGE 1: Containers, Zero-Failover Nginx Upstream & No-Store Cache Headers
print("\n[STAGE 1] Container Health, Exclusive Host Port & Cache-Control Audit")
try:
    ps_out = subprocess.check_output(["docker", "ps", "--format", "{{.Names}}:{{.State}}"], text=True)
    running = {ln.split(":")[0]: ln.split(":")[1] for ln in ps_out.strip().splitlines() if ":" in ln}
    expected = {"meshmaps-ui", "meshmaps-rf", "meshmaps-bridge"}
    record("All 3 Docker containers running", expected.issubset(running.keys()), ", ".join(sorted(running.keys())))
    record("Legacy meshmaps-meshtastic-web absent", "meshmaps-meshtastic-web" not in running, ", ".join(sorted(running.keys())))
except Exception as e:
    record("Docker containers running", False, str(e))

try:
    code, hdrs, _, _ = http_req(f"{UI_BASE}/")
    cc = str(hdrs.get("Cache-Control", hdrs.get("cache-control", "")))
    record("Live Map HTML no-store cache header", code == 200 and "no-store" in cc.lower(), f"Cache-Control={cc}")
    code2, hdrs2, _, _ = http_req(f"{UI_BASE}/mobile-chat.html")
    cc2 = str(hdrs2.get("Cache-Control", hdrs2.get("cache-control", "")))
    record("TacChat HTML no-store cache header", code2 == 200 and "no-store" in cc2.lower(), f"Cache-Control={cc2}")
except Exception as e:
    record("Cache-Control header verification", False, str(e))

# STAGE 2: 60-Request High-Concurrency Burst Across Map, Bridge & TacChat
print("\n[STAGE 2] 60-Request Parallel Concurrency & Lock-Free Status Stress Test")
burst_urls = [
    f"{UI_BASE}/api/status",
    f"{UI_BASE}/api/v1/session",
    f"{UI_BASE}/api/map-state",
    f"{UI_BASE}/api/trace-history",
    f"{UI_BASE}/mesh-connectedness.json",
    f"{UI_BASE}/api/v1/chats",
] * 10

latencies = []
errors = []
with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
    futs = [pool.submit(http_req, f"{u}?_={i}") for i, u in enumerate(burst_urls)]
    for f in concurrent.futures.as_completed(futs):
        try:
            st_code, _, _, ms = f.result()
            if st_code != 200:
                errors.append(f"HTTP {st_code}")
            latencies.append(ms)
        except Exception as e:
            errors.append(str(e))

latencies.sort()
p50 = latencies[len(latencies) // 2] if latencies else 0
p95 = latencies[int(len(latencies) * 0.95)] if latencies else 0
record(
    "60 parallel API requests (0 errors / 0 504s)",
    len(errors) == 0,
    f"ok={len(latencies)}/60, p50={p50:.1f}ms, p95={p95:.1f}ms" + (f", errs={errors[:2]}" if errors else "")
)

# STAGE 3: TacChat & Bridge Session API Check
print("\n[STAGE 3] TacChat & Bridge Session API Verification")
try:
    _, _, sess_raw, _ = http_req(f"{UI_BASE}/api/v1/session")
    sess_after = json.loads(sess_raw.decode("utf-8"))
    _, _, chats_raw, _ = http_req(f"{UI_BASE}/api/v1/chats")
    chats_obj = json.loads(chats_raw.decode("utf-8"))
    record("Session & TacChat APIs healthy", bool(sess_after.get("ok")) and bool(chats_obj.get("ok")), f"chats={len(chats_obj.get('chats') or [])}")
except Exception as e:
    record("TacChat & Bridge Session API Verification", False, str(e))

# STAGE 4: Live 2.4 GHz Wi-Fi / Internet Ping Stability Under API Load
print("\n[STAGE 4] Wi-Fi / Network Coexistence Check Under Rapid Load")
try:
    def run_ping():
        p = subprocess.run(["ping", "-n", "4", "-w", "1500", "1.1.1.1"], capture_output=True, text=True)
        out = p.stdout or ""
        loss_m = "0% loss" in out or "(0% loss)" in out
        return loss_m, out

    # Hammer API 40 times concurrently while pinging external network over Wi-Fi
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        ping_fut = pool.submit(run_ping)
        load_futs = [pool.submit(http_req, f"{UI_BASE}/api/map-state?_={k}") for k in range(40)]
        for lf in load_futs:
            lf.result()
        wifi_ok, ping_txt = ping_fut.result()
    avg_line = [ln.strip() for ln in ping_txt.splitlines() if "Average" in ln]
    record("External network ping 0% packet loss under load", wifi_ok, avg_line[0] if avg_line else "0% loss")
except Exception as e:
    record("External network ping check", False, str(e))

# STAGE 5: RF Connectedness, Past Traces Strictness, BLE PIN UI & Switch Hooks
print("\n[STAGE 5] RF Connectedness, Past Traces Filter, BLE PIN UI & Switch Hooks")
try:
    _, _, mc_raw, _ = http_req(f"{UI_BASE}/mesh-connectedness.json")
    mc = json.loads(mc_raw.decode("utf-8"))
    sc = mc.get("connectedness", {}).get("score", -1)
    record("RF Connectedness Score valid", isinstance(sc, (int, float)) and sc >= 0, f"score={sc}/100 ({mc.get('connectedness', {}).get('tier')})")

    _, _, th_raw, _ = http_req(f"{UI_BASE}/api/trace-history")
    th = json.loads(th_raw.decode("utf-8"))
    traces = th.get("traces", [])
    bad_traces = [t for t in traces if not isinstance(t.get("path"), list) or len(t["path"]) < 2]
    record("Past Traces strictly valid >=2-node paths", len(bad_traces) == 0, f"logged_successful={len(traces)}")

    _, _, pin_raw, _ = http_req(f"{UI_BASE}/bridge/api/pin-ui.js?v=4")
    pin_txt = pin_raw.decode("utf-8", errors="ignore")
    _, _, ps_raw, _ = http_req(f"{UI_BASE}/bridge/api/pair/session")
    ps_obj = json.loads(ps_raw.decode("utf-8"))
    _, _, pin_v5_raw, _ = http_req(f"{UI_BASE}/bridge/api/pin-ui.js?v=5")
    pin_v5_txt = pin_v5_raw.decode("utf-8", errors="ignore")
    record(
        "Two-phase held BLE PIN session API & modal",
        bool(ps_obj.get("ok")) and "api/pair/start" in pin_v5_txt and "openMeshMapsPinModal" in pin_v5_txt,
        f"state={ps_obj.get('state')}, pin_js_bytes={len(pin_v5_raw)}"
    )
    record("Radio Switcher PIN modal + switch postMessage", "mm-pin-modal" in pin_txt and "meshmaps-radio-switched" in pin_txt)

    _, _, html_raw, _ = http_req(f"{UI_BASE}/")
    html_txt = html_raw.decode("utf-8", errors="ignore")
    record("Live Map switch-reload + All-Cached + Traced-Only guards", "_checkAndSyncRadioSwitch" in html_txt and "__mmActiveTracedNodeIds" in html_txt)
    record("Traced/Probing routes UI label & live probing overlay", "Traced/Probing routes" in html_txt and "mm-active-probe-src" in html_txt and "__mmSyncActiveProbingRoute" in html_txt)
except Exception as e:
    record("Feature endpoint verification", False, str(e))

# STAGE 6: Git Repository Cleanliness & Privacy Audit
print("\n[STAGE 6] Git Staged Files & Personal Data Audit")
try:
    tracked = subprocess.check_output(["git", "ls-files"], text=True).splitlines()
    leaked = [f for f in tracked if f.startswith("data/ui/") and not f.endswith(".gitkeep")]
    leaked += [f for f in tracked if f.endswith(".pmtiles") or f == ".env"]
    record("Zero personal runtime data or .env tracked in Git", len(leaked) == 0, f"tracked_files={len(tracked)}")
except Exception as e:
    record("Git audit", False, str(e))

print("\n================================================================")
print(f"  SUMMARY: {passed} PASSED | {failed} FAILED")
print("================================================================\n")
sys.exit(0 if failed == 0 else 1)
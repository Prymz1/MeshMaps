import hashlib
import os
import pathlib
import urllib.request

MESHTASTIC_WEB_URL = os.environ.get(
    "MESHTASTIC_WEB_URL",
    "https://github.com/meshtastic/web/releases/download/v2.8.1/build.tar",
)
MESHTASTIC_WEB_SHA256 = os.environ.get(
    "MESHTASTIC_WEB_SHA256",
    "e889475c79e94d5bef2d3fc679ac3bbbc1d59158e15a48f1a33840361134aee6",
)
SQLITE_WASM_NAME = os.environ.get("SQLITE_WASM_NAME", "sqlite3-DGXXSD5r.wasm")
SQLITE_WASM_URL = os.environ.get(
    "SQLITE_WASM_URL",
    f"https://client.meshtastic.org/{SQLITE_WASM_NAME}",
)
SQLITE_WASM_SHA256 = os.environ.get(
    "SQLITE_WASM_SHA256",
    "2d8049756d9d3765f3afac6eb4766457152fb5f417d2febe2836ee3c2223b3e2",
)


def fetch_and_verify(url: str, dest: pathlib.Path, expected_sha256: str) -> None:
    print(f"[FETCH] Downloading {url} -> {dest}")
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "MeshMaps-Docker-Builder/3.8"},
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = resp.read()
    actual = hashlib.sha256(data).hexdigest().lower()
    if actual != expected_sha256.lower():
        raise RuntimeError(
            f"[FETCH] SHA-256 mismatch for {dest}: expected {expected_sha256}, got {actual}"
        )
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data)
    print(f"[FETCH] Verified {dest} ({len(data)} bytes, sha256={actual[:12]}...)")


def main() -> None:
    fetch_and_verify(
        MESHTASTIC_WEB_URL,
        pathlib.Path("/tmp/meshtastic-web-build.tar"),
        MESHTASTIC_WEB_SHA256,
    )
    fetch_and_verify(
        SQLITE_WASM_URL,
        pathlib.Path(f"/tmp/{SQLITE_WASM_NAME}"),
        SQLITE_WASM_SHA256,
    )


if __name__ == "__main__":
    main()

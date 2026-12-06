import gzip
import hashlib
import pathlib
import re
import shutil
import tarfile
import time
import urllib.request

RELEASE_URL = "https://github.com/meshtastic/web/releases/download/v2.8.1/build.tar"
EXPECTED_TAR_SHA256 = "e889475c79e94d5bef2d3fc679ac3bbbc1d59158e15a48f1a33840361134aee6"
SQLITE_WASM_NAME = "sqlite3-DGXXSD5r.wasm"
SQLITE_WASM_URL = f"https://client.meshtastic.org/{SQLITE_WASM_NAME}"
EXPECTED_WASM_SHA256 = "2d8049756d9d3765f3afac6eb4766457152fb5f417d2febe2836ee3c2223b3e2"

TAR_PATH = pathlib.Path("/tmp/meshtastic-web-build.tar")
WASM_PATH = pathlib.Path(f"/tmp/{SQLITE_WASM_NAME}")
AUTOCONNECT_SRC = pathlib.Path("/tmp/meshmaps-autoconnect.js")
WEBROOT = pathlib.Path("/webroot")


def verify_or_fetch(path: pathlib.Path, url: str, expected_sha256: str, label: str) -> None:
    if not path.exists():
        print(f"[WEBROOT] Downloading {label} from {url}...")
        req = urllib.request.Request(url, headers={"User-Agent": "MeshMaps-Docker-Builder/3.8"})
        with urllib.request.urlopen(req, timeout=60) as resp:
            path.write_bytes(resp.read())
    actual = hashlib.sha256(path.read_bytes()).hexdigest().lower()
    if actual != expected_sha256.lower():
        path.unlink(missing_ok=True)
        raise RuntimeError(f"[WEBROOT] SHA-256 mismatch for {label}: expected {expected_sha256}, got {actual}")
    print(f"[WEBROOT] Verified {label} ({path.stat().st_size} bytes, sha256={actual[:12]}...)")


def gzip_companion(fp: pathlib.Path) -> None:
    if not fp.is_file():
        return
    raw_b = fp.read_bytes()
    for ext in (".br", ".gz", ".zst"):
        sc = fp.parent / (fp.name + ext)
        if sc.exists():
            sc.unlink()
    with gzip.open(fp.parent / (fp.name + ".gz"), "wb", compresslevel=6) as gz:
        gz.write(raw_b)


def main() -> None:
    verify_or_fetch(TAR_PATH, RELEASE_URL, EXPECTED_TAR_SHA256, "meshtastic-web-v2.8.1.tar")
    verify_or_fetch(WASM_PATH, SQLITE_WASM_URL, EXPECTED_WASM_SHA256, SQLITE_WASM_NAME)

    if WEBROOT.exists():
        shutil.rmtree(WEBROOT)
    WEBROOT.mkdir(parents=True, exist_ok=True)

    # 0. Extract pinned @meshtastic/web v2.8.1 build.tar safely (decompressing .gz members, skipping .br/.zst)
    with tarfile.open(TAR_PATH, "r:*") as tf:
        for member in tf.getmembers():
            rel = member.name.lstrip("./")
            if not rel or ".." in pathlib.PurePosixPath(rel).parts:
                continue
            if rel.endswith((".br", ".zst")):
                continue
            is_gz = rel.endswith(".gz")
            out_rel = rel[:-3] if is_gz else rel
            dest = WEBROOT / out_rel
            if member.isdir():
                dest.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                dest.parent.mkdir(parents=True, exist_ok=True)
                fobj = tf.extractfile(member)
                if fobj is not None:
                    raw_bytes = fobj.read()
                    if is_gz:
                        raw_bytes = gzip.decompress(raw_bytes)
                    dest.write_bytes(raw_bytes)

    # Stage SQLite WASM as both hashed filename and sqlite3.wasm (+ .gz companions)
    wasm_hashed = WEBROOT / SQLITE_WASM_NAME
    wasm_plain = WEBROOT / "sqlite3.wasm"
    shutil.copy2(WASM_PATH, wasm_hashed)
    shutil.copy2(WASM_PATH, wasm_plain)
    gzip_companion(wasm_hashed)
    gzip_companion(wasm_plain)

    stamp = str(int(time.time()))
    shutil.copy2(AUTOCONNECT_SRC, WEBROOT / "meshmaps-autoconnect.js")

    sw_kill = (
        "self.addEventListener('install', () => self.skipWaiting());\n"
        "self.addEventListener('activate', (e) => {\n"
        "  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.map((k) => caches.delete(k)))).then(() => self.registration.unregister()));\n"
        "});\n"
    )
    (WEBROOT / "sw.js").write_text(sw_kill, encoding="utf-8", newline="\n")

    # 1. Ensure regional English browser locales (en-US, en-GB, etc.) resolve directly on disk
    locales_dir = WEBROOT / "i18n" / "locales"
    en_dir = locales_dir / "en"
    if en_dir.is_dir():
        for extra_ns in ("deviceConfig.json", "dashboard.json"):
            ns_file = en_dir / extra_ns
            if not ns_file.exists():
                ns_file.write_text("{}\n", encoding="utf-8", newline="\n")
        for alias in ("en-US", "en-GB", "en-CA", "en-AU"):
            alias_dir = locales_dir / alias
            if alias_dir.exists():
                shutil.rmtree(alias_dir)
            shutil.copytree(en_dir, alias_dir)
        for jf in locales_dir.rglob("*.json"):
            gzip_companion(jf)

    # 2. Collect entry + dynamic chunks so the entire ES module graph shares one cache-busted namespace
    chunk_files = []
    for pat in ("index-*.js", "dist-*.js", "maplibre-gl-*.js"):
        for f in sorted(WEBROOT.rglob(pat)):
            if "-mm" not in f.name and f not in chunk_files:
                chunk_files.append(f)

    rename_map = {f.name: f"{f.stem}-mm{stamp}{f.suffix}" for f in chunk_files}
    gzip_targets = [WEBROOT / "index.html", WEBROOT / "meshmaps-autoconnect.js", WEBROOT / "sw.js"]

    for js_file in chunk_files:
        src = js_file.read_text(encoding="utf-8")

        if js_file.name.startswith("index-"):
            # A. Force i18next languageOnly resolution so navigator 'en-US' maps straight to 'en'
            for q in ("`", '"', "'"):
                needle = ".init({backend:{loadPath:" + q + "/i18n/locales/{{lng}}/{{ns}}.json" + q + "}"
                replacement = (
                    ".init({load:"
                    + q
                    + "languageOnly"
                    + q
                    + ",backend:{loadPath:"
                    + q
                    + f"/i18n/locales/{{{{lng}}}}/{{{{ns}}}}.json?v={stamp}"
                    + q
                    + "}"
                )
                if needle in src:
                    src = src.replace(needle, replacement, 1)

            # B. Rewrite Command Menu -> Goto -> Config (`to:"/config"` -> `to:"/settings"`)
            for q in ("`", '"', "'"):
                src = src.replace("to:" + q + "/config" + q, "to:" + q + "/settings" + q)

            # C. Add /config and /config/$tab redirect aliases into TanStack Router
            m_root = re.search(
                r"([A-Za-z0-9_$]+)\(\{getParentRoute:\(\)=>([A-Za-z0-9_$]+),path:`/`,component:[A-Za-z0-9_$]+,loader:\(\)=>([A-Za-z0-9_$]+)\(\{to:`/messages/broadcast/0`,replace:!0\}\)\}\)",
                src,
            )
            m_set = re.search(
                r"([A-Za-z0-9_$]+)=[A-Za-z0-9_$]+\(\{getParentRoute:\(\)=>[A-Za-z0-9_$]+,path:`/settings`,component:([A-Za-z0-9_$]+)\}\)",
                src,
            )
            if m_root and m_set:
                fn_route, var_parent, fn_redir = m_root.groups()
                var_set, comp_set = m_set.groups()
                m_children = re.search(re.escape(var_set) + r"\.addChildren\(\[[^\]]+\]\)", src)
                if m_children:
                    orig_expr = m_children.group(0)
                    alias_routes = (
                        orig_expr
                        + f",{fn_route}({{getParentRoute:()=>{var_parent},path:`/config`,component:{comp_set},beforeLoad:()=>{{throw {fn_redir}({{to:`/settings`,replace:!0}})}}}})"
                        + f",{fn_route}({{getParentRoute:()=>{var_parent},path:`/config/$tab`,component:{comp_set},beforeLoad:()=>{{throw {fn_redir}({{to:`/settings`,replace:!0}})}}}})"
                    )
                    src = src[: m_children.start()] + alias_routes + src[m_children.end() :]

        js_file.write_text(src, encoding="utf-8", newline="\n")
        gzip_targets.append(js_file)

        stamped_src = src
        for old_n, new_n in rename_map.items():
            stamped_src = stamped_src.replace(old_n, new_n)
        stamped_fp = js_file.parent / rename_map[js_file.name]
        stamped_fp.write_text(stamped_src, encoding="utf-8", newline="\n")
        gzip_targets.append(stamped_fp)

    scroll_css = """<style id="mm-meshtastic-scroll-css">
  #mm-web-radio-pill { max-width: calc(100vw - 24px); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>"""

    idx_p = WEBROOT / "index.html"
    html = idx_p.read_text(encoding="utf-8")
    for old_n, new_n in rename_map.items():
        html = html.replace(old_n, new_n)
    html = re.sub(r'<style id="mm-meshtastic-[^"]*">[\s\S]*?</style>\s*', "", html)
    html = re.sub(r"<script[^>]*meshmaps-autoconnect\.js[^>]*></script>\s*", "", html)
    html = re.sub(r"<script[^>]*registerSW\.js[^>]*></script>\s*", "", html)

    inject_block = f'  {scroll_css}\n  <script src="/meshmaps-autoconnect.js?v={stamp}"></script>\n'
    if "<head>" in html:
        html = html.replace("<head>", "<head>\n" + inject_block, 1)
    else:
        html = inject_block + html
    idx_p.write_text(html, encoding="utf-8", newline="\n")

    for fp in gzip_targets:
        gzip_companion(fp)

    print(f"[WEBROOT] Staged pinned @meshtastic/web v2.8.1 + SQLite WASM ({len(rename_map)} chunks + i18n en-US aliases) at stamp {stamp}")


if __name__ == "__main__":
    main()

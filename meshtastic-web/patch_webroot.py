import gzip
import pathlib
import re
import shutil
import time

STAMP = str(int(time.time()))
webroot = pathlib.Path("/webroot")
shutil.copy("/tmp/meshmaps-autoconnect.js", str(webroot / "meshmaps-autoconnect.js"))

sw_kill = (
    "self.addEventListener('install', () => self.skipWaiting());\n"
    "self.addEventListener('activate', (e) => {\n"
    "  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.map((k) => caches.delete(k)))).then(() => self.registration.unregister()));\n"
    "});\n"
)
(webroot / "sw.js").write_text(sw_kill, encoding="utf-8")

# 1. Ensure regional English browser locales (en-US, en-GB, etc.) resolve directly on disk
locales_dir = webroot / "i18n" / "locales"
en_dir = locales_dir / "en"
if en_dir.is_dir():
    for extra_ns in ("deviceConfig.json", "dashboard.json"):
        ns_file = en_dir / extra_ns
        if not ns_file.exists():
            ns_file.write_text("{}\n", encoding="utf-8")
    for alias in ("en-US", "en-GB", "en-CA", "en-AU"):
        alias_dir = locales_dir / alias
        if alias_dir.exists():
            shutil.rmtree(alias_dir)
        shutil.copytree(en_dir, alias_dir)
    # Remove any stale .br/.zst precompressed locale artifacts and rebuild clean .gz files
    for jf in locales_dir.rglob("*.json"):
        raw_j = jf.read_bytes()
        for ext in (".br", ".gz", ".zst"):
            comp_f = pathlib.Path(str(jf) + ext)
            if comp_f.exists():
                comp_f.unlink()
        with gzip.open(str(jf) + ".gz", "wb", compresslevel=6) as gz:
            gz.write(raw_j)

# 2. Collect entry + dynamic chunks so the entire ES module graph shares one cache-busted namespace
chunk_files = []
for pat in ("index-*.js", "dist-*.js", "maplibre-gl-*.js"):
    for f in sorted(webroot.glob(pat)):
        if "-mm" not in f.name and f not in chunk_files:
            chunk_files.append(f)

rename_map = {f.name: f"{f.stem}-mm{STAMP}{f.suffix}" for f in chunk_files}

for js_file in chunk_files:
    src = js_file.read_text(encoding="utf-8")

    if js_file.name.startswith("index-"):
        # A. Force i18next languageOnly resolution so navigator 'en-US' maps straight to 'en'
        for q in ("`", '"', "'"):
            needle = ".init({backend:{loadPath:" + q + "/i18n/locales/{{lng}}/{{ns}}.json" + q + "}"
            replacement = ".init({load:" + q + "languageOnly" + q + ",backend:{loadPath:" + q + f"/i18n/locales/{{{{lng}}}}/{{{{ns}}}}.json?v={STAMP}" + q + "}"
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
                src = src[:m_children.start()] + alias_routes + src[m_children.end():]

    js_file.write_text(src, encoding="utf-8")

    stamped_src = src
    for old_n, new_n in rename_map.items():
        stamped_src = stamped_src.replace(old_n, new_n)
    (webroot / rename_map[js_file.name]).write_text(stamped_src, encoding="utf-8")

scroll_css = """<style id="mm-meshtastic-scroll-css">
  .mm-vscroll {
    overflow-y: auto !important;
    overflow-x: hidden !important;
    overscroll-behavior: contain;
    scrollbar-width: thin;
    scrollbar-color: rgba(148, 163, 184, 0.48) transparent;
  }
  .mm-vscroll::-webkit-scrollbar { width: 6px; height: 6px; }
  .mm-vscroll::-webkit-scrollbar-track { background: transparent; }
  .mm-vscroll::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.45); border-radius: 999px; }
</style>"""

idx_p = webroot / "index.html"
html = idx_p.read_text(encoding="utf-8")
for old_n, new_n in rename_map.items():
    html = html.replace(old_n, new_n)
html = re.sub(r'<style id="mm-meshtastic-[^"]*">[\s\S]*?</style>\s*', "", html)
html = re.sub(r"<script[^>]*meshmaps-autoconnect\.js[^>]*></script>\s*", "", html)
html = re.sub(r"<script[^>]*registerSW\.js[^>]*></script>\s*", "", html)

inject_block = f'  {scroll_css}\n  <script src="/meshmaps-autoconnect.js?v={STAMP}"></script>\n'
if "<head>" in html:
    html = html.replace("<head>", "<head>\n" + inject_block, 1)
else:
    html = inject_block + html
idx_p.write_text(html, encoding="utf-8")

to_gzip = ["index.html", "meshmaps-autoconnect.js", "sw.js"] + list(rename_map.keys()) + list(rename_map.values())
for name in to_gzip:
    fp = webroot / name
    if not fp.exists():
        continue
    raw_b = fp.read_bytes()
    for ext in (".br", ".gz", ".zst"):
        sc = webroot / (name + ext)
        if sc.exists():
            sc.unlink()
    with gzip.open(webroot / (name + ".gz"), "wb", compresslevel=6) as gz:
        gz.write(raw_b)
print(f"[WEBROOT] Built stamped bundle set ({len(rename_map)} chunks + i18n en-US aliases) at stamp {STAMP}")

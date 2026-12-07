#!/usr/bin/env python3
"""Synchronize and validate MeshMaps GitHub Wiki markdown sources.

Keeps repo-tracked `wiki/*.md` pages synchronized with `VERSION` and the
highlights sections in `README.md`, enforces UTF-8 (no BOM) and LF line
endings, validates internal `[[Page]]` links, and blocks accidental leaks of
private hardware/network identifiers.
"""

from __future__ import annotations

import argparse
import pathlib
import re
import sys

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent

HIGHLIGHTS_START = "<!-- AUTO-RELEASE-HIGHLIGHTS:START -->"
HIGHLIGHTS_END = "<!-- AUTO-RELEASE-HIGHLIGHTS:END -->"

FORBIDDEN_TOKENS = (
    "100.91.10.91",
    "kylesraspberrypi",
    "flaherty_nas",
    "prymz@100",
    "c:\\users\\prymz",
    "c:/users/prymz",
    "8b2a",
    "3cf0",
    "e7:97:8e",
    "44:b1:76",
)

WIKILINK_RE = re.compile(r"\[\[([^\]]+)\]\]")


def read_version(version_file: pathlib.Path) -> str:
    raw = version_file.read_text(encoding="utf-8-sig").strip().lstrip("vV")
    if not re.fullmatch(r"\d+\.\d+\.\d+", raw):
        raise ValueError(f"Invalid semantic version in {version_file}: {raw!r}")
    return f"v{raw}"


def extract_highlights_block(readme_text: str, version_tag: str) -> str:
    """Extract Highlights & Previous Highlights bullets from README.md."""
    lines = readme_text.replace("\r\n", "\n").splitlines()
    sections: list[tuple[str, list[str]]] = []
    current_heading: str | None = None
    current_bullets: list[str] = []

    for line in lines:
        if line.startswith("## Highlights"):
            if current_heading and current_bullets:
                sections.append((current_heading, current_bullets))
            current_heading = "### " + line[3:].strip()
            current_bullets = []
            continue
        if line.startswith("## Previous Highlights"):
            if current_heading and current_bullets:
                sections.append((current_heading, current_bullets))
            current_heading = "### " + line[3:].strip()
            current_bullets = []
            continue
        if current_heading is not None:
            if line.startswith("## ") or line.strip() == "---":
                if current_bullets:
                    sections.append((current_heading, current_bullets))
                current_heading = None
                current_bullets = []
                continue
            stripped = line.rstrip()
            if stripped:
                current_bullets.append(stripped)

    if current_heading and current_bullets:
        sections.append((current_heading, current_bullets))

    out_lines = [
        HIGHLIGHTS_START,
        f"## ✨ Release Highlights (`{version_tag}` & Recent)",
    ]
    for heading, bullets in sections:
        out_lines.append("")
        out_lines.append(heading)
        out_lines.extend(bullets)
    if not sections:
        out_lines.append("")
        out_lines.append(f"* See [README.md](https://github.com/Prymz1/MeshMaps/blob/main/README.md) for `{version_tag}` release highlights.")
    out_lines.append(HIGHLIGHTS_END)
    return "\n".join(out_lines)


def _stamp_version(name: str, text: str, version_tag: str) -> str:
    if name == "_Sidebar.md":
        text = re.sub(
            r"^(###\s*📡\s*MeshMaps\s+`)v?\d+\.\d+\.\d+(`.*)$",
            rf"\g<1>{version_tag}\2",
            text,
            flags=re.MULTILINE,
        )
        text = re.sub(
            r"^(\*\s*\[📱\s*Android\s+`\.apk`\s*\(`)v?\d+\.\d+\.\d+(`\)\].*)$",
            rf"\g<1>{version_tag}\2",
            text,
            flags=re.MULTILINE,
        )
    elif name == "Home.md":
        text = re.sub(
            r"^(#\s*📡\s*MeshMaps Wiki\s*\(`)v?\d+\.\d+\.\d+(`\)\s*)$",
            rf"\g<1>{version_tag}\2",
            text,
            flags=re.MULTILINE,
        )
    elif name == "Android-Standalone-App.md":
        text = re.sub(
            r"^(#\s*📱\s*Android Standalone App\s*\(`)v?\d+\.\d+\.\d+(`\)\s*)$",
            rf"\g<1>{version_tag}\2",
            text,
            flags=re.MULTILINE,
        )
    elif name == "Tactical-Client-&-Chat.md":
        text = re.sub(
            r"^(#\s*💬\s*Tactical Client & Chat\s*\(`)v?\d+\.\d+\.\d+(`\)\s*)$",
            rf"\g<1>{version_tag}\2",
            text,
            flags=re.MULTILINE,
        )
    elif name == "Community-&-Support.md":
        text = re.sub(
            r"(Installed version\s*\(`)v?\d+\.\d+\.\d+(`\))",
            rf"\g<1>{version_tag}\2",
            text,
        )
    return text


def render_wiki(
    wiki_dir: pathlib.Path,
    readme_file: pathlib.Path,
    version_file: pathlib.Path,
) -> dict[str, str]:
    version_tag = read_version(version_file)
    readme_text = readme_file.read_text(encoding="utf-8-sig")
    highlights_block = extract_highlights_block(readme_text, version_tag)

    rendered: dict[str, str] = {}
    md_files = sorted(wiki_dir.glob("*.md"))
    if not md_files:
        raise FileNotFoundError(f"No markdown files found in {wiki_dir}")

    for path in md_files:
        text = path.read_text(encoding="utf-8-sig").replace("\r\n", "\n").replace("\r", "\n")
        text = _stamp_version(path.name, text, version_tag)
        if path.name == "Home.md":
            pattern = re.compile(
                re.escape(HIGHLIGHTS_START) + r".*?" + re.escape(HIGHLIGHTS_END),
                flags=re.DOTALL,
            )
            if not pattern.search(text):
                raise ValueError(f"{path} is missing {HIGHLIGHTS_START} ... {HIGHLIGHTS_END} markers")
            text = pattern.sub(lambda _m: highlights_block, text, count=1)
        if not text.endswith("\n"):
            text += "\n"
        rendered[path.name] = text
    return rendered


def validate_rendered(rendered: dict[str, str]) -> list[str]:
    errors: list[str] = []
    available_pages = {name[:-3] for name in rendered if name.endswith(".md")}

    for name, text in rendered.items():
        lowered = text.lower()
        for token in FORBIDDEN_TOKENS:
            if token in lowered:
                errors.append(f"{name}: contains forbidden private token {token!r}")

        for match in WIKILINK_RE.finditer(text):
            target = match.group(1).split("|", 1)[0].split("#", 1)[0].strip()
            if not target:
                continue
            slug = re.sub(r"\s+", "-", target)
            if slug not in available_pages:
                errors.append(f"{name}: broken wikilink [[{match.group(1)}]] (expected {slug}.md)")

    return errors


def check_disk_hygiene(wiki_dir: pathlib.Path, rendered: dict[str, str]) -> list[str]:
    errors: list[str] = []
    for name, expected in rendered.items():
        path = wiki_dir / name
        raw = path.read_bytes()
        if raw.startswith(b"\xef\xbb\xbf"):
            errors.append(f"{name}: contains UTF-8 BOM")
        if b"\r" in raw:
            errors.append(f"{name}: contains CR/CRLF line endings")
        if raw.decode("utf-8") != expected:
            errors.append(f"{name}: out of sync with VERSION/README.md (run scripts/sync_wiki.py --in-place)")
    return errors


def write_rendered(target_dir: pathlib.Path, rendered: dict[str, str]) -> None:
    target_dir.mkdir(parents=True, exist_ok=True)
    for name, text in rendered.items():
        out_path = target_dir / name
        out_path.write_bytes(text.encode("utf-8"))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Sync and validate MeshMaps GitHub Wiki docs.")
    parser.add_argument("--wiki-dir", type=pathlib.Path, default=REPO_ROOT / "wiki")
    parser.add_argument("--readme", type=pathlib.Path, default=REPO_ROOT / "README.md")
    parser.add_argument("--version-file", type=pathlib.Path, default=REPO_ROOT / "VERSION")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--in-place", action="store_true", help="Update --wiki-dir files in place.")
    mode.add_argument("--render-dir", type=pathlib.Path, help="Render validated wiki files into an output folder.")
    mode.add_argument("--check", action="store_true", help="Verify --wiki-dir matches rendered output and passes hygiene.")
    args = parser.parse_args(argv)

    rendered = render_wiki(args.wiki_dir, args.readme, args.version_file)
    errors = validate_rendered(rendered)
    if args.check:
        errors.extend(check_disk_hygiene(args.wiki_dir, rendered))
    if errors:
        for err in errors:
            print(f"[ERROR] {err}", file=sys.stderr)
        return 1

    if args.in_place:
        write_rendered(args.wiki_dir, rendered)
        print(f"[OK] Synchronized {len(rendered)} wiki pages in {args.wiki_dir}")
    elif args.render_dir:
        write_rendered(args.render_dir, rendered)
        print(f"[OK] Rendered {len(rendered)} wiki pages to {args.render_dir}")
    else:
        print(f"[OK] Verified {len(rendered)} wiki pages in {args.wiki_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

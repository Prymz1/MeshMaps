import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
SYNC_SCRIPT = REPO_ROOT / "scripts" / "sync_wiki.py"


class TestWikiSync(unittest.TestCase):
    def test_live_wiki_passes_sync_check(self):
        proc = subprocess.run(
            [sys.executable, str(SYNC_SCRIPT), "--check"],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
        )
        self.assertEqual(
            proc.returncode,
            0,
            f"scripts/sync_wiki.py --check failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}",
        )

    def test_version_and_highlights_sync_in_temp_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = pathlib.Path(tmp)
            wiki_dir = tmp_path / "wiki"
            shutil.copytree(REPO_ROOT / "wiki", wiki_dir)
            version_file = tmp_path / "VERSION"
            version_file.write_text("3.9.9\n", encoding="utf-8", newline="\n")
            readme_file = tmp_path / "README.md"
            readme_file.write_text(
                "# MeshMaps\n\n"
                "## Highlights (`v3.9.9`)\n\n"
                "* **Synthetic Feature:** Automated wiki sync test bullet.\n\n"
                "## Previous Highlights (`v3.9.2`)\n\n"
                "* **Older Feature:** Retained cleanly.\n\n"
                "---\n",
                encoding="utf-8",
                newline="\n",
            )

            proc_in = subprocess.run(
                [
                    sys.executable,
                    str(SYNC_SCRIPT),
                    "--wiki-dir",
                    str(wiki_dir),
                    "--readme",
                    str(readme_file),
                    "--version-file",
                    str(version_file),
                    "--in-place",
                ],
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc_in.returncode, 0, proc_in.stdout + proc_in.stderr)

            for fname in (
                "_Sidebar.md",
                "Home.md",
                "Android-Standalone-App.md",
                "Tactical-Client-&-Chat.md",
                "Community-&-Support.md",
            ):
                content = (wiki_dir / fname).read_text(encoding="utf-8")
                self.assertIn("v3.9.9", content, f"{fname} should be bumped to v3.9.9")

            home_txt = (wiki_dir / "Home.md").read_text(encoding="utf-8")
            self.assertIn("Synthetic Feature:", home_txt)
            self.assertIn("Older Feature:", home_txt)

            proc_chk = subprocess.run(
                [
                    sys.executable,
                    str(SYNC_SCRIPT),
                    "--wiki-dir",
                    str(wiki_dir),
                    "--readme",
                    str(readme_file),
                    "--version-file",
                    str(version_file),
                    "--check",
                ],
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc_chk.returncode, 0, proc_chk.stdout + proc_chk.stderr)

    def test_broken_wikilink_and_private_token_fail_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = pathlib.Path(tmp)
            wiki_dir = tmp_path / "wiki"
            shutil.copytree(REPO_ROOT / "wiki", wiki_dir)
            version_file = tmp_path / "VERSION"
            version_file.write_bytes((REPO_ROOT / "VERSION").read_bytes())
            readme_file = tmp_path / "README.md"
            readme_file.write_bytes((REPO_ROOT / "README.md").read_bytes())

            notes_path = wiki_dir / "Offline-Maps-&-Routing.md"
            orig = notes_path.read_text(encoding="utf-8")

            # Broken wikilink must fail --check
            notes_path.write_text(orig + "\nSee [[Missing Wiki Page]].\n", encoding="utf-8", newline="\n")
            proc_bad_link = subprocess.run(
                [
                    sys.executable,
                    str(SYNC_SCRIPT),
                    "--wiki-dir",
                    str(wiki_dir),
                    "--readme",
                    str(readme_file),
                    "--version-file",
                    str(version_file),
                    "--check",
                ],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(proc_bad_link.returncode, 0)
            self.assertIn("broken wikilink", proc_bad_link.stderr)

            # Leaked private Tailscale IP or MAC must fail --check
            notes_path.write_text(orig + "\nPrivate node 100.91.10.91 at e7:97:8e.\n", encoding="utf-8", newline="\n")
            proc_leak = subprocess.run(
                [
                    sys.executable,
                    str(SYNC_SCRIPT),
                    "--wiki-dir",
                    str(wiki_dir),
                    "--readme",
                    str(readme_file),
                    "--version-file",
                    str(version_file),
                    "--check",
                ],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(proc_leak.returncode, 0)
            self.assertIn("forbidden private token", proc_leak.stderr)

    def test_wiki_automation_files_and_line_endings(self):
        lf_files = [
            REPO_ROOT / ".github" / "workflows" / "wiki-sync.yml",
            REPO_ROOT / ".github" / "workflows" / "docker-publish.yml",
            REPO_ROOT / ".dockerignore",
            REPO_ROOT / "AGENTS.md",
            REPO_ROOT / "scripts" / "sync_wiki.py",
            REPO_ROOT / "scripts" / "git-hooks" / "pre-commit",
            REPO_ROOT / "tests" / "test_r15_wiki_sync.py",
        ]
        for path in lf_files:
            self.assertTrue(path.is_file(), f"Missing required file: {path}")
            raw = path.read_bytes()
            self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), f"{path} must not have UTF-8 BOM")
            self.assertNotIn(b"\r", raw, f"{path} must use LF line endings")

        # tag_release.ps1 must stay CRLF and without BOM
        tag_ps1 = (REPO_ROOT / "scripts" / "tag_release.ps1").read_bytes()
        self.assertFalse(tag_ps1.startswith(b"\xef\xbb\xbf"), "tag_release.ps1 must not have UTF-8 BOM")
        self.assertIn(b"\r\n", tag_ps1, "tag_release.ps1 must preserve CRLF line endings")
        self.assertIn(b"sync_wiki.py", tag_ps1)

        dockerignore = (REPO_ROOT / ".dockerignore").read_text(encoding="utf-8")
        self.assertIn("wiki", dockerignore.splitlines())

        docker_pub = (REPO_ROOT / ".github" / "workflows" / "docker-publish.yml").read_text(encoding="utf-8")
        self.assertIn('"wiki/**"', docker_pub)
        self.assertIn('".github/workflows/wiki-sync.yml"', docker_pub)

        wiki_wf = (REPO_ROOT / ".github" / "workflows" / "wiki-sync.yml").read_text(encoding="utf-8")
        self.assertEqual(
            sum(1 for ln in wiki_wf.splitlines() if ln.rstrip() == "  push:"),
            1,
            "wiki-sync.yml must have exactly one push: mapping key under on:",
        )
        self.assertIn("persist-credentials: false", wiki_wf)


if __name__ == "__main__":
    unittest.main()

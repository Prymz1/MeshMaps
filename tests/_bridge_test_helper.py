import atexit
import os
import shutil
import sys
import tempfile

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
BRIDGE_DIR = os.path.join(REPO_ROOT, "bridge")

_TEST_DATA_DIR = None


def _cleanup_test_dir():
    global _TEST_DATA_DIR
    if _TEST_DATA_DIR and os.path.isdir(_TEST_DATA_DIR):
        shutil.rmtree(_TEST_DATA_DIR, ignore_errors=True)
        _TEST_DATA_DIR = None


def load_bridge_modules():
    """Import mesh_talker & meshweb_hub isolated in a temp MESHMAPS_DATA_DIR."""
    global _TEST_DATA_DIR
    if "mesh_talker" in sys.modules:
        return sys.modules["mesh_talker"], sys.modules["meshweb_hub"]

    if _TEST_DATA_DIR is None:
        _TEST_DATA_DIR = tempfile.mkdtemp(prefix="mm_bridge_test_")
        atexit.register(_cleanup_test_dir)

    os.environ["MESHMAPS_DATA_DIR"] = _TEST_DATA_DIR
    os.environ["MESHMAPS_BRIDGE_LOG"] = os.path.join(_TEST_DATA_DIR, "test_bridge.log")
    os.environ["MESHMAPS_RUNTIME"] = "host"
    os.environ["MESHMAPS_DISABLE_SELF_UPDATE"] = "1"

    if BRIDGE_DIR not in sys.path:
        sys.path.insert(0, BRIDGE_DIR)

    orig_stdout = sys.stdout
    orig_stderr = sys.stderr
    try:
        import mesh_talker
        import meshweb_hub
    finally:
        # Keep unittest / test runner stdout & stderr intact instead of _Tee
        sys.stdout = orig_stdout
        sys.stderr = orig_stderr

    return mesh_talker, meshweb_hub

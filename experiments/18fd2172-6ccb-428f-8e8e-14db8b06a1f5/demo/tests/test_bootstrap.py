"""Exercise the check entrypoint with no curl, Python or Docker on PATH.

Network and uv are fake here. The real cold Node download is a separate manual
reproduction; these tests catch the runner regression without recursive pytest.
"""
import io
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tarfile

import pytest

DEMO = Path(__file__).resolve().parents[1]


def shell_environment(tmp_path):
    binaries = tmp_path / "bin"
    binaries.mkdir()
    for name in ("sh", "dirname", "uname", "mkdir", "mktemp", "tar", "gzip", "cp", "rm"):
        source = shutil.which(name)
        assert source, f"Required POSIX bootstrap utility missing: {name}"
        (binaries / name).symlink_to(source)
    env = {**os.environ, "PATH": str(binaries), "XDG_CACHE_HOME": str(tmp_path / "cache"),
           "TMPDIR": str(tmp_path), "BOOTSTRAP_TRACE": str(tmp_path / "trace")}
    return binaries, env


@pytest.mark.parametrize("sync_exit", [0, 23])
def test_cold_bootstrap_without_curl_python_or_docker(tmp_path, sync_exit):
    binaries, env = shell_environment(tmp_path)
    architecture = {"x86_64": "x86_64", "aarch64": "aarch64"}[platform.machine()]
    archive = tmp_path / "fixture.tar.gz"
    # Fake uv records execution and makes failed dependency setup observable.
    script = (f'#!/bin/sh\nprintf "%s\\n" "$*" >> "$BOOTSTRAP_TRACE"\n'
              f'if [ "$1" = sync ]; then exit {sync_exit}; fi\n').encode()
    with tarfile.open(archive, "w:gz") as output:
        entry = tarfile.TarInfo(f"uv-{architecture}-unknown-linux-gnu/uv")
        entry.mode = 0o755
        entry.size = len(script)
        output.addfile(entry, io.BytesIO(script))
    env["BOOTSTRAP_ARCHIVE"] = str(archive)
    node = binaries / "node"
    node.write_text('#!/bin/sh\ncp "$BOOTSTRAP_ARCHIVE" "$3"\n')
    node.chmod(0o755)
    result = subprocess.run(["sh", str(DEMO / "check.sh")], env=env,
                            capture_output=True, text=True, timeout=15)
    assert result.returncode == sync_exit, result.stderr
    trace = Path(env["BOOTSTRAP_TRACE"]).read_text().splitlines()
    assert trace[0].startswith("sync ") and "--python 3.12.12 --frozen" in trace[0]
    if sync_exit:
        assert len(trace) == 1, "Tests must not run after failed dependency installation"
    else:
        assert len(trace) == 2 and "--frozen pytest -q" in trace[1]
    assert not list(tmp_path.glob("tmp.*")), "Bootstrap temporary directory leaked"


def test_cold_bootstrap_without_any_downloader_fails_clearly(tmp_path):
    _, env = shell_environment(tmp_path)
    result = subprocess.run(["sh", str(DEMO / "check.sh")], env=env,
                            capture_output=True, text=True, timeout=15)
    assert result.returncode == 1
    assert "Cold bootstrap needs Node.js >=16, curl, or wget" in result.stderr
    assert not Path(env["BOOTSTRAP_TRACE"]).exists()
    assert not list(tmp_path.glob("tmp.*"))

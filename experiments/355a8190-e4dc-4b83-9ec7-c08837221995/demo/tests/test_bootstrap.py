"""Entrypoint regressions; no recursive pytest or network in these subprocesses.

The full suite independently exercises real HTTP/MCP. Here a fake image-local
interpreter makes missing installation and test failures observable.
"""
import os
from pathlib import Path
import shutil
import subprocess

import pytest

DEMO = Path(__file__).resolve().parents[1]


def shell_environment(tmp_path):
    binaries = tmp_path / "bin"
    binaries.mkdir()
    for name in ("sh", "dirname"):
        source = shutil.which(name)
        assert source, f"Required image utility missing: {name}"
        (binaries / name).symlink_to(source)
    root = tmp_path / "demo"
    root.mkdir()
    shutil.copyfile(DEMO / "check.sh", root / "check.sh")
    env = {**os.environ, "PATH": str(binaries), "CHECK_TRACE": str(tmp_path / "trace")}
    return root, env


@pytest.mark.parametrize("test_exit", [0, 23])
def test_preinstalled_python_without_host_downloaders(tmp_path, test_exit):
    root, env = shell_environment(tmp_path)
    python = root / ".venv" / "bin" / "python"
    python.parent.mkdir(parents=True)
    python.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$CHECK_TRACE"\n'
                      f'exit {test_exit}\n')
    python.chmod(0o755)
    result = subprocess.run(["sh", str(root / "check.sh"), "-k", "contract"],
                            env=env, capture_output=True, text=True, timeout=15)
    assert result.returncode == test_exit, result.stderr
    assert Path(env["CHECK_TRACE"]).read_text().splitlines() == [
        "-m", "pytest", "-q", str(root / "tests"), "-k", "contract"]


def test_missing_image_environment_fails_clearly(tmp_path):
    root, env = shell_environment(tmp_path)
    result = subprocess.run(["sh", str(root / "check.sh")], env=env,
                            capture_output=True, text=True, timeout=15)
    assert result.returncode == 1
    assert "Missing image Python environment" in result.stderr
    assert not Path(env["CHECK_TRACE"]).exists()
    assert not (root / ".venv").exists(), "Entrypoint must not bootstrap dependencies"

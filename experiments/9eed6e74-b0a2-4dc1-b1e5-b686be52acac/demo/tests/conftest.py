import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import threading
import time

import httpx
import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
OPERATOR_KEY = secrets.token_urlsafe(32)  # Test-process credential, never a deployment secret.


@pytest.fixture
def server(tmp_path, request):
    """Real loopback HTTP, reserved ephemeral socket, always reap the child."""
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        sock.listen(128)
        origin = f"http://127.0.0.1:{sock.getsockname()[1]}"
        env = dict(os.environ, SHOP_ORIGIN=origin, EXPERIMENT_TEST_CONTROLS="1")
        env.pop("INTEGRATOR_API_KEY", None)
        if getattr(request, "param", "configured") == "configured":
            env["INTEGRATOR_API_KEY"] = OPERATOR_KEY
        for name in ("LLM_API_KEY", "DEEPSEEK_API_KEY", "LLM_BASE_URL", "LLM_MODEL"):
            env.pop(name, None)
        with (tmp_path / "server.log").open("w+") as log:
            proc = subprocess.Popen([sys.executable, "-m", "uvicorn", "app:app", "--fd", str(sock.fileno()),
                                     "--no-access-log", "--log-level", "warning"],
                                    cwd=ROOT, env=env, pass_fds=(sock.fileno(),), stdout=log, stderr=log)
            try:
                deadline = time.monotonic() + 20
                with httpx.Client(timeout=.5, trust_env=False) as client:
                    while time.monotonic() < deadline:
                        if proc.poll() is not None:
                            log.seek(0)
                            pytest.fail(f"server startup failed: {log.read()}")
                        try:
                            if client.get(origin + "/health").status_code == 200:
                                break
                        except httpx.HTTPError:
                            pass
                        threading.Event().wait(.05)
                    else:
                        pytest.fail("server did not become healthy within 20 seconds")
                yield origin
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)

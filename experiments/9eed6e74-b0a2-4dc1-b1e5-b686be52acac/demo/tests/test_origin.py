"""ASGI boundary observations: proxy headers are untrusted, origin is configuration."""
import pytest
from fastapi.testclient import TestClient
from app import create_app


def test_gateway_origin_and_untrusted_forwarded(monkeypatch):
    monkeypatch.setenv('PUBLIC_ORIGIN', 'https://public.example')
    with TestClient(create_app(), base_url='http://backend:8080') as client:
        # The ASGI peer sees HTTP, the proxy-supplied host/proto are deliberately not trusted.
        headers = {'Origin': 'https://public.example', 'Host': 'backend:8080',
                   'Forwarded': 'proto=https;host=public.example',
                   'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'public.example'}
        r = client.post('/sessions/buyer', headers=headers, json={})
        assert r.status_code == 200 and r.json()['role'] == 'buyer'
        assert r.json()['mcp_bearer'] and 'Secure' in r.headers['set-cookie']
        for path, body in [('/integrations/generate', {'variant':'A','mode':'fake'}),
                           ('/integrations/fake/confirm', {'plan_digest':'x','openapi_hash':'x'}),
                           ('/integrations/fake/revise', {'plan':{}})]:
            assert client.post(path, headers={**headers, 'X-Demo-Action':'1'}, json=body).status_code == 403
        r = client.post('/sessions/buyer', headers={**headers, 'Origin':'https://evil.example'}, json={})
        assert r.status_code == 403 and r.json()['detail'] == 'cross-origin mutation rejected'
        r = client.post('/sessions/buyer', headers={**headers, 'Origin':'https://evil.example',
                        'Forwarded':'proto=https;host=evil.example', 'X-Forwarded-Host':'evil.example'}, json={})
        assert r.status_code == 403


def test_no_configuration_does_not_trust_forwarded(monkeypatch):
    monkeypatch.delenv('PUBLIC_ORIGIN', raising=False)
    with TestClient(create_app(), base_url='http://backend:8080') as client:
        r = client.post('/sessions/buyer', headers={'Origin':'https://evil.example',
          'Forwarded':'proto=https;host=evil.example', 'X-Forwarded-Proto':'https',
          'X-Forwarded-Host':'evil.example'}, json={})
        assert r.status_code == 403 and r.json()['detail'] == 'cross-origin mutation rejected'


@pytest.mark.parametrize('bad', ['https://x/path', 'https://user@x', 'https://x?y', 'null'])
def test_invalid_configuration_fails_closed(monkeypatch, bad):
    monkeypatch.setenv('PUBLIC_ORIGIN', bad)
    with pytest.raises(ValueError):
        create_app()


@pytest.mark.parametrize("configure_public_origin", [False, True])
def test_real_tls_reverse_proxy_buyer(tmp_path, configure_public_origin):
    import http.server
    import os
    import socket
    import ssl
    import subprocess
    import sys
    import threading
    import time
    import httpx
    from pathlib import Path
    cert, key = tmp_path / 'cert.pem', tmp_path / 'key.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                    '-keyout', str(key), '-out', str(cert), '-days', '1',
                    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], check=True, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, timeout=20)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0)); sock.listen(128)
        backend = f'http://127.0.0.1:{sock.getsockname()[1]}'
        class Proxy(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers.get('content-length', '0')))
                headers = {
                    'Origin': self.headers['Origin'],
                    'Host': self.headers['Host'],
                    'X-Forwarded-Proto': 'https',
                    'X-Forwarded-Host': self.headers['Host'],
                }
                if 'Cookie' in self.headers:
                    headers['Cookie'] = self.headers['Cookie']
                with httpx.Client(trust_env=False, timeout=5) as client:
                    response = client.post(backend + self.path, content=body, headers=headers)
                self.send_response(response.status_code)
                for name in ('content-type', 'set-cookie'):
                    if name in response.headers: self.send_header(name, response.headers[name])
                self.end_headers(); self.wfile.write(response.content)
            def log_message(self, *args): pass
        proxy = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Proxy)
        public = f'https://localhost:{proxy.server_port}'
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); context.load_cert_chain(cert, key)
        proxy.socket = context.wrap_socket(proxy.socket, server_side=True)
        env = dict(os.environ, SHOP_ORIGIN=backend)
        if configure_public_origin:
            env['PUBLIC_ORIGIN'] = public
        else:
            env.pop('PUBLIC_ORIGIN', None)
        proc = subprocess.Popen([sys.executable, '-m', 'uvicorn', 'app:app', '--fd', str(sock.fileno()),
                                 '--no-proxy-headers', '--no-access-log'], cwd=Path(__file__).resolve().parents[1],
                                env=env, pass_fds=(sock.fileno(),), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        thread = threading.Thread(target=proxy.serve_forever, daemon=True); thread.start()
        try:
            with httpx.Client(trust_env=False, timeout=1) as client:
                deadline = time.monotonic() + 20
                while True:
                    try:
                        if client.get(backend + '/health').status_code == 200: break
                    except httpx.TransportError: pass
                    if proc.poll() is not None or time.monotonic() > deadline: raise AssertionError('backend did not start')
                    threading.Event().wait(.05)
            with httpx.Client(verify=ssl.create_default_context(cafile=str(cert)), trust_env=False, timeout=5) as client:
                path = public + '/sessions/buyer'
                response = client.post(path, headers={'Origin': public}, json={})
                if not configure_public_origin:
                    assert response.status_code == 403
                    assert response.json() == {'detail': 'cross-origin mutation rejected'}
                    assert 'set-cookie' not in response.headers
                    backend_origin = public.replace('https://', 'http://', 1)
                    control = client.post(path, headers={'Origin': backend_origin}, json={})
                    assert control.status_code == 200 and control.json()['role'] == 'buyer'
                    return
                assert response.status_code == 200 and response.json()['role'] == 'buyer'
                bearer = response.json()['mcp_bearer']
                assert bearer and 'Secure' in response.headers['set-cookie']
                repeated = client.post(path, headers={'Origin': public}, json={})
                assert repeated.status_code == 200
                assert repeated.json() == {'role': 'buyer', 'mcp_bearer': bearer}
                foreign = client.post(path, headers={'Origin': 'https://evil.example'}, json={})
                assert foreign.status_code == 403
                assert foreign.json() == {'detail': 'cross-origin mutation rejected'}
                assert 'set-cookie' not in foreign.headers
        finally:
            proxy.shutdown(); proxy.server_close(); thread.join(timeout=5)
            proc.terminate()
            try: proc.wait(timeout=5)
            except subprocess.TimeoutExpired: proc.kill(); proc.wait(timeout=5)

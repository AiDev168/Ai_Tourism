from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]


def test_apex_origin_routes_admin_spa_and_api_to_authoritative_services():
    origin = (ROOT / "deploy/staging/nginx-apex-v2.conf.template").read_text()
    web = (ROOT / "deploy/staging/nginx-web.conf").read_text()

    assert "server_name hinaa.ir;" in origin
    assert "proxy_pass http://127.0.0.1:18081;" in origin
    assert "location / {" in origin
    assert "location ~* ^/(admin|api/v1/admin" not in origin

    assert "location / {" in web
    assert "try_files $uri $uri/ /index.html;" in web
    assert "location ^~ /api/" in web
    assert "proxy_pass http://api:8000;" in web
    assert "location ~* ^/(admin|api/v1/admin" not in web
    assert "location ~* ^/api/v1/auth/local-owner(/|$)" in web


def test_sensitive_local_owner_and_debug_auth_paths_remain_denied_at_origin():
    origin = (ROOT / "deploy/staging/nginx-apex-v2.conf.template").read_text()
    assert "location ~* ^/api/v1/auth/(otp|debug|local-owner)(/|$)" in origin


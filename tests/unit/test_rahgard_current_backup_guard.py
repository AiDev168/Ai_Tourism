import json
from pathlib import Path
import subprocess
import sys
import hashlib
import hmac
import secrets
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives import hashes, padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/ops"))

from check_rahgard_v2_ledger import (  # noqa: E402
    CURRENT_TARGET_NUMBERS, check_current_0028_snapshot, check_current_0030_snapshot,
    check_current_0031_snapshot, check_current_snapshot, current_0030_migration_blobs, current_migration_blobs,
)
from capture_rahgard_0023_backup import MAX_ENCRYPTED_BYTES, REMOTE, _private_paths  # noqa: E402
from rehearse_rahgard_v2_migrations import (  # noqa: E402
    assert_catalog_preserved,
    decrypt,
    render_guard_inputs,
)
from transfer_rahgard_host_backup import validate_bundle  # noqa: E402


SNAPSHOT = ROOT / "docs/operations/evidence/issue27/R3-live-snapshot-2026-11-25.json"
SNAPSHOT_0030 = ROOT / "docs/operations/evidence/issue27/live-before-g2a-0031.json"


def _source_sha() -> str:
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()


def _manifest() -> dict:
    return json.loads(SNAPSHOT.read_text(encoding="utf-8"))


def _manifest_0030() -> dict:
    return json.loads(SNAPSHOT_0030.read_text(encoding="utf-8"))


def test_current_0023_snapshot_matches_exact_historical_ledger_and_pending_sql():
    report = check_current_snapshot(_manifest(), _source_sha())
    assert report["verified_base_entries"] == 22
    assert [item["id"] for item in report["pending"]] == [
        "0024_partner_review_audit_actions",
        "0025_owner_control_center",
        "0026_platform_reviewer_mfa",
        "0027_server_ai_provider_admin",
        "0028_server_ai_provider_actor_context",
        "0029_server_operator_owner_bootstrap",
    ]
    assert CURRENT_TARGET_NUMBERS == (24, 25, 26, 27, 28, 29)
    assert all(len(item["sha256"]) == 64 for item in report["pending"])


@pytest.mark.parametrize(
    ("path", "value"),
    [
        (("vps", "database", "volume"), "unexpected-volume"),
        (("vps", "database", "name"), "ai_tourism_dev"),
        (("vps", "api_image"), "rahgard-api:other"),
        (("vps", "legacy_release_marker"), "0" * 40),
    ],
)
def test_snapshot_identity_drift_fails_closed(path, value):
    manifest = _manifest()
    target = manifest
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = value
    with pytest.raises(ValueError):
        check_current_snapshot(manifest, _source_sha())


def test_missing_or_changed_ledger_row_fails_closed():
    manifest = _manifest()
    manifest["vps"]["database"]["migration_ledger"].pop()
    with pytest.raises(ValueError, match="exact known 0023 baseline"):
        check_current_snapshot(manifest, _source_sha())


def _manifest_at_0028() -> dict:
    manifest = _manifest()
    blobs = current_migration_blobs(_source_sha())
    rows = manifest["vps"]["database"]["migration_ledger"]
    for number in (24, 25, 26, 27, 28):
        migration_id, source = blobs[number]
        rows.append({"migration_id": migration_id, "sha256": hashlib.sha256(source).hexdigest()})
    manifest["vps"]["api_image"] = "rahgard-api:" + "1" * 40
    manifest["vps"]["web_image"] = "rahgard-web:" + "1" * 40
    manifest["vps"]["release_commit"] = "1" * 40
    return manifest


def test_fresh_0028_snapshot_rehearses_only_0029():
    report = check_current_0028_snapshot(_manifest_at_0028(), _source_sha())
    assert report["verified_base_entries"] == 27
    assert [row["id"] for row in report["pending"]] == ["0029_server_operator_owner_bootstrap"]
    assert len(report["pending"][0]["sha256"]) == 64


def test_0028_snapshot_rejects_mixed_images_and_ledger_drift():
    manifest = _manifest_at_0028()
    manifest["vps"]["web_image"] = "rahgard-web:" + "2" * 40
    with pytest.raises(ValueError, match="runtime image pair"):
        check_current_0028_snapshot(manifest, _source_sha())
    manifest = _manifest_at_0028()
    manifest["vps"]["database"]["migration_ledger"][-1]["sha256"] = "0" * 64
    with pytest.raises(ValueError, match="checksum differs"):
        check_current_0028_snapshot(manifest, _source_sha())
    manifest = _manifest()
    manifest["vps"]["database"]["migration_ledger"][-1]["sha256"] = "0" * 64
    with pytest.raises(ValueError, match="checksum differs"):
        check_current_snapshot(manifest, _source_sha())


def test_current_0030_snapshot_accepts_exact_29_row_ledger_and_only_0031_pending():
    report = check_current_0030_snapshot(_manifest_0030(), _source_sha())
    assert report["verified_base_entries"] == 29
    assert report["pending"][0]["id"] == "0031_mixed_itinerary_provenance"
    assert len(report["pending"][0]["sha256"]) == 64


def test_current_0030_snapshot_rejects_any_row_checksum_or_runtime_drift():
    manifest = _manifest_0030()
    manifest["vps"]["database"]["migration_ledger"][5]["sha256"] = "0" * 64
    with pytest.raises(ValueError, match="checksum differs"):
        check_current_0030_snapshot(manifest, _source_sha())


def _manifest_0031() -> dict:
    manifest = _manifest_0030()
    sha = _source_sha()
    blobs = current_0030_migration_blobs(sha)
    migration_id, source = blobs[31]
    manifest["vps"]["database"]["migration_ledger"].append(
        {"migration_id": migration_id, "sha256": hashlib.sha256(source).hexdigest()}
    )
    manifest["vps"]["release_commit"] = sha
    manifest["vps"]["api_image"] = f"rahgard-api:{sha}"
    manifest["vps"]["web_image"] = f"rahgard-web:{sha}"
    return manifest


def test_current_0031_snapshot_accepts_exact_30_row_ledger_and_only_0032_pending():
    report = check_current_0031_snapshot(_manifest_0031(), _source_sha())
    assert report["verified_base_entries"] == 30
    assert report["pending"][0]["id"] == "0032_ai_gap_fill_proposals"
    migration = (ROOT / "engineering/pilot/sql/032_ai_gap_fill_proposals.sql").read_bytes()
    assert report["pending"][0]["sha256"] == hashlib.sha256(migration).hexdigest()


def test_current_0031_snapshot_rejects_checksum_or_runtime_drift():
    manifest = _manifest_0031()
    manifest["vps"]["database"]["migration_ledger"][-1]["sha256"] = "0" * 64
    with pytest.raises(ValueError, match="checksum differs"):
        check_current_0031_snapshot(manifest, _source_sha())
    manifest = _manifest_0031()
    manifest["vps"]["api_image"] = "rahgard-api:" + "f" * 40
    with pytest.raises(ValueError, match="runtime image pair"):
        check_current_0031_snapshot(manifest, _source_sha())
    manifest = _manifest_0030()
    manifest["vps"]["web_image"] = "rahgard-web:" + "f" * 40
    with pytest.raises(ValueError, match="runtime image pair"):
        check_current_0030_snapshot(manifest, _source_sha())


def test_0031_live_executor_aggregate_probes_are_bound_to_migration_ledger():
    script = (ROOT / "deploy/staging/upgrade-031-mixed-itinerary-provenance.sh").read_text(encoding="utf-8")
    normalized = " ".join(script.split())
    assert (
        "COALESCE((SELECT rtrim(sha256) FROM system.schema_migrations "
        "WHERE migration_id='0031_mixed_itinerary_provenance'),'') FROM system.schema_migrations"
    ) in normalized
    assert (
        "max(migration_id),rtrim((SELECT sha256 FROM system.schema_migrations "
        "WHERE migration_id='0031_mixed_itinerary_provenance')),(SELECT count(*) FROM pg_attribute"
    ) in normalized
    assert "attname='source_snapshot' AND NOT attisdropped) FROM system.schema_migrations" in normalized


def test_0031_guard_accepts_unix_socket_but_rejects_isolated_rehearsal_port():
    migration = (ROOT / "engineering/pilot/sql/031_mixed_itinerary_provenance.sql").read_text(encoding="utf-8")
    normalized = " ".join(migration.split())
    # inet_server_port() is NULL for the production container's local Unix socket;
    # COALESCE permits that verified connection while retaining the isolated-port guard.
    assert "COALESCE(inet_server_port(), 0) <> 55433" in normalized


def test_0032_live_baseline_and_rehearsal_are_pinned_to_exact_0031_to_0032_transition():
    rehearsal = (ROOT / "scripts/ops/rehearse_rahgard_v2_migrations.py").read_text(encoding="utf-8")
    executor = (ROOT / "deploy/staging/upgrade-032-ai-gap-fill-proposals.sh").read_text(encoding="utf-8")
    sql = (ROOT / "engineering/pilot/sql/032_ai_gap_fill_proposals.sql").read_bytes()
    assert hashlib.sha256(sql).hexdigest() == "9fa71c145d4bfb6ed26609b8b9f4629e9413f667546a74a8328c983025d74bb7"
    assert "current_0031 = migration_rows[-1][\"migration_id\"] == \"0031_mixed_itinerary_provenance\"" in rehearsal
    assert "target_numbers = (32,)" in rehearsal
    assert '"before_ledger": [f\'{row["migration_id"]}|{row["sha256"]}\' for row in migration_rows]' in rehearsal
    assert "EXACT_BACKUP_RESTORED_AND_0032_REHEARSED" in executor
    assert "Backup HMAC verification failed" in executor
    assert "ALREADY_APPLIED" in executor and "no_ddl=true" in executor
    assert "0032 differs from the owner-pinned SQL checksum" in executor
    assert "no_restart=true" in executor and "provider_route_unchanged=true" in executor
    assert "docker compose down -v" not in executor.lower()
    assert "drop database" not in executor.lower()


def test_backup_stream_is_bound_to_exact_topology_and_read_only_snapshot():
    assert "rahgard-staging-db-1" in REMOTE
    assert "rahgard_staging_pgdata" in REMOTE
    assert "default_transaction_read_only=on" in REMOTE
    assert "pg_dump" in REMOTE and "system.schema_migrations" in REMOTE
    assert "rahgard-pilot-db" not in REMOTE
    assert MAX_ENCRYPTED_BYTES == 1024 * 1024 * 1024
    # OpenSSL -pass fd consumes the same ASCII-hex passphrase persisted by the
    # verifier; raw bytes.fromhex() would produce an undecryptable archive.
    assert "password = PASSPHRASE_HEX.encode('ascii')" in REMOTE
    assert "assert len(password) == 64" in REMOTE


def test_guard_renderer_allows_colon_string_literals_but_rejects_unknown_psql_variables():
    source = b"\\getenv migration_hash RAHGARD_PILOT_MIGRATION_0031_SHA256\nSELECT ':'::text, :'migration_hash';"
    rendered = render_guard_inputs(source, {"RAHGARD_PILOT_MIGRATION_0031_SHA256": "a" * 64})
    assert b"':'::text" in rendered
    assert b":'migration_hash'" not in rendered
    with pytest.raises(ValueError, match="Unresolved migration guard input"):
        render_guard_inputs(source + b" SELECT :'unknown_input';", {
            "RAHGARD_PILOT_MIGRATION_0031_SHA256": "a" * 64,
        })


def test_host_backup_transfer_requires_matching_sha_hmac_and_recovery_material():
    name = "rahgard-20261130T000000Z-test.dump.enc"
    archive = b"Salted__" + b"x" * 64
    key = secrets.token_bytes(32)
    digest = hashlib.sha256(archive).hexdigest()
    mac = hmac.digest(key, archive, "sha256").hex()
    result = validate_bundle(name, archive, f"{digest}  {name}\n".encode(),
                             f"{mac}  {name}\n".encode(), key, b"protected-passphrase\n")
    assert result == (digest, mac)
    with pytest.raises(ValueError, match="SHA-256"):
        validate_bundle(name, archive, f"{'0' * 64}  {name}\n".encode(),
                        f"{mac}  {name}\n".encode(), key, b"protected-passphrase\n")
    with pytest.raises(ValueError, match="HMAC"):
        validate_bundle(name, archive, f"{digest}  {name}\n".encode(),
                        f"{'0' * 64}  {name}\n".encode(), key, b"protected-passphrase\n")
    with pytest.raises(ValueError, match="recovery material"):
        validate_bundle(name, archive, f"{digest}  {name}\n".encode(),
                        f"{mac}  {name}\n".encode(), key, b"")


def test_backup_dirs_must_be_private_separate_and_outside_checkout(tmp_path):
    backup = tmp_path / "backup"
    keys = tmp_path / "keys"
    backup.mkdir()
    keys.mkdir()
    # Private ACL validation is Windows-specific; this assertion checks path separation.
    if sys.platform == "win32":
        pytest.skip("NTFS ACL test requires the explicit owner/SYSTEM ACL harness")
    # The script's shared secure-storage verifier accepts only private POSIX directories.
    backup.chmod(0o700)
    keys.chmod(0o700)
    result = _private_paths(backup, keys)
    assert result == (backup.resolve(), keys.resolve())
    with pytest.raises(ValueError, match="outside the repository"):
        _private_paths(ROOT, keys)


def _write_encrypted_test_archive(tmp_path: Path) -> tuple[Path, Path]:
    archive_dir = tmp_path / "archive"
    key_dir = tmp_path / "key"
    archive_dir.mkdir()
    key_dir.mkdir()
    archive = archive_dir / "test.dump.enc"
    # Match capture_rahgard_0023_backup.py: OpenSSL receives the 64-byte ASCII
    # hex passphrase, while the protected sidecar stores the same text.
    password = secrets.token_hex(32).encode("ascii")
    salt = secrets.token_bytes(8)
    material = PBKDF2HMAC(algorithm=hashes.SHA256(), length=48, salt=salt, iterations=600_000).derive(password)
    padder = padding.PKCS7(algorithms.AES.block_size).padder()
    padded = padder.update(b"PGDMP-test-archive") + padder.finalize()
    encryptor = Cipher(algorithms.AES(material[:32]), modes.CBC(material[32:])).encryptor()
    encrypted = b"Salted__" + salt + encryptor.update(padded) + encryptor.finalize()
    key = secrets.token_bytes(32)
    digest = hashlib.sha256(encrypted).hexdigest()
    archive.write_bytes(encrypted)
    archive.with_name(archive.name + ".sha256").write_text(f"{digest}  {archive.name}\n", encoding="ascii")
    archive.with_name(archive.name + ".hmac").write_text(
        f"{hmac.digest(key, encrypted, 'sha256').hex()}  {archive.name}\n", encoding="ascii"
    )
    (key_dir / (archive.name + ".hmac-key")).write_bytes(key)
    (key_dir / (archive.name + ".passphrase")).write_bytes(password + b"\n")
    return archive, key_dir


def test_current_backup_decryption_authenticates_and_verifies_custom_archive(tmp_path):
    archive, key_dir = _write_encrypted_test_archive(tmp_path)
    plain, digest = decrypt(SimpleNamespace(backup=archive, key_dir=key_dir))
    assert plain == b"PGDMP-test-archive"
    assert digest == hashlib.sha256(archive.read_bytes()).hexdigest()


def test_current_backup_accepts_exact_absolute_sha256sum_sidecar_path(tmp_path):
    archive, key_dir = _write_encrypted_test_archive(tmp_path)
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    archive.with_name(archive.name + ".sha256").write_text(
        f"{digest}  {archive.resolve()}\n", encoding="ascii"
    )
    plain, observed = decrypt(SimpleNamespace(backup=archive, key_dir=key_dir))
    assert plain == b"PGDMP-test-archive"
    assert observed == digest


def test_current_backup_rejects_absolute_sha256sum_sidecar_for_other_path(tmp_path):
    archive, key_dir = _write_encrypted_test_archive(tmp_path)
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    archive.with_name(archive.name + ".sha256").write_text(
        f"{digest}  {archive.parent / 'other.dump.enc'}\n", encoding="ascii"
    )
    with pytest.raises(ValueError, match="checksum path mismatch"):
        decrypt(SimpleNamespace(backup=archive, key_dir=key_dir))


def test_current_backup_rejects_corrupt_checksum_before_decryption(tmp_path):
    archive, key_dir = _write_encrypted_test_archive(tmp_path)
    archive.write_bytes(archive.read_bytes()[:-1] + bytes([archive.read_bytes()[-1] ^ 1]))
    with pytest.raises(ValueError, match="checksum mismatch"):
        decrypt(SimpleNamespace(backup=archive, key_dir=key_dir))


def test_current_backup_rejects_bad_hmac_even_when_sha_sidecar_is_recomputed(tmp_path):
    archive, key_dir = _write_encrypted_test_archive(tmp_path)
    corrupted = archive.read_bytes()[:-1] + bytes([archive.read_bytes()[-1] ^ 1])
    archive.write_bytes(corrupted)
    digest = hashlib.sha256(corrupted).hexdigest()
    archive.with_name(archive.name + ".sha256").write_text(f"{digest}  {archive.name}\n", encoding="ascii")
    with pytest.raises(ValueError, match="authentication failed"):
        decrypt(SimpleNamespace(backup=archive, key_dir=key_dir))


def test_guard_input_rendering_changes_only_declared_placeholders():
    sql = b"\\getenv marker RAHGARD_PILOT_DATABASE_MARKER\n\\getenv migration_hash RAHGARD_PILOT_MIGRATION_0026_SHA256\nSELECT :'marker', :'migration_hash';\n"
    rendered = render_guard_inputs(sql, {
        "RAHGARD_PILOT_DATABASE_MARKER": "a" * 32,
        "RAHGARD_PILOT_MIGRATION_0026_SHA256": "b" * 64,
    })
    assert rendered == b"SELECT '" + b"a" * 32 + b"', '" + b"b" * 64 + b"';\n"
    with pytest.raises(ValueError, match="Missing guarded migration input"):
        render_guard_inputs(sql, {})


def test_0027_provider_migration_guard_requires_all_prior_and_current_hashes():
    source = (ROOT / "engineering/pilot/sql/027_server_ai_provider_admin.sql").read_bytes()
    values = {
        "RAHGARD_PILOT_DATABASE_MARKER": "a" * 32,
        "RAHGARD_PILOT_MIGRATION_0024_SHA256": "b" * 64,
        "RAHGARD_PILOT_MIGRATION_0025_SHA256": "c" * 64,
        "RAHGARD_PILOT_MIGRATION_0026_SHA256": "d" * 64,
        "RAHGARD_PILOT_MIGRATION_0027_SHA256": "e" * 64,
    }
    rendered = render_guard_inputs(source, values)
    assert b"\\getenv " not in rendered
    assert b"RAHGARD_PILOT_MIGRATION_0027_SHA256" not in rendered
    with pytest.raises(ValueError, match="Missing guarded migration input"):
        render_guard_inputs(source, {key: value for key, value in values.items()
                                     if key != "RAHGARD_PILOT_MIGRATION_0027_SHA256"})


def test_0028_actor_context_migration_guard_binds_0027_and_current_checksum():
    source = (ROOT / "engineering/pilot/sql/028_server_ai_provider_actor_context.sql").read_bytes()
    values = {
        "RAHGARD_PILOT_DATABASE_MARKER": "a" * 32,
        "RAHGARD_PILOT_MIGRATION_0027_SHA256": "b" * 64,
        "RAHGARD_PILOT_MIGRATION_0028_SHA256": "c" * 64,
    }
    rendered = render_guard_inputs(source, values)
    assert b"\\getenv " not in rendered
    assert b"RAHGARD_PILOT_MIGRATION_0028_SHA256" not in rendered
    with pytest.raises(ValueError, match="Missing guarded migration input"):
        render_guard_inputs(source, {key: value for key, value in values.items()
                                     if key != "RAHGARD_PILOT_MIGRATION_0027_SHA256"})


def test_0029_owner_bootstrap_migration_guard_binds_exact_0028_and_current_checksum():
    source = (ROOT / "engineering/pilot/sql/029_server_operator_owner_bootstrap.sql").read_bytes()
    values = {
        "RAHGARD_PILOT_DATABASE_MARKER": "a" * 32,
        "RAHGARD_PILOT_MIGRATION_0028_SHA256": "b" * 64,
        "RAHGARD_PILOT_MIGRATION_0029_SHA256": "c" * 64,
    }
    rendered = render_guard_inputs(source, values)
    assert b"\\getenv " not in rendered
    assert b"RAHGARD_PILOT_MIGRATION_0029_SHA256" not in rendered
    with pytest.raises(ValueError, match="Missing guarded migration input"):
        render_guard_inputs(source, {key: value for key, value in values.items()
                                     if key != "RAHGARD_PILOT_MIGRATION_0028_SHA256"})


def test_live_024_028_executor_is_fail_closed_and_never_reinitializes_database():
    source = (ROOT / "deploy/staging/upgrade-024-028.sh").read_text(encoding="utf-8")
    for migration_id in (
        "0024_partner_review_audit_actions", "0025_owner_control_center",
        "0026_platform_reviewer_mfa", "0027_server_ai_provider_admin",
        "0028_server_ai_provider_actor_context",
    ):
        assert migration_id in source
    for required_gate in (
        "OFFHOST_COPY_VERIFIED", "EXACT_BACKUP_RESTORED_AND_0024_0028_REHEARSED",
        "OWNER_APPROVED_T01_MIGRATION_024_028", "sha256sum --check",
        "Backup HMAC verification failed", "findmnt -T /dev/shm",
        "ALREADY_APPLIED", "no migration SQL replayed", "NOCREATEROLE", "NOBYPASSRLS",
        "Critical application row counts changed during migration",
        "Application-role provider/admin capability permission contract failed",
    ):
        assert required_gate in source
    assert "docker compose down -v" not in source
    assert "drop database" not in source.lower()
    assert "initialize-db.sh" not in source
    assert 'env_file="${RAHGARD_DEPLOY_ENV_FILE:-$root/.env}"' in source
    assert 'com.docker.compose.project.environment_file' in source
    assert 'source "$release_dir/deploy/staging/compose-runtime.sh"' in source
    assert "CASE WHEN (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) THEN 't' ELSE 'f' END" in source
    assert source.count('docker exec -i "$db_id" psql -Xq -v ON_ERROR_STOP=1') >= 4


def test_0029_restore_rehearsal_creates_existing_ddl_owner_before_pg_restore():
    source = (ROOT / "scripts/ops/rehearse_rahgard_v2_migrations.py").read_text(encoding="utf-8")
    role = source.index("CREATE ROLE rahgard_pilot_ddl_owner NOLOGIN")
    restore = source.index('"pg_restore", "-U", OWNER')
    assert role < restore
    assert "current_0028 = migration_rows[-1][\"migration_id\"] == \"0028_server_ai_provider_actor_context\"" in source
    assert "target_numbers = (29,)" in source
    assert '"migration_0029_rehearsal": "passed" if current_0028 else None' in source
    assert '"restore_isolated_networkless": True' in source


def test_0029_live_executor_binds_backup_and_exact_sql_not_stale_release_marker():
    source = (ROOT / "deploy/staging/upgrade-029-owner-bootstrap.sh").read_text(encoding="utf-8")
    assert 'e.get("backup_sha256") != backup_sha' in source
    assert 'e.get("migration_0029_sha256") != migration_sha' in source
    assert 'len(rows)!=28' in source
    assert "SELECT (SELECT count(*) FROM system.schema_migrations)||" in source
    assert 'ALREADY_APPLIED source=$target_sha' in source
    assert 'COALESCE((SELECT rtrim(sha256) FROM system.schema_migrations WHERE migration_id=' in source
    assert "docker compose down -v" not in source


def test_0030_provider_grant_migration_binds_exact_0028_0029_and_current_checksum():
    source = (ROOT / "engineering/pilot/sql/030_server_operator_provider_admin_grant.sql").read_bytes()
    values = {
        "RAHGARD_PILOT_DATABASE_MARKER": "a" * 32,
        "RAHGARD_PILOT_MIGRATION_0028_SHA256": "b" * 64,
        "RAHGARD_PILOT_MIGRATION_0029_SHA256": "c" * 64,
        "RAHGARD_PILOT_MIGRATION_0030_SHA256": "d" * 64,
    }
    rendered = render_guard_inputs(source, values)
    assert b"\\getenv " not in rendered
    assert b"RAHGARD_PILOT_MIGRATION_0030_SHA256" not in rendered
    for missing in ("RAHGARD_PILOT_MIGRATION_0028_SHA256", "RAHGARD_PILOT_MIGRATION_0029_SHA256",
                    "RAHGARD_PILOT_MIGRATION_0030_SHA256"):
        with pytest.raises(ValueError, match="Missing guarded migration input"):
            render_guard_inputs(source, {key: value for key, value in values.items() if key != missing})


def test_0030_rehearsal_and_live_executor_are_bound_to_exact_backup_and_ledger():
    rehearsal = (ROOT / "scripts/ops/rehearse_rahgard_v2_migrations.py").read_text(encoding="utf-8")
    checker = (ROOT / "scripts/ops/check_rahgard_v2_ledger.py").read_text(encoding="utf-8")
    executor = (ROOT / "deploy/staging/upgrade-030-provider-admin-grant.sh").read_text(encoding="utf-8")
    assert "check_current_0029_snapshot" in rehearsal and "target_numbers = (30,)" in rehearsal
    assert '"migration_0030_rehearsal": "passed" if current_0029 else None' in rehearsal
    assert "def check_current_0029_snapshot" in checker
    for required_gate in (
        "OFFHOST_COPY_VERIFIED", "EXACT_BACKUP_RESTORED_AND_0030_REHEARSED",
        "Backup HMAC verification failed", "ALREADY_APPLIED", "no_ddl=true",
        "ledger_rows=29", "no_volume_change=true", "migration_0030_rehearsal",
    ):
        assert required_gate in executor
    assert "docker compose down -v" not in executor
    assert "drop database" not in executor.lower()


def test_owner_operator_checks_mfa_mount_as_root_but_keeps_operator_identity():
    source = (ROOT / "deploy/staging/server-owner-operator.sh").read_text(encoding="utf-8")
    assert '[[ "$(id -un)" == "$expected_user" ]]' in source
    assert "sudo -n python3 \"$release/scripts/ops/rahgard_runtime_compose.py\"" in source
    assert '"${compose[@]}" run --rm --no-deps --interactive --user "$operator_uid:$operator_gid" owner-operator "$@"' in source
    assert "sudo -E" not in source


def test_t01_deploy_uses_the_existing_v2_environment_and_checks_active_identity():
    deploy = (ROOT / "deploy/staging/deploy.sh").read_text(encoding="utf-8")
    backup = (ROOT / "deploy/staging/backup.sh").read_text(encoding="utf-8")
    for source in (deploy, backup):
        assert 'env_file="${RAHGARD_DEPLOY_ENV_FILE:-$root/.env}"' in source
        assert '"$root/.env.v2"' in source
    assert 'com.docker.compose.project.environment_file' in deploy
    assert 'rahgard_compose_init "$env_file" "$release" compose' in deploy


def test_catalog_comparison_allows_only_additive_constraints_indexes_and_foreign_keys():
    before = {
        "indexes": ["travel.trips|trips_pk"],
        "constraints": [
            "travel.trips|trips_pk|p|old",
            "identity.server_operator_events|server_operator_events_action_check|c|old",
        ],
        "foreign_keys": ["travel.trips|trip_user_fk|old"],
        "policies": ["travel.trips|owner_policy|old"],
        "extensions": ["postgis|3.6|public"],
        "roles": ["ai_tourism_app|True|False"],
        "application_grants": ["travel.trips|SELECT|NO"],
        "rls_relations": ["travel.trips|True|True"],
    }
    after = {
        **before,
        "indexes": [*before["indexes"], "identity.platform_admin_mfa|mfa_pk"],
        "constraints": [
            "travel.trips|trips_pk|p|old",
            "identity.server_operator_events|server_operator_events_action_check|c|expanded-for-provider-grant",
            "identity.platform_admin_mfa|mfa_pk|p|new",
        ],
        "foreign_keys": [*before["foreign_keys"], "identity.platform_admin_mfa|user_fk|new"],
        "policies": [*before["policies"], "identity.platform_admin_mfa|owner_policy|new"],
        "application_grants": [*before["application_grants"], "identity.platform_admin_mfa|INSERT|NO"],
        "rls_relations": [*before["rls_relations"], "identity.platform_admin_mfa|True|True"],
    }
    counts = assert_catalog_preserved(before, after)
    assert counts["foreign_keys"] == 2
    assert counts["indexes_after"] == 2

    after["foreign_keys"] = []
    with pytest.raises(RuntimeError, match="pre-existing foreign-key"):
        assert_catalog_preserved(before, after)

"""Copy one encrypted VPS backup and its recovery keys to verified private Windows storage."""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/ops"))
from capture_rahgard_0023_backup import _private_paths, _save_private  # noqa: E402

_NAME = re.compile(r"rahgard-[A-Za-z0-9_.-]+\.dump\.enc\Z")


def _read_remote(path: str, *, maximum: int) -> bytes:
    result = subprocess.run(
        ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10",
         "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2", "rahgard-vps",
         "sudo -n cat -- " + path],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False, timeout=900,
    )
    if result.returncode or len(result.stdout) > maximum:
        raise ValueError("Protected backup transfer failed or exceeded its bound")
    return result.stdout


def validate_bundle(name: str, archive: bytes, digest_text: bytes, hmac_text: bytes,
                    hmac_key: bytes, passphrase: bytes) -> tuple[str, str]:
    if not _NAME.fullmatch(name) or not archive.startswith(b"Salted__") or len(archive) < 32:
        raise ValueError("Encrypted backup identity or envelope is invalid")
    digest = hashlib.sha256(archive).hexdigest()
    digest_fields = digest_text.decode("ascii").split()
    expected_sidecar_path = "/opt/rahgard-staging/backups/" + name
    if (len(digest_fields) != 2 or digest_fields[0] != digest
            or digest_fields[1] not in {name, expected_sidecar_path}):
        raise ValueError("Encrypted backup SHA-256 sidecar mismatch")
    if len(hmac_key) < 32 or not passphrase.strip():
        raise ValueError("Protected backup recovery material is unavailable")
    line = hmac_text.decode("ascii").strip().split()
    if (len(line) != 2 or line[1] != name
            or not hmac.compare_digest(line[0], hmac.digest(hmac_key, archive, "sha256").hex())):
        raise ValueError("Encrypted backup HMAC verification failed")
    return digest, line[0]


def transfer(name: str, backup_directory: Path, key_directory: Path) -> dict[str, object]:
    if not _NAME.fullmatch(name):
        raise ValueError("Invalid backup filename")
    backup_directory, key_directory = _private_paths(backup_directory, key_directory)
    base = "/opt/rahgard-staging/backups/" + name
    archive = _read_remote(base, maximum=1024 * 1024 * 1024)
    sha_sidecar = _read_remote(base + ".sha256", maximum=256)
    hmac_sidecar = _read_remote(base + ".hmac", maximum=256)
    hmac_key = _read_remote("/opt/rahgard-staging/secrets/portable_bundle_hmac_key", maximum=4096)
    passphrase = _read_remote("/opt/rahgard-staging/secrets/backup_encryption_passphrase", maximum=4096)
    digest, _ = validate_bundle(name, archive, sha_sidecar, hmac_sidecar, hmac_key, passphrase)

    created: list[Path] = []
    try:
        for path, data in (
            (backup_directory / name, archive),
            (backup_directory / (name + ".sha256"), f"{digest}  {name}\n".encode("ascii")),
            (backup_directory / (name + ".hmac"), hmac_sidecar),
            (key_directory / (name + ".hmac-key"), hmac_key),
            (key_directory / (name + ".passphrase"), passphrase),
        ):
            _save_private(path, data)
            created.append(path)
    except Exception:
        for path in created:
            path.unlink(missing_ok=True)
        raise
    return {"status": "offhost_encrypted_backup_verified", "archive": name,
            "sha256": digest, "bytes": len(archive), "hmac_verified": True,
            "private_backup_directory": str(backup_directory), "private_key_directory": str(key_directory)}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive")
    parser.add_argument("backup_dir", type=Path)
    parser.add_argument("key_dir", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(transfer(args.archive, args.backup_dir, args.key_dir), sort_keys=True))
        return 0
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print("BLOCKED: " + (str(error) if isinstance(error, ValueError) else "protected backup transfer failed"),
              file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())

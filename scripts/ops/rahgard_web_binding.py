"""Validate and extract the loopback-published port for the Web container."""

from __future__ import annotations

import json
import sys
from typing import Any


def loopback_web_port(raw: str) -> int:
    """Return Web's host port, failing unless exactly one loopback bind exists."""
    try:
        bindings: Any = json.loads(raw)
    except (TypeError, json.JSONDecodeError) as exc:
        raise ValueError("Docker returned invalid port-binding metadata") from exc
    rows = bindings.get("8080/tcp") if isinstance(bindings, dict) else None
    if not isinstance(rows, list) or len(rows) != 1 or not isinstance(rows[0], dict):
        raise ValueError("Web must publish exactly one host binding for 8080/tcp")
    row = rows[0]
    if row.get("HostIp") != "127.0.0.1":
        raise ValueError("Web upstream must remain bound to IPv4 loopback")
    value = row.get("HostPort")
    if not isinstance(value, str) or not value.isascii() or not value.isdecimal():
        raise ValueError("Web loopback host port is invalid")
    port = int(value)
    if not 1024 <= port <= 65535:
        raise ValueError("Web loopback host port is outside the permitted range")
    return port


def main() -> int:
    try:
        print(loopback_web_port(sys.stdin.read()))
    except ValueError as exc:
        print(f"BLOCKED: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

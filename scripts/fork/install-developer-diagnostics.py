#!/usr/bin/env python3
"""Register the PrismArc developer log host for one unpacked Chrome extension."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile


HOST = "org.prismarc.developer_diagnostics"
SCRIPTS = Path(__file__).resolve().parent


def replace_file(path, data, mode):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
        temporary = Path(output.name)
        try:
            output.write(data)
            output.flush()
            os.fchmod(output.fileno(), mode)
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


def install(dist):
    dist = dist.resolve(strict=True)
    manifest = json.loads((dist / "manifest.json").read_text(encoding="utf-8"))
    if (manifest.get("name") != "PrismArc" or "key" in manifest or "update_url" in manifest
            or not (dist / "calendar-settings.html").is_file()):
        raise ValueError("Choose the local unpacked PrismArc build directory.")

    # Chromium hashes the absolute POSIX path when an unpacked manifest has no key.
    digest = hashlib.sha256(os.fsencode(dist)).hexdigest()[:32]
    extension_id = digest.translate(str.maketrans("0123456789abcdef", "abcdefghijklmnop"))
    support = Path.home() / "Library" / "Application Support"
    target = support / "PrismArc" / "Developer Diagnostics"
    hosts = support / "Google" / "Chrome" / "NativeMessagingHosts"
    target.mkdir(mode=0o700, parents=True, exist_ok=True)
    hosts.mkdir(mode=0o700, parents=True, exist_ok=True)

    host = target / "developer-diagnostics-host.py"
    source = (SCRIPTS / host.name).read_bytes().split(b"\n", 1)[1]
    interpreter = os.fsencode(sys.executable)
    if any(c in interpreter for c in (b" ", b"\t", b"\n")):
        raise ValueError("Choose a Python 3 executable whose absolute path has no whitespace.")
    vocabulary = "developer-diagnostics-events.json"
    replace_file(target / vocabulary, (SCRIPTS.parent.parent / vocabulary).read_bytes(), 0o600)
    replace_file(host, b"#!" + interpreter + b"\n" + source, 0o700)
    registration = {
        "name": HOST, "description": "Local PrismArc developer diagnostics", "path": str(host),
        "type": "stdio", "allowed_origins": [f"chrome-extension://{extension_id}/"],
    }
    path = hosts / (HOST + ".json")
    replace_file(path, (json.dumps(registration, indent=2) + "\n").encode(), 0o600)
    print(f"Registered local developer diagnostics for {dist} ({extension_id}).")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dist", type=Path, help="Unpacked PrismArc build directory loaded in Chrome")
    args = parser.parse_args()
    if sys.platform != "darwin":
        parser.error("This installer targets Google Chrome on macOS.")
    os.umask(0o077)
    try:
        install(args.dist)
    except (OSError, ValueError) as error:
        parser.exit(1, f"Installation failed: {error}\n")

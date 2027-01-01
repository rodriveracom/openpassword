"""Offline snapshot and isolated restore staging. Keep keys under separate escrow."""

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import sqlite3

FILES = ("vault.sqlite", "custody.sqlite")


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def durable(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def fingerprint(vault, custody):
    return [digest(vault / "master.key"), digest(custody / "custody.key")]


def require(condition):
    if not condition:
        raise ValueError("custody pair refused")


def snapshot(vault, custody, dest):
    # Stop both units, including socket activation, before maintenance. Refuse
    # a racing authority. SQLite's backup API includes committed WAL pages.
    with (custody / "lock").open("rb") as lock, contextlib.ExitStack() as stack:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(not (custody / "REVOKED").exists())
        dest.mkdir(mode=0o700)
        keys = fingerprint(vault, custody)

        def connect(path, mode):
            require(not path.is_symlink())
            return stack.enter_context(
                contextlib.closing(
                    sqlite3.connect(
                        path.absolute().as_uri() + "?mode=" + mode, uri=True, timeout=0
                    )
                )
            )

        guard = connect(vault / FILES[0], "rw")
        guard.execute("BEGIN IMMEDIATE")
        for folder, name in zip((vault, custody), FILES):
            source = connect(folder / name, "ro")
            out = connect(dest / name, "rwc")
            source.backup(out)
            require(out.execute("PRAGMA integrity_check").fetchall() == [("ok",)])
            if folder == custody:
                require(
                    out.execute("SELECT count(*) FROM enrollment").fetchone() == (1,)
                )
            out.execute("PRAGMA journal_mode=DELETE")
            out.close()
            durable(dest / name)
        require(fingerprint(vault, custody) == keys)
        manifest = dest / "pair.json"
        manifest.write_text(
            json.dumps(
                dict(
                    version=1,
                    generation=secrets.token_hex(32),
                    keys=keys,
                    hashes=[digest(dest / f) for f in FILES],
                ),
                sort_keys=True,
            )
        )
        durable(manifest)
        durable(dest)
        durable(dest.parent)
        return digest(manifest)


def stage(source, pin, vault, custody, dest):
    # An operator supplies the latest accepted pin independently. Never
    # overwrite an active database, transfer private keys or clear revocation.
    require(not (custody / "REVOKED").exists())
    raw = (source / "pair.json").read_bytes()
    require(hashlib.sha256(raw).hexdigest() == pin)
    meta = json.loads(raw)
    require(meta["version"] == 1 and fingerprint(vault, custody) == meta["keys"])
    dest.mkdir(mode=0o700)
    for name, expected in zip(FILES, meta["hashes"], strict=True):
        path = dest / name
        require(not (source / name).is_symlink())
        shutil.copyfile(source / name, path)
        require(digest(path) == expected)
        durable(path)
    (dest / "VERIFIED").write_text(pin)
    durable(dest / "VERIFIED")
    durable(dest)
    durable(dest.parent)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["snapshot", "stage"])
    for name in ("vault", "custody", "destination"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--source", type=Path)
    parser.add_argument("--pin")
    args = parser.parse_args()
    if args.action == "snapshot":
        print(snapshot(args.vault, args.custody, args.destination))
    else:
        require(args.pin and args.source)
        stage(args.source, args.pin, args.vault, args.custody, args.destination)

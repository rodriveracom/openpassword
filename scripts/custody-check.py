"""Process-level ceremony with real Unix peer credentials, synthetic authenticator and SSH agent."""

import base64
import hashlib
import json
import os
from pathlib import Path
import socket
import sqlite3
import struct
import subprocess
import tempfile
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ed25519, ec

bin_dir = Path(os.getenv("OPENPASSWORD_NATIVE_BIN", "native/target/debug")).resolve()
daemon = bin_dir / "openpassword-custody"
cli = bin_dir / "openpassword"


def enc(data):
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def dec(text):
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def sha(data):
    return hashlib.sha256(data).digest()


def pub(key):
    return key.public_key().public_bytes_raw()


def field(data):
    return struct.pack(">I", len(data)) + data


def call(conn, request, body=b""):
    meta = json.dumps(request).encode()
    conn.sendall(struct.pack(">II", len(meta), len(body)) + meta + body)
    return json.loads(conn.makefile("rb").readline())


def session(root, uid=None):
    peer, child = socket.socketpair()
    peer.settimeout(10)
    proc = subprocess.Popen(
        [daemon, "connected", root, str(os.getuid() if uid is None else uid)],
        stdin=child,
    )
    child.close()
    return peer, proc


def witness(directory, challenge, artifact, scope, key, invalid=False):
    parent, agent = socket.socketpair()
    agent.settimeout(10)
    signing = subprocess.Popen(
        [
            cli,
            "release-witness",
            directory / "scope",
            challenge,
            directory / "file",
            sha(artifact).hex(),
            "--agent-stdin",
            enc(pub(key)),
        ],
        stdin=parent,
        stdout=subprocess.PIPE,
    )
    parent.close()
    stream = agent.makefile("rb")
    (n,) = struct.unpack(">I", stream.read(4))
    assert n < 32768
    request = stream.read(n)
    statement = json.dumps(
        ["op.cap.witness.v1", "release_sign", scope, challenge, enc(sha(artifact))],
        separators=(",", ":"),
    ).encode()
    assert request == bytes([13]) + field(
        field(b"ssh-ed25519") + field(pub(key))
    ) + field(statement) + bytes(4)
    agent.sendall(
        field(
            bytes([14])
            + field(
                field(b"ssh-ed25519")
                + field(bytes(64) if invalid else key.sign(statement))
            )
        )
    )
    stream.close()
    agent.close()
    result = signing.communicate(timeout=10)[0]
    if invalid:
        assert signing.returncode != 0 and not result
        return
    assert signing.returncode == 0
    return json.loads(result)["witness_signature"], statement


with tempfile.TemporaryDirectory() as d:
    directory = Path(d).resolve()
    root = directory / "state"
    host, agent, operator = [ed25519.Ed25519PrivateKey.generate() for _ in range(3)]
    owner = ec.generate_private_key(ec.SECP256R1())
    scope = dict(
        workspace="dev",
        item="release-42",
        version=1,
        origin="https://example.test",
        host=list(pub(host)),
        agent=list(pub(agent)),
    )
    profile = dict(
        scope=scope,
        credential=enc(b"owner"),
        witness=list(pub(operator)),
        owner=enc(
            owner.public_key().public_bytes(
                serialization.Encoding.X962,
                serialization.PublicFormat.UncompressedPoint,
            )
        ),
    )
    enrollment = json.dumps(profile).encode()
    initial = json.loads(
        subprocess.check_output([daemon, "enroll", root], input=enrollment)
    )
    key = dec(initial["public"])
    os.environ["CUSTODY_ENROLLMENT_PIN"] = "wrong"
    bad, proc = session(root)
    assert proc.wait(timeout=10) != 0
    bad.close()
    os.environ["CUSTODY_ENROLLMENT_PIN"] = initial["pin"]
    verify = ed25519.Ed25519PublicKey.from_public_bytes(key)
    assert (
        subprocess.run(
            [daemon, "enroll", root], input=enrollment, stderr=subprocess.PIPE
        ).returncode
        != 0
    )
    bad, proc = session(root, os.getuid() + 1)
    assert proc.wait(timeout=10) != 0
    bad.close()
    artifact = os.urandom(8192)
    (directory / "file").write_bytes(artifact)
    (directory / "scope").write_text(json.dumps(scope))
    vault = directory / "vault"
    vault.mkdir()
    (vault / "master.key").write_bytes(os.urandom(32))
    with sqlite3.connect(vault / "vault.sqlite") as db:
        db.execute("CREATE TABLE items(id)")

    def backup(op, dest, *options, success=True):
        cmd = [
            "python3",
            "deploy/backup/custody_pair.py",
            op,
            vault,
            root,
            directory / dest,
            *options,
        ]
        p = subprocess.run(cmd, capture_output=True)
        assert (p.returncode == 0) == success, p.stderr
        return p.stdout.strip().decode()

    def relay(s, proof):
        fd = s.fileno()
        return json.loads(
            subprocess.check_output(
                [
                    "node",
                    "--import",
                    "tsx",
                    "scripts/release-custody.ts",
                    f"fd:{fd}",
                    enc(key),
                    directory / "file",
                ],
                input=json.dumps(proof).encode(),
                pass_fds=(fd,),
            )
        )

    begin = dict(op="begin", digest=enc(sha(artifact)))
    s, proc = session(root)
    assert call(s, {"op": "enroll"}) == {"refused": True}

    def approval(s, counter):
        challenge = call(s, begin)["challenge"]
        if counter == 1:
            witness(directory, challenge, artifact, scope, operator, True)
        w, statement = witness(directory, challenge, artifact, scope, operator)
        client = json.dumps(
            dict(type="webauthn.get", challenge=challenge, origin=scope["origin"])
        ).encode()
        auth = (
            sha(b"example.test")
            + bytes([133])
            + struct.pack(">I", counter)
            + b"\xa2\x61b\xc1\xf9\x00\x00\x61a\xf5"
        )
        proof = dict(
            op="complete",
            credential=profile["credential"],
            authenticator=enc(auth),
            client=enc(client),
            owner=enc(owner.sign(auth + sha(client), ec.ECDSA(hashes.SHA256()))),
            witness=w,
        )
        retry = dict(op="recover", id=challenge, digest=begin["digest"])
        for name, identity in [("host", host), ("agent", agent)]:
            proof[name] = enc(identity.sign(f"op.cap.v2/{name}/{challenge}".encode()))
            retry[name] = enc(
                identity.sign(f"op.cap.recover.v2/{name}/".encode() + statement)
            )
        return proof, retry

    proof, retry = approval(s, 1)
    assert call(s, proof, b"wrong").get("refused")
    assert call(s, {**proof, "witness": proof["host"]}, artifact).get("refused")
    backup("snapshot", "busy", success=False)
    result = relay(s, proof)
    verify.verify(dec(result["signature"]), artifact)
    assert call(s, proof, artifact).get("refused")
    stale, _ = approval(s, 2)
    proc.kill()
    proc.wait()
    s.close()
    s, proc = session(root)
    assert call(s, stale, artifact).get("refused")
    assert call(s, retry) == result
    assert call(s, {**retry, "host": retry["agent"]}).get("refused")
    s.close()
    assert proc.wait(timeout=10) == 0
    with sqlite3.connect(root / "custody.sqlite") as db:
        assert db.execute("select count(*) from cap_receipt").fetchone() == (1,)
        assert not db.execute(
            "select name from sqlite_master where name='cap_pending'"
        ).fetchall()
    pin = backup("snapshot", "pair")
    options = ["--source", directory / "pair", "--pin", pin]
    backup("stage", "ok", *options)
    backup("stage", "wrong", *options[:-1], "0" * 64, success=False)
    target = directory / "pair" / "vault.sqlite"
    target.write_bytes(target.read_bytes() + b"x")
    backup("stage", "damaged", *options, success=False)
    subprocess.check_call([daemon, "revoke", root])
    backup("snapshot", "revoked", success=False)
    backup("stage", "revoked-stage", *options, success=False)
    s, proc = session(root)
    assert proc.wait(timeout=10) != 0
    s.close()
    print(
        "PASS: enrollment, peer UID refusal, agent witness, signed extensions, immutable file, one-use, restart loss, recovery, revocation"
    )

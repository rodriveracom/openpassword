#!/usr/bin/env python3
"""Runs the contract cases against one or more implementations. Standard library only.

    python3 scripts/conformance.py --driver ts="node --import tsx scripts/conform-driver.ts" [--driver other=CMD] [--case NAME]

Cases without a switch run once per driver. Only a real switch exercises a reader.
"""
import argparse
import glob
import json
import os
import sqlite3
import re
import shlex
import subprocess
import sys
import tempfile

CASES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "contracts", "v1", "cases")
STEP_KEYS = {"op", "do", "cookie", "method", "path", "key", "headers", "body", "seconds", "level", "how", "set", "listen_pid", "listen_fds", "text", "expect", "counts", "save", "setup", "operation", "arguments", "provider_responses", "as", "id", "approve", "now"}


class Failed(Exception):
    pass


def field(value, path):
    for part in path.split("."):
        if isinstance(value, list) and part.isdigit() and int(part) < len(value):
            value = value[int(part)]
            continue
        if not isinstance(value, dict) or part not in value:
            raise Failed("reply has no field " + path)
        value = value[part]
    return value


def fill(value, saved):
    if isinstance(value, str) and value.startswith("$") and not value.startswith("${"):
        if value[1:] not in saved:
            raise Failed("nothing saved as " + value)
        return saved[value[1:]]
    if isinstance(value, str):
        # "${name}" inside a longer string, as in a path or a header, inserts a saved value.
        return re.sub(r"\$\{(\w+)\}", lambda m: str(fill("$" + m.group(1), saved)), value)
    if isinstance(value, dict):
        return {k: fill(v, saved) for k, v in value.items()}
    if isinstance(value, list):
        return [fill(v, saved) for v in value]
    return value


class Driver:
    def __init__(self, command, directory):
        self.process = subprocess.Popen(shlex.split(command), stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.request({"op": "open", "dir": directory})

    def request(self, message):
        self.process.stdin.write(json.dumps(message) + "\n")
        self.process.stdin.flush()
        line = self.process.stdout.readline()
        if not line:
            raise Failed("the driver stopped")
        reply = json.loads(line)
        if reply.get("ok") is not True:
            raise Failed("driver error: " + str(reply.get("message")))
        return reply["result"]

    def close(self):
        self.process.stdin.close()
        if self.process.wait(timeout=60) != 0:
            raise Failed("the driver did not exit cleanly")


def run(case, writer, reader):
    saved = {}
    with tempfile.TemporaryDirectory(prefix="op-conform-") as directory:
        store = os.path.join(directory, "store")
        if case["steps"][0].get("op") == "admission_group":
            subprocess.run(["node","--import","tsx",os.path.join(os.path.dirname(__file__), "admission-fixture.ts"),store],check=True)
        driver = Driver(writer, store)
        try:
            for number, step in enumerate(case["steps"], 1):
                try:
                    unknown = set(step) - STEP_KEYS
                    if unknown:
                        raise Failed("unknown step keys " + ", ".join(sorted(unknown)))
                    if "do" in step:
                        if step["do"] != "switch":
                            raise Failed("unknown action " + step["do"])
                        driver.close()
                        # Clean handoff. Crash recovery remains a separate killed-process test.
                        if os.path.isfile(os.path.join(store, 'vault.sqlite')):
                            db = sqlite3.connect(os.path.join(store, 'vault.sqlite'))
                            try:
                                if db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0]:
                                    raise Failed('checkpoint busy')
                            finally:
                                db.close()
                        driver = Driver(reader, store)
                        continue
                    message = {k: v for k, v in step.items() if k not in ("expect", "counts", "save")}
                    result = driver.request(fill(message, saved))
                    for path, wanted in step.get("expect", {}).items():
                        wanted = fill(wanted, saved)
                        got = field(result, path)
                        if type(got) is not type(wanted) or got != wanted:
                            raise Failed("%s is %r, expected %r" % (path, got, wanted))
                    for path, wanted in step.get("counts", {}).items():
                        got = len(field(result, path))
                        if got != wanted:
                            raise Failed("%s has %d entries, expected %d" % (path, got, wanted))
                    for name, path in step.get("save", {}).items():
                        saved[name] = field(result, path)
                except Failed as error:
                    raise Failed("step %d: %s" % (number, error))
            driver.close()
        finally:
            if driver.process.poll() is None:
                driver.process.kill()
                driver.process.wait()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--driver", action="append", required=True, metavar="NAME=COMMAND")
    parser.add_argument("--case")
    args = parser.parse_args()
    drivers = [value.split("=", 1) for value in args.driver]
    paths = sorted(glob.glob(os.path.join(CASES, "*.json")))
    if args.case:
        paths = [p for p in paths if os.path.basename(p) == args.case + ".json"]
    if not paths:
        sys.exit("no case ran")
    failures = 0
    for path in paths:
        with open(path) as handle:
            case = json.load(handle)
        switched = any(step.get("do") == "switch" for step in case["steps"])
        for writer_name, writer in drivers:
            for reader_name, reader in (drivers if switched else [(writer_name, writer)]):
                label = "%s writer=%s reader=%s" % (os.path.basename(path)[:-5], writer_name, reader_name)
                if not switched:
                    label = os.path.basename(path)[:-5] + " single=" + writer_name
                try:
                    run(case, writer, reader)
                    print("ok   " + label)
                except Failed as error:
                    failures += 1
                    print("FAIL %s: %s" % (label, error))
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()

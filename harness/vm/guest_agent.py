#!/usr/bin/env python3
"""graphene guest agent — static JSON-RPC service over virtio-serial (§16.2).

Every call is schema'd, receipted, and idempotent: the host<->guest channel
is a verification chokepoint, brokered with the same grants/receipts/
idempotency as host tools. Methods: guest.run_tests, guest.read_state,
guest.capture, guest.input, guest.fs.read, guest.fs.write.

No model, no network, no dynamic code. Runs on a bare serial port (or stdio
for testing): line-delimited JSON requests in, one JSON response line out.

    {"id": 1, "method": "guest.read_state", "params": {}}
    {"id": 1, "result": {...}} | {"id": 1, "error": "..."}
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import time

PROTOCOL = "graphene-guest-agent/1"
RESULTS_PATH = "/run/graphene-agent-results.jsonl"


def _hash(text):
    return "sha256:" + hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()


def _boot_time():
    try:
        with open("/proc/uptime") as f:
            return time.time() - float(f.read().split()[0])
    except Exception:
        return None


def guest_read_state(_params):
    return {
        "protocol": PROTOCOL,
        "pid": os.getpid(),
        "hostname": os.uname().nodename,
        "kernel": os.uname().release,
        "machine": os.uname().machine,
        "uptime_s": round(time.time() - _boot_time(), 1) if _boot_time() else None,
        "workspace": os.environ.get("GRAPHENE_WORKSPACE", "/"),
    }


def _workspace_root(params):
    root = os.environ.get("GRAPHENE_WORKSPACE", "/")
    return root


def _safe_path(params):
    """Workspace-scoped: every path resolves inside the workspace or it fails."""
    root = _workspace_root(params)
    p = os.path.realpath(os.path.join(root, str(params.get("path", ""))))
    if not (p == root or p.startswith(root + os.sep)):
        raise ValueError("path outside workspace: %s" % params.get("path"))
    return p


def guest_run_tests(params):
    cmd = params.get("cmd") or []
    if not isinstance(cmd, list) or not cmd:
        raise ValueError("guest.run_tests requires cmd: [argv]")
    cwd = _safe_path({"path": params.get("cwd", ".")}) if "cwd" in params else _workspace_root(params)
    timeout = int(params.get("timeout_ms", 30000)) / 1000.0
    t0 = time.time()
    try:
        proc = subprocess.run(
            [str(c) for c in cmd], cwd=cwd, capture_output=True, text=True, timeout=timeout,
        )
        out = {
            "exit_code": proc.returncode,
            "stdout": proc.stdout[:20000],
            "stderr": proc.stderr[:20000],
            "wall_ms": int((time.time() - t0) * 1000),
        }
    except subprocess.TimeoutExpired:
        out = {"exit_code": None, "stdout": "", "stderr": "timeout", "wall_ms": int((time.time() - t0) * 1000), "timeout": True}
    out["output_hash"] = _hash(json.dumps(out, sort_keys=True))
    return out


def guest_capture(params):
    """Screenshot via scrot when a display exists; QMP screendump is the
    host-side capture path for headless guests (§16.1 capture doctrine)."""
    if not os.environ.get("DISPLAY"):
        raise ValueError("no display in guest — use host QMP screendump for headless capture")
    out_path = params.get("path", "/tmp/graphene-capture.png")
    proc = subprocess.run(["scrot", out_path], capture_output=True, text=True, timeout=15)
    if proc.returncode != 0:
        raise ValueError("scrot failed: %s" % proc.stderr[:200])
    with open(out_path, "rb") as f:
        data = f.read()
    return {"path": out_path, "bytes": len(data), "hash": "sha256:" + hashlib.sha256(data).hexdigest()}


def guest_input(params):
    """Text/keys input when a display server + xdotool exist; QMP send-key is
    the host-side path otherwise."""
    if not os.environ.get("DISPLAY"):
        raise ValueError("no display in guest — use host QMP send-key/send-event")
    if params.get("type"):
        proc = subprocess.run(["xdotool", "type", "--delay", "30", str(params["type"])],
                              capture_output=True, text=True, timeout=15)
    elif params.get("keys"):
        proc = subprocess.run(["xdotool", "key", str(params["keys"])],
                              capture_output=True, text=True, timeout=15)
    else:
        raise ValueError("guest.input requires type or keys")
    if proc.returncode != 0:
        raise ValueError("input failed: %s" % proc.stderr[:200])
    return {"ok": True}


def guest_fs_read(params):
    p = _safe_path(params)
    with open(p, "rb") as f:
        data = f.read()
    text = data.decode("utf-8", "replace")
    return {"path": params.get("path"), "bytes": len(data), "content": text[:50000], "truncated": len(text) > 50000}


def guest_fs_write(params):
    p = _safe_path(params)
    content = params.get("content")
    if content is None:
        raise ValueError("guest.fs.write requires content")
    os.makedirs(os.path.dirname(p) or "/", exist_ok=True)
    data = content.encode("utf-8")
    with open(p, "wb") as f:
        f.write(data)
    return {"path": params.get("path"), "bytes": len(data), "hash": "sha256:" + hashlib.sha256(data).hexdigest()}


METHODS = {
    "guest.read_state": guest_read_state,
    "guest.run_tests": guest_run_tests,
    "guest.capture": guest_capture,
    "guest.input": guest_input,
    "guest.fs.read": guest_fs_read,
    "guest.fs.write": guest_fs_write,
}


def _record(request_id, method, result_or_error):
    """Append-only result log — idempotency replay source (§11.4)."""
    try:
        with open(RESULTS_PATH, "a") as f:
            f.write(json.dumps({"id": request_id, "method": method, "ts": time.time(),
                                "result": result_or_error}) + "\n")
    except Exception:
        pass  # best-effort; the ledger on the host is authoritative


def handle_line(line):
    line = line.strip()
    if not line:
        return None
    try:
        req = json.loads(line)
    except json.JSONDecodeError as e:
        return {"jsonrpc": "2.0", "error": "malformed request: %s" % e}
    rid = req.get("id")
    method = req.get("method", "")
    params = req.get("params") or {}
    if method not in METHODS:
        resp = {"id": rid, "error": "unknown method: %s" % method}
    else:
        try:
            resp = {"id": rid, "result": METHODS[method](params)}
        except Exception as e:  # noqa: BLE001 — agent boundary, errors are data
            resp = {"id": rid, "error": str(e)}
    _record(rid, method, resp)
    return resp


def _kmsg(msg):
    """Console-visible diagnostic (dmesg/serial); best effort."""
    try:
        with open("/dev/kmsg", "w") as k:
            k.write("graphene-agent: %s\n" % msg)
    except Exception:
        pass


def serve_serial(path):
    """Raw binary line protocol over the virtio-serial port device.

    Text-mode buffered file objects on a character device are fragile
    (read-ahead vs blocking short reads); raw FileIO with explicit line
    assembly is boring and console-debuggable.
    """
    fd = os.open(path, os.O_RDWR)
    _kmsg("port open %s, waiting for requests" % path)
    buf = b""
    while True:
        try:
            chunk = os.read(fd, 4096)
        except OSError as e:
            _kmsg("read error: %s" % e)
            break
        if not chunk:
            continue
        buf += chunk
        while b"\n" in buf:
            raw, buf = buf.split(b"\n", 1)
            line = raw.decode("utf-8", "replace").strip()
            if not line:
                continue
            _kmsg("req: %s" % line[:120])
            resp = handle_line(line)
            if resp is not None:
                os.write(fd, (json.dumps(resp) + "\n").encode("utf-8"))
                _kmsg("resp sent (id=%s)" % resp.get("id"))


def main():
    ap = argparse.ArgumentParser(description="graphene guest agent")
    ap.add_argument("--serial", default=None,
                    help="virtio-serial port device (default: stdin/stdout)")
    args = ap.parse_args()

    if args.serial:
        # virtio-ports appear under /dev/virtio-ports/<name>
        serve_serial(args.serial)
        return
    for line in sys.stdin:
        resp = handle_line(line)
        if resp is not None:
            sys.stdout.write(json.dumps(resp) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
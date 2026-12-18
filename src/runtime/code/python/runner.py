"""Runs one Pipedream-compatible Python code step.

The user's file is imported and `handler(pd)` is called. `pd` mirrors the
Pipedream Python API closely enough that scripts copied from Pipedream run
unmodified: steps, respond, flow.exit, export, store, secret, emit, log.
"""

import importlib.util
import json
import os
import sys
import traceback


class FlowExit(Exception):
    def __init__(self, reason=None):
        super().__init__(reason or "flow.exit")
        self.reason = reason


class Flow:
    def exit(self, reason=None):
        raise FlowExit(reason)


_RPC_TAG = os.environ.pop("FLOWKIT_RPC_TAG", "")
_RPC_BUF = bytearray()


def _rpc(op, **kwargs):
    payload = {"op": op}
    payload.update(kwargs)
    sys.stderr.flush()
    data = ("\n" + _RPC_TAG + json.dumps(payload) + "\n").encode("utf-8")
    view = memoryview(data)
    offset = 0
    while offset < len(data):
        written = os.write(2, view[offset:])
        offset += written
    while True:
        nl = _RPC_BUF.find(b"\n")
        if nl != -1:
            raw = bytes(_RPC_BUF[:nl]).decode("utf-8")
            del _RPC_BUF[: nl + 1]
            break
        chunk = os.read(0, 4096)
        if not chunk:
            raw = bytes(_RPC_BUF).decode("utf-8")
            _RPC_BUF.clear()
            break
        _RPC_BUF.extend(chunk)
    if not raw:
        raise RuntimeError("RPC channel closed")
    res = json.loads(raw)
    if not res.get("ok"):
        raise RuntimeError(res.get("error") or "RPC call failed")
    return res.get("value")


class DataStore:
    """Persistent workflow KV store proxied over the parent runtime RPC channel."""

    def get(self, key, default=None):
        val = _rpc("kv.get", key=key)
        return default if val is None else val

    def set(self, key, value):
        _rpc("kv.set", key=key, value=value)
        return value

    def delete(self, key):
        _rpc("kv.delete", key=key)

    def keys(self):
        return _rpc("kv.keys") or []


class PD:
    def __init__(self, steps):
        self.steps = steps
        self.flow = Flow()
        self.store = DataStore()
        self._exports = {}
        self._response = None

    def export(self, key, value):
        self._exports[key] = value

    def respond(self, response):
        self._response = response

    def secret(self, name):
        return _rpc("secret", name=name)

    def emit(self, name, payload=None):
        return _rpc("emit", name=name, payload=payload) or []

    def log(self, *args):
        print(*args, flush=True)


def load_handler(path):
    spec = importlib.util.spec_from_file_location("flowkit_user_step", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    handler = getattr(module, "handler", None)
    if not callable(handler):
        raise RuntimeError("python code step must define `def handler(pd)`")
    return handler


def main():
    steps_path = os.environ["PIPEDREAM_STEPS"]
    code_path = os.environ.pop("FLOWKIT_CODE")
    result_path = os.environ.pop("FLOWKIT_RESULT")

    with open(steps_path, "r", encoding="utf-8") as handle:
        steps = json.load(handle)

    pd = PD(steps)
    result = {"exports": {}, "response": None, "exit": None}
    status = "ok"

    try:
        handler = load_handler(code_path)
        returned = handler(pd)
        if isinstance(returned, dict):
            merged = dict(returned)
            merged.update(pd._exports)
            result["exports"] = merged
        else:
            result["exports"] = pd._exports
        if pd._response is not None:
            result["response"] = pd._response
    except FlowExit as exc:
        status = "exit"
        result["exit"] = exc.reason or "flow.exit"
        result["exports"] = pd._exports
    except BaseException:
        status = "error"
        traceback.print_exc()
        result["exports"] = pd._exports

    result["status"] = status
    with open(result_path, "w", encoding="utf-8") as handle:
        json.dump(result, handle, default=str)

    # Always exit 0: the status field distinguishes failure so the parent can
    # show the traceback rather than a bare exit code.
    sys.exit(0)


if __name__ == "__main__":
    main()

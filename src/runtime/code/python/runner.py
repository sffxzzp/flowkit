"""Runs one Pipedream-compatible Python code step.

The user's file is imported and `handler(pd)` is called. `pd` mirrors the
Pipedream Python API closely enough that scripts copied from Pipedream run
unmodified: steps, respond, flow.exit, export, log.
"""

import importlib.util
import json
import os
import sqlite3
import sys
import traceback


class FlowExit(Exception):
    def __init__(self, reason=None):
        super().__init__(reason or "flow.exit")
        self.reason = reason


class Flow:
    def exit(self, reason=None):
        raise FlowExit(reason)


class DataStore:
    """Same key/value store the UI and Node steps use, backed by SQLite."""

    def __init__(self, namespace):
        self.namespace = namespace

    def _connect(self):
        conn = sqlite3.connect(os.environ["FLOWKIT_DB"], timeout=10)
        conn.execute("PRAGMA journal_mode=WAL")
        return conn

    def get(self, key, default=None):
        with self._connect() as conn:
            row = conn.execute(
                "SELECT value FROM kv WHERE namespace = ? AND key = ?", (self.namespace, key)
            ).fetchone()
        if row is None:
            return default
        try:
            return json.loads(row[0])
        except json.JSONDecodeError:
            return default

    def set(self, key, value):
        from datetime import datetime, timezone

        now = datetime.now(timezone.utc).isoformat()
        payload = json.dumps(value)
        with self._connect() as conn:
            conn.execute(
                """INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)
                   ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value,
                   updated_at = excluded.updated_at""",
                (self.namespace, key, payload, now),
            )
        return value

    def delete(self, key):
        with self._connect() as conn:
            conn.execute("DELETE FROM kv WHERE namespace = ? AND key = ?", (self.namespace, key))

    def keys(self):
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT key FROM kv WHERE namespace = ? ORDER BY key", (self.namespace,)
            ).fetchall()
        return [row[0] for row in rows]


class PD:
    def __init__(self, steps):
        self.steps = steps
        self.flow = Flow()
        self.store = DataStore(os.environ.get("FLOWKIT_KV_NAMESPACE", "default"))
        self._exports = {}
        self._response = None

    def export(self, key, value):
        self._exports[key] = value

    def respond(self, response):
        self._response = response

    def log(self, *args):
        print(*args)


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
    code_path = os.environ["FLOWKIT_CODE"]
    result_path = os.environ["FLOWKIT_RESULT"]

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
        json.dump(result, handle)

    # Always exit 0: the status field distinguishes failure so the parent can
    # show the traceback rather than a bare exit code.
    sys.exit(0)


if __name__ == "__main__":
    main()

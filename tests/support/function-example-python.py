"""Run one documentation example with byte-body and clock stand-ins."""
import contextlib
import io
import json
import os
import sys
import time
import types


def http(method, url, headers=None, body=None):
    if not isinstance(method, str) or method not in {"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}:
        raise RuntimeError("HTTP_FAILED")
    if not isinstance(url, str):
        raise RuntimeError("HTTP_FAILED")
    if headers is not None and not isinstance(headers, (dict, list)):
        raise RuntimeError("HTTP_FAILED")
    if body is not None and not isinstance(body, (str, bytes)):
        raise RuntimeError("HTTP_FAILED")
    if url != "https://example.org/":
        raise RuntimeError("HTTP_DENIED")
    return {"status": 200, "headers": [], "body": b"example response"}


def secret(name):
    if not isinstance(name, str):
        raise RuntimeError("SECRET_FAILED")
    if name != "example-secret":
        raise RuntimeError("SECRET_DENIED")
    return "x" * 8


def main():
    request = json.load(sys.stdin)
    helper = types.ModuleType("falcone")
    helper.http, helper.secret = http, secret
    sys.modules["falcone"] = helper
    os.environ["APP_LABEL"] = "example"
    time.time = lambda: 0.0
    output = io.StringIO()
    result = {}
    with contextlib.redirect_stdout(output):
        try:
            namespace = {}
            with contextlib.redirect_stdout(io.StringIO()):
                exec(compile(request["source"], "source.py", "exec"), namespace)
            time.time = lambda: 1798718400.0
            result["result"] = namespace["main"](request["input"])
        except Exception as error:
            result["error"] = type(error).__name__ + ": " + str(error)
    result["logs"] = output.getvalue().splitlines()
    print(json.dumps(result))


if __name__ == "__main__":
    main()

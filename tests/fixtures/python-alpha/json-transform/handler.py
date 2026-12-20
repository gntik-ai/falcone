"""Deterministic compatibility sample; no third-party packages or host calls."""
import json


class Handler:
    def handle(self, params: bytes) -> bytes:
        items = json.loads(bytes(params))["items"]
        return json.dumps(
            {"count": len(items), "names": [item["name"] for item in items],
             "total": sum(item["qty"] for item in items)},
            separators=(",", ":"),
        ).encode()

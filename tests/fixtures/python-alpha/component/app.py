"""Bind the journey's JSON entry point to the owner's byte-oriented WIT."""
import json
from wit_world import exports
import source


class Handler(exports.Handler):
    def handle(self, params: bytes) -> bytes:
        return json.dumps(source.handle(json.loads(bytes(params)))).encode()

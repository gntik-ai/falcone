"""Conservative January precheck; parse tenant source without executing it."""
import ast
import json
import sys

# A deliberately small standard-library subset; third-party catalogue is unqualified.
CATALOGUE = {"json", "re", "string", "textwrap", "collections", "itertools", "functools", "operator", "copy", "decimal", "fractions", "enum", "dataclasses", "typing"}
NATIVE = {"ctypes", "cffi", "_ctypes", "numpy", "scipy", "math", "cmath", "_decimal", "_sqlite3", "_ssl"}
PROCESS = {"subprocess", "multiprocessing", "pty"}
UNSUPPORTED = {"socket", "ssl", "os", "sys", "importlib", "builtins", "marshal", "pickle"}
CODES = set()
try:
    tree = ast.parse(sys.stdin.read())
    for node in ast.walk(tree):
        names = []
        if isinstance(node, ast.Import):
            names = [entry.name for entry in node.names]
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                CODES.add("WASM-PACKAGE-NOT-IN-CATALOGUE")
            names = [node.module or ""]
        for name in names:
            root = name.split(".")[0]
            if root in NATIVE:
                CODES.add("WASM-NATIVE-LIBRARY")
            elif root in PROCESS:
                CODES.add("WASM-PROCESS-SPAWN")
            elif root in UNSUPPORTED:
                CODES.add("WASM-UNSUPPORTED-API")
            elif root not in CATALOGUE:
                CODES.add("WASM-PACKAGE-NOT-IN-CATALOGUE")
        if isinstance(node, ast.Name) and (node.id.startswith("__") or node.id in {"eval", "exec", "compile", "__import__", "open", "globals", "locals", "getattr", "setattr", "vars"}):
            CODES.add("WASM-UNSUPPORTED-API")
        if isinstance(node, ast.alias) and node.name.startswith("_"):
            CODES.add("WASM-UNSUPPORTED-API")
        if isinstance(node, ast.Attribute) and node.attr.startswith("_"):
            CODES.add("WASM-UNSUPPORTED-API")
except (SyntaxError, ValueError, RecursionError):
    CODES.add("WASM-UNSUPPORTED-API")
print(json.dumps(sorted(CODES)))

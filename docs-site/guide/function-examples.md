# Function examples

Each block is a complete source file. Deploy it with the language and entry point
from the [Functions guide](/guide/functions). Every example takes `{}` as input.
Use `source.py`, `source.js`, `source.ts`, `source.go`, `Function.java` or
`Function.cs` for the six languages respectively.

For **settings**, set `execution.environment` to `{"APP_LABEL":"example"}`.
The result is `{"label":"example"}` and the log line is `settings read`.
For **secret**, create a workspace secret under the placeholder name
`example-secret`, grant that name in `execution.secrets`, and keep its value out
of source. The result is `{"configured":true}` when it can be read.
For **https**, grant `example.org` in `execution.allowedHosts`. The installation
must allow outside calls. The result holds the actual response status and UTF-8
body. Tests use status `200` and body `example response`; the live website can
answer differently. These examples send no secret to that website.

For **date**, the result is Unix time in milliseconds read inside the call.
At the fixed test time `2026-12-31T12:00:00Z`, it is `{"unixMs":1798718400000}`.
For **failure**, the call fails and the result is `{"error":"The execution failed."}`.
The activation has status `failed`, error type `execution_failed` and
`worker.detail.reason` of `handler_failed`. Open the call's log for the cause:
`handler error: <type>: <message>` (Go logs the error's text without a type).
The expected failure lines below show these log lines. The caller does not see
that message; a Function that wants to tell its caller something returns a normal
value. For **minimal**, the result is `{"hello":"world"}`.
HTML comments give the test inputs and expected results beside each source block.

The local test sends all 36 examples through this repository's deployment
admission checks. It checks runtime ids, fixed entry points, secret names, allowed
hosts and secret helper detection. It runs Python, JavaScript and TypeScript with
stand-ins, not the Wasm runtime. Go, Java and .NET are neither compiled nor run.
Separate **guide example rules** read the marked source text in all six languages.
They require the entry point form taught here exactly once, allow only the imports
these examples need, check the shown helper names and arguments, and refuse
process, socket, file and eval calls. These small rules are not a language parser
or the builder's checks. The builder's checks are done on staging.

## Python

### Python: minimal

<!-- function-example {"language":"python","kind":"minimal","input":{},"logs":[],"result":{"hello":"world"}} -->

```python
def main(params):
    return {"hello": "world"}
```

### Python: settings

<!-- function-example {"language":"python","kind":"settings","input":{},"logs":["settings read"],"result":{"label":"example"}} -->

```python
import os

def main(params):
    print("settings read")
    return {"label": os.environ["APP_LABEL"]}
```

### Python: secret

<!-- function-example {"language":"python","kind":"secret","input":{},"logs":[],"result":{"configured":true}} -->

```python
import falcone

def main(params):
    return {"configured": len(falcone.secret("example-secret")) > 0}
```

### Python: HTTPS

<!-- function-example {"language":"python","kind":"https","input":{},"logs":[],"result":{"status":200,"body":"example response"}} -->

```python
import falcone

def main(params):
    response = falcone.http("GET", "https://example.org/")
    return {"status": response["status"], "body": response["body"].decode("utf-8")}
```

### Python: date

<!-- function-example {"language":"python","kind":"date","input":{},"logs":[],"result":{"unixMs":1798718400000}} -->

```python
import time

def main(params):
    return {"unixMs": int(time.time() * 1000)}
```

### Python: failure

Expected failure: log line `handler error: ValueError: Example failure`.

<!-- function-example {"language":"python","kind":"failure","input":{},"logs":[],"error":"ValueError: Example failure"} -->

```python
def main(params):
    raise ValueError("Example failure")
```

## JavaScript

### JavaScript: minimal

<!-- function-example {"language":"javascript","kind":"minimal","input":{},"logs":[],"result":{"hello":"world"}} -->

```javascript
export function main(params) {
  return {hello: "world"};
}
```

### JavaScript: settings

<!-- function-example {"language":"javascript","kind":"settings","input":{},"logs":["settings read"],"result":{"label":"example"}} -->

```javascript
export function main(params) {
  console.log("settings read");
  return {label: process.env.APP_LABEL};
}
```

### JavaScript: secret

<!-- function-example {"language":"javascript","kind":"secret","input":{},"logs":[],"result":{"configured":true}} -->

```javascript
export function main(params) {
  return {configured: falcone.secret("example-secret").length > 0};
}
```

### JavaScript: HTTPS

<!-- function-example {"language":"javascript","kind":"https","input":{},"logs":[],"result":{"status":200,"body":"example response"}} -->

```javascript
export async function main(params) {
  const response = await falcone.http("GET", "https://example.org/");
  return {status: response.status, body: new TextDecoder().decode(response.body)};
}
```

### JavaScript: date

<!-- function-example {"language":"javascript","kind":"date","input":{},"logs":[],"result":{"unixMs":1798718400000}} -->

```javascript
export function main(params) {
  return {unixMs: Date.now()};
}
```

### JavaScript: failure

Expected failure: log line `handler error: Error: Example failure`.

<!-- function-example {"language":"javascript","kind":"failure","input":{},"logs":[],"error":"Error: Example failure"} -->

```javascript
export function main(params) {
  throw new Error("Example failure");
}
```

## TypeScript

### TypeScript: minimal

<!-- function-example {"language":"typescript","kind":"minimal","input":{},"logs":[],"result":{"hello":"world"}} -->

```typescript
export function main(params: Record<string, unknown>) {
  return {hello: "world"};
}
```

### TypeScript: settings

<!-- function-example {"language":"typescript","kind":"settings","input":{},"logs":["settings read"],"result":{"label":"example"}} -->

```typescript
export function main(params: Record<string, unknown>) {
  console.log("settings read");
  return {label: process.env.APP_LABEL};
}
```

### TypeScript: secret

<!-- function-example {"language":"typescript","kind":"secret","input":{},"logs":[],"result":{"configured":true}} -->

```typescript
export function main(params: Record<string, unknown>) {
  return {configured: falcone.secret("example-secret").length > 0};
}
```

### TypeScript: HTTPS

<!-- function-example {"language":"typescript","kind":"https","input":{},"logs":[],"result":{"status":200,"body":"example response"}} -->

```typescript
export async function main(params: Record<string, unknown>) {
  const response = await falcone.http("GET", "https://example.org/");
  return {status: response.status, body: new TextDecoder().decode(response.body)};
}
```

### TypeScript: date

<!-- function-example {"language":"typescript","kind":"date","input":{},"logs":[],"result":{"unixMs":1798718400000}} -->

```typescript
export function main(params: Record<string, unknown>) {
  return {unixMs: Date.now()};
}
```

### TypeScript: failure

Expected failure: log line `handler error: Error: Example failure`.

<!-- function-example {"language":"typescript","kind":"failure","input":{},"logs":[],"error":"Error: Example failure"} -->

```typescript
export function main(params: Record<string, unknown>) {
  throw new Error("Example failure");
}
```

## Go

### Go: minimal

<!-- function-example {"language":"go","kind":"minimal","input":{},"logs":[],"result":{"hello":"world"}} -->

```go
package main

func Main(params map[string]any) (any, error) {
    return map[string]any{"hello": "world"}, nil
}
```

### Go: settings

<!-- function-example {"language":"go","kind":"settings","input":{},"logs":["settings read"],"result":{"label":"example"}} -->

```go
package main

import ("fmt"; "os")

func Main(params map[string]any) (any, error) {
    fmt.Println("settings read")
    return map[string]any{"label": os.Getenv("APP_LABEL")}, nil
}
```

### Go: secret

<!-- function-example {"language":"go","kind":"secret","input":{},"logs":[],"result":{"configured":true}} -->

```go
package main

import "falcone.local/go-profile/bindings"

func Main(params map[string]any) (any, error) {
    value, err := falcone.Secret("example-secret")
    if err != nil { return nil, err }
    return map[string]any{"configured": len(value) > 0}, nil
}
```

### Go: HTTPS

<!-- function-example {"language":"go","kind":"https","input":{},"logs":[],"result":{"status":200,"body":"example response"}} -->

```go
package main

import "falcone.local/go-profile/bindings"

func Main(params map[string]any) (any, error) {
    response, err := falcone.HTTP("GET", "https://example.org/", nil, nil)
    if err != nil { return nil, err }
    return map[string]any{"status": response.Status, "body": response.Text()}, nil
}
```

### Go: date

<!-- function-example {"language":"go","kind":"date","input":{},"logs":[],"result":{"unixMs":1798718400000}} -->

```go
package main

import "time"

func Main(params map[string]any) (any, error) {
    return map[string]any{"unixMs": time.Now().UnixMilli()}, nil
}
```

### Go: failure

Expected failure: log line `handler error: Example failure`.

<!-- function-example {"language":"go","kind":"failure","input":{},"logs":[],"error":"Example failure"} -->

```go
package main

import "errors"

func Main(params map[string]any) (any, error) {
    return nil, errors.New("Example failure")
}
```

## Java

### Java: minimal

<!-- function-example {"language":"java","kind":"minimal","input":{},"logs":[],"result":{"hello":"world"}} -->

```java
import java.util.Map;
public class Function {
    public static Object main(Map<String, Object> params) {
        return Map.of("hello", "world");
    }
}
```

### Java: settings

<!-- function-example {"language":"java","kind":"settings","input":{},"logs":["settings read"],"result":{"label":"example"}} -->

```java
import java.util.Map;
public class Function {
    public static Object main(Map<String, Object> params) {
        System.out.println("settings read");
        return Map.of("label", System.getenv("APP_LABEL"));
    }
}
```

### Java: secret

<!-- function-example {"language":"java","kind":"secret","input":{},"logs":[],"result":{"configured":true}} -->

```java
import java.util.Map;
public class Function {
    public static Object main(Map<String, Object> params) {
        return Map.of("configured", !Falcone.secret("example-secret").isEmpty());
    }
}
```

### Java: HTTPS

<!-- function-example {"language":"java","kind":"https","input":{},"logs":[],"result":{"status":200,"body":"example response"}} -->

```java
import java.util.Map;
public class Function {
    public static Object main(Map<String, Object> params) {
        Falcone.Response response = Falcone.http("GET", "https://example.org/", Map.of(), new byte[0]);
        return Map.of("status", response.status, "body", response.text());
    }
}
```

### Java: date

<!-- function-example {"language":"java","kind":"date","input":{},"logs":[],"result":{"unixMs":1798718400000}} -->

```java
import java.util.Map;
public class Function {
    public static Object main(Map<String, Object> params) {
        return Map.of("unixMs", System.currentTimeMillis());
    }
}
```

### Java: failure

Expected failure: log line `handler error: java.lang.IllegalStateException: Example failure`.

<!-- function-example {"language":"java","kind":"failure","input":{},"logs":[],"error":"java.lang.IllegalStateException: Example failure"} -->

```java
import java.util.Map;
public class Function {
    public static Object main(Map<String, Object> params) {
        throw new IllegalStateException("Example failure");
    }
}
```

## .NET (C#)

### .NET (C#): minimal

<!-- function-example {"language":"dotnet","kind":"minimal","input":{},"logs":[],"result":{"hello":"world"}} -->

```csharp
using System.Text.Json.Nodes;
public static class Function {
    public static JsonNode? Main(JsonObject p) => new JsonObject { ["hello"] = "world" };
}
```

### .NET (C#): settings

<!-- function-example {"language":"dotnet","kind":"settings","input":{},"logs":["settings read"],"result":{"label":"example"}} -->

```csharp
using System;
using System.Text.Json.Nodes;
public static class Function {
    public static JsonNode? Main(JsonObject p) {
        Console.WriteLine("settings read");
        return new JsonObject { ["label"] = Environment.GetEnvironmentVariable("APP_LABEL") };
    }
}
```

### .NET (C#): secret

<!-- function-example {"language":"dotnet","kind":"secret","input":{},"logs":[],"result":{"configured":true}} -->

```csharp
using System.Text.Json.Nodes;
public static class Function {
    public static JsonNode? Main(JsonObject p) =>
        new JsonObject { ["configured"] = Falcone.Secret("example-secret").Length > 0 };
}
```

### .NET (C#): HTTPS

<!-- function-example {"language":"dotnet","kind":"https","input":{},"logs":[],"result":{"status":200,"body":"example response"}} -->

```csharp
using System;
using System.Collections.Generic;
using System.Text.Json.Nodes;
public static class Function {
    public static JsonNode? Main(JsonObject p) {
        var response = Falcone.Http("GET", "https://example.org/", new Dictionary<string, string>(), Array.Empty<byte>());
        return new JsonObject { ["status"] = response.Status, ["body"] = response.Text };
    }
}
```

### .NET (C#): date

<!-- function-example {"language":"dotnet","kind":"date","input":{},"logs":[],"result":{"unixMs":1798718400000}} -->

```csharp
using System;
using System.Text.Json.Nodes;
public static class Function {
    public static JsonNode? Main(JsonObject p) =>
        new JsonObject { ["unixMs"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() };
}
```

### .NET (C#): failure

Expected failure: log line `handler error: InvalidOperationException: Example failure`.

<!-- function-example {"language":"dotnet","kind":"failure","input":{},"logs":[],"error":"InvalidOperationException: Example failure"} -->

```csharp
using System;
using System.Text.Json.Nodes;
public static class Function {
    public static JsonNode? Main(JsonObject p) {
        throw new InvalidOperationException("Example failure");
    }
}
```

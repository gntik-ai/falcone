# Console session invalidation redirect

The web console stores the active shell session in `window.sessionStorage` through
`legacy source at 69296937330b61be2bbf2c7267520196499fc038:src/lib/console-session.ts`. Protected console routes are guarded by
`legacy source at 69296937330b61be2bbf2c7267520196499fc038:src/components/auth/ProtectedRoute.tsx`.

## Expired or revoked active sessions

When a protected console request fails with `401`, `requestConsoleSessionJson` attempts a silent
refresh using `POST /v1/auth/login-sessions/{sessionId}/refresh`. If the refresh succeeds, the
session snapshot is replaced and the original request is retried with the new access token.

If the refresh cannot proceed or fails definitively because the refresh token is expired, invalid,
or the session was revoked, the console:

- clears the stored shell session;
- persists the login status hint used by the unauthenticated screen;
- emits a browser-local console session invalidation event;
- has every mounted `ProtectedRoute` store the current protected route intent and deny the route,
  which navigates to `/login`.

The authenticated shell and protected child content are unmounted as part of this redirect. The
operator sees the unauthenticated login screen instead of a broken authenticated shell, and the
stored intent allows login recovery to return to the originally requested protected URL.

## Request access errors after refresh

A 401 from the request retried after a successful refresh is an access error of
that request. The refreshed session stays active. The page shows the error with
Retry so the tester can recover without signing in again. Concurrent request
failures do not clear the session or redirect to login.

Only an unavailable or failed session refresh signs the user out through the
invalidation flow described above. There is no retry-401 handler registration or
per-request invalidation opt-out.

## Scope

This behavior is frontend-only. It uses the existing `401` response and existing refresh endpoint;
it does not change OpenAPI schemas, generated clients, response shapes, status codes, auth claims,
or backend routes.

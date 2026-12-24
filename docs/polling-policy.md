# BLUETTI Cloud Polling / Backoff / Rate-Limit Policy

Status: implemented as `src/lib/bluetti-polling-policy.ts` (`BluettiPollingPolicy`).
Wiring into the adapter polling loop is a follow-up (see #16).

The upstream BLUETTI cloud rate limits are not officially documented, so the
policy is conservative and self-adjusting rather than tuned to a known quota.

## Polling interval

- **Base interval**: configurable (`pollInterval`), default `30_000 ms`.
- **Minimum floor**: `15_000 ms`. Any configured or computed interval is clamped
  up to this floor to avoid hammering the cloud, even if a user sets a smaller value.

## Backoff on failure

Failures are classified by `BluettiPollErrorKind`:

| Kind | Class | Effect |
|---|---|---|
| `timeout`, `network`, `http`, `api`, `invalid_response` | **backoff** | Increments the failure streak; delay grows exponentially. Leaves `authFailed` as it is. |
| `auth` | **login invalid** | BLUETTI rejected the token refresh, or a token is missing. Sets `authFailed` at once, does **not** escalate backoff, resets the failure streak. |
| `auth_rejected` | **poll rejected** | Every request of the poll was rejected although the refresh worked. No backoff, resets the failure streak, sets `authFailed` only at the limits below. |

A token refresh that fails temporarily (network, timeout, 5xx, 429) counts as `network`.

Backoff delay after `n` consecutive backoff-class failures:

```
delay = clamp(base * factor^n, min = 15_000 ms, max = 900_000 ms)
```

with `factor = 2` and a cap of `15 min`. This ensures repeated cloud/network
failures do not hammer the API while still retrying periodically.

## Auth failure

A short rejection by BLUETTI is not reported as an auth failure. For
`auth_rejected`, `authFailed` is set once **both** limits are reached:

- `AUTH_REJECTED_POLL_THRESHOLD` = `3` rejected polls in a row, and
- the first of them is at least `AUTH_REJECTED_MIN_DURATION_MS` = `30 min` ago.

Only a successful poll restarts the count; a network failure in between neither
counts nor restarts it.

Once set, the auth failure ends only with a successful poll or a new login (which
starts a new policy), not through a cloud outage. While it lasts,
`status.lastError` asks to log in again in the adapter settings, and one warning
is logged per failure phase.

## Outage suspicion

After `outageThreshold` (default `3`) consecutive backoff-class failures,
`isOutageSuspected()` returns `true`. Auth/config errors never raise outage
suspicion, keeping credential problems distinct from cloud/device outages —
input for the future health/outage model (#6, #8).

## Recovery

A successful poll (`recordSuccess()`) resets the failure streak and the count of
rejected polls, clears `authFailed` and `lastErrorKind`, and returns the next delay to the base
interval — recovery is immediate and predictable.

## Health snapshot

`health()` exposes `{ nextDelayMs, consecutiveFailures, outageSuspected,
authFailed, lastErrorKind, lastSuccessAt, lastFailureAt }` for diagnostics and
the health/outage model. The policy takes an injectable clock (`now`) for
deterministic tests.

# Rate windows — a 429 that names a time

A 429 is not a generic failure. It is the provider saying when it will answer again, and
it says so in a response header. A rate window is that statement kept in one place, so
the part that retries, the part that picks a target and the part that explains a reply
all read the same instant.

| where | module | question it answers |
| --- | --- | --- |
| wire | `src/core/models/rate-headers.ts` | what deadline did this response state? |
| one call | `src/core/models/chat-client.ts` | wait for it, or stop retrying? |
| across restarts | `src/core/models/rate-windows.ts` | may this target be tried now? |
| routing | `src/core/models/model-adapter.ts` | should the fallback go first? |
| interface | Models pane, `looma:model.rate-windows` | why did the other model answer? |

## 1. Why this exists

Three things were missing together, and each one hid the others:

1. **The headers were thrown away.** A 429 became `rate-limit, retryable` plus the first
   300 characters of the body; `Retry-After` and every `*-reset` header were dropped. The
   fixed `250 ms × 2^n` backoff then asked again 250 ms after the provider had said "29
   seconds" — the way a soft limit turns into a temporary ban.
2. **Nothing outlived the failure.** `provider_rate_limits` was created in schema v4
   with a comment saying failover could avoid a cooling target, and had no writer and no
   reader. A restart walked straight back into the provider.
3. **A skip would have been silent.** Choosing another target is right; doing it without
   saying so is how a person concludes their bound model is being ignored.

## 2. Reading the header

Checked in this order; the first one that yields a future instant wins.

| order | header | accepted form | `source` |
| --- | --- | --- | --- |
| 1 | `retry-after-ms` | milliseconds, bare number | `retry-after-ms` |
| 2 | `retry-after` | seconds, bare number, or an HTTP date | `retry-after` |
| 3 | any header whose name contains `ratelimit` and `reset` | a duration (`6m0s`, `1.5s`), delta seconds, or an absolute timestamp | `ratelimit-reset` for the exact name, `ratelimit-reset-header` otherwise |

- **The reset family is scanned, not listed.** Providers keep adding names
  (`x-ratelimit-reset-requests`, `anthropic-ratelimit-tokens-reset`, …), and a missing
  name would silently read as "no window".
- **Several reset headers take the latest end.** The provider said at least one limit
  stays exhausted until then, and nothing here can tell which one was hit; trying at the
  earliest would walk back into a limit that is still spent.
- **A bare `Retry-After` number is seconds, never milliseconds.** The standard says so,
  and reading it as milliseconds would shorten a 30-second wait to 30 ms.
- **Bare numbers in reset headers are read by magnitude:** ≥ 1e12 is epoch milliseconds,
  ≥ 1e9 is epoch seconds, anything smaller is a delta in seconds.
- **Durations are parsed anchored at the cursor.** `6m0s` is read; `6m0sx` is refused
  instead of being read as its prefix — an unknown format becoming a number is worse than
  no number.
- **A window that ends at or before arrival is not a window.** `Retry-After: 0` means
  "go ahead now".
- **No header is `null`.** Nothing is invented; see §3 for what the client does then.

## 3. Waiting inside one call

`parseRateLimitWindow` returns `{ until, source, header }`; `mapHttpError` turns that into
`ModelError.retryAfterMs` (null when the provider stated nothing). `ChatClient.chat()`
then decides once per failure, in `retryWait`:

| the 429 states | what happens |
| --- | --- |
| no window | the old behaviour: wait `250 ms × 2^n` and retry, at most `maxRetries` retries (2 by default → 3 attempts) |
| a window of at most the ceiling | wait `max(backoff, window)` and retry — the provider's number wins because the backoff is a guess and the header is a statement |
| a window longer than the ceiling | stop retrying at once; the error says `HTTP 429, retry in 30s` |

The ceiling is `MAX_RETRY_WAIT_MS = 5_000` and `CallOptions.maxRetryWaitMs` overrides it
for one call. Five seconds is short enough that a person still sees an answer and long
enough to clear the one- and two-second windows providers do use. A window of thirty
seconds is not an offer to retry; stalling a turn that long is indistinguishable from a
hang, and the caller can do better with an error that carries the time — try a fallback,
or tell the person.

A 429 that arrives after text has already been streamed is still never retried: a second
answer must not be appended to the first.

## 4. Remembering the window

`RateWindowStore` is owned by `AppHost` and persisted in `provider_rate_limits`, one row
per `providerId::model`. `model: ''` means the provider said it covers all of its models,
and `coolingAt(providerId, model)` answers with whichever of the scoped and the
provider-wide window ends later. `status` is the HTTP status that opened it; `0` means
nothing answered.

Rules the store keeps, each because its failure mode is invisible:

1. **A later end is kept; an earlier one cannot shorten it.** Two responses in flight
   can arrive out of order, and honouring the older, shorter one would retry before the
   provider's own latest word.
2. **A window is clamped, not trusted.** `MAX_WINDOW_MS` is one hour from `observedAt`.
   `Retry-After: 999999999` is a broken gateway or a wrong clock, not a request to
   disable a target for thirty years — and nobody would notice.
3. **A window in the past is dropped, not stored.** The provider that answered
   `Retry-After: 0` is telling us to go ahead.
4. **It is written the moment it is seen.** `ChatClient` reports through `onRateLimit`,
   `AppHost.noteRateLimit` records it and calls `save()`. A failed save goes into the
   host's error list; it does not replace the 429 the caller is about to receive, because
   the refusal is the caller's problem and the bookkeeping is ours.
5. **Expired rows are pruned during every save.** The deletion is committed with the
   rest of the cycle, or the table would keep windows about the past that nothing will
   ever consult.
6. **Restore revalidates under today's rules.** A row with a non-string provider or
   model, a non-numeric end, an unknown source, or an end already gone is dropped, and
   the remaining end is clamped again. The dropped ids are adopted into the writer, so
   the next save deletes them instead of leaving them on disk.

`source` is a closed set — `retry-after-ms`, `retry-after`, `ratelimit-reset`,
`ratelimit-reset-header`, `backoff` — because the interface shows a person where the
number came from, and "some header said so" is worse than naming the one that did.
`backoff` is accepted by the store but **no code path writes it today**: every window
comes from a header a provider sent. It exists so that a window this app assumed for
itself could never be presented as one the provider stated.

## 5. Choosing a target

`ModelAdapterConfig.coolingFor(target)` is a lookup, passed by `AppHost` as
`rateWindows.coolingAt(providerId, model, clock())` and read at call time, so a window
recorded one turn ago changes the next turn's route without rebuilding the adapter.

- **Primary cooling and a distinct fallback bound → the fallback goes first.** The
  primary is not asked. The reply carries `servedBy` (the fallback), `servedByFallback`
  (the primary) and `coolingSkipped: { target, until }`. On success `stats.failovers`
  and `stats.cooldownSkips` both count it: the fallback did answer, and separately
  nothing broke — a rising `cooldownSkips` means a provider is limiting us, not failing.
- **No fallback (or a fallback identical to the primary) → the primary is still tried.**
  One refused request is better than an outage this code invented for itself.
- **A failing stand-in falls through to the primary, once.** The failover path below
  knows the stand-in was tried and does not offer it again. If the stand-in had already
  streamed text, its error is reported instead: two answers must not be glued together.
- **When the window ends the primary is first again, with no clearing step.** Cooling is
  a comparison with the clock; the row merely stops matching.

## 6. The read-only view

| channel | request | response |
| --- | --- | --- |
| `looma:model.rate-windows` | none | `{ windows: RateWindow[], at: number }` |

- `windows` holds only windows still in the future, soonest first; `at` is the host's
  clock at the time of the read, so the interface measures every countdown against the
  same instant the list was filtered by.
- The channel is on the local API allow-list and is marked `none` in
  `CHANNEL_PERSISTENCE` (`src/host/channel-policy.ts`). The
  same rows the failover path consults can therefore be read by a script on the same
  machine — which is how a monitor notices a provider going quiet.
- The Models pane shows a **Rate windows** card when at least one window is live: the
  provider label, the model (or "all models"), `cooling until …` and the header the
  number came from. With no window the card is not rendered at all.
- `AppStore.refresh()` treats an unanswerable host as `{ windows: [] }`: a missing
  window list is not a reason to blank the page.

## 7. What this is not

- **Not a quota tracker.** It reads the deadline a 429 stated. It does not count tokens,
  predict a limit, or throttle ahead of a refusal.
- **Not a timer.** Nothing wakes up when a window ends; the next call simply finds it
  expired.
- **Not a provider ban.** With no other target the primary is still tried.
- **Not shared between machines.** The windows live in the local database.
- **Not retroactive.** Nothing reads a provider's remaining quota from a successful
  response.

## 8. Checking it by hand

```bash
node --test tests/rate-windows.test.ts
# 21 tests, including a real 429 round trip against a local server and a window that
# survives a new AppHost on the same database
```

What the parser makes of a response, without a network:

```bash
node --input-type=module -e "
import { parseRateLimitWindow } from './src/core/models/rate-headers.ts';
const at = 1700000000000;
console.log(parseRateLimitWindow(new Headers({ 'retry-after': '29' }), at));
// { until: 1700000029000, source: 'retry-after', header: 'retry-after' }
console.log(parseRateLimitWindow(new Headers({ 'x-ratelimit-reset-requests': '6m0s' }), at));
// { until: 1700000360000, source: 'ratelimit-reset-header', header: 'x-ratelimit-reset-requests' }
console.log(parseRateLimitWindow(new Headers({ 'retry-after': 'nonsense' }), at));
// null
"
```

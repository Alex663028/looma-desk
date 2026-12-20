# Triggers — schedule and inbound webhook

A trigger starts a round without a person typing. Two kinds share one record:

| kind | starts when | stored schedule |
| --- | --- | --- |
| `interval` | its next slot passes | `nextRunAt` |
| `webhook` | a caller presents the secret | none |

Both end at the same place: the instruction is posted to the conversation's transcript
as a human message, and one round runs on it.

## 1. Why this exists

A conversation records who spoke; a task records what an agent owes. Neither covers
"nobody is here, run this at 09:00". Without a trigger the only way to keep a project
moving was for a person to keep typing, which is exactly what a control plane is meant
to remove.

## 2. Rules the store enforces

These live in `src/core/triggers/trigger-store.ts`, not in the host, because each one has
a failure mode that is invisible from the outside:

1. **The secret is never stored.** A webhook secret is generated with 256 bits of
   entropy, returned once in the reply to `create`, and kept only as `sha256:<hex>`.
   Reading the database, an export or a backup therefore cannot produce a working
   credential.
2. **A missed window is not replayed.** The next slot is the smallest
   `base + k × interval` strictly after the firing time, so an hourly trigger that was
   due while the app was closed fires at most once after it reopens and then resumes its
   original phase. Catching up would spend one round per missed window on questions
   nobody is waiting for.
3. **A trigger that keeps failing pauses itself.** Three consecutive failed runs switch
   it off and record why in `lastError`. An hourly trigger on a revoked key would
   otherwise fail every hour forever with nobody watching.
4. **An interval has a floor and a ceiling.** One minute is the floor — anything faster
   is a loop, not a schedule — and 24 hours is the ceiling. Values outside that range are
   refused rather than clamped.
5. **Re-enabling restarts the clock.** A trigger paused for a day must not fire
   immediately for the window it slept through, so enabling sets
   `nextRunAt = now + intervalMs` and clears the failure count.
6. **Restore revalidates.** A row written by an older build that today's rules would
   refuse — a five-second interval, a webhook with no digest, an unknown kind — is
   dropped, and the next save deletes it.

`runs` counts attempts, including failed ones: a firing that consumed its window has
still happened. `lastRunAt` is when that attempt started.

## 3. The inbound endpoint

```
POST /api/hooks/<triggerId>
x-looma-hook-secret: <secret>
content-type: application/json

{"text": "optional caller data"}
```

- `Authorization: Bearer <secret>` is accepted as an alternative to the custom header.
- The body may carry `text` (at most 2000 characters). It is appended to the trigger's
  own instruction under `[external payload]` and marked as data: a caller that forwards
  someone else's message must not be able to rewrite the standing instruction.
- Nothing else in the body is read.

| situation | status | body |
| --- | --- | --- |
| ran and the round completed | 200 | `{"ok":true,"ran":true}` |
| accepted, but that conversation already has a round in flight | 202 | `{"ok":true,"ran":false,"reason":"a round is already running"}` |
| the round ran and did not complete | 502 | `{"ok":false,"ran":true,"error":"the round did not complete"}` |
| missing secret | 401 | `{"error":"missing secret"}` |
| wrong secret | 401 | `{"error":"invalid secret"}` |
| id is not a webhook trigger | 404 | `{"error":"unknown webhook"}` |
| trigger exists but is switched off | 403 | `{"error":"this trigger is switched off"}` |
| more than 30 attempts in a minute | 429 | `{"error":"...","retryAfterMs":N}` |
| body over 8 KiB | 413 | `{"error":"request body too large"}` |
| any method other than POST | 405 | `{"error":"method not allowed"}` |

**The endpoint cannot read the conversation.** Every reply above is a fixed shape: a
caller learns whether the round ran, never what was said. The provider's own error text
goes to the server log, not to the caller, because it can name a model, a key or a path.

**The local token is not required.** The caller is a script or a git host that cannot
read a token that only exists inside this process. The 256-bit secret is the credential
and is compared in constant time (`timingSafeEqual`). Every attempt — right or wrong —
consumes the rate-limit allowance, so guessing is bounded rather than merely slowed.

**The `Host` allow-list does not apply to this route.** The rest of the local API requires
`Host` to name the loopback server, which is what blocks DNS rebinding. A webhook relay
rewrites `Host` to the public name, so holding this route to the same rule would make the
feature unusable behind a tunnel. The secret is therefore the only gate, and the answer
carries nothing worth rebinding for.

## 4. The scheduler

`AppHost.startTriggers()` starts one `setInterval` (default 15 s, `unref`'d so a
headless run still exits) that calls `tickTriggers()`. A tick walks the due list in
order and fires each trigger sequentially:

- Sequential, because two triggers on the same conversation would otherwise race for the
  round lock and the loser would report `busy` for no visible reason.
- A trigger whose conversation is mid-round is **not** recorded as a failure and keeps
  its slot; the next tick retries it. This is the ordinary collision of a schedule with
  a person typing.
- `close()` stops the timer before the database closes: a tick that starts afterwards
  writes into nothing.

Entry points call `startTriggers()` right after `restore()` — `serve.ts` for a headless
run and `src/shell/main.ts` for the desktop app. The schedule belongs to the conversation,
not to a window being open.

## 5. IPC and the local API

| channel | request | response |
| --- | --- | --- |
| `looma:trigger.list` | `{ groupId? }` | `Trigger[]` |
| `looma:trigger.create` | `{ groupId, prompt, kind, intervalMs? }` | `{ trigger, secret, hookPath }` |
| `looma:trigger.update` | `{ triggerId, prompt?, intervalMs?, enabled? }` | `Trigger` |
| `looma:trigger.remove` | `{ triggerId }` | `{ removed }` |
| `looma:trigger.run` | `{ triggerId }` | `{ trigger, reason, detail, messages }` |

- `secret` is non-null only in the reply to `create`, and only for a webhook.
- `hookPath` is `/api/hooks/<id>` for a webhook and `""` for an interval trigger.
  Building it on the host keeps the route and the store from disagreeing about where a
  webhook lives.
- The first four are marked `save` in `CHANNEL_PERSISTENCE`
  (`src/host/channel-policy.ts`): a change to what runs on its own is
  committed immediately.
- All five are on the local API allow-list. `looma:trigger.run` is there so a script on
  the same machine can drive a round without holding a webhook secret.

## 6. What this is not

- **Not a cron expression engine.** One interval per trigger, in whole minutes.
- **Not a job queue.** There is no retry ladder, no backoff, no priority. A failed run
  consumes its window; three failures pause the trigger.
- **Not a public endpoint.** The server binds loopback. Reaching the webhook from
  another machine means a tunnel, and a tunnel means forwarding to
  `127.0.0.1:<port>`.
- **Not authenticated by identity.** Any caller holding the secret is the same caller;
  there is no per-caller audit beyond the rate limiter.

## 7. Checking it by hand

```bash
# create a webhook trigger from the local API (token required), then:
curl -s -o /dev/null -w '%{http_code}\n' \
  -X POST http://127.0.0.1:4310/api/hooks/<triggerId> \
  -H 'x-looma-hook-secret: <secret>' \
  -H 'content-type: application/json' \
  -d '{"text":"from curl"}'
# 200 when a round ran, 202 while the conversation is busy, 401 for a wrong secret
```

# Takoyaki Status Dashboard — Design

- **Date:** 2026-12-10
- **Status:** Plan approved by owner in conversation; this doc is the
  transcription for final review before implementation planning.
- **Owner decisions captured:** separate status page (not a homepage
  section), per-command and per-service status, reasons for failures,
  real charts/graphs, 24h/7d ranges with 30-day retention, official
  GitHub/Discord/Supabase status auto-checks, detailed view gated by a
  token.

## 1. Intent and why

Takoyaki is a GitHub→Discord webhook bot (`src/index.js` +
`src/webhook-handler.js`) backed by Postgres on Supabase
(`src/database.js`, `pg` pool via `DATABASE_URL`). When activity stops
appearing in Discord, the owner cannot tell whether the fault is
GitHub not delivering, Supabase being down, Discord rejecting sends,
or Takoyaki's own routing. Today:

- `GET /health` returns `OK` unconditionally (`src/index.js:57`) —
  it does not check the database, Discord, or anything else.
- All diagnostics are `console.log/warn/error` on the server; several
  webhook drop paths log nothing useful or return silently.
- The webhook responds `200` for events it deliberately drops
  (unlinked sender, no tracked channel, event builds no message) and
  responds *before* the 2.5s event queue flushes to Discord
  (`src/event-queue.js`), so GitHub's own delivery log shows success
  even when nothing was posted.
- DB failures inside `webhookHandler` are not caught there; in
  Express 4 an async rejection is not forwarded to error handling,
  so the request can hang while `unhandledRejection` is merely logged
  (`src/index.js:212`).
- The public website (`docs/index.html`, static GitHub Pages) has no
  connection to the bot at all.

**Intent:** a live status page that (a) shows which internal service
is down *right now*, (b) shows which command is down/degraded and
why, (c) traces each webhook delivery to the exact stage/reason it
was delivered or dropped, and (d) distinguishes "GitHub/Discord/
Supabase themselves are down" from "our configuration/token is wrong"
using the providers' official status feeds.

## 2. Goals

1. **Per-service live status** for: bot process/Express, Discord
   gateway, Supabase/Postgres, GitHub API reachability, GitHub App
   API path (used by `/request-review`), webhook ingress + queue +
   Discord posting, OAuth callback route, and configuration/env
   presence.
2. **Per-command status**: every slash command and its interactive
   components (see §8), classified Up / Degraded / Down / Unknown,
   with last run time, last success, and a human-readable reason.
3. **Per-delivery trace**: recent webhook deliveries with outcome
   stage and reason code, plus a separate Discord-send log (the
   queue sends asynchronously after the HTTP response).
4. **Real charts** (Chart.js): per-service uptime strips, latency
   line chart (DB + Discord), webhooks/hour stacked bars by outcome,
   command success/failure bars. Ranges: 24h and 7d. History kept
   30 days.
5. **Official-status correlation**: cached fetches of the GitHub,
   Discord, and Supabase status summary feeds, shown beside our own
   probes, plus outbound links to the official pages.
6. Works for diagnosis **while a dependency is down** — live data must
   not depend on the database being up.
7. No new runtime dependencies for the bot; no build step; page
   matches the existing site theme.

## 3. Non-goals and anti-goals

- No alerting/notifications (no Discord/DM/email alerts) in v1.
- No storing raw webhook payloads, commit messages, PR/issue titles,
  access tokens, or any secret. Private repositories stay masked
  exactly as the existing formatter masks them.
- No separate monitoring service/deployment.
- No history beyond 30 days; no analytics beyond the charts above.
- Anti-goal: a dashboard that itself goes blind when Supabase is
  down, or that shows green for a command that has never been run.
  "Unknown (not tested yet)" is the honest state there.
- Anti-goal: changing delivery behaviour toward GitHub/Discord other
  than making currently-hanging DB errors return a retryable `503`
  (§7.3). Existing `200`-for-intentional-drops semantics are kept so
  GitHub does not pointlessly retry mail it will never route.

## 4. Audience and security model

- **Summary (public):** overall status, per-service up/down + latency,
  per-command status + last-run times, official-status indicators,
  and the aggregated chart series. No IDs, no error message text, no
  env-var names beyond counts.
- **Detail (token-gated):** env-var present/missing names, recent
  delivery log (delivery id, event/action, sender login, masked repo
  key, channel ids, reason code + message), Discord-send log,
  per-command last error messages, snapshot-save state.
- Gate: env var `STATUS_TOKEN`. Detail is requested with
  `Authorization: Bearer <token>` (header name is the builder's call
  if an equivalent is simpler; document it in `.env.example`).
  Constant-time comparison. If `STATUS_TOKEN` is unset, detail
  requests return `503 { error: "status_token_not_configured" }`;
  summary keeps working.
- The status page prompts for the token, keeps it only in
  `sessionStorage`, and never embeds it in shipped files.
- CORS: the page is served from the static site origin while the API
  is on the bot origin. Allow `GET` cross-origin (no credentials, no
  cookies are used anywhere). `Access-Control-Allow-Origin: *` for
  `GET /status.json` is acceptable **because** detail requires the
  bearer token secret; exposing the summary is intended. An optional
  `STATUS_ALLOWED_ORIGIN` env override is a builder decision, not a
  requirement.
- Never expose: `DATABASE_URL`, any token/secret value, Discord bot
  token, GitHub private key, user access tokens, webhook payloads,
  private repo names.

## 5. Approaches considered

**Approach 1 — in-bot live tracker + snapshots + static page
(CHOSEN).** The bot records deliveries/command runs in an in-memory
tracker, probes dependencies on a timer, saves 1-minute snapshot
buckets to Supabase when reachable, and serves read JSON. A separate
static page (`docs/status.html`) polls it every 10s and renders
Chart.js graphs. Pros: works during DB/GitHub/Discord outages, sees
internal drop reasons, fits the existing no-build codebase, no new
bot dependencies. Cons: live detail resets on restart (page labels
data "since deploy <time>"); if the bot process itself is down the
page can only show "bot unreachable".

**Approach 2 — database-only dashboard (rejected).** Store every
delivery/run as rows; page reads the DB. Persistent history, but
blind exactly when Supabase is down — one of the failures being
diagnosed — and adds write load + sensitive-data retention.

**Approach 3 — separate monitoring service (rejected).** Independent
and durable, but cannot see internal drop reasons without the bot
shipping it data; extra deploy/secrets. Overkill for v1.

**Embedding as a homepage section (rejected by owner).** Owner chose
a separate page. The homepage gets only a `Status` nav link.

## 6. Architecture overview

```
GitHub ──webhook──▶ Express /webhook ──▶ webhookHandler ──▶ event queue ──▶ Discord
                        │                      │                    │
OAuth (GitHub) ──▶ GET /auth/callback          │ records            │ records
Discord interactions ──▶ InteractionCreate ────┘                    ▼
                        │                                  status-tracker (singleton)
Probes (30s timer) ──────────────────────────────────────────────▶ │  deliveries ring buffer
Official status fetch (5m, cached) ──────────────────────────────▶ │  command aggregates
Snapshot writer (60s, if DB reachable) ──▶ status_snapshots table  │  minute buckets (7d ring)
                        ▲                                          │  probe/upstream cache
GET /status.json ───────┴──────────────────────────────────────────┘
        ▲ poll 10s (summary; + Bearer token ⇒ detail)
docs/status.html  (Chart.js; data merged server-side from DB + memory)
```

## 7. Live tracker (`src/status-tracker.js`, new)

A module singleton imported wherever recording is needed (mirrors the
existing `global.discordClient` pragmatism; avoids threading a new
dependency through every command file). All recording functions are
synchronous, allocation-capped, and must never throw into the caller.

State:

- `startedAt`, counters since start (per outcome code, per command
  result, per Discord-send result).
- **Deliveries ring buffer** (cap 200, newest first): `receivedAt`,
  `deliveryId` (from `x-github-delivery`, may be null),
  `event`, `action`, `senderLogin`, `repoKey` (private-masked via
  the same rule as `buildEventItem`: `private-<repo.id>` or owner/name),
  `outcome` (code below), `reason` (short human text),
  `channelCount`, `channelIds` (detail only), `durationMs` where
  measured.
- **Command aggregates** keyed `stats:me`, `stats:compare`,
  `stats:top`, `stats:top-day`, `stats:streak`, `github:link`,
  `github:unlink`, `setchannel`, `setchannel:standard_mode`,
  `setchannel:org_mode`, `setchannel:org_modal`,
  `request-review`, `request-review:component` (exact key set is the
  builder's, but every user-visible command/subcommand must have a
  row): `runs`, `successes`, `failures`, `lastRunAt`, `lastSuccessAt`,
  `lastFailureAt`, `lastErrorKind`, `lastErrorMessage` (sanitized,
  capped length), `lastDurationMs`.
- **Discord-send log** (cap 100): `sentAt`, `channelId`,
  `embedCount`, `ok`, `errorMessage`. This is deliberately separate
  from deliveries because queue flushes coalesce many deliveries;
  per-delivery→send correlation is not claimed.
- **Minute buckets** (ring, up to 7×24×60): `minuteStart` ISO,
  service states + latencies at that minute, webhook outcome counts
  accrued that minute, command success/failure counts accrued that
  minute. Current minute is live; on rollover it is frozen.
- **Probe cache** and **official-status cache** (§9), each with
  `checkedAt`.

### 7.1 Webhook instrumentation (`src/webhook-handler.js`)

Record one delivery at **every** exit of `webhookHandler`, preserving
the existing HTTP status for each path except §7.3:

| Outcome code | Condition (current code path) | HTTP |
|---|---|---|
| `received_ignored_event` | `star`/`installation`/`installation_repositories` early return | 200 |
| `invalid_signature` / `missing_signature` | header checks | 401 |
| `invalid_json` | parse failure | 400 |
| `no_sender` | no `parsed.sender.login` | 200 |
| `discord_unavailable` / `discord_not_ready` | client missing / 8s ready wait fails | 503 |
| `db_error` | any `readData`/`getOrgChannelsByOrgName`/`addCommitCount` throws (**new catch**, §7.3) | 503 |
| `no_message` | `buildEventItem` returns null for a routable event | 200 |
| `no_org_channel_or_unlinked` | standard path, sender not linked (`getUserByGithubLogin` null) | 200 |
| `no_channel` | no org channel resolved, or standard path resolves zero target channels and no fallback | 200 |
| `queued` | item(s) added to queue (record channel count) | 200 |
| `ok_noop_nonroutable` | non-routable event with no item | 200 |

Also record queue flush results from the `send` callback inside
`getChannelQueue` (`ok` / `discord_send_failed` with error message)
and from `createEventQueue` flush failures — the log, not the HTTP
response, is the source of truth for "did Discord actually get it".

### 7.2 Command instrumentation (`src/index.js` + command files)

Wrap the whole `InteractionCreate` dispatch in timing/error capture
keyed as in §7. Because several handlers catch internally and reply
with an ephemeral ❌ (notably `src/commands/stats.js` GraphQL errors
and `src/commands/request-review.js` load failures), a wrapper alone
would mark those "success". Therefore:

- Stats catch sites and request-review catch/component sites call a
  tracker `recordCommandFailure(key, kind, message)` (kind ∈
  `github_auth | github_api | github_rate_limited | db | discord |
  config | internal`, derived from `GitHubError.code` where available
  in `src/github.js`, else from HTTP status/message heuristics —
  exact mapping is builder's call).
- Org-mode rejections in `index.js` (`/github` and `/stats` while org
  mode active) count as *expected refusals*, recorded as failures
  with kind `config` and message "org mode active" — visible, not a
  crash.
- `/auth/callback` and `/auth/setup` (OAuth) are tracked as a
  service-level pseudo-command `oauth_callback` (success/failure +
  reason), not as a slash command.
- Success = handler completed without throwing *and* without a
  recorded explicit failure during that interaction.

### 7.3 Deliberate behaviour change

Wrap the DB-touching body of `webhookHandler` so a database exception
records `db_error` and returns `503` instead of hanging. GitHub
retries `5xx` deliveries, which is the correct semantics for a
transient DB outage; all other statuses are unchanged.

## 8. Command → dependency map and status derivation

| Command | Depends on |
|---|---|
| `setchannel` (+ standard/org buttons, org modal) | Discord, database |
| `github:link` | Discord, database, OAuth config (`GITHUB_CLIENT_ID/SECRET`, `BASE_URL`), OAuth callback route |
| `github:unlink` | Discord, database |
| `stats:me/compare/top/top-day/streak` | Discord, database, GitHub GraphQL with the *stored per-user* token (streak also renders an image in-process) |
| `request-review` (+ components) | Discord, database (tracked-channel lookup), GitHub App JWT/installation token (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`) |
| webhook pipeline (service row, not a command) | Express, database, Discord |

Status derivation (builder may tune windows; the rules are fixed):

1. Any required dependency currently **down** → command **Down**,
   reason names the dependency. (GitHub GraphQL/REST "down" here
   means our reachability probe or the official-status feed reports
   a relevant component incident — see §9 caveats.)
2. Else, if the most recent recorded run failed and there is no
   success after it → **Down** with that error.
3. Else if the command has both successes and failures since deploy
   (failures after the first success, or a failure rate the builder
   thresholds) → **Degraded**.
4. Else if ≥1 success since deploy → **Up**.
5. Else (no runs since deploy, deps healthy) → **Unknown —
   not tested yet**. Never fake-green.

Caveat to surface in UI text: a `/stats` failure frequently means
*that user's* stored GitHub token expired, not that `/stats` is
globally down. When the dominant recent failure kind is
`github_auth`, label the command **Degraded** with reason
"GitHub token problems for some users" rather than Down, unless
consecutive failures show otherwise (builder's threshold).

## 9. Probes and official-status correlation

Probe cadence 30s (first run at startup), each with ~2–3s timeout,
each returning `{ status: up|down|unknown, latencyMs, checkedAt,
reason }` and never throwing:

| Key | Check |
|---|---|
| `bot` | process alive (this code running), `uptime`, started-at |
| `express` | server listening (implied while API responds; listed for completeness in UI) |
| `database` | `SELECT 1` via exported `pingDatabase()` in `src/database.js` (new export; pool itself stays private) |
| `discord` | `client.isReady()` + `client.ws.ping` when ready |
| `github_api` | lightweight timed `GET https://api.github.com/` (classify network/timeout/5xx; a `401`/normal response still proves reachability) |
| `github_app` | `isGitHubAppConfigured()` + private-key parses (new exported check in `src/github.js`); full installation-token validation is **not** probed (needs an org) — config-invalid ⇒ Down, config-valid ⇒ Up with reason "not live-tested" |
| `config` | presence (never values) of `DISCORD_BOT_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `DATABASE_URL`, `DISCORD_CHANNEL_ID`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `BASE_URL`, `GITHUB_APP_NAME`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `STATUS_TOKEN`; missing critical ⇒ affected rows Degraded/Down per §8 map |
| `queue` | derived: last Discord-send result + queue internal state if exposed; "no sends yet" ⇒ Unknown |

**Official status feeds** (fetched every 5 min, cached, 3s timeout;
fetch failure ⇒ `unknown`, never "down"):
`https://www.githubstatus.com/api/v2/summary.json`,
`https://discordstatus.com/api/v2/summary.json`,
`https://status.supabase.com/api/v2/summary.json` (all verified live
2026-12-10). Extract overall indicator + relevant components
(GitHub: `Webhooks`, `API Requests`; Discord: `API`, `Gateway`;
Supabase: overall indicator) and active incident titles. UI shows
our probe **and** the official indicator side by side, e.g.
"GitHub: our check unreachable · githubstatus.com: Webhooks
incident → GitHub's side" vs "…: all operational → check our
token/config". Caveat stated in UI/docs: official pages lag and
cover platform-wide incidents only — they know nothing about this
bot's secrets, installation, or Supabase project/region.

## 10. Persistence: 1-minute snapshots (Supabase, best-effort)

New table via `ensureTables()`:

```sql
CREATE TABLE IF NOT EXISTS status_snapshots (
  id BIGSERIAL PRIMARY KEY,
  minute_start TIMESTAMPTZ NOT NULL,
  payload JSONB NOT NULL
);
-- index on minute_start; prune rows older than 30 days (on startup
-- and/or daily timer — builder's call)
```

- One row per minute: the frozen minute bucket (§7) — service
  states/latencies, webhook outcome counts, command result counts
  for that minute.
- Writer: 60s timer in `src/index.js`. If the save fails, the bucket
  stays in memory (merged back / retried next minute) and
  `lastSnapshotError` is recorded; snapshot failures must never crash
  or block the bot.
- History read: server merges DB rows (≤30d) with in-memory buckets
  (current process, ≤7d), deduped by `minute_start`, ascending.
  `historySource` (`database`/`memory`) is returned so the UI can
  label gaps honestly during DC outages.
- New exports in `src/database.js`: `pingDatabase()`,
  `saveStatusSnapshot(minuteStart, payload)`,
  `getStatusSnapshots(since)`, `pruneStatusSnapshots(before)`.

## 11. HTTP API (`src/index.js`)

| Route | Auth | Returns |
|---|---|---|
| `GET /health` | none | unchanged `"OK"` (external monitors may depend on it) |
| `GET /status.json?range=24h\|7d` | none | **summary**: `generatedAt`, `startedAt`, `overall`, `services[]`, `commands[]`, `official[]`, `history` (buckets for charts), `counters` (aggregated outcome/command totals for the range) |
| `GET /status.json?range=…` + valid Bearer | token | summary **plus** `detail`: `config[]` (name+present), `deliveries[]`, `discordSends[]`, `commandErrors` (in `commands[]`), `snapshot` state |
| `GET /status.json` + invalid/absent Bearer | — | summary only (200) — presence of a token header alone never changes shape unless valid; token-configured-but-wrong ⇒ summary + `detailLocked: true` |

Implementation notes for the builder: register routes respecting the
existing raw-body `/webhook` parser ordering; set CORS headers on
`/status.json` responses (and `OPTIONS` handling if preflight is
triggered by the `Authorization` header); JSON only; no new
dependencies.

## 12. Frontend: separate page `docs/status.html`

- Added to the existing static site; homepage (`docs/index.html`)
  gets only a `Status` nav link → `status.html`. Reuse the existing
  theme variables, fonts (Baloo 2 / Plus Jakarta Sans / JetBrains
  Mono), and card styles from `docs/index.html`.
- Sections, top to bottom: header (overall badge, "since deploy"
  time, last-refresh + unreachable banner, range toggle 24h/7d,
  token unlock control); **Services** cards (ours + official-status
  chip + outbound official-status links); **Commands** table
  (status pill, last run/success, reason); **Graphs** (Chart.js);
  **Recent deliveries** + **Discord sends** (detail only; locked
  placeholder otherwise).
- **Real graphs** (Chart.js from CDN, pinned version chosen and
  verified at build time; if `Chart` is undefined, show a fallback
  note and keep all numbers/tables working):
  1. Uptime strips — HTML segment rows per service over the range
     (hour buckets), green/amber/red/grey(no data).
  2. Latency line chart — DB + Discord ping ms (downsampled to a
     sane point count for 7d; method is builder's call).
  3. Webhooks/hour stacked bars — delivered + each drop-reason group
     (ignore-reason, auth/signature, unlinked, no-channel,
     no-message, db, discord-send; final grouping builder's call,
     must sum to the delivery counters).
  4. Command results — per-command success vs failure bars for the
     range.
- API base: a single `STATUS_API_BASE` constant at the top of the
  page script, set to the bot's public URL at deploy time (same
  value as `BASE_URL`); `?api=http://localhost:3000` URL override
  for local development. Polls every 10s; on fetch failure shows
  "Bot unreachable — last seen <time>" and keeps last data dimmed.
  Polling pauses while the tab is hidden (builder's call, minor).
- Accessibility/responsive: tables and numbers duplicate every
  chart's message; `prefers-reduced-motion` respected like the main
  page.

## 13. Configuration changes

- `.env.example`: add `STATUS_TOKEN=` with comment (detail gate;
  summary works without it). No other new env vars required; the
  optional `STATUS_ALLOWED_ORIGIN` is builder's discretion.
- `package.json`: add `"test": "node --test test/"` (tests already
  use `node:test`; there is currently no test script).

## 14. Testing and verification

Existing suite: `test/event-format.test.js`,
`test/event-queue.test.js` (`node:test`, no framework). Add:

- **Unit** (`test/status-tracker.test.js`): outcome/command
  recording, ring-buffer caps, status derivation incl. Unknown,
  auth-failure Degraded rule, minute-bucket rollover/merge.
- **Unit** (probes): classification of mocked fetch results
  (timeout, 5xx, ok) and official-feed parsing (ok/incident/fetch-
  fail ⇒ unknown) with injected fetchers — probes must be written
  testable (dependency-injected fetch/timers) rather than tested
  against the live internet.
- **Unit** (API/auth): handler-level test that summary omits detail
  fields and detail requires the token; token unset ⇒ 503 detail.
- **Manual scenarios** (documented in PR/notes): bad-signature
  webhook ⇒ `invalid_signature` row; unlinked sender ⇒
  `no_org_channel_or_unlinked`; `DATABASE_URL` pointed at a dead
  port locally ⇒ services.database down, commands Down with reason,
  webhook `503 db_error`, page still renders, graphs show a gap;
  run each command once in a test guild ⇒ Unknown flips to Up.
- Re-run the full existing suite; start the bot locally and load
  `docs/status.html?api=http://localhost:3000`.

## 15. Build sequence (for the implementation plan to expand)

1. Tracker singleton + minute buckets + unit tests.
2. Probes + official-status fetcher/cache + `pingDatabase` +
   GitHub App config check + unit tests.
3. Snapshot persistence (table, writer, prune, merged history read).
4. Webhook instrumentation (§7.1, incl. `db_error` 503).
5. Command instrumentation (§7.2).
6. `/status.json` API (summary/detail, CORS, token) + tests.
7. `docs/status.html` page + Chart.js graphs + homepage nav link.
8. Full verification pass (§14), `.env.example`, deploy notes
   (set `STATUS_TOKEN`, set `STATUS_API_BASE` in the page).

## 16. Left to the builder (deliberate calls, not owner questions)

Chart.js version/CDN pinning (verify current URL at build time);
7d latency downsampling method; snapshot indexes/prune cadence;
exact Degraded thresholds and failure-kind mapping heuristics;
whether `/status` (bot-served copy of the page) is needed — default
**no**, static page only; internal function names and file-internal
structure within the constraints above.

## 17. Acceptance criteria

- [ ] With all dependencies healthy and one run of each command, the
      page shows every service Up and every command Up (not Unknown).
- [ ] Killing database reachability flips Database + DB-dependent
      commands to Down with reasons within one probe cycle (~30s),
      webhooks return/record `db_error` 503, and the page still loads
      with a labelled history gap.
- [ ] A forged-signature webhook and an unlinked-sender webhook
      appear in the detail log with the correct outcome codes; the
      hourly chart counts agree with the counters.
- [ ] A Discord-send failure (e.g. bot removed from the channel)
      appears in the Discord-sends log even though GitHub received
      `200`.
- [ ] Official-status chips match the live feeds; a simulated feed
      outage reads "unknown", never "down".
- [ ] Summary response contains no token, secret, payload, private
      repo name, channel id, or error text; detail without/with a
      wrong token is not obtainable.
- [ ] History survives a bot restart for ≥24h of pre-restart data
      (snapshots), and the page states history source honestly.
- [ ] Existing tests pass; no new bot runtime dependencies.

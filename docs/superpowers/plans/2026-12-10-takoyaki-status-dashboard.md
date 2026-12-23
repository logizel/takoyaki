# Takoyaki Status Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the status dashboard from the spec — per-service and per-command live status with reasons, per-webhook-delivery traces, official GitHub/Discord/Supabase status correlation, and a separate Chart.js status page fed by an in-bot tracker plus 1-minute Supabase snapshots (30-day retention).

**Architecture:** A singleton in-memory tracker (`src/status-tracker.js`) records webhook deliveries, command runs, Discord sends, and minute buckets; probes (`src/status-probes.js`) and official-status fetches refresh cached service state on timers wired in `src/index.js`; a snapshot writer persists finished minute buckets to a new `status_snapshots` table when the DB is reachable; `GET /status.json` serves merged summary (+ token-gated detail); `docs/status.html` polls it every 10s and renders Chart.js graphs.

**Tech Stack:** Node 18+ ESM, `node:test`, Express 4, discord.js 14, `pg` (Supabase), vanilla HTML/CSS/JS + Chart.js (CDN, frontend only). No new bot runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-12-10-takoyaki-status-dashboard-design.md`

## Global Constraints

- No new bot runtime dependencies; no build step; page matches the existing `docs/index.html` theme.
- `GET /health` response (`OK`) unchanged.
- Existing GitHub-facing HTTP statuses unchanged except: DB exception inside the webhook handler now records `db_error` and returns `503` (spec §7.3). Intentional drops stay `200`.
- Never store or expose: raw webhook payloads, `DATABASE_URL`, any token/secret value, GitHub private key, user access tokens, commit/PR/issue titles, or private repo names (reuse the existing private masking: `private-<repo.id>`).
- Caps: deliveries ring buffer 200, Discord-send log 100. Probe timeouts 2–3s; probes every 30s; official feeds every 5 min; snapshots every 60s; page poll 10s; ranges `24h`/`7d`; retention 30 days.
- Detail is gated by env `STATUS_TOKEN` (Bearer, constant-time compare); unset ⇒ detail `503 status_token_not_configured`, summary still works.
- A command with no runs since deploy and healthy deps is **Unknown**, never Up (spec §8).
- Tests use the existing `node:test` style (`test/*.test.js`); add `"test": "node --test test/"` to `package.json`.

## Review Focus

- **Database unreachable at runtime** (not just at startup): probes must report `down` within one cycle, webhooks must `503 db_error` instead of hanging, and the page must still render live data with a labelled history gap.
- **Private-repository webhook**: the delivery log must show only the masked `private-<id>` repo key — never the real owner/name — including `workflow_run` payloads.
- **Wrong or unset `STATUS_TOKEN`**: summary stays `200` and is detail-free; detail returns nothing; CORS preflight with an `Authorization` header from the static-site origin still succeeds.
- **Bot process down / API unreachable**: the page shows “Bot unreachable — last seen …” with stale data dimmed, and the rest of the page (numbers, tables) does not crash.
- **Malformed or failing official-status feed**: status reads `unknown`, never `down`, and never breaks the probe cycle.

---

### Task 1: Status tracker core

**Files:**
- Create: `src/status-tracker.js`
- Create: `test/status-tracker.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `createStatusTracker({ now = () => Date.now(), deliveryCap = 200, sendCap = 100, bucketCap = 10080 } = {})` → tracker with:
    - `recordDelivery({ deliveryId, event, action, senderLogin, repoKey, outcome, reason, channelIds = [], durationMs = null })`
    - `beginCommand(key)` → ctx `{ key, startedAtMs, explicitFailure: null }`
    - `failCommand(ctx, kind, message)`, `failCurrentCommand(kind, message)` (marks the newest active ctx; no-op + orphan counter if none)
    - `endCommand(ctx, error = null)` → updates aggregates; a run is successful iff `!ctx.explicitFailure && !error`
    - `recordDiscordSend({ channelId, embedCount, ok, errorMessage = null })`
    - `recordServices(serviceMap)` → stores probe cache; stamps current minute bucket's `services`
    - `recordOfficial(key, payload)`, `setSnapshotState({ lastSavedAtMs, lastError })`
    - `getMinuteBuckets(sinceMs)` → frozen buckets + current live bucket, ascending
    - `getState()` → `{ startedAtMs, counters, deliveries, discordSends, commands, services, official, snapshotState }`
    - `reset()` (tests + singleton reuse)
  - `statusTracker` singleton instance.
  - `deriveCommandStatus(aggregate, depStates, nowMs)` → `{ status: "up"|"degraded"|"down"|"unknown", reason, lastErrorKind }` implementing spec §8 rules 1–5 incl. the `github_auth`→Degraded rule (threshold: failures are auth-kind and at least one success exists since deploy ⇒ degraded; no success yet + auth failures ⇒ down).
  - `COMMAND_DEPENDENCIES` — `{ "stats:me": ["database","discord","github_api"], "stats:compare": [...same], "stats:top": [...], "stats:top-day": [...], "stats:streak": [...], "github:link": ["database","discord","config:oauth"], "github:unlink": ["database","discord"], "setchannel*": ["database","discord"], "request-review*": ["database","discord","github_app"], "oauth_callback": ["database","github_api"] }` (expand `*` keys explicitly).
  - `commandKeyForInteraction({ commandName, subcommand, customId })` → key or `null`: `stats`+subcommand → `stats:<sub>`; `github`+subcommand → `github:<sub>`; `setchannel` → `setchannel`; `request-review` → `request-review`; customId `rr:` prefix → `request-review:component`; `standard_mode`/`confirm_std_override`/`cancel_std_override` → `setchannel:standard_mode`; `org_mode` → `setchannel:org_mode`; `org_modal` → `setchannel:org_modal`; else `null`.
  - `mergeHistoryBuckets(dbBuckets, memoryBuckets)` → deduped by `minuteStart`, memory wins, ascending.
- Minute bucket shape (produced here, consumed in Tasks 3/6/7): `{ minuteStart: <ISO string>, services: {...}, webhooks: { [outcome]: n }, discordSends: { ok, failed }, commands: { [key]: { success, failed } } }`.

- [ ] **Step 1: Write the failing tests** — delivery recording + cap eviction; command begin/fail/end aggregates (explicit failure beats clean return; thrown error counts failed); `failCurrentCommand` with no active ctx does not crash; Discord-send log cap; minute rollover via injected `now` (bucket contents for outcome/command/send counts); `deriveCommandStatus` table: dep down ⇒ down+reason, last-run-failed ⇒ down, mixed ⇒ degraded, success-only ⇒ up, no runs ⇒ unknown, auth-failures-with-success ⇒ degraded; `commandKeyForInteraction` for every mapping above incl. `rr:` prefix and `null`; `mergeHistoryBuckets` dedupe/precedence.
- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test test/status-tracker.test.js`
  Expected: FAIL — module not found.
- [ ] **Step 3: Implement `src/status-tracker.js`** per the interface above. Sanitise stored error messages (cap 200 chars, strip newlines); `recordDelivery` stores `channelIds` only internally (API layer decides exposure).
- [ ] **Step 4: Run tests** — `node --test test/status-tracker.test.js` Expected: PASS.
- [ ] **Step 5: Commit**
  ```bash
  git add src/status-tracker.js test/status-tracker.test.js
  git commit -m "feat(status): in-memory tracker for deliveries, commands, sends"
  ```

### Task 2: Probes and official-status feeds

**Files:**
- Create: `src/status-probes.js`
- Create: `test/status-probes.test.js`
- Modify: `src/github.js` (extract private-key parsing; add config check)

**Interfaces:**
- Consumes: `pingDatabase()` from Task 3 **interface** — to keep tasks independent, `createStatusProbes` takes it as an injected dep; Task 6 wires the real one.
- Produces:
  - `OFFICIAL_STATUS_FEEDS = { github: { url: "https://www.githubstatus.com/api/v2/summary.json", pageUrl: "https://www.githubstatus.com", components: ["Webhooks","API Requests"] }, discord: { url: "https://discordstatus.com/api/v2/summary.json", pageUrl: "https://discordstatus.com", components: ["API","Gateway"] }, supabase: { url: "https://status.supabase.com/api/v2/summary.json", pageUrl: "https://status.supabase.com", components: [] } }`
  - `parseOfficialSummary(feedKey, json, nowMs)` → `{ indicator, description, components: [{ name, status }], incidents: [<title>...], pageUrl, fetchedAtMs }`; tolerant of missing fields (⇒ `indicator: "unknown"`).
  - `checkEnvPresence(env)` → `[{ name, present, critical }]` for exactly: `DISCORD_BOT_TOKEN`✓, `GITHUB_WEBHOOK_SECRET`✓, `DATABASE_URL`✓, `DISCORD_CHANNEL_ID`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `BASE_URL`, `GITHUB_APP_NAME`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `STATUS_TOKEN` (✓ = critical).
  - `createStatusProbes({ fetchImpl = fetch, now = () => Date.now(), timeoutMs = 3000, pingDatabase, getDiscordClient, env = process.env, checkGitHubAppConfig, isListening = () => true })` → `{ runProbes(), fetchOfficialStatuses() }`.
    - `runProbes()` → `{ bot, express, database, discord, github_api, github_app, config }`, each `{ status, latencyMs|null, checkedAt, reason }`, never throws. `database` uses injected `pingDatabase`, which returns `{ latencyMs }` (probe uses that value); `discord` = `client.isReady()` + `client.ws.ping`; `github_api` = timed `GET https://api.github.com/` via `fetchImpl` with `AbortSignal.timeout(timeoutMs)` (any HTTP response ⇒ `up`; throw ⇒ `down` with reason); `github_app` from `checkGitHubAppConfig()`; `config` = down if any critical missing, degraded if a non-critical is missing, else up.
  - In `src/github.js`: export `checkGitHubAppConfig()` → `{ configured: boolean, keyValid: boolean|null, reason: string }` (non-throwing; reuse a shared `parsePrivateKey(source)` helper also used by existing `getPrivateKey()` — behaviour of `getPrivateKey()` unchanged).

- [ ] **Step 1: Write failing tests** with injected fakes: `parseOfficialSummary` (operational, major incident w/ components+incidents, malformed `{}` ⇒ unknown); `checkEnvPresence` present/missing/critical flags; `runProbes` — DB ping resolves ⇒ database up w/ latency, rejects ⇒ down; Discord client not ready ⇒ down reason, ready+ping ⇒ up; GitHub fetch returns 200/401 ⇒ up, throws timeout ⇒ down; `github_app` unconfigured/invalid-key/valid mapping; `fetchOfficialStatuses` fetch-fail ⇒ per-feed `indicator:"unknown"` (Review Focus: malformed feed).
- [ ] **Step 2: Run to verify failure** — `node --test test/status-probes.test.js` Expected: FAIL — module not found.
- [ ] **Step 3: Implement** `src/status-probes.js` and the `src/github.js` refactor + export.
- [ ] **Step 4: Run tests** — probes test PASS; existing suite still PASS (`node --test test/`).
- [ ] **Step 5: Commit**
  ```bash
  git add src/status-probes.js src/github.js test/status-probes.test.js
  git commit -m "feat(status): dependency probes and official-status feeds"
  ```

### Task 3: Snapshot persistence

**Files:**
- Modify: `src/database.js` (`ensureTables` + new exports)
- Create: `src/status-snapshots.js`
- Create: `test/status-snapshots.test.js`

**Interfaces:**
- Consumes: tracker `getMinuteBuckets(sinceMs)` (Task 1).
- Produces in `src/database.js`:
  - `pingDatabase()` → `Promise<{ latencyMs }>` (measures around `SELECT 1`; throws on failure).
  - `saveStatusSnapshot(minuteStartISO, payload)` → upsert (`ON CONFLICT (minute_start) DO UPDATE`).
  - `getStatusSnapshots(sinceISO)` → minute buckets ascending, normalised to the Task 1 bucket shape (`{ minuteStart, services, webhooks, discordSends, commands }` — payload fields spread alongside `minuteStart`), so `mergeHistoryBuckets` can consume them directly.
  - `pruneStatusSnapshots(beforeISO)` → deleted row count.
  - `ensureTables()` gains: `status_snapshots (id BIGSERIAL PRIMARY KEY, minute_start TIMESTAMPTZ NOT NULL UNIQUE, payload JSONB NOT NULL)` + index on `minute_start`.
- Produces in `src/status-snapshots.js`:
  - `createSnapshotWriter({ tracker, saveSnapshot, pruneSnapshots, now = () => Date.now(), retentionDays = 30 })` → `{ tick(), start(intervalMs = 60000), stop() }`. `tick()` saves every frozen bucket not yet saved by this writer (skip the current live minute), then prunes older than retention (once per tick is fine), records state via `tracker.setSnapshotState`, returns `{ saved, error }` and never throws.

- [ ] **Step 1: Write failing tests** for the writer with fake tracker/save/prune: saves only frozen buckets; second tick saves nothing new; save failure ⇒ `{ error }`, state recorded, no throw, and the bucket is retried next tick; prune called with `now − 30d`.
- [ ] **Step 2: Run to verify failure** — `node --test test/status-snapshots.test.js` Expected: FAIL.
- [ ] **Step 3: Implement** both files per interfaces. `pingDatabase` lives in `database.js` so the pool stays private.
- [ ] **Step 4: Run tests** PASS; then verify against the dev database if `DATABASE_URL` is set: `node -e "import('./src/database.js').then(m=>m.pingDatabase()).then(console.log)"` Expected: `{ latencyMs: <number> }`. If no local DB, note it and rely on Task 6 wiring + final verification.
- [ ] **Step 5: Commit**
  ```bash
  git add src/database.js src/status-snapshots.js test/status-snapshots.test.js
  git commit -m "feat(status): persist minute snapshots to Postgres"
  ```

### Task 4: Webhook instrumentation

**Files:**
- Modify: `src/webhook-handler.js`, `src/index.js` (raw-body error middleware only)
- Test: `test/webhook-status.test.js` (new)

**Interfaces:**
- Consumes: `statusTracker.recordDelivery`, `statusTracker.recordDiscordSend` (Task 1). `getChannelQueue(client, options)` signature unchanged.
- Produces: every `webhookHandler` exit records exactly one delivery with the outcome codes from spec §7.1; the default queue `send` wrapper records a Discord-send entry per chunk (ok/failed + error message).

- [ ] **Step 1: Write failing tests** — fake Discord client (channels cache/fetch returning a fake text channel whose `send` throws) via exported `getChannelQueue`: flush failure adds a `discordSends` entry with `ok:false` and the error message (Review Focus: send-failure visibility); success path records `ok:true`. Assert against `statusTracker` state deltas (call `statusTracker.reset()` in setup).
- [ ] **Step 2: Run to verify failure** — `node --test test/webhook-status.test.js` Expected: FAIL (no send recorded).
- [ ] **Step 3: Implement** in `webhook-handler.js`:
  - Helper `recordDelivery(req, outcome, reason, extra)` capturing `x-github-delivery`, event/action/sender/repoKey (repoKey via the existing `buildEventItem` masking rule; for early exits compute from parsed payload when available, else `unknown`).
    - **Review Focus (private repo):** a `workflow_run` payload with `repository.private === true` must yield `private-<id>`, never owner/name.
  - In the `/webhook` raw-body error middleware in `src/index.js` (currently responds `413`), also record outcome `payload_too_large` (delivery id + event from headers; sender/repo unknown) before responding — HTTP behaviour unchanged. Outcome grouping on the page may fold this into the signature/auth bucket or its own slice (builder's call), but the delivery-log row must exist.
  - Call it at every return per spec §7.1 table; preserve all existing HTTP statuses.
  - Wrap DB-touching section (from `getOrgChannelsByOrgName` through `addCommitCount`) in `try/catch` → record `db_error`, respond `503` (spec §7.3).
  - In `getChannelQueue`'s default `send`: `recordDiscordSend` on success/failure; channel-missing path records `ok:false, errorMessage:"channel not found or not text-based"`.
- [ ] **Step 4: Run tests** — new test PASS; full suite PASS (`node --test test/`).
- [ ] **Step 5: Commit**
  ```bash
  git add src/webhook-handler.js src/index.js test/webhook-status.test.js
  git commit -m "feat(status): trace every webhook delivery outcome"
  ```

### Task 5: Command instrumentation

**Files:**
- Modify: `src/index.js` (InteractionCreate wrapper, OAuth routes), `src/commands/stats.js` (catch sites), `src/commands/request-review.js` (catch/component sites), `src/oauth-handler.js` (callback outcome)
- Test: covered by Task 1 (`commandKeyForInteraction`, tracker aggregates); no new test file — add cases to `test/status-tracker.test.js` only if gaps appear.

**Interfaces:**
- Consumes: `statusTracker.beginCommand/failCommand/failCurrentCommand/endCommand`, `commandKeyForInteraction` (Task 1).
- Produces: every interaction dispatch runs inside begin/end; explicit failures from stats/request-review are recorded exactly once per run.

- [ ] **Step 1: Implement the wrapper in `src/index.js`** — at the top of `client.on(Events.InteractionCreate, ...)`: `const key = commandKeyForInteraction({...})`; `const ctx = key ? statusTracker.beginCommand(key) : null`; wrap the existing body in `try/catch/finally` → `endCommand(ctx, err)` on throw (then rethrow? No — log as today via existing `unhandledRejection` behaviour is lost if swallowed; keep today's observable behaviour: log `console.error` with the key and do not crash). Org-mode refusal replies in the `github`/`stats` branches call `statusTracker.failCommand(ctx, "config", "org mode active")` before replying.
- [ ] **Step 2: Record explicit failures** — in each `catch` in `stats.js` (me/compare/top/top-day/streak `editReply` sites) call `statusTracker.failCurrentCommand(kindFor(err), err.message)` before replying; `kindFor` rule: message matches `/GitHub API: 401/` → `github_auth`; `403|429` → `github_rate_limited`; `/GitHub API/` → `github_api`; else `internal`. Same pattern in `request-review.js` catch sites, mapping `GitHubError.code` (`NOT_CONFIGURED`→`config`, `UNAUTHORIZED`→`github_auth`, `RATE_LIMITED`→`github_rate_limited`, `NOT_INSTALLED`→`config`, `TIMEOUT`/`NETWORK`→`github_api`, else `internal`); component-handler top-level catch likewise.
- [ ] **Step 3: OAuth pseudo-command** — wrap `oauthCallbackHandler` body (in `oauth-handler.js` or at route registration in `index.js`): `beginCommand("oauth_callback")` … `endCommand` with failure kinds `config` (missing env), `github_auth` (token exchange/user fetch failure), `internal` (expired state is `config`? — treat expired/invalid state as failure kind `internal` with message "invalid or expired state"; builder keeps it simple).
- [ ] **Step 4: Verify** — `node --test test/` PASS; manual smoke (bot online in dev guild): run `/setchannel`, `/github link`, `/stats me` and confirm aggregates move (check via Task 6 endpoint once available, else temporary `console.log(statusTracker.getState().commands)` — remove before commit).
- [ ] **Step 5: Commit**
  ```bash
  git add src/index.js src/commands/stats.js src/commands/request-review.js src/oauth-handler.js
  git commit -m "feat(status): record per-command runs and failures"
  ```

### Task 6: `/status.json` API and timer wiring

**Files:**
- Create: `src/status-api.js`
- Create: `test/status-api.test.js`
- Modify: `src/index.js` (route, CORS, timers), `.env.example`, `package.json` (test script)

**Interfaces:**
- Consumes: tracker (Task 1), probes (Task 2), snapshot DB functions + writer (Task 3), `deriveCommandStatus`/`COMMAND_DEPENDENCIES`/`mergeHistoryBuckets`.
- Produces:
  - `isValidStatusToken(provided, expected)` → boolean (timing-safe; false if either empty/non-string).
  - `resolveStatusAccess({ providedToken, expectedToken })` → `{ detail, tokenConfigured }`.
  - `buildStatusPayload({ range, detail, tokenConfigured, tracker, services, official, configPresence, historyBuckets, snapshotState })` → the spec §11 payload: `{ generatedAt, startedAt, range, overall, historySource, services: [...], commands: [...], official: [...], history: [...buckets], counters, detailLocked, detail? }` where `services` includes the derived `queue` row (from last Discord-send: none ⇒ `unknown`, last ok ⇒ `up`, last failed after a success ⇒ `degraded`, only failures ⇒ `down`) and `express`/`bot` from probes; `commands[]` from `deriveCommandStatus` over `COMMAND_DEPENDENCIES`; `detail` (only when `detail`) adds `{ config: configPresence, deliveries, discordSends, snapshotState }`; `detailLocked: true` when a token was provided but invalid (absent token ⇒ `detailLocked: false`, summary only); `overall` = worst of service statuses (`down` > `degraded` > `up`; unknowns ignored unless everything is unknown).
- Route: `GET /status.json` in `index.js` — parse `range` (default `24h`, invalid ⇒ `24h`), resolve access from `Authorization: Bearer …`. **Token-configured rules (spec §4/§11):** `STATUS_TOKEN` unset **and** an `Authorization` header present ⇒ `503 { error: "status_token_not_configured" }`; token unset and no header ⇒ summary; token set + invalid ⇒ summary with `detailLocked: true`; token set + valid ⇒ summary + detail. Load `getStatusSnapshots(since)` in `try/catch` (failure ⇒ memory-only buckets + `historySource:"memory"`; success ⇒ merged via `mergeHistoryBuckets`, `historySource:"database"`), build payload, respond JSON + CORS headers (`Access-Control-Allow-Origin: *`, allow `Authorization`, handle `OPTIONS` for this route).
- Timers in `index.js`: `runProbes()` immediately + every 30s → `tracker.recordServices(...)`; `fetchOfficialStatuses()` immediately + every 5 min → `tracker.recordOfficial(...)`; snapshot writer `start(60000)`. Timers must not throw out of the interval callback.
- `.env.example`: add `STATUS_TOKEN=` with comment. `package.json`: add `"test": "node --test test/"`.

- [ ] **Step 1: Write failing tests** for `status-api.js`: token check (valid/invalid/empty/unset — Review Focus); `buildStatusPayload` summary shape has **no** `deliveries`/`config` keys and no channel ids or error messages (scan `JSON.stringify(payload)` for a sentinel secret/error string), and sets `detailLocked` correctly (invalid token ⇒ true, absent ⇒ false); detail shape includes them; `queue` derivation (none/ok/last-failed/other); `overall` worst-of logic; command derivation uses dependencies (DB down ⇒ dependent commands down in payload even with past successes). The `503 status_token_not_configured` route case is verified in Step 4's curl smoke (handler-level); if the route logic is factored into `resolveStatusAccess`, unit-test that mapping here instead.
- [ ] **Step 2: Run to verify failure** — `node --test test/status-api.test.js` Expected: FAIL.
- [ ] **Step 3: Implement** `src/status-api.js`, route + timers in `index.js`, env/package changes. Keep `/health` untouched and the raw `/webhook` parser ordering intact (register `/status.json` after the JSON parser section, like `/health`).
- [ ] **Step 4: Run tests** — status-api PASS, full suite PASS. Smoke: `npm start` with a dev `.env` (or `STATUS_TOKEN` unset), then `curl -s localhost:3000/status.json | head -c 400` shows summary JSON; with `Authorization: Bearer <token>` shows `detail`; while `STATUS_TOKEN` is unset, the same curl **with** an `Authorization` header returns `503 { "error": "status_token_not_configured" }`; `curl -i -X OPTIONS -H "Origin: https://example.github.io" -H "Access-Control-Request-Method: GET" -H "Access-Control-Request-Headers: authorization" localhost:3000/status.json` returns CORS allow headers (Review Focus).
- [ ] **Step 5: Commit**
  ```bash
  git add src/status-api.js src/index.js .env.example package.json test/status-api.test.js
  git commit -m "feat(status): /status.json API with token-gated detail"
  ```

### Task 7: Status page (`docs/status.html`) + homepage link

**Files:**
- Create: `docs/status.html`
- Modify: `docs/index.html` (nav link only)
- Verify: `docs/status.html` loads Chart.js; no test file (manual + curl checks below)

**Interfaces:**
- Consumes: `GET <STATUS_API_BASE>/status.json?range=24h|7d` (Task 6 payload shape).
- Produces: standalone page in the existing site theme; `STATUS_API_BASE` const (default: bot public URL placeholder comment, override `?api=<url>`); token prompt → `sessionStorage`; 10s polling; Chart.js graphs with text fallbacks.

- [ ] **Step 1: Verify Chart.js CDN availability** — pick the current v4 pin, e.g. `curl -sI https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js | head -1` Expected: `HTTP/2 200`. Use the exact verified URL/version in the page.
- [ ] **Step 2: Build `docs/status.html`** — reuse theme vars/fonts/card styles from `docs/index.html`; sections: header (overall badge, since-deploy, last-refresh, unreachable banner, 24h/7d toggle, token unlock), Services cards (probe state + latency + official chip + official page links + the caveat line “official pages cover platform-wide incidents only — they know nothing about this bot's tokens/config”), Commands table, Graphs, Detail (deliveries + Discord sends + config list; locked placeholder without token). Numbers/tables duplicate every chart's message; respect `prefers-reduced-motion` like the main page. Charts: uptime strips (HTML, hour buckets from `history`), latency line (DB+Discord, downsample 7d to ≤5-min points — builder's method), webhooks/hour stacked bars (delivered + grouped reasons: signature/auth, unlinked, no-channel, no-message/ignored, db, discord-send), command success/failure bars per command. If `typeof Chart === "undefined"`, show fallback note and keep tables. On fetch failure: banner “Bot unreachable — last seen <time>”, dim stale content, keep polling (Review Focus).
- [ ] **Step 3: Homepage link** — add `<a href="status.html">Status</a>` to the nav in `docs/index.html` only (plus mobile menu uses the same `.nav-links`, so no extra change).
- [ ] **Step 4: Verify manually** — serve locally (`python3 -m http.server` in `docs/`) with bot running: `docs/status.html?api=http://localhost:3000` renders services/commands/graphs from live data; toggle 24h/7d re-renders; stop the bot ⇒ unreachable banner within one poll, page otherwise intact; enter token ⇒ detail sections populate; wrong token ⇒ stays locked. Record results in the commit/PR notes.
- [ ] **Step 5: Commit**
  ```bash
  git add docs/status.html docs/index.html
  git commit -m "feat(status): standalone status page with charts"
  ```

### Task 8: Full verification against spec acceptance criteria

**Files:**
- Modify: none expected (fixes go into the owning task's files with their own commits)

- [ ] **Step 1: Run the whole suite** — `npm test` Expected: PASS (all files in `test/`).
- [ ] **Step 2: Run the spec §17 scenarios** — (a) healthy: run each command once, all Up; (b) DB down: point local `DATABASE_URL` at a dead port, restart bot ⇒ Database+dependent commands Down with reasons within ~30s, webhook returns/records `db_error` 503 (forge one with `curl` + a computed HMAC), page loads with labelled gap; (c) forged signature + unlinked-sender deliveries show correct codes and chart counts match counters; (d) Discord-send failure (fake/remove channel in dev guild) appears in send log despite GitHub `200`; (e) official feed failure simulated by blocking the host ⇒ `unknown`; (f) summary payload scan for secrets/private names (reuse Task 6 test); (g) restart bot ⇒ ≥24h pre-restart snapshot history still rendered.
- [ ] **Step 3: Deploy checklist** (note in PR/commit body): set `STATUS_TOKEN` in production env; set `STATUS_API_BASE` in `docs/status.html` to the bot's public URL; confirm GitHub Pages serves `status.html`; confirm the GitHub App webhook URL still points at `/webhook`.
- [ ] **Step 4: Commit** any verification fixes; if none, this task closes with the scenario results recorded in the PR/commit notes.

# Discord Event Cards — Design

Date: 2026-12-07
Status: Proposed

## Intent

The webhook feed currently posts one plain-text message per GitHub event, each with its own link button. When GitHub fires several events close together, Discord groups the bot messages under one header and the channel becomes a stack of bold lines and repeated buttons.

Replace that with compact embed cards. Events arriving in a burst are grouped into one card per repository, so the channel reads like a clean activity feed while carrying the same events and information.

## Goals

- Give every event a clear hierarchy: repository → actor/action → details.
- Remove per-event link button rows; links live on the relevant text.
- Group events arriving together into one message, one embed per repository.
- Keep routing, mentions, private-repository masking, and commit counting unchanged.
- Make the format consistent across pushes, pull requests, issues, repository events, and workflow runs.

## Non-goals

- Switching to Discord webhooks or impersonating GitHub users.
- Adding new tracked event types or changing routing rules.
- Changing `/stats`, OAuth, or the database schema.
- Replacing Discord mentions with something else.

## Anti-goals

- Cards that are taller or more repetitive than today's messages.
- Leaking private repository names, titles, numbers, branches, or links.
- Delaying a single event enough to feel unresponsive.
- Allowing markdown in titles/commit messages to break the card or ping people.

## Approaches considered

1. **Event cards** — one compact embed per event, colored rail, no buttons. Clear hierarchy, but a burst still produces several cards.
2. **Minimal timeline** — no embeds, one tight text line per event with subtext and inline links. Densest, but visually flat.
3. **Burst digest** — buffer events briefly, then post one card per repository with one row per event. Cleanest during bursts, but loses per-event card emphasis.

**Chosen: 1 + 3.** Use the card layout as the base and apply burst grouping as the delivery layer. Single events render as a one-row card; bursts become a compact multi-row card.

## Design

### Delivery

- Each channel has an in-memory event queue.
- The first event for a channel starts a **2.5 second** window. Events queued during the window are flushed together.
- Queued events are grouped by repository (`owner/name` plus private flag). Repository order follows first appearance; event order inside a card follows arrival.
- One Discord message is sent per flush, with up to **10 embeds**. If a flush contains more than 10 repositories, send additional messages.
- A standard-mode Discord mention is included once in the first message's `content`, with `allowedMentions` limited to that user. Org-mode messages have no content.
- Sending happens asynchronously; the webhook request returns as soon as the event is queued.
- `addCommitCount` still runs immediately per push event, independent of queued delivery.

### Card

- **Author:** repository owner avatar and `owner/repo`, linked to the repository (public). Private repositories use `🔒 Private repository` with no avatar or link.
- **Description:** one row per event, separated by a blank line when a row contains subtext. Text from GitHub is markdown-escaped and trimmed.
- **Footer:** `N event` / `N events`.
- **Timestamp:** set to the flush time. (The message header also shows a time; the embed timestamp is kept for copy/readability in clients that render it.)
- **Color:**
  - push, issue opened, CI success: `#2da44e`
  - PR opened: `#2f81f7`
  - PR merged, issue closed: `#8250df`
  - PR closed unmerged, CI failure: `#cf222e`
  - repository created/forked: `#bf8700`
  - private, CI neutral, mixed-event cards: `#6e7781`
- **No buttons.** The author repo link and masked links in rows are the only navigation.

### Event rows

Public repositories:

- Push, one commit: `**actor** pushed [1 commit](compareUrl) — subject`
- Push, multiple commits: `**actor** pushed [N commits](compareUrl)`, then up to 5 commit subjects as `-#` subtext, then `-# …and N more`.
- PR opened: `**actor** opened [#N](prUrl) — title`
- PR merged: `**actor** merged [#N](prUrl) — title`
- PR closed unmerged: `**actor** closed [#N](prUrl) — title`
- Issue opened/closed: `**actor** opened [#N](issueUrl) — title` / `**actor** closed [#N](issueUrl) — title`
- Repository created: `**actor** created the repository`
- Repository forked: `**actor** forked the repository from **parent**`
- Workflow run: `**actor** CI [name](runUrl) **conclusion** on \`branch\``

Private repositories keep the current generic wording and reveal nothing beyond the actor and action:

- `**actor** pushed **N commits**`
- `opened a PR` / `merged a PR` / `closed a PR`
- `opened an issue` / `closed an issue`
- `created the repository` / `forked the repository`
- `CI **conclusion**`

This also masks the repository name for private workflow runs, which the current formatter exposes. This is treated as a privacy fix.

### Limits and truncation

- Commit subjects and titles are trimmed to 120 characters.
- Up to 5 commit subjects per push are shown; the compare link opens the full list.
- If a repository's rows exceed the embed description limit, split into a second embed titled `owner/repo (continued)`.
- If a flush exceeds 10 embeds, send additional messages; the mention appears only on the first.

### Files

- `src/webhook-handler.js` — replace `formatMessage`/`getEventComponents` with a structured event builder, card renderer, per-channel queue, and flush logic.
- `README.md` — update the event formatting and events table.
- `test/event-format.test.js` — optional `node:test` coverage for row rendering, escaping, private masking, and grouping.

## Builder calls

- Burst window: 2.5 seconds, exported as a constant so it can be tuned.
- Mixed-event card color: neutral gray.
- Commit display cap: 5 subjects.
- Footer: event count only; repository already appears in the author line.
- No retry on failed channel sends; log and continue, matching current behavior.

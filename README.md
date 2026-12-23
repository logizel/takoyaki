# Takoyaki

Takoyaki is a Discord bot that watches your GitHub activity and posts it to Discord. Connect the repositories or organizations you care about, and Takoyaki turns GitHub events — pushes, pull requests, issues, new repos, and CI results — into clean, readable cards in the Discord channels you choose.

Think of it as a bridge between GitHub and Discord: GitHub does the work, Takoyaki makes sure your server sees it, nicely formatted, without anyone having to refresh a page.

## What it does

- **Posts GitHub activity to Discord.** When someone pushes, opens or merges a pull request, opens or closes an issue, reviews a pull request, publishes a release, creates or forks a repo, or a workflow run fails, Takoyaki posts it to Discord. Each channel can choose which events it gets; passing workflow runs are off by default.
- **Groups activity into cards.** Events that arrive within 15 seconds of each other are grouped by repository into a single message, so a push and the pull request it opens don't become separate notifications.
- **Handles both public and private repos.** Public repos get full detail — commit subjects, PR titles, links. Private repos are fully masked: no repo name, no links, no titles, just the actor and what happened, so nothing leaks into a public channel. The one exception is `/request-review`, which shows private repository and pull request names in verified Org channels.
- **Supports two tracking modes.** A *Standard* channel follows the activity of Discord members who have linked their GitHub accounts. An *Org* channel follows an entire GitHub organization or user account, with GitHub usernames only and no Discord mentions. Only an owner of that organization or account can enable it.
- **Links Discord accounts to GitHub.** A simple OAuth flow connects a member's GitHub account, so their activity can be attributed to them with a Discord mention.
- **Tracks contributions.** `/stats` shows your daily and yearly contribution counts, compares you with another member, ranks the server's linked members on a leaderboard, and renders a GitHub-style streak heatmap as an image.
- **Helps get PRs reviewed.** `/request-review` walks you through picking a repository and an open pull request, then posts a public message that asks a teammate to review and merge it.

## Commands

| Command | What it does |
| --- | --- |
| `/setchannel` | Sets up the current channel to follow GitHub activity, in either Standard (linked members) or Org (whole organization) mode. Also chooses which events are posted, and stops tracking. |
| `/github link` | Connects your Discord account to your GitHub account. |
| `/github unlink` | Disconnects them. |
| `/stats me` | Your contribution count for today and the past year. |
| `/stats compare <user>` | Compare your past-year contributions with another member's. |
| `/stats top` | Leaderboard of the server's linked members by past-year contributions. |
| `/stats top-day` | Same leaderboard, for today. |
| `/stats streak` | Renders a 182-day contribution heatmap as an image. |
| `/request-review` | Ask a teammate to review and merge an open pull request. |

## GitHub App settings

- **Organization permissions → Members: Read-only.** Used to confirm that whoever enables Org Mode owns the organization. Without it, Org Mode cannot be enabled for organizations.
- **Subscribe to events:** Push, Pull request, Pull request review, Issues, Release, Repository, Workflow run.
- **URLs:** see `.env.example`.

## How it fits together

GitHub sends events to Takoyaki, and Takoyaki decides where they belong: events from an organization go to every channel tracking that organization, and events from a linked member go to the Standard channel of servers where that member is present. Whatever is routed to a channel gets grouped, formatted, and posted as a Discord message.

That's it — GitHub activity, in Discord, in a form people actually want to read.

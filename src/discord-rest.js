import { DefaultRestOptions } from "discord.js";

// discord.js waits out every rate limit silently, however long. When
// Discord or Cloudflare blocks the host's IP for half an hour, commands and
// logins simply hang with nothing in the logs. These REST options log each
// 429, reject requests that would wait longer than MAX_WAIT_MS, and stop
// contacting Discord until an IP-wide block has passed.
const MAX_WAIT_MS = 5000;
const DEFAULT_BLOCK_MS = 60_000;

export class DiscordBlockedError extends Error {
  constructor(retryAfterMs) {
    super(`Discord is rate limiting this host; retry in ${Math.ceil(retryAfterMs / 1000)}s`);
    this.name = "DiscordBlockedError";
    this.retryAfterMs = retryAfterMs;
  }
}

// Milliseconds to wait if `error` is a rate limit, otherwise null.
export function rateLimitWaitMs(error) {
  if (error instanceof DiscordBlockedError) return error.retryAfterMs;
  if (String(error?.name).startsWith("RateLimitError")) {
    return Math.max(error.timeToReset || 0, error.retryAfter || 0, error.sublimitTimeout || 0);
  }
  return null;
}

export function createDiscordRestOptions({
  makeRequest = DefaultRestOptions.makeRequest,
  now = () => Date.now(),
  log = console,
} = {}) {
  let blockedUntil = 0;

  return {
    rejectOnRateLimit: (data) =>
      Math.max(data.timeToReset || 0, data.retryAfter || 0, data.sublimitTimeout || 0) > MAX_WAIT_MS,

    async makeRequest(url, init) {
      const remaining = blockedUntil - now();
      if (remaining > 0) throw new DiscordBlockedError(remaining);

      const res = await makeRequest(url, init);
      if (res.status !== 429) return res;

      const seconds = Number(res.headers.get("retry-after"));
      const waitMs = seconds > 0 ? seconds * 1000 : DEFAULT_BLOCK_MS;
      // Discord's own responses carry a Via header; Cloudflare's do not.
      const cloudflare = !res.headers.has("via");
      const global = res.headers.has("x-ratelimit-global");
      const scope = cloudflare ? "Cloudflare" : global ? "global" : res.headers.get("x-ratelimit-scope") ?? "route";
      log.error(`Discord rate limit (${scope}): retry after ${waitMs / 1000}s`);

      if ((cloudflare || global) && waitMs > MAX_WAIT_MS) {
        blockedUntil = now() + waitMs;
        await res.arrayBuffer().catch(() => {}); // release the connection
        throw new DiscordBlockedError(waitMs);
      }
      return res;
    },
  };
}

// Watchdog around discord.js login. In production the gateway login
// has been observed hanging silently (never ready, never rejecting),
// which leaves the whole bot unreachable with nothing in the logs.
// This helper surfaces both failure modes immediately; the caller
// decides the recovery (in production: exit so the host restarts the
// process with a fresh connection attempt).

export function watchDiscordLogin({
  loginPromise,
  isReady,
  timeoutMs = 45000,
  onFailure,
  log = console,
} = {}) {
  let done = false;

  const timer = setTimeout(() => {
    if (done) return;
    let ready = false;
    try {
      ready = Boolean(isReady?.());
    } catch {
      ready = false;
    }
    if (ready) {
      done = true;
      return;
    }
    done = true;
    const error = new Error(
      `Discord gateway not ready within ${timeoutMs}ms of login start (login stuck)`,
    );
    log.error?.(error.message);
    onFailure?.(error);
  }, timeoutMs);
  timer.unref?.();

  Promise.resolve(loginPromise).then(
    () => {
      // Login resolving is not proof the gateway is ready; the
      // watchdog (or markReady from the ready handler) decides.
      if (isReady?.()) {
        done = true;
        clearTimeout(timer);
      }
    },
    (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      log.error?.(`Discord login failed: ${error?.message ?? "unknown error"}`);
      onFailure?.(error);
    },
  );

  return {
    markReady() {
      done = true;
      clearTimeout(timer);
    },
    cancel() {
      done = true;
      clearTimeout(timer);
    },
  };
}

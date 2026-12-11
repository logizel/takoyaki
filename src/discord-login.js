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

// In-process relogin scheduler used when a login attempt fails or
// times out: destroy the old client session, then start a fresh
// login. Keeps the host process (and its HTTP server) alive across
// retries instead of crash-looping the whole process. Coalesces
// duplicate schedule() calls into one pending retry.
export function createLoginRetry({
  startLogin,
  destroyClient,
  delayMs = 5000,
  destroyTimeoutMs = 5000,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  let pending = null;

  async function retryNow() {
    pending = null;
    try {
      const destroying = Promise.resolve().then(() => destroyClient?.());
      destroying.catch(() => {});
      await Promise.race([
        destroying,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("destroy timed out")), destroyTimeoutMs),
        ),
      ]);
    } catch {
      // Destroying a stuck client may throw or hang; login afresh anyway.
    }
    startLogin?.();
  }

  return {
    schedule() {
      if (pending) return;
      pending = setTimeoutImpl(() => {
        retryNow();
      }, delayMs);
      pending.unref?.();
    },
    cancel() {
      if (pending) clearTimeoutImpl(pending);
      pending = null;
    },
  };
}

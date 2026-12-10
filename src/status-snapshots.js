// Persists finished minute buckets from the status tracker to
// Postgres. Best-effort by design: failures are recorded on the
// tracker and retried next tick, never thrown into the bot.

function cleanError(error) {
  return String(error?.message ?? error ?? "snapshot save failed")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

export function createSnapshotWriter({
  tracker,
  saveSnapshot,
  pruneSnapshots,
  now = () => Date.now(),
  retentionDays = 30,
} = {}) {
  if (!tracker || typeof tracker.getMinuteBuckets !== "function") {
    throw new TypeError("createSnapshotWriter requires a tracker with getMinuteBuckets");
  }
  if (typeof saveSnapshot !== "function") {
    throw new TypeError("createSnapshotWriter requires a saveSnapshot function");
  }

  const savedMinutes = new Set();
  let timer = null;
  let ticking = false;

  async function tick() {
    if (ticking) return { saved: 0, error: null };
    ticking = true;
    let saved = 0;
    let error = null;
    try {
      const nowMs = now();
      const currentMinute = new Date(Math.floor(nowMs / 60000) * 60000).toISOString();
      const buckets = tracker.getMinuteBuckets(0) ?? [];
      for (const bucket of buckets) {
        if (!bucket?.minuteStart || bucket.minuteStart >= currentMinute) continue;
        if (savedMinutes.has(bucket.minuteStart)) continue;
        try {
          await saveSnapshot(bucket.minuteStart, bucket);
          savedMinutes.add(bucket.minuteStart);
          saved += 1;
        } catch (saveError) {
          error = cleanError(saveError);
          tracker.setSnapshotState?.({ lastError: error });
        }
      }
      if (!error && saved > 0) {
        tracker.setSnapshotState?.({ lastSavedAtMs: nowMs, lastError: null });
      }
      if (typeof pruneSnapshots === "function") {
        try {
          const beforeISO = new Date(nowMs - retentionDays * 24 * 60 * 60 * 1000).toISOString();
          await pruneSnapshots(beforeISO);
        } catch (pruneError) {
          error = error ?? cleanError(pruneError);
        }
      }
    } catch (caught) {
      error = cleanError(caught);
    } finally {
      ticking = false;
    }
    if (error) {
      try {
        tracker.setSnapshotState?.({ lastError: error });
      } catch {
        // Recording state must never break the writer.
      }
    }
    return { saved, error };
  }

  function start(intervalMs = 60000) {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch(() => {});
    }, intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { tick, start, stop };
}

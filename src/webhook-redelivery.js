import { ROUTABLE_EVENTS } from "./event-format.js";

// GitHub never retries a failed webhook delivery by itself. This sweep finds
// deliveries that failed because the bot was down or not ready and asks
// GitHub to send them again.
const LOOKBACK_MS = 6 * 60 * 60 * 1000;
const MIN_AGE_MS = 60 * 1000;
const MAX_ATTEMPTS = 4; // the original delivery plus three redeliveries
// The bot rejected these on their merits; sending them again cannot help.
const PERMANENT_FAILURES = new Set([400, 401, 413]);

const succeeded = (d) => d.status_code >= 200 && d.status_code < 400;
const time = (d) => Date.parse(d.delivered_at);

export function createRedeliverySweeper({ listDeliveries, redeliver, isReady, now = () => Date.now(), log = console }) {
  let running = false;

  async function sweep() {
    if (running || !isReady()) return;
    running = true;
    try {
      const byGuid = Map.groupBy(await listDeliveries(now() - LOOKBACK_MS), (d) => d.guid);
      const lost = [...byGuid.values()]
        .filter((attempts) => attempts.length < MAX_ATTEMPTS && !attempts.some(succeeded))
        .map((attempts) => attempts.reduce((a, b) => (time(b) > time(a) ? b : a)))
        .filter((d) => ROUTABLE_EVENTS.has(d.event) && !PERMANENT_FAILURES.has(d.status_code) && now() - time(d) >= MIN_AGE_MS)
        .sort((a, b) => time(a) - time(b));

      for (const delivery of lost) {
        try {
          await redeliver(delivery.id);
          log.log(`Asked GitHub to redeliver ${delivery.event} ${delivery.guid}`);
        } catch (error) {
          log.error(`Could not redeliver ${delivery.event} ${delivery.guid}: ${error.message}`);
        }
      }
    } catch (error) {
      log.error(`Webhook redelivery sweep failed: ${error.message}`);
    } finally {
      running = false;
    }
  }

  return { sweep };
}

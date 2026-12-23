"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LatencyChart, WebhookChart } from "@/components/status/Charts";
import {
  commandName,
  fetchStatus,
  formatClock,
  formatFull,
  formatShare,
  formatSlot,
  healthLabel,
  isFailedOutcome,
  officialName,
  outcomeName,
  serviceName,
  sortWebhooks,
  summarise,
  TokenNotConfigured,
  type Health,
  type Range,
  type StatusPayload,
  type UptimeSlot,
} from "@/lib/status";

const TOKEN_KEY = "takoyakiStatusToken";

/** The bot checks itself every 30 seconds; a week of history is heavier, so slower. */
const REFRESH_MS: Record<Range, number> = { "24h": 30_000, "7d": 300_000 };

const headline: Record<Health, string> = {
  up: "Takoyaki is up",
  degraded: "Takoyaki is struggling",
  down: "Takoyaki is down",
  unknown: "Takoyaki is warming up",
};

const rangeLabel: Record<Range, string> = { "24h": "24 hours", "7d": "7 days" };

function Badge({ status, children }: { status: Health; children?: React.ReactNode }) {
  return (
    <span className="badge">
      <span className={`bead bead--${status}`} aria-hidden="true" />
      {children ?? healthLabel[status]}
    </span>
  );
}

/** A service's recent past as takoyaki on a skewer, oldest first. */
function Skewer({ slots, range, name }: { slots: UptimeSlot[]; range: Range; name: string }) {
  const count = (status: Health) => slots.filter((slot) => slot.status === status).length;
  const summary = (["up", "degraded", "down", "unknown"] as const)
    .filter(count)
    .map((status) => `${healthLabel[status].toLowerCase()} in ${count(status)}`)
    .join(", ");
  return (
    <div className="skewer" role="img" aria-label={`${name}, last ${rangeLabel[range]} in ${slots.length} parts: ${summary}.`}>
      {slots.map((slot) => (
        <span className="skewer__slot" key={slot.start} title={`${formatSlot(slot.start, range)}: ${healthLabel[slot.status]}`}>
          <span className={`bead bead--${slot.status}`} />
        </span>
      ))}
    </div>
  );
}

export default function StatusBoard() {
  const [range, setRange] = useState<Range>("24h");
  const [token, setToken] = useState("");
  const [data, setData] = useState<StatusPayload | null>(null);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  const [ready, setReady] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    setToken(sessionStorage.getItem(TOKEN_KEY) ?? "");
    setReady(true);
  }, []);

  const keepToken = useCallback((next: string) => {
    if (next) sessionStorage.setItem(TOKEN_KEY, next);
    else sessionStorage.removeItem(TOKEN_KEY);
    setToken(next);
  }, []);

  useEffect(() => {
    if (!ready) return;
    const refresh = async () => {
      request.current?.abort();
      const current = new AbortController();
      request.current = current;
      try {
        const next = await fetchStatus(range, token, current.signal);
        if (current.signal.aborted) return;
        setData(next);
        setCheckedAt(Date.now());
        setUnreachable(false);
      } catch (error) {
        // Replaced by a newer request, not a failure.
        if (current.signal.aborted) return;
        if (error instanceof TokenNotConfigured) keepToken("");
        else setUnreachable(true);
      }
    };
    const onVisible = () => {
      if (!document.hidden) void refresh();
    };
    void refresh();
    const timer = window.setInterval(onVisible, unreachable ? REFRESH_MS["24h"] : REFRESH_MS[range]);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      request.current?.abort();
    };
    // `unreachable` only changes the pace, and must not trigger a refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range, token, ready, keepToken]);

  const summary = useMemo(() => (data ? summarise(data) : null), [data]);
  const waiting = data != null && data.range !== range;

  return (
    <div className="status">
      <header className="status__head">
        <p className="stage__eyebrow">Status</p>
        <h1 className="stage__title status__title" aria-live="polite">
          {unreachable ? "Can't reach Takoyaki" : data ? headline[data.overall] : "Checking the grill"}
        </h1>
        <p className="stage__sub">
          {unreachable
            ? `The bot is not answering. ${checkedAt ? `It last did at ${formatClock(checkedAt)}. ` : ""}This page keeps trying.`
            : data && checkedAt
              ? `${data.startedAt ? `Running since ${formatFull(Date.parse(data.startedAt))}. ` : ""}Checked at ${formatClock(checkedAt)}.`
              : "Asking the bot how it is doing. This can take a few seconds."}
        </p>
        <div className="range" role="group" aria-label="Time range">
          {(["24h", "7d"] as const).map((option) => (
            <button type="button" key={option} aria-pressed={range === option} onClick={() => setRange(option)}>
              {rangeLabel[option]}
            </button>
          ))}
        </div>
      </header>

      {data && summary ? (
        <div className={`status__body${unreachable || waiting ? " is-stale" : ""}`} aria-busy={waiting}>
          <Services data={data} uptime={summary.uptime} />
          <Activity data={data} summary={summary} />
          <Commands data={data} runs={summary.commandRuns} />
          <Detail data={data} token={token} onToken={keepToken} />
        </div>
      ) : (
        <div className="status-card status__waiting">
          <Badge status="unknown">{unreachable ? "Waiting for the bot to answer" : "Loading"}</Badge>
        </div>
      )}
    </div>
  );
}

type Summary = ReturnType<typeof summarise>;

function Services({ data, uptime }: { data: StatusPayload; uptime: Summary["uptime"] }) {
  return (
    <section aria-labelledby="services">
      <h2 className="stage__title status__heading" id="services">Services</h2>
      <div className="status-card">
        <ul className="services">
          {data.services.map((service) => {
            const past = uptime[service.key];
            const name = serviceName(service.key);
            return (
              <li className="service" key={service.key}>
                <div className="service__name">
                  <h3>{name}</h3>
                  <Badge status={service.status} />
                </div>
                {past ? (
                  <Skewer slots={past.slots} range={data.range} name={name} />
                ) : (
                  <p className="service__none">{service.status === "unknown" ? "No messages sent since the bot last restarted." : service.reason || "No history is kept for this one."}</p>
                )}
                <p className="service__share">{past ? `${formatShare(past.share)} up` : ""}</p>
                {past && service.reason && <p className="service__reason">{service.detailReason || service.reason}</p>}
              </li>
            );
          })}
        </ul>
        <div className="services__key">
          {(["up", "degraded", "down", "unknown"] as const).map((status) => <Badge status={status} key={status} />)}
          <span>
            One takoyaki is {data.range === "24h" ? "an hour" : "six hours"}, showing its worst minute. Newest on the right.
          </span>
        </div>
      </div>

      {data.official.length > 0 && (
        <ul className="official">
          {data.official.map((item) => {
            const status: Health =
              item.indicator === "none" ? "up"
              : item.indicator === "unknown" ? "unknown"
              : item.indicator === "minor" || item.indicator === "maintenance" ? "degraded"
              : "down";
            return (
              <li key={item.key}>
                <a className="status-card" href={item.pageUrl} target="_blank" rel="noreferrer">
                  <span className={`bead bead--${status}`} aria-hidden="true" />
                  <span>
                    <strong>{officialName(item.key)}</strong>
                    <span>{item.description ?? healthLabel[status]}</span>
                    {item.incidents?.map((incident) => <span key={incident}>{incident}</span>)}
                  </span>
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function Activity({ data, summary }: { data: StatusPayload; summary: Summary }) {
  const events = sortWebhooks(data.counters.webhooks);
  const { discordSends, commands } = data.counters;
  const figures = [
    { label: "events delivered", value: events.delivered, failed: events.failed },
    { label: "events skipped", value: events.skipped, failed: 0 },
    { label: "Discord messages sent", value: discordSends.ok, failed: discordSends.failed },
    { label: "commands run", value: commands.success + commands.failed, failed: commands.failed },
  ];
  const reasons = Object.entries(data.counters.webhooks)
    .filter(([key, count]) => key !== "queued" && count > 0)
    .sort((a, b) => b[1] - a[1]);

  return (
    <section aria-labelledby="activity">
      <h2 className="stage__title status__heading" id="activity">Last {rangeLabel[data.range]}</h2>
      <dl className="figures">
        {figures.map((figure) => (
          <div className="status-card" key={figure.label}>
            <dt>{figure.label}</dt>
            <dd>{figure.value.toLocaleString()}</dd>
            {figure.failed > 0 && <dd className="figures__failed">{figure.failed.toLocaleString()} failed</dd>}
          </div>
        ))}
      </dl>
      <div className="charts">
        <WebhookChart rows={summary.webhooks} range={data.range} />
        <LatencyChart rows={summary.latency} range={data.range} />
      </div>
      {reasons.length > 0 && (
        <div className="status-card reasons">
          <h3>Why events were not delivered</h3>
          <ul>
            {reasons.map(([key, count]) => (
              <li key={key}>
                <span>{outcomeName(key)}{isFailedOutcome(key) ? " (failed)" : ""}</span>
                <b>{count.toLocaleString()}</b>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function Commands({ data, runs }: { data: StatusPayload; runs: Summary["commandRuns"] }) {
  const used = data.commands.filter((command) => command.runs > 0 || command.status === "down" || runs[command.key]);
  const unused = data.commands.filter((command) => !used.includes(command));

  return (
    <section aria-labelledby="command-health">
      <h2 className="stage__title status__heading" id="command-health">Commands</h2>
      <div className="status-card">
        {used.length > 0 && (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Command</th>
                <th scope="col">Status</th>
                <th scope="col">Worked</th>
                <th scope="col">Failed</th>
                <th scope="col">Last run</th>
                <th scope="col">Note</th>
              </tr>
            </thead>
            <tbody>
              {used.map((command) => (
                <tr key={command.key}>
                  <th scope="row">{commandName(command.key)}</th>
                  <td data-label="Status"><Badge status={command.status} /></td>
                  <td data-label="Worked">{runs[command.key]?.success ?? 0}</td>
                  <td data-label="Failed">{runs[command.key]?.failed ?? 0}</td>
                  <td data-label="Last run">{command.lastRunAtMs ? formatFull(command.lastRunAtMs) : "Before the last restart"}</td>
                  <td data-label="Note">
                    {command.lastErrorMessage || (command.runs > 0 || command.status === "down" ? command.reason : "") || "None"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {unused.length > 0 && (
          <div className="unused">
            <p>
              {used.length ? "Not used" : "No command has been used"} since the bot last restarted, so there is
              nothing to report{used.length ? " on these" : " yet"}:
            </p>
            <ul>{unused.map((command) => <li key={command.key}>{commandName(command.key)}</li>)}</ul>
          </div>
        )}
      </div>
    </section>
  );
}

/** Delivery logs, for whoever runs the bot. */
function Detail({ data, token, onToken }: { data: StatusPayload; token: string; onToken: (token: string) => void }) {
  const [draft, setDraft] = useState("");
  const { detail } = data;

  return (
    <section aria-labelledby="logs">
      <h2 className="stage__title status__heading" id="logs">Logs</h2>
      {detail ? (
        <div className="logs">
          <div className="status-card">
            <h3>Configuration</h3>
            <ul className="config">
              {detail.config.map((item) => (
                <li key={item.name}>
                  <Badge status={item.present ? "up" : item.critical ? "down" : "unknown"}>
                    {item.name}: {item.present ? "set" : item.critical ? "missing, required" : "missing"}
                  </Badge>
                </li>
              ))}
            </ul>
          </div>
          <div className="status-card">
            <h3>Recent GitHub events</h3>
            {detail.deliveries.length ? (
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Event</th><th scope="col">Time</th><th scope="col">Repository</th>
                    <th scope="col">Sender</th><th scope="col">Outcome</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.deliveries.map((item, index) => (
                    <tr key={index}>
                      <th scope="row">{item.event}{item.action ? `.${item.action}` : ""}</th>
                      <td data-label="Time">{formatFull(item.receivedAtMs)}</td>
                      <td data-label="Repository">{item.repoKey || "None"}</td>
                      <td data-label="Sender">{item.senderLogin || "None"}</td>
                      <td data-label="Outcome">
                        <Badge status={item.outcome === "queued" ? "up" : isFailedOutcome(item.outcome) ? "down" : "unknown"}>
                          {item.outcome === "queued" ? "Delivered" : outcomeName(item.outcome)}
                          {item.reason ? `: ${item.reason}` : ""}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <p>None since the bot last restarted.</p>}
          </div>
          <div className="status-card">
            <h3>Recent Discord messages</h3>
            {detail.discordSends.length ? (
              <table className="table">
                <thead>
                  <tr><th scope="col">Time</th><th scope="col">Channel</th><th scope="col">Cards</th><th scope="col">Result</th></tr>
                </thead>
                <tbody>
                  {detail.discordSends.map((item, index) => (
                    <tr key={index}>
                      <th scope="row">{formatFull(item.sentAtMs)}</th>
                      <td data-label="Channel">{item.channelId}</td>
                      <td data-label="Cards">{item.embedCount ?? 0}</td>
                      <td data-label="Result">
                        <Badge status={item.ok ? "up" : "down"}>{item.ok ? "Sent" : `Failed: ${item.errorMessage || "no reason given"}`}</Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <p>None since the bot last restarted.</p>}
          </div>
          <button type="button" className="footer-button" onClick={() => onToken("")}>Lock the logs</button>
        </div>
      ) : (
        <div className="status-card">
          {data.tokenConfigured ? (
            <form
              className="unlock"
              onSubmit={(event) => {
                event.preventDefault();
                onToken(draft.trim());
                setDraft("");
              }}
            >
              <label htmlFor="status-token">Delivery logs are for whoever runs the bot. Enter the status token to see them.</label>
              <div>
                <input
                  id="status-token"
                  type="password"
                  autoComplete="off"
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  aria-describedby="status-token-error"
                  required
                />
                <button type="submit" className="footer-button">Unlock</button>
              </div>
              <p id="status-token-error" role="alert">{token && data.detailLocked ? "That token is not right. Check it and try again." : ""}</p>
            </form>
          ) : (
            <p>Delivery logs are switched off. Whoever runs the bot can turn them on by setting STATUS_TOKEN.</p>
          )}
        </div>
      )}
    </section>
  );
}

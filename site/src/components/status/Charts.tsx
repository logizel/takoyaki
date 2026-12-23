"use client";

import { useEffect, useRef, useState } from "react";
import { formatSlot, formatTick, type LatencyPoint, type Range, type WebhookSlot } from "@/lib/status";

const HEIGHT = 240;
const PAD = { top: 14, right: 8, bottom: 28, left: 44 };

type Series = { key: string; label: string; color: string };

/** Round tick values from zero to just past the largest reading. */
function ticksFor(max: number) {
  const rough = Math.max(max, 1) / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = Math.max(1, [1, 2, 5, 10].map((n) => n * power).find((n) => n >= rough) ?? power * 10);
  const count = Math.max(1, Math.ceil(max / step));
  return Array.from({ length: count + 1 }, (_, i) => i * step);
}

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

type Frame = { x: (index: number) => number; y: (value: number) => number; band: number; hover: number | null };

type ChartProps<Row extends { start: number }> = {
  title: string;
  note: string;
  unit?: string;
  rows: Row[];
  range: Range;
  series: Series[];
  max: number;
  value: (row: Row, key: string) => number | null;
  empty: string | null;
  mark: "line" | "rect";
  children: (frame: Frame) => React.ReactNode;
};

/** Axes, legend, readout and table around whichever marks are drawn inside. */
function Chart<Row extends { start: number }>(props: ChartProps<Row>) {
  const { title, note, unit = "", rows, range, series, max, value, empty, mark, children } = props;
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);

  const ticks = ticksFor(max);
  const top = ticks[ticks.length - 1];
  const band = Math.max(0, width - PAD.left - PAD.right) / rows.length;
  const x = (index: number) => PAD.left + band * (index + 0.5);
  const y = (reading: number) => PAD.top + (1 - reading / top) * (HEIGHT - PAD.top - PAD.bottom);
  const every = Math.ceil(rows.length / (width < 520 ? 4 : 8));
  const read = (row: Row, key: string) => {
    const reading = value(row, key);
    return reading == null ? "no data" : `${Math.round(reading)}${unit}`;
  };

  return (
    <figure className="status-card chart">
      <figcaption>
        <h3>{title}</h3>
        <p>{note}</p>
      </figcaption>

      {empty ? (
        <p className="chart__empty">{empty}</p>
      ) : (
        <>
          <ul className="chart__legend">
            {series.map((item) => (
              <li key={item.key}>
                <span className={`chart__key chart__key--${mark}`} style={{ background: item.color }} aria-hidden="true" />
                {item.label}
              </li>
            ))}
          </ul>

          <div className="chart__plot" ref={ref}>
            {width > 0 && (
              <svg
                width={width}
                height={HEIGHT}
                aria-hidden="true"
                onPointerMove={(event) => {
                  const left = event.currentTarget.getBoundingClientRect().left;
                  const index = Math.floor((event.clientX - left - PAD.left) / band);
                  setHover(index >= 0 && index < rows.length ? index : null);
                }}
                onPointerLeave={() => setHover(null)}
              >
                {ticks.map((tick) => (
                  <g key={tick}>
                    <line className="chart__grid" x1={PAD.left} x2={width - PAD.right} y1={y(tick)} y2={y(tick)} />
                    <text className="chart__tick" x={PAD.left - 8} y={y(tick)} dy="0.32em" textAnchor="end">
                      {tick}
                    </text>
                  </g>
                ))}
                {rows.map((row, index) =>
                  index % every === Math.floor(every / 2) ? (
                    <text className="chart__tick" key={row.start} x={Math.min(x(index), width - 22)} y={HEIGHT - 8} textAnchor="middle">
                      {formatTick(row.start, range)}
                    </text>
                  ) : null,
                )}
                {children({ x, y, band, hover })}
              </svg>
            )}

            {hover != null && rows[hover] && (
              <div
                className="chart__readout"
                style={x(hover) > width / 2 ? { right: width - x(hover) + 12 } : { left: x(hover) + 12 }}
                aria-hidden="true"
              >
                <span>{formatSlot(rows[hover].start, range)}</span>
                {series.map((item) => (
                  <span key={item.key}>
                    <i style={{ background: item.color }} />
                    <b>{read(rows[hover], item.key)}</b> {item.label}
                  </span>
                ))}
              </div>
            )}
          </div>

          <details className="chart__table">
            <summary>Show as a table</summary>
            <div tabIndex={0} role="region" aria-label={`${title}, as a table`} data-lenis-prevent>
              <table>
                <thead>
                  <tr>
                    <th scope="col">From</th>
                    {series.map((item) => <th scope="col" key={item.key}>{item.label}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.start}>
                      <th scope="row">{formatSlot(row.start, range)}</th>
                      {series.map((item) => <td key={item.key}>{read(row, item.key)}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </figure>
  );
}

const latencySeries = [
  { key: "discord", label: "Discord", color: "#c98a2a" },
  { key: "database", label: "Database", color: "#d2557a" },
] as const;

export function LatencyChart({ rows, range }: { rows: LatencyPoint[]; range: Range }) {
  const readings = rows.flatMap((row) => [row.database, row.discord]).filter((ms): ms is number => ms != null);

  return (
    <Chart
      title="Response time"
      note="How long the database and Discord take to answer, in milliseconds."
      unit=" ms"
      rows={rows}
      range={range}
      series={[...latencySeries]}
      max={Math.max(0, ...readings)}
      value={(row, key) => row[key as "database" | "discord"]}
      empty={readings.length ? null : "Nothing recorded in this period yet."}
      mark="line"
    >
      {({ x, y, hover }) => (
        <>
          {hover != null && <line className="chart__hair" x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={HEIGHT - PAD.bottom} />}
          {latencySeries.map(({ key, color }) => {
            // A gap in the readings is a gap in the line.
            let pen = "M";
            const path = rows
              .map((row, index) => {
                const reading = row[key];
                if (reading == null) {
                  pen = "M";
                  return "";
                }
                const step = `${pen}${x(index).toFixed(1)} ${y(reading).toFixed(1)}`;
                pen = "L";
                return step;
              })
              .join("");
            const at = hover == null ? null : rows[hover]?.[key];
            return (
              <g key={key}>
                <path d={path} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
                {hover != null && at != null && <circle className="chart__dot" cx={x(hover)} cy={y(at)} r="5" fill={color} />}
              </g>
            );
          })}
        </>
      )}
    </Chart>
  );
}

const webhookSeries = [
  { key: "delivered", label: "Delivered", color: "#c98a2a" },
  { key: "skipped", label: "Skipped", color: "#8d726a" },
  { key: "failed", label: "Failed", color: "#ff6b57" },
] as const;

export function WebhookChart({ rows, range }: { rows: WebhookSlot[]; range: Range }) {
  const max = Math.max(0, ...rows.map((row) => row.delivered + row.skipped + row.failed));

  return (
    <Chart
      title="GitHub events"
      note={`Events received ${range === "24h" ? "each hour" : "every six hours"}. Skipped ones were not meant for any channel.`}
      rows={rows}
      range={range}
      series={[...webhookSeries]}
      max={max}
      value={(row, key) => row[key as "delivered" | "skipped" | "failed"]}
      empty={max ? null : "No GitHub events in this period."}
      mark="rect"
    >
      {({ x, y, band, hover }) =>
        rows.map((row, index) => {
          const width = Math.min(24, Math.max(2, band - 2));
          const parts = webhookSeries.filter(({ key }) => row[key] > 0);
          let base = 0;
          return (
            <g key={row.start} opacity={hover == null || hover === index ? 1 : 0.55}>
              {parts.map(({ key, color }, layer) => {
                const from = y(base);
                base += row[key];
                const last = layer === parts.length - 1;
                // Two pixels of card show between the layers of a stack.
                const height = Math.max(1.5, from - y(base) - (last ? 0 : 2));
                const left = x(index) - width / 2;
                const r = last ? Math.min(4, height, width / 2) : 0;
                return (
                  <path
                    key={key}
                    fill={color}
                    d={`M${left} ${from}v${-(height - r)}q0 ${-r} ${r} ${-r}h${width - 2 * r}q${r} 0 ${r} ${r}v${height - r}z`}
                  />
                );
              })}
            </g>
          );
        })
      }
    </Chart>
  );
}

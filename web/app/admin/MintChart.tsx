"use client";

import {useEffect, useMemo, useRef, useState, type KeyboardEvent} from "react";
import type {Address} from "viem";
import {describeTxError} from "@shared/site/errors";
import {DAY_WINDOW, bucketMints, periodLabel, readMintTimes, tickLabel, yTicks, type MintUnit} from "./mints";
import styles from "./admin.module.css";

const UNITS: [MintUnit, string][] = [["day", "Day"], ["week", "Week"], ["month", "Month"]];
const SUBTITLE: Record<MintUnit, string> = {
  day: `Per day, last ${DAY_WINDOW} days`,
  week: "Per week, weeks start Monday",
  month: "Per month",
};
const HEIGHT = 240;
const PAD = {top: 24, right: 8, bottom: 28, left: 44};
const BAR_MAX = 24;
const GAP = 2;

/** A column with a 4px rounded top and a square base, as an SVG path. */
function column(x: number, y: number, w: number, h: number) {
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

/** Shapes minted per day, week or month, read from ShapeMinted logs on mainnet. */
export function MintChart({shapes, fromBlock, toBlock}: {shapes: Address; fromBlock: bigint; toBlock: bigint}) {
  const [times, setTimes] = useState<number[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unit, setUnit] = useState<MintUnit>("week");
  const [active, setActive] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const [width, setWidth] = useState(0);
  const [now] = useState(() => Math.floor(Date.now() / 1000));
  const frame = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    void readMintTimes(shapes, fromBlock, toBlock)
      .then((t) => { if (live) { setTimes(t); setError(null); } })
      .catch((cause) => { if (live) setError(describeTxError(cause)); });
    return () => { live = false; };
  }, [shapes, fromBlock, toBlock]);

  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, [times]);

  const buckets = useMemo(() => (times ? bucketMints(times, unit, now) : []), [times, unit, now]);
  const shown = buckets.reduce((sum, b) => sum + b.count, 0);
  const ticks = yTicks(Math.max(0, ...buckets.map((b) => b.count)));
  const top = ticks[ticks.length - 1];
  const plotW = Math.max(0, width - PAD.left - PAD.right);
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const slot = buckets.length ? plotW / buckets.length : 0;
  const barW = Math.max(1, Math.min(BAR_MAX, slot - GAP));
  const yOf = (v: number) => PAD.top + plotH - (v / top) * plotH;
  const peak = buckets.reduce((best, b, i) => (b.count > (buckets[best]?.count ?? -1) ? i : best), 0);
  // About six evenly spaced axis labels, always including the latest period.
  const every = Math.max(1, Math.ceil(buckets.length / 6));
  const labelled = (i: number) => (buckets.length - 1 - i) % every === 0;

  const choose = (next: MintUnit) => { setUnit(next); setActive(null); };
  const onKey = (event: KeyboardEvent<SVGSVGElement>) => {
    if (!buckets.length) return;
    const last = buckets.length - 1;
    const step: Record<string, number> = {ArrowLeft: -1, ArrowRight: 1};
    if (event.key in step) {
      event.preventDefault();
      setActive((i) => (i === null ? last : Math.min(last, Math.max(0, i + step[event.key]))));
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setActive(event.key === "Home" ? 0 : last);
    }
  };

  const hovered = active !== null ? buckets[active] : undefined;
  const tipLeft = active !== null ? PAD.left + slot * active + slot / 2 : 0;

  return <>
    <div className={styles.sectionTitle}>
      <h2>Shapes minted</h2>
      <div className={styles.segmented} role="group" aria-label="Period">
        {UNITS.map(([value, label]) => <button key={value} aria-pressed={unit === value} onClick={() => choose(value)}>{label}</button>)}
      </div>
    </div>
    <p className={styles.context}>
      {SUBTITLE[unit]}, UTC. {times ? <><strong>{times.length.toLocaleString("en-US")}</strong> minted since launch{unit === "day" ? `, ${shown.toLocaleString("en-US")} in this window` : ""}. </> : null}
      Paid mints only; the genesis Shape is not counted.
    </p>
    <section className={styles.card}>
      {error ? <p role="alert">Could not read mints: {error}</p>
        : !times ? <p>Reading mints from mainnet…</p>
          : times.length === 0 ? <p>No mints yet.</p>
            : <div className={styles.chart} ref={frame}>
              {width > 0 && <svg width={width} height={HEIGHT} role="img" tabIndex={0} onKeyDown={onKey}
                aria-label={`Shapes minted ${SUBTITLE[unit].toLowerCase()}. Use the arrow keys to read each period, or show the table.`}
                onBlur={() => setActive(null)} onPointerLeave={() => setActive(null)}>
                {ticks.map((v) => <g key={v}>
                  <line className={styles.grid} x1={PAD.left} x2={width - PAD.right} y1={yOf(v)} y2={yOf(v)} />
                  <text className={styles.axis} x={PAD.left - 8} y={yOf(v)} dy="0.32em" textAnchor="end">{v.toLocaleString("en-US")}</text>
                </g>)}
                {buckets.map((b, i) => {
                  const x = PAD.left + slot * i + (slot - barW) / 2;
                  const h = (b.count / top) * plotH;
                  return <g key={b.start}>
                    {b.count > 0 && <path className={active === i ? styles.barActive : styles.bar} d={column(x, yOf(b.count), barW, h)} />}
                    {labelled(i) && <text className={styles.axis} x={x + barW / 2} y={HEIGHT - 8} textAnchor="middle">{tickLabel(b.start, unit)}</text>}
                    <rect className={styles.hit} x={PAD.left + slot * i} y={PAD.top} width={slot} height={plotH} onPointerEnter={() => setActive(i)} />
                  </g>;
                })}
                {buckets[peak]?.count > 0 && active === null && <text className={styles.peak} x={PAD.left + slot * peak + slot / 2}
                  y={yOf(buckets[peak].count) - 6} textAnchor="middle">{buckets[peak].count.toLocaleString("en-US")}</text>}
              </svg>}
              {hovered && <div className={styles.tip} style={{left: Math.min(Math.max(tipLeft, 70), width - 70), top: Math.max(0, yOf(hovered.count) - 56)}} aria-live="polite">
                <strong>{hovered.count.toLocaleString("en-US")}</strong><span>{periodLabel(hovered.start, unit)}</span>
              </div>}
            </div>}
      {times && times.length > 0 && <div className={styles.tableToggle}>
        <button onClick={() => setTable((t) => !t)} aria-expanded={table}>{table ? "Hide table" : "Show table"}</button>
      </div>}
      {table && times && <table className={styles.table}>
        <thead><tr><th scope="col">{unit === "month" ? "Month" : unit === "week" ? "Week of" : "Day"}</th><th scope="col">Minted</th></tr></thead>
        <tbody>{[...buckets].reverse().map((b) => <tr key={b.start}><td>{periodLabel(b.start, unit).replace(/^Week of /, "")}</td><td>{b.count.toLocaleString("en-US")}</td></tr>)}</tbody>
      </table>}
    </section>
  </>;
}

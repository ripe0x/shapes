"use client";

import {useEffect, useMemo, useRef, useState, type KeyboardEvent} from "react";
import {formatEther, type Address} from "viem";
import {describeTxError} from "@shared/site/errors";
import {DAY_WINDOW, bucketMints, bySource, periodLabel, readMintHistory, tickLabel, yTicks, type MintBucket, type MintHistory, type MintUnit} from "./mints";
import styles from "./admin.module.css";

const UNITS: [MintUnit, string][] = [["day", "Day"], ["week", "Week"], ["month", "Month"]];
const SUBTITLE: Record<MintUnit, string> = {
  day: `Per day, last ${DAY_WINDOW} days`,
  week: "Per week, weeks start Monday",
  month: "Per month",
};
const HEIGHT = 240;
const PAD = {top: 24, right: 8, bottom: 28, left: 56};
const BAR_MAX = 24;
const GAP = 2;

const count = (n: number) => n.toLocaleString("en-US");
/** Exact ETH from wei, thousands grouped: "1,313.5", "0.0035". */
const ether = (wei: bigint) => {
  const [whole, frac] = formatEther(wei).split(".");
  return `${BigInt(whole).toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
};
const tickEther = (v: number) => v.toLocaleString("en-US", {maximumFractionDigits: 6});

/** A column with a 4px rounded top (square when `square`) and a square base, as an SVG path. */
function column(x: number, y: number, w: number, h: number, square = false) {
  const r = square ? 0 : Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

/** One series stacked on another: `lower` of each column's value, then the rest above it. */
type Stack = {lower: (b: MintBucket) => number; lowerName: string; upperName: string};

/** One measure per period as columns, optionally split in two, with a hover and keyboard readout. */
function Columns({buckets, unit, value, label, tick, name, stack}: {
  buckets: MintBucket[];
  unit: MintUnit;
  value: (b: MintBucket) => number;
  label: (b: MintBucket) => string;
  tick: (v: number) => string;
  name: string;
  stack?: Stack;
}) {
  // The readout belongs to the period view it was made in; switching views clears it.
  const [pick, setPick] = useState<{unit: MintUnit; i: number} | null>(null);
  const active = pick?.unit === unit ? pick.i : null;
  const setActive = (next: number | null | ((i: number | null) => number | null)) =>
    setPick((prev) => {
      const i = typeof next === "function" ? next(prev?.unit === unit ? prev.i : null) : next;
      return i === null ? null : {unit, i};
    });
  const [width, setWidth] = useState(0);
  const frame = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const values = buckets.map(value);
  const ticks = yTicks(Math.max(0, ...values), values.some((v) => !Number.isInteger(v)));
  const top = ticks[ticks.length - 1];
  const plotW = Math.max(0, width - PAD.left - PAD.right);
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const slot = buckets.length ? plotW / buckets.length : 0;
  const barW = Math.max(1, Math.min(BAR_MAX, slot - GAP));
  const yOf = (v: number) => PAD.top + plotH - (v / top) * plotH;
  const peak = values.reduce((best, v, i) => (v > values[best] ? i : best), 0);
  // About six evenly spaced axis labels, always including the latest period.
  const every = Math.max(1, Math.ceil(buckets.length / 6));
  const labelled = (i: number) => (buckets.length - 1 - i) % every === 0;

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

  return <div className={styles.chart} ref={frame}>
    {width > 0 && <svg width={width} height={HEIGHT} role="img" tabIndex={0} onKeyDown={onKey}
      aria-label={`${name} ${SUBTITLE[unit].toLowerCase()}. Use the arrow keys to read each period, or show the table.`}
      onBlur={() => setActive(null)} onPointerLeave={() => setActive(null)}>
      {ticks.map((v) => <g key={v}>
        <line className={styles.grid} x1={PAD.left} x2={width - PAD.right} y1={yOf(v)} y2={yOf(v)} />
        <text className={styles.axis} x={PAD.left - 8} y={yOf(v)} dy="0.32em" textAnchor="end">{tick(v)}</text>
      </g>)}
      {buckets.map((b, i) => {
        const x = PAD.left + slot * i + (slot - barW) / 2;
        const lower = stack ? stack.lower(b) : 0;
        const upper = values[i] - lower;
        // Stacked parts are split by a 2px surface gap; only the top part has a rounded end.
        const lowH = (lower / top) * plotH;
        const upH = Math.max(0, (upper / top) * plotH - (lower > 0 ? GAP : 0));
        return <g key={b.start} className={active === i ? styles.markActive : undefined}>
          {!stack && values[i] > 0 && <path className={active === i ? styles.barActive : styles.bar} d={column(x, yOf(values[i]), barW, (values[i] / top) * plotH)} />}
          {stack && lower > 0 && <path className={styles.seriesA} d={column(x, yOf(lower), barW, lowH, upper > 0)} />}
          {stack && upper > 0 && <path className={styles.seriesB} d={column(x, yOf(values[i]), barW, upH)} />}
          {labelled(i) && <text className={styles.axis} x={x + barW / 2} y={HEIGHT - 8} textAnchor="middle">{tickLabel(b.start, unit)}</text>}
          <rect className={styles.hit} x={PAD.left + slot * i} y={PAD.top} width={slot} height={plotH} onPointerEnter={() => setActive(i)} />
        </g>;
      })}
      {values[peak] > 0 && active === null && <text className={styles.peak} x={PAD.left + slot * peak + slot / 2}
        y={yOf(values[peak]) - 6} textAnchor="middle">{label(buckets[peak])}</text>}
    </svg>}
    {hovered && <div className={styles.tip} style={{left: Math.min(Math.max(tipLeft, 80), width - 80), top: Math.max(0, yOf(value(hovered)) - (stack ? 96 : 56))}} aria-live="polite">
      <strong>{label(hovered)}</strong><span>{periodLabel(hovered.start, unit)}</span>
      {stack && <>
        <span className={styles.tipRow}><i className={styles.keyA} />{count(stack.lower(hovered))} {stack.lowerName.toLowerCase()}</span>
        <span className={styles.tipRow}><i className={styles.keyB} />{count(value(hovered) - stack.lower(hovered))} {stack.upperName.toLowerCase()}</span>
      </>}
    </div>}
    {stack && <div className={styles.legend}>
      <span><i className={styles.swatchA} />{stack.lowerName}</span><span><i className={styles.swatchB} />{stack.upperName}</span>
    </div>}
  </div>;
}

/** Shapes minted and mint fee revenue per day, week or month, read from mainnet logs. */
export function MintChart({shapes, fromBlock, toBlock}: {shapes: Address; fromBlock: bigint; toBlock: bigint}) {
  const [history, setHistory] = useState<MintHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unit, setUnit] = useState<MintUnit>("week");
  const [table, setTable] = useState(false);
  const [now] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    let live = true;
    void readMintHistory(shapes, fromBlock, toBlock)
      .then((h) => { if (live) { setHistory(h); setError(null); } })
      .catch((cause) => { if (live) setError(describeTxError(cause)); });
    return () => { live = false; };
  }, [shapes, fromBlock, toBlock]);

  const buckets = useMemo(() => (history ? bucketMints(history, unit, now) : []), [history, unit, now]);
  const totalWei = history?.fees.reduce((sum, fee) => sum + fee.amountWei, 0n) ?? 0n;
  const windowMints = buckets.reduce((sum, b) => sum + b.count, 0);
  const windowWei = buckets.reduce((sum, b) => sum + b.feesWei, 0n);
  // The day view covers its window; week and month views cover everything since launch.
  const since = unit === "day" && buckets.length ? buckets[0].start : 0;
  const sources = history ? bySource(history, since) : [];
  const remints = sources.filter((s) => s.remint).reduce((sum, s) => sum + s.count, 0);
  const sourceMints = sources.reduce((sum, s) => sum + s.count, 0);
  const remintWei = sources.filter((s) => s.remint).reduce((sum, s) => sum + s.feesWei, 0n);
  const pct = (part: number, whole: number) => (whole ? `${((part / whole) * 100).toFixed(1)}%` : "0%");
  const empty = !history || (history.mints.length === 0 && history.fees.length === 0);
  const status = error ? <p role="alert">Could not read mints: {error}</p>
    : !history ? <p>Reading mints from mainnet…</p>
      : empty ? <p>No mints yet.</p> : null;

  return <>
    <div className={styles.sectionTitle}>
      <h2>Mints and revenue</h2>
      <div className={styles.segmented} role="group" aria-label="Period">
        {UNITS.map(([value, label]) => <button key={value} aria-pressed={unit === value} onClick={() => setUnit(value)}>{label}</button>)}
      </div>
    </div>
    <p className={styles.context}>
      {SUBTITLE[unit]}, UTC. Paid mints only; the genesis Shape is not counted. Revenue is the mint fee the contract accrued
      on each mint, at the fee in force then.
    </p>
    <section className={styles.chartCard}>
      <div className={styles.chartHead}><h3>Shapes minted</h3>{history && !empty && <span>
        <strong>{count(history.mints.length)}</strong> since launch{unit === "day" ? ` · ${count(windowMints)} in this window` : ""}
      </span>}</div>
      {status ?? <Columns buckets={buckets} unit={unit} name="Shapes minted" value={(b) => b.count} label={(b) => count(b.count)} tick={count} />}
    </section>
    <section className={styles.chartCard}>
      <div className={styles.chartHead}><h3>Mint fee revenue (ETH)</h3>{history && !empty && <span>
        <strong>{ether(totalWei)} ETH</strong> since launch{unit === "day" ? ` · ${ether(windowWei)} ETH in this window` : ""}
      </span>}</div>
      {status ?? <Columns buckets={buckets} unit={unit} name="Mint fee revenue in ETH" value={(b) => Number(formatEther(b.feesWei))}
        label={(b) => `${ether(b.feesWei)} ETH`} tick={tickEther} />}
      {!status && <div className={styles.tableToggle}>
        <button onClick={() => setTable((t) => !t)} aria-expanded={table}>{table ? "Hide table" : "Show table"}</button>
      </div>}
      {table && !status && <table className={styles.table}>
        <thead><tr>
          <th scope="col">{unit === "month" ? "Month" : unit === "week" ? "Week of" : "Day"}</th>
          <th scope="col">Minted</th><th scope="col">Reminting</th><th scope="col">Revenue (ETH)</th>
        </tr></thead>
        <tbody>{[...buckets].reverse().map((b) => <tr key={b.start}>
          <td>{periodLabel(b.start, unit).replace(/^Week of /, "")}</td><td>{count(b.count)}</td><td>{count(b.remint)}</td><td>{ether(b.feesWei)}</td>
        </tr>)}</tbody>
      </table>}
    </section>
    <section className={styles.chartCard}>
      <div className={styles.chartHead}><h3>Reminting: Shapes minted by pools restocking</h3>{history && !empty && <span>
        <strong>{count(remints)}</strong> of {count(sourceMints)} ({pct(remints, sourceMints)}) {unit === "day" ? "in this window" : "since launch"}
      </span>}</div>
      <p className={styles.cardNote}>Reminting counts Shapes minted by FWA pack managers, pool balancers, the earlier FWA pool contracts and the Balls NFT to restock what they list. Everything else is other mints.</p>
      {status ?? <Columns buckets={buckets} unit={unit} name="Shapes minted, reminting and other" value={(b) => b.count}
        label={(b) => `${count(b.count)} minted`} tick={count}
        stack={{lower: (b) => b.remint, lowerName: "Reminting", upperName: "Other mints"}} />}
      {!status && <table className={styles.table}>
        <thead><tr><th scope="col">Source</th><th scope="col">Minted</th><th scope="col">Share</th><th scope="col">Revenue (ETH)</th></tr></thead>
        <tbody>
          {sources.map((s) => <tr key={s.source}>
            <td><span className={styles.sourceName}><i className={s.remint ? styles.swatchA : styles.swatchB} />{s.label}</span><span className={styles.sourceNote}>{s.note}</span></td>
            <td>{count(s.count)}</td><td>{pct(s.count, sourceMints)}</td><td>{ether(s.feesWei)}</td>
          </tr>)}
          <tr className={styles.totalRow}><td>Reminting total</td><td>{count(remints)}</td><td>{pct(remints, sourceMints)}</td><td>{ether(remintWei)}</td></tr>
        </tbody>
      </table>}
    </section>
  </>;
}

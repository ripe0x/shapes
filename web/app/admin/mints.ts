import {parseAbiItem, type Address} from "viem";
import {adminClient} from "./chain";

export type MintUnit = "day" | "week" | "month";
export type MintBucket = {start: number; count: number};

const SHAPE_MINTED = parseAbiItem("event ShapeMinted(uint256 indexed tokenId, address indexed to, uint256 amountWei, bytes32 seed, uint256 originCount)");
/** Blocks per getLogs request. Mints are sparse; requests run in parallel. */
const LOG_SPAN = 100_000n;
const DAY = 86_400;
/** The day view shows this many days; week and month views show the whole history. */
export const DAY_WINDOW = 90;

/** Timestamps (unix seconds) of every paid mint from `fromBlock` through `toBlock`. Token 0 is the
 *  genesis Shape the constructor mints, not a sale, so it is left out. */
export async function readMintTimes(shapes: Address, fromBlock: bigint, toBlock: bigint): Promise<number[]> {
  const ranges: [bigint, bigint][] = [];
  for (let from = fromBlock; from <= toBlock; from += LOG_SPAN) {
    ranges.push([from, from + LOG_SPAN - 1n < toBlock ? from + LOG_SPAN - 1n : toBlock]);
  }
  const logs = (await Promise.all(ranges.map(([from, to]) =>
    adminClient.getLogs({address: shapes, event: SHAPE_MINTED, fromBlock: from, toBlock: to})))).flat()
    .filter((log) => log.args.tokenId !== 0n);
  // Most RPCs return each log's block timestamp; read a block only where one is missing.
  const known = new Map<bigint, number>();
  for (const log of logs) {
    const ts = (log as {blockTimestamp?: bigint | null}).blockTimestamp;
    if (ts != null) known.set(log.blockNumber, Number(ts));
  }
  const missing = [...new Set(logs.map((log) => log.blockNumber))].filter((n) => !known.has(n));
  await Promise.all(missing.map(async (blockNumber) => {
    known.set(blockNumber, Number((await adminClient.getBlock({blockNumber})).timestamp));
  }));
  return logs.map((log) => known.get(log.blockNumber)!);
}

/** Start (unix seconds, UTC) of the day, ISO week (Monday) or month holding `t`. */
export function periodStart(t: number, unit: MintUnit): number {
  const day = Math.floor(t / DAY) * DAY;
  if (unit === "day") return day;
  if (unit === "week") return day - ((new Date(day * 1000).getUTCDay() + 6) % 7) * DAY;
  const d = new Date(day * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
}

function nextPeriod(start: number, unit: MintUnit): number {
  if (unit === "day") return start + DAY;
  if (unit === "week") return start + 7 * DAY;
  const d = new Date(start * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000;
}

/** Mints per period, one bucket for every period from the first mint through `now`, zeros included,
 *  oldest first. The day view keeps only the last DAY_WINDOW days. */
export function bucketMints(times: readonly number[], unit: MintUnit, now: number): MintBucket[] {
  if (times.length === 0) return [];
  const counts = new Map<number, number>();
  for (const t of times) counts.set(periodStart(t, unit), (counts.get(periodStart(t, unit)) ?? 0) + 1);
  let start = periodStart(Math.min(...times), unit);
  const end = periodStart(Math.max(now, ...times), unit);
  if (unit === "day") start = Math.max(start, end - (DAY_WINDOW - 1) * DAY);
  const buckets: MintBucket[] = [];
  for (let s = start; s <= end; s = nextPeriod(s, unit)) buckets.push({start: s, count: counts.get(s) ?? 0});
  return buckets;
}

/** The period's name in full: "Nov 9, 2026", "Week of Nov 9, 2026", "November 2026". */
export function periodLabel(start: number, unit: MintUnit): string {
  const d = new Date(start * 1000);
  if (unit === "month") return d.toLocaleDateString("en-US", {month: "long", year: "numeric", timeZone: "UTC"});
  const day = d.toLocaleDateString("en-US", {month: "short", day: "numeric", year: "numeric", timeZone: "UTC"});
  return unit === "week" ? `Week of ${day}` : day;
}

/** A short axis label: "Nov 9" for days and weeks, "Nov 2026" for months. */
export function tickLabel(start: number, unit: MintUnit): string {
  const d = new Date(start * 1000);
  return unit === "month"
    ? d.toLocaleDateString("en-US", {month: "short", year: "numeric", timeZone: "UTC"})
    : d.toLocaleDateString("en-US", {month: "short", day: "numeric", timeZone: "UTC"});
}

/** Clean y-axis ticks from 0 that cover `max`: steps of 1, 2 or 5 times a power of ten. */
export function yTicks(max: number, target = 4): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / target;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(1, [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw)!);
  const ticks: number[] = [];
  for (let v = 0; v < max + step; v += step) ticks.push(v);
  return ticks;
}

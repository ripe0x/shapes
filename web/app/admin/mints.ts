import {parseAbiItem, type Address} from "viem";
import {adminClient} from "./chain";

export type MintUnit = "day" | "week" | "month";
export type MintBucket = {start: number; count: number; feesWei: bigint};
export type MintFee = {time: number; amountWei: bigint};
export type MintHistory = {mints: number[]; fees: MintFee[]};

const SHAPE_MINTED = parseAbiItem("event ShapeMinted(uint256 indexed tokenId, address indexed to, uint256 amountWei, bytes32 seed, uint256 originCount)");
/** The contract's only fee income: emitted once per paid mint call with the fee it charged. */
const MINT_FEE_ACCRUED = parseAbiItem("event MintFeeAccrued(uint256 amountWei)");
/** Blocks per getLogs request. Mints are sparse; requests run in parallel. */
const LOG_SPAN = 100_000n;
const DAY = 86_400;
/** The day view shows this many days; week and month views show the whole history. */
export const DAY_WINDOW = 90;

/** Every paid mint's time (unix seconds) and every mint fee accrued, from `fromBlock` through
 *  `toBlock`. Token 0 is the genesis Shape the constructor mints, not a sale, so it is left out. */
export async function readMintHistory(shapes: Address, fromBlock: bigint, toBlock: bigint): Promise<MintHistory> {
  const ranges: [bigint, bigint][] = [];
  for (let from = fromBlock; from <= toBlock; from += LOG_SPAN) {
    ranges.push([from, from + LOG_SPAN - 1n < toBlock ? from + LOG_SPAN - 1n : toBlock]);
  }
  const [minted, accrued] = await Promise.all([
    Promise.all(ranges.map(([from, to]) => adminClient.getLogs({address: shapes, event: SHAPE_MINTED, fromBlock: from, toBlock: to}))),
    Promise.all(ranges.map(([from, to]) => adminClient.getLogs({address: shapes, event: MINT_FEE_ACCRUED, fromBlock: from, toBlock: to}))),
  ]);
  const mintLogs = minted.flat().filter((log) => log.args.tokenId !== 0n);
  const feeLogs = accrued.flat();
  // Most RPCs return each log's block timestamp; read a block only where one is missing.
  const known = new Map<bigint, number>();
  for (const log of [...mintLogs, ...feeLogs]) {
    const ts = (log as {blockTimestamp?: bigint | null}).blockTimestamp;
    if (ts != null) known.set(log.blockNumber, Number(ts));
  }
  const missing = [...new Set([...mintLogs, ...feeLogs].map((log) => log.blockNumber))].filter((n) => !known.has(n));
  await Promise.all(missing.map(async (blockNumber) => {
    known.set(blockNumber, Number((await adminClient.getBlock({blockNumber})).timestamp));
  }));
  return {
    mints: mintLogs.map((log) => known.get(log.blockNumber)!),
    fees: feeLogs.map((log) => ({time: known.get(log.blockNumber)!, amountWei: log.args.amountWei!})),
  };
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

/** Mints and mint fees per period, one bucket for every period from the first mint or fee through
 *  `now`, zeros included, oldest first. The day view keeps only the last DAY_WINDOW days. */
export function bucketMints({mints, fees}: MintHistory, unit: MintUnit, now: number): MintBucket[] {
  const all = [...mints, ...fees.map((fee) => fee.time)];
  if (all.length === 0) return [];
  const byStart = new Map<number, MintBucket>();
  const at = (t: number) => {
    const start = periodStart(t, unit);
    let bucket = byStart.get(start);
    if (!bucket) byStart.set(start, bucket = {start, count: 0, feesWei: 0n});
    return bucket;
  };
  for (const t of mints) at(t).count += 1;
  for (const fee of fees) at(fee.time).feesWei += fee.amountWei;
  let start = periodStart(Math.min(...all), unit);
  const end = periodStart(Math.max(now, ...all), unit);
  if (unit === "day") start = Math.max(start, end - (DAY_WINDOW - 1) * DAY);
  const buckets: MintBucket[] = [];
  for (let s = start; s <= end; s = nextPeriod(s, unit)) buckets.push(byStart.get(s) ?? {start: s, count: 0, feesWei: 0n});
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

/** Clean y-axis ticks from 0 that cover `max`: steps of 1, 2 or 5 times a power of ten, whole
 *  numbers unless `fractional`. */
export function yTicks(max: number, fractional = false, target = 4): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / target;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const nice = [1, 2, 5, 10].map((m) => m * pow).find((x) => x >= raw)!;
  const step = fractional ? nice : Math.max(1, nice);
  const ticks: number[] = [];
  // Multiply rather than accumulate, so 0.1 steps do not drift to 0.30000000000000004.
  for (let i = 0; ticks.length === 0 || ticks[ticks.length - 1] < max; i++) ticks.push(Number((i * step).toPrecision(12)));
  return ticks;
}

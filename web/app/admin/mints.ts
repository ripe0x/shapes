import {getAddress, parseAbiItem, type Address} from "viem";
import {adminClient} from "./chain";

export type MintUnit = "day" | "week" | "month";
/** Who a mint was for. The first four are pools restocking inventory they already run ("reminting"). */
export type MintSource = "manager" | "balancer" | "earlierPool" | "balls" | "pack" | "direct";
export const SOURCES: {source: MintSource; label: string; remint: boolean; note: string}[] = [
  {source: "manager", label: "FWA pack managers", remint: true, note: "Packs built by PackManager clones from the manager factory"},
  {source: "balancer", label: "Pool balancers", remint: true, note: "Prize restocks by community pool balancers"},
  {source: "earlierPool", label: "Earlier FWA pools", remint: true, note: "Restocks by the ape-ball pool and pool 0xCDC1…636b contracts"},
  {source: "balls", label: "Balls NFT", remint: true, note: "Shapes minted into the Balls contract, alongside the ape-ball pool's restocks"},
  {source: "pack", label: "Packs bought", remint: false, note: "Packs created on ShapePacks by any other wallet or contract"},
  {source: "direct", label: "Direct mints", remint: false, note: "Shapes minted to any other address"},
];
export const isRemint = (source: MintSource) => SOURCES.find((s) => s.source === source)!.remint;

export type MintBucket = {start: number; count: number; remint: number; feesWei: bigint};
export type Mint = {time: number; source: MintSource};
export type MintFee = {time: number; amountWei: bigint; source: MintSource};
export type MintHistory = {mints: Mint[]; fees: MintFee[]};

const SHAPE_MINTED = parseAbiItem("event ShapeMinted(uint256 indexed tokenId, address indexed to, uint256 amountWei, bytes32 seed, uint256 originCount)");
/** The contract's only fee income: emitted once per paid mint call with the fee it charged. */
const MINT_FEE_ACCRUED = parseAbiItem("event MintFeeAccrued(uint256 amountWei)");
const PACK_CREATED = parseAbiItem("event PackCreated(uint256 indexed packId, address indexed creator, address indexed to, uint256[] shapeIds, uint256 pulledCount, uint256 valueWei)");
const BALANCER_CREATED = parseAbiItem("event BalancerCreated(address indexed creator, address indexed balancer, address indexed pool, bytes32 salt)");
const managerFactoryAbi = [
  {type: "function", name: "managerCount", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "managerAt", stateMutability: "view", inputs: [{type: "uint256"}], outputs: [{type: "address"}]},
] as const;

/** Mainnet contracts that mint Shapes for pools. ShapePacks mints a pack's Shapes into itself and
 *  names the caller as the pack's creator, which is how a manager's build is told from a purchase. */
const SHAPE_PACKS = getAddress("0xf21514B090Da7dF4390803497d6ae673801E5cA7");
const MANAGER_FACTORY = getAddress("0x4D86BAaE41b882AAE957D10452f494e95C8DE205");
const BALANCER_FACTORIES = [
  "0x91C31Ad620555DE24e62290906aD1aA14C4CE281", "0x6F018fF718Ab5A4287F937e4e4729Aa65610f53b",
  "0x96fd7B2e83E04Ea2e78be415e0BC82A1332e7671", "0x526FbD402624B50861f54c081B592cdCeE322929",
].map((a) => getAddress(a));
/** Restock contracts that predate the balancer factories; each mints prize Shapes to itself. */
const EARLIER_POOLS = new Set([
  "0x808d3c32a9e51633cfb98b21a101501d8d50bf20", // ape-ball, FWA pool 0xAACB…78F7
  "0x576cfa2218b2c71ea6fadcc63902f9a86a9ad249", // FWA pool 0xCDC1…636b
]);
const BALLS = "0xba48517cb5fa86430582898fd07b7e9d80cd1815";

/** Blocks per getLogs request. Mints are sparse, so most ranges are small responses. */
const LOG_SPAN = 100_000n;
/** getLogs requests in flight at once. A free gateway refuses a burst ("Request exceeds defined limit"). */
const LOG_CONCURRENCY = 3;

/** Run `jobs` with at most `limit` in flight, keeping their order. */
async function pooled<T>(jobs: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const out = new Array<T>(jobs.length);
  let next = 0;
  await Promise.all(Array.from({length: Math.min(limit, jobs.length)}, async () => {
    while (next < jobs.length) {
      const i = next++;
      out[i] = await jobs[i]!();
    }
  }));
  return out;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One range's logs. A refused request is retried after a pause, then split in halves down to 1,000 blocks, so a
 *  throttled moment or a response-size limit narrows the request instead of failing the chart. */
async function rangeLogs<T>(read: (from: bigint, to: bigint) => Promise<T[]>, from: bigint, to: bigint, attempt = 0): Promise<T[]> {
  try {
    return await read(from, to);
  } catch (error) {
    if (attempt < 2) {
      await pause(800 * 2 ** attempt);
      return rangeLogs(read, from, to, attempt + 1);
    }
    if (to - from < 1_000n) throw error;
    const mid = from + (to - from) / 2n;
    return [...await rangeLogs(read, from, mid), ...await rangeLogs(read, mid + 1n, to)];
  }
}
const DAY = 86_400;
/** The day view shows this many days; week and month views show the whole history. */
export const DAY_WINDOW = 90;

/** Every paid mint and mint fee from `fromBlock` through `toBlock`, each with its time (unix seconds)
 *  and source. Token 0 is the genesis Shape the constructor mints, not a sale, so it is left out. */
export async function readMintHistory(shapes: Address, fromBlock: bigint, toBlock: bigint): Promise<MintHistory> {
  const ranges: [bigint, bigint][] = [];
  for (let from = fromBlock; from <= toBlock; from += LOG_SPAN) {
    ranges.push([from, from + LOG_SPAN - 1n < toBlock ? from + LOG_SPAN - 1n : toBlock]);
  }
  // Every range of every event shares one small request pool.
  type Read<T> = (from: bigint, to: bigint) => Promise<T[]>;
  const jobs: (() => Promise<unknown[]>)[] = [];
  const each = <T>(read: Read<T>): Promise<T[]> => {
    const parts = ranges.map(([from, to]) => new Promise<T[]>((resolve, reject) => {
      jobs.push(() => rangeLogs(read, from, to).then((logs) => (resolve(logs), logs), (error) => { reject(error); throw error; }));
    }));
    return Promise.all(parts).then((xs) => xs.flat());
  };
  const reads = [
    each((from, to) => adminClient.getLogs({address: shapes, event: SHAPE_MINTED, fromBlock: from, toBlock: to})),
    each((from, to) => adminClient.getLogs({address: shapes, event: MINT_FEE_ACCRUED, fromBlock: from, toBlock: to})),
    each((from, to) => adminClient.getLogs({address: SHAPE_PACKS, event: PACK_CREATED, fromBlock: from, toBlock: to})),
    each((from, to) => adminClient.getLogs({address: BALANCER_FACTORIES, event: BALANCER_CREATED, fromBlock: from, toBlock: to})),
  ] as const;
  const run = pooled(jobs, LOG_CONCURRENCY);
  run.catch(() => undefined); // each read above carries its own rejection
  const [minted, accrued, packs, balancerLogs, managers] = await Promise.all([
    ...reads,
    adminClient.readContract({address: MANAGER_FACTORY, abi: managerFactoryAbi, functionName: "managerCount", blockNumber: toBlock})
      .then((n) => Promise.all(Array.from({length: Number(n)}, (_, i) =>
        adminClient.readContract({address: MANAGER_FACTORY, abi: managerFactoryAbi, functionName: "managerAt", args: [BigInt(i)], blockNumber: toBlock})))),
  ]);
  const managerSet = new Set(managers.map((a) => a.toLowerCase()));
  const balancerSet = new Set(balancerLogs.map((log) => log.args.balancer!.toLowerCase()));
  const packCreator = new Map<bigint, string>();
  for (const log of packs) for (const id of log.args.shapeIds ?? []) packCreator.set(id, log.args.creator!.toLowerCase());
  const sourceOf = (tokenId: bigint, to: string): MintSource => {
    const creator = packCreator.get(tokenId);
    if (creator && managerSet.has(creator)) return "manager";
    if (balancerSet.has(to) || (creator && balancerSet.has(creator))) return "balancer";
    if (EARLIER_POOLS.has(to)) return "earlierPool";
    if (to === BALLS) return "balls";
    if (to === SHAPE_PACKS.toLowerCase()) return "pack";
    return "direct";
  };

  const mintLogs = minted.filter((log) => log.args.tokenId !== 0n);
  // Most RPCs return each log's block timestamp; read a block only where one is missing.
  const known = new Map<bigint, number>();
  for (const log of [...mintLogs, ...accrued]) {
    const ts = (log as {blockTimestamp?: bigint | null}).blockTimestamp;
    if (ts != null) known.set(log.blockNumber, Number(ts));
  }
  const missing = [...new Set([...mintLogs, ...accrued].map((log) => log.blockNumber))].filter((n) => !known.has(n));
  await pooled(missing.map((blockNumber) => async () => {
    known.set(blockNumber, Number((await adminClient.getBlock({blockNumber})).timestamp));
  }), LOG_CONCURRENCY);

  const mints = mintLogs.map((log) => ({
    time: known.get(log.blockNumber)!, source: sourceOf(log.args.tokenId!, log.args.to!.toLowerCase()),
    tx: log.transactionHash, logIndex: log.logIndex,
  }));
  // A mint call emits its fee just before its ShapeMinted events, so a fee belongs to the next mint in its transaction.
  const fees = accrued.map((log) => {
    const next = mints.filter((m) => m.tx === log.transactionHash && m.logIndex > log.logIndex)
      .sort((a, b) => a.logIndex - b.logIndex)[0];
    return {time: known.get(log.blockNumber)!, amountWei: log.args.amountWei!, source: next?.source ?? "direct"};
  });
  return {mints: mints.map(({time, source}) => ({time, source})), fees};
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
  const all = [...mints.map((mint) => mint.time), ...fees.map((fee) => fee.time)];
  if (all.length === 0) return [];
  const byStart = new Map<number, MintBucket>();
  const at = (t: number) => {
    const start = periodStart(t, unit);
    let bucket = byStart.get(start);
    if (!bucket) byStart.set(start, bucket = {start, count: 0, remint: 0, feesWei: 0n});
    return bucket;
  };
  for (const mint of mints) {
    const bucket = at(mint.time);
    bucket.count += 1;
    if (isRemint(mint.source)) bucket.remint += 1;
  }
  for (const fee of fees) at(fee.time).feesWei += fee.amountWei;
  let start = periodStart(Math.min(...all), unit);
  const end = periodStart(Math.max(now, ...all), unit);
  if (unit === "day") start = Math.max(start, end - (DAY_WINDOW - 1) * DAY);
  const buckets: MintBucket[] = [];
  for (let s = start; s <= end; s = nextPeriod(s, unit)) buckets.push(byStart.get(s) ?? {start: s, count: 0, remint: 0, feesWei: 0n});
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

/** Mints and fees per source from `since` (unix seconds) on, in SOURCES order. */
export function bySource({mints, fees}: MintHistory, since: number) {
  return SOURCES.map(({source, label, remint, note}) => ({
    source, label, remint, note,
    count: mints.filter((m) => m.source === source && m.time >= since).length,
    feesWei: fees.filter((f) => f.source === source && f.time >= since).reduce((sum, f) => sum + f.amountWei, 0n),
  }));
}

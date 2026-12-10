import {getAddress, parseAbiItem, type Address} from "viem";
import {indexerQuery} from "@shared/site/indexerClient";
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
/** Fee changes. Each Shape minted pays the fee in force (Shapes: fees = mintFee * quantity). */
const MINT_FEE_UPDATED = parseAbiItem("event MintFeeUpdated(uint256 previousFee, uint256 newFee)");
const BALANCER_CREATED = parseAbiItem("event BalancerCreated(address indexed creator, address indexed balancer, address indexed pool, bytes32 salt)");
const managerFactoryAbi = [
  {type: "function", name: "managerCount", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "managerAt", stateMutability: "view", inputs: [{type: "uint256"}], outputs: [{type: "address"}]},
] as const;
const mintFeeAbi = [{type: "function", name: "mintFee", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]}] as const;

/** Mainnet contracts that mint Shapes for pools. ShapePacks mints a pack's Shapes into itself and
 *  names the caller as the pack's creator, which is how a manager's build is told from a purchase. */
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

const DAY = 86_400;
/** The day view shows this many days; week and month views show the whole history. */
export const DAY_WINDOW = 90;

/** The site's indexer proxy (Ponder GraphQL). Mints come from it, not from chain logs. */
const INDEXER = "/api/indexer";
type Page<T> = {items: T[]; pageInfo: {hasNextPage: boolean; endCursor: string | null}};
async function indexerPages<T>(field: string, where: string, fields: string, orderBy: string, limit: number): Promise<T[]> {
  const out: T[] = [];
  let after: string | null = null;
  for (;;) {
    const envelope: {data?: Record<string, Page<T>>} = await indexerQuery<Record<string, Page<T>>>(INDEXER, fetch,
      `query Admin($after: String) { ${field}(where: ${where}, orderBy: "${orderBy}", orderDirection: "asc", limit: ${limit}, after: $after) { items { ${fields} } pageInfo { hasNextPage endCursor } } }`,
      {after}, 20_000, true);
    const page: Page<T> | undefined = envelope.data?.[field];
    if (!page) throw new Error("The indexer returned no " + field);
    out.push(...page.items);
    if (!page.pageInfo.hasNextPage) return out;
    after = page.pageInfo.endCursor;
  }
}

/** One range's logs. A refused request is retried after a pause, then split in halves, so a throttled
 *  gateway or a range limit narrows the request instead of failing the chart. */
async function rangeLogs<T>(read: (from: bigint, to: bigint) => Promise<T[]>, from: bigint, to: bigint, attempt = 0): Promise<T[]> {
  try {
    return await read(from, to);
  } catch (error) {
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 800 * 2 ** attempt));
      return rangeLogs(read, from, to, attempt + 1);
    }
    if (to - from < 1_000n) throw error;
    const mid = from + (to - from) / 2n;
    return [...await rangeLogs(read, from, mid), ...await rangeLogs(read, mid + 1n, to)];
  }
}

type IndexedToken = {id: string; mintTxHash: string; mintedAt: string; mintedAtBlock: string};
type IndexedActivity = {kind: string; txHash: string; actor: string; tokenIds: string[]};

/** Every paid mint from `fromBlock` through `toBlock`, each with its time (unix seconds), source and the
 *  fee it paid. Mints come from the indexer: a "mint" activity lists Shapes minted to a wallet, and
 *  "packCreated"/"packExtended" list a pack's Shapes, of which those minted in that same transaction are
 *  new. Token 0 is the genesis Shape the constructor mints, not a sale, so it is left out. The chain is
 *  read only for what the indexer does not hold: the manager list, balancer addresses and fee changes. */
export async function readMintHistory(shapes: Address, fromBlock: bigint, toBlock: bigint): Promise<MintHistory> {
  const [tokens, activities, managers, balancerLogs, feeLogs, currentFee] = await Promise.all([
    indexerPages<IndexedToken>("tokens", "{}", "id mintTxHash mintedAt mintedAtBlock", "id", 500),
    indexerPages<IndexedActivity>("activitys", '{kind_in: ["mint", "packCreated", "packExtended"]}', "kind txHash actor tokenIds", "orderKey", 250),
    adminClient.readContract({address: MANAGER_FACTORY, abi: managerFactoryAbi, functionName: "managerCount", blockNumber: toBlock})
      .then((n) => Promise.all(Array.from({length: Number(n)}, (_, i) =>
        adminClient.readContract({address: MANAGER_FACTORY, abi: managerFactoryAbi, functionName: "managerAt", args: [BigInt(i)], blockNumber: toBlock})))),
    rangeLogs((from, to) => adminClient.getLogs({address: BALANCER_FACTORIES, event: BALANCER_CREATED, fromBlock: from, toBlock: to}), fromBlock, toBlock),
    rangeLogs((from, to) => adminClient.getLogs({address: shapes, event: MINT_FEE_UPDATED, fromBlock: from, toBlock: to}), fromBlock, toBlock),
    adminClient.readContract({address: shapes, abi: mintFeeAbi, functionName: "mintFee", blockNumber: toBlock}),
  ]);
  const managerSet = new Set(managers.map((a) => a.toLowerCase()));
  const balancerSet = new Set(balancerLogs.map((log) => log.args.balancer!.toLowerCase()));
  // The indexer's mint row names only a transaction's first recipient, and one restock can mint to both the
  // ape-ball pool and Balls. Mints to the known pool contracts are read by recipient (an indexed topic), so each
  // of those Shapes gets its own recipient: one small filtered query.
  const pools = [...EARLIER_POOLS, BALLS, ...balancerSet].map((a) => getAddress(a));
  const poolMints = await rangeLogs((from, to) => adminClient.getLogs({address: shapes, event: SHAPE_MINTED, args: {to: pools}, fromBlock: from, toBlock: to}), fromBlock, toBlock);
  const recipient = new Map(poolMints.map((log) => [String(log.args.tokenId), log.args.to!.toLowerCase()]));
  const byId = new Map(tokens.map((t) => [t.id, t]));

  // The fee in force at a block: the last change at or before it, else the fee before the first change.
  const changes = feeLogs.map((log) => ({block: log.blockNumber, previous: log.args.previousFee!, fee: log.args.newFee!}))
    .sort((a, b) => (a.block < b.block ? -1 : 1));
  const feeAt = (block: bigint) => {
    let fee = changes[0]?.previous ?? currentFee;
    for (const c of changes) if (c.block <= block) fee = c.fee;
    return fee;
  };

  const sourceOf = (kind: string, actor: string): MintSource => {
    if (kind !== "mint") return managerSet.has(actor) ? "manager" : balancerSet.has(actor) ? "balancer" : "pack";
    if (balancerSet.has(actor)) return "balancer";
    if (EARLIER_POOLS.has(actor)) return "earlierPool";
    if (actor === BALLS) return "balls";
    return "direct";
  };

  const mints: Mint[] = [];
  const fees: MintFee[] = [];
  const seen = new Set<string>();
  for (const a of activities) {
    const actor = a.actor.toLowerCase();
    for (const id of a.tokenIds) {
      const token = byId.get(id);
      // A pack's Shapes are new only when they were minted in the transaction that packed them.
      if (id === "0" || seen.has(id) || !token || (a.kind !== "mint" && token.mintTxHash !== a.txHash)) continue;
      const block = BigInt(token.mintedAtBlock);
      if (block < fromBlock || block > toBlock) continue;
      seen.add(id);
      const time = Number(token.mintedAt);
      const source = sourceOf(a.kind, a.kind === "mint" ? recipient.get(id) ?? (EARLIER_POOLS.has(actor) || actor === BALLS || balancerSet.has(actor) ? "" : actor) : actor);
      mints.push({time, source});
      fees.push({time, amountWei: feeAt(block), source});
    }
  }
  return {mints, fees};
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

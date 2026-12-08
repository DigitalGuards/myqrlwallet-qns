import { keccak_256 } from "@noble/hashes/sha3";
import {
  bytes32Word,
  call,
  canonicalAddress,
  decodeAddress,
  decodeString,
  eventTopic,
  isRecord,
  quantity,
  toQuantity,
  ZERO_ADDRESS,
} from "./abi.js";
import { assertNetwork, requireContract } from "./config.js";
import { isHexBytes } from "./guards.js";
import { scanLogs } from "./logs.js";
import { namehash, nodeToHex } from "./namehash.js";
import { normalize, QnsNameError } from "./normalize.js";
import {
  readNameRecords,
  registrationName,
  type NameRecords,
  type RegistrationContext,
} from "./registration.js";
import { lookupAddress, type RpcProvider } from "./resolver.js";

interface OwnedNameIdentity {
  node: string;
  labelHash: string;
  /** Null when no verified spelling is available from records or hints. */
  name: string | null;
}

/** Failed candidate reads remain visible and retryable; actions require verified records. */
export type OwnedName = OwnedNameIdentity &
  (
    | { records: NameRecords; primary: boolean; error?: never }
    | { records: null; primary: null; error: string }
  );

function logPosition(item: Record<string, unknown>): { block: bigint; index: bigint } {
  try {
    return { block: quantity(item.blockNumber), index: quantity(item.logIndex) };
  } catch {
    throw new Error("Invalid ownership log position");
  }
}

function decodeOwner(data: unknown): string {
  try {
    return decodeAddress(data);
  } catch {
    throw new Error("Invalid ownership log data");
  }
}

function subnode(parent: string, label: string): string {
  const hex = parent.slice(2) + label.slice(2);
  const bytes = new Uint8Array(64);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return nodeToHex(keccak_256(bytes));
}

/** Owner checks per listing. Candidates past the limit are reported through onUnchecked. */
export const OWNED_NAME_CHECKS = 500;

/**
 * Hints with no ownership log, or whose last log is a release, that are checked before the log
 * matches. Such a hint can be owned only while a log endpoint catches up with a just-confirmed
 * claim, so a few of the newest are enough. The remaining ones come after the log matches and
 * can go unchecked when the account's own names reach the limit.
 */
export const LOGLESS_HINT_CHECKS = 25;

/**
 * Blocks re-read on every call when the node reports no finalized block. Chain finality takes
 * two epochs; the public test network finalizes about 22 blocks behind the head at 60 second
 * slots, so a tail of 128 blocks stays well inside the window where a reorganisation can occur.
 */
export const LOG_TAIL_BLOCKS = 128n;

/** A cache last filled by a full scan this long ago is read in full again. */
export const LOG_CACHE_MAX_AGE_MS = 10 * 60 * 1000;

interface CachedScan {
  key: string;
  /** When a full scan last filled this cache (milliseconds since the epoch). */
  fullAt: number;
  /** Last block whose logs are held; every later block is read again. */
  scanned: bigint;
  logs: unknown[][];
}

/**
 * In-memory ownership logs for one network, registry, resolver, deployment block and filter
 * set. The caller creates it and passes it to every listOwnedNames call for that setup. It is
 * filled only by a complete scan, and a call whose setup differs reads everything itself.
 *
 * Logs only propose candidates. Ownership is always read on chain with owner() at the snapshot
 * block, so a wrong log answer can hide a name until the next full scan and can never show a
 * wrong owner. A full scan runs again once LOG_CACHE_MAX_AGE_MS has passed since the last one,
 * and after clear().
 */
export class OwnedLogCache {
  private held: CachedScan | null = null;
  /**
   * Called after the held scan changes, with the text that restore() takes (null when the
   * cache is empty). A page keeps it in storage so a reload does not scan every block again.
   */
  onChange: ((saved: string | null) => void) | undefined;
  /** @internal */
  get state(): CachedScan | null {
    return this.held;
  }
  set state(value: CachedScan | null) {
    this.held = value;
    this.onChange?.(this.serialize());
  }
  /** Drops every held log, so the next call reads all blocks. */
  clear(): void {
    this.state = null;
  }
  /** The held scan as text, or null when nothing is held. */
  serialize(): string | null {
    const held = this.held;
    if (!held) return null;
    return JSON.stringify({
      key: held.key,
      fullAt: held.fullAt,
      scanned: held.scanned.toString(),
      logs: held.logs,
    });
  }
  /**
   * Takes text from serialize(). Anything that is not a well-formed scan is dropped, so a
   * damaged copy costs one full scan. The key check in listOwnedNames still decides whether a
   * restored scan fits the setup. Returns whether a scan was taken.
   */
  restore(text: string | null): boolean {
    if (text === null) return false;
    try {
      const value: unknown = JSON.parse(text);
      if (
        !isRecord(value) ||
        typeof value.key !== "string" ||
        typeof value.fullAt !== "number" ||
        !Number.isFinite(value.fullAt) ||
        // A scan dated later than now (a clock set back) would count as fresh for too long.
        value.fullAt > Date.now() ||
        typeof value.scanned !== "string" ||
        !/^\d+$/.test(value.scanned) ||
        !Array.isArray(value.logs) ||
        value.logs.length !== 3
      )
        return false;
      const lists: unknown[][] = [];
      const saved: unknown[] = value.logs;
      for (const list of saved) {
        if (!Array.isArray(list)) return false;
        const items: unknown[] = list;
        // Every item needs a readable block number, as a fresh answer would.
        if (items.some((item) => logBlock(item) === null)) return false;
        lists.push(items);
      }
      this.held = {
        key: value.key,
        fullAt: value.fullAt,
        scanned: BigInt(value.scanned),
        logs: lists,
      };
      return true;
    } catch {
      return false;
    }
  }
}

function logBlock(item: unknown): bigint | null {
  try {
    return isRecord(item) ? quantity(item.blockNumber) : null;
  } catch {
    return null;
  }
}

/** The newest block whose logs can no longer change: finalized, else a fixed tail behind head. */
async function stableBlock(provider: RpcProvider, head: bigint): Promise<bigint> {
  let boundary = head > LOG_TAIL_BLOCKS ? head - LOG_TAIL_BLOCKS : 0n;
  try {
    const block = await provider.request({
      method: "qrl_getBlockByNumber",
      params: ["finalized", false],
    });
    if (isRecord(block)) {
      const finalized = quantity(block.number);
      if (finalized <= head) boundary = finalized;
    }
  } catch {
    // A node without the finalized tag keeps the fixed tail.
  }
  return boundary;
}

export interface OwnedNameOptions {
  /**
   * Logs from earlier calls. The first call with a cache reads every block; later calls read
   * the blocks after the last stable one, plus the unstable tail again.
   */
  cache?: OwnedLogCache;
  /** Most candidates verified with an owner() call; see the candidate order in listOwnedNames. */
  limit?: number;
  /** Called with the number of names from the account's ownership logs left unchecked at the limit. */
  onUnchecked?: (count: number) => void;
}

/**
 * Enumerate .qrl nodes from NewOwner logs and verify current ownership, including transfers.
 * Only nodes whose NewOwner or Transfer log data names the account are verified: the last
 * ownership change of a node the account owns is one of those logs, so for a complete log
 * history the result equals verifying every .qrl node, at one owner() call per match.
 */
export async function listOwnedNames(
  account: string,
  context: RegistrationContext,
  knownNames: readonly string[] = [],
  signal?: AbortSignal,
  options: OwnedNameOptions = {},
): Promise<OwnedName[]> {
  const owner = canonicalAddress(account);
  const { config, provider } = context;
  const registry = requireContract(config, "QNSRegistry");
  const limit = options.limit ?? OWNED_NAME_CHECKS;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid owned-name limit");
  await assertNetwork(provider, config);
  const head = quantity(await provider.request({ method: "qrl_blockNumber" }));
  const snapshot: RpcProvider = {
    request: (args) =>
      provider.request(
        args.method === "qrl_call"
          ? { ...args, params: [args.params?.[0], toQuantity(head)] }
          : args,
      ),
  };
  /** Spellings for display: hints and published NameChanged records. */
  const names = new Map<string, string>();
  /** Saved and primary-name hints, which are verified even without a matching log. */
  const hints = new Map<string, string>();
  // Verify the primary's forward record within its candidate so a per-name failure stays local.
  const reverseName = await lookupAddress(owner, { registry, provider: snapshot });
  let primary: string | null = null;
  if (reverseName !== null) {
    try {
      primary = normalize(reverseName);
    } catch (error) {
      if (!(error instanceof QnsNameError)) throw error;
    }
  }
  for (const input of primary
    ? [primary, ...[...knownNames].reverse()]
    : [...knownNames].reverse()) {
    try {
      const parsed = registrationName(input);
      names.set(parsed.node, parsed.name);
      hints.set(parsed.node, parsed.labelHash);
    } catch {
      // Stored hints are untrusted. Only valid normalized preimages are used.
    }
  }
  const parent = nodeToHex(namehash("qrl"));
  // Topic 0 is the whole 64-byte Keccak-512 hash of the event signature; an indexed bytes32
  // is written into its word as it is, followed by 32 zero bytes.
  const ownerTopic = eventTopic("NewOwner(bytes32,bytes32,address)");
  const transferTopic = eventTopic("Transfer(bytes32,address)");
  const parentTopic = `0x${bytes32Word(parent)}`;
  const nameTopic = eventTopic("NameChanged(bytes32,string)");
  const resolver = requireContract(config, "QRLPublicResolver");
  const deploymentBlock = config.deploymentBlock ?? 1;
  if (!Number.isSafeInteger(deploymentBlock) || deploymentBlock <= 0)
    throw new Error("Deployment block must be a positive integer");
  const filters = [
    { address: registry, topics: [ownerTopic, parentTopic] },
    { address: resolver, topics: [nameTopic] },
    { address: registry, topics: [transferTopic] },
  ];
  const cache = options.cache;
  const key = JSON.stringify([
    config.network,
    config.chainId,
    config.genesisHash ?? null,
    deploymentBlock,
    filters,
  ]);
  const held = cache?.state;
  const reusable =
    held?.key === key && Date.now() - held.fullAt <= LOG_CACHE_MAX_AGE_MS ? held : null;
  const first = BigInt(deploymentBlock);
  // Read before the scan: only blocks final when the scan started can be kept.
  const stable = cache ? await stableBlock(provider, head) : 0n;
  signal?.throwIfAborted();
  const fresh = await scanLogs(
    provider,
    filters,
    reusable ? reusable.scanned + 1n : first,
    head,
    signal,
  );
  signal?.throwIfAborted();
  const combined = fresh.map((logs, index) => [...(reusable?.logs[index] ?? []), ...logs]);
  // If a lagging RPC serves a head behind the cached boundary, exclude cached logs past head
  // from this snapshot while keeping them in the cache for later calls.
  const clamped =
    reusable && reusable.scanned > head
      ? combined.map((logs) =>
          logs.filter((item) => {
            const block = logBlock(item);
            return block === null || block <= head;
          }),
        )
      : combined;
  const [ownership = [], spellings = [], transfers = []] = clamped;
  /** Every .qrl node seen, with its label hash. */
  const labels = new Map<string, string>();
  /** Ownership changes from NewOwner under .qrl and from Transfer, with chain positions. */
  const changes: { node: string; owner: string; block: bigint; index: bigint }[] = [];
  for (const raw of ownership) {
    const item: unknown = raw;
    if (
      !isRecord(item) ||
      !Array.isArray(item.topics) ||
      item.topics.length !== 3 ||
      canonicalAddress(item.address) !== registry
    )
      throw new Error("Invalid ownership log");
    if (item.removed === true) continue;
    const topics: unknown[] = item.topics;
    const [signature, node, label] = topics;
    if (
      typeof signature !== "string" ||
      signature.toLowerCase() !== ownerTopic ||
      typeof node !== "string" ||
      node.toLowerCase() !== parentTopic ||
      !isHexBytes(label) ||
      label.length !== 130 ||
      label.slice(66) !== "0".repeat(64)
    )
      throw new Error("Invalid native ownership topics");
    const labelHash = label.slice(0, 66).toLowerCase();
    const child = subnode(parent, labelHash);
    labels.set(child, labelHash);
    changes.push({ node: child, owner: decodeOwner(item.data), ...logPosition(item) });
  }
  for (const raw of transfers) {
    const item: unknown = raw;
    if (
      !isRecord(item) ||
      !Array.isArray(item.topics) ||
      item.topics.length !== 2 ||
      canonicalAddress(item.address) !== registry
    )
      throw new Error("Invalid transfer log");
    if (item.removed === true) continue;
    const topics: unknown[] = item.topics;
    const [signature, node] = topics;
    if (
      typeof signature !== "string" ||
      signature.toLowerCase() !== transferTopic ||
      !isHexBytes(node) ||
      node.length !== 130 ||
      node.slice(66) !== "0".repeat(64)
    )
      throw new Error("Invalid native transfer topics");
    changes.push({
      node: node.slice(0, 66).toLowerCase(),
      owner: decodeOwner(item.data),
      ...logPosition(item),
    });
  }
  // The cache takes the logs only after every ownership and transfer log has passed validation
  // and every block number is readable, so one bad answer cannot stay in it.
  let pending: CachedScan | null = null;
  if (cache) {
    const all = combined;
    const blocks = all.map((logs) => logs.map(logBlock));
    if (blocks.every((list) => list.every((block) => block !== null))) {
      const scanned = reusable && reusable.scanned > stable ? reusable.scanned : stable;
      pending = {
        key,
        fullAt: reusable ? reusable.fullAt : Date.now(),
        scanned: scanned < first ? first - 1n : scanned,
        logs: all.map((logs, index) =>
          logs.filter((_, at) => (blocks[index]?.[at] ?? scanned + 1n) <= scanned),
        ),
      };
    }
  }
  // The last ownership change of each node, in chain order (block, then log index).
  changes.sort((a, b) =>
    a.block !== b.block
      ? a.block < b.block
        ? -1
        : 1
      : a.index < b.index
        ? -1
        : a.index > b.index
          ? 1
          : 0,
  );
  const last = new Map<string, { owner: string; at: number }>();
  changes.forEach(({ node, owner: holder }, at) => last.set(node, { owner: holder, at }));
  for (const raw of spellings) {
    const item: unknown = raw;
    if (!isRecord(item) || item.removed === true || !Array.isArray(item.topics)) continue;
    const topics: unknown[] = item.topics;
    const node: unknown = topics[1];
    if (
      typeof topics[0] !== "string" ||
      topics[0].toLowerCase() !== nameTopic ||
      !isHexBytes(node) ||
      node.length !== 130 ||
      node.slice(66) !== "0".repeat(64)
    )
      continue;
    try {
      const parsed = registrationName(decodeString(item.data));
      if (
        canonicalAddress(item.address) === resolver &&
        parsed.node === node.slice(0, 66).toLowerCase()
      )
        names.set(parsed.node, parsed.name);
    } catch {
      // Name records are public input. Only normalized hash-matching spellings are hints.
    }
  }
  // Candidate order. A name whose last ownership log names another account is not checked.
  //   1. Hints (primary name first, then saved names newest first) whose last ownership log
  //      names the account.
  //   2. A few of the newest hints with no such log: they cover a just-confirmed name while a
  //      log endpoint catches up. Saved names are every spelling the user searched, so the
  //      rest of them must not use up the bound before the log matches.
  //   3. The names whose last ownership log names the account, newest first.
  //   4. The remaining hints.
  // Published spellings only label results.
  const unowned = (holder: string) => holder === ZERO_ADDRESS || holder === registry;
  const candidates = new Map<string, string>();
  const later: [string, string][] = [];
  let logless = 0;
  for (const [node, labelHash] of hints) {
    const change = last.get(node);
    if (change?.owner === owner) candidates.set(node, labelHash);
    else if (change && !unowned(change.owner)) continue;
    else {
      if (logless < LOGLESS_HINT_CHECKS) logless++;
      later.push([node, labelHash]);
    }
  }
  for (const [node, labelHash] of later.slice(0, logless)) candidates.set(node, labelHash);
  const matched = [...last]
    .filter(([node, change]) => change.owner === owner && labels.has(node))
    .sort(([, a], [, b]) => b.at - a.at);
  for (const [node] of matched) {
    const labelHash = labels.get(node);
    if (labelHash !== undefined && !candidates.has(node)) candidates.set(node, labelHash);
  }
  for (const [node, labelHash] of later.slice(logless)) candidates.set(node, labelHash);
  const checked = [...candidates].slice(0, limit);
  // Reported: the unchecked names whose last ownership log names the account. Unchecked hints
  // without such a log are searched spellings and are left out of the count.
  const unchecked = [...candidates.keys()]
    .slice(limit)
    .filter((node) => last.get(node)?.owner === owner).length;
  if (unchecked > 0) options.onUnchecked?.(unchecked);
  const result: OwnedName[] = [];
  for (const [node, labelHash] of checked) {
    signal?.throwIfAborted();
    let reading = "verify ownership";
    try {
      if (
        decodeAddress(
          await call(provider, registry, "owner(bytes32)", bytes32Word(node), toQuantity(head)),
        ) !== owner
      )
        continue;
      reading = "read name records";
      const records = await readNameRecords(node, context, toQuantity(head));
      if (records.spelling) {
        try {
          const parsed = registrationName(records.spelling);
          if (parsed.node === node) names.set(node, parsed.name);
        } catch {
          // A resolver's spelling is only a hint until its hash matches the owned node.
        }
      }
      const name = names.get(node) ?? null;
      result.push({
        node,
        labelHash,
        name,
        records,
        primary: name !== null && name === primary && records.address === owner,
      });
    } catch (error) {
      signal?.throwIfAborted();
      result.push({
        node,
        labelHash,
        name: names.get(node) ?? null,
        records: null,
        primary: null,
        error: `Could not ${reading}: ${error instanceof Error ? error.message : "Request failed. Please try again."}`,
      });
    }
  }
  signal?.throwIfAborted();
  await assertNetwork(provider, config);
  // Written last, and never over a higher boundary that a call sharing the cache stored first.
  const current = cache?.state;
  if (
    cache &&
    pending &&
    !signal?.aborted &&
    !(current?.key === key && current.scanned > pending.scanned)
  )
    cache.state = pending;
  return result.sort((a, b) => (a.name ?? a.node).localeCompare(b.name ?? b.node));
}

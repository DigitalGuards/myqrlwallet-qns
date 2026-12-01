import { parseNetworkConfig, type NetworkConfig, type RpcProvider } from "@qns/sdk";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * True for an error that is the wallet's own answer. The connect library parses every wallet
 * error with a numeric JSON-RPC code. The errors the library or the relay raise (timeout, lost
 * connection, ended session, lost answer, refused join) carry no code or a text code.
 */
export function isWalletAnswer(error: unknown): boolean {
  return isRecord(error) && typeof error.code === "number" && Number.isSafeInteger(error.code);
}

/** The wallet's own words for its refusal; a decline keeps the page's standard sentence. */
export function walletMessage(error: unknown): string {
  if (isRecord(error) && error.code !== 4001 && typeof error.message === "string" && error.message)
    return error.message;
  return errorMessage(error);
}

export function errorMessage(error: unknown): string {
  if (isRecord(error) && error.code === 4001)
    return "Request declined in your wallet. You can continue when ready.";
  return error instanceof Error ? error.message : "The request failed. Please try again.";
}

/** Retries after HTTP 429, each waiting as the answer says, capped per wait and in total. */
export const RATE_LIMIT_RETRIES = 3;
export const RATE_LIMIT_MAX_WAIT_MS = 30_000;
/** Time across all attempts of one request: enough to wait out one per-minute window. */
export const RATE_LIMIT_TOTAL_MS = 75_000;
const RATE_LIMIT_BASE_WAIT_MS = 1_000;

function seconds(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  return Number(value.trim()) * 1000;
}

/** Retry-After as seconds or as an HTTP date; unreadable values are ignored. */
function retryAfter(value: string | null): number | null {
  const delta = seconds(value);
  if (delta !== null || value === null) return delta;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at - Date.now();
}

/**
 * Retry-After when present. RateLimit-Reset applies only when the window is used up
 * (RateLimit-Remaining is 0): the concurrency guard refuses without Retry-After while the
 * per-minute counter still has room, and clears within a second. Otherwise a short wait that
 * grows a little with each retry. Every wait is at least the base wait and at most the cap.
 */
function rateLimitWait(response: Response, retry: number): number {
  const exhausted = seconds(response.headers.get("RateLimit-Remaining")) === 0;
  const wait =
    retryAfter(response.headers.get("Retry-After")) ??
    (exhausted ? seconds(response.headers.get("RateLimit-Reset")) : null) ??
    RATE_LIMIT_BASE_WAIT_MS * (retry + 1);
  return Math.min(Math.max(wait, RATE_LIMIT_BASE_WAIT_MS), RATE_LIMIT_MAX_WAIT_MS);
}

/**
 * Most requests the page keeps in flight at once. The RPC proxy refuses a client with more
 * calls open than its limit, and a wallet behind the same connection shares that room.
 */
export const RPC_MAX_IN_FLIGHT = 2;
/** How long the page keeps the answers that never change for a network. */
export const RPC_IMMUTABLE_TTL_MS = 5 * 60_000;

/** How long a read at a fixed block is kept, and how many such reads. */
export const RPC_BLOCK_READ_TTL_MS = 2 * 60_000;
const RPC_BLOCK_READ_LIMIT = 400;

/** The network's own answers, which are never evicted by block reads. */
const NETWORK_KEYS = ["qrl_chainId", "genesis"];

/**
 * Reads whose answer cannot change: the chain id and block 0 of the page's own endpoint, and a
 * contract call or code read at a fixed block number. `block` is that number for the second kind.
 */
function immutableKey(
  method: string,
  params: readonly unknown[],
): { key: string; ttl: number; block: bigint | null } | null {
  if (method === "qrl_chainId") return { key: method, ttl: RPC_IMMUTABLE_TTL_MS, block: null };
  if (method === "qrl_getBlockByNumber" && params[0] === "0x0" && params[1] === false)
    return { key: "genesis", ttl: RPC_IMMUTABLE_TTL_MS, block: null };
  const tag = params[1];
  if (
    (method === "qrl_call" || method === "qrl_getCode") &&
    typeof tag === "string" &&
    /^0x[0-9a-fA-F]+$/.test(tag)
  )
    return {
      key: `${method}:${JSON.stringify(params)}`,
      ttl: RPC_BLOCK_READ_TTL_MS,
      block: BigInt(tag),
    };
  return null;
}

/** An error answer from the node itself (a reverted call, a range refusal). */
class RpcAnswerError extends Error {}

/** The page's node transport. `forgetNetwork` drops everything the transport kept. */
export interface PageProvider extends RpcProvider {
  forgetNetwork(): void;
}

export function httpProvider(url: string): PageProvider {
  let id = 0;
  let active = 0;
  const waiting: (() => void)[] = [];
  const acquire = (): Promise<void> => {
    if (active < RPC_MAX_IN_FLIGHT) {
      active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => waiting.push(resolve));
  };
  // A finished request hands its place to the next waiting one.
  const release = (): void => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };
  const kept = new Map<string, { until: number; answer: Promise<unknown> }>();
  /** The newest finalized block an answer named. Reads at or below it can be kept. */
  let finalized: bigint | null = null;
  const forgetNetwork = (): void => {
    kept.clear();
    finalized = null;
  };
  const run = async (method: string, params: readonly unknown[]): Promise<unknown> => {
    await acquire();
    const place = { holding: true };
    // A request that waits out a refusal gives its place back and takes one for the retry.
    const slot = {
      leave: () => {
        place.holding = false;
        release();
      },
      enter: async () => {
        await acquire();
        place.holding = true;
      },
    };
    try {
      return await send(method, params, slot);
    } catch (error) {
      // A failing endpoint may be another network now: the next check asks again. An error
      // answer from the node is a normal answer.
      if (!(error instanceof RpcAnswerError)) forgetNetwork();
      throw error;
    } finally {
      if (place.holding) release();
    }
  };
  const send = async (
    method: string,
    params: readonly unknown[],
    slot: { leave(): void; enter(): Promise<void> },
  ): Promise<unknown> => {
    const requestId = ++id;
    const post = () =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
        signal: AbortSignal.timeout(20_000),
        credentials: "omit",
      });
    const started = Date.now();
    let response = await post();
    // A fetch that rejects (timeout or abort) throws out of post and is never retried.
    for (let retry = 0; response.status === 429 && retry < RATE_LIMIT_RETRIES; retry++) {
      const wait = rateLimitWait(response, retry);
      // The last answer goes through the usual error handling when the next wait would pass the limit.
      if (Date.now() - started + wait > RATE_LIMIT_TOTAL_MS) break;
      await response.body?.cancel().catch(() => undefined);
      slot.leave();
      await new Promise((resolve) => setTimeout(resolve, wait));
      await slot.enter();
      response = await post();
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new Error(`Network request failed (${response.status})`);
    }
    if (!isRecord(body) || body.jsonrpc !== "2.0" || body.id !== requestId)
      throw new Error("Invalid network response");
    if (body.error !== undefined)
      throw Object.assign(
        new RpcAnswerError(
          isRecord(body.error) && typeof body.error.message === "string"
            ? body.error.message
            : "Network request failed",
        ),
        isRecord(body.error) ? { code: body.error.code, data: body.error.data } : {},
      );
    if (!response.ok) throw new Error(`Network request failed (${response.status})`);
    if (!("result" in body)) throw new Error("Missing network result");
    return body.result;
  };
  /** Room for one more kept answer: expired ones go first, then the oldest block read. */
  const makeRoom = (): void => {
    if (kept.size < RPC_BLOCK_READ_LIMIT) return;
    const now = Date.now();
    for (const [key, entry] of kept) if (entry.until <= now) kept.delete(key);
    if (kept.size < RPC_BLOCK_READ_LIMIT) return;
    for (const key of kept.keys()) {
      if (NETWORK_KEYS.includes(key)) continue;
      kept.delete(key);
      return;
    }
  };
  return {
    forgetNetwork,
    request({ method, params = [], fresh = false }) {
      const rule = immutableKey(method, params);
      let answered: Promise<unknown>;
      if (rule === null) answered = run(method, params);
      else {
        const { key, ttl, block } = rule;
        const held = fresh ? undefined : kept.get(key);
        if (held && held.until > Date.now()) return held.answer;
        const answer = run(method, params);
        // A read at a block the node has not finalized can still be reorganised. It is shared
        // while it is in flight and then forgotten.
        const lasting = block === null || (finalized !== null && block <= finalized);
        if (!kept.has(key)) makeRoom();
        kept.set(key, { until: lasting ? Date.now() + ttl : Infinity, answer });
        const settled = (good: boolean) => {
          if (kept.get(key)?.answer !== answer) return;
          if (!good || !lasting) kept.delete(key);
        };
        answer.then(
          () => {
            settled(true);
          },
          () => {
            settled(false);
          },
        );
        answered = answer;
      }
      if (method === "qrl_getBlockByNumber" && params[0] === "finalized")
        answered.then(
          (block) => {
            const number = isRecord(block) ? block.number : undefined;
            if (typeof number === "string" && /^0x[0-9a-fA-F]+$/.test(number)) {
              const value = BigInt(number);
              if (finalized === null || value > finalized) finalized = value;
            }
          },
          () => undefined,
        );
      return answered;
    },
  };
}

export async function loadConfig(): Promise<NetworkConfig> {
  const response = await fetch(`${import.meta.env.BASE_URL}qns-config.json`, { cache: "no-store" });
  if (!response.ok) throw new Error("QNS configuration is unavailable");
  const value: unknown = await response.json();
  return parseNetworkConfig(value);
}

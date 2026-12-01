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

export function httpProvider(url: string): RpcProvider {
  let id = 0;
  return {
    async request({ method, params = [] }) {
      const requestId = ++id;
      const send = () =>
        fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
          signal: AbortSignal.timeout(20_000),
          credentials: "omit",
        });
      const started = Date.now();
      let response = await send();
      // A fetch that rejects (timeout or abort) throws out of send and is never retried.
      for (let retry = 0; response.status === 429 && retry < RATE_LIMIT_RETRIES; retry++) {
        const wait = rateLimitWait(response, retry);
        // The last answer goes through the usual error handling when the next wait would pass the limit.
        if (Date.now() - started + wait > RATE_LIMIT_TOTAL_MS) break;
        await response.body?.cancel().catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, wait));
        response = await send();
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
          new Error(
            isRecord(body.error) && typeof body.error.message === "string"
              ? body.error.message
              : "Network request failed",
          ),
          isRecord(body.error) ? { code: body.error.code, data: body.error.data } : {},
        );
      if (!response.ok) throw new Error(`Network request failed (${response.status})`);
      if (!("result" in body)) throw new Error("Missing network result");
      return body.result;
    },
  };
}

export async function loadConfig(): Promise<NetworkConfig> {
  const response = await fetch(`${import.meta.env.BASE_URL}qns-config.json`, { cache: "no-store" });
  if (!response.ok) throw new Error("QNS configuration is unavailable");
  const value: unknown = await response.json();
  return parseNetworkConfig(value);
}

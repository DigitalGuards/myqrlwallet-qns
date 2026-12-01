import { afterEach, describe, expect, it, vi } from "vitest";
import { httpProvider, errorMessage, isRecord } from "./rpc";

afterEach(() => vi.unstubAllGlobals());
describe("RPC boundary", () => {
  it("checks response IDs and propagates RPC errors", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, result: "0x1" })));
    vi.stubGlobal("fetch", fetch);
    await expect(
      httpProvider("https://example.test").request({ method: "qrl_chainId" }),
    ).rejects.toThrow("Invalid network response");
    fetch.mockResolvedValue(
      new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "RPC unavailable" } }),
      ),
    );
    await expect(
      httpProvider("https://example.test").request({ method: "qrl_chainId" }),
    ).rejects.toThrow("RPC unavailable");
  });
  it("uses plain rejection copy", () => {
    expect(errorMessage({ code: 4001 })).toContain("Request declined");
  });
});

it("preserves range-limit RPC errors returned with HTTP 400", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32602,
            message: "qrl_getLogs block range exceeds maximum 1000 blocks",
            data: { limit: 1000 },
          },
        }),
        { status: 400 },
      ),
    ),
  );
  await expect(
    httpProvider("https://example.test").request({ method: "qrl_getLogs" }),
  ).rejects.toMatchObject({
    message: "qrl_getLogs block range exceeds maximum 1000 blocks",
    code: -32602,
    data: { limit: 1000 },
  });
});

it("reports an HTTP failure when the endpoint returns a non-JSON error", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Unavailable", { status: 503 })));
  await expect(
    httpProvider("https://example.test").request({ method: "qrl_getLogs" }),
  ).rejects.toThrow("Network request failed (503)");
});

describe("HTTP 429 handling", () => {
  const ok = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }));
  const limited = (headers: Record<string, string>) =>
    new Response("Too many requests", { status: 429, headers });
  afterEach(() => vi.useRealTimers());

  it("waits as Retry-After says, then sends the same request again", async () => {
    vi.useFakeTimers();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(limited({ "Retry-After": "7" }))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal("fetch", fetch);
    const result = httpProvider("https://example.test").request({ method: "qrl_chainId" });
    await vi.advanceTimersByTimeAsync(6_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("0x1");
    expect(fetch).toHaveBeenCalledTimes(2);
    const bodies: unknown[] = fetch.mock.calls.map((call: unknown[]) =>
      isRecord(call[1]) ? call[1].body : undefined,
    );
    expect(bodies[1]).toBe(bodies[0]);
  });

  it("uses RateLimit-Reset only when RateLimit-Remaining is 0", async () => {
    vi.useFakeTimers();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(limited({ "RateLimit-Remaining": "0", "RateLimit-Reset": "3" }))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal("fetch", fetch);
    const result = httpProvider("https://example.test").request({ method: "qrl_chainId" });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("0x1");
  });

  it("waits a short time when the per-minute window still has room", async () => {
    vi.useFakeTimers();
    const guard = { "RateLimit-Remaining": "947", "RateLimit-Reset": "59" };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(limited(guard))
      .mockResolvedValueOnce(limited(guard))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal("fetch", fetch);
    const result = httpProvider("https://example.test").request({ method: "qrl_chainId" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(result).resolves.toBe("0x1");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("prefers Retry-After and caps each wait", async () => {
    vi.useFakeTimers();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(limited({ "Retry-After": "3600", "RateLimit-Remaining": "5" }))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal("fetch", fetch);
    const result = httpProvider("https://example.test").request({ method: "qrl_chainId" });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("0x1");
  });

  it("ends in the existing error when every retry is refused", async () => {
    vi.useFakeTimers();
    const fetch = vi
      .fn()
      .mockImplementation(() => Promise.resolve(limited({ "Retry-After": "1" })));
    vi.stubGlobal("fetch", fetch);
    const result = httpProvider("https://example.test").request({ method: "qrl_chainId" });
    const settled = expect(result).rejects.toThrow("Network request failed (429)");
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("gives every wait a floor of one second", async () => {
    vi.useFakeTimers();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(limited({ "Retry-After": "0" }))
      .mockResolvedValueOnce(limited({ "RateLimit-Remaining": "0", "RateLimit-Reset": "0" }))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal("fetch", fetch);
    const result = httpProvider("https://example.test").request({ method: "qrl_chainId" });
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBe("0x1");
  });

  it("accepts the date form of Retry-After and ignores an unreadable one", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-29T12:00:00Z"));
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(limited({ "Retry-After": "Sun, 29 Nov 2026 12:00:05 GMT" }))
      .mockResolvedValueOnce(limited({ "Retry-After": "soon" }))
      .mockResolvedValueOnce(ok());
    vi.stubGlobal("fetch", fetch);
    const result = httpProvider("https://example.test").request({ method: "qrl_chainId" });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(result).resolves.toBe("0x1");
  });

  it("stops waiting when the next wait would pass the total limit", async () => {
    vi.useFakeTimers();
    const fetch = vi
      .fn()
      .mockImplementation(() => Promise.resolve(limited({ "Retry-After": "30" })));
    vi.stubGlobal("fetch", fetch);
    const result = httpProvider("https://example.test").request({ method: "qrl_chainId" });
    const settled = expect(result).rejects.toThrow("Network request failed (429)");
    await vi.advanceTimersByTimeAsync(120_000);
    await settled;
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("cancels the body of a refused answer before waiting", async () => {
    vi.useFakeTimers();
    const refused = limited({ "Retry-After": "1" });
    const stream = refused.body;
    if (!stream) throw new Error("The refused answer has no body");
    const cancel = vi.spyOn(stream, "cancel");
    const fetch = vi.fn().mockResolvedValueOnce(refused).mockResolvedValueOnce(ok());
    vi.stubGlobal("fetch", fetch);
    const result = httpProvider("https://example.test").request({ method: "qrl_chainId" });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBe("0x1");
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("does not retry a request that was aborted", async () => {
    const fetch = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("aborted"), { name: "AbortError" }));
    vi.stubGlobal("fetch", fetch);
    await expect(
      httpProvider("https://example.test").request({ method: "qrl_chainId" }),
    ).rejects.toThrow("aborted");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

function bodyOf(init: unknown): { id: number; method: string; params: string[] } {
  const body: unknown =
    isRecord(init) && typeof init.body === "string" ? JSON.parse(init.body) : null;
  if (!isRecord(body) || typeof body.id !== "number" || typeof body.method !== "string")
    throw new Error("Unreadable request body");
  return {
    id: body.id,
    method: body.method,
    params: Array.isArray(body.params) ? body.params.map(String) : [],
  };
}

describe("the page's own request budget", () => {
  const ok = (id: number, result: unknown) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id, result }));

  it("keeps at most two requests in flight and answers every request", async () => {
    let open = 0;
    let most = 0;
    const releases: (() => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: unknown) => {
        const { id } = bodyOf(init);
        open++;
        most = Math.max(most, open);
        return new Promise<Response>((resolve) => {
          releases.push(() => {
            open--;
            resolve(ok(id, `0x${id}`));
          });
        });
      }),
    );
    const provider = httpProvider("https://example.test");
    const answers = [1, 2, 3, 4, 5, 6].map((n) =>
      provider.request({ method: "qrl_getTransactionReceipt", params: [`0x${n}`] }),
    );
    for (let round = 0; round < 6; round++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      releases.shift()?.();
    }
    await expect(Promise.all(answers)).resolves.toHaveLength(6);
    expect(most).toBe(2);
  });

  it("keeps its place in the queue while a refused request waits for Retry-After", async () => {
    vi.useFakeTimers();
    try {
      const started: string[] = [];
      const refused = new Set<string>();
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, init: unknown) => {
          const { id, params } = bodyOf(init);
          started.push(`${params[0]}`);
          if ((params[0] === "a" || params[0] === "b") && !refused.has(params[0])) {
            refused.add(params[0]);
            return Promise.resolve(
              new Response("", { status: 429, headers: { "Retry-After": "5" } }),
            );
          }
          return Promise.resolve(ok(id, "0x1"));
        }),
      );
      const provider = httpProvider("https://example.test");
      const all = ["a", "b", "c"].map((n) =>
        provider.request({ method: "qrl_getTransactionReceipt", params: [n] }),
      );
      await vi.advanceTimersByTimeAsync(10);
      // a and b are refused and wait with their places; c waits for a place.
      expect(started).toEqual(["a", "b"]);
      await vi.advanceTimersByTimeAsync(4_900);
      expect(started).toEqual(["a", "b"]);
      await vi.advanceTimersByTimeAsync(100);
      await expect(Promise.all(all)).resolves.toHaveLength(3);
      expect([...started].sort()).toEqual(["a", "a", "b", "b", "c"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks once for the chain id, block 0 and a read at a fixed block", async () => {
    const fetch = vi.fn((_url: string, init: unknown) => {
      const { id } = bodyOf(init);
      return Promise.resolve(ok(id, "0x1"));
    });
    vi.stubGlobal("fetch", fetch);
    const provider = httpProvider("https://example.test");
    await Promise.all([
      provider.request({ method: "qrl_chainId" }),
      provider.request({ method: "qrl_chainId" }),
    ]);
    await provider.request({ method: "qrl_getBlockByNumber", params: ["0x0", false] });
    await provider.request({ method: "qrl_getBlockByNumber", params: ["0x0", false] });
    await provider.request({ method: "qrl_call", params: [{ to: "Q1", data: "0x" }, "0x10"] });
    await provider.request({ method: "qrl_call", params: [{ to: "Q1", data: "0x" }, "0x10"] });
    expect(fetch).toHaveBeenCalledTimes(3);
    // Reads at the head, at another block, and everything else are asked every time.
    await provider.request({ method: "qrl_call", params: [{ to: "Q1", data: "0x" }, "latest"] });
    await provider.request({ method: "qrl_call", params: [{ to: "Q1", data: "0x" }, "latest"] });
    await provider.request({ method: "qrl_call", params: [{ to: "Q1", data: "0x" }, "0x11"] });
    await provider.request({ method: "qrl_blockNumber" });
    await provider.request({ method: "qrl_blockNumber" });
    expect(fetch).toHaveBeenCalledTimes(8);
  });

  it("does not keep a failed answer", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockImplementation((_url: string, init: unknown) => {
        const { id } = bodyOf(init);
        return Promise.resolve(ok(id, "0x1"));
      });
    vi.stubGlobal("fetch", fetch);
    const provider = httpProvider("https://example.test");
    await expect(provider.request({ method: "qrl_chainId" })).rejects.toThrow();
    await expect(provider.request({ method: "qrl_chainId" })).resolves.toBe("0x1");
  });
});

describe("how long the page keeps the network answers", () => {
  const answer = (id: number) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id, result: "0x1" }));
  const fetchOnce = () =>
    vi.fn((_url: string, init: unknown) => Promise.resolve(answer(bodyOf(init).id)));
  afterEach(() => vi.useRealTimers());

  it("asks again after five minutes", async () => {
    vi.useFakeTimers();
    const fetch = fetchOnce();
    vi.stubGlobal("fetch", fetch);
    const provider = httpProvider("https://example.test");
    await provider.request({ method: "qrl_chainId" });
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    await provider.request({ method: "qrl_chainId" });
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(61_000);
    await provider.request({ method: "qrl_chainId" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("drops the chain id and block 0 on a transport error and on forgetNetwork", async () => {
    const fetch = fetchOnce();
    vi.stubGlobal("fetch", fetch);
    const provider = httpProvider("https://example.test");
    await provider.request({ method: "qrl_chainId" });
    await provider.request({ method: "qrl_getBlockByNumber", params: ["0x0", false] });
    fetch.mockRejectedValueOnce(new Error("offline"));
    await expect(provider.request({ method: "qrl_blockNumber" })).rejects.toThrow("offline");
    await provider.request({ method: "qrl_chainId" });
    await provider.request({ method: "qrl_getBlockByNumber", params: ["0x0", false] });
    expect(fetch).toHaveBeenCalledTimes(5);
    provider.forgetNetwork();
    await provider.request({ method: "qrl_chainId" });
    expect(fetch).toHaveBeenCalledTimes(6);
  });
});

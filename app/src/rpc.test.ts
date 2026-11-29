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

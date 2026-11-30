import { describe, expect, it, vi } from "vitest";
import {
  decodeString,
  getResolver,
  lookupAddress,
  MalformedAbiError,
  resolveName,
  verifyReverse,
  type RpcProvider,
} from "./resolver.js";

const REGISTRY = `Q${"1".repeat(128)}`;
const RESOLVER_HEX = "2".repeat(128);
const ACCOUNT = `Q${"a".repeat(128)}`;
const ALICE_NODE = "efe3586aa9a851831a32d38044822af21cc5380e38f05cdc0dd562b4cfada103";

function word(value: number): string {
  return value.toString(16).padStart(128, "0");
}

function encodedString(value: string): string {
  const body = Buffer.from(value, "utf8").toString("hex");
  return `0x${word(64)}${word(Buffer.byteLength(value))}${body.padEnd(Math.max(1, Math.ceil(body.length / 128)) * 128, "0")}`;
}

describe("QNS resolver provider compatibility", () => {
  it("uses qrl_call for resolver reads", async () => {
    const requests: { method: string; params?: unknown[] }[] = [];
    const provider: RpcProvider = {
      request(args) {
        requests.push(args);
        if (args.method.startsWith("eth_")) {
          return Promise.reject(new Error("wallet providers reject Ethereum RPC aliases"));
        }
        if (args.method !== "qrl_call") {
          return Promise.reject(new Error(`unexpected RPC method: ${args.method}`));
        }
        return Promise.resolve(`0x${RESOLVER_HEX}`);
      },
    };

    await expect(getResolver("alice.qrl", { registry: REGISTRY, provider })).resolves.toBe(
      `Q${RESOLVER_HEX}`,
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual({
      method: "qrl_call",
      params: [
        {
          to: REGISTRY,
          data: `0x0178b8bf${ALICE_NODE}${"0".repeat(64)}`,
        },
        "latest",
      ],
    });
  });

  it.each([null, undefined, true, 1, 1n, Symbol("response"), {}, [], ["0x"], new Uint8Array(64)])(
    "rejects non-string qrl_call response %s",
    async (response: unknown) => {
      const provider: RpcProvider = {
        request() {
          return Promise.resolve(response);
        },
      };

      await expect(getResolver("alice.qrl", { registry: REGISTRY, provider })).rejects.toThrow(
        TypeError,
      );
    },
  );

  it("rejects malformed provider values without invoking their string conversion", async () => {
    const toString = vi.fn(() => {
      throw new Error("untrusted string conversion");
    });
    const provider: RpcProvider = {
      request() {
        return Promise.resolve({ toString });
      },
    };

    await expect(getResolver("alice.qrl", { registry: REGISTRY, provider })).rejects.toThrow(
      "unexpected qrl_call result",
    );
    expect(toString).not.toHaveBeenCalled();
  });

  it("rejects non-hex and odd-length qrl_call responses", async () => {
    for (const response of [
      "0xgg",
      "0x0",
      "0x12zz",
      "",
      "12",
      "0X12",
      " 0x12",
      "0x12 ",
      `0x${RESOLVER_HEX}\n`,
      `0x${RESOLVER_HEX}\r\n`,
      `0x${RESOLVER_HEX}\u2028`,
    ]) {
      const provider: RpcProvider = {
        request() {
          return Promise.resolve(response);
        },
      };
      await expect(getResolver("alice.qrl", { registry: REGISTRY, provider })).rejects.toThrow(
        "unexpected qrl_call result",
      );
    }
  });

  it("rejects short and oversized ABI address words", async () => {
    for (const response of [`0x${"1".repeat(126)}`, `0x${"1".repeat(130)}`]) {
      const provider: RpcProvider = {
        request() {
          return Promise.resolve(response);
        },
      };
      await expect(getResolver("alice.qrl", { registry: REGISTRY, provider })).rejects.toThrow(
        "invalid ABI address return length",
      );
    }
  });

  it("resolves a native 64-byte address from 64-byte ABI words", async () => {
    const requests: { method: string; params?: unknown[] }[] = [];
    const provider: RpcProvider = {
      request(args) {
        requests.push(args);
        return Promise.resolve(
          requests.length === 1 ? `0x${RESOLVER_HEX}` : `0x${ACCOUNT.slice(1)}`,
        );
      },
    };

    await expect(resolveName("alice.qrl", { registry: REGISTRY, provider })).resolves.toBe(ACCOUNT);
    expect(requests).toEqual([
      {
        method: "qrl_call",
        params: [{ to: REGISTRY, data: `0x0178b8bf${ALICE_NODE}${"0".repeat(64)}` }, "latest"],
      },
      {
        method: "qrl_call",
        params: [
          { to: `Q${RESOLVER_HEX}`, data: `0x3b3b57de${ALICE_NODE}${"0".repeat(64)}` },
          "latest",
        ],
      },
    ]);
  });

  it.each(["0x", `0x${"0".repeat(128)}`])(
    "preserves unset address response %s",
    async (response) => {
      const provider: RpcProvider = { request: () => Promise.resolve(response) };
      await expect(getResolver("alice.qrl", { registry: REGISTRY, provider })).resolves.toBeNull();
    },
  );

  it("preserves uppercase hex in valid address responses", async () => {
    const response = `0x${"AB".repeat(64)}`;
    const provider: RpcProvider = { request: () => Promise.resolve(response) };
    await expect(getResolver("alice.qrl", { registry: REGISTRY, provider })).resolves.toBe(
      `Q${response.slice(2)}`,
    );
  });

  it.each(["alice.qrl", "ALIce.QRL", "0xAB.qrl"])(
    "returns the normalized verified reverse name for %s",
    async (storedName) => {
      let call = 0;
      const provider: RpcProvider = {
        request() {
          call += 1;
          if (call === 1 || call === 3) return Promise.resolve(`0x${RESOLVER_HEX}`);
          if (call === 2) return Promise.resolve(encodedString(storedName));
          return Promise.resolve(`0x${ACCOUNT.slice(1)}`);
        },
      };
      const config = { registry: REGISTRY, provider };

      await expect(verifyReverse(ACCOUNT, config)).resolves.toBe(storedName.toLowerCase());
    },
  );

  it("rejects legacy-width reverse addresses", async () => {
    const provider: RpcProvider = { request: () => Promise.resolve("0x") };
    await expect(
      lookupAddress(`Q${"a".repeat(40)}`, { registry: REGISTRY, provider }),
    ).rejects.toThrow("expected 64-byte address hex");
  });

  const providerFor = (response: string): RpcProvider => {
    let call = 0;
    return {
      request() {
        call += 1;
        return Promise.resolve(call === 1 ? `0x${RESOLVER_HEX}` : response);
      },
    };
  };
  const validBody = Buffer.from("alice.qrl", "utf8").toString("hex");

  it.each([
    ["invalid UTF-8", `0x${word(64)}${word(2)}fffe${"00".repeat(62)}`],
    ["one-word answer", `0x${word(64)}`],
    ["short answer", "0x1234"],
    ["wrong offset", `0x${word(128)}${word(9)}${validBody.padEnd(128, "0")}`],
    ["extra trailing word", `0x${word(64)}${word(9)}${validBody.padEnd(128, "0")}${word(0)}`],
    ["non-zero padding", `0x${word(64)}${word(9)}${validBody}${"00".repeat(54)}ff`],
  ])("treats a malformed reverse answer (%s) as no primary name", async (_label, response) => {
    await expect(
      lookupAddress(ACCOUNT, { registry: REGISTRY, provider: providerFor(response) }),
    ).resolves.toBeNull();
  });

  it("still rejects a transport error during the reverse name read", async () => {
    let call = 0;
    const provider: RpcProvider = {
      request() {
        call += 1;
        return call === 1
          ? Promise.resolve(`0x${RESOLVER_HEX}`)
          : Promise.reject(new Error("node unreachable"));
      },
    };
    await expect(lookupAddress(ACCOUNT, { registry: REGISTRY, provider })).rejects.toThrow(
      "node unreachable",
    );
  });

  it.each([
    [
      "invalid UTF-8",
      `0x${word(64)}${word(2)}fffe${"00".repeat(62)}`,
      "invalid UTF-8 in ABI string",
    ],
    ["one-word answer", `0x${word(64)}`, "invalid ABI bytes length"],
    ["short answer", "0x1234", "invalid ABI bytes length"],
    [
      "wrong offset",
      `0x${word(128)}${word(9)}${validBody.padEnd(128, "0")}`,
      "invalid ABI bytes offset",
    ],
    [
      "extra trailing word",
      `0x${word(64)}${word(9)}${validBody.padEnd(128, "0")}${word(0)}`,
      "invalid ABI bytes length",
    ],
    [
      "non-zero padding",
      `0x${word(64)}${word(9)}${validBody}${"00".repeat(54)}ff`,
      "invalid ABI bytes padding",
    ],
  ])("decodeString rejects %s with its own reason", (_label, response, reason) => {
    expect(() => decodeString(response)).toThrow(MalformedAbiError);
    expect(() => decodeString(response)).toThrow(reason);
  });

  it.each([
    ["a name of exactly 64 bytes", "a".repeat(64)],
    ["a multi-word name", `${"b".repeat(70)}.qrl`],
    ["a non-ASCII UTF-8 name", "caf\u00e9.qrl"],
    ["a one-word name", "alice.qrl"],
  ])("accepts a valid reverse answer: %s", async (_label, value) => {
    await expect(
      lookupAddress(ACCOUNT, {
        registry: REGISTRY,
        provider: providerFor(encodedString(value)),
      }),
    ).resolves.toBe(value);
  });

  it.each([
    ["the empty answer", "0x"],
    ["an encoded empty string", `0x${word(64)}${word(0)}`],
  ])("treats %s as no primary name", async (_label, response) => {
    await expect(
      lookupAddress(ACCOUNT, { registry: REGISTRY, provider: providerFor(response) }),
    ).resolves.toBeNull();
  });
});

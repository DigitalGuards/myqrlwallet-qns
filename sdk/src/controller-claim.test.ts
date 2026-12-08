import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isRecord, selector, uintWord } from "./abi.js";
import type { NetworkConfig } from "./config.js";
import { isDeployed, parseNetworkConfig } from "./config.js";
import {
  assertDeployment,
  checkRegistrationTransaction,
  claimCallData,
  controllerAcceptsLabel,
  controllerPlan,
  isStepComplete,
  readControllerState,
  readRegistrationState,
  registerName,
  registrationName,
  registrationPlan,
  registrationTransaction,
  type RegistrationOptions,
  type TransactionUpdate,
} from "./registration.js";
import {
  ACCOUNT,
  CONTROLLER,
  config,
  controllerConfig,
  MockChain,
  OTHER,
} from "./__tests__/mockProvider.js";

const root = path.resolve(__dirname, "../..");
interface Vector {
  label?: string;
  labelHex?: string;
  error: string | null;
}
function readVectors(value: unknown): { labels: Vector[] } {
  if (!isRecord(value) || !Array.isArray(value.labels)) throw new Error("Unreadable vectors");
  const entries: unknown[] = value.labels;
  return {
    labels: entries.map((entry) => {
      if (!isRecord(entry)) throw new Error("Unreadable vector");
      return {
        ...(typeof entry.label === "string" ? { label: entry.label } : {}),
        ...(typeof entry.labelHex === "string" ? { labelHex: entry.labelHex } : {}),
        error: typeof entry.error === "string" ? entry.error : null,
      };
    }),
  };
}
const vectors = readVectors(
  JSON.parse(fs.readFileSync(path.join(root, "test/vectors/claim-labels.json"), "utf8")),
);
const suite = fs.readFileSync(
  path.join(root, "test/hyperion/semantic/QNSClaimController.hyp"),
  "utf8",
);

const record = (contracts: Record<string, string | null>) => ({
  network: "qrl2-kurtosis-local",
  chainId: 3151908,
  rpcUrl: "http://localhost:32002",
  tld: "qrl",
  qrl2PrecompileSet: "qrl2-pq-v1",
  contracts: { ...config.contracts, ...contracts },
});

describe("the network record", () => {
  it("keeps the controller when the record lists it", () => {
    const parsed = parseNetworkConfig(
      record({ QRLRegistrarController: CONTROLLER.toUpperCase().replace("Q", "Q") }),
    );
    expect(parsed.contracts.QRLRegistrarController).toBe(CONTROLLER);
  });
  it("has no controller entry when the record does not list it", () => {
    const parsed = parseNetworkConfig(record({}));
    expect("QRLRegistrarController" in parsed.contracts).toBe(false);
    expect(parsed).toEqual(parseNetworkConfig(record({})));
    expect(isDeployed(parsed)).toBe(true);
  });
  it("accepts a pending controller (null) and refuses a zero or malformed address", () => {
    expect(
      parseNetworkConfig(record({ QRLRegistrarController: null })).contracts.QRLRegistrarController,
    ).toBeNull();
    expect(() =>
      parseNetworkConfig(record({ QRLRegistrarController: `Q${"0".repeat(128)}` })),
    ).toThrow();
    expect(() => parseNetworkConfig(record({ QRLRegistrarController: "Q12" }))).toThrow();
  });
  it("does not make a missing controller block the site", () => {
    const parsed = parseNetworkConfig(record({ QRLRegistrarController: null }));
    expect(isDeployed(parsed)).toBe(true);
  });
});

describe("assertDeployment with a controller", () => {
  const ready = () => {
    const chain = new MockChain();
    // The mock answers the wiring reads of the registry, registrar and resolver.
    return chain;
  };
  it("passes when the four getters equal the record", async () => {
    const chain = ready();
    await expect(
      assertDeployment({ config: controllerConfig, provider: chain }),
    ).resolves.toBeUndefined();
  });
  it.each(["qns", "registrar", "reverseRegistrar", "resolver"] as const)(
    "refuses a controller whose %s getter names another contract",
    async (getter) => {
      const chain = ready();
      chain.controllerMismatch = getter;
      await expect(
        assertDeployment({ config: controllerConfig, provider: chain }),
      ).rejects.toThrow();
    },
  );
  it("refuses a controller address with no code", async () => {
    const chain = ready();
    const noCode = {
      request: (args: { method: string; params?: unknown[] }) =>
        args.method === "qrl_getCode" && args.params?.[0] === CONTROLLER
          ? Promise.resolve("0x")
          : chain.request(args),
    };
    await expect(assertDeployment({ config: controllerConfig, provider: noCode })).rejects.toThrow(
      "No contract code for QRLRegistrarController",
    );
  });
  it("does not look at a controller when the record does not list one", async () => {
    const chain = ready();
    await assertDeployment({ config, provider: chain });
    expect(chain.calls.some((call) => JSON.stringify(call).includes(CONTROLLER))).toBe(false);
  });
});

describe("the claim call data", () => {
  const bytesOf = (vector: { label?: string; labelHex?: string }) =>
    vector.labelHex !== undefined
      ? Buffer.from(vector.labelHex, "hex")
      : Buffer.from(vector.label ?? "", "utf8");
  // The semantic suite's own claims of actor 4: label bytes and result, in order.
  const suiteClaims = (): { bytes: Buffer; accepted: boolean }[] => {
    const pattern =
      /^\/\/ ctlClaim\(uint8,string,bool\): 4, 0xc0, false, (\d+)(?:, ((?:(?:"[^"]*"|hex"[0-9a-f]*")(?:, )?)+))? -> (.*?)(?: # .*)?$/;
    const claims: { bytes: Buffer; accepted: boolean }[] = [];
    for (const line of suite.split("\n")) {
      const match = pattern.exec(line);
      if (!match) continue;
      const chunks = [...(match[2] ?? "").matchAll(/hex"([0-9a-f]*)"|"([^"]*)"/g)].map((part) =>
        part[1] !== undefined ? Buffer.from(part[1], "hex") : Buffer.from(part[2] ?? "", "utf8"),
      );
      claims.push({
        bytes: Buffer.concat(chunks),
        accepted: /^left\(0x[0-9a-f]{64}\)$/.test(match[3] ?? ""),
      });
    }
    return claims;
  };

  it("takes the same labels as the semantic suite, byte for byte", () => {
    const claims = suiteClaims();
    expect(claims).toHaveLength(vectors.labels.length);
    vectors.labels.forEach((vector, position) => {
      const claim = claims[position];
      expect(claim?.bytes).toEqual(bytesOf(vector));
      expect(controllerAcceptsLabel(bytesOf(vector).toString("utf8"))).toBe(vector.error === null);
      expect(claim?.accepted).toBe(vector.error === null);
    });
  });

  it("lays out claim(string,bool) in 64-byte words with the suite's label bytes", () => {
    for (const vector of vectors.labels.filter((entry) => entry.error === null)) {
      const label = bytesOf(vector).toString("utf8");
      for (const primary of [false, true]) {
        const data = claimCallData(label, primary);
        const length = label.length;
        const padded = Math.ceil(length / 64) * 128;
        expect(data.slice(0, 10)).toBe(selector("claim(string,bool)"));
        // Head: the offset of the string, then the flag, two words each.
        expect(data.slice(10, 138)).toBe(uintWord(128n));
        expect(data.slice(138, 266)).toBe(uintWord(primary ? 1n : 0n));
        expect(data.slice(266, 394)).toBe(uintWord(BigInt(length)));
        const body = data.slice(394);
        expect(body).toHaveLength(padded);
        expect(Buffer.from(body.slice(0, length * 2), "hex").toString("utf8")).toBe(label);
        expect(/^0*$/.test(body.slice(length * 2))).toBe(true);
      }
    }
  });

  it("builds the transaction to the controller for the sender", () => {
    const tx = registrationTransaction("alice", ACCOUNT, "claim", controllerConfig, true);
    expect(tx.to).toBe(CONTROLLER);
    expect(tx.from).toBe(ACCOUNT);
    expect(tx.data).toBe(claimCallData("alice", true));
    expect(tx.value).toBe("0x0");
    expect(() => registrationTransaction("alice", ACCOUNT, "claim", config)).toThrow();
  });
});

const optionsFor = (chain: MockChain, primary: boolean, updates: TransactionUpdate[] = []) =>
  ({
    config: controllerConfig,
    provider: chain,
    wallet: chain,
    account: ACCOUNT,
    primary,
    transport: "extension",
    receiptTimeoutMs: 0,
    onUpdate: (update) => updates.push(update),
  }) satisfies RegistrationOptions;

describe("which plan runs", () => {
  const plan = async (
    chain: MockChain,
    primary: boolean,
    record: NetworkConfig = controllerConfig,
    name = "alice",
  ) =>
    registrationPlan(
      await readRegistrationState(name, ACCOUNT, { config: record, provider: chain }),
      primary,
    );

  it("is one step for a free name when the record lists the controller", async () => {
    expect(await plan(new MockChain(), false)).toEqual([{ step: "claim", required: true }]);
  });
  it("is one step with the primary name when the controller may set it", async () => {
    const chain = new MockChain();
    chain.primaryGrant = true;
    expect(await plan(chain, true)).toEqual([{ step: "claim", required: true }]);
  });
  it("adds the primary step when the controller may not set it", async () => {
    const chain = new MockChain();
    chain.primaryGrant = false;
    expect(await plan(chain, true)).toEqual([
      { step: "claim", required: true },
      { step: "primary", required: true },
    ]);
    expect(await plan(chain, false)).toEqual([{ step: "claim", required: true }]);
  });
  it("is the five steps when the record has no controller", async () => {
    const steps = (await plan(new MockChain(), false, config)).map((entry) => entry.step);
    expect(steps).toEqual(["register", "resolver", "address", "name"]);
  });
  it("is the five steps for a name the account already owns", async () => {
    const chain = new MockChain();
    chain.seed("alice", ACCOUNT);
    expect((await plan(chain, false)).map((entry) => entry.step)).not.toContain("claim");
  });
  it("is the five steps for a label the controller refuses", async () => {
    const long = "a".repeat(64);
    expect(controllerAcceptsLabel(long)).toBe(false);
    const steps = (await plan(new MockChain(), false, controllerConfig, long)).map(
      (entry) => entry.step,
    );
    expect(steps[0]).toBe("register");
  });
  it("is the five steps for a name owned by someone else", async () => {
    const chain = new MockChain();
    chain.seed("alice", OTHER);
    const steps = (await plan(chain, false)).map((entry) => entry.step);
    expect(steps).not.toContain("claim");
  });
});

describe("running the one-step claim", () => {
  it("claims the name with one transaction", async () => {
    const chain = new MockChain();
    const updates: TransactionUpdate[] = [];
    await registerName("alice", optionsFor(chain, false, updates));
    expect(chain.sent).toHaveLength(1);
    expect(chain.sent[0]?.to).toBe(CONTROLLER);
    expect(updates.every((update) => update.step === "claim")).toBe(true);
    expect(updates.map((update) => update.status)).toEqual(
      expect.arrayContaining(["approval", "pending", "verifying", "confirmed"]),
    );
    const state = await readRegistrationState("alice", ACCOUNT, {
      config: controllerConfig,
      provider: chain,
    });
    expect(isStepComplete(state, "claim")).toBe(true);
    expect(state.owner).toBe(ACCOUNT);
  });

  it("sets the primary name in the same transaction when the controller may", async () => {
    const chain = new MockChain();
    await registerName("alice", optionsFor(chain, true));
    expect(chain.sent).toHaveLength(1);
    expect(chain.sent[0]?.data).toBe(claimCallData("alice", true));
    expect(chain.primary).toBe("alice.qrl");
  });

  it("sends the primary name as a second transaction when the controller may not", async () => {
    const chain = new MockChain();
    chain.primaryGrant = false;
    await registerName("alice", optionsFor(chain, true));
    expect(chain.sent).toHaveLength(2);
    expect(chain.sent[0]?.data).toBe(claimCallData("alice", false));
    expect(chain.sent[1]?.to).toBe(controllerConfig.contracts.ReverseRegistrar);
    expect(chain.primary).toBe("alice.qrl");
  });

  it("leaves nothing on chain when the claim reverts", async () => {
    const chain = new MockChain();
    chain.receiptStatus = "0x0";
    const updates: TransactionUpdate[] = [];
    await expect(registerName("alice", optionsFor(chain, false, updates))).rejects.toThrow();
    expect(updates.at(-1)).toMatchObject({ step: "claim", status: "failed" });
    expect(chain.owners.size).toBe(0);
  });

  it("recognises the claim call data with and without the primary flag", async () => {
    const chain = new MockChain();
    await registerName("alice", optionsFor(chain, true));
    const { checkRegistrationTransaction } = await import("./registration.js");
    const hash = `0x${"1".padStart(128, "0")}`;
    // A claim recorded without the flag, re-checked against a transaction sent with it.
    await expect(
      checkRegistrationTransaction(
        "alice",
        ACCOUNT,
        { step: "claim", status: "unconfirmed", hash },
        { config: controllerConfig, provider: chain },
      ),
    ).resolves.toBe("confirmed");
  });

  it("runs today's five steps when the record has no controller", async () => {
    const chain = new MockChain();
    const updates: TransactionUpdate[] = [];
    await registerName("alice", { ...optionsFor(chain, false, updates), config });
    expect(chain.sent).toHaveLength(4);
    expect(updates.every((update) => update.step !== "claim")).toBe(true);
  });
});

describe("the grant changes between the plan and the send", () => {
  /** Flips the grant right after the plan's own read of primaryEnabled(). */
  const flipping = (chain: MockChain) => {
    let reads = 0;
    return {
      request: (args: { method: string; params?: unknown[] }) => {
        const result = chain.request(args);
        const data = JSON.stringify(args.params ?? []);
        if (
          args.method === "qrl_call" &&
          data.includes(selector("primaryEnabled()")) &&
          ++reads === 1
        )
          chain.primaryGrant = !chain.primaryGrant;
        return result;
      },
    };
  };

  it("sends nothing when the grant is revoked after the plan was made", async () => {
    const chain = new MockChain();
    chain.primaryGrant = true;
    const updates: TransactionUpdate[] = [];
    const options = optionsFor(chain, true, updates);
    await expect(registerName("alice", { ...options, provider: flipping(chain) })).rejects.toThrow(
      "Name records changed",
    );
    expect(chain.sent).toHaveLength(0);
    expect(updates.every((update) => update.status !== "approval")).toBe(true);
    // A new search gives the plan that fits the chain now.
    const plan = registrationPlan(
      await readRegistrationState("alice", ACCOUNT, { config: controllerConfig, provider: chain }),
      true,
    );
    expect(plan.map((entry) => entry.step)).toEqual(["claim", "primary"]);
  });

  it("sends nothing when the grant is added after the plan was made", async () => {
    const chain = new MockChain();
    chain.primaryGrant = false;
    await expect(
      registerName("alice", { ...optionsFor(chain, true), provider: flipping(chain) }),
    ).rejects.toThrow("Name records changed");
    expect(chain.sent).toHaveLength(0);
    const plan = registrationPlan(
      await readRegistrationState("alice", ACCOUNT, { config: controllerConfig, provider: chain }),
      true,
    );
    expect(plan.map((entry) => entry.step)).toEqual(["claim"]);
  });

  it("does not look at the grant when no primary name was asked for", async () => {
    const chain = new MockChain();
    chain.primaryGrant = true;
    await registerName("alice", { ...optionsFor(chain, false), provider: flipping(chain) });
    expect(chain.sent).toHaveLength(1);
    expect(chain.sent[0]?.data).toBe(claimCallData("alice", false));
  });
});

describe("a saved claim after the record stopped listing the controller", () => {
  it("is decided from the name records, with no transaction check", async () => {
    const chain = new MockChain();
    const saved: TransactionUpdate = {
      step: "claim",
      status: "unconfirmed",
      hash: `0x${"9".repeat(128)}`,
    };
    const context = { config, provider: chain };
    expect(await checkRegistrationTransaction("alice", ACCOUNT, saved, context)).toBe("replaced");
    expect(chain.calls.some((call) => call.method === "qrl_getTransactionByHash")).toBe(false);
    chain.seed("alice", ACCOUNT);
    chain.resolvers.set(registrationName("alice").node, config.contracts.QRLPublicResolver ?? "");
    chain.addresses.set(registrationName("alice").node, ACCOUNT);
    chain.spellings.set(registrationName("alice").node, "alice.qrl");
    expect(await checkRegistrationTransaction("alice", ACCOUNT, saved, context)).toBe("confirmed");
  });
});

describe("the controller state without an account", () => {
  it("reads the primary setting for a label the controller takes", async () => {
    const chain = new MockChain();
    expect(
      await readControllerState("alice", { config: controllerConfig, provider: chain }),
    ).toEqual({
      primaryEnabled: true,
    });
    chain.primaryGrant = false;
    expect(
      await readControllerState("alice", { config: controllerConfig, provider: chain }),
    ).toEqual({
      primaryEnabled: false,
    });
  });

  it("is null without a listed controller or for a label it refuses", async () => {
    const chain = new MockChain();
    expect(await readControllerState("alice", { config, provider: chain })).toBeNull();
    expect(
      await readControllerState("a".repeat(64), { config: controllerConfig, provider: chain }),
    ).toBeNull();
  });

  it("plans one step, and the primary step when the controller cannot set it", () => {
    expect(controllerPlan({ primaryEnabled: true }, true)).toEqual([
      { step: "claim", required: true },
    ]);
    expect(controllerPlan({ primaryEnabled: false }, false)).toEqual([
      { step: "claim", required: true },
    ]);
    expect(controllerPlan({ primaryEnabled: false }, true)).toEqual([
      { step: "claim", required: true },
      { step: "primary", required: true },
    ]);
  });
});

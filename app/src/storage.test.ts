import { beforeEach, expect, it } from "vitest";
import { ACCOUNT, OTHER, config } from "../../sdk/src/__tests__/mockProvider";
import { knownNames, readPendingClaim, rememberName, savePendingClaim } from "./storage";

beforeEach(() => {
  localStorage.clear();
});

it("isolates pending claims by account, chain, genesis and deployment", () => {
  const pending = {
    name: "alice.qrl",
    account: ACCOUNT,
    primary: true,
    update: { step: "register", status: "unconfirmed", nonce: "0x7", requestId: "request-one" },
  } as const;
  savePendingClaim(config, pending);
  expect(readPendingClaim(config, ACCOUNT)).toEqual(pending);
  for (const other of [
    { ...config, chainId: config.chainId + 1 },
    { ...config, rpcUrl: "http://localhost:32003" },
    { ...config, genesisHash: `0x${"a".repeat(128)}` },
    { ...config, contracts: { ...config.contracts, QNSRegistry: OTHER } },
  ]) {
    expect(readPendingClaim(other, ACCOUNT)).toBeNull();
    savePendingClaim(other, { ...pending, name: "bob.qrl" });
    expect(readPendingClaim(other, ACCOUNT)?.name).toBe("bob.qrl");
  }
  expect(readPendingClaim(config, OTHER)).toBeNull();
  expect(readPendingClaim(config, null)).toBeNull();
  expect(readPendingClaim(config, ACCOUNT)?.name).toBe("alice.qrl");
  savePendingClaim(config, null, ACCOUNT);
  expect(readPendingClaim(config, ACCOUNT)).toBeNull();
});

it("recovers legacy records for their owner and retires them on discard", () => {
  const key = `qns:pending:${config.chainId}:local:${config.contracts.QNSRegistry ?? "pending"}`;
  localStorage.setItem(
    key,
    JSON.stringify({ name: "alice.qrl", account: ACCOUNT, update: { step: "register" } }),
  );
  expect(readPendingClaim(config, OTHER)).toBeNull();
  expect(readPendingClaim(config, ACCOUNT)?.name).toBe("alice.qrl");
  savePendingClaim(config, null, ACCOUNT);
  expect(readPendingClaim(config, ACCOUNT)).toBeNull();
});

it.each([false, true])("stores tracking independently of a submitted hash (known=%s)", (known) => {
  const hash = `0x${"d".repeat(128)}`;
  const trackedHash = `0x${"e".repeat(128)}`;
  const pending = {
    name: "alice.qrl",
    account: ACCOUNT,
    primary: true,
    attemptId: "original-attempt",
    update: {
      step: "primary",
      status: "unconfirmed",
      requestId: "original-request",
      ...(known ? { hash, nonce: "0x7" } : {}),
    },
  } as const;
  savePendingClaim(config, pending);
  savePendingClaim(config, { ...pending, trackedHash });
  expect(readPendingClaim(config, ACCOUNT)).toEqual({ ...pending, trackedHash });
  savePendingClaim(config, { ...pending, trackedHash: hash });
  expect(readPendingClaim(config, ACCOUNT)?.update).toEqual(pending.update);
  expect(readPendingClaim(config, ACCOUNT)?.attemptId).toBe(pending.attemptId);
  savePendingClaim(config, { ...pending, trackedHash: "invalid" });
  expect(readPendingClaim(config, ACCOUNT)).toEqual(pending);
});

it("moves a name that is saved again to the newest position", () => {
  for (const name of ["first.qrl", "second.qrl", "third.qrl"]) rememberName(config, name);
  rememberName(config, "first.qrl");
  expect(knownNames(config)).toEqual(["second.qrl", "third.qrl", "first.qrl"]);
});

it("keeps the nonce taken before a wallet request and drops a malformed one", () => {
  const pending = {
    name: "alice.qrl",
    account: ACCOUNT,
    update: { step: "register", status: "unconfirmed" },
  } as const;
  savePendingClaim(config, { ...pending, nonceBaseline: "0x5" });
  expect(readPendingClaim(config, ACCOUNT)?.nonceBaseline).toBe("0x5");
  const key = localStorage.key(0);
  if (!key) throw new Error("Missing saved claim");
  localStorage.setItem(key, JSON.stringify({ ...pending, nonceBaseline: "five" }));
  expect(readPendingClaim(config, ACCOUNT)?.nonceBaseline).toBeUndefined();
});

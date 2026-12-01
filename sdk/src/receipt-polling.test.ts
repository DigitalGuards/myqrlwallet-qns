import { expect, it } from "vitest";
import { registrationTransaction, waitForReceipt } from "./registration.js";
import { ACCOUNT, config, MockChain } from "./__tests__/mockProvider.js";

it("looks at the sender's nonce on every third poll while a receipt is missing", async () => {
  const chain = new MockChain();
  const tx = registrationTransaction("alice", ACCOUNT, "register", config);
  const hash = await chain.request({ method: "qrl_sendTransaction", params: [tx] });
  if (typeof hash !== "string") throw new Error("Missing hash");
  chain.receiptPending = true;
  let polls = 0;
  const provider = {
    request: (args: { method: string; params?: unknown[] }) => {
      if (args.method === "qrl_getTransactionReceipt" && ++polls === 8)
        chain.receiptPending = false;
      return chain.request(args);
    },
  };
  chain.calls = [];
  await waitForReceipt(hash, { provider, pollIntervalMs: 0, expected: tx });
  const methods = chain.calls.map((call) => call.method);
  expect(
    methods.filter((method) => method === "qrl_getTransactionReceipt").length,
  ).toBeGreaterThanOrEqual(8);
  // Polls 1, 4 and 7 of the first seven look at the nonce.
  expect(methods.filter((method) => method === "qrl_getTransactionCount")).toHaveLength(3);
});

it("asks the page's node for a fresh chain id while it waits", async () => {
  const chain = new MockChain();
  const tx = registrationTransaction("alice", ACCOUNT, "register", config);
  const hash = await chain.request({ method: "qrl_sendTransaction", params: [tx] });
  if (typeof hash !== "string") throw new Error("Missing hash");
  chain.receiptPending = true;
  const requests: { method: string; fresh?: boolean }[] = [];
  let polls = 0;
  const provider = {
    request: (args: { method: string; params?: unknown[]; fresh?: boolean }) => {
      requests.push({ method: args.method, ...(args.fresh ? { fresh: true } : {}) });
      if (args.method === "qrl_getTransactionReceipt" && ++polls === 4)
        chain.receiptPending = false;
      return chain.request(args);
    },
  };
  await waitForReceipt(hash, { provider, pollIntervalMs: 0, expected: tx });
  const chainIds = requests.filter((request) => request.method === "qrl_chainId");
  expect(chainIds.length).toBeGreaterThan(0);
  expect(chainIds.every((request) => request.fresh === true)).toBe(true);
});

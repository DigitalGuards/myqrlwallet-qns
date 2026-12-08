import { beforeEach, expect, it } from "vitest";
import { QRLConnect } from "@qrlwallet/connect";
import { inflightSendIds } from "./wallet";

// The page learns the id of a transaction request from the connect library's stored in-flight
// record. This test runs against the real library, so a release that moves or renames the
// record fails here.
beforeEach(() => {
  localStorage.clear();
});

it("reads the id the real library answers to after a reload", async () => {
  const storageKey = "qns:test:session";
  localStorage.setItem(
    `${storageKey}:inflight`,
    JSON.stringify([
      { id: "abcd1234-7", method: "qrl_sendTransaction", ts: Date.now(), expectedChainId: "0x1" },
    ]),
  );
  expect(inflightSendIds(storageKey)).toEqual(["abcd1234-7"]);
  const qrl = new QRLConnect({
    dappMetadata: {
      name: "QNS",
      url: "https://names.example",
      redirectUrl: "https://names.example/",
    },
    storageKey,
    announceProvider: false,
    autoReconnect: false,
  });
  const late = new Promise<{ id: unknown; method: unknown; result?: unknown }>((resolve) => {
    qrl.on("late_response", resolve);
  });
  const handle: unknown = Reflect.get(qrl, "handleJsonRpcResponse");
  if (typeof handle !== "function") throw new Error("The library no longer routes responses here");
  await Reflect.apply(handle, qrl, [
    { jsonrpc: "2.0", id: "abcd1234-7", result: "0x" + "1".repeat(128) },
  ]);
  expect(await late).toMatchObject({ id: "abcd1234-7", method: "qrl_sendTransaction" });
});

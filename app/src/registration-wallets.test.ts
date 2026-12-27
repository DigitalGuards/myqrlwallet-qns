import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConnectionManager,
  ConnectionStatus,
  QRLConnectProvider,
  qip55AddressFromBytes,
  type JsonRpcRequest,
} from "@qrlwallet/connect";
import { version } from "@qrlwallet/connect/package.json";
import {
  registerName,
  registrationTransaction,
  type RegistrationStep,
  type TransactionUpdate,
} from "@qns/sdk";
import { ACCOUNT, config, MockChain } from "../../sdk/src/__tests__/mockProvider";
import { WalletController } from "./wallet";
import { TestWallet } from "./__tests__/mockWallet";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

/** A QIP-55 mixed-case account, the form a wallet authorizes. */
const MIXED = qip55AddressFromBytes(new Uint8Array(64).map((_, index) => (index * 37 + 11) & 255));
const MIXED_CANONICAL = `Q${MIXED.slice(1).toLowerCase()}`;

const steps: RegistrationStep[] = ["register", "resolver", "address", "name", "primary"];

function connectedRelay(chain: MockChain, authorized: string = ACCOUNT) {
  const wallet = new QRLConnectProvider({
    dappMetadata: { name: "QNS transaction test", url: "https://example.test" },
    chainId: "0x301824",
    autoReconnect: false,
    announceProvider: false,
  });
  const manager: unknown = Reflect.get(wallet, "connectionManager");
  if (!(manager instanceof ConnectionManager)) throw new Error("Missing connection manager");
  vi.spyOn(manager, "getAccounts").mockReturnValue([authorized]);
  vi.spyOn(manager, "getStatus").mockReturnValue(ConnectionStatus.CONNECTED);
  const requests: JsonRpcRequest[] = [];
  vi.spyOn(manager, "sendJsonRpc").mockImplementation(async (request) => {
    const { id, method, params } = request;
    if (id === undefined) throw new Error("Missing JSON-RPC request ID");
    requests.push(request);
    const result = await chain.request({ method, ...(params !== undefined ? { params } : {}) });
    manager.emit("jsonrpc_response", { jsonrpc: "2.0", id, result });
  });
  return { wallet, requests, manager };
}

describe("Connect 5.6.0 transaction validation", () => {
  it("accepts every registration step through the installed provider", async () => {
    expect(version).toBe("5.6.0");
    const chain = new MockChain();
    chain.confirmedNonce = 7n;
    const { wallet, requests } = connectedRelay(chain);
    const updates: TransactionUpdate[] = [];
    try {
      await expect(
        registerName("alice", {
          config,
          provider: chain,
          wallet,
          account: ACCOUNT,
          transport: "relay",
          primary: true,
          onUpdate: (update) => updates.push(update),
        }),
      ).resolves.toBe("alice.qrl");
      const writes = requests.filter((request) => request.method === "qrl_sendTransaction");
      expect(writes).toHaveLength(5);
      for (const [index, request] of writes.entries()) {
        const step = steps[index];
        if (!step) throw new Error("Unexpected registration step");
        const { to, data } = registrationTransaction("alice", ACCOUNT, step, config);
        expect(request.params).toEqual([
          {
            from: ACCOUNT,
            to,
            data,
            chainId: "0x301824",
            value: "0x0",
            gas: "0x1d4c0",
          },
        ]);
      }
      expect(
        updates.filter((update) => update.status === "confirmed").map((update) => update.nonce),
      ).toEqual(["0x7", "0x8", "0x9", "0xa", "0xb"]);
    } finally {
      await wallet.disconnect();
    }
  });
  it.each(["nonce", "gasLimit", "type"])(
    "rejects unsupported %s before the transport",
    async (field) => {
      const { wallet, requests } = connectedRelay(new MockChain());
      try {
        await expect(
          wallet.request({
            method: "qrl_sendTransaction",
            params: [
              { ...registrationTransaction("alice", ACCOUNT, "register", config), [field]: "0x0" },
            ],
          }),
        ).rejects.toThrow(`transaction field is not supported: ${field}`);
        expect(requests).toHaveLength(0);
      } finally {
        await wallet.disconnect();
      }
    },
  );
});

it("uses the supported extension transaction fields through EIP-6963 discovery", async () => {
  const chain = new TestWallet();
  const controller = new WalletController(config);
  const stop = controller.start();
  try {
    window.dispatchEvent(
      new CustomEvent("eip6963:announceProvider", {
        detail: {
          info: {
            rdns: "com.qrlwallet.extension",
            uuid: "qns-extension-test",
            name: "MyQRLWallet Extension",
          },
          provider: chain,
        },
      }),
    );
    const choice = controller.getSnapshot().choices[0];
    if (!choice) throw new Error("Extension was not discovered");
    await controller.connectExtension(choice);
    const wallet = controller.getSnapshot().provider;
    if (!wallet) throw new Error("Extension was not connected");
    await registerName("alice", {
      config,
      provider: chain,
      wallet,
      account: ACCOUNT,
      transport: "extension",
      primary: true,
      onUpdate: () => {
        // This test inspects submitted wallet requests; progress needs no action.
      },
    });
    const requests = chain.calls.filter((request) => request.method === "qrl_sendTransaction");
    expect(requests).toHaveLength(5);
    for (const [index, request] of requests.entries()) {
      const step = steps[index];
      if (!step) throw new Error("Unexpected registration step");
      const { to, data } = registrationTransaction("alice", ACCOUNT, step, config);
      expect(request.params).toEqual([
        {
          from: ACCOUNT,
          to,
          data,
          chainId: "0x301824",
          value: "0x0",
          gas: 120000,
          type: "0x2",
        },
      ]);
    }
  } finally {
    stop();
    await controller.disconnect();
  }
});

describe("a wallet that authorizes the mixed-case account", () => {
  it("has the fixture it needs", () => {
    expect(MIXED).not.toBe(MIXED_CANONICAL);
  });

  it("accepts every registration step with `from` exactly as the wallet reported it", async () => {
    const chain = new MockChain();
    chain.accounts = [MIXED];
    const { wallet, requests } = connectedRelay(chain, MIXED);
    try {
      await expect(
        registerName("alice", {
          config,
          provider: chain,
          wallet,
          account: MIXED,
          transport: "relay",
          primary: false,
          onUpdate: () => {
            // The submitted requests are checked below.
          },
        }),
      ).resolves.toBe("alice.qrl");
      const writes = requests.filter((request) => request.method === "qrl_sendTransaction");
      expect(writes).toHaveLength(4);
      for (const [index, request] of writes.entries()) {
        const step = steps[index];
        if (!step) throw new Error("Unexpected registration step");
        const { to, data } = registrationTransaction("alice", MIXED, step, config);
        expect(request.params).toEqual([
          { from: MIXED, to, data, chainId: "0x301824", value: "0x0", gas: "0x1d4c0" },
        ]);
      }
    } finally {
      await wallet.disconnect();
    }
  });

  it("lets the installed provider accept the request built for each of the five steps", async () => {
    const chain = new MockChain();
    const { wallet, requests } = connectedRelay(chain, MIXED);
    try {
      for (const step of steps) {
        const tx = registrationTransaction("alice", MIXED, step, config);
        await wallet.request({
          method: "qrl_sendTransaction",
          params: [{ ...tx, from: MIXED, gas: "0x1d4c0" }],
        });
      }
      expect(requests.map((request) => request.method)).toEqual(
        steps.map(() => "qrl_sendTransaction"),
      );
    } finally {
      await wallet.disconnect();
    }
  });

  it("refuses the lower-case form before anything is sent", async () => {
    const chain = new MockChain();
    chain.accounts = [MIXED];
    const { wallet, requests } = connectedRelay(chain, MIXED);
    try {
      await expect(
        wallet.request({
          method: "qrl_sendTransaction",
          params: [registrationTransaction("alice", MIXED, "register", config)],
        }),
      ).rejects.toThrow("transaction from is not the authorized account");
      expect(registrationTransaction("alice", MIXED, "register", config).from).toBe(
        MIXED_CANONICAL,
      );
      expect(requests).toHaveLength(0);
    } finally {
      await wallet.disconnect();
    }
  });

  it("sends the wallet's own form when the caller only has the lower-case one", async () => {
    const chain = new MockChain();
    const { wallet, requests } = connectedRelay(chain, MIXED);
    try {
      await registerName("alice", {
        config,
        provider: chain,
        wallet,
        account: MIXED_CANONICAL,
        transport: "relay",
        primary: false,
        onUpdate: () => {
          // The submitted requests are checked below.
        },
      });
      const writes = requests.filter((request) => request.method === "qrl_sendTransaction");
      expect(writes).toHaveLength(4);
      for (const request of writes) expect(request.params).toMatchObject([{ from: MIXED }]);
    } finally {
      await wallet.disconnect();
    }
  });

  it("continues a claim when the wallet reports the same account in another case mid-claim", async () => {
    const chain = new MockChain();
    const { wallet, requests, manager } = connectedRelay(chain, MIXED);
    let flipped = false;
    chain.afterReceipt = () => {
      if (!flipped) vi.spyOn(manager, "getAccounts").mockReturnValue([MIXED_CANONICAL]);
      flipped = true;
    };
    try {
      await registerName("alice", {
        config,
        provider: chain,
        wallet,
        account: MIXED,
        transport: "relay",
        primary: false,
        onUpdate: () => {
          // The submitted requests are checked below.
        },
      });
      const writes = requests.filter((request) => request.method === "qrl_sendTransaction");
      expect(writes.map((request) => request.params)).toMatchObject([
        [{ from: MIXED }],
        [{ from: MIXED_CANONICAL }],
        [{ from: MIXED_CANONICAL }],
        [{ from: MIXED_CANONICAL }],
      ]);
    } finally {
      await wallet.disconnect();
    }
  });

  it("carries the extension's string unchanged too", async () => {
    const chain = new TestWallet();
    chain.accounts = [MIXED];
    const controller = new WalletController(config);
    await controller.connectExtension({
      id: "com.qrlwallet.extension",
      name: "MyQRLWallet Extension",
      provider: chain,
    });
    const wallet = controller.getSnapshot().provider;
    if (!wallet) throw new Error("Extension was not connected");
    try {
      await registerName("alice", {
        config,
        provider: chain,
        wallet,
        account: MIXED,
        transport: "extension",
        primary: false,
        onUpdate: () => {
          // The submitted requests are checked below.
        },
      });
      const sent = chain.calls.filter((request) => request.method === "qrl_sendTransaction");
      expect(sent).toHaveLength(4);
      for (const request of sent) {
        const [params] = request.params ?? [];
        expect(params).toMatchObject({ from: MIXED });
      }
    } finally {
      await controller.disconnect();
    }
  });

  it("still sends the canonical form when the caller only has that", async () => {
    const chain = new MockChain();
    const { wallet, requests } = connectedRelay(chain, ACCOUNT);
    try {
      await registerName("alice", {
        config,
        provider: chain,
        wallet,
        account: ACCOUNT,
        transport: "relay",
        primary: false,
        onUpdate: () => {
          // The submitted requests are checked below.
        },
      });
      const writes = requests.filter((request) => request.method === "qrl_sendTransaction");
      for (const request of writes) expect(request.params).toMatchObject([{ from: ACCOUNT }]);
    } finally {
      await wallet.disconnect();
    }
  });
});

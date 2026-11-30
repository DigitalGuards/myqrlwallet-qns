import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isRecord } from "../../sdk/src/abi";
import { ACCOUNT, config, MockChain } from "../../sdk/src/__tests__/mockProvider";
import { App } from "./App";
import { WalletController } from "./wallet";

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});
afterEach(cleanup);

/** A chain at block 100,000 whose finalized block is 22 behind; log queries are recorded. */
class TallChain extends MockChain {
  starts: string[] = [];
  override request(args: { method: string; params?: unknown[] }): Promise<unknown> {
    if (args.method === "qrl_blockNumber") return Promise.resolve("0x186a0");
    if (args.method === "qrl_getBlockByNumber") return Promise.resolve({ number: "0x1868a" });
    if (args.method === "qrl_getLogs") {
      const filter = args.params?.[0];
      if (isRecord(filter) && typeof filter.fromBlock === "string")
        this.starts.push(filter.fromBlock);
    }
    return super.request(args);
  }
}

it("Refresh names reads every block again", async () => {
  const chain = new TallChain();
  chain.seed("alice", ACCOUNT);
  const controller = new WalletController(config);
  render(<App config={config} provider={chain} controller={controller} />);
  await act(() =>
    controller.connectExtension({
      id: "com.qrlwallet.extension",
      name: "MyQRLWallet Extension",
      provider: {
        request: (args) => chain.request(args),
        listen: () => () => {
          // This request-only provider installs no event listeners to remove.
        },
      },
    }),
  );
  await screen.findByRole("button", { name: "Refresh names" });
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Refresh names" }).hasAttribute("disabled")).toBe(
      false,
    );
  });
  expect(chain.starts[0]).toBe("0xa");
  chain.starts = [];
  fireEvent.click(screen.getByRole("button", { name: "Refresh names" }));
  await waitFor(() => {
    expect(chain.starts.length).toBeGreaterThan(0);
  });
  expect(chain.starts[0]).toBe("0xa");
});

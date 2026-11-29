import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { qip55AddressFromBytes } from "@qrlwallet/connect";
import { config } from "../../sdk/src/__tests__/mockProvider";
import { App } from "./App";
import { TestWallet } from "./__tests__/mockWallet";
import { WalletController } from "./wallet";

/** A QIP-55 mixed-case account, as a wallet reports it. */
const MIXED = qip55AddressFromBytes(new Uint8Array(64).map((_, index) => (index * 37 + 11) & 255));

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});
afterEach(cleanup);

it("shows the account as the wallet reported it and sends claims from that exact string", async () => {
  expect(MIXED).not.toBe(`Q${MIXED.slice(1).toLowerCase()}`);
  const chain = new TestWallet();
  chain.accounts = [MIXED];
  const controller = new WalletController(config);
  render(<App config={config} provider={chain} controller={controller} />);
  await act(() =>
    controller.connectExtension({
      id: "com.qrlwallet.extension",
      name: "MyQRLWallet Extension",
      provider: chain,
    }),
  );
  await screen.findByText("Ready");
  expect(screen.getByText(MIXED)).toBeDefined();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "alice" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  fireEvent.click(await screen.findByRole("button", { name: "Claim name" }));
  await waitFor(() => {
    expect(chain.sent.length).toBeGreaterThan(0);
  });
  for (const tx of chain.sent) expect(tx.from).toBe(MIXED);
});

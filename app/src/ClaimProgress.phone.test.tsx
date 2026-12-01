import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TransactionUpdate } from "@qns/sdk";
import { config } from "../../sdk/src/__tests__/mockProvider";
import { APPROVAL_HELP_AFTER_MS, ClaimProgress } from "./ClaimProgress";

const LINK = "qrlconnect://?wake=channel-1";
const HELP = "Open the MyQRLWallet app to confirm this step.";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function show(status: TransactionUpdate["status"], walletLink: string | null, onStop?: () => void) {
  render(
    <ClaimProgress
      name="alice.qrl"
      config={config}
      primary={false}
      state={null}
      updates={[{ step: "register", status }]}
      running
      walletLink={walletLink}
      onStop={onStop}
    />,
  );
}

it("shows the link to the wallet app for a step in approval, and no help line at first", () => {
  show("approval", LINK);
  expect(screen.getByRole("link", { name: "Open your wallet" }).getAttribute("href")).toBe(LINK);
  expect(screen.queryByText(HELP)).toBeNull();
});

it("adds one line of help after about twenty seconds", () => {
  show("approval", LINK);
  act(() => {
    vi.advanceTimersByTime(APPROVAL_HELP_AFTER_MS - 1);
  });
  expect(screen.queryByText(HELP)).toBeNull();
  act(() => {
    vi.advanceTimersByTime(2);
  });
  expect(screen.getAllByText(HELP)).toHaveLength(1);
});

it("shows neither link nor help without a wallet link", () => {
  show("approval", null);
  act(() => {
    vi.advanceTimersByTime(APPROVAL_HELP_AFTER_MS + 1);
  });
  expect(screen.queryByRole("link", { name: "Open your wallet" })).toBeNull();
  expect(screen.queryByText(HELP)).toBeNull();
});

it.each(["pending", "confirmed", "unconfirmed"] as const)(
  "shows no link once the step is %s",
  (status) => {
    show(status, LINK);
    expect(screen.queryByRole("link", { name: "Open your wallet" })).toBeNull();
  },
);

it("offers Stop waiting only while something waits on the wallet", () => {
  const stop = vi.fn();
  show("approval", null, stop);
  fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
  expect(stop).toHaveBeenCalledTimes(1);
  cleanup();
  show("approval", null);
  expect(screen.queryByRole("button", { name: "Stop waiting" })).toBeNull();
});

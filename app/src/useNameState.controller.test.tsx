import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { NetworkConfig, RpcProvider } from "@qns/sdk";
import { controllerConfig, MockChain, OTHER } from "../../sdk/src/__tests__/mockProvider";
import { selector } from "../../sdk/src/abi";
import { useNameState } from "./useNameState";
import { WalletController } from "./wallet";

afterEach(cleanup);

/** A chain that counts the reads of the controller setting and can fail the next network check. */
class Counting extends MockChain {
  reads = 0;
  failNextChainCheck = false;
  /** Holds the next read of the setting until released. */
  gate: Promise<void> | null = null;
  override async request(args: Parameters<MockChain["request"]>[0]): Promise<unknown> {
    if (args.method === "qrl_chainId" && this.failNextChainCheck) {
      this.failNextChainCheck = false;
      return "0x1";
    }
    const call = Array.isArray(args.params) ? args.params[0] : undefined;
    if (
      args.method === "qrl_call" &&
      typeof call === "object" &&
      call !== null &&
      "data" in call &&
      call.data === selector("primaryEnabled()")
    ) {
      this.reads++;
      const gate = this.gate;
      this.gate = null;
      if (gate) await gate;
      // The next network check after a read is the one that follows it.
      if (this.armFailure) this.failNextChainCheck = true;
    }
    return super.request(args);
  }
  armFailure = false;
}

function mountHook(chain: RpcProvider, config: NetworkConfig = controllerConfig) {
  const controller = new WalletController(config);
  return renderHook(
    (props: { config: NetworkConfig }) => useNameState(props.config, chain, controller, 0),
    { initialProps: { config } },
  );
}

describe("the kept controller setting", () => {
  it("is read again after a search whose network check failed, even when another search passed", async () => {
    const chain = new Counting();
    chain.armFailure = true;
    chain.seed("bobby", OTHER);
    const { result } = mountHook(chain);
    await act(async () => {
      await result.current.refreshName("alice");
    });
    expect(chain.reads).toBe(1);
    chain.armFailure = false;
    // A taken name reads no setting and passes its own check.
    await act(async () => {
      await result.current.refreshName("bobby");
    });
    expect(chain.reads).toBe(1);
    await act(async () => {
      await result.current.refreshName("carol");
    });
    expect(chain.reads).toBe(2);
    // A passed check keeps the answer.
    await act(async () => {
      await result.current.refreshName("dave");
    });
    expect(chain.reads).toBe(2);
  });

  it("keeps nothing from a search that was replaced before it finished", async () => {
    const chain = new Counting();
    chain.seed("bobby", OTHER);
    let release: () => void = () => undefined;
    chain.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { result } = mountHook(chain);
    let first: Promise<unknown> = Promise.resolve();
    act(() => {
      first = result.current.refreshName("alice");
    });
    await waitFor(() => {
      expect(chain.reads).toBe(1);
    });
    await act(async () => {
      await result.current.refreshName("bobby");
    });
    await act(async () => {
      release();
      await first;
    });
    expect(chain.reads).toBe(1);
    await act(async () => {
      await result.current.refreshName("carol");
    });
    expect(chain.reads).toBe(2);
  });

  it("starts with nothing kept when the network record changes", async () => {
    const chain = new Counting();
    const { result, rerender } = mountHook(chain);
    await act(async () => {
      await result.current.refreshName("alice");
    });
    await act(async () => {
      await result.current.refreshName("carol");
    });
    expect(chain.reads).toBe(1);
    rerender({ config: { ...controllerConfig } });
    await act(async () => {
      await result.current.refreshName("dave");
    });
    expect(chain.reads).toBe(2);
  });
});

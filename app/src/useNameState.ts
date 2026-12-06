import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  assertNetwork,
  isAvailable,
  isDeployed,
  nameOwner,
  readControllerState,
  readRegistrationState,
  registrationName,
  type ControllerState,
  type NetworkConfig,
  type RegistrationState,
  type RpcProvider,
} from "@qns/sdk";
import { errorMessage } from "./rpc";
import type { WalletController } from "./wallet";

export interface NameResult {
  name: string;
  node: string;
  requestId: number;
  available: boolean;
  owner: string | null;
  setup: RegistrationState | null;
  /**
   * The one-transaction claim for a free name: a listed controller and a label it takes. It
   * does not depend on the wallet, so it is known before one is connected. Null when the
   * step-by-step flow applies or the name is not free.
   */
  controller: ControllerState | null;
}

/** How long the page keeps the controller's primary-name setting for one network. */
const CONTROLLER_READ_TTL_MS = 5 * 60_000;

/** All displayed ownership comes from refreshName, including recovery and wallet changes. */
export function useNameState(
  config: NetworkConfig,
  provider: RpcProvider,
  controller: WalletController,
  revision: number,
) {
  const context = useMemo(
    () => ({ config, provider, controller, revision }),
    [config, provider, controller, revision],
  );
  const active = useRef(context);
  active.current = context;
  const mounted = useRef(true);
  const request = useRef(0);
  // The controller's setting is the same for every name on a network, so one read serves the
  // searches of the next minutes. It is read at "latest": a read at the search's own block
  // would differ for every search and could not be kept. The connected plan reads it again at
  // that block before anything is signed. An answer is kept only when it is a 64-byte boolean
  // and the network check that follows the read has passed for the search that made it. A
  // failed read and any other answer are forgotten, so the next search reads again. A change
  // of network or record starts with nothing kept.
  const controllerReads = useMemo(() => {
    interface Kept {
      until: number;
      answer: Promise<unknown>;
      checked: boolean;
    }
    const kept = new Map<string, Kept>();
    // One session per search. It confirms only the reads it started.
    const session = () => {
      const mine: Kept[] = [];
      const reader: RpcProvider = {
        request: (args) => {
          const key = `${config.chainId}:${JSON.stringify([args.method, args.params])}`;
          const held = kept.get(key);
          if (held?.checked && held.until > Date.now()) return held.answer;
          const answer = provider.request(args);
          const entry = { until: Date.now() + CONTROLLER_READ_TTL_MS, answer, checked: false };
          kept.set(key, entry);
          mine.push(entry);
          const forget = () => {
            if (kept.get(key) === entry) kept.delete(key);
          };
          answer.then((value) => {
            if (typeof value !== "string" || !/^0x0{127}[01]$/.test(value)) forget();
          }, forget);
          return answer;
        },
      };
      const confirm = () => {
        for (const entry of mine) entry.checked = true;
      };
      return { reader, confirm };
    };
    return { session };
  }, [provider, config]);
  const selected = useRef<{ input: string | null; node: string | null; requestId: number }>({
    input: null,
    node: null,
    requestId: 0,
  });
  const getSelection = useCallback(() => selected.current, []);
  const [state, setState] = useState<{
    context: typeof context;
    result: NameResult | null;
    error: string | null;
    readErrorName: string | null;
    loading: boolean;
  }>({ context, result: null, error: null, readErrorName: null, loading: false });

  // An omitted input refreshes the current selection. Old operations cannot select their old name.
  const refreshName = useCallback(
    async (input?: string | null): Promise<NameResult | null> => {
      const sameContext = () =>
        mounted.current &&
        active.current === context &&
        controller.getSnapshot().revision === revision;
      if (!sameContext()) return null;
      if (input !== undefined) {
        let node: string | null = null;
        try {
          if (input !== null) node = registrationName(input).node;
        } catch {
          // Invalid input has its own request and clears the preceding selection.
        }
        selected.current = { input, node, requestId: selected.current.requestId + 1 };
      }
      const selection = selected.current;
      const selectedInput = selection.input;
      const generation = ++request.current;
      const current = () =>
        sameContext() && selected.current === selection && generation === request.current;
      const loading = selectedInput !== null && isDeployed(config);
      setState({ context, result: null, error: null, readErrorName: null, loading });
      if (!loading) return null;
      let readingName: string | null = null;
      try {
        const { name, node } = registrationName(selectedInput);
        readingName = name;
        await assertNetwork(provider, config);
        // Availability and owner must describe the same block.
        const block = await provider.request({ method: "qrl_blockNumber" });
        if (typeof block !== "string" || !/^0x[0-9a-f]+$/i.test(block))
          throw new Error("Invalid block number");
        if (!current()) return null;
        const snapshot: RpcProvider = {
          request: (args) =>
            args.method === "qrl_blockNumber"
              ? Promise.resolve(block)
              : provider.request(
                  args.method === "qrl_call"
                    ? { ...args, params: [args.params?.[0], block] }
                    : args,
                ),
        };
        const [available, owner] = await Promise.all([
          isAvailable(name, { config, provider: snapshot }),
          nameOwner(name, { config, provider: snapshot }),
        ]);
        const account = controller.getSnapshot().account;
        const setup =
          account !== null && (owner === null || owner === account)
            ? await readRegistrationState(name, account, { config, provider: snapshot })
            : null;
        const reads = controllerReads.session();
        // Without an account the plan still follows from the network and the name.
        const free = available && owner === null;
        let controllerState: ControllerState | null = setup?.controller ?? null;
        if (setup === null && account === null && free) {
          try {
            controllerState = await readControllerState(name, {
              config,
              provider: reads.reader,
            });
          } catch {
            // The step list for a signed-in claim is read again once a wallet connects.
            controllerState = null;
          }
        }
        await assertNetwork(provider, config);
        if (!current()) return null;
        reads.confirm();
        const result = {
          name,
          node,
          requestId: generation,
          available: available && owner === null,
          owner,
          setup,
          controller: controllerState,
        };
        setState({ context, result, error: null, readErrorName: null, loading: false });
        return result;
      } catch (error) {
        if (current())
          setState({
            context,
            result: null,
            error: `${readingName !== null ? "Could not refresh name availability: " : ""}${errorMessage(error)}`,
            readErrorName: readingName,
            loading: false,
          });
        return null;
      }
    },
    [config, provider, controller, controllerReads, revision, context],
  );

  useEffect(() => {
    mounted.current = true;
    void refreshName();
    return () => {
      mounted.current = false;
      request.current++;
    };
  }, [refreshName]);

  const visible = state.context === context;
  return {
    search: visible ? state.result : null,
    searchError: visible ? state.error : null,
    readErrorName: visible ? state.readErrorName : null,
    searching: visible && state.loading,
    refreshName,
    getSelection,
  };
}

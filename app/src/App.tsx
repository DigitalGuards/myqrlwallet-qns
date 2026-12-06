import { createPortal } from "react-dom";
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useMemo,
  useState,
  useSyncExternalStore,
  type SyntheticEvent,
  type ReactNode,
} from "react";
import {
  assertDeployment,
  assertNetwork,
  canonicalAddress,
  isDeployed,
  listOwnedNames,
  OwnedLogCache,
  normalize,
  registerName,
  registrationName,
  registrationPlan,
  controllerPlan,
  type RegistrationPlan,
  requireContract,
  resolveName,
  verifyReverse,
  checkRegistrationTransaction,
  readRegistrationState,
  TransactionMismatchError,
  RevertedTransactionError,
  type NetworkConfig,
  type OwnedName,
  type RpcProvider,
  type TransactionUpdate,
} from "@qns/sdk";
import { errorMessage, isRecord, isWalletAnswer, walletMessage } from "./rpc";
import { decideRecovery, type RecoveryCheck, type RecoveryRecords } from "./recovery";
import {
  knownNames,
  readPendingClaim,
  readScan,
  rememberName,
  saveScan,
  savePendingClaim,
  type PendingClaim,
} from "./storage";
import { approvals, StoppedWaitingError, type WalletController } from "./wallet";
import { ApprovalHint } from "./ApprovalHint";
import { buildSite } from "./buildSite";
import { explorerTxUrl } from "./explorer";
import { About, HowItWorks, SiteFooter, WhereItWorks } from "./SiteSections";
import { figureLabel, HeroFigure } from "./Hero";
import type { SiteIdentity } from "./site";
import { useNameState, type NameResult } from "./useNameState";
import { useWideHero } from "./useWideHero";
import {
  ClaimProgress,
  ClaimSummary,
  remainingApprovals,
  setupComplete,
  transactionOutcomes,
  transactionInFlight,
} from "./ClaimProgress";

/** How often a recorded, unconfirmed transaction is checked again by itself. */
export const RECHECK_INTERVAL_MS = 15_000;
/** How often a claim looks for the receipt of a sent transaction. */
export const RECEIPT_POLL_MS = 6_000;
const PairingModal = lazy(async () => ({ default: (await import("./PairingModal")).PairingModal }));

interface ClaimScope {
  name: string;
  node: string;
  account: string;
  requestId: string | number;
  attemptId?: string;
}

function claimScope(claim: PendingClaim): ClaimScope {
  const { name, node } = registrationName(claim.name);
  return {
    name,
    node,
    account: claim.account,
    requestId:
      claim.attemptId ??
      claim.update.requestId ??
      `recovery:${node}:${claim.update.step}:${claim.update.nonce ?? "unknown"}`,
    ...(claim.attemptId ? { attemptId: claim.attemptId } : {}),
  };
}

/** A plan that has the one-transaction claim as a step. */
function ranClaim(plan: RegistrationPlan): boolean {
  return plan.some((entry) => entry.step === "claim");
}

function sameClaimRequest(left: ClaimScope, right: ClaimScope): boolean {
  return (
    left.node === right.node && left.account === right.account && left.requestId === right.requestId
  );
}

function ownedNameStatus(name: OwnedName, account: string | null, config: NetworkConfig): string {
  if (name.records === null) return name.error;
  // The registrar stores only the label hash, so a name registered without its name record
  // has no readable spelling and every other check depends on knowing it.
  if (name.name === null)
    return name.records.spelling
      ? "Its saved name text does not match this name, so this page cannot show it"
      : "Registered without saving its name text, so this page cannot show it";
  if (name.records.resolverStatus === "unusable") return "Resolver not usable";
  if (!name.records.address) return "Address record missing";
  if (name.records.address !== account) return "Address record needs updating";
  if (name.records.resolver !== config.contracts.QRLPublicResolver)
    return "Records contract needs setup";
  if (!name.records.spelling) return "Name text missing";
  if (name.records.spelling !== name.name) return "Name text needs updating";
  return name.primary ? "Ready and your primary name" : "Ready";
}

/** One plain line when My names stopped at its check limit. */
export function uncheckedNotice(count: number): string {
  return count === 1
    ? "1 more name from this address's history was not checked. Search for a name to check it."
    : `${String(count)} more names from this address's history were not checked. Search for a name to check it.`;
}

function Row({
  label,
  children,
  mono = false,
}: {
  label: string;
  children: ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="detail-row">
      <dt>{label}</dt>
      <dd className={mono ? "font-mono break-all" : ""}>{children}</dd>
    </div>
  );
}
function Message({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return (
    <p role={error ? "alert" : "status"} className={error ? "message error" : "message"}>
      {children}
    </p>
  );
}
function WalletPicker({
  controller,
  onClose,
  prompt,
}: {
  controller: WalletController;
  onClose: () => void;
  prompt: string;
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    // The pairing dialog is fetched while the visitor still chooses. On a phone the wallet
    // option opens the wallet app in the same turn, and that must never interrupt the
    // download of the dialog that stays behind as the way in.
    void import("./PairingModal").catch(() => undefined);
  }, []);
  return (
    <dialog
      ref={dialog}
      className="wallet-dialog"
      onCancel={onClose}
      onClose={onClose}
      aria-labelledby="wallet-title"
    >
      <h2 id="wallet-title">Connect your wallet</h2>
      <p>{prompt}</p>
      <div className="wallet-options">
        {state.choices.map((choice) => (
          <button
            className="wallet-option"
            key={choice.id}
            onClick={() => {
              onClose();
              void controller.connectExtension(choice);
            }}
          >
            <strong>{choice.name}</strong>
            <span>Browser extension</span>
          </button>
        ))}
        {state.choices.length === 0 && <p className="muted">No QRL extension detected.</p>}
        <button
          className="wallet-option"
          onClick={() => {
            onClose();
            void controller.pair();
          }}
        >
          <strong>MyQRLWallet</strong>
          <span>Web wallet or mobile app</span>
        </button>
      </div>
      <button className="secondary w-full" onClick={onClose}>
        Cancel
      </button>
    </dialog>
  );
}

export function App({
  config,
  provider,
  controller,
  site = buildSite,
}: {
  config: NetworkConfig;
  provider: RpcProvider;
  controller: WalletController;
  /** Identity of the site this bundle serves. Defaults to the build's own. */
  site?: SiteIdentity;
}) {
  const wallet = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const activeContext = useRef({ config, provider, controller });
  activeContext.current = { config, provider, controller };
  const isCurrentContext = () =>
    activeContext.current.config === config &&
    activeContext.current.provider === provider &&
    activeContext.current.controller === controller;
  const [picker, setPicker] = useState(false);
  const [network, setNetwork] = useState<{ ready: boolean; error: string | null }>({
    ready: false,
    error: null,
  });
  const [networkRevision, setNetworkRevision] = useState(0);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [walletReady, setWalletReady] = useState(false);
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);
  const wideHero = useWideHero(site.dedicated);
  const [input, setInput] = useState("");
  /**
   * Every path that puts a name into the field comes through here. The dedicated site draws
   * a fixed .qrl suffix next to the field, so the field holds the label alone, trimmed: what
   * the figure shows is exactly what the search looks up.
   */
  const setName = (value: string) => {
    setInput(
      site.dedicated
        ? value
            .trim()
            .replace(/\.qrl$/i, "")
            .trim()
        : value,
    );
  };
  const { search, searching, searchError, readErrorName, refreshName, getSelection } = useNameState(
    config,
    provider,
    controller,
    wallet.revision,
  );
  const latestRefreshName = useRef(refreshName);
  latestRefreshName.current = refreshName;
  const [primary, setPrimary] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const [claimError, setClaimError] = useState<{ scope: ClaimScope; message: string } | null>(null);
  const [flow, setFlow] = useState<
    | (ClaimScope & {
        primary: boolean;
        plan?: RegistrationPlan;
      })
    | null
  >(null);
  const [updateState, setUpdateState] = useState<{
    scope: ClaimScope;
    items: TransactionUpdate[];
  } | null>(null);
  const [pendingState, setPendingState] = useState<{
    config: NetworkConfig;
    claim: PendingClaim | null;
  }>(() => ({ config, claim: readPendingClaim(config, wallet.account) }));
  const pending =
    pendingState.config === config && pendingState.claim?.account === wallet.account
      ? pendingState.claim
      : null;
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  function setPending(claim: PendingClaim | null): void {
    pendingRef.current = claim;
    setPendingState({ config, claim });
  }
  function savedClaim(account: string): PendingClaim | null {
    return isCurrentContext() && pendingRef.current?.account === account
      ? pendingRef.current
      : readPendingClaim(config, account);
  }
  const [checkingPending, setCheckingPending] = useState(false);
  // The request id of a pending claim whose wallet request never reached the network.
  const [unsent, setUnsent] = useState<string | number | null>(null);
  // A request the user stopped waiting for is still open in the wallet connection.
  const [stoppedOpen, setStoppedOpenState] = useState(false);
  const stoppedOpenRef = useRef(false);
  function setStoppedOpen(value: boolean): void {
    stoppedOpenRef.current = value;
    setStoppedOpenState(value);
  }
  // A transaction request is out in the wallet and unanswered.
  const requestOut = useRef(false);
  const autoCheck = useRef<string | null>(null);
  const pendingCheck = useRef<{ node: string; requestId: string } | null>(null);
  const [recoveryHash, setRecoveryHash] = useState("");
  const operation = useRef<AbortController | null>(null);
  const claimLock = useRef(false);
  const claimCard = useRef<HTMLElement>(null);
  const [names, setNames] = useState<OwnedName[]>([]);
  const [namesLoading, setNamesLoading] = useState(false);
  const [namesError, setNamesError] = useState<string | null>(null);
  const [namesUnchecked, setNamesUnchecked] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [lookupInput, setLookupInput] = useState("");
  const [lookup, setLookup] = useState<{ label: string; value: string } | null>(null);
  const [looking, setLooking] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const lookupGeneration = useRef(0);

  function activeClaim(scope: ClaimScope): boolean {
    const selection = getSelection();
    return (
      isCurrentContext() &&
      controller.getSnapshot().account === scope.account &&
      controller.getSnapshot().revision === wallet.revision &&
      (selection.node === scope.node ||
        (selection.requestId === 0 &&
          pendingRef.current !== null &&
          sameClaimRequest(claimScope(pendingRef.current), scope)))
    );
  }
  /**
   * A request ended with the wallet's refusal. The name's card stays, with the primary choice,
   * when the user has not gone to another name. `message` is the wallet's own text, null for a
   * decline.
   */
  function settleRefused(scope: ClaimScope, makePrimary: boolean, message: string | null): void {
    const { node } = getSelection();
    const here = node === null || node === scope.node;
    if (here) {
      setName(scope.name);
      setPrimary(makePrimary);
      void refreshName(scope.name);
    } else void refreshName();
    claimMessage(
      scope,
      message ??
        (here
          ? "Ready. You can send this step again."
          : "Request declined in your wallet. You can continue when ready."),
    );
  }
  function claimMessage(scope: ClaimScope, message: string | null): void {
    if (isCurrentContext() && controller.getSnapshot().account === scope.account)
      setClaimError(message === null ? null : { scope, message });
  }

  useEffect(() => controller.start(), [controller]);
  // A wallet chain change or a new pairing: the page's own network check asks again.
  useEffect(() => {
    const forget: unknown = Reflect.get(provider, "forgetNetwork");
    if (typeof forget === "function") Reflect.apply(forget, provider, []);
  }, [provider, wallet.revision]);
  useEffect(() => {
    controller.expectLateResponse(pending?.update.requestId);
    return () => {
      controller.expectLateResponse(undefined);
    };
  }, [controller, pending?.update.requestId, wallet.account]);
  useEffect(() => {
    const response = wallet.lateTransaction;
    if (!response) return;
    if (
      !pending ||
      pending.update.hash ||
      pending.update.requestId !== response.id ||
      wallet.account !== pending.account
    ) {
      controller.clearLateTransaction();
      return;
    }
    const scope = claimScope(pending);
    if (response.rejected || response.error) {
      recordSubmission(scope, { ...pending.update, status: "failed" }, pending.primary);
      // The name's card stays when the user has not gone to another name: the step can be
      // sent again without searching.
      settleRefused(scope, pending.primary ?? false, response.error ?? null);
      controller.clearLateTransaction();
      return;
    } else if (response.hash) {
      if (pending.update.status === "unconfirmed" || pending.update.status === "approval")
        autoCheck.current = response.hash;
      recordSubmission(
        scope,
        {
          ...pending.update,
          hash: response.hash,
          status: pending.update.status === "approval" ? "unconfirmed" : pending.update.status,
        },
        pending.primary,
      );
    }
    void refreshName();
    controller.clearLateTransaction();
  }, [wallet.lateTransaction, wallet.account, pending, config, controller, refreshName]);
  // A recorded hash that is not confirmed yet is checked again every 15 seconds for up to five
  // minutes, while the user stays on that name.
  const latestRecover = useRef(recoverPending);
  latestRecover.current = recoverPending;
  const watchedHash = pending?.update.hash;
  const watchedTracked = pending?.trackedHash;
  const watchedStatus = pending?.update.status;
  useEffect(() => {
    if (
      (!watchedHash && !watchedTracked) ||
      (watchedStatus !== "unconfirmed" && watchedStatus !== "pending")
    )
      return;
    const started = Date.now();
    // This run's own flags: a probe that outlives the run does nothing.
    let alive = true;
    let probing = false;
    const first = pendingRef.current;
    if (!first) return;
    const firstScope = claimScope(first);
    /** Still the same claim, the user still on its name, and nothing else running. */
    const stillWatching = (): PendingClaim | null => {
      const now = pendingRef.current;
      if (!alive || !now || claimLock.current || pendingCheck.current) return null;
      if (!sameClaimRequest(claimScope(now), firstScope)) return null;
      if (now.update.hash !== first.update.hash || now.trackedHash !== first.trackedHash)
        return null;
      const { node } = getSelection();
      return node === null || node === firstScope.node ? now : null;
    };
    const timer = setInterval(() => {
      if (Date.now() - started > 5 * 60_000) {
        clearInterval(timer);
        return;
      }
      const watched = stillWatching();
      if (!watched || probing) return;
      probing = true;
      // One cheap look at each recorded hash. The name and its records are read only when one
      // of them has left the pending state, so a long wait costs two requests a round.
      const context = { config, provider };
      const looks: Promise<string>[] = [];
      if (watched.update.hash)
        looks.push(
          checkRegistrationTransaction(watched.name, watched.account, watched.update, context),
        );
      if (watched.trackedHash && watched.trackedHash !== watched.update.hash)
        looks.push(
          checkRegistrationTransaction(
            watched.name,
            watched.account,
            { step: watched.update.step, status: "unconfirmed", hash: watched.trackedHash },
            context,
          ),
        );
      const recover = () => {
        if (stillWatching()) void latestRecover.current(false, true);
      };
      void Promise.all(looks)
        .then((outcomes) => {
          if (outcomes.some((outcome) => outcome !== "pending")) recover();
        }, recover)
        .finally(() => {
          probing = false;
        });
    }, RECHECK_INTERVAL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [watchedHash, watchedTracked, watchedStatus, config, provider]);
  // A claim that has no hash and a saved nonce is re-checked once by itself, after a reload and
  // after a wallet error, so the user lands on the way forward without a tap.
  const autoRecheck = useRef<string | null>(null);
  useEffect(() => {
    if (
      !pending ||
      pending.update.hash ||
      pending.trackedHash ||
      pending.update.nonce !== undefined ||
      pending.nonceBaseline === undefined ||
      pending.update.status !== "unconfirmed" ||
      claiming ||
      checkingPending ||
      wallet.account !== pending.account
    )
      return;
    const scope = claimScope(pending);
    const key = `${scope.requestId}:${pending.update.step}`;
    if (autoRecheck.current === key) return;
    const { node } = getSelection();
    if (node !== null && node !== scope.node) return;
    autoRecheck.current = key;
    void recoverPending(false, true);
  }, [pending, claiming, checkingPending, wallet.account]);
  // A transaction answer that no saved claim was waiting for (the claim was discarded and sent
  // again): the name on screen is read again until its records settle, for up to five minutes.
  const strayAt = wallet.strayAnswerAt;
  useEffect(() => {
    if (strayAt === null) return;
    const started = Date.now();
    void latestRefreshName.current();
    const timer = setInterval(() => {
      if (Date.now() - started > 5 * 60_000) {
        clearInterval(timer);
        return;
      }
      if (!claimLock.current && !pendingRef.current) void latestRefreshName.current();
    }, RECHECK_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [strayAt]);
  // The request the wallet is about to answer gets its id on the saved claim, so an answer that
  // arrives after a reload can settle that claim.
  useEffect(() => {
    const id = wallet.sendRequestId;
    if (
      !id ||
      pending?.update.status !== "approval" ||
      pending.update.hash ||
      pending.update.requestId !== undefined
    )
      return;
    recordClaim(claimScope(pending), { ...pending, update: { ...pending.update, requestId: id } });
  }, [wallet.sendRequestId, pending]);
  // A hash that arrived late is checked at once, unless the user moved to another name.
  useEffect(() => {
    const hash = autoCheck.current;
    if (!hash || pending?.update.hash !== hash || checkingPending) return;
    const { node } = getSelection();
    if (node !== null && node !== claimScope(pending).node) return;
    autoCheck.current = null;
    void recoverPending(false, true);
  }, [pending, checkingPending]);
  useEffect(() => {
    let active = true;
    setNetwork({ ready: false, error: null });
    if (isDeployed(config))
      void assertDeployment({ config, provider })
        .then(() => {
          if (active) setNetwork({ ready: true, error: null });
        })
        .catch((error: unknown) => {
          if (active) setNetwork({ ready: false, error: errorMessage(error) });
        });
    return () => {
      active = false;
    };
  }, [config, provider, networkRevision]);
  useEffect(() => {
    setPending(readPendingClaim(config, wallet.account));
    setUpdateState(null);
    setRecoveryHash("");
    setClaimError(null);
    setCheckingPending(false);
    setUnsent(null);
    setStoppedOpen(false);
    autoCheck.current = null;
    pendingCheck.current = null;
    setClaiming(false);
    claimLock.current = false;
    operation.current?.abort();
    operation.current = null;
  }, [wallet.account, config]);
  useEffect(() => {
    operation.current?.abort();
    setFlow(null);
    setUpdateState(null);
    let active = true;
    setWalletReady(false);
    setWalletError(null);
    if (wallet.provider && wallet.account)
      void controller
        .checkWalletNetwork(wallet.provider, (error) => {
          if (!active) return;
          setWalletReady(false);
          setWalletError(errorMessage(error));
        })
        .then(() => {
          if (active) setWalletReady(true);
        })
        .catch((error: unknown) => {
          if (active) setWalletError(errorMessage(error));
        });
    return () => {
      active = false;
      operation.current?.abort();
    };
  }, [wallet.provider, wallet.account, wallet.revision, config, provider, controller]);
  // One in-memory log cache per config and provider: the first listing reads every block and
  // later refreshes read only the newest ones.
  const logCache = useMemo(() => {
    const cache = new OwnedLogCache();
    // A reload of this tab starts from the scan the page already made.
    cache.restore(readScan(config));
    cache.onChange = (saved) => {
      saveScan(config, saved);
    };
    return cache;
  }, [config, provider]);
  useEffect(() => {
    const abort = new AbortController();
    setNames([]);
    setNamesError(null);
    setNamesUnchecked(0);
    setNamesLoading(false);
    if (wallet.account && network.ready) {
      setNamesLoading(true);
      void listOwnedNames(wallet.account, { config, provider }, knownNames(config), abort.signal, {
        cache: logCache,
        onUnchecked: (count) => {
          if (!abort.signal.aborted) setNamesUnchecked(count);
        },
      })
        .then((items) => {
          if (!abort.signal.aborted) setNames(items);
        })
        .catch((error: unknown) => {
          if (!abort.signal.aborted)
            setNamesError(`Could not read your names: ${errorMessage(error)}`);
        })
        .finally(() => {
          if (!abort.signal.aborted) setNamesLoading(false);
        });
    }
    return () => {
      abort.abort();
    };
  }, [wallet.account, wallet.revision, config, provider, logCache, network.ready, refresh]);

  async function searchName(event: SyntheticEvent): Promise<void> {
    event.preventDefault();
    setFlow(null);
    setClaimError(null);
    setUpdateState(null);
    const result = await refreshName(input);
    if (result) {
      rememberName(config, result.name);
      setRefresh((value) => value + 1);
    }
  }
  // Identity enters through the send response, including a delayed response to that request.
  function recordSubmission(
    scope: ClaimScope,
    update: TransactionUpdate,
    makePrimary = primary,
  ): void {
    const saved = savedClaim(scope.account);
    if (saved && (!sameClaimRequest(claimScope(saved), scope) || saved.update.step !== update.step))
      return;
    const original = saved;
    recordClaim(scope, {
      name: scope.name,
      account: scope.account,
      primary: makePrimary,
      ...(scope.attemptId ? { attemptId: scope.attemptId } : {}),
      ...original,
      update: {
        ...update,
        ...(original?.update.hash ? { hash: original.update.hash } : {}),
        ...(original?.update.nonce !== undefined ? { nonce: original.update.nonce } : {}),
        ...(original?.update.requestId !== undefined
          ? { requestId: original.update.requestId }
          : {}),
      },
    });
  }
  function recordUpdate(
    scope: ClaimScope,
    outcome: Pick<TransactionUpdate, "status" | "message">,
  ): void {
    const saved = savedClaim(scope.account);
    if (!saved || !sameClaimRequest(claimScope(saved), scope)) return;
    const update = { ...saved.update, status: outcome.status };
    delete update.message;
    if (outcome.message !== undefined) update.message = outcome.message;
    recordClaim(scope, { ...saved, update });
  }
  function recordClaim(scope: ClaimScope, next: PendingClaim): void {
    const { name, account, update } = next;
    const saved = savedClaim(account);
    if (saved && !sameClaimRequest(claimScope(saved), scope)) return;
    const visible = isCurrentContext() && controller.getSnapshot().account === account;
    if (activeClaim(scope))
      setUpdateState((previous) => ({
        scope,
        items: [
          ...(previous && sameClaimRequest(previous.scope, scope)
            ? previous.items.filter((item) => item.step !== update.step)
            : []),
          update,
        ],
      }));
    // Settlement refreshes the current selection through the latest wallet context.
    if (update.status !== "approval" && update.status !== "pending") {
      rememberName(config, name);
      void latestRefreshName.current();
      if (visible) setRefresh((value) => value + 1);
    }
    if (transactionOutcomes[update.status].recovery) {
      if (visible) setPending(next);
      savePendingClaim(config, next);
    } else if (
      !transactionInFlight(update) &&
      (update.status === "confirmed" || update.status === "failed")
    ) {
      if (visible) setPending(null);
      savePendingClaim(config, null, account);
    }
  }
  async function claim(target = search, makePrimary = primary): Promise<void> {
    if (
      !target?.setup ||
      (!target.available && target.owner !== wallet.account) ||
      setupComplete(target.setup, makePrimary) ||
      !wallet.account ||
      !wallet.provider ||
      !wallet.transport ||
      claimLock.current ||
      pending
    )
      return;
    claimLock.current = true;
    requestOut.current = false;
    const abort = new AbortController();
    operation.current = abort;
    const name = target.name;
    const account = wallet.account;
    // The wallet checks a request's `from` against the account exactly as it reported it.
    const signer = wallet.accountAsReported ?? account;
    const attemptId = crypto.randomUUID();
    const tapped = Date.now();
    const walletProvider = wallet.provider;
    const scope: ClaimScope = {
      name,
      node: target.node,
      account,
      requestId: attemptId,
      attemptId,
    };
    setClaiming(true);
    setClaimError(null);
    const plan =
      target === search && makePrimary === primary && searchPlan
        ? searchPlan
        : registrationPlan(target.setup, makePrimary);
    setFlow({ ...scope, primary: makePrimary, plan });
    setUpdateState(null);
    rememberName(config, name);
    let currentStep: TransactionUpdate["step"] = "register";
    // The wallet request is the only message that waits for the wallet. The user can stop
    // waiting for it without a reload, and an answer that comes later still settles the claim.
    const guarded: RpcProvider = {
      request: (args) => {
        if (args.method !== "qrl_sendTransaction") return walletProvider.request(args);
        const stopReason = (): Error =>
          abort.signal.reason instanceof Error ? abort.signal.reason : new StoppedWaitingError();
        // A claim that was stopped or replaced sends nothing.
        if (abort.signal.aborted) return Promise.reject(stopReason());
        void recordNonceBaseline(scope, account);
        const call = walletProvider.request(args);
        requestOut.current = true;
        const answered = () => {
          requestOut.current = false;
        };
        call.then(answered, answered);
        return new Promise((resolve, reject) => {
          const stop = () => {
            reject(stopReason());
            // Only the user's stop leaves the earlier request open as far as this page cares.
            const stoppedByUser = abort.signal.reason instanceof StoppedWaitingError;
            if (stoppedByUser) setStoppedOpen(true);
            const closed = () => {
              if (stoppedByUser) setStoppedOpen(false);
            };
            call.then(closed, closed);
            call.then(
              (result) => {
                if (savedClaim(account)?.attemptId !== attemptId) return;
                if (typeof result === "string" && /^0x[0-9a-fA-F]{64}$/.test(result)) {
                  autoCheck.current = result;
                  recordSubmission(
                    scope,
                    { step: currentStep, status: "unconfirmed", hash: result },
                    makePrimary,
                  );
                }
              },
              (error: unknown) => {
                // Only the wallet's own answer settles the claim. A timeout or a lost
                // session leaves the saved request for the recovery box.
                if (!isWalletAnswer(error)) return;
                if (savedClaim(account)?.attemptId !== attemptId) return;
                recordSubmission(scope, { step: currentStep, status: "failed" }, makePrimary);
                settleRefused(
                  scope,
                  makePrimary,
                  isRecord(error) && error.code === 4001 ? null : walletMessage(error),
                );
              },
            );
          };
          if (abort.signal.aborted) {
            stop();
            return;
          }
          abort.signal.addEventListener("abort", stop, { once: true });
          call.then(
            (result) => {
              abort.signal.removeEventListener("abort", stop);
              resolve(result);
            },
            (error: unknown) => {
              abort.signal.removeEventListener("abort", stop);
              // The wallet's answer keeps its JSON-RPC code, which tells a decline from a failure.
              reject(
                error instanceof Error
                  ? error
                  : Object.assign(new Error(errorMessage(error)), {
                      ...(isRecord(error) && isWalletAnswer(error) ? { code: error.code } : {}),
                    }),
              );
            },
          );
        });
      },
    };
    try {
      await registerName(name, {
        config,
        provider,
        wallet: wallet.transport === "relay" ? guarded : walletProvider,
        account: signer,
        transport: wallet.transport,
        primary: makePrimary,
        plan,
        signal: abort.signal,
        // Blocks come about a minute apart; a look every six seconds finds one soon enough.
        pollIntervalMs: RECEIPT_POLL_MS,
        // A relay wallet is asked for block 0 once per pairing; the chain id is read every time.
        ...(wallet.transport === "relay"
          ? {
              checkWalletGenesis: () => {
                controller.wakeForCheck(tapped);
                return controller.verifyWalletGenesis(walletProvider, abort.signal);
              },
            }
          : {}),
        onUpdate: (update) => {
          currentStep = update.step;
          // Preserve the original account's submitted operation after a wallet switch.
          const saved = savedClaim(account);
          if (abort.signal.aborted && saved?.attemptId !== attemptId) return;
          recordSubmission(scope, update, makePrimary);
        },
      });
      abort.signal.throwIfAborted();
      await latestRefreshName.current();
      abort.signal.throwIfAborted();
    } catch (error) {
      if (operation.current === abort && isCurrentContext())
        claimMessage(
          scope,
          abort.signal.reason instanceof StoppedWaitingError
            ? abort.signal.reason.message
            : abort.signal.aborted
              ? "Wallet connection changed. Confirm the current transaction, then continue with the name owner."
              : errorMessage(error),
        );
      await latestRefreshName.current();
    } finally {
      if (operation.current === abort) {
        setClaiming(false);
        claimLock.current = false;
        setRefresh((value) => value + 1);
      }
    }
  }
  // The account's nonce on the page's own node, kept with the claim so that a request which
  // left no hash can be judged later.
  async function readNonce(account: string, tag: "latest" | "pending"): Promise<bigint> {
    const value: unknown = await provider.request({
      method: "qrl_getTransactionCount",
      params: [account, tag],
    });
    if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value))
      throw new Error("The node returned an invalid nonce");
    return BigInt(value);
  }
  async function recordNonceBaseline(scope: ClaimScope, account: string): Promise<void> {
    try {
      const baseline = await readNonce(account, "pending").catch(() =>
        readNonce(account, "latest"),
      );
      const saved = savedClaim(account);
      if (
        !saved ||
        !sameClaimRequest(claimScope(saved), scope) ||
        saved.nonceBaseline !== undefined ||
        saved.update.hash
      )
        return;
      recordClaim(scope, { ...saved, nonceBaseline: `0x${baseline.toString(16)}` });
    } catch {
      /* Without a baseline the page cannot tell whether a request without a hash was sent. */
    }
  }
  /** A claim with no hash: did the wallet send anything since the request left this page? */
  async function checkUnsent(saved: PendingClaim): Promise<RecoveryCheck> {
    try {
      const baseline = BigInt(saved.nonceBaseline ?? "0x0");
      if ((await readNonce(saved.account, "latest")) > baseline) return { status: "moved" };
      return (await readNonce(saved.account, "pending")) > baseline
        ? { status: "pending" }
        : { status: "not sent", open: stoppedOpenRef.current };
    } catch (error) {
      return { status: "error", message: errorMessage(error) };
    }
  }
  function stopWaiting(): void {
    // The page no longer waits for the wallet, and the hint goes with it.
    approvals.reset();
    operation.current?.abort(new StoppedWaitingError(requestOut.current));
  }
  async function continueName(name: string | null, makePrimary: boolean): Promise<void> {
    if (!name || claimLock.current || pending || checkingPending) return;
    const revision = controller.getSnapshot().revision;
    setName(name);
    setPrimary(makePrimary);
    setFlow(null);
    setUpdateState(null);
    setClaimError(null);
    claimCard.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    const result: NameResult | null = await refreshName(name);
    if (!isCurrentContext() || controller.getSnapshot().revision !== revision) return;
    if (result?.owner === wallet.account) await claim(result, makePrimary);
  }
  async function recoverPending(stateOnly = false, quiet = false): Promise<void> {
    if (!pending || pendingCheck.current) return;
    const saved = pending;
    const scope = claimScope(saved);
    const check = { node: scope.node, requestId: crypto.randomUUID() };
    pendingCheck.current = check;
    const revision = controller.getSnapshot().revision;
    const current = () =>
      pendingCheck.current === check &&
      isCurrentContext() &&
      controller.getSnapshot().revision === revision &&
      pendingRef.current !== null &&
      sameClaimRequest(claimScope(pendingRef.current), scope) &&
      pendingRef.current.update.hash === saved.update.hash &&
      pendingRef.current.update.nonce === saved.update.nonce &&
      pendingRef.current.trackedHash === saved.trackedHash;
    setCheckingPending(true);
    setClaimError(null);
    setName(saved.name);
    let result: RecoveryCheck | null = null;
    const trackedChecks = new Map<string, RecoveryCheck>();
    let records: RecoveryRecords | null = null;
    const decide = () =>
      decideRecovery(
        saved,
        {
          original: result,
          tracked: trackedChecks,
        },
        stateOnly,
        records,
      );
    const snapshot = refreshName(saved.name);
    const selection = getSelection();
    const visible = () => current() && getSelection() === selection && activeClaim(scope);
    try {
      await snapshot;
      if (!current()) return;
      const context = { config, provider };
      let decision = decide();
      let appliedUpdate: TransactionUpdate | undefined;
      if (decision.next === "check") {
        const checkTransaction = async (update: TransactionUpdate): Promise<RecoveryCheck> => {
          try {
            return {
              status: await checkRegistrationTransaction(
                saved.name,
                saved.account,
                update,
                context,
              ),
            };
          } catch (error) {
            return {
              status:
                error instanceof TransactionMismatchError
                  ? "mismatched"
                  : error instanceof RevertedTransactionError
                    ? "reverted"
                    : "error",
              message: errorMessage(error),
            };
          }
        };
        const trackedHash = saved.trackedHash;
        if (trackedHash && trackedHash.toLowerCase() !== saved.update.hash?.toLowerCase()) {
          // A separate hash can refresh records. Settlement still requires the original
          // receipt or proof that its sender's nonce was consumed, checked by the SDK.
          const trackedResult = await checkTransaction({
            step: saved.update.step,
            status: "unconfirmed",
            hash: trackedHash,
          });
          if (!current()) return;
          trackedChecks.set(trackedHash.toLowerCase(), trackedResult);
          rememberName(config, saved.name);
          setRefresh((value) => value + 1);
        }
        // Without a saved nonce baseline (an extension claim, or one saved before the baseline
        // existed) the earlier check applies.
        result =
          saved.update.hash || saved.update.nonce !== undefined || saved.nonceBaseline === undefined
            ? await checkTransaction(saved.update)
            : await checkUnsent(saved);
        if (!current()) return;
        setUnsent(
          result.status === "not sent" || result.status === "moved" ? scope.requestId : null,
        );
        decision = decide();
      }
      if (decision.next === "read") {
        for (const update of decision.updates) {
          recordUpdate(scope, update);
          appliedUpdate = update;
        }
        try {
          records = {
            status: "read",
            state: await readRegistrationState(saved.name, saved.account, context),
          };
        } catch (error) {
          records = { status: "error", message: errorMessage(error) };
        }
        if (!current()) return;
        decision = decide();
      }
      const trackedResult = saved.trackedHash
        ? trackedChecks.get(saved.trackedHash.toLowerCase())
        : undefined;
      claimMessage(
        scope,
        decision.showFinished
          ? null
          : trackedResult && "message" in trackedResult
            ? `Tracked transaction: ${trackedResult.message}`
            : quiet && decision.message?.startsWith("Confirmation is still pending")
              ? null
              : decision.message,
      );
      if (decision.next !== "delete") {
        for (const update of decision.updates)
          if (update.status !== appliedUpdate?.status || update.message !== appliedUpdate.message)
            recordUpdate(scope, update);
        return;
      }
      const failed = decision.updates.find((update) => update.status === "failed");
      if (visible()) {
        if (!failed) setUpdateState({ scope, items: decision.updates });
        // A recovered one-transaction claim is drawn as the plan that ran.
        const recoveredClaim =
          saved.update.step === "claim" &&
          decision.updates.some((update) => update.step === "claim");
        const separatePrimary =
          (saved.primary ?? false) &&
          !(records?.status === "read" && records.state.complete.primary);
        const recoveredPlan: RegistrationPlan = [
          { step: "claim", required: true },
          ...(separatePrimary ? [{ step: "primary" as const, required: true }] : []),
        ];
        setFlow({
          ...scope,
          primary: saved.primary ?? false,
          ...(recoveredClaim ? { plan: recoveredPlan } : {}),
        });
        setPrimary(saved.primary ?? false);
      }
      if (failed) {
        recordUpdate(scope, failed);
        return;
      }
      rememberName(config, saved.name);
      savePendingClaim(config, decision.pending, saved.account);
      setPending(decision.pending);
      setRefresh((value) => value + 1);
    } catch (error) {
      if (current()) claimMessage(scope, errorMessage(error));
    } finally {
      await latestRefreshName.current();
      if (pendingCheck.current === check) {
        pendingCheck.current = null;
        setCheckingPending(false);
      }
    }
  }
  function discardPending(): void {
    if (!pending) return;
    // An unanswered earlier request holds the wallet connection's queue until the page reloads.
    const reload = stoppedOpenRef.current;
    approvals.reset();
    savePendingClaim(config, null, pending.account);
    setPending(null);
    setUpdateState(null);
    setUnsent(null);
    void refreshName(pending.name);
    setName(pending.name);
    setPrimary(pending.primary ?? false);
    claimMessage(
      claimScope(pending),
      unsent === claimScope(pending).requestId
        ? "Ready. You can send this step again."
        : "Pending state discarded. Name availability is being checked before continuing.",
    );
    if (reload) controller.reloadPage();
  }
  async function lookUp(event: SyntheticEvent): Promise<void> {
    event.preventDefault();
    const query = lookupInput.trim();
    const generation = ++lookupGeneration.current;
    setLookup(null);
    setLookupError(null);
    if (!query) {
      setLooking(false);
      return;
    }
    setLooking(true);
    try {
      await assertNetwork(provider, config);
      const resolution = { registry: requireContract(config, "QNSRegistry"), provider };
      let result: { label: string; value: string };
      if (/^(?:[Qq]|0x)[0-9a-fA-F]{128}$/.test(query)) {
        const address = canonicalAddress(query);
        const name = await verifyReverse(address, resolution);
        result = { label: "Primary name", value: name ?? "No verified primary name" };
      } else {
        const name = query.includes(".") ? normalize(query) : registrationName(query).name;
        const address = await resolveName(name, resolution);
        result = { label: name, value: address ?? "No address record" };
      }
      if (generation === lookupGeneration.current) setLookup(result);
    } catch (error) {
      if (generation === lookupGeneration.current) setLookupError(errorMessage(error));
    } finally {
      if (generation === lookupGeneration.current) setLooking(false);
    }
  }
  const owned = search?.owner !== null && search?.owner === wallet.account;
  const canClaim = search && (search.available || owned);
  // Without an account the plan still follows from the network and the name.
  const searchPlan = search?.setup
    ? registrationPlan(search.setup, primary)
    : search?.controller
      ? controllerPlan(search.controller, primary)
      : null;
  const approvalPlan = claiming ? flow?.plan : searchPlan;
  const showApprovals = claiming || (canClaim && !setupComplete(search.setup, primary));
  const deployed = isDeployed(config);
  const selection = getSelection();
  const recovery = pending ? { ...claimScope(pending), primary: pending.primary ?? false } : null;
  const tracked =
    flow?.node === selection.node
      ? flow
      : recovery && (selection.requestId === 0 || recovery.node === selection.node)
        ? recovery
        : null;
  const updates =
    tracked && updateState && sameClaimRequest(tracked, updateState.scope) ? updateState.items : [];
  const showProgress = deployed && (tracked ?? (search && canClaim));
  const progress = {
    name:
      tracked?.name ??
      search?.name ??
      readErrorName ??
      (selection.input !== null && selection.node !== null
        ? registrationName(selection.input).name
        : ""),
    config,
    primary: tracked?.primary ?? primary,
    state: search && (!tracked || tracked.name === search.name) ? search.setup : null,
    updates:
      updates.length > 0
        ? updates
        : pending && tracked && sameClaimRequest(tracked, claimScope(pending))
          ? [
              {
                ...pending.update,
                status:
                  pending.update.status === "approval"
                    ? ("unconfirmed" as const)
                    : pending.update.status,
              },
            ]
          : [],
    running: claiming,
    explorerTxBase: site.explorerTxBase,
    connected: wallet.account !== null,
    searching,
    searchError,
    ...(search && !search.setup && !tracked && searchPlan ? { plan: searchPlan } : {}),
    // The plan that ran stays on screen with its results. A one-transaction claim would
    // otherwise be drawn as the five steps of a name that is already owned.
    ...(flow?.plan && (claiming || (tracked === flow && updates.length > 0 && ranClaim(flow.plan)))
      ? { plan: flow.plan }
      : {}),
  };

  const approvalDetails = showApprovals && (
    <dl>
      <Row label={site.registrationRow.label}>{site.registrationRow.value}</Row>
      {approvalPlan && (
        <>
          <Row label="Network fee">Each approval costs a small fee in Quanta.</Row>
          <Row label="Wallet approvals">
            {remainingApprovals(approvalPlan, claiming ? updates : [])} remaining
          </Row>
        </>
      )}
    </dl>
  );

  const summaryShown = deployed && (Boolean(showProgress) || !search || !wallet.account);
  const approvalsLeft =
    showApprovals && approvalPlan
      ? remainingApprovals(approvalPlan, claiming ? updates : [])
      : null;
  const tickBox = showApprovals && approvalPlan && (
    <>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={primary}
          disabled={claiming || pending !== null || checkingPending}
          onChange={(event) => {
            setPrimary(event.target.checked);
            setFlow(null);
            setUpdateState(null);
          }}
        />
        <span>Use as my primary name</span>
      </label>
      <p className="muted text-sm">Your primary name appears when someone looks up your address.</p>
    </>
  );
  const claimButton = search
    ? wallet.account
      ? canClaim &&
        !setupComplete(search.setup, primary) && (
          <button
            className="w-full mt-5"
            aria-describedby={summaryShown ? "claim-summary" : undefined}
            disabled={
              !canClaim ||
              !search.setup ||
              !walletReady ||
              claiming ||
              pending !== null ||
              !network.ready
            }
            onClick={() => {
              void claim();
            }}
          >
            {claiming ? "Claim in progress..." : owned ? "Complete name setup" : "Claim name"}
          </button>
        )
      : canClaim && (
          <button
            className="w-full mt-5"
            aria-describedby={summaryShown ? "claim-summary" : undefined}
            onClick={() => {
              setPicker(true);
            }}
          >
            Connect wallet to claim
          </button>
        )
    : null;
  /** The one place that holds what decides a claim: the tick box and the button. */
  const claimActionBlock =
    search || tickBox ? (
      <div className="claim-action" role="group" aria-label="Claim this name">
        {search && (
          <p className="claim-action-status">
            {search.available
              ? `${search.name} is available.`
              : owned
                ? `${search.name} is registered to you.`
                : `${search.name} is already registered.`}
          </p>
        )}
        {tickBox}
        {claimButton}
        {approvalsLeft !== null && (
          <p className="muted text-sm claim-action-count">
            {approvalsLeft} wallet {approvalsLeft === 1 ? "approval" : "approvals"} remaining.
          </p>
        )}
      </div>
    ) : null;
  // On a wide dedicated page the block sits under the big name. It is one element: it moves
  // there and back with the screen width.
  const claimAction =
    claimActionBlock && wideHero && actionSlot
      ? createPortal(claimActionBlock, actionSlot)
      : claimActionBlock;

  const walletNeedsAttention =
    Boolean(wallet.error) ||
    Boolean(walletError) ||
    (wallet.transport === "extension" && !wallet.account && !wallet.busy);
  /** Wallet failures and the controls that recover from them. */
  const walletProblems = (
    <>
      {wallet.transport === "extension" && !wallet.account && !wallet.busy && (
        <button
          className="text-button"
          onClick={() => {
            void controller.connectExtension();
          }}
        >
          Connect again
        </button>
      )}
      {wallet.error && <Message error>{wallet.error}</Message>}
      {walletError && (
        <>
          <Message error>{walletError}</Message>
          <button
            className="text-button"
            onClick={() => {
              void controller.reconnect();
            }}
          >
            Reconnect wallet
          </button>
        </>
      )}
    </>
  );
  const connectionBody = (
    <>
      <dl>
        <Row label="Network">
          {site.networkLabels[config.network] ??
            (config.network === "qrl2-kurtosis-local" ? "Local QRL devnet" : config.network)}
          {site.operator && (
            <>
              <br />
              <span className="muted">{site.operator}</span>
            </>
          )}
        </Row>
        <Row label="Chain ID">{config.chainId}</Row>
        <Row label="QNS">
          {!deployed ? "Deployment pending" : network.ready ? "Ready" : "Checking deployment"}
        </Row>
        <Row label="Wallet">{wallet.account ? "Connected" : wallet.status}</Row>
        {wallet.account && (
          <Row label="Account" mono>
            {wallet.accountAsReported ?? wallet.account}
          </Row>
        )}
      </dl>
      {!site.dedicated && walletProblems}
    </>
  );
  const connection = (
    <section className="context-panel">
      <h2>Your connection</h2>
      {connectionBody}
    </section>
  );

  const shownLabel = figureLabel(input);
  const nameInput = (
    <input
      id="name"
      autoComplete="off"
      spellCheck={false}
      placeholder={site.dedicated ? "alice" : "alice.qrl"}
      value={input}
      disabled={claiming}
      onChange={(event) => {
        // The dedicated site shows a fixed .qrl suffix next to the field.
        setName(event.target.value);
        void refreshName(null);
        setFlow(null);
        setUpdateState(null);
      }}
    />
  );

  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <ApprovalHint />
      <header className="site-header">
        <a href={site.brand.href} className="wordmark" aria-label={site.brand.label}>
          {site.brand.mark && <img src={site.brand.mark} alt="" width="26" height="26" />}
          {site.brand.name}
          <span>{site.brand.suffix}</span>
        </a>
        <nav aria-label="Main navigation">
          <a href="#register">Register</a>
          <a href="#names">My names</a>
          <a href="#lookup">Look up</a>
          {site.dedicated && <a href="#about">About</a>}
        </nav>
        <button
          className={wallet.account ? "secondary connected" : "secondary"}
          disabled={(wallet.busy && wallet.transport !== "extension") || claiming}
          onClick={() => {
            if (wallet.account || wallet.transport === "extension") void controller.disconnect();
            else {
              window.dispatchEvent(new Event("eip6963:requestProvider"));
              setPicker(true);
            }
          }}
        >
          {wallet.account || wallet.transport === "extension"
            ? "Disconnect"
            : wallet.busy
              ? "Connecting..."
              : "Connect wallet"}
        </button>
      </header>
      {site.dedicated && walletNeedsAttention && (
        <div className="wallet-notice">{walletProblems}</div>
      )}
      <main id="main" className={site.dedicated ? "page hero" : "page"}>
        <div className="intro">
          <p className="eyebrow">QRL NAME SERVICE</p>
          <h1>
            Your name on <span>QRL</span>
          </h1>
          {site.dedicated ? (
            <>
              <p className="intro-copy">Search for a .qrl name and claim it from your wallet.</p>
              {site.heroLine && <p className="hero-line">{site.heroLine}</p>}
            </>
          ) : (
            <p className="intro-copy">
              One readable name for your QRL address.
              <br className="hidden sm:block" /> Find yours and make it your own.
            </p>
          )}
        </div>
        <div className="workspace">
          <div className="main-column">
            <section
              ref={claimCard}
              id="register"
              className="panel"
              aria-labelledby="register-title"
            >
              <div className="section-heading">
                <p className="eyebrow">{site.dedicated ? "REGISTER" : "01 / REGISTER"}</p>
                <h2 id="register-title">Find your .qrl name</h2>
                <p>Use letters, numbers and hyphens.</p>
              </div>
              {summaryShown && (
                <ClaimSummary
                  {...progress}
                  id="claim-summary"
                  quiet={site.dedicated && !search && !showProgress}
                />
              )}
              {!deployed && (
                <Message>
                  QNS deployment is pending on this network. Search and registration will open when
                  it is ready.
                </Message>
              )}
              {deployed && !network.ready && !network.error && (
                <Message>Checking the QNS deployment...</Message>
              )}
              {network.error && (
                <>
                  <Message error>{network.error}</Message>
                  <button
                    className="text-button"
                    onClick={() => {
                      setNetworkRevision((value) => value + 1);
                      void refreshName();
                    }}
                  >
                    Retry network check
                  </button>
                </>
              )}
              <form
                onSubmit={(event) => {
                  void searchName(event);
                }}
              >
                <label htmlFor="name">Name</label>
                <div className="search-controls">
                  {site.dedicated ? (
                    <div className="name-field">
                      {nameInput}
                      <span className="name-suffix" aria-hidden="true">
                        .qrl
                      </span>
                    </div>
                  ) : (
                    nameInput
                  )}
                  <button disabled={!network.ready || searching || claiming || !input}>
                    {searching ? "Searching..." : "Search"}
                  </button>
                </div>
              </form>
              {searchError && <Message error>{searchError}</Message>}
              {claimAction}
              {!search && approvalDetails}
              {search && (
                <div className="search-result">
                  <dl>
                    <Row label="Name">{search.name}</Row>
                    <Row label="Availability">
                      {search.available ? "Available" : owned ? "Owned by you" : "Registered"}
                    </Row>
                    {search.owner && (
                      <Row label="Owner" mono>
                        {search.owner}
                      </Row>
                    )}
                    {search.setup?.resolverStatus === "unusable" && (
                      <Row label="Records">Resolver not usable</Row>
                    )}
                  </dl>
                  {approvalDetails}
                </div>
              )}
              {showProgress && (
                <ClaimProgress
                  {...progress}
                  walletLink={claiming ? controller.approvalLink() : null}
                  checkLink={claiming && wallet.checking ? controller.approvalLink() : null}
                  computerRelay={claiming && wallet.transport === "relay" && !controller.onPhone()}
                  onStop={
                    claiming &&
                    wallet.transport === "relay" &&
                    (wallet.checking || updates.some((u) => u.status === "approval"))
                      ? stopWaiting
                      : undefined
                  }
                />
              )}
              {claimError && (
                <>
                  {claimError.scope.node !== selection.node && (
                    <p className="muted text-sm">Claim update for {claimError.scope.name}</p>
                  )}
                  <Message error>{claimError.message}</Message>
                </>
              )}
              {pending && !claiming && (
                <div className="pending">
                  <Message>
                    Check the pending transaction for {pending.name} before continuing.
                  </Message>
                  {pending.update.hash && (
                    <a
                      href={explorerTxUrl(site.explorerTxBase, pending.update.hash)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      View transaction
                    </a>
                  )}
                  {pending.trackedHash && (
                    <a
                      href={explorerTxUrl(site.explorerTxBase, pending.trackedHash)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      View tracked transaction
                    </a>
                  )}
                  {((pending.update.hash === "" ? undefined : pending.update.hash) ??
                    pending.trackedHash) && (
                    <button
                      className="secondary mt-4 w-full"
                      disabled={checkingPending}
                      onClick={() => {
                        void recoverPending();
                      }}
                    >
                      {checkingPending ? "Checking..." : "Check confirmation"}
                    </button>
                  )}
                  <p className="muted text-sm">
                    You can check the name directly after a cancellation or speed-up, or enter the
                    transaction hash from wallet activity.
                  </p>
                  <label htmlFor="recovery-hash" className="mt-4">
                    Transaction hash
                  </label>
                  <input
                    id="recovery-hash"
                    value={recoveryHash}
                    onChange={(event) => {
                      setRecoveryHash(event.target.value);
                    }}
                    placeholder="0x..."
                  />
                  <button
                    className="secondary mt-4 w-full"
                    disabled={checkingPending || !/^0x[0-9a-fA-F]{64}$/.test(recoveryHash)}
                    onClick={() => {
                      const next = { ...pending, trackedHash: recoveryHash };
                      setPending(next);
                      savePendingClaim(config, next);
                    }}
                  >
                    Track transaction
                  </button>
                  <button
                    className="secondary mt-4 w-full"
                    disabled={checkingPending}
                    onClick={() => {
                      void recoverPending(true);
                    }}
                  >
                    Re-check name state
                  </button>
                  <p className="muted text-sm">
                    Discarding browser state leaves submitted transactions on the network. Cancel an
                    outstanding approval in your wallet before retrying.
                  </p>
                  {unsent === claimScope(pending).requestId && stoppedOpen && (
                    <button
                      className="mt-4 w-full"
                      disabled={checkingPending}
                      onClick={() => {
                        controller.reloadPage();
                      }}
                    >
                      Reload this page
                    </button>
                  )}
                  {unsent === claimScope(pending).requestId && !stoppedOpen && (
                    <>
                      {controller.requestStillOpen(pending.update.requestId) && (
                        <p className="muted text-sm">
                          If your wallet still shows the earlier request, reject it there first.
                        </p>
                      )}
                      <button
                        className="mt-4 w-full"
                        disabled={checkingPending}
                        onClick={discardPending}
                      >
                        Claim again
                      </button>
                    </>
                  )}
                  <button
                    className="text-button mt-4"
                    disabled={checkingPending}
                    onClick={discardPending}
                  >
                    Discard pending state
                  </button>
                </div>
              )}
            </section>
            {site.dedicated && (
              <div className="hero-side">
                <HeroFigure label={shownLabel} />
                <div className="claim-action-slot" ref={setActionSlot} />
              </div>
            )}
            {site.dedicated && !search && !searching && !searchError && !showProgress && (
              <HowItWorks />
            )}
            <section id="names" className="panel" aria-labelledby="names-title">
              <div className="section-heading">
                <p className="eyebrow">{site.dedicated ? "YOUR NAMES" : "02 / YOUR NAMES"}</p>
                <h2 id="names-title">My names</h2>
              </div>
              {config.deploymentBlock === undefined && (
                <Message>
                  The registry deployment block is unknown. My names scans from block 1 and may be
                  incomplete.
                </Message>
              )}
              {!wallet.account ? (
                <p className="muted">Connect your wallet to see the names you own.</p>
              ) : !network.ready ? (
                <p className="muted">Names will appear when QNS is available.</p>
              ) : (
                <>
                  <button
                    className="text-button"
                    disabled={namesLoading}
                    onClick={() => {
                      logCache.clear();
                      setRefresh((value) => value + 1);
                      void refreshName();
                    }}
                  >
                    Refresh names
                  </button>
                  {namesLoading && <Message>Reading your names...</Message>}
                  {namesError && <Message error>{namesError}</Message>}
                  {!namesLoading && !namesError && names.length === 0 && (
                    <p className="muted mt-4">You do not own any .qrl names yet.</p>
                  )}
                  {!namesLoading && !namesError && namesUnchecked > 0 && (
                    <p className="muted mt-4">{uncheckedNotice(namesUnchecked)}</p>
                  )}
                  <ul className="owned-names">
                    {names.map((name) => {
                      const addressReady = name.records?.address === wallet.account;
                      const recordsReady =
                        name.records?.resolverStatus === "usable" &&
                        addressReady &&
                        name.records.resolver === config.contracts.QRLPublicResolver &&
                        name.records.spelling === name.name;
                      return (
                        <li key={name.node}>
                          <dl>
                            <Row label="Name">{name.name ?? "Unknown name"}</Row>
                            {!name.name && (
                              <Row label="Name hash" mono>
                                {name.node}
                              </Row>
                            )}
                            <Row label="State">{ownedNameStatus(name, wallet.account, config)}</Row>
                            {name.name !== null && name.primary === false && (
                              <Row label="Primary name">Not set as primary</Row>
                            )}
                          </dl>
                          {name.records === null ? (
                            <button
                              className="text-button"
                              disabled={namesLoading}
                              onClick={() => {
                                logCache.clear();
                                setRefresh((value) => value + 1);
                                if (readErrorName === name.name) void refreshName();
                              }}
                            >
                              Retry name records
                            </button>
                          ) : name.name ? (
                            (!recordsReady || !name.primary) && (
                              <button
                                className="text-button"
                                disabled={
                                  claiming ||
                                  checkingPending ||
                                  pending !== null ||
                                  !walletReady ||
                                  readErrorName === name.name
                                }
                                onClick={() => {
                                  void continueName(name.name, recordsReady);
                                }}
                              >
                                {recordsReady ? "Make primary name" : "Finish name setup"}
                              </button>
                            )
                          ) : (
                            <p className="muted text-sm">
                              If you know the name, search it above to finish its setup.
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </section>
            <section id="lookup" className="panel" aria-labelledby="lookup-title">
              <div className="section-heading">
                <p className="eyebrow">{site.dedicated ? "LOOK UP" : "03 / LOOK UP"}</p>
                <h2 id="lookup-title">Find an address or name</h2>
                <p>Primary names are checked against their address record.</p>
              </div>
              <form
                onSubmit={(event) => {
                  void lookUp(event);
                }}
              >
                <label htmlFor="lookup-input">Name or QRL address</label>
                <input
                  id="lookup-input"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="alice.qrl or Q..."
                  value={lookupInput}
                  onChange={(event) => {
                    setLookupInput(event.target.value);
                    setLookup(null);
                    setLookupError(null);
                    setLooking(false);
                    lookupGeneration.current++;
                  }}
                />
                <button
                  className="secondary mt-4"
                  disabled={!network.ready || looking || !lookupInput.trim()}
                >
                  {looking ? "Looking up..." : "Look up"}
                </button>
              </form>
              {lookupError && <Message error>{lookupError}</Message>}
              {lookup && (
                <dl className="mt-5" aria-live="polite">
                  <Row label={lookup.label} mono>
                    {lookup.value}
                  </Row>
                </dl>
              )}
            </section>
            {site.dedicated && <WhereItWorks name={`${shownLabel}.qrl`} />}
            {site.dedicated && <About site={site} network={connectionBody} />}
          </div>
          <aside className="side-column">
            {!site.dedicated && connection}
            {!site.dedicated && (
              <section className="context-panel guide">
                <h2>Claim it. Use it.</h2>
                <ol>
                  <li>
                    <span>1</span>
                    <div>
                      <h3>Choose a name</h3>
                      <p>Names are claimed on a first-come basis.</p>
                    </div>
                  </li>
                  <li>
                    <span>2</span>
                    <div>
                      <h3>Approve the steps</h3>
                      <p>Claim your name, select its resolver and save your records.</p>
                    </div>
                  </li>
                  <li>
                    <span>3</span>
                    <div>
                      <h3>Share your .qrl</h3>
                      <p>Your name is ready after every step confirms.</p>
                    </div>
                  </li>
                </ol>
                <p className="alpha-note">
                  Testnet alpha. Names have no renewal period. This network is for testing.
                </p>
              </section>
            )}
          </aside>
        </div>
      </main>
      {site.dedicated ? (
        <SiteFooter site={site} />
      ) : (
        <footer>
          <span>QNS / QRL Name Service</span>
          <a href={site.links.source} target="_blank" rel="noreferrer">
            {site.links.sourceLabel}
          </a>
          {site.links.footer.map((link) => (
            <a key={link.href} href={link.href} target="_blank" rel="noreferrer">
              {link.label}
            </a>
          ))}
        </footer>
      )}
      {picker && (
        <WalletPicker
          prompt={site.dedicated ? "Choose a wallet." : "Choose how to use MyQRLWallet."}
          controller={controller}
          onClose={() => {
            setPicker(false);
          }}
        />
      )}
      {wallet.uri && (
        <Suspense fallback={<Message>Opening pairing...</Message>}>
          <PairingModal uri={wallet.uri} status={wallet.status} wallet={controller} />
        </Suspense>
      )}
    </>
  );
}

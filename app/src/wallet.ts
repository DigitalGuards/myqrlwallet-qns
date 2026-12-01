// Extension sessions and relay connections follow myqrlwallet-connect.
import {
  attemptWalletRedirect,
  isCurrentQrlAddress,
  isMobileBrowser,
  QRLConnect,
  type QRLConnectOptions,
} from "@qrlwallet/connect";
import {
  assertChainId,
  assertGenesis,
  assertNetwork,
  canonicalAddress,
  GenesisMismatchError,
  type NetworkConfig,
  type RpcProvider,
} from "@qns/sdk";
import { errorMessage, isRecord, isWalletAnswer } from "./rpc";
import {
  createExtensionSession,
  type ExtensionSession,
  type ExtensionSessionState,
} from "@qrlwallet/connect-ui/extension";
import { createApprovalRequests, isApprovalMethod } from "@qrlwallet/connect-ui/flow";
import { approvalWalletFor, type ApprovalWallet } from "@qrlwallet/connect-ui/wallets";

// The wallet requests that wait for the user, counted where they are sent: a
// request is open from the moment it goes to the wallet until the wallet
// answers. A prompt can sit unseen behind the wallet's toolbar icon or on a
// paired device, and the page's hint names the wallet to open.
export const approvals = createApprovalRequests();
let approvalWallet: ApprovalWallet | null = null;
const approvalWalletListeners = new Set<() => void>();
/** The wallet the newest counted request went to. */
export const currentApprovalWallet = (): ApprovalWallet | null => approvalWallet;
/** Calls `listener` whenever that wallet changes. Returns the unsubscribe function. */
export function subscribeApprovalWallet(listener: () => void): () => void {
  approvalWalletListeners.add(listener);
  return () => {
    approvalWalletListeners.delete(listener);
  };
}
const RELAY_APPROVAL_WALLET: ApprovalWallet = { name: "MyQRLWallet", icon: null, kind: "paired" };
function counted<T>(wallet: ApprovalWallet, method: string, send: () => Promise<T>): Promise<T> {
  if (!isApprovalMethod(method)) return send();
  if (approvalWallet !== wallet) {
    approvalWallet = wallet;
    for (const listener of [...approvalWalletListeners]) listener();
  }
  return approvals.track(send);
}

type Handler = (payload?: unknown) => void;
type WalletEvent =
  | "connect"
  | "accountsChanged"
  | "chainChanged"
  | "disconnect"
  | "statusChanged"
  | "late_response"
  // Raised by this page's relay wrapper: the id of the newest wallet transaction request, or
  // null when a new one starts.
  | "request_id";
export interface WalletProvider extends RpcProvider {
  listen(event: WalletEvent, handler: Handler): () => void;
}
export interface Relay extends WalletProvider {
  getConnectionURI(): Promise<string>;
  newConnection(): Promise<string>;
  disconnect(): Promise<void>;
  hasStoredSession(): boolean;
  getAccounts(): string[];
  isConnected(): boolean;
  /** The relay channel of the pairing; empty before one exists. */
  getChannelId(): string;
  /** True while the wallet app is in the relay channel (an app in the background is not). */
  isWalletPresent(): boolean;
  /** The address that brings the wallet app forward, or null before a channel exists. */
  walletWakeUri(): string | null;
}

/** The library's wake address: query only, never a path (the app maps paths to screens). */
export function wakeUriFor(channelId: unknown): string | null {
  return typeof channelId === "string" && channelId.length > 0
    ? `qrlconnect://?wake=${encodeURIComponent(channelId)}`
    : null;
}

/** How long after a request leaves the page may bring the wallet app forward. */
export const WAKE_DELAY_MS = 800;

/**
 * Ids of the transaction requests the connect library keeps in storage until they are answered.
 * The library gives the page no other way to learn the id of a request it sent. The record is
 * written as `[{ id, method, ts }]` under the session key plus ":inflight" (pinned by a test
 * against the real library).
 */
export function inflightSendIds(storageKey: string | undefined): string[] {
  if (!storageKey) return [];
  try {
    const value: unknown = JSON.parse(localStorage.getItem(`${storageKey}:inflight`) ?? "[]");
    if (!Array.isArray(value)) return [];
    const ids: string[] = [];
    const records: unknown[] = value;
    for (const record of records)
      if (
        isRecord(record) &&
        record.method === "qrl_sendTransaction" &&
        typeof record.id === "string" &&
        record.id.length > 0
      )
        ids.push(record.id);
    return ids;
  } catch {
    return [];
  }
}
const ID_DISCOVERY_DELAYS_MS = [0, 50, 150, 400, 1000, 2500, 6000];

export function createRelay(
  options: QRLConnectOptions,
  phone: PhoneHandoff = devicePhoneHandoff,
): Relay {
  const qrl = new QRLConnect(options);
  const requestIdListeners = new Set<Handler>();
  const announceId = (id: string | null): void => {
    for (const listener of [...requestIdListeners]) listener(id);
  };
  const wakeUri = (): string | null => wakeUriFor(qrl.getChannelId());
  /** Finds the id the library gave the request just sent, from its stored in-flight record. */
  function discoverId(known: Set<string>, open: () => boolean, step = 0): void {
    const delay = ID_DISCOVERY_DELAYS_MS[step];
    if (delay === undefined) return;
    setTimeout(() => {
      const fresh = inflightSendIds(options.storageKey).filter((id) => !known.has(id));
      if (fresh.length > 0) announceId(fresh[fresh.length - 1] ?? null);
      else if (open()) discoverId(known, open, step + 1);
    }, delay);
  }
  return {
    request: (args) => {
      const send = args.method === "qrl_sendTransaction";
      // The library brings the wallet forward only while the wallet is away from the channel.
      // This page does it for a wallet that is present, so one request never causes two moves.
      const wakeHere = send && phone.isPhone() && qrl.isConnected() && qrl.isWalletPresent();
      const known = new Set(send ? inflightSendIds(options.storageKey) : []);
      let open = true;
      const call = counted(RELAY_APPROVAL_WALLET, args.method, () => qrl.request(args));
      if (send) {
        announceId(null);
        discoverId(known, () => open);
        const done = () => {
          open = false;
        };
        call.then(done, done);
        if (wakeHere)
          setTimeout(() => {
            const uri = wakeUri();
            if (open && uri && document.visibilityState === "visible")
              void phone.open(uri).catch(() => false);
          }, WAKE_DELAY_MS);
      }
      return call;
    },
    getConnectionURI: () => qrl.getConnectionURI(),
    newConnection: () => qrl.newConnection(),
    disconnect: () => qrl.disconnect(),
    hasStoredSession: () => qrl.hasStoredSession(),
    getAccounts: () => qrl.getAccounts(),
    isConnected: () => qrl.isConnected(),
    getChannelId: () => {
      const id: unknown = qrl.getChannelId();
      return typeof id === "string" ? id : "";
    },
    isWalletPresent: () => qrl.isWalletPresent(),
    walletWakeUri: wakeUri,
    listen(event, handler) {
      if (event === "request_id") {
        requestIdListeners.add(handler);
        return () => {
          requestIdListeners.delete(handler);
        };
      }
      qrl.on(event, handler);
      return () => {
        qrl.off(event, handler);
      };
    },
  };
}

export function requireAccount(value: unknown): string {
  if (!Array.isArray(value) || value.length !== 1)
    throw new Error("Select one QRL 2.0 account in your wallet");
  return canonicalAddress(value[0]);
}

/**
 * The account exactly as the wallet reported it (QIP-55 mixed case). The relay SDK compares a
 * request's `from` with this string exactly, so requests carry it unchanged. The lower-case form
 * from requireAccount is for comparisons, storage keys and chain reads.
 */
export function reportedAccount(value: unknown): string {
  requireAccount(value);
  const first: unknown = Array.isArray(value) ? value[0] : undefined;
  if (typeof first !== "string") throw new Error("Select one QRL 2.0 account in your wallet");
  return first;
}

export interface WalletChoice {
  id: string;
  name: string;
  provider: WalletProvider;
}
export interface WalletState {
  choices: WalletChoice[];
  /** Lower-case canonical form, for comparisons, storage keys and chain reads. */
  account: string | null;
  /** The account as the wallet reported it; wallet requests and the page show this form. */
  accountAsReported: string | null;
  provider: WalletProvider | null;
  transport: "extension" | "relay" | null;
  uri: string | null;
  status: string;
  error: string | null;
  busy: boolean;
  revision: number;
  lateTransaction: {
    id: string | number;
    hash: string | null;
    rejected: boolean;
    /** The wallet's answer was an error other than a decline. */
    error?: string;
  } | null;
  /** Id of the newest transaction request sent to the wallet; null until the library has one. */
  sendRequestId: string | null;
  /** The pairing check waits on the wallet. */
  checking: boolean;
  /** When a transaction hash arrived that no saved claim was waiting for; null before. */
  strayAnswerAt: number | null;
}

/** The user stopped waiting for a wallet request. */
export class StoppedWaitingError extends Error {
  /** `requested` is true when a transaction request is already out in the wallet. */
  constructor(requested = true) {
    super(
      requested
        ? "Stopped waiting for your wallet. If you approved the request there, press Re-check name state."
        : "Stopped waiting for your wallet. You can start the claim again.",
    );
    this.name = "StoppedWaitingError";
  }
}

/** The wallet did not answer a read in time (its app is probably in the background). */
export class WalletUnansweredError extends Error {
  constructor() {
    super("Your wallet did not answer. Open the MyQRLWallet app, then try again.");
    this.name = "WalletUnansweredError";
  }
}
/** How long the pairing check waits for the wallet before it gives up. */
export const GENESIS_DEADLINE_MS = 15_000;

/** What a remembered genesis check is bound to. Any change makes it void. */
interface NetworkProof {
  channel: string;
  chainId: number;
  genesis: string | null;
  account: string;
}
const sameProof = (left: NetworkProof, right: NetworkProof): boolean =>
  left.channel === right.channel &&
  left.chainId === right.chainId &&
  left.genesis === right.genesis &&
  left.account === right.account;

const extensionProviders = new WeakMap<object, WalletProvider>();
const revocationTimeoutMs = 10_000;
const revocationTimeoutMessage =
  "Disconnected on this page. The wallet did not answer; remove this site in the extension if it still shows as connected.";

async function settlesWithinTimeout(work: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          resolve(false);
        }, revocationTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Validate announcements before calling page-supplied providers. */
const extensionName = (rdns: unknown): string =>
  rdns === "com.qrlwallet.extension" ? "MyQRLWallet Extension" : "QRL Web3 Wallet";

export function extensionAnnouncement(value: unknown): WalletChoice | null {
  if (!isRecord(value) || !isRecord(value.info) || !isRecord(value.provider)) return null;
  const { info, provider } = value;
  if (info.rdns !== "com.qrlwallet.extension" && info.rdns !== "theqrl.org") return null;
  if (typeof info.uuid !== "string" || !info.uuid || typeof info.name !== "string") return null;
  const request = provider.request;
  if (typeof request !== "function") return null;
  let walletProvider = extensionProviders.get(provider);
  if (!walletProvider) {
    // The hint uses the page's own name for the wallet, the one its status
    // line shows. The announcement is untrusted: approvalWalletFor keeps the
    // icon only when it is an image data URI.
    const wallet = approvalWalletFor({
      uuid: info.uuid,
      name: extensionName(info.rdns),
      icon: typeof info.icon === "string" ? info.icon : "",
      rdns: info.rdns,
    });
    walletProvider = {
      request: (args) =>
        counted(wallet, args.method, async () => {
          const result: unknown = Reflect.apply(request, provider, [args]);
          return await result;
        }),
      listen(event, handler) {
        if (typeof provider.on === "function")
          Reflect.apply(provider.on, provider, [event, handler]);
        return () => {
          const remove = provider.removeListener ?? provider.off;
          if (typeof remove === "function") Reflect.apply(remove, provider, [event, handler]);
        };
      },
    };
    extensionProviders.set(provider, walletProvider);
  }
  return {
    id: info.rdns,
    name: extensionName(info.rdns),
    provider: walletProvider,
  };
}

/**
 * How a pairing reaches the wallet app when this page runs on the phone that holds it.
 * A phone cannot scan a code on its own screen, so the pairing link is opened on the device.
 */
export interface PhoneHandoff {
  isPhone(): boolean;
  /** Resolves true when something on the device took the link. */
  open(uri: string): Promise<boolean>;
}
/**
 * How long after a tap the page may still open another app. Browsers stop counting a tap
 * after about five seconds; a code that took longer is left to the dialog.
 */
export const TAP_WINDOW_MS = 4_000;
const devicePhoneHandoff: PhoneHandoff = {
  isPhone: isMobileBrowser,
  open: (uri) => attemptWalletRedirect(uri),
};

/** Shown from the moment the wallet is paired until it has shared an account. */
export const APPROVE_CONNECTION = "Approve the connection in your wallet";

/** The connect library's status words in this page's wording. */
const RELAY_STATUS: Record<string, string> = {
  connecting: "Preparing connection",
  waiting: "Waiting for wallet",
  key_exchange: "Waiting for wallet",
  reconnecting: "Reconnecting",
  disconnected: "Disconnected",
};

/**
 * What the page says for a status of the connect library. A paired wallet counts as
 * connected only once it has shared an account. Until then a new pairing (its dialog is
 * open) says what it waits for, and a restored pairing, which the wallet answers without
 * asking again, keeps reading "Reconnecting". A status this page does not know is shown
 * as it came.
 */
export function relayStatusText(status: string, hasAccount: boolean, pairing: boolean): string {
  if (status === "connected") {
    if (hasAccount) return "Connected";
    return pairing ? APPROVE_CONNECTION : "Reconnecting";
  }
  return RELAY_STATUS[status] ?? status;
}

export class WalletController {
  private state: WalletState = {
    choices: [],
    account: null,
    accountAsReported: null,
    provider: null,
    transport: null,
    uri: null,
    status: "Disconnected",
    error: null,
    busy: false,
    revision: 0,
    lateTransaction: null,
    sendRequestId: null,
    checking: false,
    strayAnswerAt: null,
  };
  private proof: NetworkProof | null = null;
  private genesisCheck: Promise<void> | null = null;
  private listeners = new Set<() => void>();
  private relay: Relay | null = null;
  private relayRetirement: Promise<void> | null = null;
  private extension: {
    choice: WalletChoice;
    session: ExtensionSession;
    ready: Promise<void> | null;
    activation: number;
    cancelActivation: (() => void) | null;
    explicitDisconnect: boolean;
    waiting: boolean;
    closing: Promise<void> | null;
  } | null = null;
  private revocations = new WeakMap<WalletProvider, Set<Promise<void>>>();
  private extensionChainId: string | null = null;
  private relaySubscriptions: (() => void)[] = [];
  private generation = 0;
  private expectedLateResponse: string | number | undefined;
  // Answers to transaction requests that came before the page named their claim, by id.
  private heldLate = new Map<string | number, Record<string, unknown>>();
  private genesisRead: Promise<void> | null = null;
  private authorizing: Promise<void> | null = null;
  private mode: "extension" | "relay" | null = null;
  private readonly storageKey: string;

  constructor(
    private config: NetworkConfig,
    private relayFactory = createRelay,
    private phone: PhoneHandoff = devicePhoneHandoff,
  ) {
    this.storageKey = `qns:wallet:${config.chainId}:${config.contracts.QNSRegistry ?? "pending"}`;
  }
  getSnapshot = (): WalletState => this.state;
  expectLateResponse(id: string | number | undefined): void {
    this.expectedLateResponse = id;
    // An answer can arrive before the page has restored the claim it belongs to.
    if (id === undefined) return;
    const held = this.heldLate.get(id);
    if (held) {
      this.heldLate.delete(id);
      this.applyLate(id, held);
    }
  }
  /** Whether the library still lists this transaction request as unanswered. */
  requestStillOpen(id: string | number | undefined): boolean {
    return id !== undefined && inflightSendIds(`${this.storageKey}:session`).includes(String(id));
  }
  private applyLate(id: string | number, value: Record<string, unknown>): void {
    if (typeof value.result === "string" && /^0x[0-9a-fA-F]{64}$/.test(value.result)) {
      this.update({ lateTransaction: { id, hash: value.result, rejected: false } });
    } else if (isRecord(value.error) && value.error.code === 4001) {
      this.update({ lateTransaction: { id, hash: null, rejected: true } });
    } else if (isRecord(value.error) && isWalletAnswer(value.error)) {
      const message =
        typeof value.error.message === "string" && value.error.message
          ? value.error.message
          : "The wallet could not send this transaction.";
      this.update({ lateTransaction: { id, hash: null, rejected: false, error: message } });
    }
  }
  clearLateTransaction(): void {
    this.update({ lateTransaction: null });
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private update(patch: Partial<WalletState>): void {
    // A patch that sets the account without the reported form clears or mirrors it, so the two
    // never disagree.
    const next =
      patch.account !== undefined && patch.accountAsReported === undefined
        ? { ...patch, accountAsReported: patch.account }
        : patch;
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) listener();
  }
  private remembered(): string | null {
    try {
      return localStorage.getItem(this.storageKey);
    } catch {
      return null;
    }
  }
  private remember(value: string | null): void {
    try {
      if (value === null) localStorage.removeItem(this.storageKey);
      else localStorage.setItem(this.storageKey, value);
    } catch {
      /* Pairing also works without persistent storage. */
    }
  }
  private clear(): void {
    // The page no longer waits for anything in the wallet: a request that is
    // still open there was abandoned, and the hint goes with it.
    approvals.reset();
    this.generation++;
    this.expectedLateResponse = undefined;
    this.heldLate.clear();
    this.mode = null;
    this.authorizing = null;
    this.dropProof();
    this.extension?.cancelActivation?.();
    this.extension?.session.dispose();
    this.extension = null;
    this.extensionChainId = null;
    this.update({
      account: null,
      provider: null,
      transport: null,
      uri: null,
      busy: false,
      status: "Disconnected",
      lateTransaction: null,
      sendRequestId: null,
      checking: false,
      strayAnswerAt: null,
      revision: this.state.revision + 1,
    });
  }
  start(): () => void {
    const announce = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const value: unknown = event.detail;
      const choice = extensionAnnouncement(value);
      if (!choice || this.state.choices.some((item) => item.id === choice.id)) return;
      this.update({ choices: [...this.state.choices, choice] });
      if (this.remembered() === choice.id && this.mode === null)
        void this.connectExtension(choice, true);
    };
    window.addEventListener("eip6963:announceProvider", announce);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    if (this.remembered() === "relay") {
      this.mode = "relay";
      const relay = this.getRelay();
      if (relay.hasStoredSession()) {
        this.update({ status: "Reconnecting" });
        if (relay.isConnected()) this.authorizeRelay();
      } else {
        this.remember(null);
        this.clear();
      }
    }
    return () => {
      window.removeEventListener("eip6963:announceProvider", announce);
      this.extension?.cancelActivation?.();
      this.extension?.session.dispose();
      this.extension = null;
      for (const remove of this.relaySubscriptions) remove();
      this.generation++;
    };
  }
  private getRelay(): Relay {
    if (this.relay) return this.relay;
    const relay = this.relayFactory(
      {
        dappMetadata: { name: "QNS", url: location.origin, redirectUrl: location.href },
        chainId: `0x${this.config.chainId.toString(16)}`,
        storageKey: `${this.storageKey}:session`,
        autoReconnect: true,
        announceProvider: false,
      },
      this.phone,
    );
    this.relay = relay;
    this.relaySubscriptions = [
      relay.listen("late_response", (value) => {
        if (this.mode !== "relay" || !isRecord(value) || value.method !== "qrl_sendTransaction")
          return;
        if (
          !(typeof value.id === "string" && value.id.length > 0) &&
          !(typeof value.id === "number" && Number.isSafeInteger(value.id))
        )
          return;
        const id = value.id;
        // Connect exposes late IDs without an outgoing-ID hook. Unbound responses
        // require explicit transaction lookup or name-state recovery.
        if (id !== this.expectedLateResponse) {
          // Kept until the page names the claim this answer belongs to.
          this.heldLate.set(id, value);
          if (typeof value.result === "string" && /^0x[0-9a-fA-F]{64}$/.test(value.result))
            this.update({ strayAnswerAt: Date.now() });
          // A page holds a few answers at most.
          const oldest = this.heldLate.keys().next();
          if (this.heldLate.size > 8 && !oldest.done) this.heldLate.delete(oldest.value);
          return;
        }
        this.applyLate(id, value);
      }),
      relay.listen("request_id", (id) => {
        if (this.mode === "relay")
          this.update({ sendRequestId: typeof id === "string" && id ? id : null });
      }),
      relay.listen("connect", () => {
        if (this.mode === "relay" && !this.state.busy) this.authorizeRelay();
        this.checkPairing();
      }),
      relay.listen("accountsChanged", (accounts) => {
        if (this.mode === "relay" && !this.state.busy)
          this.accountsChanged(accounts, relay, "relay");
        this.checkPairing();
      }),
      relay.listen("chainChanged", () => {
        if (this.mode === "relay") {
          this.dropProof();
          this.update({ revision: this.state.revision + 1 });
        }
      }),
      relay.listen("statusChanged", (status) => {
        if (this.mode !== "relay" || typeof status !== "string") return;
        this.update({
          status: relayStatusText(status, this.state.account !== null, this.state.uri !== null),
        });
        if (status === "connected") this.checkPairing();
      }),
      relay.listen("disconnect", () => {
        if (this.mode !== "relay" || this.state.busy) return;
        if (relay.hasStoredSession()) {
          this.update({ status: "Wallet away. Reopen it to continue." });
          return;
        }
        this.remember(null);
        this.clear();
      }),
    ];
    return relay;
  }
  private accountsChanged(
    accounts: unknown,
    provider: WalletProvider,
    transport: "extension" | "relay",
  ): void {
    try {
      const account = requireAccount(accounts);
      if (account !== this.state.account) {
        this.expectedLateResponse = undefined;
        // The first account of a pairing has no earlier result to drop.
        if (this.state.account !== null) this.dropProof();
      }
      this.update({
        lateTransaction: null,
        account,
        accountAsReported: reportedAccount(accounts),
        provider,
        transport,
        uri: null,
        status: "Connected",
        error: null,
        revision: this.state.revision + (account === this.state.account ? 0 : 1),
      });
    } catch {
      if (transport === "relay") {
        this.update({ account: null, provider: null, revision: this.state.revision + 1 });
        void this.disconnect();
      } else {
        this.remember(null);
        this.clear();
      }
    }
  }
  private authorizeRelay(): void {
    if (this.authorizing) return;
    const generation = this.generation;
    const relay = this.getRelay();
    const work = (async () => {
      try {
        const cached = relay.getAccounts();
        // A new pairing: the wallet now asks its owner to share an account. A restored
        // pairing is answered without a question, so it keeps its status.
        if (!cached.length && this.state.uri !== null) this.update({ status: APPROVE_CONNECTION });
        const accounts: unknown = cached.length
          ? cached
          : await relay.request({ method: "qrl_requestAccounts" });
        if (generation !== this.generation || this.mode !== "relay") return;
        const account = requireAccount(accounts);
        this.remember("relay");
        this.update({
          account,
          accountAsReported: reportedAccount(accounts),
          provider: relay,
          transport: "relay",
          uri: null,
          error: null,
          status: "Connected",
          revision: this.state.revision + (account === this.state.account ? 0 : 1),
        });
        this.checkPairing();
      } catch (error) {
        if (generation !== this.generation || this.mode !== "relay") return;
        // Nothing waits for an approval any more, whatever the disconnect below achieves.
        this.update({ error: errorMessage(error), status: "Disconnected" });
        await this.disconnect();
      }
    })();
    this.authorizing = work;
    void work.finally(() => {
      if (this.authorizing === work) this.authorizing = null;
    });
  }
  /** What a remembered genesis check must match right now, or null without a relay pairing. */
  private binding(): NetworkProof | null {
    const relay = this.relay;
    const { account } = this.state;
    if (this.mode !== "relay" || !relay || !account) return null;
    return {
      channel: relay.getChannelId(),
      chainId: this.config.chainId,
      genesis: this.config.genesisHash ?? null,
      account,
    };
  }
  private proofKey(): string {
    return `${this.storageKey}:network`;
  }
  private loadProof(): NetworkProof | null {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(this.proofKey()) ?? "null");
      if (
        isRecord(value) &&
        typeof value.channel === "string" &&
        typeof value.chainId === "number" &&
        (value.genesis === null || typeof value.genesis === "string") &&
        typeof value.account === "string"
      )
        return {
          channel: value.channel,
          chainId: value.chainId,
          genesis: value.genesis,
          account: value.account,
        };
    } catch {
      /* A page without storage checks once per page load. */
    }
    return null;
  }
  private hasProof(): boolean {
    const binding = this.binding();
    if (!binding || binding.channel === "") return false;
    const saved = this.proof ?? this.loadProof();
    return saved !== null && sameProof(saved, binding);
  }
  private storeProof(binding: NetworkProof): void {
    this.proof = binding;
    try {
      localStorage.setItem(this.proofKey(), JSON.stringify(binding));
    } catch {
      /* Kept in memory for this page. */
    }
  }
  /** Forgets the remembered check: a disconnect, a new pairing, another account or chain. */
  private dropProof(): void {
    this.proof = null;
    this.genesisRead = null;
    if (this.genesisCheck) {
      this.genesisCheck = null;
      this.update({ checking: false });
    }
    try {
      localStorage.removeItem(this.proofKey());
    } catch {
      /* Nothing was kept. */
    }
  }
  /** Runs the one genesis read of this pairing when the wallet is awake and no result exists. */
  private checkPairing(): void {
    const relay = this.relay;
    if (
      !this.config.genesisHash ||
      !relay ||
      this.mode !== "relay" ||
      !relay.isConnected() ||
      !relay.isWalletPresent() ||
      // Without an approved account and a channel there is nothing to bind a result to.
      this.binding() === null ||
      relay.getChannelId() === "" ||
      this.hasProof()
    )
      return;
    this.verifyWalletGenesis(relay).catch(() => undefined);
  }
  /**
   * The wallet's block 0 must be the configured genesis. Asks the wallet once per pairing and
   * remembers the result (also across a reload). A relay wallet that does not answer within
   * the deadline raises WalletUnansweredError, so the page never waits on a sleeping app. An
   * extension wallet is read every time, as before.
   */
  async verifyWalletGenesis(wallet: RpcProvider, signal?: AbortSignal): Promise<void> {
    const config = this.config;
    if (!config.genesisHash) return;
    if (wallet !== this.relay || this.mode !== "relay") return assertGenesis(wallet, config);
    if (this.hasProof()) return;
    const binding = this.binding();
    if (!binding) return assertGenesis(wallet, config);
    if (!this.genesisCheck) {
      // A read that is still in flight serves every later check, so a wallet that stays silent
      // is asked once.
      let read = this.genesisRead;
      if (!read) {
        const started: Promise<void> = assertGenesis(wallet, config).then(() => {
          const now = this.binding();
          if (now && sameProof(now, binding)) this.storeProof(binding);
        });
        const done = () => {
          if (this.genesisRead === started) this.genesisRead = null;
        };
        started.then(done, () => {
          done();
        });
        this.genesisRead = started;
        read = started;
      }
      const check = Promise.race([
        read,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => {
            reject(new WalletUnansweredError());
          }, GENESIS_DEADLINE_MS);
          void read.then(
            () => {
              clearTimeout(timer);
            },
            () => {
              clearTimeout(timer);
            },
          );
        }),
      ]);
      const settle = () => {
        if (this.genesisCheck === check) {
          this.genesisCheck = null;
          this.update({ checking: false });
        }
      };
      check.then(settle, settle);
      this.genesisCheck = check;
      this.update({ checking: true });
    }
    const shared = this.genesisCheck;
    if (!signal) return shared;
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason instanceof Error ? signal.reason : new Error("Stopped waiting"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      shared.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error instanceof Error ? error : new Error("The check failed"));
        },
      );
    });
  }
  /**
   * The page's own check of the wallet's network. Extension wallets are read as before. A relay
   * wallet's chain id is read from the library's own state, so this settles at once. Its
   * genesis is read at most once per pairing, in the background and only while the wallet is
   * awake: a mismatch is reported to `onMismatch`, an unanswered read is left to the claim,
   * which checks before it requests any approval.
   */
  async checkWalletNetwork(
    provider: RpcProvider,
    onMismatch: (error: Error) => void = () => undefined,
  ): Promise<void> {
    const relay = this.relay;
    if (!relay || provider !== relay || this.mode !== "relay")
      return assertNetwork(provider, this.config);
    await assertChainId(provider, this.config);
    if (!this.config.genesisHash || this.hasProof() || !relay.isWalletPresent()) return;
    this.verifyWalletGenesis(provider).catch((error: unknown) => {
      if (error instanceof GenesisMismatchError) onMismatch(error);
    });
  }
  /**
   * Brings the wallet app forward for a read that has no remembered result, in the tap that
   * started the claim. Later requests wake the app through the request itself.
   */
  wakeForCheck(tapped: number): void {
    try {
      const relay = this.relay;
      if (!relay || this.mode !== "relay" || !this.config.genesisHash || this.hasProof()) return;
      const uri = relay.walletWakeUri();
      if (!uri || document.visibilityState !== "visible") return;
      if (Date.now() - tapped > TAP_WINDOW_MS || !this.phone.isPhone()) return;
      void this.phone.open(uri).catch(() => false);
    } catch {
      // The link in the claim card is the way in.
    }
  }
  /** Reloads the page. The wallet connection starts with an empty request queue. */
  reloadPage(): void {
    location.reload();
  }
  /** True when this page runs on a phone. */
  onPhone(): boolean {
    try {
      return this.phone.isPhone();
    } catch {
      return false;
    }
  }
  /** Address of the wallet app for a request that waits on this phone, else null. */
  approvalLink(): string | null {
    if (this.mode !== "relay" || this.state.transport !== "relay" || !this.relay) return null;
    try {
      return this.phone.isPhone() ? this.relay.walletWakeUri() : null;
    } catch {
      return null;
    }
  }
  private extensionChanged(state: ExtensionSessionState, choice: WalletChoice): void {
    const active = state.intent || state.status === "disconnecting";
    this.mode = active ? "extension" : null;
    if (state.intent) this.remember(choice.id);
    else this.remember(null);

    let account: string | null = null;
    let accountAsReported: string | null = null;
    let status = "Disconnected";
    let error = state.error?.message ?? null;
    if (state.status === "pending") status = `Unlock and approve in ${choice.name}`;
    else if (state.status === "locked")
      status = "Wallet locked. Unlock the extension, or press Disconnect.";
    else if (state.status === "disconnecting") status = "Disconnecting";
    else if (state.status === "connected") {
      try {
        account = requireAccount(state.accounts);
        accountAsReported = reportedAccount(state.accounts);
        status = "Connected";
      } catch (cause) {
        status = errorMessage(cause);
      }
    } else if (state.status === "disconnected" && error && this.extension?.explicitDisconnect)
      error = `Disconnected on this page. The wallet reported: ${error}`;

    const provider = active ? choice.provider : null;
    const changed =
      account !== this.state.account ||
      provider !== this.state.provider ||
      state.chainId !== this.extensionChainId;
    if (changed) this.expectedLateResponse = undefined;
    this.extensionChainId = state.chainId;
    this.update({
      account,
      accountAsReported,
      provider,
      transport: active ? "extension" : null,
      uri: null,
      status,
      error,
      busy: state.status === "pending" || state.status === "disconnecting",
      lateTransaction: null,
      revision: this.state.revision + (changed ? 1 : 0),
    });
  }
  private trackRevocation(provider: WalletProvider, request: Promise<unknown>): void {
    let pending = this.revocations.get(provider);
    if (!pending) {
      pending = new Set();
      this.revocations.set(provider, pending);
    }
    const settled = request.then(
      () => {
        // The barrier only needs completion; discard the revocation response.
      },
      () => {
        // Release the barrier on failure too; the session receives the original rejection.
      },
    );
    pending.add(settled);
    void settled.then(() => {
      pending.delete(settled);
    });
  }
  private revocationBarrier(provider: WalletProvider): Promise<boolean> | null {
    // This barrier lasts for this page; wallets must order writes across reloads.
    const pending = this.revocations.get(provider);
    if (!pending?.size) return null;
    return settlesWithinTimeout(
      (async () => {
        // A disposed helper can still dispatch its already scheduled revoke.
        while (pending.size) await Promise.all([...pending]);
      })(),
    );
  }
  async connectExtension(choice = this.extension?.choice, restore = false): Promise<void> {
    if (!choice || (this.state.busy && this.mode !== "extension")) return;
    this.remember(choice.id);
    if (this.extension?.choice.provider !== choice.provider) {
      this.clear();
      this.mode = "extension";
      const generation = this.generation;
      const subscriptions = new Map<string, Map<(value: unknown) => void, () => void>>();
      const session = createExtensionSession(
        {
          request: ({ method, params }) => {
            const request = choice.provider.request({
              method,
              ...(params ? { params: [...params] } : {}),
            });
            if (method === "wallet_revokePermissions")
              this.trackRevocation(choice.provider, request);
            return request;
          },
          on: (event, handler) => {
            let byHandler = subscriptions.get(event);
            if (!byHandler) {
              byHandler = new Map();
              subscriptions.set(event, byHandler);
            }
            byHandler.get(handler)?.();
            byHandler.set(handler, choice.provider.listen(event, handler));
          },
          removeListener: (event, handler) => {
            const byHandler = subscriptions.get(event);
            byHandler?.get(handler)?.();
            byHandler?.delete(handler);
            if (byHandler?.size === 0) subscriptions.delete(event);
          },
        },
        {
          validateAccount: isCurrentQrlAddress,
          // This page runs its own revocation deadline and revoke barrier (see
          // disconnect() and trackRevocation), so the helper's built-in deadline
          // is set to its maximum and the page's tested behaviour stays as is.
          revokeTimeoutMs: 2_147_483_647,
          onStateChange: (state) => {
            // Activation owns the UI while the helper finishes its previous revoke.
            if (generation === this.generation && !this.extension?.waiting)
              this.extensionChanged(state, choice);
          },
        },
      );
      const relay = this.relay;
      this.extension = {
        choice,
        session,
        ready: relay
          ? (this.relayRetirement ??= Promise.resolve().then(() => relay.disconnect()))
          : null,
        activation: 0,
        cancelActivation: null,
        explicitDisconnect: false,
        waiting: false,
        closing: null,
      };
    }
    const selected = this.extension;
    selected.cancelActivation?.();
    const activation = ++selected.activation;
    const cancelled = new Promise<void>((resolve) => {
      selected.cancelActivation = resolve;
    });
    selected.explicitDisconnect = false;
    selected.waiting = true;
    this.mode = "extension";
    if (this.state.account !== null) this.expectedLateResponse = undefined;
    this.update({
      account: null,
      provider: choice.provider,
      transport: "extension",
      busy: true,
      error: null,
      status: `Unlock and approve in ${choice.name}`,
      revision: this.state.revision + (this.state.account === null ? 0 : 1),
    });
    try {
      if (selected.ready) await Promise.race([selected.ready, cancelled]);
      if (this.extension !== selected || selected.activation !== activation) return;
      if (this.relayRetirement === selected.ready) this.relayRetirement = null;
      const barrier = this.revocationBarrier(choice.provider);
      if (barrier) {
        this.update({
          account: null,
          busy: true,
          status: `Finishing disconnect in ${choice.name}`,
        });
        const settled = await Promise.race([barrier, cancelled]);
        if (this.extension !== selected || selected.activation !== activation) return;
        if (!settled) {
          this.remember(null);
          this.clear();
          this.update({ error: revocationTimeoutMessage });
          return;
        }
      }
      selected.waiting = false;
      await Promise.race([
        restore ? selected.session.restore() : selected.session.connect(),
        cancelled,
      ]);
    } catch (error) {
      if (this.extension === selected && selected.activation === activation) {
        if (this.relayRetirement === selected.ready) this.relayRetirement = null;
        this.remember(null);
        this.clear();
        if (!restore) this.update({ error: errorMessage(error) });
      }
    } finally {
      if (selected.activation === activation) {
        selected.cancelActivation?.();
        selected.cancelActivation = null;
      }
    }
  }
  async pair(fresh = false): Promise<void> {
    if (this.state.busy && this.mode !== "extension") return;
    const tapped = Date.now();
    this.clear();
    this.mode = "relay";
    const generation = this.generation;
    this.update({ busy: true, error: null, status: "Preparing connection" });
    try {
      const relay = this.getRelay();
      // Extension selection may still be retiring this relay's previous channel.
      const retirement = this.relayRetirement;
      if (retirement) {
        try {
          await retirement;
        } finally {
          if (this.relayRetirement === retirement) this.relayRetirement = null;
        }
        if (generation !== this.generation) return;
      }
      const uri = fresh ? await relay.newConnection() : await relay.getConnectionURI();
      if (generation !== this.generation) return;
      this.remember("relay");
      this.update({ uri, status: "Waiting for wallet", busy: false });
      this.openOnPhone(uri, tapped);
      if (relay.isConnected()) this.authorizeRelay();
    } catch (error) {
      if (generation === this.generation) {
        this.update({ error: errorMessage(error), busy: false });
        await this.disconnect();
      }
    }
  }
  /**
   * Hands a fresh pairing code to the wallet app on a phone. Only pair() calls this, and
   * only a tap calls pair(): the wallet option and the dialog's New connection.
   *
   * The wallet app may come forward only as the direct result of that tap. A code that
   * arrives after the browser stopped counting the tap, or while the visitor looks at
   * something else, stays in the dialog, which is open in every case as the way in.
   * Nothing the device does here can end the pairing that was just shown.
   */
  private openOnPhone(uri: string, tapped: number): void {
    try {
      if (!uri.startsWith("qrlconnect:")) return;
      if (document.visibilityState !== "visible") return;
      if (Date.now() - tapped > TAP_WINDOW_MS) return;
      if (!this.phone.isPhone()) return;
      void this.phone.open(uri).catch(() => false);
    } catch {
      // A device that cannot be asked leaves the dialog as the way in.
    }
  }
  async reconnect(): Promise<void> {
    if (this.mode === "extension" && this.extension) {
      const choice = this.extension.choice;
      this.clear();
      await this.connectExtension(choice, true);
    } else {
      await this.disconnect();
    }
  }
  async disconnect(): Promise<void> {
    if (this.mode === "extension" && this.extension) {
      // Cancel activation even when the previous relay is still retiring.
      const selected = this.extension;
      this.remember(null);
      selected.explicitDisconnect = true;
      selected.activation++;
      selected.cancelActivation?.();
      selected.cancelActivation = null;
      selected.waiting = false;
      if (selected.closing) {
        await selected.closing;
        return;
      }
      const closing = selected.session.disconnect();
      // Reserve the provider barrier before the helper dispatches its revoke.
      // The provider wrapper also tracks the actual request across disposal.
      this.trackRevocation(selected.choice.provider, closing);
      const work = settlesWithinTimeout(closing).then((settled) => {
        if (!settled && this.extension === selected && !selected.waiting) {
          this.clear();
          this.update({ error: revocationTimeoutMessage });
        }
      });
      selected.closing = work;
      await work;
      if (selected.closing === work) selected.closing = null;
      return;
    }
    if (this.state.busy) return;
    const wasRelay = this.mode === "relay";
    this.update({ busy: true });
    try {
      if (wasRelay && this.relay) await this.relay.disconnect();
      this.remember(null);
      this.clear();
    } catch (error) {
      this.update({ error: errorMessage(error), busy: false });
    }
  }
}

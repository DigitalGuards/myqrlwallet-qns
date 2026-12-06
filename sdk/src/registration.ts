import {
  addressWord,
  boolWord,
  bytes32Word,
  call,
  canonicalAddress,
  decodeAddress,
  decodeBool,
  decodeString,
  hashText,
  isHash,
  isRecord,
  quantity,
  nodeStringArguments,
  selector,
  stringArgument,
  toQuantity,
  uintWord,
  ZERO_ADDRESS,
} from "./abi.js";
import {
  assertChainId,
  assertGenesis,
  assertNetwork,
  controllerAddress,
  CONTRACT_NAMES,
  requireContract,
  type NetworkConfig,
} from "./config.js";
import { isHexBytes } from "./guards.js";
import { namehash, nodeToHex } from "./namehash.js";
import { normalize, QnsNameError } from "./normalize.js";
import {
  getResolver,
  lookupAddress,
  resolveName,
  verifyReverse,
  type RpcProvider,
} from "./resolver.js";

export function registrationName(input: string): {
  name: string;
  label: string;
  labelHash: string;
  node: string;
} {
  const normalized = normalize(input);
  const label = normalized.endsWith(".qrl") ? normalized.slice(0, -4) : normalized;
  if (!label || label.includes("."))
    throw new QnsNameError("Enter one name, such as alice or alice.qrl");
  const name = `${label}.qrl`;
  return { name, label, labelHash: hashText(label), node: nodeToHex(namehash(name)) };
}

export interface RegistrationContext {
  config: NetworkConfig;
  provider: RpcProvider;
}

export async function nameOwner(
  input: string,
  context: RegistrationContext,
): Promise<string | null> {
  const owner = decodeAddress(
    await call(
      context.provider,
      requireContract(context.config, "QNSRegistry"),
      "owner(bytes32)",
      bytes32Word(registrationName(input).node),
    ),
  );
  return owner === ZERO_ADDRESS ? null : owner;
}

export async function isAvailable(input: string, context: RegistrationContext): Promise<boolean> {
  const { labelHash } = registrationName(input);
  return decodeBool(
    await call(
      context.provider,
      requireContract(context.config, "FIFSQRLRegistrar"),
      "available(bytes32)",
      bytes32Word(labelHash),
    ),
  );
}

/** Check code and wiring before offering writes. No deployment transactions are sent. */
export async function assertDeployment(context: RegistrationContext): Promise<void> {
  const { provider, config } = context;
  await assertNetwork(provider, config);
  for (const contract of CONTRACT_NAMES) {
    const code = await provider.request({
      method: "qrl_getCode",
      params: [requireContract(config, contract), "latest"],
    });
    if (!isHexBytes(code) || code === "0x" || /^0x0+$/.test(code))
      throw new Error(`No contract code for ${contract}`);
  }
  const registry = requireContract(config, "QNSRegistry");
  const registrar = requireContract(config, "FIFSQRLRegistrar");
  const resolver = requireContract(config, "QRLPublicResolver");
  const reverse = requireContract(config, "ReverseRegistrar");
  for (const address of [registrar, resolver, reverse]) {
    if (decodeAddress(await call(provider, address, "qns()")) !== registry)
      throw new Error("QNS registry wiring mismatch");
  }
  // A record that lists a controller must list a working one: a wrong or missing controller
  // fails the whole site, the five steps included, so a broken record is loud.
  const controller = controllerAddress(config);
  if (controller !== null) {
    const code = await provider.request({ method: "qrl_getCode", params: [controller, "latest"] });
    if (!isHexBytes(code) || code === "0x" || /^0x0+$/.test(code))
      throw new Error("No contract code for QRLRegistrarController");
    if (
      decodeAddress(await call(provider, controller, "qns()")) !== registry ||
      decodeAddress(await call(provider, controller, "registrar()")) !== registrar ||
      decodeAddress(await call(provider, controller, "reverseRegistrar()")) !== reverse ||
      decodeAddress(await call(provider, controller, "resolver()")) !== resolver
    )
      throw new Error("QNS claim controller wiring mismatch");
  }
  const tld = nodeToHex(namehash("qrl"));
  if (
    (await call(provider, registrar, "baseNode()")) !== `0x${bytes32Word(tld)}` ||
    decodeAddress(await call(provider, registry, "owner(bytes32)", bytes32Word(tld))) !==
      registrar ||
    decodeAddress(
      await call(
        provider,
        registry,
        "owner(bytes32)",
        bytes32Word(nodeToHex(namehash("addr.reverse"))),
      ),
    ) !== reverse ||
    decodeAddress(await call(provider, reverse, "defaultResolver()")) !== resolver ||
    decodeAddress(await call(provider, resolver, "trustedReverseRegistrar()")) !== reverse
  ) {
    throw new Error("QNS registrar or resolver wiring mismatch");
  }
}

export const registrationSteps = ["register", "resolver", "address", "name", "primary"] as const;
export type RegistrationStep = (typeof registrationSteps)[number];
/** A step of a plan: the five writes, or the one-transaction claim through the controller. */
export type PlanStep = RegistrationStep | "claim";
export type TransactionStatus =
  | "approval"
  | "pending"
  | "verifying"
  | "confirmed"
  | "skipped"
  | "failed"
  | "unconfirmed"
  | "mismatched"
  | "replaced"
  | "incomplete"
  | "verification-failed";
export interface TransactionUpdate {
  step: PlanStep;
  status: TransactionStatus;
  readonly hash?: string;
  readonly nonce?: string;
  readonly requestId?: string | number;
  message?: string;
}

/**
 * The labels the controller accepts: bytes a-z, 0-9 and hyphen, 1 to 63 of them, no hyphens at
 * positions 3 and 4. The same rule as QRLRegistrarController._checkLabel; a label it refuses
 * takes the step-by-step flow.
 */
export const CONTROLLER_MAX_LABEL_LENGTH = 63;
export function controllerAcceptsLabel(label: string): boolean {
  return (
    label.length >= 1 &&
    label.length <= CONTROLLER_MAX_LABEL_LENGTH &&
    /^[a-z0-9-]+$/.test(label) &&
    !(label.length >= 4 && label[2] === "-" && label[3] === "-")
  );
}

/** Call data of claim(string,bool): offset word, flag word, then length and padded bytes. */
export function claimCallData(label: string, primary: boolean): string {
  return (
    selector("claim(string,bool)") +
    uintWord(128n) +
    boolWord(primary) +
    stringArgument(label).slice(128)
  );
}

/** Expected zero-value call, shared by submission and recovery. */
export function registrationTransaction(
  input: string,
  account: string,
  step: PlanStep,
  config: NetworkConfig,
  claimPrimary = false,
): { from: string; to: string; data: string; chainId: string; value: string } {
  const { name, node, label, labelHash } = registrationName(input);
  const from = canonicalAddress(account);
  const resolver = requireContract(config, "QRLPublicResolver");
  if (step === "claim") {
    const controller = controllerAddress(config);
    if (controller === null) throw new Error("This network has no claim controller");
    return {
      from,
      to: controller,
      data: claimCallData(label, claimPrimary),
      chainId: toQuantity(BigInt(config.chainId)),
      value: "0x0",
    };
  }
  const calls = {
    register: {
      to: requireContract(config, "FIFSQRLRegistrar"),
      data: selector("register(bytes32,address)") + bytes32Word(labelHash) + addressWord(from),
    },
    resolver: {
      to: requireContract(config, "QNSRegistry"),
      data: selector("setResolver(bytes32,address)") + bytes32Word(node) + addressWord(resolver),
    },
    address: {
      to: resolver,
      data: selector("setAddr(bytes32,address)") + bytes32Word(node) + addressWord(from),
    },
    name: {
      to: resolver,
      data: selector("setName(bytes32,string)") + nodeStringArguments(node, name),
    },
    primary: {
      to: requireContract(config, "ReverseRegistrar"),
      data: selector("setName(string)") + stringArgument(name),
    },
  };
  return { from, ...calls[step], chainId: toQuantity(BigInt(config.chainId)), value: "0x0" };
}

export interface NameRecords {
  resolver: string;
  /** Record reads can fail independently of authoritative registry ownership. */
  resolverStatus: "unset" | "usable" | "unusable";
  address: string | null;
  spelling: string | null;
}

/** Read forward records at the caller's snapshot block, including externally claimed names. */
export async function readNameRecords(
  node: string,
  context: RegistrationContext,
  block: string,
): Promise<NameRecords> {
  const resolver = decodeAddress(
    await call(
      context.provider,
      requireContract(context.config, "QNSRegistry"),
      "resolver(bytes32)",
      bytes32Word(node),
      block,
    ),
  );
  return readResolverRecords(node, resolver, context.provider, block);
}

async function readResolverRecord<T>(
  node: string,
  resolver: string,
  provider: RpcProvider,
  block: string,
  signature: string,
  decode: (value: unknown) => T,
): Promise<T> {
  let value: unknown;
  try {
    value = await call(provider, resolver, signature, bytes32Word(node), block);
  } catch (error) {
    if (isExecutionRevert(error)) throw new UnusableResolverError(error.message);
    throw error;
  }
  try {
    return decode(value);
  } catch (error) {
    throw new UnusableResolverError(error instanceof Error ? error.message : "Invalid record");
  }
}

async function readResolverRecords(
  node: string,
  resolver: string,
  provider: RpcProvider,
  block: string,
  tolerateUnusable = true,
): Promise<NameRecords> {
  if (resolver === ZERO_ADDRESS)
    return { resolver, resolverStatus: "unset", address: null, spelling: null };
  try {
    const address = await readResolverRecord(
      node,
      resolver,
      provider,
      block,
      "addr(bytes32)",
      decodeAddress,
    );
    const spelling = await readResolverRecord(
      node,
      resolver,
      provider,
      block,
      "name(bytes32)",
      decodeString,
    );
    return {
      resolver,
      resolverStatus: "usable",
      address: address === ZERO_ADDRESS ? null : address,
      spelling,
    };
  } catch (error) {
    if (!tolerateUnusable || !(error instanceof UnusableResolverError)) throw error;
    // Only a resolver revert or an invalid returned ABI marks this name's resolver unusable.
    return { resolver, resolverStatus: "unusable", address: null, spelling: null };
  }
}

class UnusableResolverError extends Error {}

function isExecutionRevert(error: unknown): error is { message: string } {
  return (
    isRecord(error) &&
    typeof error.message === "string" &&
    /^execution reverted\b/i.test(error.message)
  );
}

/** Present when the one-transaction claim can run: a listed controller, a free name, a label it takes. */
export interface ControllerState {
  /** The controller may set the caller's primary name in the same transaction. */
  primaryEnabled: boolean;
}

export interface RegistrationState extends NameRecords {
  owner: string | null;
  primary: string | null;
  complete: Record<RegistrationStep, boolean>;
  /** Writes needed after preceding setup steps succeed, using this snapshot's records. */
  required: Record<RegistrationStep, boolean>;
  /** Null or absent: the step-by-step plan applies. */
  controller?: ControllerState | null;
}

export type RegistrationPlan = readonly { step: PlanStep; required: boolean }[];

/** Whether a step's result is on chain. The claim step is done when the four name writes are. */
export function isStepComplete(
  state: Pick<RegistrationState, "complete">,
  step: PlanStep,
): boolean {
  const { complete } = state;
  return step === "claim"
    ? complete.register && complete.resolver && complete.address && complete.name
    : complete[step];
}

/**
 * The plan of the one-transaction claim. The primary step follows only when the controller
 * cannot set the primary name itself; `primaryRequired` is the account's own need for it and
 * is true when no account is known.
 */
export function controllerPlan(
  controller: ControllerState,
  primary: boolean,
  primaryRequired = true,
): RegistrationPlan {
  return [
    { step: "claim", required: true },
    ...(primary && !controller.primaryEnabled
      ? [{ step: "primary" as const, required: primaryRequired }]
      : []),
  ];
}

/**
 * The controller state of a name, which depends on the network and the name and not on an
 * account: a listed controller, a label it takes. Null when the step-by-step flow applies. The
 * caller has already found the name free.
 */
export async function readControllerState(
  input: string,
  context: RegistrationContext,
  block = "latest",
): Promise<ControllerState | null> {
  const controllerAt = controllerAddress(context.config);
  if (controllerAt === null || !controllerAcceptsLabel(registrationName(input).label)) return null;
  return {
    primaryEnabled: decodeBool(
      await call(context.provider, controllerAt, "primaryEnabled()", "", block),
    ),
  };
}

/**
 * The ordered plan is shared by the approval count, progress display and executor. A free name
 * on a network with a claim controller takes one step, plus the primary step when the
 * controller cannot set the primary name itself. Every other case takes the five steps.
 */
export function registrationPlan(state: RegistrationState, primary: boolean): RegistrationPlan {
  if (state.controller) return controllerPlan(state.controller, primary, state.required.primary);
  return registrationSteps
    .filter((step) => step !== "primary" || primary)
    .map((step) => ({ step, required: state.required[step] }));
}

/** Read every postcondition at one block so recovery also works for replacement hashes. */
export async function readRegistrationState(
  input: string,
  account: string,
  context: RegistrationContext,
): Promise<RegistrationState> {
  await assertNetwork(context.provider, context.config);
  const block = toQuantity(quantity(await context.provider.request({ method: "qrl_blockNumber" })));
  const provider: RpcProvider = {
    request: (args) =>
      context.provider.request(
        args.method === "qrl_call" ? { ...args, params: [args.params?.[0], block] } : args,
      ),
  };
  const { name, node } = registrationName(input);
  const owner = await nameOwner(name, { ...context, provider });
  const registry = requireContract(context.config, "QNSRegistry");
  const records = await readNameRecords(node, { ...context, provider }, block);
  const { resolver, address, spelling } = records;
  const { primary, reverseName } = await readPrimaryState(account, registry, provider);
  const publicResolver = requireContract(context.config, "QRLPublicResolver");
  const destination =
    resolver === publicResolver && records.resolverStatus === "usable"
      ? records
      : await readResolverRecords(node, publicResolver, provider, block, false);
  const owned = owner === canonicalAddress(account);
  const selected = owned && records.resolverStatus === "usable" && resolver === publicResolver;
  const forward = selected && address === canonicalAddress(account);
  // The one-transaction claim is offered for a free name with a label the controller takes.
  const controllerAt = controllerAddress(context.config);
  const controller: ControllerState | null =
    controllerAt !== null && owner === null && controllerAcceptsLabel(registrationName(input).label)
      ? {
          primaryEnabled: decodeBool(
            await call(provider, controllerAt, "primaryEnabled()", "", block),
          ),
        }
      : null;
  await assertNetwork(context.provider, context.config);
  return {
    owner,
    ...records,
    primary,
    ...(controllerAt !== null ? { controller } : {}),
    complete: {
      register: owned,
      resolver: selected,
      address: forward,
      name: forward && spelling === name,
      primary: forward && primary === name,
    },
    required: {
      register: !owned,
      resolver: resolver !== publicResolver,
      address: destination.address !== canonicalAddress(account),
      name: destination.spelling !== name,
      primary: !matchesStoredName(reverseName, name),
    },
  };
}

type ExpectedTransaction = ReturnType<typeof registrationTransaction> & {
  nonce?: string;
  /** Other call data this step may carry (the claim with and without the primary flag). */
  alternateData?: readonly string[];
};

export class TransactionMismatchError extends Error {
  constructor() {
    super(
      "This transaction does not match the pending step (sender, contract, calldata, chain or nonce).",
    );
    this.name = "TransactionMismatchError";
  }
}

async function transactionNonce(
  hash: string,
  expected: ExpectedTransaction,
  provider: RpcProvider,
): Promise<string | null> {
  const tx = await provider.request({ method: "qrl_getTransactionByHash", params: [hash] });
  if (tx === null) return null;
  try {
    if (
      !isRecord(tx) ||
      typeof tx.hash !== "string" ||
      tx.hash.toLowerCase() !== hash.toLowerCase() ||
      canonicalAddress(tx.from) !== expected.from ||
      canonicalAddress(tx.to) !== expected.to ||
      typeof tx.input !== "string" ||
      ![expected.data, ...(expected.alternateData ?? [])].some(
        (data) => typeof tx.input === "string" && tx.input.toLowerCase() === data.toLowerCase(),
      ) ||
      quantity(tx.chainId) !== quantity(expected.chainId) ||
      quantity(tx.value) !== 0n ||
      (expected.nonce !== undefined && quantity(tx.nonce) !== quantity(expected.nonce))
    ) {
      throw new Error("mismatch");
    }
    return toQuantity(quantity(tx.nonce));
  } catch {
    throw new TransactionMismatchError();
  }
}

export async function isNonceConsumed(
  account: string,
  nonce: string,
  context: RegistrationContext,
): Promise<boolean> {
  await assertNetwork(context.provider, context.config);
  const confirmed = quantity(
    await context.provider.request({
      method: "qrl_getTransactionCount",
      params: [canonicalAddress(account), "latest"],
    }),
  );
  return confirmed > quantity(nonce);
}

/** A receipt is accepted only for this exact operation on the configured network. */
export async function checkRegistrationTransaction(
  input: string,
  account: string,
  update: Readonly<TransactionUpdate>,
  context: RegistrationContext,
): Promise<"confirmed" | "pending" | "replaced"> {
  await assertNetwork(context.provider, context.config);
  // A saved claim of a record that no longer lists the controller has no transaction to
  // compare. The name records decide.
  if (update.step === "claim" && controllerAddress(context.config) === null) {
    const state = await readRegistrationState(input, account, context);
    return isStepComplete(state, "claim") ? "confirmed" : "replaced";
  }
  if (update.hash) {
    try {
      await waitForReceipt(update.hash, {
        provider: context.provider,
        receiptTimeoutMs: 0,
        expected: {
          ...registrationTransaction(input, account, update.step, context.config),
          ...(update.step === "claim"
            ? {
                alternateData: [
                  registrationTransaction(input, account, "claim", context.config, true).data,
                ],
              }
            : {}),
          ...(update.nonce !== undefined ? { nonce: update.nonce } : {}),
        },
      });
      await assertNetwork(context.provider, context.config);
      return "confirmed";
    } catch (error) {
      if (error instanceof ReplacedTransactionError) return "replaced";
      if (!(error instanceof PendingTransactionError)) throw error;
    }
  }
  return update.nonce !== undefined && (await isNonceConsumed(account, update.nonce, context))
    ? "replaced"
    : "pending";
}

export interface RegistrationOptions extends RegistrationContext {
  wallet: RpcProvider;
  account: string;
  transport: "extension" | "relay";
  primary: boolean;
  /** An already displayed plan must still match before any approval is requested. */
  plan?: RegistrationPlan;
  onUpdate: (update: TransactionUpdate) => void;
  onState?: (state: RegistrationState) => void;
  signal?: AbortSignal;
  pollIntervalMs?: number;
  receiptTimeoutMs?: number;
  /**
   * Replaces only the genesis read through the wallet (a round trip to the wallet). The wallet's
   * chain id is always compared on every call. Without this hook the read runs on every call.
   * An app that keeps a result for the pairing supplies it so a step sends one wallet message.
   */
  checkWalletGenesis?: (
    wallet: RpcProvider,
    config: NetworkConfig,
    signal?: AbortSignal,
  ) => Promise<void>;
}

export class PendingTransactionError extends Error {
  constructor(public readonly hash: string) {
    super("Confirmation is still pending. Check the transaction before retrying.");
    this.name = "PendingTransactionError";
  }
}

export class ReplacedTransactionError extends Error {
  constructor() {
    super("The saved nonce has been used by another transaction. Re-check name state to continue.");
    this.name = "ReplacedTransactionError";
  }
}

export class RevertedTransactionError extends Error {
  constructor() {
    super("Transaction reverted");
    this.name = "RevertedTransactionError";
  }
}

export class IncompleteRegistrationError extends Error {
  constructor() {
    super("The expected name record is still incomplete. Re-check name state to continue.");
    this.name = "IncompleteRegistrationError";
  }
}

/** Receipt polls per sender nonce check while a transaction waits. */
const NONCE_POLL_EVERY = 3;

export async function waitForReceipt(
  hash: string,
  options: Pick<
    RegistrationOptions,
    "provider" | "signal" | "pollIntervalMs" | "receiptTimeoutMs"
  > & { expected?: ExpectedTransaction; onNonce?: (nonce: string) => void },
): Promise<void> {
  const until = Date.now() + (options.receiptTimeoutMs ?? 600_000);
  let expected = options.expected;
  const verifyReceipt = async (receipt: unknown, rereadTransaction = true): Promise<void> => {
    if (expected && rereadTransaction) {
      const nonce = await transactionNonce(hash, expected, options.provider);
      if (nonce !== null) {
        if (expected.nonce !== nonce) options.onNonce?.(nonce);
        expected = { ...expected, nonce };
      } else {
        throw new PendingTransactionError(hash);
      }
    }
    if (
      !isRecord(receipt) ||
      typeof receipt.transactionHash !== "string" ||
      receipt.transactionHash.toLowerCase() !== hash.toLowerCase() ||
      !isHash(receipt.blockHash)
    )
      throw new Error("Invalid transaction receipt");
    quantity(receipt.blockNumber);
    const status = quantity(receipt.status);
    if (status === 0n) throw new RevertedTransactionError();
    if (status !== 1n) throw new Error("Invalid transaction status");
  };
  let polls = 0;
  do {
    options.signal?.throwIfAborted();
    const receipt = await options.provider.request({
      method: "qrl_getTransactionReceipt",
      params: [hash],
    });
    if (receipt !== null) {
      await verifyReceipt(receipt);
      return;
    }
    if (expected && expected.nonce === undefined) {
      const nonce = await transactionNonce(hash, expected, options.provider);
      if (nonce !== null) {
        options.onNonce?.(nonce);
        expected = { ...expected, nonce };
      }
    }
    // The nonce check only tells a replaced transaction from a pending one, so every third
    // poll is enough. The first poll always runs it.
    if (expected?.nonce !== undefined && polls++ % NONCE_POLL_EVERY === 0) {
      // Read again, so a changed network ends the wait within a few polls.
      const chain = quantity(
        await options.provider.request({ method: "qrl_chainId", fresh: true }),
      );
      if (chain !== quantity(expected.chainId))
        throw new Error("Network changed while waiting for confirmation");
      const confirmed = quantity(
        await options.provider.request({
          method: "qrl_getTransactionCount",
          params: [expected.from, "latest"],
        }),
      );
      if (confirmed > quantity(expected.nonce)) {
        // Re-check the receipt once so a transaction mined between the two RPC calls is not marked replaced.
        const lateReceipt = await options.provider.request({
          method: "qrl_getTransactionReceipt",
          params: [hash],
        });
        const lateMatches =
          isRecord(lateReceipt) &&
          typeof lateReceipt.transactionHash === "string" &&
          lateReceipt.transactionHash.toLowerCase() === hash.toLowerCase();
        if (lateMatches) {
          // The nonce is already known, so the receipt hash and status decide without another transaction read.
          await verifyReceipt(lateReceipt, false);
          return;
        }
        throw new ReplacedTransactionError();
      }
    }
    if (Date.now() >= until) break;
    await new Promise<void>((resolve) => setTimeout(resolve, options.pollIntervalMs ?? 3000));
  } while (Date.now() <= until);
  throw new PendingTransactionError(hash);
}

/**
 * Checks the wallet's account against the expected one and returns the string the wallet reported,
 * which a request's `from` must carry unchanged (the relay SDK compares it exactly). The wallet
 * may report the same account in another letter case between steps, so each step asks again.
 */
async function assertSigner(options: RegistrationOptions): Promise<string> {
  options.signal?.throwIfAborted();
  // The claim path asks the page's node again, whatever the transport kept.
  await assertNetwork(options.provider, options.config, true);
  await assertChainId(options.wallet, options.config);
  await (options.checkWalletGenesis ?? assertGenesis)(
    options.wallet,
    options.config,
    options.signal,
  );
  options.signal?.throwIfAborted();
  const accounts = await options.wallet.request({ method: "qrl_accounts" });
  if (
    !Array.isArray(accounts) ||
    accounts.length !== 1 ||
    canonicalAddress(accounts[0]) !== canonicalAddress(options.account)
  ) {
    throw new Error("Wallet account changed. Reconnect and check the name before continuing.");
  }
  options.signal?.throwIfAborted();
  const reported: unknown = accounts[0];
  return typeof reported === "string" && /^Q[0-9a-fA-F]{128}$/.test(reported)
    ? reported
    : canonicalAddress(options.account);
}

async function send(
  step: PlanStep,
  input: string,
  options: RegistrationOptions,
  /** The claim also sets the primary name. */
  claimPrimary = false,
): Promise<void> {
  let hash: string | undefined;
  let nonce: string | undefined;
  let requested = false;
  let mined = false;
  try {
    await assertSigner(options);
    const tx = registrationTransaction(input, options.account, step, options.config, claimPrimary);
    const estimate = quantity(
      await options.provider.request({ method: "qrl_estimateGas", params: [tx] }),
    );
    const gas = (estimate * 120n + 99n) / 100n;
    if (gas <= 0n || gas > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid gas estimate");
    const reported = await assertSigner(options);
    options.onUpdate({ step, status: "approval" });
    requested = true;
    // The wallet checks `from` against the account exactly as it reported it (QIP-55 mixed case), so
    // the request carries the string this step's own account check returned. Reads, storage keys
    // and comparisons use the canonical form.
    const wire = { ...tx, from: reported };
    const result = await options.wallet.request({
      method: "qrl_sendTransaction",
      params: [
        options.transport === "extension"
          ? { ...wire, value: "0", gas: Number(gas), type: "0x2" }
          : { ...wire, gas: toQuantity(gas) },
      ],
    });
    if (!isHash(result))
      throw new Error(
        "Wallet returned an invalid transaction hash. Check wallet activity before retrying.",
      );
    hash = result;
    options.onUpdate({ step, status: "pending", hash });
    await waitForReceipt(hash, {
      ...options,
      expected: tx,
      onNonce: (submittedNonce) => {
        nonce = submittedNonce;
        options.onUpdate({ step, status: "pending", hash: result, nonce });
      },
    });
    mined = true;
    options.onUpdate({
      step,
      status: "verifying",
      hash,
      ...(nonce !== undefined ? { nonce } : {}),
    });
    if (
      (step === "primary" || claimPrimary) &&
      (await verifyReverse(options.account, {
        registry: requireContract(options.config, "QNSRegistry"),
        provider: options.provider,
      })) !== registrationName(input).name
    )
      throw new IncompleteRegistrationError();
    const state = await readRegistrationState(input, options.account, options);
    if (!isStepComplete(state, step) || (claimPrimary && !state.complete.primary))
      throw new IncompleteRegistrationError();
    options.onUpdate({
      step,
      status: "confirmed",
      hash,
      ...(nonce !== undefined ? { nonce } : {}),
    });
    options.onState?.(state);
  } catch (error) {
    options.onUpdate({
      step,
      status:
        error instanceof TransactionMismatchError
          ? "mismatched"
          : error instanceof ReplacedTransactionError
            ? "replaced"
            : error instanceof IncompleteRegistrationError
              ? "incomplete"
              : mined
                ? "verification-failed"
                : requested &&
                    !(isRecord(error) && error.code === 4001) &&
                    !(error instanceof RevertedTransactionError)
                  ? "unconfirmed"
                  : "failed",
      ...(hash ? { hash } : {}),
      ...(nonce !== undefined ? { nonce } : {}),
      message: error instanceof Error ? error.message : "Transaction failed",
    });
    throw error;
  }
}

function matchesStoredName(stored: string | null, name: string): boolean {
  if (stored === null) return false;
  try {
    return normalize(stored) === name;
  } catch (error) {
    if (!(error instanceof QnsNameError)) throw error;
    return false;
  }
}

/** Reverse and registry reads stay strict. Forward records use the per-name resolver tolerance. */
export async function readPrimaryState(
  account: string,
  registry: string,
  provider: RpcProvider,
): Promise<{ primary: string | null; reverseName: string | null }> {
  const reverseName = await lookupAddress(account, { registry, provider });
  if (!reverseName) return { primary: null, reverseName };
  let forward: string | null;
  let normalizedName: string | null = null;
  try {
    normalizedName = normalize(reverseName);
    const resolver = await getResolver(normalizedName, { registry, provider });
    forward =
      resolver === null
        ? null
        : await readResolverRecord(
            nodeToHex(namehash(normalizedName)),
            resolver,
            provider,
            "latest",
            "addr(bytes32)",
            decodeAddress,
          );
  } catch (error) {
    // Only an unusable forward resolver or an invalid stored spelling lacks a verified identity.
    if (!(error instanceof UnusableResolverError) && !(error instanceof QnsNameError)) throw error;
    forward = null;
  }
  return {
    primary:
      forward !== null && canonicalAddress(forward) === canonicalAddress(account)
        ? normalizedName
        : null,
    reverseName,
  };
}

/** Each write confirms before the next. Every approval follows the displayed snapshot plan. */
export async function registerName(input: string, options: RegistrationOptions): Promise<string> {
  const { name, node } = registrationName(input);
  const account = canonicalAddress(options.account);
  if (account === ZERO_ADDRESS) throw new Error("Connect a nonzero account");
  await assertDeployment(options);
  await assertSigner(options);
  const initial = await readRegistrationState(name, account, options);
  if (initial.owner !== null && initial.owner !== account)
    throw new Error("This name is already owned by another account");
  const computed = registrationPlan(initial, options.primary);
  const plan = (options.plan ?? computed).map((entry) => ({ ...entry }));
  const changed = () =>
    new Error("Name records changed. Search again to review the remaining approvals.");
  if (
    plan.length !== computed.length ||
    plan.some(
      (entry, index) =>
        entry.step !== computed[index]?.step || entry.required !== computed[index].required,
    )
  )
    throw changed();
  const registry = requireContract(options.config, "QNSRegistry");
  const resolver = requireContract(options.config, "QRLPublicResolver");
  const readConfig = { registry, provider: options.provider };
  const completed: PlanStep[] = [];
  async function requireOwner(): Promise<void> {
    if ((await nameOwner(name, options)) !== account)
      throw new Error("Name ownership changed. Check the name before continuing.");
  }
  async function requireSpelling(): Promise<void> {
    if (
      decodeString(await call(options.provider, resolver, "name(bytes32)", bytes32Word(node))) !==
      name
    )
      throw new Error("Name spelling verification failed");
  }
  // The snapshot fixes the plan. Live guards authorize each step and preserve prior records.
  async function requiresWrite(step: PlanStep): Promise<boolean> {
    if (step === "claim") {
      const owner = await nameOwner(name, options);
      if (owner !== null && owner !== account)
        throw new Error("This name is already owned by another account");
      return owner === null;
    }
    if (step === "register") {
      const owner = await nameOwner(name, options);
      if (owner !== null && owner !== account)
        throw new Error("This name is already owned by another account");
      return owner === null;
    }
    await requireOwner();
    const selected =
      decodeAddress(
        await call(options.provider, registry, "resolver(bytes32)", bytes32Word(node)),
      ) === resolver;
    if (step === "resolver") return !selected;
    if (!selected) throw new IncompleteRegistrationError();
    if (step === "address")
      return (
        decodeAddress(
          await call(options.provider, resolver, "addr(bytes32)", bytes32Word(node)),
        ) !== account
      );
    const resolved = await resolveName(name, readConfig);
    if (resolved === null || canonicalAddress(resolved) !== account)
      throw new Error("Forward resolution is not confirmed. Check records before continuing.");
    if (step === "name")
      return (
        decodeString(await call(options.provider, resolver, "name(bytes32)", bytes32Word(node))) !==
        name
      );
    await requireSpelling();
    // A broken previous primary remains repairable; transport and reverse reads stay strict.
    const primaryState = await readPrimaryState(account, registry, options.provider);
    if (matchesStoredName(primaryState.reverseName, name) && primaryState.primary !== name)
      throw new IncompleteRegistrationError();
    return primaryState.primary !== name;
  }
  for (const { step, required } of plan) {
    await assertSigner(options);
    const state = await readRegistrationState(name, account, options);
    if (step !== "register" && step !== "claim" && state.owner !== account)
      throw new Error("Name ownership changed. Check the name before continuing.");
    if (completed.some((previous) => !isStepComplete(state, previous)))
      throw new IncompleteRegistrationError();
    if ((step === "claim" ? state.controller != null : state.required[step]) !== required)
      throw changed();
    if ((await requiresWrite(step)) !== required) throw changed();
    // The plan decides whether the claim carries the primary flag: it does when the primary
    // name was wanted and the plan has no separate primary step. The grant must still be what
    // the plan assumed, or the claim would send the wrong flag or leave the plan short.
    const planCarriesPrimary = options.primary && !plan.some((entry) => entry.step === "primary");
    if (
      step === "claim" &&
      options.primary &&
      state.controller?.primaryEnabled !== planCarriesPrimary
    )
      throw changed();
    const claimPrimary = step === "claim" && planCarriesPrimary;
    if (!required) {
      if (!isStepComplete(state, step)) throw new IncompleteRegistrationError();
      options.onUpdate({ step, status: "skipped" });
    } else {
      if ((step === "register" || step === "claim") && !(await isAvailable(name, options)))
        throw new Error("This name is no longer available");
      await send(step, name, options, claimPrimary);
    }
    completed.push(step);
    if (step === "name" || step === "claim") {
      await requireSpelling();
      await requireOwner();
    }
    if ((step === "primary" || claimPrimary) && (await verifyReverse(account, readConfig)) !== name)
      throw new Error("Primary name verification failed");
  }
  return name;
}

import { useEffect, useState } from "react";
import { buildSite } from "./buildSite";
import { explorerTxUrl } from "./explorer";
import {
  controllerAddress,
  requireContract,
  isStepComplete,
  registrationPlan,
  registrationSteps,
  type RegistrationPlan,
  type TransactionStatus,
  type NetworkConfig,
  type RegistrationState,
  type RegistrationStep,
  type TransactionUpdate,
} from "@qns/sdk";

export const claimSteps: readonly RegistrationStep[] = registrationSteps;
export const stepDetails = {
  claim: {
    title: "Claim the name",
    description: (name: string) =>
      `Registers ${name} to your address, points it to you and stores its name text in one transaction.`,
    role: "Registrar controller",
    contract: "QRLRegistrarController",
    function: "claim(label, primary)",
  },
  register: {
    title: "Claim the name",
    description: (name: string) => `Registers ${name} to your address.`,
    role: "FIFS registrar",
    contract: "FIFSQRLRegistrar",
    function: "register(label, owner)",
  },
  resolver: {
    title: "Choose where records live",
    description: () => "Tells the QNS registry which contract stores this name's records.",
    role: "QNS registry",
    contract: "QNSRegistry",
    function: "setResolver(node, resolver)",
  },
  address: {
    title: "Point the name to your address",
    description: (name: string) => `Makes ${name} resolve to your wallet address.`,
    role: "Public resolver",
    contract: "QRLPublicResolver",
    function: "setAddr(node, owner)",
  },
  name: {
    title: "Store the name text",
    description: (name: string) => `Saves the spelling ${name} so apps can show your name.`,
    role: "Public resolver",
    contract: "QRLPublicResolver",
    function: "setName(node, name)",
  },
  primary: {
    title: "Make it your primary name",
    description: (name: string) => `People who look up your address see ${name}.`,
    role: "Reverse registrar",
    contract: "ReverseRegistrar",
    function: "setName(name)",
  },
} as const;

export function setupComplete(
  state: RegistrationState | null | undefined,
  primary: boolean,
): boolean {
  return (
    state !== null &&
    state !== undefined &&
    claimSteps.every((step) => (step === "primary" && !primary) || state.complete[step])
  );
}

/** "1 wallet approval", "2 wallet approvals". */
export function approvalCount(count: number): string {
  return `${count} wallet ${count === 1 ? "approval" : "approvals"}`;
}

export function remainingApprovals(
  plan: RegistrationPlan,
  updates: readonly TransactionUpdate[] = [],
): number {
  return plan.filter(({ step, required }) => {
    const update = updates.find((item) => item.step === step);
    return (
      required &&
      (!update ||
        update.status === "approval" ||
        ((update.status === "failed" || update.status === "unconfirmed") && !update.hash))
    );
  }).length;
}

// Every SDK outcome has an explicit presentation and recovery policy.
export const transactionOutcomes = {
  approval: {
    inFlight: true,
    label: "Approve in your wallet now",
    next: "approve in your wallet now",
    recovery: true,
  },
  pending: {
    inFlight: true,
    label: "Sent (waiting for the next block, about a minute)",
    next: "waiting for the network",
    recovery: true,
  },
  verifying: {
    inFlight: false,
    label: "Mined, checking name records",
    next: "checking name records",
    recovery: true,
  },
  confirmed: { inFlight: false, label: "Done", next: "preparing the next step", recovery: false },
  skipped: { inFlight: false, label: "Skipped", next: "preparing the next step", recovery: false },
  failed: { inFlight: false, label: "Failed", next: "step failed", recovery: false },
  mismatched: {
    inFlight: false,
    label: "Transaction does not match",
    next: "transaction does not match; choose a recovery option",
    recovery: true,
  },
  unconfirmed: {
    inFlight: true,
    label: "Sent (waiting for the next block, about a minute)",
    next: "waiting for the network",
    recovery: true,
  },
  replaced: {
    inFlight: false,
    label: "Needs attention: transaction replaced or cancelled",
    next: "transaction replaced or cancelled; choose a recovery option",
    recovery: true,
  },
  incomplete: {
    inFlight: false,
    label: "Needs attention: name records changed",
    next: "name records changed; choose a recovery option",
    recovery: true,
  },
  "verification-failed": {
    inFlight: false,
    label: "Needs attention: could not verify name records",
    next: "could not verify name records; choose a recovery option",
    recovery: true,
  },
} satisfies Record<
  TransactionStatus,
  { label: string; next: string; recovery: boolean; inFlight: boolean }
>;

export function stepStatus(update: TransactionUpdate | undefined): string {
  if (!update || (update.status === "unconfirmed" && !update.hash)) return "Waiting";
  return transactionOutcomes[update.status].label;
}

/** A pending wallet outcome blocks snapshot completion across every recovery source. */
export function transactionInFlight(update: TransactionUpdate): boolean {
  return transactionOutcomes[update.status].inFlight;
}

/** A step waits this long in approval before the page says where to look. */
export const APPROVAL_HELP_AFTER_MS = 20_000;

function OpenWallet({ href }: { href: string | null }) {
  const [long, setLong] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setLong(true);
    }, APPROVAL_HELP_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  return (
    <>
      {href !== null && (
        <p>
          <a className="wallet-link" href={href}>
            Open your wallet
          </a>
        </p>
      )}
      {long && (
        <p className="muted">
          {href === null
            ? "Open the MyQRLWallet app on your phone to confirm this step."
            : "Open the MyQRLWallet app to confirm this step."}
        </p>
      )}
    </>
  );
}

interface ClaimProgressProps {
  name: string;
  config: NetworkConfig;
  primary: boolean;
  state: RegistrationState | null | undefined;
  plan?: RegistrationPlan;
  updates: TransactionUpdate[];
  running: boolean;
  connected?: boolean;
  searching?: boolean;
  searchError?: string | null;
  /** The searched name is registered to an account. */
  taken?: boolean;
  /** Explorer transaction page up to the hash. Defaults to the build's site. */
  explorerTxBase?: string;
  /** Address that brings the wallet app forward, set only on a phone with a relay wallet. */
  walletLink?: string | null;
  /** The same address while the page waits on the wallet before any approval is requested. */
  checkLink?: string | null;
  /** A relay wallet waits for approval on another device than this page. */
  computerRelay?: boolean;
  /** Lets the user stop waiting for the wallet. Absent when nothing waits on it. */
  onStop?: (() => void) | undefined;
}

function nextStepMessage(
  update: TransactionUpdate | undefined,
  allDone: boolean,
  running: boolean,
): string {
  if (update?.status === "unconfirmed" && !update.hash) return "check your wallet activity";
  if (update) return transactionOutcomes[update.status].next;
  if (allDone) return running ? "checking name records" : "search again to verify name records";
  return running ? "preparing the next step" : "ready to continue";
}

function progressFor({
  name,
  primary,
  state,
  plan: suppliedPlan,
  updates,
  running,
  connected = false,
  searching = false,
  searchError = null,
  taken = false,
}: ClaimProgressProps) {
  const plan = suppliedPlan ?? (state ? registrationPlan(state, primary) : null);
  const entries =
    plan ??
    claimSteps
      .filter((step) => step !== "primary" || primary)
      .map((step) => ({ step, required: true }));
  const steps = entries.map(({ step }) => step);
  // The singular forms are for the one-transaction claim; the five-step texts stay as they were.
  const oneStepClaim = steps.includes("claim");
  const progress = entries.map(({ step, required }) => {
    const update = updates.find((item) => item.step === step);
    return {
      step,
      update:
        (!required ||
          (!running && state !== null && state !== undefined && isStepComplete(state, step))) &&
        (!update || update.status === "skipped" || (update.status === "failed" && !update.hash))
          ? { ...update, step, status: "skipped" as const }
          : update,
    };
  });
  const done = progress.filter(
    ({ update }) => update?.status === "confirmed" || update?.status === "skipped",
  ).length;
  const current =
    progress.find(({ update }) => update?.status === "approval") ??
    progress.find(
      ({ update }) =>
        update && (transactionOutcomes[update.status].recovery || update.status === "failed"),
    ) ??
    progress.find(({ update }) => update?.status !== "confirmed" && update?.status !== "skipped");
  const ready =
    setupComplete(state, primary) && !running && !updates.some(transactionInFlight) && !current;
  const summary = ready
    ? `${name} is ready. It resolves to your address${state?.complete.primary ? " and is your primary name" : ""}.`
    : running || updates.length > 0
      ? `Claiming ${name}: ${done} of ${steps.length} ${oneStepClaim && steps.length === 1 ? "step" : "steps"} done, ${nextStepMessage(current?.update, done === steps.length, running)}.`
      : plan && !connected
        ? `Claim ${name}: ${approvalCount(remainingApprovals(plan))}. Connect your wallet to start.`
        : plan
          ? `Set up ${name}: ${approvalCount(remainingApprovals(plan))} remaining.`
          : searchError
            ? "Check the error below and search again."
            : searching
              ? `Reading ${name}...`
              : name && !connected && taken
                ? `${name} is registered. Connect your wallet if it is yours.`
                : name && !connected
                  ? `Connect your wallet to see the approvals ${name} needs.`
                  : "Search for a name to see the steps.";
  return { steps, progress, current, ready, summary };
}

export function ClaimSummary(props: ClaimProgressProps & { quiet?: boolean; id?: string }) {
  return (
    <p
      id={props.id}
      className={props.quiet ? "claim-summary quiet" : "claim-summary"}
      role="status"
    >
      {progressFor(props).summary}
    </p>
  );
}

export function ClaimProgress(props: ClaimProgressProps) {
  const { name, config, explorerTxBase = buildSite.explorerTxBase } = props;
  const { steps, progress, current, ready } = progressFor(props);
  return (
    <div className="claim-progress">
      <ol aria-label="Claim steps">
        {progress.map(({ step, update }, index) => {
          const detail = stepDetails[step];
          const address =
            detail.contract === "QRLRegistrarController"
              ? (controllerAddress(config) ?? "")
              : requireContract(config, detail.contract);
          return (
            <li key={step} aria-current={!ready && current?.step === step ? "step" : undefined}>
              <p className="step-number">
                Step {index + 1} of {steps.length}
              </p>
              <h3>{detail.title}</h3>
              <p className="muted">{detail.description(name)}</p>
              <dl>
                <div className="detail-row">
                  <dt>Status</dt>
                  <dd>{stepStatus(update)}</dd>
                </div>
                {current?.step === step && !ready && (
                  <>
                    <div className="detail-row">
                      <dt>Contract</dt>
                      <dd>
                        {detail.role}{" "}
                        <span className="font-mono" title={address}>
                          {address.slice(0, 9)}...{address.slice(-6)}
                        </span>
                      </dd>
                    </div>
                    <div className="detail-row">
                      <dt>Function</dt>
                      <dd className="font-mono">{detail.function}</dd>
                    </div>
                  </>
                )}
              </dl>
              {current?.step === step && !ready && (
                <p className="muted">No Quanta is sent; you pay a small network fee.</p>
              )}
              {update?.status === "approval" && props.walletLink && (
                <OpenWallet href={props.walletLink} />
              )}
              {update?.status === "approval" && !props.walletLink && props.computerRelay && (
                <OpenWallet href={null} />
              )}
              {update?.hash && (
                <a
                  className="transaction-link"
                  href={explorerTxUrl(explorerTxBase, update.hash)}
                  target="_blank"
                  rel="noreferrer"
                >
                  View transaction
                </a>
              )}
              {update?.message && <p className="muted">{update.message}</p>}
            </li>
          );
        })}
      </ol>
      {props.checkLink && !progress.some(({ update }) => update?.status === "approval") && (
        <OpenWallet href={props.checkLink} />
      )}
      {props.onStop && (
        <button className="secondary mt-4 w-full" onClick={props.onStop}>
          Stop waiting
        </button>
      )}
    </div>
  );
}

import {
  isStepComplete,
  registrationSteps,
  type RegistrationState,
  type TransactionUpdate,
} from "@qns/sdk";
import type { PendingClaim } from "./storage";

export type RecoveryCheck =
  | { status: "pending" | "confirmed" | "replaced" | "not found" }
  // A request with no hash: the account's nonce has not moved since it was sent.
  // `open`: the earlier request is still open in the wallet in this page load.
  | { status: "not sent"; open?: boolean }
  // A request with no hash: the account's nonce has moved on the chain since it was sent.
  | { status: "moved" }
  | { status: "mismatched" | "reverted" | "error"; message: string };

export interface RecoveryChecks {
  original: RecoveryCheck | null;
  // Only the original hash can supply its receipt. Other hashes have independent outcomes.
  tracked: ReadonlyMap<string, RecoveryCheck>;
}

export type RecoveryRecords =
  | { status: "read"; state: Pick<RegistrationState, "complete"> }
  | { status: "error"; message: string };

export interface RecoveryDecision {
  next: "check" | "read" | "keep" | "delete";
  pending: PendingClaim | null;
  updates: TransactionUpdate[];
  message: string | null;
  showFinished: boolean;
}

/** Decide from this check's evidence; saved tracker statuses carry no fresh settlement proof. */
export function decideRecovery(
  saved: PendingClaim,
  checks: RecoveryChecks,
  stateOnly = false,
  records: RecoveryRecords | null = null,
): RecoveryDecision {
  const update = { ...saved.update };
  delete update.message;
  const inFlight = ["approval", "pending", "unconfirmed"].includes(saved.update.status);
  const checked =
    (saved.update.hash ? checks.tracked.get(saved.update.hash.toLowerCase()) : undefined) ??
    checks.original;
  const result: RecoveryCheck | null =
    stateOnly && !inFlight
      ? { status: saved.update.status === "replaced" ? "replaced" : "confirmed" }
      : checked;
  const keep = (
    current: TransactionUpdate,
    message: string | null,
    next: "check" | "read" | "keep" = "keep",
  ): RecoveryDecision => ({
    next,
    pending: { ...saved, update: current },
    updates: [current],
    message,
    showFinished: false,
  });

  if (!result) return { ...keep(saved.update, null, "check"), updates: [] };
  if (result.status === "error") return { ...keep(saved.update, result.message), updates: [] };
  if (result.status === "not sent")
    return {
      ...keep(
        saved.update,
        result.open
          ? "Your wallet has not answered the earlier request. If it shows the request, answer or reject it there. If it shows nothing, reload this page. Your claim is kept."
          : "Your wallet has not sent this step. You can claim again.",
      ),
      updates: [],
    };
  if (result.status === "moved") {
    // The wallet most likely sent this step and the hash never reached the page. The name
    // records decide.
    if (!records) return { ...keep(saved.update, null, "read"), updates: [] };
    if (records.status === "error") return { ...keep(saved.update, records.message), updates: [] };
    if (!isStepComplete(records.state, update.step))
      return {
        ...keep(
          saved.update,
          "Another transaction from this account was mined, and this step is not done. You can send it again.",
        ),
        updates: [],
      };
  }
  if (result.status === "mismatched")
    return keep({ ...update, status: "mismatched" }, result.message);
  if (result.status === "reverted")
    return {
      next: "delete",
      pending: null,
      updates: [{ ...update, status: "failed", message: result.message }],
      message: result.message,
      showFinished: false,
    };

  const status =
    result.status === "not found"
      ? "pending"
      : result.status === "moved"
        ? "confirmed"
        : result.status;
  const checkedUpdate: TransactionUpdate = {
    ...update,
    status:
      status === "confirmed" ? "verifying" : status === "replaced" ? "replaced" : "unconfirmed",
  };
  if (!records) return keep(checkedUpdate, null, "read");
  if (records.status === "error")
    return keep(
      status === "pending"
        ? checkedUpdate
        : {
            ...update,
            status: status === "confirmed" ? "verification-failed" : "replaced",
            message: records.message,
          },
      records.message,
    );
  if (status === "pending")
    return keep(
      checkedUpdate,
      "Confirmation is still pending. Re-check name state or discard pending state to continue.",
    );
  if (!stateOnly && status === "confirmed" && !isStepComplete(records.state, update.step)) {
    const message =
      "The expected name record is still incomplete. Re-check name state to continue.";
    return keep({ ...update, status: "incomplete", message }, message);
  }

  const steps = registrationSteps.filter((step) => step !== "primary" || saved.primary);
  const showFinished = steps.every((step) => records.state.complete[step]);
  if (update.step === "claim" && isStepComplete(records.state, "claim")) {
    // The one-transaction claim is one confirmed step. Its hash stays only when this check
    // found that very transaction mined; a replaced or unchecked claim is shown as done by
    // the name records alone, with no transaction to link.
    const landed = result === checked && result.status === "confirmed";
    return {
      next: "delete",
      pending: null,
      updates: [
        landed ? { ...update, status: "confirmed" } : { step: "claim", status: "confirmed" },
      ],
      message: showFinished
        ? null
        : status === "replaced"
          ? "The saved nonce has been used. Name records were checked; continue from the first incomplete step."
          : "Name records were checked. Continue from the first incomplete step.",
      showFinished,
    };
  }
  return {
    next: "delete",
    pending: null,
    updates: steps
      .filter((step) => records.state.complete[step])
      .map((step) => ({ step, status: "skipped" })),
    message: showFinished
      ? null
      : status === "replaced"
        ? "The saved nonce has been used. Name records were checked; continue from the first incomplete step."
        : "Name records were checked. Continue from the first incomplete step.",
    showFinished,
  };
}

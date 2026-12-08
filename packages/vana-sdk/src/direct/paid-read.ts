import type { Address, Hex } from "viem";
import { PaidReadError, PersonalServerReadError } from "./errors";
import {
  buildEscrowPaymentHeader,
  paymentResponseMetadataFromHeader,
  type EscrowPaymentHeaderConfig,
} from "./escrow-payment";
import type {
  DirectPaymentResponseMetadata,
  PersonalServerDataAccessPaymentOperation,
  PersonalServerGrantPaymentOperation,
} from "./types";

export type RecoverablePaymentOperation =
  | PersonalServerDataAccessPaymentOperation
  | (PersonalServerGrantPaymentOperation &
      Pick<
        PersonalServerDataAccessPaymentOperation,
        "accessRecord" | "paymentNonce"
      >);

/** Exact read basis from the live Personal Server admission authority. */
export interface PaidReadBasis {
  readonly ownerAddress: Address;
  readonly generation: string;
  /** Digest of the selected finalized view. */
  readonly finalizedView: Hex;
  /** Digest of the exact query, including its order. */
  readonly query: Hex;
  /** Digest of the applicable grant projection. */
  readonly grantProjection: Hex;
}

/** Local binding between an exact read and the original payer-signed request. */
export interface PaidReadIdentity {
  readonly payerAddress: Address;
  readonly scope: string;
  readonly grantId: string;
  readonly basis: PaidReadBasis;
  readonly accessRecordId: Hex;
  readonly opType: RecoverablePaymentOperation["opType"];
  readonly chainId: number;
  readonly escrowContract: Address;
  readonly amount: string;
  readonly asset: string;
  readonly paymentNonce: string;
  /** Exact encoded X-PAYMENT, including the payer and access-record signatures. */
  readonly paymentHeader: string;
}

/** Durable recovery state. The signed request stays immutable after creation. */
export interface SavedPaidRead {
  readonly identity: PaidReadIdentity;
  readonly receipt?: DirectPaymentResponseMetadata;
}

/**
 * App-provided adapter over durable storage, shared by any handoff device.
 * Protect the signed request as a payment authorization. Keep unresolved
 * entries available so an absent record means a fresh operation.
 */
export interface PaidReadStore {
  /** Reject on storage failure. Return null only when the operation is absent. */
  get(operationId: string): Promise<SavedPaidRead | null>;
  /** Atomically install the identity if absent. Resolve after durable commit. */
  create(operationId: string, identity: PaidReadIdentity): Promise<boolean>;
  /** Durably attach the receipt without replacing the identity. */
  saveReceipt(
    operationId: string,
    receipt: DirectPaymentResponseMetadata,
  ): Promise<void>;
}

/** The read and payment the admission authority must check. */
export type PaidReadAdmission =
  | {
      stage: "challenge";
      personalServerUrl: string;
      payerAddress: Address;
      scope: string;
      grantId: string;
      challenge: RecoverablePaymentOperation;
    }
  | {
      stage: "dispatch";
      personalServerUrl: string;
      identity: PaidReadIdentity;
    };

/** Recovery for one logical read. Use the same operation ID after a restart or handoff. */
export interface PaidReadRecovery {
  /**
   * App-assigned ID for this read. Keep it stable even when the view or grant
   * changes. Allocate a distinct ID for each deliberately new read.
   */
  operationId: string;
  store: PaidReadStore;
  /**
   * Resolve the exact basis of this challenge or recheck the stored identity
   * just before sending. Use the current Personal Server's authoritative
   * admission, including grant and nonce freshness. Return null if it cannot
   * still admit the payment. The Personal Server also checks at delivery.
   */
  admit(request: PaidReadAdmission): Promise<PaidReadBasis | null>;
}

/** Payment evidence retained when a paid read fails to deliver data. */
export type PaidReadFailure =
  | { status: "payment-status-unknown"; dataSent?: false }
  | { status: "payment-not-sent"; dataSent: false }
  | {
      status: "receipt-saved" | "receipt-observed";
      receipt: DirectPaymentResponseMetadata;
      dataSent?: false;
    };

export async function savePaidRead(params: {
  recovery: PaidReadRecovery;
  personalServerUrl: string;
  payerAddress: Address;
  scope: string;
  required: RecoverablePaymentOperation;
  escrow: EscrowPaymentHeaderConfig;
}): Promise<SavedPaidRead> {
  const { recovery, payerAddress, scope, required, escrow } = params;
  const { grantId } = required;

  const existing = await recovery.store.get(recovery.operationId);
  if (existing) return existing;

  const admitted = await recovery.admit({
    stage: "challenge",
    personalServerUrl: params.personalServerUrl,
    payerAddress,
    scope,
    grantId,
    challenge: required,
  });
  if (!admitted) {
    throw new PersonalServerReadError(
      "The Personal Server could not admit the paid read",
    );
  }

  const basis = { ...admitted };
  const paymentHeader = await buildEscrowPaymentHeader({
    payerAddress,
    required,
    config: escrow,
  });
  const identity: PaidReadIdentity = {
    payerAddress,
    scope,
    grantId,
    basis,
    accessRecordId: required.accessRecord.recordId,
    opType: required.opType,
    chainId: escrow.chainId,
    escrowContract: escrow.escrowContract,
    amount: required.amount,
    asset: required.asset,
    paymentNonce: required.paymentNonce,
    paymentHeader,
  };

  try {
    if (await recovery.store.create(recovery.operationId, identity)) {
      return { identity };
    }
    const winner = await recovery.store.get(recovery.operationId);
    if (winner) return winner;
    throw new Error(
      "The paid-read identity disappeared after a concurrent write",
    );
  } catch (cause) {
    throw new PaidReadError(
      "Could not durably save the signed payment request",
      recovery.operationId,
      identity,
      { status: "payment-not-sent", dataSent: false },
      cause,
    );
  }
}

export async function isPaidReadAdmitted(
  identity: PaidReadIdentity,
  recovery: PaidReadRecovery,
  personalServerUrl: string,
): Promise<boolean> {
  const current = await recovery.admit({
    stage: "dispatch",
    personalServerUrl,
    identity,
  });
  const { basis } = identity;
  return (
    !!current &&
    current.ownerAddress.toLowerCase() === basis.ownerAddress.toLowerCase() &&
    current.generation === basis.generation &&
    current.finalizedView.toLowerCase() === basis.finalizedView.toLowerCase() &&
    current.query.toLowerCase() === basis.query.toLowerCase() &&
    current.grantProjection.toLowerCase() ===
      basis.grantProjection.toLowerCase()
  );
}

export function readMatchingPaymentReceipt(
  identity: PaidReadIdentity,
  header: string | null,
): DirectPaymentResponseMetadata | undefined {
  const receipt = paymentResponseMetadataFromHeader(
    header,
    identity.payerAddress,
  );
  const opId =
    identity.opType === "grant" ? identity.grantId : identity.accessRecordId;
  if (
    receipt &&
    receipt.opType === identity.opType &&
    receipt.opId.toLowerCase() === opId.toLowerCase() &&
    receipt.asset.toLowerCase() === identity.asset.toLowerCase() &&
    receipt.amount === identity.amount &&
    receipt.paymentNonce === identity.paymentNonce
  ) {
    return receipt;
  }
  return undefined;
}

/**
 * Typed errors for the Direct Data Controller flow.
 *
 * @remarks
 * These extend {@link VanaError} so direct-controller callers can branch on the
 * structured `code` field. The messages map to the failure modes documented in
 * the builder guide ("Common Errors").
 *
 * @category Direct
 * @module direct/errors
 */

import { VanaError } from "../errors";
import type { PaidReadFailure, PaidReadIdentity } from "./paid-read";

/** Thrown when configuration passed to {@link createDirectDataController} is invalid. */
export class DirectConfigError extends VanaError {
  constructor(
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message, "DIRECT_CONFIG_ERROR");
  }
}

/**
 * Thrown when {@link DirectDataController.readApprovedData} is called for a
 * request that is not yet approved (missing grantId, scope, or personalServerUrl).
 */
export class AccessNotApprovedError extends VanaError {
  constructor(
    message = "Access request is not approved yet",
    public readonly details?: Record<string, unknown>,
  ) {
    super(message, "DIRECT_ACCESS_NOT_APPROVED");
  }
}

/**
 * Thrown when a caller asks {@link DirectDataController.readApprovedData} for a
 * scope the user did not approve on this request.
 *
 * @remarks
 * Raised before any network call, so an unapproved scope never reaches the
 * Personal Server and never settles a fee. `details` carries the requested
 * scope and the scopes actually approved.
 */
export class ScopeNotApprovedError extends VanaError {
  constructor(
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message, "DIRECT_SCOPE_NOT_APPROVED");
  }
}

/** Thrown when the Personal Server cannot be reached or returns an error. */
export class PersonalServerReadError extends VanaError {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message, "DIRECT_PERSONAL_SERVER_READ_ERROR");
  }
}

/**
 * Thrown when a Personal Server requires payment (HTTP 402) but no escrow config
 * is set, or the read still requires payment after escrow settlement.
 *
 * @remarks
 * `details` carries structured debug data (`scope`, `grantId`, `asset`,
 * `amount`, and — after a settlement attempt — the `payment` receipt) so callers
 * can see exactly what was owed.
 */
export class PaymentRequiredError extends VanaError {
  constructor(
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message, "DIRECT_PAYMENT_REQUIRED");
  }
}

/**
 * The app's escrow balance can't cover the read: the gateway refused the
 * payment (402 "Insufficient finalized balance"), so nothing was charged and
 * the read can be retried after a top-up. A {@link PaymentRequiredError}, so
 * existing `instanceof PaymentRequiredError` checks still match.
 */
export class EscrowBalanceTooLowError extends PaymentRequiredError {}

/** A paid read did not complete. Keep the operation ID and inspect `outcome`. */
export class PaidReadError extends VanaError {
  /** The read binding. The reusable payment authorization stays in storage. */
  public readonly identity: Omit<PaidReadIdentity, "paymentHeader">;

  constructor(
    message: string,
    public readonly operationId: string,
    { paymentHeader: _paymentHeader, ...identity }: PaidReadIdentity,
    public readonly outcome: PaidReadFailure,
    public override readonly cause?: unknown,
  ) {
    super(message, "DIRECT_PAID_READ_ERROR");
    this.identity = identity;
  }
}

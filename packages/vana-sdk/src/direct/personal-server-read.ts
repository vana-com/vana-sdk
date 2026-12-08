/**
 * Personal Server data-read request builder and the 402 -> escrow-pay -> retry loop.
 *
 * @remarks
 * The read targets the Personal Server data path (`/v1/data/{scope}`),
 * authenticates with a Web3Signed header (built on {@link buildWeb3SignedHeader}),
 * and — on `402 Payment Required` — signs the challenged escrow operation and
 * retries once.
 *
 * The 402 body is parsed into a validated grant or receipt-bound data-access
 * operation, which drives the escrow settlement.
 *
 * @category Direct
 * @module direct/personal-server-read
 */

import { sha256, stringToHex } from "viem";
import { buildWeb3SignedHeader } from "../auth/web3-signed-builder";
import type { Web3SignedSignFn } from "../auth/web3-signed-builder";
import {
  NATIVE_ASSET_ADDRESS,
  type EscrowAccessRecord,
} from "../protocol/escrow";
import {
  buildEscrowPaymentHeader,
  DATA_ACCESS_OP_TYPE,
  GRANT_OP_TYPE,
  paymentResponseMetadataFromHeader,
  type EscrowPaymentHeaderConfig,
} from "./escrow-payment";
import {
  EscrowBalanceTooLowError,
  PaidReadError,
  PaymentRequiredError,
  PersonalServerReadError,
} from "./errors";
import { DataPointDeletedError } from "../errors";
import {
  isDataPointTombstone,
  tombstoneDeletedAt,
} from "../protocol/data-point-deletion";
import { readJsonValue } from "../utils/response-body";
import {
  isPaidReadAdmitted,
  readMatchingPaymentReceipt,
  savePaidRead,
  type PaidReadRecovery,
  type RecoverablePaymentOperation,
  type SavedPaidRead,
} from "./paid-read";
import type {
  DirectPaymentResponseMetadata,
  PersonalServerDataAccessPaymentOperation,
  PersonalServerPaymentOperation,
} from "./types";

export { PaidReadError } from "./errors";
export type {
  PaidReadAdmission,
  PaidReadBasis,
  PaidReadFailure,
  PaidReadIdentity,
  PaidReadRecovery,
  PaidReadStore,
  SavedPaidRead,
} from "./paid-read";

/** Minimal `Response`-like shape so the read loop is testable without a DOM. */
export interface FetchResponseLike {
  ok: boolean;
  status: number;
  statusText: string;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
}

/** Minimal `fetch` signature accepted by {@link readPersonalServerData}. */
export type PersonalServerFetch = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
  },
) => Promise<FetchResponseLike>;

/** A built, ready-to-send Personal Server data read request. */
export interface PersonalServerDataReadRequest {
  /** Absolute URL of the read endpoint. */
  url: string;
  /** HTTP method (always `"GET"`). */
  method: "GET";
  /** Request path used in the Web3Signed `uri` claim (e.g. `/v1/data/{scope}`). */
  path: string;
  /** Headers including the Web3Signed `Authorization` value. */
  headers: Record<string, string>;
}

/**
 * Transport-level retry knobs for {@link readPersonalServerData}.
 *
 * @remarks
 * Applies only when the underlying `fetch` **throws** (connection reset, DNS,
 * socket died mid-handshake — the browser-PS relay drop window). A received
 * HTTP response is never retried here: 402 has its own payment loop and other
 * statuses are surfaced to the caller unchanged.
 */
export interface PersonalServerTransportRetryOptions {
  /** Total attempts including the first (default 3). `1` disables retries. */
  attempts?: number;
  /** Delay before the first retry (ms); doubles per retry (default 1_000). */
  initialDelayMs?: number;
  /** Cap on the between-retry delay (ms, default 5_000). */
  maxDelayMs?: number;
}

const TRANSPORT_RETRY_DEFAULTS: Required<PersonalServerTransportRetryOptions> =
  {
    attempts: 3,
    initialDelayMs: 1_000,
    maxDelayMs: 5_000,
  };

/** Clamp a caller-supplied attempt count to a finite integer >= 1. */
function resolveAttempts(attempts: number): number {
  return Number.isFinite(attempts) ? Math.max(1, Math.floor(attempts)) : 1;
}

/** An aborted request is the caller's intent to stop — never retry it. */
function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Run a fetch with bounded transport retries.
 *
 * Each attempt rebuilds the request via `buildRequest` so the Web3Signed
 * header is freshly signed (local app-key signature — cheap), while letting
 * the caller pin anything that must NOT be regenerated across attempts
 * (an already-signed `X-PAYMENT` header keeps its paymentNonce, so a retry
 * can never mint a second escrow payment for the same read).
 */
async function fetchWithTransportRetry(
  fetchFn: PersonalServerFetch,
  buildRequest: () => Promise<{
    url: string;
    method: string;
    headers: Record<string, string>;
  }>,
  retry: Required<PersonalServerTransportRetryOptions>,
): Promise<FetchResponseLike> {
  const attempts = resolveAttempts(retry.attempts);
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) {
      await sleep(
        Math.min(retry.maxDelayMs, retry.initialDelayMs * 2 ** (attempt - 1)),
      );
    }
    const request = await buildRequest();
    try {
      return await fetchFn(request.url, {
        method: request.method,
        headers: request.headers,
      });
    } catch (error) {
      // An abort is a deliberate cancellation, not a flaky tunnel — surface it
      // immediately instead of burning attempts (and backoff) on it.
      if (isAbortError(error)) {
        throw error;
      }
      lastError = error;
    }
  }
  throw lastError;
}

/** Outcome of {@link readPersonalServerData}. */
export interface PersonalServerReadResult {
  /** The decoded JSON payload returned by the Personal Server. */
  data: unknown;
  /**
   * Shape-validated but unauthenticated payment metadata echoed by the
   * Personal Server. Never treat this field as accounting proof.
   */
  payment?: DirectPaymentResponseMetadata;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Compute the data path for a scope (`/v1/data/{scope}`). */
export function dataPathForScope(scope: string): string {
  return `/v1/data/${encodeURIComponent(scope)}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringField(
  record: Record<string, unknown> | undefined,
  field: string,
): string | undefined {
  const value = record?.[field];
  return typeof value === "string" ? value : undefined;
}

function parseAccessRecord(value: unknown): EscrowAccessRecord | undefined {
  const record = asRecord(value);
  const dataPointId = stringField(record, "dataPointId");
  const version = stringField(record, "version");
  const accessor = stringField(record, "accessor");
  const recordId = stringField(record, "recordId");
  const signature = stringField(record, "signature");

  if (!dataPointId || !version || !accessor || !recordId || !signature) {
    return undefined;
  }

  const binding = asRecord(record?.readBinding);
  const scope = stringField(binding, "scope");
  const grantVersion = stringField(binding, "grantVersion");
  const viewDigest = stringField(binding, "viewDigest");
  if (
    record?.readBinding !== undefined &&
    (!scope ||
      !grantVersion ||
      !isUint256Decimal(grantVersion, false) ||
      !viewDigest ||
      !isBytes32Hex(viewDigest))
  ) {
    return undefined;
  }

  return {
    ...(scope &&
      grantVersion &&
      viewDigest && {
        readBinding: {
          scope,
          grantVersion,
          viewDigest: viewDigest as `0x${string}`,
        },
      }),
    dataPointId: dataPointId as `0x${string}`,
    version,
    accessor: accessor as `0x${string}`,
    recordId: recordId as `0x${string}`,
    signature: signature as `0x${string}`,
  };
}

function isBytes32Hex(value: string): boolean {
  return /^0x[0-9a-fA-F]{64}$/.test(value);
}

const UINT256_MAX = (1n << 256n) - 1n;

function isAddressHex(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

function isUint256Decimal(value: string, allowZero: boolean): boolean {
  const pattern = allowZero ? /^(0|[1-9]\d*)$/ : /^[1-9]\d*$/;
  return (
    value.length <= UINT256_MAX.toString().length &&
    pattern.test(value) &&
    BigInt(value) <= UINT256_MAX
  );
}

function isValidDataAccessRecord(record: EscrowAccessRecord): boolean {
  return (
    isBytes32Hex(record.dataPointId) &&
    isUint256Decimal(record.version, false) &&
    isAddressHex(record.accessor) &&
    isBytes32Hex(record.recordId) &&
    /^0x[0-9a-fA-F]{130}$/.test(record.signature)
  );
}

function parseLegacyGrantOperation(params: {
  challengeGrantId?: string;
  challengeOpId?: string;
  challengeOpType?: string;
  grantId: string;
}): { opType: typeof GRANT_OP_TYPE; opId: string } {
  const { challengeGrantId, challengeOpId, challengeOpType, grantId } = params;

  const opType = challengeOpType ?? GRANT_OP_TYPE;
  if (opType !== GRANT_OP_TYPE) {
    throw new PersonalServerReadError(
      "Personal Server payment challenge used an unsupported escrow op type",
      402,
      { opType: challengeOpType },
    );
  }

  const opId = challengeOpId ?? challengeGrantId ?? grantId;

  if (!opId || !isBytes32Hex(opId)) {
    throw new PersonalServerReadError(
      "Personal Server payment challenge used an invalid escrow op id",
      402,
      { opId },
    );
  }

  if (opId.toLowerCase() !== grantId.toLowerCase()) {
    throw new PersonalServerReadError(
      "Personal Server payment challenge did not match the requested grant",
      402,
      { opId, grantId },
    );
  }

  return { opType: GRANT_OP_TYPE, opId };
}

function hasDataAccessMarker(body: Record<string, unknown>): boolean {
  if (stringField(body, "opType") === DATA_ACCESS_OP_TYPE) return true;
  return (
    Array.isArray(body.accepts) &&
    body.accepts.some((value) => {
      const accept = asRecord(value);
      return (
        stringField(asRecord(accept?.message), "opType") === DATA_ACCESS_OP_TYPE
      );
    })
  );
}

function parseCanonicalDataAccessAccept(
  value: unknown,
): Omit<PersonalServerDataAccessPaymentOperation, "grantId" | "raw"> | null {
  const accept = asRecord(value);
  const message = asRecord(accept?.message);
  if (
    stringField(accept, "scheme") !== "vana-escrow-grant" ||
    stringField(message, "opType") !== DATA_ACCESS_OP_TYPE
  ) {
    return null;
  }

  const network = stringField(accept, "network");
  const payerAddress = stringField(message, "payerAddress");
  const opId = stringField(message, "opId");
  const asset = stringField(message, "asset");
  const amount = stringField(message, "amount");
  const paymentNonce = stringField(message, "paymentNonce");
  const accessRecord = parseAccessRecord(accept?.accessRecord);
  const acceptAsset = stringField(accept, "asset");
  const acceptAmount = stringField(accept, "amount");

  if (
    !network ||
    !payerAddress ||
    !isAddressHex(payerAddress) ||
    !opId ||
    !isBytes32Hex(opId) ||
    !asset ||
    !isAddressHex(asset) ||
    !amount ||
    !isUint256Decimal(amount, true) ||
    !paymentNonce ||
    !isUint256Decimal(paymentNonce, false) ||
    !accessRecord ||
    !isValidDataAccessRecord(accessRecord) ||
    payerAddress.toLowerCase() !== accessRecord.accessor.toLowerCase() ||
    opId.toLowerCase() !== accessRecord.recordId.toLowerCase() ||
    !acceptAsset ||
    acceptAsset.toLowerCase() !== asset.toLowerCase() ||
    acceptAmount !== amount
  ) {
    return null;
  }

  return {
    opType: DATA_ACCESS_OP_TYPE,
    opId,
    network,
    paymentNonce,
    accessRecord,
    asset,
    amount,
  };
}

function parseCanonicalDataAccessPayment(params: {
  body: Record<string, unknown>;
  grantId: string;
  raw: unknown;
}): PersonalServerDataAccessPaymentOperation | undefined {
  const { body, grantId, raw } = params;
  if (body.x402Version !== 1 || body.error !== "PAYMENT_REQUIRED") {
    throw new PersonalServerReadError(
      "Personal Server data-access payment response was not a canonical x402 challenge",
      402,
    );
  }

  const operation = Array.isArray(body.accepts)
    ? body.accepts
        .map(parseCanonicalDataAccessAccept)
        .find((candidate) => candidate !== null)
    : undefined;
  if (!operation) {
    return undefined;
  }

  return { grantId, raw, ...operation };
}

function preferredLegacyAccept(body: Record<string, unknown>) {
  if (!Array.isArray(body.accepts)) return undefined;
  return body.accepts.map(asRecord).find((accept) => {
    const message = asRecord(accept?.message);
    return (
      stringField(accept, "scheme") === "vana-escrow-grant" &&
      stringField(message, "opType") === GRANT_OP_TYPE
    );
  });
}

/**
 * Build a Web3Signed-authenticated Personal Server data read request.
 *
 * @param params - Personal Server URL, scope, grant id, and an EIP-191 signer.
 * @returns The request URL, method, path, and headers (including `Authorization`).
 */
export async function buildPersonalServerDataReadRequest(params: {
  /** Base URL of the user's Personal Server. */
  personalServerUrl: string;
  /** Scope to read (e.g. `"icloud_notes.notes"`). */
  scope: string;
  /** Grant id authorizing the read. */
  grantId: string;
  /** EIP-191 signer for the Web3Signed header (the app key). */
  signMessage: Web3SignedSignFn;
}): Promise<PersonalServerDataReadRequest> {
  const base = stripTrailingSlash(params.personalServerUrl);
  const path = dataPathForScope(params.scope);
  const authorization = await buildWeb3SignedHeader({
    signMessage: params.signMessage,
    aud: base,
    method: "GET",
    uri: path,
    grantId: params.grantId,
  });
  const headers: Record<string, string> = {
    Authorization: authorization,
    Accept: "application/json",
  };
  return { url: `${base}${path}`, method: "GET", path, headers };
}

/**
 * Parse a `402 Payment Required` body into a validated payment operation.
 *
 * @remarks
 * Accepts a few field spellings and falls back to the read's own grantId and the
 * native asset when a field is absent from a legacy grant challenge.
 *
 * Receipt-bound `data_access` uses a fail-closed canonical path: one compatible
 * `accepts` entry must contain the scheme, network, message, and complete
 * receipt. Its positive uint256 `paymentNonce` is mandatory because the
 * Personal Server encodes challenge freshness in that nonce and checks it on
 * retry. This parser shape-validates the receipt and binds `opId` to `recordId`;
 * it does not recover or verify the server signature.
 *
 * @param res - The 402 response.
 * @param grantId - The grant id of the read (default legacy grant `opId`).
 * @returns The parsed payment requirement.
 */
export async function parsePersonalServerPaymentRequired(
  res: FetchResponseLike,
  grantId: string,
): Promise<PersonalServerPaymentOperation> {
  let raw: unknown = undefined;
  try {
    raw = await res.json();
  } catch {
    raw = undefined;
  }
  const body = asRecord(raw) ?? {};
  if (hasDataAccessMarker(body)) {
    const dataAccessOperation = parseCanonicalDataAccessPayment({
      body,
      grantId,
      raw,
    });
    if (dataAccessOperation) return dataAccessOperation;
  }

  // Legacy grant challenges predate the canonical x402 envelope. Retain their
  // field fallbacks only for truly flat bodies. Once an accepts envelope is
  // present, validate its canonical framing and select only a compatible offer.
  const hasAcceptsEnvelope = Object.prototype.hasOwnProperty.call(
    body,
    "accepts",
  );
  if (
    hasAcceptsEnvelope &&
    (body.x402Version !== 1 || body.error !== "PAYMENT_REQUIRED")
  ) {
    throw new PersonalServerReadError(
      "Personal Server grant payment response was not a canonical x402 challenge",
      402,
    );
  }
  const accept = preferredLegacyAccept(body);
  if (hasDataAccessMarker(body) && !accept) {
    throw new PersonalServerReadError(
      "Personal Server data-access payment challenge was untrusted or incomplete",
      402,
    );
  }
  if (hasAcceptsEnvelope && !accept) {
    throw new PersonalServerReadError(
      "Personal Server grant payment challenge had no compatible escrow offer",
      402,
    );
  }

  if (accept) {
    const message = asRecord(accept.message);
    const network = stringField(accept, "network");
    const payerAddress = stringField(message, "payerAddress");
    const opId = stringField(message, "opId");
    const asset = stringField(message, "asset");
    const amount = stringField(message, "amount");
    const paymentNonce = stringField(message, "paymentNonce");
    const acceptAsset = stringField(accept, "asset");
    const acceptAmount = stringField(accept, "amount");
    const accessRecord = parseAccessRecord(accept.accessRecord);
    const hasAccessRecord = accept.accessRecord !== undefined;
    if (
      !network ||
      !payerAddress ||
      !isAddressHex(payerAddress) ||
      !opId ||
      !isBytes32Hex(opId) ||
      !asset ||
      !isAddressHex(asset) ||
      !amount ||
      !isUint256Decimal(amount, true) ||
      !paymentNonce ||
      !isUint256Decimal(paymentNonce, false) ||
      !acceptAsset ||
      acceptAsset.toLowerCase() !== asset.toLowerCase() ||
      acceptAmount !== amount ||
      (hasAccessRecord &&
        (!accessRecord ||
          !isValidDataAccessRecord(accessRecord) ||
          accessRecord.accessor.toLowerCase() !==
            payerAddress.toLowerCase())) ||
      (amount === "0" && !accessRecord)
    ) {
      throw new PersonalServerReadError(
        "Personal Server grant payment challenge was untrusted or incomplete",
        402,
      );
    }
    const operation = parseLegacyGrantOperation({
      challengeOpId: opId,
      challengeOpType: stringField(message, "opType"),
      grantId,
    });
    return {
      grantId,
      ...operation,
      network,
      paymentNonce,
      asset,
      amount,
      raw,
      ...(accessRecord ? { accessRecord } : {}),
    };
  }

  const challengeGrantId = stringField(body, "grantId");
  const challengeOpId = stringField(body, "opId");
  const challengeOpType = stringField(body, "opType");

  const accessRecord = parseAccessRecord(body.accessRecord);
  if (accessRecord?.readBinding) {
    throw new PersonalServerReadError(
      "Finalized-read payment requires a canonical grant offer",
      402,
    );
  }
  const operation = parseLegacyGrantOperation({
    challengeGrantId,
    challengeOpId,
    challengeOpType,
    grantId,
  });

  const amountValue =
    stringField(body, "amount") ??
    stringField(body, "maxAmountRequired") ??
    "0";
  const payment = {
    grantId,
    network: stringField(body, "network"),
    paymentNonce: stringField(body, "paymentNonce"),
    asset: stringField(body, "asset") ?? NATIVE_ASSET_ADDRESS,
    amount: amountValue,
    raw,
  };
  return {
    ...payment,
    ...operation,
    ...(accessRecord ? { accessRecord } : {}),
  };
}

function hasPositiveAmount(amount: string): boolean {
  if (!/^\d+$/.test(amount)) return false;
  return BigInt(amount) > 0n;
}

function isReceiptOnlyGrantAcknowledgment(
  required: PersonalServerPaymentOperation,
  payerAddress: string,
): boolean {
  return (
    required.opType === GRANT_OP_TYPE &&
    required.amount === "0" &&
    required.accessRecord !== undefined &&
    isValidDataAccessRecord(required.accessRecord) &&
    required.accessRecord.accessor.toLowerCase() === payerAddress.toLowerCase()
  );
}

function isRecoverablePayment(
  required: PersonalServerPaymentOperation,
  scope: string,
  payerAddress: string,
): required is RecoverablePaymentOperation {
  if (required.opType === DATA_ACCESS_OP_TYPE) return true;
  const { accessRecord, paymentNonce } = required;
  const binding = accessRecord?.readBinding;
  if (
    !paymentNonce ||
    !binding ||
    binding.scope !== scope ||
    accessRecord.accessor.toLowerCase() !== payerAddress.toLowerCase()
  ) {
    return false;
  }

  // Verify the opening before signing. Personal Server and Gateway verify
  // the separate server signature that authenticates this record ID.
  const recordId = accessRecord.recordId.toLowerCase();
  const salt = recordId.slice(2, 34);
  const digest = sha256(
    stringToHex(
      JSON.stringify([
        "ps-finalized-paid-read-v1",
        salt,
        binding.scope,
        required.opId.toLowerCase(),
        binding.grantVersion,
        required.asset.toLowerCase(),
        required.amount,
        paymentNonce,
        binding.viewDigest,
      ]),
    ),
  );
  return recordId === `0x${salt}${digest.slice(2, 34)}`;
}

/**
 * Read approved data from a Personal Server, settling a 402 via escrow.
 *
 * @remarks
 * Sends a Web3Signed-authenticated `GET /v1/data/{scope}`. On `402`, parses what
 * is owed, authorizes the challenged escrow operation, and retries once. If
 * escrow is not configured, throws {@link PaymentRequiredError} carrying the
 * parsed requirement so callers can debug amount/asset.
 *
 * Transport failures (fetch throwing — the browser-PS relay reconnect window)
 * are retried with backoff per `transportRetry` (default 3 attempts). The paid
 * retry reuses the already-signed `X-PAYMENT` header, so transport retries can
 * never double-pay.
 *
 * With `paidRead`, persists the signed request before dispatch and checks live
 * admission before every send. {@link PaidReadError} carries the operation
 * identity and payment outcome if the read fails.
 *
 * @param params - Connection details, app signer, and optional escrow, recovery, and fetch.
 * @returns `{ data, payment? }`.
 */
export async function readPersonalServerData(params: {
  personalServerUrl: string;
  scope: string;
  grantId: string;
  payerAddress: `0x${string}`;
  signMessage: Web3SignedSignFn;
  escrow?: EscrowPaymentHeaderConfig;
  fetchFn?: PersonalServerFetch;
  transportRetry?: PersonalServerTransportRetryOptions;
  paidRead?: PaidReadRecovery;
}): Promise<PersonalServerReadResult> {
  const fetchFn =
    params.fetchFn ?? (globalThis.fetch as unknown as PersonalServerFetch);
  if (!fetchFn) {
    throw new PersonalServerReadError(
      "No fetch implementation available for Personal Server read",
    );
  }
  const transportRetry = {
    ...TRANSPORT_RETRY_DEFAULTS,
    ...params.transportRetry,
  };

  const buildRequest = () =>
    buildPersonalServerDataReadRequest({
      personalServerUrl: params.personalServerUrl,
      scope: params.scope,
      grantId: params.grantId,
      signMessage: params.signMessage,
    });

  const recovery = params.paidRead;
  const dispatch = (attempt: SavedPaidRead, recovery: PaidReadRecovery) =>
    sendPaidRead({
      ...params,
      attempt,
      recovery,
      buildRequest,
      fetchFn,
      transportRetry,
    });
  if (recovery) {
    const saved = await recovery.store.get(recovery.operationId);
    if (saved) return dispatch(saved, recovery);
  }

  let res = await fetchWithTransportRetry(
    fetchFn,
    buildRequest,
    transportRetry,
  );

  let payment: DirectPaymentResponseMetadata | undefined;

  if (res.status === 402) {
    const required = await parsePersonalServerPaymentRequired(
      res,
      params.grantId,
    );
    if (!params.escrow) {
      throw new PaymentRequiredError(
        "Personal Server requires payment but no escrow config is set",
        {
          scope: params.scope,
          grantId: required.grantId,
          asset: required.asset,
          amount: required.amount,
        },
      );
    }

    if (recovery) {
      if (!isRecoverablePayment(required, params.scope, params.payerAddress)) {
        throw new PersonalServerReadError(
          "Recoverable reads require a challenge bound to the requested read",
          402,
        );
      }
      const attempt = await savePaidRead({
        ...params,
        recovery,
        required,
        escrow: params.escrow,
      });
      return dispatch(attempt, recovery);
    }

    if (
      required.opType === GRANT_OP_TYPE &&
      !hasPositiveAmount(required.amount) &&
      !isReceiptOnlyGrantAcknowledgment(required, params.payerAddress)
    ) {
      throw new PaymentRequiredError(
        "Personal Server payment challenge included neither a positive amount nor a valid access receipt",
        {
          scope: params.scope,
          grantId: required.grantId,
          asset: required.asset,
          amount: required.amount,
        },
      );
    }

    const paymentHeader = await buildEscrowPaymentHeader({
      payerAddress: params.payerAddress,
      required,
      config: params.escrow,
    });

    // Re-sign and retry with x402 payment proof for the Personal Server to
    // validate. The payment header is built exactly once: transport retries
    // below re-sign only the Web3Signed auth and resend the SAME X-PAYMENT
    // (same paymentNonce), so a dropped tunnel cannot mint a second payment.
    res = await fetchWithTransportRetry(
      fetchFn,
      async () => {
        const retry = await buildRequest();
        return {
          ...retry,
          headers: { ...retry.headers, "X-PAYMENT": paymentHeader },
        };
      },
      transportRetry,
    );

    if (res.status === 402) {
      // The Personal Server relays the gateway's refusal verbatim. An
      // insufficient-balance refusal means no payment was recorded.
      const refusal = await readJsonQuietly(res);
      if (isInsufficientBalanceRefusal(refusal)) {
        throw new EscrowBalanceTooLowError(
          "The app's escrow balance is too low for this read",
          {
            scope: params.scope,
            grantId: required.grantId,
            asset: required.asset,
            amount: required.amount,
            available: refusal.available,
          },
        );
      }
      throw new PaymentRequiredError(
        "Personal Server still requires payment after escrow settlement",
        {
          scope: params.scope,
          grantId: required.grantId,
          asset: required.asset,
          amount: required.amount,
          payment,
        },
      );
    }
  }

  // 410 = the scope was tombstoned by its owner. Typed so builders can
  // branch on "gone" without parsing a generic read failure.
  if (res.status === 410) {
    throw new DataPointDeletedError(
      `Personal Server scope '${params.scope}' has been deleted`,
      {
        scope: params.scope,
        deletedAt: tombstoneDeletedAt(await readJsonValue(res)),
      },
    );
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new PersonalServerReadError(
      `Personal Server read failed: ${res.status} ${res.statusText}`,
      res.status,
      { scope: params.scope, body: detail.slice(0, 500) },
    );
  }

  payment = paymentResponseMetadataFromHeader(
    res.headers.get("X-PAYMENT-RESPONSE"),
  );
  return { data: await readScopeBody(res, params.scope), payment };
}

async function sendPaidRead(params: {
  attempt: SavedPaidRead;
  recovery: PaidReadRecovery;
  payerAddress: `0x${string}`;
  personalServerUrl: string;
  scope: string;
  grantId: string;
  escrow?: EscrowPaymentHeaderConfig;
  buildRequest: () => Promise<PersonalServerDataReadRequest>;
  fetchFn: PersonalServerFetch;
  transportRetry: Required<PersonalServerTransportRetryOptions>;
}): Promise<PersonalServerReadResult> {
  const { attempt, recovery, payerAddress, escrow } = params;
  const { identity } = attempt;
  if (identity.payerAddress.toLowerCase() !== payerAddress.toLowerCase()) {
    throw new PersonalServerReadError("The paid read belongs to another payer");
  }

  let { receipt } = attempt;
  let receiptSaved = receipt !== undefined;
  let sent = false;
  const failure = (message: string, cause?: unknown) => {
    const delivery = sent ? {} : { dataSent: false as const };
    return new PaidReadError(
      message,
      recovery.operationId,
      identity,
      receipt
        ? {
            status: receiptSaved ? "receipt-saved" : "receipt-observed",
            receipt,
            ...delivery,
          }
        : { status: "payment-status-unknown", ...delivery },
      cause,
    );
  };

  if (
    identity.scope !== params.scope ||
    identity.grantId.toLowerCase() !== params.grantId.toLowerCase() ||
    !escrow ||
    identity.chainId !== escrow.chainId ||
    identity.escrowContract.toLowerCase() !==
      escrow.escrowContract.toLowerCase()
  ) {
    throw failure("The saved payment no longer matches this read");
  }

  try {
    const res = await fetchWithTransportRetry(
      params.fetchFn,
      async () => {
        const request = await params.buildRequest();
        if (
          !(await isPaidReadAdmitted(
            identity,
            recovery,
            params.personalServerUrl,
          ))
        ) {
          throw failure(
            "The Personal Server could not admit the saved payment",
          );
        }
        sent = true;
        return {
          ...request,
          headers: { ...request.headers, "X-PAYMENT": identity.paymentHeader },
        };
      },
      params.transportRetry,
    );
    const observed = readMatchingPaymentReceipt(
      identity,
      res.headers.get("X-PAYMENT-RESPONSE"),
    );
    if (observed && !receipt) {
      receipt = observed;
      await recovery.store.saveReceipt(recovery.operationId, observed);
      receiptSaved = true;
    }
    if (!res.ok || !observed) {
      throw failure("The Personal Server did not complete the paid read");
    }
    return { data: await readScopeBody(res, params.scope), payment: receipt };
  } catch (cause) {
    if (cause instanceof PaidReadError) throw cause;
    throw failure("The paid read was interrupted", cause);
  }
}

async function readScopeBody(
  res: FetchResponseLike,
  scope: string,
): Promise<unknown> {
  const data: unknown = await res.json();
  // Never return a tombstone as data, even on a 200 that carries the deleted
  // row (deletedAt / tombstone hash pair).
  if (isDataPointTombstone(data)) {
    throw new DataPointDeletedError(
      `Personal Server scope '${scope}' has been deleted`,
      { scope, deletedAt: tombstoneDeletedAt(data) },
    );
  }
  return data;
}

async function readJsonQuietly(res: FetchResponseLike): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

/** The data-gateway POST /v1/escrow/pay 402 body, as relayed by the Personal Server. */
function isInsufficientBalanceRefusal(
  body: unknown,
): body is { error: string; available?: string } {
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as { error?: unknown }).error === "string" &&
    (body as { error: string }).error.startsWith(
      "Insufficient finalized balance",
    )
  );
}

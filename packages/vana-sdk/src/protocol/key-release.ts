/**
 * Key Release Service (KRS) protocol types and the `ReleaseChallenge`
 * EIP-712 signature (spec section 4.7).
 *
 * The wallet signature authenticates the release request; the DRK is never
 * derived from it. `rootVer` binds the release to the current record and
 * `deviceKeysId`, the hash of `ephemeralPub` and `ephemeralKemPub`, binds it
 * to the requesting device. The request body carries the two keys, never the
 * id: every function here that builds or verifies the typed data recomputes
 * `deviceKeysId` from the keys, so a relay that swaps either key breaks the
 * signature. The response is a delegate-hybrid ciphertext to those two keys (drk-spec items
 * 16 and 22), so a recorded release stays closed if secp256k1 alone is
 * broken later. The HTTP client and the service itself live elsewhere; this
 * module holds the shared shapes, the challenge signature and the two ends of
 * the response.
 *
 * @category Protocol
 */

import * as secp256k1 from "@noble/secp256k1";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import {
  bytesToHex,
  hashTypedData,
  hexToBytes,
  isAddress,
  isAddressEqual,
  recoverTypedDataAddress,
  type Address,
  type Hex,
  type LocalAccount,
  type TypedDataDomain,
} from "viem";
import { z } from "zod";
import { drkId as computeDrkId } from "../crypto/drk/drk";
import {
  HYBRID_CT_LENGTH,
  ML_KEM_768_PUBLIC_KEY_LENGTH,
  WrapError,
  hybridDelegateId,
  hybridOpen,
  hybridSeal,
} from "../crypto/drk/wraps";
import { VanaError } from "../errors";
import type { DataPortabilityGatewayConfig } from "./eip712";
import {
  KeyStateSchema,
  keyStateDomain,
  verifyKeyStateRecord,
  type KeyState,
} from "./key-state";

/** Challenge lifetime: `exp` is this many seconds ahead of issuance. */
export const RELEASE_CHALLENGE_TTL_SECONDS = 300;

export const RELEASE_CHALLENGE_TYPES = {
  ReleaseChallenge: [
    { name: "owner", type: "address" },
    { name: "rootVer", type: "uint64" },
    { name: "delegateId", type: "bytes32" },
    { name: "nonce", type: "bytes16" },
    { name: "exp", type: "uint64" },
    { name: "deviceKeysId", type: "bytes32" },
  ],
} as const;

/** Length of `ephemeralPub`: an uncompressed secp256k1 key starting with `04`. */
export const RELEASE_EPHEMERAL_PUB_LENGTH = 65;
/** Length of `ephemeralKemPub`: an ML-KEM-768 encapsulation key. */
export const RELEASE_EPHEMERAL_KEM_PUB_LENGTH = ML_KEM_768_PUBLIC_KEY_LENGTH;

/**
 * The EIP-712 struct the wallet signs (drk-spec item 16). Build it with
 * {@link releaseRequestMessage}; never take `deviceKeysId` from a sender.
 */
export interface ReleaseChallengeMessage {
  owner: Address;
  rootVer: bigint;
  /** The KRS's delegate-hybrid wrap id, 32 bytes. */
  delegateId: Hex;
  /** 16 bytes from `POST /v1/release/challenge`. */
  nonce: Hex;
  /** Unix seconds. */
  exp: bigint;
  /**
   * `keccak256("vana.drk.delegate-hybrid.v1" || ephemeralPub65 ||
   * ephemeralKemPub1184)`, 0x hex: {@link releaseDeviceKeysId}.
   */
  deviceKeysId: Hex;
}

/** Body of `POST /v1/release/challenge`. */
export interface ChallengeRequest {
  owner: Address;
}

/** Response of `POST /v1/release/challenge`. */
export interface ChallengeResponse {
  /** 16 bytes, single use, bound to the owner. */
  nonce: Hex;
  /** Unix seconds, `RELEASE_CHALLENGE_TTL_SECONDS` ahead of issuance. */
  exp: number;
}

/**
 * A release request before it is signed: the struct fields except
 * `deviceKeysId`, plus the two ephemeral keys it is computed from. The
 * input of every function that builds, signs or verifies the challenge.
 */
export interface UnsignedReleaseRequest {
  owner: Address;
  rootVer: number;
  /** The KRS's delegate-hybrid wrap id, 32 bytes, 0x hex. */
  delegateId: Hex;
  /** 16 bytes from `POST /v1/release/challenge`, 0x hex. */
  nonce: Hex;
  /** Unix seconds. */
  exp: number;
  /** 65-byte uncompressed secp256k1 key generated for this release only. */
  ephemeralPub: Hex;
  /** 1184-byte ML-KEM-768 encapsulation key generated for this release only. */
  ephemeralKemPub: Hex;
}

/**
 * Body of `POST /v1/release`: the unsigned request plus the owner's
 * signature. Carries the two keys in full and no `deviceKeysId`.
 */
export interface ReleaseRequest extends UnsignedReleaseRequest {
  signature: Hex;
}

/** Response of `POST /v1/release` (drk-spec item 22). */
export interface ReleaseResponse {
  /**
   * 1257-byte delegate-hybrid ciphertext (drk-spec item 19), lowercase hex
   * without `0x`, of the delegate plaintext `"vana-drk-delegate/v1" ||
   * owner20 || drkId16 || drk32`, addressed to the challenge's
   * `(ephemeralPub, ephemeralKemPub)`.
   */
  ct: string;
  /** The signed record the KRS read from the gateway. */
  keyState: KeyState;
  /** The owner's EIP-712 `KeyState` signature over `keyState`. */
  signature: Hex;
}

/** Strict schema of {@link ReleaseResponse}: unknown keys refused. */
export const ReleaseResponseSchema = z
  .object({
    ct: z.string().regex(new RegExp(`^[0-9a-f]{${HYBRID_CT_LENGTH * 2}}$`)),
    keyState: KeyStateSchema,
    signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
  })
  .strict();

/** The `ReleaseChallenge` domain is the `KeyState` domain (spec section 4.1). */
export function releaseChallengeDomain(
  config: DataPortabilityGatewayConfig,
): TypedDataDomain {
  return keyStateDomain(config);
}

/**
 * `deviceKeysId` of drk-spec item 16: `0x` + {@link releaseResponseId}, the
 * keccak256 over the domain string and the device's two ephemeral keys.
 *
 * @param ephemeralPub - 65-byte uncompressed key, 0x hex.
 * @param ephemeralKemPub - 1184-byte ML-KEM-768 key, 0x hex.
 * @returns 32 bytes as 0x hex.
 * @throws {ReleaseResponseError} `RESPONSE_INVALID` on a wrong length or a
 *   `ephemeralPub` without the `04` prefix. The curve point itself is not
 *   checked here; {@link verifyReleaseChallenge} checks it.
 */
export function releaseDeviceKeysId(
  ephemeralPub: Hex,
  ephemeralKemPub: Hex,
): Hex {
  return `0x${releaseResponseId(ephemeralPub, ephemeralKemPub)}`;
}

/**
 * Builds the signed struct from a release request, computing
 * `deviceKeysId` from its two keys. A `signature` or any other extra
 * property on `request` is ignored.
 *
 * @throws {ReleaseResponseError} `RESPONSE_INVALID` when a key is malformed
 *   (see {@link releaseDeviceKeysId}).
 */
export function releaseRequestMessage(
  request: UnsignedReleaseRequest,
): ReleaseChallengeMessage {
  return {
    owner: request.owner,
    rootVer: BigInt(request.rootVer),
    delegateId: request.delegateId,
    nonce: request.nonce,
    exp: BigInt(request.exp),
    deviceKeysId: releaseDeviceKeysId(
      request.ephemeralPub,
      request.ephemeralKemPub,
    ),
  };
}

/**
 * Builds the typed data the owner's wallet signs for a release; the message
 * is {@link releaseRequestMessage} of `request`.
 */
export function buildReleaseChallengeTypedData(
  config: DataPortabilityGatewayConfig,
  request: UnsignedReleaseRequest,
) {
  return {
    domain: releaseChallengeDomain(config),
    types: RELEASE_CHALLENGE_TYPES,
    primaryType: "ReleaseChallenge" as const,
    message: releaseRequestMessage(request),
  };
}

/** The EIP-712 digest the owner signs for a release. */
export function releaseChallengeDigest(
  config: DataPortabilityGatewayConfig,
  request: UnsignedReleaseRequest,
): Hex {
  return hashTypedData(buildReleaseChallengeTypedData(config, request));
}

/**
 * Signs a release challenge with a local account.
 *
 * @param account - The owner's account; must be `request.owner`.
 * @param config - Gateway chain and contract configuration.
 * @param request - The unsigned request with both ephemeral keys.
 * @returns The 65-byte EIP-712 signature as 0x hex; the request body is
 *   `{ ...request, signature }`.
 */
export async function signReleaseChallenge(
  account: LocalAccount,
  config: DataPortabilityGatewayConfig,
  request: UnsignedReleaseRequest,
): Promise<Hex> {
  return account.signTypedData(buildReleaseChallengeTypedData(config, request));
}

export type ReleaseChallengeCode =
  | "CHALLENGE_INVALID"
  | "EPHEMERAL_KEY_INVALID"
  | "SIGNER_MISMATCH"
  | "CHALLENGE_EXPIRED";

export type ReleaseChallengeResult =
  | { ok: true }
  | { ok: false; code: ReleaseChallengeCode; message: string };

/** Decodes 0x hex of exactly `length` bytes, or returns `undefined`. */
function hexOfLength(value: unknown, length: number): Uint8Array | undefined {
  if (typeof value !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) {
    return undefined;
  }
  const bytes = hexToBytes(value as Hex);
  return bytes.length === length ? bytes : undefined;
}

/** Whether `value` fits a `uint64` and is exact as a JS number. */
function isUint64Number(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Whether `value` is a 0x address in any letter case. */
function isOwnerAddress(value: unknown): value is Address {
  return typeof value === "string" && isAddress(value, { strict: false });
}

/** Whether `bytes` is a 65-byte `04`-prefixed valid secp256k1 point. */
function isUncompressedPoint(bytes: Uint8Array | undefined): boolean {
  if (bytes?.[0] !== 0x04) {
    return false;
  }
  try {
    secp256k1.Point.fromHex(bytes).assertValidity();
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks the request-local KRS conditions, in order: `owner` is an address,
 * `rootVer` and `exp` are non-negative safe integers, `delegateId` is 32
 * bytes and `nonce` 16 bytes of 0x hex (`CHALLENGE_INVALID`); the two
 * ephemeral keys have the right shape (`ephemeralPub` a 65-byte
 * `04`-prefixed curve point, `ephemeralKemPub` 1184 bytes;
 * `EPHEMERAL_KEY_INVALID`); the signature over the struct with
 * `deviceKeysId` recomputed from those two keys recovers to `request.owner`
 * (`SIGNER_MISMATCH`, so a swapped key fails here); and the challenge has
 * not expired (`now >= exp` is expired, `CHALLENGE_EXPIRED`). Nonce state,
 * the gateway record, the rootVer pin, rate limits and the kill switch are
 * the service's own checks; the FIPS 203 encapsulation key check runs when
 * the response is sealed ({@link buildReleaseResponse}).
 *
 * @param config - Gateway chain and contract configuration.
 * @param request - The request body; a `ReleaseRequest` may be passed as is,
 *   its `signature` property is ignored in favour of `signature`.
 * @param signature - 0x-prefixed EIP-712 signature.
 * @param now - Current time in Unix seconds.
 * @returns `{ ok: true }` or the first failing check.
 */
export async function verifyReleaseChallenge(
  config: DataPortabilityGatewayConfig,
  request: UnsignedReleaseRequest,
  signature: Hex,
  now: number,
): Promise<ReleaseChallengeResult> {
  if (
    !isOwnerAddress(request.owner) ||
    !isUint64Number(request.rootVer) ||
    !isUint64Number(request.exp) ||
    hexOfLength(request.delegateId, 32) === undefined ||
    hexOfLength(request.nonce, 16) === undefined
  ) {
    return {
      ok: false,
      code: "CHALLENGE_INVALID",
      message:
        "owner must be an address, rootVer and exp non-negative integers, delegateId 32 bytes and nonce 16 bytes of 0x hex",
    };
  }
  if (
    !isUncompressedPoint(
      hexOfLength(request.ephemeralPub, RELEASE_EPHEMERAL_PUB_LENGTH),
    )
  ) {
    return {
      ok: false,
      code: "EPHEMERAL_KEY_INVALID",
      message: "ephemeralPub must be a 65-byte uncompressed secp256k1 key",
    };
  }
  if (
    hexOfLength(request.ephemeralKemPub, RELEASE_EPHEMERAL_KEM_PUB_LENGTH) ===
    undefined
  ) {
    return {
      ok: false,
      code: "EPHEMERAL_KEY_INVALID",
      message: `ephemeralKemPub must be ${RELEASE_EPHEMERAL_KEM_PUB_LENGTH} bytes`,
    };
  }
  // Both keys are well formed, so deviceKeysId is computable from here on.
  let signer: Address;
  try {
    signer = await recoverTypedDataAddress({
      ...buildReleaseChallengeTypedData(config, request),
      signature,
    });
  } catch {
    return {
      ok: false,
      code: "SIGNER_MISMATCH",
      message: "Signature is malformed",
    };
  }
  if (!isAddressEqual(signer, request.owner)) {
    return {
      ok: false,
      code: "SIGNER_MISMATCH",
      message: "Signature does not recover to owner",
    };
  }
  if (BigInt(Math.floor(now)) >= BigInt(request.exp)) {
    return {
      ok: false,
      code: "CHALLENGE_EXPIRED",
      message: `Challenge expired at ${request.exp}`,
    };
  }
  return { ok: true };
}

/** Failure codes of {@link buildReleaseResponse} and {@link openReleaseResponse}. */
export type ReleaseResponseErrorCode =
  /** The record's signature, owner or rootVer does not hold, or the inputs disagree with it. */
  | "RECORD_INVALID"
  /** A key or the ciphertext has the wrong shape. */
  | "RESPONSE_INVALID"
  /** The GCM tag did not verify: wrong keys, wrong AAD binding or tampered bytes. */
  | "DECRYPT_FAILED"
  /** The plaintext names another owner or key, or the DRK does not match drkId. */
  | "BINDING_MISMATCH";

/**
 * Error thrown by the release response functions. Never retryable: the
 * device starts a fresh release (new challenge, new ephemeral keys).
 *
 * @category Errors
 */
export class ReleaseResponseError extends VanaError {
  public readonly retryable = false;

  constructor(
    message: string,
    public override readonly code: ReleaseResponseErrorCode,
    public override readonly cause?: Error,
  ) {
    super(message, code);
    this.name = "ReleaseResponseError";
  }
}

function fromWrapError(error: unknown): ReleaseResponseError {
  if (error instanceof ReleaseResponseError) {
    return error;
  }
  if (error instanceof WrapError) {
    const code: ReleaseResponseErrorCode =
      error.code === "DECRYPT_FAILED" || error.code === "BINDING_MISMATCH"
        ? error.code
        : "RESPONSE_INVALID";
    return new ReleaseResponseError(error.message, code, error);
  }
  return new ReleaseResponseError(
    error instanceof Error ? error.message : String(error),
    "RESPONSE_INVALID",
    error instanceof Error ? error : undefined,
  );
}

function decodeKey(value: Hex, length: number, label: string): Uint8Array {
  const bytes = hexOfLength(value, length);
  if (bytes === undefined) {
    throw new ReleaseResponseError(
      `${label} must be 0x hex of ${length} bytes`,
      "RESPONSE_INVALID",
    );
  }
  return bytes;
}

/** Parameters of {@link buildReleaseResponse}. */
export interface BuildReleaseResponseParams {
  /** The 32-byte DRK the KRS opened from its wrap. */
  drk: Uint8Array;
  /** Owner inside the opened wrap; must equal `keyState.owner`. */
  owner: Address;
  /** drkId inside the opened wrap; must equal `keyState.drkId`. */
  drkId: string;
  /** `ephemeralPub` of the verified challenge, 65 bytes, 0x hex. */
  ephemeralPub: Hex;
  /** `ephemeralKemPub` of the verified challenge, 1184 bytes, 0x hex. */
  ephemeralKemPub: Hex;
  /** The signed record the KRS read from the gateway. */
  keyState: KeyState;
  /** The owner's signature over `keyState`, returned unchanged. */
  signature: Hex;
}

/**
 * KRS side of drk-spec item 22: seals the delegate plaintext to the device's
 * two ephemeral keys and returns `{ ct, keyState, signature }`.
 *
 * @remarks
 * The AAD is the common AAD with kind `delegate-hybrid` and id
 * `hybridDelegateId(ephemeralPub, ephemeralKemPub)`, built from
 * `keyState.owner` and `keyState.drkId`. The caller has already run every
 * KRS check of spec 4.7 (challenge, nonce, record signature, rootVer pin,
 * ctHash, rate limit, kill switch); this function only refuses inputs that
 * disagree with the record or a malformed owner (`RECORD_INVALID`) or a DRK whose drkId is not
 * the record's (`BINDING_MISMATCH`). Every call draws a fresh ephemeral
 * secp256k1 key and a fresh encapsulation from the platform CSPRNG; there is
 * no way to pass either in.
 *
 * @param params - The opened DRK, the challenge keys and the signed record.
 * @returns The response body.
 * @throws {ReleaseResponseError} `RECORD_INVALID`, `BINDING_MISMATCH` or
 *   `RESPONSE_INVALID` (malformed key, including a `ephemeralKemPub` that
 *   fails the FIPS 203 check).
 */
export async function buildReleaseResponse(
  params: BuildReleaseResponseParams,
): Promise<ReleaseResponse> {
  const { keyState } = params;
  if (
    !isOwnerAddress(params.owner) ||
    !isOwnerAddress(keyState.owner) ||
    !isAddressEqual(params.owner, keyState.owner) ||
    params.drkId !== keyState.drkId
  ) {
    throw new ReleaseResponseError(
      "owner and drkId must equal the record's",
      "RECORD_INVALID",
    );
  }
  const pub = decodeKey(
    params.ephemeralPub,
    RELEASE_EPHEMERAL_PUB_LENGTH,
    "ephemeralPub",
  );
  const kemPub = decodeKey(
    params.ephemeralKemPub,
    RELEASE_EPHEMERAL_KEM_PUB_LENGTH,
    "ephemeralKemPub",
  );
  try {
    if (computeDrkId(params.drk) !== keyState.drkId) {
      throw new ReleaseResponseError(
        "DRK does not match the record's drkId",
        "BINDING_MISMATCH",
      );
    }
    const sealed = await hybridSeal({
      owner: keyState.owner,
      drkId: keyState.drkId,
      drk: params.drk,
      pub,
      kemPub,
    });
    return {
      ct: bytesToHex(sealed.ct).slice(2),
      keyState,
      signature: params.signature,
    };
  } catch (error) {
    throw fromWrapError(error);
  }
}

/** Parameters of {@link openReleaseResponse}. */
export interface OpenReleaseResponseParams {
  /** The response body as received (validated here). */
  response: ReleaseResponse;
  /** The owner the device asked a release for. */
  expectedOwner: Address;
  /** When given, the record's rootVer must equal it (the challenge's rootVer). */
  expectedRootVer?: number;
  /** The device's ephemeral secp256k1 private key, 32 bytes. */
  ephemeralPrivateKey: Uint8Array;
  /** The device's ephemeral ML-KEM-768 decapsulation key, 2400 bytes. */
  ephemeralKemSecretKey: Uint8Array;
}

/**
 * Device side of drk-spec item 22: verifies the record, then opens the
 * response with the two ephemeral private keys.
 *
 * @remarks
 * Order: the record and signature shapes; {@link verifyKeyStateRecord}
 * against `expectedOwner` and, when given, `expectedRootVer`; all of it
 * before any decryption. Then the `ct` shape; the AAD from `record.owner`,
 * `record.drkId` and the id over the device's own two keys; the GCM open;
 * the prefix, owner and drkId of the plaintext; and `drkId(drk)` against
 * the record. The caller caches `response.keyState` and `response.signature`
 * beside the DRK and discards both ephemeral keys.
 *
 * @param config - Gateway chain and contract configuration.
 * @param params - The response and the device's keys.
 * @returns The 32-byte DRK.
 * @throws {ReleaseResponseError} `RECORD_INVALID`, `RESPONSE_INVALID`,
 *   `DECRYPT_FAILED` or `BINDING_MISMATCH`; never retryable.
 */
export async function openReleaseResponse(
  config: DataPortabilityGatewayConfig,
  params: OpenReleaseResponseParams,
): Promise<Uint8Array> {
  const { response } = params;
  if (!isOwnerAddress(params.expectedOwner)) {
    throw new ReleaseResponseError(
      "expectedOwner is not an address",
      "RECORD_INVALID",
    );
  }
  const record = KeyStateSchema.safeParse(response.keyState);
  const signature = ReleaseResponseSchema.shape.signature.safeParse(
    response.signature,
  );
  if (!record.success || !signature.success) {
    throw new ReleaseResponseError(
      "Response record or signature is malformed",
      "RECORD_INVALID",
    );
  }
  const keyState = response.keyState;
  if (
    !(await verifyKeyStateRecord(
      config,
      params.expectedOwner,
      keyState,
      response.signature,
    ))
  ) {
    throw new ReleaseResponseError(
      "Record signature or owner does not hold",
      "RECORD_INVALID",
    );
  }
  if (
    params.expectedRootVer !== undefined &&
    keyState.rootVer !== params.expectedRootVer
  ) {
    throw new ReleaseResponseError(
      `Record rootVer ${keyState.rootVer} is not the challenge's ${params.expectedRootVer}`,
      "RECORD_INVALID",
    );
  }
  if (!ReleaseResponseSchema.shape.ct.safeParse(response.ct).success) {
    throw new ReleaseResponseError(
      `ct must be ${HYBRID_CT_LENGTH} bytes of lowercase hex`,
      "RESPONSE_INVALID",
    );
  }
  try {
    const drk = await hybridOpen({
      privateKey: params.ephemeralPrivateKey,
      kemSecretKey: params.ephemeralKemSecretKey,
      ct: response.ct,
      expected: { owner: keyState.owner, drkId: keyState.drkId },
    });
    if (computeDrkId(drk) !== keyState.drkId) {
      drk.fill(0);
      throw new ReleaseResponseError(
        "Released DRK does not match the record's drkId",
        "BINDING_MISMATCH",
      );
    }
    return drk;
  } catch (error) {
    throw fromWrapError(error);
  }
}

/**
 * The id the release response's AAD uses: `hybridDelegateId(ephemeralPub,
 * ephemeralKemPub)`, unprefixed hex (drk-spec item 22). The challenge's
 * `deviceKeysId` is the same 32 bytes with `0x` ({@link releaseDeviceKeysId}).
 *
 * @param ephemeralPub - 65-byte uncompressed key, 0x hex.
 * @param ephemeralKemPub - 1184-byte ML-KEM-768 key, 0x hex.
 * @throws {ReleaseResponseError} `RESPONSE_INVALID` on a wrong length.
 */
export function releaseResponseId(
  ephemeralPub: Hex,
  ephemeralKemPub: Hex,
): string {
  try {
    return hybridDelegateId(
      decodeKey(ephemeralPub, RELEASE_EPHEMERAL_PUB_LENGTH, "ephemeralPub"),
      decodeKey(
        ephemeralKemPub,
        RELEASE_EPHEMERAL_KEM_PUB_LENGTH,
        "ephemeralKemPub",
      ),
    );
  } catch (error) {
    throw fromWrapError(error);
  }
}

/** The device's ephemeral key pairs for one release (spec 4.7). */
export interface ReleaseKeys {
  /** 32-byte secp256k1 private key. */
  ephemeralPrivateKey: Uint8Array;
  /** 65-byte uncompressed public key, 0x hex: the challenge's `ephemeralPub`. */
  ephemeralPub: Hex;
  /** 2400-byte ML-KEM-768 decapsulation key. */
  ephemeralKemSecretKey: Uint8Array;
  /** 1184-byte ML-KEM-768 encapsulation key, 0x hex: the challenge's `ephemeralKemPub`. */
  ephemeralKemPub: Hex;
}

/**
 * Generates the device's ephemeral secp256k1 and ML-KEM-768 key pairs for a
 * release, from the platform CSPRNG.
 *
 * @remarks
 * The pairs serve one release only: put the two public keys in one
 * {@link UnsignedReleaseRequest} (the challenge signs their
 * `deviceKeysId`), pass the two private keys to
 * {@link openReleaseResponse}, then discard them (overwrite both arrays with
 * zeros). Never reuse them for a second challenge.
 *
 * @returns Both key pairs, public keys as 0x hex.
 */
export function generateReleaseKeys(): ReleaseKeys {
  const ephemeralPrivateKey = secp256k1.utils.randomPrivateKey();
  const kem = ml_kem768.keygen();
  return {
    ephemeralPrivateKey,
    ephemeralPub: bytesToHex(
      secp256k1.getPublicKey(ephemeralPrivateKey, false),
    ),
    ephemeralKemSecretKey: kem.secretKey,
    ephemeralKemPub: bytesToHex(kem.publicKey),
  };
}

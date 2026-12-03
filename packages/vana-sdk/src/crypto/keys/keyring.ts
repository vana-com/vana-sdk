/**
 * Keyring: the set of root keys a reader holds, and the rule that picks one
 * for a given object.
 *
 * @remarks
 * Spec 4.9 and 7.1. `Keyring` replaces the bare `masterKey: Uint8Array` at
 * every personal-server call site. It may hold a data root key (DRK, new
 * scheme), the one v1 master signature (legacy scheme, from the capsule), or
 * both for a migrated owner. {@link scopeKey} applies the selection rule of
 * spec 4.3: a framed object names its drkId and must match the keyring's DRK;
 * an unframed object is legacy and uses the signature.
 *
 * Stream-sync's legacy root is *not* the raw signature but the normalized one
 * (low s, v in 27/28; `packages/stream-sync/src/master-key.ts` in the personal
 * server, spec 7.1). That normalization and the STREAM cipher are not
 * implemented here; {@link openObject} exposes the parsed kind for a
 * `legacy-stream` object and lets the caller choose.
 *
 * @category Cryptography
 */

import type { Hex } from "viem";
import {
  assertDrk,
  assertDrkId,
  drkId as computeDrkId,
  scopeKeyFromDrk,
} from "../drk/drk";
import {
  InvalidDrkError,
  KeyUnavailableError,
  LegacyKeyUnavailableError,
} from "../drk/errors";
import { parseObject, type FramePayloadKind } from "../drk/frame";
import { deriveMasterKey, deriveScopeKey } from "./derive";

/** Byte length of an EIP-191 signature, the v1 master key material. */
export const LEGACY_MASTER_SIGNATURE_LENGTH = 65;

/** Which root stream-sync derives from for this owner (spec 4.5, 7.1). Immutable per owner. */
export type StreamRoot = "drk" | "legacy-v1";

/**
 * The keys a reader holds. Build one with {@link createKeyring}.
 *
 * @remarks
 * `drkId` is always the identifier of `drk` when `drk` is present.
 * `legacyMasterSig` is the raw 65-byte v1 signature over `vana-master-key-v1`
 * as the blobs were written with it (one signature has several byte
 * encodings; the capsule holds the one that opens the blobs).
 */
export interface Keyring {
  readonly drk?: Uint8Array;
  readonly drkId?: string;
  readonly legacyMasterSig?: Uint8Array;
  readonly streamRoot?: StreamRoot;
}

/** Input to {@link createKeyring}. `drkId`, when given, must match `drk`. */
export interface KeyringInput {
  drk?: Uint8Array;
  drkId?: string;
  legacyMasterSig?: Uint8Array | Hex;
  streamRoot?: StreamRoot;
}

/**
 * Validates the inputs and builds a {@link Keyring}.
 *
 * @remarks
 * Computes `drkId` from `drk`; if the caller also passes a `drkId` it must be
 * the same. `legacyMasterSig` may be the 65 raw bytes or the 0x hex signature.
 * A keyring with no key at all is allowed (a locked device); every lookup on
 * it throws the matching retryable error.
 *
 * @param input - Keys to hold.
 * @returns A frozen keyring.
 * @throws InvalidDrkError on any malformed input (DRK, drkId, signature, stream root).
 */
export function createKeyring(input: KeyringInput): Keyring {
  const keyring: { -readonly [K in keyof Keyring]: Keyring[K] } = {};

  if (input.drk !== undefined) {
    assertDrk(input.drk);
    const id = computeDrkId(input.drk);
    if (input.drkId !== undefined && input.drkId !== id) {
      throw new InvalidDrkError(
        `drkId ${input.drkId} does not identify the given DRK (expected ${id})`,
      );
    }
    keyring.drk = input.drk;
    keyring.drkId = id;
  } else if (input.drkId !== undefined) {
    throw new InvalidDrkError("drkId given without a DRK");
  }

  if (input.legacyMasterSig !== undefined) {
    const sig = legacySignatureBytes(input.legacyMasterSig);
    if (
      !(sig instanceof Uint8Array) ||
      sig.length !== LEGACY_MASTER_SIGNATURE_LENGTH
    ) {
      throw new InvalidDrkError(
        `legacyMasterSig must be ${LEGACY_MASTER_SIGNATURE_LENGTH} bytes`,
      );
    }
    keyring.legacyMasterSig = sig;
  }

  if (input.streamRoot !== undefined) {
    if (input.streamRoot !== "drk" && input.streamRoot !== "legacy-v1") {
      throw new InvalidDrkError(`streamRoot must be "drk" or "legacy-v1"`);
    }
    keyring.streamRoot = input.streamRoot;
  }

  return Object.freeze(keyring);
}

function legacySignatureBytes(sig: Uint8Array | Hex): Uint8Array {
  if (typeof sig !== "string") return sig;
  try {
    return deriveMasterKey(sig);
  } catch (e) {
    throw new InvalidDrkError(
      `legacyMasterSig: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/**
 * Picks the root for an object and derives its 32-byte scope key (spec 4.3).
 *
 * @remarks
 * - `blobDrkId` given (the object carried a frame): it must equal
 *   `keyring.drkId`; otherwise {@link KeyUnavailableError} names the key the
 *   reader needs. Retryable, never quarantined (spec 5).
 * - `blobDrkId` undefined (the object was unframed): the object is legacy and
 *   the key is `deriveScopeKey(legacyMasterSig, scope)`;
 *   {@link LegacyKeyUnavailableError} if the keyring holds no signature.
 *
 * Writers pass `keyring.drkId` to encrypt under the DRK.
 *
 * @param keyring - The keys held.
 * @param scope - Scope identifier of the object.
 * @param blobDrkId - The drkId from the object's frame, or undefined for a legacy object.
 * @returns 32-byte scope key.
 */
export function scopeKey(
  keyring: Keyring,
  scope: string,
  blobDrkId?: string,
): Uint8Array {
  if (blobDrkId !== undefined) {
    assertDrkId(blobDrkId);
    if (keyring.drk === undefined || keyring.drkId !== blobDrkId) {
      throw new KeyUnavailableError(blobDrkId);
    }
    return scopeKeyFromDrk(keyring.drk, scope);
  }
  if (keyring.legacyMasterSig === undefined) {
    throw new LegacyKeyUnavailableError();
  }
  return deriveScopeKey(keyring.legacyMasterSig, scope);
}

/** Result of {@link openObject}: the parsed object plus the key that opens it. */
export type OpenedObject =
  | {
      kind: "framed";
      payloadKind: FramePayloadKind;
      drkId: string;
      key: Uint8Array;
      inner: Uint8Array;
    }
  | {
      kind: "legacy-openpgp";
      payloadKind: "openpgp";
      key: Uint8Array;
      inner: Uint8Array;
    }
  | {
      kind: "legacy-stream";
      payloadKind: "stream";
      /**
       * Always undefined. A legacy STREAM part is opened with stream-sync's
       * root for a migrated owner, the *normalized* v1 signature (low s, v in
       * 27/28; spec 7.1), which only the personal server's stream-sync package
       * computes. Any key the SDK could derive here from the raw signature would
       * be wrong, so the caller gets the parsed kind and the inner bytes only.
       */
      key: undefined;
      inner: Uint8Array;
    };

/**
 * Sniffs an object with `parseObject` and applies the selection rule, returning
 * the key and the inner ciphertext without decrypting.
 *
 * @remarks
 * Decryption stays in the existing OpenPGP and STREAM code paths; this only
 * routes. Throws the same errors as `parseObject` and {@link scopeKey}.
 *
 * @param keyring - The keys held.
 * @param scope - Scope identifier of the object.
 * @param bytes - The stored object.
 */
export function openObject(
  keyring: Keyring,
  scope: string,
  bytes: Uint8Array,
): OpenedObject {
  const parsed = parseObject(bytes);
  switch (parsed.kind) {
    case "framed":
      return {
        kind: "framed",
        payloadKind: parsed.payloadKind,
        drkId: parsed.drkId,
        key: scopeKey(keyring, scope, parsed.drkId),
        inner: parsed.inner,
      };
    case "legacy-openpgp":
      return {
        kind: "legacy-openpgp",
        payloadKind: "openpgp",
        key: scopeKey(keyring, scope),
        inner: parsed.inner,
      };
    case "legacy-stream":
      return {
        kind: "legacy-stream",
        payloadKind: "stream",
        key: undefined,
        inner: parsed.inner,
      };
  }
}

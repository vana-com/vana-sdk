/**
 * `delegate` wraps: the DRK ECIES-encrypted to a server's or enclave's
 * secp256k1 key (spec 4.4, drk-spec item 11). The record holds `ctHash`; the
 * 209-byte ciphertext travels to the holder directly. The same 88-byte
 * plaintext is sealed by the `delegate-hybrid` construction (`hybrid.ts`).
 *
 * @category Cryptography
 */

import { keccak256 } from "viem";
import {
  deserializeECIES,
  serializeECIES,
  type ECIESProvider,
} from "../../ecies/interface";
import { ctHash } from "./ct-hash";
import {
  assertLength,
  bytesEqual,
  bytesToHexNoPrefix,
  concatBytes,
  drkIdBytes,
  drkIdFromDrk,
  hexToBytesNoPrefix,
  ownerBytes,
} from "./internal";
import {
  DELEGATE_ROLES,
  WrapError,
  type DelegateRole,
  type DelegateWrap,
  type WrapBinding,
} from "./types";

/** Domain hashed into a delegate id. */
export const DELEGATE_ID_DOMAIN = "vana.drk.delegate.v1";
/** Prefix of the delegate plaintext. */
export const DELEGATE_PLAINTEXT_PREFIX = "vana-drk-delegate/v1";
/** `prefix(20) || owner20 || drkId16 || drk32`. */
export const DELEGATE_PLAINTEXT_LENGTH = 20 + 20 + 16 + 32;
/** eccrypto wire `iv(16) || ephemPub(65) || ct(96) || mac(32)`. */
export const DELEGATE_CT_LENGTH = 16 + 65 + 96 + 32;

const UNCOMPRESSED_LENGTH = 65;
const UNCOMPRESSED_PREFIX = 0x04;
const PREFIX_BYTES = new TextEncoder().encode(DELEGATE_PLAINTEXT_PREFIX);

/** Parameters of {@link wrapToDelegate}. */
export interface WrapToDelegateParams extends WrapBinding {
  /** 32-byte data root key. */
  drk: Uint8Array;
  /** Holder public key, compressed (33 B) or uncompressed (65 B). */
  pub: Uint8Array;
  role: DelegateRole;
  /** Free text for display. */
  label: string;
}

/**
 * Returns `pub` as a 65-byte uncompressed key, decompressing through
 * `provider` when one is given.
 *
 * @internal
 */
export function toUncompressed(
  pub: Uint8Array,
  provider?: ECIESProvider,
): Uint8Array {
  if (pub.length === UNCOMPRESSED_LENGTH && pub[0] === UNCOMPRESSED_PREFIX) {
    return pub;
  }
  if (!provider) {
    throw new WrapError(
      "public key must be 65-byte uncompressed, or pass an ECIES provider to normalize it",
      "INVALID_INPUT",
    );
  }
  try {
    return provider.normalizeToUncompressed(pub);
  } catch (error) {
    throw new WrapError(
      "public key is not a valid secp256k1 key",
      "INVALID_INPUT",
      error instanceof Error ? error : undefined,
    );
  }
}

/**
 * `hex(keccak256("vana.drk.delegate.v1" || pubkey65))`, 64 hex characters.
 *
 * @param pub - Holder public key. A compressed key is accepted when
 *   `provider` is given and is normalized through it.
 * @param provider - ECIES provider used to decompress `pub` when needed.
 */
export function delegateId(pub: Uint8Array, provider?: ECIESProvider): string {
  const pub65 = toUncompressed(pub, provider);
  const domain = new TextEncoder().encode(DELEGATE_ID_DOMAIN);
  return keccak256(concatBytes(domain, pub65)).slice(2);
}

/**
 * `"vana-drk-delegate/v1" || owner20 || drkId16 || drk32` (88 bytes).
 */
export function delegatePlaintext(
  owner: string,
  drkId: string,
  drk: Uint8Array,
): Uint8Array {
  assertLength(drk, 32, "drk");
  return concatBytes(PREFIX_BYTES, ownerBytes(owner), drkIdBytes(drkId), drk);
}

/**
 * Checks a decrypted delegate plaintext against the expected owner and drkId
 * and returns the 32-byte DRK, after checking that `drkId(drk)` is the
 * expected drkId.
 *
 * @throws {WrapError} `BINDING_MISMATCH` on a wrong length, prefix, owner or
 *   drkId field, or a DRK that does not hash to the expected drkId.
 */
export function parseDelegatePlaintext(
  plaintext: Uint8Array,
  expected: WrapBinding,
): Uint8Array {
  if (plaintext.length !== DELEGATE_PLAINTEXT_LENGTH) {
    throw new WrapError(
      `delegate plaintext must be ${DELEGATE_PLAINTEXT_LENGTH} bytes, got ${plaintext.length}`,
      "BINDING_MISMATCH",
    );
  }
  let offset = 0;
  const take = (n: number) => plaintext.subarray(offset, (offset += n));
  const prefix = take(PREFIX_BYTES.length);
  const owner = take(20);
  const id = take(16);
  const drk = take(32);
  if (!bytesEqual(prefix, PREFIX_BYTES)) {
    throw new WrapError(
      "delegate plaintext prefix mismatch",
      "BINDING_MISMATCH",
    );
  }
  if (!bytesEqual(owner, ownerBytes(expected.owner))) {
    throw new WrapError(
      "delegate plaintext names another owner",
      "BINDING_MISMATCH",
    );
  }
  if (!bytesEqual(id, drkIdBytes(expected.drkId))) {
    throw new WrapError(
      "delegate plaintext names another drkId",
      "BINDING_MISMATCH",
    );
  }
  // The drkId field is only the writer's label: the key it carries must be
  // the one the label names, or a holder would adopt a key no other holder has.
  const key = new Uint8Array(drk);
  if (drkIdFromDrk(key) !== expected.drkId) {
    key.fill(0);
    throw new WrapError(
      "delegate plaintext carries a DRK whose drkId is not the expected one",
      "BINDING_MISMATCH",
    );
  }
  return key;
}

/** Result of {@link wrapToDelegate}. */
export interface DelegateWrapResult {
  /** The record form, with `ctHash`, as it goes into `key_state.wraps[]`. */
  wrap: DelegateWrap;
  /** The 209-byte ciphertext as lowercase hex, delivered to the holder. */
  ct: string;
}

/**
 * Wraps the DRK to a server's or enclave's public key.
 *
 * @remarks
 * ECIES draws its own ephemeral key and IV, so the output is randomized.
 * `ct` is the eccrypto wire form `iv(16) || ephemPub(65) || ct(96) ||
 * mac(32)`; the record carries only `ctHash = hex(SHA-256(ct))`.
 *
 * @param provider - ECIES provider of the platform.
 * @param params - Owner, drkId, DRK, holder key, role and label.
 * @throws {WrapError} `INVALID_INPUT` on a malformed input or a role other
 *   than `server` or `enclave` (the KRS uses `wrapToHybrid`).
 */
export async function wrapToDelegate(
  provider: ECIESProvider,
  params: WrapToDelegateParams,
): Promise<DelegateWrapResult> {
  if (!(DELEGATE_ROLES as readonly string[]).includes(params.role)) {
    throw new WrapError(
      `delegate role must be one of ${DELEGATE_ROLES.join(", ")}`,
      "INVALID_INPUT",
    );
  }
  const pub65 = toUncompressed(params.pub, provider);
  const plaintext = delegatePlaintext(params.owner, params.drkId, params.drk);
  const ct = serializeECIES(await provider.encrypt(pub65, plaintext));
  return {
    wrap: {
      kind: "delegate",
      id: delegateId(pub65),
      role: params.role,
      label: params.label,
      pub: bytesToHexNoPrefix(pub65),
      ctHash: ctHash(ct),
    },
    ct,
  };
}

/**
 * Opens a delegate ciphertext with the holder's private key, after checking
 * it against the signed record, and checks the embedded owner and drkId.
 *
 * @remarks
 * Order (drk-spec item 11): `wrap.id` against `delegateId(wrap.pub)`, then
 * `SHA-256(ct)` against `wrap.ctHash`, then ECIES, then prefix, owner and
 * drkId field, then `drkId(drk)` against the expected drkId. The two record checks fail with `INVALID_INPUT`, like any other
 * input that does not match its record, before any decryption.
 *
 * @param provider - ECIES provider of the platform.
 * @param privateKey - Holder's 32-byte secp256k1 private key.
 * @param wrap - The delegate wrap, record form.
 * @param ct - The 209-byte ciphertext, lowercase hex without `0x`.
 * @param expected - Owner and drkId the plaintext must name.
 * @returns The 32-byte DRK.
 * @throws {WrapError} `INVALID_INPUT` when the wrap or `ct` is malformed,
 *   the id does not match `pub`, or `SHA-256(ct)` differs from `ctHash`;
 *   `DECRYPT_FAILED` when ECIES fails; `BINDING_MISMATCH` when the plaintext
 *   names another owner or key, or carries a DRK whose drkId is not the
 *   expected one.
 */
export async function unwrapDelegate(
  provider: ECIESProvider,
  privateKey: Uint8Array,
  wrap: DelegateWrap,
  ct: string,
  expected: WrapBinding,
): Promise<Uint8Array> {
  if (wrap.kind !== "delegate") {
    throw new WrapError("expected a delegate wrap", "INVALID_INPUT");
  }
  const pub65 = hexToBytesNoPrefix(wrap.pub, "pub", UNCOMPRESSED_LENGTH);
  if (delegateId(pub65) !== wrap.id) {
    throw new WrapError(
      "delegate wrap id does not match its pub",
      "INVALID_INPUT",
    );
  }
  const ctBytes = hexToBytesNoPrefix(ct, "ct", DELEGATE_CT_LENGTH);
  if (ctHash(ctBytes) !== wrap.ctHash) {
    throw new WrapError(
      "delegate ciphertext does not match the record's ctHash",
      "INVALID_INPUT",
    );
  }
  let plaintext: Uint8Array;
  try {
    plaintext = await provider.decrypt(privateKey, deserializeECIES(ct));
  } catch (error) {
    throw new WrapError(
      "ECIES decryption of the delegate wrap failed",
      "DECRYPT_FAILED",
      error instanceof Error ? error : undefined,
    );
  }
  return parseDelegatePlaintext(plaintext, expected);
}

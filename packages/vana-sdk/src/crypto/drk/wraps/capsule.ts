/**
 * `legacy-v1` wraps: the one v1 master signature sealed under a key derived
 * from the DRK, so holders of the DRK can still read legacy blobs (spec 4.4).
 *
 * @category Cryptography
 */

import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";
import { commonAad } from "./aad";
import { aesGcmOpen, aesGcmSeal } from "./gcm";
import {
  assertDrkId,
  assertLength,
  bytesToHexNoPrefix,
  hexToBytesNoPrefix,
  normalizeOwner,
  randomBytes,
} from "./internal";
import { WrapError, type LegacyV1Wrap, type WrapBinding } from "./types";

/** HKDF info of the capsule key. */
export const CAPSULE_KEY_INFO = "capsule:legacy-v1";
const SIGNATURE_BYTES = 65;

/** Parameters of {@link wrapCapsule}. */
export interface WrapCapsuleParams extends WrapBinding {
  /** 32-byte data root key. */
  drk: Uint8Array;
  /** The 65-byte EIP-191 signature over `vana-master-key-v1`. */
  signature65: Uint8Array;
  /** 12-byte nonce; random when omitted. Injectable for test vectors only. */
  nonce12?: Uint8Array;
}

/** `HKDF-SHA256(ikm = drk, salt = "vana", info = "capsule:legacy-v1", 32)`. */
export function capsuleKey(drk: Uint8Array): Uint8Array {
  assertLength(drk, 32, "drk");
  const encoder = new TextEncoder();
  return hkdf(
    sha256,
    drk,
    encoder.encode("vana"),
    encoder.encode(CAPSULE_KEY_INFO),
    32,
  );
}

/**
 * Seals the v1 signature: `AES-256-GCM(capsuleKey, nonce, signature65, aad)`
 * with the common AAD of spec 4.4 and the tag appended to `ct`.
 */
export async function wrapCapsule(
  params: WrapCapsuleParams,
): Promise<LegacyV1Wrap> {
  const owner = normalizeOwner(params.owner);
  const drkId = assertDrkId(params.drkId);
  assertLength(params.signature65, SIGNATURE_BYTES, "signature65");
  const nonce = params.nonce12 ?? randomBytes(12);
  assertLength(nonce, 12, "nonce12");
  const ct = await aesGcmSeal(
    capsuleKey(params.drk),
    nonce,
    params.signature65,
    commonAad(owner, drkId, "legacy-v1", "legacy-v1"),
  );
  return {
    kind: "legacy-v1",
    id: "legacy-v1",
    nonce: bytesToHexNoPrefix(nonce),
    ct: bytesToHexNoPrefix(ct),
  };
}

/**
 * Opens a `legacy-v1` wrap with the DRK.
 *
 * @returns The 65 signature bytes.
 * @throws {WrapError} `INVALID_INPUT` when the wrap is malformed;
 *   `DECRYPT_FAILED` on a wrong DRK or a wrap bound to another owner or key.
 */
export async function unwrapCapsule(
  wrap: LegacyV1Wrap,
  drk: Uint8Array,
  expected: WrapBinding,
): Promise<Uint8Array> {
  if (wrap.kind !== "legacy-v1" || wrap.id !== "legacy-v1") {
    throw new WrapError("expected a legacy-v1 wrap", "INVALID_INPUT");
  }
  const owner = normalizeOwner(expected.owner);
  const drkId = assertDrkId(expected.drkId);
  const nonce = hexToBytesNoPrefix(wrap.nonce, "nonce", 12);
  const ct = hexToBytesNoPrefix(wrap.ct, "ct", SIGNATURE_BYTES + 16);
  return aesGcmOpen(
    capsuleKey(drk),
    nonce,
    ct,
    commonAad(owner, drkId, "legacy-v1", "legacy-v1"),
  );
}

/**
 * Data root key (DRK) primitives: generation, identifier, scope keys.
 *
 * @remarks
 * Implements sections 4.2 and 4.3 of the DRK Minimum spec. The DRK is a random
 * 32-byte key generated on the owner's device; it replaces the wallet signature
 * as the root of the per-scope HKDF. Scope derivation reuses
 * {@link deriveScopeKey} unchanged (HKDF-SHA256, salt `"vana"`, info
 * `"scope:" + scope`) with the 32-byte DRK as input keying material instead of
 * the 65-byte signature.
 *
 * @category Cryptography
 */

import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { deriveScopeKey } from "../keys/derive";
import { InvalidDrkError } from "./errors";

/** Byte length of a data root key. */
export const DRK_LENGTH = 32;

/** Byte length of the raw drkId (the first 16 bytes of the identifier hash). */
export const DRK_ID_LENGTH = 16;

/** Domain prefix hashed in front of the DRK to form its identifier (spec 4.2). */
export const DRK_ID_PREFIX = "vana-drk-id/v1";

const DRK_ID_HEX_PATTERN = /^[0-9a-f]{32}$/;

/**
 * Generates a fresh 32-byte data root key from the platform CSPRNG.
 *
 * @remarks
 * Spec 4.2: generated on the owner's device, never on a server. Uses
 * `globalThis.crypto.getRandomValues`, available in browsers, Node 19+, Deno
 * and Bun.
 *
 * @returns A new 32-byte DRK.
 * @throws InvalidDrkError if no CSPRNG is available.
 */
export function generateDrk(): Uint8Array {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== "function") {
    throw new InvalidDrkError(
      "No CSPRNG available: globalThis.crypto.getRandomValues is required",
    );
  }
  return cryptoApi.getRandomValues(new Uint8Array(DRK_LENGTH));
}

/**
 * Asserts that `drk` is a 32-byte Uint8Array.
 *
 * @param drk - Candidate data root key.
 * @throws InvalidDrkError on wrong type or length.
 */
export function assertDrk(drk: Uint8Array): void {
  if (!(drk instanceof Uint8Array)) {
    throw new InvalidDrkError("DRK must be a Uint8Array");
  }
  if (drk.length !== DRK_LENGTH) {
    throw new InvalidDrkError(
      `DRK must be ${DRK_LENGTH} bytes, got ${drk.length}`,
    );
  }
}

/**
 * Returns `true` when `value` is a well-formed drkId: 32 lowercase hex characters.
 *
 * @param value - Candidate identifier.
 */
export function isDrkId(value: unknown): value is string {
  return typeof value === "string" && DRK_ID_HEX_PATTERN.test(value);
}

/**
 * Asserts that `value` is a well-formed drkId.
 *
 * @param value - Candidate identifier.
 * @throws InvalidDrkError if it is not 32 lowercase hex characters.
 */
export function assertDrkId(value: string): void {
  if (!isDrkId(value)) {
    throw new InvalidDrkError(
      "drkId must be 32 lowercase hex characters (16 bytes)",
    );
  }
}

/**
 * Computes the identifier of a data root key (spec 4.2).
 *
 * @remarks
 * `drkId = hex(SHA-256("vana-drk-id/v1" || drk)[0..16])`. It names the key in
 * blob frames and wraps without revealing it.
 *
 * @param drk - 32-byte data root key.
 * @returns 32 lowercase hex characters.
 * @throws InvalidDrkError on wrong length.
 */
export function drkId(drk: Uint8Array): string {
  assertDrk(drk);
  const prefix = new TextEncoder().encode(DRK_ID_PREFIX);
  const preimage = new Uint8Array(prefix.length + drk.length);
  preimage.set(prefix, 0);
  preimage.set(drk, prefix.length);
  return bytesToHex(sha256(preimage).subarray(0, DRK_ID_LENGTH));
}

/**
 * Decodes a drkId to its 16 raw bytes, as carried in the blob frame and in
 * delegate wrap plaintexts.
 *
 * @param id - 32 lowercase hex characters.
 * @returns 16 bytes.
 * @throws InvalidDrkError if the identifier is malformed.
 */
export function drkIdBytes(id: string): Uint8Array {
  assertDrkId(id);
  return hexToBytes(id);
}

/**
 * Derives a 32-byte scope key from a data root key (spec 4.3).
 *
 * @remarks
 * Calls the existing {@link deriveScopeKey}: HKDF-SHA256 with salt `"vana"`
 * and info `"scope:" + scope`, length 32. The OpenPGP password remains the hex
 * of this key; `DataFileEnvelope` is unchanged.
 *
 * @param drk - 32-byte data root key.
 * @param scope - Scope identifier (e.g. `"instagram.profile"`).
 * @returns 32-byte scope key.
 * @throws InvalidDrkError on wrong DRK length or empty scope.
 */
export function scopeKeyFromDrk(drk: Uint8Array, scope: string): Uint8Array {
  assertDrk(drk);
  if (typeof scope !== "string" || scope.length === 0) {
    throw new InvalidDrkError("scope must be a non-empty string");
  }
  return deriveScopeKey(drk, scope);
}

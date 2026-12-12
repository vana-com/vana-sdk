/**
 * `ctHash` of the delegate and delegate-hybrid wraps (drk-spec items 11, 19,
 * 21): the record commits to a ciphertext that travels outside it.
 *
 * @category Cryptography
 */

import { sha256 } from "@noble/hashes/sha2";
import { bytesToHexNoPrefix, hexToBytesNoPrefix } from "./internal";

/**
 * `hex(SHA-256(ct bytes))`, 64 lowercase hex characters.
 *
 * @param ct - The ciphertext as bytes, or as lowercase hex without `0x`
 *   (the transit form).
 * @returns The hash as it appears in a wrap record.
 * @throws {WrapError} `INVALID_INPUT` when `ct` is a string that is not
 *   lowercase unprefixed hex.
 */
export function ctHash(ct: Uint8Array | string): string {
  const bytes = typeof ct === "string" ? hexToBytesNoPrefix(ct, "ct") : ct;
  return bytesToHexNoPrefix(sha256(bytes));
}

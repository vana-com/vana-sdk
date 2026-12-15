/**
 * `factor:code` wraps: the DRK under a key derived from a 16-byte recovery
 * code with Argon2id (spec 4.4).
 *
 * @category Cryptography
 */

import { argon2idAsync } from "@noble/hashes/argon2";
import { sha256 } from "@noble/hashes/sha2";
import { commonAad } from "./aad";
import { aesGcmOpen, aesGcmSeal } from "./gcm";
import {
  assertDrkId,
  assertLength,
  bytesToHexNoPrefix,
  drkIdFromDrk,
  hexToBytesNoPrefix,
  normalizeOwner,
  randomBytes,
} from "./internal";
import { WrapError, type CodeWrap, type WrapBinding } from "./types";

/** Crockford base32 alphabet: digits, then letters without I, L, O and U. */
export const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Domain of the Argon2id salt. */
export const CODE_SALT_DOMAIN = "vana-drk-code/v1";
/** Argon2id parameters (spec 4.1): 32 MiB, 3 passes, 1 lane, 32 bytes. */
export const CODE_ARGON2_PARAMS = Object.freeze({
  m: 32 * 1024,
  t: 3,
  p: 1,
  dkLen: 32,
});

const CODE_BYTES = 16;
const CODE_SYMBOLS = 26; // ceil(128 / 5)
const GROUP = 4;
const DECODE_MAP = new Map<string, number>(
  [...CROCKFORD_ALPHABET].map((c, i) => [c, i] as const),
);
DECODE_MAP.set("I", 1);
DECODE_MAP.set("L", 1);
DECODE_MAP.set("O", 0);

/** Parameters of {@link wrapToCode}. */
export interface WrapToCodeParams extends WrapBinding {
  /** 32-byte data root key. */
  drk: Uint8Array;
  /** The 16 raw code bytes from {@link generateCode} or {@link normalizeCode}. */
  code16: Uint8Array;
  /** 12-byte nonce; random when omitted. Injectable for test vectors only. */
  nonce12?: Uint8Array;
}

/** 16 random bytes from the platform CSPRNG. */
export function generateCode(): Uint8Array {
  return randomBytes(CODE_BYTES);
}

/**
 * Displays a 16-byte code as Crockford base32 in groups of four.
 *
 * @remarks
 * Bit packing follows RFC 4648: the 128 bits are read most significant bit
 * first in 5-bit symbols, giving 26 symbols; the last symbol holds 3 data
 * bits followed by 2 zero pad bits, and no pad character is emitted. The
 * output is `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX` (26 symbols, 6 separators).
 *
 * @param code16 - The 16 code bytes.
 */
export function encodeCode(code16: Uint8Array): string {
  assertLength(code16, CODE_BYTES, "code16");
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of code16) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD_ALPHABET[(buffer >>> bits) & 0x1f];
    }
  }
  if (bits > 0) {
    out += CROCKFORD_ALPHABET[(buffer << (5 - bits)) & 0x1f];
  }
  const groups: string[] = [];
  for (let i = 0; i < out.length; i += GROUP)
    groups.push(out.slice(i, i + GROUP));
  return groups.join("-");
}

/**
 * Decodes user entry of a recovery code to the 16 code bytes.
 *
 * @remarks
 * Entry is case-insensitive; `-` separators and whitespace are stripped;
 * `I` and `L` map to `1` and `O` maps to `0` before decoding. Anything else
 * outside the alphabet (including `U`), a symbol count other than 26, or
 * non-zero pad bits in the final symbol is rejected.
 *
 * @param input - The code as typed by the user.
 * @throws {WrapError} `INVALID_CODE` when the input cannot be decoded.
 */
export function normalizeCode(input: string): Uint8Array {
  const cleaned = input.toUpperCase().replace(/[-\s]/g, "");
  if (cleaned.length !== CODE_SYMBOLS) {
    throw new WrapError(
      `recovery code must have ${CODE_SYMBOLS} symbols, got ${cleaned.length}`,
      "INVALID_CODE",
    );
  }
  const out = new Uint8Array(CODE_BYTES);
  let buffer = 0;
  let bits = 0;
  let offset = 0;
  for (const char of cleaned) {
    const value = DECODE_MAP.get(char);
    if (value === undefined) {
      throw new WrapError(
        `invalid recovery code character ${char}`,
        "INVALID_CODE",
      );
    }
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[offset++] = (buffer >>> bits) & 0xff;
    }
  }
  if (offset !== CODE_BYTES || (buffer & ((1 << bits) - 1)) !== 0) {
    throw new WrapError(
      "recovery code has non-zero padding bits",
      "INVALID_CODE",
    );
  }
  return out;
}

/** `SHA-256("vana-drk-code/v1|" + owner + "|" + drkId)[0..16]`. */
export function codeSalt(owner: string, drkId: string): Uint8Array {
  const text = `${CODE_SALT_DOMAIN}|${normalizeOwner(owner)}|${assertDrkId(drkId)}`;
  return sha256(new TextEncoder().encode(text)).subarray(0, 16);
}

/**
 * `Argon2id(password = code16, salt, m = 32 MiB, t = 3, p = 1, out = 32)`.
 *
 * @remarks
 * The password is the 16 decoded bytes, never the displayed string. Uses the
 * yielding Argon2id of `@noble/hashes` so the event loop is not blocked for
 * the whole derivation.
 */
export async function codeKek(
  code16: Uint8Array,
  salt: Uint8Array,
): Promise<Uint8Array> {
  assertLength(code16, CODE_BYTES, "code16");
  assertLength(salt, 16, "salt");
  return argon2idAsync(code16, salt, CODE_ARGON2_PARAMS);
}

/**
 * Wraps the DRK under the recovery code: `AES-256-GCM(kek, nonce, drk, aad)`
 * with the common AAD of spec 4.4 and the tag appended to `ct`.
 */
export async function wrapToCode(params: WrapToCodeParams): Promise<CodeWrap> {
  const owner = normalizeOwner(params.owner);
  const drkId = assertDrkId(params.drkId);
  assertLength(params.drk, 32, "drk");
  assertLength(params.code16, CODE_BYTES, "code16");
  const nonce = params.nonce12 ?? randomBytes(12);
  assertLength(nonce, 12, "nonce12");
  const kek = await codeKek(params.code16, codeSalt(owner, drkId));
  const ct = await aesGcmSeal(
    kek,
    nonce,
    params.drk,
    commonAad(owner, drkId, "factor:code", "code"),
  );
  return {
    kind: "factor:code",
    id: "code",
    nonce: bytesToHexNoPrefix(nonce),
    ct: bytesToHexNoPrefix(ct),
  };
}

/**
 * Opens a `factor:code` wrap with the 16 code bytes.
 *
 * @returns The 32-byte DRK.
 * @throws {WrapError} `INVALID_INPUT` when the wrap is malformed;
 *   `DECRYPT_FAILED` on a wrong code or a wrap bound to another owner or key;
 *   `BINDING_MISMATCH` when the opened DRK does not hash to `expected.drkId`.
 */
export async function unwrapCode(
  wrap: CodeWrap,
  code16: Uint8Array,
  expected: WrapBinding,
): Promise<Uint8Array> {
  if (wrap.kind !== "factor:code" || wrap.id !== "code") {
    throw new WrapError("expected a factor:code wrap", "INVALID_INPUT");
  }
  const owner = normalizeOwner(expected.owner);
  const drkId = assertDrkId(expected.drkId);
  assertLength(code16, CODE_BYTES, "code16");
  const nonce = hexToBytesNoPrefix(wrap.nonce, "nonce", 12);
  const ct = hexToBytesNoPrefix(wrap.ct, "ct", 32 + 16);
  const kek = await codeKek(code16, codeSalt(owner, drkId));
  const drk = await aesGcmOpen(
    kek,
    nonce,
    ct,
    commonAad(owner, drkId, "factor:code", "code"),
  );
  // The AAD binds the label, not the key: a writer can seal another DRK under
  // the record's drkId, so the opened key must hash to that drkId.
  if (drkIdFromDrk(drk) !== drkId) {
    drk.fill(0);
    throw new WrapError(
      "factor:code wrap carries a DRK whose drkId is not the expected one",
      "BINDING_MISMATCH",
    );
  }
  return drk;
}

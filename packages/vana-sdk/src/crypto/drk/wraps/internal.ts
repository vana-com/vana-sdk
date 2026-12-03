/**
 * Byte and hex helpers shared by the wrap modules. Not exported from the
 * package; `index.ts` re-exports only the public surface.
 *
 * @category Cryptography
 */

import { bytesToHex, hexToBytes } from "viem";
import {
  assertDrkId as assertSharedDrkId,
  drkId,
  drkIdBytes as sharedDrkIdBytes,
} from "../drk";
import { InvalidDrkError } from "../errors";
import { WrapError } from "./types";

const OWNER_RE = /^0x[0-9a-f]{40}$/;

/** Reruns a shared drkId check, rethrowing its `InvalidDrkError` as a `WrapError`. */
function asWrapError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof InvalidDrkError) {
      throw new WrapError(error.message, "INVALID_INPUT", error);
    }
    throw error;
  }
}

/** Lowercases `owner` and checks it is a 20-byte `0x` address. */
export function normalizeOwner(owner: string): `0x${string}` {
  const lower = owner.toLowerCase();
  if (!OWNER_RE.test(lower)) {
    throw new WrapError(
      "owner must be a 0x-prefixed 20-byte hex address",
      "INVALID_INPUT",
    );
  }
  return lower as `0x${string}`;
}

/** The 20 raw bytes of a normalized owner address. */
export function ownerBytes(owner: string): Uint8Array {
  return hexToBytes(normalizeOwner(owner));
}

/** Shared drkId check (`../drk`), returning the id unchanged; throws `WrapError INVALID_INPUT`. */
export function assertDrkId(id: string): string {
  asWrapError(() => {
    assertSharedDrkId(id);
  });
  return id;
}

/** The 16 raw bytes of a drkId via the shared decoder; throws `WrapError INVALID_INPUT`. */
export function drkIdBytes(id: string): Uint8Array {
  return asWrapError(() => sharedDrkIdBytes(id));
}

/** `hex(SHA-256("vana-drk-id/v1" || drk)[0..16])` (spec 4.2); the shared helper. */
export function drkIdFromDrk(drk: Uint8Array): string {
  return drkId(drk);
}

/** Throws `INVALID_INPUT` unless `bytes` is exactly `length` long. */
export function assertLength(
  bytes: Uint8Array,
  length: number,
  label: string,
): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.length !== length) {
    throw new WrapError(
      `${label} must be ${length} bytes, got ${bytes instanceof Uint8Array ? bytes.length : typeof bytes}`,
      "INVALID_INPUT",
    );
  }
  return bytes;
}

/** Parses lowercase hex without a prefix; `length` fixes the byte count when given. */
export function hexToBytesNoPrefix(
  hex: string,
  label: string,
  length?: number,
): Uint8Array {
  if (typeof hex !== "string" || !/^[0-9a-f]*$/.test(hex) || hex.length % 2) {
    throw new WrapError(`${label} must be lowercase hex`, "INVALID_INPUT");
  }
  const bytes = hexToBytes(`0x${hex}`);
  return length === undefined ? bytes : assertLength(bytes, length, label);
}

/** Lowercase hex without a prefix. */
export function bytesToHexNoPrefix(bytes: Uint8Array): string {
  return bytesToHex(bytes).slice(2);
}

/** Concatenates byte arrays. */
export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Constant-time equality of two byte arrays. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** `length` bytes from the platform CSPRNG. */
export function randomBytes(length: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

/**
 * RFC 8785 (JSON Canonicalization Scheme) encoding for protocol records.
 *
 * Every hash over a JSON value in the DRK protocol (spec section 4.1) is over
 * its JCS encoding. The encoder here covers the JSON subset the protocol uses:
 * objects, arrays, strings, safe integers, booleans and `null`. For that
 * subset, JCS is exactly `JSON.stringify` with no whitespace and every object
 * recursively sorted by key in UTF-16 code unit order, which is the default
 * `Array.prototype.sort` order for strings. Fractional numbers, numbers outside
 * the safe-integer range, `undefined`, bigints, functions and symbols are
 * rejected so that an encoding never silently differs from another runtime.
 *
 * @category Protocol
 */

import { VanaError } from "../errors";

const textEncoder = new TextEncoder();

/** A JSON value in the subset this encoder accepts. */
export type CanonicalJsonValue =
  | string
  | number
  | boolean
  | null
  | CanonicalJsonValue[]
  | { [key: string]: CanonicalJsonValue };

/**
 * Thrown when a value cannot be canonicalized because it lies outside the JSON
 * subset the protocol allows.
 *
 * @category Error Handling
 */
export class CanonicalJsonError extends VanaError {
  constructor(
    message: string,
    /** JSON-pointer-like path to the offending value, `$` for the root. */
    public readonly path: string,
  ) {
    super(`${message} at ${path}`, "CANONICAL_JSON_INVALID");
  }
}

function canonicalize(value: unknown, path: string): CanonicalJsonValue {
  if (value === null) {
    return null;
  }
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      if (!Number.isSafeInteger(value)) {
        throw new CanonicalJsonError(
          "Only safe integers are allowed as numbers",
          path,
        );
      }
      // Normalize -0 to 0 so the encoding is "0", never "-0" or "0" by accident.
      return value === 0 ? 0 : value;
    case "object":
      break;
    default:
      throw new CanonicalJsonError(
        `Unsupported value of type ${typeof value}`,
        path,
      );
  }

  if (Array.isArray(value)) {
    return value.map((item, index) => canonicalize(item, `${path}[${index}]`));
  }

  // Only plain objects are JSON objects; a Date, Uint8Array or Map would
  // otherwise be walked by its own keys and silently encode as something else.
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new CanonicalJsonError("Only plain objects are allowed", path);
  }

  const source = value as Record<string, unknown>;
  const sorted: { [key: string]: CanonicalJsonValue } = {};
  // Default sort compares UTF-16 code units, which is the JCS key order.
  for (const key of Object.keys(source).sort()) {
    const member = source[key];
    if (member === undefined) {
      throw new CanonicalJsonError(
        "Properties must not be undefined",
        `${path}.${key}`,
      );
    }
    sorted[key] = canonicalize(member, `${path}.${key}`);
  }
  return sorted;
}

/**
 * Returns the RFC 8785 canonical JSON text of `value`.
 *
 * @param value - Objects, arrays, strings, safe integers, booleans or `null`.
 * @returns Whitespace-free JSON with every object key-sorted by UTF-16 code unit.
 * @throws {CanonicalJsonError} If the value contains a non-integer number,
 *   `undefined`, a bigint, a function or a symbol.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value, "$"));
}

/**
 * Returns the UTF-8 bytes of {@link canonicalJson}.
 *
 * @param value - Objects, arrays, strings, safe integers, booleans or `null`.
 * @returns Canonical JSON bytes; hash these, never a re-serialized copy.
 * @throws {CanonicalJsonError} If the value lies outside the supported subset.
 */
export function canonicalJsonBytes(value: unknown): Uint8Array {
  return textEncoder.encode(canonicalJson(value));
}

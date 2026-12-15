/**
 * RFC 8785 (JSON Canonicalization Scheme) encoding for protocol records.
 *
 * Every hash over a JSON value in the DRK protocol (spec section 4.1) is over
 * its JCS encoding. The encoder here covers the JSON subset the protocol uses:
 * objects, arrays, strings, safe integers, booleans and `null`. For that
 * subset, JCS is ECMAScript string and integer serialization with no
 * whitespace and every object's members sorted by key in UTF-16 code unit
 * order, which is the default `Array.prototype.sort` order for strings. The
 * text is built member by member, so integer-like keys sort as strings
 * (`"10"` before `"9"`). Fractional numbers, numbers outside the safe-integer
 * range, `undefined`, bigints, functions, symbols and an own `__proto__`
 * member are rejected so that an encoding never silently differs from
 * another runtime.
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

/**
 * Encodes `value` as canonical JSON text. The text is built directly rather
 * than by re-inserting sorted keys into an object and calling
 * `JSON.stringify`: an object always enumerates integer-like keys such as
 * `"10"` and `"9"` first in numeric order, and assigning `__proto__` sets the
 * prototype instead of creating a member.
 */
function encode(value: unknown, path: string): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "string":
      // ECMAScript string serialization is the JCS string encoding.
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isSafeInteger(value)) {
        throw new CanonicalJsonError(
          "Only safe integers are allowed as numbers",
          path,
        );
      }
      // -0 encodes as "0", never "-0".
      return value === 0 ? "0" : String(value);
    case "object":
      break;
    default:
      throw new CanonicalJsonError(
        `Unsupported value of type ${typeof value}`,
        path,
      );
  }

  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let index = 0; index < value.length; index++) {
      items.push(encode(value[index], `${path}[${index}]`));
    }
    return `[${items.join(",")}]`;
  }

  // Only plain objects are JSON objects; a Date, Uint8Array or Map would
  // otherwise be walked by its own keys and silently encode as something else.
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new CanonicalJsonError("Only plain objects are allowed", path);
  }

  const source = value as Record<string, unknown>;
  const members: string[] = [];
  // Default sort compares UTF-16 code units, which is the JCS key order.
  for (const key of Object.keys(source).sort()) {
    if (key === "__proto__") {
      // JSON.parse creates it as an own member, but most consumers of the
      // decoded value (object spread, zod, assignment) drop it or treat it as
      // the prototype, so a record carrying it is refused outright.
      throw new CanonicalJsonError(
        "An own __proto__ member is not allowed",
        `${path}.${key}`,
      );
    }
    const member = source[key];
    if (member === undefined) {
      throw new CanonicalJsonError(
        "Properties must not be undefined",
        `${path}.${key}`,
      );
    }
    members.push(`${JSON.stringify(key)}:${encode(member, `${path}.${key}`)}`);
  }
  return `{${members.join(",")}}`;
}

/**
 * Returns the RFC 8785 canonical JSON text of `value`.
 *
 * @param value - Objects, arrays, strings, safe integers, booleans or `null`.
 * @returns Whitespace-free JSON with every object key-sorted by UTF-16 code unit.
 * @throws {CanonicalJsonError} If the value contains a non-integer number,
 *   `undefined`, a bigint, a function, a symbol or an own `__proto__` member.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, "$");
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

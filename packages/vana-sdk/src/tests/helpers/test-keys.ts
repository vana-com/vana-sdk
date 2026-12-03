/**
 * Test keys by index (drk-spec item 24): every secp256k1 key in the DRK
 * vectors is a small integer encoded as a 32-byte big-endian scalar, derived
 * at load time so no key literal is stored. Indices: owner 1, server 2,
 * KRS 3, ECIES ephemeral 4, release device ephemeral 5, hybrid wrap
 * ephemeral 6, release sender ephemeral 7. Test use only.
 */

/** The 32-byte big-endian scalar of `index` (1 to 2^32 - 1). */
export function keyFromIndex(index: number): Uint8Array {
  if (!Number.isInteger(index) || index < 1 || index > 0xffffffff) {
    throw new RangeError(
      `key index must be an integer in [1, 2^32), got ${index}`,
    );
  }
  const out = new Uint8Array(32);
  new DataView(out.buffer).setUint32(28, index);
  return out;
}

/** `keyFromIndex(index)` as `0x` hex, for APIs that take a hex scalar. */
export function keyHexFromIndex(index: number): `0x${string}` {
  return `0x${Array.from(keyFromIndex(index), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

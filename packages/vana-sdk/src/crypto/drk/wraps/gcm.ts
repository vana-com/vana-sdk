/**
 * AES-256-GCM for the symmetric wraps (spec 4.1): 12-byte nonce, 16-byte tag
 * appended to the ciphertext, WebCrypto `subtle` (Node 22+ and browsers).
 *
 * @category Cryptography
 */

import { WrapError } from "./types";
import { assertLength } from "./internal";

const TAG_BITS = 128;

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) {
    throw new WrapError("WebCrypto subtle is not available", "INVALID_INPUT");
  }
  return s;
}

async function importKey(key: Uint8Array): Promise<CryptoKey> {
  assertLength(key, 32, "key");
  return subtle().importKey(
    "raw",
    key as BufferSource,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * `AES-256-GCM(key, nonce, plaintext, aad)`; returns ciphertext || tag.
 *
 * @param key - 32-byte key.
 * @param nonce - 12-byte nonce.
 * @param plaintext - Bytes to seal.
 * @param aad - Additional authenticated data.
 */
export async function aesGcmSeal(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  assertLength(nonce, 12, "nonce");
  const cryptoKey = await importKey(key);
  const out = await subtle().encrypt(
    {
      name: "AES-GCM",
      iv: nonce as BufferSource,
      additionalData: aad as BufferSource,
      tagLength: TAG_BITS,
    },
    cryptoKey,
    plaintext as BufferSource,
  );
  return new Uint8Array(out);
}

/**
 * Opens ciphertext || tag produced by {@link aesGcmSeal}.
 *
 * @throws {WrapError} `DECRYPT_FAILED` when the tag does not verify (wrong
 *   key, wrong AAD or tampered bytes).
 */
export async function aesGcmOpen(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  assertLength(nonce, 12, "nonce");
  if (ciphertextWithTag.length < TAG_BITS / 8) {
    throw new WrapError("ciphertext shorter than the GCM tag", "INVALID_INPUT");
  }
  const cryptoKey = await importKey(key);
  try {
    const out = await subtle().decrypt(
      {
        name: "AES-GCM",
        iv: nonce as BufferSource,
        additionalData: aad as BufferSource,
        tagLength: TAG_BITS,
      },
      cryptoKey,
      ciphertextWithTag as BufferSource,
    );
    return new Uint8Array(out);
  } catch (error) {
    throw new WrapError(
      "AES-GCM authentication failed",
      "DECRYPT_FAILED",
      error instanceof Error ? error : undefined,
    );
  }
}

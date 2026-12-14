/**
 * `delegate-hybrid` wraps: the DRK wrapped to a holder's secp256k1 key and
 * ML-KEM-768 key together (spec 4.4, drk-spec item 19), so a copy taken today
 * stays closed if either primitive alone is broken later. The KRS wrap and
 * the KRS release response (drk-spec item 22) use the same construction.
 *
 * @remarks
 * `ct = E65 || kemCt1088 || AES-256-GCM(kek, 12 zero bytes, plaintext88,
 * aad)` (1257 bytes) with
 * `kek = HKDF-SHA256(ss1 || ss2, "vana", "vana-drk-hybrid/v1" || E65 ||
 * kemCt1088 || pub65 || kemPub1184, 32)`. `ss1` is the x coordinate of the
 * secp256k1 ECDH point, exactly the ECIES providers' shared secret; `ss2` is
 * the ML-KEM-768 (FIPS 203) shared secret. The HKDF info is 2420 bytes,
 * above the 1024-byte cap of `node:crypto` HKDF and Node's WebCrypto HKDF,
 * so this module uses `@noble/hashes/hkdf`.
 *
 * Pure JavaScript (`@noble/secp256k1`, `@noble/post-quantum`, WebCrypto
 * AES-GCM): the same code runs in Node and in browsers.
 *
 * @category Cryptography
 */

import { keccak256 } from "viem";
import * as secp256k1 from "@noble/secp256k1";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import type { ECIESProvider } from "../../ecies/interface";
import { commonAad } from "./aad";
import { ctHash } from "./ct-hash";
import {
  delegatePlaintext,
  parseDelegatePlaintext,
  toUncompressed,
} from "./delegate";
import { aesGcmOpen, aesGcmSeal } from "./gcm";
import {
  assertLength,
  bytesEqual,
  bytesToHexNoPrefix,
  concatBytes,
  hexToBytesNoPrefix,
  randomBytes,
} from "./internal";
import {
  DELEGATE_HYBRID_ROLE,
  WrapError,
  type DelegateHybridWrap,
  type WrapBinding,
} from "./types";

/** Wrap kind, also the AAD kind of the release response. */
export const HYBRID_KIND = "delegate-hybrid" as const;
/** Domain hashed into a delegate-hybrid id. */
export const HYBRID_ID_DOMAIN = "vana.drk.delegate-hybrid.v1";
/** Prefix of the HKDF info. */
export const HYBRID_KDF_INFO_PREFIX = "vana-drk-hybrid/v1";
/** HKDF salt of the hybrid KEK. */
export const HYBRID_KDF_SALT = "vana";
/** ML-KEM-768 encapsulation key length (FIPS 203). */
export const ML_KEM_768_PUBLIC_KEY_LENGTH = 1184;
/** ML-KEM-768 decapsulation key length (FIPS 203). */
export const ML_KEM_768_SECRET_KEY_LENGTH = 2400;
/** ML-KEM-768 ciphertext length (FIPS 203). */
export const ML_KEM_768_CIPHERTEXT_LENGTH = 1088;
/** `E65 || kemCt1088 || 88-byte GCM body || 16-byte tag`. */
export const HYBRID_CT_LENGTH = 65 + 1088 + 88 + 16;

const PUB_LENGTH = 65;
const GCM_NONCE = new Uint8Array(12);
/** Offset of `ek` inside an ML-KEM-768 decapsulation key: `dk_pke(384 * k)`. */
const SK_EK_OFFSET = 384 * 3;
const encoder = new TextEncoder();

function invalid(message: string, error?: unknown): WrapError {
  return new WrapError(
    message,
    "INVALID_INPUT",
    error instanceof Error ? error : undefined,
  );
}

/** Checks a 65-byte uncompressed secp256k1 point. */
function assertPoint(pub: Uint8Array, label: string): Uint8Array {
  assertLength(pub, PUB_LENGTH, label);
  if (pub[0] !== 0x04) {
    throw invalid(`${label} must start with 04`);
  }
  try {
    secp256k1.Point.fromHex(pub).assertValidity();
  } catch (error) {
    throw invalid(`${label} is not a valid secp256k1 point`, error);
  }
  return pub;
}

function assertKemPub(kemPub: Uint8Array): Uint8Array {
  return assertLength(kemPub, ML_KEM_768_PUBLIC_KEY_LENGTH, "kemPub");
}

function publicKeyOf(privateKey: Uint8Array, label: string): Uint8Array {
  assertLength(privateKey, 32, label);
  if (!secp256k1.utils.isValidPrivateKey(privateKey)) {
    throw invalid(`${label} is not a valid secp256k1 private key`);
  }
  return secp256k1.getPublicKey(privateKey, false);
}

/**
 * `hex(keccak256("vana.drk.delegate-hybrid.v1" || pub65 || kemPub1184))`,
 * 64 hex characters (drk-spec items 19 and 22).
 *
 * @param pub - Holder secp256k1 key. A compressed key is accepted when
 *   `provider` is given and is normalized through it.
 * @param kemPub - Holder ML-KEM-768 encapsulation key, 1184 bytes.
 * @param provider - ECIES provider used to decompress `pub` when needed.
 * @throws {WrapError} `INVALID_INPUT` on a wrong key length.
 */
export function hybridDelegateId(
  pub: Uint8Array,
  kemPub: Uint8Array,
  provider?: ECIESProvider,
): string {
  const pub65 = assertLength(toUncompressed(pub, provider), PUB_LENGTH, "pub");
  return keccak256(
    concatBytes(encoder.encode(HYBRID_ID_DOMAIN), pub65, assertKemPub(kemPub)),
  ).slice(2);
}

/**
 * `ss1`: the 32-byte x coordinate of `privateKey * pub`, the same value the
 * ECIES providers feed to their KDF.
 *
 * @param privateKey - 32-byte secp256k1 private key (the sender's ephemeral
 *   key when wrapping, the holder's key when opening).
 * @param pub - 65-byte uncompressed peer key.
 * @throws {WrapError} `INVALID_INPUT` on an invalid key or point.
 */
export function hybridSharedSecret(
  privateKey: Uint8Array,
  pub: Uint8Array,
): Uint8Array {
  assertPoint(pub, "pub");
  publicKeyOf(privateKey, "privateKey");
  return secp256k1.getSharedSecret(privateKey, pub, true).slice(1);
}

/**
 * HKDF info `"vana-drk-hybrid/v1" || E65 || kemCt1088 || pub65 || kemPub1184`
 * (2420 bytes).
 */
export function hybridKdfInfo(
  ephemeralPub: Uint8Array,
  kemCt: Uint8Array,
  pub: Uint8Array,
  kemPub: Uint8Array,
): Uint8Array {
  return concatBytes(
    encoder.encode(HYBRID_KDF_INFO_PREFIX),
    assertLength(ephemeralPub, PUB_LENGTH, "ephemeralPub"),
    assertLength(kemCt, ML_KEM_768_CIPHERTEXT_LENGTH, "kemCt"),
    assertLength(pub, PUB_LENGTH, "pub"),
    assertKemPub(kemPub),
  );
}

/**
 * `kek = HKDF-SHA256(ikm = ss1 || ss2, salt = "vana", info, 32)` with the
 * info of {@link hybridKdfInfo}.
 */
export function hybridKek(
  ss1: Uint8Array,
  ss2: Uint8Array,
  ephemeralPub: Uint8Array,
  kemCt: Uint8Array,
  pub: Uint8Array,
  kemPub: Uint8Array,
): Uint8Array {
  return hkdf(
    sha256,
    concatBytes(assertLength(ss1, 32, "ss1"), assertLength(ss2, 32, "ss2")),
    encoder.encode(HYBRID_KDF_SALT),
    hybridKdfInfo(ephemeralPub, kemCt, pub, kemPub),
    32,
  );
}

/** Parameters of {@link hybridSeal}. */
export interface HybridSealParams extends WrapBinding {
  /** 32-byte data root key. */
  drk: Uint8Array;
  /** Recipient secp256k1 key, 65 bytes uncompressed. */
  pub: Uint8Array;
  /** Recipient ML-KEM-768 encapsulation key, 1184 bytes. */
  kemPub: Uint8Array;
  /**
   * Expected id of the recipient pair. Optional: the id in the AAD is always
   * `hybridDelegateId(pub, kemPub)`; when given, it must equal that value.
   */
  id?: string;
}

/** Result of {@link hybridSeal}. */
export interface HybridSealResult {
  /** `hybridDelegateId(pub, kemPub)`, the id in the AAD. */
  id: string;
  /** The 1257-byte ciphertext. */
  ct: Uint8Array;
  /** `hex(SHA-256(ct))`. */
  ctHash: string;
}

/**
 * Seals the 88-byte delegate plaintext to a (secp256k1, ML-KEM-768) key pair.
 *
 * @remarks
 * The building block of both the KRS wrap ({@link wrapToHybrid}) and the KRS
 * release response, which is addressed to the device's two ephemeral keys
 * from the ReleaseChallenge (drk-spec item 22). The AAD is the common AAD
 * with kind `delegate-hybrid` and the id over the recipient keys.
 *
 * @param params - Owner, drkId, DRK and the recipient keys.
 * @throws {WrapError} `INVALID_INPUT` on a malformed input, a `pub` that is
 *   not a curve point, an encapsulation key that fails the FIPS 203 check, or
 *   an `id` that is not over the recipient keys.
 */
export async function hybridSeal(
  params: HybridSealParams,
): Promise<HybridSealResult> {
  const ephemeralPrivateKey = secp256k1.utils.randomPrivateKey();
  const m = randomBytes(32);
  try {
    return await sealWithEphemeral(params, ephemeralPrivateKey, m);
  } finally {
    ephemeralPrivateKey.fill(0);
    m.fill(0);
  }
}

/**
 * The body of {@link hybridSeal}, given the fresh ephemeral key and `m` it
 * drew. Module-private: there is no exported path that takes caller-chosen
 * randomness. Does not zero its inputs; `hybridSeal` does.
 */
async function sealWithEphemeral(
  params: HybridSealParams,
  ephemeralPrivateKey: Uint8Array,
  m: Uint8Array,
): Promise<HybridSealResult> {
  const pub = assertPoint(params.pub, "pub");
  const kemPub = assertKemPub(params.kemPub);
  const id = hybridDelegateId(pub, kemPub);
  if (params.id !== undefined && params.id !== id) {
    throw invalid("id is not the delegate-hybrid id of the recipient keys");
  }
  const plaintext = delegatePlaintext(params.owner, params.drkId, params.drk);
  const aad = commonAad(params.owner, params.drkId, HYBRID_KIND, id);
  const ephemeralPub = publicKeyOf(ephemeralPrivateKey, "ephemeralPrivateKey");
  assertLength(m, 32, "encapsulationSeed");

  let kemCt: Uint8Array;
  let ss2: Uint8Array;
  try {
    const out = ml_kem768.encapsulate(kemPub, m);
    kemCt = out.cipherText;
    ss2 = out.sharedSecret;
  } catch (error) {
    throw invalid("kemPub is not a valid ML-KEM-768 encapsulation key", error);
  }
  const ss1 = hybridSharedSecret(ephemeralPrivateKey, pub);
  const kek = hybridKek(ss1, ss2, ephemeralPub, kemCt, pub, kemPub);
  ss1.fill(0);
  ss2.fill(0);
  let box: Uint8Array;
  try {
    box = await aesGcmSeal(kek, GCM_NONCE, plaintext, aad);
  } finally {
    kek.fill(0);
    plaintext.fill(0);
  }
  const ct = concatBytes(ephemeralPub, kemCt, box);
  return { id, ct, ctHash: ctHash(ct) };
}

/** Parameters of {@link hybridOpen}. */
export interface HybridOpenParams {
  /** Holder's 32-byte secp256k1 private key. */
  privateKey: Uint8Array;
  /** Holder's 2400-byte ML-KEM-768 decapsulation key (embeds `kemPub`). */
  kemSecretKey: Uint8Array;
  /** The 1257-byte ciphertext, bytes or lowercase hex without `0x`. */
  ct: Uint8Array | string;
  /** Owner and drkId: the AAD is built from them and the plaintext must name them. */
  expected: WrapBinding;
  /** When given, must equal the id over the holder's own two keys. */
  id?: string;
}

/**
 * Opens a hybrid ciphertext with the holder's two private keys.
 *
 * @remarks
 * Derives `pub` from `privateKey` and `kemPub` from `kemSecretKey`, computes
 * the id over them (checking `id` when given), parses `E` (must start with
 * `04` and be a valid point), decapsulates (never fails on a wrong
 * ciphertext), derives `kek`, opens the GCM box and checks prefix, owner,
 * drkId field and `drkId(drk)`. Used by the KRS on its wrap and by a device on a release response.
 * Does not check `ctHash`; {@link unwrapHybrid} does that against a record.
 *
 * @returns The 32-byte DRK.
 * @throws {WrapError} `INVALID_INPUT` on a malformed key or ciphertext, an
 *   invalid `E`, or an id mismatch; `DECRYPT_FAILED` when the GCM tag does not
 *   verify (wrong key, altered `E`, `kemCt` or box, or another owner/drkId);
 *   `BINDING_MISMATCH` when the plaintext names another owner or key, or
 *   carries a DRK whose drkId is not the expected one.
 */
export async function hybridOpen(
  params: HybridOpenParams,
): Promise<Uint8Array> {
  const pub = publicKeyOf(params.privateKey, "privateKey");
  const sk = assertLength(
    params.kemSecretKey,
    ML_KEM_768_SECRET_KEY_LENGTH,
    "kemSecretKey",
  );
  const kemPub = sk.subarray(
    SK_EK_OFFSET,
    SK_EK_OFFSET + ML_KEM_768_PUBLIC_KEY_LENGTH,
  );
  const id = hybridDelegateId(pub, kemPub);
  if (params.id !== undefined && params.id !== id) {
    throw invalid("id is not the delegate-hybrid id of the holder's keys");
  }
  const ct =
    typeof params.ct === "string"
      ? hexToBytesNoPrefix(params.ct, "ct", HYBRID_CT_LENGTH)
      : assertLength(params.ct, HYBRID_CT_LENGTH, "ct");
  const ephemeralPub = assertPoint(ct.subarray(0, PUB_LENGTH), "ephemeralPub");
  const kemCt = ct.subarray(
    PUB_LENGTH,
    PUB_LENGTH + ML_KEM_768_CIPHERTEXT_LENGTH,
  );
  const box = ct.subarray(PUB_LENGTH + ML_KEM_768_CIPHERTEXT_LENGTH);

  let ss2: Uint8Array;
  try {
    ss2 = ml_kem768.decapsulate(kemCt, sk);
  } catch (error) {
    throw invalid("kemSecretKey is not a valid ML-KEM-768 key", error);
  }
  const ss1 = hybridSharedSecret(params.privateKey, ephemeralPub);
  const kek = hybridKek(ss1, ss2, ephemeralPub, kemCt, pub, kemPub);
  ss1.fill(0);
  ss2.fill(0);
  const aad = commonAad(
    params.expected.owner,
    params.expected.drkId,
    HYBRID_KIND,
    id,
  );
  let plaintext: Uint8Array;
  try {
    plaintext = await aesGcmOpen(kek, GCM_NONCE, box, aad);
  } finally {
    kek.fill(0);
  }
  return parseDelegatePlaintext(plaintext, params.expected);
}

/** Parameters of {@link wrapToHybrid}. */
export interface WrapToHybridParams extends WrapBinding {
  /** 32-byte data root key. */
  drk: Uint8Array;
  /** Holder secp256k1 key, compressed (needs a provider) or uncompressed. */
  pub: Uint8Array;
  /** Holder ML-KEM-768 encapsulation key, 1184 bytes. */
  kemPub: Uint8Array;
  /** Free text for display. */
  label: string;
}

/** Result of {@link wrapToHybrid}. */
export interface HybridWrapResult {
  /** Record form with `ctHash`, as it goes into `key_state.wraps[]`. */
  wrap: DelegateHybridWrap;
  /** The 1257-byte ciphertext as lowercase hex (`delegateCiphertexts` value). */
  ct: string;
}

/**
 * Wraps the DRK to the KRS (role `krs`, drk-spec item 19).
 *
 * @param provider - Optional ECIES provider, needed only to decompress a
 *   compressed `pub`.
 * @param params - Owner, drkId, DRK, the two holder keys and label.
 * @throws {WrapError} `INVALID_INPUT` as {@link hybridSeal}.
 */
export async function wrapToHybrid(
  provider: ECIESProvider | undefined,
  params: WrapToHybridParams,
): Promise<HybridWrapResult> {
  const pub65 = toUncompressed(params.pub, provider);
  const sealed = await hybridSeal({
    owner: params.owner,
    drkId: params.drkId,
    drk: params.drk,
    pub: pub65,
    kemPub: params.kemPub,
  });
  return {
    wrap: {
      kind: HYBRID_KIND,
      id: sealed.id,
      role: DELEGATE_HYBRID_ROLE,
      label: params.label,
      pub: bytesToHexNoPrefix(pub65),
      kemPub: bytesToHexNoPrefix(params.kemPub),
      ctHash: sealed.ctHash,
    },
    ct: bytesToHexNoPrefix(sealed.ct),
  };
}

/**
 * Opens a delegate-hybrid wrap with the holder's two private keys, after
 * checking it against the signed record (the KRS side of drk-spec item 19).
 *
 * @remarks
 * Order: `wrap.kind`; `wrap.id`, `wrap.pub` and `wrap.kemPub` against the
 * holder's own keys; `SHA-256(ct)` against `wrap.ctHash`; then
 * {@link hybridOpen}. The record checks fail with `INVALID_INPUT` before any
 * decryption, as in `unwrapDelegate`.
 *
 * @param privateKey - Holder's 32-byte secp256k1 private key.
 * @param kemSecretKey - Holder's 2400-byte ML-KEM-768 decapsulation key.
 * @param wrap - The delegate-hybrid wrap, record form.
 * @param ct - The 1257-byte ciphertext, lowercase hex without `0x`.
 * @param expected - Owner and drkId of the record.
 * @returns The 32-byte DRK.
 * @throws {WrapError} `INVALID_INPUT`, `DECRYPT_FAILED` or `BINDING_MISMATCH`
 *   as described.
 */
export async function unwrapHybrid(
  privateKey: Uint8Array,
  kemSecretKey: Uint8Array,
  wrap: DelegateHybridWrap,
  ct: string,
  expected: WrapBinding,
): Promise<Uint8Array> {
  if (wrap.kind !== HYBRID_KIND) {
    throw invalid("expected a delegate-hybrid wrap");
  }
  const pub = publicKeyOf(privateKey, "privateKey");
  const sk = assertLength(
    kemSecretKey,
    ML_KEM_768_SECRET_KEY_LENGTH,
    "kemSecretKey",
  );
  const kemPub = sk.subarray(
    SK_EK_OFFSET,
    SK_EK_OFFSET + ML_KEM_768_PUBLIC_KEY_LENGTH,
  );
  if (
    !bytesEqual(hexToBytesNoPrefix(wrap.pub, "pub", PUB_LENGTH), pub) ||
    !bytesEqual(
      hexToBytesNoPrefix(wrap.kemPub, "kemPub", ML_KEM_768_PUBLIC_KEY_LENGTH),
      kemPub,
    ) ||
    hybridDelegateId(pub, kemPub) !== wrap.id
  ) {
    throw invalid("delegate-hybrid wrap is not addressed to these keys");
  }
  const ctBytes = hexToBytesNoPrefix(ct, "ct", HYBRID_CT_LENGTH);
  if (ctHash(ctBytes) !== wrap.ctHash) {
    throw invalid(
      "delegate-hybrid ciphertext does not match the record's ctHash",
    );
  }
  return hybridOpen({
    privateKey,
    kemSecretKey: sk,
    ct: ctBytes,
    expected,
    id: wrap.id,
  });
}

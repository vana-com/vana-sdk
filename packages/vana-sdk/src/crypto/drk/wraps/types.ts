/**
 * Wrap records of a DRK `key_state` (DRK Minimum spec, section 4.4).
 *
 * @remarks
 * A wrap is one JSON object inside `key_state.wraps[]`. Every kind carries
 * `kind` and `id`. The symmetric kinds carry `ct` in the record; `delegate`
 * and `delegate-hybrid` carry only `ctHash = hex(SHA-256(ct))`, and their
 * `ct` travels beside the record (drk-spec items 11, 19, 21). Hex fields
 * are lowercase without a `0x` prefix (spec 4.1); the owner address, which is
 * not stored in a wrap, is the only `0x` value in this module.
 *
 * @category Cryptography
 */

import { z } from "zod";
import { VanaError } from "../../../errors";

/** Lowercase hex of exactly `bytes` bytes. */
function hexBytes(bytes: number): z.ZodString {
  return z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`));
}

/** AES-256-GCM output for a `plaintextBytes` plaintext: ciphertext || 16-byte tag. */
function gcmHex(plaintextBytes: number): z.ZodString {
  return hexBytes(plaintextBytes + 16);
}

/**
 * Roles a plain `delegate` holder can take (spec 4.4). The KRS is not one:
 * role `krs` exists only on a `delegate-hybrid` wrap (drk-spec item 19).
 */
export const DELEGATE_ROLES = ["server", "enclave"] as const;

/** Role of a plain delegate holder. */
export type DelegateRole = (typeof DELEGATE_ROLES)[number];

/** The only role of a `delegate-hybrid` holder (drk-spec item 19). */
export const DELEGATE_HYBRID_ROLE = "krs" as const;

/** Uncompressed secp256k1 public key, 65 bytes starting with `04`. */
const uncompressedPubHex = z.string().regex(/^04[0-9a-f]{128}$/);

/**
 * `delegate` wrap, record form: the DRK ECIES-encrypted to a secp256k1
 * public key (drk-spec item 11).
 *
 * The ciphertext itself (eccrypto wire `iv(16) || ephemPub(65) || ct(96) ||
 * mac(32)`, 209 bytes) is not in the record; `ctHash` is
 * `hex(SHA-256(ct bytes))` and the holder receives `ct` directly.
 */
export const DelegateWrapSchema = z
  .object({
    kind: z.literal("delegate"),
    /** `hex(keccak256("vana.drk.delegate.v1" || pubkey65))`. */
    id: hexBytes(32),
    role: z.enum(DELEGATE_ROLES),
    /** Free text chosen by the user, for display. */
    label: z.string(),
    /** Uncompressed secp256k1 public key, 65 bytes starting with `04`. */
    pub: uncompressedPubHex,
    /** `hex(SHA-256(ct))` of the 209-byte ECIES ciphertext. */
    ctHash: hexBytes(32),
  })
  .strict();

/**
 * `delegate-hybrid` wrap, record form: the DRK wrapped to a secp256k1 key
 * and an ML-KEM-768 key together (drk-spec item 19). Only the KRS holds one.
 *
 * The 1257-byte ciphertext `E65 || kemCt1088 || gcm(88 + 16)` is not in the
 * record; `ctHash` is `hex(SHA-256(ct bytes))`.
 */
export const DelegateHybridWrapSchema = z
  .object({
    kind: z.literal("delegate-hybrid"),
    /** `hex(keccak256("vana.drk.delegate-hybrid.v1" || pub65 || kemPub1184))`. */
    id: hexBytes(32),
    role: z.literal(DELEGATE_HYBRID_ROLE),
    /** Free text, for display. */
    label: z.string(),
    /** Uncompressed secp256k1 public key, 65 bytes starting with `04`. */
    pub: uncompressedPubHex,
    /** ML-KEM-768 encapsulation key, 1184 bytes. */
    kemPub: hexBytes(1184),
    /** `hex(SHA-256(ct))` of the 1257-byte hybrid ciphertext. */
    ctHash: hexBytes(32),
  })
  .strict();

/** `factor:code` wrap: the DRK under an Argon2id key derived from the recovery code. */
export const CodeWrapSchema = z
  .object({
    kind: z.literal("factor:code"),
    id: z.literal("code"),
    /** 12-byte AES-GCM nonce. */
    nonce: hexBytes(12),
    /** AES-256-GCM over the 32-byte DRK, tag appended. */
    ct: gcmHex(32),
  })
  .strict();

/** `legacy-v1` wrap: the one v1 master signature under a key derived from the DRK. */
export const LegacyV1WrapSchema = z
  .object({
    kind: z.literal("legacy-v1"),
    id: z.literal("legacy-v1"),
    /** 12-byte AES-GCM nonce. */
    nonce: hexBytes(12),
    /** AES-256-GCM over the 65 signature bytes, tag appended. */
    ct: gcmHex(65),
  })
  .strict();

/** Any wrap of `key_state.wraps[]`, discriminated on `kind`. */
export const WrapSchema = z.discriminatedUnion("kind", [
  DelegateWrapSchema,
  DelegateHybridWrapSchema,
  CodeWrapSchema,
  LegacyV1WrapSchema,
]);

/** A delegate wrap, record form (spec 4.4). */
export type DelegateWrap = z.infer<typeof DelegateWrapSchema>;
/** A delegate-hybrid wrap, record form (spec 4.4, drk-spec item 19). */
export type DelegateHybridWrap = z.infer<typeof DelegateHybridWrapSchema>;
/** Either wrap kind whose ciphertext travels outside the record. */
export type DelegateKindWrap = DelegateWrap | DelegateHybridWrap;
/** A recovery-code wrap (spec 4.4). */
export type CodeWrap = z.infer<typeof CodeWrapSchema>;
/** A legacy-v1 capsule wrap (spec 4.4). */
export type LegacyV1Wrap = z.infer<typeof LegacyV1WrapSchema>;
/** Union of every wrap kind. */
export type Wrap = z.infer<typeof WrapSchema>;

/** The owner and key a wrap is expected to be bound to. */
export interface WrapBinding {
  /** Owner wallet address, `0x` hex; lowercased before use. */
  owner: string;
  /** 32 lowercase hex characters (spec 4.2). */
  drkId: string;
}

/** Failure codes of wrap operations. */
export type WrapErrorCode =
  /** A parameter has the wrong shape or length. */
  | "INVALID_INPUT"
  /** A recovery code string could not be decoded. */
  | "INVALID_CODE"
  /** Authentication failed: wrong key, wrong AAD binding or tampered bytes. */
  | "DECRYPT_FAILED"
  /** The decrypted plaintext names another owner or key. */
  | "BINDING_MISMATCH";

/**
 * Error thrown by the wrap functions.
 *
 * @category Errors
 */
export class WrapError extends VanaError {
  constructor(
    message: string,
    public override readonly code: WrapErrorCode,
    public override readonly cause?: Error,
  ) {
    super(message, code);
    this.name = "WrapError";
  }
}

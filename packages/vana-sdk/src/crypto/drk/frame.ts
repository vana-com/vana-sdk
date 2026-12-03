/**
 * The 24-byte in-band frame that names the key of a DRK-encrypted object.
 *
 * @remarks
 * Spec 4.3. Every object written under a DRK is prefixed with
 *
 * ```text
 * 56 44 4b 01 | flags(1) | drkId(16) | 00 00 00
 * ```
 *
 * and the inner ciphertext follows unchanged. Flags bit 0 says what the inner
 * bytes are: 0 = OpenPGP password message, 1 = STREAM part (the age-style
 * payload used by stream-sync). The first byte has its top bit clear, so a
 * frame can never be mistaken for an OpenPGP packet tag; the second byte
 * differs from the stream-sync STREAM magic `56 53 41 01`.
 *
 * **The frame is routing only, not a security control.** It is not
 * authenticated: a wrong or stripped frame makes the reader pick the wrong key
 * and the inner decryption (OpenPGP MDC or Poly1305) fails. It never yields a
 * wrong plaintext, and there is no trial decryption anywhere.
 *
 * Object metadata cannot carry this marker (storage adapters move bytes only
 * and vana-storage never returns custom metadata on GET/HEAD), which is why it
 * is in band. The 24 bytes count toward every stored size, the publication
 * metadata hash and the replica length predictor.
 *
 * @category Cryptography
 */

import { bytesToHex } from "@noble/hashes/utils";
import { drkIdBytes, DRK_ID_LENGTH } from "./drk";
import { InvalidFrameError, UnknownPayloadError } from "./errors";

/** Magic bytes that open a DRK frame: `56 44 4b 01` ("VDK", version 1). */
export const FRAME_MAGIC: Uint8Array = Uint8Array.from([
  0x56, 0x44, 0x4b, 0x01,
]);

/** Total length of the frame in bytes: magic(4) + flags(1) + drkId(16) + reserved(3). */
export const FRAME_LENGTH = 24;

/** Flags bit 0: set when the inner bytes are a STREAM part, clear for OpenPGP. */
export const FRAME_FLAG_STREAM = 0x01;

/**
 * Magic bytes of an unframed stream-sync STREAM part (`56 53 41 01`, "VSA" v1).
 * Only used to sniff legacy objects; the STREAM cipher lives in the personal
 * server's stream-sync package.
 */
export const LEGACY_STREAM_MAGIC: Uint8Array = Uint8Array.from([
  0x56, 0x53, 0x41, 0x01,
]);

const FLAGS_OFFSET = 4;
const DRK_ID_OFFSET = 5;
const RESERVED_OFFSET = DRK_ID_OFFSET + DRK_ID_LENGTH;
const KNOWN_FLAGS = FRAME_FLAG_STREAM;

/** What the bytes after the frame are. */
export type FramePayloadKind = "openpgp" | "stream";

/** Header fields of a DRK frame. */
export interface FrameHeader {
  /** Whether the inner bytes are an OpenPGP password message or a STREAM part. */
  payloadKind: FramePayloadKind;
  /** The drkId of the key the inner bytes were encrypted under (32 lowercase hex). */
  drkId: string;
}

/**
 * Result of {@link parseObject}: a framed DRK object, or a legacy (unframed)
 * object of a known kind.
 */
export type ParsedObject =
  | {
      kind: "framed";
      payloadKind: FramePayloadKind;
      drkId: string;
      /** The inner ciphertext (a view onto the input, after the 24-byte frame). */
      inner: Uint8Array;
    }
  | {
      /** An OpenPGP packet (tag byte with its top bit set), written under the v1 signature. */
      kind: "legacy-openpgp";
      inner: Uint8Array;
    }
  | {
      /** An unframed STREAM part, written under the stream-sync signature root. */
      kind: "legacy-stream";
      inner: Uint8Array;
    };

/**
 * Encodes the 24-byte frame header.
 *
 * @param header - Payload kind and drkId.
 * @returns Exactly 24 bytes.
 * @throws InvalidDrkError if the drkId is malformed.
 */
export function encodeFrameHeader(header: FrameHeader): Uint8Array {
  const id = drkIdBytes(header.drkId);
  const frame = new Uint8Array(FRAME_LENGTH);
  frame.set(FRAME_MAGIC, 0);
  frame[FLAGS_OFFSET] = header.payloadKind === "stream" ? FRAME_FLAG_STREAM : 0;
  frame.set(id, DRK_ID_OFFSET);
  // Bytes 21..23 are reserved and stay zero.
  return frame;
}

/**
 * Prefixes `inner` with the 24-byte frame for `header`.
 *
 * @param header - Payload kind and drkId.
 * @param inner - The ciphertext produced by the OpenPGP or STREAM path, unchanged.
 * @returns `frame || inner`.
 */
export function encodeFrame(
  header: FrameHeader,
  inner: Uint8Array,
): Uint8Array {
  const frame = encodeFrameHeader(header);
  const out = new Uint8Array(FRAME_LENGTH + inner.length);
  out.set(frame, 0);
  out.set(inner, FRAME_LENGTH);
  return out;
}

function startsWith(bytes: Uint8Array, magic: Uint8Array): boolean {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

/**
 * Looks at the first bytes of a stored object and says which key path applies.
 *
 * @remarks
 * - DRK frame magic: parses the frame and returns `kind: "framed"` with the
 *   drkId that names the key. Rejects a frame shorter than 24 bytes, unknown
 *   flag bits, or nonzero reserved bytes with {@link InvalidFrameError}.
 * - First byte with its top bit set: an OpenPGP packet tag, so a legacy
 *   object encrypted under the v1 signature (`kind: "legacy-openpgp"`).
 * - `56 53 41 01`: an unframed STREAM part under the stream-sync signature
 *   root (`kind: "legacy-stream"`).
 * - Anything else: {@link UnknownPayloadError}. Nothing is trial-decrypted.
 *
 * This is routing only; see the module remarks on authentication.
 *
 * @param bytes - The stored object.
 * @returns The parsed kind and the inner ciphertext.
 */
export function parseObject(bytes: Uint8Array): ParsedObject {
  if (startsWith(bytes, FRAME_MAGIC)) {
    if (bytes.length < FRAME_LENGTH) {
      throw new InvalidFrameError(
        `DRK frame truncated: need ${FRAME_LENGTH} bytes, got ${bytes.length}`,
        "truncated",
      );
    }
    const flags = bytes[FLAGS_OFFSET];
    if ((flags & ~KNOWN_FLAGS) !== 0) {
      throw new InvalidFrameError(
        `DRK frame has unknown flag bits: 0x${flags.toString(16).padStart(2, "0")}`,
        "unknown-flags",
      );
    }
    for (let i = RESERVED_OFFSET; i < FRAME_LENGTH; i++) {
      if (bytes[i] !== 0) {
        throw new InvalidFrameError(
          "DRK frame has nonzero reserved bytes",
          "reserved-nonzero",
        );
      }
    }
    return {
      kind: "framed",
      payloadKind: (flags & FRAME_FLAG_STREAM) !== 0 ? "stream" : "openpgp",
      drkId: bytesToHex(bytes.subarray(DRK_ID_OFFSET, RESERVED_OFFSET)),
      inner: bytes.subarray(FRAME_LENGTH),
    };
  }
  if (bytes.length > 0 && (bytes[0] & 0x80) !== 0) {
    return { kind: "legacy-openpgp", inner: bytes };
  }
  if (startsWith(bytes, LEGACY_STREAM_MAGIC)) {
    return { kind: "legacy-stream", inner: bytes };
  }
  throw new UnknownPayloadError();
}

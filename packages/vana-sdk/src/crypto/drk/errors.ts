/**
 * Typed errors for the data root key (DRK) primitives.
 *
 * @remarks
 * Every error extends {@link VanaError} with a stable `code` so readers can
 * branch without matching message text. `KeyUnavailableError` and
 * `LegacyKeyUnavailableError` are the two *retryable* outcomes of the DRK
 * Minimum spec (section 5: a reader that lacks the key for an object retries
 * once it holds the key; it never quarantines the data point). The others are
 * malformed input and are not retryable.
 *
 * @category Cryptography
 */

import { VanaError } from "../../errors";

/** Thrown when a DRK, drkId or other DRK input has the wrong shape or length. */
export class InvalidDrkError extends VanaError {
  constructor(message: string) {
    super(message, "INVALID_DRK");
  }
}

/**
 * Thrown when bytes start with the DRK frame magic but the frame is malformed:
 * shorter than 24 bytes, unknown flag bits, or nonzero reserved bytes.
 */
export class InvalidFrameError extends VanaError {
  constructor(
    message: string,
    public readonly reason: "truncated" | "unknown-flags" | "reserved-nonzero",
  ) {
    super(message, "INVALID_FRAME");
  }
}

/**
 * Thrown when bytes are neither a DRK frame, an OpenPGP packet, nor a STREAM
 * part. There is no trial decryption: an unrecognised prefix is an error.
 */
export class UnknownPayloadError extends VanaError {
  constructor(
    message = "Unknown payload: not a DRK frame, OpenPGP packet or STREAM part",
  ) {
    super(message, "UNKNOWN_PAYLOAD");
  }
}

/**
 * Thrown when an object names a drkId the keyring does not hold.
 *
 * @remarks
 * Retryable (spec section 5): a device starts unlock, a server waits for its
 * stanza, and the object is read again. `drkId` is the key the reader needs.
 */
export class KeyUnavailableError extends VanaError {
  public readonly retryable = true;

  constructor(
    public readonly drkId: string,
    message = `DRK ${drkId} is not in the keyring`,
  ) {
    super(message, "KEY_UNAVAILABLE");
  }
}

/**
 * Thrown when a legacy (unframed) object is met and the keyring holds no v1
 * master signature.
 *
 * @remarks
 * Retryable (spec section 5, capsule capture rule): the surface captures the
 * signature once and republishes the key_state with a capsule; the object is
 * never quarantined.
 */
export class LegacyKeyUnavailableError extends VanaError {
  public readonly retryable = true;

  constructor(
    message = "Legacy object but the keyring holds no v1 master signature",
  ) {
    super(message, "LEGACY_KEY_UNAVAILABLE");
  }
}

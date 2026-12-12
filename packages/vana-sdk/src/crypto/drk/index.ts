/**
 * Data root key (DRK) primitives: key, identifier, scope keys and the in-band
 * blob frame. See `README.md` in this directory and the DRK Minimum spec,
 * sections 4.2 and 4.3.
 *
 * @category Cryptography
 */

export {
  DRK_ID_LENGTH,
  DRK_ID_PREFIX,
  DRK_LENGTH,
  assertDrk,
  assertDrkId,
  drkId,
  drkIdBytes,
  generateDrk,
  isDrkId,
  scopeKeyFromDrk,
} from "./drk";

export {
  FRAME_FLAG_STREAM,
  FRAME_LENGTH,
  FRAME_MAGIC,
  LEGACY_STREAM_MAGIC,
  encodeFrame,
  encodeFrameHeader,
  parseObject,
} from "./frame";
export type { FrameHeader, FramePayloadKind, ParsedObject } from "./frame";

export {
  InvalidDrkError,
  InvalidFrameError,
  KeyUnavailableError,
  LegacyKeyUnavailableError,
  UnknownPayloadError,
} from "./errors";

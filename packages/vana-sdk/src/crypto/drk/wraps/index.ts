/**
 * DRK wraps (spec 4.4): delegate, delegate-hybrid, factor:code and legacy-v1.
 *
 * @category Cryptography
 */

export { commonAad, WRAP_AAD_DOMAIN } from "./aad";
export { ctHash } from "./ct-hash";
export {
  DELEGATE_CT_LENGTH,
  DELEGATE_ID_DOMAIN,
  DELEGATE_PLAINTEXT_LENGTH,
  DELEGATE_PLAINTEXT_PREFIX,
  delegateId,
  delegatePlaintext,
  parseDelegatePlaintext,
  unwrapDelegate,
  wrapToDelegate,
  type DelegateWrapResult,
  type WrapToDelegateParams,
} from "./delegate";
export {
  HYBRID_CT_LENGTH,
  HYBRID_ID_DOMAIN,
  HYBRID_KDF_INFO_PREFIX,
  HYBRID_KDF_SALT,
  HYBRID_KIND,
  ML_KEM_768_CIPHERTEXT_LENGTH,
  ML_KEM_768_PUBLIC_KEY_LENGTH,
  ML_KEM_768_SECRET_KEY_LENGTH,
  hybridDelegateId,
  hybridKdfInfo,
  hybridKek,
  hybridOpen,
  hybridSeal,
  hybridSharedSecret,
  unwrapHybrid,
  wrapToHybrid,
  type HybridOpenParams,
  type HybridSealParams,
  type HybridSealResult,
  type HybridWrapResult,
  type WrapToHybridParams,
} from "./hybrid";
export {
  CODE_ARGON2_PARAMS,
  CODE_SALT_DOMAIN,
  CROCKFORD_ALPHABET,
  codeKek,
  codeSalt,
  encodeCode,
  generateCode,
  normalizeCode,
  unwrapCode,
  wrapToCode,
  type WrapToCodeParams,
} from "./code";
export {
  CAPSULE_KEY_INFO,
  capsuleKey,
  unwrapCapsule,
  wrapCapsule,
  type WrapCapsuleParams,
} from "./capsule";
export {
  CodeWrapSchema,
  DELEGATE_HYBRID_ROLE,
  DELEGATE_ROLES,
  DelegateHybridWrapSchema,
  DelegateWrapSchema,
  LegacyV1WrapSchema,
  WrapError,
  WrapSchema,
  type CodeWrap,
  type DelegateHybridWrap,
  type DelegateKindWrap,
  type DelegateRole,
  type DelegateWrap,
  type LegacyV1Wrap,
  type Wrap,
  type WrapBinding,
  type WrapErrorCode,
} from "./types";

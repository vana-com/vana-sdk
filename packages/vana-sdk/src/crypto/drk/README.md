# Data root key (DRK) primitives

Core of the DRK Minimum scheme, which replaces the wallet signature as the root
of data encryption. Spec: "DRK Minimum: signature-free data encryption and
migration" (Google Doc linked from the plan); section numbers below refer to it.

- `drk.ts`: `generateDrk` (32 CSPRNG bytes), `drkId` (spec 4.2), `drkIdBytes`,
  `scopeKeyFromDrk` (spec 4.3; the existing `deriveScopeKey` with a 32-byte ikm).
- `frame.ts`: the 24-byte in-band frame `56 44 4b 01 | flags | drkId16 | 00 00 00`
  that names the key of a DRK-written object, and `parseObject`, which sniffs a
  frame, an OpenPGP packet tag or the unframed STREAM magic (spec 4.3, 7.1).
  The frame is routing only, not authenticated; there is no trial decryption.
- `errors.ts`: typed errors; `KeyUnavailableError` and `LegacyKeyUnavailableError`
  are retryable (spec 5, never quarantined).
- `../keys/keyring.ts`: the `Keyring` of spec 4.9 and the selection rule
  (`scopeKey`, `openObject`). Decryption stays in the OpenPGP and STREAM paths.
  For a legacy (unframed) STREAM part `openObject` returns no key: that root is
  the normalized signature (spec 7.1), computed only by the personal server.
- `fixtures/drk-v1.core.json`: conformance vectors (spec 4.10) computed from the
  shared fixed inputs; `drk.vector.test.ts` asserts every value. Other runtimes
  copy the file verbatim. Bump `version` when an existing vector changes.

- `wraps/`: the four wrap kinds of spec 4.4 (`delegate.ts`, `hybrid.ts`,
  `code.ts`, `capsule.ts`), their strict record schemas (`types.ts`), the
  common AAD and `ctHash`. Every unwrap checks `drkId(drk)` against the
  expected drkId (`BINDING_MISMATCH`); `fixtures/drk-v1.wraps.json` holds
  their vectors.

The key_state record and PUT validator, the KRS release and `DrkDelivery`
(spec 4.5 to 4.9) are in `src/protocol/` (`key-state.ts`, `key-release.ts`,
`drk-delivery.ts`, `canonical-json.ts`), with `fixtures/drk-v1.protocol.json`.

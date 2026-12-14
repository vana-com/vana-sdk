# DRK v1 reference vectors: spec choices and ambiguities

Independent Python implementation (`ref.py`) from `stage1/spec.md` sections 4.1-4.10 and
`stage1/vector-inputs.json` only. No SDK TypeScript was read other than `crypto/keys/derive.ts`
and `crypto/ecies/{constants,base}.ts`, which the spec calls "existing" (HKDF and ECIES wire).
Output: `ref-vectors.json`.

Each entry below is a place where the spec text admitted more than one reading. The reading
taken is stated; items marked **FLAG** are the ones the spec should pin down explicitly.

## General encoding

1. **Hex case and prefix.** All hex is lowercase without `0x`, except Ethereum addresses and
   ECDSA signatures (lowercase with `0x`), per 4.1. Applied to: drkId, scopeKey, nonces, `ct`,
   `pub`, delegate `id`, keyStateHash, digests. **FLAG**: 4.9 says DrkDelivery `drk` is
   "0x-prefixed hex", so JSON transport fields and `key_state` wrap fields follow different
   conventions; 4.4/4.5 never state whether wrap `nonce`/`ct`/`pub`/`id` carry `0x`. Taken: no `0x`.
2. **Address case.** `owner` is lowercased with `0x` everywhere it appears as a string (AAD,
   code-salt preimage, `key_state.owner`, EIP-712 message). `verifyingContract` is used as given
   in the inputs (checksummed); ABI encoding is case-insensitive so it does not affect the digest.
3. **Half-open slices.** `[0..16]` read as the first 16 bytes (Python `[:16]`).
4. **Strings are UTF-8, no NUL terminators, no length prefixes** anywhere a string is
   concatenated with bytes (drkId preimage, delegate plaintext prefix, AAD, salt preimage).

## 4.2 drkId

5. `SHA-256("vana-drk-id/v1" || drk)` with **no separator** between the 14-byte ASCII prefix and
   the 32 DRK bytes (the spec's other preimages use `|`; this one does not). Followed literally.

## 4.3 Scope key and frame

6. HKDF-SHA256 per RFC 5869: `salt = "vana"` (4 bytes, used as the HKDF salt as-is; the HMAC
   pads it internally), `info = "scope:" + scope`, 32 bytes. Same as noble's
   `hkdf(sha256, ikm, salt, info, 32)` in derive.ts, with a 32-byte IKM. Observation, not a
   choice: nothing but IKM length separates DRK scope keys from legacy 65-byte-signature scope
   keys; the frame does the routing.
7. **Frame flags byte**: bit 0 = 0 for OpenPGP, 1 for STREAM; **all other bits zero**. The spec
   does not say what the other seven bits hold or whether readers must reject non-zero ones.
8. Frame trailing bytes: three `0x00`. drkId inside the frame is the **16 raw bytes**, not hex.
9. The framed object is `frame || inner` with the inner ciphertext byte-for-byte unchanged, no
   length field. `frameInnerSample` starts with `0xc3` (OpenPGP new-format SKESK tag, top bit set)
   so it also demonstrates the "never mistaken for a packet" property.

## 4.4 Common AAD

10. AAD = `"vana-drk-wrap/v1|" + owner + "|" + drkId + "|" + kind + "|" + id`, UTF-8 bytes,
    no trailing separator, owner lowercase `0x`, drkId lowercase hex without `0x`.
    For `legacy-v1` the kind and id are both the string `legacy-v1`.

## 4.4 factor:code

11. **Crockford base32 alphabet**: `0123456789ABCDEFGHJKMNPQRSTVWXYZ` (no I, L, O, U), displayed
    uppercase, **no check symbol**.
12. **Bit packing / padding (FLAG)**: 128 bits are consumed MSB-first in 5-bit groups (RFC 4648
    style); 128 is not a multiple of 5, so the last symbol carries 3 data bits plus **2 zero
    padding bits at the low end** (26 symbols, no `=`). Decoding drops those 2 bits. The spec
    says "26 characters" but not the bit order or where the padding goes; an implementation that
    packs LSB-first or left-pads produces a different string for the same bytes.
13. **Grouping (FLAG)**: "groups of four" cannot tile 26 characters. Taken: six groups of four
    from the left plus a trailing group of two, `-` separated: `1WF2-TF2B-B9MQ-H1WP-MPTC-7MQ1-Y0`.
    Alternatives the spec would also permit: short group first, or groups of 5/6/13. The display
    form never enters any hash, so this only affects UX and the decoder's stripping rule, but the
    spec should state it (or pick 15 or 20 code bytes so groups tile evenly).
14. Argon2id password = the **16 decoded bytes** (spec is explicit). Salt =
    `SHA-256("vana-drk-code/v1|" + owner + "|" + drkId)[:16]` with the same owner/drkId
    encodings as the AAD.
15. **Argon2 version (FLAG)**: 0x13 (argon2 v1.3). noble's `argon2id` defaults to 0x13 too, but
    the spec does not name the version; 0x10 gives a different KEK. Memory 32 MiB = 32768 KiB,
    t = 3, p = 1, out = 32, no secret, no associated data. Cross-checked between argon2-cffi
    (reference C) and OpenSSL via `cryptography`; both agree.
16. AES-256-GCM output stored as a single `ct` = ciphertext || 16-byte tag (4.1). 12-byte nonce,
    12-byte `nonce` field hex without `0x`.

## 4.4 legacy-v1 (capsule)

17. Signature = EIP-191 `personal_sign` of `"vana-master-key-v1"` (prefix
    `"\x19Ethereum Signed Message:\n18"`), RFC 6979 deterministic, low-s, serialised as
    `r(32) || s(32) || v(1)` with **v in {27, 28}** (the 65 bytes the SDK's `deriveMasterKey`
    takes). **FLAG**: the spec says "the one v1 signature" but does not say whether v is
    normalised to 27/28 (vs 0/1) or s to low-s before encapsulation. Wallets differ (that is why
    stream-sync normalises). Since the capsule bytes are also the legacy scope-key IKM, the spec
    should say "exactly the bytes that were used as the master key, un-normalised" or mandate a
    normalisation and state that it must match what the legacy scope keys were derived from.
18. Capsule key: `HKDF(drk, salt "vana", info "capsule:legacy-v1", 32)`. Plaintext = the raw
    65 signature bytes (not a hex string).

## 4.4 delegate

19. delegateId preimage prefix is `vana.drk.delegate.v1` with **dots**, while the plaintext prefix
    is `vana-drk-delegate/v1` with dashes and a slash. Both followed literally. **FLAG**: easy to
    mistype; worth a note in the spec that the difference is intentional.
20. pubkey65 = `0x04 || X || Y`, uncompressed; delegateId = keccak256 of prefix || pubkey65,
    32 bytes, stored as lowercase hex without `0x` in the wrap `id`, and as `bytes32` in
    ReleaseChallenge.
21. Plaintext = `"vana-drk-delegate/v1"` (20 ASCII bytes) || owner20 (raw address bytes) ||
    drkId16 (raw) || drk32 = 88 bytes.
22. ECIES (confirmed from constants.ts/base.ts): ECDH shared secret = **x coordinate only**,
    32 bytes big-endian, no hashing of the point; KDF = SHA-512(x), encKey = [0:32],
    macKey = [32:64]; AES-256-CBC with **PKCS#7** (88 bytes -> 96 bytes, a full padding block);
    MAC = HMAC-SHA256(macKey, iv || ephemPub || ct); wire = iv || ephemPub(65, uncompressed) ||
    ct || mac = 209 bytes. The wrap `ct` is the hex of the whole wire. Decrypt with the KRS key
    (wrong recipient) fails the MAC, as expected.
23. Wrap `pub` = uncompressed 65-byte hex without `0x`; `label` set to `""` in the vector (free
    text, never hashed). `role` = `server`.

## 4.5 key_state

24. JCS per RFC 8785 (`jcs` package): keys sorted by UTF-16 code units (all ASCII here),
    integers serialised as plain integers, no whitespace, strings escaped per RFC 8785. The
    record's authoring field order is irrelevant. `v` and `rootVer` are JSON **numbers**;
    `createdAt` is the input string unchanged (JCS does not normalise date strings).
25. Wrap `nonce` and `ct` inside key_state are hex strings without `0x` (choice 1). The vector's
    `ct: "00"` placeholder is as instructed.
26. keyStateHash = SHA-256 over the UTF-8 bytes of the JCS string.
27. EIP-712 domain type = `EIP712Domain(string name,string version,uint256 chainId,address
verifyingContract)` in that order, **no `salt` field**. chainId 14800 as uint256.
28. `KeyState(address owner,uint64 rootVer,bytes32 keyStateHash)`: owner left-padded to 32
    bytes, rootVer as 32-byte big-endian, keyStateHash raw 32 bytes. Digest =
    keccak256(`0x19 0x01` || domainSeparator || hashStruct). Verified by hand against eth-account.
29. Signature serialisation: `r || s || v`, v in {27, 28}, `0x` hex (same as the EIP-191 one);
    RFC 6979 deterministic, low-s. The spec does not say whether the gateway accepts v in {0, 1};
    the vector uses 27/28.

## 4.7 ReleaseChallenge

30. `bytes16 nonce` is **left-aligned, right-padded** with zeros to 32 bytes in the struct
    encoding (standard EIP-712 for fixed `bytesN`); a reader who treats it as a left-padded
    uint128 gets a different digest.
31. `bytes ephemeralPub` is dynamic, so the encoded field is keccak256(ephemeralPub).
32. **ephemeralPub format (FLAG)**: taken as the 65-byte uncompressed key with `0x04`, by analogy
    with the delegate `pub` field; the spec never states compressed vs uncompressed vs 64-byte
    for this field, and ECIES to it (4.7) accepts either, so a wallet-side encoder and the KRS
    could disagree on the signed bytes.
33. `exp` is uint64 seconds; `rootVer` uint64 = 1; `delegateId` = the KRS delegateId (bytes32).

## Observations that are not choices but worth a line in the spec

- Separator conventions differ per preimage (`/v1` + nothing, `/v1|`, `.v1` + nothing). Fine if
  intentional; a one-line table in 4.10 would stop drift across Dart/Rust ports.
- `legacy-v1` wraps carry 65-byte plaintexts and `factor:code` wraps 32-byte ones, so `ct`
  length alone identifies the kind; harmless, noted for the "holder set is public" statement.
- 4.3 says the frame magic's second byte differs from the STREAM magic (`56 53 41 01`); it does
  (`44` vs `53`). The first byte `0x56` has its top bit clear as claimed.

# Stage 2: post-quantum amendment (2026-12-03)

Inputs: `stage2pq/spec.md` 4.1, 4.4-4.7; `specs/drk-spec.md` items 11, 15, 16, 19-23;
`stage2pq/vector-inputs.json` (asserted to be a superset of the Stage 1 inputs, every shared value
equal). No TypeScript read. New output keys `inputsStage2`, `s2_1_delegateServer`,
`s2_2_delegateHybridKrs`, `s2_3_releaseResponse`, `s2_4_keyStateV2`, `s2_5_releaseChallengeV2`;
the twelve Stage 1 keys are byte-identical (checked by diffing against the Stage 1 file).

ML-KEM-768: `kyber-py` 1.2.0 (pure Python). `_keygen_internal(d, z)` is FIPS 203 Algorithm 16
(K-PKE.KeyGen hashes `G(d || k)`, the final-standard domain separator; dk = dk_pke || ek ||
H(ek) || z); `_encaps_internal(ek, m)` is Algorithm 17 (`(K, r) = G(m || H(ek))`, no Kyber-r3
pre-hash of m), runs the type and modulus checks on ek, and returns `(K, c)`, the reverse of the
spec's `(kemCt, ss2)` order. Cross-checked against a second implementation, OpenSSL through
`cryptography` 51 (`MLKEM768PrivateKey.from_seed_bytes(d || z)`): same ek for both seeds, and
OpenSSL decapsulation of each kyber-py ciphertext returns the same ss2. A Kyber round-3
implementation would fail both checks.

## Choices the text did not settle

34. **kemPub in the id and info** is the raw 1184-byte FIPS 203 encapsulation key
    (ByteEncode12(t_hat) || rho), not hex, not a DER/SPKI encoding, not prefixed with a length.
    Item 19 says "kemPub1184", which settles the length but not that it is the FIPS raw
    encoding; noble's `publicKey` is that encoding, as is OpenSSL's Raw format.
35. **`E65` / `ephemPub65` / `pub65`** are the 04-prefixed uncompressed keys (item 19 says
    "must start with 04" for E on unwrap; taken to hold for the wrapper's E and both pub65s too).
36. **ss1** = the 32-byte big-endian x coordinate of e·pub, unhashed (same as Stage 1 ECIES).
    **IKM order is ss1 || ss2** (secp256k1 first, ML-KEM second), as written; X-Wing puts the
    ML-KEM secret first, so a reader "fixing" this to match X-Wing gets a different kek.
37. **HKDF salt** `"vana"` (4 ASCII bytes) and info = `"vana-drk-hybrid/v1"` (18 bytes) || E65 ||
    kemCt1088 || pub65 || kemPub1184 (2420 bytes total), no separators or lengths. The spec
    writes the X-Wing label differently (X-Wing uses a 6-byte label at the end of the SHA3 input);
    followed the Vana text, not X-Wing.
38. **GCM output** = 88-byte ciphertext || 16-byte tag; the spec's "88 bytes of AES-256-GCM output
    || 16-byte tag" read as ciphertext then tag, i.e. the normal appended-tag form (total 1257).
39. **Hybrid AAD** = common AAD with kind `delegate-hybrid` and id = the hybrid wrap id
    (unprefixed hex). For the KRS wrap that is `hex(keccak(... || krsPub65 || krsKemPub))`.
40. **Release AAD id**: per item 22 the id is computed over the device's ephemeralPub65 ||
    ephemeralKemPub1184 (not the KRS's id and not the challenge's delegateId); owner and drkId come
    from the signed record. Spec 4.7 agrees ("with id computed over those two keys").
41. **Release ephemeral secp256k1 key** (resolved): the KRS-side ephemeral key of the release
    response is key index 7 (`releaseSenderEphemeralKeyIndex`); the hybrid wrap ephemeral key,
    index 6 (`hybridEphemeralKeyIndex`), is used for the KRS wrap only. The fixture no longer
    reuses an ephemeral key across two wraps, matching 4.4; ref.py asserts the two keys (and the
    two E65 values) differ. The earlier reading, one key for both wraps, was raised as a question
    and withdrawn by the coordinator.
42. **Release encapsulation** uses `releaseEncapsSeed32` as FIPS 203 `m` against the device's
    ek from `deviceKemSeed64` (d || z split 32/32, item 20).
43. **ReleaseChallenge message hex**: `ephemeralKemPub` carries `0x` in the typed-data message (item
    16 "both 0x-hex"), and as `bytes` it is hashed with keccak256 over the raw 1184 bytes; field
    order is the type-string order, ephemeralKemPub last. `delegateId` is the **hybrid** KRS id
    (the KRS is a delegate-hybrid holder now), 0x-prefixed bytes32.
44. **Delegate server record**: fields exactly kind, id, role, label, pub, ctHash (item 11), label =
    `serverLabel` ("Test server"); `ct` is the Stage 1 ECIES wire unchanged (same ephemeral key and
    IV), `ctHash = SHA-256(wire bytes)`, not of the hex string.
45. **ctHash** is SHA-256 over the raw ct bytes (both kinds), lowercase hex without 0x.
46. **key_state v2** keeps `"v": 1` (the record version; "version 2" is the fixture file version of
    item 23, not the record's `v`, which 4.6 requires to be 1). wraps order is code then hybrid, as
    instructed; JCS sorts object keys but never array elements, so wrap order changes the hash.
    The spec does not say whether wraps[] order is significant or should be canonicalised (FLAG).
47. **PUT body**: emitted as `{keyState, signature, delegateCiphertexts}` with the map keyed by the
    hybrid id (unprefixed) to the 1257-byte ct as unprefixed hex (item 21). Not hashed by anyone.
48. **Encapsulation key check** is done by kyber-py inside encaps (type + modulus check). The holder
    point (pub65) is validated by parsing it as a curve point before ECDH; the ephemeral E is
    validated on unwrap.

## Observations / spec defects

- **Stale headline table in drk-spec.md**: "KRS delegateId `d038…`" is the plain-delegate id of the
  KRS secp256k1 key alone and "ReleaseChallenge EIP-712 digest `1ba18cc7…`" is the withdrawn
  single-key type; both still match the Stage 1 vectors but neither is a live value after items 16
  and 19. The KRS id is now the hybrid id and the challenge digest is the two-key one.
- Item 11 lists `role` as `server` or `enclave` and says the record holds ctHash, but the
  enclave never receives a ct to check (4.5); an enclave delegate wrap's ctHash commits to a ct
  that nobody verifies. Not a vector issue.
- The fixed zero GCM nonce is safe only because kek binds E and kemCt; each wrap in the fixtures
  now has its own ephemeral key and its own encapsulation seed (choice 41).
- Negative checks run: wrong AAD id and a flipped kemCt bit both fail at the GCM tag (ML-KEM
  implicit rejection returns a pseudo-random ss2, as the spec says).

# Key rule change (drk-spec item 24, 2026-12-03)

The Hardhat developer keys are withdrawn. Every secp256k1 private key is now a small integer as a
32-byte big-endian scalar, named by a `*KeyIndex` input: owner 1, server 2, KRS 3, ECIES ephemeral
4, release device ephemeral 5, hybrid wrap ephemeral 6, release sender ephemeral 7. ref.py derives
each scalar at load time (`key_from_index`) and never writes it: every former `*PrivateKey` output
field is replaced by the matching `*KeyIndex`, and derived public values (public keys, addresses,
ids, signatures) are kept. `ownerAddress` in both input copies (`inputs`, `inputsStage2`) is the
derived address of key 1, replacing the `<derived ...>` placeholder. DRK, code, nonces, IV and
ML-KEM seeds are unchanged, so every value that depends on a secp256k1 key (owner, AAD, salts,
code KEK, all ciphertexts, hashes, digests and signatures) changed; drkId, scope key, frames and
capsule key did not.

49. **legacyScopeKey** (new field in `6_legacyCapsule`): the existing deriveScopeKey applied to the
    capsule signature, HKDF-SHA256(ikm = the raw 65-byte r || s || v signature, v in {27, 28},
    un-normalised, salt "vana", info "scope:" + scope, 32). Read from 4.3 ("the existing
    deriveScopeKey with a 32-byte input instead of a 65-byte one") and items 5 and 6 (raw capsule
    bytes for OpenPGP objects). Not the stream-sync normalised key.
50. A raw scan of the output for the seven scalars' 64-hex forms finds matches only inside the
    EIP-712 `encodedFields` strings: the uint256 word of rootVer = 1, and a run of zero padding
    across the nonce word and the exp word that happens to end in 06. These are ABI words, not
    keys; the required field-name grep returns 0.

# ReleaseChallenge deviceKeysId (drk-spec item 16, revised 2026-12-14)

Read items 16, 22 and 24 only. `s2_5_releaseChallengeV2` now signs
`ReleaseChallenge(address owner,uint64 rootVer,bytes32 delegateId,bytes16 nonce,uint64 exp,bytes32 deviceKeysId)`
and adds `deviceKeysId` (unprefixed) beside `eip712`; the two-`bytes` type it replaces is gone
from the output, and `9_releaseChallenge` (the single-key type) is kept unchanged but carries
`_status: withdrawn`. Every other key of ref-vectors.json is unchanged (leaf-path diff against
the previous file). Housekeeping in the same pass: ref.py read its inputs from `../stage1/` and
`../stage2pq/`, which no longer exist, so it now reads the two sibling files
(`vector-inputs.stage1.json` for Stage 1, `vector-inputs.json` for Stage 2), and it writes a
trailing newline so its output is byte-identical to the committed file. With only those two
changes the previous ref-vectors.json was reproduced byte for byte before item 16 was applied.

## Choices the text did not settle

51. **deviceKeysId as bytes32**: the raw 32-byte keccak256 output is the field value and is placed
    in the struct encoding as the 32-byte word itself (bytes32 is not hashed again). Item 16 says
    "the same 32 bytes" and "`0x`-hex in the message", which this reading follows; it does not
    say "encoded as the bytes32 word, not re-hashed", which is the one slip a port could make
    when it migrates from the old `bytes` fields (which were keccak'd).
52. **Domain string** `vana.drk.delegate-hybrid.v1`: ASCII, 27 bytes, no NUL terminator, no length
    prefix and no separator before the key bytes, the same prefix as the item 19 wrap id (dots and
    hyphen, unlike the `vana-drk-hybrid/v1` HKDF label). Keys: ephemeralPub65 = `04 || X || Y`,
    ephemeralKemPub1184 = raw FIPS 203 encapsulation key, both raw bytes (not hex), in that order.
53. **Same value as the release response id**: yes, by item 16's text; ref.py recomputes
    deviceKeysId inline from the prefix and asserts it equals the item 22 `id` of
    `s2_3_releaseResponse`. In the message it is `0x` + lowercase hex; in the response AAD the same
    bytes are unprefixed lowercase hex. **FLAG**: the commitment reuses the wrap-id domain, so a
    device key pair's deviceKeysId is by construction a valid delegate-hybrid holder id. That is
    what makes it equal to the response id, but the spec does not say the reuse is intentional
    rather than a missing separate label (e.g. `vana.drk.device-keys.v1`).
54. **Message field order** is the type-string order, deviceKeysId last; `delegateId` remains the
    KRS hybrid id (choice 43). Hex case inside the message never reaches the digest.
55. **Release request body (FLAG, not emitted)**: item 16 says the body carries `ephemeralPub` and
    `ephemeralKemPub` (`0x`-hex) "beside the struct fields and the signature" and not
    `deviceKeysId`, but does not name the signature property, say whether the struct fields are
    flat or nested, or whether `exp`/`rootVer` are JSON numbers or strings (uint64 exceeds 2^53).
    No body vector is produced. Also unstated: whether the verifier must reject a compressed or
    non-`04` ephemeralPub before recomputing (taken: yes, uncompressed only, as item 16 says
    "65-byte uncompressed").
56. **Negative check run**: replacing ephemeralKemPub by the key from an all-zero seed changes
    deviceKeysId and so hashStruct (ref.py asserts it), the property item 16 relies on.

## Observations

- **Stale headline value in drk-spec.md**: the row "ReleaseChallenge EIP-712 digest (two ephemeral
  keys) `31967e92...`" is the digest of the withdrawn two-`bytes` type (it is the old
  `s2_5_releaseChallengeV2.eip712.digest`). Under the item 16 type the digest is
  `b2ef9513a7b8c42978e99865151d45381f4b99c8c32bb2579bafacc3a3756b75`. The fixture-table line
  for `drk-v1.protocol.json` still reads "two-key ReleaseChallenge digest".
- README.md in this directory still describes the Hardhat keys (withdrawn by item 24) and tells
  the reader to create `.venv` inside the repo.

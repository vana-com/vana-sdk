# DRK v1 reference vectors: spec choices and ambiguities

Independent Python implementation (`ref.py`) from `stage1/spec.md` sections 4.1-4.10 and
`stage1/vector-inputs.json` only. No SDK TypeScript was read other than `crypto/keys/derive.ts`
and `crypto/ecies/{constants,base}.ts`, which the spec calls "existing" (HKDF and ECIES wire).
Output: `ref-vectors.json`.

Each entry below is a place where the spec text admitted more than one reading. The reading
taken is stated; items marked **FLAG** are the ones the spec should pin down explicitly.

## General encoding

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
7. Frame trailing bytes: three `0x00`. drkId inside the frame is the **16 raw bytes**, not hex.
8. The framed object is `frame || inner` with the inner ciphertext byte-for-byte unchanged, no
   length field. `frameInnerSample` starts with `0xc3` (OpenPGP new-format SKESK tag, top bit set)
   so it also demonstrates the "never mistaken for a packet" property.

## 4.4 Common AAD

10. AAD = `"vana-drk-wrap/v1|" + owner + "|" + drkId + "|" + kind + "|" + id`, UTF-8 bytes,
    no trailing separator, owner lowercase `0x`, drkId lowercase hex without `0x`.
    For `legacy-v1` the kind and id are both the string `legacy-v1`.

## 4.4 factor:code

11. **Crockford base32 alphabet**: `0123456789ABCDEFGHJKMNPQRSTVWXYZ` (no I, L, O, U), displayed
    uppercase, **no check symbol**.
12. Argon2id password = the **16 decoded bytes** (spec is explicit). Salt =
    `SHA-256("vana-drk-code/v1|" + owner + "|" + drkId)[:16]` with the same owner/drkId
    encodings as the AAD.
13. AES-256-GCM output stored as a single `ct` = ciphertext || 16-byte tag (4.1). 12-byte nonce,
    12-byte `nonce` field hex without `0x`.

## 4.4 legacy-v1 (capsule)

18. Capsule key: `HKDF(drk, salt "vana", info "capsule:legacy-v1", 32)`. Plaintext = the raw
    65 signature bytes (not a hex string).

## 4.4 delegate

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

## 4.7 ReleaseChallenge

30. `bytes16 nonce` is **left-aligned, right-padded** with zeros to 32 bytes in the struct
    encoding (standard EIP-712 for fixed `bytesN`); a reader who treats it as a left-padded
    uint128 gets a different digest.
31. `bytes ephemeralPub` is dynamic, so the encoded field is keccak256(ephemeralPub).
32. `exp` is uint64 seconds; `rootVer` uint64 = 1; `delegateId` = the KRS delegateId (bytes32).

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
46. **PUT body**: emitted as `{keyState, signature, delegateCiphertexts}` with the map keyed by the
    hybrid id (unprefixed) to the 1257-byte ct as unprefixed hex (item 21). Not hashed by anyone.
47. **Encapsulation key check** is done by kyber-py inside encaps (type + modulus check). The holder
    point (pub65) is validated by parsing it as a curve point before ECDH; the ephemeral E is
    validated on unwrap.

## Observations / spec defects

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

52. **Domain string** `vana.drk.delegate-hybrid.v1`: ASCII, 27 bytes, no NUL terminator, no length
    prefix and no separator before the key bytes, the same prefix as the item 19 wrap id (dots and
    hyphen, unlike the `vana-drk-hybrid/v1` HKDF label). Keys: ephemeralPub65 = `04 || X || Y`,
    ephemeralKemPub1184 = raw FIPS 203 encapsulation key, both raw bytes (not hex), in that order.
53. **Message field order** is the type-string order, deviceKeysId last; `delegateId` remains the
    KRS hybrid id (choice 43). Hex case inside the message never reaches the digest.
54. **Negative check run**: replacing ephemeralKemPub by the key from an all-zero seed changes
    deviceKeysId and so hashStruct (ref.py asserts it), the property item 16 relies on.

# Spec revision of 2026-12-14 (items 12, 13, 15, 17, 21, 23, 25)

Read items 12, 13, 15, 17, 19, 21, 23 and 25. New output keys `s3_drkDeliveryV2` and
`s3_selfChecks`; every earlier leaf of ref-vectors.json is byte-identical (key-path diff against
the previous file: 0 removed, 0 changed, 37 added leaves, all under the two new keys), which
agrees with item 23 ("no vector changed").

Removed as settled by the spec text: choices 1 and 29 (items 1, 14: hex/`0x` and signature
conventions), 7 (item 4: flag bits 1 to 7 must be zero), 12 and 13 (item 9: bit packing and
grouping), 15 (item 10: Argon2 0x13), 17 (item 6: capsule = raw r||s||v, v in {27, 28}), 19
(item 11: prefixes differ on purpose), 32 and 55 (item 16: ephemeralPub 65-byte `04`, flat
request body, numbers, verifier refuses a bad key first), 46 (item 12: wraps[] order is signed
but meaningless), 51 and 53 (item 16: bytes32 word not re-hashed; reuse of the hybrid id domain
deliberate), and the observations on the stale headline rows, the unchecked enclave ctHash
(item 11 now says so) and the README.

## What ref.py now checks

- **Canonical JSON (item 13)** is ref.py's own encoder, not the `jcs` package (which accepts an
  own `__proto__`): keys ordered by UTF-16 code units (`{"10":2,"9":1,"a":3}`; U+1F600 before
  U+FFFF), text built member by member, refuses `__proto__` at any depth, floats, integers
  beyond 2^53 - 1 and non-plain values. It reproduces all three key_state `jcs` vectors.
  `__proto__` in record text (item 12) is checked on the decoded key, so `"__pro\u0074o__"`
  is refused as well.
- **WRAP_ID_MISMATCH (items 12, 15)** for the server delegate (`s2_1`) and the KRS hybrid wrap
  (`s2_2`), and **item 21** codes over the `s2_4` PUT body with one negative each, in the item 15
  order WRAP_ID_MISMATCH, DUPLICATE_WRAP_ID, NOT_ALLOWED, LENGTH, MISMATCH, MISSING. The schema
  and 4.6 codes before WRAP_ID_MISMATCH are not modelled.
- **1257-byte hybrid ct** for the KRS wrap and the release response.
- **Item 25**: drkId(drk) of every unwrapped plaintext equals the signed record's drkId; a
  delegate plaintext whose drkId label is the record's but whose key is another is refused, and
  so is replacing a held DRK.
- **Item 17**: a DrkDelivery v2 plaintext built from the vector DRK has drkId(drk) == its drkId
  == the key_state drkId; a foreign `drk` gives BINDING_MISMATCH, an unknown key is refused.

## Choices the text did not settle

57. **Sealed-secret submission shape (item 17)**: emitted as the field order
    `userPsId, epoch, enclaveAddress, ciphertext, envelopeVersion, drkId`, `envelopeVersion` the
    JSON number 2, `drkId` = `edef8e05fe21929a19b6476e76d4be60` (the delivery's, equal to the
    key_state record's). No ciphertext (randomized ECIES) and no values for userPsId, epoch,
    enclaveAddress or issuedAt: neither input file has them, and the spec gives no type for
    `userPsId` or `epoch` (string or number?) nor the encoding of `ciphertext` (hex with or
    without `0x`, base64?). **FLAG**: item 17 pins the plaintext's serialization (JSON.stringify,
    property order) but not the submission's; if the gateway hashes or signs the body, order and
    encoding matter. Also unstated: is `drkId` refused, ignored or required on an
    `envelopeVersion: 1` submission?
58. **Item 13 numbers**: a JSON value `1.0` is the integer 1 in ECMAScript but a float in Python;
    ref.py refuses every Python float. A port whose parser keeps `1.0` distinct must decide
    whether "non-integer numbers are rejected" means the value or the text. Negative integers and
    `-0` are not mentioned ("safe integers" admits negatives; no field uses them).
59. **`__proto__` detection (items 12, 13)**: item 12 says "JSON text has a `__proto__`
    member", item 13 says "own `__proto__` member" of the value. Taken: the decoded key, so the
    escaped spelling is caught. A raw text scan for the literal `"__proto__"` would miss it.
    **FLAG**: say "member whose decoded name is `__proto__`".
60. **Item 21, stored pair with a bad entry**: "an entry whose pair is already stored is accepted
    and ignored". Taken: the pair is the record wrap's `(id, ctHash)`, and when it is stored the
    entry is dropped before any ciphertext code runs, even if the entry's ct is the wrong length
    or does not hash to ctHash. The text could also mean the entry must match the stored pair
    before it is ignored. **FLAG**.
61. **Item 21, LENGTH vs MISMATCH**: LENGTH is measured in hex characters (2514), so an odd-length
    or short string is LENGTH and a 2514-character string with uppercase or non-hex characters is
    MISMATCH. Followed literally; a port that decodes first and measures bytes would report a
    non-hex value differently.
62. **WRAP_ID_MISMATCH for a malformed key (items 12, 15)**: is a `pub` that is 65 bytes with
    `04` but not on the curve a schema failure or a WRAP_ID_MISMATCH? The id is computable either
    way, so it would pass the id check. ref.py does not decide; the strict schema is not modelled.
63. **Item 25, replacement refusal**: no error code is named for "never replaces a DRK it already
    holds with a different one" (BINDING_MISMATCH is named only for the SDK's drkId check), and
    the rule says nothing about a holder whose held DRK equals the carried one but whose signed
    record has a different drkId (cannot happen while the DRK cannot rotate, but `DRK_ID_CHANGED`
    is the only guard).

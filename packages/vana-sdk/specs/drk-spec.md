# DRK v1: encodings and test vectors

This file pins every encoding of the "DRK Minimum" design (the Google Doc
"DRK Minimum: signature-free data encryption and migration", draft 2 December 2026) that the prose leaves open, and names the fixture files that every
runtime (Node, browser, Dart, Rust, the personal server, the gateway, the KRS)
must reproduce byte for byte. The SDK implementation under `src/crypto/drk`,
`src/crypto/keys/keyring.ts` and `src/protocol/{key-state,key-release,drk-delivery,canonical-json}.ts`
and an independent Python implementation written from the spec text alone
(`specs/drk-reference/`, not run in CI) agree on every vector below.

## Fixture files

| File                                                     | Spec sections           | Holds                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/crypto/drk/fixtures/drk-v1.core.json`               | 4.2, 4.3                | drkId, scope key, frames, sniff and rejection cases, keyring selection cases                                                                                                                                                                                                                               |
| `src/crypto/drk/fixtures/drk-v1.wraps.json` (version 3)  | 4.4                     | AAD strings, recovery code encoding and normalization, Argon2id KEK, code wrap, capsule, the server delegate wrap with its ctHash and ECIES ct, the KRS delegate-hybrid wrap with every intermediate (seeds, kemPub, kemCt, ss1, ss2, kek, ct), and the release response ct to the device's ephemeral keys |
| `src/protocol/fixtures/drk-v1.protocol.json` (version 5) | 4.1, 4.5, 4.6, 4.7, 4.9 | key_state (code wrap plus KRS hybrid wrap) JCS, hash, EIP-712 digest and signature; the PUT body with `delegateCiphertexts`; ReleaseChallenge (deviceKeysId) digest and signature; the release response; DrkDelivery v2 plaintext and its sealed-secret submission (with `drkId`)                          |

All three are computed from one set of fixed inputs (owner key, DRK, code,
nonces, holder keys, chain id, verifying contract). Every private key is a
small integer used as a 32-byte scalar (item 24); nothing in the fixtures is
secret. Change a
vector only together with the spec, and bump `version` in the file.

## Pinned encodings

These are the places where two careful implementers could legitimately differ.
Each line is now normative.

1. **Hex.** Lowercase, no `0x`, for every field inside a wrap and inside
   key_state (`id`, `pub`, `kemPub`, `nonce`, `ct`, `ctHash`, `drkId`). `0x`-prefixed only for
   Ethereum values: addresses, EIP-712 digests, signatures, the `delegateId`
   when it travels as `bytes32` in a ReleaseChallenge, and the `drk` field of
   DrkDelivery. The capsule inside DrkDelivery uses the wrap convention (no `0x`).
2. **Owner.** Lowercased `0x` address everywhere it is hashed or signed: in the
   AAD, the code salt, the delegate plaintext (as 20 raw bytes), and the
   key_state record. A checksummed owner changes the JCS bytes and so the
   signature; the gateway compares addresses case-insensitively but stores and
   signs lowercase.
3. **drkId.** `hex(SHA-256("vana-drk-id/v1" || drk)[0..16])`, no separator in
   the preimage, first 16 bytes of the digest, 32 lowercase hex characters.
   Rejected everywhere if uppercase or prefixed.
4. **Frame.** `56 44 4b 01 || flags || drkId16 || 00 00 00`. Flag bits 1 to 7
   must be zero; the three trailing bytes must be zero; a shorter object is
   `truncated`. A magic with a different fourth byte (for example `56 44 4b 02`)
   is not a frame: it is an unknown payload. An empty inner object after a
   valid frame parses (decryption fails later). The frame is routing only and
   is not authenticated.
5. **Legacy sniff.** First byte with the top bit set is an unframed OpenPGP
   object, opened with the raw capsule signature. First four bytes
   `56 53 41 01` is an unframed STREAM object, opened with the normalized
   capsule signature (spec 7.1); the normalization lives in the personal
   server, so the SDK keyring reports the kind and returns no key for it.
6. **Capsule bytes.** The capsule holds the 65 signature bytes exactly as the
   legacy scope keys consume them today: `r || s || v` with `v` in {27, 28},
   not normalized. The M2 proof that these bytes open an existing blob is what
   guarantees the right encoding was captured.
7. **AAD.** `"vana-drk-wrap/v1|" + owner + "|" + drkId + "|" + kind + "|" + id`,
   UTF-8, no trailing separator. For the capsule both kind and id are
   `legacy-v1`; for the code wrap kind is `factor:code` and id is `code`.
8. **AES-256-GCM.** 12-byte nonce, 16-byte tag appended to the ciphertext,
   stored as one `ct` field (so a code wrap `ct` is 48 bytes and a capsule
   `ct` is 81 bytes).
9. **Recovery code.** 16 random bytes. Display: Crockford base32 with alphabet
   `0123456789ABCDEFGHJKMNPQRSTVWXYZ`, RFC 4648 bit packing (128 bits MSB-first
   into 26 five-bit symbols, the last symbol carries 3 data bits and 2 zero pad
   bits), no pad characters, no check symbol, in groups of four separated by
   `-`, so six groups of four and a trailing group of two. Entry: case
   folded, `-` and whitespace stripped, `I` and `L` to `1`, `O` to `0`, any
   other character rejected, non-zero pad bits rejected. The Argon2id password
   is the 16 decoded bytes, never the string.
10. **Argon2id.** Version 0x13, memory 32768 KiB, iterations 3, parallelism 1,
    32-byte output, no secret, no associated data. Salt
    `SHA-256("vana-drk-code/v1|" + owner + "|" + drkId)[0..16]`.
11. **Delegate.** `delegateId = keccak256("vana.drk.delegate.v1" || pubkey65)`
    (dots), over the uncompressed 65-byte key; the SDK accepts a compressed
    key only when an ECIES provider is passed to normalize it. Plaintext `"vana-drk-delegate/v1" || owner20 || drkId16 || drk32`
    (hyphens and slash), 88 bytes. Note the two prefixes differ on purpose and
    must not be "fixed" to match. ECIES is the SDK's eccrypto construction:
    ECDH on the x coordinate, SHA-512 split into encryption and MAC halves,
    AES-256-CBC with PKCS7 (88 bytes become 96), HMAC-SHA256 over
    `iv || ephemPub || ct`, wire `iv(16) || ephemPub(65) || ct(96) || mac(32)`
    = 209 bytes, carried as hex in the stanza to its server only (it never
    reaches the gateway: not the PUT body, not the wraps route) and never in
    the record, which holds `ctHash = hex(SHA-256(ct bytes))`. An enclave
    wrap's ct is never delivered either, because the enclave receives the DRK
    itself in DrkDelivery; its record entry lists the holder, and its ctHash is
    a commitment nobody checks. Record fields: `kind`, `id`,
    `role` (`server` or `enclave`; `krs` is not a delegate role), `label`,
    `pub`, `ctHash`. The holder checks `wrap.id` against `delegateId(wrap.pub)`
    and `SHA-256(ct)` against `ctHash` before decrypting, then the prefix,
    owner and drkId fields, then that `drkId(drk)` of the carried key equals
    the expected drkId (item 25).
12. **Wrap JSON.** Exact fields per kind, unknown keys rejected; `label` may be
    empty; one `factor:code` wrap with id `code`; at most one `legacy-v1`.
    The order of `wraps[]` is part of the signed bytes (JCS sorts object keys,
    never array elements) but carries no meaning: the validator matches wraps
    by `id`, never by position, and a reader must not depend on order. The
    fixtures write the code wrap first, then the KRS wrap, then any others.
    A record with a member whose decoded name is `__proto__` at any depth
    (so an escaped spelling in the text counts) is
    rejected (`SCHEMA_INVALID`): `JSON.parse` creates it as an own member that
    a strict schema does not see and object spread drops, so it would
    otherwise hash and verify like the record without it. A delegate wrap's
    `id` must equal `delegateId(pub)` and a delegate-hybrid wrap's `id` must
    equal `hybridDelegateId(pub, kemPub)` (`WRAP_ID_MISMATCH`, item 15).
13. **Canonical JSON.** RFC 8785. For the value space used here (objects,
    arrays, strings, safe integers, booleans, null) that is ECMAScript string
    and integer serialization with no whitespace and every object's members
    ordered by key in UTF-16 code units. The text is built member by member,
    never by re-inserting sorted keys into an object, so integer-like keys
    sort as strings (`{"10":2,"9":1}`, not `{"9":1,"10":2}`). Non-integer
    numbers, `undefined`, non-plain objects (Date, typed arrays, Map) and an
    own `__proto__` member are rejected. `v` and `rootVer` are JSON numbers;
    `createdAt` is an RFC 3339 timestamp with a `Z` suffix (no numeric offset),
    carried unchanged.
14. **key_state hash and signature.** `keyStateHash = SHA-256(JCS(record))`.
    EIP-712 domain `(string name, string version, uint256 chainId,
address verifyingContract)` with no salt: name `Vana Data Portability`,
    version `1`, the network chain id, and the DataPortabilityServers contract
    (`0xCae2CE0e9caa6643ed28186cF57bd40Bd9E17Eab` on Moksha and mainnet).
    Type `KeyState(address owner,uint64 rootVer,bytes32 keyStateHash)`.
    Signature `r || s || v`, `v` in {27, 28}.
15. **PUT body and transition checks.** The PUT body is
    `{ keyState, signature, delegateCiphertexts? }` (item 21);
    `keyStateHash` covers `keyState` only, never the signature or the map. The validator
    first rejects any record that fails the strict schema (`SCHEMA_INVALID`),
    then applies the spec 4.6 checks in order. The full code order, which the
    gateway mirrors: `SCHEMA_INVALID`, `SIGNER_MISMATCH`,
    `VERSION_UNSUPPORTED`, `ROOT_VER_NOT_NEXT`, `DRK_ID_CHANGED`,
    `CREATED_AT_CHANGED`, `STREAM_ROOT_CHANGED`, `STREAM_ROOT_INVALID`,
    `STREAM_ROOT_LEGACY_WITHOUT_WRAP`, `CODE_WRAP_COUNT`, `LEGACY_WRAP_COUNT`,
    `LEGACY_WRAP_DROPPED`, `LEGACY_WRAP_ALTERED`, `WRAP_ID_MISMATCH`,
    `DUPLICATE_WRAP_ID`, then the ciphertext codes of item 21
    (`CIPHERTEXT_NOT_ALLOWED`, `CIPHERTEXT_LENGTH`, `CIPHERTEXT_MISMATCH`,
    `CIPHERTEXT_MISSING`). `VERSION_UNSUPPORTED` and `STREAM_ROOT_INVALID`
    cannot fire, because the strict schema refuses those values first; they
    are reserved. "byte-identical legacy wrap"
    means equal JCS encodings of the two wrap objects, so property order in the
    submitted JSON does not matter. The pure validator has no request path: the
    gateway compares the path owner to the body owner itself. A reader of
    GET verifies the signature and that `record.owner` is the owner it asked
    for (`verifyKeyStateRecord`).
16. **ReleaseChallenge.** Type `ReleaseChallenge(address owner,uint64 rootVer,
bytes32 delegateId,bytes16 nonce,uint64 exp,bytes32 deviceKeysId)` under
    the same domain. `deviceKeysId = keccak256("vana.drk.delegate-hybrid.v1" ||
ephemeralPub65 || ephemeralKemPub1184)`, the same 32 bytes as the release
    response id of item 22, `0x`-hex in the message and encoded as the
    `bytes32` word itself (not hashed again, unlike the `bytes` fields it
    replaces). Reusing the delegate-hybrid id domain is deliberate: the
    device's ephemeral pair is the holder the response is wrapped to, so one
    value names it in both places. It commits the signature
    to the device's two ephemeral keys (65-byte uncompressed secp256k1 key,
    1184-byte ML-KEM-768 encapsulation key) without putting 1249 bytes of key
    material in the typed data, so a hardware wallet signs and shows six short
    fields. The release request body still carries `ephemeralPub` and
    `ephemeralKemPub` in full (`0x`-hex) beside the struct fields and the
    signature, and does not carry `deviceKeysId`: a flat JSON object
    `{ owner, rootVer, delegateId, nonce, exp, ephemeralPub, ephemeralKemPub,
signature }` with `rootVer` and `exp` as JSON numbers (both are far below
    2^53). The verifier refuses an `ephemeralPub` that is not a 65-byte
    `04`-prefixed valid point or an `ephemeralKemPub` that is not 1184 bytes
    before it recomputes the id; the verifier recomputes it
    from the two keys, so a swapped key changes the digest and the signer check
    fails. `nonce` is left-aligned in its 32-byte word as the ABI requires for
    `bytes16`. The challenge is expired when `now >= exp`. The two earlier
    types (single key; two `bytes` key fields) are withdrawn; see item 22 for
    the response.
17. **DrkDelivery v2.** JSON property order `v, userPsId, epoch, enclaveAddress,
ownerAddress, drkId, drk, streamRoot, issuedAt, capsule?`, serialized with
    `JSON.stringify` (not JCS) exactly as v1 is, then ECIES to the enclave key.
    `ownerAddress` is copied from the identity evidence; the agent compares it
    case-insensitively to the bound signer. The plaintext schema is strict
    (unknown keys, also inside `capsule`, are refused), and a reader refuses a
    delivery whose `drkId(drk)` is not its `drkId` field (`BINDING_MISMATCH`).
    The sealed-secret submission is `{ userPsId, epoch, enclaveAddress,
ciphertext, envelopeVersion: 2, drkId }` (`buildDrkSealedSecretSubmission`;
    a JSON body with `userPsId` a `0x` 32-byte hex string, `epoch` a number,
    `enclaveAddress` an address, `ciphertext` `0x`-hex; a version 1
    submission is unchanged and carries no `drkId`),
    `drkId` being the delivery's, 32 lowercase hex characters: the gateway
    cannot read the ciphertext, so it refuses a version 2 seal whose `drkId`
    is not the drkId of the owner's signed key_state record, and the enclave
    refuses a delivery whose drkId differs from that record's (item 25).
18. **Keyring.** `{ drk?, drkId?, legacyMasterSig?, streamRoot? }`. A keyring
    may be partial before unlock. Selecting a key for a framed object whose
    drkId the keyring does not hold raises a retryable `KeyUnavailable`; an
    unframed object without a capsule signature raises a retryable
    `LegacyKeyUnavailable` (capsule capture rule, spec 5). Neither is a
    quarantine.

19. **Hybrid delegate (KRS).** `kind` `delegate-hybrid`; record fields `kind`,
    `id`, `role` (`krs` only, and `role: krs` appears only on this kind),
    `label`, `pub` (65-byte uncompressed secp256k1 key, hex), `kemPub`
    (ML-KEM-768 encapsulation key, 1184 bytes, hex: the raw FIPS 203
    encoding ByteEncode12(t̂) || ρ, no DER, no length prefix), `ctHash`.
    `id = hex(keccak256("vana.drk.delegate-hybrid.v1" || pub65 || kemPub1184))`.
    Wrapping: generate an ephemeral secp256k1 pair (e, E); `ss1` = the 32-byte
    x coordinate of e·pub, exactly the ECIES provider's shared secret;
    `(kemCt, ss2) = ML-KEM-768.Encaps(kemPub)`; the ikm order is `ss1 || ss2`,
    secp256k1 first, which deliberately differs from X-Wing's order and must
    not be "fixed" to match it;
    `kek = HKDF-SHA256(ikm = ss1 || ss2, salt = "vana", info =
"vana-drk-hybrid/v1" || E65 || kemCt1088 || pub65 || kemPub1184, 32)`;
    `ct = E65 || kemCt1088 || AES-256-GCM(kek, nonce = 12 zero bytes,
plaintext = the 88-byte delegate plaintext of item 11, aad = common AAD
with kind delegate-hybrid)`, 65 + 1088 + 88 + 16 = 1257 bytes, hex in
    transit, `ctHash` in the record. The HKDF info is 2420 bytes, longer than
    the 1024-byte limit of Node's built-in `crypto.hkdf` and WebCrypto HKDF,
    so every runtime must use an HKDF without that limit (the SDK uses
    `@noble/hashes/hkdf`). Unwrap: check `id` against the holder's
    own two keys, `SHA-256(ct)` against `ctHash`, parse E (must start with
    `04` and be a valid point), decapsulate (never fails), derive `kek`, open
    the GCM box, check prefix, owner and drkId, then `drkId(drk)` (item 25). ML-KEM is FIPS 203 final, not
    Kyber round 3. The SDK uses `ml_kem768` from `@noble/post-quantum`.
20. **ML-KEM fixture seeds.** A holder key pair in a fixture is given as the
    64-byte keygen seed `d || z` (FIPS 203 ML-KEM.KeyGen_internal) and an
    encapsulation as its 32-byte seed `m` (ML-KEM.Encaps_internal). Fixtures
    carry the seeds and the resulting `kemPub`, `kemCt` and `ss2` so a second
    implementation can check each step.
21. **delegateCiphertexts.** A JSON object mapping wrap id (unprefixed hex) to
    `ct` hex (unprefixed). It carries only delegate-hybrid ciphertexts; a plain
    delegate ciphertext never reaches the gateway. It may be absent or empty
    when every delegate-hybrid wrap's `(id, ctHash)` pair is already stored,
    and an entry whose pair is already stored is accepted and ignored, so a
    retried PUT need not be trimmed.
    The validator takes the stored pairs as an input (it has no database) and
    adds these codes after every 4.6 check has passed (role krs on a plain
    delegate wrap, or any other role on a delegate-hybrid wrap, is already a
    schema failure, `SCHEMA_INVALID`, because each kind's schema pins its
    role): `CIPHERTEXT_NOT_ALLOWED`
    (an entry whose id is not a delegate-hybrid wrap of the record),
    `CIPHERTEXT_LENGTH` (an entry that is not 1257 bytes, 2514 hex
    characters, even if it hashes to the `ctHash`: the KRS could never open
    it), `CIPHERTEXT_MISMATCH` (`SHA-256(ct)` differs from that wrap's
    `ctHash`, including a value that is not lowercase hex),
    `CIPHERTEXT_MISSING` (a delegate-hybrid wrap whose pair is neither stored
    nor supplied), in that order, each run over every entry before the next.
22. **Release response.** `{ ct, keyState, signature }` where `ct` is a
    delegate-hybrid `ct` (item 19) addressed to `(ephemeralPub,
ephemeralKemPub)` of the challenge, with AAD kind `delegate-hybrid` and
    `id = hex(keccak256("vana.drk.delegate-hybrid.v1" || ephemeralPub65 ||
ephemeralKemPub1184))`, unprefixed hex; the plaintext is the delegate
    plaintext. The device verifies the record's signature first, builds the AAD
    from the record's owner and drkId, opens the box, then checks prefix,
    owner and drkId, then `drkId(drk)` (item 25).
23. **Fixture versions.** `drk-v1.wraps.json` and `drk-v1.protocol.json` are
    `version: 2` from the post-quantum change (delegate `ct` moved out of the
    record, hybrid wrap, two-key challenge and its response) and `version: 3`
    from the test-key change of item 24; `drk-v1.core.json` is `version: 2`
    from item 24. `drk-v1.protocol.json` is `version: 4` from the
    `deviceKeysId` change of item 16, and `version: 5` from the `drkId` in the
    DrkDelivery sealed-secret submission (item 17, new `drkDelivery.submission`
    entry; no earlier value changed). The wraps and core fixtures are
    unchanged by both. The item 13 and 25 changes add rejections only: no
    vector changed (`keyState.jcs` is byte-identical).

24. **Test keys.** No fixture, input file, reference output or test stores a
    secp256k1 private key. Every private key in the vectors is a small integer
    encoded as a 32-byte big-endian scalar and named by a `*KeyIndex` field:
    owner 1, server 2, KRS 3, ECIES ephemeral 4, release device ephemeral 5,
    hybrid wrap ephemeral 6, release sender ephemeral 7. Implementations derive
    the scalar at load time. The 2026-12-02 vectors used the public Hardhat
    developer keys; they are withdrawn with core fixture version 2, wraps
    version 3 and protocol version 3, because the organisation's secret scan
    refuses any 64-hex key literal near a key-shaped name, published or not.

25. **Key acceptance.** The drkId inside a wrap plaintext, a DrkDelivery or a
    stanza is the writer's label, not proof: a client holding the wallet could
    wrap another key under the record's drkId. A holder accepts a DRK only if
    `drkId(drk)` equals the drkId of the owner's wallet-signed key_state
    record, and never replaces a DRK it already holds with a different one
    (the DRK cannot rotate in this version). In the SDK, `unwrapDelegate`,
    `hybridOpen`, `unwrapHybrid`, `unwrapCode`, `parseDrkDelivery` and
    `openReleaseResponse` refuse a key whose drkId is not the expected one
    with `BINDING_MISMATCH` and zero it; comparing the expected drkId with the
    signed record, and refusing a replacement, is the holder's job.

## Headline vector values

Fixed inputs: owner = key 1 (address `0x7e5f4552091a69125d5dfcb7b8c2659029395bdf`),
DRK `000102…1e1f` (bytes 0 to 31), scope `instagram.profile`, chain 14800; every
private key is its `*KeyIndex` as a 32-byte scalar (item 24).

| Value                                                         | Hex                                                                |
| ------------------------------------------------------------- | ------------------------------------------------------------------ |
| drkId                                                         | `edef8e05fe21929a19b6476e76d4be60`                                 |
| scopeKey(DRK, instagram.profile)                              | `87735483dbea494c28cee5d105f86cf00242c77ef55a0e02a08c277cb25f4446` |
| legacyScopeKey (raw v1 signature of key 1, instagram.profile) | `6a71d5090148180560f6f29d09a5579b5c9d31294950cf22ff6edd24807e8173` |
| frame, OpenPGP                                                | `56444b0100edef8e05fe21929a19b6476e76d4be60000000`                 |
| frame, STREAM                                                 | `56444b0101edef8e05fe21929a19b6476e76d4be60000000`                 |
| recovery code display                                         | `1WF2-TF2B-B9MQ-H1WP-MPTC-7MQ1-Y0`                                 |
| code salt                                                     | `bdf2d43e8f4c7792f879c8a3dae240dc`                                 |
| code KEK                                                      | `260d53db53e9e2c6e6513680ee35b6dc373c3058dfab6b446827f76ff1712b91` |
| capsule key                                                   | `4cf4feac9ecd79549fc510b2b14ac9aedfc312bc6754d8e279d9978821e2e7a3` |
| server delegateId                                             | `71fea4d3522acc69076b34e9846911bc24b1a7beafb49b018d8940631ad1efbf` |
| server delegate ctHash                                        | `cff0dc35be20d631e73a774acc593b0652a37f4fa56274847a726536e8c49ab6` |
| KRS delegateId (delegate-hybrid, over pub65 ∥ kemPub1184)     | `75c3c465d3846e7ae491cb0d69e7267f4f9d96f27df0483ab4dcd66b8e8a7011` |
| KRS hybrid kek                                                | `e0410c0446ce125b40c2e27a5e5d0c85a06b7cefe8c9175d01b57782032cecae` |
| KRS hybrid ctHash                                             | `c22392b3718a1846b9f183e854fa29eecee24ea45eb8b88f414ca118a5d9b69c` |
| keyStateHash (rootVer 1; code wrap, KRS hybrid wrap)          | `e8c5cd924ecaa18ca0f3300b0d5f7a06e4564bf3851bcc37d86dbe98b5c20a30` |
| KeyState EIP-712 digest                                       | `e567c74749dc5e85ef102b4e547599495a5e595d04166f63d9348c58df66889e` |
| ReleaseChallenge deviceKeysId (= release response id)         | `87a2e2de3c36d4e4a20e5f412bef31c3909e001b92c4b83f5c89dd089c4f97a1` |
| ReleaseChallenge EIP-712 digest (six fields, deviceKeysId)    | `b2ef9513a7b8c42978e99865151d45381f4b99c8c32bb2579bafacc3a3756b75` |
| release response id (over the device's two keys)              | `87a2e2de3c36d4e4a20e5f412bef31c3909e001b92c4b83f5c89dd089c4f97a1` |
| release response SHA-256(ct)                                  | `943161a9172bbd166c77052d82014fe85660c118f9c37d257a4452831cbb511f` |

The full ciphertexts, signatures and JSON bytes are in the fixture files.
Every earlier headline value that depended on a secp256k1 key (the 2026-12-02
set over the Hardhat keys and the first post-quantum set of 2026-12-03) is
withdrawn by item 24; drkId, scopeKey, the frames, the code display and the
capsule key are unchanged because the DRK, code and nonces did not change.

## What the SDK does not implement

The STREAM cipher and the stream-sync signature normalization (personal
server), OpenPGP decryption of framed objects (the existing envelope code,
unchanged: strip the frame, then decrypt with the hex scope key), the gateway
routes, and the KRS. Those consume these vectors; they do not redefine them.

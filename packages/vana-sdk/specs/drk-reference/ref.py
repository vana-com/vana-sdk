#!/usr/bin/env python3
"""Independent Python reference for the DRK v1 test vectors.

Implemented from spec.md sections 4.1-4.10 only (no SDK TypeScript consulted
except the pre-existing derive.ts / ecies constants+base to confirm the HKDF
and ECIES wire formats the spec calls "existing").

Stage 2 (post-quantum amendment, 2026-12-03): stage2() adds delegate ctHash records,
the delegate-hybrid (secp256k1 + ML-KEM-768) KRS wrap, the hybrid release response,
key_state v2 and the ReleaseChallenge with its bytes32 deviceKeysId (item 16, revised
2026-12-14; the two-`bytes` type is withdrawn), from stage2pq/spec.md 4.1, 4.4-4.7,
drk-spec.md items 11, 15, 16, 19-23 and stage2pq/vector-inputs.json. ML-KEM via kyber-py
(FIPS 203 final), cross-checked against OpenSSL through `cryptography` when available.

Stage 3 (drk-spec revision of 2026-12-14): stage3() adds an independent canonical JSON (item 13,
UTF-16 key order, own `__proto__` refused), the WRAP_ID_MISMATCH and item 21 ciphertext codes
(item 15), the DrkDelivery v2 sealed-secret submission shape with its drkId (item 17) and the key
acceptance rule (item 25). Outputs `s3_drkDeliveryV2` and `s3_selfChecks`.

Run:  <venv outside the repo>/bin/python -I ref.py  ->  writes ref-vectors.json next to this file.
"""
import hashlib
import hmac
import json
import os
import sys

import jcs
from argon2.low_level import Type as Argon2Type, hash_secret_raw, ARGON2_VERSION
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id as CryptoArgon2id
from cryptography.hazmat.primitives import hashes, padding
from ecdsa import SECP256k1, SigningKey, VerifyingKey
from eth_account import Account
from eth_account.messages import encode_defunct, encode_typed_data
from eth_keys import keys as eth_keys
from eth_utils import keccak, to_checksum_address

HERE = os.path.dirname(os.path.abspath(__file__))
INPUTS = os.path.join(HERE, "vector-inputs.stage1.json")


def unhex(s: str) -> bytes:
    return bytes.fromhex(s[2:] if s.startswith("0x") else s)


def hx(b: bytes) -> str:
    return b.hex()  # lowercase, no prefix


def key_from_index(i: int) -> bytes:
    """drk-spec item 24: test private key = small integer as a 32-byte big-endian scalar.
    Derived at load time; never written to any output."""
    assert isinstance(i, int) and 1 <= i < 2**16
    return i.to_bytes(32, "big")


def address_of(priv: bytes) -> str:
    return eth_keys.PrivateKey(priv).public_key.to_checksum_address().lower()


def sha256(b: bytes) -> bytes:
    return hashlib.sha256(b).digest()


# --------------------------------------------------------------------------
# 4.1 primitives
# --------------------------------------------------------------------------
def hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int = 32) -> bytes:
    """RFC 5869 HKDF-SHA256 (extract+expand), as @noble/hashes hkdf(sha256, ikm, salt, info, len)."""
    return HKDF(algorithm=hashes.SHA256(), length=length, salt=salt, info=info).derive(ikm)


def aes_gcm_encrypt(key: bytes, nonce: bytes, pt: bytes, aad: bytes) -> bytes:
    """AES-256-GCM, returns ct || tag(16)."""
    assert len(key) == 32 and len(nonce) == 12
    return AESGCM(key).encrypt(nonce, pt, aad)


def aes_gcm_decrypt(key: bytes, nonce: bytes, ct_tag: bytes, aad: bytes) -> bytes:
    return AESGCM(key).decrypt(nonce, ct_tag, aad)


def argon2id(password: bytes, salt: bytes) -> bytes:
    """Argon2id, m = 32 MiB, t = 3, p = 1, 32 bytes out, version 0x13."""
    assert ARGON2_VERSION == 0x13
    return hash_secret_raw(
        secret=password,
        salt=salt,
        time_cost=3,
        memory_cost=32 * 1024,  # KiB -> 32 MiB
        parallelism=1,
        hash_len=32,
        type=Argon2Type.ID,
        version=0x13,
    )


# secp256k1 helpers (pure-python ecdsa)
def pub_uncompressed(priv: bytes) -> bytes:
    sk = SigningKey.from_string(priv, curve=SECP256k1)
    return sk.get_verifying_key().to_string("uncompressed")  # 0x04 || X || Y


def ecdh_x(pub65: bytes, priv: bytes) -> bytes:
    """Raw x coordinate (32 bytes, big-endian) of priv * pub."""
    vk = VerifyingKey.from_string(pub65, curve=SECP256k1)
    point = vk.pubkey.point * int.from_bytes(priv, "big")
    return int(point.x()).to_bytes(32, "big")


def aes_cbc_pkcs7_encrypt(key: bytes, iv: bytes, pt: bytes) -> bytes:
    padder = padding.PKCS7(128).padder()
    padded = padder.update(pt) + padder.finalize()
    enc = Cipher(algorithms.AES(key), modes.CBC(iv)).encryptor()
    return enc.update(padded) + enc.finalize()


def aes_cbc_pkcs7_decrypt(key: bytes, iv: bytes, ct: bytes) -> bytes:
    dec = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()
    padded = dec.update(ct) + dec.finalize()
    unpadder = padding.PKCS7(128).unpadder()
    return unpadder.update(padded) + unpadder.finalize()


def ecies_encrypt(pub65: bytes, msg: bytes, ephem_priv: bytes, iv: bytes) -> dict:
    """eccrypto-compatible ECIES with a caller-supplied ephemeral key and IV."""
    assert pub65[0] == 0x04 and len(pub65) == 65 and len(iv) == 16
    ephem_pub = pub_uncompressed(ephem_priv)
    shared_x = ecdh_x(pub65, ephem_priv)
    kdf = hashlib.sha512(shared_x).digest()
    enc_key, mac_key = kdf[:32], kdf[32:]
    ct = aes_cbc_pkcs7_encrypt(enc_key, iv, msg)
    mac = hmac.new(mac_key, iv + ephem_pub + ct, hashlib.sha256).digest()
    return {
        "iv": iv,
        "ephemPublicKey": ephem_pub,
        "ciphertext": ct,
        "mac": mac,
        "wire": iv + ephem_pub + ct + mac,
        "sharedX": shared_x,
        "encKey": enc_key,
        "macKey": mac_key,
    }


def ecies_decrypt(priv: bytes, wire: bytes) -> bytes:
    assert len(wire) >= 16 + 65 + 32
    iv, ephem_pub, ct, mac = wire[:16], wire[16:81], wire[81:-32], wire[-32:]
    assert ephem_pub[0] == 0x04
    shared_x = ecdh_x(ephem_pub, priv)
    kdf = hashlib.sha512(shared_x).digest()
    enc_key, mac_key = kdf[:32], kdf[32:]
    expected = hmac.new(mac_key, iv + ephem_pub + ct, hashlib.sha256).digest()
    if not hmac.compare_digest(expected, mac):
        raise ValueError("MAC mismatch")
    return aes_cbc_pkcs7_decrypt(enc_key, iv, ct)


# Crockford base32 (no check symbol), MSB-first, zero-bit padding, no '=' padding
CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def crockford_encode(data: bytes) -> str:
    bits = int.from_bytes(data, "big")
    nbits = len(data) * 8
    nchars = -(-nbits // 5)  # ceil; 128 bits -> 26 chars
    bits <<= nchars * 5 - nbits  # right-pad with zero bits (RFC 4648 style)
    out = []
    for i in range(nchars):
        shift = (nchars - 1 - i) * 5
        out.append(CROCKFORD[(bits >> shift) & 31])
    return "".join(out)


def crockford_decode(s: str, nbytes: int) -> bytes:
    s = "".join(ch for ch in s.upper() if ch not in "- \t\r\n")
    s = s.replace("I", "1").replace("L", "1").replace("O", "0")
    val = 0
    for ch in s:
        val = (val << 5) | CROCKFORD.index(ch)
    nchars = len(s)
    val >>= nchars * 5 - nbytes * 8
    return val.to_bytes(nbytes, "big")


def group4(s: str) -> str:
    return "-".join(s[i : i + 4] for i in range(0, len(s), 4))


# EIP-712 helpers
def eip712_sign(priv: bytes, full_message: dict) -> dict:
    signable = encode_typed_data(full_message=full_message)
    digest = keccak(b"\x19" + bytes(signable.version) + bytes(signable.header) + bytes(signable.body))
    signed = Account.sign_message(signable, private_key=priv)
    assert signed.message_hash == digest
    sig = signed.signature.to_bytes() if hasattr(signed.signature, "to_bytes") else bytes(signed.signature)
    assert len(sig) == 65 and sig[64] in (27, 28)
    return {
        "domainSeparator": hx(signable.header),
        "hashStruct": hx(signable.body),
        "digest": hx(digest),
        "signature": "0x" + hx(sig),
        "r": "0x" + hx(sig[:32]),
        "s": "0x" + hx(sig[32:64]),
        "v": sig[64],
        "_signable": signable,
    }


def manual_eip712_digest(domain: dict, primary: str, type_str: str, encoded_fields: bytes) -> bytes:
    domain_type = "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    ds = keccak(
        keccak(text=domain_type)
        + keccak(text=domain["name"])
        + keccak(text=domain["version"])
        + int(domain["chainId"]).to_bytes(32, "big")
        + unhex(domain["verifyingContract"]).rjust(32, b"\x00")
    )
    hs = keccak(keccak(text=type_str) + encoded_fields)
    return keccak(b"\x19\x01" + ds + hs), ds, hs


# --------------------------------------------------------------------------
# drk-spec item 13: canonical JSON (RFC 8785 over the value space used here), written
# independently of the `jcs` package, which does not refuse an own `__proto__` member.
# --------------------------------------------------------------------------
MAX_SAFE_INT = 2**53 - 1


class CanonicalJsonError(ValueError):
    pass


def _canon_str(s: str) -> str:
    # RFC 8785 3.2.2.2: ECMAScript JSON.stringify string form. Python's json.dumps with
    # ensure_ascii=False emits the same escapes (\b \t \n \f \r \" \\ and lowercase \u00xx).
    return json.dumps(s, ensure_ascii=False)


def canonical_json(v) -> bytes:
    def enc(x) -> str:
        if x is None:
            return "null"
        if x is True:
            return "true"
        if x is False:
            return "false"
        if isinstance(x, int):
            if not -MAX_SAFE_INT <= x <= MAX_SAFE_INT:
                raise CanonicalJsonError("unsafe integer")
            return str(x)
        if isinstance(x, float):
            raise CanonicalJsonError("non-integer number")
        if isinstance(x, str):
            return _canon_str(x)
        if type(x) is list:
            return "[" + ",".join(enc(e) for e in x) + "]"
        if type(x) is dict:
            for k in x:
                if not isinstance(k, str):
                    raise CanonicalJsonError("non-string key")
                if k == "__proto__":
                    raise CanonicalJsonError("own __proto__ member")
            # members ordered by key in UTF-16 code units, text built member by member
            keys = sorted(x, key=lambda k: k.encode("utf-16-be", "surrogatepass"))
            return "{" + ",".join(_canon_str(k) + ":" + enc(x[k]) for k in keys) + "}"
        raise CanonicalJsonError(f"non-plain value {type(x).__name__}")

    return enc(v).encode("utf-8")


def parse_record_text(text: str):
    """Item 12: a record whose JSON text has a `__proto__` member at any depth is SCHEMA_INVALID.
    Checked on the decoded key, so an escaped spelling (`__pro\\u0074o__`) is caught too."""
    def hook(pairs):
        if any(k == "__proto__" for k, _ in pairs):
            raise CanonicalJsonError("SCHEMA_INVALID")
        return dict(pairs)
    return json.loads(text, object_pairs_hook=hook)


def canonical_json_self_checks() -> list:
    assert canonical_json({"9": 1, "10": 2, "a": 3}) == b'{"10":2,"9":1,"a":3}'
    # UTF-16 code units, not code points: U+1F600 (D83D DE00) sorts before U+FFFF
    assert canonical_json({"￿": 1, "\U0001F600": 2}) == '{"\U0001F600":2,"￿":1}'.encode()
    assert canonical_json({"￿": 1, "\U0001F600": 2}) == jcs.canonicalize({"￿": 1, "\U0001F600": 2})
    for bad in ({"__proto__": 1}, {"a": [{"__proto__": None}]}, {"x": 1.5}, {"x": 2**53},
                {"x": b"\x00"}, {"x": (1, 2)}):
        try:
            canonical_json(bad)
            raise AssertionError(f"canonical_json accepted {bad!r}")
        except CanonicalJsonError:
            pass
    for text in ('{"a":{"__proto__":{}}}', '{"wraps":[{"__proto__":1}]}', '{"__pro\\u0074o__":1}'):
        try:
            parse_record_text(text)
            raise AssertionError(f"parse accepted {text}")
        except CanonicalJsonError:
            pass
    return ["jcs: '10' < '9' < 'a' (UTF-16 code units)",
            "jcs: U+1F600 < U+FFFF (code units, not code points)",
            "jcs: own __proto__ refused at any depth (also escaped spelling, in record text)",
            "jcs: non-integer, unsafe integer and non-plain values refused"]


# --------------------------------------------------------------------------
# drk-spec item 25: key acceptance
# --------------------------------------------------------------------------
class BindingMismatch(ValueError):
    pass


def drk_id_of(drk: bytes) -> str:
    return sha256(b"vana-drk-id/v1" + drk)[:16].hex()


def accept_drk(drk: bytes, record_drk_id: str, held: bytes = None) -> bytes:
    """Accept a carried DRK only if drkId(drk) is the signed record's drkId, and never replace a
    DRK already held by a different one (the DRK cannot rotate in this version)."""
    if drk_id_of(drk) != record_drk_id:
        raise BindingMismatch("BINDING_MISMATCH")
    if held is not None and held != drk:
        raise BindingMismatch("replacement refused")
    return drk


# --------------------------------------------------------------------------
# Stage 2 primitives: ML-KEM-768 (FIPS 203 final, kyber-py) and the hybrid wrap
# --------------------------------------------------------------------------
INPUTS_STAGE2 = os.path.join(HERE, "vector-inputs.json")

DELEGATE_PREFIX = b"vana-drk-delegate/v1"
HYBRID_ID_PREFIX = b"vana.drk.delegate-hybrid.v1"
HYBRID_INFO_PREFIX = b"vana-drk-hybrid/v1"
EK_LEN, KEM_CT_LEN, SS_LEN = 1184, 1088, 32


def mlkem768():
    from kyber_py.ml_kem import ML_KEM_768
    return ML_KEM_768


def mlkem_keygen(seed64: bytes):
    """FIPS 203 ML-KEM.KeyGen_internal(d, z) with seed = d || z (pinned item 20)."""
    assert len(seed64) == 64
    ek, dk = mlkem768()._keygen_internal(seed64[:32], seed64[32:])
    assert len(ek) == EK_LEN and len(dk) == 2400
    return ek, dk


def mlkem_encaps(ek: bytes, m32: bytes):
    """FIPS 203 ML-KEM.Encaps_internal(ek, m) -> (kemCt, ss2). kyber-py returns (K, c)
    and performs the FIPS 203 type + modulus check on ek inside K-PKE.Encrypt."""
    assert len(ek) == EK_LEN and len(m32) == 32
    ss, ct = mlkem768()._encaps_internal(ek, m32)
    assert len(ct) == KEM_CT_LEN and len(ss) == SS_LEN
    return ct, ss


def mlkem_decaps(dk: bytes, ct: bytes) -> bytes:
    return mlkem768()._decaps_internal(dk, ct)


def mlkem_crosscheck_openssl(seed64: bytes, ek: bytes, kem_ct: bytes, ss2: bytes) -> bool:
    """Second ML-KEM implementation (OpenSSL via `cryptography`): seed d||z must give the
    same ek, and OpenSSL decapsulation of kyber-py's ciphertext must give the same ss2.
    Returns False if this cryptography build has no ML-KEM."""
    try:
        from cryptography.hazmat.primitives.asymmetric import mlkem
        from cryptography.hazmat.primitives import serialization as ser
    except ImportError:
        return False
    sk = mlkem.MLKEM768PrivateKey.from_seed_bytes(seed64)
    assert sk.public_key().public_bytes(ser.Encoding.Raw, ser.PublicFormat.Raw) == ek
    assert sk.decapsulate(kem_ct) == ss2
    return True


def hybrid_id(pub65: bytes, kem_pub: bytes) -> bytes:
    assert len(pub65) == 65 and pub65[0] == 0x04 and len(kem_pub) == EK_LEN
    return keccak(HYBRID_ID_PREFIX + pub65 + kem_pub)


def hybrid_kek(ss1: bytes, ss2: bytes, e65: bytes, kem_ct: bytes, pub65: bytes, kem_pub: bytes):
    info = HYBRID_INFO_PREFIX + e65 + kem_ct + pub65 + kem_pub
    assert len(info) == 18 + 65 + 1088 + 65 + 1184
    return hkdf_sha256(ss1 + ss2, b"vana", info), info


def hybrid_wrap(pub65, kem_pub, plaintext, aad, ephem_priv, encaps_seed):
    """Spec 4.4 delegate-hybrid / pinned item 19, with fixed ephemeral key and encaps seed."""
    VerifyingKey.from_string(pub65, curve=SECP256k1)  # holder point must be valid
    e65 = pub_uncompressed(ephem_priv)
    ss1 = ecdh_x(pub65, ephem_priv)
    kem_ct, ss2 = mlkem_encaps(kem_pub, encaps_seed)
    kek, info = hybrid_kek(ss1, ss2, e65, kem_ct, pub65, kem_pub)
    box = aes_gcm_encrypt(kek, b"\x00" * 12, plaintext, aad)
    ct = e65 + kem_ct + box
    return {"e65": e65, "ss1": ss1, "kemCt": kem_ct, "ss2": ss2, "kek": kek, "info": info,
            "box": box, "ct": ct}


def hybrid_unwrap(priv: bytes, dk: bytes, pub65: bytes, kem_pub: bytes, ct: bytes, aad: bytes) -> bytes:
    assert len(ct) == 65 + KEM_CT_LEN + 88 + 16
    e65, kem_ct, box = ct[:65], ct[65:65 + KEM_CT_LEN], ct[65 + KEM_CT_LEN:]
    assert e65[0] == 0x04
    VerifyingKey.from_string(e65, curve=SECP256k1)
    ss1 = ecdh_x(e65, priv)
    ss2 = mlkem_decaps(dk, kem_ct)
    kek, _ = hybrid_kek(ss1, ss2, e65, kem_ct, pub65, kem_pub)
    return aes_gcm_decrypt(kek, b"\x00" * 12, box, aad)


def stage2(out, inp1, owner, owner20, owner_priv, drk, drk_id, drk_id16, code_nonce, code_ct,
           domain, ks_types, ks_type_str):
    with open(INPUTS_STAGE2) as f:
        inp = json.load(f)
    inp = {**inp, "ownerAddress": owner}  # placeholder -> derived address, as in Stage 1
    # Stage 2 inputs are a superset of Stage 1's; every shared value must agree.
    for k, v in inp1.items():
        if k != "_comment":
            assert inp[k] == v, k
    out["inputsStage2"] = inp

    def aad_for(kind: str, wid: str) -> bytes:
        return f"vana-drk-wrap/v1|{owner}|{drk_id}|{kind}|{wid}".encode()

    delegate_pt = DELEGATE_PREFIX + owner20 + drk_id16 + drk
    assert len(delegate_pt) == 88

    def check_pt(pt: bytes):
        assert pt[:20] == DELEGATE_PREFIX and pt[20:40] == owner20 and pt[40:56] == drk_id16
        return pt[56:]

    # S1. delegate.server: record wrap with ctHash; ct travels separately ---------
    server_priv = key_from_index(inp["serverKeyIndex"])
    server_pub = pub_uncompressed(server_priv)
    server_did = keccak(b"vana.drk.delegate.v1" + server_pub)
    enc = ecies_encrypt(server_pub, delegate_pt, key_from_index(inp["eciesEphemeralKeyIndex"]), unhex(inp["eciesIv16"]))
    assert len(enc["wire"]) == 209
    assert check_pt(ecies_decrypt(server_priv, enc["wire"])) == drk
    server_ct_hash = sha256(enc["wire"])
    server_record = {"kind": "delegate", "id": hx(server_did), "role": "server",
                     "label": inp["serverLabel"], "pub": hx(server_pub), "ctHash": hx(server_ct_hash)}
    out["s2_1_delegateServer"] = {
        "wrap": server_record,
        "ct": hx(enc["wire"]),
        "ctLength": len(enc["wire"]),
        "ctHash": hx(server_ct_hash),
        "eciesEphemeralKeyIndex": inp["eciesEphemeralKeyIndex"],
        "eciesEphemeralPublicKey": hx(enc["ephemPublicKey"]),
        "eciesIv16": hx(enc["iv"]),
        "plaintext": hx(delegate_pt),
    }

    # S2. delegate-hybrid KRS wrap ----------------------------------------------
    krs_priv = key_from_index(inp["krsKeyIndex"])
    krs_pub = pub_uncompressed(krs_priv)
    krs_kem_seed = unhex(inp["krsKemSeed64"])
    krs_ek, krs_dk = mlkem_keygen(krs_kem_seed)
    krs_hid = hybrid_id(krs_pub, krs_ek)
    hyb_eph = key_from_index(inp["hybridEphemeralKeyIndex"])
    krs_aad = aad_for("delegate-hybrid", hx(krs_hid))
    hw = hybrid_wrap(krs_pub, krs_ek, delegate_pt, krs_aad, hyb_eph, unhex(inp["krsWrapEncapsSeed32"]))
    assert len(hw["ct"]) == 1257
    assert mlkem_decaps(krs_dk, hw["kemCt"]) == hw["ss2"]
    krs_openssl = mlkem_crosscheck_openssl(krs_kem_seed, krs_ek, hw["kemCt"], hw["ss2"])
    assert check_pt(hybrid_unwrap(krs_priv, krs_dk, krs_pub, krs_ek, hw["ct"], krs_aad)) == drk
    # negatives: wrong AAD id, altered kemCt (implicit rejection -> GCM tag fails)
    for bad_ct, bad_aad in ((hw["ct"], aad_for("delegate-hybrid", "00" * 32)),
                            (hw["ct"][:70] + bytes([hw["ct"][70] ^ 1]) + hw["ct"][71:], krs_aad)):
        try:
            hybrid_unwrap(krs_priv, krs_dk, krs_pub, krs_ek, bad_ct, bad_aad)
            raise AssertionError("hybrid unwrap accepted a bad input")
        except Exception as e:  # cryptography InvalidTag
            assert type(e).__name__ == "InvalidTag", e
    krs_ct_hash = sha256(hw["ct"])
    krs_record = {"kind": "delegate-hybrid", "id": hx(krs_hid), "role": "krs", "label": inp["krsLabel"],
                  "pub": hx(krs_pub), "kemPub": hx(krs_ek), "ctHash": hx(krs_ct_hash)}
    out["s2_2_delegateHybridKrs"] = {
        "krsPublicKey": hx(krs_pub),
        "krsKemSeed64": hx(krs_kem_seed),
        "kemPub": hx(krs_ek),
        "kemPubLength": len(krs_ek),
        "kemDkSha256": hx(sha256(krs_dk)),
        "idPreimagePrefix": HYBRID_ID_PREFIX.decode(),
        "id": hx(krs_hid),
        "hybridEphemeralKeyIndex": inp["hybridEphemeralKeyIndex"],
        "ephemPub65": hx(hw["e65"]),
        "ss1": hx(hw["ss1"]),
        "encapsSeed32": hx(unhex(inp["krsWrapEncapsSeed32"])),
        "kemCt": hx(hw["kemCt"]),
        "ss2": hx(hw["ss2"]),
        "hkdfIkm": hx(hw["ss1"] + hw["ss2"]),
        "hkdfSalt": "vana",
        "hkdfInfoSha256": hx(sha256(hw["info"])),
        "hkdfInfoLength": len(hw["info"]),
        "kek": hx(hw["kek"]),
        "gcmNonce": "00" * 12,
        "aad": krs_aad.decode(),
        "plaintext": hx(delegate_pt),
        "gcmBox": hx(hw["box"]),
        "ct": hx(hw["ct"]),
        "ctLength": len(hw["ct"]),
        "ctHash": hx(krs_ct_hash),
        "owner": owner,
        "drkId": drk_id,
        "wrap": krs_record,
    }

    # S3. release response ct -------------------------------------------------------
    rel_priv = key_from_index(inp["releaseEphemeralKeyIndex"])
    rel_pub = pub_uncompressed(rel_priv)
    dev_kem_seed = unhex(inp["deviceKemSeed64"])
    dev_ek, dev_dk = mlkem_keygen(dev_kem_seed)
    rel_id = hybrid_id(rel_pub, dev_ek)
    rel_aad = aad_for("delegate-hybrid", hx(rel_id))
    rel_sender_eph = key_from_index(inp["releaseSenderEphemeralKeyIndex"])
    assert rel_sender_eph != hyb_eph  # 4.4: never reuse an ephemeral key across two wraps
    rw = hybrid_wrap(rel_pub, dev_ek, delegate_pt, rel_aad, rel_sender_eph, unhex(inp["releaseEncapsSeed32"]))
    assert rw["e65"] != hw["e65"]
    assert len(rw["ct"]) == 1257
    assert check_pt(hybrid_unwrap(rel_priv, dev_dk, rel_pub, dev_ek, rw["ct"], rel_aad)) == drk
    dev_openssl = mlkem_crosscheck_openssl(dev_kem_seed, dev_ek, rw["kemCt"], rw["ss2"])
    print("ML-KEM cross-check against OpenSSL:", "passed" if (krs_openssl and dev_openssl) else "SKIPPED (no mlkem)")
    out["s2_3_releaseResponse"] = {
        "ephemeralPub": hx(rel_pub),
        "deviceKemSeed64": hx(dev_kem_seed),
        "ephemeralKemPub": hx(dev_ek),
        "id": hx(rel_id),
        "aad": rel_aad.decode(),
        "releaseSenderEphemeralKeyIndex": inp["releaseSenderEphemeralKeyIndex"],
        "ephemPub65": hx(rw["e65"]),
        "ss1": hx(rw["ss1"]),
        "encapsSeed32": hx(unhex(inp["releaseEncapsSeed32"])),
        "kemCt": hx(rw["kemCt"]),
        "ss2": hx(rw["ss2"]),
        "kek": hx(rw["kek"]),
        "gcmBox": hx(rw["box"]),
        "ct": hx(rw["ct"]),
        "ctLength": len(rw["ct"]),
        "ctSha256": hx(sha256(rw["ct"])),
    }

    # S4. key_state v2: code wrap then KRS hybrid wrap -------------------------------
    root_ver = inp["rootVer"]
    key_state = {
        "v": 1,
        "owner": owner,
        "rootVer": root_ver,
        "drkId": drk_id,
        "streamRoot": inp["streamRoot"],
        "createdAt": inp["createdAt"],
        "wraps": [
            {"kind": "factor:code", "id": "code", "nonce": hx(code_nonce), "ct": hx(code_ct)},
            krs_record,
        ],
    }
    ks_jcs = jcs.canonicalize(key_state)
    ks_hash = sha256(ks_jcs)
    ks_sig = eip712_sign(owner_priv, {"types": ks_types, "primaryType": "KeyState", "domain": domain,
                                      "message": {"owner": owner, "rootVer": root_ver, "keyStateHash": ks_hash}})
    md, ds, hs = manual_eip712_digest(domain, "KeyState", ks_type_str,
                                      owner20.rjust(32, b"\x00") + root_ver.to_bytes(32, "big") + ks_hash)
    assert hx(md) == ks_sig["digest"] and hx(hs) == ks_sig["hashStruct"]
    assert Account.recover_message(ks_sig["_signable"], signature=unhex(ks_sig["signature"])).lower() == owner
    del ks_sig["_signable"]
    out["s2_4_keyStateV2"] = {
        "record": key_state,
        "jcs": ks_jcs.decode(),
        "jcsBytes": hx(ks_jcs),
        "keyStateHash": hx(ks_hash),
        "eip712": {
            "domain": domain,
            "typeString": ks_type_str,
            "message": {"owner": owner, "rootVer": root_ver, "keyStateHash": "0x" + hx(ks_hash)},
            **ks_sig,
        },
        "putBody": {
            "keyState": key_state,
            "signature": ks_sig["signature"],
            "delegateCiphertexts": {hx(krs_hid): hx(hw["ct"])},
        },
    }

    # S5. ReleaseChallenge v2 (drk-spec item 16, deviceKeysId revision) ----------------
    # The two device keys enter the typed data only through deviceKeysId, a bytes32 commitment
    # keccak256("vana.drk.delegate-hybrid.v1" || ephemeralPub65 || ephemeralKemPub1184). The
    # earlier two-key type (bytes ephemeralPub, bytes ephemeralKemPub) is withdrawn by item 16.
    rel_nonce = unhex(inp["releaseNonce16"])
    rel_exp = inp["releaseExp"]
    assert len(rel_pub) == 65 and rel_pub[0] == 0x04 and len(dev_ek) == EK_LEN
    device_keys_id = keccak(b"vana.drk.delegate-hybrid.v1" + rel_pub + dev_ek)  # recomputed inline
    assert len(device_keys_id) == 32
    assert device_keys_id == rel_id  # item 16: "the same 32 bytes as the release response id"
    rc_types = {
        "EIP712Domain": ks_types["EIP712Domain"],
        "ReleaseChallenge": [
            {"name": "owner", "type": "address"},
            {"name": "rootVer", "type": "uint64"},
            {"name": "delegateId", "type": "bytes32"},
            {"name": "nonce", "type": "bytes16"},
            {"name": "exp", "type": "uint64"},
            {"name": "deviceKeysId", "type": "bytes32"},
        ],
    }
    rc_msg = {"owner": owner, "rootVer": root_ver, "delegateId": krs_hid, "nonce": rel_nonce,
              "exp": rel_exp, "deviceKeysId": device_keys_id}
    rc_sig = eip712_sign(owner_priv, {"types": rc_types, "primaryType": "ReleaseChallenge",
                                      "domain": domain, "message": rc_msg})
    rc_type_str = ("ReleaseChallenge(address owner,uint64 rootVer,bytes32 delegateId,bytes16 nonce,"
                   "uint64 exp,bytes32 deviceKeysId)")
    rc_fields = (owner20.rjust(32, b"\x00") + root_ver.to_bytes(32, "big") + krs_hid
                 + rel_nonce.ljust(32, b"\x00") + rel_exp.to_bytes(32, "big")
                 + device_keys_id)  # bytes32: the raw word, not hashed again
    assert len(rc_fields) == 6 * 32
    md, ds, hs = manual_eip712_digest(domain, "ReleaseChallenge", rc_type_str, rc_fields)
    assert hx(md) == rc_sig["digest"] and hx(hs) == rc_sig["hashStruct"]
    assert Account.recover_message(rc_sig["_signable"], signature=unhex(rc_sig["signature"])).lower() == owner
    # Swapping either device key changes deviceKeysId and so the digest (item 16 verifier check).
    other_ek, _ = mlkem_keygen(bytes(64))
    swapped = keccak(b"vana.drk.delegate-hybrid.v1" + rel_pub + other_ek)
    _, _, hs_swapped = manual_eip712_digest(domain, "ReleaseChallenge", rc_type_str,
                                            rc_fields[:160] + swapped)
    assert hs_swapped != hs
    del rc_sig["_signable"]
    out["s2_5_releaseChallengeV2"] = {
        "deviceKeysId": hx(device_keys_id),
        "deviceKeysIdPreimage": "vana.drk.delegate-hybrid.v1 || ephemeralPub65 || ephemeralKemPub1184"
                                " (keys in s2_3_releaseResponse)",
        "eip712": {
            "domain": domain,
            "typeString": rc_type_str,
            "typeHash": hx(keccak(text=rc_type_str)),
            "message": {
                "owner": owner,
                "rootVer": root_ver,
                "delegateId": "0x" + hx(krs_hid),
                "nonce": "0x" + hx(rel_nonce),
                "exp": rel_exp,
                "deviceKeysId": "0x" + hx(device_keys_id),
            },
            "encodedFields": hx(rc_fields),
            **rc_sig,
        },
    }


# --------------------------------------------------------------------------
# Stage 3 (drk-spec 2026-12-14): items 12, 13, 15, 17, 21, 25
# --------------------------------------------------------------------------
HYBRID_CT_LEN = 65 + KEM_CT_LEN + 88 + 16  # 1257


def validate_wrap_ids_and_ciphertexts(record: dict, delegate_cts: dict, stored_pairs: set):
    """The tail of the item 15 code order, after the schema and 4.6 checks the reference does not
    model: WRAP_ID_MISMATCH, DUPLICATE_WRAP_ID, then item 21's codes, each run over every entry
    before the next. Returns the first code, or None."""
    for w in record["wraps"]:
        if w["kind"] == "delegate":
            if w["id"] != hx(keccak(b"vana.drk.delegate.v1" + unhex(w["pub"]))):
                return "WRAP_ID_MISMATCH"
        elif w["kind"] == "delegate-hybrid":
            if w["id"] != hx(keccak(HYBRID_ID_PREFIX + unhex(w["pub"]) + unhex(w["kemPub"]))):
                return "WRAP_ID_MISMATCH"
    ids = [w["id"] for w in record["wraps"]]
    if len(ids) != len(set(ids)):
        return "DUPLICATE_WRAP_ID"
    hybrid = {w["id"]: w["ctHash"] for w in record["wraps"] if w["kind"] == "delegate-hybrid"}
    entries = dict(delegate_cts or {})
    # an entry whose (id, ctHash) pair is already stored is accepted and ignored
    entries = {k: v for k, v in entries.items() if not (k in hybrid and (k, hybrid[k]) in stored_pairs)}
    if any(k not in hybrid for k in entries):
        return "CIPHERTEXT_NOT_ALLOWED"
    if any(len(v) != 2 * HYBRID_CT_LEN for v in entries.values()):
        return "CIPHERTEXT_LENGTH"
    for k, v in entries.items():
        if v != v.lower() or any(c not in "0123456789abcdef" for c in v) or hx(sha256(bytes.fromhex(v))) != hybrid[k]:
            return "CIPHERTEXT_MISMATCH"
    for k, h in hybrid.items():
        if (k, h) not in stored_pairs and k not in entries:
            return "CIPHERTEXT_MISSING"
    return None


DELIVERY_V2_FIELDS = ["v", "userPsId", "epoch", "enclaveAddress", "ownerAddress", "drkId", "drk",
                      "streamRoot", "issuedAt", "capsule"]
SUBMISSION_V2_FIELDS = ["userPsId", "epoch", "enclaveAddress", "ciphertext", "envelopeVersion", "drkId"]


def parse_drk_delivery_v2(text: str, record_drk_id: str) -> bytes:
    """Item 17 reader checks the reference can compute: strict key set, drkId(drk) == drkId field
    (BINDING_MISMATCH), then item 25 against the signed record."""
    obj = json.loads(text)
    required = [k for k in DELIVERY_V2_FIELDS if k != "capsule"]
    if set(obj) - set(DELIVERY_V2_FIELDS) or any(k not in obj for k in required) or obj["v"] != 2:
        raise ValueError("SCHEMA_INVALID")
    if not obj["drk"].startswith("0x") or len(obj["drkId"]) != 32 or obj["drkId"] != obj["drkId"].lower():
        raise ValueError("SCHEMA_INVALID")
    drk = unhex(obj["drk"])
    if drk_id_of(drk) != obj["drkId"]:
        raise BindingMismatch("BINDING_MISMATCH")
    return accept_drk(drk, record_drk_id)


def stage3(out, owner, owner20, drk, drk_id, drk_id16):
    checks = canonical_json_self_checks()

    # item 13: the reference's own canonicalizer reproduces every key_state JCS byte for byte
    for k in ("8_keyState", "8b_keyStateRealCodeWrap", "s2_4_keyStateV2"):
        assert canonical_json(out[k]["record"]).decode() == out[k]["jcs"], k
        assert parse_record_text(out[k]["jcs"]) == out[k]["record"]
    checks.append("jcs: own canonicalizer == every key_state jcs vector")

    # item 15 / 12: wrap ids of the existing vectors
    server = out["s2_1_delegateServer"]["wrap"]
    krs = out["s2_2_delegateHybridKrs"]["wrap"]
    assert server["id"] == hx(keccak(b"vana.drk.delegate.v1" + unhex(server["pub"])))
    assert out["7_delegateWrap"]["serverDelegateId"] == server["id"]
    assert krs["id"] == hx(keccak(HYBRID_ID_PREFIX + unhex(krs["pub"]) + unhex(krs["kemPub"])))
    assert len(unhex(krs["pub"])) == 65 and len(unhex(krs["kemPub"])) == 1184
    checks.append("wrap id: delegate id == keccak('vana.drk.delegate.v1'||pub65) (s2_1)")
    checks.append("wrap id: hybrid id == keccak('vana.drk.delegate-hybrid.v1'||pub65||kemPub1184) (s2_2)")

    # item 19 / 21: hybrid ciphertext length
    for k in ("s2_2_delegateHybridKrs", "s2_3_releaseResponse"):
        assert len(unhex(out[k]["ct"])) == HYBRID_CT_LEN == 1257 and out[k]["ctLength"] == 1257
    checks.append("hybrid ct is exactly 1257 bytes (KRS wrap, release response)")

    # validator tail over the s2_4 PUT body, plus one negative per code
    body = out["s2_4_keyStateV2"]["putBody"]
    rec, cts = body["keyState"], body["delegateCiphertexts"]
    pair = (krs["id"], krs["ctHash"])
    assert validate_wrap_ids_and_ciphertexts(rec, cts, set()) is None
    assert validate_wrap_ids_and_ciphertexts(rec, {}, {pair}) is None          # stored, map empty
    assert validate_wrap_ids_and_ciphertexts(rec, cts, {pair}) is None         # retried PUT
    rec3 = {**rec, "wraps": rec["wraps"] + [server]}                           # plus a server wrap
    assert validate_wrap_ids_and_ciphertexts(rec3, cts, set()) is None
    bad_server = {**server, "id": "00" * 32}
    assert validate_wrap_ids_and_ciphertexts({**rec, "wraps": rec["wraps"] + [bad_server]}, cts, set()) == "WRAP_ID_MISMATCH"
    bad_krs = {**krs, "kemPub": hx(mlkem_keygen(bytes(64))[0])}
    assert validate_wrap_ids_and_ciphertexts({**rec, "wraps": [rec["wraps"][0], bad_krs]}, cts, set()) == "WRAP_ID_MISMATCH"
    assert validate_wrap_ids_and_ciphertexts({**rec, "wraps": rec["wraps"] + [krs]}, cts, set()) == "DUPLICATE_WRAP_ID"
    ct = cts[krs["id"]]
    assert validate_wrap_ids_and_ciphertexts(rec, {**cts, server["id"]: ct}, set()) == "CIPHERTEXT_NOT_ALLOWED"
    short = ct[:-2]  # 1256 bytes; record it under a ctHash that matches so only the length fails
    rec_short = {**rec, "wraps": [rec["wraps"][0], {**krs, "ctHash": hx(sha256(unhex(short)))}]}
    assert validate_wrap_ids_and_ciphertexts(rec_short, {krs["id"]: short}, set()) == "CIPHERTEXT_LENGTH"
    assert validate_wrap_ids_and_ciphertexts(rec, {krs["id"]: ct[:-2] + "00"}, set()) == "CIPHERTEXT_MISMATCH"
    assert validate_wrap_ids_and_ciphertexts(rec, {krs["id"]: ct.upper()}, set()) == "CIPHERTEXT_MISMATCH"
    assert validate_wrap_ids_and_ciphertexts(rec, {}, set()) == "CIPHERTEXT_MISSING"
    checks.append("validator tail: WRAP_ID_MISMATCH, DUPLICATE_WRAP_ID, CIPHERTEXT_NOT_ALLOWED/LENGTH/MISMATCH/MISSING")

    # item 25: key acceptance after every unwrap path the reference has
    rec_drk_id = rec["drkId"]
    assert rec_drk_id == drk_id
    for k in ("s2_1_delegateServer", "s2_2_delegateHybridKrs"):
        pt = unhex(out[k]["plaintext"])
        assert pt[40:56] == drk_id16
        assert accept_drk(pt[56:], rec_drk_id) == drk
    assert accept_drk(drk, rec_drk_id, held=drk) == drk
    other = bytes(range(32, 64))
    forged_pt = DELEGATE_PREFIX + owner20 + drk_id16 + other  # writer's label says the record drkId
    for args in ((forged_pt[56:], rec_drk_id), (drk, rec_drk_id, other)):
        try:
            accept_drk(*args)
            raise AssertionError("accept_drk accepted a mislabelled or replacement key")
        except BindingMismatch:
            pass
    checks.append("item 25: drkId(drk) == signed record drkId; mislabelled key and replacement refused")

    # item 17: DrkDelivery v2 and its sealed-secret submission. The reference has no inputs for
    # userPsId, epoch, enclaveAddress or issuedAt, and the ciphertext is randomized ECIES, so only
    # the field sets and order, envelopeVersion and drkId are emitted.
    probe = {"v": 2, "userPsId": "u", "epoch": 1, "enclaveAddress": "0x" + "00" * 20,
             "ownerAddress": owner, "drkId": drk_id, "drk": "0x" + hx(drk), "streamRoot": rec["streamRoot"],
             "issuedAt": "2026-12-02T10:00:00Z"}
    assert list(probe) == DELIVERY_V2_FIELDS[:-1]
    assert parse_drk_delivery_v2(json.dumps(probe, separators=(",", ":")), rec_drk_id) == drk
    for bad, code in (({**probe, "drk": "0x" + hx(other)}, BindingMismatch),
                      ({**probe, "extra": 1}, ValueError)):
        try:
            parse_drk_delivery_v2(json.dumps(bad), rec_drk_id)
            raise AssertionError("delivery accepted")
        except code:
            pass
    submission_drk_id = probe["drkId"]
    assert submission_drk_id == drk_id_of(drk) == rec_drk_id and len(submission_drk_id) == 32
    checks.append("item 17: delivery drkId == drkId(drk) == key_state drkId; foreign drk and unknown key refused")

    out["s3_drkDeliveryV2"] = {
        "_scope": "field order and drkId only: no inputs pin userPsId, epoch, enclaveAddress or "
                  "issuedAt, and the submission ciphertext is randomized ECIES to the enclave key",
        "plaintextFieldOrder": DELIVERY_V2_FIELDS[:-1] + ["capsule?"],
        "plaintextSerialization": "JSON.stringify (not JCS)",
        "v": 2,
        "ownerAddress": owner,
        "drkId": drk_id,
        "drk": "0x" + hx(drk),
        "streamRoot": rec["streamRoot"],
        "submission": {
            "fieldOrder": SUBMISSION_V2_FIELDS,
            "envelopeVersion": 2,
            "drkId": drk_id,
            "drkIdSource": "the delivery's drkId; must equal the drkId of the owner's signed key_state record",
        },
    }
    out["s3_selfChecks"] = checks


# --------------------------------------------------------------------------
def main() -> None:
    with open(INPUTS) as f:
        inp = json.load(f)

    owner_priv = key_from_index(inp["ownerKeyIndex"])
    owner = address_of(owner_priv)  # 0x-prefixed lowercase hex (4.1), derived from key 1
    inp = {**inp, "ownerAddress": owner}  # replace the "<derived ...>" placeholder in the copy
    owner20 = unhex(owner)

    drk = unhex(inp["drk"])
    assert len(drk) == 32
    out: dict = {"_source": "ref.py (independent Python reference, spec.md 4.1-4.10)", "inputs": inp}

    # 1. drkId ---------------------------------------------------------------
    drk_id16 = sha256(b"vana-drk-id/v1" + drk)[:16]
    drk_id = hx(drk_id16)
    out["1_drkId"] = {
        "preimage": hx(b"vana-drk-id/v1" + drk),
        "sha256Full": hx(sha256(b"vana-drk-id/v1" + drk)),
        "drkId": drk_id,
    }

    # 2. scopeKey -------------------------------------------------------------
    scope = inp["scope"]
    scope_key = hkdf_sha256(drk, b"vana", ("scope:" + scope).encode())
    out["2_scopeKey"] = {"scope": scope, "info": "scope:" + scope, "salt": "vana", "scopeKey": hx(scope_key),
                         "openpgpPassword": hx(scope_key)}

    # 3. frames ---------------------------------------------------------------
    magic = bytes([0x56, 0x44, 0x4B, 0x01])
    frame_pgp = magic + bytes([0x00]) + drk_id16 + b"\x00\x00\x00"
    frame_stream = magic + bytes([0x01]) + drk_id16 + b"\x00\x00\x00"
    assert len(frame_pgp) == 24 and len(frame_stream) == 24
    inner = unhex(inp["frameInnerSample"])
    out["3_frame"] = {
        "openpgpFrame": hx(frame_pgp),
        "streamFrame": hx(frame_stream),
        "framedOpenpgpObject": hx(frame_pgp + inner),
        "framedStreamObject": hx(frame_stream + inner),
        "frameLength": 24,
    }

    # 4. common AAD -----------------------------------------------------------
    def aad_for(kind: str, wid: str) -> bytes:
        return f"vana-drk-wrap/v1|{owner}|{drk_id}|{kind}|{wid}".encode()

    aad_code = aad_for("factor:code", "code")
    aad_legacy = aad_for("legacy-v1", "legacy-v1")
    out["4_aad"] = {
        "factor:code": {"string": aad_code.decode(), "bytes": hx(aad_code)},
        "legacy-v1": {"string": aad_legacy.decode(), "bytes": hx(aad_legacy)},
    }

    # 5. recovery code wrap -----------------------------------------------------
    code16 = unhex(inp["code16"])
    code_nonce = unhex(inp["codeNonce12"])
    code_b32 = crockford_encode(code16)
    assert len(code_b32) == 26
    assert crockford_decode(group4(code_b32).lower(), 16) == code16
    code_salt = sha256(f"vana-drk-code/v1|{owner}|{drk_id}".encode())[:16]
    kek = argon2id(code16, code_salt)
    # cross-check with a second Argon2id implementation (cryptography/OpenSSL)
    kek2 = CryptoArgon2id(salt=code_salt, length=32, iterations=3, lanes=1, memory_cost=32 * 1024).derive(code16)
    assert kek == kek2, "argon2 implementations disagree"
    code_ct = aes_gcm_encrypt(kek, code_nonce, drk, aad_code)
    assert aes_gcm_decrypt(kek, code_nonce, code_ct, aad_code) == drk
    out["5_codeWrap"] = {
        "code16": hx(code16),
        "crockfordAlphabet": CROCKFORD,
        "codeDisplay": group4(code_b32),
        "codeCompact": code_b32,
        "saltPreimage": f"vana-drk-code/v1|{owner}|{drk_id}",
        "codeSalt": hx(code_salt),
        "argon2": {"type": "id", "version": "0x13", "memoryKiB": 32 * 1024, "iterations": 3, "parallelism": 1, "outLen": 32},
        "kek": hx(kek),
        "nonce": hx(code_nonce),
        "aad": aad_code.decode(),
        "ct": hx(code_ct),
        "ctOnly": hx(code_ct[:-16]),
        "tag": hx(code_ct[-16:]),
        "wrap": {"kind": "factor:code", "id": "code", "nonce": hx(code_nonce), "ct": hx(code_ct)},
    }

    # 6. legacy signature + capsule -------------------------------------------
    msg = inp["legacyMasterKeyMessage"]
    signed = Account.sign_message(encode_defunct(text=msg), private_key=owner_priv)
    sig65 = bytes(signed.signature)
    assert len(sig65) == 65 and sig65[64] in (27, 28)
    assert Account.recover_message(encode_defunct(text=msg), signature=sig65).lower() == owner
    capsule_nonce = unhex(inp["capsuleNonce12"])
    capsule_key = hkdf_sha256(drk, b"vana", b"capsule:legacy-v1")
    capsule_ct = aes_gcm_encrypt(capsule_key, capsule_nonce, sig65, aad_legacy)
    assert aes_gcm_decrypt(capsule_key, capsule_nonce, capsule_ct, aad_legacy) == sig65
    out["6_legacyCapsule"] = {
        "message": msg,
        "eip191Digest": hx(signed.message_hash),
        "signature": "0x" + hx(sig65),
        "v": sig65[64],
        # legacy scope key: the existing deriveScopeKey over the raw 65-byte signature (spec 4.3:
        # "with a 32-byte input instead of a 65-byte one"; item 5/6: raw, un-normalised bytes)
        "legacyScopeKey": hx(hkdf_sha256(sig65, b"vana", ("scope:" + inp["scope"]).encode())),
        "capsuleKeyInfo": "capsule:legacy-v1",
        "capsuleKey": hx(capsule_key),
        "nonce": hx(capsule_nonce),
        "aad": aad_legacy.decode(),
        "ct": hx(capsule_ct),
        "ctOnly": hx(capsule_ct[:-16]),
        "tag": hx(capsule_ct[-16:]),
        "wrap": {"kind": "legacy-v1", "id": "legacy-v1", "nonce": hx(capsule_nonce), "ct": hx(capsule_ct)},
    }

    # 7. delegate wrap --------------------------------------------------------
    server_priv = key_from_index(inp["serverKeyIndex"])
    krs_priv = key_from_index(inp["krsKeyIndex"])
    server_pub = pub_uncompressed(server_priv)
    krs_pub = pub_uncompressed(krs_priv)
    # cross-check pubkeys with eth-keys
    assert server_pub == b"\x04" + eth_keys.PrivateKey(server_priv).public_key.to_bytes()
    assert krs_pub == b"\x04" + eth_keys.PrivateKey(krs_priv).public_key.to_bytes()

    def delegate_id(pub65: bytes) -> bytes:
        return keccak(b"vana.drk.delegate.v1" + pub65)

    server_did = delegate_id(server_pub)
    krs_did = delegate_id(krs_pub)
    delegate_pt = b"vana-drk-delegate/v1" + owner20 + drk_id16 + drk
    assert len(delegate_pt) == 20 + 20 + 16 + 32
    ephem_priv = key_from_index(inp["eciesEphemeralKeyIndex"])
    iv = unhex(inp["eciesIv16"])
    enc = ecies_encrypt(server_pub, delegate_pt, ephem_priv, iv)
    assert ecies_decrypt(server_priv, enc["wire"]) == delegate_pt
    # negative: wrong key must fail the MAC
    try:
        ecies_decrypt(krs_priv, enc["wire"])
        raise AssertionError("ECIES decrypt with the wrong key did not fail")
    except ValueError:
        pass
    out["7_delegateWrap"] = {
        "serverPublicKey": hx(server_pub),
        "serverAddress": eth_keys.PrivateKey(server_priv).public_key.to_checksum_address().lower(),
        "serverDelegateId": hx(server_did),
        "krsPublicKey": hx(krs_pub),
        "krsAddress": eth_keys.PrivateKey(krs_priv).public_key.to_checksum_address().lower(),
        "krsDelegateId": hx(krs_did),
        "delegateIdPreimagePrefix": "vana.drk.delegate.v1",
        "plaintext": hx(delegate_pt),
        "plaintextLength": len(delegate_pt),
        "ecies": {
            "ephemeralKeyIndex": inp["eciesEphemeralKeyIndex"],
            "ephemeralPublicKey": hx(enc["ephemPublicKey"]),
            "iv": hx(iv),
            "sharedSecretX": hx(enc["sharedX"]),
            "encKey": hx(enc["encKey"]),
            "macKey": hx(enc["macKey"]),
            "ciphertext": hx(enc["ciphertext"]),
            "ciphertextLength": len(enc["ciphertext"]),
            "mac": hx(enc["mac"]),
            "wire": hx(enc["wire"]),
            "wireLength": len(enc["wire"]),
        },
        "wrap": {
            "kind": "delegate",
            "id": hx(server_did),
            "role": "server",
            "label": "",
            "pub": hx(server_pub),
            "ct": hx(enc["wire"]),
        },
    }

    # 8. key_state -------------------------------------------------------------
    root_ver = inp["rootVer"]
    key_state = {
        "v": 1,
        "owner": owner,
        "rootVer": root_ver,
        "drkId": drk_id,
        "streamRoot": inp["streamRoot"],
        "createdAt": inp["createdAt"],
        "wraps": [{"kind": "factor:code", "id": "code", "nonce": hx(code_nonce), "ct": "00"}],
    }
    ks_jcs = jcs.canonicalize(key_state)
    ks_hash = sha256(ks_jcs)
    domain = {
        "name": inp["domain"]["name"],
        "version": inp["domain"]["version"],
        "chainId": inp["chainId"],
        "verifyingContract": inp["verifyingContract"],
    }
    ks_types = {
        "EIP712Domain": [
            {"name": "name", "type": "string"},
            {"name": "version", "type": "string"},
            {"name": "chainId", "type": "uint256"},
            {"name": "verifyingContract", "type": "address"},
        ],
        "KeyState": [
            {"name": "owner", "type": "address"},
            {"name": "rootVer", "type": "uint64"},
            {"name": "keyStateHash", "type": "bytes32"},
        ],
    }
    ks_msg = {"owner": owner, "rootVer": root_ver, "keyStateHash": ks_hash}
    ks_sig = eip712_sign(owner_priv, {"types": ks_types, "primaryType": "KeyState", "domain": domain, "message": ks_msg})
    # manual digest cross-check
    ks_type_str = "KeyState(address owner,uint64 rootVer,bytes32 keyStateHash)"
    ks_fields = owner20.rjust(32, b"\x00") + root_ver.to_bytes(32, "big") + ks_hash
    md, ds, hs = manual_eip712_digest(domain, "KeyState", ks_type_str, ks_fields)
    assert hx(md) == ks_sig["digest"] and hx(ds) == ks_sig["domainSeparator"] and hx(hs) == ks_sig["hashStruct"]
    assert Account.recover_message(ks_sig["_signable"], signature=unhex(ks_sig["signature"])).lower() == owner
    del ks_sig["_signable"]
    out["8_keyState"] = {
        "record": key_state,
        "jcs": ks_jcs.decode(),
        "jcsBytes": hx(ks_jcs),
        "keyStateHash": hx(ks_hash),
        "eip712": {
            "domain": domain,
            "domainTypeString": "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)",
            "typeString": ks_type_str,
            "message": {"owner": owner, "rootVer": root_ver, "keyStateHash": "0x" + hx(ks_hash)},
            **ks_sig,
        },
    }

    # 8b. key_state with the real code wrap --------------------------------------
    key_state_b = {
        "v": 1,
        "owner": owner,
        "rootVer": root_ver,
        "drkId": drk_id,
        "streamRoot": inp["streamRoot"],
        "createdAt": inp["createdAt"],
        "wraps": [{"kind": "factor:code", "id": "code", "nonce": hx(code_nonce), "ct": hx(code_ct)}],
    }
    assert len(hx(code_ct)) == 96
    ks_b_jcs = jcs.canonicalize(key_state_b)
    ks_b_hash = sha256(ks_b_jcs)
    ks_b_msg = {"owner": owner, "rootVer": root_ver, "keyStateHash": ks_b_hash}
    ks_b_sig = eip712_sign(owner_priv, {"types": ks_types, "primaryType": "KeyState", "domain": domain, "message": ks_b_msg})
    ks_b_fields = owner20.rjust(32, b"\x00") + root_ver.to_bytes(32, "big") + ks_b_hash
    md, ds, hs = manual_eip712_digest(domain, "KeyState", ks_type_str, ks_b_fields)
    assert hx(md) == ks_b_sig["digest"] and hx(hs) == ks_b_sig["hashStruct"]
    assert Account.recover_message(ks_b_sig["_signable"], signature=unhex(ks_b_sig["signature"])).lower() == owner
    del ks_b_sig["_signable"]
    out["8b_keyStateRealCodeWrap"] = {
        "record": key_state_b,
        "jcs": ks_b_jcs.decode(),
        "jcsBytes": hx(ks_b_jcs),
        "keyStateHash": hx(ks_b_hash),
        "eip712": {
            "domain": domain,
            "typeString": ks_type_str,
            "message": {"owner": owner, "rootVer": root_ver, "keyStateHash": "0x" + hx(ks_b_hash)},
            **ks_b_sig,
        },
    }

    # 9. ReleaseChallenge ------------------------------------------------------
    rel_priv = key_from_index(inp["releaseEphemeralKeyIndex"])
    rel_pub = pub_uncompressed(rel_priv)
    rel_nonce = unhex(inp["releaseNonce16"])
    rel_exp = inp["releaseExp"]
    rc_types = {
        "EIP712Domain": ks_types["EIP712Domain"],
        "ReleaseChallenge": [
            {"name": "owner", "type": "address"},
            {"name": "rootVer", "type": "uint64"},
            {"name": "delegateId", "type": "bytes32"},
            {"name": "nonce", "type": "bytes16"},
            {"name": "exp", "type": "uint64"},
            {"name": "ephemeralPub", "type": "bytes"},
        ],
    }
    rc_msg = {"owner": owner, "rootVer": root_ver, "delegateId": krs_did, "nonce": rel_nonce, "exp": rel_exp, "ephemeralPub": rel_pub}
    rc_sig = eip712_sign(owner_priv, {"types": rc_types, "primaryType": "ReleaseChallenge", "domain": domain, "message": rc_msg})
    rc_type_str = "ReleaseChallenge(address owner,uint64 rootVer,bytes32 delegateId,bytes16 nonce,uint64 exp,bytes ephemeralPub)"
    rc_fields = (
        owner20.rjust(32, b"\x00")
        + root_ver.to_bytes(32, "big")
        + krs_did
        + rel_nonce.ljust(32, b"\x00")  # bytes16 is left-aligned (right-padded)
        + rel_exp.to_bytes(32, "big")
        + keccak(rel_pub)  # dynamic bytes -> keccak256
    )
    md, ds, hs = manual_eip712_digest(domain, "ReleaseChallenge", rc_type_str, rc_fields)
    assert hx(md) == rc_sig["digest"] and hx(hs) == rc_sig["hashStruct"]
    assert Account.recover_message(rc_sig["_signable"], signature=unhex(rc_sig["signature"])).lower() == owner
    del rc_sig["_signable"]
    out["9_releaseChallenge"] = {
        "_status": "withdrawn by drk-spec item 16 (single-key type); kept for history, not a live vector",
        "eip712": {
            "domain": domain,
            "typeString": rc_type_str,
            "message": {
                "owner": owner,
                "rootVer": root_ver,
                "delegateId": "0x" + hx(krs_did),
                "nonce": "0x" + hx(rel_nonce),
                "exp": rel_exp,
                "ephemeralPub": "0x" + hx(rel_pub),
            },
            "encodedFields": hx(rc_fields),
            **rc_sig,
        },
        "ephemeralKeyIndex": inp["releaseEphemeralKeyIndex"],
        "ephemeralPublicKey": hx(rel_pub),
    }

    # ======================================================================
    # Stage 2 (post-quantum amendment): delegate ct out of the record,
    # delegate-hybrid KRS wrap, hybrid release response, key_state v2 and
    # the two-key ReleaseChallenge. Stage 1 keys above are left untouched.
    # ======================================================================
    stage2(out, inp, owner, owner20, owner_priv, drk, drk_id, drk_id16, code_nonce, code_ct,
           domain, ks_types, ks_type_str)

    # Stage 3 (drk-spec 2026-12-14): canonical JSON, wrap-id and ciphertext codes, DrkDelivery v2
    # submission drkId, key acceptance. Adds keys only; every earlier value is unchanged.
    stage3(out, owner, owner20, drk, drk_id, drk_id16)

    out_path = os.path.join(HERE, "ref-vectors.json")
    with open(out_path, "w") as f:
        json.dump(out, f, indent=2)
        f.write("\n")
    print("wrote", out_path)
    print("all self-checks passed")


if __name__ == "__main__":
    sys.exit(main())

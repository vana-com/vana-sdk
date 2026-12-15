# DRK v1 independent reference (Python)

Covers the Stage 1 vectors and the post-quantum amendment of 2026-12-03
(ctHash, the delegate-hybrid wrap over ML-KEM-768, the ReleaseChallenge
over deviceKeysId and the release response). ML-KEM-768 comes from the pure
Python `kyber-py` package (FIPS 203 final) and is cross-checked inside ref.py
against OpenSSL through `cryptography`.

`ref.py` recomputes every DRK v1 vector from the spec text alone, without
reading the TypeScript, and `ref-vectors.json` is its output. It exists to
catch encoding ambiguities: where it and the SDK fixtures disagree, the spec is
unclear, and `../drk-spec.md` gets a new pinned rule. `ref-notes.md` lists each
choice the author had to make while reading the spec.

Run (not part of CI):

```
python3 -m venv /tmp/drk-ref-venv && /tmp/drk-ref-venv/bin/pip install eth-account ecdsa cryptography argon2-cffi jcs kyber-py
/tmp/drk-ref-venv/bin/python -I ref.py
```

The fixed inputs live beside the script: `vector-inputs.stage1.json` (the
2026-12-02 set) and `vector-inputs.json` (its superset with the ML-KEM seeds);
every private key is a small integer named by a `*KeyIndex` field (spec item 24) and the rest are fixed byte patterns, nothing secret. Keep the virtualenv
outside the repository.

import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { hashTypedData, hexToBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { keyFromIndex, keyHexFromIndex } from "../tests/helpers/test-keys";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import wrapsFixture from "../crypto/drk/fixtures/drk-v1.wraps.json";
import { wrapToHybridDeterministic } from "../tests/helpers/hybrid-deterministic";
import {
  CodeWrapSchema,
  DelegateHybridWrapSchema,
  HYBRID_CT_LENGTH,
  WrapSchema,
  ctHash,
  delegateId,
  hybridDelegateId,
  wrapToHybrid,
  type Wrap,
} from "../crypto/drk/wraps";
import type { DataPortabilityGatewayConfig } from "./eip712";
import { canonicalJson } from "./canonical-json";
import fixture from "./fixtures/drk-v1.protocol.json";
import {
  KEY_STATE_TYPES,
  KeyStateSchema,
  buildKeyStateTypedData,
  keyStateDigest,
  keyStateDomain,
  keyStateHash,
  parseKeyState,
  parsePutKeyStateBody,
  signKeyState,
  validateKeyStateTransition,
  verifyKeyStateRecord,
  verifyKeyStateSignature,
  type KeyState,
  type KeyStateTransitionOptions,
} from "./key-state";

const config: DataPortabilityGatewayConfig = {
  chainId: fixture.domain.chainId,
  contracts: {
    dataRegistry: "0x0000000000000000000000000000000000000001",
    dataPortabilityPermissions: "0x0000000000000000000000000000000000000002",
    dataPortabilityServer: fixture.domain.verifyingContract,
    dataPortabilityGrantees: "0x0000000000000000000000000000000000000003",
    dataPortabilityEscrow: "0x0000000000000000000000000000000000000004",
    feeRegistry: "0x0000000000000000000000000000000000000005",
  },
};

const owner = privateKeyToAccount(keyHexFromIndex(fixture.owner.ownerKeyIndex));
const record = parseKeyState(fixture.keyState.record);
const signature = fixture.keyState.signature as Hex;

/** Every wrap used below must be valid under the strict spec 4.4 schemas. */
function wrap(value: unknown): Wrap {
  return WrapSchema.parse(value);
}

/** Flips the first byte of a hex string, keeping its length. */
function flipFirstByte(hex: string): string {
  return `${hex.slice(0, 2) === "00" ? "01" : "00"}${hex.slice(2)}`;
}

/**
 * Same shape and length, one byte changed: `ct` for the symmetric kinds,
 * `ctHash` for the delegate kinds, which carry no `ct` in the record.
 */
function withOtherCt(source: Wrap): Wrap {
  if ("ct" in source) {
    return wrap({ ...source, ct: flipFirstByte(source.ct) });
  }
  return wrap({ ...source, ctHash: flipFirstByte(source.ctHash) });
}

const codeWrap = CodeWrapSchema.parse(wrapsFixture.code.wrap);
const legacyWrap = wrap(wrapsFixture.capsule.wrap);
const delegateWrap = wrap(wrapsFixture.delegate.server.wrap);
const krsWrap = DelegateHybridWrapSchema.parse(wrapsFixture.delegate.krs.wrap);
const krsCt = wrapsFixture.delegate.krs.ct;
/** The gateway already stores the KRS ciphertext of the fixture record. */
const krsStored: KeyStateTransitionOptions = {
  storedCiphertextPairs: [[krsWrap.id, krsWrap.ctHash]],
};

function next(overrides: Partial<KeyState>): KeyState {
  return { ...record, ...overrides };
}

/**
 * Signs `candidate` with the owner key and validates it. Unless overridden,
 * the KRS pair of the fixture record counts as already stored, so the checks
 * that precede the ciphertext checks can be exercised on their own.
 */
async function transition(
  stored: KeyState | null,
  candidate: KeyState,
  options: KeyStateTransitionOptions = krsStored,
) {
  const sig = await signKeyState(owner, config, candidate);
  return validateKeyStateTransition(stored, candidate, sig, config, options);
}

describe("key_state hash and signature (spec 4.5)", () => {
  it("publishes a schema-valid record with the real code wrap, then the KRS wrap", () => {
    expect(fixture.version).toBe(5);
    expect(KeyStateSchema.parse(fixture.keyState.record)).toEqual(record);
    expect(record.wraps).toEqual([codeWrap, krsWrap]);
  });

  it("recomputes the KRS wrap from the shared inputs, byte for byte", async () => {
    const inputs = wrapsFixture.inputs;
    const krs = privateKeyToAccount(keyHexFromIndex(inputs.krsKeyIndex));
    const kem = ml_kem768.keygen(hexToBytes(`0x${inputs.krsKemSeed64}`));
    const result = await wrapToHybridDeterministic(undefined, {
      owner: record.owner,
      drkId: record.drkId,
      drk: hexToBytes(`0x${inputs.drk}`),
      pub: hexToBytes(krs.publicKey),
      kemPub: kem.publicKey,
      label: inputs.krsLabel,
      ephemeralPrivateKey: keyFromIndex(inputs.hybridEphemeralKeyIndex),
      encapsulationSeed: hexToBytes(`0x${inputs.krsWrapEncapsSeed32}`),
    });
    expect(result.wrap).toEqual(fixture.keyState.record.wraps[1]);
    expect(result.ct).toBe(krsCt);
    expect(ctHash(result.ct)).toBe(krsWrap.ctHash);
  });

  it("publishes the PUT body with the KRS ciphertext beside the record", () => {
    expect(fixture.putBody.body.keyState).toEqual(fixture.keyState.record);
    expect(fixture.putBody.body.signature).toBe(fixture.keyState.signature);
    expect(fixture.putBody.body.delegateCiphertexts).toEqual({
      [krsWrap.id]: krsCt,
    });
    expect(
      parsePutKeyStateBody(
        JSON.parse(JSON.stringify(fixture.putBody.body)) as unknown,
      ),
    ).toBeDefined();
  });

  it("matches the JCS text of the fixture", () => {
    expect(canonicalJson(record)).toBe(fixture.keyState.jcs);
  });

  it("hashes the JCS bytes with SHA-256", () => {
    expect(keyStateHash(record)).toBe(fixture.keyState.hash);
  });

  it("uses the server-registration domain and the KeyState struct", () => {
    expect(keyStateDomain(config)).toEqual({
      name: fixture.domain.name,
      version: fixture.domain.version,
      chainId: fixture.domain.chainId,
      verifyingContract: fixture.domain.verifyingContract,
    });
    expect(KEY_STATE_TYPES).toEqual({
      KeyState: [
        { name: "owner", type: "address" },
        { name: "rootVer", type: "uint64" },
        { name: "keyStateHash", type: "bytes32" },
      ],
    });
    const typed = buildKeyStateTypedData(config, record);
    expect(typed.primaryType).toBe("KeyState");
    expect(typed.message).toEqual({
      owner: fixture.owner.address,
      rootVer: 1n,
      keyStateHash: fixture.keyState.hash,
    });
    expect(hashTypedData(typed)).toBe(fixture.keyState.digest);
    expect(keyStateDigest(config, record)).toBe(fixture.keyState.digest);
  });

  it("signs the digest deterministically with the owner key", async () => {
    expect(await signKeyState(owner, config, record)).toBe(signature);
  });

  it("verifies the fixture signature against record.owner", async () => {
    expect(await verifyKeyStateSignature(config, record, signature)).toBe(true);
    // The signer comparison is case-insensitive, but the owner's casing is
    // part of the JCS bytes the signature covers, so a re-cased record fails.
    const checksummed = next({ owner: owner.address });
    expect(await verifyKeyStateSignature(config, checksummed, signature)).toBe(
      false,
    );
    expect(
      await verifyKeyStateSignature(
        config,
        checksummed,
        await signKeyState(owner, config, checksummed),
      ),
    ).toBe(true);
    expect(
      await verifyKeyStateSignature(config, next({ rootVer: 2 }), signature),
    ).toBe(false);
    expect(await verifyKeyStateSignature(config, record, "0x00")).toBe(false);
  });

  it("verifies a fetched record against the owner it was asked for", async () => {
    expect(
      await verifyKeyStateRecord(config, record.owner, record, signature),
    ).toBe(true);
    // Case-insensitive owner comparison.
    expect(
      await verifyKeyStateRecord(config, owner.address, record, signature),
    ).toBe(true);
    // Valid signature, but a record for another owner.
    const other = privateKeyToAccount(
      keyHexFromIndex(fixture.releaseChallenge.krsKeyIndex),
    );
    expect(
      await verifyKeyStateRecord(config, other.address, record, signature),
    ).toBe(false);
    // Right owner, bad signature.
    const forged = await signKeyState(other, config, record);
    expect(
      await verifyKeyStateRecord(config, record.owner, record, forged),
    ).toBe(false);
  });
});

describe("parseKeyState", () => {
  it("accepts the fixture record from its JCS text", () => {
    expect(parseKeyState(JSON.parse(fixture.keyState.jcs))).toEqual(record);
  });

  it("rejects wrong version, checksummed owner, bad drkId and bad streamRoot", () => {
    expect(() => parseKeyState({ ...record, v: 2 })).toThrow(ZodError);
    expect(() => parseKeyState({ ...record, owner: owner.address })).toThrow(
      ZodError,
    );
    expect(() => parseKeyState({ ...record, drkId: "abc" })).toThrow(ZodError);
    expect(() => parseKeyState({ ...record, streamRoot: "x" })).toThrow(
      ZodError,
    );
    expect(() => parseKeyState({ ...record, rootVer: 0 })).toThrow(ZodError);
  });

  it("rejects an extra top-level key", () => {
    expect(() => parseKeyState({ ...record, extra: 1 })).toThrow(ZodError);
  });

  it("rejects a record whose JSON text carries a __proto__ member", () => {
    // JSON.parse creates an own __proto__ member; object spread and zod's
    // strict check would otherwise drop it, so the record would hash like the
    // clean one while the owner never signed that member.
    const top = `{"__proto__":{"x":1},${fixture.keyState.jcs.slice(1)}`;
    const inWrap = fixture.keyState.jcs.replace(
      '"wraps":[{',
      '"wraps":[{"__proto__":{"x":1},',
    );
    expect(inWrap).not.toBe(fixture.keyState.jcs);
    for (const text of [top, inWrap]) {
      const value = JSON.parse(text) as unknown;
      expect(() => parseKeyState(value)).toThrow(ZodError);
      expect(KeyStateSchema.safeParse(value).success).toBe(false);
    }
  });

  it("rejects wraps that fail the strict per-kind schemas", () => {
    expect(() =>
      parseKeyState({ ...record, wraps: [{ kind: "delegate" }] }),
    ).toThrow(ZodError);
    expect(() =>
      parseKeyState({ ...record, wraps: [{ ...codeWrap, extra: 1 }] }),
    ).toThrow(ZodError);
    expect(() =>
      parseKeyState({ ...record, wraps: [{ ...codeWrap, ct: "00" }] }),
    ).toThrow(ZodError);
  });
});

describe("validateKeyStateTransition (spec 4.6 PUT)", () => {
  it("accepts the first write at rootVer 1 and returns the row to store", async () => {
    expect(
      await validateKeyStateTransition(null, record, signature, config, {
        delegateCiphertexts: fixture.putBody.body.delegateCiphertexts,
      }),
    ).toEqual({
      ok: true,
      ciphertexts: {
        store: [{ id: krsWrap.id, ctHash: krsWrap.ctHash, ct: krsCt }],
        remove: [],
      },
    });
  });

  it("accepts a holder change at rootVer 2 with unchanged identity fields", async () => {
    const candidate = next({
      rootVer: 2,
      wraps: [codeWrap, krsWrap, delegateWrap],
    });
    expect(await transition(record, candidate)).toEqual({
      ok: true,
      ciphertexts: { store: [], remove: [] },
    });
  });

  it("rejects a signature by another key", async () => {
    const mallory = privateKeyToAccount(
      keyHexFromIndex(fixture.releaseChallenge.krsKeyIndex),
    );
    const sig = await signKeyState(mallory, config, record);
    const result = await validateKeyStateTransition(null, record, sig, config);
    expect(result).toMatchObject({ ok: false, code: "SIGNER_MISMATCH" });
  });

  it("rejects a record whose owner differs from the stored record", async () => {
    const other = privateKeyToAccount(
      keyHexFromIndex(fixture.releaseChallenge.krsKeyIndex),
    );
    const candidate = next({
      owner: other.address.toLowerCase() as Hex,
      rootVer: 2,
    });
    const sig = await signKeyState(other, config, candidate);
    expect(
      await validateKeyStateTransition(record, candidate, sig, config),
    ).toMatchObject({ ok: false, code: "SIGNER_MISMATCH" });
  });

  it("rejects v other than 1 (caught by the schema gate)", async () => {
    const candidate = { ...record, v: 2 } as unknown as KeyState;
    expect(await transition(null, candidate)).toMatchObject({
      ok: false,
      code: "SCHEMA_INVALID",
      path: "v",
    });
  });

  it("rejects records that fail the strict schema before any other check", async () => {
    const checksummed = next({ owner: owner.address });
    expect(await transition(null, checksummed)).toMatchObject({
      ok: false,
      code: "SCHEMA_INVALID",
      path: "owner",
    });
    const extra = { ...record, extra: true } as unknown as KeyState;
    expect(await transition(null, extra)).toMatchObject({
      ok: false,
      code: "SCHEMA_INVALID",
    });
    const noNonce = {
      ...record,
      wraps: [{ kind: "factor:code", id: "code", ct: codeWrap.ct }],
    } as unknown as KeyState;
    expect(await transition(null, noNonce)).toMatchObject({
      ok: false,
      code: "SCHEMA_INVALID",
      path: "wraps.0.nonce",
    });
    const noCt = {
      ...record,
      wraps: [{ kind: "factor:code", id: "code", nonce: "00".repeat(12) }],
    } as unknown as KeyState;
    expect(await transition(null, noCt)).toMatchObject({
      ok: false,
      code: "SCHEMA_INVALID",
    });
  });

  it("rejects a record parsed from JSON text with a __proto__ member (SCHEMA_INVALID)", async () => {
    const text = `{"__proto__":{"x":1},${fixture.keyState.jcs.slice(1)}`;
    const polluted = JSON.parse(text) as KeyState;
    // Signed over the clean record: the signature would otherwise verify.
    expect(
      await validateKeyStateTransition(null, polluted, signature, config, {
        delegateCiphertexts: fixture.putBody.body.delegateCiphertexts,
      }),
    ).toMatchObject({ ok: false, code: "SCHEMA_INVALID", path: "__proto__" });
    const body = JSON.parse(
      `{"keyState":${text},"signature":"${signature}"}`,
    ) as unknown;
    expect(() => parsePutKeyStateBody(body)).toThrow(ZodError);
  });

  it("reports the signer check before the rootVer check", async () => {
    const mallory = privateKeyToAccount(
      keyHexFromIndex(fixture.releaseChallenge.krsKeyIndex),
    );
    const candidate = next({ rootVer: 5 });
    const sig = await signKeyState(mallory, config, candidate);
    expect(
      await validateKeyStateTransition(null, candidate, sig, config),
    ).toMatchObject({ ok: false, code: "SIGNER_MISMATCH" });
    // The same record with the right signer fails on rootVer, so both
    // checks fail and the signer one wins.
    expect(await transition(null, candidate)).toMatchObject({
      ok: false,
      code: "ROOT_VER_NOT_NEXT",
    });
  });

  it("rejects rootVer that is not stored + 1 (or 1 when empty)", async () => {
    expect(await transition(null, next({ rootVer: 2 }))).toMatchObject({
      ok: false,
      code: "ROOT_VER_NOT_NEXT",
    });
    expect(await transition(record, next({ rootVer: 1 }))).toMatchObject({
      ok: false,
      code: "ROOT_VER_NOT_NEXT",
    });
    expect(await transition(record, next({ rootVer: 3 }))).toMatchObject({
      ok: false,
      code: "ROOT_VER_NOT_NEXT",
    });
  });

  it("rejects drkId, createdAt and streamRoot changes above rootVer 1", async () => {
    expect(
      await transition(record, next({ rootVer: 2, drkId: "00".repeat(16) })),
    ).toMatchObject({ ok: false, code: "DRK_ID_CHANGED" });
    expect(
      await transition(
        record,
        next({ rootVer: 2, createdAt: "2026-12-03T10:00:00Z" }),
      ),
    ).toMatchObject({ ok: false, code: "CREATED_AT_CHANGED" });
    expect(
      await transition(
        record,
        next({
          rootVer: 2,
          streamRoot: "legacy-v1",
          wraps: [codeWrap, legacyWrap],
        }),
      ),
    ).toMatchObject({ ok: false, code: "STREAM_ROOT_CHANGED" });
  });

  it("rejects an unknown streamRoot and legacy-v1 without a legacy-v1 wrap", async () => {
    const bad = { ...record, streamRoot: "other" } as unknown as KeyState;
    expect(await transition(null, bad)).toMatchObject({
      ok: false,
      code: "SCHEMA_INVALID",
      path: "streamRoot",
    });
    expect(
      await transition(null, next({ streamRoot: "legacy-v1" })),
    ).toMatchObject({ ok: false, code: "STREAM_ROOT_LEGACY_WITHOUT_WRAP" });
    expect(
      await transition(
        null,
        next({ streamRoot: "legacy-v1", wraps: [codeWrap, legacyWrap] }),
      ),
    ).toMatchObject({ ok: true });
  });

  it("requires exactly one factor:code wrap", async () => {
    expect(await transition(null, next({ wraps: [] }))).toMatchObject({
      ok: false,
      code: "CODE_WRAP_COUNT",
    });
    expect(
      await transition(
        null,
        next({ wraps: [codeWrap, withOtherCt(codeWrap)] }),
      ),
    ).toMatchObject({ ok: false, code: "CODE_WRAP_COUNT" });
  });

  it("allows at most one legacy-v1 wrap", async () => {
    expect(
      await transition(
        null,
        next({ wraps: [codeWrap, legacyWrap, withOtherCt(legacyWrap)] }),
      ),
    ).toMatchObject({ ok: false, code: "LEGACY_WRAP_COUNT" });
  });

  it("keeps a stored legacy-v1 wrap present and byte-identical", async () => {
    const stored = next({ wraps: [codeWrap, legacyWrap] });
    expect(
      await transition(stored, next({ rootVer: 2, wraps: [codeWrap] })),
    ).toMatchObject({ ok: false, code: "LEGACY_WRAP_DROPPED" });
    expect(
      await transition(
        stored,
        next({ rootVer: 2, wraps: [codeWrap, withOtherCt(legacyWrap)] }),
      ),
    ).toMatchObject({ ok: false, code: "LEGACY_WRAP_ALTERED" });
    // Same JCS bytes with a different property order is identical. Built
    // without parsing so the property order survives.
    const capsule = wrapsFixture.capsule.wrap;
    const reordered = {
      ct: capsule.ct,
      nonce: capsule.nonce,
      id: capsule.id,
      kind: capsule.kind,
    } as Wrap;
    expect(WrapSchema.safeParse(reordered).success).toBe(true);
    expect(Object.keys(reordered)).toEqual(["ct", "nonce", "id", "kind"]);
    expect(
      await transition(
        stored,
        next({ rootVer: 2, wraps: [reordered, codeWrap] }),
      ),
    ).toMatchObject({ ok: true });
  });

  it("rejects duplicate wrap ids", async () => {
    expect(
      await transition(
        null,
        next({ wraps: [codeWrap, delegateWrap, withOtherCt(delegateWrap)] }),
      ),
    ).toMatchObject({ ok: false, code: "DUPLICATE_WRAP_ID" });
  });
});

describe("validateKeyStateTransition: wrap ids (WRAP_ID_MISMATCH)", () => {
  const otherId = "cd".repeat(32);

  it("requires a delegate wrap's id to be delegateId(pub)", async () => {
    const serverWrap = wrapsFixture.delegate.server.wrap;
    expect(delegateId(hexToBytes(`0x${serverWrap.pub}`))).toBe(delegateWrap.id);
    const renamed = wrap({ ...delegateWrap, id: otherId });
    expect(
      await transition(null, next({ wraps: [codeWrap, krsWrap, renamed] })),
    ).toMatchObject({ ok: false, code: "WRAP_ID_MISMATCH" });
    // An id that is right for another key is still wrong for this pub.
    const swapped = wrap({ ...delegateWrap, id: krsWrap.id });
    expect(
      await transition(null, next({ wraps: [codeWrap, swapped] })),
    ).toMatchObject({ ok: false, code: "WRAP_ID_MISMATCH" });
  });

  it("requires a delegate-hybrid wrap's id to be hybridDelegateId(pub, kemPub)", async () => {
    expect(
      hybridDelegateId(
        hexToBytes(`0x${krsWrap.pub}`),
        hexToBytes(`0x${krsWrap.kemPub}`),
      ),
    ).toBe(krsWrap.id);
    const renamed = wrap({ ...krsWrap, id: otherId });
    expect(
      await transition(null, next({ wraps: [codeWrap, renamed] }), {
        storedCiphertextPairs: [[otherId, krsWrap.ctHash]],
      }),
    ).toMatchObject({ ok: false, code: "WRAP_ID_MISMATCH" });
    // Same id, another kemPub (the device key): the id no longer covers it.
    const kem = ml_kem768.keygen(
      hexToBytes(`0x${wrapsFixture.inputs.deviceKemSeed64}`),
    );
    const otherKem = wrap({
      ...krsWrap,
      kemPub: Buffer.from(kem.publicKey).toString("hex"),
    });
    expect(
      await transition(null, next({ wraps: [codeWrap, otherKem] })),
    ).toMatchObject({ ok: false, code: "WRAP_ID_MISMATCH" });
  });

  it("checks ids after the legacy-v1 checks and before DUPLICATE_WRAP_ID", async () => {
    const renamed = wrap({ ...delegateWrap, id: otherId });
    // Two wraps under the same wrong id: the id check wins.
    expect(
      await transition(
        null,
        next({ wraps: [codeWrap, renamed, withOtherCt(renamed)] }),
      ),
    ).toMatchObject({ ok: false, code: "WRAP_ID_MISMATCH" });
    const stored = next({ wraps: [codeWrap, legacyWrap] });
    expect(
      await transition(
        stored,
        next({
          rootVer: 2,
          wraps: [codeWrap, withOtherCt(legacyWrap), renamed],
        }),
      ),
    ).toMatchObject({ ok: false, code: "LEGACY_WRAP_ALTERED" });
  });
});

describe("PUT body (drk-spec items 15, 21)", () => {
  const body = fixture.putBody.body;

  it("parses the fixture body exactly", () => {
    expect(parsePutKeyStateBody(body)).toEqual({
      keyState: record,
      signature,
      delegateCiphertexts: { [krsWrap.id]: krsCt },
    });
    const withoutMap = { keyState: body.keyState, signature: body.signature };
    expect(parsePutKeyStateBody(withoutMap)).toEqual({
      keyState: record,
      signature,
    });
  });

  it("refuses unknown keys, bad map keys, non-hex values and a bad signature", () => {
    expect(() => parsePutKeyStateBody({ ...body, extra: 1 })).toThrow(ZodError);
    expect(() =>
      parsePutKeyStateBody({ ...body, delegateCiphertexts: { code: krsCt } }),
    ).toThrow(ZodError);
    expect(() =>
      parsePutKeyStateBody({
        ...body,
        delegateCiphertexts: { [krsWrap.id]: krsCt.toUpperCase() },
      }),
    ).toThrow(ZodError);
    expect(() =>
      parsePutKeyStateBody({
        ...body,
        delegateCiphertexts: { [krsWrap.id]: `0x${krsCt}` },
      }),
    ).toThrow(ZodError);
    expect(() =>
      parsePutKeyStateBody({ ...body, signature: signature.slice(0, -2) }),
    ).toThrow(ZodError);
    expect(() =>
      parsePutKeyStateBody({ ...body, keyState: { ...record, extra: 1 } }),
    ).toThrow(ZodError);
  });
});

describe("validateKeyStateTransition: wrap roles and ciphertexts (drk-spec item 21)", () => {
  /** A second delegate-hybrid wrap (same KRS secp256k1 key, the device ML-KEM key), as during a KRS key rotation. */
  async function secondHybrid() {
    const inputs = wrapsFixture.inputs;
    const krs = privateKeyToAccount(keyHexFromIndex(inputs.krsKeyIndex));
    const kem = ml_kem768.keygen(hexToBytes(`0x${inputs.deviceKemSeed64}`));
    return wrapToHybrid(undefined, {
      owner: record.owner,
      drkId: record.drkId,
      drk: hexToBytes(`0x${inputs.drk}`),
      pub: hexToBytes(krs.publicKey),
      kemPub: kem.publicKey,
      label: "next KRS key",
    });
  }

  const tamperedCt = `${krsCt.slice(0, -2)}${krsCt.endsWith("00") ? "01" : "00"}`;
  const serverCt = wrapsFixture.delegate.server.ct;
  const strangerId = "ab".repeat(32);

  it("enforces role-kind in the schema: role krs on a delegate wrap and role server on a hybrid wrap are SCHEMA_INVALID", async () => {
    // The strict wrap schemas pin the role per kind (delegate: server |
    // enclave; delegate-hybrid: krs), so the schema gate enforces role-kind.
    const krsDelegate = { ...delegateWrap, role: "krs" } as unknown as Wrap;
    expect(
      await transition(null, next({ wraps: [codeWrap, krsDelegate] })),
    ).toMatchObject({
      ok: false,
      code: "SCHEMA_INVALID",
      path: "wraps.1.role",
    });
    const serverHybrid = { ...krsWrap, role: "server" } as unknown as Wrap;
    expect(
      await transition(null, next({ wraps: [codeWrap, serverHybrid] })),
    ).toMatchObject({
      ok: false,
      code: "SCHEMA_INVALID",
      path: "wraps.1.role",
    });
  });

  it("refuses a ciphertext for a plain delegate wrap (CIPHERTEXT_NOT_ALLOWED)", async () => {
    const candidate = next({ wraps: [codeWrap, krsWrap, delegateWrap] });
    expect(
      await transition(null, candidate, {
        ...krsStored,
        delegateCiphertexts: { [delegateWrap.id]: serverCt },
      }),
    ).toMatchObject({ ok: false, code: "CIPHERTEXT_NOT_ALLOWED" });
  });

  it("refuses a ciphertext for an id not in the record (CIPHERTEXT_NOT_ALLOWED)", async () => {
    expect(
      await transition(null, record, {
        delegateCiphertexts: { [krsWrap.id]: krsCt, [strangerId]: krsCt },
      }),
    ).toMatchObject({ ok: false, code: "CIPHERTEXT_NOT_ALLOWED" });
    expect(
      await transition(null, record, {
        delegateCiphertexts: { [krsWrap.id]: krsCt, code: krsCt },
      }),
    ).toMatchObject({ ok: false, code: "CIPHERTEXT_NOT_ALLOWED" });
  });

  it("refuses a ciphertext that does not hash to ctHash (CIPHERTEXT_MISMATCH)", async () => {
    expect(
      await transition(null, record, {
        delegateCiphertexts: { [krsWrap.id]: tamperedCt },
      }),
    ).toMatchObject({ ok: false, code: "CIPHERTEXT_MISMATCH" });
    // A value that is not lowercase hex cannot hash to the ctHash either.
    expect(
      await transition(null, record, {
        delegateCiphertexts: { [krsWrap.id]: krsCt.toUpperCase() },
      }),
    ).toMatchObject({ ok: false, code: "CIPHERTEXT_MISMATCH" });
  });

  it("refuses a delegate-hybrid ciphertext that is not 1257 bytes even when it hashes to ctHash (CIPHERTEXT_LENGTH)", async () => {
    expect(hexToBytes(`0x${krsCt}`).length).toBe(HYBRID_CT_LENGTH);
    for (const ct of [krsCt.slice(0, -2), `${krsCt}00`, "00"]) {
      const candidate = next({
        wraps: [codeWrap, wrap({ ...krsWrap, ctHash: ctHash(ct) })],
      });
      expect(
        await transition(null, candidate, {
          delegateCiphertexts: { [krsWrap.id]: ct },
        }),
      ).toMatchObject({ ok: false, code: "CIPHERTEXT_LENGTH" });
    }
  });

  it("orders NOT_ALLOWED before LENGTH before MISMATCH", async () => {
    const second = await secondHybrid();
    const candidate = next({ wraps: [codeWrap, krsWrap, second.wrap] });
    // A tampered (right length) entry first, a short entry second: every
    // entry is length-checked before any hash is compared.
    expect(
      await transition(null, candidate, {
        delegateCiphertexts: {
          [krsWrap.id]: tamperedCt,
          [second.wrap.id]: second.ct.slice(0, -2),
        },
      }),
    ).toMatchObject({ ok: false, code: "CIPHERTEXT_LENGTH" });
    expect(
      await transition(null, candidate, {
        delegateCiphertexts: {
          [krsWrap.id]: krsCt.slice(0, -2),
          [strangerId]: krsCt,
        },
      }),
    ).toMatchObject({ ok: false, code: "CIPHERTEXT_NOT_ALLOWED" });
  });

  it("requires every delegate-hybrid ciphertext to be stored or supplied (CIPHERTEXT_MISSING)", async () => {
    expect(await transition(null, record, {})).toMatchObject({
      ok: false,
      code: "CIPHERTEXT_MISSING",
    });
    expect(
      await validateKeyStateTransition(null, record, signature, config),
    ).toMatchObject({ ok: false, code: "CIPHERTEXT_MISSING" });
    // A stored row for the same id under another ctHash does not count.
    expect(
      await transition(null, record, {
        storedCiphertextPairs: [[krsWrap.id, "00".repeat(32)]],
      }),
    ).toMatchObject({ ok: false, code: "CIPHERTEXT_MISSING" });
  });

  it("makes the map optional once the pair is stored", async () => {
    const candidate = next({ rootVer: 2, wraps: [krsWrap, codeWrap] });
    expect(await transition(record, candidate, krsStored)).toEqual({
      ok: true,
      ciphertexts: { store: [], remove: [] },
    });
    // Supplying it again is accepted and stores nothing new.
    expect(
      await transition(record, candidate, {
        ...krsStored,
        delegateCiphertexts: { [krsWrap.id]: krsCt },
      }),
    ).toEqual({ ok: true, ciphertexts: { store: [], remove: [] } });
  });

  it("reports rows the new record no longer references, by (id, ctHash)", async () => {
    const stale: [string, string] = [krsWrap.id, "11".repeat(32)];
    const other: [string, string] = [strangerId, "22".repeat(32)];
    expect(
      await transition(null, record, {
        storedCiphertextPairs: [stale, other],
        delegateCiphertexts: { [krsWrap.id]: krsCt },
      }),
    ).toEqual({
      ok: true,
      ciphertexts: {
        store: [{ id: krsWrap.id, ctHash: krsWrap.ctHash, ct: krsCt }],
        remove: [
          { id: stale[0], ctHash: stale[1] },
          { id: other[0], ctHash: other[1] },
        ],
      },
    });
    // Dropping the KRS wrap (the user declines it) removes its row.
    expect(
      await transition(record, next({ rootVer: 2, wraps: [codeWrap] })),
    ).toEqual({
      ok: true,
      ciphertexts: {
        store: [],
        remove: [{ id: krsWrap.id, ctHash: krsWrap.ctHash }],
      },
    });
  });

  it("orders NOT_ALLOWED before MISMATCH before MISSING", async () => {
    const second = await secondHybrid();
    const candidate = next({ wraps: [codeWrap, krsWrap, second.wrap] });
    // A tampered entry listed first and a stranger id listed second: the
    // whole map is checked for NOT_ALLOWED before any hash is compared.
    expect(
      await transition(null, candidate, {
        delegateCiphertexts: { [krsWrap.id]: tamperedCt, [strangerId]: krsCt },
      }),
    ).toMatchObject({ ok: false, code: "CIPHERTEXT_NOT_ALLOWED" });
    // The second wrap is missing and the first is tampered: MISMATCH wins.
    expect(
      await transition(null, candidate, {
        delegateCiphertexts: { [krsWrap.id]: tamperedCt },
      }),
    ).toMatchObject({ ok: false, code: "CIPHERTEXT_MISMATCH" });
    expect(
      await transition(null, candidate, {
        delegateCiphertexts: { [krsWrap.id]: krsCt },
      }),
    ).toMatchObject({ ok: false, code: "CIPHERTEXT_MISSING" });
    expect(
      await transition(null, candidate, {
        delegateCiphertexts: {
          [krsWrap.id]: krsCt,
          [second.wrap.id]: second.ct,
        },
      }),
    ).toEqual({
      ok: true,
      ciphertexts: {
        store: [
          { id: krsWrap.id, ctHash: krsWrap.ctHash, ct: krsCt },
          { id: second.wrap.id, ctHash: second.wrap.ctHash, ct: second.ct },
        ],
        remove: [],
      },
    });
  });

  it("runs the ciphertext checks only after every other check", async () => {
    const bad: KeyStateTransitionOptions = {
      delegateCiphertexts: { [strangerId]: tamperedCt },
    };
    expect(await transition(null, next({ rootVer: 2 }), bad)).toMatchObject({
      ok: false,
      code: "ROOT_VER_NOT_NEXT",
    });
    expect(
      await transition(null, next({ wraps: [krsWrap] }), bad),
    ).toMatchObject({ ok: false, code: "CODE_WRAP_COUNT" });
    expect(
      await transition(
        null,
        next({ wraps: [codeWrap, krsWrap, withOtherCt(krsWrap)] }),
        bad,
      ),
    ).toMatchObject({ ok: false, code: "DUPLICATE_WRAP_ID" });
  });
});

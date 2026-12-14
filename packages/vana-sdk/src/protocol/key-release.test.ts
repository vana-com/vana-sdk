import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  bytesToHex,
  concatHex,
  encodeAbiParameters,
  hashStruct,
  hashTypedData,
  hexToBytes,
  keccak256,
  pad,
  toHex,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { keyFromIndex, keyHexFromIndex } from "../tests/helpers/test-keys";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { drkId } from "../crypto/drk/drk";
import wrapsFixture from "../crypto/drk/fixtures/drk-v1.wraps.json";
import * as wraps from "../crypto/drk/wraps";
import { hybridSealDeterministic } from "../tests/helpers/hybrid-deterministic";
import type { DataPortabilityGatewayConfig } from "./eip712";
import fixture from "./fixtures/drk-v1.protocol.json";
import {
  RELEASE_CHALLENGE_TTL_SECONDS,
  RELEASE_CHALLENGE_TYPES,
  ReleaseResponseError,
  ReleaseResponseSchema,
  buildReleaseChallengeTypedData,
  buildReleaseResponse,
  generateReleaseKeys,
  openReleaseResponse,
  releaseChallengeDigest,
  releaseChallengeDomain,
  releaseDeviceKeysId,
  releaseRequestMessage,
  releaseResponseId,
  signReleaseChallenge,
  verifyReleaseChallenge,
  type ReleaseChallengeMessage,
  type ReleaseRequest,
  type ReleaseResponse,
  type UnsignedReleaseRequest,
} from "./key-release";
import { keyStateDomain, parseKeyState, signKeyState } from "./key-state";

// Pass-through spy on hybridOpen, so a test can prove it never ran.
vi.mock("../crypto/drk/wraps", async (importOriginal) => {
  const original = await importOriginal<typeof wraps>();
  return { ...original, hybridOpen: vi.fn(original.hybridOpen) };
});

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

const hex0x = (value: string): Hex => `0x${value}`;
const vector = fixture.releaseChallenge;
const responseVector = fixture.releaseResponse;
const owner = privateKeyToAccount(keyHexFromIndex(fixture.owner.ownerKeyIndex));
// The wire request: struct fields without deviceKeysId, plus both keys.
const unsigned: UnsignedReleaseRequest = {
  owner: vector.message.owner as Hex,
  rootVer: vector.message.rootVer,
  delegateId: vector.message.delegateId as Hex,
  nonce: vector.message.nonce as Hex,
  exp: vector.message.exp,
  ephemeralPub: vector.ephemeralPub as Hex,
  ephemeralKemPub: vector.ephemeralKemPub as Hex,
};
const message: ReleaseChallengeMessage = {
  owner: vector.message.owner as Hex,
  rootVer: BigInt(vector.message.rootVer),
  delegateId: vector.message.delegateId as Hex,
  nonce: vector.message.nonce as Hex,
  exp: BigInt(vector.message.exp),
  deviceKeysId: vector.message.deviceKeysId as Hex,
};
const signature = vector.signature as Hex;
const request: ReleaseRequest = { ...unsigned, signature };
const before = vector.message.exp - 1;

const record = parseKeyState(fixture.keyState.record);
const recordSignature = fixture.keyState.signature as Hex;
const drk = hexToBytes(hex0x(fixture.drkId.drk));
const deviceKem = ml_kem768.keygen(hexToBytes(hex0x(vector.deviceKemSeed64)));
const devicePrivateKey = keyFromIndex(vector.releaseEphemeralKeyIndex);
const response: ReleaseResponse = {
  ct: responseVector.ct,
  keyState: record,
  signature: recordSignature,
};

function openParams(overrides: Partial<ReleaseResponse> = {}) {
  return {
    response: { ...response, ...overrides },
    expectedOwner: record.owner,
    expectedRootVer: record.rootVer,
    ephemeralPrivateKey: devicePrivateKey,
    ephemeralKemSecretKey: deviceKem.secretKey,
  };
}

async function openError(
  params: Parameters<typeof openReleaseResponse>[1],
): Promise<ReleaseResponseError> {
  const error: unknown = await openReleaseResponse(config, params).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ReleaseResponseError);
  return error as ReleaseResponseError;
}

describe("ReleaseChallenge (spec 4.7, drk-spec item 16)", () => {
  it("derives the fixture inputs from the KRS and the device keys", () => {
    expect(fixture.version).toBe(4);
    const krs = privateKeyToAccount(keyHexFromIndex(vector.krsKeyIndex));
    expect(krs.publicKey.slice(2)).toBe(vector.krsPub);
    const krsKem = ml_kem768.keygen(hexToBytes(hex0x(vector.krsKemSeed64)));
    // delegateId = 0x || the KRS delegate-hybrid id of the record (item 19).
    const krsId = wraps.hybridDelegateId(
      hexToBytes(krs.publicKey),
      krsKem.publicKey,
    );
    expect(hex0x(krsId)).toBe(vector.message.delegateId);
    expect(krsId).toBe(record.wraps[1].id);
    expect(krsId).toBe(wrapsFixture.delegate.krs.id);
    const device = privateKeyToAccount(
      keyHexFromIndex(vector.releaseEphemeralKeyIndex),
    );
    expect(device.publicKey).toBe(vector.ephemeralPub);
    expect(bytesToHex(deviceKem.publicKey)).toBe(vector.ephemeralKemPub);
    expect(RELEASE_CHALLENGE_TTL_SECONDS).toBe(300);
  });

  it("derives deviceKeysId as 0x || the release response id of the device keys", () => {
    const id = releaseDeviceKeysId(
      unsigned.ephemeralPub,
      unsigned.ephemeralKemPub,
    );
    expect(id).toBe(vector.message.deviceKeysId);
    expect(id).toBe(
      hex0x(releaseResponseId(unsigned.ephemeralPub, unsigned.ephemeralKemPub)),
    );
    expect(id).toBe(hex0x(responseVector.id));
    expect(id).toBe(
      keccak256(
        concatHex([
          toHex("vana.drk.delegate-hybrid.v1"),
          unsigned.ephemeralPub,
          unsigned.ephemeralKemPub,
        ]),
      ),
    );
    expect(() => releaseDeviceKeysId(unsigned.ephemeralPub, "0x00")).toThrow(
      ReleaseResponseError,
    );
  });

  it("pins the six-field type string", () => {
    expect(releaseChallengeDomain(config)).toEqual(keyStateDomain(config));
    const fields = RELEASE_CHALLENGE_TYPES.ReleaseChallenge.map(
      (field) => `${field.type} ${field.name}`,
    ).join(",");
    const typeString = `ReleaseChallenge(${fields})`;
    expect(typeString).toBe(
      "ReleaseChallenge(address owner,uint64 rootVer,bytes32 delegateId,bytes16 nonce,uint64 exp,bytes32 deviceKeysId)",
    );
    // hashStruct = keccak(typeHash || encoded fields) with that exact string,
    // and bytes16 nonce left-aligned in its word.
    const encoded = encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "address" },
        { type: "uint64" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint64" },
        { type: "bytes32" },
      ],
      [
        keccak256(toHex(typeString)),
        message.owner,
        message.rootVer,
        message.delegateId,
        pad(message.nonce, { dir: "right" }),
        message.exp,
        message.deviceKeysId,
      ],
    );
    expect(
      hashStruct({
        data: message,
        primaryType: "ReleaseChallenge",
        types: RELEASE_CHALLENGE_TYPES,
      }),
    ).toBe(keccak256(encoded));
  });

  it("builds a six-field message from the request and hashes it to the fixture digest", () => {
    expect(Object.keys(vector.message)).toEqual([
      "owner",
      "rootVer",
      "delegateId",
      "nonce",
      "exp",
      "deviceKeysId",
    ]);
    expect(releaseRequestMessage(unsigned)).toEqual(message);
    // A signed body rebuilds the same struct; the signature is not part of it.
    expect(releaseRequestMessage(request)).toEqual(message);
    const typed = buildReleaseChallengeTypedData(config, unsigned);
    expect(typed.primaryType).toBe("ReleaseChallenge");
    expect(Object.keys(typed.message)).toEqual(Object.keys(vector.message));
    expect(typed.message).toEqual(message);
    expect(hashTypedData(typed)).toBe(vector.digest);
    expect(releaseChallengeDigest(config, unsigned)).toBe(vector.digest);
  });

  it("signs the digest deterministically with the owner key", async () => {
    expect(await signReleaseChallenge(owner, config, unsigned)).toBe(signature);
  });

  it("verifies owner and expiry", async () => {
    expect(
      await verifyReleaseChallenge(config, request, signature, before),
    ).toEqual({ ok: true });
    expect(
      await verifyReleaseChallenge(
        config,
        request,
        signature,
        vector.message.exp,
      ),
    ).toMatchObject({ ok: false, code: "CHALLENGE_EXPIRED" });
    expect(
      await verifyReleaseChallenge(config, request, "0x00", before),
    ).toMatchObject({ ok: false, code: "SIGNER_MISMATCH" });
  });

  it("binds every struct field: a tampered request fails the signer check", async () => {
    const tampered: Partial<UnsignedReleaseRequest>[] = [
      { rootVer: 2 },
      { nonce: `0x${"ff".repeat(16)}` },
      { delegateId: `0x${"ff".repeat(32)}` },
      { exp: unsigned.exp + 1 },
      {
        owner: privateKeyToAccount(keyHexFromIndex(vector.krsKeyIndex)).address,
      },
    ];
    for (const change of tampered) {
      expect(
        await verifyReleaseChallenge(
          config,
          { ...request, ...change },
          signature,
          before,
        ),
      ).toMatchObject({ ok: false, code: "SIGNER_MISMATCH" });
    }
  });

  it("refuses a relay that swaps either device key in a signed request", async () => {
    // A relay keeps the owner's signature and substitutes its own keys, so
    // the KRS would seal the DRK to the relay. deviceKeysId is recomputed
    // from the body, so the digest changes and the signer check fails.
    const relayPub = privateKeyToAccount(
      keyHexFromIndex(vector.krsKeyIndex),
    ).publicKey;
    const relayKem = bytesToHex(
      ml_kem768.keygen(hexToBytes(hex0x(vector.krsKemSeed64))).publicKey,
    );
    const swaps: Partial<UnsignedReleaseRequest>[] = [
      { ephemeralPub: relayPub },
      { ephemeralKemPub: relayKem },
      { ephemeralPub: relayPub, ephemeralKemPub: relayKem },
    ];
    for (const change of swaps) {
      expect(
        await verifyReleaseChallenge(
          config,
          { ...request, ...change },
          signature,
          before,
        ),
      ).toMatchObject({ ok: false, code: "SIGNER_MISMATCH" });
    }
    // A deviceKeysId smuggled into the body is never read.
    const smuggled = {
      ...request,
      ephemeralKemPub: relayKem,
      deviceKeysId: vector.message.deviceKeysId,
    };
    expect(
      await verifyReleaseChallenge(config, smuggled, signature, before),
    ).toMatchObject({ ok: false, code: "SIGNER_MISMATCH" });
    // The untouched request still verifies.
    expect(
      await verifyReleaseChallenge(config, request, signature, before),
    ).toEqual({ ok: true });
  });

  it("rejects ephemeral keys, struct integers, delegateId and nonce of the wrong shape before checking the signature", async () => {
    const kem = unsigned.ephemeralKemPub;
    const pub = unsigned.ephemeralPub;
    const bad: Partial<UnsignedReleaseRequest>[] = [
      { ephemeralKemPub: kem.slice(0, -2) as Hex },
      { ephemeralKemPub: `${kem}00` },
      { ephemeralKemPub: "0x" },
      { ephemeralKemPub: kem.slice(2) as Hex },
      { ephemeralPub: pub.slice(0, -2) as Hex },
      { ephemeralPub: `0x02${pub.slice(4, 68)}` },
      { ephemeralPub: `0x03${pub.slice(4)}` },
      { ephemeralPub: `0x04${"00".repeat(64)}` },
    ];
    for (const change of bad) {
      // The original signature would fail too; the shape check comes first.
      expect(
        await verifyReleaseChallenge(
          config,
          { ...request, ...change },
          signature,
          before,
        ),
      ).toMatchObject({ ok: false, code: "EPHEMERAL_KEY_INVALID" });
    }
    const malformed: Partial<UnsignedReleaseRequest>[] = [
      { delegateId: unsigned.delegateId.slice(0, -2) as Hex },
      { delegateId: `${unsigned.delegateId}00` },
      { delegateId: unsigned.delegateId.slice(2) as Hex },
      { nonce: unsigned.nonce.slice(0, -2) as Hex },
      { nonce: `${unsigned.nonce}00` },
      { nonce: "0xzz" as Hex },
      { rootVer: -1 },
      { rootVer: 1.5 },
      { exp: Number.MAX_SAFE_INTEGER + 1 },
      { exp: "1" as unknown as number },
    ];
    for (const change of malformed) {
      // CHALLENGE_INVALID wins even beside a bad key.
      for (const keys of [{}, { ephemeralKemPub: "0x" as Hex }]) {
        expect(
          await verifyReleaseChallenge(
            config,
            { ...request, ...keys, ...change },
            signature,
            before,
          ),
        ).toMatchObject({ ok: false, code: "CHALLENGE_INVALID" });
      }
    }
  });
});

describe("release response (drk-spec item 22)", () => {
  beforeEach(() => {
    vi.mocked(wraps.hybridOpen).mockClear();
  });

  it("rebuilds the fixture ct from the shared inputs, byte for byte", async () => {
    const sealed = await hybridSealDeterministic({
      owner: record.owner,
      drkId: record.drkId,
      drk,
      pub: hexToBytes(unsigned.ephemeralPub),
      kemPub: hexToBytes(unsigned.ephemeralKemPub),
      ephemeralPrivateKey: keyFromIndex(responseVector.senderEphemeralKeyIndex),
      encapsulationSeed: hexToBytes(hex0x(responseVector.encapsSeed32)),
    });
    const ct = bytesToHex(sealed.ct).slice(2);
    expect(ct).toBe(responseVector.ct);
    expect(ct).toBe(wrapsFixture.delegate.release.ct);
    expect(sealed.id).toBe(responseVector.id);
    expect(wraps.ctHash(ct)).toBe(responseVector.ctHash);
    expect(ReleaseResponseSchema.parse(response)).toEqual(response);
  });

  it("builds a response the device opens, end to end with generateReleaseKeys", async () => {
    const keys = generateReleaseKeys();
    expect(keys.ephemeralPrivateKey).toHaveLength(32);
    expect(hexToBytes(keys.ephemeralPub)).toHaveLength(65);
    expect(keys.ephemeralPub.slice(0, 4)).toBe("0x04");
    expect(keys.ephemeralKemSecretKey).toHaveLength(2400);
    expect(hexToBytes(keys.ephemeralKemPub)).toHaveLength(1184);
    expect(
      privateKeyToAccount(bytesToHex(keys.ephemeralPrivateKey)).publicKey,
    ).toBe(keys.ephemeralPub);
    const other = generateReleaseKeys();
    expect(other.ephemeralPub).not.toBe(keys.ephemeralPub);
    expect(other.ephemeralKemPub).not.toBe(keys.ephemeralKemPub);

    const challenge: UnsignedReleaseRequest = {
      ...unsigned,
      ephemeralPub: keys.ephemeralPub,
      ephemeralKemPub: keys.ephemeralKemPub,
    };
    const sig = await signReleaseChallenge(owner, config, challenge);
    expect(
      await verifyReleaseChallenge(config, challenge, sig, before),
    ).toEqual({ ok: true });
    const built = await buildReleaseResponse({
      drk,
      owner: record.owner,
      drkId: record.drkId,
      ephemeralPub: challenge.ephemeralPub,
      ephemeralKemPub: challenge.ephemeralKemPub,
      keyState: record,
      signature: recordSignature,
    });
    expect(ReleaseResponseSchema.parse(built)).toEqual(built);
    expect(built.keyState).toEqual(record);
    expect(built.signature).toBe(recordSignature);
    expect(
      await openReleaseResponse(config, {
        response: built,
        expectedOwner: record.owner,
        expectedRootVer: Number(challenge.rootVer),
        ephemeralPrivateKey: keys.ephemeralPrivateKey,
        ephemeralKemSecretKey: keys.ephemeralKemSecretKey,
      }),
    ).toEqual(drk);
    // Two builds to the same keys never repeat a ciphertext.
    const again = await buildReleaseResponse({
      drk,
      owner: record.owner,
      drkId: record.drkId,
      ephemeralPub: challenge.ephemeralPub,
      ephemeralKemPub: challenge.ephemeralKemPub,
      keyState: record,
      signature: recordSignature,
    });
    expect(again.ct).not.toBe(built.ct);
  });

  it("refuses a malformed owner as RECORD_INVALID on both ends", async () => {
    const built = await buildReleaseResponse({
      drk,
      owner: "0xnot-an-address" as Hex,
      drkId: record.drkId,
      ephemeralPub: unsigned.ephemeralPub,
      ephemeralKemPub: unsigned.ephemeralKemPub,
      keyState: record,
      signature: recordSignature,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(built).toBeInstanceOf(ReleaseResponseError);
    expect((built as ReleaseResponseError).code).toBe("RECORD_INVALID");
    for (const expectedOwner of ["0x1234", "not hex", ""]) {
      const error = await openError({
        ...openParams(),
        expectedOwner: expectedOwner as Hex,
      });
      expect(error.code).toBe("RECORD_INVALID");
    }
    expect(wraps.hybridOpen).not.toHaveBeenCalled();
  });

  it("addresses the AAD to the id over the device's two keys", () => {
    const id = releaseResponseId(
      unsigned.ephemeralPub,
      unsigned.ephemeralKemPub,
    );
    expect(id).toBe(responseVector.id);
    expect(id).toBe(wrapsFixture.delegate.release.id);
    expect(responseVector.aad).toBe(
      `vana-drk-wrap/v1|${record.owner}|${record.drkId}|delegate-hybrid|${id}`,
    );
    expect(() => releaseResponseId(unsigned.ephemeralPub, "0x00")).toThrow(
      ReleaseResponseError,
    );
  });

  it("opens the fixture response to the DRK", async () => {
    const opened = await openReleaseResponse(config, openParams());
    expect(bytesToHex(opened).slice(2)).toBe(responseVector.drk);
    expect(responseVector.drk).toBe(fixture.drkId.drk);
    expect(responseVector.plaintext.endsWith(responseVector.drk)).toBe(true);
    // Without the optional rootVer pin, and with a checksummed owner.
    expect(
      await openReleaseResponse(config, {
        ...openParams(),
        expectedRootVer: undefined,
        expectedOwner: owner.address,
      }),
    ).toEqual(opened);
  });

  it("fails on a tampered ct, wrong device keys or a malformed ct", async () => {
    for (const offset of [65 * 2, 1100 * 2, (1257 - 1) * 2]) {
      // Bytes 65 and 1100 are inside kemCt; the last byte is in the tag.
      const flipped = (parseInt(response.ct.slice(offset, offset + 2), 16) ^ 1)
        .toString(16)
        .padStart(2, "0");
      const ct = `${response.ct.slice(0, offset)}${flipped}${response.ct.slice(offset + 2)}`;
      expect((await openError(openParams({ ct }))).code).toBe("DECRYPT_FAILED");
    }
    // Another valid E is no longer the sender's ECDH key.
    const otherE = privateKeyToAccount(
      keyHexFromIndex(fixture.owner.ownerKeyIndex),
    ).publicKey;
    const swapped = `${otherE.slice(2)}${response.ct.slice(130)}`;
    expect((await openError(openParams({ ct: swapped }))).code).toBe(
      "DECRYPT_FAILED",
    );
    // The other device KEM key.
    const otherKem = ml_kem768.keygen(hexToBytes(hex0x(vector.krsKemSeed64)));
    const wrongKem = await openError({
      ...openParams(),
      ephemeralKemSecretKey: otherKem.secretKey,
    });
    expect(wrongKem.code).toBe("DECRYPT_FAILED");
    expect(wrongKem.retryable).toBe(false);
    expect(
      (await openError(openParams({ ct: response.ct.slice(2) }))).code,
    ).toBe("RESPONSE_INVALID");
  });

  it("verifies the record before any decryption", async () => {
    const other = privateKeyToAccount(keyHexFromIndex(vector.krsKeyIndex));
    const forged = await signKeyState(other, config, record);
    const cases: Parameters<typeof openReleaseResponse>[1][] = [
      // Signature by another key.
      openParams({ signature: forged }),
      // A record changed after signing.
      openParams({ keyState: { ...record, rootVer: 2 } }),
      // A record for another owner than the one the device asked for.
      { ...openParams(), expectedOwner: other.address },
      // A validly signed record at another rootVer than the challenge's.
      { ...openParams(), expectedRootVer: 2 },
      // A malformed signature, with a malformed ct beside it.
      openParams({ signature: "0x00", ct: "zz" }),
      // A bad signature beside a garbage ct: the record check still wins.
      openParams({ signature: forged, ct: "zz" }),
    ];
    for (const params of cases) {
      const error = await openError(params);
      expect(error.code).toBe("RECORD_INVALID");
      expect(error.retryable).toBe(false);
    }
    expect(wraps.hybridOpen).not.toHaveBeenCalled();
    await openReleaseResponse(config, openParams());
    expect(wraps.hybridOpen).toHaveBeenCalledTimes(1);
  });

  it("binds the response to the record's owner and drkId", async () => {
    // A response sealed for another drkId: the device builds the AAD from
    // the record, so the box does not open.
    const otherDrk = new Uint8Array(32).fill(7);
    const otherDrkId = drkId(otherDrk);
    const otherRecord = { ...record, drkId: otherDrkId };
    const sealedElsewhere = await buildReleaseResponse({
      drk: otherDrk,
      owner: record.owner,
      drkId: otherDrkId,
      ephemeralPub: unsigned.ephemeralPub,
      ephemeralKemPub: unsigned.ephemeralKemPub,
      keyState: otherRecord,
      signature: await signKeyState(owner, config, otherRecord),
    });
    expect((await openError(openParams({ ct: sealedElsewhere.ct }))).code).toBe(
      "DECRYPT_FAILED",
    );
  });

  it("refuses to build a response that disagrees with the record", async () => {
    const base = {
      drk,
      owner: record.owner,
      drkId: record.drkId,
      ephemeralPub: unsigned.ephemeralPub,
      ephemeralKemPub: unsigned.ephemeralKemPub,
      keyState: record,
      signature: recordSignature,
    };
    const codeOf = (params: typeof base) =>
      buildReleaseResponse(params).then(
        () => undefined,
        (error: ReleaseResponseError) => error.code,
      );
    expect(
      await codeOf({
        ...base,
        owner: privateKeyToAccount(keyHexFromIndex(vector.krsKeyIndex)).address,
      }),
    ).toBe("RECORD_INVALID");
    expect(await codeOf({ ...base, drkId: "00".repeat(16) })).toBe(
      "RECORD_INVALID",
    );
    expect(await codeOf({ ...base, drk: new Uint8Array(32).fill(7) })).toBe(
      "BINDING_MISMATCH",
    );
    expect(
      await codeOf({
        ...base,
        ephemeralKemPub: unsigned.ephemeralKemPub.slice(0, -2) as Hex,
      }),
    ).toBe("RESPONSE_INVALID");
    expect(
      await codeOf({ ...base, ephemeralPub: `0x04${"00".repeat(64)}` }),
    ).toBe("RESPONSE_INVALID");
  });
});

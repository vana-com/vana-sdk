import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { fromHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { keyHexFromIndex } from "../tests/helpers/test-keys";
import wrapsFixture from "../crypto/drk/fixtures/drk-v1.wraps.json";
import { deserializeECIES } from "../crypto/ecies/interface";
import { NodeECIESUint8Provider } from "../crypto/ecies/node";
import {
  DRK_DELIVERY_MAX_AGE_SECONDS,
  DRK_DELIVERY_VERSION,
  DRK_SEALED_ENVELOPE_VERSION,
  buildDrkDelivery,
  buildDrkSealedSecretSubmission,
  encryptDrkDelivery,
  parseDrkDelivery,
  type DrkDelivery,
  type DrkSealedSecretSubmission,
} from "./drk-delivery";
import fixture from "./fixtures/drk-v1.protocol.json";
import mokshaEvidence from "./fixtures/moksha-identity.json";
import {
  MASTER_SIGNATURE_DELIVERY_MAX_AGE_SECONDS,
  type EnclaveIdentityEvidence,
} from "./identity";

const vector = fixture.drkDelivery;
const drk = fromHex(`0x${fixture.drkId.drk}`, "bytes");
/** The real legacy-v1 wrap of the wraps vectors: the capsule a migrated owner delivers. */
const capsule = wrapsFixture.capsule.wrap;

/** Moksha evidence with the vector owner; userPsId, epoch and address are the fixture's. */
const evidence: EnclaveIdentityEvidence = {
  ...(mokshaEvidence as unknown as EnclaveIdentityEvidence),
  ownerAddress: fixture.owner.address as Hex,
};

/** A decryptable enclave: test key 2 (the server index, drk-spec item 24) stands in for the attested key. */
const enclaveScalar = keyHexFromIndex(wrapsFixture.inputs.serverKeyIndex);
const enclave = privateKeyToAccount(enclaveScalar);
const decryptableEvidence: EnclaveIdentityEvidence = {
  ...evidence,
  address: enclave.address,
  publicKey: enclave.publicKey,
};

describe("DrkDelivery (spec 4.9 Enclave)", () => {
  it("fixes the version strings and the v1 freshness window", () => {
    expect(DRK_DELIVERY_VERSION).toBe("vana.ps-enclave.delivery.v2");
    expect(DRK_SEALED_ENVELOPE_VERSION).toBe(2);
    expect(DRK_SEALED_ENVELOPE_VERSION).toBe(vector.envelopeVersion);
    expect(DRK_DELIVERY_MAX_AGE_SECONDS).toBe(
      MASTER_SIGNATURE_DELIVERY_MAX_AGE_SECONDS,
    );
  });

  it("builds the fixture plaintext with the exact JSON bytes", () => {
    const delivery = buildDrkDelivery(
      evidence,
      { drk, streamRoot: "drk" },
      vector.plaintext.issuedAt,
    );
    expect(delivery).toEqual(vector.plaintext);
    expect(JSON.stringify(delivery)).toBe(vector.json);
    expect(delivery.drkId).toBe(fixture.drkId.drkId);
    expect("capsule" in delivery).toBe(false);
  });

  it("appends the capsule last and copies only nonce and ct", () => {
    const delivery = buildDrkDelivery(
      evidence,
      {
        drk,
        streamRoot: "legacy-v1",
        capsule: {
          nonce: capsule.nonce,
          ct: capsule.ct,
          extra: "ignored",
        } as DrkDelivery["capsule"] & { extra: string },
      },
      vector.plaintext.issuedAt,
    );
    const expected =
      vector.json
        .replace('"streamRoot":"drk"', '"streamRoot":"legacy-v1"')
        .slice(0, -1) +
      `,"capsule":{"nonce":"${capsule.nonce}","ct":"${capsule.ct}"}}`;
    expect(JSON.stringify(delivery)).toBe(expected);
    expect(parseDrkDelivery(JSON.parse(expected))).toEqual(delivery);
  });

  it("rejects a malformed capsule at build time", () => {
    expect(() =>
      buildDrkDelivery(evidence, {
        drk,
        streamRoot: "legacy-v1",
        capsule: { nonce: capsule.nonce, ct: capsule.ct.slice(2) },
      }),
    ).toThrow("Malformed capsule: ct");
    expect(() =>
      buildDrkDelivery(evidence, {
        drk,
        streamRoot: "legacy-v1",
        capsule: { nonce: capsule.nonce.toUpperCase(), ct: capsule.ct },
      }),
    ).toThrow("Malformed capsule: nonce");
    expect(() =>
      buildDrkDelivery(evidence, {
        drk,
        streamRoot: "legacy-v1",
        capsule: { nonce: capsule.nonce } as DrkDelivery["capsule"],
      }),
    ).toThrow("Malformed capsule: ct");
  });

  it("rejects a DRK that is not 32 bytes", () => {
    expect(() =>
      buildDrkDelivery(evidence, { drk: drk.subarray(1), streamRoot: "drk" }),
    ).toThrow("DRK must be 32 bytes, got 31");
  });

  it("defaults issuedAt to now in Unix seconds", () => {
    const before = Math.floor(Date.now() / 1000);
    const delivery = buildDrkDelivery(evidence, { drk, streamRoot: "drk" });
    expect(delivery.issuedAt).toBeGreaterThanOrEqual(before);
    expect(delivery.issuedAt).toBeLessThanOrEqual(before + 2);
  });

  it("encrypts and decrypts the exact JSON bytes through the ECIES wire", async () => {
    const delivery = buildDrkDelivery(
      decryptableEvidence,
      { drk, streamRoot: "drk" },
      vector.plaintext.issuedAt,
    );
    const ecies = new NodeECIESUint8Provider();
    const ciphertext = await encryptDrkDelivery(
      delivery,
      decryptableEvidence.publicKey,
      ecies,
    );
    expect(ciphertext.startsWith("0x")).toBe(true);
    const plaintext = await ecies.decrypt(
      fromHex(enclaveScalar, "bytes"),
      deserializeECIES(ciphertext),
    );
    const text = new TextDecoder().decode(plaintext);
    expect(text).toBe(JSON.stringify(delivery));
    expect(parseDrkDelivery(JSON.parse(text))).toEqual(delivery);

    const submission: DrkSealedSecretSubmission =
      buildDrkSealedSecretSubmission(delivery, ciphertext);
    expect(submission).toEqual({
      userPsId: delivery.userPsId,
      epoch: delivery.epoch,
      enclaveAddress: delivery.enclaveAddress,
      ciphertext,
      envelopeVersion: DRK_SEALED_ENVELOPE_VERSION,
      drkId: delivery.drkId,
    });
  });

  it("builds the fixture submission with envelopeVersion 2 and the delivery's drkId", () => {
    const delivery = parseDrkDelivery(vector.plaintext);
    const ciphertext = vector.submission.ciphertext as Hex;
    expect(buildDrkSealedSecretSubmission(delivery, ciphertext)).toEqual(
      vector.submission,
    );
    expect(Object.keys(vector.submission)).toEqual([
      "userPsId",
      "epoch",
      "enclaveAddress",
      "ciphertext",
      "envelopeVersion",
      "drkId",
    ]);
    expect(vector.submission.drkId).toBe(fixture.drkId.drkId);
  });

  it("refuses a public key that does not match the enclave address", async () => {
    const delivery = buildDrkDelivery(evidence, { drk, streamRoot: "drk" });
    await expect(
      encryptDrkDelivery(
        delivery,
        enclave.publicKey,
        new NodeECIESUint8Provider(),
      ),
    ).rejects.toThrow(
      "Public key does not belong to the delivery's enclave address",
    );
  });

  it.each(["0x04", `0x03${"11".repeat(64)}`, `0x04${"gg".repeat(64)}`])(
    "rejects invalid uncompressed public key %s",
    async (publicKey) => {
      const delivery = buildDrkDelivery(evidence, { drk, streamRoot: "drk" });
      await expect(
        encryptDrkDelivery(
          delivery,
          publicKey as Hex,
          new NodeECIESUint8Provider(),
        ),
      ).rejects.toThrow(
        "Public key must be a 65-byte uncompressed secp256k1 key",
      );
    },
  );

  it("refuses a delivery whose drk does not hash to its declared drkId", () => {
    const otherDrk = new Uint8Array(drk);
    otherDrk[0] ^= 0x01;
    const mismatched = {
      ...vector.plaintext,
      drk: `0x${Buffer.from(otherDrk).toString("hex")}`,
    };
    expect(() => parseDrkDelivery(mismatched)).toThrow(
      expect.objectContaining({ name: "WrapError", code: "BINDING_MISMATCH" }),
    );
  });

  it("refuses unknown keys like every other protocol schema", () => {
    expect(() => parseDrkDelivery({ ...vector.plaintext, extra: 1 })).toThrow(
      ZodError,
    );
    expect(() =>
      parseDrkDelivery({
        ...vector.plaintext,
        capsule: { nonce: capsule.nonce, ct: capsule.ct, extra: 1 },
      }),
    ).toThrow(ZodError);
  });

  it("validates the plaintext shape", () => {
    expect(parseDrkDelivery(vector.plaintext)).toEqual(vector.plaintext);
    expect(() =>
      parseDrkDelivery({
        ...vector.plaintext,
        v: "vana.ps-enclave.delivery.v1",
      }),
    ).toThrow(ZodError);
    expect(() =>
      parseDrkDelivery({ ...vector.plaintext, drk: fixture.drkId.drk }),
    ).toThrow(ZodError);
    expect(() =>
      parseDrkDelivery({ ...vector.plaintext, drkId: "zz" }),
    ).toThrow(ZodError);
    expect(() =>
      parseDrkDelivery({ ...vector.plaintext, streamRoot: "sig" }),
    ).toThrow(ZodError);
    expect(() =>
      parseDrkDelivery({
        ...vector.plaintext,
        capsule: { nonce: "00", ct: "00" },
      }),
    ).toThrow(ZodError);
    // The capsule is the legacy-v1 wrap body: 12-byte nonce, 81-byte GCM output.
    expect(() =>
      parseDrkDelivery({
        ...vector.plaintext,
        capsule: { nonce: capsule.nonce, ct: capsule.ct.slice(2) },
      }),
    ).toThrow(ZodError);
    expect(
      parseDrkDelivery({
        ...vector.plaintext,
        capsule: { nonce: capsule.nonce, ct: capsule.ct },
      }).capsule,
    ).toEqual({ nonce: capsule.nonce, ct: capsule.ct });
  });
});

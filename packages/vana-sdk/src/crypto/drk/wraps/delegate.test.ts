import { describe, it, expect } from "vitest";
import { hexToBytes } from "viem";
import * as secp256k1 from "@noble/secp256k1";
import fixture from "../fixtures/drk-v1.wraps.json";
import { keyFromIndex } from "../../../tests/helpers/test-keys";
import { NodeECIESUint8Provider } from "../../ecies/node";
import { deserializeECIES } from "../../ecies/interface";
import {
  DELEGATE_CT_LENGTH,
  DELEGATE_PLAINTEXT_LENGTH,
  delegateId,
  delegatePlaintext,
  parseDelegatePlaintext,
  unwrapDelegate,
  wrapToDelegate,
} from "./delegate";
import { ctHash } from "./ct-hash";
import { WrapError, WrapSchema, type DelegateWrap } from "./types";

const provider = new NodeECIESUint8Provider();
const { owner } = fixture.inputs;
const drkId = fixture.drkId.value;
const drk = hexToBytes(`0x${fixture.inputs.drk}`);
const binding = { owner, drkId };
const serverWrap = fixture.delegate.server.wrap as DelegateWrap;
const serverCt = fixture.delegate.server.ct;
const serverKey = keyFromIndex(fixture.inputs.serverKeyIndex);
const krsKey = keyFromIndex(fixture.inputs.krsKeyIndex);
const krsPub = fixture.delegate.krs.pub;
// Plain-delegate id of the KRS secp256k1 key alone; the KRS itself is a
// delegate-hybrid holder, so this is only an id vector.
const KRS_SECP_DELEGATE_ID = fixture.delegate.krsPlainDelegateId;
const bytes = (hex: string) => hexToBytes(`0x${hex}`);
const flipHex = (hex: string, byteIndex: number) => {
  const b = bytes(hex);
  b[byteIndex] ^= 0x01;
  return Buffer.from(b).toString("hex");
};

describe("ctHash (spec item 11)", () => {
  it("is hex(SHA-256(ct bytes)) of the fixture ciphertext", () => {
    expect(ctHash(serverCt)).toBe(serverWrap.ctHash);
    expect(ctHash(bytes(serverCt))).toBe(serverWrap.ctHash);
    expect(ctHash(fixture.delegate.krs.ct)).toBe(fixture.delegate.krs.ctHash);
  });

  it("rejects prefixed or uppercase hex", () => {
    expect(() => ctHash(`0x${serverCt}`)).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
    expect(() => ctHash(serverCt.toUpperCase())).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  });
});

describe("delegateId (spec 4.4)", () => {
  it("is keccak256 over the domain and the uncompressed key, hex without 0x", () => {
    expect(delegateId(bytes(serverWrap.pub))).toBe(serverWrap.id);
    expect(delegateId(bytes(krsPub))).toBe(KRS_SECP_DELEGATE_ID);
    expect(serverWrap.id).toMatch(/^[0-9a-f]{64}$/);
  });

  it("normalizes a compressed key through the provider", () => {
    const compressed = secp256k1.getPublicKey(serverKey, true);
    expect(compressed.length).toBe(33);
    expect(delegateId(compressed, provider)).toBe(serverWrap.id);
  });

  it("rejects a compressed key without a provider and a malformed key", () => {
    const compressed = secp256k1.getPublicKey(serverKey, true);
    expect(() => delegateId(compressed)).toThrow(WrapError);
    expect(() => delegateId(new Uint8Array(64), provider)).toThrow();
  });
});

describe("delegatePlaintext (spec 4.4)", () => {
  it("is prefix || owner20 || drkId16 || drk32", () => {
    const pt = delegatePlaintext(owner, drkId, drk);
    expect(pt.length).toBe(DELEGATE_PLAINTEXT_LENGTH);
    expect(pt).toEqual(bytes(fixture.delegate.plaintext));
  });

  it("parses back to the drk when the binding matches", () => {
    expect(
      parseDelegatePlaintext(bytes(fixture.delegate.plaintext), binding),
    ).toEqual(drk);
  });

  it("rejects a foreign owner, a foreign drkId, a bad prefix and a bad length", () => {
    const pt = bytes(fixture.delegate.plaintext);
    const other = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
    expect(() => parseDelegatePlaintext(pt, { owner: other, drkId })).toThrow(
      expect.objectContaining({ code: "BINDING_MISMATCH" }),
    );
    expect(() =>
      parseDelegatePlaintext(pt, { owner, drkId: "00".repeat(16) }),
    ).toThrow(expect.objectContaining({ code: "BINDING_MISMATCH" }));
    const badPrefix = new Uint8Array(pt);
    badPrefix[0] ^= 0x01;
    expect(() => parseDelegatePlaintext(badPrefix, binding)).toThrow(
      expect.objectContaining({ code: "BINDING_MISMATCH" }),
    );
    expect(() => parseDelegatePlaintext(pt.subarray(0, 87), binding)).toThrow(
      expect.objectContaining({ code: "BINDING_MISMATCH" }),
    );
  });
});

describe("unwrapDelegate against the fixed-ephemeral vector", () => {
  it("decrypts the server ct to the drk", async () => {
    const enc = deserializeECIES(serverCt);
    expect(enc.ephemPublicKey).toEqual(bytes(fixture.delegate.ephemeralPub));
    expect(enc.iv).toEqual(bytes(fixture.inputs.eciesIv16));
    expect(bytes(serverCt).length).toBe(DELEGATE_CT_LENGTH);
    await expect(
      unwrapDelegate(provider, serverKey, serverWrap, serverCt, binding),
    ).resolves.toEqual(drk);
  });

  it("fails with the wrong private key", async () => {
    await expect(
      unwrapDelegate(provider, krsKey, serverWrap, serverCt, binding),
    ).rejects.toThrow(expect.objectContaining({ code: "DECRYPT_FAILED" }));
  });

  it("fails when the expected owner or drkId differs", async () => {
    await expect(
      unwrapDelegate(provider, serverKey, serverWrap, serverCt, {
        owner: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
        drkId,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "BINDING_MISMATCH" }));
    await expect(
      unwrapDelegate(provider, serverKey, serverWrap, serverCt, {
        owner,
        drkId: "ff".repeat(16),
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "BINDING_MISMATCH" }));
  });

  it("rejects a wrap whose id does not match its pub", async () => {
    const forged = { ...serverWrap, id: KRS_SECP_DELEGATE_ID };
    await expect(
      unwrapDelegate(provider, serverKey, forged, serverCt, binding),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("rejects a ct whose SHA-256 differs from the record's ctHash, before decrypting", async () => {
    // A flipped MAC byte would also fail ECIES; the ctHash check must fire first.
    const tampered = flipHex(serverCt, DELEGATE_CT_LENGTH - 1);
    await expect(
      unwrapDelegate(provider, serverKey, serverWrap, tampered, binding),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    const otherHash = { ...serverWrap, ctHash: "00".repeat(32) };
    await expect(
      unwrapDelegate(provider, serverKey, otherHash, serverCt, binding),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("rejects a malformed ct", async () => {
    for (const ct of [
      `0x${serverCt}`,
      serverCt.slice(0, -2),
      `${serverCt}0`,
      "",
    ]) {
      await expect(
        unwrapDelegate(provider, serverKey, serverWrap, ct, binding),
      ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    }
  });
});

describe("unwrapDelegate: the carried DRK must hash to the expected drkId", () => {
  it("refuses a wrap labelled with the record's drkId that carries another DRK", async () => {
    const otherDrk = new Uint8Array(drk);
    otherDrk[0] ^= 0x01;
    const { wrap, ct } = await wrapToDelegate(provider, {
      owner,
      drkId,
      drk: otherDrk,
      pub: secp256k1.getPublicKey(serverKey, false),
      role: "server",
      label: "server",
    });
    await expect(
      unwrapDelegate(provider, serverKey, wrap, ct, binding),
    ).rejects.toThrow(
      expect.objectContaining({ name: "WrapError", code: "BINDING_MISMATCH" }),
    );
    expect(() =>
      parseDelegatePlaintext(
        delegatePlaintext(owner, drkId, otherDrk),
        binding,
      ),
    ).toThrow(expect.objectContaining({ code: "BINDING_MISMATCH" }));
  });
});

describe("wrapToDelegate", () => {
  it("returns the record wrap and its ct, which the holder can open", async () => {
    const { wrap, ct } = await wrapToDelegate(provider, {
      owner,
      drkId,
      drk,
      pub: bytes(serverWrap.pub),
      role: "server",
      label: fixture.inputs.serverLabel,
    });
    expect(wrap.kind).toBe("delegate");
    expect(wrap.id).toBe(serverWrap.id);
    expect(wrap.role).toBe("server");
    expect(wrap.label).toBe("Test server");
    expect(wrap.pub).toBe(serverWrap.pub);
    // iv(16) || ephemPub(65) || 96 bytes of CBC output (88 B padded) || mac(32)
    expect(ct).toMatch(/^[0-9a-f]+$/);
    expect(ct.length).toBe(2 * DELEGATE_CT_LENGTH);
    expect(wrap.ctHash).toBe(ctHash(ct));
    expect(Object.keys(wrap).sort()).toEqual([
      "ctHash",
      "id",
      "kind",
      "label",
      "pub",
      "role",
    ]);
    expect(WrapSchema.parse(JSON.parse(JSON.stringify(wrap)))).toEqual(wrap);
    await expect(
      unwrapDelegate(provider, serverKey, wrap, ct, binding),
    ).resolves.toEqual(drk);
  });

  it("accepts a compressed recipient key and stores it uncompressed", async () => {
    const { wrap, ct } = await wrapToDelegate(provider, {
      owner,
      drkId,
      drk,
      pub: secp256k1.getPublicKey(serverKey, true),
      role: "enclave",
      label: "",
    });
    expect(wrap.pub).toBe(serverWrap.pub);
    expect(wrap.id).toBe(serverWrap.id);
    expect(wrap.role).toBe("enclave");
    await expect(
      unwrapDelegate(provider, serverKey, wrap, ct, binding),
    ).resolves.toEqual(drk);
  });

  it("refuses role krs (the KRS is a delegate-hybrid holder)", async () => {
    await expect(
      wrapToDelegate(provider, {
        owner,
        drkId,
        drk,
        pub: bytes(krsPub),
        role: "krs" as never,
        label: "",
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("rejects a drk that is not 32 bytes", async () => {
    await expect(
      wrapToDelegate(provider, {
        owner,
        drkId,
        drk: drk.subarray(0, 31),
        pub: bytes(serverWrap.pub),
        role: "server",
        label: "",
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });
});

import { describe, it, expect, vi } from "vitest";
import { hexToBytes } from "viem";
import * as secp256k1 from "@noble/secp256k1";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { sha256 } from "@noble/hashes/sha2";
import fixture from "../fixtures/drk-v1.wraps.json";
import { keyFromIndex } from "../../../tests/helpers/test-keys";
import { NodeECIESUint8Provider } from "../../ecies/node";
import { commonAad } from "./aad";
import {
  HYBRID_CT_LENGTH,
  ML_KEM_768_CIPHERTEXT_LENGTH,
  ML_KEM_768_PUBLIC_KEY_LENGTH,
  hybridDelegateId,
  hybridKdfInfo,
  hybridKek,
  hybridOpen,
  hybridSeal,
  hybridSharedSecret,
  unwrapHybrid,
  wrapToHybrid,
} from "./hybrid";
import {
  hybridSealDeterministic,
  wrapToHybridDeterministic,
} from "../../../tests/helpers/hybrid-deterministic";
import * as wrapsIndex from "./index";
import { WrapSchema, type DelegateHybridWrap } from "./types";

const bytes = (hex: string) => hexToBytes(`0x${hex.replace(/^0x/, "")}`);
const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const flip = (b: Uint8Array, i: number) => {
  const out = new Uint8Array(b);
  out[i] ^= 0x01;
  return out;
};

const { owner } = fixture.inputs;
const drkId = fixture.drkId.value;
const drk = bytes(fixture.inputs.drk);
const binding = { owner, drkId };
const krs = fixture.delegate.krs;
const release = fixture.delegate.release;
const krsWrap = krs.wrap as DelegateHybridWrap;
const krsKey = keyFromIndex(fixture.inputs.krsKeyIndex);
const krsKem = ml_kem768.keygen(bytes(krs.kemSeed64));
const deviceKey = keyFromIndex(release.recipientKeyIndex);
const deviceKem = ml_kem768.keygen(bytes(release.kemSeed64));

/** Exposes the ECIES provider's ECDH so ss1 can be compared to it. */
class EcdhProbe extends NodeECIESUint8Provider {
  ecdh(pub: Uint8Array, priv: Uint8Array): Uint8Array {
    return this.performECDH(pub, priv);
  }
}

describe("fixture inputs (item 20)", () => {
  it("derive the fixture keys from the seeds", () => {
    expect(krs.kemSeed64).toBe(fixture.inputs.krsKemSeed64);
    expect(release.kemSeed64).toBe(fixture.inputs.deviceKemSeed64);
    expect(toHex(krsKem.publicKey)).toBe(krs.kemPub);
    expect(toHex(sha256(krsKem.secretKey))).toBe(krs.kemSecretKeySha256);
    expect(toHex(deviceKem.publicKey)).toBe(release.kemPub);
    expect(toHex(sha256(deviceKem.secretKey))).toBe(release.kemSecretKeySha256);
    expect(toHex(secp256k1.getPublicKey(krsKey, false))).toBe(krs.pub);
    expect(toHex(secp256k1.getPublicKey(deviceKey, false))).toBe(release.pub);
    expect(krsKem.publicKey.length).toBe(ML_KEM_768_PUBLIC_KEY_LENGTH);
  });

  it("use distinct ephemeral keys for the KRS wrap and the release", () => {
    expect(krs.ephemeralKeyIndex).toBe(fixture.inputs.hybridEphemeralKeyIndex);
    expect(release.ephemeralKeyIndex).toBe(
      fixture.inputs.releaseSenderEphemeralKeyIndex,
    );
    expect(release.recipientKeyIndex).toBe(
      fixture.inputs.releaseEphemeralKeyIndex,
    );
    expect(krs.ephemeralPub).not.toBe(release.ephemeralPub);
  });
});

for (const [name, v] of [
  ["krs wrap", krs],
  ["release response", release],
] as const) {
  describe(`hybrid steps against the ${name} vector (item 19)`, () => {
    const pub = bytes(v.pub);
    const kemPub = bytes(v.kemPub);
    const ePriv = keyFromIndex(v.ephemeralKeyIndex);

    it("id = keccak256(domain || pub65 || kemPub1184)", () => {
      expect(hybridDelegateId(pub, kemPub)).toBe(v.id);
    });

    it("ss1 is the ECIES provider's shared secret", () => {
      expect(toHex(secp256k1.getPublicKey(ePriv, false))).toBe(v.ephemeralPub);
      const ss1 = hybridSharedSecret(ePriv, pub);
      expect(toHex(ss1)).toBe(v.ss1);
      expect(new EcdhProbe().ecdh(pub, ePriv)).toEqual(ss1);
    });

    it("ss2, kemCt from Encaps_internal(kemPub, m)", () => {
      const { cipherText, sharedSecret } = ml_kem768.encapsulate(
        kemPub,
        bytes(v.encapsSeed32),
      );
      expect(toHex(cipherText)).toBe(v.kemCt);
      expect(toHex(sharedSecret)).toBe(v.ss2);
      expect(cipherText.length).toBe(ML_KEM_768_CIPHERTEXT_LENGTH);
    });

    it("info and kek", () => {
      const info = hybridKdfInfo(
        bytes(v.ephemeralPub),
        bytes(v.kemCt),
        pub,
        kemPub,
      );
      expect(toHex(info)).toBe(v.info);
      expect(info.length).toBe(2420);
      expect(
        toHex(
          hybridKek(
            bytes(v.ss1),
            bytes(v.ss2),
            bytes(v.ephemeralPub),
            bytes(v.kemCt),
            pub,
            kemPub,
          ),
        ),
      ).toBe(v.kek);
    });

    it("hybridSealDeterministic with the fixed seeds reproduces ct byte for byte", async () => {
      expect(
        new TextDecoder().decode(
          commonAad(owner, drkId, "delegate-hybrid", v.id),
        ),
      ).toBe(v.aad);
      const sealed = await hybridSealDeterministic({
        owner,
        drkId,
        drk,
        pub,
        kemPub,
        ephemeralPrivateKey: ePriv,
        encapsulationSeed: bytes(v.encapsSeed32),
      });
      expect(sealed.id).toBe(v.id);
      expect(toHex(sealed.ct)).toBe(v.ct);
      expect(sealed.ct.length).toBe(HYBRID_CT_LENGTH);
      expect(sealed.ctHash).toBe(v.ctHash);
      expect(toHex(sealed.ct.subarray(0, 65))).toBe(v.ephemeralPub);
      expect(toHex(sealed.ct.subarray(65, 65 + 1088))).toBe(v.kemCt);
    });
  });
}

describe("hybridOpen", () => {
  const kemSk = krsKem.secretKey;
  const ct = bytes(krs.ct);
  const open = (
    c: Uint8Array | string,
    sk: Uint8Array = kemSk,
    priv: Uint8Array = krsKey,
  ) =>
    hybridOpen({
      privateKey: priv,
      kemSecretKey: sk,
      ct: c,
      expected: binding,
    });

  it("opens the KRS fixture ct (bytes or hex)", async () => {
    await expect(open(ct)).resolves.toEqual(drk);
    await expect(open(krs.ct)).resolves.toEqual(drk);
  });

  it("opens the release fixture ct with the device's ephemeral keys", async () => {
    await expect(
      hybridOpen({
        privateKey: deviceKey,
        kemSecretKey: deviceKem.secretKey,
        ct: release.ct,
        expected: binding,
        id: release.id,
      }),
    ).resolves.toEqual(drk);
  });

  it("refuses an id that is not over its own keys", async () => {
    await expect(
      hybridOpen({
        privateKey: krsKey,
        kemSecretKey: kemSk,
        ct,
        expected: binding,
        id: release.id,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("fails on a flipped byte in E (invalid point or wrong kek)", async () => {
    // byte 0 breaks the 04 prefix, byte 1 changes x.
    for (const i of [0, 1, 64]) {
      await expect(open(flip(ct, i))).rejects.toThrow(
        expect.objectContaining({
          code: expect.stringMatching(/^(INVALID_INPUT|DECRYPT_FAILED)$/),
        }),
      );
    }
    await expect(open(flip(ct, 0))).rejects.toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  });

  it("fails at the GCM tag on a flipped byte in kemCt (decaps never fails)", async () => {
    for (const i of [65, 65 + 500, 65 + 1087]) {
      await expect(open(flip(ct, i))).rejects.toThrow(
        expect.objectContaining({ code: "DECRYPT_FAILED" }),
      );
    }
  });

  it("fails on a flipped byte in the GCM box or tag", async () => {
    for (const i of [1153, 1153 + 87, HYBRID_CT_LENGTH - 1]) {
      await expect(open(flip(ct, i))).rejects.toThrow(
        expect.objectContaining({ code: "DECRYPT_FAILED" }),
      );
    }
  });

  it("rejects a wrong length", async () => {
    await expect(open(ct.subarray(0, HYBRID_CT_LENGTH - 1))).rejects.toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
    await expect(open(`0x${krs.ct}`)).rejects.toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  });

  it("another ML-KEM key decapsulates without error but GCM fails", async () => {
    const other = ml_kem768.keygen(new Uint8Array(64).fill(7));
    // Decapsulation alone succeeds with the wrong key (implicit rejection).
    expect(() =>
      ml_kem768.decapsulate(new Uint8Array(bytes(krs.kemCt)), other.secretKey),
    ).not.toThrow();
    // The id check is off here (no id), so the failure is at the tag.
    await expect(open(ct, other.secretKey)).rejects.toThrow(
      expect.objectContaining({ code: "DECRYPT_FAILED" }),
    );
  });

  it("the wrong secp256k1 key fails at the tag", async () => {
    await expect(open(ct, kemSk, deviceKey)).rejects.toThrow(
      expect.objectContaining({ code: "DECRYPT_FAILED" }),
    );
  });

  it("fails at the tag for a foreign owner, because the owner is in the AAD", async () => {
    await expect(
      hybridOpen({
        privateKey: krsKey,
        kemSecretKey: kemSk,
        ct,
        expected: {
          owner: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
          drkId,
        },
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "DECRYPT_FAILED" }));
  });

  it("rejects a malformed ML-KEM secret key", async () => {
    await expect(open(ct, kemSk.subarray(0, 2399))).rejects.toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  });
});

describe("hybridSeal", () => {
  it("is randomized without seeds and round trips", async () => {
    const params = {
      owner,
      drkId,
      drk,
      pub: bytes(krs.pub),
      kemPub: bytes(krs.kemPub),
    };
    const a = await hybridSeal(params);
    const b = await hybridSeal(params);
    expect(toHex(a.ct)).not.toBe(toHex(b.ct));
    expect(a.id).toBe(krs.id);
    await expect(
      hybridOpen({
        privateKey: krsKey,
        kemSecretKey: krsKem.secretKey,
        ct: a.ct,
        expected: binding,
        id: a.id,
      }),
    ).resolves.toEqual(drk);
  });

  it("zeroes the ephemeral private key it generated", async () => {
    let generated: Uint8Array | undefined;
    const real = secp256k1.utils.randomPrivateKey;
    const spy = vi
      .spyOn(secp256k1.utils, "randomPrivateKey")
      .mockImplementation(() => (generated = real()));
    try {
      const sealed = await hybridSeal({
        owner,
        drkId,
        drk,
        pub: bytes(krs.pub),
        kemPub: bytes(krs.kemPub),
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(generated).toBeDefined();
      expect(generated?.every((b) => b === 0)).toBe(true);
      // The ct still carries the (non-zero) public half.
      expect(sealed.ct[0]).toBe(0x04);
    } finally {
      spy.mockRestore();
    }
  });

  it("takes no caller-chosen ephemeral key or encapsulation seed", async () => {
    const params = {
      owner,
      drkId,
      drk,
      pub: bytes(krs.pub),
      kemPub: bytes(krs.kemPub),
      ephemeralPrivateKey: keyFromIndex(krs.ephemeralKeyIndex),
      encapsulationSeed: bytes(krs.encapsSeed32),
    };
    // Extra fields are ignored: the output is fresh, never the fixture ct.
    const sealed = await hybridSeal(params);
    expect(toHex(sealed.ct)).not.toBe(krs.ct);
    expect(toHex(sealed.ct.subarray(0, 65))).not.toBe(krs.ephemeralPub);
    const wrapped = await wrapToHybrid(undefined, { ...params, label: "" });
    expect(wrapped.ct).not.toBe(krs.ct);
  });

  it("refuses an id that is not over the recipient keys", async () => {
    await expect(
      hybridSeal({
        owner,
        drkId,
        drk,
        pub: bytes(krs.pub),
        kemPub: bytes(krs.kemPub),
        id: release.id,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("rejects an encapsulation key that fails the FIPS 203 modulus check", async () => {
    // Set the first 12-bit coefficient to 0xfff (>= q = 3329).
    const bad = new Uint8Array(bytes(krs.kemPub));
    bad[0] = 0xff;
    bad[1] |= 0x0f;
    await expect(
      hybridSeal({ owner, drkId, drk, pub: bytes(krs.pub), kemPub: bad }),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("rejects a pub that is not a curve point and a short kemPub", async () => {
    const badPub = new Uint8Array(65);
    badPub[0] = 4;
    await expect(
      hybridSeal({ owner, drkId, drk, pub: badPub, kemPub: bytes(krs.kemPub) }),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    await expect(
      hybridSeal({
        owner,
        drkId,
        drk,
        pub: bytes(krs.pub),
        kemPub: bytes(krs.kemPub).subarray(0, 1183),
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });
});

describe("wrapToHybrid / unwrapHybrid", () => {
  it("wrapToHybrid with the fixture seeds yields the fixture record and ct", async () => {
    const { wrap, ct } = await wrapToHybridDeterministic(undefined, {
      owner,
      drkId,
      drk,
      pub: bytes(krs.pub),
      kemPub: bytes(krs.kemPub),
      label: fixture.inputs.krsLabel,
      ephemeralPrivateKey: keyFromIndex(krs.ephemeralKeyIndex),
      encapsulationSeed: bytes(krs.encapsSeed32),
    });
    expect(wrap).toEqual(krsWrap);
    expect(Object.keys(wrap)).toEqual([
      "kind",
      "id",
      "role",
      "label",
      "pub",
      "kemPub",
      "ctHash",
    ]);
    expect(ct).toBe(krs.ct);
    expect(WrapSchema.parse(JSON.parse(JSON.stringify(wrap)))).toEqual(wrap);
  });

  it("accepts a compressed secp256k1 key through a provider", async () => {
    const { wrap } = await wrapToHybrid(new NodeECIESUint8Provider(), {
      owner,
      drkId,
      drk,
      pub: secp256k1.getPublicKey(krsKey, true),
      kemPub: bytes(krs.kemPub),
      label: "",
    });
    expect(wrap.pub).toBe(krs.pub);
    expect(wrap.id).toBe(krs.id);
    await expect(
      wrapToHybrid(undefined, {
        owner,
        drkId,
        drk,
        pub: secp256k1.getPublicKey(krsKey, true),
        kemPub: bytes(krs.kemPub),
        label: "",
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("unwrapHybrid opens the fixture wrap", async () => {
    await expect(
      unwrapHybrid(krsKey, krsKem.secretKey, krsWrap, krs.ct, binding),
    ).resolves.toEqual(drk);
  });

  it("unwrapHybrid refuses a ct that does not hash to ctHash, before decrypting", async () => {
    const tampered = toHex(flip(bytes(krs.ct), HYBRID_CT_LENGTH - 1));
    await expect(
      unwrapHybrid(krsKey, krsKem.secretKey, krsWrap, tampered, binding),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("unwrapHybrid refuses a wrap that is not addressed to the holder's keys", async () => {
    await expect(
      unwrapHybrid(deviceKey, deviceKem.secretKey, krsWrap, krs.ct, binding),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    const forged = { ...krsWrap, id: release.id };
    await expect(
      unwrapHybrid(krsKey, krsKem.secretKey, forged, krs.ct, binding),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    await expect(
      unwrapHybrid(
        krsKey,
        krsKem.secretKey,
        { ...krsWrap, kind: "delegate" } as never,
        krs.ct,
        binding,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("unwrapHybrid with a foreign drkId fails", async () => {
    await expect(
      unwrapHybrid(krsKey, krsKem.secretKey, krsWrap, krs.ct, {
        owner,
        drkId: "ff".repeat(16),
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "DECRYPT_FAILED" }));
  });
});

describe("hybrid: the carried DRK must hash to the expected drkId", () => {
  it("hybridOpen and unwrapHybrid refuse a wrap labelled with the record's drkId that carries another DRK", async () => {
    const otherDrk = flip(drk, 0);
    const { wrap, ct } = await wrapToHybrid(undefined, {
      owner,
      drkId,
      drk: otherDrk,
      pub: bytes(krs.pub),
      kemPub: bytes(krs.kemPub),
      label: "krs",
    });
    await expect(
      hybridOpen({
        privateKey: krsKey,
        kemSecretKey: krsKem.secretKey,
        ct,
        expected: binding,
      }),
    ).rejects.toThrow(
      expect.objectContaining({ name: "WrapError", code: "BINDING_MISMATCH" }),
    );
    await expect(
      unwrapHybrid(krsKey, krsKem.secretKey, wrap, ct, binding),
    ).rejects.toThrow(
      expect.objectContaining({ name: "WrapError", code: "BINDING_MISMATCH" }),
    );
  });
});

describe("hybrid-deterministic (test vectors only)", () => {
  it("is not exported from the wraps barrel", () => {
    const names = Object.keys(wrapsIndex);
    expect(names).not.toContain("hybridSealDeterministic");
    expect(names).not.toContain("wrapToHybridDeterministic");
    expect(names).toContain("hybridSeal");
    expect(names).toContain("wrapToHybrid");
  });

  it("does not zero the caller's ephemeral key", async () => {
    const ePriv = keyFromIndex(krs.ephemeralKeyIndex);
    const m = bytes(krs.encapsSeed32);
    await hybridSealDeterministic({
      owner,
      drkId,
      drk,
      pub: bytes(krs.pub),
      kemPub: bytes(krs.kemPub),
      ephemeralPrivateKey: ePriv,
      encapsulationSeed: m,
    });
    expect(ePriv).toEqual(keyFromIndex(krs.ephemeralKeyIndex));
    expect(toHex(m)).toBe(krs.encapsSeed32);
  });

  it("output equals the fixture and opens with the production hybridOpen / unwrapHybrid", async () => {
    for (const [v, priv, kem] of [
      [krs, krsKey, krsKem],
      [release, deviceKey, deviceKem],
    ] as const) {
      const sealed = await hybridSealDeterministic({
        owner,
        drkId,
        drk,
        pub: bytes(v.pub),
        kemPub: bytes(v.kemPub),
        ephemeralPrivateKey: keyFromIndex(v.ephemeralKeyIndex),
        encapsulationSeed: bytes(v.encapsSeed32),
      });
      expect(toHex(sealed.ct)).toBe(v.ct);
      expect(sealed.ctHash).toBe(v.ctHash);
      await expect(
        hybridOpen({
          privateKey: priv,
          kemSecretKey: kem.secretKey,
          ct: sealed.ct,
          expected: binding,
          id: sealed.id,
        }),
      ).resolves.toEqual(drk);
    }
    const { wrap, ct } = await wrapToHybridDeterministic(undefined, {
      owner,
      drkId,
      drk,
      pub: bytes(krs.pub),
      kemPub: bytes(krs.kemPub),
      label: fixture.inputs.krsLabel,
      ephemeralPrivateKey: keyFromIndex(krs.ephemeralKeyIndex),
      encapsulationSeed: bytes(krs.encapsSeed32),
    });
    await expect(
      unwrapHybrid(krsKey, krsKem.secretKey, wrap, ct, binding),
    ).resolves.toEqual(drk);
  });

  it("hybrid.ts exposes no injectable-randomness path", async () => {
    const mod = await import("./hybrid");
    for (const name of [
      "sealWithEphemeral",
      "wrapWithSeal",
      "hybridSealDeterministic",
      "wrapToHybridDeterministic",
    ]) {
      expect(Object.keys(mod)).not.toContain(name);
    }
  });

  it("rejects a seed of the wrong length", async () => {
    await expect(
      hybridSealDeterministic({
        owner,
        drkId,
        drk,
        pub: bytes(krs.pub),
        kemPub: bytes(krs.kemPub),
        ephemeralPrivateKey: keyFromIndex(krs.ephemeralKeyIndex),
        encapsulationSeed: new Uint8Array(31),
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });
});

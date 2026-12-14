import { describe, it, expect } from "vitest";
import { hexToBytes, bytesToHex } from "viem";
import fixture from "../fixtures/drk-v1.wraps.json";
import {
  CROCKFORD_ALPHABET,
  codeKek,
  codeSalt,
  encodeCode,
  generateCode,
  normalizeCode,
  unwrapCode,
  wrapToCode,
} from "./code";
import { WrapSchema, type CodeWrap } from "./types";

const { owner } = fixture.inputs;
const drkId = fixture.drkId.value;
const bytes = (hex: string) => hexToBytes(`0x${hex}`);
const drk = bytes(fixture.inputs.drk);
const code16 = bytes(fixture.inputs.code16);
const nonce = bytes(fixture.inputs.codeNonce12);
const binding = { owner, drkId };
const expectedWrap = fixture.code.wrap as CodeWrap;
const cases = fixture.code.normalization;

describe("recovery code encoding (spec 4.4 factor:code)", () => {
  it("uses the Crockford alphabet", () => {
    expect(CROCKFORD_ALPHABET).toBe("0123456789ABCDEFGHJKMNPQRSTVWXYZ");
    expect(CROCKFORD_ALPHABET.length).toBe(32);
  });

  it("encodes 16 bytes as 26 symbols in groups of four", () => {
    expect(encodeCode(code16)).toBe(fixture.code.display);
    expect(encodeCode(code16).replace(/-/g, "")).toBe(fixture.code.raw);
    expect(encodeCode(code16).replace(/-/g, "").length).toBe(26);
  });

  it("rejects a code that is not 16 bytes", () => {
    expect(() => encodeCode(new Uint8Array(15))).toThrow(/16/);
  });

  it("decodes the displayed form back to the 16 bytes", () => {
    expect(normalizeCode(fixture.code.display)).toEqual(code16);
    expect(normalizeCode(fixture.code.raw)).toEqual(code16);
  });

  it("is case-insensitive and strips whitespace", () => {
    expect(normalizeCode(cases.lowercaseWithSpaces)).toEqual(code16);
    expect(normalizeCode(` ${fixture.code.display}\n`)).toEqual(code16);
  });

  it("maps I and L to 1 and O to 0", () => {
    expect(normalizeCode(cases.ilSubstitutions)).toEqual(code16);
    expect(normalizeCode(cases.oSubstitution)).toEqual(code16);
    expect(normalizeCode(cases.ilSubstitutions.toLowerCase())).toEqual(code16);
  });

  it("rejects characters outside the alphabet", () => {
    expect(() => normalizeCode(cases.invalid)).toThrow(
      expect.objectContaining({ code: "INVALID_CODE" }),
    );
    expect(() => normalizeCode(`${fixture.code.raw.slice(0, 25)}*`)).toThrow(
      expect.objectContaining({ code: "INVALID_CODE" }),
    );
  });

  it("rejects a wrong length", () => {
    expect(() => normalizeCode(fixture.code.raw.slice(0, 25))).toThrow(
      expect.objectContaining({ code: "INVALID_CODE" }),
    );
    expect(() => normalizeCode(`${fixture.code.raw}0`)).toThrow(
      expect.objectContaining({ code: "INVALID_CODE" }),
    );
    expect(() => normalizeCode("")).toThrow(
      expect.objectContaining({ code: "INVALID_CODE" }),
    );
  });

  it("rejects non-zero padding bits in the final symbol", () => {
    // The last symbol carries 3 data bits; its 2 low bits must be zero.
    const raw = fixture.code.raw;
    const last = CROCKFORD_ALPHABET.indexOf(raw[25]);
    const tampered = raw.slice(0, 25) + CROCKFORD_ALPHABET[last | 0x01];
    expect(() => normalizeCode(tampered)).toThrow(
      expect.objectContaining({ code: "INVALID_CODE" }),
    );
  });

  it("round-trips random codes", () => {
    for (let i = 0; i < 20; i++) {
      const code = generateCode();
      expect(code.length).toBe(16);
      expect(normalizeCode(encodeCode(code))).toEqual(code);
    }
  });

  it("generates distinct codes", () => {
    expect(bytesToHex(generateCode())).not.toBe(bytesToHex(generateCode()));
  });
});

describe("codeSalt and codeKek (spec 4.4 factor:code)", () => {
  it("salt is the first 16 bytes of SHA-256 over the domain, owner and drkId", () => {
    expect(codeSalt(owner, drkId)).toEqual(bytes(fixture.code.salt));
    expect(codeSalt(owner, drkId).length).toBe(16);
  });

  it("kek is Argon2id(code16, salt, m=32 MiB, t=3, p=1, 32 bytes)", async () => {
    const kek = await codeKek(code16, bytes(fixture.code.salt));
    expect(kek).toEqual(bytes(fixture.code.kek));
  }, 60_000);
});

describe("wrapToCode / unwrapCode (spec 4.4 factor:code)", () => {
  it("produces the exact fixture wrap for the fixed nonce", async () => {
    const wrap = await wrapToCode({
      owner,
      drkId,
      drk,
      code16,
      nonce12: nonce,
    });
    expect(wrap).toEqual(expectedWrap);
    expect(WrapSchema.parse(JSON.parse(JSON.stringify(wrap)))).toEqual(wrap);
  }, 60_000);

  it("opens the fixture wrap with the code", async () => {
    await expect(unwrapCode(expectedWrap, code16, binding)).resolves.toEqual(
      drk,
    );
  }, 60_000);

  it("draws a random nonce by default", async () => {
    const wrap = await wrapToCode({ owner, drkId, drk, code16 });
    expect(wrap.nonce).toMatch(/^[0-9a-f]{24}$/);
    expect(wrap.nonce).not.toBe(expectedWrap.nonce);
    await expect(unwrapCode(wrap, code16, binding)).resolves.toEqual(drk);
  }, 60_000);

  it("fails with a wrong code", async () => {
    const wrong = new Uint8Array(code16);
    wrong[0] ^= 0x01;
    await expect(unwrapCode(expectedWrap, wrong, binding)).rejects.toThrow(
      expect.objectContaining({ code: "DECRYPT_FAILED" }),
    );
  }, 60_000);

  it("fails when copied into another owner's record (AAD binding)", async () => {
    await expect(
      unwrapCode(expectedWrap, code16, {
        owner: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
        drkId,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "DECRYPT_FAILED" }));
  }, 60_000);

  it("fails when copied under another drkId (AAD binding)", async () => {
    await expect(
      unwrapCode(expectedWrap, code16, { owner, drkId: "00".repeat(16) }),
    ).rejects.toThrow(expect.objectContaining({ code: "DECRYPT_FAILED" }));
  }, 60_000);

  it("refuses a wrap labelled with the record's drkId that carries another DRK", async () => {
    const otherDrk = new Uint8Array(drk);
    otherDrk[0] ^= 0x01;
    const wrap = await wrapToCode({ owner, drkId, drk: otherDrk, code16 });
    await expect(unwrapCode(wrap, code16, binding)).rejects.toThrow(
      expect.objectContaining({ name: "WrapError", code: "BINDING_MISMATCH" }),
    );
  }, 60_000);

  it("rejects malformed inputs before running Argon2", async () => {
    await expect(
      wrapToCode({
        owner,
        drkId,
        drk: drk.subarray(0, 31),
        code16,
        nonce12: nonce,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    await expect(
      wrapToCode({
        owner,
        drkId,
        drk,
        code16: code16.subarray(0, 15),
        nonce12: nonce,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    await expect(
      wrapToCode({ owner, drkId, drk, code16, nonce12: nonce.subarray(0, 11) }),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    await expect(
      unwrapCode(
        { ...expectedWrap, ct: expectedWrap.ct.slice(0, 10) },
        code16,
        binding,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });
});

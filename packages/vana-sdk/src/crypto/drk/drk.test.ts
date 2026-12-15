import { describe, expect, it } from "vitest";
import { hexToBytes } from "@noble/hashes/utils";
import { deriveScopeKey } from "../keys/derive";
import {
  DRK_ID_PREFIX,
  DRK_LENGTH,
  assertDrkId,
  drkId,
  drkIdBytes,
  generateDrk,
  isDrkId,
  scopeKeyFromDrk,
} from "./drk";
import { InvalidDrkError } from "./errors";

const DRK = hexToBytes(
  "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
);
const DRK_ID = "edef8e05fe21929a19b6476e76d4be60";

describe("generateDrk", () => {
  it("returns 32 bytes from the platform CSPRNG and never the same twice", () => {
    const a = generateDrk();
    const b = generateDrk();
    expect(a).toBeInstanceOf(Uint8Array);
    expect(a.length).toBe(DRK_LENGTH);
    expect(a).not.toEqual(b);
  });
});

describe("drkId", () => {
  it("is the first 16 bytes of SHA-256 over the v1 prefix and the key (spec 4.2)", () => {
    expect(DRK_ID_PREFIX).toBe("vana-drk-id/v1");
    expect(drkId(DRK)).toBe(DRK_ID);
  });

  it("is 32 lowercase hex characters", () => {
    expect(drkId(DRK)).toMatch(/^[0-9a-f]{32}$/);
    expect(isDrkId(drkId(DRK))).toBe(true);
  });

  it("rejects a DRK of the wrong length", () => {
    expect(() => drkId(DRK.subarray(0, 31))).toThrow(InvalidDrkError);
    expect(() => drkId(new Uint8Array(33))).toThrow(InvalidDrkError);
    expect(() => drkId(new Uint8Array(65))).toThrow(InvalidDrkError);
  });
});

describe("drkIdBytes", () => {
  it("decodes to 16 raw bytes that round-trip", () => {
    const bytes = drkIdBytes(DRK_ID);
    expect(bytes.length).toBe(16);
    expect(bytes).toEqual(hexToBytes(DRK_ID));
  });

  it("rejects uppercase, 0x-prefixed, short and non-hex ids", () => {
    for (const bad of [
      DRK_ID.toUpperCase(),
      `0x${DRK_ID}`,
      DRK_ID.slice(0, 30),
      `${DRK_ID}00`,
      "zz".repeat(16),
      "",
    ]) {
      expect(isDrkId(bad)).toBe(false);
      expect(() => drkIdBytes(bad)).toThrow(InvalidDrkError);
      expect(() => {
        assertDrkId(bad);
      }).toThrow(InvalidDrkError);
    }
  });
});

describe("scopeKeyFromDrk", () => {
  it("is deriveScopeKey with the DRK as ikm (spec 4.3)", () => {
    const key = scopeKeyFromDrk(DRK, "instagram.profile");
    expect(key.length).toBe(32);
    expect(key).toEqual(deriveScopeKey(DRK, "instagram.profile"));
  });

  it("differs per scope", () => {
    expect(scopeKeyFromDrk(DRK, "a")).not.toEqual(scopeKeyFromDrk(DRK, "b"));
  });

  it("rejects a wrong-length DRK and an empty scope", () => {
    expect(() => scopeKeyFromDrk(new Uint8Array(16), "x")).toThrow(
      InvalidDrkError,
    );
    expect(() => scopeKeyFromDrk(DRK, "")).toThrow(InvalidDrkError);
  });
});

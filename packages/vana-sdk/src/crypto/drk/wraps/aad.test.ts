import { describe, it, expect } from "vitest";
import fixture from "../fixtures/drk-v1.wraps.json";
import { hexToBytes } from "viem";
import { commonAad } from "./aad";
import { drkIdFromDrk } from "./internal";

const { owner } = fixture.inputs;
const drkId = fixture.drkId.value;
const utf8 = (s: string) => new TextEncoder().encode(s);

describe("drkId (spec 4.2, via the shared ../drk helper)", () => {
  it("is hex of the first 16 bytes of SHA-256 over the domain and the drk", () => {
    expect(drkIdFromDrk(hexToBytes(`0x${fixture.inputs.drk}`))).toBe(drkId);
    expect(drkId).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("commonAad (spec 4.4)", () => {
  it("binds owner, drkId, kind and id for factor:code", () => {
    expect(commonAad(owner, drkId, "factor:code", "code")).toEqual(
      utf8(fixture.aad.factorCode),
    );
  });

  it("binds owner, drkId, kind and id for legacy-v1", () => {
    expect(commonAad(owner, drkId, "legacy-v1", "legacy-v1")).toEqual(
      utf8(fixture.aad.legacyV1),
    );
  });

  it("lowercases a checksummed owner", () => {
    // EIP-55 form of the owner (address of key index 1).
    const checksummed = "0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf";
    expect(checksummed.toLowerCase()).toBe(owner);
    expect(commonAad(checksummed, drkId, "factor:code", "code")).toEqual(
      utf8(fixture.aad.factorCode),
    );
  });

  it("rejects an owner that is not a 20-byte 0x address", () => {
    expect(() => commonAad("f39fd6e5", drkId, "factor:code", "code")).toThrow(
      /owner/,
    );
  });

  it("rejects a drkId that is not 16 bytes of hex", () => {
    expect(() => commonAad(owner, "abcd", "factor:code", "code")).toThrow(
      /drkId/,
    );
    expect(() =>
      commonAad(owner, drkId.toUpperCase(), "factor:code", "code"),
    ).toThrow(/drkId/);
  });
});

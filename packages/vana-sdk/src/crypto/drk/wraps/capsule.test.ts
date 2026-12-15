import { describe, it, expect } from "vitest";
import { hexToBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import fixture from "../fixtures/drk-v1.wraps.json";
import { keyHexFromIndex } from "../../../tests/helpers/test-keys";
import { MASTER_KEY_MESSAGE } from "../../keys/derive";
import { capsuleKey, unwrapCapsule, wrapCapsule } from "./capsule";
import { WrapSchema, type LegacyV1Wrap } from "./types";

const { owner } = fixture.inputs;
const drkId = fixture.drkId.value;
const bytes = (hex: string) => hexToBytes(`0x${hex}`);
const drk = bytes(fixture.inputs.drk);
const nonce = bytes(fixture.inputs.capsuleNonce12);
const signature65 = hexToBytes(fixture.capsule.signature as `0x${string}`);
const binding = { owner, drkId };
const expectedWrap = fixture.capsule.wrap as LegacyV1Wrap;

describe("legacy-v1 capsule (spec 4.4)", () => {
  it("fixture signature is the owner's EIP-191 signature over vana-master-key-v1", async () => {
    const account = privateKeyToAccount(
      keyHexFromIndex(fixture.inputs.ownerKeyIndex),
    );
    expect(account.address.toLowerCase()).toBe(owner);
    expect(MASTER_KEY_MESSAGE).toBe(fixture.inputs.legacyMasterKeyMessage);
    const signature = await account.signMessage({
      message: MASTER_KEY_MESSAGE,
    });
    expect(signature).toBe(fixture.capsule.signature);
    expect(signature65.length).toBe(65);
  });

  it("capsuleKey is HKDF-SHA256(drk, salt vana, info capsule:legacy-v1, 32)", () => {
    expect(capsuleKey(drk)).toEqual(bytes(fixture.capsule.capsuleKey));
  });

  it("wrapCapsule produces the exact fixture wrap for the fixed nonce", async () => {
    const wrap = await wrapCapsule({
      owner,
      drkId,
      drk,
      signature65,
      nonce12: nonce,
    });
    expect(wrap).toEqual(expectedWrap);
    expect(WrapSchema.parse(JSON.parse(JSON.stringify(wrap)))).toEqual(wrap);
  });

  it("unwrapCapsule returns the 65 signature bytes", async () => {
    await expect(unwrapCapsule(expectedWrap, drk, binding)).resolves.toEqual(
      signature65,
    );
  });

  it("draws a random nonce by default", async () => {
    const wrap = await wrapCapsule({ owner, drkId, drk, signature65 });
    expect(wrap.nonce).toMatch(/^[0-9a-f]{24}$/);
    expect(wrap.nonce).not.toBe(expectedWrap.nonce);
    await expect(unwrapCapsule(wrap, drk, binding)).resolves.toEqual(
      signature65,
    );
  });

  it("fails with a different drk", async () => {
    const other = new Uint8Array(drk);
    other[31] ^= 0x01;
    await expect(unwrapCapsule(expectedWrap, other, binding)).rejects.toThrow(
      expect.objectContaining({ code: "DECRYPT_FAILED" }),
    );
  });

  it("fails when copied into another owner's record or under another drkId", async () => {
    await expect(
      unwrapCapsule(expectedWrap, drk, {
        owner: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
        drkId,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "DECRYPT_FAILED" }));
    await expect(
      unwrapCapsule(expectedWrap, drk, { owner, drkId: "00".repeat(16) }),
    ).rejects.toThrow(expect.objectContaining({ code: "DECRYPT_FAILED" }));
  });

  it("fails on a tampered ciphertext", async () => {
    const ct = `${expectedWrap.ct.slice(0, -2)}${expectedWrap.ct.endsWith("00") ? "01" : "00"}`;
    await expect(
      unwrapCapsule({ ...expectedWrap, ct }, drk, binding),
    ).rejects.toThrow(expect.objectContaining({ code: "DECRYPT_FAILED" }));
  });

  it("rejects malformed inputs", async () => {
    await expect(
      wrapCapsule({
        owner,
        drkId,
        drk,
        signature65: signature65.subarray(0, 64),
      }),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    await expect(
      wrapCapsule({ owner, drkId, drk: drk.subarray(0, 16), signature65 }),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    await expect(
      unwrapCapsule({ ...expectedWrap, nonce: "00" }, drk, binding),
    ).rejects.toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });
});

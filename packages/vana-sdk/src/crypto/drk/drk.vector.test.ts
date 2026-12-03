import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { privateKeyToAccount } from "viem/accounts";
import { keyHexFromIndex } from "../../tests/helpers/test-keys";
import { decryptWithPassword } from "../envelope/openpgp";
import { deriveScopeKey } from "../keys/derive";
import { createKeyring, openObject, type Keyring } from "../keys/keyring";
import { drkId, drkIdBytes, scopeKeyFromDrk } from "./drk";
import {
  InvalidFrameError,
  KeyUnavailableError,
  LegacyKeyUnavailableError,
  UnknownPayloadError,
} from "./errors";
import { encodeFrame, encodeFrameHeader, parseObject } from "./frame";
import vectors from "./fixtures/drk-v1.core.json";

const DRK = hexToBytes(vectors.inputs.drk);
const SIG = hexToBytes(vectors.inputs.legacyMasterSig);
const SCOPE = vectors.inputs.scope;

const OBJECTS: Record<string, string> = {
  framedObject: vectors.framedObject.bytes,
  framedStreamObject: vectors.framedStreamObject.bytes,
  legacyOpenpgp: vectors.legacyOpenpgp.bytes,
  legacyStream: vectors.legacyStream.bytes,
};

const ERRORS = {
  InvalidFrameError,
  UnknownPayloadError,
  KeyUnavailableError,
  LegacyKeyUnavailableError,
} as const;

describe("DRK v1 core vectors (drk-v1.core.json)", () => {
  it("pins the fixed inputs", () => {
    expect(vectors.version).toBe(2);
    expect(DRK.length).toBe(32);
    expect(vectors.inputs.scope).toBe("instagram.profile");
    expect(vectors.inputs.legacyMasterKeyMessage).toBe("vana-master-key-v1");
  });

  it("derives the legacy signature deterministically from the owner key (EIP-191)", async () => {
    const owner = privateKeyToAccount(
      keyHexFromIndex(vectors.inputs.ownerKeyIndex),
    );
    expect(owner.address.toLowerCase()).toBe(vectors.inputs.ownerAddress);
    const signature = await owner.signMessage({
      message: vectors.inputs.legacyMasterKeyMessage,
    });
    expect(signature.slice(2)).toBe(vectors.inputs.legacyMasterSig);
  });

  it("drkId (spec 4.2)", () => {
    expect(drkId(DRK)).toBe(vectors.drkId.value);
    expect(bytesToHex(drkIdBytes(vectors.drkId.value))).toBe(
      vectors.drkId.bytes,
    );
    expect(vectors.drkId.sha256Full.startsWith(vectors.drkId.value)).toBe(true);
  });

  it("scope key from the DRK (spec 4.3)", () => {
    expect(bytesToHex(scopeKeyFromDrk(DRK, vectors.scopeKey.scope))).toBe(
      vectors.scopeKey.value,
    );
  });

  it("legacy scope key from the raw signature (spec 4.3, legacy branch)", () => {
    expect(bytesToHex(deriveScopeKey(SIG, vectors.legacyScopeKey.scope))).toBe(
      vectors.legacyScopeKey.value,
    );
  });

  it.each([vectors.frames.openpgp, vectors.frames.stream])(
    "frame bytes for $payloadKind (spec 4.3)",
    (frame) => {
      const header = encodeFrameHeader({
        payloadKind: frame.payloadKind as "openpgp" | "stream",
        drkId: vectors.drkId.value,
      });
      expect(header.length).toBe(24);
      expect(bytesToHex(header)).toBe(frame.bytes);
      expect(header[4]).toBe(frame.flags);
    },
  );

  it.each([
    ["framedObject", vectors.framedObject, vectors.frames.openpgp],
    ["framedStreamObject", vectors.framedStreamObject, vectors.frames.stream],
  ] as const)("%s encodes and parses (spec 4.3)", (_name, vector, frame) => {
    const inner = hexToBytes(vector.parsed.inner);
    const framed = encodeFrame(
      {
        payloadKind: vector.parsed.payloadKind as "openpgp" | "stream",
        drkId: vector.parsed.drkId,
      },
      inner,
    );
    expect(bytesToHex(framed)).toBe(vector.bytes);
    expect(vector.bytes.startsWith(frame.bytes)).toBe(true);
    const parsed = parseObject(hexToBytes(vector.bytes));
    expect(parsed.kind).toBe("framed");
    if (parsed.kind !== "framed") return;
    expect(parsed.payloadKind).toBe(vector.parsed.payloadKind);
    expect(parsed.drkId).toBe(vector.parsed.drkId);
    expect(bytesToHex(parsed.inner)).toBe(vector.parsed.inner);
  });

  it("sniffs the legacy OpenPGP sample (spec 4.3)", () => {
    const bytes = hexToBytes(vectors.legacyOpenpgp.bytes);
    expect(bytes[0] & 0x80).not.toBe(0);
    const parsed = parseObject(bytes);
    expect(parsed.kind).toBe(vectors.legacyOpenpgp.parsed.kind);
    expect(bytesToHex(parsed.inner)).toBe(vectors.legacyOpenpgp.bytes);
  });

  it("sniffs the legacy STREAM sample (spec 4.3, 7.1)", () => {
    const bytes = hexToBytes(vectors.legacyStream.bytes);
    expect(bytesToHex(bytes.subarray(0, 4))).toBe("56534101");
    const parsed = parseObject(bytes);
    expect(parsed.kind).toBe(vectors.legacyStream.parsed.kind);
    expect(bytesToHex(parsed.inner)).toBe(vectors.legacyStream.bytes);
  });

  it.each(vectors.rejected)("rejects $bytes with $error", (vector) => {
    const bytes = hexToBytes(vector.bytes);
    const error = ERRORS[vector.error as keyof typeof ERRORS];
    expect(() => parseObject(bytes)).toThrow(error);
    if ("reason" in vector && vector.reason) {
      try {
        parseObject(bytes);
      } catch (e) {
        expect((e as InvalidFrameError).reason).toBe(vector.reason);
      }
    }
  });

  it.each(vectors.keyring.cases)("keyring: $_comment", (vector) => {
    const holds = vector.holds as readonly string[];
    const keyring: Keyring = createKeyring({
      drk: holds.includes("drk") ? DRK : undefined,
      legacyMasterSig: holds.includes("legacyMasterSig") ? SIG : undefined,
    });
    const bytes = hexToBytes(OBJECTS[vector.object]);
    if ("error" in vector && vector.error) {
      const error = ERRORS[vector.error as keyof typeof ERRORS];
      expect(() => openObject(keyring, SCOPE, bytes)).toThrow(error);
      try {
        openObject(keyring, SCOPE, bytes);
      } catch (e) {
        expect((e as KeyUnavailableError).retryable).toBe(true);
        if ("needsDrkId" in vector) {
          expect((e as KeyUnavailableError).drkId).toBe(vector.needsDrkId);
        }
      }
      return;
    }
    const opened = openObject(keyring, SCOPE, bytes);
    expect(opened.key).toBeDefined();
    expect(bytesToHex(opened.key as Uint8Array)).toBe(vector.key);
  });

  it("the other drkId in the keyring cases is well formed and not the fixed key", () => {
    expect(vectors.keyring.otherDrkId).toMatch(/^[0-9a-f]{32}$/);
    expect(vectors.keyring.otherDrkId).not.toBe(vectors.drkId.value);
  });

  describe("framedOpenpgpVector (spec 4.3, 4.10): fixed decryptable object", () => {
    const vector = vectors.framedOpenpgpVector;
    const bytes = hexToBytes(vector.bytes);

    it("is the openpgp frame for the fixture drkId followed by the fixed ciphertext", () => {
      expect(vector.drkId).toBe(vectors.drkId.value);
      expect(vector.password).toBe(vectors.scopeKey.value);
      expect(vector.bytes).toBe(vectors.frames.openpgp.bytes + vector.inner);
      expect(bytes.length).toBe(24 + hexToBytes(vector.inner).length);
    });

    it("opens with a keyring holding the fixture DRK and decrypts to the plaintext", async () => {
      const keyring = createKeyring({ drk: DRK });
      const opened = openObject(keyring, vector.scope, bytes);
      expect(opened.kind).toBe("framed");
      expect(opened.payloadKind).toBe("openpgp");
      expect(bytesToHex(opened.key as Uint8Array)).toBe(vector.password);
      expect(bytesToHex(opened.inner)).toBe(vector.inner);
      const plaintext = await decryptWithPassword(
        opened.inner,
        bytesToHex(opened.key as Uint8Array),
      );
      expect(new TextDecoder().decode(plaintext)).toBe(vector.plaintextJson);
      expect(JSON.parse(vector.plaintextJson)).toEqual({
        v: 1,
        scope: "instagram.profile",
        data: "hello drk",
      });
    });

    it("throws KeyUnavailableError without the DRK, even when the signature is held", () => {
      const noDrk = createKeyring({ legacyMasterSig: SIG });
      expect(() => openObject(noDrk, vector.scope, bytes)).toThrow(
        KeyUnavailableError,
      );
      expect(() => openObject(createKeyring({}), vector.scope, bytes)).toThrow(
        KeyUnavailableError,
      );
    });

    it("does not decrypt under the legacy scope key", async () => {
      await expect(
        decryptWithPassword(
          hexToBytes(vector.inner),
          vectors.legacyScopeKey.value,
        ),
      ).rejects.toThrow();
    });
  });
});

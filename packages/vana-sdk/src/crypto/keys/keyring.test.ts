import { describe, expect, it } from "vitest";
import { hexToBytes } from "@noble/hashes/utils";
import { drkId, scopeKeyFromDrk } from "../drk/drk";
import {
  InvalidDrkError,
  KeyUnavailableError,
  LegacyKeyUnavailableError,
  UnknownPayloadError,
} from "../drk/errors";
import { encodeFrame } from "../drk/frame";
import { deriveScopeKey } from "./derive";
import { createKeyring, openObject, scopeKey } from "./keyring";
import coreVectors from "../drk/fixtures/drk-v1.core.json";

const DRK = hexToBytes(
  "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
);
const DRK_ID = "edef8e05fe21929a19b6476e76d4be60";
// The owner's legacy v1 signature (key index 1, drk-spec item 24).
const SIG_HEX = coreVectors.inputs.legacyMasterSig;
const SIG = hexToBytes(SIG_HEX);
const OTHER_DRK_ID = "00000000000000000000000000000000";
const SCOPE = "instagram.profile";
const INNER = hexToBytes("c30d04070302deadbeef00");
const STREAM_PART = hexToBytes(
  "56534101000102030405060708090a0b0c0d0e0fdeadbeef",
);

describe("createKeyring", () => {
  it("computes drkId from the DRK and freezes the result", () => {
    const keyring = createKeyring({
      drk: DRK,
      legacyMasterSig: SIG,
      streamRoot: "drk",
    });
    expect(keyring.drkId).toBe(DRK_ID);
    expect(keyring.drk).toBe(DRK);
    expect(keyring.legacyMasterSig).toEqual(SIG);
    expect(keyring.streamRoot).toBe("drk");
    expect(Object.isFrozen(keyring)).toBe(true);
  });

  it("accepts a matching drkId and rejects a mismatching one", () => {
    expect(createKeyring({ drk: DRK, drkId: drkId(DRK) }).drkId).toBe(DRK_ID);
    expect(() => createKeyring({ drk: DRK, drkId: OTHER_DRK_ID })).toThrow(
      InvalidDrkError,
    );
    expect(() => createKeyring({ drk: DRK, drkId: OTHER_DRK_ID })).toThrow(
      /does not identify/,
    );
    expect(() => createKeyring({ drkId: DRK_ID })).toThrow(InvalidDrkError);
    expect(() => createKeyring({ drkId: DRK_ID })).toThrow(/without a DRK/);
  });

  it("accepts the legacy signature as hex or bytes and validates its length", () => {
    expect(
      createKeyring({ legacyMasterSig: `0x${SIG_HEX}` }).legacyMasterSig,
    ).toEqual(SIG);
    expect(() =>
      createKeyring({ legacyMasterSig: SIG.subarray(0, 64) }),
    ).toThrow(InvalidDrkError);
    expect(() =>
      createKeyring({ legacyMasterSig: SIG.subarray(0, 64) }),
    ).toThrow(/65 bytes/);
    expect(() =>
      createKeyring({ legacyMasterSig: `0x${"ab".repeat(30)}` }),
    ).toThrow(InvalidDrkError);
    expect(() =>
      createKeyring({ legacyMasterSig: `0x${"zz".repeat(65)}` }),
    ).toThrow(InvalidDrkError);
  });

  it("validates the DRK length and the stream root with InvalidDrkError", () => {
    expect(() => createKeyring({ drk: new Uint8Array(31) })).toThrow(
      InvalidDrkError,
    );
    expect(() =>
      createKeyring({ streamRoot: "signature" as unknown as "drk" }),
    ).toThrow(InvalidDrkError);
    expect(() =>
      createKeyring({ streamRoot: "signature" as unknown as "drk" }),
    ).toThrow(/streamRoot/);
  });

  it("allows an empty (locked) keyring", () => {
    const keyring = createKeyring({});
    expect(keyring.drk).toBeUndefined();
    expect(keyring.drkId).toBeUndefined();
    expect(keyring.legacyMasterSig).toBeUndefined();
  });
});

describe("scopeKey selection rule (spec 4.3)", () => {
  const both = createKeyring({ drk: DRK, legacyMasterSig: SIG });

  it("uses the DRK when the blob drkId matches", () => {
    expect(scopeKey(both, SCOPE, DRK_ID)).toEqual(scopeKeyFromDrk(DRK, SCOPE));
  });

  it("uses the raw legacy signature when the blob is unframed", () => {
    expect(scopeKey(both, SCOPE)).toEqual(deriveScopeKey(SIG, SCOPE));
  });

  it("throws a retryable KeyUnavailableError naming the needed drkId", () => {
    const err = (() => {
      try {
        scopeKey(both, SCOPE, OTHER_DRK_ID);
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    expect(err).toBeInstanceOf(KeyUnavailableError);
    expect((err as KeyUnavailableError).drkId).toBe(OTHER_DRK_ID);
    expect((err as KeyUnavailableError).retryable).toBe(true);
    expect((err as KeyUnavailableError).code).toBe("KEY_UNAVAILABLE");

    const legacyOnly = createKeyring({ legacyMasterSig: SIG });
    expect(() => scopeKey(legacyOnly, SCOPE, DRK_ID)).toThrow(
      KeyUnavailableError,
    );
  });

  it("throws a retryable LegacyKeyUnavailableError when no signature is held", () => {
    const drkOnly = createKeyring({ drk: DRK });
    expect(() => scopeKey(drkOnly, SCOPE)).toThrow(LegacyKeyUnavailableError);
    try {
      scopeKey(drkOnly, SCOPE);
    } catch (e) {
      expect((e as LegacyKeyUnavailableError).retryable).toBe(true);
      expect((e as LegacyKeyUnavailableError).code).toBe(
        "LEGACY_KEY_UNAVAILABLE",
      );
    }
  });

  it("rejects a malformed blob drkId before consulting the keyring", () => {
    expect(() => scopeKey(both, SCOPE, DRK_ID.toUpperCase())).toThrow(
      InvalidDrkError,
    );
  });
});

describe("openObject", () => {
  const both = createKeyring({ drk: DRK, legacyMasterSig: SIG });

  it("routes a framed OpenPGP object to the DRK scope key", () => {
    const framed = encodeFrame(
      { payloadKind: "openpgp", drkId: DRK_ID },
      INNER,
    );
    expect(openObject(both, SCOPE, framed)).toEqual({
      kind: "framed",
      payloadKind: "openpgp",
      drkId: DRK_ID,
      key: scopeKeyFromDrk(DRK, SCOPE),
      inner: INNER,
    });
  });

  it("routes a framed STREAM part to the DRK scope key", () => {
    const framed = encodeFrame(
      { payloadKind: "stream", drkId: DRK_ID },
      STREAM_PART,
    );
    const opened = openObject(both, SCOPE, framed);
    expect(opened.kind).toBe("framed");
    expect(opened.payloadKind).toBe("stream");
    expect(opened.key).toEqual(scopeKeyFromDrk(DRK, SCOPE));
    expect(opened.inner).toEqual(STREAM_PART);
  });

  it("routes a legacy OpenPGP object to the raw signature scope key", () => {
    expect(openObject(both, SCOPE, INNER)).toEqual({
      kind: "legacy-openpgp",
      payloadKind: "openpgp",
      key: deriveScopeKey(SIG, SCOPE),
      inner: INNER,
    });
  });

  it("exposes a legacy STREAM part with no key: its root is the normalized signature (spec 7.1)", () => {
    const opened = openObject(both, SCOPE, STREAM_PART);
    expect(opened).toEqual({
      kind: "legacy-stream",
      payloadKind: "stream",
      key: undefined,
      inner: STREAM_PART,
    });
    // Never the raw-signature scope key, and never an error for a missing signature:
    // the caller (personal server stream-sync) derives the key itself.
    expect(
      openObject(createKeyring({ drk: DRK }), SCOPE, STREAM_PART).key,
    ).toBeUndefined();
    expect(
      openObject(createKeyring({}), SCOPE, STREAM_PART).key,
    ).toBeUndefined();
  });

  it("propagates the retryable and parse errors", () => {
    const framed = encodeFrame(
      { payloadKind: "openpgp", drkId: OTHER_DRK_ID },
      INNER,
    );
    expect(() => openObject(both, SCOPE, framed)).toThrow(KeyUnavailableError);
    expect(() => openObject(createKeyring({ drk: DRK }), SCOPE, INNER)).toThrow(
      LegacyKeyUnavailableError,
    );
    expect(() => openObject(both, SCOPE, hexToBytes("7b7d"))).toThrow(
      UnknownPayloadError,
    );
  });
});

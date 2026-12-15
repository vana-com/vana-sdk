import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import {
  InvalidDrkError,
  InvalidFrameError,
  UnknownPayloadError,
} from "./errors";
import {
  FRAME_FLAG_STREAM,
  FRAME_LENGTH,
  FRAME_MAGIC,
  LEGACY_STREAM_MAGIC,
  encodeFrame,
  encodeFrameHeader,
  parseObject,
} from "./frame";

const DRK_ID = "edef8e05fe21929a19b6476e76d4be60";
const INNER = hexToBytes("c30d04070302deadbeef00");

describe("frame constants", () => {
  it("match spec 4.3", () => {
    expect(bytesToHex(FRAME_MAGIC)).toBe("56444b01");
    expect(FRAME_LENGTH).toBe(24);
    expect(FRAME_FLAG_STREAM).toBe(1);
    expect(bytesToHex(LEGACY_STREAM_MAGIC)).toBe("56534101");
    // Top bit clear: never an OpenPGP packet tag. Second byte differs from STREAM.
    expect(FRAME_MAGIC[0] & 0x80).toBe(0);
    expect(FRAME_MAGIC[1]).not.toBe(LEGACY_STREAM_MAGIC[1]);
  });
});

describe("encodeFrameHeader", () => {
  it("lays out magic, flags, drkId and three zero bytes", () => {
    expect(
      bytesToHex(encodeFrameHeader({ payloadKind: "openpgp", drkId: DRK_ID })),
    ).toBe(`56444b0100${DRK_ID}000000`);
    expect(
      bytesToHex(encodeFrameHeader({ payloadKind: "stream", drkId: DRK_ID })),
    ).toBe(`56444b0101${DRK_ID}000000`);
  });

  it("rejects a malformed drkId", () => {
    expect(() =>
      encodeFrameHeader({
        payloadKind: "openpgp",
        drkId: DRK_ID.toUpperCase(),
      }),
    ).toThrow(InvalidDrkError);
  });
});

describe("encodeFrame / parseObject", () => {
  it("prefixes the inner bytes unchanged and parses back", () => {
    const framed = encodeFrame(
      { payloadKind: "openpgp", drkId: DRK_ID },
      INNER,
    );
    expect(framed.length).toBe(FRAME_LENGTH + INNER.length);
    expect(bytesToHex(framed)).toBe(
      `56444b0100${DRK_ID}000000${bytesToHex(INNER)}`,
    );
    const parsed = parseObject(framed);
    expect(parsed).toEqual({
      kind: "framed",
      payloadKind: "openpgp",
      drkId: DRK_ID,
      inner: INNER,
    });
  });

  it("reports a STREAM payload from flags bit 0", () => {
    const framed = encodeFrame({ payloadKind: "stream", drkId: DRK_ID }, INNER);
    const parsed = parseObject(framed);
    expect(parsed.kind).toBe("framed");
    if (parsed.kind === "framed") expect(parsed.payloadKind).toBe("stream");
  });

  it("accepts a bare 24-byte frame with an empty inner", () => {
    const parsed = parseObject(
      encodeFrameHeader({ payloadKind: "openpgp", drkId: DRK_ID }),
    );
    expect(parsed.kind).toBe("framed");
    expect(parsed.inner.length).toBe(0);
  });

  it("rejects a frame shorter than 24 bytes", () => {
    const short = encodeFrameHeader({
      payloadKind: "openpgp",
      drkId: DRK_ID,
    }).subarray(0, 23);
    expect(() => parseObject(short)).toThrow(InvalidFrameError);
    expect(() => parseObject(short)).toThrow(/truncated/);
    expect(() => parseObject(FRAME_MAGIC)).toThrow(InvalidFrameError);
  });

  it("rejects unknown flag bits", () => {
    for (const flags of [0x02, 0x80, 0xff, 0x03]) {
      const framed = encodeFrame(
        { payloadKind: "openpgp", drkId: DRK_ID },
        INNER,
      );
      framed[4] = flags;
      expect(() => parseObject(framed)).toThrow(InvalidFrameError);
      expect(() => parseObject(framed)).toThrow(/unknown flag/);
    }
  });

  it("rejects nonzero reserved bytes", () => {
    for (const offset of [21, 22, 23]) {
      const framed = encodeFrame(
        { payloadKind: "openpgp", drkId: DRK_ID },
        INNER,
      );
      framed[offset] = 0x01;
      expect(() => parseObject(framed)).toThrow(InvalidFrameError);
      expect(() => parseObject(framed)).toThrow(/reserved/);
    }
  });

  it("sniffs an OpenPGP packet tag as legacy-openpgp", () => {
    expect(parseObject(INNER)).toEqual({
      kind: "legacy-openpgp",
      inner: INNER,
    });
    // Any first byte with the top bit set, including a single byte.
    expect(parseObject(Uint8Array.from([0x80])).kind).toBe("legacy-openpgp");
    expect(parseObject(Uint8Array.from([0xc3])).kind).toBe("legacy-openpgp");
  });

  it("sniffs the unframed STREAM magic as legacy-stream", () => {
    const part = hexToBytes("56534101000102030405060708090a0b0c0d0e0fdeadbeef");
    expect(parseObject(part)).toEqual({ kind: "legacy-stream", inner: part });
    expect(parseObject(LEGACY_STREAM_MAGIC).kind).toBe("legacy-stream");
  });

  it("throws UnknownPayloadError for anything else; no trial decryption", () => {
    for (const hex of [
      "",
      "00",
      "7b2276223a317d",
      "56444b02",
      "565341",
      "56534102",
    ]) {
      expect(() => parseObject(hexToBytes(hex))).toThrow(UnknownPayloadError);
    }
  });
});

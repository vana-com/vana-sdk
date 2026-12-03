import { describe, it, expect } from "vitest";
import fixture from "../fixtures/drk-v1.wraps.json";
import { VanaError } from "../../../errors";
import {
  CodeWrapSchema,
  DELEGATE_ROLES,
  DelegateHybridWrapSchema,
  DelegateWrapSchema,
  LegacyV1WrapSchema,
  WrapError,
  WrapSchema,
} from "./types";

const codeWrap = fixture.code.wrap;
const capsuleWrap = fixture.capsule.wrap;
const delegateWrap = fixture.delegate.server.wrap;
const hybridWrap = fixture.delegate.krs.wrap;

describe("WrapSchema (spec 4.4)", () => {
  it("accepts the four fixture wraps", () => {
    expect(WrapSchema.parse(hybridWrap)).toEqual(hybridWrap);
    expect(DelegateHybridWrapSchema.parse(hybridWrap)).toEqual(hybridWrap);
    expect(WrapSchema.parse(codeWrap)).toEqual(codeWrap);
    expect(WrapSchema.parse(capsuleWrap)).toEqual(capsuleWrap);
    expect(WrapSchema.parse(delegateWrap)).toEqual(delegateWrap);
    expect(CodeWrapSchema.parse(codeWrap)).toEqual(codeWrap);
    expect(LegacyV1WrapSchema.parse(capsuleWrap)).toEqual(capsuleWrap);
    expect(DelegateWrapSchema.parse(delegateWrap)).toEqual(delegateWrap);
  });

  it("discriminates on kind", () => {
    expect(WrapSchema.parse(delegateWrap).kind).toBe("delegate");
    expect(
      WrapSchema.safeParse({ ...codeWrap, kind: "factor:pin" }).success,
    ).toBe(false);
  });

  it("requires the fixed ids for factor:code and legacy-v1", () => {
    expect(WrapSchema.safeParse({ ...codeWrap, id: "code2" }).success).toBe(
      false,
    );
    expect(WrapSchema.safeParse({ ...capsuleWrap, id: "legacy" }).success).toBe(
      false,
    );
  });

  it("requires lowercase hex of the right length", () => {
    expect(
      WrapSchema.safeParse({ ...codeWrap, nonce: codeWrap.nonce.toUpperCase() })
        .success,
    ).toBe(false);
    expect(
      WrapSchema.safeParse({ ...codeWrap, nonce: codeWrap.nonce.slice(0, 22) })
        .success,
    ).toBe(false);
    expect(
      WrapSchema.safeParse({ ...codeWrap, ct: codeWrap.ct.slice(0, -2) })
        .success,
    ).toBe(false);
    expect(
      WrapSchema.safeParse({ ...capsuleWrap, ct: `${capsuleWrap.ct}00` })
        .success,
    ).toBe(false);
    expect(
      WrapSchema.safeParse({ ...delegateWrap, pub: `0x${delegateWrap.pub}` })
        .success,
    ).toBe(false);
    expect(
      WrapSchema.safeParse({ ...delegateWrap, id: `0x${delegateWrap.id}` })
        .success,
    ).toBe(false);
    expect(
      WrapSchema.safeParse({
        ...delegateWrap,
        ctHash: delegateWrap.ctHash.slice(0, 62),
      }).success,
    ).toBe(false);
    expect(
      WrapSchema.safeParse({
        ...delegateWrap,
        ctHash: delegateWrap.ctHash.toUpperCase(),
      }).success,
    ).toBe(false);
    expect(
      WrapSchema.safeParse({
        ...hybridWrap,
        kemPub: hybridWrap.kemPub.slice(0, -2),
      }).success,
    ).toBe(false);
    expect(
      WrapSchema.safeParse({ ...hybridWrap, kemPub: `${hybridWrap.kemPub}00` })
        .success,
    ).toBe(false);
    expect(
      WrapSchema.safeParse({ ...hybridWrap, ctHash: `0x${hybridWrap.ctHash}` })
        .success,
    ).toBe(false);
    expect(
      WrapSchema.safeParse({
        ...hybridWrap,
        pub: `03${hybridWrap.pub.slice(2)}`,
      }).success,
    ).toBe(false);
  });

  it("keeps the ciphertext out of delegate and delegate-hybrid records (item 11, 19)", () => {
    const fullCt = fixture.delegate.server.ct;
    expect(WrapSchema.safeParse({ ...delegateWrap, ct: fullCt }).success).toBe(
      false,
    );
    const withCt: Record<string, unknown> = { ...delegateWrap };
    delete withCt.ctHash;
    expect(WrapSchema.safeParse({ ...withCt, ct: fullCt }).success).toBe(false);
    expect(
      WrapSchema.safeParse({ ...hybridWrap, ct: fixture.delegate.krs.ct })
        .success,
    ).toBe(false);
  });

  it("allows role krs only on delegate-hybrid, and only krs there (item 19)", () => {
    expect(DELEGATE_ROLES).toEqual(["server", "enclave"]);
    expect(WrapSchema.safeParse({ ...delegateWrap, role: "krs" }).success).toBe(
      false,
    );
    for (const role of ["server", "enclave", "device", ""]) {
      expect(WrapSchema.safeParse({ ...hybridWrap, role }).success).toBe(false);
    }
    const noKem: Record<string, unknown> = { ...hybridWrap };
    delete noKem.kemPub;
    expect(WrapSchema.safeParse(noKem).success).toBe(false);
    expect(
      WrapSchema.safeParse({ ...delegateWrap, kemPub: hybridWrap.kemPub })
        .success,
    ).toBe(false);
  });

  it("accepts an empty label", () => {
    expect(WrapSchema.safeParse({ ...delegateWrap, label: "" }).success).toBe(
      true,
    );
    expect(WrapSchema.safeParse({ ...hybridWrap, label: "" }).success).toBe(
      true,
    );
  });

  it("restricts delegate role and requires label and an uncompressed pub", () => {
    expect(
      WrapSchema.safeParse({ ...delegateWrap, role: "device" }).success,
    ).toBe(false);
    const noLabel: Record<string, unknown> = { ...delegateWrap };
    delete noLabel.label;
    expect(WrapSchema.safeParse(noLabel).success).toBe(false);
    expect(
      WrapSchema.safeParse({
        ...delegateWrap,
        pub: `02${delegateWrap.pub.slice(2, 66)}`,
      }).success,
    ).toBe(false);
    for (const role of ["server", "enclave"]) {
      expect(WrapSchema.safeParse({ ...delegateWrap, role }).success).toBe(
        true,
      );
    }
  });

  it("rejects unknown fields", () => {
    expect(WrapSchema.safeParse({ ...codeWrap, extra: 1 }).success).toBe(false);
    expect(WrapSchema.safeParse({ ...delegateWrap, nonce: "00" }).success).toBe(
      false,
    );
    expect(WrapSchema.safeParse({ ...hybridWrap, extra: "" }).success).toBe(
      false,
    );
    expect(
      WrapSchema.safeParse({ ...hybridWrap, kemCt: fixture.delegate.krs.kemCt })
        .success,
    ).toBe(false);
  });
});

describe("WrapError", () => {
  it("carries a code and a name", () => {
    const err = new WrapError("boom", "INVALID_INPUT");
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(VanaError);
    expect(err.name).toBe("WrapError");
    expect(err.code).toBe("INVALID_INPUT");
  });
});

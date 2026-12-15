import { describe, expect, it } from "vitest";
import {
  CanonicalJsonError,
  canonicalJson,
  canonicalJsonBytes,
} from "./canonical-json";
import fixture from "./fixtures/drk-v1.protocol.json";

describe("canonicalJson (RFC 8785 subset)", () => {
  it("sorts object keys recursively and emits no whitespace", () => {
    expect(canonicalJson({ b: { z: 1, a: [true, null, "x"] }, a: 2 })).toBe(
      '{"a":2,"b":{"a":[true,null,"x"],"z":1}}',
    );
  });

  it("sorts keys by UTF-16 code units, not locale or code point", () => {
    // U+1D11E (surrogate pair d834 dd1e) sorts before U+FB01 (fb01) in
    // UTF-16 code unit order, after it in code point order.
    const text = canonicalJson({ "\u{1D11E}": 1, ﬁ: 2, Z: 3, a: 4 });
    expect(text).toBe('{"Z":3,"a":4,"\u{1D11E}":1,"ﬁ":2}');
  });

  it("sorts integer-like keys as strings, not in array-index order", () => {
    expect(canonicalJson({ "9": 1, "10": 2, a: 3 })).toBe(
      '{"10":2,"9":1,"a":3}',
    );
    expect(canonicalJson({ a: 1, "1": 2 })).toBe('{"1":2,"a":1}');
    expect(canonicalJson({ x: { "2": true, "10": false, "": null } })).toBe(
      '{"x":{"":null,"10":false,"2":true}}',
    );
  });

  it("rejects an own __proto__ member instead of dropping it", () => {
    const parsed = JSON.parse('{"a":2,"__proto__":1}') as unknown;
    expect(() => canonicalJson(parsed)).toThrow(CanonicalJsonError);
    try {
      canonicalJson({ outer: [JSON.parse('{"__proto__":{"x":1}}')] });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(CanonicalJsonError);
      expect((error as CanonicalJsonError).code).toBe("CANONICAL_JSON_INVALID");
      expect((error as CanonicalJsonError).path).toBe("$.outer[0].__proto__");
    }
    // A null-prototype object with a __proto__ data property is refused too.
    const bare = Object.create(null) as Record<string, number>;
    Object.defineProperty(bare, "__proto__", {
      value: 1,
      enumerable: true,
    });
    expect(() => canonicalJson(bare)).toThrow(CanonicalJsonError);
  });

  it("keeps array order and escapes strings as JSON.stringify does", () => {
    expect(canonicalJson(["b", "a", "\n", "\u0001", "é"])).toBe(
      '["b","a","\\n","\\u0001","é"]',
    );
  });

  it("encodes safe integers plainly and normalizes negative zero", () => {
    expect(canonicalJson([0, -0, 1, -1, 9007199254740991])).toBe(
      "[0,0,1,-1,9007199254740991]",
    );
  });

  it("rejects fractional, unsafe and non-finite numbers", () => {
    for (const bad of [1.5, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => canonicalJson({ n: bad })).toThrow(CanonicalJsonError);
    }
  });

  it("rejects undefined, bigint, functions and symbols with the path", () => {
    expect(() => canonicalJson({ a: { b: undefined } })).toThrow(
      CanonicalJsonError,
    );
    try {
      canonicalJson({ a: [{ b: undefined }] });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(CanonicalJsonError);
      expect((error as CanonicalJsonError).path).toBe("$.a[0].b");
      expect((error as CanonicalJsonError).code).toBe("CANONICAL_JSON_INVALID");
    }
    expect(() => canonicalJson(undefined)).toThrow(CanonicalJsonError);
    expect(() => canonicalJson({ n: 1n })).toThrow(CanonicalJsonError);
    expect(() => canonicalJson({ f: () => 1 })).toThrow(CanonicalJsonError);
    expect(() => canonicalJson({ s: Symbol("s") })).toThrow(CanonicalJsonError);
  });

  it("rejects non-plain objects instead of walking their keys", () => {
    expect(() => canonicalJson({ d: new Date(0) })).toThrow(CanonicalJsonError);
    expect(() => canonicalJson({ b: new Uint8Array([1, 2]) })).toThrow(
      CanonicalJsonError,
    );
    expect(() => canonicalJson(new Map([["a", 1]]))).toThrow(
      CanonicalJsonError,
    );
    try {
      canonicalJson({ b: new Uint8Array([1]) });
      expect.unreachable();
    } catch (error) {
      expect((error as CanonicalJsonError).path).toBe("$.b");
    }
    // Null-prototype objects are plain.
    const bare = Object.create(null) as Record<string, number>;
    bare.k = 1;
    expect(canonicalJson(bare)).toBe('{"k":1}');
  });

  it("returns UTF-8 bytes of the canonical text", () => {
    const bytes = canonicalJsonBytes({ k: "é" });
    expect(Array.from(bytes)).toEqual(
      Array.from(new TextEncoder().encode('{"k":"é"}')),
    );
  });

  it("reproduces the key_state JCS vector", () => {
    expect(canonicalJson(fixture.keyState.record)).toBe(fixture.keyState.jcs);
    // The record's own property order must not leak into the encoding.
    const [codeWrap, krsWrap] = fixture.keyState.record.wraps;
    const shuffled = {
      wraps: [
        {
          nonce: codeWrap.nonce,
          ct: codeWrap.ct,
          kind: codeWrap.kind,
          id: codeWrap.id,
        },
        {
          ctHash: krsWrap.ctHash,
          kemPub: krsWrap.kemPub,
          pub: krsWrap.pub,
          label: krsWrap.label,
          role: krsWrap.role,
          id: krsWrap.id,
          kind: krsWrap.kind,
        },
      ],
      createdAt: fixture.keyState.record.createdAt,
      v: 1,
      streamRoot: "drk",
      drkId: fixture.keyState.record.drkId,
      rootVer: 1,
      owner: fixture.keyState.record.owner,
    };
    expect(canonicalJson(shuffled)).toBe(fixture.keyState.jcs);
  });
});

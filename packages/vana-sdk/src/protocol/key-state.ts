/**
 * The DRK `key_state` record (spec section 4.5), its hash and EIP-712
 * signature, and the gateway's PUT transition checks (spec section 4.6).
 *
 * The record is hard-replaced on every change and signed by the owner's wallet
 * as `KeyState(address owner, uint64 rootVer, bytes32 keyStateHash)` under the
 * gateway's server-registration domain (spec section 4.1), so a client can
 * verify the record without trusting the gateway.
 *
 * @category Protocol
 */

import { sha256 } from "@noble/hashes/sha2";
import {
  hashTypedData,
  hexToBytes,
  isAddressEqual,
  recoverTypedDataAddress,
  toHex,
  type Address,
  type Hex,
  type LocalAccount,
  type TypedDataDomain,
} from "viem";
import { z } from "zod";
import type { StreamRoot } from "../crypto/keys/keyring";
import {
  HYBRID_CT_LENGTH,
  HYBRID_KIND,
  WrapSchema,
  ctHash,
  delegateId,
  hybridDelegateId,
  type DelegateHybridWrap,
  type Wrap,
} from "../crypto/drk/wraps";
import { canonicalJson, canonicalJsonBytes } from "./canonical-json";
import {
  serverRegistrationDomain,
  type DataPortabilityGatewayConfig,
} from "./eip712";

export type { Wrap } from "../crypto/drk/wraps";

export const KEY_STATE_VERSION = 1;
export const CODE_WRAP_KIND = "factor:code";
export const CODE_WRAP_ID = "code";
export const LEGACY_WRAP_KIND = "legacy-v1";
export const LEGACY_WRAP_ID = "legacy-v1";

/** Root of the stream-sync keys (spec sections 4.5, 7.1); defined beside the Keyring. */
export type { StreamRoot };

/** The `key_state` record of spec section 4.5. */
export interface KeyState {
  v: typeof KEY_STATE_VERSION;
  /** Lowercased 0x-prefixed wallet address. */
  owner: Address;
  /** Starts at 1, increases by exactly 1 on each accepted write. */
  rootVer: number;
  /** 32 lowercase hex characters, spec section 4.2. */
  drkId: string;
  streamRoot: StreamRoot;
  /** ISO 8601 timestamp of the first write; never changes. */
  createdAt: string;
  wraps: Wrap[];
}

const LOWERCASE_ADDRESS = /^0x[0-9a-f]{40}$/;
const DRK_ID_HEX = /^[0-9a-f]{32}$/;

/**
 * Path of the first own `__proto__` member anywhere in a JSON-decoded value,
 * or `null`. `JSON.parse` creates such a member, but a strict zod object does
 * not see it and drops it, so without this check a record carrying it would
 * parse and hash like the clean record.
 */
function ownProtoPath(value: unknown): PropertyKey[] | null {
  if (value === null || typeof value !== "object") {
    return null;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      const inner = ownProtoPath(value[index]);
      if (inner !== null) {
        return [index, ...inner];
      }
    }
    return null;
  }
  if (Object.prototype.hasOwnProperty.call(value, "__proto__")) {
    return ["__proto__"];
  }
  for (const [key, member] of Object.entries(value)) {
    const inner = ownProtoPath(member);
    if (inner !== null) {
      return [key, ...inner];
    }
  }
  return null;
}

/**
 * Validates a `key_state` record parsed from JSON: exactly the fields of spec
 * section 4.5, wraps under the strict per-kind schemas of section 4.4, and no
 * own `__proto__` member at any depth (drk-spec item 12).
 */
export const KeyStateSchema = z.preprocess(
  (value, ctx) => {
    const path = ownProtoPath(value);
    if (path !== null) {
      ctx.addIssue({
        code: "custom",
        message: "An own __proto__ member is not allowed",
        path,
        input: value,
      });
    }
    return value;
  },
  z
    .object({
      v: z.literal(KEY_STATE_VERSION),
      owner: z.string().regex(LOWERCASE_ADDRESS),
      rootVer: z.number().int().min(1),
      drkId: z.string().regex(DRK_ID_HEX),
      streamRoot: z.enum(["drk", "legacy-v1"]),
      createdAt: z.iso.datetime(),
      wraps: z.array(WrapSchema),
    })
    .strict(),
);

/**
 * Parses and validates a `key_state` record.
 *
 * @param value - JSON-decoded record from the gateway or a cache.
 * @returns The typed record.
 * @throws {ZodError} If the record does not match spec section 4.5.
 */
export function parseKeyState(value: unknown): KeyState {
  return KeyStateSchema.parse(value) as KeyState;
}

/**
 * `keyStateHash = SHA-256(JCS(key_state))` (spec section 4.5).
 *
 * @param record - The record to hash.
 * @returns 0x-prefixed 32-byte hash.
 */
export function keyStateHash(record: KeyState): Hex {
  return toHex(sha256(canonicalJsonBytes(record)));
}

export const KEY_STATE_TYPES = {
  KeyState: [
    { name: "owner", type: "address" },
    { name: "rootVer", type: "uint64" },
    { name: "keyStateHash", type: "bytes32" },
  ],
} as const;

export interface KeyStateMessage {
  owner: Address;
  rootVer: bigint;
  keyStateHash: Hex;
}

/** The gateway domain for `KeyState` signatures: the server-registration domain (spec section 4.1). */
export function keyStateDomain(
  config: DataPortabilityGatewayConfig,
): TypedDataDomain {
  return serverRegistrationDomain(config);
}

/** Builds the EIP-712 struct for a record. */
export function buildKeyStateMessage(record: KeyState): KeyStateMessage {
  return {
    owner: record.owner,
    rootVer: BigInt(record.rootVer),
    keyStateHash: keyStateHash(record),
  };
}

/** Builds the typed data the owner's wallet signs for a record. */
export function buildKeyStateTypedData(
  config: DataPortabilityGatewayConfig,
  record: KeyState,
) {
  return {
    domain: keyStateDomain(config),
    types: KEY_STATE_TYPES,
    primaryType: "KeyState" as const,
    message: buildKeyStateMessage(record),
  };
}

/** The EIP-712 digest the owner signs for a record. */
export function keyStateDigest(
  config: DataPortabilityGatewayConfig,
  record: KeyState,
): Hex {
  return hashTypedData(buildKeyStateTypedData(config, record));
}

/**
 * Signs a record with a local account.
 *
 * @param account - The owner's account; must be `record.owner`.
 * @param config - Gateway chain and contract configuration.
 * @param record - The record to sign.
 * @returns The 65-byte EIP-712 signature as 0x hex.
 */
export async function signKeyState(
  account: LocalAccount,
  config: DataPortabilityGatewayConfig,
  record: KeyState,
): Promise<Hex> {
  return account.signTypedData(buildKeyStateTypedData(config, record));
}

/**
 * Verifies that `signature` was produced by `record.owner` over the record.
 *
 * @param config - Gateway chain and contract configuration.
 * @param record - The record the signature covers.
 * @param signature - 0x-prefixed EIP-712 signature.
 * @returns Whether the recovered signer equals `record.owner` (case-insensitive).
 */
export async function verifyKeyStateSignature(
  config: DataPortabilityGatewayConfig,
  record: KeyState,
  signature: Hex,
): Promise<boolean> {
  try {
    const signer = await recoverTypedDataAddress({
      ...buildKeyStateTypedData(config, record),
      signature,
    });
    return isAddressEqual(signer, record.owner);
  } catch {
    return false;
  }
}

/**
 * Verifies a record a client fetched or was handed: the owner signature holds
 * and the record names the owner the client asked for (spec section 4.6 GET
 * rule; section 4.7 release step 7).
 *
 * @param config - Gateway chain and contract configuration.
 * @param expectedOwner - The owner the record was requested for.
 * @param record - The record returned.
 * @param signature - The owner signature returned beside it.
 * @returns Whether both the signature and the owner binding hold.
 */
export async function verifyKeyStateRecord(
  config: DataPortabilityGatewayConfig,
  expectedOwner: Address,
  record: KeyState,
  signature: Hex,
): Promise<boolean> {
  if (!isAddressEqual(record.owner, expectedOwner)) {
    return false;
  }
  return verifyKeyStateSignature(config, record, signature);
}

/**
 * Stable codes for the PUT checks of spec section 4.6, in check order.
 *
 * @remarks
 * `VERSION_UNSUPPORTED` and `STREAM_ROOT_INVALID` cannot fire: the strict
 * schema refuses those values first as `SCHEMA_INVALID`. They stay in the
 * list because the gateway mirror names them; treat them as reserved.
 */
export type KeyStateTransitionCode =
  | "SCHEMA_INVALID"
  | "SIGNER_MISMATCH"
  | "VERSION_UNSUPPORTED"
  | "ROOT_VER_NOT_NEXT"
  | "DRK_ID_CHANGED"
  | "CREATED_AT_CHANGED"
  | "STREAM_ROOT_CHANGED"
  | "STREAM_ROOT_INVALID"
  | "STREAM_ROOT_LEGACY_WITHOUT_WRAP"
  | "CODE_WRAP_COUNT"
  | "LEGACY_WRAP_COUNT"
  | "LEGACY_WRAP_DROPPED"
  | "LEGACY_WRAP_ALTERED"
  | "WRAP_ID_MISMATCH"
  | "DUPLICATE_WRAP_ID"
  | "CIPHERTEXT_NOT_ALLOWED"
  | "CIPHERTEXT_LENGTH"
  | "CIPHERTEXT_MISMATCH"
  | "CIPHERTEXT_MISSING";

/** A `(wrap id, ctHash)` pair the gateway already stores for the owner. */
export type StoredCiphertextPair = readonly [id: string, ctHash: string];

/** Optional inputs of {@link validateKeyStateTransition} (drk-spec item 21). */
export interface KeyStateTransitionOptions {
  /**
   * The PUT body's `delegateCiphertexts`: wrap id (unprefixed hex) to `ct`
   * (unprefixed hex). Absent means empty.
   */
  delegateCiphertexts?: Record<string, string>;
  /**
   * The `(id, ctHash)` pairs of `delegate_ciphertexts` rows already stored
   * for this owner. Absent means none.
   */
  storedCiphertextPairs?: Iterable<StoredCiphertextPair>;
}

/** A delegate-hybrid ciphertext the gateway must insert into `delegate_ciphertexts`. */
export interface DelegateCiphertextRow {
  id: string;
  ctHash: string;
  /** Unprefixed lowercase hex, exactly as supplied. */
  ct: string;
}

/**
 * The `delegate_ciphertexts` changes an accepted PUT implies, applied in the
 * same transaction as the record write (spec 4.6 Storage).
 *
 * @remarks
 * `store` holds every supplied ciphertext whose `(id, ctHash)` pair is not
 * already stored (an entry whose pair is already stored is accepted and
 * skipped). `remove` holds every stored pair the new record no longer
 * references, by `(id, ctHash)` rather than by id, so a re-wrap to the same
 * KRS keys (same id, new ctHash) removes the old row and stores the new one.
 */
export interface DelegateCiphertextChanges {
  store: DelegateCiphertextRow[];
  remove: { id: string; ctHash: string }[];
}

export type KeyStateTransitionResult =
  | { ok: true; ciphertexts: DelegateCiphertextChanges }
  | {
      ok: false;
      code: KeyStateTransitionCode;
      message: string;
      /** For `SCHEMA_INVALID` only: the failing zod issue path joined by `.` (`$` for the root). */
      path?: string;
    };

function reject(
  code: KeyStateTransitionCode,
  message: string,
): KeyStateTransitionResult {
  return { ok: false, code, message };
}

function isStreamRoot(value: unknown): value is StreamRoot {
  return value === "drk" || value === "legacy-v1";
}

function pairKey(id: string, hash: string): string {
  return `${id}:${hash}`;
}

/**
 * Applies every check of the `PUT /v1/key-state/{owner}` row of spec section
 * 4.6, in the spec's order, and stops at the first failure.
 *
 * @remarks
 * Order: `SCHEMA_INVALID` (strict schema, drk-spec item 15, including an
 * own `__proto__` member at any depth); signer; `v`;
 * rootVer; drkId, createdAt and streamRoot unchanged; streamRoot value;
 * code and legacy-v1 wrap counts; stored legacy-v1 wrap kept byte-identical;
 * `WRAP_ID_MISMATCH` (a delegate wrap whose id is not `delegateId(pub)`, a
 * delegate-hybrid wrap whose id is not `hybridDelegateId(pub, kemPub)`);
 * duplicate ids; then, after every other check has
 * passed, the four ciphertext checks of drk-spec item 21 in this order:
 * `CIPHERTEXT_NOT_ALLOWED` (an entry whose id is not a delegate-hybrid wrap of
 * the record, which covers plain delegate ids), `CIPHERTEXT_LENGTH` (a value
 * that is not `HYBRID_CT_LENGTH` = 1257 bytes, i.e. 2514 hex characters),
 * `CIPHERTEXT_MISMATCH` (`SHA-256(ct)` is not the wrap's `ctHash`, including
 * a `ct` that is not lowercase hex), `CIPHERTEXT_MISSING` (a delegate-hybrid
 * wrap whose pair is neither stored nor supplied). Each ciphertext check runs
 * over every entry before the next one starts.
 *
 * Role-kind pairing (role `krs` only on kind `delegate-hybrid`, and that
 * kind only with role `krs`) is enforced by the strict wrap schemas, so a
 * violation is `SCHEMA_INVALID` with `path` at the wrap's `role`.
 *
 * The gateway looks `stored` up by the path owner, so "signer equals the path
 * owner" is rendered here as signer equals `next.owner` and, when a record
 * exists, `stored.owner`. The struct `rootVer` and `keyStateHash` are rebuilt
 * from `next` for recovery, so they match the body by construction. No I/O.
 *
 * @param stored - The gateway's current record, or `null` when none exists.
 * @param next - The record the owner wants to store.
 * @param signature - EIP-712 `KeyState` signature from the request body.
 * @param config - Gateway chain and contract configuration.
 * @param options - The body's `delegateCiphertexts` and the stored pairs.
 * @returns On success, the `delegate_ciphertexts` rows to insert and to
 *   delete; otherwise the first failing check.
 */
export async function validateKeyStateTransition(
  stored: KeyState | null,
  next: KeyState,
  signature: Hex,
  config: DataPortabilityGatewayConfig,
  options: KeyStateTransitionOptions = {},
): Promise<KeyStateTransitionResult> {
  const parsed = KeyStateSchema.safeParse(next);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    const path = issue.path.length === 0 ? "$" : issue.path.join(".");
    return {
      ok: false,
      code: "SCHEMA_INVALID",
      message: `${path}: ${issue.message}`,
      path,
    };
  }

  if (!(await verifyKeyStateSignature(config, next, signature))) {
    return reject("SIGNER_MISMATCH", "Signature does not recover to owner");
  }
  if (stored !== null && !isAddressEqual(stored.owner, next.owner)) {
    return reject("SIGNER_MISMATCH", "Owner differs from the stored record");
  }

  // The gateway hands in decoded JSON, so the literal type is not trusted.
  const version: number = next.v;
  if (version !== KEY_STATE_VERSION) {
    return reject("VERSION_UNSUPPORTED", `v must be ${KEY_STATE_VERSION}`);
  }

  const expectedRootVer = stored === null ? 1 : stored.rootVer + 1;
  if (next.rootVer !== expectedRootVer) {
    return reject(
      "ROOT_VER_NOT_NEXT",
      `rootVer must be ${expectedRootVer}, got ${next.rootVer}`,
    );
  }

  if (stored !== null) {
    if (next.drkId !== stored.drkId) {
      return reject("DRK_ID_CHANGED", "drkId cannot change");
    }
    if (next.createdAt !== stored.createdAt) {
      return reject("CREATED_AT_CHANGED", "createdAt cannot change");
    }
    if (next.streamRoot !== stored.streamRoot) {
      return reject("STREAM_ROOT_CHANGED", "streamRoot cannot change");
    }
  }

  const legacyWraps = next.wraps.filter(
    (wrap) => wrap.kind === LEGACY_WRAP_KIND,
  );
  if (!isStreamRoot(next.streamRoot)) {
    return reject("STREAM_ROOT_INVALID", "streamRoot must be drk or legacy-v1");
  }
  if (next.streamRoot === "legacy-v1" && legacyWraps.length === 0) {
    return reject(
      "STREAM_ROOT_LEGACY_WITHOUT_WRAP",
      "streamRoot legacy-v1 requires a legacy-v1 wrap",
    );
  }

  const codeWraps = next.wraps.filter((wrap) => wrap.kind === CODE_WRAP_KIND);
  if (codeWraps.length !== 1) {
    return reject(
      "CODE_WRAP_COUNT",
      `Exactly one factor:code wrap is required, got ${codeWraps.length}`,
    );
  }
  if (legacyWraps.length > 1) {
    return reject(
      "LEGACY_WRAP_COUNT",
      `At most one legacy-v1 wrap is allowed, got ${legacyWraps.length}`,
    );
  }
  const storedLegacy = stored?.wraps.find(
    (wrap) => wrap.kind === LEGACY_WRAP_KIND,
  );
  if (storedLegacy !== undefined) {
    if (legacyWraps.length === 0) {
      return reject("LEGACY_WRAP_DROPPED", "legacy-v1 wrap cannot be removed");
    }
    if (canonicalJson(legacyWraps[0]) !== canonicalJson(storedLegacy)) {
      return reject("LEGACY_WRAP_ALTERED", "legacy-v1 wrap cannot change");
    }
  }

  for (const wrap of next.wraps) {
    const expectedId = expectedWrapId(wrap);
    if (expectedId !== null && wrap.id !== expectedId) {
      return reject(
        "WRAP_ID_MISMATCH",
        `Wrap id ${wrap.id} is not the id of its holder keys`,
      );
    }
  }

  const ids = new Set<string>();
  for (const wrap of next.wraps) {
    if (ids.has(wrap.id)) {
      return reject("DUPLICATE_WRAP_ID", `Duplicate wrap id ${wrap.id}`);
    }
    ids.add(wrap.id);
  }

  return checkCiphertexts(next, options);
}

/**
 * The id a delegate-kind wrap must carry: `delegateId(pub)` or
 * `hybridDelegateId(pub, kemPub)`; `null` for the kinds with a fixed id,
 * which the schema pins.
 */
function expectedWrapId(wrap: Wrap): string | null {
  if (wrap.kind === "delegate") {
    return delegateId(hexToBytes(`0x${wrap.pub}`));
  }
  if (wrap.kind === HYBRID_KIND) {
    return hybridDelegateId(
      hexToBytes(`0x${wrap.pub}`),
      hexToBytes(`0x${wrap.kemPub}`),
    );
  }
  return null;
}

/** The ciphertext checks of drk-spec item 21, after every 4.6 check. */
function checkCiphertexts(
  next: KeyState,
  options: KeyStateTransitionOptions,
): KeyStateTransitionResult {
  const hybrids = new Map<string, DelegateHybridWrap>();
  for (const wrap of next.wraps) {
    if (wrap.kind === HYBRID_KIND) {
      hybrids.set(wrap.id, wrap);
    }
  }
  const supplied = Object.entries(options.delegateCiphertexts ?? {});
  const storedPairs: { id: string; ctHash: string }[] = [];
  const storedKeys = new Set<string>();
  for (const [id, hash] of options.storedCiphertextPairs ?? []) {
    storedPairs.push({ id, ctHash: hash });
    storedKeys.add(pairKey(id, hash));
  }

  for (const [id] of supplied) {
    if (!hybrids.has(id)) {
      return reject(
        "CIPHERTEXT_NOT_ALLOWED",
        `delegateCiphertexts.${id} is not a delegate-hybrid wrap of the record`,
      );
    }
  }
  for (const [id, ct] of supplied) {
    // Lowercase hex is left to the hash check, so a non-hex value of the
    // right length is still CIPHERTEXT_MISMATCH.
    if (typeof ct !== "string" || ct.length !== HYBRID_CT_LENGTH * 2) {
      return reject(
        "CIPHERTEXT_LENGTH",
        `delegateCiphertexts.${id} must be ${HYBRID_CT_LENGTH} bytes`,
      );
    }
  }
  for (const [id, ct] of supplied) {
    const expected = hybrids.get(id)?.ctHash;
    let actual: string | undefined;
    try {
      actual = typeof ct === "string" ? ctHash(ct) : undefined;
    } catch {
      actual = undefined;
    }
    if (actual !== expected) {
      return reject(
        "CIPHERTEXT_MISMATCH",
        `delegateCiphertexts.${id} does not hash to the wrap's ctHash`,
      );
    }
  }
  const suppliedIds = new Set(supplied.map(([id]) => id));
  for (const wrap of hybrids.values()) {
    if (
      !suppliedIds.has(wrap.id) &&
      !storedKeys.has(pairKey(wrap.id, wrap.ctHash))
    ) {
      return reject(
        "CIPHERTEXT_MISSING",
        `No ciphertext stored or supplied for delegate-hybrid wrap ${wrap.id}`,
      );
    }
  }

  const store: DelegateCiphertextRow[] = [];
  for (const [id, ct] of supplied) {
    const hash = hybrids.get(id)?.ctHash ?? "";
    if (!storedKeys.has(pairKey(id, hash))) {
      store.push({ id, ctHash: hash, ct });
    }
  }
  const live = new Set(
    [...hybrids.values()].map((wrap) => pairKey(wrap.id, wrap.ctHash)),
  );
  const remove = storedPairs.filter(
    (pair) => !live.has(pairKey(pair.id, pair.ctHash)),
  );
  return { ok: true, ciphertexts: { store, remove } };
}

const SIGNATURE_HEX = /^0x[0-9a-fA-F]{130}$/;
const WRAP_ID_HEX = /^[0-9a-f]{64}$/;
const CT_HEX = /^(?:[0-9a-f]{2})+$/;

/**
 * Body of `PUT /v1/key-state/{owner}` (spec 4.6, drk-spec items 15 and 21).
 * `keyStateHash` covers `keyState` only, never the signature or the map.
 */
export interface PutKeyStateBody {
  keyState: KeyState;
  /** 65-byte EIP-712 `KeyState` signature, 0x hex. */
  signature: Hex;
  /** Wrap id (unprefixed hex) to delegate-hybrid `ct` (unprefixed hex). */
  delegateCiphertexts?: Record<string, string>;
}

/**
 * Strict schema of {@link PutKeyStateBody}: unknown keys refused at both
 * levels, `keyState` under {@link KeyStateSchema}, map keys 32-byte lowercase
 * hex, values non-empty lowercase hex of whole bytes. The ciphertext length is
 * not pinned here, so a wrong-length or plain-delegate ciphertext reaches
 * {@link validateKeyStateTransition} and gets its specific code
 * (`CIPHERTEXT_NOT_ALLOWED` or `CIPHERTEXT_LENGTH`).
 */
export const PutKeyStateBodySchema = z
  .object({
    keyState: KeyStateSchema,
    signature: z.string().regex(SIGNATURE_HEX),
    delegateCiphertexts: z
      .record(z.string().regex(WRAP_ID_HEX), z.string().regex(CT_HEX))
      .optional(),
  })
  .strict();

/**
 * Parses and validates a PUT body.
 *
 * @param value - JSON-decoded request body.
 * @returns The typed body.
 * @throws {ZodError} If the body does not match {@link PutKeyStateBodySchema}.
 */
export function parsePutKeyStateBody(value: unknown): PutKeyStateBody {
  return PutKeyStateBodySchema.parse(value) as PutKeyStateBody;
}

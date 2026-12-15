/**
 * DRK delivery to an attested enclave (spec section 4.9, "Enclave").
 *
 * `DrkDelivery` is the version 2 successor of `MasterSignatureDelivery`: the
 * same ECIES box to the attested enclave key, the same response shape, a
 * different plaintext. The sealed-secret submission for this type carries
 * `envelopeVersion: 2` and the delivery's `drkId` beside the opaque
 * ciphertext because the gateway cannot read either from the ciphertext; the gateway keys `sealed_secrets` by
 * `(userPsId, epoch, envelopeVersion)` so a version 2 secret seals beside the
 * version 1 secret of the same epoch.
 *
 * @category Protocol
 */

import {
  bytesToHex,
  fromHex,
  isAddressEqual,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { publicKeyToAddress } from "viem/accounts";
import { z } from "zod";
import { drkId } from "../crypto/drk/drk";
import { WrapError } from "../crypto/drk/wraps/types";
import { serializeECIES, type ECIESProvider } from "../crypto/ecies/interface";
import {
  MASTER_SIGNATURE_DELIVERY_MAX_AGE_SECONDS,
  type EnclaveIdentityEvidence,
  type SealedSecretSubmission,
  type UserPsId,
} from "./identity";
import type { StreamRoot } from "./key-state";

export const DRK_DELIVERY_VERSION = "vana.ps-enclave.delivery.v2";
/** `envelopeVersion` submitted beside a `DrkDelivery` ciphertext. */
export const DRK_SEALED_ENVELOPE_VERSION = 2;
/** Agent rejects deliveries when `|now - issuedAt|` exceeds this value (same window as v1). */
export const DRK_DELIVERY_MAX_AGE_SECONDS =
  MASTER_SIGNATURE_DELIVERY_MAX_AGE_SECONDS;

const DRK_BYTES = 32;
const UNCOMPRESSED_PUBLIC_KEY_BYTES = 65;
const UNCOMPRESSED_PUBLIC_KEY_PREFIX = "04";

/** The `legacy-v1` wrap fields of a migrated owner, lowercase hex without 0x. */
export interface DrkCapsule {
  /** 12-byte AES-GCM nonce. */
  nonce: string;
  /** AES-GCM ciphertext with the 16-byte tag appended. */
  ct: string;
}

/** Inner plaintext of the version 2 ECIES box. */
export interface DrkDelivery {
  v: typeof DRK_DELIVERY_VERSION;
  userPsId: UserPsId;
  epoch: number;
  enclaveAddress: Address;
  ownerAddress: Address;
  /** 32 lowercase hex characters, spec section 4.2. */
  drkId: string;
  /** 0x-prefixed hex of the 32-byte data root key. */
  drk: Hex;
  streamRoot: StreamRoot;
  /** Unix seconds; see `DRK_DELIVERY_MAX_AGE_SECONDS`. */
  issuedAt: number;
  capsule?: DrkCapsule;
}

/**
 * Enclave-bound version 2 ciphertext submitted for sealing.
 *
 * @remarks
 * `drkId` is the drkId of the delivered DRK. The gateway cannot read the
 * ciphertext, so it refuses a version 2 seal whose `drkId` is not the one in
 * the owner's signed key_state record; the enclave in turn refuses a
 * delivery whose `drkId(drk)` differs from the record's drkId.
 */
export interface DrkSealedSecretSubmission extends SealedSecretSubmission {
  envelopeVersion: typeof DRK_SEALED_ENVELOPE_VERSION;
  /** 32 lowercase hex characters: the delivery's `drkId`. */
  drkId: string;
}

/** Secrets the device delivers beside the evidence-derived fields. */
export interface DrkDeliveryInput {
  /** The 32-byte data root key. */
  drk: Uint8Array;
  streamRoot: StreamRoot;
  /** The owner's `legacy-v1` wrap when one exists. */
  capsule?: DrkCapsule;
}

const ADDRESS_HEX = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_HEX = /^0x[0-9a-fA-F]{64}$/;
/** AES-256-GCM over the 65 signature bytes with the 16-byte tag: 81 bytes, as in the legacy-v1 wrap. */
const CAPSULE_CT_HEX = /^[0-9a-f]{162}$/;

/** The capsule fields under the `legacy-v1` wrap rules: 12-byte nonce, 81-byte GCM output. */
export const DrkCapsuleSchema = z.object({
  nonce: z.string().regex(/^[0-9a-f]{24}$/),
  ct: z.string().regex(CAPSULE_CT_HEX),
});

/** Validates a decrypted version 2 delivery; unknown keys are refused. */
export const DrkDeliverySchema = z
  .object({
    v: z.literal(DRK_DELIVERY_VERSION),
    userPsId: z.string().regex(BYTES32_HEX),
    epoch: z.number().int().min(0),
    enclaveAddress: z.string().regex(ADDRESS_HEX),
    ownerAddress: z.string().regex(ADDRESS_HEX),
    drkId: z.string().regex(/^[0-9a-f]{32}$/),
    drk: z.string().regex(/^0x[0-9a-f]{64}$/),
    streamRoot: z.enum(["drk", "legacy-v1"]),
    issuedAt: z.number().int().min(0),
    // Strict inside a delivery; buildDrkDelivery copies only nonce and ct.
    capsule: DrkCapsuleSchema.strict().optional(),
  })
  .strict();

/**
 * Parses and validates a decrypted delivery plaintext.
 *
 * @remarks
 * The declared `drkId` is only a label: the delivery is refused unless
 * `drkId(drk)` equals it. The holder must still compare that drkId with the
 * owner's signed key_state record before adopting the key.
 *
 * @param value - JSON-decoded plaintext.
 * @returns The typed delivery.
 * @throws {ZodError} If the plaintext does not match the version 2 shape.
 * @throws {WrapError} `BINDING_MISMATCH` if `drk` does not hash to `drkId`.
 */
export function parseDrkDelivery(value: unknown): DrkDelivery {
  const delivery = DrkDeliverySchema.parse(value) as DrkDelivery;
  const key = fromHex(delivery.drk, "bytes");
  const actual = drkId(key);
  key.fill(0);
  if (actual !== delivery.drkId) {
    throw new WrapError(
      "Delivery drk does not hash to its declared drkId",
      "BINDING_MISMATCH",
    );
  }
  return delivery;
}

// Same check as identity.ts's private assertUncompressedKey; not exported there.
function assertUncompressedKey(publicKey: Hex): void {
  const hex = publicKey.slice(2);
  if (
    hex.length !== UNCOMPRESSED_PUBLIC_KEY_BYTES * 2 ||
    !hex.startsWith(UNCOMPRESSED_PUBLIC_KEY_PREFIX) ||
    !/^[0-9a-fA-F]+$/.test(hex)
  ) {
    throw new Error("Public key must be a 65-byte uncompressed secp256k1 key");
  }
}

/**
 * Builds the version 2 plaintext delivered to an enclave, mirroring
 * `buildMasterSignatureDelivery`. Property order is fixed because the agent
 * verifies the exact `JSON.stringify` bytes the SDK encrypts.
 *
 * @param evidence - Verified enclave identity evidence.
 * @param input - The DRK, its stream root and the capsule of a migrated owner.
 * @param now - Issuance time in Unix seconds.
 * @returns The plaintext delivery object.
 * @throws When the DRK is not 32 bytes or the capsule is not a 24-hex nonce
 *   with a 162-hex ciphertext.
 */
export function buildDrkDelivery(
  evidence: EnclaveIdentityEvidence,
  input: DrkDeliveryInput,
  now = Math.floor(Date.now() / 1000),
): DrkDelivery {
  if (input.drk.length !== DRK_BYTES) {
    throw new Error(`DRK must be ${DRK_BYTES} bytes, got ${input.drk.length}`);
  }

  const delivery: DrkDelivery = {
    v: DRK_DELIVERY_VERSION,
    userPsId: evidence.userPsId,
    epoch: evidence.epoch,
    enclaveAddress: evidence.address,
    ownerAddress: evidence.ownerAddress,
    drkId: drkId(input.drk),
    drk: bytesToHex(input.drk),
    streamRoot: input.streamRoot,
    issuedAt: now,
  };
  if (input.capsule !== undefined) {
    const capsule = DrkCapsuleSchema.safeParse(input.capsule);
    if (!capsule.success) {
      const [issue] = capsule.error.issues;
      throw new Error(
        `Malformed capsule: ${issue.path.join(".")}: ${issue.message}`,
      );
    }
    delivery.capsule = { nonce: capsule.data.nonce, ct: capsule.data.ct };
  }
  return delivery;
}

/**
 * Encrypts a DRK delivery in the SDK's ECIES wire format, exactly as
 * `encryptMasterSignatureDelivery` does for version 1.
 *
 * @param delivery - Plaintext delivery object.
 * @param publicKey - Enclave 65-byte uncompressed public key.
 * @param ecies - Platform-specific ECIES provider.
 * @returns The 0x-prefixed serialized ciphertext.
 * @throws When the public key is malformed or belongs to another enclave.
 */
export async function encryptDrkDelivery(
  delivery: DrkDelivery,
  publicKey: Hex,
  ecies: ECIESProvider,
): Promise<Hex> {
  assertUncompressedKey(publicKey);

  if (!isAddressEqual(publicKeyToAddress(publicKey), delivery.enclaveAddress)) {
    throw new Error(
      "Public key does not belong to the delivery's enclave address",
    );
  }

  const plaintext = toBytes(JSON.stringify(delivery));
  const encrypted = await ecies.encrypt(fromHex(publicKey, "bytes"), plaintext);

  return `0x${serializeECIES(encrypted)}`;
}

/**
 * Builds the sealed-secret submission for an encrypted DRK delivery, with
 * `envelopeVersion: 2` and the delivery's `drkId` beside the ciphertext.
 *
 * @param delivery - The plaintext delivery that `ciphertext` encrypts.
 * @param ciphertext - The output of {@link encryptDrkDelivery} for `delivery`.
 * @returns The submission body, properties in wire order.
 */
export function buildDrkSealedSecretSubmission(
  delivery: DrkDelivery,
  ciphertext: Hex,
): DrkSealedSecretSubmission {
  return {
    userPsId: delivery.userPsId,
    epoch: delivery.epoch,
    enclaveAddress: delivery.enclaveAddress,
    ciphertext,
    envelopeVersion: DRK_SEALED_ENVELOPE_VERSION,
    drkId: delivery.drkId,
  };
}

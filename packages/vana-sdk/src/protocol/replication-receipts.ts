import {
  getAddress,
  hashTypedData,
  isAddress,
  verifyTypedData,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { z } from "zod";

const address = z
  .custom<Address>((value) => typeof value === "string" && isAddress(value))
  .transform((value) => getAddress(value));

const bytes32 = z.custom<Hex>(
  (value) => typeof value === "string" && /^0x[\da-f]{64}$/i.test(value),
);
const signature = z.custom<Hex>(
  (value) => typeof value === "string" && /^0x[\da-f]{130}$/i.test(value),
);
const uint256 = z
  .string()
  .max(78)
  .regex(/^(0|[1-9]\d*)$/)
  .transform(BigInt)
  .pipe(z.bigint().max((1n << 256n) - 1n));

const slot = z.object({
  scope: z.string().min(1),
  version: uint256,
  dataHash: bytes32,
  metadataHash: bytes32,
});

const acceptanceReceipt = z.object({
  environment: z.object({
    origin: z.string().min(1),
    chainId: uint256,
    registry: address,
  }),
  protocolVersion: z.literal(1),
  ownerAddress: address,
  lifetime: z.string().min(1),
  attemptId: bytes32,
  control: slot,
  members: z.array(slot.extend({ predecessor: slot })).min(1),
  cutover: z.object({ control: slot, head: slot }).optional(),
  writer: address,
  acceptedAt: z.number().int().nonnegative(),
  signature,
});

const finalDisposition = z.object({
  kind: z.enum(["finalized", "history-only", "conflict"]),
  acceptanceHash: bytes32,
  control: slot,
  blockNumber: uint256,
  blockHash: bytes32,
  signature,
});

/** Parsed Gateway acceptance. Versions and chain ID are uint256 values. */
export type ReplicationAcceptance = z.output<typeof acceptanceReceipt>;

/** Parsed Gateway decision for the group named by its acceptance digest. */
export type ReplicationDisposition = z.output<typeof finalDisposition>;

/** Trust anchor provisioned by the caller for one Gateway environment. */
export interface ReplicationReceiptTrust {
  signer: Address;
  origin: string;
  chainId: bigint;
  registry: Address;
}

/** Acceptance verification result. */
export type ReplicationAcceptanceVerification =
  | { valid: true; acceptance: ReplicationAcceptance; acceptanceHash: Hex }
  | {
      valid: false;
      reason:
        | "invalid-receipt"
        | "unexpected-environment"
        | "invalid-signature";
    };

/** Disposition verification result, including the verified acceptance it names. */
export type ReplicationDispositionVerification =
  | (Extract<ReplicationAcceptanceVerification, { valid: true }> & {
      disposition: ReplicationDisposition;
    })
  | Extract<ReplicationAcceptanceVerification, { valid: false }>
  | { valid: false; reason: "invalid-disposition" | "acceptance-mismatch" };

const SLOT = [
  { name: "scope", type: "string" },
  { name: "version", type: "uint256" },
  { name: "dataHash", type: "bytes32" },
  { name: "metadataHash", type: "bytes32" },
] as const;

// Keep field order and names aligned with Data Gateway's replication-proof.ts.
const ACCEPTANCE_TYPES = {
  Slot: SLOT,
  Member: [...SLOT, { name: "predecessor", type: "Slot" }],
  ReplicationAcceptance: [
    { name: "origin", type: "string" },
    { name: "protocolVersion", type: "uint256" },
    { name: "ownerAddress", type: "address" },
    { name: "lifetime", type: "string" },
    { name: "attemptId", type: "bytes32" },
    { name: "control", type: "Slot" },
    { name: "members", type: "Member[]" },
    { name: "legacyControl", type: "Slot" },
    { name: "legacyHead", type: "Slot" },
    { name: "writer", type: "address" },
    { name: "acceptedAt", type: "uint256" },
  ],
} as const;

const DISPOSITION_TYPES = {
  Slot: SLOT,
  ReplicationDisposition: [
    { name: "acceptanceHash", type: "bytes32" },
    { name: "kind", type: "string" },
    { name: "control", type: "Slot" },
    { name: "blockNumber", type: "uint256" },
    { name: "blockHash", type: "bytes32" },
  ],
} as const;

const absentSlot = {
  scope: "",
  version: 0n,
  dataHash: zeroHash,
  metadataHash: zeroHash,
};

function replicationDomain(trust: ReplicationReceiptTrust) {
  return {
    name: "Vana Data Portability",
    version: "1",
    chainId: trust.chainId,
    verifyingContract: trust.registry,
  };
}

/**
 * Verify a wire acceptance receipt against a trusted Gateway and environment.
 * The caller checks the accepted group against the requested owner and batch.
 */
export async function verifyReplicationAcceptance(
  wireReceipt: unknown,
  trust: ReplicationReceiptTrust,
): Promise<ReplicationAcceptanceVerification> {
  const parsed = acceptanceReceipt.safeParse(wireReceipt);
  if (!parsed.success) return { valid: false, reason: "invalid-receipt" };

  const acceptance = parsed.data;
  const { environment, cutover } = acceptance;
  if (
    environment.origin !== trust.origin ||
    environment.chainId !== trust.chainId ||
    environment.registry.toLowerCase() !== trust.registry.toLowerCase()
  ) {
    return { valid: false, reason: "unexpected-environment" };
  }

  const typed = {
    domain: replicationDomain(trust),
    types: ACCEPTANCE_TYPES,
    primaryType: "ReplicationAcceptance" as const,
    message: {
      origin: environment.origin,
      protocolVersion: BigInt(acceptance.protocolVersion),
      ownerAddress: acceptance.ownerAddress,
      lifetime: acceptance.lifetime,
      attemptId: acceptance.attemptId,
      control: acceptance.control,
      members: acceptance.members,
      legacyControl: cutover?.control ?? absentSlot,
      legacyHead: cutover?.head ?? absentSlot,
      writer: acceptance.writer,
      acceptedAt: BigInt(acceptance.acceptedAt),
    },
  };
  try {
    if (
      await verifyTypedData({
        ...typed,
        address: trust.signer,
        signature: acceptance.signature,
      })
    ) {
      return { valid: true, acceptance, acceptanceHash: hashTypedData(typed) };
    }
  } catch {
    return { valid: false, reason: "invalid-signature" };
  }
  return { valid: false, reason: "invalid-signature" };
}

/**
 * Verify a signed decision and its binding to the exact accepted group.
 * Applying finalized data also requires independent chain and live control checks.
 */
export async function verifyReplicationDisposition(
  wireReceipt: unknown,
  wireDisposition: unknown,
  trust: ReplicationReceiptTrust,
): Promise<ReplicationDispositionVerification> {
  const parsed = finalDisposition.safeParse(wireDisposition);
  if (!parsed.success) return { valid: false, reason: "invalid-disposition" };

  const result = await verifyReplicationAcceptance(wireReceipt, trust);
  if (!result.valid) return result;

  const disposition = parsed.data;
  if (disposition.acceptanceHash.toLowerCase() !== result.acceptanceHash) {
    return { valid: false, reason: "acceptance-mismatch" };
  }

  const { signature, ...message } = disposition;
  try {
    if (
      await verifyTypedData({
        domain: replicationDomain(trust),
        types: DISPOSITION_TYPES,
        primaryType: "ReplicationDisposition",
        address: trust.signer,
        signature,
        message,
      })
    ) {
      return { ...result, disposition };
    }
  } catch {
    return { valid: false, reason: "invalid-signature" };
  }
  return { valid: false, reason: "invalid-signature" };
}

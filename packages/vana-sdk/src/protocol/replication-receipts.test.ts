import { describe, expect, it } from "vitest";
import { getAddress, zeroHash } from "viem";
import fixture from "./fixtures/replication-gateway-09da6c99.json";
import {
  verifyReplicationAcceptance,
  verifyReplicationDisposition,
} from "./replication-receipts";

// Produced by signReplicationAcceptance and signReplicationDisposition
// from data-gateway 09da6c99b136ff084cecc94ad89307a80436a4f3.
const { acceptance, withoutCutover, dispositions } = fixture;
const trust = {
  signer: getAddress(fixture.gateway),
  origin: acceptance.environment.origin,
  chainId: 14800n,
  registry: getAddress(acceptance.environment.registry),
};

describe("Gateway replication receipts", () => {
  it.each([acceptance, withoutCutover])(
    "verifies an acceptance from the Gateway",
    async (receipt) => {
      await expect(
        verifyReplicationAcceptance(receipt, trust),
      ).resolves.toMatchObject({
        valid: true,
        acceptance: {
          ownerAddress: acceptance.ownerAddress,
          environment: { ...acceptance.environment, chainId: 14800n },
          protocolVersion: 1,
          acceptedAt: acceptance.acceptedAt,
          members: [
            { version: 1n },
            { version: 3n, predecessor: { version: 2n } },
          ],
        },
      });
    },
  );

  function changedSlot<
    T extends (typeof acceptance.members)[number]["predecessor"],
  >(slot: T) {
    return [
      { ...slot, scope: "other" },
      { ...slot, version: String(BigInt(slot.version) + 1n) },
      { ...slot, dataHash: "0x" + "ab".repeat(32) },
      { ...slot, metadataHash: "0x" + "ba".repeat(32) },
    ];
  }

  it.each([
    {
      ...acceptance,
      environment: {
        ...acceptance.environment,
        origin: "https://other.example",
      },
    },
    {
      ...acceptance,
      environment: { ...acceptance.environment, chainId: "1480" },
    },
    {
      ...acceptance,
      environment: { ...acceptance.environment, registry: acceptance.writer },
    },
    { ...acceptance, protocolVersion: 2 },
    { ...acceptance, ownerAddress: acceptance.writer },
    { ...acceptance, lifetime: "other" },
    { ...acceptance, attemptId: zeroHash },
    { ...acceptance, writer: acceptance.ownerAddress },
    { ...acceptance, acceptedAt: acceptance.acceptedAt + 1 },
    { ...acceptance, members: [...acceptance.members].reverse() },
    { ...acceptance, cutover: undefined },
    ...changedSlot(acceptance.control).map((control) => ({
      ...acceptance,
      control,
    })),
    ...changedSlot(acceptance.members[1]).map((member) => ({
      ...acceptance,
      members: [acceptance.members[0], member],
    })),
    ...changedSlot(acceptance.members[1].predecessor).map((predecessor) => ({
      ...acceptance,
      members: [
        acceptance.members[0],
        { ...acceptance.members[1], predecessor },
      ],
    })),
    ...changedSlot(acceptance.cutover.control).map((control) => ({
      ...acceptance,
      cutover: { ...acceptance.cutover, control },
    })),
    ...changedSlot(acceptance.cutover.head).map((head) => ({
      ...acceptance,
      cutover: { ...acceptance.cutover, head },
    })),
  ])("rejects acceptance with changed signed data %#", async (receipt) => {
    await expect(
      verifyReplicationAcceptance(receipt, trust),
    ).resolves.toMatchObject({ valid: false });
  });

  it.each([
    { ...trust, origin: "https://other.example" },
    { ...trust, chainId: 1480n },
    { ...trust, registry: getAddress(acceptance.writer) },
  ])(
    "binds signed acceptance to the environment even with matching trust %#",
    async (environment) => {
      const receipt = {
        ...acceptance,
        environment: {
          origin: environment.origin,
          chainId: String(environment.chainId),
          registry: environment.registry,
        },
      };
      await expect(
        verifyReplicationAcceptance(receipt, environment),
      ).resolves.toEqual({
        valid: false,
        reason: "invalid-signature",
      });
    },
  );

  it("needs the configured Gateway signing key", async () => {
    await expect(
      verifyReplicationAcceptance(acceptance, {
        ...trust,
        signer: getAddress(acceptance.writer),
      }),
    ).resolves.toEqual({
      valid: false,
      reason: "invalid-signature",
    });
  });

  it.each(dispositions)(
    "verifies a signed disposition for the accepted group",
    async (disposition) => {
      await expect(
        verifyReplicationDisposition(acceptance, disposition, trust),
      ).resolves.toMatchObject({
        valid: true,
        acceptanceHash: disposition.acceptanceHash,
        disposition: {
          ...disposition,
          control: { ...disposition.control, version: 1n },
          blockNumber: 27901188n,
        },
      });
    },
  );

  const final = dispositions[0];
  it.each([
    { ...final, kind: "history-only" },
    { ...final, acceptanceHash: zeroHash },
    { ...final, blockHash: zeroHash },
    { ...final, blockNumber: "27901189" },
    ...changedSlot(final.control).map((control) => ({ ...final, control })),
  ])("rejects disposition with changed signed data %#", async (disposition) => {
    await expect(
      verifyReplicationDisposition(acceptance, disposition, trust),
    ).resolves.toMatchObject({ valid: false });
  });

  it("rejects a valid disposition attached to a different signed acceptance", async () => {
    await expect(
      verifyReplicationDisposition(withoutCutover, final, trust),
    ).resolves.toEqual({
      valid: false,
      reason: "acceptance-mismatch",
    });
  });
});

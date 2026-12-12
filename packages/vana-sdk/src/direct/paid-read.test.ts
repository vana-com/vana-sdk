import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keccak256, sha256, stringToHex, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createDirectDataController } from "./controller";
import { PaidReadError } from "./errors";
import type { PaidReadRecovery, PaidReadStore } from "./paid-read";
import { readPersonalServerData } from "./personal-server-read";

const payerKey = `0x${"1".padStart(64, "0")}` as const;
const payer = privateKeyToAccount(payerKey);
const ownerAddress = "0x0000000000000000000000000000000000001234";
const hash = (value: string) => keccak256(stringToHex(value));
const grantId = hash("grant");
const recordId = hash("record");
const scope = "records.notes";
const basis = {
  ownerAddress,
  generation: "generation-2",
  finalizedView: hash("view"),
  query: hash("query"),
  grantProjection: hash("grant projection"),
} as const;
const accessRecord = {
  accessor: payer.address,
  dataPointId: hash("data point"),
  recordId,
  signature: `0x${"ab".repeat(65)}`,
  version: "5",
};
const message = {
  opType: "data_access",
  opId: recordId,
  payerAddress: payer.address,
  asset: zeroAddress,
  amount: "12",
  paymentNonce: "98345",
};
const receipt = {
  ...message,
  success: true,
  breakdown: {
    registrationFee: "0",
    dataAccessFee: "12",
    registrationPaid: false,
  },
  paidAt: "2026-12-07T14:00:00.000Z",
};

const json = (value: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(value), { status, headers });

function fakeServer(
  opType: "data_access" | "grant" = "data_access",
  boundScope = scope,
) {
  const operation = { opType, opId: opType === "grant" ? grantId : recordId };
  const offered = { ...message, ...operation };
  const paid = { ...receipt, ...operation };
  const readBinding = {
    scope: boundScope,
    grantVersion: "1",
    viewDigest: hash("read"),
  };
  const salt = recordId.slice(2, 34);
  const digest = sha256(
    stringToHex(
      JSON.stringify([
        "ps-finalized-paid-read-v1",
        salt,
        boundScope,
        grantId,
        readBinding.grantVersion,
        offered.asset,
        offered.amount,
        offered.paymentNonce,
        readBinding.viewDigest,
      ]),
    ),
  );
  const record =
    opType === "grant"
      ? {
          ...accessRecord,
          recordId: `0x${salt}${digest.slice(2, 34)}`,
          readBinding,
        }
      : accessRecord;
  const ledger = new Map<string, { header: string; receipt: typeof paid }>();
  const data = [{ id: "saved note" }];
  let loseReply = true;
  let responseStatus = 200;
  let interruptBody = false;
  const challenge = vi.fn(() =>
    json(
      {
        error: "PAYMENT_REQUIRED",
        x402Version: 1,
        accepts: [
          {
            scheme: "vana-escrow-grant",
            network: "vana:14800",
            asset: message.asset,
            amount: message.amount,
            message: offered,
            accessRecord: record,
          },
        ],
      },
      402,
    ),
  );
  const readBody = vi.fn(() => data);
  const send = vi.fn(
    async (_: string, { headers }: { headers: Record<string, string> }) => {
      const header = headers["X-PAYMENT"];
      if (!header) return challenge();
      const payment = JSON.parse(Buffer.from(header, "base64").toString());
      const id = payment.payload.accessRecord.recordId.toLowerCase();
      const existing = ledger.get(id);
      // Exact replay returns the original ledger receipt before fee
      // or nonce checks. A different nonce or signature for the same ID conflicts.
      if (existing && existing.header !== header)
        return json({ success: false }, 409);
      if (!existing) ledger.set(id, { header, receipt: paid });
      if (loseReply) {
        loseReply = false;
        throw new TypeError("reply lost after debit");
      }
      const result = json(data, responseStatus, {
        "X-PAYMENT-RESPONSE": Buffer.from(
          JSON.stringify((existing ?? ledger.get(id))?.receipt),
        ).toString("base64"),
      });
      result.json = async () => {
        if (interruptBody)
          throw new TypeError("body interrupted after receipt");
        return readBody();
      };
      return result;
    },
  );
  return {
    ledger,
    recordId: record.recordId,
    challenge,
    send,
    readBody,
    data,
    deliverHeaders: () => {
      loseReply = false;
    },
    failBody: () => {
      interruptBody = true;
    },
    refuseRead: () => {
      responseStatus = 409;
    },
  };
}

let directory: string | undefined;
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

async function diskStore(): Promise<() => PaidReadStore> {
  const parent = join(homedir(), ".tmp");
  await mkdir(parent, { recursive: true });
  directory = await mkdtemp(join(parent, "vana-sdk-paid-read-"));
  const root = directory;
  return () => {
    const read = async (file: string) => {
      try {
        return JSON.parse(await readFile(file, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    };
    return {
      async get(key) {
        const identity = await read(join(root, key));
        if (!identity) return null;
        const savedReceipt = await read(join(root, key + ".receipt"));
        return { identity, ...(savedReceipt ? { receipt: savedReceipt } : {}) };
      },
      async create(key, identity) {
        try {
          await writeFile(join(root, key), JSON.stringify(identity), {
            flag: "wx",
          });
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
          throw error;
        }
      },
      async saveReceipt(key, receipt) {
        await writeFile(join(root, key + ".receipt"), JSON.stringify(receipt));
      },
    };
  };
}

function setup(server: ReturnType<typeof fakeServer>, store: PaidReadStore) {
  const admit = vi.fn<PaidReadRecovery["admit"]>(async () => basis);
  const signTypedData = vi.fn(payer.signTypedData);
  const read = (override?: Partial<PaidReadRecovery>) =>
    readPersonalServerData({
      personalServerUrl: "https://ps.example",
      payerAddress: payer.address,
      signMessage: (message) => payer.signMessage({ message }),
      grantId,
      scope,
      escrow: { signTypedData, escrowContract: ownerAddress, chainId: 14800 },
      fetchFn: server.send,
      transportRetry: { attempts: 1 },
      paidRead: { operationId: "read-1", store, admit, ...override },
    });
  return { read, admit, signTypedData };
}

async function resumeInNewProcess(server: ReturnType<typeof fakeServer>) {
  const http = createServer((req, res) => {
    void server
      .send(req.url!, {
        headers: { "X-PAYMENT": String(req.headers["x-payment"] ?? "") },
      })
      .then(async (upstream) => {
        res.writeHead(upstream.status, Object.fromEntries(upstream.headers));
        res.end(await upstream.text());
      })
      .catch((error: Error) => {
        res.destroy(error);
      });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  try {
    const address = http.address();
    if (!address || typeof address === "string")
      throw new Error("Missing test HTTP port");
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `
          import { readFile, writeFile } from "node:fs/promises";
          import { join } from "node:path";
          import { privateKeyToAccount } from "viem/accounts";
          import { readPersonalServerData } from "./src/direct/personal-server-read.ts";
          const { root, port, payerKey, grantId, scope, ownerAddress, basis } =
            JSON.parse(process.argv[1]);
          const payer = privateKeyToAccount(payerKey);
          const result = await readPersonalServerData({
            personalServerUrl: "http://127.0.0.1:" + port,
            grantId,
            scope,
            payerAddress: payer.address,
            signMessage: (message) => payer.signMessage({ message }),
            escrow: {
              chainId: 14800,
              escrowContract: ownerAddress,
              signTypedData() { throw new Error("Restart must not sign again"); },
            },
            transportRetry: { attempts: 1 },
            paidRead: {
              operationId: "read-1",
              admit: async () => basis,
              store: {
                async get(key) {
                  return { identity: JSON.parse(await readFile(join(root, key), "utf8")) };
                },
                async create() { throw new Error("Restart must not replace the operation"); },
                async saveReceipt(key, receipt) {
                  await writeFile(join(root, key + ".receipt"), JSON.stringify(receipt));
                },
              },
            },
          });
          console.log(JSON.stringify(result));
        `,
        JSON.stringify({
          root: directory,
          port: address.port,
          payerKey,
          grantId,
          scope,
          ownerAddress,
          basis,
        }),
      ],
      { timeout: 5_000 },
    );
    return JSON.parse(stdout) as unknown;
  } finally {
    await new Promise<void>((resolve, reject) => {
      http.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
}

describe("durable paid reads through the Personal Server", () => {
  it.each(["data_access", "grant"] as const)(
    "persists and resumes an exact %s payment with one debit",
    async (opType) => {
      const open = await diskStore();
      const store = open();
      const server = fakeServer(opType);
      const opId = opType === "grant" ? grantId : recordId;
      const checkSend = server.send.getMockImplementation()!;
      server.send.mockImplementation(async (url, request) => {
        if (request.headers["X-PAYMENT"]) {
          if (opType === "grant") {
            const { payload } = JSON.parse(atob(request.headers["X-PAYMENT"]));
            expect(payload.accessRecord.readBinding).toEqual({
              scope,
              grantVersion: "1",
              viewDigest: hash("read"),
            });
          }
          expect((await store.get("read-1"))?.identity).toMatchObject({
            payerAddress: payer.address,
            basis,
            accessRecordId: server.recordId,
            paymentHeader: request.headers["X-PAYMENT"],
          });
        }
        return checkSend(url, request);
      });
      const first = setup(server, store);
      await expect(first.read()).rejects.toMatchObject({
        outcome: { status: "payment-status-unknown" },
        identity: { accessRecordId: server.recordId },
      });
      await expect(resumeInNewProcess(server)).resolves.toMatchObject({
        data: server.data,
        payment: { opType, opId, paidAt: receipt.paidAt },
      });
      expect(server.ledger.size).toBe(1);
      expect(server.challenge).toHaveBeenCalledTimes(1);
      expect(server.send).toHaveBeenCalledTimes(3);
      expect((await open().get("read-1"))?.receipt).toMatchObject({
        opId,
        paidAt: receipt.paidAt,
      });
    },
    10_000,
  );

  it("refuses a grant challenge that binds a different scope before signing", async () => {
    const open = await diskStore();
    const store = open();
    const server = fakeServer("grant", "records.other");
    const first = setup(server, store);
    await expect(first.read()).rejects.toMatchObject({ status: 402 });
    expect(first.signTypedData).not.toHaveBeenCalled();
    expect(await store.get("read-1")).toBeNull();
    expect(server.send).toHaveBeenCalledTimes(1);
  });

  it("refuses a grant challenge whose receipt does not commit to the payment", async () => {
    const open = await diskStore();
    const store = open();
    const server = fakeServer("grant");
    const offer = await server.challenge().json();
    offer.accepts[0].accessRecord.recordId = recordId;
    server.challenge.mockReturnValueOnce(json(offer, 402));
    const first = setup(server, store);
    await expect(first.read()).rejects.toMatchObject({ status: 402 });
    expect(first.signTypedData).not.toHaveBeenCalled();
    expect(await store.get("read-1")).toBeNull();
  });

  it.each([
    { ownerAddress: "0x0000000000000000000000000000000000007856" } as const,
    { generation: "generation-3" },
    { finalizedView: hash("new view") },
    { grantProjection: hash("new grant projection") },
    { query: hash("other query") },
    null,
  ])(
    "holds an uncertain attempt after admission changes %#",
    async (change) => {
      const open = await diskStore();
      const server = fakeServer();
      await expect(setup(server, open()).read()).rejects.toBeInstanceOf(
        PaidReadError,
      );
      const retry = setup(server, open());
      retry.admit.mockResolvedValue(change && { ...basis, ...change });
      await expect(retry.read()).rejects.toMatchObject({
        outcome: { status: "payment-status-unknown", dataSent: false },
        identity: { accessRecordId: recordId },
      });
      expect(server.send).toHaveBeenCalledTimes(2);
      expect(server.challenge).toHaveBeenCalledTimes(1);
      expect(server.readBody).not.toHaveBeenCalled();
      expect(retry.signTypedData).not.toHaveBeenCalled();
    },
  );

  it.each(["body interrupted", "read refusal"])(
    "saves the matching receipt across a %s",
    async (failure) => {
      const open = await diskStore();
      const server = fakeServer();
      server.deliverHeaders();
      if (failure === "body interrupted") server.failBody();
      else server.refuseRead();

      await expect(setup(server, open()).read()).rejects.toMatchObject({
        outcome: {
          status: "receipt-saved",
          receipt: { opId: recordId, paidAt: receipt.paidAt },
        },
        identity: { accessRecordId: recordId },
      });
      const afterRestart = setup(server, open());
      afterRestart.admit.mockResolvedValue(null);
      await expect(afterRestart.read()).rejects.toMatchObject({
        outcome: {
          status: "receipt-saved",
          dataSent: false,
          receipt: { opId: recordId },
        },
      });
      expect(server.send).toHaveBeenCalledTimes(2);
      expect(server.readBody).not.toHaveBeenCalled();
    },
  );

  it("keeps the same controller read on hold when the grant ID changes", async () => {
    const open = await diskStore();
    const server = fakeServer();
    const controller = (currentGrantId: string) =>
      createDirectDataController({
        network: "moksha",
        appPrivateKey: payerKey,
        app: {
          id: "notes",
          name: "Notes",
          homepageUrl: "https://notes.example",
        },
        source: "records",
        scopes: [scope],
        accessRequestClient: {
          createAccessRequest: vi.fn(),
          getAccessRequestStatus: async () => ({
            status: "approved",
            scope,
            grantId: currentGrantId,
            personalServerUrl: "https://ps.example",
          }),
        },
        personalServerFetch: server.send,
        personalServerTransportRetry: { attempts: 1 },
        paidRead: { store: open(), admit: async () => basis },
      });
    const input = { requestId: "dcr_read" };
    await expect(
      controller(grantId).readApprovedData(input),
    ).rejects.toMatchObject({
      outcome: { status: "payment-status-unknown" },
    });
    await expect(
      controller(hash("new grant")).readApprovedData(input),
    ).rejects.toMatchObject({
      identity: { grantId, accessRecordId: recordId },
      outcome: { status: "payment-status-unknown", dataSent: false },
    });
    expect(server.challenge).toHaveBeenCalledTimes(1);
    expect(server.send).toHaveBeenCalledTimes(2);
  });

  it("sends no payment when persistence fails", async () => {
    const open = await diskStore();
    const store = open();
    const server = fakeServer();
    store.create = async () => {
      throw new Error("disk is full");
    };
    await expect(setup(server, store).read()).rejects.toMatchObject({
      identity: { accessRecordId: recordId },
      outcome: { dataSent: false },
    });
    expect(server.send).toHaveBeenCalledTimes(1);
    expect(server.ledger.size).toBe(0);
  });
});

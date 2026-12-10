import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  bytesToHex,
  keccak256,
  recoverTypedDataAddress,
  toBytes,
  toHex,
  type Address,
  type LocalAccount,
} from "viem";
import { GENERIC_PAYMENT_TYPES } from "./escrow";
import { privateKeyToAccount } from "viem/accounts";
import { parseWeb3SignedHeader, verifyWeb3Signed } from "../auth/web3-signed";
import { computeBodyHash } from "../auth/web3-signed-builder";
import {
  canonicalJobRequestBytes,
  JobEnvelopeError,
  openJobRequest,
  sealJobResult,
} from "../crypto/envelope/job";
import { NodeECIESUint8Provider } from "../crypto/ecies/node";
import {
  BuilderUnknownError,
  GrantInvalidError,
  JobIdTakenError,
  JobNotFoundError,
  JobRejectedError,
  JobResultIntegrityError,
  JobResultNotFoundError,
  JobResultUnauthorizedError,
  JobRequestTooLargeError,
  JobTimeoutError,
  JobTransportError,
  OwnerNotReadyError,
} from "../errors";
import {
  CLAIM_POLL_FLOOR_MS,
  JOB_PROTOCOL_VERSION,
  type JobRequest,
  type JobResult,
  type JobStatus,
  type JobSubmission,
  type ResultHandle,
} from "./jobs";
import { createJobsClient, type JobsBuilderAccount } from "./jobs-client";
import { userPsId } from "./identity";

const GATEWAY_URL = "https://gateway.test";
const STORAGE_URL = "https://storage.test";
const CHAIN_ID = 14_800;
const NOW = new Date("2026-09-03T12:00:00.000Z");
const SCOPE = "profile.email";
const OWNER = "0x000000000000000000000000000000000000dEaD" as Address;
const GRANT_ID = bytesToHex(new Uint8Array(32).fill(1));
const BUILDER_PRIVATE_KEY = keccak256(toBytes("jobs-client builder"));
const ENCLAVE_PRIVATE_KEY = keccak256(toBytes("jobs-client enclave"));
const builder = privateKeyToAccount(BUILDER_PRIVATE_KEY);
const enclave = privateKeyToAccount(ENCLAVE_PRIVATE_KEY);
const ecies = new NodeECIESUint8Provider();

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function bytesResponse(bytes: Uint8Array): Response {
  return new Response(Uint8Array.from(bytes).buffer);
}

function identityResponse(
  state: string = "sealed",
  overrides: Record<string, unknown> = {},
): Response {
  return jsonResponse(200, {
    state,
    identity: {
      ownerAddress: OWNER,
      chainId: CHAIN_ID,
      userPsId: userPsId(CHAIN_ID, OWNER),
      address: enclave.address,
      publicKey: enclave.publicKey,
      ...overrides,
    },
  });
}

function statusFor(
  jobId: string,
  state: JobStatus["state"],
  overrides: Partial<JobStatus> = {},
): JobStatus {
  return {
    jobId,
    state,
    operation: "raw_read",
    owner: OWNER,
    grantId: GRANT_ID,
    scope: SCOPE,
    pinnedVersion: null,
    attempt: state === "queued" ? 0 : 1,
    price: "0",
    payer: "builder",
    priceAsset: null,
    paymentState: "none",
    createdAt: NOW.toISOString(),
    claimedAt: null,
    completedAt: state === "completed" ? NOW.toISOString() : null,
    failureReason: null,
    ...overrides,
  };
}

function makeClient(fetchFn: typeof fetch) {
  return createJobsClient({
    gatewayUrl: GATEWAY_URL,
    chainId: CHAIN_ID,
    builderPrivateKey: BUILDER_PRIVATE_KEY,
    fetch: fetchFn,
    ecies,
    now: () => NOW,
    storageUrl: STORAGE_URL,
  });
}

/** The owner-scoped read URL the Gateway hands out for a job result. */
function resultUrl(jobId: string): string {
  return `${STORAGE_URL}/v1/job-results/${CHAIN_ID}/${OWNER.toLowerCase()}/${jobId}`;
}

async function submissionFrom(init?: RequestInit): Promise<{
  submission: JobSubmission;
  request: JobRequest;
  auth: string;
}> {
  const submission = JSON.parse(
    new TextDecoder().decode(init?.body as Uint8Array),
  ) as JobSubmission;
  const opened = await openJobRequest(
    submission.requestCiphertext,
    toBytes(ENCLAVE_PRIVATE_KEY),
    ecies,
  );
  return { submission, request: opened.request, auth: opened.auth };
}

async function completedResponse(
  init?: RequestInit,
  capture?: (handle: ResultHandle, bytes: Uint8Array) => void,
): Promise<Response> {
  const { request } = await submissionFrom(init);
  const result: JobResult = {
    v: JOB_PROTOCOL_VERSION,
    jobId: request.jobId,
    scope: request.scope,
    version: request.pinnedVersion ?? "17",
    contentType: "application/json",
    body: new TextEncoder().encode('{"email":"a@example.com"}'),
  };
  const sealed = await sealJobResult(result, builder.publicKey, ecies);
  const handle = makeHandle(request.jobId, sealed);
  capture?.(handle, sealed.bytes);
  return jsonResponse(200, {
    job: statusFor(request.jobId, "completed", {
      pinnedVersion: request.pinnedVersion,
      result: handle,
    }),
  });
}

function makeHandle(
  jobId: string,
  sealed: { bytes: Uint8Array; hash: `0x${string}`; size: number },
  overrides: Partial<ResultHandle> = {},
): ResultHandle {
  const objectKey = `jobresults/${CHAIN_ID}/${jobId}`;
  return {
    objectKey,
    url: resultUrl(jobId),
    size: sealed.size,
    hash: sealed.hash,
    expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
    ...overrides,
  };
}

describe("createJobsClient", () => {
  it("only types local accounts with public keys as builderAccount", () => {
    expectTypeOf<JobsBuilderAccount>().toEqualTypeOf<LocalAccount>();
  });

  it("allows a local builderAccount to submit but not decrypt", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input).includes("/v1/identity?")) return identityResponse();
      const submission = JSON.parse(
        new TextDecoder().decode(init?.body as Uint8Array),
      ) as JobSubmission;
      return jsonResponse(202, {
        jobId: submission.jobId,
        state: "queued",
        created: true,
      });
    });
    const client = createJobsClient({
      gatewayUrl: GATEWAY_URL,
      chainId: CHAIN_ID,
      builderAccount: builder,
      fetch: fetchFn,
      ecies,
      now: () => NOW,
    });

    const submitted = await client.submitRawRead({
      owner: OWNER,
      grantId: GRANT_ID,
      scope: SCOPE,
    });
    expect(submitted.state).toBe("queued");
    const handle: ResultHandle = {
      objectKey: `jobresults/${CHAIN_ID}/${submitted.jobId}`,
      url: `${STORAGE_URL}/not-fetched-without-a-key`,
      size: 1,
      hash: bytesToHex(new Uint8Array(32)),
      expiresAt: NOW.toISOString(),
    };
    await expect(
      client.openResult(handle, { expect: { jobId: submitted.jobId } }),
    ).rejects.toBeInstanceOf(JobRejectedError);
  });

  it("submits a byte-bound raw read and returns a completed job", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.startsWith(`${GATEWAY_URL}/v1/identity?`)) {
        return identityResponse();
      }
      if (url === `${GATEWAY_URL}/v1/jobs?wait=25`) {
        return completedResponse(init);
      }
      throw new Error(`Unexpected request ${url}`);
    });
    const client = makeClient(fetchFn);

    const submitted = await client.submitRawRead({
      owner: OWNER,
      grantId: GRANT_ID,
      scope: SCOPE,
      wait: 25,
    });

    expect(submitted.state).toBe("completed");
    expect(submitted.job?.jobId).toBe(submitted.jobId);
    const post = fetchFn.mock.calls[1];
    const outer = parseWeb3SignedHeader(
      new Headers(post?.[1]?.headers).get("Authorization") ?? "",
    );
    expect(outer.payload).toMatchObject({
      aud: GATEWAY_URL,
      method: "POST",
      uri: "/v1/jobs",
      bodyHash: computeBodyHash(post?.[1]?.body as Uint8Array),
    });
  });

  it("rejects a completed job whose id differs from the submitted id", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes("/v1/identity?")) return identityResponse();
      return jsonResponse(200, {
        job: statusFor("00000000-0000-4000-8000-000000000099", "completed"),
      });
    });
    const client = makeClient(fetchFn);

    await expect(
      client.submitRawRead({ owner: OWNER, grantId: GRANT_ID, scope: SCOPE }),
    ).rejects.toBeInstanceOf(JobRejectedError);
  });

  it.each([
    "https://gateway.test/api",
    "https://gateway.test/?region=ca",
    "https://gateway.test/#jobs",
  ])("rejects a gateway URL that is not a bare origin: %s", (gatewayUrl) => {
    expect(() =>
      createJobsClient({
        gatewayUrl,
        chainId: CHAIN_ID,
        builderPrivateKey: BUILDER_PRIVATE_KEY,
        fetch: vi.fn<typeof fetch>(),
        ecies,
      }),
    ).toThrow(JobRejectedError);
  });

  it("fetches raw sealed bytes with a builder-signed storage read in one readRaw call", async () => {
    const objects = new Map<string, Uint8Array>();
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes("/v1/identity?")) return identityResponse();
      if (url.startsWith(`${GATEWAY_URL}/v1/jobs?`)) {
        return completedResponse(init, (handle, bytes) => {
          objects.set(handle.url, bytes);
        });
      }
      const bytes = objects.get(url);
      if (bytes) return bytesResponse(bytes);
      throw new Error(`Unexpected request ${url}`);
    });
    const client = makeClient(fetchFn);

    const result = await client.readRaw({
      owner: OWNER,
      grantId: GRANT_ID,
      scope: SCOPE,
      pinnedVersion: "17",
    });

    expect(result).toMatchObject({
      scope: SCOPE,
      version: "17",
      contentType: "application/json",
    });
    const objectGet = fetchFn.mock.calls[2];
    expect(objectGet?.[0]).toBe(resultUrl(result.jobId));
    expect(objectGet?.[1]).toMatchObject({ method: "GET", redirect: "error" });
    // Verified exactly as vana-storage verifies a read.
    const verified = await verifyWeb3Signed({
      headerValue:
        new Headers(objectGet?.[1]?.headers).get("Authorization") ?? undefined,
      expectedOrigin: STORAGE_URL,
      expectedMethod: "GET",
      expectedPath: new URL(resultUrl(result.jobId)).pathname,
      bodyBytes: new Uint8Array(),
      now: Math.floor(NOW.getTime() / 1000),
    });
    expect(verified.signer).toBe(builder.address);
  });

  it.each([
    ["failed", "enclave execution failed", "enclave execution failed"],
    ["failed", null, undefined],
    ["expired", null, undefined],
    ["cancelled", null, undefined],
  ] as const)(
    "surfaces a %s job failure from readRaw",
    async (state, failureReason, expectedReason) => {
      const client = makeClient(vi.fn<typeof fetch>());
      client.submitRawRead = vi.fn(async () => ({
        jobId: "job-1",
        state,
        job: statusFor("job-1", state, { failureReason }),
      }));

      const rejected = client.readRaw({
        owner: OWNER,
        grantId: GRANT_ID,
        scope: SCOPE,
      });

      await expect(rejected).rejects.toMatchObject({
        name: "JobRejectedError",
        code: "JOB_REJECTED",
        message: expect.stringContaining(state),
        details: {
          jobId: "job-1",
          state,
          ...(expectedReason ? { failureReason: expectedReason } : {}),
        },
      });
      if (expectedReason) {
        await expect(rejected).rejects.toThrow(expectedReason);
      }
    },
  );

  it("returns 202 and polls through running to a terminal job", async () => {
    let submittedJobId = "";
    let reads = 0;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.startsWith(`${GATEWAY_URL}/v1/identity?`))
        return identityResponse();
      if (url.startsWith(`${GATEWAY_URL}/v1/jobs?wait=`)) {
        const opened = await submissionFrom(init);
        submittedJobId = opened.request.jobId;
        return jsonResponse(202, {
          jobId: submittedJobId,
          state: "queued",
          created: true,
        });
      }
      if (url === `${GATEWAY_URL}/v1/jobs/${submittedJobId}`) {
        reads += 1;
        const state = reads === 1 ? "running" : "completed";
        return jsonResponse(200, {
          job: statusFor(
            submittedJobId,
            state,
            state === "completed"
              ? {
                  result: makeHandle(submittedJobId, {
                    bytes: new Uint8Array(),
                    hash: bytesToHex(new Uint8Array(32)),
                    size: 0,
                  }),
                }
              : {},
          ),
        });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    const client = makeClient(fetchFn);
    const submitted = await client.submitRawRead({
      owner: OWNER,
      grantId: GRANT_ID,
      scope: SCOPE,
    });

    expect(submitted).toEqual({ jobId: submittedJobId, state: "queued" });
    vi.useFakeTimers();
    try {
      const waiting = client.waitForJob(submitted.jobId, {
        timeoutMs: 2_000,
        pollMs: CLAIM_POLL_FLOOR_MS,
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(CLAIM_POLL_FLOOR_MS);
      await expect(waiting).resolves.toMatchObject({ state: "completed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [400, "INVALID_WAIT", JobRejectedError],
    [400, "INVALID_BODY", JobRejectedError],
    [401, null, JobRejectedError],
    [403, "BUILDER_UNKNOWN", BuilderUnknownError],
    [403, "GRANT_INVALID", GrantInvalidError],
    [403, "OWNER_NOT_READY", OwnerNotReadyError],
    [413, "BODY_TOO_LARGE", JobRequestTooLargeError],
    [409, "JOB_ID_MISMATCH", JobRejectedError],
    [409, "JOB_ID_TAKEN", JobIdTakenError],
  ] as const)(
    "maps submit status %i code %s to %s",
    async (status, code, ErrorType) => {
      const fetchFn = vi.fn<typeof fetch>(async (input) =>
        String(input).includes("/v1/identity?")
          ? identityResponse()
          : jsonResponse(status, {
              error: "public failure",
              ...(code ? { code } : {}),
            }),
      );
      const client = makeClient(fetchFn);

      const rejected = client.submitRawRead({
        owner: OWNER,
        grantId: GRANT_ID,
        scope: SCOPE,
      });
      await expect(rejected).rejects.toBeInstanceOf(ErrorType);
      await expect(rejected).rejects.toMatchObject({ status, errorCode: code });
    },
  );

  it("preserves the Gateway 401 reason", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (input) =>
      String(input).includes("/v1/identity?")
        ? identityResponse()
        : jsonResponse(401, {
            error: "Builder authorization failed",
            reason: "EXPIRED",
          }),
    );
    const client = makeClient(fetchFn);

    await expect(
      client.submitRawRead({ owner: OWNER, grantId: GRANT_ID, scope: SCOPE }),
    ).rejects.toMatchObject({
      message: "Builder authorization failed: EXPIRED",
      status: 401,
      details: { reason: "EXPIRED" },
    });
  });

  it("rejects an identity that is not sealed before submitting", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      identityResponse("registered"),
    );
    const client = makeClient(fetchFn);

    await expect(
      client.submitRawRead({ owner: OWNER, grantId: GRANT_ID, scope: SCOPE }),
    ).rejects.toBeInstanceOf(OwnerNotReadyError);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    { ownerAddress: builder.address },
    { chainId: CHAIN_ID + 1 },
    { userPsId: bytesToHex(new Uint8Array(32).fill(2)) },
  ])("rejects identity request binding mismatch: %o", async (override) => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      identityResponse("sealed", override),
    );
    const client = makeClient(fetchFn);

    await expect(
      client.submitRawRead({ owner: OWNER, grantId: GRANT_ID, scope: SCOPE }),
    ).rejects.toBeInstanceOf(JobRejectedError);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("maps an identity 404 to OwnerNotReadyError", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      jsonResponse(404, { error: "Owner identity not found" }),
    );
    const client = makeClient(fetchFn);

    await expect(
      client.submitRawRead({ owner: OWNER, grantId: GRANT_ID, scope: SCOPE }),
    ).rejects.toMatchObject({
      name: "OwnerNotReadyError",
      message: "Owner identity not found",
    });
  });

  it("maps a getJob 404 to JobNotFoundError", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      jsonResponse(404, { code: "JOB_NOT_FOUND", error: "Job not found" }),
    );
    const client = makeClient(fetchFn);

    await expect(client.getJob("missing-job")).rejects.toBeInstanceOf(
      JobNotFoundError,
    );
  });

  it.each([
    { owner: "" },
    { grantId: "" },
    { scope: "" },
    { operation: "unknown" },
  ])("rejects a truncated or invalid job status: %o", async (override) => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      jsonResponse(200, {
        job: { ...statusFor("job-1", "running"), ...override },
      }),
    );
    const client = makeClient(fetchFn);

    await expect(client.getJob("job-1")).rejects.toBeInstanceOf(
      JobRejectedError,
    );
  });

  it.each([
    [
      "missing hash",
      {
        ...makeHandle("job-1", {
          bytes: new Uint8Array(),
          hash: bytesToHex(new Uint8Array(32)),
          size: 0,
        }),
        hash: undefined,
      },
    ],
    [
      "non-numeric size",
      {
        ...makeHandle("job-1", {
          bytes: new Uint8Array(),
          hash: bytesToHex(new Uint8Array(32)),
          size: 0,
        }),
        size: "0",
      },
    ],
  ])("rejects a completed job result handle with %s", async (_case, result) => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      jsonResponse(200, {
        job: { ...statusFor("job-1", "completed"), result },
      }),
    );
    const client = makeClient(fetchFn);

    await expect(client.getJob("job-1")).rejects.toBeInstanceOf(
      JobRejectedError,
    );
  });

  it("accepts a completed job with a valid result handle", async () => {
    const result = makeHandle("job-1", {
      bytes: new Uint8Array(),
      hash: bytesToHex(new Uint8Array(32)),
      size: 0,
    });
    const fetchFn = vi.fn<typeof fetch>(async () =>
      jsonResponse(200, {
        job: statusFor("job-1", "completed", { result }),
      }),
    );
    const client = makeClient(fetchFn);

    await expect(client.getJob("job-1")).resolves.toMatchObject({ result });
  });

  it.each([
    {
      address: "not-an-address",
      publicKey: enclave.publicKey,
    },
    {
      address: enclave.address,
      publicKey: builder.publicKey,
    },
  ])(
    "rejects a malformed or mismatched enclave identity: %o",
    async (identity) => {
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        if (String(input).includes("/v1/identity?")) {
          return jsonResponse(200, { state: "sealed", identity });
        }
        const submission = JSON.parse(
          new TextDecoder().decode(init?.body as Uint8Array),
        ) as JobSubmission;
        return jsonResponse(202, {
          jobId: submission.jobId,
          state: "queued",
          created: true,
        });
      });
      const client = makeClient(fetchFn);

      await expect(
        client.submitRawRead({ owner: OWNER, grantId: GRANT_ID, scope: SCOPE }),
      ).rejects.toBeInstanceOf(JobRejectedError);
    },
  );

  it("wraps a fetch failure in JobTransportError", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => {
      throw new TypeError("network unavailable");
    });
    const client = makeClient(fetchFn);

    await expect(
      client.submitRawRead({ owner: OWNER, grantId: GRANT_ID, scope: SCOPE }),
    ).rejects.toBeInstanceOf(JobTransportError);
  });

  it("produces the same canonical request bytes and body hash as the driver", async () => {
    let captured: Awaited<ReturnType<typeof submissionFrom>> | undefined;
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input).includes("/v1/identity?")) return identityResponse();
      captured = await submissionFrom(init);
      return jsonResponse(202, {
        jobId: captured.request.jobId,
        state: "queued",
        created: true,
      });
    });
    const client = makeClient(fetchFn);
    await client.submitRawRead({
      owner: OWNER,
      grantId: GRANT_ID,
      scope: SCOPE,
      pinnedVersion: "17",
    });

    expect(captured).toBeDefined();
    const request = captured!.request;
    const expectedDriverBytes = new TextEncoder().encode(
      JSON.stringify({
        builder: builder.address,
        builderPublicKey: builder.publicKey,
        deadline: "2026-09-03T12:10:00.000Z",
        grantId: GRANT_ID,
        jobId: request.jobId,
        operation: "raw_read",
        owner: OWNER,
        pinnedVersion: "17",
        scope: SCOPE,
        v: JOB_PROTOCOL_VERSION,
      }),
    );
    expect(canonicalJobRequestBytes(request)).toEqual(expectedDriverBytes);
    expect(parseWeb3SignedHeader(captured!.auth).payload).toMatchObject({
      aud: GATEWAY_URL,
      method: "POST",
      uri: "/v1/jobs/execute",
      bodyHash: computeBodyHash(expectedDriverBytes),
    });
  });

  it.each([
    { jobId: "wrong" },
    { jobId: "job-1", scope: "wrong" },
    { jobId: "job-1", scope: SCOPE, version: "wrong" },
  ])(
    "surfaces JobEnvelopeError for result binding mismatch",
    async (expectBinding) => {
      const result: JobResult = {
        v: JOB_PROTOCOL_VERSION,
        jobId: "job-1",
        scope: SCOPE,
        version: "17",
        contentType: "application/json",
        body: new TextEncoder().encode("{}"),
      };
      const sealed = await sealJobResult(result, builder.publicKey, ecies);
      const client = makeClient(
        vi.fn<typeof fetch>(async () => bytesResponse(sealed.bytes)),
      );

      await expect(
        client.openResult(makeHandle(result.jobId, sealed), {
          expect: expectBinding,
        }),
      ).rejects.toBeInstanceOf(JobEnvelopeError);
    },
  );

  it("throws a typed error when a completed job has no result handle", async () => {
    const client = makeClient(vi.fn<typeof fetch>());
    client.submitRawRead = vi.fn(async () => ({
      jobId: "job-1",
      state: "completed" as const,
      job: statusFor("job-1", "completed"),
    }));

    await expect(
      client.readRaw({
        owner: OWNER,
        grantId: GRANT_ID,
        scope: SCOPE,
      }),
    ).rejects.toBeInstanceOf(JobRejectedError);
  });

  it("rejects a fetched result whose sha256 mismatches its handle", async () => {
    const sealed = await sealJobResult(
      {
        v: JOB_PROTOCOL_VERSION,
        jobId: "job-1",
        scope: SCOPE,
        version: "17",
        contentType: "application/json",
        body: new TextEncoder().encode("{}"),
      },
      builder.publicKey,
      ecies,
    );
    const client = makeClient(
      vi.fn<typeof fetch>(async () => bytesResponse(sealed.bytes)),
    );
    const badHash = bytesToHex(new Uint8Array(32).fill(7));

    await expect(
      client.openResult(makeHandle("job-1", sealed, { hash: badHash }), {
        expect: { jobId: "job-1" },
      }),
    ).rejects.toMatchObject({
      name: "JobResultIntegrityError",
      code: "JOB_RESULT_INTEGRITY",
      details: { expectedHash: badHash, actualHash: sealed.hash },
    });
  });

  it("rejects a fetched result whose byte length mismatches its handle", async () => {
    const sealed = await sealJobResult(
      {
        v: JOB_PROTOCOL_VERSION,
        jobId: "job-1",
        scope: SCOPE,
        version: "17",
        contentType: "application/json",
        body: new TextEncoder().encode("{}"),
      },
      builder.publicKey,
      ecies,
    );
    const client = makeClient(
      vi.fn<typeof fetch>(async () => bytesResponse(sealed.bytes)),
    );

    await expect(
      client.openResult(
        makeHandle("job-1", sealed, { size: sealed.size + 1 }),
        { expect: { jobId: "job-1" } },
      ),
    ).rejects.toBeInstanceOf(JobResultIntegrityError);
  });

  it("wraps a result object network failure as retryable transport error", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => {
      throw new TypeError("network unavailable");
    });
    const client = makeClient(fetchFn);
    const handle: ResultHandle = {
      objectKey: `jobresults/${CHAIN_ID}/job-1`,
      url: resultUrl("job-1"),
      size: 1,
      hash: bytesToHex(new Uint8Array(32)),
      expiresAt: NOW.toISOString(),
    };

    await expect(
      client.openResult(handle, { expect: { jobId: "job-1" } }),
    ).rejects.toBeInstanceOf(JobTransportError);
  });

  it("does not classify a result decryption failure as retryable", async () => {
    const sealed = await sealJobResult(
      {
        v: JOB_PROTOCOL_VERSION,
        jobId: "job-1",
        scope: SCOPE,
        version: "17",
        contentType: "application/json",
        body: new TextEncoder().encode("{}"),
      },
      enclave.publicKey,
      ecies,
    );
    const client = makeClient(
      vi.fn<typeof fetch>(async () => bytesResponse(sealed.bytes)),
    );

    const error = await client
      .openResult(makeHandle("job-1", sealed), {
        expect: { jobId: "job-1" },
      })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(JobTransportError);
  });

  it("times out when a job never becomes terminal", async () => {
    const client = makeClient(vi.fn<typeof fetch>());
    client.getJob = vi.fn(async () => statusFor("job-1", "running"));
    vi.useFakeTimers();
    try {
      const waiting = client.waitForJob("job-1", {
        timeoutMs: CLAIM_POLL_FLOOR_MS,
      });
      const assertion = expect(waiting).rejects.toBeInstanceOf(JobTimeoutError);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(CLAIM_POLL_FLOOR_MS);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores unmodeled Gateway deadline fields while polling", async () => {
    const client = makeClient(vi.fn<typeof fetch>());
    let polls = 0;
    client.getJob = vi.fn(async () => ({
      ...statusFor("job-1", ++polls === 1 ? "running" : "completed"),
      deadline: new Date(0).toISOString(),
    }));
    vi.useFakeTimers();
    try {
      const waiting = client.waitForJob("job-1", {
        timeoutMs: CLAIM_POLL_FLOOR_MS * 2,
      });
      const assertion = expect(waiting).resolves.toMatchObject({
        state: "completed",
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(CLAIM_POLL_FLOOR_MS);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces the protocol poll floor", async () => {
    const client = makeClient(vi.fn<typeof fetch>());
    let polls = 0;
    client.getJob = vi.fn(async () => {
      polls += 1;
      return statusFor("job-1", polls === 1 ? "running" : "completed");
    });
    vi.useFakeTimers();
    try {
      const waiting = client.waitForJob("job-1", {
        timeoutMs: CLAIM_POLL_FLOOR_MS * 2,
        pollMs: 1,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(polls).toBe(1);
      await vi.advanceTimersByTimeAsync(CLAIM_POLL_FLOOR_MS - 1);
      expect(polls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(waiting).resolves.toMatchObject({ state: "completed" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("job fees", () => {
  const FEE_ASSET = "0xF1815bd50389c46847f0Bda824eC8da914045D14" as Address;
  const PRICE = "10000";

  /** The Gateway's 402: it quotes the price rather than just refusing. */
  function quoteResponse(amount = PRICE): Response {
    return jsonResponse(402, {
      code: "PAYMENT_REQUIRED",
      error: "This read is charged; sign the quoted price and resubmit",
      asset: FEE_ASSET,
      amount,
    });
  }

  it("reads the price before committing to a read", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, {
        chainId: CHAIN_ID,
        price: PRICE,
        asset: FEE_ASSET,
        payable: true,
        enforced: true,
      }),
    ) as unknown as typeof fetch;

    await expect(makeClient(fetchFn).quoteJob()).resolves.toMatchObject({
      price: PRICE,
      asset: FEE_ASSET,
      payable: true,
      enforced: true,
    });
  });

  // A free chain never sees a 402, so a free read costs no extra round trip.
  it("submits once when the chain charges nothing", async () => {
    const fetchFn = vi.fn(async (url: string) => {
      if (url.includes("/v1/identity")) return identityResponse();
      return jsonResponse(202, { jobId: lastJobId(fetchFn), state: "queued" });
    }) as unknown as typeof fetch;

    const submitted = await makeClient(fetchFn).submitRawRead({
      owner: OWNER,
      grantId: GRANT_ID,
      scope: SCOPE,
    });

    expect(submitted.state).toBe("queued");
    expect(submissionPosts(fetchFn)).toHaveLength(1);
  });

  // The same single-retry dance a legacy paid read runs against a Personal
  // Server: the challenge carries the price, the client signs it, one retry.
  it("signs the quoted price and retries exactly once", async () => {
    let posts = 0;
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/v1/identity")) return identityResponse();
      posts += 1;
      if (posts === 1) return quoteResponse();
      const submission = JSON.parse(
        new TextDecoder().decode(init?.body as Uint8Array),
      ) as JobSubmission;
      return jsonResponse(202, { jobId: submission.jobId, state: "queued" });
    }) as unknown as typeof fetch;

    await makeClient(fetchFn).submitRawRead({
      owner: OWNER,
      grantId: GRANT_ID,
      scope: SCOPE,
    });

    const attempts = submissionPosts(fetchFn);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.payment).toBeUndefined();

    const paid = attempts[1]!;
    expect(paid.jobId).toBe(attempts[0]!.jobId);
    expect(paid.payment).toMatchObject({ amount: PRICE, asset: FEE_ASSET });
    expect(paid.priceAsset).toBe(FEE_ASSET);
  });

  it("signs the price over this job, recoverable to the builder", async () => {
    let posts = 0;
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/v1/identity")) return identityResponse();
      posts += 1;
      if (posts === 1) return quoteResponse();
      const submission = JSON.parse(
        new TextDecoder().decode(init?.body as Uint8Array),
      ) as JobSubmission;
      return jsonResponse(202, { jobId: submission.jobId, state: "queued" });
    }) as unknown as typeof fetch;

    await makeClient(fetchFn).submitRawRead({
      owner: OWNER,
      grantId: GRANT_ID,
      scope: SCOPE,
    });

    const paid = submissionPosts(fetchFn)[1]!;
    const signer = await recoverTypedDataAddress({
      domain: {
        name: "Vana Data Portability",
        version: "1",
        chainId: CHAIN_ID,
        verifyingContract: "0x07d7769081adc3a3DBe91f5E4B98E9A5a6B292e3",
      },
      types: GENERIC_PAYMENT_TYPES,
      primaryType: "GenericPayment",
      message: {
        payerAddress: builder.address,
        opType: "job_access",
        opId: keccak256(toHex(paid.jobId)),
        asset: FEE_ASSET,
        amount: BigInt(PRICE),
        paymentNonce: BigInt(paid.payment!.paymentNonce),
      },
      signature: paid.payment!.signature,
    });
    expect(signer.toLowerCase()).toBe(builder.address.toLowerCase());
  });

  it("carries the signed price ceiling to the Gateway", async () => {
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/v1/identity")) return identityResponse();
      const submission = JSON.parse(
        new TextDecoder().decode(init?.body as Uint8Array),
      ) as JobSubmission;
      return jsonResponse(202, { jobId: submission.jobId, state: "queued" });
    }) as unknown as typeof fetch;

    await makeClient(fetchFn).submitRawRead({
      owner: OWNER,
      grantId: GRANT_ID,
      scope: SCOPE,
      maxPrice: "20000",
    });

    expect(submissionPosts(fetchFn)[0]!.maxPrice).toBe("20000");
  });

  // Two 402s means the escrow cannot back the read. Same error class the
  // legacy Personal Server path raises, so one message covers both.
  it("raises PaymentRequiredError when the second attempt is refused too", async () => {
    const fetchFn = vi.fn(async (url: string) => {
      if (url.includes("/v1/identity")) return identityResponse();
      return jsonResponse(402, {
        code: "PAYMENT_REQUIRED",
        error: "Insufficient finalized balance for this payment",
        asset: FEE_ASSET,
        amount: PRICE,
        available: "0",
      });
    }) as unknown as typeof fetch;

    await expect(
      makeClient(fetchFn).submitRawRead({
        owner: OWNER,
        grantId: GRANT_ID,
        scope: SCOPE,
      }),
    ).rejects.toMatchObject({
      code: "DIRECT_PAYMENT_REQUIRED",
      details: expect.objectContaining({ available: "0", scope: SCOPE }),
    });
  });
});

/** Every `POST /v1/jobs` body the client sent, in order. */
function submissionPosts(fetchFn: unknown): JobSubmission[] {
  const mock = fetchFn as { mock: { calls: [string, RequestInit?][] } };
  return mock.mock.calls
    .filter(([url, init]) => url.includes("/v1/jobs?") && init?.body)
    .map(
      ([, init]) =>
        JSON.parse(
          new TextDecoder().decode(init!.body as Uint8Array),
        ) as JobSubmission,
    );
}

function lastJobId(fetchFn: unknown): string {
  const posts = submissionPosts(fetchFn);
  return posts[posts.length - 1]?.jobId ?? "";
}

describe("job fee guards", () => {
  const FEE_ASSET = "0xF1815bd50389c46847f0Bda824eC8da914045D14" as Address;

  function quoting(amount: string): typeof fetch {
    return vi.fn(async (url: string) => {
      if (url.includes("/v1/identity")) return identityResponse();
      return jsonResponse(402, {
        code: "PAYMENT_REQUIRED",
        error: "This read is charged",
        asset: FEE_ASSET,
        amount,
      });
    }) as unknown as typeof fetch;
  }

  // A signed GenericPayment is a standalone artifact. Once it leaves the
  // process the ceiling is no longer ours to enforce, so refuse before signing.
  it("refuses to sign a quote above the stated ceiling", async () => {
    const fetchFn = quoting("20000");

    await expect(
      makeClient(fetchFn).submitRawRead({
        owner: OWNER,
        grantId: GRANT_ID,
        scope: SCOPE,
        maxPrice: "10000",
      }),
    ).rejects.toMatchObject({
      code: "DIRECT_PAYMENT_REQUIRED",
      details: expect.objectContaining({ amount: "20000", maxPrice: "10000" }),
    });

    // One POST: the refusal happened before the retry could be signed.
    expect(submissionPosts(fetchFn)).toHaveLength(1);
  });

  it("signs a quote that sits exactly on the ceiling", async () => {
    let posts = 0;
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/v1/identity")) return identityResponse();
      posts += 1;
      if (posts === 1) {
        return jsonResponse(402, {
          code: "PAYMENT_REQUIRED",
          error: "charged",
          asset: FEE_ASSET,
          amount: "10000",
        });
      }
      const submission = JSON.parse(
        new TextDecoder().decode(init?.body as Uint8Array),
      ) as JobSubmission;
      return jsonResponse(202, { jobId: submission.jobId, state: "queued" });
    }) as unknown as typeof fetch;

    await makeClient(fetchFn).submitRawRead({
      owner: OWNER,
      grantId: GRANT_ID,
      scope: SCOPE,
      maxPrice: "10000",
    });

    expect(submissionPosts(fetchFn)[1]!.payment?.amount).toBe("10000");
  });

  // A charged read reserves escrow the moment the Gateway accepts the job, so
  // a lost response must be reconcilable rather than retried into a second
  // reservation.
  it("hands back the ids when a submission fails mid-flight", async () => {
    const fetchFn = vi.fn(async (url: string) => {
      if (url.includes("/v1/identity")) return identityResponse();
      throw new Error("socket hang up");
    }) as unknown as typeof fetch;

    const error = await makeClient(fetchFn)
      .submitRawRead({ owner: OWNER, grantId: GRANT_ID, scope: SCOPE })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(JobTransportError);
    const details = (error as JobTransportError).details;
    expect(details?.["jobId"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(details?.["idempotencyKey"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("resubmits the caller's own ids so the Gateway replays one job", async () => {
    const jobId = "9c3e292f-90ca-49eb-b308-9a10a0557c3f";
    const idempotencyKey = "retry-key-1";
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/v1/identity")) return identityResponse();
      const submission = JSON.parse(
        new TextDecoder().decode(init?.body as Uint8Array),
      ) as JobSubmission;
      return jsonResponse(202, { jobId: submission.jobId, state: "queued" });
    }) as unknown as typeof fetch;

    const result = await makeClient(fetchFn).submitRawRead({
      owner: OWNER,
      grantId: GRANT_ID,
      scope: SCOPE,
      jobId,
      idempotencyKey,
    });

    expect(result.jobId).toBe(jobId);
    expect(submissionPosts(fetchFn)[0]).toMatchObject({
      jobId,
      idempotencyKey,
    });
  });

  it("refuses a quote priced on another chain", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, {
        chainId: 1480,
        price: "10000",
        asset: FEE_ASSET,
        payable: true,
        enforced: true,
      }),
    ) as unknown as typeof fetch;

    await expect(makeClient(fetchFn).quoteJob()).rejects.toMatchObject({
      code: "JOB_REJECTED",
    });
  });

  it("refuses a quote whose fields are not the documented shape", async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { chainId: CHAIN_ID, price: "abc", asset: FEE_ASSET }),
    ) as unknown as typeof fetch;

    await expect(makeClient(fetchFn).quoteJob()).rejects.toMatchObject({
      code: "JOB_REJECTED",
    });
  });
});

describe("openResult storage reads", () => {
  const JOB_ID = "018f47d2-a321-7e10-b528-24e5ef8a624b";

  async function sealedFor(jobId: string) {
    return sealJobResult(
      {
        v: JOB_PROTOCOL_VERSION,
        jobId,
        scope: SCOPE,
        version: "17",
        contentType: "application/json",
        body: new TextEncoder().encode("{}"),
      },
      builder.publicKey,
      ecies,
    );
  }

  function defaultClient(fetchFn: typeof fetch) {
    // No storageUrl: the Vana-operated storage origins are accepted.
    return createJobsClient({
      gatewayUrl: GATEWAY_URL,
      chainId: CHAIN_ID,
      builderPrivateKey: BUILDER_PRIVATE_KEY,
      fetch: fetchFn,
      ecies,
      now: () => NOW,
    });
  }

  function handleOn(
    origin: string,
    sealed: { bytes: Uint8Array; hash: `0x${string}`; size: number },
  ): ResultHandle {
    return makeHandle(JOB_ID, sealed, {
      url: `${origin}/v1/job-results/${CHAIN_ID}/${OWNER.toLowerCase()}/${JOB_ID}`,
    });
  }

  it.each([
    ["https://storage.vana.org"],
    ["https://storage-dev.vana.org"],
    ["https://storage.vana.com"],
  ])(
    "reads from %s without storageUrl, signed by the builder for 60 s",
    async (origin) => {
      const sealed = await sealedFor(JOB_ID);
      const fetchFn = vi.fn<typeof fetch>(async () =>
        bytesResponse(sealed.bytes),
      );
      const handle = handleOn(origin, sealed);

      const result = await defaultClient(fetchFn).openResult(handle, {
        expect: { jobId: JOB_ID },
      });

      expect(result.jobId).toBe(JOB_ID);
      const [url, init] = fetchFn.mock.calls[0]!;
      expect(url).toBe(handle.url);
      const verified = await verifyWeb3Signed({
        headerValue:
          new Headers(init?.headers).get("Authorization") ?? undefined,
        expectedOrigin: origin,
        expectedMethod: "GET",
        expectedPath: new URL(handle.url).pathname,
        now: Math.floor(NOW.getTime() / 1000),
      });
      expect(verified.signer).toBe(builder.address);
      expect(verified.payload.exp - verified.payload.iat).toBe(60);
    },
  );

  it("refuses a foreign-origin handle without storageUrl before signing", async () => {
    const sealed = await sealedFor(JOB_ID);
    const fetchFn = vi.fn<typeof fetch>(async () =>
      bytesResponse(sealed.bytes),
    );

    const error = await defaultClient(fetchFn)
      .openResult(handleOn("https://evil.test", sealed), {
        expect: { jobId: JOB_ID },
      })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(JobRejectedError);
    expect((error as Error).message).toContain("storageUrl");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("surfaces a storage 401 as JobResultUnauthorizedError", async () => {
    const sealed = await sealedFor(JOB_ID);
    const fetchFn = vi.fn<typeof fetch>(async () =>
      jsonResponse(401, { error: "AUTH_INVALID", message: "Token expired" }),
    );

    const error = await makeClient(fetchFn)
      .openResult(handleOn(STORAGE_URL, sealed), { expect: { jobId: JOB_ID } })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(JobResultUnauthorizedError);
    expect(error).toBeInstanceOf(JobRejectedError);
    expect(error).toMatchObject({
      status: 401,
      details: { storageMessage: "Token expired" },
    });
  });

  it("surfaces a storage 404 as JobResultNotFoundError without a Gateway errorCode", async () => {
    const sealed = await sealedFor(JOB_ID);
    const fetchFn = vi.fn<typeof fetch>(async () =>
      jsonResponse(404, {
        error: "NOT_FOUND",
        message: "Job result not found",
      }),
    );

    const error = await makeClient(fetchFn)
      .openResult(handleOn(STORAGE_URL, sealed), { expect: { jobId: JOB_ID } })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(JobResultNotFoundError);
    expect(error).toBeInstanceOf(JobNotFoundError);
    expect(error).toMatchObject({
      status: 404,
      code: "JOB_NOT_FOUND",
      errorCode: null,
      details: { storageCode: "NOT_FOUND" },
    });
  });
});

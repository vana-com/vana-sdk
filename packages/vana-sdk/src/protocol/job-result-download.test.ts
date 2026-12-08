import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { bytesToHex, keccak256, toBytes, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { verifyWeb3Signed } from "../auth/web3-signed";
import { NodeECIESUint8Provider } from "../crypto/ecies/node";
import { openJobResult, sealJobResult } from "../crypto/envelope/job";
import {
  JobNotFoundError,
  JobRejectedError,
  JobResultExpiredError,
  JobResultIntegrityError,
  JobResultNotFoundError,
  JobResultUnauthorizedError,
  JobTransportError,
  SignatureError,
} from "../errors";
import { downloadJobResult, VANA_STORAGE_ORIGINS } from "./job-result-download";
import {
  JOB_PROTOCOL_VERSION,
  type JobResult,
  type ResultHandle,
} from "./jobs";

const STORAGE_URL = "https://storage.test";
const CHAIN_ID = 14_800;
const NOW = new Date("2026-09-03T12:00:00.000Z");
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const JOB_ID = "018f47d2-a321-7e10-b528-24e5ef8a624b";
const OWNER = "0x000000000000000000000000000000000000dEaD" as Address;
const OWNER_PATH = `/v1/job-results/${CHAIN_ID}/${OWNER.toLowerCase()}/${JOB_ID}`;
const BUILDER_PRIVATE_KEY = keccak256(toBytes("job-result-download builder"));
const builder = privateKeyToAccount(BUILDER_PRIVATE_KEY);
const signMessage = (message: string) => builder.signMessage({ message });
const SEALED = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

function sha256Hex(bytes: Uint8Array): `0x${string}` {
  // Mirrors what the enclave reports: 0x + lowercase hex sha256 of the object.
  return bytesToHex(createHash("sha256").update(bytes).digest());
}

function handle(overrides: Partial<ResultHandle> = {}): ResultHandle {
  return {
    objectKey: `jobresults/${CHAIN_ID}/${JOB_ID}`,
    url: `${STORAGE_URL}${OWNER_PATH}`,
    size: SEALED.length,
    hash: sha256Hex(SEALED),
    expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
    ...overrides,
  };
}

function bytesFetch(bytes: Uint8Array = SEALED) {
  return vi.fn<typeof fetch>(async () => new Response(Uint8Array.from(bytes)));
}

function download(
  result: ResultHandle,
  fetchFn: typeof fetch,
  extra: {
    storageUrl?: string;
    signMessage?: typeof signMessage;
    ttlSeconds?: number;
  } = {},
) {
  return downloadJobResult({
    result,
    chainId: CHAIN_ID,
    signMessage: extra.signMessage ?? signMessage,
    storageUrl: extra.storageUrl ?? STORAGE_URL,
    fetch: fetchFn,
    now: () => NOW,
    ...(extra.ttlSeconds === undefined ? {} : { ttlSeconds: extra.ttlSeconds }),
  });
}

function authorizationOf(fetchFn: ReturnType<typeof vi.fn<typeof fetch>>) {
  const init = fetchFn.mock.calls[0]?.[1];
  return new Headers(init?.headers).get("Authorization") ?? undefined;
}

describe("downloadJobResult", () => {
  it("signs a GET for the storage origin and the result path, as storage verifies it", async () => {
    const fetchFn = bytesFetch();

    const bytes = await download(handle(), fetchFn);

    expect(bytes).toEqual(SEALED);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(`${STORAGE_URL}${OWNER_PATH}`);
    expect(init).toMatchObject({ method: "GET", redirect: "error" });
    const verified = await verifyWeb3Signed({
      headerValue: authorizationOf(fetchFn),
      expectedOrigin: STORAGE_URL,
      expectedMethod: "GET",
      expectedPath: OWNER_PATH,
      bodyBytes: new Uint8Array(),
      now: NOW_SECONDS,
    });
    expect(verified.signer).toBe(builder.address);
    expect(verified.payload.iat).toBe(NOW_SECONDS);
    // Default lifetime covers a wallet prompt; ttlSeconds narrows it.
    expect(verified.payload.exp - verified.payload.iat).toBe(300);
  });

  it("signs the older owner-less result path as given", async () => {
    const path = `/v1/job-results/${CHAIN_ID}/${JOB_ID}`;
    const fetchFn = bytesFetch();

    await download(handle({ url: `${STORAGE_URL}${path}` }), fetchFn);

    expect(fetchFn.mock.calls[0]?.[0]).toBe(`${STORAGE_URL}${path}`);
    await expect(
      verifyWeb3Signed({
        headerValue: authorizationOf(fetchFn),
        expectedOrigin: STORAGE_URL,
        expectedMethod: "GET",
        expectedPath: path,
        now: NOW_SECONDS,
      }),
    ).resolves.toMatchObject({ signer: builder.address });
  });

  it("lists exactly the Vana-operated storage origins", () => {
    expect(VANA_STORAGE_ORIGINS).toEqual([
      "https://storage.vana.org",
      "https://storage-dev.vana.org",
      "https://storage.vana.com",
    ]);
    expect(Object.isFrozen(VANA_STORAGE_ORIGINS)).toBe(true);
  });

  it.each(VANA_STORAGE_ORIGINS.map((origin) => [origin]))(
    "accepts %s without storageUrl and signs with it as aud",
    async (origin) => {
      const fetchFn = bytesFetch();

      await downloadJobResult({
        result: handle({ url: `${origin}${OWNER_PATH}` }),
        chainId: CHAIN_ID,
        signMessage,
        fetch: fetchFn,
        now: () => NOW,
      });

      expect(fetchFn.mock.calls[0]?.[0]).toBe(`${origin}${OWNER_PATH}`);
      await expect(
        verifyWeb3Signed({
          headerValue: authorizationOf(fetchFn),
          expectedOrigin: origin,
          expectedMethod: "GET",
          expectedPath: OWNER_PATH,
          now: NOW_SECONDS,
        }),
      ).resolves.toMatchObject({ signer: builder.address });
    },
  );

  it("refuses a non-Vana origin without storageUrl before signing, naming the option", async () => {
    const fetchFn = bytesFetch();
    const signSpy = vi.fn(signMessage);

    const error = await downloadJobResult({
      result: handle(),
      chainId: CHAIN_ID,
      signMessage: signSpy,
      fetch: fetchFn,
      now: () => NOW,
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(JobRejectedError);
    expect((error as Error).message).toContain("storageUrl");
    expect((error as Error).message).toContain("https://storage.vana.org");
    expect(error).toMatchObject({
      details: {
        acceptedOrigins: [...VANA_STORAGE_ORIGINS],
        storageUrl: null,
      },
    });
    expect(signSpy).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each(VANA_STORAGE_ORIGINS.map((origin) => [origin]))(
    "narrows to the explicit storageUrl only, refusing %s",
    async (origin) => {
      const fetchFn = bytesFetch();
      const signSpy = vi.fn(signMessage);

      const error = await download(
        handle({ url: `${origin}${OWNER_PATH}` }),
        fetchFn,
        { signMessage: signSpy },
      ).catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(JobRejectedError);
      expect((error as Error).message).toContain("storageUrl");
      expect(error).toMatchObject({
        details: { acceptedOrigins: [STORAGE_URL], storageUrl: STORAGE_URL },
      });
      expect(signSpy).not.toHaveBeenCalled();
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );

  it("ignores a trailing slash on the configured storage URL", async () => {
    const fetchFn = bytesFetch();
    await download(handle(), fetchFn, { storageUrl: `${STORAGE_URL}/` });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["another host", `https://evil.test${OWNER_PATH}`],
    ["a lookalike subdomain", `https://storage.test.evil.test${OWNER_PATH}`],
    ["http", `http://storage.test${OWNER_PATH}`],
    ["another port", `https://storage.test:8443${OWNER_PATH}`],
    ["userinfo", `https://user:pass@storage.test${OWNER_PATH}`],
    ["a username only", `https://storage.test@evil.test${OWNER_PATH}`],
    ["a query", `${STORAGE_URL}${OWNER_PATH}?x=1`],
    ["an empty query", `${STORAGE_URL}${OWNER_PATH}?`],
    ["a fragment", `${STORAGE_URL}${OWNER_PATH}#x`],
    ["a relative URL", OWNER_PATH],
    ["not a URL", "not a url"],
    [
      "an encoded slash",
      `${STORAGE_URL}/v1/job-results/${CHAIN_ID}%2F${JOB_ID}`,
    ],
    [
      "an encoded slash in the job id",
      `${STORAGE_URL}/v1/job-results/${CHAIN_ID}/a%2F..%2Fb`,
    ],
    [
      "an encoded dot segment",
      `${STORAGE_URL}/v1/job-results/${CHAIN_ID}/%2e%2e/${JOB_ID}`,
    ],
    ["a backslash", `${STORAGE_URL}/v1/job-results\\${CHAIN_ID}\\${JOB_ID}`],
    ["a blob path", `${STORAGE_URL}/v1/chains/${CHAIN_ID}/blobs/${OWNER}/s/t`],
    ["a usage path", `${STORAGE_URL}/v1/usage/${OWNER}`],
    [
      "a dot segment resolving outside job results",
      `${STORAGE_URL}/v1/job-results/../usage/${CHAIN_ID}/${JOB_ID}`,
    ],
    ["another chain", `${STORAGE_URL}/v1/job-results/1480/${JOB_ID}`],
    ["a padded chain", `${STORAGE_URL}/v1/job-results/0${CHAIN_ID}/${JOB_ID}`],
    ["no job id", `${STORAGE_URL}/v1/job-results/${CHAIN_ID}`],
    ["an empty job id", `${STORAGE_URL}/v1/job-results/${CHAIN_ID}/`],
    ["a trailing slash", `${STORAGE_URL}${OWNER_PATH}/`],
    ["an extra segment", `${STORAGE_URL}${OWNER_PATH}/more`],
    [
      "a non-address owner",
      `${STORAGE_URL}/v1/job-results/${CHAIN_ID}/owner/${JOB_ID}`,
    ],
  ])("refuses a result URL with %s before signing", async (_case, url) => {
    const fetchFn = bytesFetch();
    const signSpy = vi.fn(signMessage);

    const error = await download(handle({ url }), fetchFn, {
      signMessage: signSpy,
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(JobRejectedError);
    expect(error).toMatchObject({ details: { url } });
    expect(signSpy).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    "http://storage.test",
    "https://storage.test/v1",
    "https://storage.test?x=1",
    "https://user@storage.test",
    "storage.test",
  ])(
    "refuses a storageUrl that is not a bare https origin: %s",
    async (storageUrl) => {
      const fetchFn = bytesFetch();
      const signSpy = vi.fn(signMessage);

      await expect(
        download(handle(), fetchFn, { storageUrl, signMessage: signSpy }),
      ).rejects.toBeInstanceOf(JobRejectedError);
      expect(signSpy).not.toHaveBeenCalled();
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["a fractional size", { size: 1.5 }],
    ["a negative size", { size: -1 }],
    ["a short hash", { hash: "0x1234" as `0x${string}` }],
  ])("refuses a handle with %s before signing", async (_case, overrides) => {
    const fetchFn = bytesFetch();
    await expect(download(handle(overrides), fetchFn)).rejects.toBeInstanceOf(
      JobRejectedError,
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("accepts an uppercase hash in the handle", async () => {
    const upper = `0x${sha256Hex(SEALED).slice(2).toUpperCase()}` as const;
    await expect(
      download(handle({ hash: upper }), bytesFetch()),
    ).resolves.toEqual(SEALED);
  });

  it("rejects bytes whose sha256 differs from the handle", async () => {
    const badHash = bytesToHex(new Uint8Array(32).fill(7));

    await expect(
      download(handle({ hash: badHash }), bytesFetch()),
    ).rejects.toMatchObject({
      name: "JobResultIntegrityError",
      details: { expectedHash: badHash, actualHash: sha256Hex(SEALED) },
    });
  });

  it("rejects a shorter object than the handle's size", async () => {
    await expect(
      download(handle({ size: SEALED.length + 1 }), bytesFetch()),
    ).rejects.toMatchObject({
      name: "JobResultIntegrityError",
      details: { expectedSize: SEALED.length + 1, actualSize: SEALED.length },
    });
  });

  it("stops reading and cancels the body once it passes the handle's size", async () => {
    const cancel = vi.fn();
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(4));
      },
      cancel,
    });
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(endless));

    const error = await download(handle({ size: 6 }), fetchFn).catch(
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(JobResultIntegrityError);
    expect(error).toMatchObject({
      details: { expectedSize: 6, actualSize: 7 },
    });
    expect(cancel).toHaveBeenCalled();
    expect(pulls).toBeLessThan(5);
  });

  it("maps 401 to JobResultUnauthorizedError with storage's code", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json(
        { error: "AUTH_REQUIRED", message: "Missing Authorization header" },
        { status: 401 },
      ),
    );

    const error = await download(handle(), fetchFn).catch(
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(JobResultUnauthorizedError);
    expect(error).toBeInstanceOf(JobRejectedError);
    expect(error).toMatchObject({
      status: 401,
      code: "JOB_REJECTED",
      details: {
        status: 401,
        storageCode: "AUTH_REQUIRED",
        storageMessage: "Missing Authorization header",
      },
    });
  });

  it("maps 404 before expiry to JobResultNotFoundError (missing or not authorized)", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json(
        { error: "NOT_FOUND", message: "Job result not found" },
        { status: 404 },
      ),
    );

    const error = await download(handle(), fetchFn).catch(
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(JobResultNotFoundError);
    expect(error).toBeInstanceOf(JobNotFoundError);
    expect(error).not.toBeInstanceOf(JobResultExpiredError);
    expect(error).toMatchObject({
      status: 404,
      details: { storageCode: "NOT_FOUND" },
    });
  });

  it("maps 404 after the handle's expiry to JobResultExpiredError", async () => {
    const expiresAt = new Date(NOW.getTime() - 1).toISOString();
    const fetchFn = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 404 }),
    );

    const error = await download(handle({ expiresAt }), fetchFn).catch(
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(JobResultExpiredError);
    expect(error).toBeInstanceOf(JobResultNotFoundError);
    expect(error).toMatchObject({ details: { expiresAt } });
  });

  it("still reads a result past its expiry while storage serves it", async () => {
    const expiresAt = new Date(NOW.getTime() - 1).toISOString();
    await expect(
      download(handle({ expiresAt }), bytesFetch()),
    ).resolves.toEqual(SEALED);
  });

  it("maps other statuses to JobRejectedError", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json(
        { error: "INTERNAL_ERROR", message: "Internal server error" },
        { status: 500 },
      ),
    );

    const error = await download(handle(), fetchFn).catch(
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(JobRejectedError);
    expect(error).not.toBeInstanceOf(JobResultUnauthorizedError);
    expect(error).toMatchObject({
      status: 500,
      details: { storageCode: "INTERNAL_ERROR" },
    });
  });

  it("refuses a redirect answer from a fetch that did not honour redirect: error", async () => {
    const fetchFn = vi.fn<typeof fetch>(
      async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.test/" },
        }),
    );

    await expect(download(handle(), fetchFn)).rejects.toMatchObject({
      name: "JobRejectedError",
      status: 302,
    });
  });

  it("refuses a response that a fetch followed through a redirect", async () => {
    const followed = new Response(Uint8Array.from(SEALED));
    Object.defineProperty(followed, "redirected", { value: true });
    const fetchFn = vi.fn<typeof fetch>(async () => followed);

    await expect(download(handle(), fetchFn)).rejects.toBeInstanceOf(
      JobRejectedError,
    );
  });

  it("wraps a network failure (including a refused redirect) as JobTransportError", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => {
      throw new TypeError("fetch failed: unexpected redirect");
    });

    await expect(download(handle(), fetchFn)).rejects.toBeInstanceOf(
      JobTransportError,
    );
  });

  it("round-trips a sealed job result through download and openJobResult", async () => {
    const ecies = new NodeECIESUint8Provider();
    const result: JobResult = {
      v: JOB_PROTOCOL_VERSION,
      jobId: JOB_ID,
      scope: "profile.email",
      version: "17",
      contentType: "application/json",
      body: new TextEncoder().encode('{"email":"a@example.com"}'),
    };
    const sealed = await sealJobResult(result, builder.publicKey, ecies);
    const fetchFn = bytesFetch(sealed.bytes);

    const bytes = await download(
      handle({ size: sealed.size, hash: sealed.hash }),
      fetchFn,
    );
    const opened = await openJobResult(bytes, BUILDER_PRIVATE_KEY, ecies, {
      jobId: JOB_ID,
      scope: "profile.email",
      version: "17",
    });

    expect(opened).toEqual(result);
  });

  it("signs with the requested ttlSeconds", async () => {
    const fetchFn = bytesFetch();

    await download(handle(), fetchFn, { ttlSeconds: 60 });

    const verified = await verifyWeb3Signed({
      headerValue: authorizationOf(fetchFn),
      expectedOrigin: STORAGE_URL,
      expectedMethod: "GET",
      expectedPath: OWNER_PATH,
      now: NOW_SECONDS,
    });
    expect(verified.payload.exp - verified.payload.iat).toBe(60);
  });

  it("is still accepted by storage's verifier when the signer took the whole lifetime", async () => {
    const fetchFn = bytesFetch();
    await download(handle(), fetchFn);

    // A 4-minute wallet prompt: 300 s lifetime plus 60 s storage skew.
    await expect(
      verifyWeb3Signed({
        headerValue: authorizationOf(fetchFn),
        expectedOrigin: STORAGE_URL,
        expectedMethod: "GET",
        expectedPath: OWNER_PATH,
        now: NOW_SECONDS + 240,
      }),
    ).resolves.toMatchObject({ signer: builder.address });
  });

  it.each([29, 901, 60.5, Number.NaN])(
    "refuses ttlSeconds %s before signing",
    async (ttlSeconds) => {
      const fetchFn = bytesFetch();
      const signSpy = vi.fn(signMessage);

      await expect(
        download(handle(), fetchFn, { ttlSeconds, signMessage: signSpy }),
      ).rejects.toBeInstanceOf(JobRejectedError);
      expect(signSpy).not.toHaveBeenCalled();
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );

  it("wraps a failing signer in SignatureError with the original as cause", async () => {
    const rejection = new Error("User rejected the request.");
    const fetchFn = bytesFetch();

    const error = await download(handle(), fetchFn, {
      signMessage: () => Promise.reject(rejection),
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(SignatureError);
    expect(error).toMatchObject({
      code: "SIGNATURE_ERROR",
      originalError: rejection,
      cause: rejection,
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("rejects a declared Content-Length that differs from the handle before reading", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      // Never produces a chunk: a read before the check would hang.
      pull: () => new Promise<void>(() => undefined),
      cancel,
    });
    const fetchFn = vi.fn<typeof fetch>(
      async () =>
        new Response(body, { headers: { "Content-Length": "9999999" } }),
    );

    await expect(download(handle(), fetchFn)).rejects.toMatchObject({
      name: "JobResultIntegrityError",
      details: { expectedSize: SEALED.length, declaredSize: "9999999" },
    });
    expect(cancel).toHaveBeenCalled();
  });

  it("accepts a matching Content-Length and ignores it under a content encoding", async () => {
    const exact = vi.fn<typeof fetch>(
      async () =>
        new Response(Uint8Array.from(SEALED), {
          headers: { "Content-Length": String(SEALED.length) },
        }),
    );
    await expect(download(handle(), exact)).resolves.toEqual(SEALED);

    const encoded = vi.fn<typeof fetch>(
      async () =>
        new Response(Uint8Array.from(SEALED), {
          headers: { "Content-Length": "3", "Content-Encoding": "gzip" },
        }),
    );
    await expect(download(handle(), encoded)).resolves.toEqual(SEALED);
  });

  it.each([204, 206])("refuses status %s, not only non-2xx", async (status) => {
    const fetchFn = vi.fn<typeof fetch>(
      async () =>
        new Response(status === 204 ? null : Uint8Array.from(SEALED), {
          status,
        }),
    );

    const error = await download(handle(), fetchFn).catch(
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(JobRejectedError);
    expect(error).toMatchObject({ status });
  });

  it("treats a response without headers as having no declared length", async () => {
    // e.g. a hand-written fetch mock
    const headerless = {
      status: 200,
      ok: true,
      redirected: false,
      type: "basic",
      body: null,
      arrayBuffer: async () => Uint8Array.from(SEALED).buffer,
    } as unknown as Response;
    const fetchFn = vi.fn<typeof fetch>(async () => headerless);

    await expect(download(handle(), fetchFn)).resolves.toEqual(SEALED);
  });

  it.each(["abc", "", "-1", "8.0"])(
    "ignores an unparsable Content-Length %j and checks the bytes instead",
    async (declared) => {
      const headers = new Headers();
      headers.set("Content-Length", declared);
      const polyfilled = {
        status: 200,
        ok: true,
        redirected: false,
        type: "basic",
        headers,
        body: null,
        arrayBuffer: async () => Uint8Array.from(SEALED).buffer,
      } as unknown as Response;
      const fetchFn = vi.fn<typeof fetch>(async () => polyfilled);

      await expect(download(handle(), fetchFn)).resolves.toEqual(SEALED);
    },
  );

  it("downloads a zero-size result", async () => {
    const empty = new Uint8Array();
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(null));

    await expect(
      download(handle({ size: 0, hash: sha256Hex(empty) }), fetchFn),
    ).resolves.toEqual(empty);
  });

  it("checks size on a body-less response", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(null));

    await expect(download(handle(), fetchFn)).rejects.toMatchObject({
      name: "JobResultIntegrityError",
      details: { expectedSize: SEALED.length, actualSize: 0 },
    });
  });

  it("reads a response whose body is not a web stream through arrayBuffer", async () => {
    // e.g. a node-fetch v2 style polyfill
    const polyfilled = {
      status: 200,
      ok: true,
      redirected: false,
      type: "basic",
      headers: new Headers(),
      body: {},
      arrayBuffer: async () => Uint8Array.from(SEALED).buffer,
    } as unknown as Response;
    const fetchFn = vi.fn<typeof fetch>(async () => polyfilled);

    await expect(download(handle(), fetchFn)).resolves.toEqual(SEALED);
  });

  it("never puts the signed header in an error's message or details", async () => {
    const answers: Array<() => Response> = [
      () => Response.json({ error: "AUTH_INVALID" }, { status: 401 }),
      () => Response.json({ error: "NOT_FOUND" }, { status: 404 }),
      () => Response.json({ error: "INTERNAL_ERROR" }, { status: 500 }),
      () => new Response(null, { status: 302 }),
      () => new Response(Uint8Array.from([9, 9])),
    ];
    for (const answer of answers) {
      const fetchFn = vi.fn<typeof fetch>(async () => answer());
      const error = (await download(handle(), fetchFn).catch(
        (reason: unknown) => reason,
      )) as Error & { details?: unknown };
      const header = authorizationOf(fetchFn);
      expect(header).toMatch(/^Web3Signed /);
      const signature = header!.split(".").pop()!;
      const visible = `${error.message} ${JSON.stringify(error.details)}`;
      expect(visible).not.toContain("Web3Signed");
      expect(visible).not.toContain(signature);
    }
  });
});

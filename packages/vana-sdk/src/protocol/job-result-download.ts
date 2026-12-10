/**
 * Authenticated download of a sealed job result from vana-storage.
 *
 * @remarks
 * A completed job's {@link ResultHandle} points at
 * `GET {storage}/v1/job-results/{chainId}/{owner}/{jobId}` (or the older
 * owner-less `/v1/job-results/{chainId}/{jobId}`). vana-storage is moving to
 * authenticated reads (`READ_AUTH_MODE`): once a chain enforces, a read must
 * carry a Web3Signed header from the result's owner, its grantee (the builder
 * the result was sealed for), or a server registered to the owner. An
 * unauthenticated read gets 401; an authenticated caller who may not read the
 * result gets the same 404 as a missing result. While storage is in `off`
 * mode it ignores the header, so signed reads work against it today.
 *
 * The handle's URL comes from the Gateway, so it is not trusted: the header
 * is signed for, and sent to, only an accepted storage origin (`storageUrl`
 * when given, else one of {@link VANA_STORAGE_ORIGINS}), and only for a path
 * of the job-result shape on the expected chain.
 *
 * Runs in Node and browsers: it uses `fetch`, `@noble/hashes` and no Node
 * built-ins.
 *
 * @category Protocol
 */

import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, isAddress } from "viem";
import {
  buildWeb3SignedHeader,
  type Web3SignedSignFn,
} from "../auth/web3-signed-builder";
import {
  JobRejectedError,
  JobResultExpiredError,
  SignatureError,
  JobResultIntegrityError,
  JobResultNotFoundError,
  JobResultUnauthorizedError,
  JobTransportError,
} from "../errors";
import type { ResultHandle } from "./jobs";

/**
 * Origins of Vana-operated vana-storage deployments that
 * {@link downloadJobResult} accepts in a result handle when no `storageUrl`
 * is given.
 *
 * @remarks
 * - `https://storage.vana.org`: production (the Gateway's `STORAGE_API_URL`).
 * - `https://storage-dev.vana.org`: Vana's dev stack.
 * - `https://storage.vana.com`: legacy production host. It routes to the
 *   production Worker, which still accepts it as a Web3Signed audience
 *   (`LEGACY_STORAGE_ORIGINS`).
 *
 * The read is signed with `aud` set to the origin of the handle URL, and
 * each deployment checks `aud` against its own origins, so a header made for
 * one deployment is not accepted by another (the two production hosts are
 * the same deployment). Pass `storageUrl` to accept exactly one other origin
 * instead, e.g. a self-hosted storage.
 *
 * @category Protocol
 */
export const VANA_STORAGE_ORIGINS: readonly string[] = Object.freeze([
  "https://storage.vana.org",
  "https://storage-dev.vana.org",
  "https://storage.vana.com",
]);
/** Default read-header lifetime: `VanaStorage`'s, enough for a wallet prompt. */
const DEFAULT_READ_HEADER_TTL_SECONDS = 300;
/** Bounds for `ttlSeconds`; storage refuses a window above 15 minutes. */
const MIN_READ_HEADER_TTL_SECONDS = 30;
const MAX_READ_HEADER_TTL_SECONDS = 900;
const MILLISECONDS_PER_SECOND = 1_000;
const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const JOB_RESULTS_PATH = "/v1/job-results/";
const DECIMAL_SEGMENT = /^[1-9][0-9]*$/;
/**
 * One unreserved path segment. vana-storage accepts only UUID job ids; this
 * is looser so it never rejects what storage would serve, and it already
 * excludes `%`, `/`, `\` and dot segments.
 */
const JOB_ID_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
const SHA256_HEX = /^0x[0-9a-fA-F]{64}$/;

/**
 * Parameters for {@link downloadJobResult}.
 *
 * @category Protocol
 */
export interface DownloadJobResultParams {
  /**
   * Result handle of a completed job: `JobStatus.result` from the Gateway's
   * `GET /v1/jobs/{jobId}` (the jobs client's `getJob` / `waitForJob`).
   */
  result: ResultHandle;
  /**
   * Chain the job ran on. The handle URL's chain segment must equal it.
   */
  chainId: number;
  /**
   * EIP-191 signer of the reader (e.g. viem `account.signMessage`): the
   * builder the result was sealed for, the owner, or a server registered to
   * the owner.
   */
  signMessage: Web3SignedSignFn;
  /**
   * The only storage origin to accept, e.g. a self-hosted vana-storage. Must
   * be an `https:` origin without path, query, fragment or credentials.
   * Omit it to accept any of {@link VANA_STORAGE_ORIGINS}. A handle whose
   * URL has an origin that is not accepted is refused before anything is
   * signed.
   */
  storageUrl?: string;
  /**
   * Lifetime of the signed read header in seconds, from 30 to 900; default
   * 300.
   *
   * @remarks
   * `iat` is fixed before `signMessage` is called, so the lifetime must cover
   * the signing itself: a wallet or hardware-wallet prompt the user takes a
   * minute to approve. Storage also allows 60 s of clock skew either way. A
   * longer lifetime is a longer window in which the header, if it leaked,
   * could be replayed against storage for this one path. Use a short value
   * (e.g. 60) with a local key whose signature is immediate.
   */
  ttlSeconds?: number;
  /** HTTP implementation; defaults to `globalThis.fetch`. */
  fetch?: typeof fetch;
  /** Clock for the header's `iat`/`exp` and the expiry check; defaults to now. */
  now?: () => Date;
}

interface ResolvedJobResultUrl {
  /** Accepted storage origin of the URL: the Web3Signed audience and the only host fetched. */
  origin: string;
  /** Validated pathname, signed as the `uri` claim. */
  path: string;
}

/**
 * Download a completed job's sealed result with a Web3Signed GET and check it
 * against its handle.
 *
 * @remarks
 * Before signing, the handle URL must be `https:`, have an accepted origin
 * (`storageUrl` when given, else one of {@link VANA_STORAGE_ORIGINS}), carry
 * no credentials, query or fragment, and
 * have the path `/v1/job-results/{chainId}/{owner}/{jobId}` (or the older
 * `/v1/job-results/{chainId}/{jobId}`) with `chainId` equal to
 * `params.chainId`. Percent-encoded characters are refused. The request is
 * signed with `aud` = that origin, sent only to it, and with
 * `redirect: "error"`, so the header never follows a redirect.
 *
 * The downloaded bytes must have exactly `result.size` bytes (reading stops
 * past it) and sha256 equal to `result.hash`, the digest the enclave reported
 * to the Gateway when it completed the job. The bytes are still ciphertext;
 * decrypt them with {@link openJobResult}, which authenticates every frame
 * and checks the job, scope and version bindings.
 *
 * @param params - Result handle, chain, reader signer and storage origin.
 * @returns The sealed result bytes, verified against the handle.
 * @throws {JobRejectedError} When the handle URL, `storageUrl` or `ttlSeconds`
 *   is refused, or storage answers with a redirect or a status other than 200.
 * @throws {SignatureError} When `signMessage` fails (e.g. the user rejects
 *   the prompt); the original error is its `originalError` and `cause`.
 * @throws {JobResultUnauthorizedError} When storage refuses the credentials (401).
 * @throws {JobResultExpiredError} When storage has no result and the handle's
 *   `expiresAt` has passed.
 * @throws {JobResultNotFoundError} When storage answers 404: the result does
 *   not exist, or the signer is not its owner, grantee or a server of the
 *   owner (storage does not tell these apart).
 * @throws {JobResultIntegrityError} When the size or sha256 differs from the handle.
 * @throws {JobTransportError} When the request fails before a response arrives.
 *
 * @example
 * ```typescript
 * import {
 *   downloadJobResult,
 *   openJobResult,
 *   NodeECIESProvider,
 * } from "@opendatalabs/vana-sdk/node";
 * import { privateKeyToAccount } from "viem/accounts";
 *
 * const builder = privateKeyToAccount(builderPrivateKey);
 * // job: a completed JobStatus from the Gateway
 * const sealed = await downloadJobResult({
 *   result: job.result!,
 *   chainId: 1480,
 *   signMessage: (message) => builder.signMessage({ message }),
 * });
 * const result = await openJobResult(
 *   sealed,
 *   builderPrivateKey,
 *   new NodeECIESProvider(),
 *   { jobId: job.jobId, scope: job.scope },
 * );
 * ```
 *
 * @category Protocol
 */
export async function downloadJobResult(
  params: DownloadJobResultParams,
): Promise<Uint8Array> {
  const { result } = params;
  const target = resolveJobResultUrl(
    result.url,
    params.storageUrl,
    params.chainId,
  );
  const ttlSeconds = params.ttlSeconds ?? DEFAULT_READ_HEADER_TTL_SECONDS;
  if (
    !Number.isSafeInteger(ttlSeconds) ||
    ttlSeconds < MIN_READ_HEADER_TTL_SECONDS ||
    ttlSeconds > MAX_READ_HEADER_TTL_SECONDS
  ) {
    throw new JobRejectedError(
      `ttlSeconds must be an integer from ${MIN_READ_HEADER_TTL_SECONDS} to ${MAX_READ_HEADER_TTL_SECONDS}`,
    );
  }
  if (
    !Number.isSafeInteger(result.size) ||
    result.size < 0 ||
    !SHA256_HEX.test(result.hash)
  ) {
    throw new JobRejectedError(
      "Job result handle has no valid size or sha256 hash",
      undefined,
      null,
      { objectKey: result.objectKey },
    );
  }

  const fetchImpl = resolveFetch(params.fetch);
  const now = params.now ?? (() => new Date());
  const iat = Math.floor(now().getTime() / MILLISECONDS_PER_SECOND);
  let authorization: string;
  try {
    authorization = await buildWeb3SignedHeader({
      signMessage: params.signMessage,
      aud: target.origin,
      method: "GET",
      uri: target.path,
      iat,
      exp: iat + ttlSeconds,
    });
  } catch (error) {
    const signatureError = new SignatureError(
      `Signing the job result read failed: ${describe(error)}`,
      error instanceof Error ? error : undefined,
    );
    signatureError.cause = error;
    throw signatureError;
  }

  let response: Response;
  try {
    response = await fetchImpl(`${target.origin}${target.path}`, {
      method: "GET",
      headers: { Authorization: authorization },
      redirect: "error",
    });
  } catch (error) {
    throw new JobTransportError(
      `Job result fetch failed: ${describe(error)}`,
      error,
    );
  }

  // A fetch that ignored `redirect: "error"` (a custom implementation) must
  // still not hand back another location's bytes.
  if (
    response.redirected ||
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  ) {
    throw new JobRejectedError(
      "vana-storage answered the job result read with a redirect",
      response.status,
    );
  }
  if (response.status !== HTTP_OK) {
    throw await storageError(response, result, now());
  }

  // An identity-encoded Content-Length is the stored object's size; refuse a
  // well-formed mismatch before reading anything. A missing `headers` (a
  // custom or mocked fetch) or an unparsable value counts as no declared
  // length; the exact size check after reading still applies.
  //
  // Limitation: browsers expose Content-Length but not Content-Encoding (not
  // CORS-safelisted, not in storage's expose list), so if the edge ever
  // compressed a result, a browser would compare the compressed length and
  // report a false size mismatch. Storage serves results as
  // application/octet-stream with an explicit length and no encoding today.
  const declaredLength = response.headers?.get("content-length") ?? null;
  const encoding = response.headers?.get("content-encoding") ?? null;
  if (
    declaredLength !== null &&
    /^[0-9]+$/.test(declaredLength.trim()) &&
    (encoding === null || encoding.toLowerCase() === "identity") &&
    Number(declaredLength.trim()) !== result.size
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new JobResultIntegrityError(
      "Fetched job result size does not match its handle",
      {
        objectKey: result.objectKey,
        expectedSize: result.size,
        declaredSize: declaredLength,
      },
    );
  }

  const bytes = await readAtMost(response, result.size + 1);
  if (bytes.length !== result.size) {
    throw new JobResultIntegrityError(
      "Fetched job result size does not match its handle",
      {
        objectKey: result.objectKey,
        expectedSize: result.size,
        // Reading stops one byte past the handle's size.
        actualSize: bytes.length,
      },
    );
  }
  const actualHash = bytesToHex(sha256(bytes));
  if (actualHash !== result.hash.toLowerCase()) {
    throw new JobResultIntegrityError(
      "Fetched job result hash does not match its handle",
      {
        objectKey: result.objectKey,
        expectedHash: result.hash,
        actualHash,
      },
    );
  }
  return bytes;
}

/**
 * Validate a Gateway-supplied result URL against the configured storage
 * origin and the job-result path shape, before anything is signed.
 */
function resolveJobResultUrl(
  url: string,
  storageUrl: string | undefined,
  chainId: number,
): ResolvedJobResultUrl {
  const accepted =
    storageUrl === undefined
      ? VANA_STORAGE_ORIGINS
      : [storageOrigin(storageUrl)];
  const refuse = (reason: string): never => {
    throw new JobRejectedError(
      `Refusing to sign a read for job result URL: ${reason}`,
      undefined,
      null,
      {
        url,
        acceptedOrigins: [...accepted],
        storageUrl: storageUrl ?? null,
      },
    );
  };

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return refuse("not an absolute URL");
  }
  if (parsed.protocol !== "https:") refuse("not https");
  if (parsed.username !== "" || parsed.password !== "") {
    refuse("it carries credentials");
  }
  if (!accepted.includes(parsed.origin)) {
    refuse(
      storageUrl === undefined
        ? `origin ${parsed.origin} is not a Vana storage origin (${accepted.join(", ")}); pass storageUrl to accept another`
        : `origin ${parsed.origin} is not the configured storageUrl origin ${accepted[0] ?? ""}`,
    );
  }
  if (
    parsed.search !== "" ||
    parsed.hash !== "" ||
    url.includes("?") ||
    url.includes("#")
  ) {
    refuse("it has a query or fragment");
  }
  // Ids and addresses never need escaping; a `%` could only smuggle a
  // separator or dot segment past the checks below.
  if (parsed.pathname.includes("%") || url.includes("\\")) {
    refuse("it has encoded or backslash characters");
  }
  if (!parsed.pathname.startsWith(JOB_RESULTS_PATH)) {
    refuse("path is not under /v1/job-results/");
  }
  const segments = parsed.pathname.slice(JOB_RESULTS_PATH.length).split("/");
  const [chainSegment, ...rest] = segments;
  if (
    chainSegment === undefined ||
    !DECIMAL_SEGMENT.test(chainSegment) ||
    Number(chainSegment) !== chainId
  ) {
    refuse(`chain segment is not ${chainId}`);
  }
  const jobId = rest.length === 2 ? rest[1] : rest[0];
  if (
    rest.length < 1 ||
    rest.length > 2 ||
    (rest.length === 2 && !isAddress(rest[0] ?? "", { strict: false })) ||
    jobId === undefined ||
    !JOB_ID_SEGMENT.test(jobId)
  ) {
    refuse(
      "path is not /v1/job-results/{chainId}/{owner}/{jobId} or /v1/job-results/{chainId}/{jobId}",
    );
  }
  return { origin: parsed.origin, path: parsed.pathname };
}

/** The configured storage origin, refused unless it is a bare `https:` origin. */
function storageOrigin(storageUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(storageUrl);
  } catch {
    throw new JobRejectedError("storageUrl must be an absolute URL");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new JobRejectedError(
      "storageUrl must be an https origin without credentials, path, query, or fragment",
    );
  }
  return parsed.origin;
}

function resolveFetch(fetchFn?: typeof fetch): typeof fetch {
  if (fetchFn) return fetchFn;
  if (typeof globalThis.fetch !== "function") {
    throw new JobRejectedError("No fetch implementation available");
  }
  return globalThis.fetch.bind(globalThis);
}

/** Read the body, stopping (and cancelling) once more than `limit - 1` bytes arrived. */
async function readAtMost(
  response: Response,
  limit: number,
): Promise<Uint8Array> {
  try {
    // No web stream (a null body, or a polyfill whose body is not a
    // ReadableStream): read it whole. Content-Length was checked already.
    if (!response.body || typeof response.body.getReader !== "function") {
      const all = new Uint8Array(await response.arrayBuffer());
      return all.length > limit ? all.subarray(0, limit) : all;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    if (total >= limit) await reader.cancel().catch(() => undefined);
    const bytes = new Uint8Array(Math.min(total, limit));
    let offset = 0;
    for (const chunk of chunks) {
      const take = Math.min(chunk.length, bytes.length - offset);
      bytes.set(chunk.subarray(0, take), offset);
      offset += take;
      if (offset === bytes.length) break;
    }
    return bytes;
  } catch (error) {
    throw new JobTransportError(
      `Job result fetch failed: ${describe(error)}`,
      error,
    );
  }
}

/** Map a non-200 storage answer. Storage error bodies are `{ error: CODE, message }`. */
async function storageError(
  response: Response,
  result: ResultHandle,
  now: Date,
): Promise<Error> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // Not JSON (or empty, as for HEAD); the status is enough.
  }
  const record =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const storageCode =
    typeof record["error"] === "string" ? record["error"] : undefined;
  const storageMessage =
    typeof record["message"] === "string" ? record["message"] : undefined;
  const details: Record<string, unknown> = {
    objectKey: result.objectKey,
    status: response.status,
    ...(storageCode ? { storageCode } : {}),
    ...(storageMessage ? { storageMessage } : {}),
  };

  if (response.status === HTTP_UNAUTHORIZED) {
    return new JobResultUnauthorizedError(
      `vana-storage refused the job result read credentials${storageMessage ? `: ${storageMessage}` : ""}`,
      details,
    );
  }
  if (response.status === HTTP_NOT_FOUND) {
    const expiresAt = Date.parse(result.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt <= now.getTime()) {
      return new JobResultExpiredError(
        `Job result expired at ${result.expiresAt}`,
        { ...details, expiresAt: result.expiresAt },
      );
    }
    return new JobResultNotFoundError(
      "Job result not found, or the signer may not read it",
      details,
    );
  }
  return new JobRejectedError(
    `vana-storage rejected the job result read: ${response.status}${storageMessage ? ` ${storageMessage}` : ""}`,
    response.status,
    null,
    details,
  );
}

function describe(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

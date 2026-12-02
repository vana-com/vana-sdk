/**
 * PDPP consent through Vana Account: pushed authorization (RFC 9126) and the
 * single- and multi-source callback.
 *
 * @remarks
 * Vana Account is the owner-facing consent surface. An app pushes one request
 * per source to `POST {accountOrigin}/api/pdpp/par`, sends the owner's browser
 * to `{accountOrigin}/pdpp/authorize?client_id=…&request_uri=…`, and receives
 * the owner's decision at its `redirect_uri`:
 *
 * - denial: `?error=access_denied&state=…` (optional `error_description`);
 * - one source: `?code=…&state=…&iss=…&resource=…`;
 * - several sources: `?state=…&iss=…&resource=…&results=…`, where `results`
 *   is base64url JSON `[{ source_id, code } | { source_id, error }]`.
 *
 * `iss` is the owner's Personal Server AS issuer (RFC 9207) and `resource` its
 * RS identifier. Each code is redeemed there with the PKCE verifier of its own
 * source. The flow is app-agnostic: UU API wraps exactly these calls.
 *
 * An approval also carries `handoff`, an ES256 JWS Account signs over the
 * callback (`typ: pdpp-handoff+jwt`; claims `iss` Account, `aud` client_id,
 * `sub` request_uri, `state`, `pdpp_iss`, `pdpp_resource`, `iat`, `exp`), with
 * its keys at `{accountOrigin}/.well-known/pdpp-handoff-jwks.json`. Nothing
 * else in the redirect is authenticated, so {@link verifyAccountHandoff} runs
 * before the app contacts `iss` or `resource`.
 *
 * The app keeps `state` and `verifiersBySource` from
 * {@link startAccountAuthorization} server-side (or in the session) until the
 * callback; they are never put in a URL.
 *
 * @category PDPP
 */

import { PdppProtocolError, pdppHttpErrorFrom } from "./errors";
import {
  buildDataAccessDetail,
  createPkcePair,
  discoverPdppAuthorizationServer,
  exchangeAuthorizationCode,
  type PdppAuthorizationServerMetadata,
  type PdppTokenResult,
} from "./authorization";
import {
  PDPP_FETCH_REDIRECT,
  PDPP_REQUEST_TIMEOUT_MS,
  assertPdppEndpoint,
  timeoutSignal,
  type PdppEndpointPolicy,
} from "./endpoints";
import type { PdppHeldDataManager } from "./held-data";
import { discoverPdppResourceServer } from "./resource-client";
import { PDPP_DATA_ACCESS_TYPE, type PdppDataAccessDetail } from "./types";

type Fetch = typeof globalThis.fetch;

/** Most sources one Account authorization may carry. */
export const PDPP_ACCOUNT_MAX_SOURCES = 10;

/** The client display Account shows on the consent screen. */
export interface PdppAccountClientDisplay {
  name: string;
  uri?: string;
  logo_uri?: string;
}

/** One per-source entry of the PAR body. */
export interface PdppAccountParRequest {
  source_id: string;
  code_challenge: string;
  code_challenge_method: "S256";
  authorization_details: [PdppDataAccessDetail];
}

/** The PAR body sent to `POST {accountOrigin}/api/pdpp/par`. */
export interface PdppAccountParBody {
  client_id: string;
  redirect_uri: string;
  state: string;
  client_display?: PdppAccountClientDisplay;
  ui_locales?: string;
  requests: PdppAccountParRequest[];
}

export interface StartAccountAuthorizationInput {
  /** Vana Account origin, for example `https://account.vana.org`. */
  accountOrigin: string;
  /** The app's client identifier (a CIMD URL for a public app). */
  clientId: string;
  redirectUri: string;
  /** One data-access detail per source, 1 to {@link PDPP_ACCOUNT_MAX_SOURCES}, distinct `source.id`s. */
  details: PdppDataAccessDetail[];
  /** Opaque CSRF state; generated when omitted. */
  state?: string;
  clientDisplay?: PdppAccountClientDisplay;
  uiLocales?: string;
  fetch?: Fetch;
  /** Endpoint policy for `accountOrigin`; see {@link assertPdppEndpoint}. */
  policy?: PdppEndpointPolicy;
}

/** What the app keeps until the callback, and where it sends the owner. */
export interface PdppAccountAuthorization {
  /** `{accountOrigin}/pdpp/authorize?client_id=…&request_uri=…`. */
  authorizeUrl: string;
  requestUri: string;
  /** Seconds the `request_uri` stays valid. */
  expiresIn: number;
  state: string;
  /** PKCE verifier of each source, by `source.id`. Keep server-side. */
  verifiersBySource: Record<string, string>;
  clientId: string;
  redirectUri: string;
  /** The canonical Account origin the request went to; the handoff's `iss`. */
  accountOrigin: string;
}

function withSignal(ms: number): { signal?: AbortSignal } {
  const signal = timeoutSignal(ms);
  return signal ? { signal } : {};
}

function randomState(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function accountOriginOf(value: string, policy: PdppEndpointPolicy): string {
  const checked = new URL(
    assertPdppEndpoint(value, value, "accountOrigin", policy),
  );
  if (
    (checked.pathname !== "/" && checked.pathname !== "") ||
    checked.search !== "" ||
    checked.hash !== ""
  ) {
    throw new TypeError(
      "accountOrigin must be an origin, with no path or query",
    );
  }
  return checked.origin;
}

/**
 * Push one authorization request per source to Vana Account and return the
 * URL to send the owner to.
 *
 * Each detail is checked as {@link buildDataAccessDetail} checks it, and gets
 * its own S256 PKCE pair. The PAR call never follows a redirect.
 */
export async function startAccountAuthorization(
  input: StartAccountAuthorizationInput,
): Promise<PdppAccountAuthorization> {
  const policy = input.policy ?? {};
  const origin = accountOriginOf(input.accountOrigin, policy);
  if (typeof input.clientId !== "string" || input.clientId === "") {
    throw new TypeError("clientId is required");
  }
  try {
    new URL(input.redirectUri);
  } catch {
    throw new TypeError("redirectUri must be an absolute URL");
  }
  const details = input.details;
  if (
    !Array.isArray(details) ||
    details.length === 0 ||
    details.length > PDPP_ACCOUNT_MAX_SOURCES
  ) {
    throw new TypeError(
      `an Account authorization carries 1 to ${PDPP_ACCOUNT_MAX_SOURCES} data-access details`,
    );
  }
  const seen = new Set<string>();
  const checked = details.map((detail) => {
    if ((detail.type as string) !== PDPP_DATA_ACCESS_TYPE) {
      throw new TypeError(
        `every detail must have type ${PDPP_DATA_ACCESS_TYPE}`,
      );
    }
    const sourceId = detail.source?.id;
    if (typeof sourceId !== "string" || sourceId === "") {
      throw new TypeError("every detail names a source.id");
    }
    if (seen.has(sourceId)) {
      throw new TypeError(
        `source ${sourceId} appears twice; send one detail per source`,
      );
    }
    seen.add(sourceId);
    const { type, ...rest } = detail;
    void type;
    return buildDataAccessDetail(rest);
  });
  const state = input.state ?? randomState();
  if (typeof state !== "string" || state === "") {
    throw new TypeError("state must be a non-empty string");
  }

  const verifiersBySource: Record<string, string> = {};
  const requests: PdppAccountParRequest[] = [];
  for (const detail of checked) {
    const pkce = await createPkcePair();
    Object.defineProperty(verifiersBySource, detail.source.id, {
      value: pkce.codeVerifier,
      enumerable: true,
      writable: false,
    });
    requests.push({
      source_id: detail.source.id,
      code_challenge: pkce.codeChallenge,
      code_challenge_method: "S256",
      authorization_details: [detail],
    });
  }
  const body: PdppAccountParBody = {
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    state,
    ...(input.clientDisplay !== undefined && {
      client_display: input.clientDisplay,
    }),
    ...(input.uiLocales !== undefined && { ui_locales: input.uiLocales }),
    requests,
  };

  const doFetch = input.fetch ?? globalThis.fetch;
  const response = await doFetch(`${origin}/api/pdpp/par`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
    redirect: PDPP_FETCH_REDIRECT,
    ...withSignal(PDPP_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw await pdppHttpErrorFrom(response);
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new PdppProtocolError("PAR response is not JSON");
  }
  const par = (parsed ?? {}) as { request_uri?: unknown; expires_in?: unknown };
  if (typeof par.request_uri !== "string" || par.request_uri === "") {
    throw new PdppProtocolError("PAR response has no request_uri");
  }
  if (
    typeof par.expires_in !== "number" ||
    !Number.isFinite(par.expires_in) ||
    par.expires_in <= 0
  ) {
    throw new PdppProtocolError("PAR response has no positive expires_in");
  }
  const query = new URLSearchParams({
    client_id: input.clientId,
    request_uri: par.request_uri,
  });
  return {
    authorizeUrl: `${origin}/pdpp/authorize?${query.toString()}`,
    requestUri: par.request_uri,
    expiresIn: par.expires_in,
    state,
    verifiersBySource,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    accountOrigin: origin,
  };
}

/** An approved source. `sourceId` is absent in the single-source form. */
export interface PdppAccountApprovedCode {
  sourceId?: string;
  code: string;
}

/** A source the owner declined or that failed at Account. */
export interface PdppAccountDeniedSource {
  sourceId: string;
  error: string;
}

/** The owner denied the whole request. */
export interface PdppAccountCallbackDenied {
  kind: "denied";
  error: string;
  errorDescription?: string;
}

/** The owner approved at least the decision step; each source carries a code or an error. */
export interface PdppAccountCallbackAuthorized {
  kind: "authorized";
  /** The Personal Server AS issuer (RFC 9207 `iss`). */
  issuer: string;
  /** The Personal Server RS identifier. */
  resource: string;
  grants: Array<PdppAccountApprovedCode | PdppAccountDeniedSource>;
  /** Account's signed handoff assertion; see {@link verifyAccountHandoff}. */
  handoff?: string;
}

export type PdppAccountCallback =
  | PdppAccountCallbackDenied
  | PdppAccountCallbackAuthorized;

function base64UrlDecode(text: string): string {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) {
    throw new PdppProtocolError("results is not base64url");
  }
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function parseResults(
  encoded: string,
): Array<PdppAccountApprovedCode | PdppAccountDeniedSource> {
  let value: unknown;
  try {
    value = JSON.parse(base64UrlDecode(encoded));
  } catch (error) {
    if (error instanceof PdppProtocolError) throw error;
    throw new PdppProtocolError("results is not base64url JSON");
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new PdppProtocolError("results is not a non-empty array");
  }
  const seen = new Set<string>();
  return value.map((element: unknown, index) => {
    const e = (element ?? {}) as Record<string, unknown>;
    if (typeof e.source_id !== "string" || e.source_id === "") {
      throw new PdppProtocolError(`results[${index}] has no source_id`);
    }
    if (seen.has(e.source_id)) {
      throw new PdppProtocolError(`results names ${e.source_id} twice`);
    }
    seen.add(e.source_id);
    const hasCode = typeof e.code === "string" && e.code !== "";
    const hasError = typeof e.error === "string" && e.error !== "";
    if (hasCode === hasError) {
      throw new PdppProtocolError(
        `results[${index}] carries exactly one of code or error`,
      );
    }
    return hasCode
      ? { sourceId: e.source_id, code: e.code as string }
      : { sourceId: e.source_id, error: e.error as string };
  });
}

/**
 * Parse the Account callback at `redirect_uri`.
 *
 * Throws {@link PdppProtocolError} when `state` is missing or differs from
 * `expectedState` (nothing in the URL is trusted then), and when an approval
 * lacks `iss` or `resource`, carries both `code` and `results`, or neither.
 */
export function parseAccountCallback(
  callbackUrl: string | URL,
  expectedState: string,
): PdppAccountCallback {
  if (typeof expectedState !== "string" || expectedState === "") {
    throw new TypeError("expectedState is required");
  }
  const params = new URL(String(callbackUrl)).searchParams;
  const one = (name: string): string | undefined => {
    const values = params.getAll(name);
    if (values.length > 1) {
      throw new PdppProtocolError(`callback repeats ${name}`);
    }
    return values[0];
  };
  const state = one("state");
  if (state === undefined || state === "") {
    throw new PdppProtocolError("callback carries no state");
  }
  if (state !== expectedState) {
    throw new PdppProtocolError("callback state does not match");
  }
  const error = one("error");
  if (error !== undefined) {
    const description = one("error_description");
    return {
      kind: "denied",
      error: error === "" ? "access_denied" : error,
      ...(description !== undefined && { errorDescription: description }),
    };
  }
  const issuer = one("iss");
  const resource = one("resource");
  if (!issuer) throw new PdppProtocolError("callback carries no iss");
  if (!resource) throw new PdppProtocolError("callback carries no resource");
  const code = one("code");
  const results = one("results");
  const handoff = one("handoff");
  if (code !== undefined && results !== undefined) {
    throw new PdppProtocolError("callback carries both code and results");
  }
  const signed = handoff ? { handoff } : {};
  if (code) {
    return {
      kind: "authorized",
      issuer,
      resource,
      grants: [{ code }],
      ...signed,
    };
  }
  if (results) {
    return {
      kind: "authorized",
      issuer,
      resource,
      grants: parseResults(results),
      ...signed,
    };
  }
  throw new PdppProtocolError("callback carries neither code nor results");
}

/** The JWS `typ` of Account's handoff assertion. */
export const PDPP_HANDOFF_JWT_TYPE = "pdpp-handoff+jwt";

/** Where Account publishes the handoff signing keys, under its origin. */
export const PDPP_HANDOFF_JWKS_PATH = "/.well-known/pdpp-handoff-jwks.json";

/** Default leeway, in seconds, for the handoff's `iat` and `exp`. */
export const PDPP_HANDOFF_CLOCK_SKEW_SECONDS = 60;

/** The verified claims of Account's handoff assertion. */
export interface PdppAccountHandoffClaims {
  iss: string;
  aud: string;
  sub: string;
  state: string;
  pdpp_iss: string;
  pdpp_resource: string;
  iat: number;
  exp: number;
}

export interface VerifyAccountHandoffInput {
  /** The compact JWS from the callback's `handoff` parameter. */
  handoff: string;
  /** The Account origin the app sent the owner to; must equal the `iss` claim. */
  accountOrigin: string;
  /** Must equal the `aud` claim. */
  clientId: string;
  /** The PAR `request_uri`; must equal the `sub` claim. */
  requestUri: string;
  /** The state the app kept; must equal the `state` claim. */
  state: string;
  /** The callback's `iss`; must equal the `pdpp_iss` claim. */
  issuer: string;
  /** The callback's `resource`; must equal the `pdpp_resource` claim. */
  resource: string;
  /** Defaults to `{accountOrigin}/.well-known/pdpp-handoff-jwks.json`; must pass {@link assertPdppEndpoint} against `accountOrigin`. */
  jwksUrl?: string;
  fetch?: Fetch;
  /** Endpoint policy for `accountOrigin` and the JWKS URL. */
  policy?: PdppEndpointPolicy;
  /** Current time in milliseconds; defaults to `Date.now`. */
  now?: () => number;
  /** Leeway for `iat` and `exp`; defaults to {@link PDPP_HANDOFF_CLOCK_SKEW_SECONDS}. */
  clockSkewSeconds?: number;
}

function base64UrlBytes(text: string, what: string): Uint8Array<ArrayBuffer> {
  if (text === "" || !/^[A-Za-z0-9_-]+$/.test(text)) {
    throw new PdppProtocolError(`handoff ${what} is not base64url`);
  }
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  let binary: string;
  try {
    binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  } catch {
    throw new PdppProtocolError(`handoff ${what} is not base64url`);
  }
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function jsonObjectOf(
  bytes: Uint8Array,
  what: string,
): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new PdppProtocolError(`handoff ${what} is not JSON`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PdppProtocolError(`handoff ${what} is not a JSON object`);
  }
  return value as Record<string, unknown>;
}

async function handoffKey(
  url: string,
  kid: string,
  doFetch: Fetch,
): Promise<CryptoKey> {
  let response: Response;
  try {
    response = await doFetch(url, {
      headers: { Accept: "application/json" },
      redirect: PDPP_FETCH_REDIRECT,
      ...withSignal(PDPP_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new PdppProtocolError(
      `handoff JWKS could not be fetched: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!response.ok) {
    throw new PdppProtocolError(
      `handoff JWKS could not be fetched: HTTP ${response.status}`,
    );
  }
  let jwks: unknown;
  try {
    jwks = await response.json();
  } catch {
    throw new PdppProtocolError("handoff JWKS is not JSON");
  }
  const keys = (jwks as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) {
    throw new PdppProtocolError("handoff JWKS has no keys array");
  }
  const matching = keys.filter(
    (k: unknown) => (k as { kid?: unknown } | null)?.kid === kid,
  ) as Array<Record<string, unknown>>;
  if (matching.length !== 1) {
    throw new PdppProtocolError(
      matching.length === 0
        ? "no handoff signing key matches the kid"
        : "the handoff JWKS lists the kid twice",
    );
  }
  const jwk = matching[0]!;
  if (
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    typeof jwk.x !== "string" ||
    typeof jwk.y !== "string" ||
    (jwk.alg !== undefined && jwk.alg !== "ES256") ||
    (jwk.use !== undefined && jwk.use !== "sig")
  ) {
    throw new PdppProtocolError("the handoff signing key is not an ES256 key");
  }
  try {
    return await globalThis.crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, ext: true },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
  } catch {
    throw new PdppProtocolError("the handoff signing key does not import");
  }
}

/**
 * Verify Vana Account's signed handoff assertion against the callback it came
 * with and the app's own session.
 *
 * Checks the compact JWS header (`alg: ES256`, `typ: pdpp-handoff+jwt`, a
 * `kid`), the ES256 signature with the matching key from Account's JWKS
 * (fetched with `redirect: "error"` from a URL that passes
 * {@link assertPdppEndpoint}), then every claim: `iss` is the canonical
 * `accountOrigin`, `aud` the client, `sub` the request_uri, `state` the app's
 * state, `pdpp_iss` and `pdpp_resource` the callback's `iss` and `resource`,
 * and `iat`/`exp` within the clock skew. Throws {@link PdppProtocolError} on
 * any failure, so the callback's `iss` and `resource` are never contacted.
 */
export async function verifyAccountHandoff(
  input: VerifyAccountHandoffInput,
): Promise<PdppAccountHandoffClaims> {
  const policy = input.policy ?? {};
  const origin = accountOriginOf(input.accountOrigin, policy);
  for (const [name, value] of [
    ["clientId", input.clientId],
    ["requestUri", input.requestUri],
    ["state", input.state],
    ["issuer", input.issuer],
    ["resource", input.resource],
  ] as const) {
    if (typeof value !== "string" || value === "") {
      throw new TypeError(`${name} is required to verify the handoff`);
    }
  }
  if (typeof input.handoff !== "string" || input.handoff === "") {
    throw new PdppProtocolError("callback carries no handoff");
  }
  const parts = input.handoff.split(".");
  if (parts.length !== 3) {
    throw new PdppProtocolError("handoff is not a compact JWS");
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts as [
    string,
    string,
    string,
  ];
  const header = jsonObjectOf(
    base64UrlBytes(encodedHeader, "header"),
    "header",
  );
  if (header.alg !== "ES256") {
    throw new PdppProtocolError("handoff alg is not ES256");
  }
  if (header.typ !== PDPP_HANDOFF_JWT_TYPE) {
    throw new PdppProtocolError(`handoff typ is not ${PDPP_HANDOFF_JWT_TYPE}`);
  }
  if (typeof header.kid !== "string" || header.kid === "") {
    throw new PdppProtocolError("handoff header has no kid");
  }
  if (header.crit !== undefined) {
    throw new PdppProtocolError("handoff header carries crit");
  }
  const payloadBytes = base64UrlBytes(encodedPayload, "payload");
  const signature = base64UrlBytes(encodedSignature, "signature");
  if (signature.length !== 64) {
    throw new PdppProtocolError("handoff signature is not an ES256 signature");
  }

  const jwksUrl = assertPdppEndpoint(
    input.jwksUrl ?? `${origin}${PDPP_HANDOFF_JWKS_PATH}`,
    origin,
    "handoff JWKS URL",
    policy,
  );
  const key = await handoffKey(
    jwksUrl,
    header.kid,
    input.fetch ?? globalThis.fetch,
  );
  const valid = await globalThis.crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    signature,
    new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
  );
  if (!valid) {
    throw new PdppProtocolError("handoff signature does not verify");
  }

  const claims = jsonObjectOf(payloadBytes, "payload");
  const claim = (name: string, value: string) => {
    if (claims[name] !== value) {
      throw new PdppProtocolError(
        `handoff ${name} does not match the callback`,
      );
    }
  };
  claim("iss", origin);
  claim("aud", input.clientId);
  claim("sub", input.requestUri);
  claim("state", input.state);
  claim("pdpp_iss", input.issuer);
  claim("pdpp_resource", input.resource);
  const { iat, exp } = claims;
  if (
    typeof iat !== "number" ||
    typeof exp !== "number" ||
    !Number.isFinite(iat) ||
    !Number.isFinite(exp)
  ) {
    throw new PdppProtocolError("handoff has no numeric iat and exp");
  }
  const skew = input.clockSkewSeconds ?? PDPP_HANDOFF_CLOCK_SKEW_SECONDS;
  const nowSeconds = (input.now ?? Date.now)() / 1000;
  if (exp <= nowSeconds - skew) {
    throw new PdppProtocolError("handoff has expired");
  }
  if (iat > nowSeconds + skew) {
    throw new PdppProtocolError("handoff iat is in the future");
  }
  if (exp < iat) {
    throw new PdppProtocolError("handoff exp is before its iat");
  }
  return {
    iss: origin,
    aud: input.clientId,
    sub: input.requestUri,
    state: input.state,
    pdpp_iss: input.issuer,
    pdpp_resource: input.resource,
    iat,
    exp,
  };
}

export interface ExchangeAccountCallbackCodesInput {
  callback: PdppAccountCallbackAuthorized;
  /** From {@link startAccountAuthorization}. */
  verifiersBySource: Record<string, string>;
  clientId: string;
  redirectUri: string;
  /** Records each token result as the positive assessment it carries (Client item 20). */
  heldData: PdppHeldDataManager;
  fetch?: Fetch;
  /** Endpoint policy for the issuer and resource; see {@link assertPdppEndpoint}. */
  policy?: PdppEndpointPolicy;
  /** When the app already knows the owner's issuer, a different `iss` is refused (RFC 9207). */
  expectedIssuer?: string;
  /**
   * What {@link startAccountAuthorization} returned. Supplies `accountOrigin`,
   * `requestUri` and `expectedState` unless they are passed directly.
   */
  session?: Pick<
    PdppAccountAuthorization,
    "accountOrigin" | "requestUri" | "state"
  >;
  /**
   * The Account origin the owner was sent to. When set (directly or through
   * `session`), the callback's `handoff` is required and verified with
   * {@link verifyAccountHandoff} before `iss` or `resource` is contacted.
   */
  accountOrigin?: string;
  /** The PAR `request_uri`; required with `accountOrigin`. */
  requestUri?: string;
  /** The state the app kept; required with `accountOrigin`. */
  expectedState?: string;
  /**
   * Accept a callback with no `handoff` even though `accountOrigin` is set.
   * Only for legacy Account deployments and tests; defaults to false. A
   * `handoff` that is present is verified regardless.
   */
  allowUnsignedHandoff?: boolean;
  /** Overrides the handoff JWKS URL; see {@link VerifyAccountHandoffInput.jwksUrl}. */
  handoffJwksUrl?: string;
  /** Clock for the handoff `iat`/`exp` checks, in milliseconds. */
  now?: () => number;
}

export interface PdppAccountExchangeResult {
  issuer: string;
  resource: string;
  /** Absolute base for `PdppResourceClient` (`coreQueryBase`). */
  coreQueryBaseUrl: string;
  asMetadata: PdppAuthorizationServerMetadata;
  approved: Array<{ sourceId: string; tokenResult: PdppTokenResult }>;
  /**
   * Sources the owner declined, that failed at Account, or that the callback
   * did not mention (`error: "missing_result"`).
   */
  denied: Array<{ sourceId: string; error: string }>;
  /** Approved sources whose code exchange failed; the others still succeed. */
  failed: Array<{ sourceId: string; error: unknown }>;
  /** The verified handoff claims, when the callback was checked against Account. */
  handoff?: PdppAccountHandoffClaims;
}

/**
 * Discover the owner's AS and RS from the callback and redeem every approved
 * code with its source's PKCE verifier.
 *
 * With `accountOrigin` (or `session`), Account's signed `handoff` is verified
 * first: a callback whose `iss` or `resource` was changed after Account
 * signed it is refused before any request to either. Without it, the callback
 * is trusted as parsed (legacy behaviour).
 *
 * Discovery checks the AS metadata names `iss` (Client item 12) and that the
 * RS metadata names `resource` and lists `iss` in `authorization_servers`
 * (RFC 9728), so a callback cannot pair one server's codes with another's
 * token endpoint. Each token response is interpreted and recorded in
 * `heldData` by {@link exchangeAuthorizationCode}. To run lifecycle duties,
 * build a `PdppLifecycleAgent` from `asMetadata` and record each
 * `tokenResult` in its credential store.
 */
export async function exchangeAccountCallbackCodes(
  input: ExchangeAccountCallbackCodesInput,
): Promise<PdppAccountExchangeResult> {
  const { callback } = input;
  if (callback.kind !== "authorized") {
    throw new TypeError("only an authorized callback carries codes");
  }
  if (
    input.expectedIssuer !== undefined &&
    callback.issuer !== input.expectedIssuer
  ) {
    throw new PdppProtocolError("callback iss is not the expected issuer");
  }
  const requested = Object.keys(input.verifiersBySource);
  const verifierOf = (sourceId: string): string | undefined =>
    Object.prototype.hasOwnProperty.call(input.verifiersBySource, sourceId)
      ? input.verifiersBySource[sourceId]
      : undefined;

  // Resolve every approved code to a source before any request is made.
  const codes: Array<{ sourceId: string; code: string; verifier: string }> = [];
  const denied: PdppAccountExchangeResult["denied"] = [];
  const mentioned = new Set<string>();
  for (const entry of callback.grants) {
    if ("error" in entry) {
      if (verifierOf(entry.sourceId) === undefined) {
        throw new PdppProtocolError(
          `callback names ${entry.sourceId}, which was not requested`,
        );
      }
      mentioned.add(entry.sourceId);
      denied.push({ sourceId: entry.sourceId, error: entry.error });
      continue;
    }
    let sourceId = entry.sourceId;
    if (sourceId === undefined) {
      if (requested.length !== 1 || callback.grants.length !== 1) {
        throw new PdppProtocolError(
          "a single code without source_id answers only a single-source request",
        );
      }
      sourceId = requested[0]!;
    }
    const verifier = verifierOf(sourceId);
    if (verifier === undefined) {
      throw new PdppProtocolError(
        `callback names ${sourceId}, which was not requested`,
      );
    }
    mentioned.add(sourceId);
    codes.push({ sourceId, code: entry.code, verifier });
  }
  for (const sourceId of requested) {
    if (!mentioned.has(sourceId))
      denied.push({ sourceId, error: "missing_result" });
  }

  const policy = input.policy ?? {};
  const fetchOption = input.fetch ? { fetch: input.fetch } : {};

  // Account's signature over the callback, before iss or resource is contacted.
  const pick = (
    name: string,
    direct: string | undefined,
    fromSession: string | undefined,
  ): string | undefined => {
    if (
      direct !== undefined &&
      fromSession !== undefined &&
      direct !== fromSession
    ) {
      throw new TypeError(`${name} differs from session.${name}`);
    }
    return direct ?? fromSession;
  };
  const accountOrigin = pick(
    "accountOrigin",
    input.accountOrigin,
    input.session?.accountOrigin,
  );
  const requestUri = pick(
    "requestUri",
    input.requestUri,
    input.session?.requestUri,
  );
  const expectedState = pick(
    "expectedState",
    input.expectedState,
    input.session?.state,
  );
  let handoff: PdppAccountHandoffClaims | undefined;
  if (accountOrigin !== undefined) {
    if (requestUri === undefined || expectedState === undefined) {
      throw new TypeError(
        "requestUri and expectedState are required with accountOrigin",
      );
    }
    if (callback.handoff !== undefined || input.allowUnsignedHandoff !== true) {
      if (callback.handoff === undefined) {
        throw new PdppProtocolError("callback carries no handoff");
      }
      handoff = await verifyAccountHandoff({
        handoff: callback.handoff,
        accountOrigin,
        clientId: input.clientId,
        requestUri,
        state: expectedState,
        issuer: callback.issuer,
        resource: callback.resource,
        ...(input.handoffJwksUrl !== undefined && {
          jwksUrl: input.handoffJwksUrl,
        }),
        ...(input.now !== undefined && { now: input.now }),
        ...fetchOption,
        policy,
      });
    }
  }

  const asMetadata = await discoverPdppAuthorizationServer(callback.issuer, {
    ...fetchOption,
    policy,
  });
  const rs = await discoverPdppResourceServer(callback.resource, {
    ...fetchOption,
    policy,
  });
  if (!rs.authorization_servers?.includes(callback.issuer)) {
    throw new PdppProtocolError(
      "the resource server does not list the callback issuer in authorization_servers",
    );
  }

  const approved: PdppAccountExchangeResult["approved"] = [];
  const failed: PdppAccountExchangeResult["failed"] = [];
  for (const { sourceId, code, verifier } of codes) {
    try {
      const tokenResult = await exchangeAuthorizationCode({
        metadata: asMetadata,
        code,
        codeVerifier: verifier,
        clientId: input.clientId,
        redirectUri: input.redirectUri,
        heldData: input.heldData,
        ...fetchOption,
      });
      approved.push({ sourceId, tokenResult });
    } catch (error) {
      failed.push({ sourceId, error });
    }
  }
  return {
    issuer: callback.issuer,
    resource: callback.resource,
    coreQueryBaseUrl: rs.coreQueryBaseUrl,
    asMetadata,
    approved,
    denied,
    failed,
    ...(handoff !== undefined && { handoff }),
  };
}

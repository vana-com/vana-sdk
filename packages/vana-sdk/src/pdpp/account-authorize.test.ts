import { describe, it, expect } from "vitest";
import {
  PDPP_DATA_ACCESS_TYPE,
  PdppHeldDataManager,
  InMemoryPdppHeldDataStateStore,
  PdppHttpError,
  PdppProtocolError,
  buildDataAccessDetail,
  exchangeAccountCallbackCodes,
  grantRefOf,
  parseAccountCallback,
  startAccountAuthorization,
  type PdppAccountParBody,
  type PdppAccountCallbackAuthorized,
  type PdppDataAccessDetail,
  type PdppGrant,
} from "./index";

const ACCOUNT = "https://account.vana.example";
const CLIENT_ID = "https://app.example/client.json";
const REDIRECT = "https://app.example/callback";
const PS = "https://ps.example";
const ISSUER = `${PS}/pdpp/v1`;
const STRAVA = "https://registry.pdpp.dev/sources/strava";
const OURA = "https://registry.pdpp.dev/sources/oura";

const detail = (sourceId: string): PdppDataAccessDetail =>
  buildDataAccessDetail({
    source: { id: sourceId },
    purpose_code: "https://pdpp.dev/purpose/personalization",
    access_mode: "continuous",
    streams: [{ name: "activities", fields: ["*"] }],
  });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return Buffer.from(digest).toString("base64url");
}

const b64url = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** Captures the PAR call and answers it. */
function parServer(
  response: () => Response = () =>
    json(
      {
        request_uri: "urn:ietf:params:oauth:request_uri:abc+/=",
        expires_in: 600,
      },
      201,
    ),
) {
  const calls: Array<{
    url: string;
    init: RequestInit;
    body: PdppAccountParBody;
  }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    calls.push({
      url: String(input),
      init: init!,
      body: JSON.parse(String(init!.body)) as PdppAccountParBody,
    });
    return response();
  };
  return { fetch, calls };
}

describe("startAccountAuthorization", () => {
  it("pushes one request per source with its own S256 challenge and returns the authorize URL", async () => {
    const par = parServer();
    const started = await startAccountAuthorization({
      accountOrigin: ACCOUNT,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT,
      details: [detail(STRAVA), detail(OURA)],
      clientDisplay: { name: "Example App", uri: "https://app.example" },
      uiLocales: "en-US",
      fetch: par.fetch,
    });
    expect(par.calls).toHaveLength(1);
    const call = par.calls[0]!;
    expect(call.url).toBe(`${ACCOUNT}/api/pdpp/par`);
    expect(call.init.method).toBe("POST");
    expect(call.init.redirect).toBe("error");
    expect(new Headers(call.init.headers).get("content-type")).toBe(
      "application/json",
    );
    expect(call.body).toMatchObject({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      state: started.state,
      client_display: { name: "Example App", uri: "https://app.example" },
      ui_locales: "en-US",
    });
    expect(call.body.requests.map((r) => r.source_id)).toEqual([STRAVA, OURA]);
    for (const request of call.body.requests) {
      expect(request.code_challenge_method).toBe("S256");
      expect(request.authorization_details).toHaveLength(1);
      expect(request.authorization_details[0]!.type).toBe(
        PDPP_DATA_ACCESS_TYPE,
      );
      expect(request.authorization_details[0]!.source.id).toBe(
        request.source_id,
      );
      expect(request.code_challenge).toBe(
        await s256(started.verifiersBySource[request.source_id]!),
      );
    }
    expect(started.verifiersBySource[STRAVA]).not.toBe(
      started.verifiersBySource[OURA],
    );
    expect(started.state.length).toBeGreaterThanOrEqual(43);
    expect(started.requestUri).toBe("urn:ietf:params:oauth:request_uri:abc+/=");
    expect(started.expiresIn).toBe(600);
    const url = new URL(started.authorizeUrl);
    expect(url.origin + url.pathname).toBe(`${ACCOUNT}/pdpp/authorize`);
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(url.searchParams.get("request_uri")).toBe(started.requestUri);
    expect([...url.searchParams.keys()].sort()).toEqual([
      "client_id",
      "request_uri",
    ]);
    expect(started).toMatchObject({
      clientId: CLIENT_ID,
      redirectUri: REDIRECT,
    });
  });

  it("keeps a supplied state and omits absent optional members", async () => {
    const par = parServer();
    const started = await startAccountAuthorization({
      accountOrigin: `${ACCOUNT}/`,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT,
      details: [detail(STRAVA)],
      state: "csrf_1",
      fetch: par.fetch,
    });
    expect(started.state).toBe("csrf_1");
    expect(par.calls[0]!.body.state).toBe("csrf_1");
    expect(par.calls[0]!.body).not.toHaveProperty("client_display");
    expect(par.calls[0]!.body).not.toHaveProperty("ui_locales");
  });

  it("refuses 0 or more than 10 details, repeated sources, and details the client may not send", async () => {
    const base = {
      accountOrigin: ACCOUNT,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT,
      fetch: parServer().fetch,
    };
    await expect(
      startAccountAuthorization({ ...base, details: [] }),
    ).rejects.toThrow(TypeError);
    const eleven = Array.from({ length: 11 }, (_, i) =>
      detail(`https://registry.pdpp.dev/sources/s${i}`),
    );
    await expect(
      startAccountAuthorization({ ...base, details: eleven }),
    ).rejects.toThrow(/1 to 10/);
    await expect(
      startAccountAuthorization({
        ...base,
        details: [detail(STRAVA), detail(STRAVA)],
      }),
    ).rejects.toThrow(/twice/);
    await expect(
      startAccountAuthorization({
        ...base,
        details: [{ ...detail(STRAVA), type: "x" as never }],
      }),
    ).rejects.toThrow(/type/);
    // buildDataAccessDetail's rules run again on every detail.
    await expect(
      startAccountAuthorization({
        ...base,
        details: [
          {
            ...detail(STRAVA),
            purpose_code: "https://app.example/purpose/custom",
          },
        ],
      }),
    ).rejects.toThrow(/purpose_description/);
    await expect(
      startAccountAuthorization({
        ...base,
        details: [{ ...detail(STRAVA), streams: [{ name: "activities" }] }],
      }),
    ).rejects.toThrow(/fields or view/);
  });

  it("refuses an Account origin with a path, plain http, or a local host without allowLocal", async () => {
    const base = {
      clientId: CLIENT_ID,
      redirectUri: REDIRECT,
      details: [detail(STRAVA)],
      fetch: parServer().fetch,
    };
    await expect(
      startAccountAuthorization({ ...base, accountOrigin: `${ACCOUNT}/api` }),
    ).rejects.toThrow(/origin/);
    await expect(
      startAccountAuthorization({
        ...base,
        accountOrigin: "http://account.vana.example",
      }),
    ).rejects.toThrow(PdppProtocolError);
    await expect(
      startAccountAuthorization({
        ...base,
        accountOrigin: "http://127.0.0.1:3000",
      }),
    ).rejects.toThrow(/allowLocal/);
    await expect(
      startAccountAuthorization({
        ...base,
        accountOrigin: "http://127.0.0.1:3000",
        policy: { allowLocal: true },
      }),
    ).resolves.toMatchObject({
      authorizeUrl: expect.stringMatching(
        /^http:\/\/127\.0\.0\.1:3000\/pdpp\/authorize\?/,
      ),
    });
    await expect(
      startAccountAuthorization({
        ...base,
        accountOrigin: ACCOUNT,
        redirectUri: "/callback",
      }),
    ).rejects.toThrow(/redirectUri/);
  });

  it("raises PdppHttpError on a PAR error and PdppProtocolError on an unusable PAR response", async () => {
    const base = {
      accountOrigin: ACCOUNT,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT,
      details: [detail(STRAVA)],
    };
    const rejected = startAccountAuthorization({
      ...base,
      fetch: parServer(() =>
        json(
          { error: "invalid_request", error_description: "bad redirect_uri" },
          400,
        ),
      ).fetch,
    });
    await expect(rejected).rejects.toBeInstanceOf(PdppHttpError);
    await expect(rejected).rejects.toMatchObject({
      status: 400,
      code: "invalid_request",
    });
    await expect(
      startAccountAuthorization({
        ...base,
        fetch: parServer(() => json({ expires_in: 60 }, 201)).fetch,
      }),
    ).rejects.toThrow(/request_uri/);
    await expect(
      startAccountAuthorization({
        ...base,
        fetch: parServer(() =>
          json({ request_uri: "urn:x", expires_in: 0 }, 201),
        ).fetch,
      }),
    ).rejects.toThrow(/expires_in/);
  });
});

describe("parseAccountCallback", () => {
  const cb = (query: string) => `${REDIRECT}?${query}`;
  const iss = encodeURIComponent(ISSUER);
  const res = encodeURIComponent(PS);

  it("refuses a missing or different state before reading anything else", () => {
    expect(() =>
      parseAccountCallback(cb(`code=c&iss=${iss}&resource=${res}`), "s1"),
    ).toThrow(/no state/);
    expect(() =>
      parseAccountCallback(
        cb(`code=c&state=s2&iss=${iss}&resource=${res}`),
        "s1",
      ),
    ).toThrow(PdppProtocolError);
    expect(() =>
      parseAccountCallback(cb(`error=access_denied&state=evil`), "s1"),
    ).toThrow(/does not match/);
    expect(() =>
      parseAccountCallback(
        cb(`state=s1&state=s1&code=c&iss=${iss}&resource=${res}`),
        "s1",
      ),
    ).toThrow(/repeats/);
    expect(() => parseAccountCallback(cb("state=s1"), "")).toThrow(TypeError);
  });

  it("reads a denial", () => {
    expect(
      parseAccountCallback(cb("error=access_denied&state=s1"), "s1"),
    ).toEqual({ kind: "denied", error: "access_denied" });
    expect(
      parseAccountCallback(
        cb("error=access_denied&error_description=Owner%20declined&state=s1"),
        "s1",
      ),
    ).toEqual({
      kind: "denied",
      error: "access_denied",
      errorDescription: "Owner declined",
    });
  });

  it("reads a single-source approval", () => {
    expect(
      parseAccountCallback(
        new URL(cb(`code=abc&state=s1&iss=${iss}&resource=${res}`)),
        "s1",
      ),
    ).toEqual({
      kind: "authorized",
      issuer: ISSUER,
      resource: PS,
      grants: [{ code: "abc" }],
    });
  });

  it("reads a multi-source approval from base64url results", () => {
    const results = b64url([
      { source_id: STRAVA, code: "c1" },
      { source_id: OURA, error: "access_denied" },
    ]);
    expect(
      parseAccountCallback(
        cb(`state=s1&iss=${iss}&resource=${res}&results=${results}`),
        "s1",
      ),
    ).toEqual({
      kind: "authorized",
      issuer: ISSUER,
      resource: PS,
      grants: [
        { sourceId: STRAVA, code: "c1" },
        { sourceId: OURA, error: "access_denied" },
      ],
    });
  });

  it("refuses an approval that cannot be interpreted", () => {
    const ok = b64url([{ source_id: STRAVA, code: "c1" }]);
    const bad = (query: string) => () =>
      parseAccountCallback(cb(`state=s1&${query}`), "s1");
    expect(bad(`code=c&resource=${res}`)).toThrow(/no iss/);
    expect(bad(`code=c&iss=${iss}`)).toThrow(/no resource/);
    expect(bad(`iss=${iss}&resource=${res}`)).toThrow(/neither/);
    expect(bad(`code=c&results=${ok}&iss=${iss}&resource=${res}`)).toThrow(
      /both/,
    );
    expect(bad(`results=***&iss=${iss}&resource=${res}`)).toThrow(/base64url/);
    expect(
      bad(
        `results=${Buffer.from("not json").toString("base64url")}&iss=${iss}&resource=${res}`,
      ),
    ).toThrow(/JSON/);
    expect(bad(`results=${b64url([])}&iss=${iss}&resource=${res}`)).toThrow(
      /non-empty/,
    );
    expect(
      bad(`results=${b64url([{ code: "c" }])}&iss=${iss}&resource=${res}`),
    ).toThrow(/source_id/);
    expect(
      bad(
        `results=${b64url([{ source_id: STRAVA, code: "c", error: "x" }])}&iss=${iss}&resource=${res}`,
      ),
    ).toThrow(/exactly one/);
    expect(
      bad(
        `results=${b64url([
          { source_id: STRAVA, code: "a" },
          { source_id: STRAVA, code: "b" },
        ])}&iss=${iss}&resource=${res}`,
      ),
    ).toThrow(/twice/);
  });
});

describe("exchangeAccountCallbackCodes", () => {
  const grantFor = (sourceId: string, grantId: string): PdppGrant => ({
    version: "0.1.0",
    grant_id: grantId,
    issued_at: "2026-12-01T00:00:00Z",
    subject: { id: "sub_pairwise" },
    client: { client_id: CLIENT_ID },
    source: { kind: "connector", id: sourceId },
    source_declaration: { version: "rev1" },
    purpose_code: "https://pdpp.dev/purpose/personalization",
    access_mode: "continuous",
    streams: [
      {
        name: "activities",
        instance_ids: ["inst_1"],
        fields: ["id"],
        required_fields: ["id"],
      },
    ],
  });

  /** A PS: AS + RS metadata and a token endpoint that maps code -> (verifier, grant). */
  function personalServer(opts: {
    codes: Record<string, { verifier: string; grant: PdppGrant } | "fail">;
    authorizationServers?: string[] | null;
  }) {
    const tokenCalls: URLSearchParams[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === `${PS}/.well-known/oauth-authorization-server/pdpp/v1`) {
        return json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          pdpp_grant_lifecycle_endpoint: `${ISSUER}/grant-lifecycle`,
          authorization_details_types_supported: [PDPP_DATA_ACCESS_TYPE],
        });
      }
      if (url === `${PS}/.well-known/oauth-protected-resource`) {
        return json({
          resource: PS,
          ...(opts.authorizationServers !== null && {
            authorization_servers: opts.authorizationServers ?? [ISSUER],
          }),
          pdpp_core_query_base: "/pdpp/v1",
        });
      }
      if (url === `${ISSUER}/token`) {
        expect(init?.redirect).toBe("error");
        const form = new URLSearchParams(String(init!.body));
        tokenCalls.push(form);
        const entry = opts.codes[form.get("code")!];
        if (entry === "fail") return json({ error: "server_error" }, 500);
        if (!entry || entry.verifier !== form.get("code_verifier"))
          return json({ error: "invalid_grant" }, 400);
        return json({
          access_token: `at_${entry.grant.grant_id}`,
          refresh_token: `rt_${entry.grant.grant_id}`,
          expires_in: 3600,
          authorization_details: [
            { type: PDPP_DATA_ACCESS_TYPE, grant: entry.grant },
          ],
        });
      }
      throw new Error(`unexpected request ${url}`);
    };
    return { fetch, tokenCalls };
  }

  const authorized = (
    grants: PdppAccountCallbackAuthorized["grants"],
  ): PdppAccountCallbackAuthorized => ({
    kind: "authorized",
    issuer: ISSUER,
    resource: PS,
    grants,
  });
  const hd = () =>
    new PdppHeldDataManager({ state: new InMemoryPdppHeldDataStateStore() });

  it("redeems a single-source code with that source's verifier and records the grant", async () => {
    const ps = personalServer({
      codes: { c1: { verifier: "v_strava", grant: grantFor(STRAVA, "grt_1") } },
    });
    const heldData = hd();
    const result = await exchangeAccountCallbackCodes({
      callback: authorized([{ code: "c1" }]),
      verifiersBySource: { [STRAVA]: "v_strava" },
      clientId: CLIENT_ID,
      redirectUri: REDIRECT,
      heldData,
      fetch: ps.fetch,
    });
    expect(ps.tokenCalls[0]!.get("grant_type")).toBe("authorization_code");
    expect(ps.tokenCalls[0]!.get("client_id")).toBe(CLIENT_ID);
    expect(ps.tokenCalls[0]!.get("redirect_uri")).toBe(REDIRECT);
    expect(result.issuer).toBe(ISSUER);
    expect(result.coreQueryBaseUrl).toBe(`${PS}/pdpp/v1`);
    expect(result.asMetadata.token_endpoint).toBe(`${ISSUER}/token`);
    expect(result.approved).toHaveLength(1);
    expect(result.approved[0]!.sourceId).toBe(STRAVA);
    const issued = result.approved[0]!.tokenResult.grants[0]!;
    expect(issued.issuer).toBe(ISSUER);
    expect(heldData.checkUse(grantRefOf(issued))).toEqual({ allowed: true });
    expect(result.denied).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  it("redeems each approved source with its own verifier and lists the denied and the unanswered", async () => {
    const ps = personalServer({
      codes: { c1: { verifier: "v_strava", grant: grantFor(STRAVA, "grt_1") } },
    });
    const garmin = "https://registry.pdpp.dev/sources/garmin";
    const result = await exchangeAccountCallbackCodes({
      callback: authorized([
        { sourceId: STRAVA, code: "c1" },
        { sourceId: OURA, error: "access_denied" },
      ]),
      verifiersBySource: {
        [STRAVA]: "v_strava",
        [OURA]: "v_oura",
        [garmin]: "v_garmin",
      },
      clientId: CLIENT_ID,
      redirectUri: REDIRECT,
      heldData: hd(),
      fetch: ps.fetch,
    });
    expect(ps.tokenCalls).toHaveLength(1);
    expect(ps.tokenCalls[0]!.get("code_verifier")).toBe("v_strava");
    expect(result.approved.map((a) => a.sourceId)).toEqual([STRAVA]);
    expect(result.denied).toEqual([
      { sourceId: OURA, error: "access_denied" },
      { sourceId: garmin, error: "missing_result" },
    ]);
  });

  it("keeps the other sources when one exchange fails", async () => {
    const ps = personalServer({
      codes: {
        c1: "fail",
        c2: { verifier: "v_oura", grant: grantFor(OURA, "grt_2") },
      },
    });
    const result = await exchangeAccountCallbackCodes({
      callback: authorized([
        { sourceId: STRAVA, code: "c1" },
        { sourceId: OURA, code: "c2" },
      ]),
      verifiersBySource: { [STRAVA]: "v_strava", [OURA]: "v_oura" },
      clientId: CLIENT_ID,
      redirectUri: REDIRECT,
      heldData: hd(),
      fetch: ps.fetch,
    });
    expect(result.approved.map((a) => a.sourceId)).toEqual([OURA]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.sourceId).toBe(STRAVA);
    expect(result.failed[0]!.error).toBeInstanceOf(PdppHttpError);
  });

  it("refuses codes it cannot pair with a requested source, before any request", async () => {
    const ps = personalServer({ codes: {} });
    const base = {
      clientId: CLIENT_ID,
      redirectUri: REDIRECT,
      heldData: hd(),
      fetch: ps.fetch,
    };
    await expect(
      exchangeAccountCallbackCodes({
        ...base,
        callback: authorized([{ code: "c1" }]),
        verifiersBySource: { [STRAVA]: "v1", [OURA]: "v2" },
      }),
    ).rejects.toThrow(/single-source/);
    await expect(
      exchangeAccountCallbackCodes({
        ...base,
        callback: authorized([
          { sourceId: "https://registry.pdpp.dev/sources/evil", code: "c1" },
        ]),
        verifiersBySource: { [STRAVA]: "v1" },
      }),
    ).rejects.toThrow(/not requested/);
    await expect(
      exchangeAccountCallbackCodes({
        ...base,
        callback: authorized([{ sourceId: "toString", code: "c1" }]),
        verifiersBySource: { [STRAVA]: "v1" },
      }),
    ).rejects.toThrow(/not requested/);
    expect(ps.tokenCalls).toHaveLength(0);
  });

  it("refuses an issuer the RS does not name, or one the app did not expect", async () => {
    const base = {
      callback: authorized([{ code: "c1" }]),
      verifiersBySource: { [STRAVA]: "v_strava" },
      clientId: CLIENT_ID,
      redirectUri: REDIRECT,
      heldData: hd(),
    };
    for (const authorizationServers of [
      ["https://other.example/pdpp/v1"],
      null,
    ]) {
      const ps = personalServer({
        codes: {
          c1: { verifier: "v_strava", grant: grantFor(STRAVA, "grt_1") },
        },
        authorizationServers,
      });
      await expect(
        exchangeAccountCallbackCodes({ ...base, fetch: ps.fetch }),
      ).rejects.toThrow(/authorization_servers/);
      expect(ps.tokenCalls).toHaveLength(0);
    }
    const ps = personalServer({ codes: {} });
    await expect(
      exchangeAccountCallbackCodes({
        ...base,
        fetch: ps.fetch,
        expectedIssuer: "https://mine.example/pdpp/v1",
      }),
    ).rejects.toThrow(/expected issuer/);
  });

  it("refuses a local issuer unless the policy allows it", async () => {
    const ps = personalServer({ codes: {} });
    await expect(
      exchangeAccountCallbackCodes({
        callback: {
          kind: "authorized",
          issuer: "http://127.0.0.1:8080/pdpp/v1",
          resource: "http://127.0.0.1:8080",
          grants: [{ code: "c1" }],
        },
        verifiersBySource: { [STRAVA]: "v_strava" },
        clientId: CLIENT_ID,
        redirectUri: REDIRECT,
        heldData: hd(),
        fetch: ps.fetch,
      }),
    ).rejects.toThrow(/allowLocal/);
  });
});

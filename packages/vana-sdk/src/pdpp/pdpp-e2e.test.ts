/**
 * PDPP client role against a real Vana Personal Server. Skipped unless
 * `PDPP_E2E_PS_URL` is set.
 *
 * Run (from packages/vana-sdk, against a PS built from the PDPP v0.1.0 branch):
 *
 *   PDPP_E2E_PS_URL=http://127.0.0.1:<port> \
 *   PDPP_E2E_OWNER_TOKEN=<PDPP owner token for the source and instance> \
 *   PDPP_E2E_OWNER_INSTANCE=<owner instance, e.g. spotify:0x…> \
 *   PDPP_E2E_CLIENT_ID=<a client in the PS config pdpp.clients> \
 *   PDPP_E2E_REDIRECT_URI=<one of that client's redirectUris> \
 *   ../../node_modules/.bin/vitest run src/pdpp/pdpp-e2e.test.ts
 *
 * Optional:
 * - PDPP_E2E_SOURCE_ID (default the Spotify connector).
 * - PDPP_E2E_STREAMS (comma-separated, default `top_artists`); the first
 *   stream must hold at least 3 records for the pagination step.
 * - PDPP_E2E_ISSUER (default `<PS>/pdpp/v1`; metadata is found by RFC 8414
 *   path insertion from it).
 * - PDPP_E2E_ALLOW_LOCAL (default true: http and loopback for a local PS).
 * - PDPP_E2E_INGEST_METHOD (default `spotify`) and PDPP_E2E_BINDING_GENERATION
 *   (default 1): the PS owner ingest route used to change data between syncs.
 *   Set PDPP_E2E_MUTATE=false to skip the tombstone step on a server whose data
 *   must not change.
 * - PDPP_E2E_OWNER_SUBJECT: the owner's raw subject (wallet address), to check
 *   that the client sees only pairwise identifiers.
 * - PDPP_E2E_REPORT: a file that receives one detail line per step.
 *
 * Steps (one `it` each, in order, sharing state):
 * 1. discovery (AS by RFC 8414 from the issuer, RS by RFC 9728);
 * 2. authorize and owner approval through the PS owner API;
 * 3. code exchange: `{ type, grant }` result, issuer retained, pairwise handles;
 * 4. list with pagination;
 * 5. changes_since twice, with a tombstone after an owner delete;
 * 6. a 410 `cursor_expired` restart from a legacy token;
 * 7. PDPP-Version pinned on every RS request and selected on every response;
 * 8. a lifecycle query that answers `permitted`;
 * 9. owner revoke with `delete`: the client receives `erase` and the
 *    held-data manager erases the copy and stops use.
 */

import { appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, it, expect } from "vitest";
import {
  InMemoryPdppHeldDataStateStore,
  InMemoryPdppLifecycleCredentials,
  InMemoryPdppSyncCopy,
  PDPP_DATA_ACCESS_TYPE,
  PdppHeldDataManager,
  PdppLifecycleAgent,
  PdppProtocolError,
  PdppResourceClient,
  buildAuthorizationRequest,
  buildDataAccessDetail,
  createPkcePair,
  discoverPdppAuthorizationServer,
  discoverPdppResourceServer,
  exchangeAccountCallbackCodes,
  grantRefOf,
  parseAccountCallback,
  startAccountAuthorization,
  type PdppAccountAuthorization,
  type PdppAccountCallbackAuthorized,
  type PdppAccountExchangeResult,
  type PdppAccountParBody,
  type PdppAuthorizationServerMetadata,
  type PdppGrant,
  type PdppGrantRef,
  type PdppIssuedGrant,
  type PdppTokenResult,
} from "./index";

const env = process.env;
const PS = env.PDPP_E2E_PS_URL?.replace(/\/$/, "");
/** Detail lines go to PDPP_E2E_REPORT when set (the test setup silences the console). */
const note = (line: string) => {
  if (env.PDPP_E2E_REPORT) appendFileSync(env.PDPP_E2E_REPORT, `${line}\n`);
};

interface Exchange {
  url: URL;
  method: string;
  requestVersion: string | null;
  status: number;
  responseVersion: string | null;
  body: unknown;
}

describe.skipIf(!PS)(
  "PDPP client e2e against a Personal Server (PDPP_E2E_PS_URL)",
  () => {
    const issuer = env.PDPP_E2E_ISSUER ?? `${PS}/pdpp/v1`;
    const sourceId =
      env.PDPP_E2E_SOURCE_ID ?? "https://registry.pdpp.dev/connectors/spotify";
    const streams = (env.PDPP_E2E_STREAMS ?? "top_artists")
      .split(",")
      .map((s) => s.trim());
    const clientId = env.PDPP_E2E_CLIENT_ID ?? "music_recommendations";
    const redirectUri =
      env.PDPP_E2E_REDIRECT_URI ?? "https://app.example.com/callback";
    const owner = env.PDPP_E2E_OWNER_TOKEN ?? "";
    const ownerInstance = env.PDPP_E2E_OWNER_INSTANCE ?? "";
    const policy = { allowLocal: env.PDPP_E2E_ALLOW_LOCAL !== "false" };
    const ownerHeaders = {
      authorization: `Bearer ${owner}`,
      "content-type": "application/json",
    };

    // Every RS exchange, as the wire carried it.
    const rsLog: Exchange[] = [];
    const recordingFetch: typeof globalThis.fetch = async (input, init) => {
      const response = await globalThis.fetch(input, init);
      let body: unknown;
      try {
        body = await response.clone().json();
      } catch {
        body = undefined;
      }
      rsLog.push({
        url: new URL(String(input)),
        method: init?.method ?? "GET",
        requestVersion: new Headers(init?.headers).get("PDPP-Version"),
        status: response.status,
        responseVersion: response.headers.get("PDPP-Version"),
        body,
      });
      return response;
    };

    let as: PdppAuthorizationServerMetadata;
    let coreQueryBaseUrl: string;
    let manager: PdppHeldDataManager;
    let agent: PdppLifecycleAgent;
    let copy: InMemoryPdppSyncCopy;
    let tokens: PdppTokenResult;
    let issued: PdppIssuedGrant;
    let ref: PdppGrantRef;
    let client: PdppResourceClient;
    let code: string;
    let codeVerifier: string;

    it("1. discovers the AS by RFC 8414 from its issuer and the RS by RFC 9728", async () => {
      as = await discoverPdppAuthorizationServer(issuer, { policy });
      expect(as.issuer).toBe(issuer);
      expect(as.pdpp_grant_lifecycle_endpoint).toBeTypeOf("string");
      const rs = await discoverPdppResourceServer(PS!, { policy });
      expect(rs.authorization_servers ?? [issuer]).toContain(issuer);
      coreQueryBaseUrl = rs.coreQueryBaseUrl;
      note(`[e2e] AS ${as.issuer}; RS core base ${coreQueryBaseUrl}`);
    });

    it("2. authorizes, with owner approval through the PS owner API", async () => {
      expect(owner, "PDPP_E2E_OWNER_TOKEN").not.toBe("");
      const pkce = await createPkcePair();
      codeVerifier = pkce.codeVerifier;
      const detail = buildDataAccessDetail({
        source: { id: sourceId },
        purpose_code: "https://pdpp.dev/purpose/personalization",
        access_mode: "continuous",
        streams: streams.map((name) => ({ name, fields: ["*"] })),
      });
      const request = buildAuthorizationRequest({
        clientId,
        redirectUri,
        codeChallenge: pkce.codeChallenge,
        details: [detail],
      });
      const authorized = await fetch(as.authorization_endpoint!, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          ...request.json,
          client_display: { name: "vana-sdk PDPP e2e" },
        }),
      });
      expect(authorized.status, await peek(authorized)).toBe(201);
      const { session_id: sessionId } = (await authorized.json()) as {
        session_id: string;
      };
      const reviewed = await fetch(
        `${as.authorization_endpoint}/${sessionId}/review`,
        { headers: ownerHeaders },
      );
      expect(reviewed.status, await peek(reviewed)).toBe(200);
      const { review } = (await reviewed.json()) as {
        review: { review_digest: string };
      };
      const approved = await fetch(
        `${as.authorization_endpoint}/${sessionId}/approve`,
        {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify({ review_digest: review.review_digest }),
        },
      );
      expect(approved.status, await peek(approved)).toBe(200);
      const { redirect_uri: back } = (await approved.json()) as {
        redirect_uri: string;
      };
      code = new URL(back).searchParams.get("code")!;
      expect(code).toBeTruthy();
    });

    it("3. exchanges the code: { type, grant } result, issuer retained, pairwise handles only", async () => {
      manager = await PdppHeldDataManager.open({
        state: new InMemoryPdppHeldDataStateStore(),
      });
      copy = new InMemoryPdppSyncCopy();
      await manager.addStore(copy);
      agent = PdppLifecycleAgent.fromMetadata(as, {
        manager,
        clientId,
        credentials: new InMemoryPdppLifecycleCredentials(),
        policy,
      });
      tokens = await agent.exchangeAuthorizationCode({
        metadata: as,
        code,
        codeVerifier,
        clientId,
        redirectUri,
      });
      expect(tokens.grants).toHaveLength(1);
      issued = tokens.grants[0]!;
      ref = grantRefOf(issued);
      expect(issued.issuer).toBe(issuer);
      expect(issued.grant.streams.map((s) => s.name).sort()).toEqual(
        [...streams].sort(),
      );
      for (const s of issued.grant.streams)
        expect(s.required_fields).toEqual(expect.any(Array));
      // Pairwise: the client never sees the owner's subject or instance identifiers.
      const raw = JSON.stringify(issued.grant);
      if (env.PDPP_E2E_OWNER_SUBJECT)
        expect(raw.toLowerCase()).not.toContain(
          env.PDPP_E2E_OWNER_SUBJECT.toLowerCase(),
        );
      if (ownerInstance) expect(raw).not.toContain(ownerInstance);
      expect(manager.checkUse(ref)).toEqual({ allowed: true });
      client = new PdppResourceClient({
        coreQueryBase: coreQueryBaseUrl,
        accessToken: tokens.accessToken,
        issuedGrant: issued,
        heldData: manager,
        policy,
        fetch: recordingFetch,
      });
      note(
        `[e2e] grant ${issued.grant.grant_id}; subject ${issued.grant.subject.id}; instance handles ${JSON.stringify(
          issued.grant.streams.map((s) => s.instance_ids),
        )}`,
      );
    });

    it("4. lists with pagination; records carry the grant's pairwise instance handle", async () => {
      const stream = streams[0]!;
      const handles = issued.grant.streams.find(
        (s) => s.name === stream,
      )!.instance_ids;
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await client.listRecords(stream, {
          limit: 2,
          ...(cursor !== undefined && { cursor }),
        });
        pages += 1;
        for (const r of page.data) {
          expect(handles).toContain(r.instance_id);
          if (ownerInstance) expect(r.instance_id).not.toBe(ownerInstance);
          seen.push(r.id);
        }
        cursor = page.has_more ? page.next_cursor : undefined;
      } while (cursor !== undefined && pages < 50);
      expect(pages).toBeGreaterThan(1);
      expect(new Set(seen).size).toBe(seen.length);
      note(`[e2e] ${stream}: ${seen.length} records over ${pages} pages`);
    });

    it("5. runs changes_since twice; an owner delete arrives as a tombstone", async () => {
      const counts: Record<string, number> = {};
      for (const stream of streams) {
        await client.sync(stream, copy, { limit: 2 });
        counts[stream] = copy.records({
          issuer,
          grantId: ref.grantId,
          stream,
        }).length;
      }
      const stream = streams[0]!;
      const context = { issuer, grantId: ref.grantId, stream };
      const before = copy
        .records(context)
        .map((r) => r.id)
        .sort();
      expect(before.length).toBeGreaterThan(1);
      if (env.PDPP_E2E_MUTATE === "false") return;
      const victim = before[0]!;
      const deleted = await fetch(
        `${coreQueryBaseUrl}/streams/${stream}/records/${encodeURIComponent(victim)}?instance_id=${encodeURIComponent(ownerInstance)}`,
        { method: "DELETE", headers: { authorization: `Bearer ${owner}` } },
      );
      expect(deleted.status, await peek(deleted)).toBe(204);
      const ingested = await fetch(
        `${coreQueryBaseUrl}/streams/${stream}/records/ingest?method=${env.PDPP_E2E_INGEST_METHOD ?? "spotify"}&binding_generation=${env.PDPP_E2E_BINDING_GENERATION ?? "1"}`,
        {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify([
            {
              instance: ownerInstance,
              key: "e2e_new",
              data: { id: "e2e_new", name: "New" },
              emitted_at: new Date().toISOString(),
            },
          ]),
        },
      );
      expect(ingested.status, await peek(ingested)).toBe(200);
      const mark = rsLog.length;
      const second = await client.sync(stream, copy, { limit: 2 });
      expect(second.restarted).toBe(false);
      const sessionPages = rsLog.slice(mark);
      expect(
        sessionPages.every(
          (e) => e.url.searchParams.get("changes_since") !== "beginning",
        ),
      ).toBe(true);
      const tombstones = sessionPages.flatMap((e) =>
        (
          (
            e.body as
              | { data?: Array<{ id: string; deleted?: boolean }> }
              | undefined
          )?.data ?? []
        ).filter((r) => r.deleted),
      );
      expect(tombstones.map((t) => t.id)).toContain(victim);
      const after = copy
        .records(context)
        .map((r) => r.id)
        .sort();
      expect(after).not.toContain(victim);
      expect(after).toContain("e2e_new");
      note(
        `[e2e] first sync ${JSON.stringify(counts)}; second sync applied ${second.applied}, tombstones ${tombstones.length}; held ${after.length}`,
      );
    });

    it("6. restarts from beginning on 410 cursor_expired (legacy token)", async () => {
      const stream = streams[0]!;
      const context = { issuer, grantId: ref.grantId, stream };
      const held = copy.records(context).length;
      // A token from an older server format: this PS answers it with 410 cursor_expired.
      const s = copy.beginSession(context, { replace: false });
      s.commit("0");
      const mark = rsLog.length;
      const result = await client.sync(stream, copy, { limit: 2 });
      expect(result.restarted).toBe(true);
      const session = rsLog.slice(mark);
      expect(session[0]!.status).toBe(410);
      expect(
        (session[0]!.body as { error?: { code?: string } }).error?.code,
      ).toBe("cursor_expired");
      expect(session[1]!.url.searchParams.get("changes_since")).toBe(
        "beginning",
      );
      expect(copy.records(context).length).toBe(held);
      note(
        `[e2e] 410 restart: ${session.length} requests, copy ${held} records`,
      );
    });

    it("7. pins PDPP-Version on every RS request and sees it selected on every success", () => {
      expect(rsLog.length).toBeGreaterThan(5);
      expect(rsLog.every((e) => e.requestVersion === "0.1")).toBe(true);
      expect(
        rsLog
          .filter((e) => e.status < 300)
          .every((e) => e.responseVersion === "0.1"),
      ).toBe(true);
      note(`[e2e] ${rsLog.length} RS requests, all pinned to 0.1`);
    });

    it("8. a lifecycle query answers permitted", async () => {
      expect(await agent.query(ref)).toBe("answered");
      expect(manager.assessments(ref).at(-1)).toMatchObject({
        source: "lifecycle",
        held_data: "permitted",
      });
    });

    it("9. owner revoke with delete: the client receives erase and the held-data manager erases", async () => {
      const signal = manager.useSignal(ref);
      const revoked = await fetch(`${issuer}/revoke`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${owner}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_id: ref.grantId,
          disposition: "delete",
        }).toString(),
      });
      expect(revoked.status, await peek(revoked)).toBeLessThan(300);
      expect(await agent.query(ref)).toBe("answered");
      const record = manager.erasureRecord(ref);
      expect(record?.origin).toBe("lifecycle");
      expect(record?.asInstructionId).toBeTypeOf("string");
      expect(signal.aborted).toBe(true);
      expect(manager.checkUse(ref)).toEqual({
        allowed: false,
        reason: "erased",
      });
      expect(copy.holdsData(ref)).toBe(false);
      expect(record?.completedAt).toBeTypeOf("string");
      await expect(client.listRecords(streams[0]!)).rejects.toMatchObject({
        reason: "grant_erased",
      });
      note(
        `[e2e] erase: instruction ${record?.asInstructionId}; reports ${JSON.stringify(record?.reports)}; needs recovery ${JSON.stringify(
          agent.grantsNeedingRecovery(),
        )}`,
      );
    });
  },
);

/**
 * Account's handoff signer, as Vana Account runs it: an ES256 key whose public
 * half is served at `/.well-known/pdpp-handoff-jwks.json`, and a compact JWS
 * over the callback it redirects with.
 */
async function accountHandoffSigner(kid = "account-handoff-1") {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const { x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwks = {
    keys: [{ kty: "EC", crv: "P-256", x, y, kid, alg: "ES256", use: "sig" }],
  };
  const part = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  async function sign(claims: {
    iss: string;
    aud: string;
    sub: string;
    state: string;
    pdpp_iss: string;
    pdpp_resource: string;
  }): Promise<string> {
    const iat = Math.floor(Date.now() / 1000);
    const input = `${part({ alg: "ES256", typ: "pdpp-handoff+jwt", kid })}.${part({ ...claims, iat, exp: iat + 300 })}`;
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      pair.privateKey,
      new TextEncoder().encode(input),
    );
    return `${input}.${Buffer.from(signature).toString("base64url")}`;
  }
  return { jwks, sign };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** An in-process HTTP server on loopback; `hits` records every path requested. */
async function listen(
  handle: (
    req: IncomingMessage,
    url: URL,
  ) => Promise<{
    status: number;
    body?: unknown;
    headers?: Record<string, string>;
  }>,
): Promise<{ origin: string; hits: string[]; close: () => Promise<void> }> {
  const hits: string[] = [];
  let origin = "";
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", origin);
    hits.push(`${req.method} ${url.pathname}`);
    handle(req, url).then(
      ({ status, body, headers }) => {
        res.writeHead(status, {
          "content-type": "application/json",
          ...headers,
        });
        res.end(body === undefined ? undefined : JSON.stringify(body));
      },
      (error: unknown) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(error) }));
      },
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

/**
 * The handoff over real HTTP, with no Personal Server needed (always runs).
 * Account (PAR, authorize, JWKS), the owner's Personal Server (AS and RS
 * metadata, token) and an attacker's server each listen on loopback. The
 * attacker rewrites `iss` or `resource` in the callback; the SDK refuses it
 * after fetching only Account's JWKS, before any request to either server.
 */
describe("Account handoff assertion over HTTP", () => {
  const clientId = "https://app.example/client.json";
  const redirectUri = "https://app.example/callback";
  const sourceId = "https://registry.pdpp.dev/sources/strava";
  const policy = { allowLocal: true };
  let signer: Awaited<ReturnType<typeof accountHandoffSigner>>;
  let account: Awaited<ReturnType<typeof listen>>;
  let ps: Awaited<ReturnType<typeof listen>>;
  let evil: Awaited<ReturnType<typeof listen>>;
  const pending = new Map<string, PdppAccountParBody>();
  /** Verifier the PS expects for the one code it issues, per request. */
  const issued = new Map<string, string>();

  const grantFor = (grantId: string): PdppGrant => ({
    version: "0.1.0",
    grant_id: grantId,
    issued_at: new Date().toISOString(),
    subject: { id: "sub_pairwise" },
    client: { client_id: clientId },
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

  /** A Personal Server's metadata and token endpoint, under `origin`. */
  const personalServer =
    (self: () => string, codes: Map<string, string>) =>
    async (req: IncomingMessage, url: URL) => {
      const issuer = `${self()}/pdpp/v1`;
      if (url.pathname === "/.well-known/oauth-authorization-server/pdpp/v1") {
        return {
          status: 200,
          body: {
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            authorization_details_types_supported: [PDPP_DATA_ACCESS_TYPE],
          },
        };
      }
      if (url.pathname === "/.well-known/oauth-protected-resource") {
        return {
          status: 200,
          body: {
            resource: self(),
            authorization_servers: [issuer],
            pdpp_core_query_base: "/pdpp/v1",
          },
        };
      }
      if (req.method === "POST" && url.pathname === "/pdpp/v1/token") {
        const form = new URLSearchParams(await readBody(req));
        const code = form.get("code") ?? "";
        if (codes.get(code) !== form.get("code_verifier"))
          return { status: 400, body: { error: "invalid_grant" } };
        codes.delete(code);
        return {
          status: 200,
          body: {
            access_token: `at_${code}`,
            expires_in: 3600,
            authorization_details: [
              { type: PDPP_DATA_ACCESS_TYPE, grant: grantFor(`grt_${code}`) },
            ],
          },
        };
      }
      return { status: 404, body: { error: "not_found" } };
    };

  beforeAll(async () => {
    signer = await accountHandoffSigner();
    ps = await listen(personalServer(() => ps.origin, issued));
    evil = await listen(personalServer(() => evil.origin, new Map()));
    account = await listen(async (req, url) => {
      if (url.pathname === "/.well-known/pdpp-handoff-jwks.json") {
        return { status: 200, body: signer.jwks };
      }
      if (req.method === "POST" && url.pathname === "/api/pdpp/par") {
        const body = JSON.parse(await readBody(req)) as PdppAccountParBody;
        const requestUri = `urn:ietf:params:oauth:request_uri:${randomBytes(16).toString("base64url")}`;
        pending.set(requestUri, body);
        return {
          status: 201,
          body: { request_uri: requestUri, expires_in: 600 },
        };
      }
      if (url.pathname === "/pdpp/authorize") {
        const requestUri = url.searchParams.get("request_uri") ?? "";
        const body = pending.get(requestUri);
        pending.delete(requestUri);
        if (!body || url.searchParams.get("client_id") !== body.client_id)
          return { status: 400, body: { error: "invalid_request_uri" } };
        // The owner approves. Account learns the code from the PS (here the
        // PS is told the verifier the app will present).
        const code = `code_${randomBytes(8).toString("hex")}`;
        const back = new URL(body.redirect_uri);
        const issuer = `${ps.origin}/pdpp/v1`;
        back.searchParams.set("code", code);
        back.searchParams.set("state", body.state);
        back.searchParams.set("iss", issuer);
        back.searchParams.set("resource", ps.origin);
        back.searchParams.set(
          "handoff",
          await signer.sign({
            iss: account.origin,
            aud: body.client_id,
            sub: requestUri,
            state: body.state,
            pdpp_iss: issuer,
            pdpp_resource: ps.origin,
          }),
        );
        return {
          status: 302,
          headers: { location: back.toString() },
          body: undefined,
        };
      }
      return { status: 404, body: { error: "not_found" } };
    });
  });

  afterAll(async () => {
    await Promise.all([account?.close(), ps?.close(), evil?.close()]);
  });

  /** Start, let the owner approve, return the session and callback URL. */
  async function approve() {
    const started = await startAccountAuthorization({
      accountOrigin: account.origin,
      clientId,
      redirectUri,
      details: [
        buildDataAccessDetail({
          source: { id: sourceId },
          purpose_code: "https://pdpp.dev/purpose/personalization",
          access_mode: "continuous",
          streams: [{ name: "activities", fields: ["*"] }],
        }),
      ],
      policy,
    });
    const response = await fetch(started.authorizeUrl, { redirect: "manual" });
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location")!);
    issued.set(
      location.searchParams.get("code")!,
      started.verifiersBySource[sourceId]!,
    );
    return { started, location };
  }

  const heldData = () =>
    PdppHeldDataManager.open({ state: new InMemoryPdppHeldDataStateStore() });

  it("verifies Account's signed handoff, then discovers the PS and redeems the code", async () => {
    const { started, location } = await approve();
    const callback = parseAccountCallback(
      location,
      started.state,
    ) as PdppAccountCallbackAuthorized;
    expect(callback.handoff).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
    account.hits.length = 0;
    ps.hits.length = 0;
    const exchanged = await exchangeAccountCallbackCodes({
      callback,
      session: started,
      verifiersBySource: started.verifiersBySource,
      clientId,
      redirectUri,
      heldData: await heldData(),
      policy,
    });
    expect(account.hits).toEqual(["GET /.well-known/pdpp-handoff-jwks.json"]);
    expect(ps.hits).toEqual([
      "GET /.well-known/oauth-authorization-server/pdpp/v1",
      "GET /.well-known/oauth-protected-resource",
      "POST /pdpp/v1/token",
    ]);
    expect(exchanged.handoff).toMatchObject({
      iss: account.origin,
      aud: clientId,
      sub: started.requestUri,
      state: started.state,
      pdpp_iss: `${ps.origin}/pdpp/v1`,
      pdpp_resource: ps.origin,
    });
    expect(exchanged.approved.map((a) => a.sourceId)).toEqual([sourceId]);
    note(
      `[handoff-e2e] verified handoff kid ${signer.jwks.keys[0]!.kid}; grant ${exchanged.approved[0]!.tokenResult.grants[0]!.grant.grant_id}`,
    );
  });

  for (const [name, param, value] of [
    ["resource", "resource", () => evil.origin],
    ["iss", "iss", () => `${evil.origin}/pdpp/v1`],
    ["iss and resource", "both", () => evil.origin],
  ] as const) {
    it(`refuses a callback whose ${name} was rewritten, before any discovery or /token request`, async () => {
      const { started, location } = await approve();
      if (param === "both") {
        location.searchParams.set("iss", `${value()}/pdpp/v1`);
        location.searchParams.set("resource", value());
      } else {
        location.searchParams.set(param, value());
      }
      const callback = parseAccountCallback(
        location,
        started.state,
      ) as PdppAccountCallbackAuthorized;
      account.hits.length = 0;
      ps.hits.length = 0;
      evil.hits.length = 0;
      const rejected = exchangeAccountCallbackCodes({
        callback,
        session: started,
        verifiersBySource: started.verifiersBySource,
        clientId,
        redirectUri,
        heldData: await heldData(),
        policy,
      });
      await expect(rejected).rejects.toBeInstanceOf(PdppProtocolError);
      await expect(rejected).rejects.toThrow(
        /handoff pdpp_(iss|resource) does not match/,
      );
      expect(account.hits).toEqual(["GET /.well-known/pdpp-handoff-jwks.json"]);
      expect(evil.hits).toEqual([]);
      expect(ps.hits).toEqual([]);
      note(
        `[handoff-e2e] rewritten ${name} refused; PS and attacker saw 0 requests`,
      );
    });
  }

  it("refuses a callback with the handoff stripped or its payload altered", async () => {
    const stripped = await approve();
    stripped.location.searchParams.delete("handoff");
    const altered = await approve();
    const [h, , sig] = altered.location.searchParams.get("handoff")!.split(".");
    const claims = JSON.parse(
      Buffer.from(
        altered.location.searchParams.get("handoff")!.split(".")[1]!,
        "base64url",
      ).toString("utf8"),
    ) as Record<string, unknown>;
    claims.pdpp_resource = evil.origin;
    altered.location.searchParams.set(
      "handoff",
      `${h}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${sig}`,
    );
    altered.location.searchParams.set("resource", evil.origin);
    ps.hits.length = 0;
    evil.hits.length = 0;
    for (const [{ started, location }, message] of [
      [stripped, /no handoff/],
      [altered, /signature does not verify/],
    ] as const) {
      await expect(
        exchangeAccountCallbackCodes({
          callback: parseAccountCallback(
            location,
            started.state,
          ) as PdppAccountCallbackAuthorized,
          session: started,
          verifiersBySource: started.verifiersBySource,
          clientId,
          redirectUri,
          heldData: await heldData(),
          policy,
        }),
      ).rejects.toThrow(message);
    }
    expect(ps.hits).toEqual([]);
    expect(evil.hits).toEqual([]);
  });
});

async function peek(response: Response): Promise<string> {
  return response.ok
    ? ""
    : `HTTP ${response.status}: ${await response.clone().text()}`;
}

/**
 * Vana Account PAR + `/pdpp/authorize`, single and multi-source, through the
 * SDK helpers only (no UU API). Skipped unless `PDPP_E2E_PS_URL` is set; uses
 * the same env as the suite above.
 *
 * Account runs in-process over HTTP and keeps to the Account wire contract:
 * `POST /api/pdpp/par` (single-use `request_uri`), then
 * `GET /pdpp/authorize?client_id=…&request_uri=…` answers with a 302 to
 * `redirect_uri`, an approval carrying an ES256 `handoff` JWS whose key is at
 * `/.well-known/pdpp-handoff-jwks.json`. Every exchange verifies it. Owner approval of a source goes through the real Personal
 * Server's owner API (authorize, review, approve), the way Account does; a
 * declined source never reaches the PS. Everything after the redirect (code
 * exchange, records, lifecycle, revoke with delete, erasure) runs against the
 * real PS.
 *
 * Optional: PDPP_E2E_DECLINED_SOURCE_ID (default the Strava connector), the
 * source declined in the 2-source run. The approved source holds at least one
 * record: the run ingests three unless PDPP_E2E_MUTATE=false.
 */
describe.skipIf(!PS)(
  "Account PAR + authorize through the SDK helpers (PDPP_E2E_PS_URL)",
  () => {
    const issuer = env.PDPP_E2E_ISSUER ?? `${PS}/pdpp/v1`;
    const sourceId =
      env.PDPP_E2E_SOURCE_ID ?? "https://registry.pdpp.dev/connectors/spotify";
    const declinedSourceId =
      env.PDPP_E2E_DECLINED_SOURCE_ID ??
      "https://registry.pdpp.dev/connectors/strava";
    const stream = (env.PDPP_E2E_STREAMS ?? "top_artists")
      .split(",")[0]!
      .trim();
    const clientId = env.PDPP_E2E_CLIENT_ID ?? "music_recommendations";
    const redirectUri =
      env.PDPP_E2E_REDIRECT_URI ?? "https://app.example.com/callback";
    const owner = env.PDPP_E2E_OWNER_TOKEN ?? "";
    const ownerInstance = env.PDPP_E2E_OWNER_INSTANCE ?? "";
    const policy = { allowLocal: env.PDPP_E2E_ALLOW_LOCAL !== "false" };
    const ownerHeaders = {
      authorization: `Bearer ${owner}`,
      "content-type": "application/json",
    };

    /** In-process Vana Account: PAR store and the authorize redirect. */
    const account = {
      server: undefined as Server | undefined,
      origin: "",
      as: undefined as PdppAuthorizationServerMetadata | undefined,
      pars: [] as PdppAccountParBody[],
      pending: new Map<
        string,
        { body: PdppAccountParBody; expiresAt: number }
      >(),
      /** The owner's decision per source for the next authorize. */
      decisions: new Map<string, "approve" | "deny">(),
      /** Codes the PS issued, by source, for the last authorize. */
      issuedCodes: new Map<string, string>(),
      signer: undefined as
        | Awaited<ReturnType<typeof accountHandoffSigner>>
        | undefined,
    };

    async function readJson(req: IncomingMessage): Promise<unknown> {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }

    /** Account's approval of one source: the PS owner API, as Account drives it. */
    async function approveAtPersonalServer(
      body: PdppAccountParBody,
      request: PdppAccountParBody["requests"][number],
    ): Promise<string> {
      const as = account.as!;
      const authorized = await fetch(as.authorization_endpoint!, {
        method: "POST",
        headers: ownerHeaders,
        body: JSON.stringify({
          response_type: "code",
          client_id: body.client_id,
          redirect_uri: body.redirect_uri,
          code_challenge: request.code_challenge,
          code_challenge_method: request.code_challenge_method,
          authorization_details: request.authorization_details,
          ...(body.client_display && { client_display: body.client_display }),
        }),
      });
      if (authorized.status !== 201)
        throw new Error(`PS authorize: ${await peek(authorized)}`);
      const { session_id: sessionId } = (await authorized.json()) as {
        session_id: string;
      };
      const reviewed = await fetch(
        `${as.authorization_endpoint}/${sessionId}/review`,
        { headers: ownerHeaders },
      );
      if (reviewed.status !== 200)
        throw new Error(`PS review: ${await peek(reviewed)}`);
      const { review } = (await reviewed.json()) as {
        review: { review_digest: string };
      };
      const approved = await fetch(
        `${as.authorization_endpoint}/${sessionId}/approve`,
        {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify({ review_digest: review.review_digest }),
        },
      );
      if (approved.status !== 200)
        throw new Error(`PS approve: ${await peek(approved)}`);
      const { redirect_uri: back } = (await approved.json()) as {
        redirect_uri: string;
      };
      const code = new URL(back).searchParams.get("code");
      if (!code) throw new Error("PS approve returned no code");
      return code;
    }

    async function authorizeRedirect(url: URL): Promise<string> {
      const requestUri = url.searchParams.get("request_uri") ?? "";
      const entry = account.pending.get(requestUri);
      // RFC 9126: single use, bound to the client, short-lived.
      account.pending.delete(requestUri);
      if (
        !entry ||
        entry.expiresAt < Date.now() ||
        url.searchParams.get("client_id") !== entry.body.client_id
      ) {
        throw Object.assign(new Error("unknown or expired request_uri"), {
          status: 400,
        });
      }
      const { body } = entry;
      const back = new URL(body.redirect_uri);
      back.searchParams.set("state", body.state);
      const results: Array<
        | { source_id: string; code: string }
        | { source_id: string; error: string }
      > = [];
      account.issuedCodes.clear();
      for (const request of body.requests) {
        if (account.decisions.get(request.source_id) !== "approve") {
          results.push({
            source_id: request.source_id,
            error: "access_denied",
          });
          continue;
        }
        const code = await approveAtPersonalServer(body, request);
        account.issuedCodes.set(request.source_id, code);
        results.push({ source_id: request.source_id, code });
      }
      const approved = results.filter((r) => "code" in r);
      if (approved.length === 0) {
        back.searchParams.set("error", "access_denied");
        return back.toString();
      }
      back.searchParams.set("iss", issuer);
      back.searchParams.set("resource", PS!);
      if (body.requests.length === 1) {
        back.searchParams.set("code", (approved[0] as { code: string }).code);
      } else {
        back.searchParams.set(
          "results",
          Buffer.from(JSON.stringify(results)).toString("base64url"),
        );
      }
      back.searchParams.set(
        "handoff",
        await account.signer!.sign({
          iss: account.origin,
          aud: body.client_id,
          sub: requestUri,
          state: body.state,
          pdpp_iss: issuer,
          pdpp_resource: PS!,
        }),
      );
      return back.toString();
    }

    beforeAll(async () => {
      account.as = await discoverPdppAuthorizationServer(issuer, { policy });
      account.signer = await accountHandoffSigner();
      account.server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", account.origin);
        const send = (
          status: number,
          body: unknown,
          headers: Record<string, string> = {},
        ) => {
          res.writeHead(status, {
            "content-type": "application/json",
            ...headers,
          });
          res.end(body === undefined ? undefined : JSON.stringify(body));
        };
        void (async () => {
          try {
            if (req.method === "POST" && url.pathname === "/api/pdpp/par") {
              const body = (await readJson(req)) as PdppAccountParBody;
              const valid =
                typeof body.client_id === "string" &&
                typeof body.redirect_uri === "string" &&
                typeof body.state === "string" &&
                Array.isArray(body.requests) &&
                body.requests.length >= 1 &&
                body.requests.length <= 10 &&
                body.requests.every(
                  (r) =>
                    r.code_challenge_method === "S256" &&
                    typeof r.code_challenge === "string" &&
                    r.authorization_details?.length === 1 &&
                    r.authorization_details[0]!.source.id === r.source_id,
                );
              if (!valid) {
                send(400, { error: "invalid_request" });
                return;
              }
              account.pars.push(body);
              const requestUri = `urn:ietf:params:oauth:request_uri:${randomBytes(16).toString("base64url")}`;
              account.pending.set(requestUri, {
                body,
                expiresAt: Date.now() + 600_000,
              });
              send(201, { request_uri: requestUri, expires_in: 600 });
              return;
            }
            if (
              req.method === "GET" &&
              url.pathname === "/.well-known/pdpp-handoff-jwks.json"
            ) {
              send(200, account.signer!.jwks);
              return;
            }
            if (req.method === "GET" && url.pathname === "/pdpp/authorize") {
              send(302, undefined, { location: await authorizeRedirect(url) });
              return;
            }
            send(404, { error: "not_found" });
          } catch (error) {
            send((error as { status?: number }).status ?? 500, {
              error: "server_error",
              error_description: String(error),
            });
          }
        })();
      });
      await new Promise<void>((resolve) =>
        account.server!.listen(0, "127.0.0.1", resolve),
      );
      account.origin = `http://127.0.0.1:${(account.server.address() as AddressInfo).port}`;

      if (env.PDPP_E2E_MUTATE !== "false") {
        const rs = await discoverPdppResourceServer(PS!, { policy });
        const now = new Date().toISOString();
        const ingested = await fetch(
          `${rs.coreQueryBaseUrl}/streams/${stream}/records/ingest?method=${env.PDPP_E2E_INGEST_METHOD ?? "spotify"}&binding_generation=${env.PDPP_E2E_BINDING_GENERATION ?? "1"}`,
          {
            method: "POST",
            headers: ownerHeaders,
            body: JSON.stringify(
              ["acct_1", "acct_2", "acct_3"].map((key) => ({
                instance: ownerInstance,
                key,
                data: {
                  id: key,
                  name: `Account e2e ${key}`,
                  genres: [],
                  source_updated_at: now,
                },
                emitted_at: now,
              })),
            ),
          },
        );
        expect(ingested.status, await peek(ingested)).toBe(200);
      }
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => {
        if (account.server)
          account.server.close(() => {
            resolve();
          });
        else resolve();
      });
    });

    const detailFor = (id: string) =>
      buildDataAccessDetail({
        source: { id },
        purpose_code: "https://pdpp.dev/purpose/personalization",
        access_mode: "continuous",
        streams: [{ name: stream, fields: ["*"] }],
      });

    /** The owner's browser: open the authorize URL and land on the redirect. */
    async function ownerVisits(
      started: PdppAccountAuthorization,
    ): Promise<string> {
      const response = await fetch(started.authorizeUrl, {
        redirect: "manual",
      });
      expect(response.status, await peek(response)).toBe(302);
      const location = response.headers.get("location")!;
      expect(location.startsWith(redirectUri)).toBe(true);
      return location;
    }

    /** Read, then revoke with delete: the SDK's held-data manager erases the copy. */
    async function readThenRevokeWithDelete(
      exchanged: PdppAccountExchangeResult,
      manager: PdppHeldDataManager,
      label: string,
    ) {
      // The exchange already recorded the grant in `manager`; the agent needs the
      // tokens for lifecycle queries.
      const credentials = new InMemoryPdppLifecycleCredentials();
      const agent = PdppLifecycleAgent.fromMetadata(exchanged.asMetadata, {
        manager,
        clientId,
        credentials,
        policy,
      });
      const { tokenResult } = exchanged.approved[0]!;
      credentials.recordTokenResponse(tokenResult);
      const issued = tokenResult.grants[0]!;
      const ref = grantRefOf(issued);
      expect(issued.issuer).toBe(issuer);
      expect(issued.grant.streams.map((s) => s.name)).toContain(stream);
      expect(manager.checkUse(ref)).toEqual({ allowed: true });

      const versions: Array<{
        request: string | null;
        response: string | null;
        status: number;
      }> = [];
      const client = new PdppResourceClient({
        coreQueryBase: exchanged.coreQueryBaseUrl,
        accessToken: tokenResult.accessToken,
        issuedGrant: issued,
        heldData: manager,
        policy,
        fetch: async (input, init) => {
          const response = await globalThis.fetch(input, init);
          versions.push({
            request: new Headers(init?.headers).get("PDPP-Version"),
            response: response.headers.get("PDPP-Version"),
            status: response.status,
          });
          return response;
        },
      });
      const page = await client.listRecords(stream, { limit: 10 });
      expect(page.data.length).toBeGreaterThan(0);
      const handles = issued.grant.streams.find(
        (s) => s.name === stream,
      )!.instance_ids;
      for (const record of page.data)
        expect(handles).toContain(record.instance_id);
      const copy = new InMemoryPdppSyncCopy();
      await manager.addStore(copy);
      await client.sync(stream, copy, { limit: 10 });
      expect(copy.holdsData(ref)).toBe(true);
      expect(versions.length).toBeGreaterThan(1);
      expect(versions.every((v) => v.request === "0.1")).toBe(true);
      expect(
        versions
          .filter((v) => v.status < 300)
          .every((v) => v.response === "0.1"),
      ).toBe(true);

      const signal = manager.useSignal(ref);
      const revoked = await fetch(`${issuer}/revoke`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${owner}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_id: ref.grantId,
          disposition: "delete",
        }).toString(),
      });
      expect(revoked.status, await peek(revoked)).toBeLessThan(300);
      expect(await agent.query(ref)).toBe("answered");
      const record = manager.erasureRecord(ref);
      expect(record?.origin).toBe("lifecycle");
      expect(record?.asInstructionId).toBeTypeOf("string");
      expect(record?.completedAt).toBeTypeOf("string");
      expect(signal.aborted).toBe(true);
      expect(manager.checkUse(ref)).toEqual({
        allowed: false,
        reason: "erased",
      });
      expect(copy.holdsData(ref)).toBe(false);
      await expect(client.listRecords(stream)).rejects.toMatchObject({
        reason: "grant_erased",
      });
      note(
        `[account-e2e] ${label}: grant ${ref.grantId}; listed ${page.data.length}; ${versions.length} RS requests pinned to 0.1; erase ${record?.asInstructionId} completed ${record?.completedAt}`,
      );
    }

    it("A. single source: PAR, authorize, code callback, exchange, read, revoke with delete, erase", async () => {
      expect(owner, "PDPP_E2E_OWNER_TOKEN").not.toBe("");
      const started = await startAccountAuthorization({
        accountOrigin: account.origin,
        clientId,
        redirectUri,
        details: [detailFor(sourceId)],
        clientDisplay: { name: "vana-sdk Account e2e" },
        uiLocales: "en-US",
        policy,
      });
      const par = account.pars.at(-1)!;
      expect(par.state).toBe(started.state);
      expect(par.requests.map((r) => r.source_id)).toEqual([sourceId]);
      expect(Object.keys(started.verifiersBySource)).toEqual([sourceId]);

      account.decisions = new Map([[sourceId, "approve"]]);
      const location = await ownerVisits(started);
      // A request_uri is single use.
      expect(
        (await fetch(started.authorizeUrl, { redirect: "manual" })).status,
      ).toBe(400);
      const callback = parseAccountCallback(
        location,
        started.state,
      ) as PdppAccountCallbackAuthorized;
      expect(callback).toEqual({
        kind: "authorized",
        issuer,
        resource: PS,
        grants: [{ code: account.issuedCodes.get(sourceId) }],
        handoff: expect.stringMatching(/^[\w-]+\.[\w-]+\.[\w-]+$/),
      });
      expect(() => parseAccountCallback(location, "another_state")).toThrow(
        /does not match/,
      );

      const heldData = await PdppHeldDataManager.open({
        state: new InMemoryPdppHeldDataStateStore(),
      });
      const exchanged = await exchangeAccountCallbackCodes({
        callback,
        session: started,
        verifiersBySource: started.verifiersBySource,
        clientId,
        redirectUri,
        heldData,
        policy,
      });
      expect(exchanged.handoff).toMatchObject({
        iss: account.origin,
        sub: started.requestUri,
        pdpp_iss: issuer,
        pdpp_resource: PS,
      });
      expect(exchanged.approved.map((a) => a.sourceId)).toEqual([sourceId]);
      expect(exchanged.denied).toEqual([]);
      expect(exchanged.failed).toEqual([]);
      await readThenRevokeWithDelete(exchanged, heldData, "single source");
    });

    it("B. two sources, one approved and one declined: results callback, exchange, read, revoke with delete, erase", async () => {
      const started = await startAccountAuthorization({
        accountOrigin: account.origin,
        clientId,
        redirectUri,
        details: [detailFor(sourceId), detailFor(declinedSourceId)],
        clientDisplay: { name: "vana-sdk Account e2e" },
        policy,
      });
      const par = account.pars.at(-1)!;
      expect(par.requests.map((r) => r.source_id)).toEqual([
        sourceId,
        declinedSourceId,
      ]);
      expect(new Set(par.requests.map((r) => r.code_challenge)).size).toBe(2);

      account.decisions = new Map([
        [sourceId, "approve"],
        [declinedSourceId, "deny"],
      ]);
      const location = await ownerVisits(started);
      expect(new URL(location).searchParams.has("code")).toBe(false);
      const callback = parseAccountCallback(
        location,
        started.state,
      ) as PdppAccountCallbackAuthorized;
      expect(callback.kind).toBe("authorized");
      expect(callback.grants).toEqual([
        { sourceId, code: account.issuedCodes.get(sourceId) },
        { sourceId: declinedSourceId, error: "access_denied" },
      ]);

      const heldData = await PdppHeldDataManager.open({
        state: new InMemoryPdppHeldDataStateStore(),
      });
      const exchanged = await exchangeAccountCallbackCodes({
        callback,
        verifiersBySource: started.verifiersBySource,
        clientId,
        redirectUri,
        heldData,
        policy,
        expectedIssuer: issuer,
        session: started,
      });
      expect(exchanged.approved.map((a) => a.sourceId)).toEqual([sourceId]);
      expect(exchanged.denied).toEqual([
        { sourceId: declinedSourceId, error: "access_denied" },
      ]);
      expect(exchanged.failed).toEqual([]);
      // The exchange itself recorded the positive assessment (Client item 20).
      expect(
        heldData.checkUse(
          grantRefOf(exchanged.approved[0]!.tokenResult.grants[0]!),
        ),
      ).toEqual({ allowed: true });
      await readThenRevokeWithDelete(
        exchanged,
        heldData,
        "two sources (1 approved, 1 declined)",
      );
    });

    it("C. the owner declines everything: an access_denied callback", async () => {
      const started = await startAccountAuthorization({
        accountOrigin: account.origin,
        clientId,
        redirectUri,
        details: [detailFor(sourceId)],
        policy,
      });
      account.decisions = new Map([[sourceId, "deny"]]);
      const callback = parseAccountCallback(
        await ownerVisits(started),
        started.state,
      );
      expect(callback).toEqual({ kind: "denied", error: "access_denied" });
      note("[account-e2e] full denial: access_denied with state");
    });

    it("D. a callback whose resource was rewritten is refused before the PS is contacted", async () => {
      const started = await startAccountAuthorization({
        accountOrigin: account.origin,
        clientId,
        redirectUri,
        details: [detailFor(sourceId)],
        policy,
      });
      account.decisions = new Map([[sourceId, "approve"]]);
      const location = new URL(await ownerVisits(started));
      location.searchParams.set("resource", "http://127.0.0.1:9");
      const callback = parseAccountCallback(
        location,
        started.state,
      ) as PdppAccountCallbackAuthorized;
      const requested: string[] = [];
      await expect(
        exchangeAccountCallbackCodes({
          callback,
          session: started,
          verifiersBySource: started.verifiersBySource,
          clientId,
          redirectUri,
          heldData: await PdppHeldDataManager.open({
            state: new InMemoryPdppHeldDataStateStore(),
          }),
          policy,
          fetch: async (input, init) => {
            requested.push(String(input));
            return globalThis.fetch(input, init);
          },
        }),
      ).rejects.toThrow(/handoff pdpp_resource does not match/);
      expect(requested).toEqual([
        `${account.origin}/.well-known/pdpp-handoff-jwks.json`,
      ]);
      note("[account-e2e] rewritten resource refused; the PS saw no request");
    });
  },
);

/**
 * Direct Data Controller — the server-side facade for the two-tab Data
 * Portability flow.
 *
 * @remarks
 * One controller owns an app's private key, source, scopes, app identity, and
 * payment flow. It exposes the three methods the builder guide documents:
 *
 * - {@link DirectDataController.createAccessRequest} — start an approval request.
 * - {@link DirectDataController.getAccessRequestStatus} — poll while the Vana tab is open.
 * - {@link DirectDataController.readApprovedData} — read from the Personal Server,
 *   handling 402 Payment Required.
 *
 * Access requests are created through the Vana Account access-request API; the
 * Personal Server read uses Web3Signed auth; and payment uses the DPv2 escrow
 * surface (`protocol/escrow`) — when a read returns `402`, the controller signs
 * a `GenericPayment` with the app key, settles it through the escrow gateway,
 * and retries.
 *
 * @category Direct
 * @module direct/controller
 */

import { privateKeyToAccount } from "viem/accounts";
import { hexToBytes, type Hex } from "viem";
import type { Web3SignedSignFn } from "../auth/web3-signed-builder";
import { parseScope } from "../protocol/scopes";
import { parseScopeEntry } from "../protocol/scope-actions";
import {
  PDPP_SCOPE_NAMESPACE,
  grantRequestScopes,
  isPdppScopeKey,
  type PdppGrant,
} from "../protocol/pdpp-scopes";
import { createEscrowGatewayClient } from "../protocol/escrow";
import { createGatewayClient } from "../protocol/gateway";
import {
  mergeWithLiveGrant,
  unionGrantScopes,
  type GrantUnionGateway,
} from "./grant-union";
import { CONTRACTS } from "../generated/addresses";
import {
  createDefaultAccessRequestClient,
  validateAccessRequestQuestions,
  type FetchLike,
} from "./access-request-client";
import {
  getDirectDefaultNetwork,
  getDirectEndpoints,
  getDirectNetworkChainId,
} from "./endpoints";
import {
  AccessNotApprovedError,
  DirectConfigError,
  EscrowBalanceTooLowError,
  ScopeNotApprovedError,
} from "./errors";
import {
  requestTestCredit as requestTestCreditFromAccount,
  type TestCreditResult,
} from "./test-credit";
import {
  type EscrowPaymentConfig,
  type SignTypedDataFn,
} from "./escrow-payment";
import { signRequestReadAuthorization } from "./request-authorization";
import type { PaidReadRecovery } from "./paid-read";
import type { RequestAuthorization } from "../connect/protocol";
import {
  readPersonalServerData,
  type PersonalServerFetch,
  type PersonalServerTransportRetryOptions,
} from "./personal-server-read";
import type {
  AccessRequest,
  AccessRequestClient,
  AccessRequestGrantUnion,
  AccessRequestQuestion,
  AccessRequestStatus,
  AccessRequestStatusValue,
  ApprovedDataResult,
  AppIdentity,
  DirectAppConfig,
  DirectEnv,
  DirectNetwork,
  DirectPaymentResponseMetadata,
  DirectServiceEndpoints,
  ForegroundDelivery,
  MultiScopeDataResult,
} from "./types";

/** Configuration for {@link createDirectDataController}. */
export interface DirectDataControllerConfig {
  /** Target environment. Defaults to `"production"`. */
  env?: DirectEnv;
  /**
   * Target Vana network for chain-aware defaults. Defaults to the selected
   * environment's historical network (`mainnet` for production, `moksha` for
   * dev). Use `network: "moksha"` with the default production env for
   * production app/API URLs on testnet.
   */
  network?: DirectNetwork;
  /**
   * The app private key (`0x`-prefixed, 32 bytes). Server-side only — this key
   * is the app's on-chain identity and is never exposed to the browser.
   */
  appPrivateKey?: string;
  /**
   * @deprecated Use {@link DirectDataControllerConfig.appPrivateKey}. Accepted as
   * a backwards-compatible alias; if both are set, `appPrivateKey` wins.
   */
  builderPrivateKey?: string;
  /** App identity advertised during approval. */
  app: DirectAppConfig;
  /** Data source key (e.g. `"icloud_notes"`). */
  source: string;
  /**
   * PDPP grants to request: a registry `source_id` and the streams wanted
   * from it, e.g.
   * `[{ source_id: "https://registry.pdpp.dev/sources/chatgpt", streams: ["conversations", "messages"] }]`.
   *
   * Each stream is requested as the read scope `pdpp.<source>.<stream>` (see
   * `pdppScopeKey`), which is what the grant carries and what
   * `readApprovedData({ scope })` reads. Together with
   * {@link DirectDataControllerConfig.scopes} at least one entry is required;
   * when both are set the request is their union. An invalid `source_id` or
   * stream throws `InvalidPdppGrantError` at construction.
   */
  grants?: PdppGrant[];
  /**
   * Legacy grant scope entries to request. Optional when
   * {@link DirectDataControllerConfig.grants} names at least one stream;
   * otherwise at least one is required.
   *
   * Each entry is `[operation:]scope` (see `parseScopeEntry`): a bare entry
   * such as `"icloud_notes.notes"` requests read, and `"write:coach.weekly"`
   * requests write. The entries are carried through to the access request
   * verbatim and become the grant's `scopes`, so a request can mix both
   * (`["oura.sleep", "coach.weekly", "write:coach.weekly"]`).
   *
   * The scope part must be a concrete `{source}.{category}[.{subcategory}]`
   * scope: this flow reads approved scopes back one by one, so wildcard
   * patterns (`chatgpt.*`, `write:chatgpt.*`) are not accepted here for
   * either operation.
   */
  scopes?: string[];
  /**
   * Override the resolved service endpoints (partial). Useful for pointing at a
   * non-standard deployment.
   */
  endpoints?: Partial<DirectServiceEndpoints>;
  /**
   * Client for the Vana Account access-request API. Defaults to a client against
   * the resolved Vana Account endpoints; inject your own to point at a custom
   * deployment or to supply a test double.
   */
  accessRequestClient?: AccessRequestClient;
  /**
   * Escrow settlement config used when a Personal Server read returns `402`.
   *
   * @remarks
   * Wires the DPv2 escrow gateway (`protocol/escrow`). The controller supplies
   * the EIP-712 `signTypedData` from the app key automatically.
   *
   * When omitted (or partially omitted), the SDK derives defaults from the
   * per-network endpoints table and the contract registry:
   * - `client` defaults to a gateway client at `endpoints.escrowGatewayUrl`
   * - `escrowContract` defaults to `CONTRACTS.DataPortabilityEscrow.addresses[chainId]`
   * - `chainId` defaults to the controller's resolved chain id
   *
   * Provide this field only to override a specific default.
   */
  escrow?: Partial<DirectEscrowConfig>;
  /**
   * Gateway the controller reads the owner's live grant from when
   * `createAccessRequest` is given an `owner` (see
   * {@link DirectDataController.createAccessRequest}). Only public reads are
   * used: `listGrantsByUser` and `getBuilder`. Defaults to a gateway client at
   * `endpoints.escrowGatewayUrl`.
   */
  gateway?: GrantUnionGateway;
  /** `fetch` used by the default access-request client. Defaults to `globalThis.fetch`. */
  fetchFn?: FetchLike;
  /** `fetch` used for the Personal Server read. Defaults to `globalThis.fetch`. */
  personalServerFetch?: PersonalServerFetch;
  /**
   * Transport-retry knobs for the Personal Server read
   * ({@link PersonalServerTransportRetryOptions}). Defaults to 3 attempts with
   * exponential backoff. Retries fire only when fetch throws (the browser-PS
   * relay reconnect window), never on a received HTTP status, and never
   * re-sign a payment.
   */
  personalServerTransportRetry?: PersonalServerTransportRetryOptions;
  /**
   * Durable recovery for receipt-bound paid reads. The operation ID is
   * derived from the access request and scope so it survives handoff.
   */
  paidRead?: Omit<PaidReadRecovery, "operationId">;
  /**
   * Moksha test credit (testnet only).
   *
   * @remarks
   * With `autoTopUp: true` on `network: "moksha"`, a read refused because the
   * app's escrow is too low ({@link EscrowBalanceTooLowError}) asks Vana Account
   * for test credit, waits for it, and retries that read once. The refused
   * read charged nothing, so the retry cannot pay twice. Ignored on mainnet.
   */
  testCredit?: {
    autoTopUp?: boolean;
    /** Vana Account origin. Defaults to `https://account.vana.org`. */
    baseUrl?: string;
    pollIntervalMs?: number;
    timeoutMs?: number;
    /** `fetch` for the Vana Account calls. Defaults to `globalThis.fetch`. */
    fetchFn?: typeof fetch;
  };
}

/**
 * Controller-level escrow config — the {@link EscrowPaymentConfig} minus the
 * `signTypedData` and `chainId` the controller injects itself.
 */
export interface DirectEscrowConfig extends Omit<
  EscrowPaymentConfig,
  "signTypedData" | "chainId"
> {
  /**
   * Chain id for the EIP-712 domain. Defaults to the controller's environment
   * (1480 for mainnet, 14800 for moksha).
   */
  chainId?: number;
}

/**
 * Server-side controller for the direct Data Portability flow.
 *
 * @typeParam T - Shape of the data returned by {@link DirectDataController.readApprovedData}.
 */
export interface DirectDataController extends Partial<DirectConnectCapabilities> {
  /** The on-chain address of the app, derived from `appPrivateKey`. */
  readonly appAddress: string;

  /**
   * The app's on-chain address — the address to fund and inspect in the Builder
   * activity report. Equivalent to {@link DirectDataController.appAddress}.
   *
   * @returns The app's `0x`-prefixed address.
   */
  getAppAddress(): string;

  /**
   * The app's full identity: its configured id/name/homepage plus the derived
   * on-chain address. Useful for telling builders which app address to fund or
   * look up.
   *
   * @returns `{ id, name, homepageUrl, address }`.
   */
  getAppIdentity(): AppIdentity;

  /**
   * Create an access request the user can approve.
   *
   * @param input - The post-approval return URL and optional create retry key.
   * @returns The request id, HTTPS approval URL, and — for a pending deep Direct
   * request on mobile — an optional HTTPS `mobileContinuationUrl`.
   */
  createAccessRequest(input: {
    returnUrl: string;
    /** Optional foreground mobile delivery callback. */
    foregroundDelivery?: ForegroundDelivery;
    /**
     * Derivative questions to carry on the request (1 to 4). Each question
     * asks the user's Personal Server to compute its `derivedScope` from
     * `sourceScopes` the app never reads; the derived scope must also appear
     * in the controller's `scopes` as a bare read entry. Validated eagerly
     * against the configured scopes before the request is sent. See
     * {@link AccessRequestQuestion}.
     */
    questions?: AccessRequestQuestion[];
    /**
     * The data owner, when the app already knows who will approve (for
     * example from an earlier approval). With an owner, the controller reads
     * the owner's live grant for this app and includes its still-granted
     * scopes, so the new request extends the grant instead of replacing it.
     *
     * Without an owner nothing is read: the person is often anonymous until
     * they approve, and the Vana Web approval page signs the union of the
     * live grant and the request for whoever approves.
     */
    owner?: string;
    /**
     * Merge the owner's live grant into the request scopes. Defaults to
     * `true`; has no effect without `owner`. Pass `false` to send the
     * configured scopes verbatim.
     */
    mergeLiveGrant?: boolean;
    /**
     * Scope entries the app gives up from the owner's live grant. Removed
     * from the merged scopes here and sent on the request so the approval
     * page leaves them out of its own union. Matched verbatim
     * (`write:coach.weekly` and `coach.weekly` are separate entries).
     */
    removeScopes?: string[];
    /**
     * Stable retry key when the caller retries after an uncertain response.
     * Each create without one gets its own generated key.
     */
    idempotencyKey?: string;
  }): Promise<AccessRequest>;

  /**
   * Fetch the current status of an access request.
   *
   * @param requestId - The `dcr_*` id from `createAccessRequest`.
   * @returns `{ status, personalServerUrl?, grantId?, scope?, scopes? }`.
   */
  getAccessRequestStatus(requestId: string): Promise<AccessRequestStatus>;

  /**
   * Read the approved data from the user's Personal Server.
   *
   * @remarks
   * Resolves the request to its grant + Personal Server and performs a Web3Signed
   * read. Hides the `402 Payment Required` flow by default: if a read needs
   * payment, it signs the Personal Server's payment challenge, retries with
   * `X-PAYMENT`, and attaches shape-validated but unauthenticated
   * {@link DirectPaymentResponseMetadata} under `payment` when the Personal
   * Server returns it. After a successful read, the controller acknowledges
   * the DCR so Vana Web can close/redirect the approval tab.
   *
   * A request can approve several scopes. This reads **one** of them — `scope`
   * when given, otherwise the first approved scope. Use
   * {@link DirectDataController.readAllApprovedData} to read them all.
   *
   * Acknowledging moves the DCR to `completed`, which is terminal and no longer
   * read-ready. To read several scopes with your own loop, pass
   * `acknowledge: false` on every call but the last.
   *
   * @param input - The `dcr_*` request id, the optional `scope` to read, and an
   *   optional `acknowledge` flag (default `true`).
   * @returns `{ scope, data, payment? }`.
   * @throws {@link AccessNotApprovedError} if the request is not approved.
   * @throws {@link ScopeNotApprovedError} if `scope` is not an approved scope.
   * @throws {@link PaymentRequiredError} if payment is required but unsettled.
   */
  readApprovedData<T = unknown>(input: {
    requestId: string;
    scope?: string;
    acknowledge?: boolean;
  }): Promise<ApprovedDataResult<T>>;

  /**
   * Read every scope the user approved on a request.
   *
   * @remarks
   * Reads the scopes in approval order, then acknowledges the DCR **once**,
   * after the last read — acknowledging earlier would move the request to
   * `completed` and make the remaining scopes unreadable.
   *
   * Each scope is a separate Personal Server read that settles its own
   * `data_access` fee from escrow, so reading N scopes costs N times a
   * single-scope read. The one-off registration fee is charged per grant, not
   * per scope.
   *
   * A scope that fails does not abort the rest: successes land in `results` and
   * failures in `errors`, because the fees for earlier scopes are already spent.
   * If any scope fails the request is left unacknowledged, so the scopes that
   * failed stay retryable — read them with `readApprovedData({ scope })` and
   * acknowledge on the last one.
   *
   * @param input - The `dcr_*` request id to read.
   * @returns `{ results, errors }`, both keyed by scope.
   * @throws {@link AccessNotApprovedError} if the request is not approved.
   */
  readAllApprovedData<T = unknown>(input: {
    requestId: string;
  }): Promise<MultiScopeDataResult<T>>;
  /**
   * Ask Vana Account for Moksha test credit for this app's escrow and wait
   * until it is usable. Moksha only.
   *
   * @throws {@link DirectConfigError} on mainnet.
   * @throws TestCreditError if the request fails or does not finalize in time.
   */
  requestTestCredit(): Promise<TestCreditResult>;

  // Connect-sheet methods (authorizeRequestRead, getEndpoints, deriveSecret,
  // getEnv) come from DirectConnectCapabilities and are optional here, so a
  // hand-written controller keeps compiling. See isConnectCapableController.
}

/**
 * What the embedded connect sheet needs from a controller, on top of
 * {@link DirectDataController}.
 *
 * @remarks
 * `createDirectDataController` implements all of it. On the base interface
 * these methods are optional, so an existing hand-written
 * `DirectDataController` keeps compiling in this minor version;
 * `createVanaConnectHandler` checks for them with
 * {@link isConnectCapableController} and names any that are missing.
 */
export interface DirectConnectCapabilities {
  /**
   * Sign the short-lived read capability the embedded connect sheet needs to
   * show a request (`presentation: "sheet"`).
   *
   * @remarks
   * The same Direct SDK signature this controller sends when it polls the
   * request's status. It does not check whose request this is: call it only
   * for a request this browser created (`createVanaConnectHandler` binds them
   * with a signed cookie). Sign on each ask; Vana Account accepts it for
   * about five minutes.
   *
   * @param requestId - The `dcr_*` id from `createAccessRequest`.
   * @returns `{ appAddress, timestamp, signature }`.
   * @throws {@link DirectConfigError} when `requestId` is not a request id.
   */
  authorizeRequestRead(requestId: string): Promise<RequestAuthorization>;

  /**
   * The resolved service endpoints, including the Vana Account origin that
   * serves the connect sheet.
   *
   * @returns The endpoints this controller talks to.
   */
  getEndpoints(): DirectServiceEndpoints;

  /**
   * Derive a purpose-bound secret from the app key, without revealing it.
   *
   * @remarks
   * HKDF-SHA256 over the 32 key bytes, salt `"vana-sdk/derived-secret/v1"`,
   * `info` = `purpose`. Different purposes give independent secrets, so a
   * leaked derived secret never exposes the key or another purpose's secret.
   * `createVanaConnectHandler` keys its request-binding cookie with
   * `deriveSecret("vana-sdk/connect/request-binding/v1")`.
   *
   * @param purpose - A label naming what the secret is for.
   * @returns 32 secret bytes.
   */
  deriveSecret(purpose: string): Promise<ArrayBuffer>;

  /**
   * The resolved deployment environment.
   *
   * @returns `"production"` or `"dev"`.
   */
  getEnv(): DirectEnv;
}

/** A controller that can back the embedded connect sheet. */
export type ConnectCapableDirectDataController = DirectDataController &
  DirectConnectCapabilities;

/** The {@link DirectConnectCapabilities} method names, for checks and errors. */
export const DIRECT_CONNECT_CAPABILITIES = [
  "authorizeRequestRead",
  "getEndpoints",
  "deriveSecret",
  "getEnv",
] as const satisfies readonly (keyof DirectConnectCapabilities)[];

/**
 * The {@link DirectConnectCapabilities} methods a controller lacks.
 *
 * @param controller - Any {@link DirectDataController}.
 * @returns Missing method names; empty when it can back the sheet.
 */
export function missingConnectCapabilities(
  controller: DirectDataController,
): (keyof DirectConnectCapabilities)[] {
  return DIRECT_CONNECT_CAPABILITIES.filter(
    (name) => typeof controller[name] !== "function",
  );
}

/**
 * Whether a controller implements every {@link DirectConnectCapabilities}
 * method (any controller from `createDirectDataController` does).
 *
 * @param controller - Any {@link DirectDataController}.
 * @returns `true` when it can back `createVanaConnectHandler`.
 */
export function isConnectCapableController(
  controller: DirectDataController,
): controller is ConnectCapableDirectDataController {
  return missingConnectCapabilities(controller).length === 0;
}

function isHexPrivateKey(value: string): value is Hex {
  return /^0x[0-9a-fA-F]{64}$/.test(value);
}

// A DCR is read-ready only while the grant exists and the Personal Server is
// still serving it: `approved` (durable PS) or `ready_for_read` (browser PS).
// `completed` is terminal — the app already read and acknowledged, and the
// browser PS may be gone — so it is deliberately excluded here.
function isReadReadyStatus(status: AccessRequestStatusValue): boolean {
  return status === "approved" || status === "ready_for_read";
}

/**
 * Create a {@link DirectDataController}.
 *
 * @param config - Controller configuration (env, key, app identity, source, scopes).
 * @returns A ready-to-use controller.
 * @throws {@link DirectConfigError} when the key is missing or malformed, when
 * `scopes` and `grants` together request nothing, or when no escrow contract
 * can be resolved.
 * @throws InvalidPdppGrantError when a `grants` entry does not fit the PDPP
 * grant grammar.
 * @throws InvalidScopeEntryError when a `scopes` entry does not fit the
 * `[operation:]scope` grammar (an unknown operation prefix such as `delete:`).
 * @throws ZodError when the scope part of an entry is not a valid scope.
 */
export function createDirectDataController(
  config: DirectDataControllerConfig,
): ConnectCapableDirectDataController {
  // `appPrivateKey` is the documented field; `builderPrivateKey` is a
  // deprecated alias kept for backwards compatibility.
  const privateKey = config.appPrivateKey ?? config.builderPrivateKey;
  if (!privateKey || !isHexPrivateKey(privateKey)) {
    throw new DirectConfigError(
      "appPrivateKey must be a 0x-prefixed 32-byte hex string",
    );
  }
  // The scopes every request starts from: legacy entries verbatim, then the
  // keys derived from PDPP grants.
  const scopes = grantRequestScopes({
    grants: config.grants,
    scopes: config.scopes,
  });
  if (scopes.length === 0) {
    throw new DirectConfigError(
      "At least one scope or PDPP grant stream is required",
    );
  }
  // Validate scopes eagerly so misconfiguration fails at construction. Each
  // element is a grant scope entry (`[operation:]scope`), so the operation
  // prefix is stripped first and only the scope part is checked against the
  // scope grammar — `write:coach.weekly` is a valid write-grant request, and
  // an unknown operation (`delete:x`) throws rather than being taken as read.
  // The entries themselves are passed through to the access request verbatim,
  // prefix included.
  for (const entry of scopes) {
    const scope = parseScopeEntry(entry).scope;
    parseScope(scope);
    // `pdpp.` is reserved for keys derived from PDPP grants; a hand-written
    // `pdpp.chatgpt` would read as one without being one.
    if (
      scope.startsWith(`${PDPP_SCOPE_NAMESPACE}.`) &&
      !isPdppScopeKey(scope)
    ) {
      throw new DirectConfigError(
        `"${entry}" is in the reserved "${PDPP_SCOPE_NAMESPACE}." namespace but is not a PDPP scope key. Request PDPP data with grants: [{ source_id, streams }].`,
        { entry },
      );
    }
  }

  const env: DirectEnv = config.env ?? "production";
  const network: DirectNetwork = config.network ?? getDirectDefaultNetwork(env);
  const defaultEndpoints = getDirectEndpoints(env);
  const chainId = config.endpoints?.chainId ?? getDirectNetworkChainId(network);
  const endpoints: DirectServiceEndpoints = {
    ...defaultEndpoints,
    ...config.endpoints,
    chainId,
    accountOrigin:
      config.endpoints?.accountOrigin ?? defaultEndpoints.accountOrigin,
  };

  const account = privateKeyToAccount(privateKey as Hex);
  const signMessage: Web3SignedSignFn = (message: string) =>
    account.signMessage({ message });
  // viem's account.signTypedData satisfies the structural SignTypedDataFn used
  // by the escrow GenericPayment signer.
  const signTypedData = account.signTypedData as unknown as SignTypedDataFn;
  const accessRequestClient: AccessRequestClient =
    config.accessRequestClient ??
    createDefaultAccessRequestClient({
      baseUrl: endpoints.accessRequestBaseUrl,
      approvalBaseUrl: endpoints.approvalAppBaseUrl,
      env,
      fetchFn: config.fetchFn,
      appAddress: account.address,
      signMessage,
    });

  // Build the escrow payment config, defaulting from the per-network endpoints
  // table and the contract registry when `config.escrow` is omitted or partial.
  const escrowChainId = config.escrow?.chainId ?? chainId;
  const defaultEscrowContract =
    CONTRACTS.DataPortabilityEscrow.addresses[
      escrowChainId as keyof typeof CONTRACTS.DataPortabilityEscrow.addresses
    ] ?? undefined;
  if (!config.escrow?.escrowContract && !defaultEscrowContract) {
    throw new DirectConfigError(
      `No DataPortabilityEscrow address found in the registry for chainId ${escrowChainId}. ` +
        `Provide an explicit escrow.escrowContract in the controller config.`,
    );
  }
  const escrow: EscrowPaymentConfig = {
    client:
      config.escrow?.client ??
      createEscrowGatewayClient(endpoints.escrowGatewayUrl),
    escrowContract:
      config.escrow?.escrowContract ?? (defaultEscrowContract as `0x${string}`),
    chainId: escrowChainId,
    nonceSource: config.escrow?.nonceSource,
    signTypedData,
  };

  let gateway: GrantUnionGateway | undefined = config.gateway;

  // Read the owner's live grant and union it with the configured scopes. A
  // failed read never blocks the request: it goes out with the configured
  // scopes, and the approval page's own union still keeps the live grant.
  async function resolveGrantUnion(
    owner: string | undefined,
    options: { merge: boolean; removeScopes: string[] },
  ): Promise<AccessRequestGrantUnion> {
    // Without a merged live grant the request carries the configured scopes
    // verbatim (duplicates and order included), so bodies and their
    // signatures match SDKs that predate the grant union.
    const requestedOnly = {
      ...unionGrantScopes([], scopes, options.removeScopes),
      scopes: [...scopes],
    };
    if (!options.merge) {
      return { status: "disabled", ...requestedOnly };
    }
    if (!owner) {
      return { status: "owner_unknown", ...requestedOnly };
    }
    gateway ??= createGatewayClient(endpoints.escrowGatewayUrl);
    try {
      return await mergeWithLiveGrant({
        gateway,
        owner,
        appAddress: account.address,
        scopes,
        removeScopes: options.removeScopes,
      });
    } catch (error) {
      return {
        status: "unavailable",
        reason: error instanceof Error ? error.message : String(error),
        ...requestedOnly,
      };
    }
  }

  return {
    appAddress: account.address,

    getAppAddress(): string {
      return account.address;
    },

    getAppIdentity(): AppIdentity {
      return {
        id: config.app.id,
        name: config.app.name,
        homepageUrl: config.app.homepageUrl,
        address: account.address,
      };
    },

    async createAccessRequest(input): Promise<AccessRequest> {
      // Fail fast even with an injected client: a malformed question would be
      // rejected by the access-request service anyway, after a signed round
      // trip.
      if (input.questions !== undefined) {
        validateAccessRequestQuestions(input.questions, scopes);
      }
      const removeScopes = input.removeScopes ?? [];
      for (const entry of removeScopes) {
        parseScopeEntry(entry);
      }
      const grantUnion = await resolveGrantUnion(input.owner, {
        merge: input.mergeLiveGrant !== false,
        removeScopes,
      });
      const created = await accessRequestClient.createAccessRequest({
        appAddress: account.address,
        app: config.app,
        source: config.source,
        scopes: grantUnion.scopes,
        ...(removeScopes.length > 0 ? { removeScopes } : {}),
        returnUrl: input.returnUrl,
        network,
        ...(input.foregroundDelivery !== undefined
          ? { foregroundDelivery: input.foregroundDelivery }
          : {}),
        ...(input.questions !== undefined
          ? { questions: input.questions }
          : {}),
        ...(input.idempotencyKey !== undefined
          ? { idempotencyKey: input.idempotencyKey }
          : {}),
      });
      return { ...created, scopes: grantUnion.scopes, grantUnion };
    },

    async getAccessRequestStatus(
      requestId: string,
    ): Promise<AccessRequestStatus> {
      return accessRequestClient.getAccessRequestStatus(requestId);
    },

    async readApprovedData<T = unknown>(input: {
      requestId: string;
      scope?: string;
      acknowledge?: boolean;
    }): Promise<ApprovedDataResult<T>> {
      const status = await requireReadReady(input.requestId);
      const scope = resolveRequestedScope(status, input.scope);

      const result = await readScope<T>(input.requestId, status, scope);
      if (input.acknowledge !== false) {
        await acknowledgeQuietly(input.requestId);
      }
      return result;
    },

    requestTestCredit,

    async readAllApprovedData<T = unknown>(input: {
      requestId: string;
    }): Promise<MultiScopeDataResult<T>> {
      const status = await requireReadReady(input.requestId);
      const scopes = approvedScopes(status);

      const results: Record<string, ApprovedDataResult<T>> = {};
      const errors: Record<string, Error> = {};
      // Sequential, not parallel: each read settles its own escrow payment and
      // the default nonce source is process-local, so concurrent reads would
      // race on the payment nonce.
      for (const scope of scopes) {
        try {
          results[scope] = await readScope<T>(input.requestId, status, scope);
        } catch (error) {
          errors[scope] =
            error instanceof Error ? error : new Error(String(error));
        }
      }

      // Acknowledge only after the last read, and only if every scope read —
      // acking moves the DCR to `completed`, which is terminal and no longer
      // read-ready, so acking on a partial failure would make the scope that
      // failed impossible to retry.
      if (Object.keys(errors).length === 0) {
        await acknowledgeQuietly(input.requestId);
      }

      return { results, errors };
    },

    authorizeRequestRead(requestId: string): Promise<RequestAuthorization> {
      return signRequestReadAuthorization({
        requestId,
        appAddress: account.address,
        signMessage,
      });
    },

    getEndpoints(): DirectServiceEndpoints {
      return { ...endpoints };
    },

    getEnv(): DirectEnv {
      return env;
    },

    async deriveSecret(purpose: string): Promise<ArrayBuffer> {
      const ikm = await globalThis.crypto.subtle.importKey(
        "raw",
        new Uint8Array(hexToBytes(privateKey as Hex)),
        "HKDF",
        false,
        ["deriveBits"],
      );
      return globalThis.crypto.subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: new TextEncoder().encode("vana-sdk/derived-secret/v1"),
          info: new TextEncoder().encode(purpose),
        },
        ikm,
        256,
      );
    },
  };

  async function requireReadReady(
    requestId: string,
  ): Promise<AccessRequestStatus> {
    const status = await accessRequestClient.getAccessRequestStatus(requestId);
    // `scope` and `scopes` are both optional on the public status type, and a
    // client may return either one — require at least one approved scope rather
    // than the singular field specifically.
    if (
      !isReadReadyStatus(status.status) ||
      !status.personalServerUrl ||
      !status.grantId ||
      approvedScopes(status).length === 0
    ) {
      throw new AccessNotApprovedError(
        "Request is not approved or is missing grantId/scope/personalServerUrl",
        {
          requestId,
          status: status.status,
          hasPersonalServerUrl: Boolean(status.personalServerUrl),
          hasGrantId: Boolean(status.grantId),
          hasScope: approvedScopes(status).length > 0,
        },
      );
    }
    return status;
  }

  /** Approved scopes in approval order, falling back to the single `scope`. */
  function approvedScopes(status: AccessRequestStatus): string[] {
    if (status.scopes && status.scopes.length > 0) return status.scopes;
    return status.scope ? [status.scope] : [];
  }

  /**
   * Resolve which scope to read. Rejects an unapproved scope up front so it
   * never reaches the Personal Server and never settles a fee.
   */
  function resolveRequestedScope(
    status: AccessRequestStatus,
    requested?: string,
  ): string {
    const scopes = approvedScopes(status);
    if (requested === undefined) return scopes[0];
    if (!scopes.includes(requested)) {
      throw new ScopeNotApprovedError(
        `Scope "${requested}" is not approved on this request`,
        { requestedScope: requested, approvedScopes: scopes },
      );
    }
    return requested;
  }

  async function requestTestCredit(): Promise<TestCreditResult> {
    if (network !== "moksha") {
      throw new DirectConfigError("Test credit is only available on Moksha");
    }
    return requestTestCreditFromAccount({
      signMessage,
      baseUrl: config.testCredit?.baseUrl,
      pollIntervalMs: config.testCredit?.pollIntervalMs,
      timeoutMs: config.testCredit?.timeoutMs,
      fetchFn: config.testCredit?.fetchFn,
    });
  }

  async function readScope<T>(
    requestId: string,
    status: AccessRequestStatus,
    scope: string,
  ): Promise<ApprovedDataResult<T>> {
    try {
      return await readScopeOnce<T>(requestId, status, scope);
    } catch (error) {
      const autoTopUp =
        network === "moksha" && config.testCredit?.autoTopUp === true;
      if (!(autoTopUp && error instanceof EscrowBalanceTooLowError)) {
        throw error;
      }
      const credit = await requestTestCredit();
      if (credit.status === "refused") {
        throw error;
      }
      return readScopeOnce<T>(requestId, status, scope);
    }
  }

  async function readScopeOnce<T>(
    requestId: string,
    status: AccessRequestStatus,
    scope: string,
  ): Promise<ApprovedDataResult<T>> {
    const result = await readPersonalServerData({
      personalServerUrl: status.personalServerUrl as string,
      scope,
      grantId: status.grantId as string,
      payerAddress: account.address,
      signMessage,
      escrow,
      fetchFn: config.personalServerFetch,
      transportRetry: config.personalServerTransportRetry,
      paidRead: config.paidRead && {
        ...config.paidRead,
        operationId: JSON.stringify([requestId, scope]),
      },
    });
    return { scope, data: result.data as T, payment: result.payment };
  }

  async function acknowledgeQuietly(requestId: string): Promise<void> {
    try {
      await accessRequestClient.acknowledgeRead?.(requestId);
    } catch {
      // The read already succeeded; ack only drives Vana Web completion UX.
    }
  }
}

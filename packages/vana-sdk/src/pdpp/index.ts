/**
 * PDPP Core v0.1.0 client role.
 *
 * @remarks
 * Import as `@opendatalabs/vana-sdk/pdpp`. Request authorization with
 * {@link buildDataAccessDetail} and {@link discoverPdppAuthorizationServer},
 * exchange the code with {@link exchangeAuthorizationCode}, and read with
 * {@link PdppResourceClient}. Keep held-data duties with
 * {@link PdppHeldDataManager} and {@link PdppLifecycleAgent}, and route every
 * outbound release through {@link PdppDisclosureGate}. Vana's own scope read
 * API (`GET /v1/data/{scope}`) is separate and is not a PDPP client path.
 *
 * To get owner consent through Vana Account (one or several sources), use
 * {@link startAccountAuthorization}, {@link parseAccountCallback} and
 * {@link exchangeAccountCallbackCodes}; pass the started session so the
 * callback's signed handoff is checked with {@link verifyAccountHandoff}
 * before the owner's Personal Server is contacted.
 *
 * @category PDPP
 */
export * from "./types";
export * from "./errors";
export * from "./authorization";
export * from "./account-authorize";
export * from "./resource-client";
export * from "./sync-copy";
export * from "./held-data";
export * from "./lifecycle";
export * from "./egress";
export * from "./endpoints";

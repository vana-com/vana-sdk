/**
 * Common additional authenticated data of the symmetric wraps (spec 4.4).
 *
 * @category Cryptography
 */

import { assertDrkId, normalizeOwner } from "./internal";

/** Domain prefix of the common AAD. */
export const WRAP_AAD_DOMAIN = "vana-drk-wrap/v1";

/**
 * `UTF-8("vana-drk-wrap/v1|" + owner + "|" + drkId + "|" + kind + "|" + id)`.
 *
 * @remarks
 * Binds a wrap to the owner, the key and the holder so that a wrap copied
 * into another user's record fails to open. `owner` is lowercased; `drkId`
 * must already be the 32 lowercase hex characters of spec 4.2.
 *
 * @param owner - Owner wallet address, `0x` hex in any case.
 * @param drkId - Key identifier, 32 lowercase hex characters.
 * @param kind - Wrap kind (`factor:code`, `legacy-v1`, ...).
 * @param id - Wrap id (`code`, `legacy-v1`, a delegate id).
 * @returns The AAD bytes.
 */
export function commonAad(
  owner: string,
  drkId: string,
  kind: string,
  id: string,
): Uint8Array {
  const text = `${WRAP_AAD_DOMAIN}|${normalizeOwner(owner)}|${assertDrkId(drkId)}|${kind}|${id}`;
  return new TextEncoder().encode(text);
}

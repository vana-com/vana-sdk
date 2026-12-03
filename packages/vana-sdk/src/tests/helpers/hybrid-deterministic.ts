/**
 * Deterministic delegate-hybrid seal: FOR TEST VECTORS ONLY.
 *
 * @remarks
 * Never use this in production, and never import it from `src/` outside
 * tests. It lives under `src/tests/`, which the tsup builds exclude, so it
 * does not ship. The hybrid construction encrypts under AES-256-GCM with a
 * fixed all-zero nonce. That is safe only because every production seal
 * draws a fresh ephemeral secp256k1 key and a fresh ML-KEM encapsulation
 * seed. Passing the same pair twice reuses a GCM key and nonce.
 *
 * It rebuilds drk-spec item 19 from the public step functions so the fixture
 * vectors (items 19, 20, 22) can be reproduced byte for byte; production
 * `hybrid.ts` has no injectable randomness. Tests open its output with the
 * production `hybridOpen` / `unwrapHybrid`.
 */

import * as secp256k1 from "@noble/secp256k1";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import type { ECIESProvider } from "../../crypto/ecies/interface";
import { commonAad } from "../../crypto/drk/wraps/aad";
import { ctHash } from "../../crypto/drk/wraps/ct-hash";
import { delegatePlaintext } from "../../crypto/drk/wraps/delegate";
import { aesGcmSeal } from "../../crypto/drk/wraps/gcm";
import {
  HYBRID_KIND,
  hybridDelegateId,
  hybridKek,
  hybridSharedSecret,
  type HybridSealParams,
  type HybridSealResult,
  type HybridWrapResult,
  type WrapToHybridParams,
} from "../../crypto/drk/wraps/hybrid";
import { DELEGATE_HYBRID_ROLE, WrapError } from "../../crypto/drk/wraps/types";

/** The fixed randomness of one test-vector seal. Never zeroed here. */
interface FixedRandomness {
  /** Sender's ephemeral secp256k1 private key, 32 bytes. */
  ephemeralPrivateKey: Uint8Array;
  /** ML-KEM-768 encapsulation seed `m`, 32 bytes. */
  encapsulationSeed: Uint8Array;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** `hybridSeal` with caller-chosen randomness. Test vectors only. */
export async function hybridSealDeterministic(
  params: HybridSealParams & FixedRandomness,
): Promise<HybridSealResult> {
  const { pub, kemPub, ephemeralPrivateKey, encapsulationSeed } = params;
  if (encapsulationSeed.length !== 32) {
    throw new WrapError("encapsulationSeed must be 32 bytes", "INVALID_INPUT");
  }
  const id = hybridDelegateId(pub, kemPub);
  if (params.id !== undefined && params.id !== id) {
    throw new WrapError("id mismatch", "INVALID_INPUT");
  }
  const ephemeralPub = secp256k1.getPublicKey(ephemeralPrivateKey, false);
  const { cipherText: kemCt, sharedSecret: ss2 } = ml_kem768.encapsulate(
    kemPub,
    encapsulationSeed,
  );
  const ss1 = hybridSharedSecret(ephemeralPrivateKey, pub);
  const kek = hybridKek(ss1, ss2, ephemeralPub, kemCt, pub, kemPub);
  const box = await aesGcmSeal(
    kek,
    new Uint8Array(12),
    delegatePlaintext(params.owner, params.drkId, params.drk),
    commonAad(params.owner, params.drkId, HYBRID_KIND, id),
  );
  const ct = new Uint8Array([...ephemeralPub, ...kemCt, ...box]);
  return { id, ct, ctHash: ctHash(ct) };
}

/** `wrapToHybrid` with caller-chosen randomness. Test vectors only. */
export async function wrapToHybridDeterministic(
  provider: ECIESProvider | undefined,
  params: WrapToHybridParams & FixedRandomness,
): Promise<HybridWrapResult> {
  const pub65 =
    params.pub.length === 65
      ? params.pub
      : provider?.normalizeToUncompressed(params.pub);
  if (!pub65) {
    throw new WrapError("compressed pub needs a provider", "INVALID_INPUT");
  }
  const sealed = await hybridSealDeterministic({ ...params, pub: pub65 });
  return {
    wrap: {
      kind: HYBRID_KIND,
      id: sealed.id,
      role: DELEGATE_HYBRID_ROLE,
      label: params.label,
      pub: hex(pub65),
      kemPub: hex(params.kemPub),
      ctHash: sealed.ctHash,
    },
    ct: hex(sealed.ct),
  };
}

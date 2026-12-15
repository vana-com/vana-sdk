#!/usr/bin/env tsx
/**
 * Checks that the CommonJS entry `dist/index.node.cjs` loads and runs the
 * ML-KEM path without `require(esm)`.
 *
 * Node enables `require(esm)` by default only from 20.19 and 22.12, and
 * Jest's CommonJS runtime does not support it, so every ESM-only dependency
 * must be inlined into the CJS entry (scripts/bundle-entry-points.ts). The
 * child process runs with `--no-experimental-require-module` to behave like
 * Node 22.0 to 22.11 on any newer Node. Run after `npm run build`.
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const entry = resolve("dist/index.node.cjs");

const program = `
const sdk = require(${JSON.stringify(entry)});
(async () => {
  const drk = sdk.generateDrk();
  const owner = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
  const drkId = sdk.drkId(drk);
  const keys = sdk.generateReleaseKeys();
  const sealed = await sdk.hybridSeal({
    owner,
    drkId,
    drk,
    pub: Buffer.from(keys.ephemeralPub.slice(2), "hex"),
    kemPub: Buffer.from(keys.ephemeralKemPub.slice(2), "hex"),
  });
  const opened = await sdk.hybridOpen({
    privateKey: keys.ephemeralPrivateKey,
    kemSecretKey: keys.ephemeralKemSecretKey,
    ct: sealed.ct,
    expected: { owner, drkId },
    id: sealed.id,
  });
  if (sealed.ct.length !== sdk.HYBRID_CT_LENGTH) {
    throw new Error("hybrid ct has the wrong length");
  }
  if (Buffer.compare(Buffer.from(opened), Buffer.from(drk)) !== 0) {
    throw new Error("hybrid round trip returned another key");
  }
  console.log("cjs hybrid round trip ok");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;

const output = execFileSync(
  process.execPath,
  ["--no-experimental-require-module", "-e", program],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
);
process.stdout.write(output);
console.log(`✓ ${entry} loads and runs ML-KEM without require(esm)`);

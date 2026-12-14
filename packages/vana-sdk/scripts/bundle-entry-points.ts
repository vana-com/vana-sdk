import { build } from "esbuild";
import { createRequire } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import type { Plugin } from "esbuild";

const sourceRoot = resolve("src");

function sharedErrorsPlugin(extension: ".js" | ".cjs"): Plugin {
  return {
    name: "shared-errors",
    setup(build) {
      build.onResolve(
        { filter: /^(?:\.\.?\/)+(?:[^/]+\/)*errors$/ },
        (args) => {
          const sourcePath = resolve(dirname(args.importer), args.path);
          const outputSubpath = relative(sourceRoot, sourcePath)
            .split(sep)
            .join("/");
          if (outputSubpath.startsWith("../")) {
            throw new Error(`Error module is outside src: ${sourcePath}`);
          }
          return {
            path: `./${outputSubpath}${extension}`,
            external: true,
          };
        },
      );
    },
  };
}

/**
 * Dependencies published as ES modules only. A CommonJS `require` of them
 * needs `require(esm)`, which Node enables by default only from 20.19 and
 * 22.12 and which Jest's CommonJS runtime does not support, so the CJS entry
 * inlines them instead of requiring them.
 */
const ESM_ONLY_PACKAGES = ["@noble/post-quantum", "@noble/secp256k1"];

/**
 * Bundles {@link ESM_ONLY_PACKAGES} into a CommonJS output, together with
 * every `@noble/*` module they import (for `@noble/post-quantum`, its own
 * nested `@noble/hashes`, `@noble/curves` and `@noble/ciphers` 2.x, which
 * are ESM-only too and differ from the SDK's 1.x copies). Every other package
 * stays external through `packages: "external"`.
 */
function bundleEsmOnlyPlugin(): Plugin {
  return {
    name: "bundle-esm-only",
    setup(build) {
      build.onResolve({ filter: /^@noble\// }, (args) => {
        const listed = ESM_ONLY_PACKAGES.some(
          (name) => args.path === name || args.path.startsWith(`${name}/`),
        );
        // An importer under node_modules is a module already being inlined.
        const fromInlined = args.importer.includes(`${sep}node_modules${sep}`);
        if (!listed && !fromInlined) {
          return undefined;
        }
        return { path: createRequire(args.importer).resolve(args.path) };
      });
    },
  };
}

await build({
  entryPoints: ["src/index.node.ts"],
  outfile: "dist/index.node.js",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: true,
  packages: "external",
  plugins: [sharedErrorsPlugin(".js")],
});

await build({
  entryPoints: ["src/index.node.ts"],
  outfile: "dist/index.node.cjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  sourcemap: true,
  packages: "external",
  plugins: [sharedErrorsPlugin(".cjs"), bundleEsmOnlyPlugin()],
});

await build({
  entryPoints: ["src/index.browser.ts"],
  outfile: "dist/index.browser.js",
  bundle: true,
  platform: "browser",
  target: "es2022",
  format: "esm",
  sourcemap: true,
  packages: "external",
  external: ["crypto", "secp256k1"],
  plugins: [sharedErrorsPlugin(".js")],
  define: {
    "process.browser": "true",
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
});

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("built ESM module specifiers", () => {
  // Node's ESM loader does not guess extensions, so every relative import in
  // dist must name a file that exists (`./x.js`, `./dir/index.js`).
  it("every relative import in dist names an existing file", () => {
    const distDir = fileURLToPath(new URL("../dist/", import.meta.url));
    const specifier = /(?:\bfrom\s*|import\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g;
    const unresolved: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const file = join(dir, entry);
        if (statSync(file).isDirectory()) {
          walk(file);
        } else if (file.endsWith(".js")) {
          for (const match of readFileSync(file, "utf8").matchAll(specifier)) {
            const target = resolve(dirname(file), match[1]!);
            if (!existsSync(target) || !statSync(target).isFile()) {
              unresolved.push(`${relative(distDir, file)} -> ${match[1]}`);
            }
          }
        }
      }
    };
    walk(distDir);
    expect(unresolved).toEqual([]);
  });
});

describe("built error entry points", () => {
  it.each(["index.node.js", "index.browser.js"])(
    "%s resolves every auth error with the Node ESM loader",
    (entryPoint) => {
      const entryUrl = new URL(`../dist/${entryPoint}`, import.meta.url).href;
      const authErrorsUrl = new URL("../dist/auth/errors.js", import.meta.url)
        .href;
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          [
            `const root = await import(${JSON.stringify(entryUrl)});`,
            `const auth = await import(${JSON.stringify(authErrorsUrl)});`,
            "for (const name of ['MissingAuthError', 'InvalidSignatureError', 'ExpiredTokenError']) {",
            "  if (root[name] !== auth[name]) throw new Error(`${name} does not share its auth module identity`);",
            "}",
          ].join("\n"),
        ],
        { stdio: "pipe" },
      );
    },
  );

  it.each(["index.node.js", "index.browser.js"])(
    "%s shares error constructors with the errors module",
    async (entryPoint) => {
      const root = (await import(
        /* @vite-ignore */ new URL(`../dist/${entryPoint}`, import.meta.url)
          .href
      )) as typeof import("./index.node");
      const errors = (await import(
        /* @vite-ignore */ new URL("../dist/errors.js", import.meta.url).href
      )) as typeof import("./errors");

      const rootExports = root as unknown as Record<string, unknown>;
      for (const [name, errorClass] of Object.entries(errors)) {
        expect(rootExports[name], name).toBe(errorClass);
      }
    },
  );

  it("shares auth error constructors through the CommonJS root", () => {
    const require = createRequire(import.meta.url);
    const root = require(
      fileURLToPath(new URL("../dist/index.node.cjs", import.meta.url)),
    ) as typeof import("./index.node");
    const auth = require(
      fileURLToPath(new URL("../dist/auth/errors.cjs", import.meta.url)),
    ) as typeof import("./auth/errors");

    expect(root.MissingAuthError).toBe(auth.MissingAuthError);
    expect(root.InvalidSignatureError).toBe(auth.InvalidSignatureError);
    expect(root.ExpiredTokenError).toBe(auth.ExpiredTokenError);
  });
});

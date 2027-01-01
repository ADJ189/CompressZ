/**
 * scripts/ts-loader.mjs — In-memory Node 26 TypeScript resolution & strip hook.
 *
 * Lets Node's native `node:test` runner execute `tests/*.test.ts` and extensionless
 * `src/lib/*` imports directly from source with zero `.test-dist` temp directory,
 * preserving real `import.meta.url` paths for `readFile` / `readdir`.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

let tsFallback = null;
function getTsFallback() {
  if (!tsFallback) {
    const req = createRequire(import.meta.url);
    tsFallback = req("../node_modules/typescript/lib/typescript.js");
  }
  return tsFallback;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("file:")) {
      const qIdx = specifier.search(/[?#]/);
      const base = qIdx === -1 ? specifier : specifier.slice(0, qIdx);
      const suffix = qIdx === -1 ? "" : specifier.slice(qIdx);
      if (base.endsWith(".js")) {
        const tsPath = fileURLToPath(base.replace(/\.js$/, ".ts"));
        const jsPath = fileURLToPath(base);
        if (!existsSync(jsPath) && existsSync(tsPath)) {
          return { url: `${pathToFileURL(tsPath).href}${suffix}`, shortCircuit: true };
        }
      }
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL?.startsWith("file:")
    ) {
      const qIdx = specifier.search(/[?#]/);
      const base = qIdx === -1 ? specifier : specifier.slice(0, qIdx);
      const suffix = qIdx === -1 ? "" : specifier.slice(qIdx);
      const hasExt = /\.(?:[cm]?[jt]s|json|svelte|wasm)$/.test(base);
      if (!hasExt) {
        const candidateUrl = new URL(`${base}.ts`, context.parentURL);
        if (existsSync(fileURLToPath(candidateUrl))) {
          return { url: `${candidateUrl.href}${suffix}`, shortCircuit: true };
        }
        const indexUrl = new URL(`${base}/index.ts`, context.parentURL);
        if (existsSync(fileURLToPath(indexUrl))) {
          return { url: `${indexUrl.href}${suffix}`, shortCircuit: true };
        }
      } else if (base.endsWith(".js")) {
        const tsUrl = new URL(base.replace(/\.js$/, ".ts"), context.parentURL);
        const jsUrl = new URL(base, context.parentURL);
        if (!existsSync(fileURLToPath(jsUrl)) && existsSync(fileURLToPath(tsUrl))) {
          return { url: `${tsUrl.href}${suffix}`, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },

  load(url, context, nextLoad) {
    const cleanUrl = url.split(/[?#]/, 1)[0];
    if (cleanUrl.startsWith("file:") && cleanUrl.endsWith(".ts")) {
      const source = readFileSync(fileURLToPath(cleanUrl), "utf-8");
      try {
        const stripped = stripTypeScriptTypes(source, { mode: "strip" });
        return { format: "module", source: stripped, shortCircuit: true };
      } catch {
        const ts = getTsFallback();
        if (!ts) {
          throw new Error(`TypeScript fallback unavailable for ${pathToFileURL(fileURLToPath(cleanUrl)).href}`);
        }
        const transpiled = ts.transpileModule(source, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ESNext,
            isolatedModules: true,
            esModuleInterop: true,
          },
        }).outputText;
        return { format: "module", source: transpiled, shortCircuit: true };
      }
    }
    return nextLoad(url, context);
  },
});

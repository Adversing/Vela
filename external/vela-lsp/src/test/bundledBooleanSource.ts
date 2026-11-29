import { readFileSync } from "node:fs";
import { Lexer } from "../vela/lexer.js";
import { parseVela } from "../vela/parser.js";
import type { SemanticEnvironment } from "../vela/semantic.js";

/** Unit analyzers use the real bundled declarations, just as a workspace resolver does. */
export function withBundledBooleanSource(env: SemanticEnvironment): SemanticEnvironment {
  const sources = new Map(["types/bool", "core/storeable"].map((path) => {
    const url = new URL(`../../../../stdlib/${path}.vl`, import.meta.url);
    const source = readFileSync(url, "utf8");
    const lexed = new Lexer(source, url.href).tokenize();
    return [path, parseVela(source, url.href, lexed.tokens, lexed.diagnostics, lexed.allTokens).program.modules];
  }));
  return {
    ...env,
    resolveImport: (imp, fromUri) => {
      const resolved = env.resolveImport(imp, fromUri);
      if (resolved.length || imp.package[0] !== "stdlib") return resolved;
      return imp.modules.flatMap((name) => sources.get(`${imp.package.slice(1).join("/")}/${name}`) ?? []);
    },
    moduleUri: (module) => module.range.uri,
  };
}

import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Lexer } from "../vela/lexer.js";
import type { ParseResult } from "../vela/model.js";
import { parseVela } from "../vela/parser.js";
import type { FoundPath, LoadedFile, SemanticEnvironment } from "../vela/semantic.js";

const stdlibParent = fileURLToPath(new URL("../../../../", import.meta.url));

function parseSource(source: string, uri: string): ParseResult {
  const lexed = new Lexer(source, uri).tokenize();
  return parseVela(source, uri, lexed.tokens, lexed.diagnostics, lexed.allTokens);
}

function diskPath(segments: string[], suffix = ""): string {
  return `${stdlibParent}${segments.join("/")}${suffix}`;
}

function isKind(path: string, kind: "file" | "folder"): boolean {
  try {
    const stats = statSync(path);
    return kind === "file" ? stats.isFile() : stats.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Unit analyzers resolve module paths like the compiler: `stdlib::...` from the real bundled
 * stdlib, every other path from `files`, keyed by module path (`pkg::geo` is `pkg/geo.vl`).
 */
export function sourceEnvironment(files: Record<string, string> = {}): SemanticEnvironment {
  const parsed = new Map<string, LoadedFile>();
  const memoryUri = (segments: string[]): string => `file:///${segments.join("/")}.vl`;
  const findPath = (segments: string[]): FoundPath | undefined => {
    const spelled = segments.join("::");
    if (segments[0] === "stdlib") {
      if (isKind(diskPath(segments, ".vl"), "file")) return { kind: "file", uri: pathToFileURL(diskPath(segments, ".vl")).href };
      if (isKind(diskPath(segments), "folder")) return { kind: "folder", uri: pathToFileURL(diskPath(segments)).href };
      return undefined;
    }
    if (Object.hasOwn(files, spelled)) return { kind: "file", uri: memoryUri(segments) };
    if (Object.keys(files).some((path) => path.startsWith(`${spelled}::`))) return { kind: "folder", uri: `file:///${segments.join("/")}` };
    return undefined;
  };
  return {
    findPath,
    loadFile: (segments) => {
      const found = findPath(segments);
      if (found?.kind !== "file") return undefined;
      const cached = parsed.get(found.uri);
      if (cached) return cached;
      const path = segments[0] === "stdlib" ? diskPath(segments, ".vl") : `${segments.join("/")}.vl`;
      const source = segments[0] === "stdlib" ? readFileSync(path, "utf8") : files[segments.join("::")]!;
      const loaded = { uri: found.uri, path, parse: parseSource(source, found.uri) };
      parsed.set(found.uri, loaded);
      return loaded;
    },
    folderModules: (segments) => {
      if (segments[0] === "stdlib") {
        return readdirSync(diskPath(segments)).filter((name) => name.endsWith(".vl")).map((name) => name.slice(0, -3)).sort();
      }
      const prefix = `${segments.join("::")}::`;
      return Object.keys(files).filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes("::"))
        .map((path) => path.slice(prefix.length)).sort();
    },
    searchedRoots: (segments) => segments[0] === "stdlib" ? ["<memory>", stdlibParent] : ["<memory>"],
    isDefaultLibraryUri: (uri) => uri.startsWith(pathToFileURL(diskPath(["stdlib"])).href),
    modulePath: (uri) => {
      const stdlib = pathToFileURL(stdlibParent).href;
      const relative = uri.startsWith(stdlib) ? uri.slice(stdlib.length) : uri.startsWith("file:///") ? uri.slice("file:///".length) : undefined;
      return relative?.endsWith(".vl") ? relative.slice(0, -".vl".length).split("/") : undefined;
    },
    requireMainDiagnostic: "off",
  };
}

import { Buffer } from "node:buffer";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MarkupKind, type MarkupContent } from "vscode-languageserver/node";

type MathJaxRuntime = {
  startup: {
    adaptor: {
      serializeXML(node: unknown): string;
    };
  };
  tex2svg(expression: string, options: { display: boolean }): unknown;
};

type MathJaxBootstrap = {
  init(options: Record<string, unknown>): Promise<MathJaxRuntime>;
};

export type MathSvgRenderer = (expression: string) => string | undefined;

export type DocumentationRendererLimits = {
  maxInputLength: number;
  maxFormulaLength: number;
  maxFormulaCount: number;
  maxSvgLength: number;
  maxOutputLength: number;
  maxCacheEntries: number;
};

const DEFAULT_LIMITS: DocumentationRendererLimits = Object.freeze({
  maxInputLength: 64 * 1024,
  maxFormulaLength: 1024,
  maxFormulaCount: 24,
  maxSvgLength: 48 * 1024,
  maxOutputLength: 256 * 1024,
  maxCacheEntries: 128,
});

const mathJaxPackageName = "mathjax";
let mathJax: MathJaxRuntime | undefined;

try {
  const mathJaxModule = await import(mathJaxPackageName) as unknown as { default: MathJaxBootstrap };
  mathJax = await mathJaxModule.default.init({
    loader: {
      load: ["input/tex", "output/svg"],
      // MathJax 4 hands its loader absolute paths. Node's ESM loader requires a
      // file URL for those paths on Windows, while package names stay unchanged.
      require: (specifier: string) => import(
        path.isAbsolute(specifier) ? pathToFileURL(specifier).href : specifier
      ),
    },
    startup: { typeset: false },
    svg: {
      fontCache: "local",
      // A tooltip image must stay a single SVG. MathJax 4 otherwise enables
      // automatic inline line breaking and may emit several sibling SVGs.
      linebreaks: { inline: false },
    },
  });
} catch {
  // Documentation must remain available even if the renderer cannot
  // start in a particular host. The boundary below will return readable TeX.
  mathJax = undefined;
}

function mathJaxSvg(expression: string): string | undefined {
  if (!mathJax) {
    return undefined;
  }
  const node = mathJax.tex2svg(expression, { display: false });
  return mathJax.startup.adaptor.serializeXML(node);
}

/** Convert canonical Markdown documentation into host-facing Markdown. */
export const documentationMarkdown = createDocumentationRenderer(mathJaxSvg);

/**
 * Create an isolated renderer. Dependency injection keeps failure and active
 * content checks directly testable without weakening the production boundary.
 */
export function createDocumentationRenderer(
  renderMath: MathSvgRenderer,
  overrides: Partial<DocumentationRendererLimits> = {},
): (source: string) => MarkupContent {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  const cache = new Map<string, string | null>();

  return (source: string): MarkupContent => ({
    kind: MarkupKind.Markdown,
    value: source.length > limits.maxInputLength
      ? source
      : renderInlineMath(
        source,
        (expression) => cachedFormula(expression, renderMath, cache, limits),
        limits,
      ),
  });
}

function cachedFormula(
  expression: string,
  renderMath: MathSvgRenderer,
  cache: Map<string, string | null>,
  limits: DocumentationRendererLimits,
): string | undefined {
  if (cache.has(expression)) {
    const cached = cache.get(expression) ?? null;
    cache.delete(expression);
    cache.set(expression, cached);
    return cached ?? undefined;
  }

  let replacement: string | undefined;
  try {
    const serialized = renderMath(expression);
    const svg = serialized ? extractSvg(serialized) : undefined;
    if (svg && svg.length <= limits.maxSvgLength && safeSvg(svg)) {
      const accessible = makeSvgAccessible(svg, expression);
      if (accessible && accessible.length <= limits.maxSvgLength) {
        const data = Buffer.from(accessible, "utf8").toString("base64");
        replacement = `![${markdownImageAlt(`Formula: ${expression}`)}](data:image/svg+xml;base64,${data})`;
      }
    }
  } catch {
    replacement = undefined;
  }

  if (limits.maxCacheEntries > 0) {
    cache.set(expression, replacement ?? null);
    while (cache.size > limits.maxCacheEntries) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest === undefined) {
        break;
      }
      cache.delete(oldest);
    }
  }
  return replacement;
}

function renderInlineMath(
  source: string,
  renderFormula: (expression: string) => string | undefined,
  limits: DocumentationRendererLimits,
): string {
  let output = "";
  let lineStart = 0;
  let fence: { character: "`" | "~"; length: number } | undefined;
  let inlineCodeRunLength: number | undefined;
  let formulaCount = 0;
  let projectedLength = source.length;

  while (lineStart < source.length) {
    const newline = source.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? source.length : newline + 1;
    const line = source.slice(lineStart, lineEnd);

    if (fence) {
      output += line;
      if (isClosingFence(line, fence)) {
        fence = undefined;
      }
    } else if (inlineCodeRunLength !== undefined) {
      const rendered = renderInlineLine(
        line,
        renderFormula,
        limits,
        formulaCount,
        projectedLength,
        inlineCodeRunLength,
      );
      output += rendered.value;
      formulaCount = rendered.formulaCount;
      projectedLength = rendered.projectedLength;
      inlineCodeRunLength = rendered.inlineCodeRunLength;
    } else {
      const openingFence = findOpeningFence(line);
      if (openingFence) {
        fence = openingFence;
        output += line;
      } else {
        const rendered = renderInlineLine(line, renderFormula, limits, formulaCount, projectedLength);
        output += rendered.value;
        formulaCount = rendered.formulaCount;
        projectedLength = rendered.projectedLength;
        inlineCodeRunLength = rendered.inlineCodeRunLength;
      }
    }
    lineStart = lineEnd;
  }

  return output;
}

function renderInlineLine(
  line: string,
  renderFormula: (expression: string) => string | undefined,
  limits: DocumentationRendererLimits,
  initialFormulaCount: number,
  initialProjectedLength: number,
  initialInlineCodeRunLength?: number,
): { value: string; formulaCount: number; projectedLength: number; inlineCodeRunLength?: number } {
  let value = "";
  let index = 0;
  let formulaCount = initialFormulaCount;
  let projectedLength = initialProjectedLength;
  let inlineCodeRunLength = initialInlineCodeRunLength;

  if (inlineCodeRunLength !== undefined) {
    const close = codeSpanClose(line, 0, inlineCodeRunLength);
    if (close < 0) {
      return { value: line, formulaCount, projectedLength, inlineCodeRunLength };
    }
    const end = close + inlineCodeRunLength;
    value += line.slice(0, end);
    index = end;
    inlineCodeRunLength = undefined;
  }

  while (index < line.length) {
    if (line[index] === "`") {
      const runLength = repeatedCharacterLength(line, index, "`");
      const close = codeSpanClose(line, index + runLength, runLength);
      if (close >= 0) {
        const end = close + runLength;
        value += line.slice(index, end);
        index = end;
        continue;
      }
      value += line.slice(index);
      inlineCodeRunLength = runLength;
      index = line.length;
      break;
    }

    if (!inlineMathOpener(line, index)) {
      value += line[index];
      index += 1;
      continue;
    }

    const close = inlineMathClose(line, index + 1);
    if (close < 0) {
      value += line[index];
      index += 1;
      continue;
    }

    const original = line.slice(index, close + 1);
    const expression = line.slice(index + 1, close);
    formulaCount += 1;
    if (
      formulaCount > limits.maxFormulaCount
      || expression.trim().length === 0
      || expression.length > limits.maxFormulaLength
    ) {
      value += original;
      index = close + 1;
      continue;
    }

    const replacement = renderFormula(expression);
    const nextLength = replacement ? projectedLength - original.length + replacement.length : projectedLength;
    if (replacement && nextLength <= limits.maxOutputLength) {
      value += replacement;
      projectedLength = nextLength;
    } else {
      value += original;
    }
    index = close + 1;
  }

  return { value, formulaCount, projectedLength, inlineCodeRunLength };
}

function inlineMathClose(line: string, start: number): number {
  for (let index = start; index < line.length; index += 1) {
    const character = line[index];
    if (character === "\n" || character === "\r") {
      return -1;
    }
    if (character === "`") {
      return -1;
    }
    if (character === "$" && inlineMathCloser(line, index)) {
      return index;
    }
  }
  return -1;
}

function codeSpanClose(line: string, start: number, runLength: number): number {
  for (let index = start; index < line.length;) {
    if (line[index] !== "`") {
      index += 1;
      continue;
    }
    const candidateLength = repeatedCharacterLength(line, index, "`");
    if (candidateLength === runLength) {
      return index;
    }
    index += candidateLength;
  }
  return -1;
}

function repeatedCharacterLength(source: string, start: number, character: string): number {
  let end = start;
  while (source[end] === character) {
    end += 1;
  }
  return end - start;
}

function escapedAt(source: string, index: number): boolean {
  let backslashes = 0;
  for (let current = index - 1; current >= 0 && source[current] === "\\"; current -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function adjacentDollar(source: string, index: number): boolean {
  return source[index - 1] === "$" || source[index + 1] === "$";
}

function inlineMathOpener(source: string, index: number): boolean {
  const next = source[index + 1];
  return source[index] === "$"
    && next !== undefined
    && !/\s/u.test(next)
    && !escapedAt(source, index)
    && !adjacentDollar(source, index);
}

function inlineMathCloser(source: string, index: number): boolean {
  const previous = source[index - 1];
  return previous !== undefined
    && !/\s/u.test(previous)
    && !escapedAt(source, index)
    && !adjacentDollar(source, index);
}

function findOpeningFence(line: string): { character: "`" | "~"; length: number } | undefined {
  const match = /^(?: {0,3})(`{3,}|~{3,})/u.exec(line);
  const marker = match?.[1];
  if (!marker) {
    return undefined;
  }
  return { character: marker[0] as "`" | "~", length: marker.length };
}

function isClosingFence(line: string, fence: { character: "`" | "~"; length: number }): boolean {
  const withoutNewline = line.replace(/\r?\n$/u, "");
  const match = /^(?: {0,3})(`+|~+)[\t ]*$/u.exec(withoutNewline);
  return match?.[1]?.[0] === fence.character && match[1].length >= fence.length;
}

function extractSvg(serialized: string): string | undefined {
  const start = serialized.indexOf("<svg");
  const end = serialized.lastIndexOf("</svg>");
  if (start < 0 || end < start || [...serialized.matchAll(/<svg\b/giu)].length !== 1) {
    return undefined;
  }
  return serialized.slice(start, end + "</svg>".length);
}

function safeSvg(svg: string): boolean {
  if (
    !/^<svg\b[^>]*>[\s\S]*<\/svg>$/iu.test(svg)
    || /<\/?(?:script|foreignObject|iframe|object|embed|audio|video|image|a|style|set|discard|animate[^\s/>]*)\b/iu.test(svg)
    || /\s(?:on[a-z]+|src|xml:base)\s*=/iu.test(svg)
    || /(?:javascript\s*:|data\s*:|vbscript\s*:|url\s*\(|@import|expression\s*\(|-moz-binding|<!DOCTYPE|<!ENTITY|<\?xml)/iu.test(svg)
    || /data-mjx-error\s*=/iu.test(svg)
  ) {
    return false;
  }

  const hrefAttributes = [...svg.matchAll(/\b(?:xlink:)?href\s*=/giu)];
  const safeHrefAttributes = [...svg.matchAll(/\b(?:xlink:)?href\s*=\s*(["'])#[A-Za-z_][\w:.-]*\1/giu)];
  return hrefAttributes.length === safeHrefAttributes.length;
}

function makeSvgAccessible(svg: string, expression: string): string | undefined {
  const open = /^<svg\b([^>]*)>/iu.exec(svg);
  if (!open) {
    return undefined;
  }
  const attributes = open[1]!
    .replace(/\s(?:role|focusable|aria-[\w:-]+)\s*=\s*(?:"[^"]*"|'[^']*')/giu, "");
  const label = `Formula: ${expression}`;
  const accessibleOpen = `<svg${attributes} role="img" focusable="false" aria-label="${xmlEscape(label)}">`;
  return `${accessibleOpen}<title>${xmlEscape(label)}</title>${svg.slice(open[0].length)}`;
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function markdownImageAlt(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/[\r\n]+/gu, " ")
    .replaceAll("\\", "\\\\")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]");
}

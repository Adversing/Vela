import { Buffer } from "node:buffer";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { MarkupKind, type MarkupContent } from "vscode-languageserver/node";
import { createDocumentationRenderer, documentationMarkdown } from "../lsp/documentation.js";
import { completions, hover, signatureHelp } from "../lsp/features.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";

function dataSvg(markdown: string): string {
  const encoded = /data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)/u.exec(markdown)?.[1];
  if (!encoded) {
    throw new Error(`missing SVG data URI in: ${markdown}`);
  }
  return Buffer.from(encoded, "base64").toString("utf8");
}

function positionAt(source: string, needle: string, offset = 0) {
  const absolute = source.indexOf(needle) + offset;
  const lines = source.slice(0, absolute).split("\n");
  return { line: lines.length - 1, character: lines.at(-1)!.length };
}

function fixtureIndex(source: string) {
  const uri = pathToFileURL(resolve("documentation-fixture.vl")).toString();
  const index = new WorkspaceIndex(resolve("."));
  index.configure([resolve("..", "..")], { requireMainDiagnostic: "off" });
  index.updateOpenDocument(uri, source);
  return { index, uri };
}

function expectMarkdown(value: unknown): asserts value is MarkupContent {
  expect(value).toMatchObject({ kind: MarkupKind.Markdown });
}

describe("host-facing documentation", () => {
  it("pre-renders inline TeX as an accessible MathJax SVG data URI", () => {
    const rendered = documentationMarkdown("Energy is $E=mc^2$ and position is $x^2$.");

    expect(rendered.kind).toBe(MarkupKind.Markdown);
    expect(rendered.value).toContain("data:image/svg+xml;base64,");
    expect(rendered.value.match(/data:image\/svg\+xml;base64,/gu)).toHaveLength(2);
    expect(rendered.value).not.toContain("<svg");
    expect(rendered.value).not.toContain("$E=mc^2$");
    expect(rendered.value).not.toContain("$x^2$");

    const svg = dataSvg(rendered.value);
    expect(svg).toMatch(/^<svg\b/u);
    expect(svg).toContain('role="img"');
    expect(svg).toContain('focusable="false"');
    expect(svg).toContain('aria-label="Formula: E=mc^2"');
    expect(svg).toContain("<title>Formula: E=mc^2</title>");
    expect(svg).not.toMatch(/<script|javascript\s*:/iu);
  });

  it("leaves escaped dollars, code, fences, display math, and unmatched delimiters readable", () => {
    const source = [
      "Rendered $x^2$; escaped \\$x$; inline `$code$`.",
      "$$display$$",
      "```vela",
      "$fenced$",
      "```",
      "``multiline code",
      "$multiline$",
      "close`` then $after$",
      "Unmatched $tail",
    ].join("\n");

    const rendered = documentationMarkdown(source).value;
    expect(rendered).toContain("data:image/svg+xml;base64,");
    expect(rendered).toContain(String.raw`escaped \$x$`);
    expect(rendered).toContain("`$code$`");
    expect(rendered).toContain("$$display$$");
    expect(rendered).toContain("```vela\n$fenced$\n```");
    expect(rendered).toContain("``multiline code\n$multiline$\nclose``");
    expect(rendered).toContain("Unmatched $tail");
  });

  it("does not pair the tail of an escaped literal with the next formula", () => {
    const mixed = String.raw`Literal \$x$ then $y$`;
    const rendered = documentationMarkdown(mixed).value;

    expect(rendered).toContain(String.raw`Literal \$x$ then `);
    expect(rendered.match(/data:image\/svg\+xml;base64,/gu)).toHaveLength(1);
    expect(rendered).not.toContain("$y$");

    const fullyEscaped = String.raw`Literal \$x\$`;
    expect(documentationMarkdown(fullyEscaped).value).toBe(fullyEscaped);
  });

  it("falls back to the original TeX for invalid and oversized input", () => {
    const invalid = String.raw`Invalid $\definitelyUnknown{$ stays visible.`;
    expect(documentationMarkdown(invalid).value).toBe(invalid);

    const longFormula = `$${"x".repeat(1025)}$`;
    expect(documentationMarkdown(longFormula).value).toBe(longFormula);

    const longDocument = `${"a".repeat(64 * 1024)} $x$`;
    expect(documentationMarkdown(longDocument).value).toBe(longDocument);
  });

  it.each([
    "<svg><script>alert(1)</script></svg>",
    '<svg onload="alert(1)"><path d="M0 0"/></svg>',
    '<svg><use href="https://example.invalid/a.svg#x"/></svg>',
    '<svg><path style="fill:url(https://example.invalid/x)"/></svg>',
    '<svg><SVG><path d="M0 0"/></SVG></svg>',
    '<svg xml:base="https://example.invalid/"><use href="#glyph"/></svg>',
  ])("rejects active SVG output without failing the request", (svg) => {
    const render = createDocumentationRenderer(() => svg);
    expect(render("Before $x$ after").value).toBe("Before $x$ after");
  });

  it("contains renderer failures, output growth, formula work, and cache growth", () => {
    const throwing = createDocumentationRenderer(() => {
      throw new Error("renderer failure");
    });
    expect(throwing("$x$").value).toBe("$x$");

    const safeSvg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
    const outputLimited = createDocumentationRenderer(() => safeSvg, { maxOutputLength: 8 });
    expect(outputLimited("$x$").value).toBe("$x$");

    const svgLimited = createDocumentationRenderer(
      () => `<svg><text>${"x".repeat(128)}</text></svg>`,
      { maxSvgLength: 64 },
    );
    expect(svgLimited("$x$").value).toBe("$x$");

    let formulaCalls = 0;
    const formulaLimited = createDocumentationRenderer(() => {
      formulaCalls += 1;
      return safeSvg;
    }, { maxFormulaCount: 1 });
    const limited = formulaLimited("$a$ then $b$").value;
    expect(limited).toContain("data:image/svg+xml;base64,");
    expect(limited).toContain("$b$");
    expect(formulaCalls).toBe(1);

    let cacheCalls = 0;
    const cacheLimited = createDocumentationRenderer(() => {
      cacheCalls += 1;
      return safeSvg;
    }, { maxCacheEntries: 2 });
    cacheLimited("$a$");
    cacheLimited("$a$");
    cacheLimited("$b$");
    cacheLimited("$c$");
    cacheLimited("$a$");
    expect(cacheCalls).toBe(4);
  });

  it("escapes formula text in Markdown alt text and SVG accessibility metadata", () => {
    const safeSvg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
    const rendered = createDocumentationRenderer(() => safeSvg)("$<script>$").value;

    expect(rendered).not.toContain("<script>");
    expect(rendered).toContain("&lt;script&gt;");
    expect(dataSvg(rendered)).toContain("Formula: &lt;script&gt;");
  });

  it("uses Markdown MarkupContent at hover, completion, and signature boundaries", () => {
    const hoverSource = `module app {
      I16 main() {
        Malloc(1);
        ret 0;
      }
    }`;
    const hoverFixture = fixtureIndex(hoverSource);
    expectMarkdown(hover(hoverFixture.index, hoverFixture.uri, positionAt(hoverSource, "Malloc"))?.contents);
    expectMarkdown(signatureHelp(hoverFixture.index, hoverFixture.uri, positionAt(hoverSource, "Malloc(", "Malloc(".length))?.signatures[0]?.documentation);

    const completionSource = "module app { I16 main() { ret Mal } }";
    const completionFixture = fixtureIndex(completionSource);
    const malloc = completions(
      completionFixture.index,
      completionFixture.uri,
      positionAt(completionSource, "Mal", "Mal".length),
    ).find((item) => item.label === "Malloc");
    expectMarkdown(malloc?.documentation);
  });

  it("renders source docs end to end without mutating canonical symbol Markdown", () => {
    const source = `module app {
      /*@docs
        # Formula
        **source-marker** uses $x^2$.

        _italics_ and \`code\` stay Markdown.

        ~~~vela
        $fenced$
        ~~~
      */
      I16 Square(I16 x) { ret x * x; }

      I16 main() { ret Square(2); }
    }`;
    const fixture = fixtureIndex(source);
    const callStart = positionAt(source, "ret Square", "ret ".length);
    const completionPosition = positionAt(source, "ret Square", "ret Squ".length);
    const signaturePosition = positionAt(source, "ret Square(", "ret Square(".length);

    const raw = fixture.index.get(fixture.uri)!.analysis.symbols.find((symbol) => symbol.name === "Square");
    expect(raw?.documentation).toContain("# Formula\n**source-marker** uses $x^2$.");
    expect(raw?.documentation).toContain("_italics_ and `code` stay Markdown.");
    expect(raw?.documentation).toContain("~~~vela\n$fenced$\n~~~");

    const hoverDocs = hover(fixture.index, fixture.uri, callStart)?.contents;
    const completionDocs = completions(fixture.index, fixture.uri, completionPosition)
      .find((item) => item.label === "Square")?.documentation;
    const signatureDocs = signatureHelp(fixture.index, fixture.uri, signaturePosition)
      ?.signatures[0]?.documentation;

    for (const documentation of [hoverDocs, completionDocs, signatureDocs]) {
      expectMarkdown(documentation);
      expect(documentation.value).toContain("**source-marker**");
      expect(documentation.value).toContain("# Formula");
      expect(documentation.value).toContain("_italics_ and `code` stay Markdown.");
      expect(documentation.value).toContain("~~~vela\n$fenced$\n~~~");
      expect(documentation.value).toContain("data:image/svg+xml;base64,");
      expect(documentation.value).not.toContain("$x^2$");
    }
    expect(raw?.documentation).toContain("$x^2$");
  });
});

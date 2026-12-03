import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { codeActions, completions, hover, signatureHelp } from "../lsp/features.js";
import { Lexer } from "../vela/lexer.js";
import { typeToString, type VelaType } from "../vela/model.js";
import { parseVela } from "../vela/parser.js";
import { analyzeVela } from "../vela/semantic.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";
import { sourceEnvironment } from "./sourceEnvironment.js";

function parse(source: string, uri = "file:///class-parameters.vl") {
  const lexed = new Lexer(source, uri).tokenize();
  return parseVela(source, uri, lexed.tokens, lexed.diagnostics, lexed.allTokens);
}

function analyze(source: string, dependencies: Record<string, string> = {}) {
  return analyzeVela(parse(source), sourceEnvironment(dependencies));
}

function positionAt(source: string, needle: string, offset = 0) {
  const start = source.indexOf(needle);
  if (start < 0) throw new Error(`Missing fixture marker: ${needle}`);
  const lines = source.slice(0, start + offset).split("\n");
  return { line: lines.length - 1, character: lines.at(-1)!.length };
}

function fixture(source: string) {
  const index = new WorkspaceIndex(resolve("."));
  index.configure([resolve("..", "..")], { requireMainDiagnostic: "off" });
  const uri = pathToFileURL(resolve("class-parameters-editor.vl")).toString();
  const state = index.updateOpenDocument(uri, source);
  return { index, uri, state };
}

/** The effective pointer depth of a type, whatever its source spelling (`Box` and `Ptr<C>` are `Ptr<Box>`). */
function effectiveType(type: VelaType | undefined): string {
  return type?.kind === "ptr" ? `Ptr<${effectiveType(type.inner)}>` : typeToString(type);
}

function markdown(value: unknown): string {
  return typeof value === "string" ? value
    : value && typeof value === "object" && "value" in value ? String(value.value) : "";
}

describe("class-reference declarations", () => {
  it("accepts same-class function, method, constructor, field, assignment and return references", () => {
    const result = analyze(`module app {
      class Box { I16 value; }
      class Holder {
        Box item;
        OnAlloc(Box seed) { item = seed; }
        Box Echo(Box p) { item = p; ret item; }
      }
      Box global = null;
      Box Echo(Box p) { ret p; }
      U0 main() {
        Box b = Init<Box>();
        Ptr<Box> explicit = b;
        Holder h = Init<Holder>(seed: explicit);
        global = Echo(h.Echo(b));
        h.item = global;
        Echo(Init<Box>());
        Echo(null);
        Free(h); Free(b);
      }
    }`);
    expect(result.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)).toEqual([]);
    const echo = result.symbols.find((symbol) => symbol.kind === "function" && symbol.name === "Echo")!;
    // Class types print by name, like the compiler; the effective type stays a reference.
    expect(typeToString(echo.type)).toBe("Box");
    expect(effectiveType(echo.type)).toBe("Ptr<Box>");
    expect(echo.declaredType).toMatchObject({ kind: "NamedType", name: "Box" });
    expect(echo.params?.[0]?.declaredType).toMatchObject({ kind: "NamedType", name: "Box" });
  });

  it("preserves explicit pointer depth and aliases to bare versus explicit class references", () => {
    const result = analyze(`module app {
      class Box { I16 value; }
      alias C <- Box;
      alias P <- Ptr<Box>;
      alias PP <- Ptr<P>;
      Box global = null;
      U0 one(Ptr<C> p) {}
      U0 two(Ptr<Ptr<Box>> p) { Box b = *p; }
      U0 aliasTwo(Ptr<P> p) {}
      U0 triple(Ptr<PP> p) {}
      U0 main() {
        Box b = Init<Box>();
        one(b); two(&global); aliasTwo(&global);
        two(b); aliasTwo(b); one(&global); triple(&global);
      }
    }`);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(Array(4).fill("vela.sem.argumentType"));
    const parameterType = (name: string) => effectiveType(result.symbols.find((symbol) => symbol.kind === "function" && symbol.name === name)?.params?.[0]?.type);
    expect(parameterType("one")).toBe("Ptr<Box>");
    expect(parameterType("two")).toBe("Ptr<Ptr<Box>>");
    expect(parameterType("aliasTwo")).toBe("Ptr<Ptr<Box>>");
    expect(parameterType("triple")).toBe("Ptr<Ptr<Ptr<Box>>>");
    expect(result.diagnostics[0]?.message).toBe("argument 1 of two expects Ptr<Ptr<Box>>, got Box");
    expect(result.diagnostics[2]?.message).toBe("argument 1 of one expects Ptr<C>, got Ptr<Ptr<Box>>");
  });

  it("shows synthesized address types at their real pointer depth even through class aliases", () => {
    const result = analyze(`module app {
      class Box {}
      alias Ref <- Box;
      Ref global = null;
      Ptr<Ref> explicit = null;
      U0 one(Box p) {}
      U0 triple(Ptr<Ptr<Ptr<Box>>> p) {}
      U0 main() { one(&global); one(&explicit); triple(&global); }
    }`);
    expect(result.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      "argument 1 of one expects Box, got Ptr<Ptr<Box>>",
      "argument 1 of one expects Box, got Ptr<Ptr<Box>>",
      "argument 1 of triple expects Ptr<Ptr<Ptr<Box>>>, got Ptr<Ptr<Box>>",
    ]);
  });

  it("keeps nominal class, inheritance, primitive and raw class-value mismatches invalid", () => {
    const result = analyze(`module app {
      class Box {}
      class Child : Box {}
      class Other {}
      U0 take(Box p) {}
      U0 takeChild(Child p) {}
      U0 takeRaw(Ptr<Box> p) {}
      U0 main() {
        Box b = Init<Box>(); Child child = Init<Child>(); Other other = Init<Other>();
        take(other); takeChild(b); take(1); take(true); take(*b);
        takeRaw(other); takeRaw(1);
      }
    }`);
    // `*b` is an object, never a value (compiler: "a Box object cannot be used as a value").
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      ...Array(4).fill("vela.sem.argumentType"), "vela.sem.objectValue", ...Array(2).fill("vela.sem.argumentType"),
    ]);
    expect(result.diagnostics.map((diagnostic) => diagnostic.message)).toContain("argument 1 of takeRaw expects Ptr<Box>, got I16");
    expect(result.diagnostics[4]?.message).toBe("a Box object cannot be used as a value; objects are used by reference");
    expect(result.diagnostics[4]?.hint).toBe("use the reference itself, or copy fields with `*y = *x;`");
    expect(result.diagnostics[4]?.hint).not.toContain("Cast");
  });

  it("retains addressable raw-class method and multi-dispatch receivers without changing argument rules", () => {
    const result = analyze(`module app {
      class Box {
        I16 value;
        I16 Value() { ret value; }
        U0 Touch() {}
      }
      Box global = null;
      U0 main() {
        Box box = Init<Box>();
        Ptr<Ptr<Box>> refs = &global;
        I16 value = (*box).Value();
        value += box[0].Value();
        value += (*refs).Value();
        value += refs[0].Value();
        {*box, box[0], *refs, refs[0]}.Touch();
      }
    }`);
    expect(result.diagnostics).toEqual([]);
  });

  it("uses declared types in invalid initialization, assignment, return and constructor diagnostics", () => {
    const result = analyze(`module app {
      class Box {}
      class Other {}
      class Holder { OnAlloc(Box p) {} }
      Box wrong(Other other) { ret other; }
      U0 main() {
        Other other = Init<Other>();
        Box b = other;
        b = other;
        Holder holder = Init<Holder>(p: other);
      }
    }`);
    expect(result.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      "function 'wrong' returns Box, got Other",
      "cannot initialise Box from Other",
      "cannot assign Other to Box",
      "argument 'p' of Init<Holder> expects Box, got Other",
    ]);
  });

  it("resolves imported method and constructor private types without exporting their names", () => {
    const dependencies = {
      "pkg::helper": `module helper { [[visible]] class Hidden { I16 value; } }`,
      "pkg::api": `module api {
        import pkg::helper::{Hidden};
        alias Ref <- Hidden;
        [[visible]] class Service {
          [[visible]] Ref item;
          OnAlloc(Ref p) { item = p; }
          [[visible]] Ref Echo(Ref p) { ret p; }
        }
        [[visible]] Hidden Make() { ret Init<Hidden>(); }
      }`,
    };
    // A public signature uses Hidden; the app reaches it without naming or importing it.
    const source = `module app {
      import pkg::api::{Service, Make};
      U0 main() { Service s = Init<Service>(p: Make()); s.Echo(Make()); s.item = Make(); }
    }`;
    expect(analyze(source, dependencies).diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)).toEqual([]);
    const leaked = analyze(source.replace("s.item = Make();", "Hidden leaked = Make();"), dependencies);
    expect(leaked.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error).map((diagnostic) => diagnostic.code)).toEqual(["vela.sem.unknownType"]);
  });

  it("completes recursive class metadata and aliases used by fields before their declaration", () => {
    const result = analyze(`module app {
      class Node { Link next; I16 value; Node Echo(Node p) { ret p; } }
      alias Link <- Node;
      U0 main() { Node node = Init<Node>(); node.next = node; node.next.value = 1; node.Echo(node).value = 2; }
    }`);
    expect(result.diagnostics).toEqual([]);
  });

  it("keeps same-named classes in separate imported modules nominally distinct", () => {
    const result = analyze(`module app {
      import pkg::left::{Make};
      import pkg::right::{Take};
      U0 main() { Take(Make()); }
    }`, {
      "pkg::left": "module left { class Box {} [[visible]] Box Make() { ret Init<Box>(); } }",
      "pkg::right": "module right { class Box {} [[visible]] U0 Take(Box p) {} }",
    });
    expect(result.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.argumentType")).toHaveLength(1);
    expect(result.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.unknownType")).toEqual([]);
  });

  it("bounds cyclic alias resolution instead of overflowing", () => {
    const result = analyze("module app { alias A <- B; alias B <- A; U0 take(A p) {} }");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({ code: "vela.sem.unknownType", message: expect.stringContaining("cyclic alias involving") });
  }, 2_000);

  it("resolves forward alias chains without losing explicit-pointer provenance", () => {
    const result = analyze(`module app {
      alias A <- B; alias B <- Box;
      alias P <- Q; alias Q <- Ptr<Box>;
      class Box {}
      Box global = null;
      U0 take(Ptr<A> p, Ptr<P> pp) {}
      U0 main() { take(global, &global); take(global, global); }
    }`);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.sem.argumentType"]);
    expect(result.symbols.find((symbol) => symbol.kind === "function" && symbol.name === "take")?.params?.map((param) => effectiveType(param.type))).toEqual(["Ptr<Box>", "Ptr<Ptr<Box>>"]);
  });

  it("compares override and skeleton signatures semantically while reporting source spelling", () => {
    const result = analyze(`module app {
      class Box {}
      class Base { Box Echo(Box p) { ret p; } }
      class Child : Base { Ptr<Box> Echo(Ptr<Box> p) { ret p; } }
      class Wrong : Base { Box Echo(Ptr<Ptr<Box>> p) { ret null; } }
      type Contract { skeleton Box Read(Box p); }
      class Implementation : Contract { Ptr<Box> Read(Ptr<Box> p) { ret p; } }
    }`);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.sem.invalidOverride"]);
    expect(result.diagnostics[0]?.message).toContain("inherited signature Box(Box)");
  });

  it("retains initializer-only autoboxing without adding primitive argument conversions", () => {
    const result = analyze(`module app {
      class Box { OnAlloc(I16 value) {} }
      U0 take(Box p) {}
      U0 main() { Box b = 4; take(b); take(4); b = 4; }
    }`);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "vela.sem.argumentType", "vela.sem.incompatibleAssignment",
    ]);
  });

  it("accepts source-backed Bool values across all object-reference boundaries", () => {
    const result = analyze(`module app {
      class Holder { OnAlloc(Bool p) {} }
      U0 take(Bool p) {}
      Ptr<Bool> wrong() { ret true; }
      U0 main() {
        Bool b = true;
        take(b);
        take(true); take(1 == 1); b = false;
        Holder h = Init<Holder>(p: true);
      }
    }`);
    expect(result.diagnostics).toEqual([]);
  });

  it("preserves aliases and explicit class pointers in Bool-specific storage diagnostics", () => {
    const result = analyze(`module app {
      class Box {}
      alias Flag <- Bool;
      U0 main() {
        Ptr<Bool> raw = 1;
        Flag flag = true;
        flag = 1;
        Box b = true;
        b = false;
      }
    }`);
    // The compiler's wording: the Bool storage message names the Bool class, and `Box b = true` initialises.
    expect(result.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      "cannot initialise Bool from I16; use true, false, or a comparison",
      "cannot assign I16 to Bool; use true, false, or a comparison",
      "cannot initialise Box from Bool",
      "cannot assign Bool to Box",
    ]);
  });
});

describe("source-facing class-reference editor types", () => {
  const source = `module app {
    class Box { I16 value; }
    class Holder {
      Box item;
      OnAlloc(Box seed) { item = seed; }
      Box Echo(Box p) { ret p; }
    }
    Box Echo(Box p) { ret p; }
    Ptr<Ptr<Box>> Raw(Ptr<Ptr<Box>> p) { ret p; }
    U0 main() {
      Box b = Init<Box>();
      Holder h = Init<Holder>(seed: b);
      Echo(b); h.Echo(b); Raw(null);
      h.item = b;
    }
  }`;

  it("shows declared free-function, method and constructor signatures on every editor surface", () => {
    const { index, uri, state } = fixture(source);
    expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)).toEqual([]);
    for (const [needle, callLabel, detail] of [
      ["Echo(b);", "Box Echo(Box p)", "Box Echo(Box p)"],
      ["h.Echo(b)", "Box Holder.Echo(Box p)", "Box Echo(Box p)"],
      ["Raw(null)", "Ptr<Ptr<Box>> Raw(Ptr<Ptr<Box>> p)", "Ptr<Ptr<Box>> Raw(Ptr<Ptr<Box>> p)"],
    ]) {
      const open = needle!.indexOf("(") + 1;
      const position = positionAt(source, needle!, needle!.startsWith("h.") ? 2 : 0);
      expect(signatureHelp(index, uri, positionAt(source, needle!, open))?.signatures[0]?.label).toBe(callLabel);
      expect(markdown(hover(index, uri, position)?.contents)).toContain(detail);
      const name = needle!.replace(/^h\./, "").split("(")[0];
      expect(completions(index, uri, position).find((item) => item.label === name)?.detail).toBe(detail);
    }
    const initHelp = signatureHelp(index, uri, positionAt(source, "seed: b", 6));
    expect(initHelp?.signatures[0]?.label).toBe("Ptr<Holder> Init<Holder>(seed: Box)");
    expect(initHelp?.signatures[0]?.parameters?.[0]?.label).toBe("seed: Box");
    expect(completions(index, uri, positionAt(source, "seed: b")).find((item) => item.label === "seed")?.detail).toBe("Box seed");
  });

  it("keeps local, parameter and field hovers source-spelled but retains effective pointer metadata", () => {
    const { index, uri, state } = fixture(source);
    for (const [needle, offset, expected] of [
      ["Box b =", 4, "local b: Box"],
      ["Box Echo(Box p)", 13, "param p: Box"],
      ["h.item =", 2, "field item: Box"],
    ] as const) {
      expect(markdown(hover(index, uri, positionAt(source, needle, offset))?.contents)).toContain(expected);
    }
    const b = state.analysis.symbols.find((symbol) => symbol.kind === "local" && symbol.name === "b")!;
    expect(typeToString(b.type)).toBe("Box");
    expect(effectiveType(b.type)).toBe("Ptr<Box>");
    expect(markdown(hover(index, uri, positionAt(source, "Holder h", 0))?.contents)).toContain("field Box item");
  });

  it("invalidates imported source types and editor signatures through dependency edits and recovery", () => {
    const taskRoot = mkdtempSync(join(tmpdir(), "vela-class-signatures-"));
    const lib = join(taskRoot, "lib");
    const apiPath = join(lib, "api.vl");
    const appUri = pathToFileURL(join(taskRoot, "app.vl")).toString();
    const apiUri = pathToFileURL(apiPath).toString();
    const api = `module api {
      import lib::helper::{Hidden};
      [[visible]] class Service {
        OnAlloc(Hidden p) {}
        [[visible]] Hidden Echo(Hidden p) { ret null; }
      }
      [[visible]] Hidden Make() { ret Init<Hidden>(); }
    }`;
    const app = `module app {
      import lib::api::{Service, Make};
      U0 main() { Service s = Init<Service>(p: Make()); s.Echo(Make()); }
    }`;
    const index = new WorkspaceIndex(resolve("."));
    index.configure([taskRoot], { projectRoot: taskRoot, requireMainDiagnostic: "off" });
    try {
      mkdirSync(lib);
      writeFileSync(join(lib, "helper.vl"), "module helper { [[visible]] class Hidden {} }");
      writeFileSync(apiPath, api);
      index.indexWorkspace();
      index.updateOpenDocument(appUri, app);
      expect(index.get(appUri)?.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)).toEqual([]);
      const call = positionAt(app, "s.Echo(Make())", "s.Echo(".length);
      expect(signatureHelp(index, appUri, call)?.signatures[0]?.label).toBe("Hidden Service.Echo(Hidden p)");
      index.updateOpenDocument(apiUri, api.replaceAll("Hidden p", "Ptr<Ptr<Hidden>> p"), 2);
      expect(index.get(appUri)?.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error).map((diagnostic) => diagnostic.code)).toEqual([
        "vela.sem.initArgType", "vela.sem.argumentType",
      ]);
      expect(signatureHelp(index, appUri, call)?.signatures[0]?.label).toBe("Hidden Service.Echo(Ptr<Ptr<Hidden>> p)");
      index.updateOpenDocument(apiUri, api, 3);
      expect(index.get(appUri)?.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)).toEqual([]);
      expect(signatureHelp(index, appUri, call)?.signatures[0]?.label).toBe("Hidden Service.Echo(Hidden p)");
      const leaked = app.replace("s.Echo(Make());", "Hidden leaked = Make();");
      expect(index.updateOpenDocument(appUri, leaked).analysis.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.sem.unknownType"]);
    } finally {
      rmSync(taskRoot, { recursive: true, force: true });
    }
  });

  it("keeps generated method signatures source-spelled and gives reference returns valid defaults", () => {
    const stubs = `module app {
      class Box {}
      alias Result <- Box;
      alias Number <- I16;
      class Base { Result Echo(Box p) { ret p; } }
      class Child : Base {
      }
      type Contract { skeleton Result Read(Box p); }
      class Impl : Contract {
      }
      Result Missing() {
      }
      Number NumericMissing() {
      }
    }`;
    const { index, uri, state } = fixture(stubs);
    const override = completions(index, uri, positionAt(stubs, "class Child : Base {", "class Child : Base {".length)).find((item) => item.label === "Echo");
    expect(override?.detail).toBe("Override Result Echo(Box p)");
    expect(override?.insertText).toBe("Result Echo(Box p) {\n    ret null;\n}");
    const skeleton = completions(index, uri, positionAt(stubs, "class Impl : Contract {", "class Impl : Contract {".length)).find((item) => item.label === "Read");
    expect(skeleton?.detail).toBe("Implement skeleton Result Read(Box p)");
    expect(skeleton?.insertText).toBe("Result Read(Box p) {\n    ret null;\n}");
    const diagnostics = index.lspDiagnostics(uri);
    const missing = diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.missingReturn");
    expect(missing).toHaveLength(2);
    for (const [diagnostic, expected] of [[missing[0], "ret null;"], [missing[1], "ret 0;"]] as const) {
      const action = codeActions(index, state, [diagnostic!]).find((item) => item.title === "Add missing return statement");
      expect(action?.edit?.changes?.[uri]?.[0]?.newText).toContain(expected);
    }
    const skeletonDiagnostic = diagnostics.find((diagnostic) => diagnostic.code === "vela.sem.missingSkeleton")!;
    const action = codeActions(index, state, [skeletonDiagnostic]).find((item) => item.title === "Implement skeleton method 'Read'");
    expect(action?.edit?.changes?.[uri]?.[0]?.newText).toContain("Result Read(Box p)");
    expect(action?.edit?.changes?.[uri]?.[0]?.newText).toContain("ret null;");
  });

  it("does not offer casts as a substitute for Bool allocation or class references", () => {
    // Bool is the prelude's class (a module's own `class Bool` is another class), so the
    // mismatches come from Bool values and a dereferenced object, as before.
    const unsafe = `module app {
      class Box {}
      alias B <- Box;
      Ptr<Box> wrong() { ret true; }
      U0 take(B p) {}
      U0 main() { Bool b = true; take(false); take(*b); }
    }`;
    const { index, uri, state } = fixture(unsafe);
    const diagnostics = index.lspDiagnostics(uri).filter((diagnostic) => ["vela.sem.argumentType", "vela.sem.incompatibleReturn", "vela.sem.objectValue"].includes(String(diagnostic.code)));
    expect(diagnostics).toHaveLength(3);
    expect(codeActions(index, state, diagnostics).filter((action) => action.title.startsWith("Cast expression"))).toEqual([]);
  });

  it("uses the resolved hidden receiver identity for imported method help and completion", () => {
    const taskRoot = mkdtempSync(join(tmpdir(), "vela-hidden-class-identity-"));
    const lib = join(taskRoot, "lib");
    const appUri = pathToFileURL(join(taskRoot, "app.vl")).toString();
    const app = `module unrelated {
      class Hidden { I16 Wrong(I16 p) { ret p; } I16 Echo(I16 p) { ret p; } }
    }
    module app {
      import lib::api::{Make};
      U0 main() { Make().Echo(Make()); }
    }`;
    const index = new WorkspaceIndex(resolve("."));
    index.configure([taskRoot], { projectRoot: taskRoot, requireMainDiagnostic: "off" });
    try {
      mkdirSync(lib);
      writeFileSync(join(lib, "helper.vl"), "module helper { [[visible]] class Hidden { [[visible]] Hidden Echo(Hidden p) { ret p; } } }");
      writeFileSync(join(lib, "api.vl"), "module api { import lib::helper::{Hidden}; [[visible]] Hidden Make() { ret Init<Hidden>(); } }");
      index.indexWorkspace();
      const state = index.updateOpenDocument(appUri, app);
      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.code === "vela.sem.argumentType" || diagnostic.code === "vela.sem.unknownType")).toEqual([]);
      const help = signatureHelp(index, appUri, positionAt(app, "Make().Echo(Make())", "Make().Echo(".length));
      expect(help?.signatures[0]?.label).toBe("Hidden Hidden.Echo(Hidden p)");
      const items = completions(index, appUri, positionAt(app, "Make().Echo", "Make().".length));
      expect(items.find((item) => item.label === "Echo")?.detail).toBe("Hidden Echo(Hidden p)");
      expect(items.some((item) => item.label === "Wrong")).toBe(false);
    } finally {
      rmSync(taskRoot, { recursive: true, force: true });
    }
  });
});

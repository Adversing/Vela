import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { codeActions, completions, hover, signatureHelp } from "../lsp/features.js";
import { Lexer } from "../vela/lexer.js";
import { typeToString } from "../vela/model.js";
import { parseVela } from "../vela/parser.js";
import { analyzeVela } from "../vela/semantic.js";
import { WorkspaceIndex } from "../workspace/workspaceIndex.js";
import { sourceEnvironment } from "./sourceEnvironment.js";

// PROMPT 3.2: a class-typed declaration holds the object itself; addresses are written Ptr<T> or Ref<T>.
// Every verdict and message below is the compiler's for the same program.

function parse(source: string, uri = "file:///class-parameters.vl") {
  const lexed = new Lexer(source, uri).tokenize();
  return parseVela(source, uri, lexed.tokens, lexed.diagnostics, lexed.allTokens);
}

function analyze(source: string, dependencies: Record<string, string> = {}) {
  return analyzeVela(parse(source), sourceEnvironment(dependencies));
}

function errorMessages(result: ReturnType<typeof analyze>): string[] {
  return result.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error).map((diagnostic) => diagnostic.message);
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

function markdown(value: unknown): string {
  return typeof value === "string" ? value
    : value && typeof value === "object" && "value" in value ? String(value.value) : "";
}

const COPY_HINT = "objects are copied only between the same class";

describe("class-typed declarations", () => {
  it("accepts objects, Ptr and Ref of a class in functions, methods, constructors, fields, assignments and returns", () => {
    const result = analyze(`module app {
      class Box { I16 value; }
      class Holder {
        Box item;
        Ptr<Box> link;
        OnAlloc(Box seed) { item = seed; link = null; }
        Box Echo(Box p) { ret p; }
        Ref<Box> Item() { ret item.Reference(); }
      }
      Ptr<Box> global = null;
      Box Echo(Box p) { ret p; }
      Ref<Box> Pass(Ref<Box> p) { ret p; }
      U0 main() {
        Box b = Init<Box>();
        Ptr<Box> explicit = b.Pointer();
        Holder h = Init<Holder>(seed: b);
        global = Init<Ptr<Box>>();
        h.link = global;
        Box copy = Echo(h.Echo(b));
        Ref<Box> view = Pass(h.Item());
        view.value = copy.value + explicit.value;
        Free(global);
      }
    }`);
    expect(errorMessages(result)).toEqual([]);
    const echo = result.symbols.find((symbol) => symbol.kind === "function" && symbol.name === "Echo")!;
    // A class type is the object, printed by name like the compiler; no hidden pointer.
    expect(echo.type).toMatchObject({ kind: "class", name: "Box" });
    expect(echo.declaredType).toMatchObject({ kind: "NamedType", name: "Box" });
    expect(echo.params?.[0]?.declaredType).toMatchObject({ kind: "NamedType", name: "Box" });
    const pass = result.symbols.find((symbol) => symbol.kind === "function" && symbol.name === "Pass")!;
    expect(typeToString(pass.type)).toBe("Ref<Box>");
  });

  it("keeps explicit pointer depth through aliases of a class and of a pointer", () => {
    const result = analyze(`module app {
      class Box { I16 value; }
      alias C <- Box;
      alias P <- Ptr<Box>;
      alias PP <- Ptr<P>;
      Ptr<Box> global = null;
      U0 one(Ptr<C> p) {}
      U0 two(Ptr<Ptr<Box>> p) { Ptr<Box> b = *p; }
      U0 aliasTwo(Ptr<P> p) {}
      U0 triple(Ptr<PP> p) {}
      U0 main() {
        Box b = Init<Box>();
        one(b.Pointer()); two(&global); aliasTwo(&global);
        two(b.Pointer());
        aliasTwo(b.Pointer());
        one(&global);
        triple(&global);
      }
    }`);
    expect(errorMessages(result)).toEqual([
      "argument 1 of two expects Ptr<Ptr<Box>>, got Ptr<Box>",
      "argument 1 of aliasTwo expects Ptr<P>, got Ptr<Box>",
      "argument 1 of one expects Ptr<C>, got Ptr<Ptr<Box>>",
      "argument 1 of triple expects Ptr<PP>, got Ptr<Ptr<Box>>",
    ]);
    const parameterType = (name: string) => typeToString(result.symbols.find((symbol) => symbol.kind === "function" && symbol.name === name)?.params?.[0]?.type);
    expect(parameterType("two")).toBe("Ptr<Ptr<Box>>");
  });

  it("shows the address of a pointer variable at its real depth even through an alias", () => {
    const result = analyze(`module app {
      class Box {}
      alias Handle <- Ptr<Box>;
      Handle global = null;
      Ptr<Handle> explicit = null;
      U0 one(Ptr<Box> p) {}
      U0 triple(Ptr<Ptr<Ptr<Box>>> p) {}
      U0 main() { one(&global); one(&explicit); triple(&global); }
    }`);
    expect(errorMessages(result)).toEqual([
      "argument 1 of one expects Ptr<Box>, got Ptr<Ptr<Box>>",
      "argument 1 of one expects Ptr<Box>, got Ptr<Ptr<Ptr<Box>>>",
      "argument 1 of triple expects Ptr<Ptr<Ptr<Box>>>, got Ptr<Ptr<Box>>",
    ]);
  });

  it("copies objects only between the same class, and keeps pointers to other classes invalid", () => {
    const result = analyze(`module app {
      class Box {}
      class Child : Box {}
      class Other {}
      U0 take(Box p) {}
      U0 takeChild(Child p) {}
      U0 takePtr(Ptr<Box> p) {}
      U0 main() {
        Box b = Init<Box>(); Child child = Init<Child>(); Other other = Init<Other>();
        takePtr(child.Pointer());
        take(other);
        takeChild(b);
        take(1);
        take(true);
        take(child);
        take(*b);
        takePtr(other.Pointer());
        takePtr(1);
      }
    }`);
    expect(errorMessages(result)).toEqual([
      `argument 1 of take expects Box, got Other: ${COPY_HINT}; use other.Reference() or other.Pointer()`,
      `argument 1 of takeChild expects Child, got Box: ${COPY_HINT}; use b.Reference() or b.Pointer()`,
      "argument 1 of take expects Box, got I16",
      "argument 1 of take expects Box, got B8",
      `argument 1 of take expects Box, got Child: ${COPY_HINT}; use child.Reference() or child.Pointer()`,
      "dereference requires a pointer, got Box",
      "argument 1 of takePtr expects Ptr<Box>, got Ptr<Other>",
      "argument 1 of takePtr expects Ptr<Box>, got I16",
    ]);
  });

  it("reaches methods through objects, pointers, indexing and references, also in a multi-dispatch", () => {
    const result = analyze(`module app {
      class Box {
        I16 value;
        I16 Value() { ret value; }
        U0 Touch() {}
      }
      Ptr<Box> global = null;
      U0 main() {
        Box box = Init<Box>();
        Ptr<Box> p = box.Pointer();
        Ptr<Ptr<Box>> refs = &global;
        Ref<Box> r = box.Reference();
        I16 value = p.Value();
        value += p[0].Value();
        value += (*refs).Value();
        value += refs[0].Value();
        value += r.Value();
        {box, p[0], refs[0], r}.Touch();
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
        Box b = Init<Box>();
        Box c = other;
        b = other;
        Holder holder = Init<Holder>(p: other);
        Ptr<Box> pb = other.Pointer();
      }
    }`);
    const suffix = `${COPY_HINT}; use other.Reference() or other.Pointer()`;
    expect(errorMessages(result)).toEqual([
      `function 'wrong' returns Box, got Other: ${suffix}`,
      `cannot initialise Box from Other: ${suffix}`,
      `cannot assign Other to Box: ${suffix}`,
      `argument 'p' of Init<Holder> expects Box, got Other: ${suffix}`,
      "cannot initialise Ptr<Box> from Ptr<Other>",
    ]);
  });

  it("resolves imported method and constructor private types without exporting their names", () => {
    const dependencies = {
      "pkg::helper": "module helper { [[visible]] class Hidden { I16 value; } }",
      "pkg::api": `module api {
        import pkg::helper::{Hidden};
        alias Handle <- Ptr<Hidden>;
        [[visible]] class Service {
          [[visible]] Handle item;
          OnAlloc(Handle p) { item = p; }
          [[visible]] Handle Echo(Handle p) { ret p; }
          [[visible]] I16 Weigh(Hidden h) { ret 1; }
        }
        [[visible]] Hidden Make() { ret Init<Hidden>(); }
      }`,
    };
    // Public signatures use Hidden; the app reaches them without naming or importing it.
    const source = `module app {
      import pkg::api::{Service, Make};
      U0 main() { Service s = Init<Service>(p: null); s.item = s.Echo(s.item); I16 w = s.Weigh(Make()); }
    }`;
    expect(errorMessages(analyze(source, dependencies))).toEqual([]);
    const leaked = analyze(source.replace("I16 w = s.Weigh(Make());", "Hidden leaked = Make();"), dependencies);
    expect(errorMessages(leaked)).toEqual(["unknown type 'Hidden'"]);
  });

  it("completes recursive class metadata and aliases used by fields before their declaration", () => {
    const result = analyze(`module app {
      class Node { Link next; I16 value; Ptr<Node> Echo(Ptr<Node> p) { ret p; } }
      alias Link <- Ptr<Node>;
      U0 main() { Node node = Init<Node>(); node.next = node.Pointer(); node.next.value = 1; node.Echo(node.Pointer()).value = 2; }
    }`);
    expect(result.diagnostics).toEqual([]);
    // An object field of its own class would make the object infinite.
    const loop = analyze("module app { class Loop { I16 tag; Loop inner; } }");
    expect(errorMessages(loop)).toEqual(["class Loop contains itself; use Ptr<Loop>"]);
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
    expect(errorMessages(result)).toEqual([`argument 1 of Take expects Box, got Box (pkg::left::Box): ${COPY_HINT}`]);
  });

  it("bounds cyclic alias resolution instead of overflowing", () => {
    const result = analyze("module app { alias A <- B; alias B <- A; U0 take(A p) {} }");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({ code: "vela.sem.aliasCycle", message: "cyclic alias involving 'A' and 'B'" });
  }, 2_000);

  it("resolves forward alias chains without losing explicit-pointer provenance", () => {
    const result = analyze(`module app {
      alias A <- B; alias B <- Box;
      alias P <- Q; alias Q <- Ptr<Box>;
      class Box {}
      Ptr<Box> global = null;
      U0 take(Ptr<A> p, Ptr<P> pp) {}
      U0 main() { take(global, &global); take(global, global); }
    }`);
    expect(errorMessages(result)).toEqual(["argument 2 of take expects Ptr<P>, got Ptr<Box>"]);
    expect(result.symbols.find((symbol) => symbol.kind === "function" && symbol.name === "take")?.params?.map((param) => typeToString(param.type))).toEqual(["Ptr<A>", "Ptr<P>"]);
  });

  it("compares override and skeleton signatures semantically while reporting source spelling", () => {
    const result = analyze(`module app {
      class Box {}
      alias Handle <- Ptr<Box>;
      class Base { Ptr<Box> Echo(Ptr<Box> p) { ret p; } }
      class Child : Base { Handle Echo(Handle p) { ret p; } }
      class Wrong : Base { Ptr<Box> Echo(Ptr<Ptr<Box>> p) { ret null; } }
      type Contract { skeleton Handle Read(Handle p); }
      class Implementation : Contract { Ptr<Box> Read(Ptr<Box> p) { ret p; } }
    }`);
    expect(errorMessages(result)).toEqual(["class 'Wrong' method 'Echo' must match inherited signature Ptr<Box>(Ptr<Box>)"]);
  });

  it("autoboxes a value into an object wherever an object is expected, never into a pointer", () => {
    const result = analyze(`module app {
      class Box { I16 held; OnAlloc(I16 value) { held = value; } }
      U0 take(Box p) {}
      U0 takePtr(Ptr<Box> p) {}
      Box make() { ret 5; }
      U0 main() {
        Box b = 4; take(b); take(4); b = 4;
        Box c = make();
        takePtr(4);
      }
    }`);
    expect(errorMessages(result)).toEqual(["argument 1 of takePtr expects Ptr<Box>, got I16"]);
  });

  it("accepts Bool objects built from B8 values across every boundary", () => {
    const result = analyze(`module app {
      import stdlib::types::bool::{Bool};
      class Holder { OnAlloc(Bool p) {} }
      U0 take(Bool p) {}
      Bool make() { ret true; }
      U0 main() {
        Bool b = true;
        take(b);
        take(true); take(1 == 1); b = false;
        Holder h = Init<Holder>(p: true);
        Bool c = make();
      }
    }`);
    expect(result.diagnostics).toEqual([]);
  });

  it("names aliases, Bool and B8 as written in storage diagnostics", () => {
    const result = analyze(`module app {
      import stdlib::types::bool::{Bool};
      class Box {}
      alias Flag <- Bool;
      U0 main() {
        Flag flag = true;
        Box b = Init<Box>();
        Ptr<Bool> raw = 1;
        flag = 1;
        Box c = true;
        b = false;
        B8 bit = 1;
      }
    }`);
    expect(errorMessages(result)).toEqual([
      "cannot initialise Ptr<Bool> from I16",
      "cannot assign I16 to Flag",
      "cannot initialise Box from B8",
      "cannot assign B8 to Box",
      "cannot initialise B8 from I16",
    ]);
  });
});

describe("source-facing class-typed editor types", () => {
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
    // One call form: Init's parameters are those of the class's OnAlloc, written as declared.
    const initHelp = signatureHelp(index, uri, positionAt(source, "seed: b", 6));
    expect(initHelp?.signatures[0]?.label).toBe("Holder Init<Holder>(Box seed)");
    expect(initHelp?.signatures[0]?.parameters?.[0]?.label).toBe("Box seed");
    expect(completions(index, uri, positionAt(source, "seed: b")).find((item) => item.label === "seed")?.detail).toBe("Box seed");
  });

  it("keeps local, parameter and field hovers source-spelled, and a class hover tells size and copyability", () => {
    const { index, uri, state } = fixture(source);
    for (const [needle, offset, expected] of [
      ["Box b =", 4, "local b: Box"],
      ["Box Echo(Box p)", 13, "param p: Box"],
      ["h.item =", 2, "field item: Box"],
    ] as const) {
      expect(markdown(hover(index, uri, positionAt(source, needle, offset))?.contents)).toContain(expected);
    }
    const b = state.analysis.symbols.find((symbol) => symbol.kind === "local" && symbol.name === "b")!;
    expect(b.type).toMatchObject({ kind: "class", name: "Box" });
    const holder = markdown(hover(index, uri, positionAt(source, "Holder h", 0))?.contents);
    // The vtable pointer, then the Box object inline: its own vtable pointer and value.
    expect(holder).toContain("class Holder // size 6, copyable");
    expect(holder).toContain("field Box item // offset 2");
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
        [[visible]] Hidden Echo(Hidden p) { ret p; }
      }
      [[visible]] Hidden Make() { ret Init<Hidden>(); }
    }`;
    const app = `module app {
      import lib::api::{Service, Make};
      U0 main() { Service s = Init<Service>(p: Make()); s.Echo(Make()); }
    }`;
    const index = new WorkspaceIndex(resolve("."));
    index.configure([taskRoot], { projectRoot: taskRoot, requireMainDiagnostic: "off", stdlibPath: resolve("..", "..", "stdlib") });
    const appErrors = () => index.get(appUri)?.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error).map((diagnostic) => diagnostic.message);
    try {
      mkdirSync(lib);
      writeFileSync(join(lib, "helper.vl"), "module helper { [[visible]] class Hidden {} }");
      writeFileSync(apiPath, api);
      index.indexWorkspace();
      index.updateOpenDocument(appUri, app);
      expect(appErrors()).toEqual([]);
      const call = positionAt(app, "s.Echo(Make())", "s.Echo(".length);
      expect(signatureHelp(index, appUri, call)?.signatures[0]?.label).toBe("Hidden Service.Echo(Hidden p)");
      index.updateOpenDocument(apiUri, api.replaceAll("Hidden p", "Ptr<Ptr<Hidden>> p"), 2);
      expect(appErrors()).toEqual([
        "argument 'p' of Init<Service> expects Ptr<Ptr<Hidden>>, got Hidden",
        "argument 1 of Service.Echo expects Ptr<Ptr<Hidden>>, got Hidden",
      ]);
      expect(signatureHelp(index, appUri, call)?.signatures[0]?.label).toBe("Hidden Service.Echo(Ptr<Ptr<Hidden>> p)");
      index.updateOpenDocument(apiUri, api, 3);
      expect(appErrors()).toEqual([]);
      expect(signatureHelp(index, appUri, call)?.signatures[0]?.label).toBe("Hidden Service.Echo(Hidden p)");
      const leaked = app.replace("s.Echo(Make());", "Hidden leaked = Make();");
      expect(index.updateOpenDocument(appUri, leaked).analysis.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["vela.sem.unknownType"]);
    } finally {
      rmSync(taskRoot, { recursive: true, force: true });
    }
  });

  it("keeps generated method signatures source-spelled and gives pointer returns valid defaults", () => {
    const stubs = `module app {
      class Box {}
      alias Result <- Ptr<Box>;
      alias Number <- I16;
      class Base { Result Echo(Box p) { ret null; } }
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
    expect(skeletonDiagnostic.message).toContain("class 'Impl' must implement skeleton method 'Read' from type 'Contract'");
    const action = codeActions(index, state, [skeletonDiagnostic]).find((item) => item.title === "Implement skeleton method 'Read'");
    expect(action?.edit?.changes?.[uri]?.[0]?.newText).toContain("Result Read(Box p)");
    expect(action?.edit?.changes?.[uri]?.[0]?.newText).toContain("ret null;");
  });

  it("does not offer casts between B8 values, objects and pointers", () => {
    const unsafe = `module app {
      import stdlib::types::bool::{Bool};
      class Box {}
      alias B <- Box;
      Ptr<Box> wrong() { ret true; }
      U0 take(B p) {}
      U0 main() { Bool b = true; take(false); take(b); }
    }`;
    const { index, uri, state } = fixture(unsafe);
    const diagnostics = index.lspDiagnostics(uri).filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error);
    expect(diagnostics.map((diagnostic) => String(diagnostic.message).split("\n")[0])).toEqual([
      "function 'wrong' returns Ptr<Box>, got B8",
      "argument 1 of take expects B, got B8",
      `argument 1 of take expects B, got Bool: ${COPY_HINT}; use b.Reference() or b.Pointer()`,
    ]);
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
      U0 main() { Make().Echo(null); }
    }`;
    const index = new WorkspaceIndex(resolve("."));
    index.configure([taskRoot], { projectRoot: taskRoot, requireMainDiagnostic: "off", stdlibPath: resolve("..", "..", "stdlib") });
    try {
      mkdirSync(lib);
      writeFileSync(join(lib, "helper.vl"), "module helper { [[visible]] class Hidden { [[visible]] Ptr<Hidden> Echo(Ptr<Hidden> p) { ret p; } } }");
      writeFileSync(join(lib, "api.vl"), "module api { import lib::helper::{Hidden}; [[visible]] Hidden Make() { ret Init<Hidden>(); } }");
      index.indexWorkspace();
      const state = index.updateOpenDocument(appUri, app);
      expect(state.analysis.diagnostics.filter((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)).toEqual([]);
      const help = signatureHelp(index, appUri, positionAt(app, "Make().Echo(null)", "Make().Echo(".length));
      expect(help?.signatures[0]?.label).toBe("Ptr<Hidden> Hidden.Echo(Ptr<Hidden> p)");
      const items = completions(index, appUri, positionAt(app, "Make().Echo", "Make().".length));
      expect(items.find((item) => item.label === "Echo")?.detail).toBe("Ptr<Hidden> Echo(Ptr<Hidden> p)");
      expect(items.some((item) => item.label === "Wrong")).toBe(false);
    } finally {
      rmSync(taskRoot, { recursive: true, force: true });
    }
  });
});

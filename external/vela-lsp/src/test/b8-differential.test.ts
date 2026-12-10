import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runCompiler } from "../compilerRunner.js";
import { runCpuSimulator } from "../cpuRunner.js";
import { compilerVerdict, conformanceProblems, lspVerdict, mapLimited, velaRoot } from "./conformance.js";
import { findPythonCommand } from "./python.js";

// PROMPT 3.6 and 3.10: B8 is the prelude's primitive of conditions. Under each variant of
// stdlib/core/prelude.vl, in a copied stdlib, compiler and LSP give the same verdict, with the same
// text on the same line, for programs on conditions, short circuit and Print.
const ORIGINAL = readFileSync(join(velaRoot, "stdlib", "core", "prelude.vl"), "utf8");

function replaced(from: string, to: string): string {
  if (!ORIGINAL.includes(from)) throw new Error(`prelude.vl variant did not apply: ${from}`);
  return ORIGINAL.replace(from, to);
}

const VARIANTS: Record<string, string> = {
  original: ORIGINAL,
  "B8 missing": replaced("[[visible]] primitive B8;", ""),
  "B8 private": replaced("[[visible]] primitive B8;", "primitive B8;"),
  "Print missing": replaced("[[intrinsic, visible]] U0 Print<T>(T value);", ""),
  "Print private": replaced("[[intrinsic, visible]] U0 Print<T>(T value);", "[[intrinsic]] U0 Print<T>(T value);"),
};

/** Each program, and the value of `main` the CPU returns when the shipped prelude accepts it. */
const PROGRAMS: Record<string, { source: string; result?: number }> = {
  conditions: {
    result: 10,
    source: `module app {
    I16 main() {
        I16 total = 0;
        for (I16 i = 0; i < 5; i++) {
            if (i % 2 == 0) {
                total += i;
            }
        }
        while (total != 10 && total < 100) {
            total++;
        }
        ret total;
    }
}
`,
  },
  // `false && x` and `true || x` never evaluate x: Touch runs once, for `true && Touch()`.
  "short circuit": {
    result: 111,
    source: `module app {
    I16 calls = 0;

    B8 Touch() {
        calls++;
        ret true;
    }

    I16 main() {
        if (false && Touch()) {
            ret 100;
        }
        if (true || Touch()) {
            calls += 10;
        }
        if (true && Touch()) {
            calls += 100;
        }
        ret calls;
    }
}
`,
  },
  "B8 values and Print": {
    result: 41,
    source: `module app {
    B8 IsSmall(I16 x) {
        ret x < 10;
    }

    I16 main() {
        B8 flag = IsSmall(3);
        B8 other = !flag || 2 > 3;
        Print(flag);
        Print(other == false);
        if (flag && !other) {
            ret Cast<I16>(flag) + 40;
        }
        ret 0;
    }
}
`,
  },
  "integer condition": {
    source: `module app {
    I16 main() {
        I16 count = 1;
        if (count) {
            ret 1;
        }
        ret 0;
    }
}
`,
  },
  "integer short-circuit operand": {
    source: `module app {
    I16 main() {
        if (true && 1) {
            ret 1;
        }
        ret 0;
    }
}
`,
  },
  "B8 arithmetic": {
    source: `module app {
    I16 main() {
        B8 flag = true;
        I16 sum = flag + 1;
        ret sum;
    }
}
`,
  },
  "B8 from an integer": {
    source: `module app {
    I16 main() {
        B8 flag = 1;
        ret 0;
    }
}
`,
  },
  "Cast to B8": {
    source: `module app {
    I16 main() {
        B8 flag = Cast<B8>(1);
        ret 0;
    }
}
`,
  },
};

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function workspace(preludeSource: string, program: string) {
  const root = mkdtempSync(join(tmpdir(), "vela-b8-variant-"));
  roots.push(root);
  cpSync(join(velaRoot, "stdlib"), join(root, "lib", "stdlib"), { recursive: true });
  writeFileSync(join(root, "lib", "stdlib", "core", "prelude.vl"), preludeSource);
  mkdirSync(join(root, "project"));
  writeFileSync(join(root, "project", "main.vl"), program);
  return { entry: join(root, "project", "main.vl"), projectRoot: join(root, "project"), stdlibParent: join(root, "lib") };
}

describe("B8 against the compiler (PROMPT 3.6)", () => {
  it("gives the compiler's verdict for every prelude variant and B8 program", async () => {
    const cases = Object.entries(VARIANTS).flatMap(([variant, prelude]) =>
      Object.entries(PROGRAMS).map(([program, { source }]) => ({ name: `${variant} / ${program}`, variant, program, ...workspace(prelude, source) })));

    const outcomes = await mapLimited(cases, 4, async (testCase) => {
      const compiler = await compilerVerdict(testCase);
      return { name: testCase.name, variant: testCase.variant, program: testCase.program, compiler, problems: conformanceProblems(compiler, lspVerdict(testCase)) };
    });

    expect(outcomes.filter((outcome) => outcome.problems.length > 0)).toEqual([]);
    // The shipped prelude accepts the programs with a result. A private B8 or Print rejects only the
    // programs that name it: conditions and operators still produce B8 without the name.
    const accepted = outcomes.filter((outcome) => outcome.compiler.ok).map((outcome) => outcome.name);
    expect(accepted).toEqual([
      "original / conditions",
      "original / short circuit",
      "original / B8 values and Print",
      "B8 private / conditions",
      "Print private / conditions",
      "Print private / short circuit",
    ]);
    expect(outcomes.find((outcome) => outcome.name === "B8 missing / conditions")?.compiler.message)
      .toBe("stdlib::core::prelude must declare the primitive 'B8'");
  }, 600_000);

  it("runs each accepted program on the CPU", async () => {
    const python = findPythonCommand();
    const cpuRoot = join(velaRoot, "..", "CPU");
    const programs = Object.entries(PROGRAMS).filter(([, { result }]) => result !== undefined);
    const results = await mapLimited(programs, 2, async ([name, { source }]) => {
      const directory = mkdtempSync(join(tmpdir(), "vela-b8-cpu-"));
      roots.push(directory);
      const assembly = join(directory, "main.de1");
      const compiled = await runCompiler(join(directory, "main.vl"), assembly, directory, velaRoot, source, undefined, { pythonCommand: python });
      expect(compiled.ok, `${name}: ${compiled.stderr}`).toBe(true);
      const run = await runCpuSimulator(cpuRoot, assembly, 120_000, undefined, python);
      expect(run.ok, `${name}: ${run.error ?? run.stderr}`).toBe(true);
      return [name, Number(/^\s*R0: (-?\d+)$/mu.exec(run.stdout)?.[1])] as const;
    });
    expect(results).toEqual(programs.map(([name, { result }]) => [name, result]));
  }, 600_000);
});

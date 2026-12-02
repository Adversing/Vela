# Current CPU contract and Vela target migration

Status: design reviewed before implementation on 2026-09-07. The backend is
implemented; final execution and package evidence is recorded in
[`PLAN-current-cpu.md`](../PLAN-current-cpu.md) and its acceptance ledgers.
The producer inventory below records the pre-refactor baseline, including
obsolete names and APIs; it does not describe a retained compatibility path.
The target is the actual sibling CPU checkout, not a compatibility version.

## 1. Verified dependency contract

CPU revision: `098526ed5f822dd41cc9c79d0ea686064a5a6f05`.
Read-only `git status --short` reports only `?? run.py`; that pre-existing file
is not the assembler API and must not be changed. Read `CPU/AGENTS.md`,
`README.md`, `docs/assembly.md`, `docs/isa.md`, `docs/toolchain.md`, the encoder
README, and `docs/architecture.md` (for the final RTL check) before probes.
No board encoding command is part of this work. The final run.py SHA-256 is
`0CD40F36A5339821D681813754DC39BFDB05D508E32829EC62C92C8820C80F80`.

Authoritative implementation surfaces:

| Surface | Actual interface or rule |
| --- | --- |
| Public assembler | `src.cpu.encoder.assemble.assemble(lines: Sequence[str], base_dir: Path | None = None, *, require_instructions=True) -> AssembledProgram` |
| Result | `code_base`, `entry_address`, `words`, `memory_init`, `symbols`; `to_bytes(*, halt_word=True)` emits the complete image |
| Public image adapter | `src.cpu.simulation.runner.assemble_program_image(program_text: str) -> tuple[bytes, dict[str, int]]`; wraps assembly failures as `SimulationError` |
| Public real-RTL runner | `run_snapshot(program_text, mem_start=0, mem_end=255, key_mask=0, max_cycles=..., addr_width=16, data_width=8, *, fast=False)`; returns structured registers, memory, labels and log |
| Private API to stop using | `_assemble_program`; `include_space_main_label` does not exist. No signature probing, retry or shim is allowed |
| File CLI | `python -m src.cpu.encoder.main input.de1`; writes CPU `encoder/out`, so acceptance should prefer the public in-memory API and temporary artifacts |
| Section layout | At most one `space:`, before any executable code or code label. Labels occupy their own lines. `space:` comparison is case-insensitive |
| Entry | Case-insensitive `main` selects the entry; helpers may precede it. Otherwise code starts at `code_base`. `main` is branchable, not a synthetic missing symbol |
| Duplicate rules | Data/code/constants share one exact-case symbol namespace. `name` and `Name` differ, but `main` and `MAIN` are duplicate entry labels |
| Label/data syntax | ASCII `[A-Za-z_][A-Za-z0-9_]*`; `__` reserved. `mmul:` is also reserved for internal data keys, and is not valid ordinary identifier syntax |
| Operand-like names | Case-insensitive R-number, Q-number, A-number namespaces; SP/LR/PC/LE/HEX; valid V/VB integer and F floating spellings are reserved. This includes out-of-range-looking names such as `Q30`, not merely physical Q0-Q7 |
| Built-ins | CPU supplies `NPU_*` constants. User constant/data/code collisions with them are errors |
| Comments | CPU accepts hash comments; quoted hashes are literal. Numeric hash shift prefixes are recognized only in particular lexical shapes. CPU does not accept slash comments |
| Constants | Ordinary integer Operand2 is 0..4095; V-expressions do not widen the field. Floating arithmetic immediates must be F literals, whose pool addresses are also 12-bit |
| Branches | B/BL, including conditions, accept absolute byte addresses 0..1048575. Register or bracketed branch targets are rejected; indirect flow uses MOV PC, register |
| Address materialization | MOV with a bare data or code symbol remains 12-bit. `MOV Rd, =expr` expands for nonnegative data/constant expressions, but code labels cannot be used in that variable-size pseudo-op |
| Shift | LSL/LSR/ASR/ROR encode an immediate 0..31, not a register count. Conditional mnemonics exist; ARM S mnemonics do not |
| Flags | CMP/CMN/TST/TEQ/FCMP set flags. Ordinary arithmetic/shifts do not. No ARM-style S flag-setting interpretation may be invented |

Sources: `CPU/src/cpu/encoder/assemble.py`, `steps/{parser,memory,constants,
prettify,encoder,directives,fp16,npu}.py`, and `simulation/runner.py`.

The assembler reserves four bootstrap bytes, places data starting at address
4, aligns code to four bytes, and advances code addresses using the expansion
length of each instruction. `to_bytes()` adds one four-byte zero halt word.
Vela must emit exactly one boot `main:` and branch to its final end label,
which resolves to that halt word. Heap initialization remains end-address + 4;
do not add a second bootstrap, a second halt, or an assumed code-base offset.

Binary data initializers encode bytes in address order. For Vela 0x1234,
emit `0011010000010010`, yielding bytes 0x34,0x12. MOV/SAVE transfer one byte;
MOVM/SAVEM and stack slots transfer two little-endian bytes on the 16/8 core.
F data initializers already serialize IEEE binary16 little-endian. Strings
are UTF-8 bytes; CPU does not add a NUL to ordinary data strings. Vela adds
exactly one terminator. TEXT creates its own hidden NUL-terminated copy.
Generated CPU data is appended in text, matrix, float order; Vela must not
reimplement this layout or assume source data exhausts the data section.

Negative immediate normalization is operation-specific: ADD/SUB and CMP/CMN
exchange, MOV/MVN use the exact complement transform, ADC/SBC adjust by one.
RSB/MUL/DIV and other unsupported negative operands reject rather than
silently invert an operation. Preserve Vela's signed division/modulo wrappers,
unsigned DIV, and existing negative constant materialization.

## 2. Complete affected syntax and symbol inventory

The inventory includes producers and semantic/optimizer consumers, not just
the names that first fail external assembly.

| Family or syntax | Producers | Consumers and migration obligation |
| --- | --- | --- |
| User function `mod::name`, method `mod::Class.Method`, `mod::Class.OnAlloc`/`OnFree` (full path identities) | `type_checker.py::_declare_member`, `semantic/inheritance.py::_build_vtable` | `main.py` call graph/unique-vcall resolution; inliner; devirtualizer; emitter definitions, direct calls, destructor resolution and vtable initialization. Keep semantic identity, map at emission |
| User global name | `type_checker.py::globals`, `memory_layout.py::_emit_globals`; builder global/address/ASM binding paths | `LOAD_GLOBAL_ADDR`, all load/store/address-of operations, inline ASM global references. Map data roles independently of registers, including globals named R0, V10, MAIN, SPACE and Unicode |
| Boot and main-body labels | `asm_emitter.py::emit`: `main`, `__entry_main`, `__program_end` | Startup BL, final B, heap base. Only boot label is literal `main`; source calls to main target the function body, not initialization |
| Function epilogue | `asm_emitter.py::_emit_function_body`: `name_epilogue` | Must be a private function-scoped identity, not a user-name suffix that can collide with another function |
| IR control labels | `builder.py`: `__if_*`, `__for_*`, `__while_*`, `__not_*`, `__or_*`, `__or_skip_*`, `__logic_*`, `__free_skip_*`, `__cmp_*` | LABEL/BRANCH in register allocator and dead code, inliner renaming, emitter and peephole reference counting |
| Inliner labels | `inliner.py`: `__inl{uid}_...`, `...end` | Cloned labels and branches must remain paired; global `_UID` currently makes repeated compilation nondeterministic |
| Emitter arithmetic labels | `asm_emitter.py::_emit_instr`: `__sdiv_{lhs_neg,neg,pos,done}_*`, `__smod_{zero,lhs_neg,neg,pos,quotient_done,done}_*`, `__umod_{zero,done}_*` | Every branch and definition; allocator scratch preservation remains unchanged |
| Runtime entries | `runtime.py`: `__syscall`, `__vdispatch`, `__malloc`, `__free` | Builder/runtime usage discovery, inliner exclusions, escape analysis, devirtualizer, peephole protected roots, ASM reachability and emission |
| Allocator local labels | `runtime.py`: malloc walk/extend/ext_check/found/split_head/use_whole/unlink_head/use_block/fail/done; free null/find/insert/insert_head/set_head/coalesce/coalesce_prev/done | Treat as runtime-private code identities; never user or inline local identities |
| Runtime data | `memory_layout.py`: `__heap_start`, `__free_list_head`, `__syscall_param`, `__syscall_id` | Runtime loads/stores, boot heap initialization, ASM symbolic access |
| Vtables | `memory_layout.py`, builder: `__vtable_<class>` | LOAD_GLOBAL_ADDR, devirtualizer class tracking, escape analysis/SROA, vtable reservations and initializer pointers |
| Strings | `type_checker.py`, builder and layout: `__str_N` | `string_labels`, pooled data, address loads, inliner exemptions. Do not rewrite text resembling a label |
| Integers and floats | `memory_layout.py`: `__const_N`, `__fp16_N` | Pool pre-scan, emission-time lookup, MOVM operands; byte widths and order remain fixed |
| Inline label definitions and references | Parser raw ASM lines; builder ASM_INLINE | Emitter `_inline_asm_control_flow`, reachability/runtime detection, liveness scans, final ASM emission. Must be block-scoped before assembling a flat program |
| IR-only register markers | Builder `__argN`, inliner `...retval`, strength reduction `__sr_{id(instr)}`, escape analysis `__scalar_*`, allocator `__spill` | These are not assembly symbols. Do not apply CPU naming policy to them or mistake virtual names starting with R for physical registers |
| Data syntax | `memory_layout.py`: `space:`, `name = bits`, `name = F...`, `name = "...\\0"`, `name: N` | Current CPU memory parser; preserve declaration order, widths, reservations and exact decoded bytes |
| Generated instructions | `asm_emitter.py`, runtime and calling convention: MOV/MVN, MOVM/SAVEM, MOV/SAVE memory, ADD/SUB/RSB, AND/ORR/EOR/BIC, MUL/DIV, ABS/MAX/MIN, LSL/LSR/ASR, FADD/FSUB/FMUL/FDIV/FCMP/FMOV, CMP, B/BL and conditions, MOV PC | `peephole.py` may fold immediates, moves, predicates and min/max; current CPU encoder must accept all resulting shapes |
| Source ASM syntax | `lexer.py::_scan_asm_immediate`, parser `_serialize_asm_token` and `_parse_asm` | Keep binding grammar and decoded string/char semantics, source slash comments, numeric hash shifts, shifted Operand2 and supported raw opcodes. This is not a promise to add every current CPU directive or braced pseudo-op to Vela's existing parser |
| Source comments/literals | Lexer, parser literal quoting; optimizer `asm_comments.py`; old `cpu_compat.py` | Remove obsolete hash stripping/hex-escape workaround. Retain quote-aware slash-comment masking where internal emitter/runtime comments still use slash syntax |

Other symbol-sensitive consumers audited: `optimizer/{dead_code,inliner,
devirtualizer,escape_analysis,peephole}.py`, `codegen/register_allocator.py`,
`semantic/type_checker.py`, `semantic/inheritance.py`, `main.py`.
`constant_folder.py` and `strength_reduction.py` are correctness dependencies
for numeric lowering and ASM/call clobbers, not external-label serializers.

Public integration consumers to migrate: `tests/test_cpu_compat.py`,
`tests/test_stdlib_bool_api.py::test_end_to_end`, and `tests/test_cpu_e2e.py`.
The latter currently depends on the untracked CPU/run.py; use public
run_snapshot in an isolated subprocess instead. Production CLI remains
`compile_source`/`src.main.main`; extension compile/run adapters must consume
the new output without altering CPU.

## 3. Single-path replacement design

### Symbol ownership and API

Delete `src/codegen/cpu_compat.py` and remove the `render_cpu_assembly` import,
export and tests for its historical behavior. Add one current-target module,
for example `src/codegen/cpu_target.py`, not a wrapper around the old function.
No version detection, API retry, fallback export or old executable path.

Use a compilation-owned symbol context with explicit roles. A concrete API is
`CpuSymbols.function(logical_name)`, `.data(logical_name)`,
`.runtime(logical_name)`, `.local(owner, logical_name)`,
`.inline_local(block_id, source_name)`, and `.entry()`.
Return the same legal symbol for the same role/key and a different symbol for
every distinct identity. Enumerate declarations in stable program order;
allocate within that order, not set/hash iteration or a process-global counter.
Legal output such as `_vela_f0`, `_vela_d0`, `_vela_r0`, `_vela_l0` is sufficient
when every user definition also goes through this mapper. A user named
`_vela_f0` must be encoded as its own user-function identity, never passed
through because it already looks generated. Keep `main` solely for `.entry()`.

This must happen at role-aware emission sites. A global named R0 is valid Vela
today: its declaration and LOAD_GLOBAL_ADDR must map as data, while the R0
destination and ordinary register operands must stay registers. A regex over
all occurrences of R0 cannot implement this. Do not casefold source symbols;
ASCII output IDs also handle Unicode identifiers without mangling source AST,
diagnostics, LSP names or public class/function identities.

Keep existing internal IR identities (`__malloc`, `__vtable_*`, etc.) as
compiler metadata through semantic passes and optimization. They are not
legacy output or a second backend. Convert them only in explicit codegen
roles, so escape analysis and devirtualization retain their proofs.
`MemoryLayout` and `emit_runtime` accept/use the same symbol context as
`AsmEmitter`; no independently created maps. Vtable data and every initializer
reference use the same context, including inherited destructor/method targets.

Once codegen emits legal target names, update peephole label ownership:
replace the `startswith('__')` orphan-label heuristic with explicit generated
local-label/protected-entry sets supplied by the symbol context (or equivalent
metadata). Keep runtime entries, boot/function entry and end targets protected.
Reference counting must skip literal spans and distinguish instructions from
data, not count words inside TEXT or string initializers as label references.
Any internal string representation used before final emission is not a public
fallback; the one public result is current legal CPU source.

Fix inliner determinism at its source: make UID allocation per compilation
(passed context) or per invocation with a deterministic caller scope. Reserve
existing local names before allocating fresh names. Never simply reset a
module global inside a callable API, which would make concurrent compilation
unsafe. Replace strength-reduction `id(instr)` generated virtual identities
with deterministic local IDs if they influence allocation/output. Test
repeated compilation in one process, fresh subprocesses and interleaved
different programs.

### Inline ASM

Parse a block's code spans with quote/escape awareness after slash-comment
masking. Gather its label definitions before rewriting references. Resolve
local labels by exact source spelling in that block, then a uniquely defined
cross-block inline label, then explicit known compiler/function/data/runtime
identities. Ambiguous cross-block references are errors. Repeated local names in separate
blocks/functions receive distinct identities. Repeated definitions within one
block are a `CodeGenError`, not silently merged; unresolved nonlocal names
remain errors from the current target, not synthesized empty labels.

Do not rewrite mnemonic text, destination/Rn/register slots, immediates,
quoted strings/chars or comment payloads. A symbol-looking literal such as
`"__malloc _vela_f0 R0"` is data. Memory brackets and V-expression identifier
references need semantic resolution, not just bare B/BL operands. Existing
explicit ASM references to `__malloc`, `__free`, `__syscall`, `__vdispatch`,
known global/string/vtable identities bind through the current symbol context;
there must be no emitted illegal alias definition or legacy serializer call.
Register/operand tokens keep their CPU meanings in raw ASM; normal Vela
expressions and ASM variable bindings access source identifiers named R0.

Perform local-scope recognition before reachability/runtime scanning so a
local label resembling a function/runtime name does not pull in an unrelated
body. Parse `loop :` as well as `loop:`: the current parser joins tokens with
spaces, so its actual output uses the former spelling. Track address-taken
function references as well as direct branches, and ensure explicit references
to runtime data such as `__heap_start` request that data's runtime dependency.
Preserve direct ASM BL reachability and LR-saving behavior; MOV PC and
unknown dynamic targets conservatively retain possible functions/runtime.
Do not let scope lowering disable current safe static pruning. Keep bindings
R0..R9 and existing R10/callee-save support, clobbers, stack args and spills.

Normalize supported Vela numeric shift tokens to current `V<decimal>` in
shift-amount positions. This preserves all accepted spacing, binary,
underscore and positive-sign spellings and avoids the current CPU parser's
conditional-hash limitation. Reject out-of-range amounts with a Vela error;
do not reinterpret a hash as a comment. Preserve literal hashes verbatim.
Existing source `LSLS`, `LSLSEQ` and analogous accepted shift spellings need
one explicit source-syntax normalization to the native shift opcode/condition;
`LSLLS` must retain the actual LS condition. Read-only `git show ec7c04e` of
`steps/constants.py`, `steps/encoder.py` and `hdl/executer.sv` establishes that
the old S suffix set instruction bit20, but shifts did not set CPSR flags.
Bit20 instead disambiguated the destination aliases. Exact normalization is:

| Old accepted shift destination with S | Current explicit destination | Source behavior |
| --- | --- | --- |
| R0..R13/SP | Same register | Unchanged; S has no CPSR effect |
| R14/LR/HEX | HEX | Preserve the original source operand, including LR versus HEX |
| R15/PC/LE | LE | Preserve the original source operand; PC/R15 reads LE on this CPU |

Expand a compact two-operand form to three operands **before** rewriting its
destination: `LSLS LR, V1` becomes `LSL HEX, LR, V1`, not `LSL HEX, V1`.
The latter would read HEX and change semantics. Propagate conditions unchanged.
Historical decoding confirmed LSLS=(AL,flag1), LSLSEQ=(EQ,flag1),
LSLLS=(LS,flag0), LSLSLS=(LS,flag1). Current native RTL with LR=7, HEX=3,
LE=5 and an established EQ flag executes `LSLEQ HEX,LR,V1` and
`LSLEQ LE,PC,V1` to HEX=14, LE=10, leaves LR=7 and preserves EQ so R0=42.
These are source spelling conversions in the single current target, not an
old assembler export or a claim of ARM S flag-setting semantics.

### Address and numerical emission

Use a fixed three-word sequence for code pointers (including heap end and
vtable function/destructor pointers):

```text
MOV Rd, V(label >> 4)
LSL Rd, V4
ORR Rd, Rd, V(label & 15)
```

The size is independent of the unknown code address, and the high immediate
rejects addresses >=65536 rather than silently truncating a 16-bit pointer.
This also prevents the classic incorrect `MOV Rd, =code_label` substitution.
Propagate a condition to every word if lowering a predicated address load.
Keep branch operands symbolic B/BL; they already have a 20-bit target field.

For data addresses use current `MOV Rd, =data_symbol` where wide support is
needed, then register-indirect loads/stores. Pool loads and runtime fixed-data
accesses need the same >4095 analysis; an `=data` path for globals alone does
not fix pools placed after a large string. Maintain scratch-register alias
safety and ABI save/restore. Avoid pooling wide integer values merely to load
them through an unencodable high pool address; native MOV=integer is also an
available current-CPU option, provided byte semantics and performance tests
remain intact. Explicit FP pools may be loaded via wide data addresses and
MOVM; inline CPU F literals retain the CPU's documented pool-range error.

The current emitter can produce register-count shifts although the CPU only
supports immediate counts. Strength reduction's constant shift must not rely
on a later peephole accidentally making it encodable. Carry the known amount
into target emission (or track it safely), and add a nonconstant-input multiply
by power-of-two regression. If a genuinely variable shift is part of a
supported IR/API path, lower it to a bounded immediate-shift sequence with
explicit 16-bit behavior; do not emit unsupported `LSL Rd,Rm,Rn` or silently
change the count. Do not add a new source operator under cover of migration.

Preserve division-by-zero=0 and signed modulo dividend sign, byte narrowing
and sign extension, unsigned comparisons, FP16 operations, short circuiting,
argument permutation/recursion, object/vtable layout, allocation/reuse/free
coalescing. Keep current self-addressed MOVM separation until real RTL evidence
justifies changing it. Symbol migration is not authorization to remove it.

## 4. Feature-to-test acceptance matrix

| Preserved feature | Existing evidence to retain | Required new/current-target evidence |
| --- | --- | --- |
| All symbol families and valid source names | `test_semantic.py` flat-collision/reserved-source diagnostics; `test_codegen.py`; integration globals | Public assembly + RTL for R0/V10/Q/A/F names, MAIN/SPACE, case pairs, Unicode and target-prefix lookalikes; deterministic output; code/data/local collisions |
| Literal bytes/comments | Parser literal requoting; `test_cpu_compat.py` literal/hash cases; `test_optimizer_arithmetic.py` masking | Rename test module to current target; literal #, slash text, quotes, backslash-before-hash, NUL, CRLF and Unicode retain exact image bytes; no `# not in output` assertion |
| Inline shifts | Lexer/parser hash-shift tests; compatibility test's full amount/template matrix | Current assembler image equivalence for every existing spelling, conditional shift, S/LS ambiguity; out-of-range failures; RTL shifted value, preserved flags and compact LR/PC-to-HEX/LE destination semantics |
| Inline control flow | `test_bool_performance.py` ASM reachability/runtime/dynamic-control tests | Repeated label in two blocks and two functions, local runtime-looking label, label in quoted literal, direct BL, indirect MOV PC, bindings, output and clobber RTL checks |
| Integers and byte data | `test_optimizer_arithmetic.py`; codegen negative/large constants; integration globals | Actual bytes for 0x1234, -2, 0x8000/0xffff; 8/16-bit loads/stores; signed/unsigned arithmetic, min/max and modulo-by-zero register outcomes |
| Addresses and image layout | Existing constant pool and pointer tests | Labels 4095/4096 and near 65536, high data/pool loads, fixed-width vtable/heap pointers; halt and bootstrap exact; reject pointer overflow |
| FP16 | `test_stdlib_extended.py`, integration FP unary-minus and semantic cast rejection | Register results/payloads for FCONST/global F and FADD/FSUB/FMUL/FDIV/FCMP; no accidental integer-immediate rewrite |
| Calls/loops/short circuit | Integration recursion/argument/loop tests; IR short-circuit tests; allocator tests | Existing factorial RTL=120; real stack args >4, arg permutation=4321, recursive calls and untaken side-effecting RHS |
| Objects/inheritance/getters | Semantic/IR/integration inheritance, init, getter and devirtualization tests | Unchanged polymorphism example returns 0 and prints binary16 94.5 (`0x55E8`); separate integer virtual dispatch returns 91; boxed values=143; inherited destructor and virtual function pointers through current encoding |
| Heap | Existing CPU e2e reuse/coalescing/destructor cases | Destructor=9, reuse=1, coalescing=1; explicit owned heap Bool remains valid after borrowed operand use; static truth values never enter the free list; no lifetime shortcuts |
| Stdlib | `test_stdlib_extended.py`, `test_stdlib_bool_api.py`, import-signature/module-resolver tests | Existing array=33, string=90, matrix=12; complete Bool consumer public-API assemble AND actual run_snapshot R0=3 |
| Public Bool API | Inventory asserts 56 Bool-returning APIs and seven Bool-operand methods; shared-static lifetime docs/tests | Preserve the public surface and payload semantics; predicates return canonical static Bool objects without allocation; explicit Init remains owned and mutable; I8 payload bridge is intentional, not a replacement predicate API |
| Optimizer parity/performance | `test_bool_performance.py`, autobox/optimizer suites | Preserve one-predicate output <1000 lines, single-use inlining bounds, no recursion duplication, masks <=12 for 128 candidates; current assembly acceptance in optimized/unoptimized representative cases |
| Compiler/tooling/errors | `test_main.py`, diagnostics/import suites, extension/LSP integration leaf | Same compile_source arguments/return type and CLI success/failure conventions, no CPU mutation; packaged compiler produces current source and reports real failures |

Existing real-CPU examples additionally require hello=42 and linked_list=30.
Do not replace the matrix with assembly-only success: executing the real CPU
and asserting the exact register/memory outcome is required.

## 5. Migration order and acceptance commands

1. Parent reviews this design and leaf probe evidence before backend edits.
2. Introduce the role-aware symbol context and literal-aware inline tokenizer;
   add collision, scope, determinism and preservation tests first.
3. Thread the context through emitter, memory layout and runtime; cover all
   definitions/references in the inventory. Keep IR optimization identities
   unchanged; make inliner UID allocation deterministic and collision-safe.
4. Replace peephole prefix assumptions with symbol ownership metadata; preserve
   its call/runtime roots and performance constraints.
5. Add native address/shift lowering, with scratch/condition/flag tests. Remove
   obsolete compatibility module and its old import; update only private
   generated-name expectations, not language/RTL assertions.
6. Move assembler/RTL test helpers to public APIs in CPU-root subprocesses;
   remove the dependency on private `_assemble_program` and untracked run.py.
7. Run targeted suites, complete Python suite with Icarus, then parent-owned
   packaged CLI/LSP/extension tests; independently recheck CPU integrity.

From Vela, process-local PowerShell setup and commands:

```powershell
$env:PATH = 'C:/iverilog/bin;' + $env:PATH
$env:PYTHONDONTWRITEBYTECODE = '1'
python -m pytest tests/test_codegen.py tests/test_optimizer_arithmetic.py tests/test_bool_performance.py -q
python -m pytest tests/test_cpu_target.py tests/test_cpu_e2e.py tests/test_stdlib_bool_api.py -q
python -m pytest -q
git -C ../CPU rev-parse HEAD
git -C ../CPU status --short
Get-FileHash ../CPU/run.py -Algorithm SHA256
```

`test_cpu_target.py` replaces the obsolete compatibility tests. Numeric and
calling-convention RTL cases are in `test_cpu_semantics.py`; alias/lifetime
and dispatch regressions are in `test_sroa_regressions.py`. External calls use
`sys.executable -B -c ...`, `cwd=CPU_ROOT`, stdin JSON or temp files, bounded
subprocess timeout, and public `assemble_program_image`/`assemble`/`run_snapshot`.
Use max_cycles on RTL as well as wall timeout. Missing CPU/Icarus in this
configured acceptance environment is a failed prerequisite, not a green skip.

Performance: record output lines/words and assembly image size for
ONE_PREDICATE_SOURCE and END_TO_END_SOURCE in `test_bool_performance.py`;
retain the existing <1000-line and bounded-mask/inline checks. Compare median
of repeated warm compile timings on the same machine with the baseline; flag
>25% regression for investigation, not by weakening correctness. The symbol
pass/tokenization should be linear in emitted text, and the symbol map linear
in definitions. Do not rescan the entire program for every identifier. Native
wide loads may legitimately add words; record that delta and keep image fit,
real-RTL cycle bounds and existing structural performance gates.

## 6. Read-only probes and adversarial review

The probes imported actual CPU modules in a separate `python -B` process;
there was no monkeypatching and no filesystem output. Observed results:

| Probe | Observation |
| --- | --- |
| `message = "# // /* */"`, `MOV R0,"#"` | Accepted; first data byte at4 is35; all slash/hash literal bytes retained |
| `LSL R0,R1,#5` | Accepted |
| `ASRNE R0,R1,#5`, `#+5`, `#1_0` | Rejected after hash comment parsing; native `ASRNE ...,V5` accepted |
| `LSLS ...,V5` versus `LSLLS ...,V5` | S form rejected; LS conditional form accepted |
| `LSL R0,R1,R2` | Rejected; immediate-only shift confirmed |
| Slash comment on MOV | Rejected, not stripped by CPU |
| `name` and `Name`, wrong-case reference | Distinct labels accepted; wrong-case undefined name rejected |
| `main` plus `MAIN` | Duplicate main rejected |
| helper before main | code_base4, entry8; helper is not the entry |
| `__target`, R0, Q30, A99, V10, F1, Unicode code label | Rejected by actual label validator |
| Binary 0x1234 / -2 and F1.5 data | Bytes52,18 /254,255 /0,62, respectively |
| MOV/ADD negative versus RSB negative | MOV/ADD accepted; RSB rejects unsupported negative immediate |
| 4096-byte data reservation and B target | Branch accepted; main4100, target4104 |
| MOV target above4095 | Rejected with 12-bit Operand2 error |
| MOV=code-label | Rejected during instruction sizing |
| MOV=data-label at4100 | Accepted and expanded |
| Fixed high12/low4 code-pointer sequence | Accepted target4096 and65516; rejected target65536 because high immediate=4096 |
| B R0 | Rejected; MOV PC remains the indirect operation |
| Data-only program | Rejected: no instructions |
| Public image API on main MOV R0,V42 | 12-byte image, symbol main4 |
| Historical S suffix/current explicit aliases | Old flag1 did not set CPSR; current native RTL returns R0=42, R14=7, LE=10, HEX=14 for the equivalent alias-preserving program |

Vela-specific read-only probes also demonstrated that R0/Q30/A99/V10/F1,
MAIN/SPACE, Unicode and target-prefix-looking globals currently compile as
source identifiers. Two compilations of a branching inlined function in the
same process produced different `__inl1`/`__inl2` assembly labels. These are
regression requirements, not hypothetical edge cases.

Four audit passes:

1. Contract/inventory: read actual parser/layout/encoder and Vela producer/
   consumer code, not just the failing test assertions.
2. Domain-expert reread: separated 20-bit branches from 12-bit address loads;
   rejected MOV=code-label and a global regex rename as insufficient designs.
3. Defect hunt: probed conditional hashes, S/LS ambiguity, reserved operand
   names, case/Unicode, data order and repeated compilation. Parent's
   high12/low4 refinement makes 16-bit pointer overflow an encoding error.
4. Polish: kept the public API migration explicit, no CPU run.py dependency,
   no legacy export, measurable performance limits and independent parent
   review. The final historical-decoder adversarial check refined S-suffix
   normalization to preserve display-register destinations, then real current
   RTL confirmed the replacement. Recheck this list against implementation;
   do not mark this design as implementation evidence.

Parent explicitly reviewed the entire design and approved role-aware symbols,
inline scopes, source normalization, fixed high12/low4 pointers, public APIs and
deterministic identities on 2026-09-07. The subsequent S-destination nuance was
sent to the parent for the backend contract before finalizing this audit.

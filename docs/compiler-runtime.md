# Vela Implementation Reference

This document describes translation, runtime support, ABI, and target CPU
facts for the current Vela compiler.

## 1. Translation

### Synopsis

```bash
python -m src.main input.vl -o output.de1
```

### Translation Phases

```text
source characters
  -> tokens
  -> abstract syntax tree
  -> semantic analysis
  -> intermediate representation
  -> optimized intermediate representation
  -> current-CPU .de1 assembly with owned target symbols
  -> peephole-optimized .de1 assembly
  -> slash-comment-free .de1 for the current CPU assembler
```

### Description

The compiler parses all modules in the source file, resolves imports, checks
types, lowers to IR, applies optimization passes, and emits textual `.de1`
assembly for the CPU assembler and simulator.

Imported modules that are required for code generation are inserted into the
compilation unit before IR generation.

Semantic analysis moves every loaded file's module tree through the same
phases together: declarations, imports, class and `type` parents, layouts,
signatures, bodies. A phase needs from other modules only what an earlier phase
completed: name lookup, visibility and imports need the declarations; a class
layout needs its parents', laid out in the same step; a call needs the callee's
signature. Imports can therefore form any cycle. A file first reached from a
function body is brought to the signature phase before the body uses it.
Static objects are initialized module by module, the modules loaded later
(the dependencies) first.

`codegen/cpu_target.py` defines the target symbol namespace and lowers inline
assembly source spellings. The emitter, data layout and runtime share one
compilation-owned symbol context. There is one output path; the compiler does
not select an older backend or retry an older assembler API.

## 2. Target Machine

### Parameters

| Item | Value |
| --- | --- |
| Data cell width | 8 bits |
| Register width | 16 bits by default |
| Address width | 16 bits by default |
| Addressable RAM | 64 KB by default |
| Instruction width | 32 bits |
| General registers | R0 through R14 |
| Stack pointer convention | R13, written as `SP` |
| Link register | R14 |
| Program counter | separate register, written as `PC` |

### Instruction Notes

The generated assembly uses the CPU's ARM-like instruction set. Common
instructions include `MOV`, `ADD`, `SUB`, `CMP`, `B`, `BL`, `MOVM`, `SAVEM`,
`SAVE`, `ABS`, `MAX`, `MIN`, and binary16 floating point operations.

The CPU encoding has a 12-bit ordinary immediate operand field and 20-bit
direct branch targets. The code generator uses native wide loads for data
addresses and fixed-size instruction sequences for code pointers. Code-pointer
loads reject addresses outside the 16-bit pointer range. Wide integer constants
use native wide immediate loads. Binary16 constants retain their pooled byte
representation and can be addressed beyond the first 4096 bytes.

Vela inline assembly and its assembly editor accept `//` line comments and
non-nested `/* ... */` block comments. Here `#` is not a comment delimiter;
it is valid only as an optional shift-amount prefix (`LSL R0, R1, #5` or
`ADD R0, R1, R2 LSL #V3`).

The external CPU assembler requires no patches. Vela removes slash comments
and normalizes supported shift amounts to native `V<decimal>` operands.
Quoted hashes remain literal hashes in the output. Existing S-suffixed shift
spellings are lowered to native instructions with the same condition and
special-register destination behavior; they do not acquire ARM-style flag
semantics. The CLI and editor compile, preview and run commands use this same
output. Handwritten CPU assembly follows the CPU project's syntax, including
its `#` comments.

## 3. Program Image

### Layout

```text
space:
    runtime variables
    static initialization control words and object storage, if needed
    user globals
    vtables
    string literals
    integer constant pool
    float constant pool

main:
    optional heap setup
    optional vtable setup
    optional reference-global bindings
    optional static object construction, one object at a time
    BL _vela_f0
    B _vela_end

_vela_f0:
    compiled Vela `main` function

other compiled functions
runtime helpers

_vela_end:
```

### Semantics

Runtime helpers are emitted only if referenced. For example, a program that
does not call `Print` does not include `__syscall`, and a program that does not
allocate does not include `__malloc`.

Static objects occupy the data image, not heap blocks. Startup binds ordinary
globals that reference them, then constructs each object once before Vela
`main`, with write permission restricted to that object. Construction is the
same sequence as for heap objects (see Object Construction). Reading a static
truth value or selecting a predicate result does not allocate heap storage.

Internal compiler entities are identified by full path: a function or
global `mod::sub::Name`, a method `mod::Class.Method`, construction and
destruction hooks `mod::Class.OnAlloc` and `mod::Class.OnFree`, a vtable
`__vtable_mod::Class`, a static object's constructor `__static_init_mod::name`,
and the entry function `main`. Runtime helpers keep their `__malloc`-style
names. These identities are injective: equal names in different modules, a
function `P_M` and a method `P.M`, or `A.B_C` and `A_B.C` never collide.
Emitted symbols use separate numbered function, data, runtime, control-label
and inline-label families. User names
are mapped too, so register-like or Unicode Vela identifiers remain usable
without colliding with CPU operands. Only the boot entry is named `main`;
calls to the Vela `main` function target its body, `_vela_f0`.

The CPU assembler supplies the bootstrap and final halt word. `_vela_end`
points to that halt word, and heap storage starts four bytes after it.

## 4. Calling Convention

### Register Use

| Register | Use |
| --- | --- |
| R0 | first argument and return value |
| R1 through R3 | arguments 2 through 4 |
| R4 through R10 | callee-saved |
| R11 | frame pointer |
| R12 | scratch and virtual dispatch target |
| SP | stack pointer |
| R14 | link register |

### Constraints

Arguments after the fourth are passed on the stack. The caller removes those
stack arguments after the call.

### Function Frame

Non-leaf functions and functions that need spills or callee-saved registers use
a frame with this logical sequence:

```text
push R14
push R11
set R11 = SP
push used callee-saved registers
reserve spill slots
```

Leaf functions with no spills and no callee-saved register use may omit the
frame.

## 5. Data Representation

### Scalars

| Vela type | Storage |
| --- | --- |
| `U8`, `I8`, Bool payloads | 1 byte |
| `U16`, `I16`, `F16` | 2 bytes |
| `Ptr<T>` | 2 bytes |

Multi-byte scalar values are stored little-endian in CPU memory.

A source-visible `Bool` value is a 2-byte object reference, not its 1-byte
payload. Comparisons and logical operators select the canonical static object
reference; raw CPU predicate bits are used only internally for control flow.

### Strings

String literals are emitted as labels in `space:` and are terminated by a zero
byte. Their Vela type is `Ptr<U8>`.

## 6. Object Representation

### Object Layout

```text
offset 0: vtable pointer, 2 bytes
offset 2: first field
offset n: following fields
```

Inherited fields are laid out before fields declared by a child class.

### Object Construction

`Init<T>`, implicit conversions such as `Int n = 5;`, and `[[static]]`
objects share one construction sequence:

1. obtain the storage: `__malloc(class size)` or the static object's data
   label;
2. store the vtable pointer at offset 0;
3. store zero into every field, one ordinary store per field;
4. evaluate the arguments and call the class's effective `OnAlloc`.

Each `OnAlloc` body first evaluates its parent initializer arguments and calls
the parent's effective `OnAlloc`. Calls to an `OnAlloc` chain that does
nothing (empty bodies up to `Storeable`) are omitted. Because the zeroing
stores are plain field stores, a local object that does not escape is still
replaced by scalar registers.

### Static Objects

Module-level `[[static]]` object declarations reserve complete object storage
outside the heap. The canonical `true` and `false` declarations live in
`stdlib/types/bool.vl`; each `Bool` has a 2-byte vtable pointer and a 1-byte `I8`
payload. Their source `Init<Bool>` arguments and `OnAlloc` hook initialize those
objects once at startup, after the required bindings and vtables are ready.
There is no heap allocation when an expression selects a truth object.

Static bindings and initialized object bytes are read-only. The initialization
guard permits writes only within the object currently being constructed, not
within earlier static objects. Ordinary generated writes through aliases or
casts, including overlapping word stores and header writes, trap before
corrupting static storage. The static-write trap terminates the program with
`R0 = 65535` (`0xffff`); it leaves the protected bytes unchanged. Inline assembly
remains explicitly unsafe.

### Vtable Layout

```text
offset 0: class size, 2 bytes
offset 2: OnFree pointer, 2 bytes
offset 4: method slot 0
offset 6: method slot 1
...
```

The OnFree word holds the class's effective `OnFree`: its own, else the
nearest ancestor's. The same value drives `Free` and the `OnFree` chain.

Method slots are ordered from the root down: first the slots of `Storeable`,
then those of each ancestor down to the class itself, where a `type` parent
contributes the skeleton methods of its whole `type` chain, root `type`
first. A method that overrides an inherited one keeps the inherited slot; a
new method takes the next free slot. A `type` therefore has one layout,
`Storeable`'s slots followed by its skeleton slots, shared by every class that
implements it directly or through an ancestor class, and a call through a
`type` reference uses the slot from that layout. Types have no vtable of their
own in the image.

### Virtual Calls

A virtual call loads the object's vtable pointer, reads the selected method
slot, places the target address in `R12`, and branches through the runtime
helper identified internally as `__vdispatch`.

When devirtualization proves the concrete class, the call may be emitted as a
direct `CALL` instead. Because every class of the program is known, a call is
also direct when all classes below the receiver's static class or `type`
share one implementation of the slot.

## 7. Heap Runtime

### Allocation

`Malloc(size)` lowers to `__malloc(size)`. Each heap block has a 4-byte header:

```text
offset 0: block_size, including header
offset 2: next_free
offset 4: user data
```

### Free List

The allocator keeps a free list sorted by address. `__malloc` can split large
free blocks. `__free` reinserts blocks and coalesces adjacent free blocks.

### Object Free

For static storage, `Free(p)` is a safe no-op, including aliases and interior
addresses; it skips both `OnFree` and allocator deallocation. The raw `__free`
path also protects static storage. Static truth results therefore need no
cleanup. An explicit `Init<Bool>(val: ...)` remains an ordinary owned, mutable
heap object. Outside `stdlib/types/bool.vl` the type checker reports a warning
for it (not an error), pointing programs to `true` and `false`.

For a heap object referenced through a class or `type` reference, `Free(p)`
reads the `OnFree` pointer at offset 2 of the object's vtable, calls it, and
then calls `__free`. `OnFree` hooks never deallocate; `Storeable`'s `OnFree`
is empty. Each `OnFree` body ends, on every exit path, with a call to the
parent class's effective `OnFree`; calls to a chain that does nothing are
omitted. `Free` on `Ptr<U0>` or primitive pointers calls `__free` directly.

`Free(null)` returns without doing work.

## 8. Runtime Syscall

### Synopsis

```text
R0 = parameter
R1 = syscall id
BL <emitted symbol for __syscall>
```

### Description

`Print(value)` uses syscall id `1`. The runtime stores the parameter and id in
runtime variables that the CPU runner can inspect.

## 9. Inline Assembly Boundary

### Semantics

Inline assembly blocks are emitted into the instruction stream after input
bindings and before output bindings.

Inline assembly uses `//` and non-nested `/* ... */` comments. The only valid
code use of `#` is the optional shift-amount prefix described above; it never
starts a comment. The compiler normalizes this source syntax when it emits
the final `.de1` for the external CPU assembler.

Labels are local to an inline block when that block defines them. A reference
outside the defining block can bind a uniquely named inline label; multiple
nonlocal definitions are an ambiguity error. Because `::` is not DE1 syntax,
a Vela function or global named in an inline block is a bare name resolved like
any name without prefix in the scope of the enclosing function: an element of
another module must be visible to it (`[[visible]]`) and imported first, and
an ambiguous name is an error.

The type checker resolves every identifier of an operand, `B`/`BL` targets
included, once the labels of all blocks are known. Registers, operand tokens
(`V5`, `VB101`, `V(...)`, shift keywords) and text inside string or character
literals are not identifiers. Every other identifier shall be a label of the
block itself, a label of another block, a runtime symbol (`__malloc`, `__free`,
`__syscall`, `__vdispatch`, `__heap_start`, `__free_list_head`,
`__syscall_param`, `__syscall_id`), or a function or global reachable as a
name without prefix and accessible from the enclosing function. Anything else
is a compile-time error on the block:

```text
error: ASM operand 'coutn' is neither a label of an ASM block, a runtime symbol, nor a function or global visible in this module
help: did you mean 'count'?
error: local variable 'x' cannot be named inside ASM; bind it with [[in]] or [[out]]
error: 'P' is a class; ASM operands can name only functions, globals, labels and runtime symbols
```

Parameters and fields get the local-variable error with their own noun, and
a private element of another module, reached through a `*` import, gets the
usual visibility error. Function, global and runtime references bind to the
same target symbols as generated code. Literal text and register operands are
not renamed.

The register allocator reserves physical registers that inline assembly uses.
If an inline assembly block mentions callee-saved registers, the function frame
preserves them.

### Optimizer Effects

Inline assembly is a conservative boundary. Constant propagation and strength
reduction forget facts about physical registers across it. Escape analysis does
not scalarize functions containing inline assembly.

## 10. Optimization Passes

### Constant Folding

Constant folding replaces IR operations with constants when all inputs are
known. Labels, calls, and inline assembly clear relevant facts.

Signed division truncates toward zero. Signed and unsigned division or modulo
by zero fold to `0`, matching the generated runtime path.

### Strength Reduction

Strength reduction rewrites multiplication by powers of two as shifts and
removes arithmetic identities such as addition by zero.

### Devirtualization

The devirtualizer recognizes objects allocated by `__malloc` and initialized
with a known vtable. A virtual call can become a direct call only when the
receiver's class is known on every reachable incoming path. Conflicting class
facts at branches or loops keep the virtual call. Calls and memory writes that
can change a vtable invalidate those facts.

### Inlining

The inliner can inline functions that:

- have at most 32 IR instructions;
- are not directly recursive;
- do not contain inline assembly;
- are not runtime allocation helpers.

### Escape Analysis and SROA

Escape analysis identifies heap allocations whose pointer value and derived
field addresses do not escape the current function. Proven local objects can
be replaced with scalar virtual registers for their fields. The pass must
account for aliases, control-flow joins, field widths and object lifetimes
before removing allocation, vtable store and free operations. Constructor
effects must be visible through inlining; a constructor name alone does not
justify removing a call.

### Dead Code Elimination

Dead code elimination removes assignments whose results are never read. It
also drops instructions after unconditional return or branch until the next
label.

### Assembly Peephole

The peephole pass operates on emitted assembly text. It:

- removes self moves;
- folds immediates into following instructions where safe;
- collapses simple move chains;
- predicates small branch-over patterns using condition suffixes;
- replaces selected conditional move pairs with `MAX` or `MIN`, retaining the
  comparison flags;
- removes unreferenced compiler-generated labels.

## 11. Diagnostics and Reserved Names

### Reserved Labels

Only the boot entry `main:` and the data section `space:` are spelled
literally in the emitted program; every Vela entity, including a function or
global named `main` in a nested module or named `space`, receives a numbered
symbol. Vela reserves source names beginning with `__` for internal compiler
and runtime identities. The current CPU rejects that prefix in emitted
symbols, so the backend maps those identities to its owned target namespace.

### Common Rejections

The semantic checker rejects:

- unknown types and identifiers;
- duplicate declarations in a module, including a nested module named like
  another declaration;
- an explicit import that names a declaration of the module, or two explicit
  imports of one name;
- a name brought by two `*` imports when it is used;
- an imported file that does not declare exactly one module named like the
  file;
- method calls on primitive values;
- field access on primitive values;
- `U0` variables, parameters, and fields;
- non-Bool conditions;
- address-of applied to locals or parameters;
- integer and `F16` mixed arithmetic;
- casts between `F16` and non-float types.

## 12. Running Output

### Synopsis

```bash
cd ../CPU
python run.py ../Vela/examples/factorial.de1
```

### Description

The CPU runner reads textual `.de1` assembly, runs the simulation, and prints
register values and logs. Vela's automated tests call the current public
`assemble_program_image` and `run_snapshot` APIs in isolated subprocesses.
The end-to-end checks run the real RTL with Icarus and verify registers and
memory. Missing dependencies, cycle exhaustion and wall-clock timeouts fail
these checks; they do not turn into successful skips.

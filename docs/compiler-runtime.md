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

### The Prelude

`stdlib/core/prelude.vl` is loaded for every program, before the user's
files, as an ordinary module. Its `[[visible]]` names form the prelude scope
that every module sees without an import (`language.md` §3). The compiler
knows no name of its own: it holds two tables indexed by full path,

- the primitives, `stdlib::core::prelude::U0` to `B8`, `Ptr` and `Ref`, each
  with its size and representation;
- the intrinsics, `stdlib::core::prelude::Init`, `Cast`, `SizeOf`, `Free` and
  `Print`, each with its check and its lowering;

plus the root class `stdlib::core::storeable::Storeable` and, for `Print`, the
field `ptr` of `stdlib::types::string::String`. A call is lowered as an
intrinsic when its callee's key is in the table and the declaration carries
`[[intrinsic]]`; a local declaration with the same name is an ordinary
declaration. Before checking any program the compiler validates the prelude
against the tables: a missing declaration, a `primitive` it does not know and
an `[[intrinsic]]` it does not implement are errors on the line of the
prelude. `Malloc` is plain Vela; it reaches the allocator through an inline
`BL __malloc`.

### Generic Instances

A generic class or function is checked once, then instantiated for each
distinct list of type arguments a reachable program uses (monomorphization).
Each instance is identified by its key with full paths and becomes its own
class or function:

| Entity | Identity |
| --- | --- |
| class instance | `app::Box<U8>`, `stdlib::types::array::Array<app::P>` |
| method of an instance | `app::Box<U8>.Get` |
| vtable of an instance | `__vtable_app::Box<U8>` |
| function instance | `app::Pick<I16>` |

Identities map to numbered labels like every other name (§3), so the `<`, `>`,
`,` and `::` of a key never reach the assembler. Instances are shared by key
across modules, and only those reachable from `main` are emitted.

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
    user globals and static fields, objects included
    vtables
    string literals
    integer constant pool
    float constant pool

main:
    optional heap setup
    optional vtable setup
    optional BL to the object-globals initializer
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
allocate does not include `__malloc`. Functions, methods and destruction
routines that `main` cannot reach are not emitted, and a vtable is emitted only
when some object of its class is built.

An object global, or a static field, occupies its object size in the data
image. Startup calls the generated function `__init_globals`, which builds
them with their constructors: the globals of a module that another imports
first, and those of one module in declaration order. They are ordinary
writable memory; there is no write protection and no destruction. A program
without object globals has no `__init_globals`.

Internal compiler entities are identified by full path: a function or
global `mod::sub::Name`, a method `mod::Class.Method`, construction and
destruction hooks `mod::Class.OnAlloc` and `mod::Class.OnFree`, the generated
destruction routine `mod::Class.__destroy`, a vtable `__vtable_mod::Class`,
the instances of §1, the object-globals initializer `__init_globals`, and the
entry function `main`. Runtime helpers keep their `__malloc`-style names.
These identities are injective: equal names in different modules, a function
`P_M` and a method `P.M`, or `A.B_C` and `A_B.C` never collide. Emitted
symbols use separate numbered function (`_vela_f<n>`), data (`_vela_d<n>`),
runtime (`_vela_r<n>`), control-label (`_vela_l<n>`) and inline-label
families. User names are mapped too, so register-like or Unicode Vela
identifiers remain usable without colliding with CPU operands. Only the boot
entry is named `main`; calls to the Vela `main` function target its body,
`_vela_f0`.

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

### Objects by Value

Every object-typed value is handled as the address of its object.

- A method receives the address of its object, `self`, as its first argument.
- A **by-value object argument** is a temporary that the caller fills, by a
  copy or by moving a call result into it, and passes by address. The callee
  owns it: it destroys the parameter when it returns, unless it moves it out
  with `ret`.
- A **by-value object result** is written into a destination the caller
  provides. Its address is a hidden argument, the first one, or the second
  after `self` for a method. The callee builds or copies its result there and
  returns the same address in `R0`. `Point p = Make();` passes the address of
  `p` itself; any other use passes a temporary that the caller destroys at the
  end of the statement.
- `Ptr` and `Ref` arguments and results are 16-bit addresses, like primitives.

### Function Frame

Non-leaf functions and functions that need spills, callee-saved registers or
frame objects use a frame with this logical sequence:

```text
push R14
push R11
set R11 = SP
push used callee-saved registers
reserve spill slots and frame objects
```

Object locals and temporaries live in the frame at fixed offsets from `R11`.
Each one has its own slot for the whole function; slots are not reused.

A frame may exceed the 12-bit immediate range of 4095 bytes. A frame size or
an `R11` offset up to 4095 is encoded as an immediate. A larger value is
loaded with a wide load (`MOV Rd, =value`) first:

- the prologue loads the size into `R12`, the scratch register, which holds
  nothing on entry, then runs `SUB SP, SP, R12`; `R0` to `R3` keep the
  arguments;
- the address of a frame slot, a spill slot or a stack argument loads the
  offset into the register that receives the address, then subtracts it
  from `R11` (or adds it), so no other register is used.

The epilogue restores `SP` from `R11` and does not depend on the frame size.
Leaf functions with no spills, no frame objects and no callee-saved register
use may omit the frame. A function whose inline assembly contains `BL` is not
a leaf, and the values it keeps across that block are given callee-saved
registers.

## 5. Data Representation

### Scalars

| Vela type | Storage |
| --- | --- |
| `U8`, `I8` | 1 byte |
| `B8` | 1 byte, `0` or `1` |
| `U16`, `I16`, `F16` | 2 bytes |
| `Ptr<T>`, `Ref<T>` | 2 bytes, an address |

Multi-byte scalar values are stored little-endian in CPU memory.

A `B8` is always `0` or `1`: comparisons materialize it from the CPU flags,
and a condition branches on it directly without a materialized value when the
test is a comparison. `!` is `1 - b`. Widening a `B8` with `Cast` gives `0`
or `1`.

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

Inherited fields are laid out before fields declared by a child class. An
object field is stored in line: its whole object, vtable pointer included, at
its offset. Static fields are not part of the layout.

### Object Construction

`Init<T>`, autoboxing (`Int n = 5;`) and object globals share one
construction sequence:

1. obtain the storage: the destination (a frame slot, a global, a field) or,
   for `Init<Ptr<T>>`, `__malloc(class size)`;
2. store the vtable pointer at offset 0, and at the offset of every object
   field, recursively;
3. store zero into every other field, one ordinary store per field;
4. evaluate the arguments and call the class's effective `OnAlloc`.

Each `OnAlloc` body first evaluates its parent initializer arguments and calls
the parent's effective `OnAlloc`. Calls to an `OnAlloc` chain that does
nothing (empty bodies up to `Storeable`) are omitted. Because the stores are
plain field stores, a heap object that does not escape is replaced by scalar
registers (§10); an object in the frame keeps its slot.

A copy moves the object's bytes from the source to the destination, vtable
included. A move is the same byte transfer from a temporary, after which the
temporary is not destroyed; a call result built directly in its destination
is not moved at all.

### Destruction

For every class whose objects need destruction (it or an ancestor declares
`OnFree`, or an object field needs destruction) the compiler generates the
routine `Class.__destroy(self)`: the class's own `OnFree` body, then the
destruction of the object fields the class declares, in reverse declaration
order, then the parent's destruction. An early `ret;` inside `OnFree` jumps to
the field and parent steps. The routine of a copyable class is not generated:
destroying such an object costs nothing.

The compiler calls it directly when it knows the class: at the end of a scope
for locals, at the end of the statement for temporaries, at the return of a
function for its by-value parameters, and before an assignment overwrites an
object. `Free` calls it through the vtable, so the dynamic class decides.

A temporary built in the right operand of `&&` or `||` is destroyed on that
operand's path, right after the operand's `B8` value is computed and before
the branch on it, so a short-circuited operand destroys nothing. Other
temporaries of the statement are still destroyed at its end.

An assignment through `p[i]`, with `p` a `Ptr` or a `Ref`, overwrites an object
whose class may be a subclass of the static one. When the static class needs
destruction, the compiler calls the destruction word of the object's vtable,
as `Free` does, then copies the new object, vtable included.

### Vtable Layout

```text
offset 0: class size, 2 bytes
offset 2: destruction routine pointer, 2 bytes
offset 4: method slot 0
offset 6: method slot 1
...
```

The destruction word holds `Class.__destroy`. For a class that needs no
destruction it holds a shared routine that only returns, written only when the
program calls a destruction through a vtable.

Method slots are ordered from the root down: first the slots of `Storeable`,
then those of each ancestor down to the class itself, where a `type` parent
contributes the skeleton methods of its whole `type` chain, root `type`
first. A method that overrides an inherited one keeps the inherited slot; a
new method takes the next free slot. Static methods take no slot. A `type`
therefore has one layout, `Storeable`'s slots followed by its skeleton slots,
shared by every class that implements it directly or through an ancestor
class, and a call through a `type` pointer uses the slot from that layout.
Types have no vtable of their own in the image.

### Virtual Calls

A virtual call loads the object's vtable pointer, reads the selected method
slot, places the target address in `R12`, and branches through the runtime
helper identified internally as `__vdispatch`.

A call on an object in an exact place knows the class and is always direct.
Exact places are locals, by-value parameters, globals, static fields,
temporaries and the fields of any object. `p[i]`, with `p` a `Ptr` or a `Ref`,
is not exact: the object may be of a subclass, so a call on it, also as a
target of `{a, b}.M()`, is virtual like a call through `p`. A call through
a `Ptr`, a `Ref` or `p[i]` is direct when devirtualization proves the concrete class,
or when every class below the pointer's static class or `type` shares one
implementation of the slot.

## 7. Heap Runtime

### Allocation

`Malloc(size)` is the prelude function whose inline assembly calls
`__malloc(size)` with the size in `R0` and receives the block address, or `0`,
in `R0`. Each heap block has a 4-byte header:

```text
offset 0: block_size, including header
offset 2: next_free
offset 4: user data
```

`__malloc` returns `0` (`null`) when the request cannot be satisfied: when the
size plus the header wraps around 16 bits, as for a negative `I16` such as
`-4`, or when the block would reach the stack.

### Free List

The allocator keeps a free list sorted by address. `__malloc` can split large
free blocks. `__free` reinserts blocks and coalesces adjacent free blocks.

### Object Free

`Free(p)` with `p` a `Ptr` to a class or a `type` tests `p` for `null`, calls
the destruction word at offset 2 of the object's vtable, and then calls
`__free`. When the object's class is known to need no destruction, only
`__free` is called. `Free` on `Ptr<U0>`, on a pointer to a primitive, or as
`Free<U0>(p)`, calls `__free` directly; `__free` itself returns on `null`.

## 8. Runtime Syscall

### Synopsis

```text
R0 = parameter
R1 = syscall id
BL <emitted symbol for __syscall>
```

### Description

`Print(value)` stores the parameter and the id in the runtime variables
`__syscall_param` and `__syscall_id`, which the CPU runner inspects. The
runtime routine is the same for every id.

| Id | Printed value | Parameter |
| --- | --- | --- |
| 1 | a primitive, `Ptr` or `Ref` | its 16-bit representation: `0` or `1` for a `B8`, the address for a pointer |
| 2 | a `String` or a string literal | the address of its zero-terminated text: the field `ptr` of the `String`, or the literal's label |

For syscall 2 whoever runs the program reads the text in memory at that
address.

## 9. Inline Assembly Boundary

### Semantics

Inline assembly blocks are emitted into the instruction stream after input
bindings and before output bindings. A binding moves one value of up to 16
bits: a primitive, a `Ptr` or a `Ref`; an object cannot be bound.

A function whose inline blocks run straight through may be inlined into its
callers. A block runs straight through when it has no labels and no jumps,
calls only named symbols with `BL`, and does not touch the frame of its
function: no `PUSH` or `POP`, and no `SP`, `LR`, `R13`, `R14` or `R11`. A label
in the block keeps the function out of line. An object whose address, or the
address of one of its fields, is bound to a register is never split into
scalars, because the block may read or write it.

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
preserves them. A block with `BL` reads the argument registers `R0` to `R3`
and clobbers the caller-saved ones, so values live across it get callee-saved
registers and the function saves `R14`.

### Optimizer Effects

Inline assembly is a conservative boundary. Constant propagation and strength
reduction forget facts about physical registers across it. A block is
straight-line when it has no label, no jump other than a `BL` to a named
routine, and no write to `PC`; escape
analysis does not scalarize a function containing any other block, and the
inliner copies only straight-line blocks.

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

A call on an object in an exact place is direct from the start. The devirtualizer
recognizes heap objects allocated by `__malloc` and initialized with a known
vtable. A virtual call can become a direct call only when the
receiver's class is known on every reachable incoming path. Conflicting class
facts at branches or loops keep the virtual call. Calls and memory writes that
can change a vtable invalidate those facts.

### Inlining

The inliner can inline functions that:

- have at most 32 IR instructions;
- are not directly recursive;
- contain only straight-line inline assembly;
- are not runtime allocation helpers.

So `Malloc`, whose body is one `BL __malloc`, is inlined into its callers.

### Escape Analysis and SROA

Escape analysis identifies heap allocations (`Init<Ptr<T>>`, `Malloc`) whose
pointer value and derived field addresses do not escape the current
function. Proven local objects can
be replaced with scalar virtual registers for their fields. The pass must
account for aliases, control-flow joins, field widths and object lifetimes
before removing allocation, vtable store and free operations. Constructor
effects must be visible through inlining; a constructor name alone does not
justify removing a call.

### Dead Code Elimination

Dead code elimination removes assignments whose results are never read,
including those overwritten before any read; the argument registers that a
`BL` in inline assembly reads count as read. It also drops instructions after
an unconditional return or branch until the next label, and a jump to the
label that follows it.

Constant folding also turns indexing by a known zero into the base address,
and a copy of a known integer into an immediate.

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
- conditions that are not `B8`;
- address-of applied to locals, parameters or objects, and `*` on a pointer
  to an object;
- copies of objects that are not copyable, and copies between classes;
- a local address returned, stored outside the locals, or freed;
- `==` between objects;
- integer and `F16` mixed arithmetic;
- casts between `F16` and non-float types, and casts to `B8`.

Generic code is checked once; the errors that depend on the type arguments are
reported where the instance is named (`language.md` §12).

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

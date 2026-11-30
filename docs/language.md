# Vela Language Reference

This document describes the syntax and semantics accepted by the Vela
compiler. 

## 1. Translation Units

### Syntax

```text
program:
    module-declaration+

module-declaration:
    module module-name { module-item* }

module-name:
    identifier
    null

module-item:
    import-declaration
    alias-declaration
    variable-declaration
    function-definition
    class-declaration
    type-declaration
```

### Constraints

Two modules in the same source file shall not have the same module name. A
source file shall begin with a `module` declaration.

The generated assembly namespace is flat. Top-level declarations from the
current module and imported modules shall not produce the same assembly label.
Names beginning with `__` are reserved.

### Semantics

A compiled program shall define a top-level function named `main` in the source
translation unit. Missing `main` is a semantic error. Imported functions named
`main` do not satisfy this entry point requirement.

### Example

```vl
module hello {
    U0 main() {
        Print(42);
        ret;
    }
}
```

## 2. Lexical Elements

### Comments

```vl
// A line comment runs to the end of this line.

/* A block comment may appear inline. */

/* A block comment may also
   span multiple lines. */
```

In Vela source files (`.vl`), a `//` comment runs to the
next line ending or end of file. A `/* ... */` comment may span line endings.
Block comments do not nest: the first `*/` after an opening `/*` closes the
comment, even if another `/*` occurs in its payload. Reaching end of file before
that closing delimiter is a lexical error reported at the opening delimiter.

Comments are lexical trivia and do not affect the program syntax. Comment-like
text inside string and character literals is literal data, and `/` and `/=`
remain operators when they do not begin a comment. The character `#` has no
comment meaning in `.vl`. Outside comments and literals, it is valid only as
an optional shift-amount prefix inside inline `ASM` (for example
`LSL R0, R1, #5` or `ADD R0, R1, R2 LSL #V3`). Other uses, including
`MOV R0, #5`, are lexical errors.

Vela's assembly editor recognizes the same slash comment delimiters in `.de1`
files. The external CPU assembler is maintained separately and accepts `#`
comments. Vela emits slash-comment-free `.de1` and normalizes supported shift
amounts to native `V<decimal>` operands. Hash characters inside literals remain
literal hashes. These output rules preserve shift values and string bytes.

#### Documentation Blocks

A block whose opening delimiter is exactly `/*@docs` carries source
documentation:

```vl
/*@docs
# Add two values

Returns **the sum** $a + b$.
*/
I16 add(I16 a, I16 b) {
    ret a + b;
}
```

A documentation block attaches only to the immediately following documentable
declaration when the gap after `*/` contains whitespace alone. An intervening
ordinary comment, documentation block, or other token breaks that association.
Documentable declarations include functions, class methods, `OnAlloc` and
`OnFree` lifecycle methods, skeleton methods, and other declarations exposed as
documented symbols by tooling. Ordinary `/* ... */` blocks never become source
documentation.

The documentation payload uses Markdown. Tooling normalizes line endings to
`\n`, trims surrounding blank space, removes common indentation, and preserves
Markdown markers. Inline LaTeX may be written between single dollar delimiters,
as in `$a + b$`; escaped delimiters and dollar signs inside Markdown code spans
are not math delimiters. Malformed math remains readable source text rather than
causing a language or compilation error. The compiler accepts documentation
blocks as ordinary trivia with no runtime meaning; documentation-aware tooling
is responsible for association and presentation.

### Identifiers

Identifiers begin with a letter or `_` and continue with letters, digits, or
`_`. Keywords and built-in names listed below are reserved in the positions
where the grammar recognizes them. The name `this` is reserved and invalid;
use `self` for the current object inside class methods. The literal spelling
`null` is additionally accepted in module-name and import-path positions so
the public `stdlib::types::{null}` module remains importable.

### Keywords

```text
alias class else for if import module OnAlloc OnFree ret skeleton type while ASM
```

### Primitive Type Names

```text
U0 U8 I8 U16 I16 F16 Ptr
```

### Built-In Function Names

```text
Malloc Free Init SizeOf Cast Print
```

### Literals

| Form | Type | Notes |
| --- | --- | --- |
| `42`, `1_000` | integer | Decimal with optional single `_` digit separators. |
| `0xFF`, `0x_CA` | integer | Hexadecimal; a single `_` may appear after the prefix or between digits. |
| `0b1010`, `0b_1010` | integer | Binary; a single `_` may appear after the prefix or between digits. |
| `3.14`, `1.`, `1.e2`, `1.0e-2` | `F16` | Binary16 value in the backend; digits may use single `_` separators. |
| `'A'`, `'\n'` | `U8` | Character code shall fit in 0..255. |
| `"text"` | `Ptr<U8>` | Emitted as zero-terminated data; raw newlines are not allowed, use `\n`. |
| `true`, `false` | `Bool` | Shared static objects declared in `stdlib/types/bool.vl`. |
| `null` | `Ptr<U0>` | Assignable to any pointer type. |

The truth spellings `true` and `false` are source-backed identifiers, included
here for reference rather than scalar literal tokens. They follow ordinary
scope resolution. Compiler-generated comparison and logical results always use
the canonical declarations, even if a local declaration shadows either name.

Integer literals shall fit in the 16-bit range accepted by the compiler.
Negative integer literals are parsed as unary `-` applied to a positive
integer literal.

## 3. Imports

### Syntax

```text
import-declaration:
    import package-path::{ import-list } ;

package-path:
    module-name (:: module-name)*

import-list:
    *
    module-name (, module-name)*
```

### Semantics

An import makes top-level declarations from the imported module visible in the
importing module.

Resolution is path based:

```text
import pkg::sub::{mod} -> <project_root>/pkg/sub/mod.vl
```

For `stdlib`, the resolver also searches Vela's bundled `stdlib/` directory.

### Example

```vl
module app {
    import stdlib::{math};
    import stdlib::types::{int, bool};

    I16 main() {
        ret Abs(-5);
    }
}
```

## 4. Types

### Syntax

```text
type-name:
    U0
    U8
    I8
    U16
    I16
    F16
    identifier
    Ptr < type-name >
```

### Primitive Types

| Type | Meaning | Size |
| --- | --- | --- |
| `U0` | no value | 0 bytes |
| `U8` | unsigned 8-bit integer | 1 byte |
| `I8` | signed 8-bit integer | 1 byte |
| `U16` | unsigned 16-bit integer | 2 bytes |
| `I16` | signed 16-bit integer | 2 bytes |
| `F16` | binary16 floating point | 2 bytes |

### Constraints

`U0` shall only appear as a function return type or inside a pointer type such
as `Ptr<U0>`. It shall not be used as the type of a variable, parameter, or
field.

Pointer types are 2 bytes wide. `Ptr<U0>` is the generic pointer type.

When an identifier names a class, its type denotes a pointer to an instance of
that class. The following declarations both store object references:

```vl
Box a = Init<Box>();
Ptr<Box> b = Init<Box>();
```

A parameter declared `Box p` receives that object reference. Passing an
argument does not copy the object or automatically transfer ownership. The
editor displays the declared `Box` spelling; `Ptr<Box>` remains visible when
the declaration explicitly uses it.

Each additional explicit pointer layer is distinct. `Ptr<Ptr<Box>>` points to
a slot containing a `Box` reference, such as the address of a class-typed
global. It cannot accept a `Box` reference directly. Aliases preserve this
distinction: after `alias P <- Ptr<Box>;`, `Ptr<P>` has two pointer levels.

### Type Compatibility

Assignment, arguments, and return statements use these compatibility rules:

- identical types are compatible;
- integer widening is allowed when the target can represent every source
  value;
- `U8` can widen to `I16`;
- `U16` does not implicitly convert to `I16`;
- signed integer values do not implicitly convert to unsigned types;
- `F16` does not implicitly convert to or from integer or pointer types;
- `Ptr<U0>` is compatible with concrete pointer types;
- `null` is compatible with any pointer type;
- Bool is not implicitly compatible with integer types.

### Casts

`Cast<T>(expr)` performs an explicit cast. Casts between `F16` and non-float
types are rejected by the backend.

```vl
U16 raw = 40000;
I16 bits = Cast<I16>(raw);
Ptr<I16> words = Cast<Ptr<I16>>(Malloc(8));
```

## 5. Bool Values

### Semantics

`true` and `false` name the canonical `Bool` objects declared with `[[static]]`
in `stdlib/types/bool.vl`. Their source initializers supply payloads `1` and `0`.
They are real objects with the normal class header and methods, not integer
literals or heap allocations. The resolver loads their canonical module when
boolean syntax needs it; using the `Bool` type name still follows normal import
visibility rules.

Comparisons, `!`, `&&`, and `||` also produce canonical `Bool` object references.
Conditions read a `Bool` object's payload: zero is false and any nonzero value is
true. `&&` and `||` retain short-circuit evaluation. Raw CPU predicate bits are
an internal implementation detail, not a second source-visible Bool type.

Declarations, arguments, assignments, fields, and returns can use these objects
directly, without allocating a wrapper:

```vl
module app {
    import stdlib::types::{bool};

    Bool Invert(Bool value) { ret !value; }
    I16 Read(Bool value) { ret value.ToInt(); }

    I16 main() {
        Bool argument = true;
        argument = Invert(argument);
        I16 result = Read(2 < 3);
        Free(argument); // Safe no-op; static truth objects do not need Free.
        ret result;
    }
}
```

Canonical truth objects are shared, read-only, and valid for the program
lifetime. A local holding one may be rebound, but the static bindings cannot be
reassigned or addressed as writable slots. Direct static-root writes are
rejected. Writes through aliases, fields, returned references, or casts trap at
runtime before changing any static object byte. Re-entering `OnAlloc` on an
initialized static object therefore traps as well. Inline `ASM` remains an
explicit unsafe escape hatch.

`Free` on a static object or an address inside it is a safe no-op: it calls
neither a destructor nor the allocator. This also holds through aliases and
pointer casts. In contrast, an explicit `Init<Bool>(val: 7)` creates an
independent mutable heap object, which its owner must release with `Free`.
Outside `stdlib/types/bool.vl`, the compiler warns about every explicit
`Init<Bool>`: write `Bool flag = true;`, `false`, or a comparison instead.
`Normalize()` returns a shared canonical result without changing that heap
object. `Bool.Equals` and `Bool.Xor` retain raw-payload comparison semantics;
different nonzero payloads are both truthy but compare unequal.

### Constraints

Conditions in `if`, `while`, and `for` shall have the canonical `Bool` class
type.

Integer values are not conditions by themselves.

### Example

```vl
I16 main() {
    I16 x = 10;

    if (x != 0) {
        Print(x);
    }

    ret x;
}
```

Standard-library predicates and logical combinators return shared static
`Bool` objects. No result allocation or cleanup is required, including when a
predicate call appears directly in a condition:

```vl
module app {
    import stdlib::types::{int, bool};

    I16 main() {
        Int n = 0;
        if (n.IsZero()) {
            Print(1);
        }
        Free(n);
        ret 0;
    }
}
```

Logical combinators such as `And` and `Equals` borrow their `Bool` operands and
do not free them. The wrapped `I8` payload remains available explicitly through
`GetValue()`; predicate APIs still return `Bool`, not `I8`.

## 6. Declarations

### Alias Declarations

#### Syntax

```text
alias identifier <- type-name ;
```

#### Example

```vl
alias Word <- I16;
Word count = 3;
```

Module-level aliases may refer to later type or alias declarations in the
same module. Alias cycles are errors. Imported fields and callable signatures
resolve their types in the declaring module; private dependency names do not
become visible to callers merely because a signature uses them.

### Variable Declarations

#### Syntax

```text
variable-declaration:
    type-name identifier ;
    type-name identifier = expression ;
```

#### Constraints

Ordinary global initializers shall be static scalar initializers:

- integer or character literal for integer types;
- float literal for `F16`;
- `null` for pointer types.

Dynamic initialization shall be performed inside a function.

A module-level `[[static]]` object declaration is the explicit exception. Its
initializer must be `Init<ConcreteClass>(...)` with supported static arguments:

```vl
[[static]] Bool true = Init<Bool>(val: 1);
[[static]] Bool false = Init<Bool>(val: 0);
```

These canonical declarations belong to `stdlib/types/bool.vl`. Static storage
contains a complete object, including its vtable pointer. Startup initializes
each object once through its source `OnAlloc`, after its dependencies are
ready. Only the object currently being initialized may be written; subsequent
constructors cannot overwrite an already initialized static object. Static
bindings and initialized object bytes are read-only for the program lifetime.

#### Semantics

Local variables without an initializer are initialized to zero. A local
variable shall not duplicate another name in the same scope.

#### Example

```vl
module globals {
    I16 counter = 0;
    U8 letter = 'A';
    Ptr<I16> ptr = null;
}
```

## 7. Functions

### Syntax

```text
function-definition:
    type-name identifier ( parameter-list? ) block

parameter-list:
    parameter (, parameter)*

parameter:
    type-name identifier
```

### Constraints

Parameter names shall be unique within one function. Parameters shall not have
type `U0`.

A non-`U0` function shall return a compatible value on all paths recognized by
the checker.

### Semantics

Function names are visible throughout the module after the compiler registers
top-level declarations. A function can refer to a global variable or class type
declared later in the same module.

### Example

```vl
I16 add(I16 a, I16 b) {
    ret a + b;
}

U0 printSum(I16 a, I16 b) {
    Print(add(a, b));
    ret;
}
```

## 8. Statements

### Syntax

```text
statement:
    variable-declaration
    expression ;
    assignment ;
    ret expression? ;
    if ( expression ) block else? block?
    while ( expression ) block
    for ( for-init expression ; expression ) block
    Free ( expression ) ;
    Print ( expression ) ;
    asm-block
```

### Expression Statements

An expression statement evaluates its expression and discards the value. The
compiler warns when that value is lost:

- a call, `Init<T>`, or `Malloc` whose type is not `U0` reports
  `return value of Persona.GetNome() is ignored` (the name is the callee's);
- an expression with no call, `Init`, `Malloc`, or `++`/`--` anywhere inside it,
  such as `x + 1;` or `x;`, reports `statement has no effect`.

```vl
mario.GetNome();          // warning: the String result is discarded
String nome = mario.GetNome();
mario.Saluta();           // U0 method: no warning
```

### Return

`ret;` is valid in `U0` functions. `ret expression;` returns a value from a
non-`U0` function.

### Selection

The condition of `if` shall be an object of the canonical `Bool` class.

```vl
if (x > 0) {
    Print(x);
} else {
    Print(0);
}
```

### Iteration

The conditions of `while` and `for` shall be objects of the canonical `Bool`
class.

```vl
while (i < 10) {
    i++;
}

for (I16 i = 0; i < n; i++) {
    sum += i;
}
```

Every function body and every `if`, `else`, `while`, and `for` body introduces
a lexical scope. A variable declared in one of these bodies is not visible
after the body closes. A variable declared by a `for` initializer is visible
in the loop condition, increment expression, and body, but not after the loop.
An inner scope may shadow a name from an enclosing scope.

### Assignment

An assignment target shall be a variable, field, dereference, or indexed
element. The supported assignment operators are:

```text
= += -= *= /=
```

## 9. Expressions

### Operator Precedence

From lowest to highest:

| Level | Operators |
| --- | --- |
| 1 | `||` |
| 2 | `&&` |
| 3 | `==`, `!=` |
| 4 | `<`, `>`, `<=`, `>=` |
| 5 | `+`, `-` |
| 6 | `*`, `/`, `%` |
| 7 | unary `!`, `-`, `*`, `&` |
| 8 | postfix `.`, `[]`, `++`, `--` |

### Arithmetic

Operands of `+`, `-`, `*`, `/`, and `%` shall be numeric. `%` shall only be
used with integer operands. Mixed integer and `F16` arithmetic is rejected.

### Logical Operators

Operands of `&&`, `||`, and `!` shall be objects of the canonical `Bool` class.
Their results are shared static `Bool` references. `&&` and `||` preserve
short-circuit evaluation.

### Comparisons

Ordered comparisons are defined for integer values and for `F16` values.
Equality is also defined for compatible pointer values.

For `Bool` operands, `==` and `!=` compare the wrapped `I8` payloads, not object
identity. Distinct nonzero payloads compare unequal even though both are truthy.
Every comparison produces a shared canonical `Bool` object reference.

### Postfix Update

`x++` and `x--` require an assignable integer target. The expression evaluates
to the old value and writes back the updated value.

## 10. Pointers

### Syntax

```text
dereference-expression:
    * expression

address-expression:
    & expression

index-expression:
    expression [ expression ]
```

### Constraints

The operand of `*` shall be a pointer to a concrete type. `Ptr<U0>` shall be
cast before dereference.

The operand of `&` shall be addressable by the backend. Addressable forms are
globals, fields, dereferences, and indexed elements. Locals and parameters are
not addressable.

The object operand of `[]` shall be a pointer. The index shall be an integer.

### Semantics

Pointer indexing scales by the pointed type size. `Ptr<U8>` indexes bytes.
`Ptr<I16>` indexes 16-bit elements.

### Example

```vl
I16 global = 7;

I16 main() {
    Ptr<I16> p = &global;
    p[0] = p[0] + 1;
    ret *p;
}
```

## 11. Built-In Operations

### Malloc

#### Synopsis

```vl
Ptr<U0> Malloc(integer-size)
```

#### Constraints

The size expression shall have integer type. A literal size shall be
non-negative.

### Free

#### Synopsis

```vl
Free(pointer-expression);
```

#### Semantics

`Free(null)` has no effect. Freeing static object storage, including aliases
and interior addresses, also has no effect and skips both `OnFree` and raw
deallocation. For a heap object with class pointer type, the resolved `OnFree`
path is called before raw deallocation.

### Init

#### Syntax

```text
Init < class-name > ( named-argument-list? )

named-argument:
    identifier : expression
```

#### Constraints

The argument names and order shall match the parameters of `OnAlloc`. If the
class has no `OnAlloc` or `OnAlloc` is defined with no parameters, the argument list shall be empty.

#### Example

```vl
class Point {
    I16 x;
    I16 y;
    OnAlloc(I16 x0, I16 y0) { x = x0; y = y0; }
}

Point p = Init<Point>(x0: 3, y0: 4);
Free(p);
```

### SizeOf

```vl
I16 s = SizeOf(Ptr<I16>);
```

`SizeOf(T)` returns the size of `T` in bytes as `U16`.

### Print

`Print(value);` accepts one expression and lowers to the runtime syscall.

## 12. Classes

### Syntax

```text
class-declaration:
    class identifier class-parent? { class-member* }

class-parent:
    : identifier

class-member:
    field-declaration
    method-definition
    OnAlloc ( parameter-list? ) block
    OnFree block
    OnFree ( ) block
```

### Constraints

Class field names shall be unique across inherited and local fields. Method
names shall be unique within a class. An override shall keep the same return
type and parameter types as the inherited method.

A class shall not explicitly extend `Storeable`; parentless classes receive it
implicitly.

### Semantics

Class values are object references. Inside methods and `OnAlloc` or `OnFree`,
field names may be used directly. The name `self` refers to the current object.
Class fields, method parameters, and local variables cannot be named `self`.

`OnAlloc` is called by `Init<T>`. `OnFree` is called by `Free` for class
pointers.

### Example

```vl
class Counter {
    [[get, set]] I16 value;

    OnAlloc(I16 initial) {
        value = initial;
    }

    I16 Inc() {
        value++;
        ret value;
    }
}
```

## 13. Type Declarations

### Syntax

```text
type-declaration:
    type identifier type-parent? { skeleton-method* }

skeleton-method:
    skeleton type-name identifier ( parameter-list? ) ;
```

### Semantics

A `type` declares an interface-like method set and vtable slots. A class that
extends a `type` shall implement every skeleton method with the exact
signature.

### Example

```vl
type Shape {
    skeleton I16 Area();
}

class Square : Shape {
    I16 side;
    OnAlloc(I16 s) { side = s; }
    I16 Area() { ret side * side; }
}
```

## 14. Field Tags

### Syntax

```text
tagged-field:
    [[ tag-list ]] type-name identifier ;

tag-list:
    identifier (, identifier)*
```

### Semantics

The recognized code-generating tags are `get` and `set`.

For a field named `value`, `[[get]]` generates `GetValue()`, and `[[set]]`
generates `SetValue(T value)`. A collision with an explicitly declared method
is an error.

The standard library also uses `visible` as metadata. The current compiler
does not generate code for `visible`.

## 15. Multi-Dispatch

### Syntax

```text
{ target-list } . identifier ( argument-list? )
```

### Constraints

Every target shall be a class value or class pointer that has the named
method. The arguments shall match that method's parameter list.

### Semantics

The same method call is emitted for each target. The expression type is `U0`.

## 16. Inline Assembly

### Syntax

```text
ASM ( asm-binding-list? ) { assembly-lines }

asm-binding:
    [[ in ]] register = identifier ;
    [[ out ]] register = identifier ;
```

### Constraints

Binding registers shall be `R0` through `R9`. Binding variables shall name
visible variables or parameters. Bindings appear only in the parenthesized
list: tag syntax such as `[[in]]` inside the raw body is an error.

The raw body follows DE1 syntax. Its comments use `//` and `/* ... */`, never
`#`. The optional `#` prefix is accepted for shift amounts in shift
pseudo-instructions and barrel-shifted operands, including `#5`, `#V5`, and
`#VB101`. The amount keeps the CPU grammar's optional sign and digit
separators, so spellings such as `#V+5` and `#VB0_101` also survive inline-ASM
compilation; the CPU still enforces the valid shift range. It is not a general
immediate prefix: `MOV R0, #5` is invalid.

### Semantics

Input bindings copy Vela values into CPU registers before the raw assembly
body. Output bindings copy CPU registers back into Vela variables after the
body.

An inline label resolves within its defining block first. Other blocks can
reference a uniquely named inline label; an ambiguous nonlocal reference is
an error. Reusing a local label in separate blocks does not create a target
symbol collision. These label rules apply to every block in the program,
including blocks that are never executed. Existing S-suffixed shift
spellings retain their condition and special-register behavior through
normalization to current CPU syntax.

### Example

```vl
I16 absAsm(I16 x) {
    I16 out = 0;
    ASM(
        [[in]] R0 = x;
        [[out]] R0 = out;
    ) {
        ABS R0, R0
    }
    ret out;
}
```

## 17. Implementation Limits

- Generated assembly labels are flat.
- `main`, `space`, and names beginning with `__` are reserved.
- Memory management is manual.
- Pointer indexing has no bounds checks.
- Primitive values do not have fields or methods.
- The exposed generic forms are `Ptr<T>`, `Init<T>`, `SizeOf(T)`, and
  `Cast<T>(expr)`.

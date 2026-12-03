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
    module-declaration
    alias-declaration
    variable-declaration
    function-definition
    class-declaration
    type-declaration
```

### Constraints

Two top-level modules in the same source file shall not have the same module
name. A source file shall begin with a `module` declaration. Modules may be
nested (section 3). Declarations whose names begin with `__` are reserved.

Every class, `type`, function, global and method is identified by its full
path (`app::geo::Point`, `app::geo::Point.Scale`), so equal names in
different modules, a function `P_M` next to a method `P.M`, or a function
named `space` never collide; the emitted CPU labels are numbered by the
compiler and never spell source names.

### Semantics

The entry point is the function `main` declared directly in a top-level module
of the source file being compiled; exactly one shall exist. Missing `main` is a
semantic error. A `main` in a nested or imported module is an ordinary
function.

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
`null` is additionally accepted as a module name and as a path segment, so
the public `stdlib::types::null` module remains reachable
(`import stdlib::types::{null};`, `stdlib::types::null::NULL`). Alone, `null`
is always the literal.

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

## 3. Modules, Paths and Imports

### Syntax

```text
qualified-name:
    identifier (:: identifier)*

import-declaration:
    import import-tree ;

import-tree:
    path
    path :: *
    path :: { import-list }

import-list:
    import-item (, import-item)* ,?

import-item:
    import-tree
    *

path:
    identifier (:: identifier)*
```

A path segment may also be `null`, the name of the `stdlib::types::null`
module. `pkg::{*}` and `pkg::*` are equivalent.

### Modules as Namespaces

A module is a namespace. It contains imports, nested modules, classes, `type`
declarations, aliases, functions and global variables. A module is neither a
value nor a type and cannot be instantiated. Classes contain no modules and no
classes.

`::` reaches into modules; `.` reaches fields and methods of objects. A
qualified name `a::b::Name` may appear wherever a name may appear: calls
(`geo::Area()`), globals (`geo::count`), types (`geo::Point p`,
`Ptr<geo::Point>`, `alias P <- geo::Point;`, a class parent
`class C : geo::Base`), `Init<geo::Point>`, `Cast<geo::Point>` and
`SizeOf(geo::Point)`. `geo.Area()` is an error that suggests `geo::Area()`.
`Point::x` and `Point::Method()` are errors: classes are not namespaces and
there are no static methods.

Within one module, a nested module shall not have the name of a class, `type`,
alias, function or global of that module. Declarations with the same name in
different modules are distinct.

### Name Lookup

A name without prefix is looked up from the innermost scope outwards: locals
and parameters, the fields of the current class, the current module, the
modules enclosing it from the nearest to the farthest, and finally the prelude.
A name found at one level hides the same name at outer levels, so a nested
module uses, without prefix, what the modules around it declare or import.

The first segment of a path is looked up, in order: with the lookup above;
among the top-level modules of the same source file; among the folders and
files of the project roots and of the standard library. The following segments
descend into folders, then into the file, then into nested modules, down to
the element:

```text
pkg::sub::mod::Name -> <root>/pkg/sub/mod.vl, module mod, element Name
```

A path that starts at a root works without an import, for example
`stdlib::math::Abs(-5)`. A file reached by a path shall declare exactly one
top-level module, named like the file; otherwise the program is rejected.

### Imports

- A path that ends on a module brings the module's name into scope:
  `import pkg::{geo};` lets you write `geo::Area()`.
- A path that ends on an element (function, global, class, `type`, alias)
  brings that element into scope without prefix: `import pkg::geo::{Area};`
  lets you write `Area()`.
- `path::*` brings every element of the module `path` that the importing
  module may access (see Visibility) into scope; when `path` is a folder, it
  brings the modules of its files.

Imports are allowed in every module, nested ones included. An import applies
to the module that declares it and, through name lookup, to the modules nested
inside it.

Within one module, its declarations and its explicit imports take precedence
over the names brought by its `*` imports. Two explicit imports of different
elements with the same name, or an explicit import with the name of a
declaration of the module, are errors reported on the import. Two `*` imports
that bring the same name are an error only when that name is used without
prefix and the lookup reaches that module.

Imports may form any cycle: between files, between the modules of one file and
through nested modules, with paths, elements or `*`. Two modules may import each
other, use each other's classes as field, parameter and return types, call each
other's functions, and extend each other's classes. A program is rejected only
for a cycle between declarations: an alias that names itself through other
aliases, or a class or `type` that is its own ancestor. The error names the
declarations of the cycle and does not depend on the order of the imports or on
the module from which the cycle is reached.

### Visibility

Every declaration is private to the module that declares it: fields, methods,
functions, globals, classes, `type` declarations, aliases and nested modules.
The module is the `module name { ... }` declaration, not the file. A private
declaration is accessible in its module and in every module nested in it, at
any depth: a nested module sees the private declarations of the modules around
it, and a module does not see those of the modules nested in it. Within a
module, the private fields and methods of every class of that module are
accessible.

The tag `[[visible]]` makes a declaration accessible from every module, both
through an import and through a path. Top-level modules, of an imported file
or of the entry file, are always accessible; a nested module is private
unless it is tagged `[[visible]]`. A private element cannot be imported, is
not brought by `*`, and cannot be reached with a path from a module that
cannot access it:

```text
error: 'lib::hidden' is private to module 'pkg::lib'
help: mark it [[visible]] in module pkg::lib
```

Members follow these rules:

- a field tagged `[[visible]]` without `get` or `set` can be read and written
  from every module; with `get`/`set`, `[[visible]]` applies to the generated
  accessors, and the field itself stays private (see Tags, §14);
- a method tagged `[[visible]]` can be called from every module; so can a
  method that implements a skeleton of a visible `type`, or that overrides a
  public method of an ancestor, even without the tag;
- the skeleton methods of a `type` have the visibility of the `type`;
- `OnAlloc` and `OnFree` follow the visibility of their class, and
  `Init<T>` from another module requires `T` to be visible;
- a subclass in another module does not see the private fields and methods of
  its ancestors, neither with `self.` nor by bare name, and it shall not
  declare a method with the name of an ancestor's private method it cannot
  see, which would otherwise take over that method's vtable slot.

A public signature may use private types of its module: the caller can pass
and receive such values, but cannot name the private types (see Alias
Declarations).

```vl
module app {
    module shapes {
        [[visible]] class Square {
            I16 side;                  // private to app::shapes
            [[visible, get]] I16 area; // GetArea() is public, area is not
            OnAlloc(I16 s) { side = s; area = s * s; }
            [[visible]] I16 Side() { ret side; }
        }
    }

    I16 main() {
        shapes::Square s = Init<shapes::Square>(s: 3);
        ret s.Side() + s.GetArea();
    }
}
```

`main` reaches `shapes` because the nested module is declared in `app`, and
`Square`, `Side` and `GetArea` because they are visible.

### Prelude

`true`, `false`, `Bool`, `Int`, `Char`, `Float`, `String`, `Array`, `Matrix`,
`NULL` and `Storeable` are available in every module without import and
without prefix. The module declaring one of them is loaded only when one of its
names is used, so a program that uses none of them generates no code for them.
A declaration or import with the same name takes precedence over the prelude.
Comparisons and logical operators always produce the canonical
`stdlib::types::bool::Bool`, even where a local class named `Bool` exists.
`math` and the rest of the standard library are not in the prelude.

### Example

```vl
module app {
    import stdlib::math::{Abs, Max};

    module util {
        [[visible]] I16 Twice(I16 value) { ret Max(value, 0) * 2; }
    }

    I16 main() {
        ret util::Twice(Abs(-5)) + stdlib::math::Min(1, 2);
    }
}
```

An import tree can group several paths:

```text
import pkg::{
    geo::{Area, Point},
    other,
    shapes::round::{Circle, Ellipse},
};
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

When an identifier names a class or a `type`, its type denotes a pointer to an
object of that class, or of a class that implements that `type`. The following
declarations both store object references:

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

Initialization, assignment, arguments, return statements and the `==`/`!=`
comparisons use these compatibility rules:

- identical types are compatible;
- integer widening is allowed when the target can represent every source
  value;
- `U8` can widen to `I16`;
- `U16` does not implicitly convert to `I16`;
- signed integer values do not implicitly convert to unsigned types;
- `F16` does not implicitly convert to or from integer or pointer types;
- a reference to a class converts implicitly to a reference to any of its
  ancestor classes, to the `type` it or an ancestor extends, and to the types
  that `type` extends (upcast);
- the conversion from an ancestor to a descendant (downcast), and between
  unrelated classes, requires `Cast`;
- covariance applies only at the object-reference level: `Derived` and
  `Ptr<Derived>` convert to `Base`, but `Ptr<Ptr<Derived>>` does not convert
  to `Ptr<Ptr<Base>>`;
- `Ptr<U0>` converts implicitly to and from pointers to non-object types
  (`Ptr<I16> p = Malloc(4);`), and an object reference converts implicitly to
  `Ptr<U0>`; a `Ptr<U0>` value becomes an object reference only through
  `Cast`;
- the `null` literal is compatible with any pointer type and object
  reference;
- Bool is not implicitly compatible with integer types.

```vl
class Base {}
class Derived : Base {}

U0 Use(Base b) {}

I16 main() {
    Derived d = Init<Derived>();
    Base b = d;                  // upcast
    Use(d);                      // upcast
    Derived back = Cast<Derived>(b);
    Ptr<U0> raw = d;
    Base again = Cast<Base>(raw);
    Free(d);
    ret 0;
}
```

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
become visible to callers merely because a signature uses them. A public
(`[[visible]]`) signature may use private types of its module.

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

#### Object Copy

Dereferencing an object reference (`*x` where `x` is a `Box`) denotes the
object itself. Such an expression is valid only as a method receiver and on
either side of the copy assignment:

```vl
class Box { I16 a; }

I16 main() {
    Box x = Init<Box>();
    Box y = Init<Box>();
    x.a = 5;
    *y = *x;      // copies every field; y.a == 5
    Free(x);
    Free(y);
    ret 0;
}
```

`*y = *x;` copies every field byte, from offset 2 to the class size, of the
object `x` refers to into the object `y` refers to. The vtable pointer is not
copied. Both references shall have the same static class; references to
different classes are rejected even when one inherits from the other (no
slicing), and references to a `type` are rejected because a `type` has no
fields. The size is that of the static class: the dynamic classes of the
objects are not checked at run time, as with `Cast`. The copy is ordinary
field loads and stores, so writing into a static object through an alias
traps like any other write; naming a static object directly as the
destination (`*true = *h;`) is a compile-time error.

An object expression used anywhere else (argument, initializer, `ret`,
operand) is an error: objects are used by reference.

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

#### Semantics

`Malloc` returns uninitialized memory: its bytes keep whatever the heap block
held before. Only `Init<T>` zeroes object fields.

### Free

#### Synopsis

```vl
Free(pointer-expression);
```

#### Semantics

`Free(null)` has no effect. Freeing static object storage, including aliases
and interior addresses, also has no effect and skips both `OnFree` and raw
deallocation. For any other object reference (a class or `type` reference),
`Free` calls the `OnFree` stored in the object's vtable, so the dynamic class
decides which hook runs, and then releases the memory. `OnFree` hooks never
deallocate. `Free` on `Ptr<U0>` or on a pointer to a primitive type is a raw
deallocation without hooks.

### Init

#### Syntax

```text
Init < class-name > ( named-argument-list? )

named-argument:
    identifier : expression
```

#### Constraints

The argument names and order shall match the parameters of the class's
effective `OnAlloc` (see §12). If that `OnAlloc` has no parameters, the
argument list shall be empty.

#### Semantics

`Init<T>(...)` allocates the object, writes its vtable pointer, sets every
field byte (offset 2 up to the class size) to zero, evaluates the arguments,
and then runs the `OnAlloc` chain of `T`. Static objects and implicitly
converted values (`Int n = 5;`) are built by the same sequence; only the
storage differs.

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
    : qualified-name

class-member:
    field-declaration
    method-definition
    OnAlloc ( parameter-list? ) parent-initializer? block
    OnFree block
    OnFree ( ) block

parent-initializer:
    : qualified-name ( named-argument-list? )
```

### Constraints

Class field names shall be unique across inherited and local fields. Method
names shall be unique within a class. An override shall keep the same return
type and parameter types as the inherited method.

A class shall not explicitly extend `Storeable`. `Storeable` is the root of
every class: a class without a parent class, including a class whose parent is
a `type`, has `Storeable` as its parent class and inherits its methods.

The root is the entity `stdlib::core::storeable::Storeable`, not the name. A
module may declare its own `Storeable` (class, `type`, alias, function, global
or nested module), which hides the prelude name in its scope like any other
declaration. The root of every class, that `Storeable` included, stays
`stdlib::core::storeable::Storeable`; where the local `Storeable` is a class,
`class X : Storeable` extends it.

### Semantics

Class values are object references. Inside methods and `OnAlloc` or `OnFree`,
field names may be used directly. The name `self` refers to the current object.
Class fields, method parameters, and local variables cannot be named `self`.

A reference to a class may hold an object of that class or of any descendant
(see Type Compatibility). A method call through the reference runs the method
of the object's own class, found through its vtable.

`OnFree` is called by `Free` for class pointers.

#### Destruction

A class without `OnFree` uses the effective `OnFree` of its parent class; an
empty `OnFree {}` is an `OnFree` like any other. After the body of every
`OnFree`, the effective `OnFree` of the parent class runs, up to the root
`Storeable`: the most derived hook runs first, then its ancestors, the reverse
of the `OnAlloc` order. The parent's hook runs on every exit path, including
an early `ret;`. The compiler generates this chain; there is no syntax to call
it by hand.

#### Construction

The effective `OnAlloc` of a class is the one it declares; a class without
`OnAlloc` uses the effective `OnAlloc` of its parent class, up to the root
`Storeable`, whose `OnAlloc() {}` does nothing. `Init<T>(...)` and implicit
conversions check their arguments against the effective `OnAlloc` of `T`.

Before the body of an `OnAlloc` runs, the effective `OnAlloc` of the parent
class runs, recursively, so constructors execute from the root to the most
derived class. A `type` parent has no `OnAlloc` and does not take part in the
chain. When the parent's effective `OnAlloc` has parameters, the child passes
them with a parent initializer between its parameter list and its body. The
initializer arguments are named like `Init` arguments, may use the child's
parameters, and are evaluated before the parent's `OnAlloc` runs:

```vela
class Base {
    I16 a;
    OnAlloc(I16 v) { a = v; }
}

class Derived : Base {
    I16 b;
    OnAlloc(I16 v, I16 w) : Base(v: v * 2) {
        b = w;
    }
}
```

`Init<Derived>(v: 3, w: 1)` produces `a == 6` and `b == 1`.

The initializer shall name the direct parent class. It is required when the
parent's effective `OnAlloc` has parameters, optional (`: Base()`) when it has
none, and an error in a class without an explicit parent or whose parent is a
`type`. Its arguments follow the rules for `Init` arguments.

A primitive value initializes a class reference (`Int n = 5;`) only when the
class's effective `OnAlloc` has exactly one parameter compatible with the
value; the value becomes that argument.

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

type-parent:
    : qualified-name

skeleton-method:
    skeleton type-name identifier ( parameter-list? ) ;
```

### Semantics

A `type` declares an interface-like method set and vtable slots. A class that
extends a `type` shall implement every skeleton method with the exact
signature.

A `type` may extend another `type` (`type B : A`) and inherits its skeleton
methods: a class that extends `B` shall implement those of `A` and of `B`. A
`type` parent shall be a `type`, and a cycle of `type` parents is an error.

The name of a `type`, used as a type, denotes a reference, exactly like a class
name: it accepts `null`, `==` and `!=`, and `Free`, which runs the `OnFree` of
the object's own class. On a reference to a `type` you can call its skeleton
methods, those inherited from the types it extends, and the methods of
`Storeable`. A reference to a class converts implicitly to a reference to the
`type` it, or one of its ancestors, extends. A `type` reference has no fields.

Every class that implements a `type`, directly or through an ancestor class,
puts each skeleton method in the same vtable slot, so a call through the
`type` reference reaches the implementation of the object's class.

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

I16 TwiceArea(Shape s) {
    ret s.Area() * 2;
}
```

## 14. Tags

### Syntax

```text
tags:
    [[ tag-list ]]

tag-list:
    identifier (, identifier)*
```

A tag list may precede a field, a global, a function, a method, a class, a
`type`, an alias, a module, `OnAlloc`, `OnFree`, a skeleton method, and a
binding of an `ASM(...)` block.

### Constraints

Each position accepts only these tags:

| Position | Accepted tags |
|---|---|
| field | `get`, `set`, `visible` |
| global | `static`, `visible` |
| function, method, class, `type`, alias, nested module | `visible` |
| `ASM(...)` binding | `in`, `out` |
| `OnAlloc`, `OnFree`, skeleton method, top-level module | none |

Any other tag is an error, with a suggestion when it looks like a misspelling
(`[[gett]]`: "did you mean 'get'?"). A tag repeated in one list is an error
that names it.

### Semantics

`visible` makes the declaration accessible from every module (see Visibility
in §3). `static` places a global object in static storage (see Static
Objects).

For a field named `value`, `[[get]]` generates `GetValue()`, and `[[set]]`
generates `SetValue(T value)`. A collision with an explicitly declared method
is an error. On a field with `get` or `set`, `visible` applies to the
generated accessors and not to the field:

| Field tags | Accessors | Field |
|---|---|---|
| `[[get]]` | `GetX()` private | private |
| `[[visible, get]]` | `GetX()` public | private |
| `[[visible, set]]` | `SetX(T)` public | private |
| `[[visible, get, set]]` | both public | private |
| `[[visible]]` | none | public, read and write |

## 15. Multi-Dispatch

### Syntax

```text
{ target-list } . identifier ( argument-list? )
```

### Constraints

Every target shall be an object reference (to a class or a `type`). The
targets shall have a common ancestor other than `Storeable`, a class or a
`type`, possibly one of the targets themselves, in which the method is
available, declared or inherited. The nearest such ancestor is used. So
`{base, derived}.M()` and `{circle, square}.Draw()`, where `Circle` and
`Square` both extend the `type` `Drawable`, are valid; two unrelated classes
are not, even when both declare a method with that name, and neither are two
siblings whose common ancestor lacks the method.

The method, as declared in the common ancestor, shall return `U0`. The
arguments are checked once against its parameter list.

### Semantics

Arguments are evaluated once, before the targets. Then, for each target from
left to right, the method is called through the vtable slot it has in the
common ancestor, so each target runs the method of its own class. The
expression type is `U0`.

```vl
type Drawable {
    skeleton U0 Draw();
}

class Circle : Drawable {
    U0 Draw() { Print(1); }
}

class Square : Drawable {
    U0 Draw() { Print(2); }
}

I16 main() {
    Circle c = Init<Circle>();
    Square s = Init<Square>();
    {c, s}.Draw();
    ret 0;
}
```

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
an error. Any other name in an operand shall be a runtime symbol (such as
`__malloc` or `__heap_start`) or a function or global that the enclosing
function reaches as a name without prefix and may access; a local variable,
parameter or field shall be bound with `[[in]]`/`[[out]]` instead, and a
class, `type`, alias or module cannot be named. Text inside string and
character literals is not a name. Reusing a local label in separate blocks does not create a target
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

- Declarations whose names begin with `__` are reserved.
- Imports cannot rename (`as`) or re-export, and paths cannot start with
  `self::`, `super::` or `crate::`.
- Memory management is manual.
- Pointer indexing has no bounds checks.
- Primitive values do not have fields or methods.
- The exposed generic forms are `Ptr<T>`, `Init<T>`, `SizeOf(T)`, and
  `Cast<T>(expr)`.

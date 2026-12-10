from pathlib import Path
import re

import pytest

from src.errors import SemanticError
from tests.codegen_helpers import Compilation, compile_with_symbols
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]


def compile_project(source: str) -> Compilation:
    return compile_with_symbols(source, "test.vl", project_root=ROOT)


def assert_complete_program(asm: Compilation) -> None:
    """Check the compiler produced a complete program, independent of inlining."""
    assert f"{asm.symbols.function('main')}:" in asm
    assert asm.rstrip().endswith(f"{asm.symbols.end()}:")


def test_extended_math_functions_compile_and_use_native_scalar_ops():
    asm = compile_project(
        """
        module test {
            import stdlib::math::*;

            I16 main() {
                B8 even = IsEven(10);
                B8 odd = IsOdd(7);
                B8 inRange = InRange(5, 1, 9);
                I16 result = Abs(-5) + Min(9, 2) + Max(9, 2);
                result = result + Square(3) + Cube(2) + AbsDiff(5, 12);
                result = result + Gcd(54, 24) + Cast<I16>(even);
                result = result + Cast<I16>(odd) + Cast<I16>(inRange);
                ret result;
            }
        }
        """
    )

    assert re.search(r"\bABS\s+R\d+\s*,\s*R\d+\b", asm)
    assert re.search(r"\bMIN\s+R0\s*,\s*R0\s*,\s*R1\b", asm)
    assert re.search(r"\bMAX\s+R0\s*,\s*R0\s*,\s*R1\b", asm)
    assert "MUL" in asm
    assert "DIV" in asm


def test_extended_boxed_scalar_methods_compile():
    asm = compile_project(
        """
        module test {
            import stdlib::types::int::{Int};
            import stdlib::types::bool::{Bool};
            import stdlib::types::char::{Char};
            import stdlib::types::float::{Float};

            I16 main() {
                Int i = 42;
                Bool b = true;
                Bool falseValue = false;
                Bool trueValue = true;
                Char c = 'f';
                Float x = 3.5;

                I16 result = i.Div(2) + i.Mod(5) + i.Square() + i.Compare(42);
                result = result + i.AbsDiff(50) + i.GcdWith(30);

                B8 less = i.LessThan(50);
                B8 greater = i.GreaterThan(1);
                B8 between = i.Between(1, 100);
                result = result + Cast<I16>(less) + Cast<I16>(greater) + Cast<I16>(between);

                B8 isTrue = b.IsTrue();
                B8 isFalse = b.IsFalse();
                B8 same = b.Equals(trueValue);
                B8 nandValue = b.Nand(falseValue);
                B8 norValue = b.Nor(falseValue);
                B8 implication = b.Implies(trueValue);
                result = result + Cast<I16>(isTrue) + Cast<I16>(isFalse);
                result = result + Cast<I16>(same) + Cast<I16>(nandValue);
                result = result + Cast<I16>(norValue) + Cast<I16>(implication);

                B8 alnum = c.IsAlnum();
                B8 hexDigit = c.IsHexDigit();
                B8 whitespace = c.IsWhitespace();
                B8 ascii = c.IsAscii();
                B8 control = c.IsControl();
                B8 printable = c.IsPrintable();
                result = result + Cast<I16>(alnum) + Cast<I16>(hexDigit);
                result = result + Cast<I16>(whitespace) + Cast<I16>(ascii);
                result = result + Cast<I16>(control) + Cast<I16>(printable);
                result = result + c.HexValue();

                F16 clamped = x.Clamp(1.0, 4.0);
                F16 smaller = x.MinWith(9.0);
                F16 larger = x.MaxWith(1.0);
                if (x.GreaterOrEqual(clamped)) {
                    result = result + 1;
                }
                if (x.LessOrEqual(4.0)) {
                    result = result + 1;
                }
                if (smaller <= larger) {
                    result = result + 1;
                }

                ret result;
            }
        }
        """
    )

    assert_complete_program(asm)
    assert re.search(r"\bABS\s+R\d+\s*,\s*R\d+\b", asm)
    assert "FCMP" in asm


def test_extended_array_and_string_methods_compile():
    asm = compile_project(
        """
        module test {
            import stdlib::types::array::{Array, Min, Max};
            import stdlib::types::string::{String};

            I16 main() {
                Array<I16> a = Init<Array<I16>>(cap: 6);
                I16 statusResult = Cast<I16>(a.TryPush(3));
                statusResult = statusResult + Cast<I16>(a.TryPush(1));
                statusResult = statusResult + Cast<I16>(a.TryPush(3));
                statusResult = statusResult + Cast<I16>(a.Insert(1, 9));
                statusResult = statusResult + Cast<I16>(a.RemoveAt(2));
                a.Reverse();

                Ptr<I16> out = Malloc(SizeOf<I16>());
                statusResult = statusResult + Cast<I16>(a.TryPop(out));
                I16 arrayResult = statusResult + a.Capacity() + a.Remaining() + a.Count(3);
                arrayResult = arrayResult + Min(a.Reference()) + Max(a.Reference());
                arrayResult = arrayResult + a.LastIndexOf(3) + out[0];

                Ptr<U8> buf = Malloc(5);
                String s = "ababa";
                I16 copied = s.CopyTo(buf, 5);
                I16 stringResult = Cast<I16>(s.First()) + Cast<I16>(s.Last());
                stringResult = stringResult + Cast<I16>(s.StartsWith("ab"));
                stringResult = stringResult + Cast<I16>(s.EndsWith("ba"));
                stringResult = stringResult + s.Count('a') + s.IndexOfFrom('b', 2);
                stringResult = stringResult + s.LastIndexOf('a') + copied + Cast<I16>(buf[0]);

                Free(buf);
                Free(out);
                ret arrayResult + stringResult;
            }
        }
        """
    )

    assert_complete_program(asm)


@pytest.mark.parametrize("text", ["", "y", "mongodb"])
def test_string_short_and_explicit_forms_are_the_same(text):
    # §3.9: `String x = "y";` and `Init<String>(value: "y")` build the same string.
    asm = compile_project(f"""
        module app {{
            import stdlib::types::string::{{String}};
            I16 main() {{
                String short = "{text}";
                String explicit = Init<String>(value: "{text}");
                if (!short.Equals(explicit)) {{ ret 0; }}
                ret short.GetLen() * 10 + explicit.GetLen() + 100;
            }}
        }}
    """)
    assert run_program(asm)["registers"]["R0"]["dec"] == 100 + len(text) * 11


def test_string_constructor_takes_no_length():
    # Not compile_project: test_stdlib_bool_api compiles every compile_project source.
    with pytest.raises(SemanticError) as error:
        compile_with_symbols("""
            module app {
                import stdlib::types::string::{String};
                I16 main() { String s = Init<String>("ab", 2); ret 0; }
            }
        """, "test.vl", project_root=ROOT)
    assert error.value.message == "Init<String> expects 1 argument, got 2"


def test_string_from_a_zero_terminated_buffer_measures_its_length():
    asm = compile_project("""
        module app {
            import stdlib::types::string::{String};
            I16 main() {
                Ptr<U8> buffer = Malloc(4);
                buffer[0] = 'h'; buffer[1] = 'i'; buffer[2] = '!'; buffer[3] = 0;
                String text = Init<String>(value: buffer);
                I16 r = text.GetLen() * 100 + Cast<I16>(text.CharAt(2));
                Free(buffer);
                ret r;
            }
        }
    """)
    assert run_program(asm)["registers"]["R0"]["dec"] == 300 + ord("!")

from pathlib import Path
import re

from tests.codegen_helpers import Compilation, compile_with_symbols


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
            import stdlib::types::{bool};

            I16 main() {
                Bool even = IsEven(10);
                Bool odd = IsOdd(7);
                Bool inRange = InRange(5, 1, 9);
                I16 result = Abs(-5) + Min(9, 2) + Max(9, 2);
                result = result + Square(3) + Cube(2) + AbsDiff(5, 12);
                result = result + Gcd(54, 24) + even.ToInt();
                result = result + odd.ToInt() + inRange.ToInt();
                Free(inRange);
                Free(odd);
                Free(even);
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
            import stdlib::types::{int, bool, char, float};

            I16 main() {
                Int i = 42;
                Bool b = true;
                Bool falseValue = false;
                Bool trueValue = true;
                Char c = 'f';
                Float x = 3.5;

                I16 result = i.Div(2) + i.Mod(5) + i.Square() + i.Compare(42);
                result = result + i.AbsDiff(50) + i.GcdWith(30);

                Bool less = i.LessThan(50);
                Bool greater = i.GreaterThan(1);
                Bool between = i.Between(1, 100);
                result = result + less.ToInt() + greater.ToInt() + between.ToInt();
                Free(between);
                Free(greater);
                Free(less);

                Bool isTrue = b.IsTrue();
                Bool isFalse = b.IsFalse();
                Bool normalized = b.Normalize();
                Bool nandValue = b.Nand(falseValue);
                Bool norValue = b.Nor(falseValue);
                Bool implication = b.Implies(trueValue);
                result = result + isTrue.ToInt() + isFalse.ToInt();
                result = result + normalized.ToInt() + nandValue.ToInt();
                result = result + norValue.ToInt() + implication.ToInt();
                Free(implication);
                Free(norValue);
                Free(nandValue);
                Free(normalized);
                Free(isFalse);
                Free(isTrue);

                Bool alnum = c.IsAlnum();
                Bool hexDigit = c.IsHexDigit();
                Bool whitespace = c.IsWhitespace();
                Bool ascii = c.IsAscii();
                Bool control = c.IsControl();
                Bool printable = c.IsPrintable();
                result = result + alnum.ToInt() + hexDigit.ToInt();
                result = result + whitespace.ToInt() + ascii.ToInt();
                result = result + control.ToInt() + printable.ToInt();
                Free(printable);
                Free(control);
                Free(ascii);
                Free(whitespace);
                Free(hexDigit);
                Free(alnum);
                result = result + c.HexValue();

                F16 clamped = x.Clamp(1.0, 4.0);
                F16 smaller = x.MinWith(9.0);
                F16 larger = x.MaxWith(1.0);
                Bool greaterOrEqual = x.GreaterOrEqual(clamped);
                if (greaterOrEqual) {
                    result = result + 1;
                }
                Free(greaterOrEqual);
                Bool lessOrEqual = x.LessOrEqual(4.0);
                if (lessOrEqual) {
                    result = result + 1;
                }
                Free(lessOrEqual);
                if (smaller <= larger) {
                    result = result + 1;
                }

                Free(i);
                Free(b);
                Free(falseValue);
                Free(trueValue);
                Free(c);
                Free(x);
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
            import stdlib::types::{array, string, bool};

            I16 main() {
                Array a = Init<Array>(cap: 6);
                I16 statusResult = 0;
                Bool pushedFirst = a.TryPush(3);
                statusResult = statusResult + pushedFirst.ToInt();
                Free(pushedFirst);
                Bool pushedSecond = a.TryPush(1);
                statusResult = statusResult + pushedSecond.ToInt();
                Free(pushedSecond);
                Bool pushedThird = a.TryPush(3);
                statusResult = statusResult + pushedThird.ToInt();
                Free(pushedThird);
                Bool inserted = a.Insert(1, 9);
                statusResult = statusResult + inserted.ToInt();
                Free(inserted);
                Bool removed = a.RemoveAt(2);
                statusResult = statusResult + removed.ToInt();
                Free(removed);
                a.Reverse();

                Ptr<I16> out = Cast<Ptr<I16>>(Malloc(2));
                Bool popped = a.TryPop(out);
                statusResult = statusResult + popped.ToInt();
                Free(popped);
                I16 arrayResult = statusResult + a.Capacity() + a.Remaining() + a.Count(3);
                arrayResult = arrayResult + a.Min() + a.Max() + a.LastIndexOf(3) + out[0];

                Ptr<U8> text = "ababa";
                Ptr<U8> prefix = "ab";
                Ptr<U8> suffix = "ba";
                Ptr<U8> buf = Malloc(5);
                String s = Init<String>(p: text, length: 5);
                I16 copied = s.CopyTo(buf, 5);
                I16 stringResult = Cast<I16>(s.First()) + Cast<I16>(s.Last());
                Bool startsWith = s.StartsWith(prefix, 2);
                stringResult = stringResult + startsWith.ToInt();
                Free(startsWith);
                Bool endsWith = s.EndsWith(suffix, 2);
                stringResult = stringResult + endsWith.ToInt();
                Free(endsWith);
                stringResult = stringResult + s.Count('a') + s.IndexOfFrom('b', 2);
                stringResult = stringResult + s.LastIndexOf('a') + copied + Cast<I16>(buf[0]);

                Free(buf);
                Free(out);
                Free(s);
                Free(a);
                ret arrayResult + stringResult;
            }
        }
        """
    )

    assert_complete_program(asm)

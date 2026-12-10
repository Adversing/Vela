from __future__ import annotations

import re

from src.errors import LexerError, SourceLocation, SourceSpan, register_source
from src.lexer.tokens import KEYWORDS, Token, TokenKind


class Lexer:
    """Tokenises a single Vela source file."""

    _SHIFT_MNEMONICS = frozenset({"LSL", "LSR", "ASR", "ROR"})
    _CONDITION_CODES = frozenset({
        "EQ", "NE", "CS", "CC", "MI", "PL", "VS", "VC",
        "HI", "LS", "GE", "LT", "GT", "LE", "AL", "NV",
    })
    _ASM_SHIFT_AMOUNT_RE = re.compile(
        r"#[ \t]*(?:[vV][bB][ \t]*[+-]?[01](?:_?[01])*|"
        r"[vV][ \t]*[+-]?[0-9](?:_?[0-9])*|[+-]?[0-9](?:_?[0-9])*)"
    )

    def __init__(self, source: str, filename: str = "<stdin>") -> None:
        self._src = source
        self._file = filename
        register_source(filename, source)
        self._pos = 0
        self._line = 1
        self._col = 1
        self._tokens: list[Token] = []
        self._asm_state = "source"
        self._asm_paren_depth = 0

    def tokenize(self) -> list[Token]:
        """Return the full list of tokens (including final EOF)."""
        while not self._at_end():
            self._skip_whitespace_and_comments()
            if self._at_end():
                break
            self._scan_token()
        self._tokens.append(self._make(TokenKind.EOF, ""))
        return self._tokens

    def _loc(self) -> SourceLocation:
        return SourceLocation(self._file, self._line, self._col)

    def _at_end(self) -> bool:
        return self._pos >= len(self._src)

    def _peek(self, offset: int = 0) -> str:
        i = self._pos + offset
        return self._src[i] if i < len(self._src) else "\0"

    def _advance(self) -> str:
        ch = self._src[self._pos]
        self._pos += 1
        if ch == "\r":
            self._line += 1
            self._col = 1
        elif ch == "\n":
            # CRLF is one logical newline; the preceding CR already advanced it.
            if self._pos < 2 or self._src[self._pos - 2] != "\r":
                self._line += 1
            self._col = 1
        else:
            self._col += 1
        return ch

    def _match(self, expected: str) -> bool:
        if self._at_end() or self._src[self._pos] != expected:
            return False
        self._advance()
        return True

    def _make(self, kind: TokenKind, value: str, loc: SourceLocation | None = None) -> Token:
        loc = loc or self._loc()
        span = SourceSpan(
            file=loc.file,
            start_line=loc.line,
            start_column=loc.column,
            end_line=max(loc.line, self._line),
            end_column=max(1, self._col),
        ).normalized()
        return Token(kind, value, loc, span)

    def _emit(self, kind: TokenKind, value: str, loc: SourceLocation) -> None:
        token = self._make(kind, value, loc)
        self._tokens.append(token)
        self._track_asm_context(kind)

    def _track_asm_context(self, kind: TokenKind) -> None:
        """Track just enough grammar context to recognize raw ASM operands."""
        if self._asm_state == "body":
            if kind == TokenKind.RBRACE:
                self._asm_state = "source"
            return

        if self._asm_state == "source":
            if kind == TokenKind.KW_ASM:
                self._asm_state = "header"
            return

        if self._asm_state == "header":
            if kind == TokenKind.LPAREN:
                self._asm_state = "bindings"
                self._asm_paren_depth = 1
            elif kind != TokenKind.KW_ASM:
                self._asm_state = "source"
            return

        if self._asm_state == "bindings":
            if kind == TokenKind.LPAREN:
                self._asm_paren_depth += 1
            elif kind == TokenKind.RPAREN:
                self._asm_paren_depth -= 1
                if self._asm_paren_depth == 0:
                    self._asm_state = "body_open"
            return

        if self._asm_state == "body_open":
            if kind == TokenKind.LBRACE:
                self._asm_state = "body"
            else:
                self._asm_state = "source"

    @classmethod
    def _is_shift_core(cls, value: str) -> bool:
        return value in cls._SHIFT_MNEMONICS or (
            value.endswith("S") and value[:-1] in cls._SHIFT_MNEMONICS
        )

    @classmethod
    def _is_shift_opcode(cls, value: str) -> bool:
        upper = value.upper()
        # Match CPU decode fallback ordering. In particular, ``LSLS`` is LSL
        # with the flag bit, not the unrelated LS condition suffix.
        if cls._is_shift_core(upper):
            return True
        return (
            len(upper) >= 2
            and upper[-2:] in cls._CONDITION_CODES
            and cls._is_shift_core(upper[:-2])
        )

    def _asm_tokens_on_current_line(self) -> list[Token]:
        line_tokens: list[Token] = []
        for token in reversed(self._tokens):
            if token.location.line != self._line or token.kind == TokenKind.LBRACE:
                break
            line_tokens.append(token)
        line_tokens.reverse()
        return line_tokens

    def _hash_is_shift_amount(self) -> bool:
        if self._asm_state != "body":
            return False

        line_tokens = self._asm_tokens_on_current_line()
        if not line_tokens:
            return False

        # Barrel Operand2: ``Rm LSL #5`` and ``Rm, LSL #5``.
        previous = line_tokens[-1]
        if (
            previous.kind == TokenKind.IDENTIFIER
            and previous.value.upper() in self._SHIFT_MNEMONICS
        ):
            return True

        # Shift pseudo-op: ``LSL Rd, #5`` or ``LSL Rd, Rm, #5``.
        opcode = line_tokens[0]
        return (
            opcode.kind == TokenKind.IDENTIFIER
            and self._is_shift_opcode(opcode.value)
            and previous.kind == TokenKind.COMMA
        )

    def _scan_asm_immediate(self, loc: SourceLocation) -> bool:
        """Emit the CPU's legacy hash-prefixed shift amount, if present."""
        if not self._hash_is_shift_amount():
            return False

        start = self._pos
        match = self._ASM_SHIFT_AMOUNT_RE.match(self._src, start)
        if match is None:
            return False
        index = match.end()
        if index < len(self._src) and (
            self._src[index].isalnum() or self._src[index] == "_"
        ):
            return False

        while self._pos < index:
            self._advance()
        self._emit(TokenKind.ASM_IMMEDIATE, self._src[start:index], loc)
        return True

    def _skip_whitespace_and_comments(self) -> None:
        while not self._at_end():
            ch = self._peek()
            if ch in (" ", "\t", "\r", "\n"):
                self._advance()
            elif ch == "/" and self._peek(1) == "/":
                while not self._at_end() and self._peek() not in ("\r", "\n"):
                    self._advance()
            elif ch == "/" and self._peek(1) == "*":
                loc = self._loc()
                self._advance()
                self._advance()
                while not self._at_end():
                    if self._peek() == "*" and self._peek(1) == "/":
                        self._advance()
                        self._advance()
                        break
                    self._advance()
                else:
                    span = SourceSpan(
                        file=loc.file,
                        start_line=loc.line,
                        start_column=loc.column,
                        end_line=max(loc.line, self._line),
                        end_column=max(1, self._col),
                    ).normalized()
                    raise LexerError(
                        "unterminated block comment",
                        loc,
                        span=span,
                        hint="close the block comment with '*/'",
                    )
            else:
                break

    def _scan_token(self) -> None:
        loc = self._loc()
        ch = self._peek()

        # two-char tokens first
        if ch == "[" and self._peek(1) == "[":
            self._advance(); self._advance()
            self._emit(TokenKind.TAG_OPEN, "[[", loc)
            return
        if ch == "]" and self._peek(1) == "]":
            self._advance(); self._advance()
            self._emit(TokenKind.TAG_CLOSE, "]]", loc)
            return
        if ch == "=" and self._peek(1) == "=":
            self._advance(); self._advance()
            self._emit(TokenKind.EQ, "==", loc)
            return
        if ch == "!" and self._peek(1) == "=":
            self._advance(); self._advance()
            self._emit(TokenKind.NEQ, "!=", loc)
            return
        if ch == "<" and self._peek(1) == "=":
            self._advance(); self._advance()
            self._emit(TokenKind.LTE, "<=", loc)
            return
        if ch == ">" and self._peek(1) == "=":
            self._advance(); self._advance()
            self._emit(TokenKind.GTE, ">=", loc)
            return
        if ch == "&" and self._peek(1) == "&":
            self._advance(); self._advance()
            self._emit(TokenKind.AND, "&&", loc)
            return
        if ch == "|" and self._peek(1) == "|":
            self._advance(); self._advance()
            self._emit(TokenKind.OR, "||", loc)
            return
        if ch == "+" and self._peek(1) == "+":
            self._advance(); self._advance()
            self._emit(TokenKind.PLUS_PLUS, "++", loc)
            return
        if ch == "-" and self._peek(1) == "-":
            self._advance(); self._advance()
            self._emit(TokenKind.MINUS_MINUS, "--", loc)
            return
        if ch == "+" and self._peek(1) == "=":
            self._advance(); self._advance()
            self._emit(TokenKind.PLUS_EQ, "+=", loc)
            return
        if ch == "-" and self._peek(1) == "=":
            self._advance(); self._advance()
            self._emit(TokenKind.MINUS_EQ, "-=", loc)
            return
        if ch == "*" and self._peek(1) == "=":
            self._advance(); self._advance()
            self._emit(TokenKind.STAR_EQ, "*=", loc)
            return
        if ch == "/" and self._peek(1) == "=":
            self._advance(); self._advance()
            self._emit(TokenKind.SLASH_EQ, "/=", loc)
            return
        if ch == "<" and self._peek(1) == "-":
            self._advance(); self._advance()
            self._emit(TokenKind.ARROW, "<-", loc)
            return
        if ch == ":" and self._peek(1) == ":":
            self._advance(); self._advance()
            self._emit(TokenKind.DOUBLE_COLON, "::", loc)
            return
        if ch == "." and self._peek(1) == "." and self._peek(2) == ".":
            self._advance(); self._advance(); self._advance()
            self._emit(TokenKind.ELLIPSIS, "...", loc)
            return

        # single-char tokens
        single: dict[str, TokenKind] = {
            "+": TokenKind.PLUS, "-": TokenKind.MINUS,
            "*": TokenKind.STAR, "/": TokenKind.SLASH,
            "%": TokenKind.PERCENT, "!": TokenKind.NOT,
            "&": TokenKind.AMPERSAND, "=": TokenKind.ASSIGN,
            "<": TokenKind.LT, ">": TokenKind.GT,
            "(": TokenKind.LPAREN, ")": TokenKind.RPAREN,
            "{": TokenKind.LBRACE, "}": TokenKind.RBRACE,
            "[": TokenKind.LBRACKET, "]": TokenKind.RBRACKET,
            ";": TokenKind.SEMICOLON, ",": TokenKind.COMMA,
            ":": TokenKind.COLON, ".": TokenKind.DOT,
        }
        if ch in single:
            self._advance()
            self._emit(single[ch], ch, loc)
            return

        if ch == "#" and self._scan_asm_immediate(loc):
            return

        # String literal
        if ch == '"':
            self._scan_string(loc)
            return

        # Char literal
        if ch == "'":
            self._scan_char(loc)
            return

        # Number literal (int or float)
        if ch.isdigit():
            self._scan_number(loc)
            return

        # Hex literal 0x...
        if ch == "0" and self._peek(1) in ("x", "X"):
            self._scan_number(loc)
            return

        # Identifier or keyword
        if ch.isalpha() or ch == "_":
            self._scan_identifier(loc)
            return

        raise LexerError(f"unexpected character {ch!r}", loc, span=SourceSpan.from_location(loc))

    def _scan_string(self, loc: SourceLocation) -> None:
        self._advance()  # opening "
        buf: list[str] = []
        while not self._at_end() and self._peek() != '"':
            if self._peek() == "\\":
                self._advance()
                if self._at_end():
                    raise LexerError(
                        "unterminated string literal",
                        loc,
                        span=SourceSpan.from_location(loc),
                        hint="close the string literal with a double quote",
                    )
                if self._peek() in ("\r", "\n"):
                    raise LexerError(
                        "unterminated string literal",
                        loc,
                        span=SourceSpan.from_location(loc),
                        hint="close the string literal before the end of the line",
                    )
                esc = self._advance()
                buf.append({"n": "\n", "t": "\t", "\\": "\\", '"': '"', "0": "\0"}.get(esc, esc))
            else:
                if self._peek() in ("\r", "\n"):
                    raise LexerError(
                        "unterminated string literal",
                        loc,
                        span=SourceSpan.from_location(loc),
                        hint="close the string literal before the end of the line",
                    )
                buf.append(self._advance())
        if self._at_end():
            raise LexerError(
                "unterminated string literal",
                loc,
                span=SourceSpan.from_location(loc),
                hint="close the string literal with a double quote",
            )
        self._advance()  # closing "
        self._emit(TokenKind.STRING_LITERAL, "".join(buf), loc)

    def _scan_char(self, loc: SourceLocation) -> None:
        self._advance()  # opening '
        if self._at_end() or self._peek() == "'":
            raise LexerError(
                "empty char literal",
                loc,
                span=SourceSpan.from_location(loc),
                hint="provide exactly one character or escape sequence",
            )
        if self._peek() == "\\":
            self._advance()
            if self._at_end():
                raise LexerError(
                    "unterminated char literal",
                    loc,
                    span=SourceSpan.from_location(loc),
                    hint="complete the escape sequence and close the character literal",
                )
            if self._peek() in ("\r", "\n"):
                raise LexerError(
                    "unterminated char literal",
                    loc,
                    span=SourceSpan.from_location(loc),
                    hint="close the character literal before the end of the line",
                )
            ch = self._advance()
            val = {"n": "\n", "t": "\t", "\\": "\\", "'": "'", "0": "\0"}.get(ch, ch)
        else:
            if self._peek() in ("\r", "\n"):
                raise LexerError(
                    "unterminated char literal",
                    loc,
                    span=SourceSpan.from_location(loc),
                    hint="close the character literal before the end of the line",
                )
            val = self._advance()
        if self._at_end() or self._peek() != "'":
            raise LexerError(
                "unterminated char literal",
                loc,
                span=SourceSpan.from_location(loc),
                hint="close the character literal with a single quote",
            )
        self._advance()  # closing '
        self._emit(TokenKind.CHAR_LITERAL, val, loc)

    def _scan_number(self, loc: SourceLocation) -> None:
        start = self._pos
        # Hex
        if self._peek() == "0" and self._peek(1) in ("x", "X"):
            self._advance(); self._advance()
            while not self._at_end() and self._peek() in "0123456789abcdefABCDEF_":
                self._advance()
            self._append_number_token(TokenKind.INT_LITERAL, self._src[start:self._pos], loc)
            return
        # Binary 0b
        if self._peek() == "0" and self._peek(1) in ("b", "B"):
            self._advance(); self._advance()
            while not self._at_end() and self._peek() in "01_":
                self._advance()
            self._append_number_token(TokenKind.INT_LITERAL, self._src[start:self._pos], loc)
            return
        # Decimal / float
        while not self._at_end() and (self._peek().isdigit() or self._peek() == "_"):
            self._advance()
        is_float = False
        if not self._at_end() and self._peek() == "." and self._peek(1) != ".":
            is_float = True
            self._advance()
            while not self._at_end() and (self._peek().isdigit() or self._peek() == "_"):
                self._advance()
        # Exponent
        if not self._at_end() and self._peek() in ("e", "E"):
            is_float = True
            self._advance()
            if not self._at_end() and self._peek() in ("+", "-"):
                self._advance()
            while not self._at_end() and (self._peek().isdigit() or self._peek() == "_"):
                self._advance()
        text = self._src[start:self._pos]
        kind = TokenKind.FLOAT_LITERAL if is_float else TokenKind.INT_LITERAL
        self._append_number_token(kind, text, loc)

    def _append_number_token(self, kind: TokenKind, text: str, loc: SourceLocation) -> None:
        try:
            if kind == TokenKind.FLOAT_LITERAL:
                float(text)
            elif text.startswith(("0x", "0X")):
                int(text, 16)
            elif text.startswith(("0b", "0B")):
                int(text, 2)
            else:
                int(text, 10)
        except ValueError:
            span = SourceSpan(
                file=loc.file,
                start_line=loc.line,
                start_column=loc.column,
                end_line=max(loc.line, self._line),
                end_column=max(1, self._col),
            ).normalized()
            raise LexerError(
                f"invalid numeric literal {text!r}",
                loc,
                span=span,
                hint="check the digits, prefix, exponent, and underscore separators",
            )
        self._emit(kind, text, loc)

    def _scan_identifier(self, loc: SourceLocation) -> None:
        start = self._pos
        while not self._at_end() and (self._peek().isalnum() or self._peek() == "_"):
            self._advance()
        text = self._src[start:self._pos]
        kind = KEYWORDS.get(text, TokenKind.IDENTIFIER)
        self._emit(kind, text, loc)

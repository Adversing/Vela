import pytest

from src.lexer.lexer import Lexer
from src.lexer.tokens import TokenKind, Token
from src.errors import LexerError


def tokenize(source: str) -> list[Token]:
    return Lexer(source, "<test>").tokenize()


def token_kinds(source: str) -> list[TokenKind]:
    return [t.kind for t in tokenize(source)]


def first_token(source: str) -> Token:
    """Return the first non-EOF token."""
    tokens = tokenize(source)
    assert len(tokens) >= 2, "expected at least one token + EOF"
    return tokens[0]


class TestKeywords:
    @pytest.mark.parametrize("text, expected_kind", [
        ("module",  TokenKind.KW_MODULE),
        ("class",   TokenKind.KW_CLASS),
        ("type",    TokenKind.KW_TYPE),
        ("skeleton", TokenKind.KW_SKELETON),
        ("alias",   TokenKind.KW_ALIAS),
        ("if",      TokenKind.KW_IF),
        ("else",    TokenKind.KW_ELSE),
        ("for",     TokenKind.KW_FOR),
        ("while",   TokenKind.KW_WHILE),
        ("ret",     TokenKind.KW_RET),
        ("import",  TokenKind.KW_IMPORT),
        ("ASM",     TokenKind.KW_ASM),
        ("OnAlloc", TokenKind.KW_ONALLOC),
        ("OnFree",  TokenKind.KW_ONFREE),
        ("primitive", TokenKind.KW_PRIMITIVE),
    ])
    def test_keyword_tokens(self, text, expected_kind):
        tok = first_token(text)
        assert tok.kind == expected_kind
        assert tok.value == text

    @pytest.mark.parametrize("text, expected_kind", [
        ("true",  TokenKind.TRUE_LITERAL),
        ("false", TokenKind.FALSE_LITERAL),
        ("null",  TokenKind.NULL_LITERAL),
    ])
    def test_literal_keywords(self, text, expected_kind):
        tok = first_token(text)
        assert tok.kind == expected_kind

    # The prelude declares the primitives, Ptr and Ref (§3.1) and the builtins
    # as functions (§3.4): the lexer sees ordinary names.
    @pytest.mark.parametrize("text", ["I16", "U16", "I8", "U8", "F16", "U0", "B8", "Ptr", "Ref"])
    def test_primitive_and_ptr_names_are_identifiers(self, text):
        tok = first_token(text)
        assert tok.kind == TokenKind.IDENTIFIER
        assert tok.value == text

    @pytest.mark.parametrize("text", ["Malloc", "Free", "Init", "SizeOf", "Cast", "Print"])
    def test_builtin_names_are_identifiers(self, text):
        tok = first_token(text)
        assert tok.kind == TokenKind.IDENTIFIER
        assert tok.value == text

    def test_ellipsis_is_one_token(self):
        assert token_kinds("U0 Print(...);")[:5] == [
            TokenKind.IDENTIFIER, TokenKind.IDENTIFIER, TokenKind.LPAREN,
            TokenKind.ELLIPSIS, TokenKind.RPAREN,
        ]


class TestOperators:
    @pytest.mark.parametrize("text, expected_kind", [
        ("+",  TokenKind.PLUS),
        ("-",  TokenKind.MINUS),
        ("*",  TokenKind.STAR),
        ("/",  TokenKind.SLASH),
        ("%",  TokenKind.PERCENT),
        ("!",  TokenKind.NOT),
        ("&",  TokenKind.AMPERSAND),
    ])
    def test_single_char_operators(self, text, expected_kind):
        tok = first_token(text)
        assert tok.kind == expected_kind
        assert tok.value == text

    @pytest.mark.parametrize("text, expected_kind", [
        ("==", TokenKind.EQ),
        ("!=", TokenKind.NEQ),
        ("<=", TokenKind.LTE),
        (">=", TokenKind.GTE),
        ("&&", TokenKind.AND),
        ("||", TokenKind.OR),
        ("++", TokenKind.PLUS_PLUS),
        ("--", TokenKind.MINUS_MINUS),
        ("+=", TokenKind.PLUS_EQ),
        ("-=", TokenKind.MINUS_EQ),
        ("*=", TokenKind.STAR_EQ),
        ("/=", TokenKind.SLASH_EQ),
        ("<-", TokenKind.ARROW),
    ])
    def test_two_char_operators(self, text, expected_kind):
        tok = first_token(text)
        assert tok.kind == expected_kind
        assert tok.value == text

    @pytest.mark.parametrize("text, expected_kind", [
        ("=", TokenKind.ASSIGN),
        ("<", TokenKind.LT),
        (">", TokenKind.GT),
    ])
    def test_comparison_and_assign(self, text, expected_kind):
        tok = first_token(text)
        assert tok.kind == expected_kind


class TestPunctuation:
    @pytest.mark.parametrize("text, expected_kind", [
        ("(",  TokenKind.LPAREN),
        (")",  TokenKind.RPAREN),
        ("{",  TokenKind.LBRACE),
        ("}",  TokenKind.RBRACE),
        ("[",  TokenKind.LBRACKET),
        ("]",  TokenKind.RBRACKET),
        (";",  TokenKind.SEMICOLON),
        (",",  TokenKind.COMMA),
        (":",  TokenKind.COLON),
        (".",  TokenKind.DOT),
    ])
    def test_single_punctuation(self, text, expected_kind):
        tok = first_token(text)
        assert tok.kind == expected_kind
        assert tok.value == text

    def test_double_colon(self):
        tok = first_token("::")
        assert tok.kind == TokenKind.DOUBLE_COLON
        assert tok.value == "::"


class TestTags:
    def test_tag_open_close(self):
        tokens = tokenize("[[ ]]")
        kinds = [t.kind for t in tokens]
        assert kinds[0] == TokenKind.TAG_OPEN
        assert kinds[1] == TokenKind.TAG_CLOSE

    def test_tag_with_identifiers(self):
        tokens = tokenize("[[get, set, visible]]")
        assert tokens[0].kind == TokenKind.TAG_OPEN
        assert tokens[1].kind == TokenKind.IDENTIFIER
        assert tokens[1].value == "get"
        assert tokens[2].kind == TokenKind.COMMA
        assert tokens[3].kind == TokenKind.IDENTIFIER
        assert tokens[3].value == "set"
        assert tokens[5].kind == TokenKind.IDENTIFIER
        assert tokens[5].value == "visible"
        assert tokens[6].kind == TokenKind.TAG_CLOSE


class TestIntLiterals:
    def test_decimal(self):
        tok = first_token("42")
        assert tok.kind == TokenKind.INT_LITERAL
        assert tok.value == "42"

    def test_zero(self):
        tok = first_token("0")
        assert tok.kind == TokenKind.INT_LITERAL
        assert tok.value == "0"

    def test_hex(self):
        tok = first_token("0xFF")
        assert tok.kind == TokenKind.INT_LITERAL
        assert tok.value == "0xFF"

    def test_hex_uppercase(self):
        tok = first_token("0XAB")
        assert tok.kind == TokenKind.INT_LITERAL
        assert tok.value == "0XAB"

    def test_binary(self):
        tok = first_token("0b1010")
        assert tok.kind == TokenKind.INT_LITERAL
        assert tok.value == "0b1010"

    def test_underscore_separator(self):
        tok = first_token("1_000")
        assert tok.kind == TokenKind.INT_LITERAL
        assert tok.value == "1_000"

    @pytest.mark.parametrize("source", ["0x_CA", "0x_C_A", "0b_1010", "0b_1_0"])
    def test_prefixed_integer_allows_single_separator_after_prefix(self, source):
        tok = first_token(source)
        assert tok.kind == TokenKind.INT_LITERAL
        assert tok.value == source

    @pytest.mark.parametrize("source", ["0x", "0X", "0x_", "0x__CA", "0xCA_", "0xG", "0b", "0B", "0b_", "0b__1010", "0b1010_", "0b2", "123_"])
    def test_invalid_integer_literal_raises(self, source):
        with pytest.raises(LexerError, match="invalid numeric literal"):
            tokenize(source)


class TestFloatLiterals:
    def test_simple_float(self):
        tok = first_token("3.14")
        assert tok.kind == TokenKind.FLOAT_LITERAL
        assert tok.value == "3.14"

    def test_exponent(self):
        tok = first_token("1e10")
        assert tok.kind == TokenKind.FLOAT_LITERAL

    def test_negative_exponent(self):
        tok = first_token("2.5e-3")
        assert tok.kind == TokenKind.FLOAT_LITERAL

    @pytest.mark.parametrize("source", ["1.", "1.e2", "1_000.", "1e2_3", "1_2e3_4"])
    def test_compiler_valid_float_forms(self, source):
        tok = first_token(source)
        assert tok.kind == TokenKind.FLOAT_LITERAL
        assert tok.value == source

    @pytest.mark.parametrize("source", ["1e", "1e+", "1e-", "1_.0", "1.0_", "1._2", "1e_2"])
    def test_invalid_float_literal_raises(self, source):
        with pytest.raises(LexerError, match="invalid numeric literal"):
            tokenize(source)


class TestStringLiterals:
    def test_simple_string(self):
        tok = first_token('"hello"')
        assert tok.kind == TokenKind.STRING_LITERAL
        assert tok.value == "hello"

    def test_empty_string(self):
        tok = first_token('""')
        assert tok.kind == TokenKind.STRING_LITERAL
        assert tok.value == ""

    def test_escape_sequences(self):
        tok = first_token(r'"hello\nworld"')
        assert tok.kind == TokenKind.STRING_LITERAL
        assert tok.value == "hello\nworld"

    def test_escaped_quote(self):
        tok = first_token(r'"say \"hi\""')
        assert tok.kind == TokenKind.STRING_LITERAL
        assert tok.value == 'say "hi"'

    def test_unterminated_string_raises(self):
        with pytest.raises(LexerError):
            tokenize('"unterminated')

    def test_unterminated_string_escape_raises_lexer_error(self):
        with pytest.raises(LexerError, match="unterminated string literal"):
            tokenize('"unterminated\\')

    @pytest.mark.parametrize("newline", ["\n", "\r", "\r\n"])
    @pytest.mark.parametrize("escaped", [False, True])
    def test_string_cannot_continue_across_newline(self, newline, escaped):
        prefix = '"unterminated\\' if escaped else '"unterminated'
        with pytest.raises(LexerError, match="unterminated string literal"):
            tokenize(f'{prefix}{newline}next"')


class TestCharLiterals:
    def test_simple_char(self):
        tok = first_token("'a'")
        assert tok.kind == TokenKind.CHAR_LITERAL
        assert tok.value == "a"

    def test_escape_newline(self):
        tok = first_token(r"'\n'")
        assert tok.kind == TokenKind.CHAR_LITERAL
        assert tok.value == "\n"

    def test_unterminated_char_raises(self):
        with pytest.raises(LexerError):
            tokenize("'a")

    def test_empty_char_raises_lexer_error(self):
        with pytest.raises(LexerError, match="empty char literal"):
            tokenize("''")

    def test_bare_opening_char_raises_lexer_error(self):
        with pytest.raises(LexerError, match="empty char literal"):
            tokenize("'")

    def test_unterminated_char_escape_raises_lexer_error(self):
        with pytest.raises(LexerError, match="unterminated char literal"):
            tokenize("'\\")

    @pytest.mark.parametrize("newline", ["\n", "\r", "\r\n"])
    @pytest.mark.parametrize("escaped", [False, True])
    def test_char_cannot_continue_across_newline(self, newline, escaped):
        prefix = "'\\" if escaped else "'"
        with pytest.raises(LexerError, match="unterminated char literal"):
            tokenize(f"{prefix}{newline}'")


class TestBoolLiterals:
    def test_true(self):
        tok = first_token("true")
        assert tok.kind == TokenKind.TRUE_LITERAL
        assert tok.value == "true"

    def test_false(self):
        tok = first_token("false")
        assert tok.kind == TokenKind.FALSE_LITERAL
        assert tok.value == "false"


class TestNullLiteral:
    def test_null(self):
        tok = first_token("null")
        assert tok.kind == TokenKind.NULL_LITERAL
        assert tok.value == "null"


class TestIdentifiers:
    def test_simple_identifier(self):
        tok = first_token("myVar")
        assert tok.kind == TokenKind.IDENTIFIER
        assert tok.value == "myVar"

    def test_underscore_identifier(self):
        tok = first_token("_private")
        assert tok.kind == TokenKind.IDENTIFIER
        assert tok.value == "_private"

    def test_alphanumeric_identifier(self):
        tok = first_token("count2")
        assert tok.kind == TokenKind.IDENTIFIER
        assert tok.value == "count2"

    def test_identifier_not_keyword(self):
        tok = first_token("module_name")
        assert tok.kind == TokenKind.IDENTIFIER
        assert tok.value == "module_name"


class TestComments:
    @pytest.mark.parametrize("newline", ["\n", "\r", "\r\n"])
    def test_double_slash_comment_stops_at_newline(self, newline):
        tokens = tokenize(f"// this is a comment{newline}I16 x;")
        assert [token.kind for token in tokens] == [
            TokenKind.IDENTIFIER,
            TokenKind.IDENTIFIER,
            TokenKind.SEMICOLON,
            TokenKind.EOF,
        ]
        assert (tokens[0].location.line, tokens[0].location.column) == (2, 1)
        assert (tokens[1].location.line, tokens[1].location.column) == (2, 5)

    def test_comment_only_produces_eof(self):
        tokens = tokenize("// just a comment")
        assert len(tokens) == 1
        assert tokens[0].kind == TokenKind.EOF

    def test_inline_block_comment_is_trivia(self):
        assert token_kinds("42/* inline */+1") == [
            TokenKind.INT_LITERAL,
            TokenKind.PLUS,
            TokenKind.INT_LITERAL,
            TokenKind.EOF,
        ]

    def test_multiline_block_comment_tracks_following_location(self):
        tokens = tokenize("1/* first line\nsecond line */2")
        assert [token.kind for token in tokens] == [
            TokenKind.INT_LITERAL,
            TokenKind.INT_LITERAL,
            TokenKind.EOF,
        ]
        assert tokens[1].location.line == 2

    def test_doc_block_is_compiler_trivia(self):
        tokens = tokenize("""/*@docs
# Heading
Computes $x^2$.
*/
I16""")
        assert tokens[0].kind == TokenKind.IDENTIFIER and tokens[0].value == "I16"
        assert tokens[1].kind == TokenKind.EOF

    @pytest.mark.parametrize(
        "source, line, column",
        [
            ("# old comment", 1, 1),
            ("#5", 1, 1),
            ("42 # old inline comment", 1, 4),
            ("// valid comment\n# old comment", 2, 1),
        ],
    )
    def test_hash_is_an_unexpected_character(self, source, line, column):
        with pytest.raises(LexerError, match=r"unexpected character '#'") as exc_info:
            tokenize(source)
        assert exc_info.value.location.line == line
        assert exc_info.value.location.column == column

    def test_hash_shift_amount_is_tokenized_only_inside_raw_asm(self):
        tokens = tokenize("""
            ASM() {
                LSL R0, R1, #5
                LSR R2, # 1_0
                ADD R3, R3, R4 LSL #V5
                ADD R5, R5, R6, ASR # VB0_101
                ROR R7, R8, #+5
                LSL R9, R10, #V+5
                LSR R11, R12, #VB+00101
                ASR R0, R1, #-1
                LSLS R2, R3, #5
                LSLLS R4, R5, #5
                LSLSEQ R6, R7, #5
                LSL R8, R9, #V +5
                LSR R10, R11, #VB +00101
                LSL /* opcode gap */ R0, R1, #5
                ADD R0, R1, R2 LSL /* amount gap */ #V +2
            }
        """)

        assert [
            token.value for token in tokens if token.kind == TokenKind.ASM_IMMEDIATE
        ] == [
            "#5", "# 1_0", "#V5", "# VB0_101", "#+5",
            "#V+5", "#VB+00101", "#-1", "#5", "#5", "#5",
            "#V +5", "#VB +00101", "#5", "#V +2",
        ]

    @pytest.mark.parametrize(
        "body",
        ["MOV R0, #5", "# old comment", "LSL R0, R1, #V B101"],
    )
    def test_non_shift_hash_is_invalid_inside_raw_asm(self, body):
        with pytest.raises(LexerError, match=r"unexpected character '#'"):
            tokenize(f"ASM() {{ {body} }}")

    @pytest.mark.parametrize(
        "source, line, column",
        [
            ("/*", 1, 1),
            ("42;\n  /* still open", 2, 3),
            ("/*@docs\n# Missing its closing delimiter", 1, 1),
        ],
    )
    def test_unterminated_block_comment_has_deterministic_error(self, source, line, column):
        with pytest.raises(LexerError, match="unterminated block comment") as exc_info:
            tokenize(source)
        assert exc_info.value.message == "unterminated block comment"
        assert exc_info.value.location.line == line
        assert exc_info.value.location.column == column

    def test_comment_markers_inside_literals_are_data(self):
        tokens = tokenize('"//" "/* not a comment */" "#" \'/\'')
        assert [token.kind for token in tokens] == [
            TokenKind.STRING_LITERAL,
            TokenKind.STRING_LITERAL,
            TokenKind.STRING_LITERAL,
            TokenKind.CHAR_LITERAL,
            TokenKind.EOF,
        ]
        assert [token.value for token in tokens[:-1]] == ["//", "/* not a comment */", "#", "/"]

    def test_slash_and_slash_equals_remain_operators(self):
        assert token_kinds("8 / 2; value /= 2;") == [
            TokenKind.INT_LITERAL,
            TokenKind.SLASH,
            TokenKind.INT_LITERAL,
            TokenKind.SEMICOLON,
            TokenKind.IDENTIFIER,
            TokenKind.SLASH_EQ,
            TokenKind.INT_LITERAL,
            TokenKind.SEMICOLON,
            TokenKind.EOF,
        ]

    def test_adjacent_comments_are_all_skipped(self):
        tokens = tokenize("1/* first *//* second */// third\n2")
        assert [token.value for token in tokens[:-1]] == ["1", "2"]

    def test_block_comments_do_not_nest(self):
        assert token_kinds("1 /* outer /* marker */ + 2") == [
            TokenKind.INT_LITERAL,
            TokenKind.PLUS,
            TokenKind.INT_LITERAL,
            TokenKind.EOF,
        ]


class TestMultiLine:
    def test_multiline_tokenization(self):
        source = "I16 x = 42;\nI16 y = 10;"
        tokens = tokenize(source)
        kinds = [t.kind for t in tokens if t.kind != TokenKind.EOF]
        assert kinds == [
            TokenKind.IDENTIFIER, TokenKind.IDENTIFIER, TokenKind.ASSIGN, TokenKind.INT_LITERAL, TokenKind.SEMICOLON,
            TokenKind.IDENTIFIER, TokenKind.IDENTIFIER, TokenKind.ASSIGN, TokenKind.INT_LITERAL, TokenKind.SEMICOLON,
        ]

    def test_function_signature(self):
        source = "I16 add(I16 a, I16 b)"
        tokens = tokenize(source)
        kinds = [t.kind for t in tokens if t.kind != TokenKind.EOF]
        assert kinds == [
            TokenKind.IDENTIFIER, TokenKind.IDENTIFIER, TokenKind.LPAREN,
            TokenKind.IDENTIFIER, TokenKind.IDENTIFIER, TokenKind.COMMA,
            TokenKind.IDENTIFIER, TokenKind.IDENTIFIER, TokenKind.RPAREN,
        ]

    @pytest.mark.parametrize("newline", ["\n", "\r", "\r\n"])
    def test_source_locations_tracked(self, newline):
        source = f"I16{newline}x"
        tokens = tokenize(source)
        assert tokens[0].location.line == 1
        assert tokens[1].location.line == 2
        assert tokens[1].location.column == 1

    def test_column_tracking(self):
        source = "I16 x"
        tokens = tokenize(source)
        assert tokens[0].location.column == 1
        assert tokens[1].location.column == 5

    def test_eof_always_last(self):
        tokens = tokenize("")
        assert len(tokens) == 1
        assert tokens[0].kind == TokenKind.EOF

    def test_whitespace_only(self):
        tokens = tokenize("   \t\n  ")
        assert len(tokens) == 1
        assert tokens[0].kind == TokenKind.EOF


class TestLexerErrors:
    def test_unexpected_character(self):
        with pytest.raises(LexerError):
            tokenize("$")

    def test_unexpected_at_sign(self):
        with pytest.raises(LexerError):
            tokenize("@")

    def test_error_includes_location(self):
        with pytest.raises(LexerError) as exc_info:
            tokenize("$")
        assert exc_info.value.location is not None
        assert exc_info.value.location.line == 1

from __future__ import annotations

from src.errors import ParseError, SourceLocation
from src.lexer.tokens import Token, TokenKind
from src.parser.ast_nodes import (
    AddressOfExpr, AliasDecl, AsmBinding, AsmBlock, Assignment, BaseInit,
    BinaryExpr, CallExpr, CastExpr, CharLiteral,
    ClassDecl, DerefExpr, Expr, ExprStmt, FieldAccessExpr,
    FloatLiteral, ForStmt, FreeStmt, FunctionDecl, IdentifierExpr,
    IfStmt, ImportDecl, ImportItem, IndexExpr, InitExpr, IntLiteral,
    MallocExpr, MethodCallExpr, ModuleDecl, MultiDispatchExpr,
    NamedType, NullLiteral, ParamDecl, PrintStmt, Program,
    PtrType, ReturnStmt, SizeOfExpr, Stmt, StringLiteral,
    TypeDecl, TypeExpr, UnaryExpr, VarDecl, WhileStmt,
)


def _quote_asm_literal(value: str, quote: str) -> str:
    """Serialize a decoded Vela literal for the downstream DE1 grammar."""
    escaped: list[str] = []
    named_escapes = {"\n": "\\n", "\r": "\\r", "\t": "\\t"}
    for ch in value:
        if ch == "\\":
            escaped.append("\\\\")
        elif ch == quote:
            escaped.append(f"\\{quote}")
        elif ch in named_escapes:
            escaped.append(named_escapes[ch])
        elif ord(ch) < 0x20 or ord(ch) == 0x7F:
            escaped.append(f"\\x{ord(ch):02x}")
        else:
            escaped.append(ch)
    return f"{quote}{''.join(escaped)}{quote}"


def _serialize_asm_token(token: Token) -> str:
    if token.kind == TokenKind.STRING_LITERAL:
        return _quote_asm_literal(token.value, '"')
    if token.kind == TokenKind.CHAR_LITERAL:
        return _quote_asm_literal(token.value, "'")
    return token.value


class Parser:
    """Parses a list of Vela tokens into an AST."""

    def __init__(self, tokens: list[Token], filename: str = "<stdin>") -> None:
        self._tokens = tokens
        self._pos = 0
        self._file = filename
        self._uid = 0

    def _next_uid(self) -> int:
        self._uid += 1
        return self._uid

    def _cur(self) -> Token:
        if self._pos < len(self._tokens):
            return self._tokens[self._pos]
        return self._tokens[-1]  # EOF

    def _peek(self, offset: int = 0) -> Token:
        idx = self._pos + offset
        if idx < len(self._tokens):
            return self._tokens[idx]
        return self._tokens[-1]

    def _at(self, *kinds: TokenKind) -> bool:
        return self._cur().kind in kinds

    def _advance(self) -> Token:
        tok = self._cur()
        if self._pos < len(self._tokens) - 1:
            self._pos += 1
        return tok

    def _expect(self, kind: TokenKind, msg: str = "") -> Token:
        if not self._at(kind):
            token = self._cur()
            detail = msg or f"expected {self._kind_label(kind)}, got {self._token_label(token)}"
            raise ParseError(
                detail,
                token.location,
                span=token.span,
                hint=self._expected_hint(kind, token),
            )
        return self._advance()

    def _expect_module_name(self, msg: str = "expected module name") -> Token:
        # `null` is a public stdlib module. It remains a reserved literal in
        # expression/declaration positions and is accepted only as a path name.
        if self._at(TokenKind.IDENTIFIER, TokenKind.NULL_LITERAL):
            return self._advance()
        token = self._cur()
        raise ParseError(
            msg,
            token.location,
            span=token.span,
            hint="insert an identifier (or the stdlib module name 'null')",
        )

    def _kind_label(self, kind: TokenKind) -> str:
        labels = {
            TokenKind.SEMICOLON: "';'",
            TokenKind.LBRACE: "'{'",
            TokenKind.RBRACE: "'}'",
            TokenKind.LPAREN: "'('",
            TokenKind.RPAREN: "')'",
            TokenKind.LBRACKET: "'['",
            TokenKind.RBRACKET: "']'",
            TokenKind.COMMA: "','",
            TokenKind.COLON: "':'",
            TokenKind.DOT: "'.'",
            TokenKind.LT: "'<'",
            TokenKind.GT: "'>'",
            TokenKind.IDENTIFIER: "identifier",
            TokenKind.KW_MODULE: "'module'",
            TokenKind.KW_CLASS: "'class'",
            TokenKind.KW_RET: "'ret'",
            TokenKind.EOF: "end of file",
        }
        return labels.get(kind, kind.name)

    def _token_label(self, token: Token) -> str:
        if token.kind == TokenKind.EOF:
            return "end of file"
        if token.value:
            return f"{token.kind.name} ({token.value!r})"
        return token.kind.name

    def _expected_hint(self, kind: TokenKind, token: Token) -> str | None:
        if kind == TokenKind.SEMICOLON:
            return "statements and declarations must end with ';'"
        if kind == TokenKind.RBRACE and token.kind == TokenKind.EOF:
            return "close the block with '}'"
        if kind == TokenKind.RPAREN:
            return "close the argument list or condition with ')'"
        if kind == TokenKind.KW_MODULE and token.kind == TokenKind.IDENTIFIER:
            return "a Vela source file starts with a module declaration, for example: module app { ... }"
        if kind == TokenKind.IDENTIFIER and token.kind != TokenKind.IDENTIFIER:
            return "insert a name here"
        return None

    def _match(self, *kinds: TokenKind) -> Token | None:
        if self._at(*kinds):
            return self._advance()
        return None

    def _loc(self) -> SourceLocation:
        return self._cur().location

    def parse(self) -> Program:
        prog = Program(modules=[], location=self._loc())
        while not self._at(TokenKind.EOF):
            tags = self._parse_tags() if self._at(TokenKind.TAG_OPEN) else []
            prog.modules.append(self._parse_module(tags))
        return prog

    def _parse_module(self, tags: list[str] | None = None) -> ModuleDecl:
        loc = self._loc()
        self._expect(TokenKind.KW_MODULE)
        name = self._expect_module_name().value
        self._expect(TokenKind.LBRACE)
        mod = ModuleDecl(name=name, imports=[], body=[], tags=list(tags or []), location=loc)
        while not self._at(TokenKind.RBRACE, TokenKind.EOF):
            if self._at(TokenKind.KW_IMPORT):
                mod.imports.append(self._parse_import())
            else:
                mod.body.append(self._parse_top_level_decl())
        self._expect(TokenKind.RBRACE)
        return mod

    def _parse_import(self) -> ImportDecl:
        loc = self._loc()
        self._expect(TokenKind.KW_IMPORT)
        items: list[ImportItem] = []
        self._parse_import_tree([], items)
        self._expect(TokenKind.SEMICOLON)
        return ImportDecl(items=items, location=loc)

    def _parse_import_tree(self, prefix: list[str], items: list[ImportItem]) -> None:
        """import-tree: path | path :: * | path :: { import-list }"""
        path = list(prefix)
        while True:
            token = self._expect_module_name("expected an import path segment")
            path.append(token.value)
            if not self._match(TokenKind.DOUBLE_COLON):
                items.append(ImportItem(path=path, location=token.location))
                return
            if self._at(TokenKind.STAR):
                star = self._advance()
                items.append(ImportItem(path=path, glob=True, location=star.location))
                return
            if self._match(TokenKind.LBRACE):
                self._parse_import_list(path, items)
                return

    def _parse_import_list(self, prefix: list[str], items: list[ImportItem]) -> None:
        """import-list: import-item (, import-item)* ,?  with  import-item: import-tree | *"""
        while True:
            if self._at(TokenKind.STAR):
                star = self._advance()
                items.append(ImportItem(path=list(prefix), glob=True, location=star.location))
            else:
                self._parse_import_tree(prefix, items)
            if not self._match(TokenKind.COMMA) or self._at(TokenKind.RBRACE):
                break
        self._expect(TokenKind.RBRACE)

    def _parse_path(self, first: Token | None = None) -> Token:
        """identifier (:: identifier)*, returned as one token spelled with `::`."""
        token = first or self._expect(TokenKind.IDENTIFIER)
        segments = [token.value]
        while self._at(TokenKind.DOUBLE_COLON) and self._peek(1).kind in (
            TokenKind.IDENTIFIER, TokenKind.NULL_LITERAL,
        ):
            self._advance()
            segments.append(self._advance().value)
        if len(segments) == 1:
            return token
        return Token(TokenKind.IDENTIFIER, "::".join(segments), token.location, token.span)

    def _parse_top_level_decl(self):
        tags = self._parse_tags() if self._at(TokenKind.TAG_OPEN) else []
        if self._at(TokenKind.KW_MODULE):
            return self._parse_module(tags)
        if self._at(TokenKind.KW_ALIAS):
            node = self._parse_alias()
        elif self._at(TokenKind.KW_CLASS):
            node = self._parse_class()
        elif self._at(TokenKind.KW_TYPE):
            node = self._parse_type_decl()
        else:
            # function or global variable: starts with a type
            node = self._parse_func_or_var()
        node.tags = tags
        return node

    def _parse_tags(self) -> list[str]:
        self._expect(TokenKind.TAG_OPEN)
        tags: list[str] = []
        while not self._at(TokenKind.TAG_CLOSE, TokenKind.EOF):
            tags.append(self._expect(TokenKind.IDENTIFIER).value)
            self._match(TokenKind.COMMA)
        self._expect(TokenKind.TAG_CLOSE)
        return tags

    def _parse_alias(self) -> AliasDecl:
        loc = self._loc()
        self._expect(TokenKind.KW_ALIAS)
        name = self._expect(TokenKind.IDENTIFIER).value
        self._expect(TokenKind.ARROW)
        ty = self._parse_type_expr()
        self._expect(TokenKind.SEMICOLON)
        return AliasDecl(name=name, target_type=ty, location=loc)

    def _parse_class(self) -> ClassDecl:
        loc = self._loc()
        self._expect(TokenKind.KW_CLASS)
        name = self._expect(TokenKind.IDENTIFIER).value
        parent = None
        if self._match(TokenKind.COLON):
            parent = self._parse_path().value
        self._expect(TokenKind.LBRACE)
        cls = ClassDecl(name=name, parent=parent, fields=[], methods=[], location=loc)
        while not self._at(TokenKind.RBRACE, TokenKind.EOF):
            self._parse_class_member(cls)
        self._expect(TokenKind.RBRACE)
        return cls

    def _parse_class_member(self, cls: ClassDecl) -> None:
        tags: list[str] = []
        if self._at(TokenKind.TAG_OPEN):
            tags = self._parse_tags()

        if self._at(TokenKind.KW_ONALLOC):
            if cls.on_alloc is not None:
                token = self._cur()
                raise ParseError(
                    f"class '{cls.name}' has duplicate OnAlloc",
                    token.location,
                    span=token.span,
                    hint="a class can define OnAlloc only once",
                )
            cls.on_alloc = self._parse_on_alloc()
            cls.on_alloc.tags = tags
            return
        if self._at(TokenKind.KW_ONFREE):
            if cls.on_free is not None:
                token = self._cur()
                raise ParseError(
                    f"class '{cls.name}' has duplicate OnFree",
                    token.location,
                    span=token.span,
                    hint="a class can define OnFree only once",
                )
            cls.on_free = self._parse_on_free()
            cls.on_free.tags = tags
            return

        # method or field: peek ahead to distinguish
        # if it's a type followed by name followed by '(' → method
        if self._is_type_start():
            saved = self._pos
            ty = self._parse_type_expr()
            if self._at(TokenKind.IDENTIFIER):
                name_tok = self._peek()
                if self._peek(1).kind == TokenKind.LPAREN:
                    # method
                    name = self._advance().value
                    meth = self._parse_function_body(ty, name)
                    meth.location = ty.location
                    meth.tags = tags
                    cls.methods.append(meth)
                    return
                else:
                    # field
                    name = self._advance().value
                    init = None
                    if self._match(TokenKind.ASSIGN):
                        init = self._parse_expr()
                    self._expect(TokenKind.SEMICOLON)
                    cls.fields.append(VarDecl(type_expr=ty, name=name, initializer=init, tags=tags, location=ty.location))
                    return
            # fallback: rewind
            self._pos = saved

        token = self._cur()
        raise ParseError(
            f"unexpected token in class body: {token.value!r}",
            token.location,
            span=token.span,
            hint="class bodies can contain fields, methods, OnAlloc, and OnFree",
        )

    def _parse_on_alloc(self) -> FunctionDecl:
        loc = self._loc()
        self._expect(TokenKind.KW_ONALLOC)
        self._expect(TokenKind.LPAREN)
        params = self._parse_param_list()
        self._expect(TokenKind.RPAREN)
        base_init = None
        if self._at(TokenKind.COLON):
            init_loc = self._advance().location
            class_name = self._parse_path().value
            base_init = BaseInit(
                class_name=class_name,
                kwargs=self._parse_named_args(),
                location=init_loc,
            )
        body = self._parse_block()
        return FunctionDecl(
            return_type=NamedType(name="U0"), name="OnAlloc", params=params,
            body=body, base_init=base_init, location=loc,
        )

    def _parse_on_free(self) -> FunctionDecl:
        loc = self._loc()
        self._expect(TokenKind.KW_ONFREE)
        if self._match(TokenKind.LPAREN):
            self._expect(TokenKind.RPAREN)
        body = self._parse_block()
        return FunctionDecl(return_type=NamedType(name="U0"), name="OnFree", params=[], body=body, location=loc)

    def _parse_type_decl(self) -> TypeDecl:
        loc = self._loc()
        self._expect(TokenKind.KW_TYPE)
        name = self._expect(TokenKind.IDENTIFIER).value
        parent = None
        if self._match(TokenKind.COLON):
            parent = self._parse_path().value
        self._expect(TokenKind.LBRACE)
        td = TypeDecl(name=name, parent=parent, methods=[], location=loc)
        while not self._at(TokenKind.RBRACE, TokenKind.EOF):
            method_tags = self._parse_tags() if self._at(TokenKind.TAG_OPEN) else []
            method_loc = self._loc()
            self._expect(TokenKind.KW_SKELETON)
            ty = self._parse_type_expr()
            n = self._expect(TokenKind.IDENTIFIER).value
            self._expect(TokenKind.LPAREN)
            params = self._parse_param_list()
            self._expect(TokenKind.RPAREN)
            self._expect(TokenKind.SEMICOLON)
            meth = FunctionDecl(
                return_type=ty,
                name=n,
                params=params,
                body=[],
                is_skeleton=True,
                tags=method_tags,
                location=method_loc,
            )
            td.methods.append(meth)
        self._expect(TokenKind.RBRACE)
        return td

    def _is_type_start(self) -> bool:
        return self._at(
            TokenKind.TY_U0, TokenKind.TY_U8, TokenKind.TY_I8,
            TokenKind.TY_U16, TokenKind.TY_I16, TokenKind.TY_F16,
            TokenKind.TY_PTR, TokenKind.IDENTIFIER,
        )

    def _parse_func_or_var(self):
        loc = self._loc()
        ty = self._parse_type_expr()
        name = self._expect(TokenKind.IDENTIFIER).value

        if self._at(TokenKind.LPAREN):
            fn = self._parse_function_body(ty, name)
            fn.location = loc
            return fn

        # variable declaration
        init = None
        if self._match(TokenKind.ASSIGN):
            init = self._parse_expr()
        self._expect(TokenKind.SEMICOLON)
        return VarDecl(type_expr=ty, name=name, initializer=init, location=loc)

    def _parse_function_body(self, ret_type: TypeExpr, name: str) -> FunctionDecl:
        self._expect(TokenKind.LPAREN)
        params = self._parse_param_list()
        self._expect(TokenKind.RPAREN)
        if self._at(TokenKind.SEMICOLON):
            # skeleton declaration with no body
            self._advance()
            return FunctionDecl(return_type=ret_type, name=name, params=params, body=[], is_skeleton=True)
        body = self._parse_block()
        return FunctionDecl(return_type=ret_type, name=name, params=params, body=body)

    def _parse_param_list(self) -> list[ParamDecl]:
        params: list[ParamDecl] = []
        if self._at(TokenKind.RPAREN):
            return params
        params.append(self._parse_param())
        while self._match(TokenKind.COMMA):
            params.append(self._parse_param())
        return params

    def _parse_param(self) -> ParamDecl:
        loc = self._loc()
        ty = self._parse_type_expr()
        name = self._expect(TokenKind.IDENTIFIER).value
        return ParamDecl(type_expr=ty, name=name, location=loc)

    def _parse_type_expr(self) -> TypeExpr:
        loc = self._loc()
        if self._match(TokenKind.TY_PTR):
            self._expect(TokenKind.LT)
            inner = self._parse_type_expr()
            self._expect(TokenKind.GT)
            return PtrType(inner=inner, location=loc)
        tok = self._advance()
        if tok.kind in (TokenKind.IDENTIFIER, TokenKind.NULL_LITERAL) and self._at(TokenKind.DOUBLE_COLON):
            tok = self._parse_path(tok)
        type_map = {
            TokenKind.TY_U0: "U0", TokenKind.TY_U8: "U8", TokenKind.TY_I8: "I8",
            TokenKind.TY_U16: "U16", TokenKind.TY_I16: "I16", TokenKind.TY_F16: "F16",
            TokenKind.IDENTIFIER: tok.value,
        }
        if tok.kind in type_map:
            return NamedType(name=type_map[tok.kind], location=loc)
        raise ParseError(
            f"expected type, got {self._token_label(tok)}",
            loc,
            span=tok.span,
            hint="use a primitive type, class name, alias, or Ptr<T>",
        )

    def _parse_block(self) -> list[Stmt]:
        self._expect(TokenKind.LBRACE)
        stmts: list[Stmt] = []
        while not self._at(TokenKind.RBRACE, TokenKind.EOF):
            stmts.append(self._parse_stmt())
        self._expect(TokenKind.RBRACE)
        return stmts

    def _parse_stmt(self) -> Stmt:
        if self._at(TokenKind.KW_RET):
            return self._parse_return()
        if self._at(TokenKind.KW_IF):
            return self._parse_if()
        if self._at(TokenKind.KW_FOR):
            return self._parse_for()
        if self._at(TokenKind.KW_WHILE):
            return self._parse_while()
        if self._at(TokenKind.KW_ASM):
            return self._parse_asm()
        if self._at(TokenKind.BI_FREE):
            return self._parse_free_stmt()
        if self._at(TokenKind.BI_PRINT):
            return self._parse_print_stmt()

        # variable declaration inside function body
        if self._is_type_start() and self._is_local_var_decl():
            return self._parse_local_var_decl()

        # expression or assignment statement
        return self._parse_expr_or_assign()

    def _is_local_var_decl(self) -> bool:
        """Lookahead to determine if this is a local var decl (type name =|;)."""
        saved = self._pos
        try:
            self._parse_type_expr()
            result = self._at(TokenKind.IDENTIFIER)
            if result:
                self._advance()
                result = self._at(TokenKind.ASSIGN, TokenKind.SEMICOLON)
            return result
        except ParseError:
            return False
        finally:
            self._pos = saved

    def _parse_local_var_decl(self) -> VarDecl:
        loc = self._loc()
        ty = self._parse_type_expr()
        name = self._expect(TokenKind.IDENTIFIER).value
        init = None
        if self._match(TokenKind.ASSIGN):
            init = self._parse_expr()
        self._expect(TokenKind.SEMICOLON)
        return VarDecl(type_expr=ty, name=name, initializer=init, location=loc)

    def _parse_return(self) -> ReturnStmt:
        loc = self._loc()
        self._expect(TokenKind.KW_RET)
        value = None
        if not self._at(TokenKind.SEMICOLON):
            value = self._parse_expr()
        self._expect(TokenKind.SEMICOLON)
        return ReturnStmt(value=value, location=loc)

    def _parse_if(self) -> IfStmt:
        loc = self._loc()
        self._expect(TokenKind.KW_IF)
        self._expect(TokenKind.LPAREN)
        cond = self._parse_expr()
        self._expect(TokenKind.RPAREN)
        then_body = self._parse_block()
        else_body: list[Stmt] = []
        if self._match(TokenKind.KW_ELSE):
            if self._at(TokenKind.KW_IF):
                else_body = [self._parse_if()]
            else:
                else_body = self._parse_block()
        return IfStmt(condition=cond, then_body=then_body, else_body=else_body, location=loc)

    def _parse_for(self) -> ForStmt:
        loc = self._loc()
        self._expect(TokenKind.KW_FOR)
        self._expect(TokenKind.LPAREN)
        init = self._parse_for_init()
        cond = self._parse_expr()
        self._expect(TokenKind.SEMICOLON)
        update = self._parse_for_update()
        self._expect(TokenKind.RPAREN)
        body = self._parse_block()
        return ForStmt(init=init, condition=cond, update=update, body=body, location=loc)

    def _parse_for_init(self) -> Stmt:
        if self._is_type_start() and self._is_local_var_decl():
            return self._parse_local_var_decl()
        return self._parse_expr_or_assign()

    def _parse_for_update(self) -> Stmt:
        expr = self._parse_expr()
        # handle i++ / i-- as expression statements
        return ExprStmt(expr=expr, location=expr.location)

    def _parse_while(self) -> WhileStmt:
        loc = self._loc()
        self._expect(TokenKind.KW_WHILE)
        self._expect(TokenKind.LPAREN)
        cond = self._parse_expr()
        self._expect(TokenKind.RPAREN)
        body = self._parse_block()
        return WhileStmt(condition=cond, body=body, location=loc)

    def _parse_free_stmt(self) -> FreeStmt:
        loc = self._loc()
        self._expect(TokenKind.BI_FREE)
        self._expect(TokenKind.LPAREN)
        expr = self._parse_expr()
        self._expect(TokenKind.RPAREN)
        self._expect(TokenKind.SEMICOLON)
        return FreeStmt(expr=expr, location=loc)

    def _parse_print_stmt(self) -> PrintStmt:
        loc = self._loc()
        self._expect(TokenKind.BI_PRINT)
        self._expect(TokenKind.LPAREN)
        val = self._parse_expr()
        fmt = None
        if self._match(TokenKind.COMMA):
            fmt = self._parse_expr()
        self._expect(TokenKind.RPAREN)
        self._expect(TokenKind.SEMICOLON)
        return PrintStmt(value=val, fmt=fmt, location=loc)

    def _parse_asm(self) -> AsmBlock:
        loc = self._loc()
        self._expect(TokenKind.KW_ASM)
        self._expect(TokenKind.LPAREN)
        bindings: list[AsmBinding] = []
        inputs: list[AsmBinding] = []
        outputs: list[AsmBinding] = []
        while not self._at(TokenKind.RPAREN, TokenKind.EOF):
            binding_loc = self._loc()
            tags = self._parse_tags()
            reg = self._expect(TokenKind.IDENTIFIER).value
            self._expect(TokenKind.ASSIGN)
            var = self._expect(TokenKind.IDENTIFIER).value
            binding = AsmBinding(
                tags=tags,
                register=reg,
                variable=var,
                location=binding_loc,
            )
            bindings.append(binding)
            if "in" in tags:
                inputs.append(binding)
            if "out" in tags:
                outputs.append(binding)
            self._match(TokenKind.SEMICOLON)
        self._expect(TokenKind.RPAREN)
        self._expect(TokenKind.LBRACE)
        # here I collect raw assembly lines, grouping tokens by source line number
        body_lines: list[str] = []
        current_line = -1
        current_tokens: list[str] = []
        while not self._at(TokenKind.RBRACE, TokenKind.EOF):
            tok = self._advance()
            if tok.kind == TokenKind.TAG_OPEN:
                raise self._asm_body_tag_error(tok)
            tok_line = tok.location.line if tok.location else -1
            if tok_line != current_line and current_tokens:
                body_lines.append(" ".join(current_tokens))
                current_tokens = []
            current_line = tok_line
            current_tokens.append(_serialize_asm_token(tok))
        if current_tokens:
            body_lines.append(" ".join(current_tokens))
        self._expect(TokenKind.RBRACE)
        return AsmBlock(
            bindings=bindings,
            inputs=inputs,
            outputs=outputs,
            body=body_lines,
            location=loc,
        )

    def _asm_body_tag_error(self, tag_open: Token) -> ParseError:
        """The body is raw DE1, which has no [[...]] syntax; bindings belong in ASM(...)."""
        name = self._cur()
        if name.kind == TokenKind.IDENTIFIER and name.value in ("in", "out"):
            return ParseError(
                f"ASM binding [[{name.value}]] must be declared inside ASM(...), not in the raw body",
                tag_open.location,
                span=tag_open.span,
                hint=f"write ASM([[{name.value}]] R0 = x;) {{ ... }}; the body is raw DE1 assembly",
            )
        return ParseError(
            "tags are not valid inside the raw ASM body",
            tag_open.location,
            span=tag_open.span,
            hint="the body is raw DE1 assembly; tags belong to declarations and ASM(...) bindings",
        )

    def _parse_expr_or_assign(self) -> Stmt:
        loc = self._loc()
        expr = self._parse_expr()

        assign_ops = {
            TokenKind.ASSIGN: "=",
            TokenKind.PLUS_EQ: "+=",
            TokenKind.MINUS_EQ: "-=",
            TokenKind.STAR_EQ: "*=",
            TokenKind.SLASH_EQ: "/=",
        }

        for tok_kind, op_str in assign_ops.items():
            if self._match(tok_kind):
                value = self._parse_expr()
                self._expect(TokenKind.SEMICOLON)
                return Assignment(target=expr, value=value, op=op_str, location=loc)

        self._expect(TokenKind.SEMICOLON)
        return ExprStmt(expr=expr, location=loc)

    def _parse_expr(self) -> Expr:
        return self._parse_or()

    def _parse_or(self) -> Expr:
        left = self._parse_and()
        while self._at(TokenKind.OR):
            op = self._advance().value
            right = self._parse_and()
            left = BinaryExpr(op=op, left=left, right=right, location=left.location)
        return left

    def _parse_and(self) -> Expr:
        left = self._parse_equality()
        while self._at(TokenKind.AND):
            op = self._advance().value
            right = self._parse_equality()
            left = BinaryExpr(op=op, left=left, right=right, location=left.location)
        return left

    def _parse_equality(self) -> Expr:
        left = self._parse_comparison()
        while self._at(TokenKind.EQ, TokenKind.NEQ):
            op = self._advance().value
            right = self._parse_comparison()
            left = BinaryExpr(op=op, left=left, right=right, location=left.location)
        return left

    def _parse_comparison(self) -> Expr:
        left = self._parse_additive()
        while self._at(TokenKind.LT, TokenKind.GT, TokenKind.LTE, TokenKind.GTE):
            op = self._advance().value
            right = self._parse_additive()
            left = BinaryExpr(op=op, left=left, right=right, location=left.location)
        return left

    def _parse_additive(self) -> Expr:
        left = self._parse_multiplicative()
        while self._at(TokenKind.PLUS, TokenKind.MINUS):
            op = self._advance().value
            right = self._parse_multiplicative()
            left = BinaryExpr(op=op, left=left, right=right, location=left.location)
        return left

    def _parse_multiplicative(self) -> Expr:
        left = self._parse_unary()
        while self._at(TokenKind.STAR, TokenKind.SLASH, TokenKind.PERCENT):
            op = self._advance().value
            right = self._parse_unary()
            left = BinaryExpr(op=op, left=left, right=right, location=left.location)
        return left

    def _parse_unary(self) -> Expr:
        if self._at(TokenKind.NOT):
            loc = self._loc()
            op = self._advance().value
            operand = self._parse_unary()
            return UnaryExpr(op=op, operand=operand, location=loc)
        if self._at(TokenKind.MINUS):
            loc = self._loc()
            op = self._advance().value
            operand = self._parse_unary()
            return UnaryExpr(op=op, operand=operand, location=loc)
        if self._at(TokenKind.STAR):
            loc = self._loc()
            self._advance()
            operand = self._parse_unary()
            return DerefExpr(operand=operand, location=loc)
        if self._at(TokenKind.AMPERSAND):
            loc = self._loc()
            self._advance()
            operand = self._parse_unary()
            return AddressOfExpr(operand=operand, location=loc)
        return self._parse_postfix()

    def _parse_postfix(self) -> Expr:
        expr = self._parse_primary()
        while True:
            if self._at(TokenKind.DOT):
                self._advance()
                name_tok = self._expect(TokenKind.IDENTIFIER)
                name = name_tok.value
                if self._at(TokenKind.LPAREN):
                    self._advance()
                    args = self._parse_arg_list()
                    self._expect(TokenKind.RPAREN)
                    expr = MethodCallExpr(
                        obj=expr,
                        method=name,
                        args=args,
                        location=expr.location,
                        method_location=name_tok.location,
                    )
                else:
                    expr = FieldAccessExpr(
                        obj=expr,
                        field_name=name,
                        location=expr.location,
                        field_location=name_tok.location,
                    )
            elif self._at(TokenKind.LBRACKET):
                self._advance()
                idx = self._parse_expr()
                self._expect(TokenKind.RBRACKET)
                expr = IndexExpr(obj=expr, index=idx, location=expr.location)
            elif self._at(TokenKind.PLUS_PLUS):
                loc = self._loc()
                self._advance()
                expr = UnaryExpr(op="post++", operand=expr, location=loc)
            elif self._at(TokenKind.MINUS_MINUS):
                loc = self._loc()
                self._advance()
                expr = UnaryExpr(op="post--", operand=expr, location=loc)
            else:
                break
        return expr

    def _parse_primary(self) -> Expr:
        loc = self._loc()

        if self._at(TokenKind.INT_LITERAL):
            tok = self._advance()
            val_str = tok.value.replace("_", "")
            if val_str.startswith(("0x", "0X")):
                val = int(val_str, 16)
            elif val_str.startswith(("0b", "0B")):
                val = int(val_str, 2)
            else:
                val = int(val_str)
            return IntLiteral(value=val, location=loc, span=tok.span)

        if self._at(TokenKind.FLOAT_LITERAL):
            tok = self._advance()
            return FloatLiteral(value=float(tok.value.replace("_", "")), location=loc, span=tok.span)

        if self._at(TokenKind.STRING_LITERAL):
            tok = self._advance()
            return StringLiteral(value=tok.value, location=loc, span=tok.span)

        if self._at(TokenKind.CHAR_LITERAL):
            tok = self._advance()
            return CharLiteral(value=tok.value, location=loc, span=tok.span)

        if self._at(TokenKind.NULL_LITERAL) and self._peek(1).kind != TokenKind.DOUBLE_COLON:
            tok = self._advance()
            return NullLiteral(location=loc, span=tok.span)
        if self._at(TokenKind.NULL_LITERAL):
            # `null` is also the stdlib module name: a path that starts with it.
            tok = self._parse_path(self._advance())
            if self._match(TokenKind.LPAREN):
                args = self._parse_arg_list()
                self._expect(TokenKind.RPAREN)
                return CallExpr(callee=IdentifierExpr(name=tok.value, location=loc, span=tok.span),
                                args=args, location=loc, span=tok.span)
            return IdentifierExpr(name=tok.value, location=loc, span=tok.span)

        # multi-dispatch: {a, b}.method(args)
        if self._at(TokenKind.LBRACE):
            return self._parse_multi_dispatch_or_set()

        # Init<T>(...)
        if self._at(TokenKind.BI_INIT):
            return self._parse_init_expr()

        # Malloc(size)
        if self._at(TokenKind.BI_MALLOC):
            return self._parse_malloc_expr()

        # SizeOf(T)
        if self._at(TokenKind.BI_SIZEOF):
            return self._parse_sizeof_expr()

        # Cast<T>(expr)
        if self._at(TokenKind.BI_CAST):
            return self._parse_cast_expr()

        # Identifier, qualified path, or function call
        if self._at(TokenKind.IDENTIFIER):
            tok = self._parse_path()
            if self._at(TokenKind.LPAREN):
                self._advance()
                args = self._parse_arg_list()
                self._expect(TokenKind.RPAREN)
                return CallExpr(
                    callee=IdentifierExpr(name=tok.value, location=loc, span=tok.span),
                    args=args,
                    location=loc,
                    span=tok.span,
                )
            return IdentifierExpr(name=tok.value, location=loc, span=tok.span)

        # Parenthesized expr
        if self._at(TokenKind.LPAREN):
            self._advance()
            expr = self._parse_expr()
            self._expect(TokenKind.RPAREN)
            return expr

        token = self._cur()
        raise ParseError(
            f"unexpected token in expression: {self._token_label(token)}",
            loc,
            span=token.span,
            hint="expected a literal, identifier, function call, or parenthesized expression",
        )

    def _parse_init_expr(self) -> InitExpr:
        loc = self._loc()
        self._expect(TokenKind.BI_INIT)
        self._expect(TokenKind.LT)
        class_name = self._parse_path().value
        self._expect(TokenKind.GT)
        return InitExpr(class_name=class_name, kwargs=self._parse_named_args(), location=loc)

    def _parse_named_args(self) -> list[tuple[str, Expr]]:
        self._expect(TokenKind.LPAREN)
        kwargs: list[tuple[str, Expr]] = []
        while not self._at(TokenKind.RPAREN, TokenKind.EOF):
            key = self._expect(TokenKind.IDENTIFIER).value
            self._expect(TokenKind.COLON)
            val = self._parse_expr()
            kwargs.append((key, val))
            if not self._match(TokenKind.COMMA):
                break
        self._expect(TokenKind.RPAREN)
        return kwargs

    def _parse_malloc_expr(self) -> MallocExpr:
        loc = self._loc()
        self._expect(TokenKind.BI_MALLOC)
        self._expect(TokenKind.LPAREN)
        size = self._parse_expr()
        self._expect(TokenKind.RPAREN)
        return MallocExpr(size=size, location=loc)

    def _parse_sizeof_expr(self) -> SizeOfExpr:
        loc = self._loc()
        self._expect(TokenKind.BI_SIZEOF)
        self._expect(TokenKind.LPAREN)
        ty = self._parse_type_expr()
        self._expect(TokenKind.RPAREN)
        return SizeOfExpr(target_type=ty, location=loc)

    def _parse_cast_expr(self) -> CastExpr:
        loc = self._loc()
        self._expect(TokenKind.BI_CAST)
        self._expect(TokenKind.LT)
        ty = self._parse_type_expr()
        self._expect(TokenKind.GT)
        self._expect(TokenKind.LPAREN)
        operand = self._parse_expr()
        self._expect(TokenKind.RPAREN)
        return CastExpr(target_type=ty, operand=operand, location=loc)

    def _parse_multi_dispatch_or_set(self) -> Expr:
        loc = self._loc()
        self._expect(TokenKind.LBRACE)
        targets: list[Expr] = []
        while not self._at(TokenKind.RBRACE, TokenKind.EOF):
            targets.append(self._parse_expr())
            if not self._match(TokenKind.COMMA):
                break
        self._expect(TokenKind.RBRACE)
        self._expect(TokenKind.DOT)
        method = self._expect(TokenKind.IDENTIFIER).value
        self._expect(TokenKind.LPAREN)
        args = self._parse_arg_list()
        self._expect(TokenKind.RPAREN)
        return MultiDispatchExpr(targets=targets, method=method, args=args, location=loc)

    def _parse_arg_list(self) -> list[Expr]:
        args: list[Expr] = []
        if self._at(TokenKind.RPAREN):
            return args
        args.append(self._parse_expr())
        while self._match(TokenKind.COMMA):
            args.append(self._parse_expr())
        return args

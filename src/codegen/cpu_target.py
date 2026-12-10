"""The current CPU target: owned symbols and semantic source-ASM lowering.

IR names are compiler identities, not assembler spellings.  Only the role-aware
methods below turn them into target symbols.  Raw ASM is bound separately, in
operand positions; registers and literal text never pass through a name map.
"""
from __future__ import annotations

import re
from collections.abc import Callable, Hashable

from src.errors import CodeGenError
from src.optimizer.asm_comments import comment_free_lines, mask_de1_comments


CONDITIONS = frozenset({
    "EQ", "NE", "LT", "GT", "LE", "GE", "MI", "PL", "CS", "CC",
    "HI", "LS", "VS", "VC", "AL", "NV",
})
RUNTIME_NAMES = ("__syscall", "__vdispatch", "__malloc", "__free")
RUNTIME_DATA = {
    "__heap_start": "__malloc", "__free_list_head": "__malloc",
    "__syscall_param": "__syscall", "__syscall_id": "__syscall",
}
_IDENT = r"[^\W\d]\w*"
_LABEL = re.compile(rf"^\s*({_IDENT})\s*:\s*$")
_TOKENS = re.compile(rf'''"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|{_IDENT}''')
_OPERAND_TOKEN = re.compile(
    r"(?:[RQA]\d+|SP|LR|PC|LE|HEX|V(?:B)?[+-]?[\d_]+|F[+-]?[\d_.]+)",
    re.IGNORECASE,
)
# SP (R13), LR (R14) and the frame pointer R11 belong to the enclosing function's frame.
_FRAME_REGISTER = re.compile(r"\b(?:SP|LR|R1[134])\b", re.IGNORECASE)
_SHIFT = re.compile(r"^(LSL|LSR|ASR|ROR)(.*)$", re.IGNORECASE)
_AMOUNT = re.compile(r"^\s*#?\s*(VB|V)?\s*([+-]?\s*[\d_]+)\s*$", re.IGNORECASE)


class CpuSymbols:
    """One deterministic, collision-free target namespace per compilation."""

    def __init__(self) -> None:
        self._roles: dict[str, dict[Hashable, str]] = {}
        self.generated_locals: set[str] = set()
        self.protected: set[str] = {"main", "_vela_end"}
        self._inline_definitions: dict[str, list[tuple[Hashable, str, str]]] = {}
        self.function("main")  # source entry body is always _vela_f0
        for name in RUNTIME_NAMES:
            self.runtime(name)

    def _symbol(self, role: str, key: Hashable) -> str:
        table = self._roles.setdefault(role, {})
        if key not in table:
            table[key] = f"_vela_{role}{len(table)}"
        return table[key]

    def function(self, name: str) -> str:
        symbol = self._symbol("f", name)
        self.protected.add(symbol)
        return symbol

    def data(self, name: str) -> str:
        return self._symbol("d", name)

    def runtime(self, name: str) -> str:
        symbol = self._symbol("r", name)
        self.protected.add(symbol)
        return symbol

    def local(self, owner: Hashable, name: Hashable) -> str:
        symbol = self._symbol("l", (owner, name))
        self.generated_locals.add(symbol)
        return symbol

    def inline_local(self, block: Hashable, name: str) -> str:
        symbol = self._symbol("i", (block, name))
        self.generated_locals.add(symbol)
        return symbol

    def register_inline(self, block: Hashable, owner: str, lines: list[str]) -> None:
        asm_label_names(lines)  # validate duplicates before reserving anything
        for line in comment_free_lines(lines):
            if match := _LABEL.fullmatch(line):
                name = match.group(1)
                definition = (block, owner, self.inline_local(block, name))
                self._inline_definitions.setdefault(name, []).append(definition)

    def inline_definition(self, block: Hashable | None, name: str) -> tuple[str, str] | None:
        definitions = self._inline_definitions.get(name, [])
        for scope, owner, symbol in definitions:
            if scope == block:
                return owner, symbol
        if len(definitions) == 1:
            return definitions[0][1:]
        if len(definitions) > 1:
            raise CodeGenError(f"ambiguous nonlocal inline ASM label '{name}'")
        return None

    def entry(self) -> str:
        return "main"

    def end(self) -> str:
        return "_vela_end"

    def call(self, name: str) -> str:
        return self.runtime(name) if name in RUNTIME_NAMES else self.function(name)

    def resolve(self, name: str) -> tuple[str, str] | None:
        for role in ("f", "d", "r"):
            if name in self._roles.get(role, {}):
                return role, self._roles[role][name]
        return None


def code_pointer(destination: str, label: str, condition: str = "") -> list[str]:
    """Fixed-size 16-bit code address; high12 rejects pointer overflow."""
    if destination.upper() in {"PC", "R15"}:
        raise CodeGenError("a direct code jump must use B, not a multiword PC load")
    if destination.upper() == "HEX":
        # HEX can be Operand2 but not Rn: its Rn encoding reads LR. Build the
        # pointer in a preserved GP scratch, then use the HEX destination bank.
        return [f"    PUSH{condition} R12", *code_pointer("R12", label, condition),
                f"    MOV{condition} HEX, R12", f"    POP{condition} R12"]
    return [
        f"    MOV{condition} {destination}, V({label} >> 4)",
        f"    LSL{condition} {destination}, {destination}, V4",
        f"    ORR{condition} {destination}, {destination}, V({label} & 15)",
    ]


def data_pointer(destination: str, label: str, condition: str = "") -> list[str]:
    if destination.upper() == "HEX":
        return [f"    PUSH{condition} R12", f"    MOV{condition} R12, ={label}",
                f"    MOV{condition} HEX, R12", f"    POP{condition} R12"]
    return [f"    MOV{condition} {destination}, ={label}"]


def _named_memory_access(base: str, destination: str, address: str,
                         condition: str) -> list[str]:
    """Wide named ASM memory access without undeclared scratch clobbers."""
    if base in {"MOV", "MOVM"} and destination.upper() not in {"PC", "R15", "HEX", "LE"}:
        return [f"    MOV{condition} {destination}, ={address}",
                f"    {base}{condition} {destination}, [{destination}]",
                f"    ADD{condition} {'R10' if destination.upper() == 'R12' else 'R12'}, {'R10' if destination.upper() == 'R12' else 'R12'}, V0"]
    if destination.upper() in {"PC", "R15"} and base in {"MOV", "MOVM"}:
        # Preserve GP state and restore the stack before transferring control.
        # POP PC uses the loaded target; the second stack slot saves R12.
        return [f"    PUSH{condition} R12", f"    PUSH{condition} R12",
                f"    MOV{condition} R12, ={address}",
                f"    {base}{condition} R12, [R12]", f"    ADD{condition} R10, R10, V0",
                f"    PUSH{condition} R10", f"    MOV{condition} R10, SP",
                f"    ADD{condition} R10, R10, V4", f"    SAVEM{condition} R12, [R10]",
                f"    POP{condition} R10", f"    POP{condition} R12", f"    POP{condition} PC"]
    scratch = "R10" if destination.upper() == "R12" else "R12"
    lines = [f"    PUSH{condition} {scratch}"]
    value = destination
    if base in {"SAVE", "SAVEM"} and destination.upper() in {"SP", "R13"}:
        # A store of SP observes its pre-lowering value, not the pushed frame.
        lines.extend([f"    PUSH{condition} R10", f"    MOV{condition} R10, SP",
                      f"    ADD{condition} R10, R10, V4"])
        value = "R10"
    lines.extend([f"    MOV{condition} {scratch}, ={address}",
                  f"    {base}{condition} {value}, [{scratch}]"])
    if value == "R10" and destination.upper() in {"SP", "R13"}:
        lines.append(f"    POP{condition} R10")
    lines.append(f"    POP{condition} {scratch}")
    return lines


def _split_operands(text: str) -> list[str]:
    """Split commas outside bracket/expression/literal spans."""
    parts: list[str] = []
    start = depth = 0
    quote = ""
    escaped = False
    for index, char in enumerate(text):
        if quote:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                quote = ""
        elif char in "\"'":
            quote = char
        elif char in "([{":
            depth += 1
        elif char in ")]}":
            depth -= 1
        elif char == "," and depth == 0:
            parts.append(text[start:index].strip())
            start = index + 1
    parts.append(text[start:].strip())
    return parts


def _map_identifiers(text: str, resolve: Callable[[str], str]) -> str:
    def replace(match: re.Match[str]) -> str:
        token = match.group()
        if token[0] in "\"'" or _OPERAND_TOKEN.fullmatch(token):
            return token
        # V(expr) is a syntax marker, not a user identifier named V.
        if token.upper() in {"V", "VB", "F"} and re.match(r"\s*[+\-\d.(]", text[match.end():]):
            return token
        # A barrel shift follows its register, in the same operand or as the
        # next one (`R6, ASR V5`), where the amount follows the keyword.
        if token.upper() in {"LSL", "LSR", "ASR", "ROR"} and (
                re.search(r"(?:R\d+|LR|SP|PC|LE|HEX)\s*,?\s*$", text[:match.start()], re.IGNORECASE)
                or not text[:match.start()].strip()
                and re.match(r"\s*(?:#|VB?\b|VB?[+\-\d]|[+\-\d])", text[match.end():], re.IGNORECASE)):
            return token
        return resolve(token)
    mapped = _TOKENS.sub(replace, text)
    # Vela's parser separates punctuation tokens. The CPU expression marker
    # specifically requires V(, with no gap; only normalize unquoted spans.
    return re.sub(r'''"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\bV\s+\(''',
                  lambda match: match.group() if match.group()[0] in "\"'" else "V(",
                  mapped, flags=re.IGNORECASE)


def asm_label_names(lines: list[str]) -> set[str]:
    names: set[str] = set()
    for line in comment_free_lines(lines):
        match = _LABEL.fullmatch(line)
        if match:
            name = match.group(1)
            if name in names:
                raise CodeGenError(f"duplicate inline ASM label '{name}' in one block")
            names.add(name)
    return names


def asm_control_flow(lines: list[str]) -> tuple[set[str], bool, bool]:
    """Nonlocal referenced identities, indirect control, and explicit BL use."""
    local = asm_label_names(lines)
    references: set[str] = set()
    dynamic = linked = False
    for line in comment_free_lines(lines):
        stripped = line.strip()
        if not stripped or _LABEL.fullmatch(stripped):
            continue
        normalized = normalize_asm_line(stripped)
        parts = normalized.split(None, 1)
        mnemonic = parts[0].upper()
        operands = _split_operands(parts[1]) if len(parts) > 1 else []
        base = mnemonic[:-2] if mnemonic[-2:] in CONDITIONS else mnemonic
        if base in {"B", "BL"}:
            linked |= base == "BL"
            target = operands[0] if operands else ""
            if target in local:
                continue
            if not re.fullmatch(_IDENT, target) or _OPERAND_TOKEN.fullmatch(target):
                dynamic = True
            else:
                references.add(target)
            continue
        if operands and operands[0].upper() in {"PC", "R15"}:
            target = operands[1].lstrip("= ") if base == "MOV" and len(operands) == 2 else ""
            dynamic |= not bool(re.fullmatch(_IDENT, target) and not _OPERAND_TOKEN.fullmatch(target))
        # Address-taken functions and runtime data are dependencies too.  The
        # caller filters these identities against declarations, not literals.
        for operand in operands[1:]:
            def collect(name: str) -> str:
                if name not in local:
                    references.add(name)
                return name
            _map_identifiers(operand, collect)
    return references, dynamic, linked


def asm_is_linear(lines: list[str]) -> bool:
    """Whether a block runs straight through: no labels, no jumps, only calls that return.

    Such a block acts on the program like a call, so it can be copied into
    another function and analysed as one opaque call. A block that touches the
    stack or the frame (PUSH, POP, SP, LR, the frame pointer R11) depends on the
    frame of its own function, so it never qualifies.
    """
    if asm_label_names(lines):
        return False
    for line in comment_free_lines(lines):
        stripped = line.strip()
        if not stripped:
            continue
        parts = normalize_asm_line(stripped).split(None, 1)
        mnemonic = parts[0].upper()
        base = mnemonic[:-2] if mnemonic[-2:] in CONDITIONS else mnemonic
        operands = _split_operands(parts[1]) if len(parts) > 1 else []
        if base in {"PUSH", "POP"} or _FRAME_REGISTER.search(parts[1] if len(parts) > 1 else ""):
            return False
        if base == "B" or (operands and operands[0].upper() in {"PC", "R15"}):
            return False
        if base == "BL" and (not operands or not re.fullmatch(_IDENT, operands[0])
                             or _OPERAND_TOKEN.fullmatch(operands[0])):
            return False
    return True


def validate_inline_asm(blocks: list[list[str]]) -> None:
    """Apply the inline ASM label rules to every block of the program as written.

    Codegen binds only the blocks that survive optimization, so on its own it
    would accept a duplicate label after a ``ret`` or an ambiguous reference
    from a function that is never called.
    """
    symbols = CpuSymbols()
    for index, lines in enumerate(blocks):
        symbols.register_inline(index, "", lines)
    for index, lines in enumerate(blocks):
        for name in sorted(asm_control_flow(lines)[0]):
            symbols.inline_definition(index, name)


def _shift_amount(text: str) -> str:
    match = _AMOUNT.fullmatch(text)
    if not match:
        return text.strip()  # expressions are checked by the current assembler
    prefix, digits = match.groups()
    try:
        amount = int(digits.replace(" ", "").replace("\t", "").replace("_", ""),
                     2 if prefix and prefix.upper() == "VB" else 10)
    except ValueError as exc:
        raise CodeGenError(f"invalid ASM shift amount '{text}'") from exc
    if not 0 <= amount <= 31:
        raise CodeGenError(f"ASM shift amount {amount} is outside 0..31")
    return f"V{amount}"


def normalize_asm_line(line: str) -> str:
    """Normalize Vela's shift source spellings, without changing literal bytes."""
    parts = line.strip().split(None, 1)
    if len(parts) < 2:
        return line.strip()
    mnemonic, rest = parts
    operands = _split_operands(rest)
    shift = _SHIFT.fullmatch(mnemonic)
    if shift:
        base, suffix = shift.group(1).upper(), shift.group(2).upper()
        # Decode a real condition before the optional historical S marker;
        # LS is not S, while SLS is S plus LS.
        condition = suffix[-2:] if suffix[-2:] in CONDITIONS else ""
        marker = suffix[:-2] if condition else suffix
        if marker not in {"", "S"}:
            return line.strip()
        if len(operands) == 2:
            operands.insert(1, operands[0])  # ORIGINAL LR/HEX/PC source meaning
        if len(operands) != 3:
            return line.strip()
        if marker == "S":
            destination = operands[0].upper()
            if destination in {"R14", "LR", "HEX"}:
                operands[0] = "HEX"
            elif destination in {"R15", "PC", "LE"}:
                operands[0] = "LE"
        operands[-1] = _shift_amount(operands[-1])
        return f"{base}{condition} {', '.join(operands)}"
    # Shifted Operand2 is the final code span, never a word in a literal.
    def normalize_span(match: re.Match[str]) -> str:
        token = match.group()
        if token[0] in "\"'":
            return token
        return f"{match.group(1).upper()} {_shift_amount(match.group(2))}"
    shifted_or_literal = re.compile(
        r'''"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(LSL|LSR|ASR|ROR)\s+(#?\s*(?:VB|V)?\s*[+-]?\s*[\d_]+)\s*$''',
        re.IGNORECASE,
    )
    return f"{mnemonic} {shifted_or_literal.sub(normalize_span, rest)}"


def bind_inline_asm(lines: list[str], symbols: CpuSymbols, block: Hashable,
                    names: dict[str, str] | None = None) -> list[str]:
    """Bind one ASM block's labels and operand references to current symbols.

    ``names`` maps the Vela names the block uses to their full path identities.
    """
    local = asm_label_names(lines)
    names = names or {}

    def lookup(name: str) -> tuple[str, str] | None:
        return symbols.resolve(names.get(name, name))
    # Definition order, not set iteration, determines numbering.
    for line in comment_free_lines(lines):
        if match := _LABEL.fullmatch(line):
            symbols.inline_local(block, match.group(1))

    def resolve(name: str) -> str:
        if name in local:
            return symbols.inline_local(block, name)
        inline = symbols.inline_definition(block, name)
        if inline:
            return inline[1]
        resolved = lookup(name)
        return resolved[1] if resolved else name

    output: list[str] = []
    for line in comment_free_lines(lines):
        if match := _LABEL.fullmatch(line):
            output.append(f"{resolve(match.group(1))}:")
            continue
        line = normalize_asm_line(line)
        if not line:
            continue
        parts = line.split(None, 1)
        mnemonic = parts[0]
        if len(parts) == 1:
            output.append(f"    {line}")
            continue
        upper = mnemonic.upper()
        condition = upper[-2:] if upper[-2:] in CONDITIONS else ""
        base = upper[:-2] if condition else upper
        operands = _split_operands(parts[1])
        if base in {"B", "BL"}:
            # A label definition supplies a symbolic branch role even when its
            # spelling would otherwise be an operand token.
            operands = [resolve(op) if op in local else _map_identifiers(op, resolve)
                        for op in operands]
        else:
            # Destination/Rn slots are registers or opcode-specific selectors.
            # Only Operand2/address/expression positions may bind symbols.
            first_symbol = 1 if len(operands) <= 2 else 2
            operands = [op if index < first_symbol else _map_identifiers(op, resolve)
                        for index, op in enumerate(operands)]
        if base == "MOV" and len(operands) == 2:
            original = _split_operands(parts[1])[1].lstrip("= ")
            target = lookup(original)
            inline = symbols.inline_definition(block, original)
            symbolic = not _OPERAND_TOKEN.fullmatch(original)
            if symbolic and (original in local or inline):
                if operands[0].upper() in {"PC", "R15"}:
                    output.append(f"    B{condition} {resolve(original)}")
                else:
                    output.extend(code_pointer(operands[0], resolve(original), condition))
                continue
            if target and symbolic:
                if operands[0].upper() in {"PC", "R15"}:
                    output.append(f"    B{condition} {target[1]}")
                elif target[0] in {"f", "r"}:
                    output.extend(code_pointer(operands[0], target[1], condition))
                else:
                    output.extend(data_pointer(operands[0], target[1], condition))
                continue
        if base in {"MOV", "MOVM", "SAVE", "SAVEM"} and len(operands) == 2:
            original = _split_operands(parts[1])[1]
            memory = re.fullmatch(r"\[\s*(.*?)\s*\]", original)
            if memory and not _OPERAND_TOKEN.fullmatch(memory.group(1)):
                target = lookup(memory.group(1))
                if target and target[0] == "d":
                    output.extend(_named_memory_access(base, operands[0], target[1], condition))
                    continue
        output.append(f"    {mnemonic} {', '.join(operands)}")
    return output


def strip_source_comments(source: str) -> str:
    """Only slash comments need removal; native CPU quoted hashes stay literal."""
    return "\n".join(line.rstrip(" \t") for line in mask_de1_comments(source).split("\n"))

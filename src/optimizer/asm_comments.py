from __future__ import annotations


def comment_free_lines(lines: list[str]) -> list[str]:
    """Mask valid DE1 comments without changing line or column positions.

    The optimizer analyzes assembly but does not validate it.  In particular,
    ``#`` is deliberately left intact: Vela's frontend validates shift
    prefixes and the backend normalizes them for the external CPU after
    optimization. Quotes protect comment-looking text throughout this pass.
    """
    if not lines:
        return []

    source = "\n".join(line.rstrip("\r\n") for line in lines)
    return mask_de1_comments(source).split("\n")


def mask_de1_comments(source: str) -> str:
    """Return *source* with DE1 comment characters replaced by spaces."""
    output: list[str] = []
    index = 0
    in_line_comment = False
    in_block_comment = False
    quote = ""
    escaped = False

    while index < len(source):
        ch = source[index]
        following = source[index + 1] if index + 1 < len(source) else ""

        if in_line_comment:
            if ch in {"\r", "\n"}:
                in_line_comment = False
                output.append(ch)
            else:
                output.append(" ")
            index += 1
            continue

        if in_block_comment:
            if ch == "*" and following == "/":
                output.extend((" ", " "))
                index += 2
                in_block_comment = False
                continue
            output.append(ch if ch in {"\r", "\n"} else " ")
            index += 1
            continue

        if quote:
            output.append(ch)
            if ch in {"\r", "\n"}:
                # DE1 string and character literals cannot span source lines.
                quote = ""
                escaped = False
            elif escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = ""
            index += 1
            continue

        if ch in {'"', "'"}:
            quote = ch
            output.append(ch)
            index += 1
            continue

        if ch == "/" and following == "/":
            output.extend((" ", " "))
            index += 2
            in_line_comment = True
            continue

        if ch == "/" and following == "*":
            output.extend((" ", " "))
            index += 2
            in_block_comment = True
            continue

        output.append(ch)
        index += 1

    return "".join(output)

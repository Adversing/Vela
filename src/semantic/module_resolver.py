from __future__ import annotations

from pathlib import Path

from src.lexer.lexer import Lexer
from src.parser.parser import Parser
from src.parser.ast_nodes import ModuleDecl, Program
from src.errors import VelaError


class ModuleResolver:
    """Maps import paths onto folders and files of the project and stdlib roots.

    ``pkg::sub::mod`` names ``<root>/pkg/sub/mod.vl``; ``pkg::sub`` alone names
    the folder ``<root>/pkg/sub``. Paths starting with ``stdlib`` also search
    the bundled (or configured) standard library root.
    """

    def __init__(
        self,
        project_root: Path,
        stdlib_root: Path | None = None,
        project_roots: list[Path] | None = None,
    ) -> None:
        self.root = project_root
        self.roots: list[Path] = list(dict.fromkeys([project_root, *(project_roots or [])]))
        self.stdlib_root = stdlib_root or Path(__file__).resolve().parents[2]
        self._cache: dict[tuple[str, ...], ModuleDecl] = {}

    def _candidate_roots(self, segments: list[str]) -> list[Path]:
        roots = list(self.roots)
        if segments and segments[0] == "stdlib" and self.stdlib_root not in roots:
            roots.append(self.stdlib_root)
        return roots

    def _file(self, segments: list[str]) -> Path | None:
        for root in self._candidate_roots(segments):
            path = root.joinpath(*segments[:-1], f"{segments[-1]}.vl")
            if path.is_file():
                return path
        return None

    def _folder(self, segments: list[str]) -> Path | None:
        for root in self._candidate_roots(segments):
            path = root.joinpath(*segments)
            if path.is_dir():
                return path
        return None

    def find(self, segments: list[str]) -> str | None:
        """``"file"`` for a module file, ``"folder"`` for a folder, else ``None``."""
        if self._file(segments) is not None:
            return "file"
        if self._folder(segments) is not None:
            return "folder"
        return None

    def folder_modules(self, segments: list[str]) -> list[str]:
        """Module names (file stems) of the ``.vl`` files directly in a folder."""
        folder = self._folder(segments)
        if folder is None:
            raise VelaError(f"folder '{'::'.join(segments)}' not found under: {self._searched(segments)}")
        return [path.stem for path in sorted(folder.glob("*.vl"))]

    def _searched(self, segments: list[str]) -> str:
        return ", ".join(str(root) for root in self._candidate_roots(segments))

    def load(self, segments: list[str]) -> ModuleDecl:
        """Parse the file named by ``segments``: exactly one top-level module, named like the file."""
        key = tuple(segments)
        if key in self._cache:
            return self._cache[key]
        path = self._file(segments)
        if path is None:
            raise VelaError(
                f"cannot resolve import {'::'.join(segments)}: "
                f"file not found under: {self._searched(segments)}"
            )
        source = path.read_text(encoding="utf-8")
        program: Program = Parser(Lexer(source, str(path)).tokenize(), str(path)).parse()
        if len(program.modules) != 1:
            raise VelaError(
                f"imported file {path} must declare exactly one top-level module "
                f"named '{segments[-1]}', found {len(program.modules)}"
            )
        module = program.modules[0]
        if module.name != segments[-1]:
            raise VelaError(
                f"imported file {path} declares module '{module.name}'; "
                f"a file's module must be named like the file ('{segments[-1]}')"
            )
        self._cache[key] = module
        return module

    def resolve(self, package: list[str], module_name: str) -> ModuleDecl:
        """The module of file ``package/module_name.vl``."""
        return self.load([*package, module_name])

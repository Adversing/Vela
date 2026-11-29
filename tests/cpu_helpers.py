"""Exercise the sibling CPU through its public APIs in isolated processes."""
from __future__ import annotations

import json
import math
import os
import shutil
import signal
import subprocess
import sys
from pathlib import Path
from typing import Any


CPU_ROOT = Path(__file__).resolve().parents[2] / "CPU"
_ICARUS_BIN = Path("C:/iverilog/bin")

_ASSEMBLE_SCRIPT = """
import json
import sys
from src.cpu.simulation.runner import assemble_program_image

results = []
for source in json.load(sys.stdin):
    image, symbols = assemble_program_image(source)
    results.append([image.hex(), symbols])
print(json.dumps(results))
"""

_RUN_SCRIPT = """
import json
import sys
from src.cpu.simulation.runner import run_snapshot

request = json.load(sys.stdin)
# fast=True selects a quieter Icarus harness, not the architectural emulator.
snapshot = run_snapshot(request["source"], max_cycles=request["max_cycles"],
                        mem_end=request["mem_end"], fast=True)
print(json.dumps(snapshot))
"""


def _cpu_environment(*, require_icarus: bool) -> dict[str, str]:
    assert (CPU_ROOT / "src/cpu/encoder/assemble.py").is_file(), (
        f"Current CPU assembler is required at {CPU_ROOT}"
    )
    env = dict(os.environ)
    if _ICARUS_BIN.is_dir():
        env["PATH"] = str(_ICARUS_BIN) + os.pathsep + env.get("PATH", "")
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    if require_icarus:
        for executable in ("iverilog", "vvp"):
            assert shutil.which(executable, path=env.get("PATH", "")), (
                f"Real CPU RTL tests require {executable} on the child process PATH"
            )
    return env


def _terminate_process_tree(process: subprocess.Popen[str]) -> None:
    """Stop only this helper's process tree, including a running vvp/compiler."""
    if os.name == "nt":
        result = subprocess.run(
            ["taskkill", "/PID", str(process.pid), "/T", "/F"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        assert result.returncode == 0 or process.poll() is not None, (
            f"Could not stop CPU subprocess tree {process.pid}: "
            f"{result.stdout}\n{result.stderr}"
        )
    else:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def _diagnostic(message: str, stdout: str, stderr: str) -> str:
    return f"{message}\nCPU stdout:\n{stdout}\nCPU stderr:\n{stderr}"


def _call_cpu(
    script: str,
    request: object,
    *,
    require_icarus: bool,
    timeout: float,
) -> Any:
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("CPU subprocess timeout must be finite and positive")
    process = subprocess.Popen(
        [sys.executable, "-B", "-c", script],
        cwd=CPU_ROOT,
        env=_cpu_environment(require_icarus=require_icarus),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        start_new_session=os.name != "nt",
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    )
    try:
        try:
            stdout, stderr = process.communicate(json.dumps(request), timeout=timeout)
        except subprocess.TimeoutExpired as exc:
            _terminate_process_tree(process)
            stdout, stderr = process.communicate(timeout=5)
            raise AssertionError(_diagnostic(
                f"CPU subprocess timed out after {timeout:g}s; process tree stopped",
                stdout,
                stderr,
            )) from exc
        except BaseException:
            _terminate_process_tree(process)
            process.communicate(timeout=5)
            raise
    finally:
        for stream in (process.stdin, process.stdout, process.stderr):
            if stream is not None:
                stream.close()

    assert process.returncode == 0, _diagnostic(
        f"CPU subprocess failed (exit {process.returncode})", stdout, stderr,
    )
    assert not stderr.strip(), _diagnostic(
        "CPU subprocess produced unexpected stderr", stdout, stderr,
    )
    try:
        return json.loads(stdout)
    except json.JSONDecodeError as exc:
        raise AssertionError(_diagnostic(
            "CPU subprocess did not return a valid JSON result", stdout, stderr,
        )) from exc


def assemble_programs(*sources: str) -> list[tuple[bytes, dict[str, int]]]:
    """Assemble all sources with the current public image API; never skip errors."""
    results = _call_cpu(
        _ASSEMBLE_SCRIPT, sources, require_icarus=False, timeout=30,
    )
    assert isinstance(results, list) and len(results) == len(sources), results
    programs: list[tuple[bytes, dict[str, int]]] = []
    for image_hex, symbols in results:
        assert isinstance(image_hex, str) and isinstance(symbols, dict), results
        assert all(isinstance(k, str) and isinstance(v, int) for k, v in symbols.items()), symbols
        programs.append((bytes.fromhex(image_hex), symbols))
    return programs


def run_program(
    source: str,
    *,
    max_cycles: int = 1_000_000,
    timeout: float = 30,
    mem_end: int = 128,
) -> dict[str, Any]:
    """Run real Icarus RTL, enforcing both a CPU cycle limit and a wall timeout."""
    snapshot = _call_cpu(
        _RUN_SCRIPT,
        {"source": source, "max_cycles": max_cycles, "mem_end": mem_end},
        require_icarus=True,
        timeout=timeout,
    )
    assert isinstance(snapshot, dict), snapshot
    assert isinstance(snapshot.get("registers"), dict), snapshot
    assert isinstance(snapshot.get("labels"), dict), snapshot
    return snapshot

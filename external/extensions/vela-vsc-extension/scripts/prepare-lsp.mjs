import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const extensionRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const velaRoot = resolve(extensionRoot, "..", "..", "..");
const lspRoot = resolve(extensionRoot, "..", "..", "vela-lsp");
const prepareLockDir = join(extensionRoot, ".prepare-lsp.lock");

withPrepareLock(() => {
  const stagedLspDist = buildLspInExtensionStagingDirectory();

  const packagedLspDist = join(extensionRoot, "ext", "vela-lsp", "dist");
  copyClean(stagedLspDist, packagedLspDist);
  removeSourceMapReferences(packagedLspDist);
  copyFile(join(lspRoot, "package.json"), join(extensionRoot, "ext", "vela-lsp", "package.json"));
  copyCompilerSource(join(velaRoot, "src"), join(extensionRoot, "src"));
  copyClean(join(velaRoot, "stdlib"), join(extensionRoot, "stdlib"));
  // Older builds copied this generated fallback payload. VelaDoc now travels
  // with the .vl sources; leave the repository's human documentation untouched.
  rmSync(join(extensionRoot, "docs", "stdlib.md"), { force: true });
});

console.log("Prepared Vela language server and runtime assets.");

function buildLspInExtensionStagingDirectory() {
  const stagedLspRoot = join(prepareLockDir, "vela-lsp");
  copyClean(join(lspRoot, "src"), join(stagedLspRoot, "src"));
  copyFile(join(lspRoot, "tsconfig.json"), join(stagedLspRoot, "tsconfig.json"));
  copyFile(join(lspRoot, "package.json"), join(stagedLspRoot, "package.json"));

  const typescriptCompiler = join(extensionRoot, "node_modules", "typescript", "bin", "tsc");
  assertExists(typescriptCompiler);
  run(process.execPath, [typescriptCompiler, "-p", join(stagedLspRoot, "tsconfig.json")], extensionRoot);
  return join(stagedLspRoot, "dist");
}

function withPrepareLock(action) {
  acquirePrepareLock();
  try {
    action();
  } finally {
    releasePrepareLock();
  }
}

function acquirePrepareLock(timeoutMs = 120_000) {
  const startedAt = Date.now();
  for (;;) {
    try {
      mkdirSync(prepareLockDir);
      writeFileSync(join(prepareLockDir, "owner.json"), JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
      }, null, 2));
      return;
    } catch (error) {
      if (!isNodeError(error) || error.code !== "EEXIST") {
        throw error;
      }
      if (isStalePrepareLock()) {
        rmSync(prepareLockDir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`Timed out waiting for Vela extension prepare lock: ${prepareLockDir}`);
      }
      sleep(250);
    }
  }
}

function isStalePrepareLock(staleMs = 10 * 60 * 1000) {
  try {
    return Date.now() - statSync(prepareLockDir).mtimeMs > staleMs;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function releasePrepareLock() {
  rmSync(prepareLockDir, { recursive: true, force: true });
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isNodeError(error) {
  return !!error && typeof error === "object" && "code" in error;
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    shell: false,
  });
  if (result.status !== 0) {
    const rendered = [command, ...args].join(" ");
    const detail = result.error instanceof Error ? `: ${result.error.message}` : "";
    throw new Error(`${rendered} failed in ${cwd} with exit code ${result.status ?? "unknown"}${detail}`);
  }
}

function copyClean(source, target) {
  assertExists(source);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target, {
    recursive: true,
    filter: copyFilter,
  });
}

function copyCompilerSource(source, target) {
  assertExists(source);
  mkdirSync(target, { recursive: true });
  cleanPackagedCompilerSource(target);
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (!copyFilter(join(source, entry.name))) {
      continue;
    }
    const sourcePath = join(source, entry.name);
    const targetPath = join(target, entry.name);
    rmSync(targetPath, { recursive: true, force: true });
    cpSync(sourcePath, targetPath, {
      recursive: true,
      filter: copyFilter,
    });
  }
}

function cleanPackagedCompilerSource(target) {
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const entryPath = join(target, entry.name);
    if (entry.isDirectory()) {
      cleanPackagedCompilerSource(entryPath);
      if (readdirSync(entryPath).length === 0) {
        rmdirSync(entryPath);
      }
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".ts")) {
      rmSync(entryPath, { recursive: true, force: true });
    }
  }
}

function copyFile(source, target) {
  assertExists(source);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target);
}

function copyFilter(path) {
  const normalized = path.replaceAll("\\", "/");
  return !normalized.endsWith("/__pycache__")
    && !normalized.includes("/__pycache__/")
    && !normalized.endsWith(".pyc")
    && !normalized.endsWith(".d.ts")
    && !normalized.endsWith(".js.map")
    && !normalized.endsWith("/dist/test")
    && !normalized.includes("/dist/test/");
}

function assertExists(path) {
  if (!existsSync(path)) {
    throw new Error(`Required path does not exist: ${path}`);
  }
}

function removeSourceMapReferences(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const entryPath = join(root, entry.name);
    if (entry.isDirectory()) {
      removeSourceMapReferences(entryPath);
      continue;
    }
    if (!entry.name.endsWith(".js")) {
      continue;
    }
    const text = readFileSync(entryPath, "utf8");
    const cleaned = text.replace(/\r?\n\/\/# sourceMappingURL=.*?\.js\.map\s*$/u, "\n");
    if (cleaned !== text) {
      writeFileSync(entryPath, cleaned);
    }
  }
}

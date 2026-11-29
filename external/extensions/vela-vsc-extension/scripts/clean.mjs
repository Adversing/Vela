import { rmSync } from "node:fs";
import { resolve } from "node:path";

const dist = resolve("dist");
const root = resolve(".");

if (!dist.startsWith(`${root}${process.platform === "win32" ? "\\" : "/"}`)) {
  throw new Error(`Refusing to clean unexpected dist path: ${dist}`);
}

rmSync(dist, { recursive: true, force: true });

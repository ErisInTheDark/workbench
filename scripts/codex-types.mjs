/*
 * Exports:
 * - ensureCodexTypes: regenerate the gitignored Codex app-server types when they were made by another Codex version than the
 *   daemon's installed one (or always, forced); run directly, it forces regeneration.
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(scriptPath), "..");
const codexPackage = path.join(projectRoot, "daemon", "node_modules", "@openai", "codex");
const generatedRoot = path.join(projectRoot, "shared", "codex", "generated");
const typesDirectory = path.join(generatedRoot, "app-server");
const stampPath = path.join(typesDirectory, ".codex-version");

async function installedCodexVersion() {
  const { version } = JSON.parse(await fs.readFile(path.join(codexPackage, "package.json"), "utf8"));
  if (typeof version !== "string" || !version) throw new Error("the daemon's @openai/codex package has no version; run pnpm install");
  return version;
}

async function readStamp() {
  try {
    return (await fs.readFile(stampPath, "utf8")).trim();
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function generate(outDirectory) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(codexPackage, "bin", "codex.js"), "app-server", "generate-ts", "--experimental", "--out", outDirectory], {
      cwd: projectRoot, stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`codex generate-ts exited ${code}: ${stderr.trim().slice(-1000)}`)));
  });
}

/** @returns {Promise<"fresh" | "regenerated">} */
export async function ensureCodexTypes({ force = false } = {}) {
  const version = await installedCodexVersion();
  if (!force && await readStamp() === version) return "fresh";
  // A fresh folder drops types the new Codex removed; concurrent runs each build their own and the last swap wins.
  const staging = path.join(generatedRoot, `app-server.${process.pid}.tmp`);
  await fs.rm(staging, { recursive: true, force: true });
  try {
    await generate(staging);
    await fs.writeFile(path.join(staging, ".codex-version"), `${version}\n`);
    await fs.rm(typesDirectory, { recursive: true, force: true });
    await fs.rename(staging, typesDirectory);
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    if (!force && await readStamp() === version) return "fresh";
    throw error;
  }
  process.stdout.write(`regenerated Codex types for ${version}\n`);
  return "regenerated";
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  ensureCodexTypes({ force: true }).catch((error) => {
    console.error(`Codex type generation failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

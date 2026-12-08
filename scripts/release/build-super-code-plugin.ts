import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseProduct, releaseProductVersion } from "../../core/release-catalog.ts";

/**
 * Materialize the source-only Super Code skill pack into `plugins/`.
 *
 * The pack is authored in `craft-capability/craft-super-code`; Craft owns the
 * distribution projection. Copying (rather than compiling) is intentional:
 * the skills, commands, agents, references, hooks and scripts are the product,
 * and there is no bundle whose build inputs could be attested.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const product = releaseProduct("craft-super-code");
if (!product?.source_only) throw new Error("craft-super-code must be a source-only release product");
const version = releaseProductVersion(product);
const source = resolve(root, "..", "craft-capability", "craft-super-code");
const target = resolve(root, "plugins", "craft-super-code");
// README and the shared references point at docs/design/super-code-design.md,
// so the design notes are part of the payload. Only build state and local
// caches stay out.
const excluded = new Set([".git", ".github", "node_modules", "outputs", ".super-code", ".scratch"]);

await rm(target, { recursive: true, force: true });
await cp(source, target, {
  recursive: true,
  filter: (path) => !path.split(sep).some((part) => excluded.has(part)),
});

for (const manifestPath of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
  const path = resolve(target, manifestPath);
  const manifest = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  await writeFile(path, `${JSON.stringify({ ...manifest, name: "craft-super-code", version }, null, 2)}\n`, "utf8");
}

const readmePath = resolve(target, "README.md");
const readme = await readFile(readmePath, "utf8");
await writeFile(readmePath, readme.replaceAll("v0.3.0", `v${version}`), "utf8");

await mkdir(resolve(target, "dist"), { recursive: true });
await writeFile(resolve(target, "dist", "build.json"), `${JSON.stringify({ name: "craft-super-code", version })}\n`, "utf8");
process.stdout.write(`Built source-only skill pack: ${target} (${version})\n`);

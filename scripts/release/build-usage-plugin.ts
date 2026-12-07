import { captureBuildInputs } from "./capture-build-inputs.ts";
import { writeComponentBuildInputs } from "../../core/release-build-inputs.ts";
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { cp } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const plugin = resolve(root, "plugins/craft-usage");

// craft-usage runs as a standalone store-less MCP stdio server: bundle the
// capability package and SDK into one CJS file so the marketplace payload does
// not need a node_modules tree.
await mkdir(resolve(plugin, "dist/plugin"), { recursive: true });
const capture = captureBuildInputs(root);
const result = await build({
  absWorkingDir: root, plugins: [capture.plugin],
  metafile: true,
  entryPoints: [resolve(root, "bin/craft-usage-mcp.ts")],
  bundle: true,
  platform: "node",
  target: "node23",
  format: "cjs",
  outfile: resolve(plugin, "dist/plugin/craft-usage.cjs"),
  // esbuild erases import.meta in CJS; rebuild the module URL from __filename
  // so the entrypoint guard can compare it against argv[1].
  define: { "import.meta.url": "__craftUsageModuleUrl" },
  banner: { js: 'var __craftUsageModuleUrl = require("node:url").pathToFileURL(__filename).href;' },
});
await mkdir(resolve(root, "dist/plugin"), { recursive: true });
await writeFile(resolve(root, "dist/plugin/craft-usage.cjs.inputs.json"), JSON.stringify(capture.seal(result.metafile!)));
const manifest = JSON.parse(await readFile(resolve(plugin, ".codex-plugin/plugin.json"), "utf8")) as { version: string };
await writeFile(resolve(plugin, "dist/build.json"), JSON.stringify({ name: "craft-usage", version: manifest.version }) + "\n");
// Source skills live in skills/<name>; pack them into the plugin payload.
await mkdir(resolve(plugin, "skills"), { recursive: true });
await cp(resolve(root, "skills/craft-usage"), resolve(plugin, "skills/craft-usage"), { recursive: true });
writeComponentBuildInputs(root, plugin, "craft-usage", manifest.version, "dist/plugin");
process.stdout.write(`Built independent MCP plugin: ${plugin}\n`);

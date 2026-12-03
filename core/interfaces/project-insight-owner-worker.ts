import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import type { JsonObject } from "../infrastructure/store.ts";

export const PROJECT_INSIGHT_OWNER_FLAG = "--project-insight-owner";
let activeWorkers = 0;

export async function requestProjectInsightOwner(challenge: JsonObject, environment: NodeJS.ProcessEnv): Promise<JsonObject> {
  const entry = process.argv[1];
  if (!entry || !/^craft-mcp\.(?:ts|cjs|js)$/u.test(basename(entry)) || activeWorkers >= 2) return {};
  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "CODEX_HOME", "CRAFT_DATA_DIR", "CRAFT_WORKSPACE_ROOT"]) {
    if (environment[key] !== undefined) childEnv[key] = environment[key];
  }
  // Source checkouts can supply a local workspace loader; packaged workers never inherit Node flags.
  if (entry.endsWith(".ts") && environment.NODE_OPTIONS) childEnv.NODE_OPTIONS = environment.NODE_OPTIONS;
  return await new Promise(resolve => {
    activeWorkers++;
    const child = spawn(process.execPath, [...(entry.endsWith(".ts") ? ["--experimental-strip-types"] : []), entry, PROJECT_INSIGHT_OWNER_FLAG],
      { env: childEnv, stdio: ["pipe", "pipe", "ignore"] });
    let output = "", done = false;
    const finish = (value: JsonObject) => { if (done) return; done = true; activeWorkers--; clearTimeout(timer); child.kill(); resolve(value); };
    const timer = setTimeout(() => finish({}), 5_000);
    child.on("error", () => finish({}));
    child.stdout.on("data", chunk => { output += String(chunk); if (output.length > 4096) finish({}); });
    child.on("close", code => { try { finish(code === 0 ? JSON.parse(output) as JsonObject : {}); } catch { finish({}); } });
    child.stdin.on("error", () => finish({}));
    child.stdin.end(JSON.stringify(challenge));
  });
}

export async function runProjectInsightOwner(): Promise<void> {
  let input = "";
  for await (const chunk of process.stdin) { input += String(chunk); if (input.length > 4096) throw new Error("invalid request"); }
  const challenge = JSON.parse(input) as JsonObject;
  const [{ CraftStore }, { craftPaths, dataRoot }, { mcpStorageLaunch }, { productSurfaceOf }, { verifyProjectInsightOwner }, { hasSharedWriterFence }] = await Promise.all([
    import("../infrastructure/store.ts"), import("../infrastructure/paths.ts"), import("./mcp/owned-storage.ts"),
    import("./mcp/product-launch.ts"), import("../project-insight-owner.ts"), import("../infrastructure/owned-catalog.ts"),
  ]);
  const paths = craftPaths(realpathSync(dataRoot(process.env)));
  if (existsSync(join(paths.root, ".craft-storage-layout.json")) && !hasSharedWriterFence(paths.root)) throw new Error("owner fence unavailable");
  const contextLaunch = mcpStorageLaunch(paths, productSurfaceOf("context"), "context");
  const experienceLaunch = mcpStorageLaunch(paths, productSurfaceOf("experience"), "experience");
  if (contextLaunch.initializeOwner || experienceLaunch.initializeOwner) throw new Error("owner unavailable");
  const context = await new CraftStore(contextLaunch.paths).open({ ownerReadView: true });
  let experience: InstanceType<typeof CraftStore> | undefined;
  try {
    experience = await new CraftStore(experienceLaunch.paths).open({ ownerReadView: true });
    const contextView = Object.freeze({ find: context.find.bind(context), list: context.list.bind(context) });
    const experienceView = Object.freeze({ find: experience.find.bind(experience) });
    experience.setProjectAliasSource(contextView);
    process.stdout.write(JSON.stringify(await verifyProjectInsightOwner(challenge, contextView, experienceView, process.env)));
  } finally { experience?.close(); context.close(); }
}

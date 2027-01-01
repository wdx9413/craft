import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { openCapabilityService } from "../core/interfaces/mcp/runtime.ts";
import { backupOwnerStorage, restoreStorage } from "../core/storage-backup.ts";

test("one owner archive restores Markdown and special shards into a different data root", async () => {
  const directory = mkdtempSync(join(tmpdir(), "craft-owner-backup-"));
  const root = join(directory, "original"), archive = join(directory, "archive"), restoredRoot = join(directory, "restored");
  const runtime = await openCapabilityService("knowledge", { CRAFT_DATA_DIR: root });
  try {
    runtime.service.knowledgeMemoryInstallBuiltins();
    runtime.service.evidenceRecord({ evidence_id: "proof", source_type: "human", confidence: "bounded", claim: "A user stated the fixture rule.", metadata: { capability_owner: "knowledge", scope: "global" } });
    runtime.service.knowledgeClaimSave({ claim_id: "rule", kind: "rule", content: "Run the focused fixture test before accepting the change.", evidence_ids: ["proof"], scope: "global" });
    runtime.service.knowledgeClaimReview({ claim_id: "rule", status: "expired", reviewer: "fixture", reason: "This fixture is retired." });
    runtime.store.create("trace", "fixture", { status: "completed", report: "Owner trace payload." });
    runtime.store.codebaseShards.save("codebase_index_shard", "graph", { definition: "Owner graph payload." });
    const peer = await openCapabilityService("memory", { CRAFT_DATA_DIR: root }); peer.close();
    const originalRef = runtime.store.get("knowledge_claim", "rule", 1).content_ref as Record<string, unknown>;
    runtime.store.create("fixture", "missing-reference", { content_ref: { ...originalRef, path: join(root, "absent.md") } });
    await assert.rejects(backupOwnerStorage(root, "knowledge", join(directory, "missing-archive")), /reference is missing/u);
    runtime.store.remove("fixture", "missing-reference");
    runtime.store.create("fixture", "external-reference", { content_ref: { ...originalRef, path: join(directory, "external.md") } });
    await assert.rejects(backupOwnerStorage(root, "knowledge", join(directory, "external-archive")), /inside its data root/u);
    runtime.store.remove("fixture", "external-reference");
    await assert.rejects(backupOwnerStorage(root, "invalid" as never, join(directory, "invalid")), /Unknown storage owner/u);
    writeFileSync(join(root, "knowledge", "duplicate-a.bin"), "same immutable authority bytes");
    writeFileSync(join(root, "knowledge", "duplicate-b.bin"), "same immutable authority bytes");
    const snapshot = await backupOwnerStorage(root, "knowledge", archive);
    assert.equal(lstatSync(join(archive, "knowledge", "duplicate-a.bin")).ino, lstatSync(join(archive, "knowledge", "duplicate-b.bin")).ino);
    assert.equal(snapshot.owner, "knowledge");
    assert(!snapshot.entries.some(entry => entry.path.startsWith("memory/")));
    assert(snapshot.entries.some(entry => entry.path.endsWith(".md")));
    const restored = await restoreStorage(archive, restoredRoot);
    assert(restored.relocation!.changed > 0);
    assert.equal(lstatSync(join(restoredRoot, "knowledge", "duplicate-a.bin")).ino, lstatSync(join(restoredRoot, "knowledge", "duplicate-b.bin")).ino);
    assert(!existsSync(join(restoredRoot, ".craft-history-import")));
    assert(lstatSync(join(restoredRoot, "db", "craft.db")).isDirectory());
    assert(lstatSync(join(restoredRoot, "craft.db")).isDirectory());
    const reopened = await openCapabilityService("knowledge", { CRAFT_DATA_DIR: restoredRoot });
    try {
      assert.equal(reopened.store.get("knowledge_claim", "rule").status, "expired");
      const historical = reopened.store.get("knowledge_claim", "rule", 1);
      assert.equal(historical.content, "Run the focused fixture test before accepting the change.");
      assert(String((historical.content_ref as { path: string }).path).startsWith(restoredRoot));
      assert.equal(reopened.store.get("trace", "fixture").report, "Owner trace payload.");
      assert.equal(reopened.store.codebaseShards.find("codebase_index_shard", "graph")?.definition, "Owner graph payload.");
      assert(!existsSync(join(restoredRoot, "memory", "publication.db")));
    } finally { reopened.close(); }
  } finally { runtime.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("Experience definition references relocate while Notes workspace links remain external", async () => {
  const { ProcedureDefinitionStore } = await import("@craft/capability-experience/procedure-definition");
  const directory = mkdtempSync(join(tmpdir(), "craft-owner-definition-backup-"));
  const root = join(directory, "source"), restoredRoot = join(directory, "restored");
  const runtime = await openCapabilityService("experience", { CRAFT_DATA_DIR: root });
  try {
    const definitions = new ProcedureDefinitionStore(runtime.store);
    const reference = definitions.write({ schema_version: "craft.procedure.v1", procedure_id: "fixture", procedure_version: 1, kind: "graph", scope: "global", trigger: "Fixture review", preconditions: [], allowed_effects: ["read_only"], acceptance_ref: "fixture", failure_disposition: "stop", scenario_signature: { target_class: "fixture" }, evidence_ids: [], proposal_ref: { id: "fixture", version: 1 }, definition: { graph_control: {} } }, "Fixture graph");
    runtime.store.create("experience_procedure", "fixture", { scope: "global", definition_ref: reference });
    await backupOwnerStorage(root, "experience", join(directory, "archive"));
    await restoreStorage(join(directory, "archive"), restoredRoot);
    const restored = await openCapabilityService("experience", { CRAFT_DATA_DIR: restoredRoot });
    try {
      const ref = restored.store.get("experience_procedure", "fixture").definition_ref;
      assert(String((ref as { path: string }).path).startsWith(restoredRoot));
      assert.deepEqual(new ProcedureDefinitionStore(restored.store).read(ref as typeof reference), definitions.read(reference));
    } finally { restored.close(); }
    const notes = await openCapabilityService("notes", { CRAFT_DATA_DIR: root });
    const workspace = join(directory, "workspace.txt"); writeFileSync(workspace, "External workspace content.");
    try { notes.service.craftNotesLocationRecord({ path: workspace, description: "External workspace file", promote: true }); }
    finally { notes.close(); }
    const archive = await backupOwnerStorage(root, "notes", join(directory, "notes-archive"));
    assert(!archive.entries.some(entry => entry.path.includes("workspace.txt")));
    await restoreStorage(join(directory, "notes-archive"), join(directory, "notes-restored"));
    const restoredNotes = await openCapabilityService("notes", { CRAFT_DATA_DIR: join(directory, "notes-restored") });
    try {
      const items = restoredNotes.service.craftNotesLocationList({}).items as Array<{ path: string }>;
      assert.deepEqual(items.map(item => item.path), [workspace]);
    } finally { restoredNotes.close(); }
  } finally { runtime.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("owner backup rejects incomplete authority and restore refuses forged owner bindings", async () => {
  const { mkdirSync, cpSync, readFileSync } = await import("node:fs");
  const { initializeOwnedCatalog } = await import("../core/infrastructure/owned-catalog.ts");
  const { CraftStore } = await import("craft-common-store-local/store");
  const { craftPaths } = await import("craft-common-store-local/paths");
  const directory = mkdtempSync(join(tmpdir(), "craft-owner-backup-reject-")), root = join(directory, "source"); mkdirSync(root);
  try {
    await assert.rejects(backupOwnerStorage(root, "knowledge", join(directory, "unowned")), /matching catalog marker/u);
    initializeOwnedCatalog(root, "knowledge");
    await assert.rejects(backupOwnerStorage(root, "knowledge", join(directory, "missing")), /publication catalog is missing/u);
    const legacy = await new CraftStore({ ...craftPaths(root), databaseDir: join(root, "knowledge"), databaseFile: join(root, "knowledge", "publication.db") }).open({ fileRecords: true });
    try { await assert.rejects(backupOwnerStorage(root, "knowledge", join(directory, "legacy")), /verified owner-record storage/u); }
    finally { legacy.close(); }
    rmSync(root, { recursive: true });
    const runtime = await openCapabilityService("knowledge", { CRAFT_DATA_DIR: root }); runtime.close();
    const archive = join(directory, "valid"); await backupOwnerStorage(root, "knowledge", archive);
    const manifestPath = join(archive, "craft-storage-backup.json"), manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, owner: "unknown" }));
    await assert.rejects(restoreStorage(archive, join(directory, "unknown")), /Invalid backup owner/u);
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, owner: "memory" }));
    await assert.rejects(restoreStorage(archive, join(directory, "different")), /another publication catalog/u);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const bad = join(directory, "bad-marker"); cpSync(archive, bad, { recursive: true });
    const marker = "knowledge/.craft-storage-owner";
    rmSync(join(bad, marker));
    writeFileSync(join(bad, "craft-storage-backup.json"), JSON.stringify({ ...manifest, entries: manifest.entries.filter((entry: { path: string }) => entry.path !== marker) }));
    await assert.rejects(restoreStorage(bad, join(directory, "mismatched")), /marker is missing or mismatched/u);
    assert(!existsSync(join(directory, "mismatched")));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("Eval owner backs up frozen inputs and reports while leaving original workspace bindings external", async () => {
  const { mkdirSync, readFileSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const { WorkbenchEvaluations } = await import("../core/workbench-evaluations.ts");
  const directory = mkdtempSync(join(tmpdir(), "craft-owner-eval-backup-")), root = join(directory, "source"), restoredRoot = join(directory, "restored");
  const runtime = await openCapabilityService("eval", { CRAFT_DATA_DIR: root });
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  try {
    const reportRoot = join(root, "evaluations", "fixture"), runDirectory = join(reportRoot, "runs", "run"); mkdirSync(runDirectory, { recursive: true });
    const values = [{ fixture: "suite" }, { fixture: "subject" }, { fixture: "runtime" }], bytes = values.map(value => JSON.stringify(value));
    for (const [index, name] of ["suite", "subject", "runtime"].entries()) writeFileSync(join(reportRoot, `${name}.json`), bytes[index]!);
    writeFileSync(join(reportRoot, "controlled-report.json"), JSON.stringify({ fixture_only: true }));
    writeFileSync(join(runDirectory, "result.json"), JSON.stringify({ retained: "report bytes" }));
    const paths = ["/external/suite.json", "/external/subject.json", "/external/runtime.json"], workspace = "/external/workspace";
    const record = runtime.store.create("workbench_evaluation", "fixture", { state: "completed", report_root: reportRoot, run_directory: runDirectory, input_paths: paths, workspace, input_digest: sha(JSON.stringify({ paths: [...paths, workspace], digests: bytes.map(sha) })) });
    const archive = await backupOwnerStorage(root, "eval", join(directory, "archive"));
    assert(archive.entries.some(entry => entry.path === "evaluations/fixture/suite.json"));
    assert(!archive.entries.some(entry => entry.path.includes("external")));
    await restoreStorage(join(directory, "archive"), restoredRoot);
    const reopened = await openCapabilityService("eval", { CRAFT_DATA_DIR: restoredRoot });
    try {
      const moved = reopened.store.get("workbench_evaluation", "fixture");
      assert(String(moved.report_root).startsWith(restoredRoot));
      assert(String(moved.run_directory).startsWith(restoredRoot));
      assert.deepEqual(moved.input_paths, record.input_paths); assert.equal(moved.workspace, workspace);
      assert.deepEqual(await new WorkbenchEvaluations(reopened.store).inputs("fixture"), { suite: values[0], subject: values[1], runtime: values[2] });
      assert.equal(readFileSync(join(String(moved.run_directory), "result.json"), "utf8"), JSON.stringify({ retained: "report bytes" }));
    } finally { reopened.close(); }
    runtime.store.save("workbench_evaluation", "fixture", { ...record, report_root: join(directory, "external-report") });
    await assert.rejects(backupOwnerStorage(root, "eval", join(directory, "external")), /managed evaluations directory/u);
    runtime.store.remove("workbench_evaluation", "fixture");
    runtime.store.create("workbench_evaluation", "missing", { state: "completed", report_root: join(root, "evaluations", "missing") });
    await assert.rejects(backupOwnerStorage(root, "eval", join(directory, "missing")), /authoritative directory is missing/u);
    runtime.store.remove("workbench_evaluation", "missing");
    runtime.store.create("workbench_evaluation", "pending", { state: "starting", report_root: join(root, "evaluations", "pending") });
    await backupOwnerStorage(root, "eval", join(directory, "pending"));
  } finally { runtime.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("Codebase and Runtime owner archives retain managed checkpoint bytes without copying their workspace", async () => {
  const { mkdirSync, readFileSync, realpathSync } = await import("node:fs");
  const { WorkspaceState } = await import("../core/workspace.ts");
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'snapshot-backup-')));
  try {
    for (const owner of ["codebase", "runtime"] as const) {
      const root = join(directory, owner), workspace = join(directory, `${owner}-workspace`), restoredRoot = join(directory, `${owner}-restored`);
      mkdirSync(workspace); writeFileSync(join(workspace, "fixture.txt"), "Retained checkpoint bytes.");
      const runtime = await openCapabilityService(owner, { CRAFT_DATA_DIR: root });
      try {
        const state = new WorkspaceState(runtime.store, runtime.store.paths);
        state.open({ workspace_id: "fixture", root_path: workspace, name: "Fixture workspace", include_paths: ["fixture.txt"] });
        state.checkpoint({ workspace_id: "fixture", checkpoint_id: "snapshot", label: "Before change" });
        const checkpoint = runtime.store.get("workspace_checkpoint", "snapshot");
        const backup = (name: string) => backupOwnerStorage(root, owner, join(directory, `${owner}-${name}`), [workspace]);
        await assert.rejects(backupOwnerStorage(root, owner, join(directory, `${owner}-unauthorized`)), /snapshot-project/u);
        await assert.rejects(backupOwnerStorage(root, owner, join(directory, `${owner}-relative`), ['.']), /absolute/u);
        writeFileSync(join(workspace,'not-in-checkpoint.txt'),'Private working copy');
        const archive = await backup('archive');
        assert(!archive.entries.some(entry => entry.path.endsWith('not-in-checkpoint.txt')));
        assert(archive.entries.some(entry => entry.path.endsWith("/snapshot/fixture.txt")));
        assert(!archive.entries.some(entry => entry.path.startsWith(`${owner}-workspace/`)));
        await restoreStorage(join(directory, `${owner}-archive`), restoredRoot);
        const restored = await openCapabilityService(owner, { CRAFT_DATA_DIR: restoredRoot });
        try {
          const moved = restored.store.get("workspace_checkpoint", "snapshot");
          assert(String(moved.snapshot_root).startsWith(restoredRoot));
          assert.equal(restored.store.get("workspace", "fixture").root_path, workspace);
          writeFileSync(join(workspace, "fixture.txt"), "Changed workspace bytes.");
          assert.throws(() => new WorkspaceState(restored.store, restored.store.paths).restore({ workspace_id: "fixture", checkpoint_id: "snapshot", approved: true }), /workspace restore disabled/u);
          assert.equal(readFileSync(join(String(moved.snapshot_root), "fixture.txt"), "utf8"), "Retained checkpoint bytes.");
          assert.equal(readFileSync(join(workspace, "fixture.txt"), "utf8"), "Changed workspace bytes.");
        } finally { restored.close(); }
        const snapshot = join(String(checkpoint.snapshot_root),'fixture.txt');
        const manifestFile=join(directory, `${owner}-archive`, 'craft-storage-backup.json');
        assert.deepEqual(archive.local_checkpoints,[checkpoint.snapshot_root]);
        const saved=JSON.parse(readFileSync(manifestFile,'utf8'));
        const other = join(directory,'other','.craft_data','codebase','snapshots','fixture','snapshot');
        for (const local_checkpoints of [{},['../bad'],undefined,[],[other],[checkpoint.snapshot_root,other],[checkpoint.snapshot_root,checkpoint.snapshot_root]]) {
          writeFileSync(manifestFile,JSON.stringify({...saved,local_checkpoints}));
          await assert.rejects(restoreStorage(join(directory,`${owner}-archive`),join(directory,`${owner}-tampered`)), /checkpoint manifest|managed snapshots/u);
        }
        writeFileSync(manifestFile,JSON.stringify(saved));
        writeFileSync(snapshot,'Changed! checkpoint bytes.');
        await assert.rejects(backup('wrong-digest'), /snapshot content/u);
        writeFileSync(snapshot,'changed snapshot');
        await assert.rejects(backup('drift'), /snapshot content/u);
        writeFileSync(snapshot,'Retained checkpoint bytes.');
        const legacy = join(root,'projects','old','codebase','snapshots','fixture');
        runtime.store.create("workspace_checkpoint", "missing", { snapshot_root: join(legacy,'missing'), entries: checkpoint.entries });
        await assert.rejects(backup('missing'), /authoritative directory is missing/u);
        runtime.store.remove("workspace_checkpoint", "missing");
        runtime.store.create("workspace_checkpoint", "outside", { snapshot_root: workspace, entries: [] });
        await assert.rejects(backup('outside'), /managed snapshots directory/u);
        runtime.store.remove("workspace_checkpoint", "outside");
        runtime.store.create("workspace_checkpoint", "wrong-managed-shape", { snapshot_root: join(root, "wrong") });
        await assert.rejects(backup('wrong'), /managed snapshots directory/u);
        runtime.store.remove("workspace_checkpoint", "wrong-managed-shape");
        runtime.store.create("workspace_checkpoint", "metadata-only", { workspace_id: "fixture" });
        runtime.store.create('workspace_checkpoint', 'diagnostic', { snapshot_root: join(legacy,'diagnostic') });
        runtime.store.create('workspace_checkpoint', 'empty', { snapshot_root: join(legacy,'empty'), entries: [] });
        await backup('empty');
      } finally { runtime.close(); }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('restored snapshots keep a closed file list across backups, including files named like SQLite databases',async()=>{
  const {mkdirSync,realpathSync,readFileSync,unlinkSync}=await import('node:fs');
  const {WorkspaceState}=await import('../core/workspace.ts');
  const folder=realpathSync.native(mkdtempSync(join(tmpdir(),'checkpoint-cycle-')));
  const data=join(folder,'data'),project=join(folder,'project'),restored=join(folder,'restored');
  const archive=join(folder,'archive');mkdirSync(project);
  try {
    const service=await openCapabilityService('codebase',{CRAFT_DATA_DIR:data});
    try {
      const state=new WorkspaceState(service.store,service.store.paths);
      for (const name of ['main.ts','example.db','example.db-wal']) writeFileSync(join(project,name),`plain bytes: ${name}`);
      state.open({workspace_id:'first',root_path:project,name:'First',include_paths:['main.ts','example.db','example.db-wal']});
      state.checkpoint({workspace_id:'first',checkpoint_id:'frozen',label:'Frozen'});
      const {workspace_id,state_revision,snapshot_root,entries}=service.store.get('workspace_checkpoint','frozen');
      const revision={workspace_id,state_revision,snapshot_root};
      service.store.save('workspace_checkpoint','frozen',{...revision,entries:[]});
      service.store.save('workspace_checkpoint','frozen',{...revision,entries});
    } finally { service.close(); }
    const manifest=await backupOwnerStorage(data,'codebase',archive,[project]);
    const files=manifest.entries.filter(e=>e.path.includes('/snapshots/'));
    assert.equal(files.length,3);assert(files.every(e=>e.kind==='file'));
    await restoreStorage(archive,restored);
    const main=files.find(e=>e.path.endsWith('/main.ts'))!;
    writeFileSync(join(restored,main.path,'..','unlisted.txt'),'do not copy');
    const next=await backupOwnerStorage(restored,'codebase',join(folder,'next'));
    assert.deepEqual(next.entries.filter(e=>e.path.includes('/snapshots/')),files);
    assert.equal(next.local_checkpoints,undefined);
    await restoreStorage(join(folder,'next'),join(folder,'twice'));
    assert.equal(readFileSync(join(folder,'twice',main.path),'utf8'),'plain bytes: main.ts');
    writeFileSync(join(restored,main.path),'different');
    await assert.rejects(backupOwnerStorage(restored,'codebase',join(folder,'changed')),/snapshot content/u);
    unlinkSync(join(restored,main.path));
    await assert.rejects(backupOwnerStorage(restored,'codebase',join(folder,'missing')),/authoritative directory is missing/u);
    const path=join(archive,'craft-storage-backup.json');
    const forged={...main,path:main.path.replace('main.ts','extra.txt')};
    writeFileSync(join(archive,forged.path),'plain bytes: main.ts');
    writeFileSync(path,JSON.stringify({...manifest,entries:[...manifest.entries,forged]}));
    await assert.rejects(restoreStorage(archive,join(folder,'extra')),/checkpoint manifest/u);
    unlinkSync(join(archive,forged.path));unlinkSync(join(archive,main.path));
    writeFileSync(path,JSON.stringify({...manifest,entries:manifest.entries.filter(item=>item!==main)}));
    await assert.rejects(restoreStorage(archive,join(folder,'omitted')),/checkpoint manifest/u);
    assert(!existsSync(join(folder,'omitted')));
  } finally { rmSync(folder,{recursive:true,force:true}); }
});

test('an older workspace without an anchor still requires its original unmoved project root',async()=>{
  const {mkdirSync,realpathSync,symlinkSync}=await import('node:fs');
  const {ensureProjectStorageDirectory}=await import('craft-common-store-local/paths');
  const folder=realpathSync.native(mkdtempSync(join(tmpdir(),'old-project-')));
  const root=join(folder,'data'),project=join(folder,'project');mkdirSync(project);
  const runtime=await openCapabilityService('runtime',{CRAFT_DATA_DIR:root});
  try {
    const local=ensureProjectStorageDirectory(runtime.store.paths,project);
    const snapshot=join(local,'codebase','snapshots','old','first');mkdirSync(snapshot,{recursive:true});
    runtime.store.create('workspace','old',{root_path:project,state_revision:1});
    runtime.store.create('workspace_checkpoint','first',{workspace_id:'old',state_revision:1,snapshot_root:snapshot,entries:[]});
    const saved=await backupOwnerStorage(root,'runtime',join(folder,'ok'),[project]);
    assert.deepEqual(saved.local_checkpoints,[snapshot]);
    await restoreStorage(join(folder,'ok'),join(folder,'copy'));
    const linked=join(folder,'alias');symlinkSync(project,linked,'junction');
    runtime.store.save('workspace','old',{root_path:linked,state_revision:1});
    await assert.rejects(backupOwnerStorage(root,'runtime',join(folder,'changed'),[project]),/identity anchor|binding mismatch/u);
  } finally { runtime.close();rmSync(folder,{recursive:true,force:true}); }
});

test('checkpoint backup checks project, revision, entry paths and the legacy relocation independently', async () => {
  const {mkdirSync,realpathSync,readFileSync,symlinkSync,unlinkSync}=await import('node:fs');
  const {WorkspaceState}=await import('../core/workspace.ts');
  const folder=realpathSync.native(mkdtempSync(join(tmpdir(),'owner-check-')));
  const root=join(folder,'source'),project=join(folder,'project');mkdirSync(project);
  const runtime=await openCapabilityService('codebase',{CRAFT_DATA_DIR:root});
  const backup=(name:string)=>backupOwnerStorage(root,'codebase',join(folder,name),[project]);
  try {
    await assert.rejects(backup('unregistered'),/mapping is missing/u);
    await assert.rejects(backupOwnerStorage(root,'notes',join(folder,'notes'),[project]),/Only Runtime or Codebase/u);
    writeFileSync(join(project,'file.txt'),'fixture');
    const state=new WorkspaceState(runtime.store,runtime.store.paths);
    state.open({workspace_id:'test',name:'Test',root_path:project,include_paths:['file.txt']});
    state.checkpoint({workspace_id:'test',checkpoint_id:'first',label:'verified'});
    const current=runtime.store.get('workspace_checkpoint','first');
    const original=join(String(current.snapshot_root),'file.txt');
    const entry=(current.entries as Record<string,unknown>[])[0];
    const candidate={workspace_id:'test',state_revision:current.state_revision,snapshot_root:join(String(current.snapshot_root),'..','bad'),entries:[entry]};
    const reject=async (patch:Record<string,unknown>,reason:RegExp)=>{
      runtime.store.create('workspace_checkpoint','bad',{...candidate,...patch});
      await assert.rejects(backup('rejected'),reason);
      runtime.store.remove('workspace_checkpoint','bad');
      assert(!existsSync(join(folder,'rejected')));
    };
    await reject({workspace_id:'another'},/identity mismatch/u);
    await reject({entries:null},/identity mismatch/u);
    await reject({state_revision:9},/binding mismatch/u);
    await reject({entries:[entry,entry]},/archive path conflict/u);
    await reject({entries:[{...entry,path:'../outside'}]},/Unsafe backup/u);
    for (const path of [false,'file:stream']) await reject({entries:[{...entry,path}]},/Unsafe checkpoint/u);
    unlinkSync(original);symlinkSync(project,original,'junction');
    await assert.rejects(backup('linked'),/symbolic/u);
    unlinkSync(original);writeFileSync(original,'fixture');
    const legacy=join(root,'projects','old','codebase','snapshots','test','old');mkdirSync(legacy,{recursive:true});
    writeFileSync(join(legacy,'file.txt'),'backup');
    const {createHash}=await import('node:crypto');
    const oldEntry={path:'file.txt',digest:createHash('sha256').update('backup').digest('hex'),size_bytes:6};
    runtime.store.create('workspace_checkpoint','old',{snapshot_root:legacy,entries:[oldEntry]});
    await reject({snapshot_root:legacy},/identity mismatch/u);
    await reject({snapshot_root:join(legacy,'..','bad'),workspace_id:'other'},/identity mismatch/u);
    const archived=await backup('combined');
    assert(archived.entries.some(item=>item.path.endsWith('/old/file.txt')));
    const output=join(folder,'restored');
    await restoreStorage(join(folder,'combined'),output);
    const restored=await openCapabilityService('codebase',{CRAFT_DATA_DIR:output});
    try {
      const old=restored.store.get('workspace_checkpoint','old');
      assert.equal(readFileSync(join(String(old.snapshot_root),'file.txt'),'utf8'),'backup');
      assert(String(old.snapshot_root).startsWith(output));
    } finally { restored.close(); }
    const {rebaseOwnedHistory}=await import('../core/owner-history-rebase.ts');
    const next=join(folder,'new-location');
    assert.equal(rebaseOwnedHistory(output,next,output).changed,2);
    assert.equal(rebaseOwnedHistory(output,next).changed,0);
    assert.equal(rebaseOwnedHistory(output,output).changed,2);
    runtime.store.save('workspace_checkpoint','first',{workspace_id:'test',state_revision:current.state_revision,
      snapshot_root:current.snapshot_root,entries:[{...entry,digest:'0'.repeat(64)}]});
    await assert.rejects(backup('contradictory'),/archive path conflict/u);
  } finally { runtime.close();rmSync(folder,{recursive:true,force:true}); }
});

test("Memory restores its own Markdown while Knowledge preserves foreign references without copying their bodies", async () => {
  const { ProcedureDefinitionStore } = await import("@craft/capability-experience/procedure-definition");
  const directory = mkdtempSync(join(tmpdir(), "craft-owner-reference-backup-")), root = join(directory, "source");
  const owner = { CRAFT_USER_MEMORY_SCOPE_ID: "fixture-owner" };
  const scope = { scope_kind: "user", scope_id: owner.CRAFT_USER_MEMORY_SCOPE_ID };
  const memory = await openCapabilityService("memory", { CRAFT_DATA_DIR: root, ...owner });
  let knowledge: Awaited<ReturnType<typeof openCapabilityService>> | undefined;
  try {
    const captured = memory.service.memoryCaptureUserStatement({ ...scope, session_id: "fixture", session_host: "codex", content: "I prefer focused checks for routine engineering changes." });
    const memoryRecord = captured.memory as { id: string; content_ref: Record<string, unknown> };
    await backupOwnerStorage(root, "memory", join(directory, "memory-archive"));
    await restoreStorage(join(directory, "memory-archive"), join(directory, "memory-restored"));
    const restoredMemory = await openCapabilityService("memory", { CRAFT_DATA_DIR: join(directory, "memory-restored"), ...owner });
    try {
      assert.equal((restoredMemory.service.memoryLedgerGet({ memory_id: memoryRecord.id, ...scope }).memory as { content: string }).content, "I prefer focused checks for routine engineering changes.");
    } finally { restoredMemory.close(); }
    const experience = await openCapabilityService("experience", { CRAFT_DATA_DIR: root });
    let definition;
    try { definition = new ProcedureDefinitionStore(experience.store).write({ schema_version: "craft.procedure.v1", procedure_id: "foreign", procedure_version: 1, kind: "graph", scope: "global", trigger: "Fixture", preconditions: [], allowed_effects: ["read_only"], acceptance_ref: "fixture", failure_disposition: "stop", scenario_signature: {}, evidence_ids: [], proposal_ref: { id: "fixture", version: 1 }, definition: {} }, "Foreign graph"); }
    finally { experience.close(); }
    knowledge = await openCapabilityService("knowledge", { CRAFT_DATA_DIR: root });
    knowledge.store.create("fixture", "foreign", { content_ref: memoryRecord.content_ref, definition_ref: definition });
    knowledge.store.create("fixture", "foreign-no-scope", { definition_ref: { ...definition, scope: undefined } });
    const archive = await backupOwnerStorage(root, "knowledge", join(directory, "knowledge-archive"));
    assert.equal(archive.external_references?.length, 3);
    assert.deepEqual(new Set(archive.external_references!.map(ref => ref.owner)), new Set(["memory", "experience"]));
    assert(!archive.entries.some(entry => entry.path.startsWith("memory/") || entry.path.startsWith("experience/") || entry.path.startsWith("sessions/")));
    const restored = await restoreStorage(join(directory, "knowledge-archive"), join(directory, "knowledge-restored"));
    assert(restored.relocation!.revalidation_required.some(ref => ref.id === "foreign"));
    const reopened = await openCapabilityService("knowledge", { CRAFT_DATA_DIR: join(directory, "knowledge-restored") });
    try {
      assert.deepEqual(reopened.store.get("fixture", "foreign").content_ref, memoryRecord.content_ref);
      assert.deepEqual(reopened.store.get("fixture", "foreign").definition_ref, definition);
    } finally { reopened.close(); }
  } finally { knowledge?.close(); memory.close(); rmSync(directory, { recursive: true, force: true }); }
});

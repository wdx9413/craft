import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,mkdirSync,rmSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('the reporting entrypoints and inventory run under their own isolated instrumentation',async t=>{
 if(process.env.CRAFT_AST_SELF_TEST!=='1'){t.skip('requires an isolated instrumented tool snapshot');return;}
 const root=process.env.CRAFT_WORKSPACE_ROOT,config=JSON.parse(readFileSync(join(root,'.scratch','ast-coverage-config.json')));
 const {decodeGitPath,inventory}=await import('../inventory.mjs');
 assert.equal(decodeGitPath('b/src/x.ts'),'src/x.ts');assert.equal(decodeGitPath('/dev/null'),null);
 assert.throws(()=>decodeGitPath('"b/\\777"'));assert.throws(()=>decodeGitPath('not-a-git-path'));
 const fixture=mkdtempSync(join(realpathSync(tmpdir()),'craft-ast-self-inventory-'));
 try{
  for(const repo of ['craft','craft-common','craft-capability']){mkdirSync(join(fixture,repo));writeFileSync(join(fixture,repo+'.baseline.diff'),'');}
  writeFileSync(join(fixture,'craft','source.ts'),'export const value = 1;\n');
  const manifest={craft:{untracked:{'source.ts':'digest'}},'craft-common':{untracked:{}},'craft-capability':{untracked:{}}};
  assert.equal(inventory(fixture,manifest).craft.size,1);
  writeFileSync(join(fixture,'craft.baseline.diff'),'+++ b/../outside.ts\n@@ -0,0 +1 @@\n+x\n');assert.throws(()=>inventory(fixture,manifest),/Unsafe source path/);
 }finally{rmSync(fixture,{recursive:true,force:true});}
 await import('../report.mjs');process.env.CRAFT_AST_REPORT=config.report;process.env.CRAFT_AST_TARGETS=config.targets;
 await import('../diff.mjs');
});

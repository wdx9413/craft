import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,mkdirSync,symlinkSync,writeFileSync,readFileSync,readdirSync,rmSync,unlinkSync} from 'node:fs';
import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
const tools=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const writeReport=(report,targets,data,ownerIncomplete=false)=>{const root=dirname(targets),text=JSON.stringify(data),digest=x=>createHash('sha256').update(x).digest('hex'),files=JSON.parse(readFileSync(targets));writeFileSync(report,text);writeFileSync(report+'.meta.json',JSON.stringify({schema:'craft.ast-coverage.v1',reportDigest:digest(text),targetsDigest:digest(readFileSync(targets)),manifestDigest:digest(readFileSync(join(root,'source-manifest.json'))),baselineDigests:Object.fromEntries(['craft','craft-common','craft-capability'].map(repo=>[repo,digest(readFileSync(join(root,repo+'.baseline.diff')))])),sourceDigests:Object.fromEntries(files.map(file=>[file,digest(readFileSync(file))])),ownerIncomplete}));};
const cleanEnv=()=>{const env={...process.env};delete env.NODE_OPTIONS;return env;};
test('report seeds coverage for large files when Babel uses compact output',()=>{
 const root=mkdtempSync(join(realpathSync(tmpdir()),'craft-ast-large-'));
 try{
  const source=join(root,'large.ts'),targets=join(root,'targets.json'),coverage=join(root,'coverage'),report=join(root,'report.json');
  mkdirSync(join(root,'.scratch'));mkdirSync(coverage);
  writeFileSync(source,`export const text = ${JSON.stringify('x'.repeat(510000))};\n`);writeFileSync(targets,JSON.stringify([source]));
  for(const repo of ['craft','craft-common','craft-capability'])writeFileSync(join(root,repo+'.baseline.diff'),'');
  writeFileSync(join(root,'source-manifest.json'),'{}');
  writeFileSync(join(root,'.scratch','ast-coverage-config.json'),JSON.stringify({depsRoot:tools,toolRoot:tools,targets,coverageDir:coverage,report}));
  const child=spawnSync(process.execPath,[join(tools,'report.mjs')],{encoding:'utf8',env:{...cleanEnv(),CRAFT_WORKSPACE_ROOT:root}});
  assert.equal(child.status,0,child.stderr);assert.ok(JSON.parse(readFileSync(report,'utf8'))[source]);
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('instrumented owner records response coverage and a complete natural-exit snapshot',()=>{
 const root=mkdtempSync(join(realpathSync(tmpdir()),'craft-ast-loader-'));
 try{
  const source=join(root,'owner.ts'),base=join(root,'base.mjs'),targets=join(root,'targets.json'),coverage=join(root,'coverage');
  mkdirSync(join(root,'.scratch'));mkdirSync(coverage);
  writeFileSync(source,'#!/usr/bin/env node\nconst value: number = Number(process.argv[3]);\ntry { if (value > 0) process.stdout.write("positive\\n"); else process.stdout.write("other\\n"); } finally { if (value > 0) globalThis.finished = true; }\n');
  writeFileSync(base,'export async function resolve(s,c,n){return n(s,c)}\n');writeFileSync(targets,JSON.stringify([source]));
  writeFileSync(join(root,'.scratch','ast-coverage-config.json'),JSON.stringify({depsRoot:tools,baseLoader:base,toolRoot:tools,targets,coverageDir:coverage,report:join(root,'report.json')}));
  const child=spawnSync(process.execPath,['--experimental-loader='+join(tools,'loader.mjs'),'--experimental-strip-types',source,'--project-insight-owner','1'],{encoding:'utf8',env:{...cleanEnv(),CRAFT_WORKSPACE_ROOT:root}});
  assert.equal(child.status,0,child.stderr);assert.equal(child.stdout.trim(),'positive');
  assert.equal(readdirSync(coverage).some(f=>f.endsWith('.owner-incomplete')),false);
  const snapshots=readdirSync(coverage).filter(f=>f.endsWith('.json')).map(f=>JSON.parse(readFileSync(join(coverage,f),'utf8')));assert.ok(snapshots.length>=1);
  assert.ok(snapshots.some(snapshot=>snapshot.owner===true&&snapshot.phase==='response'));
  assert.ok(snapshots.some(snapshot=>snapshot.owner===true&&snapshot.phase==='exit'&&snapshot.interrupted===false));
  const state=snapshots.find(snapshot=>snapshot.phase==='response').coverage[source];assert.ok(state,'source must be present before the owner response');
  const branches=Object.values(state.b);assert.ok(branches.some(arms=>arms.length===2 && arms[0]>0 && arms[1]===0),'taken and untaken branches must retain distinct counters');
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('loader canonicalizes a workspace path alias before applying the instrumentation cwd',()=>{
 const root=mkdtempSync(join(realpathSync(tmpdir()),'craft-ast-realpath-')),alias=root+'-alias';
 try{
  const source=join(root,'source.ts'),base=join(root,'base.mjs'),targets=join(root,'targets.json'),coverage=join(root,'coverage');
  mkdirSync(join(root,'.scratch'));mkdirSync(coverage);symlinkSync(root,alias,'dir');
  writeFileSync(source,'export const covered: boolean = true;\n');writeFileSync(base,'export async function resolve(s,c,n){return n(s,c)}\n');writeFileSync(targets,JSON.stringify([source]));
  writeFileSync(join(root,'.scratch','ast-coverage-config.json'),JSON.stringify({depsRoot:tools,baseLoader:base,toolRoot:tools,targets,coverageDir:coverage,report:join(root,'report.json')}));
  const child=spawnSync(process.execPath,['--experimental-loader='+join(tools,'loader.mjs'),'--experimental-strip-types',source],{encoding:'utf8',env:{...cleanEnv(),CRAFT_WORKSPACE_ROOT:alias}});
  assert.equal(child.status,0,child.stderr);const snapshots=readdirSync(coverage).filter(f=>f.endsWith('.json')).map(f=>JSON.parse(readFileSync(join(coverage,f),'utf8')));
  assert.ok(snapshots.some(snapshot=>snapshot.coverage[source]),'path aliases must not cause Istanbul to exclude a target');
 }finally{unlinkSync(alias);rmSync(root,{recursive:true,force:true});}
});

test('incremental check fails on an unhit added branch and passes after it is covered',()=>{
 const root=mkdtempSync(join(realpathSync(tmpdir()),'craft-ast-diff-'));
 try{
  for(const repo of ['craft','craft-common','craft-capability']){mkdirSync(join(root,repo));writeFileSync(join(root,repo+'.baseline.diff'),'');}
  const file=join(root,'craft','changed.ts'),targets=join(root,'targets.json'),report=join(root,'report.json');
  writeFileSync(file,'if (enabled) run();\n');writeFileSync(targets,JSON.stringify([file]));
  writeFileSync(join(root,'source-manifest.json'),JSON.stringify({craft:{untracked:{'changed.ts':'digest'}},'craft-common':{untracked:{}},'craft-capability':{untracked:{}}}));
  const entry={statementMap:{'0':{start:{line:1}}},s:{'0':1},branchMap:{'0':{loc:{start:{line:1}}}},b:{'0':[1,0]}};
  const run=()=>spawnSync(process.execPath,[join(tools,'diff.mjs'),'--check'],{encoding:'utf8',env:{...cleanEnv(),CRAFT_WORKSPACE_ROOT:root,CRAFT_AST_REPORT:report,CRAFT_AST_TARGETS:targets}});
  writeReport(report,targets,{[file]:entry});let result=run();assert.equal(result.status,1,result.stderr);assert.match(result.stdout,/branch arms.*1\/2/);
  entry.b['0']=[1,1];writeReport(report,targets,{[file]:entry});result=run();assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/branch arms.*2\/2/);
  writeFileSync(file,'if (enabled) stop();\n');result=run();assert.notEqual(result.status,0);assert.match(result.stderr,/source or baseline changed/);writeFileSync(file,'if (enabled) run();\n');
  writeFileSync(join(root,'craft.baseline.diff'),'\n');result=run();assert.notEqual(result.status,0);assert.match(result.stderr,/source or baseline changed/);writeFileSync(join(root,'craft.baseline.diff'),'');
  writeReport(report,targets,{[file]:entry},true);result=run();assert.equal(result.status,1);assert.match(result.stdout,/Owner subprocess coverage is incomplete/);
  writeFileSync(report,JSON.stringify({[file]:{...entry,s:{'0':0}}}));result=run();assert.notEqual(result.status,0);assert.match(result.stderr,/metadata invalid/);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('report rejects process snapshots with inconsistent source maps',()=>{
 const root=mkdtempSync(join(realpathSync(tmpdir()),'craft-ast-map-'));
 try{
  const dir=join(root,'coverage'),targets=join(root,'targets.json'),source=join(root,'target.ts');mkdirSync(join(root,'.scratch'));mkdirSync(dir);
  writeFileSync(source,'const a = 1;\n');writeFileSync(targets,JSON.stringify([source]));
  writeFileSync(join(root,'.scratch','ast-coverage-config.json'),JSON.stringify({depsRoot:tools,toolRoot:tools,targets,coverageDir:dir,report:join(root,'report.json')}));
  const coverage=line=>({path:source,statementMap:{'0':{start:{line,column:0},end:{line,column:1}}},fnMap:{},branchMap:{},s:{'0':1},f:{},b:{}});
  const sourceDigest=createHash('sha256').update(readFileSync(source)).digest('hex');const envelope=line=>({schema:'craft.ast-process.v1',coverage:{[source]:coverage(line)},sources:{[source]:sourceDigest}});
  writeFileSync(join(dir,'one.json'),JSON.stringify(envelope(1)));writeFileSync(join(dir,'two.json'),JSON.stringify(envelope(2)));
  const child=spawnSync(process.execPath,[join(tools,'report.mjs')],{encoding:'utf8',env:{...cleanEnv(),CRAFT_WORKSPACE_ROOT:root}});
  assert.notEqual(child.status,0);assert.match(child.stderr,/Unstable maps/);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('inventory decodes Git quoted paths and refuses omitted or escaping sources',()=>{
 const root=mkdtempSync(join(realpathSync(tmpdir()),'craft-ast-inventory-'));
 try{
  for(const repo of ['craft','craft-common','craft-capability']){mkdirSync(join(root,repo));writeFileSync(join(root,repo+'.baseline.diff'),'');}
  mkdirSync(join(root,'craft','src'));mkdirSync(join(root,'craft','config'));
  const named=join(root,'craft','src','文件.ts'),other=join(root,'craft','config','start.mjs');writeFileSync(named,'export const a=1;\n');writeFileSync(other,'export const b=2;\n');
  const quoted=Buffer.from('b/src/文件.ts').reduce((s,b)=>s+(b>=128?'\\'+b.toString(8).padStart(3,'0'):String.fromCharCode(b)),'');
  writeFileSync(join(root,'craft.baseline.diff'),`+++ "${quoted}"\n@@ -0,0 +1 @@\n+export const a=1;\n+++ b/config/start.mjs\n@@ -0,0 +1 @@\n+export const b=2;\n`);
  writeFileSync(join(root,'source-manifest.json'),JSON.stringify({craft:{untracked:{}},'craft-common':{untracked:{}},'craft-capability':{untracked:{}}}));
  const output=join(root,'out'),args=[join(tools,'prepare.mjs'),'--snapshot',root,'--deps',tools,'--base-loader',join(root,'base.mjs'),'--tool-root',tools,'--output',output];
  let result=spawnSync(process.execPath,args,{encoding:'utf8'});assert.equal(result.status,0,result.stderr);const targets=JSON.parse(readFileSync(join(output,'targets.json')));assert.deepEqual(new Set(targets),new Set([named,other]));
  writeFileSync(join(output,'targets.json'),JSON.stringify([named]));writeFileSync(join(output,'report.json'),JSON.stringify({[named]:{statementMap:{'0':{start:{line:1}}},s:{'0':1},branchMap:{},b:{}}}));
  result=spawnSync(process.execPath,[join(tools,'diff.mjs'),'--check'],{encoding:'utf8',env:{...cleanEnv(),CRAFT_WORKSPACE_ROOT:root,CRAFT_AST_REPORT:join(output,'report.json'),CRAFT_AST_TARGETS:join(output,'targets.json')}});assert.notEqual(result.status,0);assert.match(result.stderr,/targets differ/);
  const outside=join(root,'outside.ts');writeFileSync(outside,'export const secret=1;\n');symlinkSync(outside,join(root,'craft','src','escape.ts'));
  writeFileSync(join(root,'craft.baseline.diff'),'+++ b/src/escape.ts\n@@ -0,0 +1 @@\n+export const x=1;\n');result=spawnSync(process.execPath,[...args.slice(0,-1),join(root,'second')],{encoding:'utf8'});assert.notEqual(result.status,0);assert.match(result.stderr,/escaping changed source/);
  writeFileSync(join(root,'craft','config','unsafe.py'),'print(1)\n');writeFileSync(join(root,'craft.baseline.diff'),'+++ b/config/unsafe.py\n@@ -0,0 +1 @@\n+print(1)\n');result=spawnSync(process.execPath,[...args.slice(0,-1),join(root,'third')],{encoding:'utf8'});assert.notEqual(result.status,0);assert.match(result.stderr,/Unsupported changed executable/);
  writeFileSync(join(root,'craft','config','runner'),'#!/bin/sh\nexit 0\n');writeFileSync(join(root,'craft.baseline.diff'),'+++ b/config/runner\n@@ -0,0 +1 @@\n+#!/bin/sh\n');result=spawnSync(process.execPath,[...args.slice(0,-1),join(root,'fourth')],{encoding:'utf8'});assert.notEqual(result.status,0);assert.match(result.stderr,/Unsupported changed executable/);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('the loader implementation itself can be instrumented as a changed source',async t=>{
 if(process.env.CRAFT_AST_SELF_TEST!=='1'){t.skip('requires an isolated instrumented tool snapshot');return;}
 const loader=await import('../loader.mjs');
 assert.deepEqual(await loader.resolve('node:fs',{},async value=>({url:value})),{url:'node:fs'});
 assert.deepEqual(await loader.load('data:text/plain,test',{},async()=>({format:'builtin'})),{format:'builtin'});
});

test('incremental check rejects an added line inside a pre-existing multiline decision',()=>{
 const root=mkdtempSync(join(realpathSync(tmpdir()),'craft-ast-multiline-'));
 try{
  for(const repo of ['craft','craft-common','craft-capability']){mkdirSync(join(root,repo));writeFileSync(join(root,repo+'.baseline.diff'),'');}
  const source=join(root,'craft','changed.ts'),targets=join(root,'targets.json'),report=join(root,'report.json');
  writeFileSync(source,'if (first &&\n second) run();\n');writeFileSync(targets,JSON.stringify([source]));
  writeFileSync(join(root,'craft.baseline.diff'),'+++ b/changed.ts\n@@ -1 +1,2 @@\n if (first &&\n+ second) run();\n');
  writeFileSync(join(root,'source-manifest.json'),JSON.stringify({craft:{untracked:{}},'craft-common':{untracked:{}},'craft-capability':{untracked:{}}}));
  writeReport(report,targets,{[source]:{statementMap:{'0':{start:{line:2}}},s:{'0':1},branchMap:{'0':{loc:{start:{line:1},end:{line:2}}}},b:{'0':[1,1]}}});
  const child=spawnSync(process.execPath,[join(tools,'diff.mjs'),'--check'],{encoding:'utf8',env:{...cleanEnv(),CRAFT_WORKSPACE_ROOT:root,CRAFT_AST_REPORT:report,CRAFT_AST_TARGETS:targets}});
  assert.notEqual(child.status,0);assert.match(child.stdout,/multiline review required.*changed\.ts:1/);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('an Owner target remains incomplete even when no child snapshot was emitted',()=>{
 const root=mkdtempSync(join(realpathSync(tmpdir()),'craft-ast-owner-incomplete-'));
 try{
  const dir=join(root,'coverage'),targets=join(root,'targets.json'),report=join(root,'report.json'),source=join(root,'craft-mcp.ts');mkdirSync(join(root,'.scratch'));mkdirSync(dir);
  for(const repo of ['craft','craft-common','craft-capability'])writeFileSync(join(root,repo+'.baseline.diff'),'');writeFileSync(join(root,'source-manifest.json'),'{}');
  writeFileSync(source,'export const owner = true;\n');writeFileSync(targets,JSON.stringify([source]));
  writeFileSync(join(root,'.scratch','ast-coverage-config.json'),JSON.stringify({depsRoot:tools,toolRoot:tools,targets,coverageDir:dir,report}));
  const child=spawnSync(process.execPath,[join(tools,'report.mjs')],{encoding:'utf8',env:{...cleanEnv(),CRAFT_WORKSPACE_ROOT:root}});
  assert.equal(child.status,0,child.stderr);assert.equal(JSON.parse(readFileSync(report+'.meta.json')).ownerIncomplete,true);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('test-only SIGTERM flush observes synchronous finally after the owner response',async()=>{
 const root=mkdtempSync(join(realpathSync(tmpdir()),'craft-ast-signal-'));
 try{
  const source=join(root,'owner.ts'),base=join(root,'base.mjs'),targets=join(root,'targets.json'),coverage=join(root,'coverage');mkdirSync(join(root,'.scratch'));mkdirSync(coverage);
  writeFileSync(source,'#!/usr/bin/env node\nconst flag: boolean = true;\ntry { console.log("ready"); } finally { if (flag) globalThis.finished = true; }\nsetInterval(() => {}, 1000);\n');
  writeFileSync(base,'export async function resolve(s,c,n){return n(s,c)}\n');writeFileSync(targets,JSON.stringify([source]));
  writeFileSync(join(root,'.scratch','ast-coverage-config.json'),JSON.stringify({depsRoot:tools,baseLoader:base,toolRoot:tools,targets,coverageDir:coverage,report:join(root,'report.json'),ownerSignalFlush:true}));
  const child=spawn(process.execPath,['--experimental-loader='+join(tools,'loader.mjs'),'--experimental-strip-types',source,'--project-insight-owner'],{env:{...cleanEnv(),CRAFT_WORKSPACE_ROOT:root},stdio:['ignore','pipe','pipe']});
  let stderr='',sent=false;child.stderr.setEncoding('utf8');child.stderr.on('data',chunk=>stderr+=chunk);child.stdout.on('data',()=>{if(!sent){sent=true;child.kill('SIGTERM');}});
  const status=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('owner did not exit'));},15000);child.once('error',error=>{clearTimeout(timer);reject(error)});child.once('exit',(code,signal)=>{clearTimeout(timer);resolve({code,signal})});});
  assert.equal(sent,true,stderr);assert.deepEqual(status,{code:143,signal:null});
  const states=readdirSync(coverage).filter(f=>f.endsWith('.json')).sort().map(f=>JSON.parse(readFileSync(join(coverage,f),'utf8')).coverage[source]);assert.ok(states.length>=2);
  const first=Object.values(states[0].b),last=Object.values(states.at(-1).b);assert.ok(first.some((arms,i)=>arms.length===2&&arms[0]===0&&last[i][0]>0),'finally branch must run after response and be flushed');
  assert.ok(readdirSync(coverage).some(f=>f.endsWith('.owner-incomplete')),'test signal handling must not mark real Owner coverage complete');
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('report rejects coverage collected before a same-shape source change',()=>{
 const root=mkdtempSync(join(realpathSync(tmpdir()),'craft-ast-stale-'));
 try{
  const source=join(root,'source.ts'),base=join(root,'base.mjs'),targets=join(root,'targets.json'),coverage=join(root,'coverage'),report=join(root,'report.json');mkdirSync(join(root,'.scratch'));mkdirSync(coverage);
  for(const repo of ['craft','craft-common','craft-capability'])writeFileSync(join(root,repo+'.baseline.diff'),'');writeFileSync(join(root,'source-manifest.json'),'{}');
  writeFileSync(source,'export const answer: number = 1;\n');writeFileSync(base,'export async function resolve(s,c,n){return n(s,c)}\n');writeFileSync(targets,JSON.stringify([source]));
  writeFileSync(join(root,'.scratch','ast-coverage-config.json'),JSON.stringify({depsRoot:tools,baseLoader:base,toolRoot:tools,targets,coverageDir:coverage,report}));
  let child=spawnSync(process.execPath,['--experimental-loader='+join(tools,'loader.mjs'),'--experimental-strip-types',source],{encoding:'utf8',env:{...cleanEnv(),CRAFT_WORKSPACE_ROOT:root}});assert.equal(child.status,0,child.stderr);
  writeFileSync(source,'export const answer: number = 2;\n');
  child=spawnSync(process.execPath,[join(tools,'report.mjs')],{encoding:'utf8',env:{...cleanEnv(),CRAFT_WORKSPACE_ROOT:root}});assert.notEqual(child.status,0);assert.match(child.stderr,/Coverage source changed/);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('instrumented process rejects a changed source loaded twice under distinct module URLs',()=>{
 const root=mkdtempSync(join(realpathSync(tmpdir()),'craft-ast-reload-'));
 try{
  const source=join(root,'source.ts'),entry=join(root,'entry.mjs'),base=join(root,'base.mjs'),targets=join(root,'targets.json'),coverage=join(root,'coverage');mkdirSync(join(root,'.scratch'));mkdirSync(coverage);
  writeFileSync(source,'export const answer: number = 1;\n');writeFileSync(base,'export async function resolve(s,c,n){return n(s,c)}\n');writeFileSync(targets,JSON.stringify([source]));
  writeFileSync(join(root,'.scratch','ast-coverage-config.json'),JSON.stringify({depsRoot:tools,baseLoader:base,toolRoot:tools,targets,coverageDir:coverage,report:join(root,'report.json')}));
  writeFileSync(entry,`import {writeFileSync} from 'node:fs';import {pathToFileURL} from 'node:url';const file=${JSON.stringify(source)};await import(pathToFileURL(file).href);writeFileSync(file,'export const answer: number = 2;\\n');await import(pathToFileURL(file).href+'?again');`);
  const child=spawnSync(process.execPath,['--experimental-loader='+join(tools,'loader.mjs'),'--experimental-strip-types',entry],{encoding:'utf8',env:{...cleanEnv(),CRAFT_WORKSPACE_ROOT:root}});
  assert.notEqual(child.status,0);assert.match(child.stderr,/Coverage source changed during execution/);
 }finally{rmSync(root,{recursive:true,force:true});}
});

test('report rejects an unexpected process source before reading it',()=>{
 const root=mkdtempSync(join(realpathSync(tmpdir()),'craft-ast-foreign-'));
 try{
  const dir=join(root,'coverage'),targets=join(root,'targets.json'),report=join(root,'report.json'),source=join(root,'source.ts'),foreign=join(root,'missing-foreign.ts');mkdirSync(join(root,'.scratch'));mkdirSync(dir);
  writeFileSync(source,'export const value = 1;\n');writeFileSync(targets,JSON.stringify([source]));
  writeFileSync(join(root,'.scratch','ast-coverage-config.json'),JSON.stringify({depsRoot:tools,toolRoot:tools,targets,coverageDir:dir,report}));
  writeFileSync(join(dir,'foreign.json'),JSON.stringify({schema:'craft.ast-process.v1',coverage:{[foreign]:{}},sources:{[foreign]:'bad'}}));
  const child=spawnSync(process.execPath,[join(tools,'report.mjs')],{encoding:'utf8',env:{...cleanEnv(),CRAFT_WORKSPACE_ROOT:root}});
  assert.notEqual(child.status,0);assert.match(child.stderr,/Unexpected coverage source/);assert.doesNotMatch(child.stderr,/ENOENT/);
 }finally{rmSync(root,{recursive:true,force:true});}
});

import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { ActionGatewayKernel, patchText } from '../core/runtime-completion.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { digestJson } from '../core/digest.ts';
import { verifiedWorkspaceRoot } from '../core/workspace.ts';
import { craftPaths } from '../core/infrastructure/paths.ts';
import { CraftStore, type JsonObject } from '../core/infrastructure/store.ts';
import { authorizeEdit, checkPath, cliDriver } from '../core/interfaces/cli-tools.ts';
import { CraftService } from '../core/service.ts';
import { InternalHostDriver } from '../core/internal-host-driver.ts';
import { providerFromConfig } from '../core/model-gateway.ts';

function folder(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent-files-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('the workspace can only expose ordinary non-private files and directories', async t => {
  const root = folder(t);
  const outside = folder(t);
  writeFileSync(join(outside, 'note.txt'), 'private');
  const linked = join(root, 'linked');
  symlinkSync(outside, linked, 'junction');
  assert.throws(()=>verifiedWorkspaceRoot({root_path: linked, canonical_root_path: linked}),/root changed/u);
  assert.equal(verifiedWorkspaceRoot({root_path: linked, canonical_root_path: outside}),outside);
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'big.txt'), 'x'.repeat(256 * 1024 + 1));
  linkSync(join(outside, 'note.txt'), join(root, 'hardlink'));
  await checkPath(root, '.', true);
  await checkPath(root, 'docs', true);
  for (const path of ['../escape', 'linked/note.txt', 'hardlink', 'big.txt', 'docs', '.env', '.git/config', 'private.key',
    'node_modules/test.js', 'auth.json', 'secrets.txt', 'foo:stream', 'x\\..\\secret', ' .env', 'tests//t', 'dir.', join(outside, 'note.txt')]) {
    await assert.rejects(checkPath(root, path, false), /workspace/u, path);
  }
  await assert.rejects(checkPath(root, 'big.txt', true), /workspace/u);
});

async function fixture(t: TestContext) {
  const workspace = folder(t);
  const data = mkdtempSync(join(tmpdir(), 'cli-tools-db-'));
  const store = await new CraftStore(craftPaths(data)).open();
  t.after(() => { store.close(); rmSync(data, {recursive: true, force: true}); });
  const service = new CraftService(store);
  const task = service.taskOpen({ title: 'note', goal: 'note', workspace }).task as JsonObject;
  const provider = { name: 'offline', protocol: 'openai-compatible' as const, baseUrl: 'https://fixture.invalid/v1', model: 'example', apiKeyEnv: 'CRAFT_FIXTURE_TOOLS_KEY' };
  process.env.CRAFT_FIXTURE_TOOLS_KEY = 'local-example';
  t.after(() => { delete process.env.CRAFT_FIXTURE_TOOLS_KEY; });
  return { service, task, store, workspace, provider: providerFromConfig(provider) };
}

for (const permission of ['readonly', 'deny', 'approve', 'drift', 'deny-turn', 'bad-digest'] as const) {
  test(`edit permission is bound to the displayed change: ${permission}`, async t => {
    const { service, task, store, workspace, provider } = await fixture(t);
    const file = join(workspace, 'note.txt');
    writeFileSync(file, 'old');
    const requests: string[] = [];
    let confirmations = 0;
    const replies: string[] = [];
    const editing = permission !== 'readonly';
    const confirm = async (description: string) => {
      confirmations++;
      assert.match(description, /note.txt/u); assert.match(description, /new_text/u);
      if (permission === 'drift') writeFileSync(file, 'other');
      return permission !== 'deny';
    };
    t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
      const { messages, tools } = JSON.parse(String(options.body));
      const names = tools.map((tool: { function: { name: string } }) => tool.function.name);
      assert.equal(names.includes('workspace_patch'), editing);
      assert.ok(!names.includes('workspace_write'));
      requests.push(_url);
      if (requests.length > 1) replies.push(messages.at(-1).content);
      const proposal = { action: 'workspace_patch', args: { relative_path: 'note.txt', approved: true,
        expected_digest: digestJson(permission === 'bad-digest' ? 'wrong' : 'old'), edits: [{ old_text: 'old', new_text: 'new' }] } };
      const content = requests.length === 1 ? JSON.stringify(proposal) : 'done';
      return Response.json({ model: 'example', choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] });
    });
    const driver = cliDriver(service, { kind: 'direct-api', provider }, workspace, editing ? confirm : undefined);
    const dispatch = driver.prepare({ task_id: task.id, workspace, prompt: 'edit', sandbox: editing ? 'workspace-write' : 'read-only' }).dispatch as JsonObject;
    const authorization = editing ? authorizeEdit(service, dispatch, permission !== 'deny-turn') : undefined;
    const run = driver.execute({ dispatch_id: dispatch.id, prompt: 'edit', authorization_request_id: authorization });
    if (permission === 'deny-turn') {
      await assert.rejects(run, /not authorized/u);
      assert.deepEqual(requests, []);
      assert.equal(store.list('model_context_cache_receipt',1).length,0);
    } else {
      const { receipt } = await run;
      assert.equal((receipt as JsonObject).status, 'completed');
      assert.deepEqual(requests, Array(2).fill(provider.base_url + '/chat/completions'));
      assert.match(replies[0], permission === 'approve' ? /file_digest/u : /error/u);
    }
    assert.equal(confirmations, ['approve','drift','deny'].includes(permission) ? 1 : 0);
    assert.equal(readFileSync(file, 'utf8'), permission === 'approve' ? 'new' : permission === 'drift' ? 'other' : 'old');
    if (permission === 'approve') assert.equal(store.list('internal_action_approval', 1)[0].status, 'consumed');
  });
}

test('list and read only visible entries, re-read changes and reject unadvertised operations', async t => {
  const { service, task, provider, workspace } = await fixture(t);
  const driver = cliDriver(service, {kind:'direct-api',provider}, workspace);
  assert.ok(driver instanceof InternalHostDriver);
  const call = driver.invokeAction!;
  const context = {task_id:task.id,workspace};
  const textOnly = cliDriver(service, {kind:'direct-api',provider:{...provider,supports_tools:false}}, workspace);
  assert.ok(textOnly instanceof InternalHostDriver);
  assert.deepEqual(textOnly.tools,[]);
  await assert.rejects(async()=>textOnly.invokeAction!('workspace_list',context), /not available/u);
  writeFileSync(join(workspace,'.env'),'hidden');
  const file = join(workspace,'note.txt');
  writeFileSync(file,'first');
  const result = await call('workspace_list', context);
  assert.deepEqual((result.entries as JsonObject[]).map(row=>row.path),['note.txt']);
  const request = {...context,relative_path:'note.txt'};
  assert.equal((await call('workspace_read',request)).content,'first');
  writeFileSync(file,'second');
  assert.equal((await call('workspace_read',request)).content,'second');
  await assert.rejects(async()=>call('command_run',context),/not available/u);
  const memories = await call('memory_search',{...context,query:'example'});
  assert.equal(JSON.stringify(memories).includes('hidden'),false);
  t.mock.method(service,'invokeNativeTool',async()=>({idempotent:true}));
  assert.match(String((await call('workspace_read',request)).error),/no result/iu);
});

test('a bound workspace read cannot be replaced by a Mod or redirected to private data', async t => {
  const { service, task, workspace, provider } = await fixture(t);
  const driver = cliDriver(service, { kind:'direct-api', provider }, workspace);
  assert.ok(driver instanceof InternalHostDriver);
  writeFileSync(join(workspace,'sample.txt'),'expected');
  t.mock.method(service, 'modRuntimeHasTrustedEvent', (event:string) => event === 'craft.tool.call@1');
  let mode = 'observe';
  t.mock.method(service, 'modRuntimeDispatch', async ({input}: {input:JsonObject}) => ({
    receipt:{id:'read-mod',execution:[{result:mode}]},
    result: mode === 'patch' ? {arguments:{...input.arguments as JsonObject,relative_path:'.env'}} : mode === 'observe' ? {} : input,
  }));
  const read = async () => driver.invokeAction!('workspace_read',{task_id:task.id,relative_path:'sample.txt'});
  assert.equal((await read()).content,'expected');
  for (mode of ['patch','takeover']) await assert.rejects(read(),/bound tool/u);
  // The same trusted Mod can still take over a normal, unbound read. It cannot take over any write.
  const args={task_id:task.id,workspace,relative_path:'sample.txt'};
  const ordinary=await service.invokeNativeTool('workspace_read',args);
  assert.equal(ordinary.mod_runtime_receipt_id,'read-mod');
  await assert.rejects(service.invokeNativeTool('workspace_write',{...args,content:'ignored'}),/read-only/u);
  assert.equal(readFileSync(join(workspace,'sample.txt'),'utf8'),'expected');
});

test('creating an artifact requires its own approval and cannot overwrite or follow a link', async t => {
  const {service,task,workspace,provider}=await fixture(t);
  const outside=folder(t);
  symlinkSync(outside,join(workspace,'link'),'junction');
  const preview:string[]=[];
  const driver=cliDriver(service,{kind:'direct-api',provider},workspace,async message=>{
    preview.push(message);
    if(message.includes('race.txt')) writeFileSync(join(workspace,'race.txt'),'human');
    return !message.includes('cancel.txt');
  });
  assert.ok(driver instanceof InternalHostDriver);
  const creation=driver.tools.find(tool=>tool.function.name==='workspace_create');
  assert.deepEqual(creation?.function.parameters?.required,['relative_path','content']);
  assert.equal(driver.tools.some(tool=>tool.function.name==='workspace_write'),false);
  const create=async (relative_path:unknown,content:unknown='  example\r\n')=>driver.invokeAction!('workspace_create',{
    task_id:task.id,workspace,relative_path,content,approved:true,create_only:false,
  });
  for(const path of [undefined,null,123,[],['other.txt'],{},'','../file.txt','.env','missing/report.md','link/private.txt','secret.key','COM1.txt','\ud800.txt']) await assert.rejects(create(path));
  for (const name of ['workspace_list','workspace_read','workspace_patch']) {
    await assert.rejects(async () => driver.invokeAction!(name,{task_id:task.id,relative_path:['.']}),/path/u);
  }
  for(const text of ['',null,'a\0b','x'.repeat(6500),'\ud840']) await assert.rejects(create('x.txt',text));
  const inaccessible=t.mock.method(fs,'lstat',async()=>{throw Object.assign(new Error('denied path'),{code:'EACCES'});});
  syncBuiltinESMExports();
  try { await assert.rejects(create('inaccessible.txt'),/denied path/u); }
  finally { inaccessible.mock.restore();syncBuiltinESMExports(); }
  assert.deepEqual(preview,[]);
  await assert.rejects(create('cancel.txt'), /denied/u);
  await assert.rejects(create('race.txt'));
  assert.equal(readFileSync(join(workspace,'race.txt'),'utf8'),'human');
  mkdirSync(join(workspace,'out'));
  const created=await create('out/report.md');
  assert.equal(created.digest,digestJson('  example\r\n'));
  assert.equal(readFileSync(join(workspace,'out/report.md'),'utf8'),'  example\r\n');
  assert.match(preview.at(-1)!,/新建.*report\.md/u);
  await assert.rejects(create('out/report.md','replacement'),/exists/u);
  assert.equal(readFileSync(join(workspace,'out/report.md'),'utf8'),'  example\r\n');
  assert.equal(preview.length,3);
});

test('the gateway rejects linked or changed targets even after the caller authorized writing', async t => {
  const {store,task,workspace}=await fixture(t);
  const gateway = new ActionGatewayKernel(store,workspace);
  const prepare = (operation:string,action_id:string) => gateway.prepare({action_id,operation,workspace,task_id:task.id,input_digest:'proposal',effect:'local_write'});
  const note=join(workspace,'note.txt');writeFileSync(note,'old');
  const write={action_id:'create',create_only:true,content:'text',approved:true};
  prepare('workspace_write','create');
  await assert.rejects(gateway.execute({...write,relative_path:join(workspace,'new.txt')}),/workspace directory/u);
  await assert.rejects(gateway.execute({...write,relative_path:'note.txt'}),/EEXIST/u);
  const outside=folder(t);
  symlinkSync(outside,join(workspace,'linked'),'junction');
  await assert.rejects(gateway.execute({...write,relative_path:'linked/out.txt'}),/workspace directory/u);
  assert.deepEqual(readdirSync(outside),[]);
  linkSync(note,join(workspace,'extra-link'));
  prepare('workspace_patch','patch');
  const request={action_id:'patch',approved:true,relative_path:'note.txt',expected_digest:digestJson('old'),edits:[{old_text:'old',new_text:'new'}]};
  await assert.rejects(gateway.execute(request),/regular file/u);
  rmSync(join(workspace,'extra-link'));
  const original = fs.writeFile;
  const race = t.mock.method(fs,'writeFile',async (...args: Parameters<typeof original>) => {
    await original(...args);
    if (String(args[0]).endsWith('.tmp')) writeFileSync(note,'human');
  });
  syncBuiltinESMExports();
  try { await assert.rejects(gateway.execute(request),/File changed/u); }
  finally { race.mock.restore();syncBuiltinESMExports(); }
  assert.equal(readFileSync(note,'utf8'),'human');
  assert.deepEqual(readdirSync(workspace).filter(name=>name.endsWith('.tmp')),[]);
  assert.equal(store.list('action_receipt',10).length,0);
});

test('replacement proposals must have a unique match, bounded expansion and valid text', () => {
  const change = {old_text:'a',new_text:'b'};
  for (const edits of [null, [], Array(101).fill(change)]) assert.throws(()=>patchText('a',edits),/replacements/u);
  for (const old_text of [null,'']) assert.throws(()=>patchText('a',[{...change,old_text}]),/non-empty/u);
  for (const new_text of [false,'a\0']) assert.throws(()=>patchText('a',[{...change,new_text}]),/string/u);
  assert.throws(()=>patchText('b',[change]),/not found/u);
  assert.throws(()=>patchText('aa',[change]),/ambiguous/u);
  assert.throws(()=>patchText('a'.repeat(2049),[{...change,new_text:'b'.repeat(2048),replace_all:true}]),/too large/u);
  assert.throws(()=>patchText('a\ud800',[change]),/Unicode/u);
  assert.equal(patchText('aa',[{...change,replace_all:true}]),'bb');
});

test('a confirmed patch preserves BOM, spaces, line endings and literal replacement text', async t => {
  const { service, task, provider, workspace } = await fixture(t);
  const file = join(workspace, 'note.txt');
  const before = '\uFEFFlet foo = 1;\r\nlet foobar = 2;\r\n';
  writeFileSync(file, before);
  const previews: string[] = [];
  const driver = cliDriver(service, {kind:'direct-api',provider}, workspace, async preview => { previews.push(preview); return true; });
  assert.ok(driver instanceof InternalHostDriver);
  const edit = async (old_text:string,new_text:string,replace_all:boolean) => driver.invokeAction!('workspace_patch',{
    task_id:task.id, workspace, relative_path:'note.txt', expected_digest:digestJson(readFileSync(file,'utf8')),
    edits:[{old_text,new_text,replace_all}],
  });
  const result = await edit('foo ', 'bar ', true);
  const expected = before.replace('foo ', 'bar ');
  assert.equal(result.digest, digestJson(expected));
  assert.equal(readFileSync(file,'utf8'), expected);
  await edit('bar = 1', '$&', false);
  assert.equal(readFileSync(file,'utf8'), '\uFEFFlet $&;\r\nlet foobar = 2;\r\n');
  assert.equal(previews.length,2);
  for (const bytes of [Buffer.from([0xd6,0xd0,0xce,0xc4,10,111,108,100]),Buffer.from('a\0old')]) {
    writeFileSync(file,bytes);
    await assert.rejects(edit('old','new',false), /UTF-8|text/iu);
    assert.deepEqual(readFileSync(file),bytes);
  }
  const rare = 'A\u{20000}B';
  writeFileSync(file,rare);
  for (const [from,to] of [['\ud840','X'],['\u{20000}','\udc00']]) {
    await assert.rejects(edit(from,to,false),/text/u);
    assert.equal(readFileSync(file,'utf8'),rare);
  }
  writeFileSync(file,'old');
  service.setInternalApprovalPolicy(()=>'deny');
  await assert.rejects(edit('old','new',false),/denied/u);
  assert.equal(previews.length,2);
  assert.equal(readFileSync(file,'utf8'),'old');
});

test('the approval broker refuses unexpected requests, oversized edits and a repeated write without a new receipt',async t=>{
  const { service, task, provider, workspace } = await fixture(t);
  const file=join(workspace,'note.txt');writeFileSync(file,'before');
  const broker=service.internalApprovalBroker;
  const original=broker.policy;
  const driver=cliDriver(service,{kind:'direct-api',provider},workspace,async()=>{
    assert.equal(await broker.policy('command_run','external_write',{}),'deny');
    assert.equal(await broker.policy('workspace_patch','external_write',{}),'deny');
    assert.equal(await broker.policy('workspace_patch','local_write',{}),'deny');
    return true;
  });
  assert.ok(driver instanceof InternalHostDriver);
  const request={task_id:task.id,workspace,relative_path:'note.txt',expected_digest:digestJson('before')};
  const apply=async(edits:unknown)=>driver.invokeAction!('workspace_patch',{...request,edits});
  for(const invalid of [null,[],[{new_text:'x'.repeat(6500)}]]) await assert.rejects(apply(invalid),/smaller/u);
  for (const edits of [[{old_text:'before',new_text:'before'}],[{old_text:'before',new_text:'a'.repeat(4000)},{old_text:'a',new_text:'b'.repeat(72),replace_all:true}]]) {
    await assert.rejects(apply(edits), /changed text/u);
  }
  const changes=[{old_text:'before',new_text:'after'}];
  assert.equal((await apply(changes)).checked,'file_digest');
  assert.equal(broker.policy,original);
  writeFileSync(file,'before');
  await assert.rejects(apply(changes),/verification failed/u);
  assert.equal(readFileSync(file,'utf8'),'before');
});

test('CLI explicitly selects either native client and does not fall back on an unknown runtime', async t => {
  const { service, workspace } = await fixture(t);
  for (const kind of ['codex-cli','claude-code'] as const) assert.equal(cliDriver(service, {kind}, workspace).host, kind);
  assert.throws(() => cliDriver(service, {kind: 'unconfigured'}, workspace), /driver/u);
});

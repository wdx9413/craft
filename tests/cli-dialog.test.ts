import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { digestJson } from '../core/digest.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { initializeConfig, type RuntimeKind } from '../core/config.ts';
import { craftPaths } from '../core/infrastructure/paths.ts';
import { CraftStore, type JsonObject } from '../core/infrastructure/store.ts';
import { agentCommand, probeAgent, reportAgentError } from '../core/interfaces/cli-agent.ts';
import { CraftService } from '../core/service.ts';
import { writeSecret } from '../core/secrets-store.ts';
import { providerCommand } from '../core/cli-providers.ts';

async function fixture(t: TestContext) {
  const data = mkdtempSync(join(tmpdir(), 'craft-dialog-'));
  const before = process.env;
  const code = process.exitCode;
  process.env = { CRAFT_DATA_DIR: data, CRAFT_FIXTURE_KEY: 'local-example', CRAFT_CONTINUOUS_LEARNING: '0' };
  const paths = craftPaths(data);
  const store = await new CraftStore(paths).open();
  t.after(() => {
    process.env = before; process.exitCode = code;
    store.close(); rmSync(data, {recursive:true,force:true});
  });
  const service = new CraftService(store);
  const sent: string[] = [];
  let respond: ((prompt: string) => Response) | undefined;
  const replyWith = (handler: (prompt: string) => Response) => { respond = handler; };
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const prompt = JSON.parse(String(init.body)).messages.at(-1).content;
    sent.push(prompt);
    if (respond) return respond(prompt);
    if (prompt === 'fail') return new Response('private body', { status: 400 });
    if (prompt === 'forbidden') return Response.json({ choices:[{message:{content:JSON.stringify({action:'workspace_write',args:{relative_path:'no.txt',content:'bad'}})},finish_reason:'stop'}] });
    const answer = prompt === 'blank' ? '' : prompt === 'long' ? 'BEGIN' + 'x'.repeat(5000) : 'Reply ' + sent.length;
    return Response.json({ model:'demo', choices: [{ message: { role:'assistant', content:answer }, finish_reason: prompt === 'incomplete' ? 'length' : 'stop' }],
      ...(prompt === 'long' ? { usage:{prompt_tokens:46,completion_tokens:1200} } : {}) });
  });
  async function setup(kind: RuntimeKind = 'direct-api') {
    return initializeConfig({mode:'agent',runtimeKind:kind,provider:{name:'desk',protocol:'openai-compatible',baseUrl:'https://offline.invalid/v1',model:'demo',apiKeyEnv:'CRAFT_FIXTURE_KEY'}},paths);
  }
  async function run(args: string[], lines?: Array<string | (() => string)>, text = '') {
    const input = Object.assign(new PassThrough(), {isTTY:!!lines});
    const output = Object.assign(new PassThrough(), {isTTY:!!lines});
    let buffer = '';
    output.on('data', chunk => {
      buffer += chunk.toString();
      if (lines && chunk.toString().endsWith('› ')) {
        const reply = lines.shift();
        const answer = typeof reply === 'function' ? reply() : reply;
        assert.notEqual(answer, undefined, 'unexpected additional prompt');
        setImmediate(() => input.write(answer === '^C' ? '\x03' : answer + '\n'));
      }
    });
    if (!lines) input.end(text);
    try { await agentCommand(service, args, {input,output}); }
    finally { input.destroy(); output.destroy(); }
    return buffer;
  }
  return { paths, store, service, sent, setup, run, replyWith };
}

test('local checks, malformed input and model pin mismatches make no requests', async t => {
  const {setup,run,sent,paths} = await fixture(t);
  assert.equal((await probeAgent()).ready,false);
  await setup('unconfigured');assert.equal((await probeAgent()).ready,false);
  await initializeConfig({mode:'provider'},paths);
  await assert.rejects(run(['exec','--model','other','cannot switch mode']), /mode agent/u);
  await setup('codex-cli');assert.equal((await probeAgent()).ready,false);
  process.env.CRAFT_WORKBENCH_TASK_ID='bound';
  await assert.rejects(run(['exec','query']),/直连/u);
  await assert.rejects(run(['exec','--edit','query'],[]),/交互/u);
  delete process.env.CRAFT_WORKBENCH_TASK_ID;
  await setup();assert.equal((await probeAgent()).ready,true);
  delete process.env.CRAFT_FIXTURE_KEY;
  assert.match(String((await probeAgent()).reason), /CRAFT_FIXTURE_KEY/u);
  process.env.CRAFT_FIXTURE_KEY='local-example';
  for (const args of [['sessions','bad'],['resume'],['resume','s','--resume','t'],['exec','--resume','../bad'],['exec','one','two'],
    ['exec','--edit','--json','run'],['chat','--edit','--read-only'],['exec','--edit','run'],['exec','--expect',' '],
    ['exec','--expect-model','different','query'],['exec','--expect-target','bad','query'],['exec'],['exec','x'.repeat(65537)]]) await assert.rejects(run(args));
  await assert.rejects(run(['exec','--edit','-'],[]),/交互/u);
  await assert.rejects(run(['exec','-'],undefined,'中'.repeat(33000)),/64 KiB/u);
  assert.match(await run(['sessions']),/没有会话/u);
  writeFileSync(paths.configFile,'{');
  assert.match(String((await probeAgent()).reason),/doctor/u);
  assert.equal(sent.length,0);
});

test('terminal keeps the original goal until /new, resumes without replay, and refuses silent edit requests', async t => {
  const {setup,run,sent,store} = await fixture(t); await setup();
  const output = await run(['chat'],['','first goal','follow-up','/new','different goal','/exit']);
  assert.equal(sent.length,3);assert.match(sent[1],/first goal/u);assert.match(sent[1],/Reply 1/u);
  assert.doesNotMatch(sent[2],/first goal/u);assert.match(output,/Reply 3/u);
  const id=output.match(/craft resume (work_session_\w+)/u)![1];
  assert.match(await run(['sessions']),new RegExp(id));
  assert.match(await run(['resume',id],['/exit']),/Reply 2/u);
  await assert.rejects(run(['exec','--edit','permission'],['']),/取消/u);
  assert.equal(sent.length,3);
  assert.match(await run(['exec','--edit','permission'],['yes']),/待核对/u);
  const session=store.get('work_session',id);
  store.save('work_session',id,{...session,status:'running'});
  await assert.rejects(run(['resume',id,'next']),/上一轮/u);
  await assert.rejects(run(['resume','unknown','next']),/目录/u);
  store.save('work_session',id,{...session,status:'needs_review',dispatch_id:'changed'});
  await assert.rejects(run(['resume',id,'next']),/记录已变化/u);
});

test('redact before task storage and egress; check the full answer, not the saved excerpt', async t => {
  const { setup, run, sent, store } = await fixture(t); await setup();
  const sample = ['synthetic','offline','test'].join('-');
  await run(['exec',`check token=${sample} api_key=${sample}`]);
  const task = store.list('task', 1)[0];
  for (const text of [String(task.goal),String(task.title),sent[0]]) {
    assert.equal(text.includes(sample), false);
    assert.match(text,/REDACTED/iu);
  }
  const reply = JSON.parse(await run(['exec','--json','--expect','BEGIN','long']));
  assert.equal(reply.check.verdict,'passed');
  assert.equal(reply.text,'BEGIN' + 'x'.repeat(5000));
  assert.deepEqual(reply.usage,{input:46,output:1200});
  assert.match(await run(['resume',reply.sessionId],['/exit']), /摘录/u);
  for (const goal of ['incomplete','forbidden']) {
    const result = JSON.parse(await run(['exec','--json','--expect','Reply',goal]));
    assert.equal(result.status,'failed'); assert.equal(result.check.verdict,'blocked');
    if (goal === 'forbidden') assert.match(result.text,/操作被拒绝/u);
    await assert.rejects(run(['resume',result.sessionId,'anything']), /上一轮/u);
  }
});

test('new chats show the freshly selected endpoint; a stale conversation never sends another prompt', async t => {
  const { setup, run, sent, paths } = await fixture(t);
  const original = await setup();
  const change = () => writeFileSync(paths.configFile,JSON.stringify({ ...original, runtime: { ...original.runtime,
    provider: { ...original.runtime.provider, baseUrl:'https://second.invalid/v1', model:'next' } } }));
  await assert.rejects(run(['chat'],['one',()=>{change();return 'not for the old provider';}]),/配置已变化/u);
  assert.deepEqual(sent,['one']);
  await setup();
  const output = await run(['chat'],['first',()=>{change();return '/new';},'second','/exit']);
  assert.match(output,/offline\.invalid/u); assert.match(output,/next.*second\.invalid/u);
  assert.deepEqual(sent,['one','first','second']);
  await setup();
  await assert.rejects(run(['exec','--edit','private'],[()=>{ change();return 'yes'; }]), /配置已变化/u);
  assert.equal(sent.length,3);
  const other = { ...original.runtime.provider, name:'not-the-active-name', id:'other', baseUrl:'https://conflict.invalid/v1' };
  writeFileSync(paths.settingsFile,JSON.stringify({models:[other]}));
  assert.equal((await probeAgent()).ready,false);
  await assert.rejects(run(['exec','unrelated']));
  assert.equal(sent.length,3);
});

test('an existing loopback route works without copying its key or silently selecting it', async t => {
  const {run,paths,store,sent}=await fixture(t);
  const route={id:'magpie',name:'Magpie',baseUrl:'http://127.0.0.1:3425/v1',protocol:'openai-compatible',model:'group/free',apiKeyEnv:'MAGPIE_FIXTURE',apiKey:'offline-sentinel'};
  const settings=JSON.stringify({models:[route]});
  writeFileSync(paths.settingsFile,settings);
  const unselected=await probeAgent();
  assert.equal(unselected.ready,false);
  assert.match(String(unselected.reason),/craft model list.*--model.*craft model use/u);
  assert.doesNotMatch(String(unselected.reason),/provider add/u);
  const probe=await probeAgent('magpie');
  assert.equal(probe.ready,true); assert.equal(probe.model,'group/free');
  assert.equal((await probeAgent('missing')).ready,false);
  await assert.rejects(run(['exec','--model','x;cmd','question']),/模型 ID/u);
  const out=await run(['exec','--model','magpie','--json','--expect-target',probe.target!,'question']);
  const first=JSON.parse(out);
  assert.equal(first.status,'needs_review');assert.equal(first.model,'group/free');
  assert.equal(existsSync(paths.configFile),false);
  assert.equal(sent.length,1);
  assert.match(await run(['chat','--model','magpie'],['query','/exit']),/--model magpie/u);
  process.env.CRAFT_WORKBENCH_TASK_ID='test';
  await assert.rejects(run(['exec','--model','magpie','anything']),/工作台/u);
  delete process.env.CRAFT_WORKBENCH_TASK_ID;
  await providerCommand(['model','use','magpie'],paths);
  const status=await providerCommand(['auth','status'],paths);
  assert.match(status,/已配置/u);
  assert.equal((await probeAgent()).target,probe.target);
  const resumed=await run(['resume',first.sessionId,'--json','again']);
  assert.equal(JSON.parse(resumed).sessionId,first.sessionId);
  assert.equal(readFileSync(paths.settingsFile,'utf8'),settings);
  assert.equal(process.env.MAGPIE_FIXTURE,undefined);
  const records=['internal_dispatch','internal_receipt','work_session','task'].map(kind=>store.list(kind,10));
  assert.equal(JSON.stringify([probe,out,resumed,status,records,readFileSync(paths.configFile,'utf8')]).includes(route.apiKey),false);
});

test('temporary choice, probe and list agree on init-only providers and legacy route IDs', async t => {
  const {setup,run,paths,sent}=await fixture(t);
  await setup();
  const active=await probeAgent();
  assert.match(await providerCommand(['model','list'],paths),/\* desk  demo/u);
  assert.deepEqual(await probeAgent('desk'),active);
  assert.match(await run(['exec','--model','desk','query']),/Reply 1/u);
  const route={id:'local/v1',name:'Local gateway',baseUrl:'http://127.0.0.1:1234/v1',model:'group/free',apiKeyEnv:'LOCAL_TEST_ONLY',apiKey:'offline-test'};
  writeFileSync(paths.settingsFile,JSON.stringify({models:[route]}));
  assert.equal((await probeAgent('x;cmd')).ready,false);
  const probe=await probeAgent('local/v1');
  assert.equal(probe.ready,true);
  assert.match(await run(['exec','--model','local/v1','--expect-target',probe.target!,'query']),/--model local\/v1/u);
  assert.equal(sent.length,2);
  assert.deepEqual(await probeAgent(),active);
});

test('local credentials stay out of the environment inherited by a native client', async t => {
  const {setup,run,paths}=await fixture(t);await setup();
  delete process.env.CRAFT_FIXTURE_KEY;
  await writeSecret(paths,'CRAFT_FIXTURE_KEY','offline-credential');
  await writeSecret(paths,'CRAFT_OTHER_KEY','unused-credential');
  assert.equal((await probeAgent()).ready,true);
  assert.match(await run(['exec','fetch']),/Reply 1/u);
  assert.equal(process.env.CRAFT_FIXTURE_KEY,undefined);
  assert.equal(process.env.CRAFT_OTHER_KEY,undefined);
});

test('a terminal can resume a Desk session without transferring ownership to another task', async t => {
  const {setup,run,sent}=await fixture(t); await setup();
  const {target} = await probeAgent();
  const opts = ['--expect-target',target!,'--expect-model','demo','--json','--read-only'];
  process.env.CRAFT_WORKBENCH_TASK_ID='first';
  const first=JSON.parse(await run(['exec',...opts,'initial']));
  assert.equal(first.usage,undefined);
  delete process.env.CRAFT_WORKBENCH_TASK_ID;
  assert.match(await run(['resume',first.sessionId,'terminal']), /Reply 2/u);
  const resume = ['exec',...opts,'--resume',first.sessionId,'desk'];
  process.env.CRAFT_WORKBENCH_TASK_ID='second';
  await assert.rejects(run(resume),/原任务/u);
  process.env.CRAFT_WORKBENCH_TASK_ID='first';
  assert.equal(JSON.parse(await run(resume)).sessionId,first.sessionId);
  assert.equal(sent.length,3);
});

test('a local file check uses actual bytes, not the reply, and never forwards the check contents', async t => {
  const {setup,run,sent,paths,replyWith}=await fixture(t); await setup();
  const cwd=process.cwd(), root=join(paths.root,'project'); mkdirSync(root);
  writeFileSync(join(root,'export.csv'),'id,amount,order\n');
  const check = (expected:string) => run(['exec','--json','--expect-file','export.csv','--expect',expected,'inspect']);
  process.chdir(root);
  try {
    for (const args of [['--expect-file','export.csv'],['--expect-file','.env','--expect','token'],['--expect-file','missing.csv','--expect','order']]) {
      await assert.rejects(run(['exec',...args,'inspect']), /文件|--expect/u);
    }
    assert.equal(sent.length,0);
    const pass=JSON.parse(await check('amount,order'));
    assert.equal(pass.status,'needs_review');assert.equal(pass.check.verdict,'passed');assert.equal(pass.check.name,'file content');
    const whitespace=JSON.parse(await check('  amount,order'));
    assert.equal(whitespace.status,'failed');
    const fail=JSON.parse(await check('Reply'));
    assert.equal(fail.status,'failed');assert.equal(fail.check.verdict,'failed');assert.match(fail.text,/文件/u);
    assert.deepEqual(sent,['inspect','inspect','inspect']);
    assert.equal(JSON.stringify(pass).includes('amount,order'),false);
    assert.match(await run(['exec','--expect-file','export.csv','--expect','amount','inspect']), /本地文件包含指定文字/u);
    assert.match(await run(['exec','--expect','Reply','inspect']), /回复包含指定文字/u);
    replyWith(()=>{
      rmSync('export.csv');
      return Response.json({choices:[{message:{content:'order'},finish_reason:'stop'}]});
    });
    const missing=JSON.parse(await check('order'));
    assert.equal(missing.status,'failed');assert.equal(missing.check.verdict,'blocked');assert.match(missing.text,/无法核对文件/u);
  } finally { process.chdir(cwd); }
});

test('creating a file goes through the terminal and the model cannot grant its own approval', async t => {
  const {setup,run,paths,sent,replyWith}=await fixture(t);await setup();
  const cwd=process.cwd();const root=join(paths.root,'workspace');mkdirSync(root);
  replyWith(prompt=>{
    const content=prompt==='make' ? JSON.stringify({action:'workspace_create',args:{relative_path:'new.md',content:'draft\n',approved:true}}) : 'done';
    return Response.json({choices:[{message:{content},finish_reason:'stop'}]});
  });
  process.chdir(root);
  try {
    assert.match(await run(['exec','make']),/拒绝或失败/u);
    assert.equal(existsSync('new.md'),false);
    assert.match(await run(['exec','--edit','make'],['yes','no']),/拒绝或失败/u);
    assert.equal(existsSync('new.md'),false);
    const check = (file: string, goal: string, answers: string[]) => run(['exec','--edit','--expect-file',file,'--expect','draft',goal],answers);
    const before = sent.length;
    for (const path of ['.env','../outside.txt','missing/file.txt']) await assert.rejects(check(path,'make',[]),/文件/u);
    assert.equal(sent.length,before);
    assert.match(await check('missing.txt','no file',['yes']),/无法核对文件/u);
    const text=await check('new.md','make',['yes','yes']);
    assert.match(text,/新建并回读 1 个文件/u);
    assert.match(text,/本地文件包含指定文字/u);
    assert.equal(readFileSync('new.md','utf8'),'draft\n');
    assert.match(sent.at(-1)!,/file_digest/u);
  } finally { process.chdir(cwd); }
});

test('a checked patch stays visible if the final answer is lost', async t => {
  const {setup,run,paths,sent,replyWith}=await fixture(t); await setup();
  const cwd=process.cwd(); const root=join(paths.root,'workspace'); mkdirSync(root);
  writeFileSync(join(root,'note.txt'),'old');
  replyWith(()=>{
    if(sent.length>1)return new Response('unavailable',{status:400});
    const args={relative_path:'note.txt',expected_digest:digestJson('old'),edits:[{old_text:'old',new_text:'new'}]};
    return Response.json({choices:[{message:{content:JSON.stringify({action:'workspace_patch',args})},finish_reason:'stop'}]});
  });
  process.chdir(root);
  try {
    const text=await run(['exec','--edit','update'],['yes','yes']);
    assert.match(text,/已写入并回读 1 次补丁/u);assert.match(text,/没有收到/u);
    assert.equal(readFileSync('note.txt','utf8'),'new'); assert.equal(sent.length,2);
    assert.match(sent[1],/file_digest/u);
  } finally { process.chdir(cwd); }
});

test('program check is distinct from acceptance; interrupted or unmet requests fail closed', async t => {
  const {setup,run} = await fixture(t);await setup();
  const answer = JSON.parse(await run(['exec','--json','--expect','Reply','-'],undefined,'read me'));
  assert.equal(answer.status,'needs_review');assert.equal(answer.check.verdict,'passed');
  const mismatch = JSON.parse(await run(['exec','--json','--expect','absent','query']));
  assert.equal(mismatch.status,'failed');assert.equal(mismatch.check.verdict,'failed');
  const blocked=JSON.parse(await run(['exec','--json','--expect','word','fail']));
  assert.equal(blocked.status,'failed');assert.equal(blocked.check.verdict,'blocked');
  assert.match(await run(['exec','fail']),/没有收到/u);
  assert.doesNotMatch(await run(['exec','blank']),/待核对/u);
  await assert.rejects(run(['chat'],['^C']), { name:'AbortError' });
  const output=new PassThrough();
  reportAgentError(new Error('private error'),true,output);
  assert.equal(JSON.parse(output.read().toString()).status,'blocked');
  reportAgentError(new DOMException('cancel','AbortError'),false,output);
  assert.match(output.read().toString(),/停止/u);
  await run(['resume']).catch(error=>reportAgentError(error,false,output));
  assert.match(output.read().toString(),/用法/u);
});

test('explicit native mode delegates to the selected host and is never confused with an API subscription', async t => {
  const {setup,service,run,sent} = await fixture(t);
  await setup('codex-cli');
  assert.match(await run(['chat'],['/exit']),/codex-cli/u);
  service.codexHost.executor = async request => {
    assert.equal(request.argv[request.argv.indexOf('--sandbox')+1],'read-only');
    return {exitCode:0,signal:null,timedOut:false,outputLimited:false,stderr:'',stdout:[
      {type:'item.completed',item:{type:'agent_message',text:'native answer'}},{type:'turn.completed'}].map(row=>JSON.stringify(row)).join('\n')};
  };
  const answer=JSON.parse(await run(['exec','--json','check']));
  assert.equal(answer.text,'native answer');assert.equal(answer.model,'codex-cli');
  const id=answer.sessionId;
  const advance=(state: JsonObject)=>service.store.save('work_session',id,{...service.store.get('work_session',id), ...state});
  await assert.rejects(run(['resume',id,'--edit','query'],[()=>{advance({next_action:'manual_review'});return 'yes';}]),/其他窗口/u);
  service.codexHost.executor=async()=>{
    advance({status:'paused'});
    return {exitCode:1,signal:null,timedOut:false,outputLimited:false,stderr:'',stdout:''};
  };
  await assert.rejects(run(['resume',id,'next']),error=>{
    const output=new PassThrough();reportAgentError(error,true,output);
    const packet=JSON.parse(output.read().toString());
    assert.match(packet.text,/不能覆盖/u);
    assert.equal(packet.dispatched,undefined);
    return true;
  });
  assert.equal(service.store.get('work_session',id).status,'paused');
  await assert.rejects(run(['exec','--edit','edit'],['no']),/取消/u);
  assert.equal(sent.length,0);
});

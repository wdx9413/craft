import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { initializeConfig, loadConfig } from '../core/config.ts';
import { CraftStore } from '../core/infrastructure/store.ts';
import { craftPaths } from '../core/infrastructure/paths.ts';
import { agentCommand } from '../core/interfaces/cli-agent.ts';
import { DEFAULT_RUNTIME_MEMBERS, openCapabilityService } from '../core/interfaces/mcp/runtime.ts';

const protocol = 'craft.exec.v1';
const entry = join(import.meta.dirname, '../core/cli.ts');
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'craft-console-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, 'state');
  const cwd = join(dir, 'project');
  const other = join(dir, 'other');
  mkdirSync(cwd); mkdirSync(other);
  const configure = (baseUrl = 'https://fixture.invalid/v1') => initializeConfig({ mode: 'agent', runtimeKind: 'direct-api',
    provider: { name: 'test', protocol: 'openai-compatible', model: 'sample', baseUrl, apiKeyEnv: 'CRAFT_TEST_MODEL_KEY' } }, craftPaths(data));
  function run(args: string[], input = '', root = cwd, key = 'local-fixture', answers?: string[], legacy = false) {
    // Drive the real readline prompts, including a fresh choice when no default has been set.
    const terminal = answers ? `
      import { PassThrough } from 'node:stream';
      import { syncBuiltinESMExports } from 'node:module';
      const input = Object.assign(new PassThrough(), { isTTY:true });
      Object.defineProperty(process,'stdin',{value:input});
      process.stdout.isTTY = true;
      const answers = ${JSON.stringify(answers)};
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (text,...rest) => {
        if (text === '> ' || String(text).endsWith('› ')) {
          if (!answers.length) throw Error('Unexpected terminal prompt');
          setImmediate(() => input.write(answers.shift()+'\\n'));
        }
        return write(text,...rest);
      };
      syncBuiltinESMExports();` : '';
    const preload = terminal + `globalThis.fetch = async (url, init) => {
      const {messages} = JSON.parse(init.body);
      const last = messages.at(-1);
      if (last.content === 'break') return new Response('private failure body', {status:403});
      const choice = last.content.match(/选择方案([甲乙])/u)?.[1];
      if (choice || last.content.endsWith('继续')) {
        const content = last.content.endsWith('继续') ? choice ?? '缺少选择' : '收到';
        return Response.json({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]});
      }
      const message = last.content === 'inspect'
        ? {role:'assistant',content:null,tool_calls:[{type:'function',id:'read1',function:{name:'workspace_read',arguments:JSON.stringify({relative_path:'sample.txt'})}}]}
        : {role:'assistant',content:JSON.stringify(messages).includes('tangerine') ? 'continuity' : (last.role === 'tool' ? JSON.parse(last.content).error || 'tool failed' : 'first reply')};
      return Response.json({model:'sample',choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}],usage:{prompt_tokens:8,completion_tokens:2}});
    };`;
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), entry, ...args], {
      input, cwd: root, encoding:'utf8', timeout:30000, env: { ...process.env, CRAFT_CONTINUOUS_LEARNING:'0', CRAFT_DATA_DIR:data,
        CRAFT_STORAGE_OWNER:legacy ? undefined : 'runtime', CRAFT_TEST_MODEL_KEY:key, CRAFT_WORKBENCH_TASK_ID:undefined },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    return result;
  }
  return { data, cwd, other, run, configure };
}

test('first launch uses an explicit temporary choice when models are registered, not another key prompt', async t => {
  const f = fixture(t), paths = craftPaths(f.data);
  const terminal = (...answers: string[]) => f.run([], '', f.cwd, 'local-fixture', answers);
  const doctor = () => JSON.parse(f.run(['doctor']).stdout);
  assert.equal(doctor().next, 'craft init');
  mkdirSync(paths.configDir,{ recursive:true });
  writeFileSync(paths.settingsFile, JSON.stringify({models:[{id:'known',name:'known',model:'example',protocol:'openai-compatible',baseUrl:'https://fixture.invalid/v1',apiKeyEnv:'CRAFT_TEST_MODEL_KEY'}]}));
  assert.equal(doctor().next, 'craft model list');
  assert.equal(terminal('1something').status,1);
  const chosen = terminal('1','hello','/exit');
  assert.equal(chosen.status,0,chosen.stderr);
  assert.match(chosen.stdout,/known.*example.*fixture\.invalid/u);
  assert.match(chosen.stdout,/first reply/u);
  assert.doesNotMatch(chosen.stdout,/密钥|local-fixture/u);
  assert.equal(await loadConfig(paths),null);
  await initializeConfig({mode:'agent'},paths);
  assert.equal(doctor().next, 'craft model list');
  assert.match(terminal('1','/exit').stdout,/example.*fixture\.invalid/u);
  assert.equal((await loadConfig(paths))?.runtime.kind,'unconfigured');
  assert.equal(f.run(['model','use','known']).status,0);
  assert.match(terminal('/exit').stdout,/example.*fixture\.invalid/u);
  assert.equal(doctor().status,'ready');
  const explicit = JSON.parse(f.run(['exec','--probe','--model','known']).stdout);
  assert.equal(explicit.ready,true);
  assert.equal(f.run(['exec','--probe','--edit']).status,1);
  assert.equal(f.run(['exec','--probe','--wrong','known']).status,1);
  assert.equal(f.run(['exec','--json','--probe','extra']).status,1);
});

test('terminal setup, native routing and owner errors preserve the selected mode', async t => {
  const f = fixture(t), paths = craftPaths(f.data);
  const setup = (answers: string[], args: string[] = ['init']) => f.run(args, '', f.cwd, 'local-fixture', answers);
  assert.match(f.run(['init']).stderr,/非交互/u);
  assert.match(setup(['4'],[]).stdout,/需要模型/u);
  assert.equal(JSON.parse(f.run(['doctor']).stdout).next,'craft init');
  assert.match(setup(['5']).stdout,/MCP/u);
  assert.match(setup([],[]).stdout,/MCP/u);
  assert.match(setup(['1','','test','https://fixture.invalid/v1','sample','CRAFT_TEST_MODEL_KEY']).stdout,/开始对话/u);
  assert.equal((await loadConfig(paths))?.runtime.provider?.apiKeyEnv,'CRAFT_TEST_MODEL_KEY');
  assert.match(f.run(['run','--goal','hello'],'',f.cwd,'').stderr,/no credential/u);
  assert.equal(JSON.parse(f.run(['doctor'],'',f.cwd,'').stdout).next,'craft auth status');
  assert.equal(setup(['1','anthropic','local','https://example.invalid','demo','']).status,0);
  assert.equal((await loadConfig(paths))?.runtime.provider?.protocol,'anthropic');
  assert.match(setup(['2']).stdout,/开始对话/u);
  assert.equal(JSON.parse(f.run(['doctor']).stdout).status,'host_login_unverified');
  assert.match(f.run(['run','--resume','invalid']).stderr,/原生/u);
  assert.match(f.run(['run','--goal']).stderr,/原生/u);
  // No native process may start: the legacy goal form must pass through the ordinary empty-input guard.
  assert.equal(JSON.parse(f.run(['run','--goal',' ']).stdout).status, 'blocked');
  assert.equal(f.run(['--product','notes','model','list']).status,1);
  assert.equal(JSON.parse(f.run(['--product','notes','exec','--json','goal']).stdout).status,'blocked');
  assert.equal(f.run(['--product']).status,1);
  assert.match(f.run(['-h']).stdout,/craft exec/u);
  const saved = JSON.parse(f.run(['init','--mode','supervisor']).stdout);
  assert.equal(saved.activeMode,'supervisor');
  assert.match(f.run([]).stdout,/已配置客户端：无/u);
  await initializeConfig({mode:'supervisor',supervisorHosts:['codex-cli']},paths);
  assert.match(f.run([]).stdout,/codex-cli/u);
});

test('session listing and unknown commands honor a pre-existing shared store', async t => {
  const f = fixture(t);
  const legacy = await new CraftStore(craftPaths(f.data)).open(); legacy.close();
  const run = (args: string[]) => f.run(args,'',f.cwd,'',undefined,true);
  assert.match(run(['sessions']).stdout,/没有会话/u);
  assert.match(run(['unknown']).stderr,/Unknown command/u);
  assert.equal(existsSync(join(f.data,'runtime','publication.db')),false);
});

test('a local probe is read-only, never calls a model, and distinguishes missing credentials', async t => {
  const f = fixture(t);
  const probe = (key?: string) => {
    const result = f.run(['exec','--probe'], '', f.cwd, key);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(probe().ready, false);
  assert.equal(existsSync(f.data), false);
  await f.configure();
  assert.equal(probe('').ready, false);
  const { target, ...ready } = probe();
  assert.match(target, /^sha256:[0-9a-f]{64}$/u);
  assert.deepEqual(ready, { protocol, ready:true, model:'sample', reason:null });
  assert.equal(existsSync(join(f.data, 'runtime', 'publication.db')), false);
});

test('Workbench pipe and terminal share the same session, never a different workspace or destination', async t => {
  const f = fixture(t); await f.configure();
  const run = f.run(['exec','--json','--read-only','-'], 'remember tangerine');
  assert.equal(run.status, 0, run.stderr);
  const first = JSON.parse(run.stdout);
  assert.equal(first.status, 'needs_review'); assert.equal(first.protocol, protocol);
  assert.equal(first.model, 'sample'); assert.equal(first.text, 'continuity');
  assert.match(first.sessionId,/^[\w-]{1,128}$/);
  assert.doesNotMatch(run.stdout, /local-fixture|remember tangerine/);
  const args = ['resume',first.sessionId,'--json','what was the first fruit?'];
  const next = f.run(args);
  assert.equal(next.status,0,next.stderr);
  assert.equal(JSON.parse(next.stdout).sessionId,first.sessionId);
  assert.equal(JSON.parse(next.stdout).text,'continuity');
  assert.match(f.run(['sessions']).stdout,new RegExp(first.sessionId));
  assert.doesNotMatch(f.run(['sessions'],'',f.other).stdout,new RegExp(first.sessionId));
  for (const result of [f.run(args,'',f.other), f.run(['resume','missing','--json','why?'])]) {
    assert.notEqual(result.status,0);assert.equal(JSON.parse(result.stdout).status,'blocked');
  }
  await f.configure('https://elsewhere.invalid/v1');
  assert.equal(JSON.parse(f.run(args).stdout).status,'blocked');
});

for (const choice of ['甲', '乙']) {
  test(`direct resume remembers choice ${choice} across restarts after a bare acknowledgement`, async t => {
    const f = fixture(t); await f.configure();
    const goal = '按我接下来的决定整理清单';
    const first = JSON.parse(f.run(['exec','--json','-'], goal).stdout);
    assert.equal(first.status, 'needs_review');
    const second = f.run(['resume',first.sessionId,'--json','-'], `选择方案${choice}`);
    assert.equal(JSON.parse(second.stdout).text, '收到');
    const runtime = await openCapabilityService('runtime', { CRAFT_DATA_DIR: f.data });
    try {
      const session = runtime.store.get('work_session', first.sessionId);
      const saved = runtime.store.get('runtime_cli_turn', first.sessionId);
      assert.equal(saved.dispatch_id, session.dispatch_id);
      assert.equal(saved.user_excerpt, `选择方案${choice}`);
      assert.doesNotMatch(JSON.stringify([session, saved]), /整理清单|local-fixture/u);
    } finally { runtime.close(); }
    const diagnostic = f.run(['doctor']);
    assert.equal(diagnostic.status, 0, diagnostic.stderr);
    assert.doesNotMatch(diagnostic.stdout + diagnostic.stderr, /选择方案|整理清单|local-fixture/u);
    const third = f.run(['exec','--read-only','--json','--resume',first.sessionId,'-'], '继续');
    assert.equal(third.status, 0, third.stderr);
    assert.equal(JSON.parse(third.stdout).sessionId, first.sessionId);
    assert.equal(JSON.parse(third.stdout).text, choice);
    assert.doesNotMatch(second.stdout + second.stderr + third.stdout + third.stderr, /选择方案|整理清单|local-fixture/u);
  });
}

async function directDialog(t: TestContext) {
  const f = fixture(t); await f.configure();
  const before = process.env, cwd = process.cwd(), code = process.exitCode;
  const env = { CRAFT_DATA_DIR: f.data, CRAFT_TEST_MODEL_KEY: 'local-fixture', CRAFT_CONTINUOUS_LEARNING: '0', CRAFT_CONTEXT_MEMBERS: DEFAULT_RUNTIME_MEMBERS };
  const runtime = await openCapabilityService('runtime', env);
  process.env = env;
  process.chdir(f.cwd);
  const { service, store } = runtime;
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { messages } = JSON.parse(String(init.body));
    assert.deepEqual(messages.map((item: {role: string}) => item.role), ['user']);
    sent.push(messages[0].content);
    return Response.json({ choices: [{ message: { role: 'assistant', content: '收到' }, finish_reason: 'stop' }] });
  });
  async function run(text: string, id?: string, confirm?: () => void) {
    const input = Object.assign(new PassThrough(), { isTTY: !!confirm });
    const output = Object.assign(new PassThrough(), { isTTY: !!confirm });
    const args = id ? ['resume', id] : ['exec'];
    let result = '';
    output.on('data', chunk => {
      result += chunk;
      if (confirm && chunk.toString().endsWith('› ')) { confirm(); setImmediate(() => input.write('yes\n')); }
    });
    if (!confirm) input.end(text);
    try {
      await agentCommand(service, [...args, ...(confirm ? ['--edit', text] : ['--json', '-'])], { input, output });
      return result;
    } finally { input.destroy(); output.destroy(); }
  }
  return { service, store, sent, run, close() {
    process.chdir(cwd); process.env = before; process.exitCode = code;
    runtime.close();
  } };
}

test('a correction to an unassigned key name survives redaction and a bare acknowledgement', async t => {
  const { store, sent, run, close } = await directDialog(t);
  try {
    const goal = '查找 YAML 键 credential:', correction = '查找 YAML 键 credentials:';
    const { sessionId: id } = JSON.parse(await run(goal));
    await run(correction, id);
    assert.equal(store.get('runtime_cli_turn', id).user_excerpt, correction);
    await run('继续', id);
    assert.ok(sent[2].includes(goal));
    assert.ok(sent[2].includes(correction));
  } finally { close(); }
});

test('direct CLI bounds and re-scrubs only the last supplement without exposing it in session or trace views', async t => {
  const { service, store, sent, run, close } = await directDialog(t);
  try {
    const goal = '整理本次清单';
    const { sessionId: id } = JSON.parse(await run(goal));
    assert.equal(store.find('runtime_cli_turn', id), null);
    const secret = ['synthetic', 'fixture', 'only'].join('-');
    const note = `选定蓝色 token=${secret} credential=${secret} Authorization: Basic ${secret} sk-${secret} ${'文'.repeat(4200)}末尾标记`;
    await run(note, id);
    assert.equal(sent[1].split(goal).length, 2);
    const saved = store.get('runtime_cli_turn', id);
    assert.match(String(saved.user_excerpt), /^选定蓝色.*redacted/iu);
    assert.equal(String(saved.user_excerpt).length, 4000);
    assert.doesNotMatch(JSON.stringify(saved), /末尾标记|整理本次清单|本轮要求/u);
    assert.equal(JSON.stringify([sent, saved, store.list('internal_session', 10)]).includes(secret), false);
    const session = store.get('work_session', id);
    const published = [service.workSessionGet({ session_id: id }), service.workbenchExperienceGet({ session_id: id }),
      store.list('trace', 10), store.list('trace_event', 50), store.list('internal_dispatch', 10), store.list('internal_receipt', 10)];
    assert.doesNotMatch(JSON.stringify(published), /选定蓝色|local-fixture/u);
    const phone = '138' + '0'.repeat(8);
    store.save('runtime_cli_turn', id, { ...saved, user_excerpt: `改用橙色 password=${secret} ${phone} ${'补'.repeat(4200)}过长部分`,
      authorization_request_id: 'stale-approval', tools: ['stale-tool'] });
    const result = await run('继续', id);
    assert.doesNotMatch(result, /选定蓝色|改用橙色|local-fixture/u);
    assert.match(sent[2], /改用橙色.*redacted.*收到/iu);
    assert.doesNotMatch(sent[2], /选定蓝色|过长部分|stale-approval|stale-tool/u);
    const replay = JSON.stringify([sent[2], store.list('internal_session', 10)]);
    assert.equal(replay.includes(secret) || replay.includes(phone), false);
    assert.equal(sent[2].split(goal).length, 2);
    assert.equal(store.get('runtime_cli_turn', id).user_excerpt, '继续');
    await run('再看一次', id);
    assert.match(sent[3], /继续/u);
    assert.doesNotMatch(sent[3], /选定蓝色|改用橙色/u);
    assert.equal(store.get('work_session', id).task_id, session.task_id);
  } finally { close(); }
});

test('direct resume ignores stale or malformed excerpts and checks task and model before dispatch', async t => {
  const { store, sent, run, close } = await directDialog(t);
  try {
    const goal = '确认清单';
    const { sessionId: id } = JSON.parse(await run(goal));
    await run('选定蓝色', id, () => {});
    const old = store.get('runtime_cli_turn', id);
    const edit = store.get('internal_dispatch', String(old.dispatch_id));
    assert.equal(edit.sandbox, 'workspace-write');
    assert.equal(typeof edit.authorization_consumption_id, 'string');
    await run('改用绿色', id);
    const current = () => store.get('work_session', id);
    const readOnly = store.get('internal_dispatch', String(current().dispatch_id));
    assert.equal(readOnly.sandbox, 'read-only');
    assert.equal(readOnly.authorization_consumption_id, undefined);
    await run(goal, id);
    assert.equal(store.get('runtime_cli_turn', id).user_excerpt, null);
    for (const row of [old, { task_id: 'other', user_excerpt: '过期' }, { user_excerpt: { text: '过期' } }, {}, { user_excerpt: goal }]) {
      store.save('runtime_cli_turn', id, { task_id: current().task_id, dispatch_id: current().dispatch_id, ...row });
      await run('继续', id);
      assert.doesNotMatch(sent.at(-1)!, /选定蓝色|改用绿色|过期|"user"/u);
      assert.equal(sent.at(-1)!.split(goal).length, 2);
    }
    const session = current();
    const count = sent.length;
    const receipt = store.get('internal_receipt', String(session.cli_receipt_id));
    store.save('internal_receipt', String(receipt.id), { ...receipt, model: 'other' });
    await assert.rejects(run('继续', id), /已变化/u);
    store.save('internal_receipt', String(receipt.id), receipt);
    for (const changed of [{ model: 'other' }, { goal_digest: 'changed' }]) {
      store.save('work_session', id, { ...session, ...changed });
      await assert.rejects(run('继续', id), /已变化/u);
    }
    store.save('work_session', id, session);
    const task = store.get('task', String(session.task_id));
    await assert.rejects(run('继续', id, () => store.save('task', String(task.id), { ...task, goal: '另一个目标' })), /已变化/u);
    await assert.rejects(run('继续', id), /已变化/u);
    assert.equal(sent.length, count);
  } finally { close(); }
});

test('explicit option terminator protects literal tasks and init refuses an implicit credential on a second endpoint', async t => {
  const f = fixture(t);
  const add = f.run(['provider','add','first','--model','sample','--base-url','https://fixture.invalid/v1','--api-key-env','CRAFT_API_KEY']);
  assert.equal(add.status,0,add.stderr);
  const conflict = f.run(['init','--mode','agent','--runtime','direct-api','--provider-protocol','openai-compatible','--provider-name','second','--model','sample','--base-url','https://different.invalid/v1']);
  assert.equal(conflict.status,1); assert.match(conflict.stderr,/端点/u);
  await f.configure();
  for (const literal of ['--product','--help']) {
    const reply=f.run(['exec','--json','--',literal]);
    assert.equal(reply.status,0,reply.stderr); assert.equal(JSON.parse(reply.stdout).text,'first reply');
  }
});

test('workspace tool returns actual file content and a service failure cannot count as a result', async t => {
  const f=fixture(t); await f.configure(); writeFileSync(join(f.cwd,'sample.txt'),'tangerine');
  const result = f.run(['exec','--json','inspect']);
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).text,'continuity');
  assert.deepEqual(JSON.parse(result.stdout).usage, {input:16,output:4});
  const failure = f.run(['exec','--json','break']);
  assert.notEqual(failure.status,0); assert.equal(JSON.parse(failure.stdout).status,'failed');
  assert.doesNotMatch(failure.stdout+failure.stderr,/private failure body|local-fixture/);
});

test('no edit escalation on pipes; enforce the probed model and independently check the response', async t => {
  const f=fixture(t); await f.configure();
  const { target } = JSON.parse(f.run(['exec','--probe']).stdout);
  for (const args of [['--edit'],['--expect-model','other'],['--expect-target','stale'],['--expect',''],['--resume','../bad']]) {
    const result = f.run(['exec','--json',...args,'-'],'private input');
    const rejection=JSON.parse(result.stdout);
    assert.equal(rejection.status,'blocked');assert.equal(result.status,1);
    assert.equal(rejection.dispatched,['--expect-model','--expect-target'].includes(args[0])?false:undefined);
    assert.doesNotMatch(result.stderr+result.stdout,/private input/);
  }
  for (const [expect,verdict] of [['first', 'passed'],['missing','failed']]) {
    const result=f.run(['exec','--json','--expect-target',target,'--expect-model','sample','--expect',expect,'-'],'look');
    const answer=JSON.parse(result.stdout);
    assert.equal(answer.check.verdict,verdict);
    assert.equal(result.status,verdict==='passed'?0:1);
    assert.equal(answer.status,verdict==='passed'?'needs_review':'failed');
  }
});

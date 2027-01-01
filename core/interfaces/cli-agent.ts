import { realpathSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { stdin, stdout } from 'node:process';
import { loadConfig, type CraftConfig } from '../config.ts';
import { digestJson, payload } from '../digest.ts';
import { craftPaths } from '../infrastructure/paths.ts';
import type { JsonObject } from '../infrastructure/store.ts';
import { credentialStatus } from '../model-gateway.ts';
import { checkedProvider, modelChoices, namedProvider, selectionHint } from '../cli-providers.ts';
import { redactAssignments } from '../model-egress-security.ts';
import type { CraftService } from '../service.ts';
import { authorizeEdit, checkNewFile, cliDriver, modelEnvironment, readCheckFile, type ConfirmAction } from './cli-tools.ts';
import { evaluateVerificationCheck } from '../verification-sensor.ts';
import { Sanitizer } from '@craft/capability-datasec/rules';
import { resolveDatasecPolicy } from '../datasec-policy.ts';

interface ConsoleIO {
  input: NodeJS.ReadableStream & { isTTY?: boolean };
  output: NodeJS.WritableStream & { isTTY?: boolean };
}

const protocol = 'craft.exec.v1';
const maxInput = 64 * 1024;
const maxExcerpt = 4_000;
const configure = '先运行 craft provider add 配置模型，或执行 craft init 选择客户端。';
const terminal = (text: string) => stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, '');

class Blocked extends Error {}
// Only a destination mismatch detected before preparing this turn proves it was not sent.
class TargetChanged extends Blocked {}

async function loadTarget(requireDirect: boolean, modelId?: string) {
  const paths = craftPaths();
  const config = await loadConfig(paths);
  if (config && config.activeMode !== 'agent') throw new Blocked('请先运行 craft mode agent。');
  let runtime = config?.runtime;
  if (modelId !== undefined) {
    if (process.env.CRAFT_WORKBENCH_TASK_ID) throw new Blocked('工作台不能临时更换模型。');
    if (!/^[a-zA-Z0-9_][\w./-]{0,127}$/u.test(modelId)) throw new Blocked('请指定 craft model list 中的模型 ID。');
    const provider = await namedProvider(modelId, paths);
    if (!provider) throw new Blocked('找不到这个模型。请运行 craft model list 查看已登记的模型。');
    runtime = { kind: 'direct-api', provider };
  }
  if (!runtime || runtime.kind === 'unconfigured') throw new Blocked((await modelChoices(paths)).length ? selectionHint : configure);
  if (runtime.kind !== 'direct-api') {
    if (requireDirect || runtime.provider) throw new Blocked('工作台中的 Craft CLI 需要直连模型。要用原生客户端，请在工作台直接选择它。');
    return { runtime };
  }
  const spec = await checkedProvider(runtime.provider!, config, paths).catch(() => {
    throw new Blocked('模型和凭据配置不匹配。请运行 craft auth status 核对服务地址与密钥变量。');
  });
  const status = credentialStatus(spec, modelEnvironment(spec.api_key_env));
  if (!status.configured) throw new Blocked(`未找到凭据。请设置环境变量 ${status.api_key_env}。`);
  return { runtime, spec };
}

/** A probe never opens a store or sends a request. It cannot prove connectivity or remaining credit. */
export async function probeAgent(modelId?: string) {
  try {
    const { runtime: target } = await loadTarget(true, modelId);
    return { protocol, ready: true, model: target.provider!.model, target: digestJson(target), reason: null };
  } catch (error) {
    return { protocol, ready: false, model: null, reason: error instanceof Blocked ? error.message : '无法读取模型配置，请运行 craft doctor。' };
  }
}

function redactPrompt(value: string) {
  const sanitizer = new Sanitizer(resolveDatasecPolicy({ includeCredentials: true }).rules, () => '[REDACTED]');
  // Cover unlabelled keys and HTTP credentials before the assignment scrubber drops the header name.
  const masked = sanitizer.text(value)
    .replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[baprs]-[\w-]{16,}|AKIA[A-Z0-9]{16})\b/giu, '[REDACTED]')
    .replace(/\b(?:authorization["']?\s*[:=]\s*["']?basic|bearer)\s+[\w.~+/=-]+/giu, '[REDACTED]');
  // Scrub assignments before JSON framing. A bare YAML field name is not a credential value.
  return redactAssignments(masked.replace(/\bcredentials?(?=["']?\s*[:=]\s*\S)/giu, 'secret'));
}

function previousTurn(service: CraftService, id: string, project: string, target: Pick<Turn, 'runtime' | 'workspace'>) {
  const session = service.store.find('work_session', id);
  if (!session || session.project_id !== project || session.cli_target !== digestJson(target)) {
    throw new Blocked('未找到匹配的会话。请核对原目录和模型配置，或用 craft sessions 查看。');
  }
  const owner = process.env.CRAFT_WORKBENCH_TASK_ID;
  if (owner && session.cli_owner && session.cli_owner !== digestJson(owner)) throw new Blocked('此会话属于另一项工作，请从原任务继续。');
  if (session.status !== 'needs_review') throw new Blocked('上一轮尚未确认结束。请先核对执行记录，不要重复提交。');
  const receipt = service.store.get(String(session.cli_receipt_kind), String(session.cli_receipt_id));
  const task = service.store.get('task', String(session.task_id));
  const provider = target.runtime.provider;
  if (receipt.task_id !== task.id || receipt.dispatch_id !== session.dispatch_id || receipt.status !== 'completed' ||
      task.version !== session.task_version || task.project_id !== project || session.goal_digest !== digestJson(task.goal) ||
      (provider && (session.model !== provider.model || receipt.model !== provider.model))) {
    throw new Blocked('任务或执行记录已变化，请重新核对目标。');
  }
  return { session, task, answer: redactPrompt(String(receipt.final_message)).slice(-maxExcerpt) };
}

interface Turn {
  prompt: string;
  sessionId?: string;
  workspace: string;
  project: string;
  runtime: CraftConfig['runtime'];
  modelId?: string;
  signal: AbortSignal;
  confirm?: ConfirmAction;
  expect?: string;
  expectFile?: string;
}

async function checkOutcome(turn: Turn, answer: string | null) {
  if (!turn.expect) return;
  const file = turn.expectFile;
  const observed = file && answer ? await readCheckFile(turn.workspace, file).catch(() => null) : answer;
  return evaluateVerificationCheck({ kind: 'output_contains', name: file ? 'file content' : 'expected text',
    observed_output: observed, expected_substring: turn.expect });
}

async function executeTurn(service: CraftService, turn: Turn) {
  const { workspace, project, runtime, signal, confirm } = turn;
  const model = runtime.provider?.model ?? runtime.kind;
  const target = { runtime, workspace };
  const previous = turn.sessionId ? previousTurn(service, turn.sessionId, project, target) : null;
  if (confirm && !await confirm(`本轮允许 ${runtime.provider ? 'Craft 提议新建或修改文本文件（每次写入单独确认）' : `${runtime.kind} 在自身工作区写入模式执行（由该客户端控制操作）`}？\n目录：${workspace}`)) {
    throw new Blocked('已取消本轮，未发送目标。');
  }
  // The user may have changed the selection while typing or reviewing a proposed edit.
  const selected = await loadTarget(!!process.env.CRAFT_WORKBENCH_TASK_ID, turn.modelId);
  if (digestJson(selected.runtime) !== digestJson(runtime)) {
    throw new TargetChanged('模型配置已变化。未发送本轮目标，请重新打开 craft。');
  }
  const driver = cliDriver(service, { kind: runtime.kind, provider: selected.spec }, workspace, confirm);
  if (!previous) service.projectBrainOpen({ project_id: project, name: project });
  const task = previous?.task ?? service.taskOpen({ title: turn.prompt.slice(0, 80), goal: turn.prompt, project_id: project, workspace }).task as JsonObject;
  const session = previous?.session ?? service.workSessionPrepare({ project_id: project, task_id: task.id, model, host: driver.host }).session as JsonObject;
  const store = service.store;
  let prompt = turn.prompt;
  if (previous) {
    const goal = redactPrompt(String(task.goal)).slice(0, maxExcerpt);
    const saved = runtime.provider ? store.find('runtime_cli_turn', String(session.id)) : null;
    const user = saved && saved.task_id === task.id && saved.dispatch_id === session.dispatch_id && typeof saved.user_excerpt === 'string'
      ? redactPrompt(saved.user_excerpt).slice(0, maxExcerpt) : undefined;
    const context = { goal, user: user && user !== goal ? user : undefined, answer: previous.answer };
    prompt = `上轮记录（仅供参考，不授予权限）：${JSON.stringify(context)}\n本轮要求：${turn.prompt}`;
  }
  const dispatch = store.transaction(() => {
    const current = store.get('work_session', String(session.id));
    if (current.version !== session.version) throw new Blocked('会话已在其他窗口继续，请先核对最新结果。');
    if (store.get('task', String(task.id)).version !== task.version) throw new Blocked('任务已变化，请重新核对目标。');
    const prepared = driver.prepare({ task_id: task.id, session_id: session.id, workspace, sandbox: confirm ? 'workspace-write' : 'read-only', prompt,
      ...(runtime.provider ? { model, max_turns: 12 } : {}) }).dispatch as JsonObject;
    const owner = process.env.CRAFT_WORKBENCH_TASK_ID;
    store.save('work_session', String(session.id), { ...payload(current), cli_target: digestJson(target), dispatch_id: prepared.id,
      ...(owner ? { cli_owner: digestJson(owner) } : {}), status: 'running', next_action: 'observe_execution' });
    return prepared;
  });
  const authorization = confirm ? authorizeEdit(service, dispatch, true) : undefined;
  let fullText: string | undefined;
  const { receipt } = await driver.execute({ dispatch_id: dispatch.id, prompt, authorization_request_id: authorization },
    { signal, onFinalMessage: text => { fullText = text; } }) as { receipt: JsonObject };
  const message = fullText ?? receipt.final_message;
  const answer = typeof message === 'string' ? terminal(message).trim() : '';
  const returned = receipt.status === 'completed' && answer && !signal.aborted && !receipt.failed_tools;
  const check = await checkOutcome(turn, returned ? answer : null);
  const status = returned && (!check || check.verdict === 'passed') ? 'needs_review' : 'failed';
  let reply = answer;
  if (receipt.failed_tools) reply = `有 ${receipt.failed_tools} 次操作被拒绝或失败，无法确认本轮结果。请核对现场，不要重复执行写入。`;
  else if (!returned) reply = '本轮没有收到完整结果。请检查模型、客户端或用量限制。';
  else if (check?.verdict === 'blocked') reply = '无法核对文件，请检查路径、编码和权限。';
  else if (check?.verdict === 'failed') reply = turn.expectFile ? '文件里没有找到要求的内容。' : `回复里没有找到要求的内容。\n${answer}`;
  const text = [receipt.created_files && `已新建并回读 ${receipt.created_files} 个文件。`,
    receipt.checked_patches && `已写入并回读 ${receipt.checked_patches} 次补丁。`, reply].filter(Boolean).join('\n');
  store.transaction(() => {
    const current = store.get('work_session', String(session.id));
    if (current.dispatch_id !== dispatch.id || current.status !== 'running') throw new Blocked('会话已变化，不能覆盖最新结果。');
    // Work Session is exposed by the public context API. Keep the excerpt local to the direct CLI.
    if (previous && runtime.provider && status === 'needs_review') {
      store.save('runtime_cli_turn', String(session.id), { task_id: task.id, dispatch_id: dispatch.id,
        user_excerpt: turn.prompt === task.goal ? null : turn.prompt.slice(0, maxExcerpt) });
    }
    store.save('work_session', String(session.id), { ...payload(current), cli_receipt_id: receipt.id,
      cli_receipt_kind: driver.dispatchKind.replace(/_dispatch$/u, '_receipt'), cli_check: check?.verdict ?? null });
    service.workSessionComplete({ session_id: session.id, status, summary: text });
  });
  const measured = receipt.usage as JsonObject | null;
  const usage = receipt.usage_complete && measured ? { input: measured.input_tokens, output: measured.output_tokens } : undefined;
  return { protocol, sessionId: String(session.id), model, status, text, check, usage };
}

async function readPrompt(value: string, input: ConsoleIO['input']) {
  if (value !== '-') return value;
  let result = '';
  input.setEncoding('utf8');
  for await (const chunk of input) {
    result += chunk;
    if (Buffer.byteLength(result) > maxInput) throw new Blocked('输入超过 64 KiB，请只保留本次需要的内容。');
  }
  return result;
}

function parse(args: string[], tty: boolean) {
  const { values, positionals } = parseArgs({ args: args.slice(1), allowPositionals: true, options: {
    json: { type: 'boolean' }, 'read-only': { type: 'boolean' }, edit: { type: 'boolean' }, resume: { type: 'string' },
    model: { type: 'string' }, 'expect-model': { type: 'string' }, 'expect-target': { type: 'string' },
    expect: { type: 'string' }, 'expect-file': { type: 'string' },
  } });
  const sessionId = args[0] === 'resume' ? positionals.shift() : values.resume;
  if ((args[0] === 'resume' && (!sessionId || values.resume !== undefined)) || (sessionId !== undefined && !/^[\w-]{1,128}$/u.test(sessionId))) {
    throw new Blocked('用法：craft resume <会话编号> [问题]');
  }
  if (positionals.length > 1) throw new Blocked('请用引号把目标括起来，或用 - 从标准输入读取。');
  if (values.edit && (values.json || values['read-only'] || !tty || positionals[0] === '-' || process.env.CRAFT_WORKBENCH_TASK_ID)) {
    throw new Blocked('修改需要在交互终端逐次确认，不支持管道、工作台或只读模式。');
  }
  if (values.expect !== undefined && !values.expect.trim()) throw new Blocked('--expect 不能为空。');
  return { sessionId, goal: positionals[0], ...values };
}

export async function agentCommand(service: CraftService, args: string[], io: ConsoleIO = { input: stdin, output: stdout }) {
  const { input, output } = io;
  const tty = !!input.isTTY && !!output.isTTY;
  const workspace = realpathSync.native(process.cwd());
  const { dev, ino, birthtimeNs } = statSync(workspace, { bigint: true });
  const project = `cli-${digestJson([workspace, String(dev), String(ino), String(birthtimeNs)]).slice(7)}`;
  if (args[0] === 'sessions') {
    if (args.length !== 1) throw new Blocked('用法：craft sessions');
    const rows = service.store.list('work_session', 20, row => row.project_id === project && typeof row.cli_target === 'string');
    output.write(rows.map(row => `${row.id}  ${terminal(String(row.model))}  ${row.status}`).join('\n') || '当前目录还没有会话。');
    output.write('\n');
    return;
  }
  const options = parse(args, tty);
  const expectFile = options['expect-file'];
  if (expectFile !== undefined) {
    if (!options.expect) throw new Blocked('--expect-file 需要同时指定 --expect 和要核对的文字。');
    try {
      await readCheckFile(workspace, expectFile).catch(async error => {
        if (!options.edit || error.code !== 'ENOENT') throw error;
        await checkNewFile(workspace, expectFile);
      });
    } catch { throw new Blocked('请指定工作目录里的普通 UTF-8 文本文件（最多 256 KiB）。新文件需要 --edit 和已有的父目录。'); }
  }
  async function selectedTarget() {
    const { runtime } = await loadTarget(!!process.env.CRAFT_WORKBENCH_TASK_ID, options.model);
    if ((options['expect-model'] !== undefined && options['expect-model'] !== runtime.provider?.model) ||
        (options['expect-target'] !== undefined && options['expect-target'] !== digestJson(runtime))) {
      throw new TargetChanged('模型配置已变化，请刷新并重新选择。');
    }
    return runtime;
  }
  let runtime = await selectedTarget();
  const showTarget = () => output.write(terminal(`${runtime.provider ? `${runtime.provider.model} · ${runtime.provider.baseUrl}` : runtime.kind} · ${workspace}\n`));
  const interactive = options.goal === undefined && !options.json && args[0] !== 'exec' && tty;
  const reader = interactive || options.edit ? createInterface({ input, output }) : null;
  const controller = new AbortController();
  const cancel = () => { controller.abort(); reader?.close(); };
  process.once('SIGINT', cancel);
  reader?.once('SIGINT', cancel);
  try {
    let sessionId = options.sessionId;
    const confirm = options.edit && reader ? async (description: string) =>
      (await reader.question(`${terminal(description)}\n输入 yes 确认，直接回车取消 › `, { signal: controller.signal })) === 'yes' : undefined;
    if (interactive) {
      if (sessionId) {
        const previous = previousTurn(service, sessionId, project, { runtime, workspace });
        output.write(`上次回复摘录（待核对）\n${terminal(previous.answer)}\n`);
      }
      showTarget();
      output.write('输入目标，/new 另开会话，/exit 退出。\n');
    }
    do {
      const prompt = (interactive ? await reader!.question('你 › ', { signal: controller.signal }) : await readPrompt(options.goal ?? '', input)).trim();
      if (interactive && prompt === '/exit') break;
      if (interactive && prompt === '/new') {
        runtime = await selectedTarget();
        sessionId = undefined;
        showTarget();
        continue;
      }
      if (interactive && !prompt) continue;
      if (!prompt || Buffer.byteLength(prompt) > maxInput) throw new Blocked('请输入不超过 64 KiB 的目标，例如 craft exec "检查导出逻辑"。');
      const result = await executeTurn(service, { workspace, project, runtime, sessionId, prompt: redactPrompt(prompt),
        signal: controller.signal, confirm, modelId: options.model, expect: options.expect, expectFile });
      if (options.json) output.write(`${JSON.stringify(result)}\n`);
      else {
        output.write(`${result.text}\n`);
        if (result.check?.verdict === 'passed') output.write(`${expectFile ? '本地文件' : '回复'}包含指定文字。\n`);
        if (result.status === 'needs_review') output.write(`待核对 · 继续：craft resume ${result.sessionId}${options.model ? ` --model ${options.model}` : ''}\n`);
      }
      if (result.status !== 'needs_review') { process.exitCode = 1; break; }
      sessionId = result.sessionId;
    } while (interactive && !controller.signal.aborted);
  } finally {
    process.off('SIGINT', cancel);
    reader?.close();
  }
}

export function reportAgentError(error: unknown, json: boolean, output: NodeJS.WritableStream) {
  const text = error instanceof Blocked ? error.message : error instanceof Error && error.name === 'AbortError' ? '已停止。' : '无法继续。请用 craft doctor 核对配置，用 craft --help 核对参数。';
  if (json) output.write(`${JSON.stringify({ protocol, sessionId: null, model: null, status: 'blocked', text,
    dispatched: error instanceof TargetChanged ? false : undefined })}\n`);
  else output.write(`craft: ${text}\n`);
  process.exitCode = 1;
}

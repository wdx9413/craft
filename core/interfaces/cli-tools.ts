import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { patchText, readPatchText } from '../runtime-completion.ts';
import { digestJson } from '../digest.ts';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { RuntimeKind } from '../config.ts';
import type { CraftService } from '../service.ts';
import type { JsonObject } from '../infrastructure/store.ts';
import type { HostDriver } from '../host-driver.ts';
import { DEFAULT_INTERNAL_TOOLS, InternalHostDriver } from '../internal-host-driver.ts';
import type { ModelProviderSpec } from '../model-gateway.ts';
import { readSecrets } from '../secrets-store.ts';
import { craftPaths } from '../infrastructure/paths.ts';

// Do not promote the local key store to process.env: /new may start a native client.
export function modelEnvironment(name: string): NodeJS.ProcessEnv {
  return { [name]: process.env[name] || readSecrets(craftPaths())[name] };
}

export type ConfirmAction = (description: string) => Promise<boolean>;
const readTools = ['workspace_read', 'workspace_list', 'memory_search'];
const patch = 'workspace_patch';
const create = 'workspace_create';
const privateName = /(?:^\.|[:\x00-\x1f\p{Cf}]|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|node_modules|vendor|id_rsa|id_ed25519|secrets?|credentials?|auth|tokens?)(?:\.|$)|\.(?:pem|p12|pfx|key)$)/iu;

function visible(path: string) {
  return path.isWellFormed() && !isAbsolute(path) && path.split(/[\\/]/u).every(part => part.length > 0 && part === part.trim() && !part.endsWith('.') && !privateName.test(part));
}

/** Only ordinary files below the actual launch directory. Reject links, alternate data streams and device files. */
export async function checkPath(root: string, path: string, directory: boolean) {
  if (directory && path === '.') return;
  if (!visible(path)) throw new Error('Use a relative, non-private workspace path.');
  const target = resolve(root, path);
  const canonical = await realpath(target);
  const rel = relative(root, canonical);
  const info = await lstat(target);
  if (!visible(rel) || canonical !== target || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1 || info.size > 256 * 1024)) {
    throw new Error('Expected an ordinary workspace entry (files up to 256 KiB, no links).');
  }
}

export async function readCheckFile(workspace: string, path: string) {
  await checkPath(workspace, path, false);
  return readPatchText(resolve(workspace, path));
}

export function authorizeEdit(service: CraftService, dispatch: JsonObject, approved: boolean) {
  const policy = service.autonomyPolicySave({ policy_id: `cli_${dispatch.id}`, task_id: dispatch.task_id,
    name: 'Terminal edit', rules: { sandbox_write: { level: 'human_approval' } } }).policy as JsonObject;
  const request = service.autonomyRequest({ task_id: dispatch.task_id, target: dispatch.workspace, action: 'sandbox_write',
    policy_id: policy.id, policy_version: policy.version, request_digest: dispatch.request_digest, requested_by: 'craft-cli' }).request as JsonObject;
  service.autonomyDecide({ request_id: request.id, actor: 'terminal-user', decision: approved ? 'approve' : 'deny', approval_ref: `terminal:${dispatch.id}` });
  return request.id;
}

export async function checkNewFile(workspace: string, path: string) {
  if (!visible(path)) throw new Error('Expected a non-private relative filename.');
  await checkPath(workspace, dirname(path), true);
  const existing = await lstat(resolve(workspace, path)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) throw new Error('File already exists. Read it before proposing a patch.');
}

/** Approval is bound to the exact proposal and its expected bytes, never a general write grant. */
async function applyEdit(service: CraftService, action: string, args: JsonObject, workspace: string, relative_path: string, confirm: ConfirmAction, signal?: AbortSignal) {
  const { task_id, expected_digest, edits, content } = args;
  const creating = action === create;
  const operation = creating ? 'workspace_write' : patch;
  const check = () => creating ? checkNewFile(workspace, relative_path) : checkPath(workspace, relative_path, false);
  await check();
  const preview = JSON.stringify(creating ? content : edits, null, 2);
  if (!preview || preview.length > 6000) throw new Error('Propose a smaller patch.');
  let expected: string;
  if (creating) {
    if (typeof content !== 'string' || !content.trim() || content.includes('\0') || !content.isWellFormed()) throw new Error('Expected non-empty UTF-8 text.');
    expected = content;
  } else {
    if (!Array.isArray(edits) || !edits.length) throw new Error('Propose a smaller patch.');
    const before = await readPatchText(resolve(workspace, relative_path));
    if (digestJson(before) !== expected_digest) throw new Error('File changed. Read it again first.');
    expected = patchText(before, edits);
    if (expected === before || Buffer.byteLength(expected) > 256 * 1024) throw new Error('Expected a changed text file up to 256 KiB.');
  }
  const request = { task_id, workspace, relative_path, result_digest: digestJson(expected),
    ...(creating ? {content:expected, create_only:true} : {expected_digest, edits}) };
  const digest = digestJson(request);
  const broker = service.internalApprovalBroker;
  const original = broker.policy;
  broker.setPolicy(async (name, effect, actual) => {
    if (name !== operation || effect !== 'local_write' || digestJson(actual) !== digest) return 'deny';
    const baseline = await original(name, effect, actual);
    if (baseline !== 'allow' && baseline !== 'ask') return 'deny';
    const yes = await confirm(`${creating ? '新建' : '修改'} ${JSON.stringify(relative_path)}，仅此一次\n${preview}`);
    if (!yes || signal?.aborted) return 'deny';
    await check();
    return 'allow';
  });
  try {
    const { result } = await service.invokeNativeTool(operation, request, { signal, bound: true });
    if (!result || (result as JsonObject).result_digest !== request.result_digest || await readCheckFile(workspace, relative_path) !== expected) {
      throw new Error('Patch verification failed. Inspect the file before continuing.');
    }
    return { checked: 'file_digest', digest: request.result_digest };
  } finally { broker.setPolicy(original); }
}

export function cliDriver(service: CraftService, { kind, provider }: { kind: RuntimeKind; provider?: ModelProviderSpec }, workspace: string, confirm?: ConfirmAction): HostDriver {
  if (!provider) {
    const driver = service.hostDriver(kind);
    if (!driver) throw new Error('No configured driver');
    return driver;
  }
  const allowed = new Set(confirm ? [...readTools, patch, create] : readTools);
  const tools = DEFAULT_INTERNAL_TOOLS.filter(tool => allowed.has(tool.function.name)).map(tool => {
    const { properties: fields, required: names } = tool.function.parameters!;
    const properties = { ...fields as JsonObject };
    delete properties.task_id;
    delete properties.workspace;
    const required = (names as string[]).filter(field => Object.hasOwn(properties, field));
    return { ...tool, function: { ...tool.function, parameters: { type: 'object', properties, required } } };
  });
  if (confirm) tools.push({type:'function',function:{name:create,
    description:'Create a new short UTF-8 file in an existing directory after confirmation. Never overwrites files.',
    parameters:{type:'object',properties:{relative_path:{type:'string'},content:{type:'string'}},required:['relative_path','content']}}});
  return new InternalHostDriver(service.store, {
    providers: [provider], env: modelEnvironment(provider.api_key_env), tools: provider.supports_tools ? tools : [],
    async invokeAction(action, input, signal) {
      signal?.throwIfAborted();
      if (!provider.supports_tools || !allowed.has(action)) throw new Error('This tool is not available in this session.');
      const task_id = input.task_id;
      if (action === 'memory_search') return service.invokeNativeTool(action, { task_id, query: input.query, max_items: 5, max_chars: 2000 }, { signal, bound:true });
      const list = action === 'workspace_list';
      const path = list && input.relative_path === undefined ? '.' : input.relative_path;
      if (typeof path !== 'string') throw new Error('Expected a relative workspace path.');
      if (confirm && (action === patch || action === create)) return applyEdit(service, action, input, workspace, path, confirm, signal);
      await checkPath(workspace, path, list);
      const { result } = await service.invokeNativeTool(action, { task_id, workspace, relative_path: path, operation_id: randomUUID(),
        ...(list ? { depth: 0, max_entries: 150 } : {}) }, { signal, bound:true });
      if (!result) return { error: 'No result was returned. Do not infer file contents.' };
      const data = result as JsonObject;
      return list ? { entries: (data.entries as JsonObject[]).filter(row => visible(String(row.path))), truncated: data.truncated }
        : { content: data.content, digest: data.result_digest };
    },
  });
}

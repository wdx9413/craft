import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function checkMarketplaceRelease(root: string, runtimeVersion: string) {
  const json = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8')) as Record<string, unknown>;
  const release = json('release.json');
  const { version, components } = release;
  const semver = (value: unknown): value is string => typeof value === 'string' && /^\d+\.\d+\.\d+$/u.test(value);
  if (!semver(version)) throw new Error('craft-marketplace/release.json must provide a semantic Marketplace version');
  if (!Array.isArray(components) || !components.length || components.some(name => typeof name !== 'string' || !/^craft(?:-[a-z0-9]+)*$/u.test(name))) {
    throw new Error('craft-marketplace/release.json components must be a list of component names');
  }
  if (release.delivery_mode === 'tri-host-cli-plugins') return checkCliMarketplace(root, version, components, release.cli_plugins);

  // Legacy catalogs pin individual component releases and the CLI distribution version.
  const pinned = release.component_releases as Record<string, {version?: unknown}> | undefined;
  for (const component of components) {
    const expected = pinned?.[component]?.version;
    if (!semver(expected)) throw new Error(`craft-marketplace/release.json component_releases.${component}.version must be a semantic component version`);
    const manifests = ['codex','claude'].map(host => `plugins/${component}/.${host}-plugin/plugin.json`).filter(path => existsSync(join(root, path)));
    if (!manifests.length) throw new Error(`craft-marketplace/release.json lists component ${component}, but no component manifest exists to verify`);
    for (const path of manifests) {
      const actual = json(path).version;
      if (actual !== expected) throw new Error(`craft-marketplace/${path} version ${String(actual)} differs from component release ${expected}`);
    }
  }
  const catalog = '.claude-plugin/marketplace.json';
  if (!existsSync(join(root, catalog))) throw new Error(`craft-marketplace/${catalog} is missing; a skipped catalog version check is not a clean audit`);
  const line = readFileSync(join(root,'README.md'), 'utf8').split(/\r?\n/u).find(row => row.startsWith('- Craft version'));
  if (!line?.includes(`\`${runtimeVersion}\``) || json(catalog).version !== runtimeVersion) {
    throw new Error(`craft-marketplace/${catalog} version must match the Craft distribution version ${runtimeVersion}`);
  }
}

// The tri-host channel belongs to the six capability plugins, not to the CLI's npm release.
export function checkCliMarketplace(root: string, version: string, components: string[], payloads: unknown) {
  const expected = ['craft-codebase', 'craft-context', 'craft-datasec', 'craft-slim', 'craft-super-code', 'craft-usage'];
  function checkNames(names: string[]) {
    if (JSON.stringify([...names].sort()) !== JSON.stringify(expected)) throw new Error('Expected all six CLI plugins exactly once');
  }
  checkNames(components);
  if (!payloads || typeof payloads !== 'object') throw new Error('Missing cli_plugins');
  checkNames(Object.keys(payloads));
  for (const file of ['.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json']) {
    const catalog = JSON.parse(readFileSync(join(root, file), 'utf8'));
    if (catalog.version !== version) throw new Error(`${file} differs from Marketplace ${version}`);
    checkNames(catalog.plugins.map((entry: {name: string}) => entry.name));
  }
  for (const name of expected) {
    const dir = join(root, 'plugins', name);
    if (!lstatSync(dir).isDirectory()) throw new Error(`Invalid plugin directory: ${name}`);
    const files: string[] = [];
    function collect(prefix: string) {
      for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
        const path = prefix + entry.name;
        if (entry.isDirectory()) collect(`${path}/`);
        else if (entry.isFile()) files.push(path);
        else throw new Error(`Invalid plugin file: ${path}`);
      }
    }
    collect('');
    files.sort();
    for (const host of ['codex', 'claude', 'antigravity']) {
      const manifest = JSON.parse(readFileSync(join(dir, `.${host}-plugin`, 'plugin.json'), 'utf8'));
      if (manifest.name !== name || manifest.version !== version) throw new Error(`${host} manifest differs for ${name}`);
    }
    const hash = createHash('sha256');
    for (const path of files) hash.update(path).update('\0').update(readFileSync(join(dir, path)));
    const pinned = (payloads as Record<string, {files:number; payload_digest:string}>)[name];
    if (pinned.files !== files.length || pinned.payload_digest !== hash.digest('hex')) throw new Error(`Plugin payload differs for ${name}`);
  }
}

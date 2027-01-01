import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkCliMarketplace, checkMarketplaceRelease } from '../scripts/ci/check-cli-marketplace.ts';

test('legacy releases still require every named component and the distribution catalog', t => {
  const root = mkdtempSync(join(tmpdir(), 'legacy-catalog-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = () => checkMarketplaceRelease(root,'1.2.3');
  const save = (data: unknown) => writeFileSync(join(root,'release.json'), JSON.stringify(data));
  const base = { version:'1.0.0', components:['craft-demo'] };
  for (const version of [undefined,'not-a-version']) { save({...base,version}); assert.throws(run,/semantic Marketplace/u); }
  for (const components of [null,[],[null],['../bad']]) { save({...base,components}); assert.throws(run,/component names/u); }
  save(base); assert.throws(run,/semantic component/u);
  save({...base, component_releases:{'craft-demo':{version:'1.1.0'}}});
  assert.throws(run,/no component manifest/u);
  const plugin = join(root,'plugins','craft-demo','.codex-plugin');
  mkdirSync(plugin,{recursive:true});
  const manifest = join(plugin,'plugin.json');
  writeFileSync(manifest,JSON.stringify({version:'0.1.2'}));assert.throws(run,/component release/u);
  writeFileSync(manifest,JSON.stringify({version:'1.1.0'}));assert.throws(run,/catalog version check/u);
  mkdirSync(join(root,'.claude-plugin'));
  const catalog=join(root,'.claude-plugin','marketplace.json');
  writeFileSync(catalog,JSON.stringify({version:'1.0.0'}));
  writeFileSync(join(root,'README.md'),'# Release');assert.throws(run,/distribution version/u);
  writeFileSync(join(root,'README.md'),'- Craft version `1.2.3`');assert.throws(run,/distribution version/u);
  writeFileSync(catalog,JSON.stringify({version:'1.2.3'}));run();
});

test('marketplace release pins both catalogs, all host manifests and the actual payload', t => {
  const root = mkdtempSync(join(tmpdir(), 'cli-catalog-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const names = ['craft-context','craft-super-code','craft-datasec','craft-slim','craft-codebase','craft-usage'];
  const version = '1.0.1';
  const payloads: Record<string,{files:number;payload_digest:string}> = {};
  const catalog = JSON.stringify({ version, plugins: names.map(name => ({ name })) });
  for (const folder of ['.claude-plugin','.agents/plugins']) {
    mkdirSync(join(root, folder), {recursive:true});
    writeFileSync(join(root,folder,'marketplace.json'), catalog);
  }
  for (const name of names) {
    const manifest = JSON.stringify({ name, version });
    const hash = createHash('sha256');
    for (const host of ['antigravity','claude','codex']) {
      const dir = `.${host}-plugin`;
      mkdirSync(join(root,'plugins',name,dir), {recursive:true});
      writeFileSync(join(root,'plugins',name,dir,'plugin.json'), manifest);
      hash.update(`${dir}/plugin.json\0${manifest}`);
    }
    payloads[name] = { files:3, payload_digest:hash.digest('hex') };
  }
  const run = () => checkCliMarketplace(root, version, names, payloads);
  writeFileSync(join(root,'release.json'),JSON.stringify({version,components:names,delivery_mode:'tri-host-cli-plugins',cli_plugins:payloads}));
  checkMarketplaceRelease(root, '2.0.0');
  run();
  assert.throws(() => checkCliMarketplace(root,version,names,null), /Missing/u);
  assert.throws(() => checkCliMarketplace(root,version,names.slice(1),payloads), /six/u);
  assert.throws(() => checkCliMarketplace(root,'2.0.0',names,payloads), /catalog|marketplace/iu);
  const name = names[0];
  const plugin = join(root, 'plugins', name);
  const manifest = join(plugin, '.antigravity-plugin', 'plugin.json');
  writeFileSync(manifest, JSON.stringify({ name, version:'1.0.0' }));
  assert.throws(run, /antigravity manifest/u);
  writeFileSync(manifest, JSON.stringify({ version, name }));
  assert.throws(run, /payload/u);
  writeFileSync(manifest, JSON.stringify({ name:'unrelated', version }));
  assert.throws(run, /manifest/u);
  writeFileSync(manifest, JSON.stringify({ name, version }));
  writeFileSync(join(plugin,'extra'), 'not in release');
  assert.throws(run, /payload/u);
  symlinkSync(root,join(plugin,'link'),'junction');
  assert.throws(run, /Invalid plugin file/u);
  rmSync(plugin,{recursive:true,force:true});
  symlinkSync(root,plugin,'junction');
  assert.throws(run, /directory/u);
});

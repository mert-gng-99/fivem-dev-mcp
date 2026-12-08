import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ResourceIndex, parseManifest } from '../src/resources.js';

let root: string;
const w = async (rel: string, content: string) => {
  const p = path.join(root, rel);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, content);
};
const fx = (extra = '') => `fx_version 'cerulean'\ngame 'gta5'\n${extra}`;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'residx-'));
  await w('[cat]/res1/fxmanifest.lua', fx(`lua54 'yes'\nclient_scripts { 'c.lua', 'cl/*.lua' }\nserver_script '@oxmysql/lib/MySQL.lua'\nui_page 'html/index.html'\ndependency 'qb-core'`));
  await w('[cat]/res1/c.lua', 'a\nb\nc\nd\ne\nf\ng\nh\n');
  await w('[cat]/[sub]/res2/__resource.lua', `resource_manifest_version '44febabe'\nclient_script 'x.lua'`);
  await w('plain/res3/fxmanifest.lua', fx());
  await w('[cfx]/runcode/fxmanifest.lua', fx());
  await w('[sik]/resources/[core]/runcode/fxmanifest.lua', fx());
  await w('[a]/dup/fxmanifest.lua', fx());
  await w('[b]/dup/fxmanifest.lua', fx());
  await w('[cat]/res1/node_modules/zzz/fxmanifest.lua', fx());
  await w('[cat]/res1/sub/inner/fxmanifest.lua', fx());
  await w('[cat]/Mixed/fxmanifest.lua', fx());
});
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('parseManifest', () => {
  it('handles tables, singular and plural keys, lua54', () => {
    const m = parseManifest(
      fx(`lua54 'yes'\nclient_scripts { 'a.lua', "b/*.lua" }\nshared_script '@ox_lib/init.lua'\nserver_scripts {'s.lua'}\nfiles { 'f.json' }\ndependencies { 'a', 'b' }\nui_page 'ui.html'\ngames { 'gta5' }`),
      'fxmanifest',
    );
    expect(m.fxVersion).toBe('cerulean');
    expect(m.lua54).toBe(true);
    expect(m.clientScripts).toEqual(['a.lua', 'b/*.lua']);
    expect(m.sharedScripts).toEqual(['@ox_lib/init.lua']);
    expect(m.serverScripts).toEqual(['s.lua']);
    expect(m.files).toEqual(['f.json']);
    expect(m.dependencies).toEqual(['a', 'b']);
    expect(m.uiPage).toBe('ui.html');
    expect(m.games).toEqual(['gta5', 'gta5']);
    expect(m.parseError).toBeUndefined();
  });
  it('survives backticks and comments', () => {
    const m = parseManifest(`fx_version 'cerulean'\n/* c */\nclient_script 'a.lua'\nlocal x = \`hash\``, 'fxmanifest');
    expect(m.parseError).toBeUndefined();
    expect(m.clientScripts).toEqual(['a.lua']);
  });
  it('does not treat globs like /**/ inside strings as comments', () => {
    const m = parseManifest(`client_scripts { 'client/**/*.lua', "a/*.lua" }
server_script 'x.lua'`, 'fxmanifest');
    expect(m.parseError).toBeUndefined();
    expect(m.clientScripts).toEqual(['client/**/*.lua', 'a/*.lua']);
    expect(m.serverScripts).toEqual(['x.lua']);
  });
  it('falls back to regex on parse error', () => {
    const m = parseManifest(`fx_version 'cerulean'\nclient_scripts {\n  'a.lua',\n  'b.lua'\n}\nserver_script 'z.lua'\nend end (`, 'fxmanifest');
    expect(m.parseError).toBeTruthy();
    expect(m.fxVersion).toBe('cerulean');
    expect(m.clientScripts).toEqual(['a.lua', 'b.lua']);
    expect(m.serverScripts).toEqual(['z.lua']);
  });
  it('lua54 off by default', () => {
    expect(parseManifest(fx(), 'fxmanifest').lua54).toBe(false);
  });
});

describe('ResourceIndex', () => {
  it('lists only loadable resources sorted, skipping node_modules and resource subfolders', async () => {
    const idx = new ResourceIndex({ resourcesDir: root });
    const names = (await idx.list()).map((r) => r.name);
    expect(names).toEqual(['Mixed', 'dup', 'dup', 'res1', 'res2', 'runcode'].sort((a, b) => a.localeCompare(b)));
    expect(names).not.toContain('zzz');
    expect(names).not.toContain('inner');
    expect(names).not.toContain('res3');
  });
  it('records categories and manifest', async () => {
    const idx = new ResourceIndex({ resourcesDir: root });
    const r2 = (await idx.find('res2')).primary!;
    expect(r2.categories).toEqual(['[cat]', '[sub]']);
    expect(r2.manifest.kind).toBe('__resource');
    const r1 = (await idx.find('res1')).primary!;
    expect(r1.manifest.lua54).toBe(true);
    expect(r1.manifest.clientScripts).toEqual(['c.lua', 'cl/*.lua']);
    expect(r1.manifest.dependencies).toEqual(['qb-core']);
  });
  it('finds non-loadable resources via deep scan', async () => {
    const idx = new ResourceIndex({ resourcesDir: root });
    const f = await idx.find('res3');
    expect(f.primary).toBeNull();
    expect(f.all).toHaveLength(1);
    expect(f.all[0]!.loadable).toBe(false);
  });
  it('reports the real-world duplicate (loadable + not)', async () => {
    const idx = new ResourceIndex({ resourcesDir: root });
    const f = await idx.find('runcode');
    expect(f.all).toHaveLength(2);
    expect(f.all[0]!.loadable).toBe(true);
    expect(f.primary?.dir).toContain(path.join('[cfx]', 'runcode'));
    expect(f.duplicateWarning).toMatch(/not loadable/);
  });
  it('marks two loadable copies ambiguous', async () => {
    const idx = new ResourceIndex({ resourcesDir: root });
    const f = await idx.find('dup');
    expect(f.primary).toBeNull();
    expect(f.duplicateWarning).toMatch(/ambiguous/);
  });
  it('matches case-insensitively as fallback', async () => {
    const idx = new ResourceIndex({ resourcesDir: root });
    expect((await idx.find('mixed')).primary?.name).toBe('Mixed');
    expect((await idx.find('nope')).all).toEqual([]);
  });
  it('respects deepScanDepth', async () => {
    const idx = new ResourceIndex({ resourcesDir: root, deepScanDepth: 0 });
    expect((await idx.find('res3')).all).toHaveLength(0);
  });
  it('rescans when a resource is new or its folder moved', async () => {
    const idx = new ResourceIndex({ resourcesDir: root, rescanMinMs: 0 });
    expect((await idx.find('fresh')).all).toEqual([]);
    const first = path.join(root, '[cat]', 'fresh');
    await fs.mkdir(first, { recursive: true });
    await fs.writeFile(path.join(first, 'fxmanifest.lua'), "fx_version 'cerulean'\n");
    expect((await idx.find('fresh')).primary?.dir).toBe(first);
    const moved = path.join(root, '[other]', 'fresh');
    await fs.mkdir(path.dirname(moved), { recursive: true });
    await fs.rename(first, moved);
    expect((await idx.find('fresh')).primary?.dir).toBe(moved);
    await fs.rm(path.dirname(moved), { recursive: true, force: true });
  });
  it('handles a missing resources dir', async () => {
    const idx = new ResourceIndex({ resourcesDir: path.join(root, 'nope') });
    expect(await idx.list()).toEqual([]);
  });
});

describe('resolveLocation', () => {
  const idx = () => new ResourceIndex({ resourcesDir: root });
  it('gives context around the line', async () => {
    const loc = await idx().resolveLocation('@res1/c.lua', 4);
    expect(loc.exists).toBe(true);
    expect(loc.line).toBe(4);
    expect(loc.absPath).toBe(path.join(root, '[cat]', 'res1', 'c.lua'));
    expect(loc.context).toHaveLength(7);
    expect(loc.context[3]).toBe('>    4| d');
    expect(loc.context[0]).toBe('     1| a');
  });
  it('parses :N suffix and accepts refs without @', async () => {
    const loc = await idx().resolveLocation('res1/c.lua:2');
    expect(loc.line).toBe(2);
    expect(loc.context[1]).toBe('>    2| b');
  });
  it('defaults to line 1 and clamps', async () => {
    expect((await idx().resolveLocation('@res1/c.lua')).line).toBe(1);
    expect((await idx().resolveLocation('@res1/c.lua', 999)).line).toBe(8);
  });
  it('returns exists:false for a missing file', async () => {
    const loc = await idx().resolveLocation('@res1/missing.lua', 3);
    expect(loc.exists).toBe(false);
    expect(loc.context).toEqual([]);
  });
  it('blocks traversal', async () => {
    await expect(idx().resolveLocation('@res1/../res2/x.lua', 1)).rejects.toMatchObject({ code: 'BAD_REF' });
    await expect(idx().resolveLocation('@res1/../../../etc/passwd')).rejects.toMatchObject({ code: 'BAD_REF' });
    await expect(idx().resolveLocation('@res1/C:/Windows/win.ini')).rejects.toMatchObject({ code: 'BAD_REF' });
  });
  it('rejects malformed and unknown refs', async () => {
    await expect(idx().resolveLocation('justname')).rejects.toMatchObject({ code: 'BAD_REF' });
    await expect(idx().resolveLocation('@ghost/a.lua')).rejects.toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
  });
});

describe('ResourceIndex.refreshManifest', () => {
  it('re-reads an edited manifest, keeps the cached one when nothing changed', async () => {
    await w('[cat]/rm_ref/fxmanifest.lua', fx());
    const idx = new ResourceIndex({ resourcesDir: root });
    const info = (await idx.find('rm_ref')).primary!;
    expect(info.manifest.serverScripts).toEqual([]);
    const same = await idx.refreshManifest(info);
    expect(same).toBe(info.manifest);
    await w('[cat]/rm_ref/fxmanifest.lua', fx(`server_script 'x.js'\nclient_script 'c.lua'`));
    const fresh = await idx.refreshManifest(info);
    expect(fresh.serverScripts).toEqual(['x.js']);
    expect(fresh.clientScripts).toEqual(['c.lua']);
    expect((await idx.find('rm_ref')).primary!.manifest.serverScripts).toEqual(['x.js']);
    // A manifest that vanished never looks like a plain server-only resource.
    await fs.rm(path.join(root, '[cat]/rm_ref/fxmanifest.lua'));
    const gone = await idx.refreshManifest(info);
    expect(gone.parseError).toBeDefined();
    await w('[cat]/rm_ref/fxmanifest.lua', fx());
  });
});

describe('warm index at MCP start (S7)', () => {
  it('a resource added after the warm scan is found, and a manifest edited after it is re-read', async () => {
    const { currentManifest } = await import('../src/resources.js');
    const idx = new ResourceIndex({ resourcesDir: root, rescanMinMs: 0 });
    await idx.list();
    await w('[cat]/warmnew/fxmanifest.lua', fx(`server_script 's.lua'`));
    const f = await idx.find('warmnew');
    expect(f.primary?.name).toBe('warmnew');
    // A server JS file added later in the session is seen by the next restart.
    await new Promise((r) => setTimeout(r, 20));
    await w('[cat]/warmnew/fxmanifest.lua', fx(`server_script 's.lua'\nserver_script 'later.js'`));
    const m = await currentManifest(idx, f.primary!);
    expect(JSON.stringify(m)).toMatch(/later\.js/);
  });

  it('index.ts starts the warm scan in the background after the server connects', async () => {
    const src = await fs.readFile(path.join(import.meta.dirname, '..', 'src', 'index.ts'), 'utf8');
    expect(src).toMatch(/ctx\.resources\.list\(\)/);
  });
});

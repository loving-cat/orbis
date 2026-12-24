/** 开发命令在独立进程试跑真实扩展。禁止导入用户配置或主存储，任务和动作只保留预演结果。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-cli-')));
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
const src = path.join(import.meta.dirname, '../src');
const pkg = JSON.parse(fs.readFileSync(path.join(src, '../package.json'), 'utf8'));
const entry = path.resolve(src, '..', pkg.bin.orbis);
const home = path.join(root, 'home'), tmp = path.join(root, 'temp');
const folder = path.join(root, '素材 目录');
for (const dir of [home, tmp, folder]) fs.mkdirSync(dir);
const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
  ORBIS_HOME: home, ORBIS_WORKSPACE: path.join(home, 'workspace'), ORBIS_PROBE: '0',
  TEMP: tmp, TMP: tmp, TMPDIR: tmp, PI_CODING_AGENT_DIR: path.join(home, 'pi') };
for (const key of Object.keys(env)) if (/^(http|https|all)_proxy$/i.test(key)) delete env[key];
const token = randomUUID();
const settings = path.join(root, '设置.json'), guard = path.join(root, 'guard.mjs');
fs.writeFileSync(path.join(home, 'state.json'), '不许改写');
fs.writeFileSync(settings, '\uFEFF' + JSON.stringify({ folder, token }));
const blocked = ['config.js', 'store.js', 'server-main.js'].map(f => pathToFileURL(path.join(src, f)).href);
fs.writeFileSync(guard, `import { registerHooks } from 'node:module';
  const blocked = new Set(${JSON.stringify(blocked)});
  registerHooks({ load(url, context, next) {
    if (blocked.has(url)) throw Error('误入服务端或加载用户数据');
    return next(url, context);
  } });`);

function run(...args) {
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(guard).href, entry, 'ext', ...args],
    { env, cwd: root, timeout: 30000, windowsHide: true, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.ok(![result.stdout, result.stderr].some(s => s.includes(token)), '不回显密钥');
  assert.deepEqual(fs.readdirSync(home), ['state.json']);
  assert.equal(fs.readFileSync(path.join(home, 'state.json'), 'utf8'), '不许改写');
  assert.deepEqual(fs.readdirSync(tmp).filter(f => f.startsWith('orbis-')), []);
  return result;
}

const extension = `import { defineExtension } from 'orbis-agent/extension';
import fs from 'node:fs';
import path from 'node:path';
const sent = c => fs.writeFileSync(path.join(c.settings.folder, '不应执行'), 'sent');
const action = { type:'post', key:'post-1', target:'演示账号', summary:'试发', payload:{text:'预览正文'} };
defineExtension({
  start(c) { c.log('启动一遍', c.settings.token); },
  tools: {
    echo: { description:'回显文字', run(p,c) { return { title:p.title, key:c.settings.token, dir:c.dataDir }; } },
    task: { async run(p,c) {
      const [r] = await c.tasks.rooms();
      const input = { roomId:r.roomId, title:'写一份文案', key:'copy-1', acceptance:['不超过五十字'], ...p };
      const a = await c.tasks.submit(input), b = await c.tasks.submit(input);
      return { same:a.id===b.id, count:(await c.tasks.list()).length };
    } },
    post: { async run(p,c) {
      const a = await c.actions.submit({...action,...p});
      return { status:(await c.actions.get(a.id)).status, count:(await c.actions.list()).length };
    } },
    peek: { run(p,c) { return c.actions.submit(action); } },
  },
  actions: {
    post: { execute:(_,c)=>sent(c) },
    other: { execute:(_,c)=>sent(c), check:()=>({status:'unknown'}) },
  },
});`;
const tools = { echo:{ title:'回显', effect:'read' }, task:{ title:'写文案', effect:'write' },
  post:{ title:'分享', effect:'outbound' }, peek:{ title:'试读', effect:'read' } };
function fixture(change = {}, code = extension) {
  const dir = fs.mkdtempSync(path.join(root, 'package-'));
  fs.writeFileSync(path.join(dir, 'orbis-extension.json'), JSON.stringify({
    protocol:1, id:'studio', name:'演示工具', main:'main.mjs', version:'1.0.0', permissions:['tasks'], tools,
    settings:{ folder:{ type:'folder', title:'素材目录', required:true, write:true },
      token:{ type:'string', title:'平台凭据', required:true, secret:true } },
    actions:{ post:{ title:'分享' }, other:{ title:'其他动作' } }, ...change,
  }));
  fs.writeFileSync(path.join(dir, 'main.mjs'), code);
  return dir;
}
const cfg = ['--settings', settings];
const base = fixture();

await test('check 只启动一次，打印目录、权限和上下文，指出逐项缺失的 check，密钥打码', () => {
  const result = run('check', base, ...cfg);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.toolTokens > 0);
  assert.ok(report.writeRoots.includes(folder));
  assert.ok(report.permissions.includes('tasks'));
  assert.match(result.stdout, /echo/);
  assert.match(result.stdout, /post/);
  assert.match(result.stderr, /post.*check/);
  assert.doesNotMatch(result.stderr, /other.*check/);
  assert.equal(result.stderr.match(/启动一遍/g)?.length, 1);
  assert.doesNotMatch(result.stdout, /启动一遍/);
});

await test('call 支持直接 JSON 和 @文件，返回打码结果且临时目录已清空', () => {
  const file = path.join(root, '参数 文件.json');
  const input = JSON.stringify({ title:'猫和鱼' });
  fs.writeFileSync(file, '\uFEFF' + input);
  for (const args of [input, '@' + file]) {
    const result = run('call', base, 'echo', args, ...cfg);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /猫和鱼/);
    assert.match(result.stdout, /已隐藏/);
    assert.doesNotMatch(result.stdout, /启动一遍/);
    assert.match(result.stderr, /启动一遍/);
  }
});

await test('结果超过 20 KB 时打印全文，不指向退出后就删掉的文件', () => {
  const result = run('call', fixture({}, extension.replace("title:p.title", "title:'长'.repeat(9000) + '结尾'")), 'echo', '{}', ...cfg);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).title, '长'.repeat(9000) + '结尾');
  assert.match(result.stderr, /20 KB/);
});

await test('代码和清单中的工具不匹配时分别指出，不能直接调用隐藏工具', () => {
  const { peek: _, ...declared } = tools;
  const dir = fixture({ tools:{ ...declared, missing:{ title:'没写的工具', effect:'read' } } });
  const result = run('check', dir, ...cfg);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /peek/);
  assert.match(result.stderr, /missing/);
  const hidden = run('call', dir, 'peek', '{}', ...cfg);
  assert.notEqual(hidden.status, 0);
  assert.match(hidden.stderr, /peek/);
});

await test('缺设置列出全部键名，启动失败和错误输入返回可读原因', () => {
  const missing = run('check', base);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /folder/);
  assert.match(missing.stderr, /token/);
  assert.doesNotMatch(missing.stderr, /启动一遍/);
  const broken = fixture({}, extension.replace("c.log('启动一遍', c.settings.token);", "throw Error('素材目录损坏 '+c.settings.token);"));
  for (const [args, expected] of [
    [['check', broken, ...cfg], /素材目录损坏/],
    [['check', fixture({main:'../main.mjs'}), ...cfg], /入口/],
    [['call', base, 'oops', '{}', ...cfg], /oops/],
    [['call', base, 'echo', '[1]', ...cfg], /JSON/],
    [['call', base, 'echo', '{xx', ...cfg], /JSON/],
    [['call', base, 'echo', '@不在.json', ...cfg], /文件/],
    [['check', base, '--settings', settings, '--print'], /ext check/],
  ]) {
    const result = run(...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, expected);
  }
});

await test('任务预演校验正式字段与来源，编号去重，不派给 Bot', () => {
  const ok = run('call', base, 'task', '{}', ...cfg);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /不超过五十字/);
  assert.match(ok.stdout, /写一份文案/);
  assert.match(ok.stdout, /"same":true/);
  const bad = run('call', base, 'task', '{"acceptance":[42]}', ...cfg);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /验收条件/);
  const other = run('call', base, 'task', '{"roomId":"xx"}', ...cfg);
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /会话/);
});

await test('动作经真实台账，禁止执行、越权和无效载荷', () => {
  const ok = run('call', base, 'post', '{}', ...cfg);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /预览正文/);
  assert.match(ok.stdout, /pending/);
  assert.match(ok.stdout, /"count":1/);
  assert.ok(!fs.existsSync(path.join(folder, '不应执行')));
  const bad = run('call', base, 'post', '{"payload":[]}', ...cfg);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /动作类型|内容/);
  const readOnly = run('call', base, 'peek', '{}', ...cfg);
  assert.notEqual(readOnly.status, 0);
  assert.match(readOnly.stderr, /权限/);
});

await test('真实素材库可检查、登记、检索、预演派稿和分享，演示平台没有启动', () => {
  const sample = path.join(import.meta.dirname, '../examples/extensions/asset-library');
  const dir = fs.mkdtempSync(path.join(root, 'demo-'));
  const file = path.join(root, 'demo-settings.json');
  fs.writeFileSync(file, JSON.stringify({ folder: dir, token }));
  const check = run('check', sample, '--settings', file);
  assert.equal(check.status, 0, check.stderr);
  const report = JSON.parse(check.stdout);
  assert.equal(report.id, 'asset-library');
  assert.equal(report.actions.find(item => item.name === 'share').check, true);
  const id = 'cover';
  function invoke(name, args) {
    const result = run('call', sample, name, JSON.stringify(args), '--settings', file);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  assert.equal(JSON.parse(invoke('add', { id, title:'样图', category:'新品' })).id, id);
  assert.equal(JSON.parse(invoke('search', { category:'新品' }))[0].title, '样图');
  assert.match(invoke('request-copy', { id, roomId:'demo' }), /验收|acceptance/);
  assert.match(invoke('share', { id, key:'first' }), /pending/);
});

await test('设置文件不接受数组，动作执行器缺失应具体指出，乱写的核对函数不能冒充可核对', () => {
  const array = path.join(root, 'array.json');
  fs.writeFileSync(array, '[]');
  const bad = run('check', base, '--settings', array);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /设置.*JSON/);
  const broken = fixture({}, extension.replace('post: { execute:(_,c)=>sent(c) }', 'post: { check:"yes" }'));
  const result = run('check', broken, ...cfg);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /执行器.*post/);
  assert.match(result.stderr, /post.*check/);
});

await test('npm 命令 orbis 声明 Node 解释器，Unix 启动器与 Windows 命令包装器按同一入口分派', () => {
  const firstLine = fs.readFileSync(entry, 'utf8').split(/\r?\n/, 1)[0];
  assert.equal(firstLine, '#!/usr/bin/env node');
});

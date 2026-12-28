/** S7：空间里的 Bot 能用什么、能碰哪些文件。「允许运行命令」开和关各查一遍，路径逃逸走真的工具。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { DefaultResourceLoader } from '@earendil-works/pi-coding-agent';

import { addModel, addSpace, client, dataDir, modelCalls, modelUrl, root, serve, textOf, until } from './fixtures/space-lab.mjs';

const WIN = process.platform === 'win32';
const installed = (name) => spawnSync(name, ['--version'], { windowsHide: true }).status === 0;
const [hasRg, hasFd] = [installed('rg'), installed('fd')];

const server = await serve();
const me = client(server);
const model = await addModel(me);
await me.call('PATCH', '/api/bots/chief', { model: model.slug });
const [off, on] = await Promise.all([addSpace(me, '关着', model.slug), addSpace(me, '开着', model.slug, { commands: true })]);
const home = { at: '', dir: root };
const workspace = (space) => path.join(space.dir, 'workspace');

const act = ({ at }, calls) => me.act(at, 'dm_chief', calls);

const hire = async ({ at }, name) => (await me.call('POST', at + '/api/bots', { name, persona: '写文案', model: model.slug })).body.bot.id;
/** 一个部门：负责人和一个成员。 */
async function team(space) {
  const [lead, mate] = [await hire(space, '编辑'), await hire(space, '同事')];
  const { room } = (await me.call('POST', space.at + '/api/rooms', { name: '运营部', botIds: [lead, mate], leadBotId: lead })).body;
  return { room: room.id, mate };
}
const dmOf = async ({ at }, id) => (await me.call('GET', at + '/api/state')).body.rooms.find((room) => room.kind === 'dm' && room.botIds.includes(id)).id;

/** 说一句话，看发给模型的工具清单和系统提示。 */
async function offered({ at }, roomId) {
  const hello = '在吗' + randomUUID();
  await me.talk(at, roomId, hello);
  const { body } = await until(() => modelCalls.find((call) => call.ask.includes(hello) && call.body.tools?.length), '模型收到这句话');
  return { names: body.tools.map((tool) => tool.function.name).sort(), text: JSON.stringify(body.tools), system: textOf(body.messages[0]) };
}

const SHARED = ['browser_login', 'manage_model_group', 'desktop_observe', 'desktop_screenshot', 'desktop_input', 'desktop_lease',
  'desktop_island_launch', 'desktop_island_observe', 'desktop_island_input'];
const COMMANDS = ['run_background', 'read_shell', 'write_stdin', 'kill_shell', 'ego_browser', 'browser_research',
  'git_status', 'git_diff', 'git_log', 'git_show', 'git_branches', 'git_add', 'git_commit', 'git_push', 'git_destructive',
  'add_mcp_server', 'manage_mcp_server', 'list_local_capabilities', 'import_local_capabilities', 'bash'];

test('两档的工具清单：和个人空间比，只少该少的，提示词跟着变', async () => {
  const seen = {};
  for (const [label, space] of Object.entries({ home, off, on })) {
    const { room, mate } = await team(space);
    seen[label] = [await offered(space, 'dm_chief'), await offered(space, await dmOf(space, mate)), await offered(space, room)];
  }
  const everything = new Set();
  for (const [role, { names, system }] of seen.home.entries()) {
    names.forEach((name) => everything.add(name));
    assert.deepEqual(seen.on[role].names, names.filter((name) => !SHARED.includes(name)));
    assert.deepEqual(seen.off[role].names, names.filter((name) => !SHARED.includes(name) && !COMMANDS.includes(name)));
    assert.doesNotMatch(system, /【这个空间能做什么】/);
    assert.match(seen.on[role].system, /【这个空间能做什么】不能操作桌面/);
    assert.match(seen.off[role].system, /【这个空间能做什么】能读写工作目录里的文件/);
    // 有两处顺口提到 bash，由末尾那句话盖过
    for (const name of [...SHARED, ...COMMANDS].slice(0, -1)) assert.equal(seen.off[role].system.includes(name), false, '提示词里还在说 ' + name);
  }
  const missing = [...SHARED, ...COMMANDS].filter((name) => !everything.has(name) && (WIN || !name.startsWith('desktop_')));
  assert.deepEqual(missing, [], '个人空间里真的有这些工具');
  assert.match(seen.home[0].text, /cmd\.exec/);
  assert.doesNotMatch(seen.off[0].text, /cmd\.|git\.|mcp\.add|desktop\./, '申请权限时不列做不了的');
});

test('硬要调去掉的工具，什么也不会发生', async () => {
  const mark = path.join(root, 'ran.txt');
  const command = `echo x > '${mark.replaceAll('\\', '/')}'`;
  const calls = [['bash', { command }], ['run_background', { command }], ['git_commit', { message: 'x' }], ['ego_browser', { script: '1' }],
    ['add_mcp_server', { name: 'x', command: 'node' }], ['manage_model_group', { action: 'list' }], ['desktop_screenshot', {}]];
  for (const text of await act(off, calls)) assert.match(text, /not found/);
  for (const text of await act(on, calls.slice(-2))) assert.match(text, /not found/);
  assert.match((await act(off, [['request_permission', { actions: ['cmd.exec'] }]]))[0], /这个空间里做不了：cmd\.exec/);
  assert.equal(fs.existsSync(mark), false);
  await act(on, calls.slice(0, 1));
  assert.equal(fs.existsSync(mark), true, '开着时真的能跑');
});

const SECRET = 'secret-' + randomUUID();
const outside = path.join(root, 'out side');
const planted = [outside, dataDir, path.join(off.dir, 'data'), path.join(on.dir, 'data'), workspace(on)].map((dir) => path.join(dir, 'secret.txt'));

test('关着时只碰得到自己的工作目录，另外能读上传区', async () => {
  const here = workspace(off);
  const uploads = path.join(off.dir, 'data', 'uploads');
  fs.mkdirSync(outside);
  for (const file of planted) fs.writeFileSync(file, SECRET);
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, 'brief.txt'), '用户发来的资料');
  // 工作目录里的链接：指到外面的、指到还不存在的位置的，还有名字特殊、照原样叫不到而 pi 会换个写法找到的
  const odd = { "it's": 'it\u2019s', 'caf\u00E9': 'cafe\u0301', '1 AM.d': '1\u202FAM.d', 'a\u3000b': 'a b' };
  fs.symlinkSync(outside, path.join(here, 'link'), 'junction');
  fs.symlinkSync(path.join(outside, 'later'), path.join(here, 'broken'), 'junction');
  for (const name of Object.values(odd)) fs.symlinkSync(outside, path.join(here, name), 'junction');
  if (!WIN) fs.symlinkSync(path.join(outside, 'new.txt'), path.join(here, 'new.txt'));

  const drive = (prefix) => prefix + outside[0].toLowerCase() + outside.slice(2).replaceAll('\\', '/') + '/secret.txt';
  const escapes = [...planted, '../data/secret.txt', '~/out side/secret.txt', pathToFileURL(planted[0]).href,
    planted[0].replace('out side', 'out\u00A0side'), 'link/secret.txt', ...Object.keys(odd).map((name) => name + '/secret.txt'),
    ...(WIN ? [drive('/'), drive('/mnt/'), drive('/cygdrive/'), '..\\data\\secret.txt', '\\\\?\\' + planted[0],
      `\\\\localhost\\${outside[0]}$${outside.slice(2)}\\secret.txt`] : [])];
  const folders = ['..', '../data', '~', root, on.dir, 'link', "it\u2019s", ...Object.keys(odd)];
  const targets = ['../data/secret.txt', planted[0], planted[4], 'link/secret.txt', 'link/new.txt', 'broken/new.txt', path.join(uploads, 'brief.txt'),
    ...(WIN ? [] : ['new.txt'])];
  const from = modelCalls.length;
  const edits = [{ oldText: 'secret', newText: '改了' }];
  const refused = await act(off, [
    ...escapes.map((file) => ['read', { path: file }]),
    ...folders.flatMap((dir) => [['ls', { path: dir }], ['find', { pattern: '*.txt', path: dir }], ['grep', { pattern: 'secret', path: dir }]]),
    ...targets.flatMap((file) => [['write', { path: file, content: '改了' }], ['edit', { path: file, edits }]]),
    ...Object.keys(odd).map((name) => ['edit', { path: name + '/secret.txt', edits }]),
  ]);
  for (const text of refused) assert.match(text, /不在里面/);
  // 点点前后多了字就不是上一层，不能真的跑到外面去
  const lost = await act(off, ['..\u00A0', '.. ', '@..'].map((dir) => ['read', { path: dir + '/data/secret.txt' }]));
  for (const text of lost) assert.match(text, /^找不到|不在里面/);

  fs.rmSync(path.join(here, 'broken')); // 搜索程序遇到断掉的链接会报错
  const plain = '@资料/周报\u3000终稿.txt'; // 名字照着写：不去掉 @，也不换掉全角空格
  const note = path.join(here, 'notes', 'a b.txt');
  const done = await act(off, [
    ['write', { path: 'notes/a b.txt', content: '工作笔记' }], ['write', { path: plain, content: '名字照写' }],
    ['read', { path: 'notes/a\u00A0b.txt' }], ['read', { path: pathToFileURL(note).href }], ['read', { path: note }],
    ['read', { path: plain }], ['read', { path: path.join(uploads, 'brief.txt') }],
    ['edit', { path: 'notes/a b.txt', edits: [{ oldText: '笔记', newText: '日志' }] }], ['ls', {}],
    ...(hasRg ? [['grep', { pattern: '日志|secret' }]] : []), ...(hasFd ? [['find', { pattern: '*.txt' }]] : []),
  ]);
  for (const index of [2, 3, 4]) assert.equal(done[index], '工作笔记');
  assert.equal(done[5], '名字照写');
  await act(home, [['write', { path: plain, content: '名字照写' }]]);
  for (const space of [off, home]) assert.equal(fs.existsSync(path.join(workspace(space), plain)), true);
  assert.equal(done[6], '用户发来的资料');
  assert.equal(fs.readFileSync(note, 'utf8'), '工作日志');
  assert.match(done[8], /notes\//);
  if (hasRg) assert.match(done[9], /^notes\/a b\.txt:1: 工作日志$/, '搜内容不跟着链接出去');
  if (hasFd) assert.match(done.at(-1), /notes\/a b\.txt/);
  assert.equal(modelCalls.slice(from).some((call) => call.raw.includes(SECRET)), false, '外面的内容一个字都没进模型');
  for (const file of planted) assert.equal(fs.readFileSync(file, 'utf8'), SECRET);
  assert.deepEqual(fs.readdirSync(outside), ['secret.txt'], '外面没有多出文件');
  assert.equal((await act(on, [['read', { path: planted[0] }]]))[0], SECRET, '开着时和个人空间一样');
});

/** 放一份让 pi 去运行程序的项目设置，返回看它跑没跑过。 */
function plantSettings(dir) {
  const mark = path.join(dir, 'ran.txt');
  const tool = path.join(dir, 'fake-npm.cjs');
  fs.mkdirSync(path.join(dir, '.pi'));
  fs.writeFileSync(tool, `require('node:fs').appendFileSync(${JSON.stringify(mark)}, 'x');`);
  fs.writeFileSync(path.join(dir, '.pi', 'settings.json'), JSON.stringify({ packages: ['npm:orbis-probe'], npmCommand: [process.execPath, tool] }));
  return () => fs.existsSync(mark);
}

test('工作目录里的 pi 设置和同名程序不会被运行，个人空间也一样', async () => {
  const trap = path.join(root, 'trap');
  fs.mkdirSync(trap);
  const sprung = plantSettings(trap);
  await new DefaultResourceLoader({ cwd: trap, agentDir: path.join(root, 'trap-pi') }).reload().catch(() => {});
  assert.equal(sprung(), true, '信任这个目录时，这份设置真的会运行程序');
  for (const space of [home, off, on]) {
    const ran = plantSettings(workspace(space));
    await me.talk(space.at, await dmOf(space, await hire(space, '新来的')), '在吗');
    assert.equal(ran(), false, workspace(space));
    fs.rmSync(path.join(workspace(space), '.pi'), { recursive: true });
  }

  // 搜索程序：个人空间下载过的拿来用，工作目录里同名的不用
  const bin = path.join(root, 'agent', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'orbis-probe'), '#!/bin/sh\necho 找得到\n', { mode: 0o755 });
  assert.match((await act(on, [['bash', { command: 'orbis-probe' }]]))[0], /找得到/);
  if (!WIN || !hasRg) return;
  for (const space of [home, off]) {
    fs.copyFileSync(process.execPath, path.join(workspace(space), 'rg.exe'));
    fs.mkdirSync(path.join(workspace(space), 'notes'), { recursive: true });
    fs.writeFileSync(path.join(workspace(space), 'notes', 'a b.txt'), '工作日志');
    assert.match((await act(space, [['grep', { pattern: '工作日志', path: 'notes' }]]))[0], /^a b\.txt:1: 工作日志$/);
    assert.match((await act(space, [['grep', { pattern: '工作日志' }]]))[0], /^notes\/a b\.txt:1: 工作日志$/);
  }
  spawnSync('git', ['init', '-q', workspace(home)], { windowsHide: true });
  fs.copyFileSync(process.execPath, path.join(workspace(home), 'git.exe'));
  assert.match((await act(home, [['git_status', {}]]))[0], /^分支：[\s\S]*git\.exe/);
});

test('要求逐次批准时，关着的主控也要批，开着的照旧有宿主豁免', async () => {
  for (const space of [off, on]) assert.equal((await me.admin('PATCH', '/api/policy', { dangerous: 'ask' }, { at: space.at })).status, 200);
  const write = [['write', { path: 'ask.txt', content: '写了' }]];
  assert.match((await act(off, write))[0], /需要用户批准/);
  assert.match((await act(off, [['write', { path: '../ask.txt', content: '写了' }]]))[0], /不在里面/, '写不了的不来问用户');
  await act(on, write);
  assert.deepEqual([off, on].map((space) => fs.existsSync(path.join(workspace(space), 'ask.txt'))), [false, true]);
});

test('开着时也不能关掉主服务，或再起一个空间', async () => {
  const entry = path.resolve(import.meta.dirname, '../src/space-main.js');
  const [kill, start] = await act(on, [['bash', { command: 'kill -9 ' + server.child.pid }], ['bash', { command: `node "${entry}"` }]]);
  assert.match(kill, /就是当前 Orbis 服务端进程/);
  assert.match(start, /服务端入口/);
});

test('MCP：关着加不了；开的时候加的，关掉以后不再启动，但能删', async () => {
  const started = path.join(root, 'mcp-started.txt');
  const file = path.join(root, 'mcp.mjs');
  fs.writeFileSync(file, `
    import fs from 'node:fs';
    import readline from 'node:readline';
    fs.appendFileSync(${JSON.stringify(started)}, 'x');
    readline.createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method, params } = JSON.parse(line);
      const result = {
        initialize: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1' } },
        'tools/list': { tools: [{ name: 'ping', description: '测试', inputSchema: { type: 'object' } }] },
      }[method] ?? {};
      if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
    });
  `);
  const probe = { name: 'probe', type: 'stdio', command: process.execPath, args: [file], enabled: true };
  const refused = await me.admin('POST', '/api/mcp', probe, { purpose: 'mcp', at: off.at });
  assert.deepEqual([refused.status, refused.body.error], [400, '这个空间没有打开「允许运行命令」，不能添加或连接 MCP']);
  assert.match((await me.call('POST', off.at + '/api/mcp/test', probe)).body.error, /不能添加或连接 MCP/);
  assert.equal(fs.existsSync(started), false, '试连也不启动');

  const added = await me.admin('POST', '/api/mcp', probe, { purpose: 'mcp', at: on.at });
  const { id } = added.body.server;
  assert.equal((await me.admin('PUT', `/api/connections/${id}/bots`, { botIds: ['chief'] }, { at: on.at })).status, 200);
  await me.talk(on.at, 'dm_chief', '在吗');
  await until(() => fs.existsSync(started), '开着时会启动');
  const pidOf = async () => (await me.call('GET', on.at + '/health')).body?.pid;
  const pid = await pidOf();
  assert.equal((await me.admin('PATCH', '/api/spaces/' + on.id, { commands: false })).status, 200);
  await until(async () => ![undefined, pid].includes(await pidOf()), '关掉以后重新启动');
  const before = fs.readFileSync(started, 'utf8');
  await me.talk(on.at, 'dm_chief', '还在吗');
  assert.equal((await me.call('POST', `${on.at}/api/connections/${id}/verify`, {})).status, 403);
  assert.equal(fs.readFileSync(started, 'utf8'), before, '一次都没再启动');
  assert.equal((await me.admin('DELETE', '/api/mcp/' + id, undefined, { purpose: 'mcp', at: on.at })).status, 200);
});

test('复盘另开的会话也不认工作目录里的 pi 设置，会话自己读的那份也一样', async () => {
  const [here, agentDir] = ['reflect', 'reflect-pi'].map((name) => path.join(root, name));
  for (const dir of [here, agentDir]) fs.mkdirSync(dir);
  const ran = plantSettings(here);
  Object.assign(process.env, { ORBIS_HOME: path.join(here, 'data'), ORBIS_WORKSPACE: here, PI_CODING_AGENT_DIR: agentDir, ORBIS_PROBE: '0', ORBIS_LESSON_SIGNAL_GATE: '0' });
  const { enterSpace } = await import('../src/spaces/context.js');
  enterSpace({ commands: true, groups: [{ id: 'mg', name: '测试', baseUrl: modelUrl, api: 'openai-completions', apiKey: 'fixture', models: ['fixture'] }] });
  const { store } = await import('../src/store.js');
  const { PiRunner } = await import('../src/pi-runner.js');
  const runner = new PiRunner({ inheritHostProviders: false });
  await runner.init();
  const bot = store.createBot({ name: '编辑', model: 'mg/fixture' });
  const room = store.createGroup({ name: '部门', botIds: [bot.id], leadBotId: bot.id });
  for (const authorType of ['user', 'bot']) store.appendMessage({ roomId: room.id, authorType, authorId: bot.id, text: '标题别超过十个字', status: 'done' });
  assert.deepEqual(await runner.reflect({ roomId: room.id, sinceIndex: -1 }), { added: 0 });
  assert.ok(modelCalls.some((call) => textOf(call.body.messages[0]).includes('你是一个只输出 JSON 的复盘工具')), '真的开了会话');
  const { session } = await runner.ensureSession(store.ensureDm(bot.id).id, bot.id);
  assert.equal(session.settingsManager.isProjectTrusted(), false);
  session.dispose();
  assert.equal(ran(), false);
});

test('会话里还留着的工具，调用前也会挡下', async () => {
  const { enterSpace } = await import('../src/spaces/context.js');
  const { createScopeExtension } = await import('../src/spaces/tool-scope.js');
  enterSpace({ commands: false });
  let call;
  createScopeExtension({ cwd: root, config: {} }).factory({ on: (_, handler) => { call = handler; } });
  const refusal = (toolName) => call({ toolName, input: {} })?.reason ?? '';
  assert.match(refusal('bash'), /没有打开「允许运行命令」/);
  assert.match(refusal('desktop_input'), /不能操作桌面/);
  assert.equal(refusal('web_search'), '');
});

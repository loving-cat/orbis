/**
 * 恢复模式：state.json 用不了时，服务端只说明原因，不碰任何数据；文件好了自己接着启动。
 *
 * 最后一条是真的把服务端进程跑起来：正常启动留下备份 → 弄坏文件 → 进恢复模式 →
 * 用命令恢复 → 同一个进程接着启动，配对过的手机照样能用。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-state-recovery-'));
const base = path.join(tmp, 'base');
// 平台数据根也指到临时目录：下面要验证「旧目录还在时，先恢复还是先迁移」
Object.assign(process.env, {
  LOCALAPPDATA: base, XDG_DATA_HOME: base, HOME: path.join(tmp, 'user'), PI_CODING_AGENT_DIR: path.join(tmp, 'agent'),
  ORBIS_PROBE: '0', ORBIS_LESSON_REFLECT: '0',
});
for (const name of ['ORBIS_HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) delete process.env[name];
process.once('exit', () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));

const { createConfig, noticeLegacyDataIfAny } = await import('../src/config.js');
const { createStore } = await import('../src/store.js');
const { backupState } = await import('../src/state-guard.js');
const { serveStateRecovery } = await import('../src/state-recovery.js');
const { isPristineTarget } = await import('../src/migrate-home.js');
const { userDataPaths } = await import('../src/user-dirs.js');

const stateFile = dir => path.join(dir, 'state.json');

function snapshot(dir) {
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
  return Object.fromEntries(files.map(entry => path.join(entry.parentPath, entry.name)).sort()
    .map(file => [path.relative(dir, file), fs.readFileSync(file).toString('base64')]));
}

function used(dir = fs.mkdtempSync(path.join(tmp, 'data-'))) {
  const store = createStore({ dataDir: dir });
  const bot = store.createBot({ name: '小满', persona: '写文案' });
  const room = store.createGroup({ name: '运营部', botIds: [bot.id] });
  store.appendMessage({ roomId: room.id, authorType: 'user', authorName: '我', text: '写三条标题' });
  const { token } = store.addDevice('我的手机');
  store.saveNow();
  store.dispose();
  return { dir, bot, room, token };
}

const get = (port, route, headers = {}) => fetch(`http://127.0.0.1:${port}${route}`, { headers, signal: AbortSignal.timeout(5000) });

await test('旧目录还留着 1.7 的数据时，先恢复，不能提示他把旧数据搬回来', () => {
  const { legacy, target } = userDataPaths();
  assert.ok(target.startsWith(base) || target.startsWith(process.env.HOME), '只能动临时目录');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(stateFile(legacy), '{"version":2,"bots":{},"rooms":{}}');
  used(target);
  fs.rmSync(stateFile(target));
  const before = snapshot(target);

  const config = createConfig({ serverBoot: true, ensureDirs: false });
  assert.equal(config.stateProblem, 'missing');
  assert.equal(config.legacyDataDir, null);
  assert.deepEqual(snapshot(target), before, '不写迁移标记，不搬旧数据');
  assert.equal(isPristineTarget(target), false, '手动跑迁移命令也不能把它当成空目录');

  fs.rmSync(target, { recursive: true });
  assert.equal(noticeLegacyDataIfAny({ home: target }), legacy, '真的是空目录才提示迁移');
});

await test('更新的版本写的文件，启动时的会话路径修复也不能碰', () => {
  const u = used();
  const state = JSON.parse(fs.readFileSync(stateFile(u.dir), 'utf8'));
  const outside = path.join(tmp, 'elsewhere.jsonl');
  fs.writeFileSync(outside, '{}\n');
  fs.writeFileSync(stateFile(u.dir), JSON.stringify({ ...state, version: 3, sessions: { 'r:b': outside } }));
  const before = snapshot(u.dir);
  assert.equal(createConfig({ serverBoot: true, ensureDirs: false, home: u.dir }).stateProblem, 'newer');
  assert.deepEqual(snapshot(u.dir), before);
});

await test('只说明原因、不写文件；路径和命令只给本机看；文件好了自己接着启动', async () => {
  const u = used();
  backupState(u.dir);
  const good = fs.readFileSync(stateFile(u.dir));
  fs.writeFileSync(stateFile(u.dir), good.subarray(0, 200));
  const before = snapshot(u.dir);
  const listeners = () => process.listenerCount('SIGTERM') + process.listenerCount('SIGINT');
  const idle = listeners();
  const cfg = { port: 0, host: '127.0.0.1', serverName: '<我的电脑>', trustLocal: true, dataDir: u.dir, stateProblem: 'damaged' };
  const recovery = serveStateRecovery(cfg, { recheckMs: 30 });
  const { port } = await recovery.listening;

  const health = await (await get(port, '/health')).json();
  assert.equal(health.stateProblem, 'damaged');
  assert.equal(health.dataDir, u.dir);
  assert.ok(Math.abs(health.backupAt - Date.now()) < 60_000);
  assert.ok(health.restoreCommand.includes('restore-state') && health.restoreCommand.includes(u.dir));

  const api = await get(port, '/api/state');
  assert.equal(api.status, 503);
  const refused = await api.json();
  assert.match(refused.error, /运行 Orbis 的电脑/, '手机重连时要看到原因');
  assert.ok(!JSON.stringify(refused).includes(path.basename(u.dir)), '非本机看不到目录');

  const page = await (await get(port, '/')).text();
  assert.match(page, /没有继续启动/);
  assert.ok(page.includes('restore-state'));

  await sleep(100);
  assert.deepEqual(snapshot(u.dir), before);
  fs.writeFileSync(stateFile(u.dir), good);
  await recovery.ready;
  assert.equal((await get(port, '/health')).status, 200, '接着启动的这段时间端口不能空着：桌面 App 会再拉起一个服务端');
  await (await recovery.listening).close();
  await assert.rejects(get(port, '/health'), '正式监听之前要让出来');
  assert.equal(listeners(), idle, '留着退出监听会抢在保存数据之前结束进程');
});

await test('目录被清空时不自己新建：可能是磁盘掉了', async () => {
  const u = used();
  fs.rmSync(stateFile(u.dir));
  const recovery = serveStateRecovery(
    { port: 0, host: '127.0.0.1', serverName: 'x', dataDir: u.dir, stateProblem: 'missing' },
    { recheckMs: 20, installSignalHandlers: false },
  );
  const { port, close } = await recovery.listening;
  fs.rmSync(path.join(u.dir, 'rooms'), { recursive: true });
  await sleep(120);
  assert.equal((await (await get(port, '/health')).json()).stateProblem, 'missing');
  assert.ok(!fs.existsSync(stateFile(u.dir)));
  await close();
});

await test('真实进程：弄坏文件 → 恢复模式 → 命令恢复 → 接着启动，配对过的手机照样能用', async () => {
  const u = used();
  const port = await new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const free = probe.address().port;
      probe.close(() => resolve(free));
    });
  });
  const env = {
    ...process.env, ORBIS_HOME: u.dir, ORBIS_WORKSPACE: path.join(tmp, 'ws'), ORBIS_PORT: String(port), ORBIS_HOST: '127.0.0.1',
    ORBIS_TLS: '0', ORBIS_DISCOVERY: '0', ORBIS_MODEL: '',
  };
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const running = new Set();
  const start = () => {
    const child = spawn(process.execPath, ['src/index.js'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { child.output += chunk; });
    running.add(child);
    return child;
  };
  const stop = child => new Promise((resolve) => {
    child.once('exit', () => { running.delete(child); resolve(); });
    child.kill('SIGKILL');
  });
  const health = async (child, wanted) => {
    for (let i = 0; i < 150; i += 1) {
      const body = await get(port, '/health').then(res => res.json()).catch(() => null);
      if (body && wanted(body)) return body;
      assert.equal(child.exitCode, null, child.output);
      await sleep(100);
    }
    assert.fail('等不到服务端：' + child.output);
  };
  try {
    let server = start();
    await health(server, body => !body.stateProblem);
    for (let i = 0; i < 50 && !fs.existsSync(path.join(u.dir, 'state-backup', 'state.v2.json')); i += 1) await sleep(100);
    await stop(server);
    fs.writeFileSync(stateFile(u.dir), '');
    const before = snapshot(u.dir);

    server = start();
    const held = await health(server, body => body.stateProblem);
    assert.equal(held.stateProblem, 'damaged');
    assert.deepEqual(snapshot(u.dir), before, '恢复模式里一个文件都不写');
    // 没有备份时，说明页让用户把数据目录改名：服务端不能占着它，否则 Windows 上改不动
    fs.renameSync(u.dir, u.dir + '-moved');
    fs.renameSync(u.dir + '-moved', u.dir);

    const restored = spawnSync(process.execPath, ['src/index.js', 'restore-state', '--data', u.dir], { cwd, env, encoding: 'utf8' });
    assert.equal(restored.status, 0, restored.stderr);
    assert.match(restored.stdout, /已用 .* 的备份恢复/);
    await health(server, body => !body.stateProblem);
    const state = await (await get(port, '/api/state', { authorization: 'Bearer ' + u.token })).json();
    assert.ok(state.bots.some(bot => bot.name === '小满'));
    assert.ok(state.rooms.some(room => room.name === '运营部'));
    await stop(server);
  } finally {
    for (const child of running) child.kill('SIGKILL');
  }
});

/**
 * state.json 出问题时，不能拿空白数据把它盖掉。
 *
 * 2.1.5 读不出来就当成第一次启动：损坏、丢失、来自更新的版本、被别的程序占用，
 * 都会在下一次保存时变成一份空白数据。这里逐个证明原文件一个字节都没变，
 * 而且用备份能把 Bot、会话和已配对的手机找回来。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-state-guard-'));
Object.assign(process.env, {
  ORBIS_HOME: path.join(tmp, 'home'), ORBIS_WORKSPACE: path.join(tmp, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(tmp, 'agent'), ORBIS_PROBE: '0', ORBIS_LESSON_REFLECT: '0',
});
process.once('exit', () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
globalThis.fetch = () => { throw new Error('离线测试禁止联网'); };

const { createStore } = await import('../src/store.js');
const { backupState, backupTime, checkState, restoreState } = await import('../src/state-guard.js');

const { createTaskRun } = await import('../src/tasks/task-run-factory.js');
const newDir = () => fs.mkdtempSync(path.join(tmp, 'data-'));
const stateFile = dir => path.join(dir, 'state.json');

function firstTask(store, room, bot) {
  const req = { requestId: 'rq_first', requesterId: 'local', fingerprint: 'fp_first' };
  const built = createTaskRun({
    ...req, id: 'tr_first', at: Date.now(), origin: { roomId: room.id },
    owner: { departmentId: room.id, leadBotId: bot.id },
    goal: { requirement: '生成日报', verification: [{ kind: 'expert', description: '核对摘要' }] },
  });
  assert.ok(built.ok, built.text);
  return store.taskRuns.acceptRequest({ ...req, build: () => built.taskRun });
}

await test('首次接单的主控、普通私聊和新部门都先落盘，跳过延迟保存也能冷启动', async () => {
  for (const target of ['chief', 'dm', 'group']) {
    const dir = newDir();
    const store = createStore({ dataDir: dir });
    try {
      const bot = target === 'chief' ? store.mainBot() : store.createBot({ name: '新成员', persona: '写报告' });
      const room = target === 'group'
        ? store.createGroup({ name: '新部门', botIds: [bot.id], leadBotId: bot.id }) : store.ensureDm(bot.id);
      const out = await firstTask(store, room, bot);
      assert.ok(out.ok && out.created, out.text);
      clearTimeout(store.saveTimer);
      assert.equal(checkState(dir).kind, 'ok', target);
      const fresh = createStore({ dataDir: dir });
      try {
        assert.equal(fresh.getBot(bot.id).name, bot.name);
        assert.equal(fresh.getRoom(room.id).leadBotId, bot.id);
        assert.equal(fresh.taskRuns.read('tr_first').taskRun.origin.roomId, room.id);
        assert.equal((await firstTask(fresh, room, bot)).created, false);
      } finally { fresh.dispose(); }
    } finally { store.dispose(); }
  }
});

await test('主状态首次写盘失败时不得接单，也不留下先于它的归属文件，修复后可原号重试', async () => {
  const dir = newDir();
  const store = createStore({ dataDir: dir });
  const bot = store.mainBot();
  const room = store.ensureDm(bot.id);
  const rename = fs.renameSync;
  const fail = mock.method(fs, 'renameSync', (from, to) => {
    if (to === stateFile(dir)) throw Object.assign(new Error('模拟设备错误'), { code: 'EIO' });
    return rename(from, to);
  });
  try {
    const out = await firstTask(store, room, bot);
    assert.equal(out.ok, false);
    assert.equal(out.code, 'write_failed');
    assert.equal(store.stateDirty, true);
    assert.equal(checkState(dir).kind, 'empty');
    assert.equal(store.taskRuns.listAll().taskRuns.length, 0);
    fail.mock.restore();
    assert.equal((await firstTask(store, room, bot)).created, true);
    assert.equal(checkState(dir).kind, 'ok');
  } finally { fail.mock.restore(); store.dispose(); }
});

await test('内存实例首次接单仍不建立目录', async () => {
  const dir = path.join(tmp, 'memory-data');
  const store = createStore({ dataDir: dir, memory: true });
  try {
    const bot = store.mainBot();
    assert.ok((await firstTask(store, store.ensureDm(bot.id), bot)).ok);
  } finally { store.dispose(); }
  assert.equal(fs.existsSync(dir), false);
});

/** 目录里每个文件的内容。对得上才算「什么都没动」。 */
function snapshot(dir) {
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
  return Object.fromEntries(files.map(entry => path.join(entry.parentPath, entry.name)).sort()
    .map(file => [path.relative(dir, file), fs.readFileSync(file).toString('base64')]));
}

/** 一份用过的数据：自建 Bot、会话、配对过的手机、聊天记录，启动成功后留了备份。 */
function used() {
  const dir = newDir();
  const store = createStore({ dataDir: dir });
  const bot = store.createBot({ name: '小满', persona: '写文案' });
  const room = store.createGroup({ name: '运营部', botIds: [bot.id] });
  store.appendMessage({ roomId: room.id, authorType: 'user', authorName: '我', text: '写三条标题' });
  store.setSessionFile(room.id, bot.id, path.join(dir, 'sessions', 's1.jsonl'));
  fs.writeFileSync(path.join(dir, 'sessions', 's1.jsonl'), '{}\n');
  const { token } = store.addDevice('我的手机');
  store.saveNow();
  backupState(dir);
  store.dispose();
  return { dir, bot, room, token, original: fs.readFileSync(stateFile(dir), 'utf8') };
}

const bump = text => JSON.stringify({ ...JSON.parse(text), version: 3 });
const SAMPLES = {
  写到一半: ['damaged', u => fs.writeFileSync(stateFile(u.dir), u.original.slice(0, 300))],
  '断电后变成 0 字节': ['damaged', u => fs.writeFileSync(stateFile(u.dir), '')],
  '断电后全是空字符': ['damaged', u => fs.writeFileSync(stateFile(u.dir), Buffer.alloc(u.original.length))],
  缺了房间表: ['damaged', u => fs.writeFileSync(stateFile(u.dir), '{"version":2,"bots":{}}')],
  设备表类型损坏: ['damaged', u => {
    fs.writeFileSync(stateFile(u.dir), JSON.stringify({ ...JSON.parse(u.original), devices: 'damaged' }));
  }],
  丢失: ['missing', u => fs.rmSync(stateFile(u.dir))],
  更新的版本写的: ['newer', u => fs.writeFileSync(stateFile(u.dir), bump(u.original))],
  被别的程序占用: ['locked', u => {
    const read = fs.readFileSync;
    return mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === stateFile(u.dir)) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return read(file, ...args);
    });
  }],
};

for (const [name, [problem, spoil]] of Object.entries(SAMPLES)) {
  await test(`${name}：拒绝启动，目录里的文件一个字节都不变；处理好以后数据都在`, () => {
    const u = used();
    const lock = spoil(u);
    const before = lock ? null : snapshot(u.dir);
    assert.throws(() => createStore({ dataDir: u.dir }), error => {
      assert.equal(error.code, 'STATE_UNUSABLE');
      assert.equal(error.details.problem, problem);
      assert.match(error.message, /state\.json/);
      return true;
    });
    if (lock) {
      lock.mock.restore();
      assert.equal(fs.readFileSync(stateFile(u.dir), 'utf8'), u.original);
    } else {
      assert.deepEqual(snapshot(u.dir), before);
      const damaged = fs.existsSync(stateFile(u.dir)) ? fs.readFileSync(stateFile(u.dir)) : null;
      const out = restoreState(u.dir);
      assert.equal(out.ok, true, out.text);
      if (damaged) assert.deepEqual(fs.readFileSync(out.kept), damaged, '换下来的原文件要留着');
      else assert.equal(out.kept, null);
    }

    const store = createStore({ dataDir: u.dir });
    assert.equal(store.getBot(u.bot.id)?.name, '小满');
    assert.equal(store.getRoom(u.room.id)?.name, '运营部');
    assert.ok(store.sessionFileFor(u.room.id, u.bot.id).endsWith('s1.jsonl'));
    assert.equal(store.findDeviceByToken(u.token)?.name, '我的手机', '手机不用重新配对');
    assert.equal(store.messages.get(u.room.id).at(-1).text, '写三条标题');
    store.dispose();
  });
}

await test('已有表类型错误或记录损坏时不能当成旧版本缺字段，原件与备份不动', () => {
  const u = used();
  const sample = JSON.parse(u.original);
  for (const [key, invalid] of [
    ['bots', { b: null }], ['rooms', { r: false }], ['devices', null], ['devices', []],
    ['devices', { phone: null }], ['devices', { phone: [] }], ['sessions', []],
    ['sessions', { 'r:b': {} }], ['memorySummaries', 'broken'],
    ['tasks', {}], ['automations', 'broken'], ['approvals', false],
    ['approvalGrants', null], ['archives', { r1: null }], ['botOverrides', {}], ['grants', 'broken'],
  ]) {
    fs.writeFileSync(stateFile(u.dir), JSON.stringify({ ...sample, [key]: invalid }));
    const before = snapshot(u.dir);
    assert.equal(checkState(u.dir).kind, 'damaged', key);
    assert.throws(() => createStore({ dataDir: u.dir }), { code: 'STATE_UNUSABLE' });
    assert.deepEqual(snapshot(u.dir), before);
  }
});

await test('备份时遇到损坏的设备表不覆盖上次正常的备份，也不能恢复损坏的副本', () => {
  const u = used();
  const damaged = JSON.stringify({ ...JSON.parse(u.original), devices: 'damaged' });
  fs.writeFileSync(stateFile(u.dir), damaged);
  const before = snapshot(u.dir);
  backupState(u.dir);
  assert.deepEqual(snapshot(u.dir), before);
  const file = path.join(u.dir, 'state-backup', 'state.v2.json');
  fs.writeFileSync(file, damaged);
  assert.equal(backupTime(u.dir), null);
  assert.equal(restoreState(u.dir).ok, false);
  assert.equal(fs.readFileSync(stateFile(u.dir), 'utf8'), damaged);
});

await test('旧版未写入可选表时照常加载，不要求重建已有的 Bot 与房间', () => {
  const u = used();
  const { version, bots, rooms } = JSON.parse(u.original);
  fs.writeFileSync(stateFile(u.dir), JSON.stringify({ version, bots, rooms }));
  const store = createStore({ dataDir: u.dir });
  assert.equal(store.getBot(u.bot.id).name, '小满');
  assert.equal(store.getRoom(u.room.id).name, '运营部');
  assert.deepEqual(Object.keys(store.state.devices), []);
  assert.deepEqual(store.state.sessions, {});
  store.dispose();
});

await test('真的是空目录才新建：密钥、证书、空目录和迁移标记不算用过', () => {
  const dir = newDir();
  for (const sub of ['rooms', 'sessions', 'taskruns', 'tls', 'workspace']) fs.mkdirSync(path.join(dir, sub));
  for (const file of ['secret.key', 'local-token', '.needs-migration.json', 'tls/cert.pem', 'workspace/a.md']) {
    fs.writeFileSync(path.join(dir, file), 'x');
  }
  assert.equal(checkState(dir).kind, 'empty');
  const store = createStore({ dataDir: dir });
  assert.equal(store.listBots().length, 1);
  store.dispose();
  assert.equal(checkState(dir).kind, 'ok');
});

await test('没有备份、或者备份自己也坏了：说清楚，不动原文件', () => {
  for (const spoilBackup of [dir => fs.rmSync(path.join(dir, 'state-backup'), { recursive: true }),
    dir => fs.writeFileSync(path.join(dir, 'state-backup', 'state.v2.json'), '{')]) {
    const u = used();
    fs.writeFileSync(stateFile(u.dir), '{');
    spoilBackup(u.dir);
    const before = snapshot(u.dir);
    assert.equal(backupTime(u.dir), null);
    assert.equal(restoreState(u.dir).ok, false);
    assert.deepEqual(snapshot(u.dir), before);
  }
});

await test('文件是好的就不恢复；编辑器加的 BOM 不算损坏', () => {
  const u = used();
  fs.writeFileSync(stateFile(u.dir), '\uFEFF' + u.original);
  assert.deepEqual(restoreState(u.dir), { ok: true, already: true });
  const store = createStore({ dataDir: u.dir });
  assert.equal(store.getBot(u.bot.id)?.name, '小满');
  store.dispose();
});

await test('备份从服务端启动成功后开始留，之后每小时最多更新一次；嵌入 SDK 时不多写文件', () => {
  const dir = newDir();
  let now = 1_000;
  const clock = mock.method(performance, 'now', () => now);
  try {
    const store = createStore({ dataDir: dir });
    const rename = name => { store.updateBot(store.mainBot().id, { name }); store.saveNow(); };
    const saved = () => Object.values(JSON.parse(fs.readFileSync(path.join(dir, 'state-backup', 'state.v2.json'), 'utf8')).bots)[0].name;
    rename('甲');
    now += 5 * 3_600_000;
    rename('乙');
    assert.ok(!fs.existsSync(path.join(dir, 'state-backup')));

    backupState(dir);
    assert.equal(saved(), '乙');
    now += 60_000;
    rename('丙');
    assert.equal(saved(), '乙', '一小时内不重复写');
    now += 3_600_000;
    rename('丁');
    assert.equal(saved(), '丁');
    store.dispose();
  } finally { clock.mock.restore(); }
});

await test('聊天记录文件坏了：新消息写进去之前，原文件先留一份', () => {
  const u = used();
  const file = path.join(u.dir, 'rooms', u.room.id + '.json');
  const broken = fs.readFileSync(file, 'utf8').slice(0, -10);
  fs.writeFileSync(file, broken);
  const store = createStore({ dataDir: u.dir });
  const kept = () => fs.readdirSync(path.dirname(file)).filter(name => name.includes('.bad-'));
  assert.deepEqual(kept(), [], '只是读一下，不动它');
  store.appendMessage({ roomId: u.room.id, authorType: 'user', authorName: '我', text: '还在吗' });
  store.saveNow();
  store.appendMessage({ roomId: u.room.id, authorType: 'user', authorName: '我', text: '在的' });
  store.saveNow();
  assert.equal(kept().length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), kept()[0]), 'utf8'), broken);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, 2);
  store.dispose();
});

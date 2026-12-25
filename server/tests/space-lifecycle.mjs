/** 空间的启停：真的主服务和子进程。不改个人数据，不留残余进程，停用的不会自己跑起来。 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { addModel, addSpace, client, dataDir, serve, sleep, stateOf, until, waitState } from './fixtures/space-lab.mjs';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidOf = async (owner, at) => (await owner.call('GET', at + '/health')).body.pid;

let server = await serve();
let me = client(server);
const model = await addModel(me);

async function restart() {
  await server.kill();
  server = await serve();
  me = client(server);
}

/** 个人空间的文件指纹。日志、统计和 state.json 单独核对。 */
function personalFiles() {
  const out = {};
  for (const entry of fs.readdirSync(dataDir, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    const name = path.relative(dataDir, file).replaceAll(path.sep, '/');
    if (entry.isFile() && !name.startsWith('spaces/') && name !== 'state.json') {
      out[name] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    }
  }
  return out;
}
const personalState = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));

let dev;
let ops;

test('S1 建空间、用空间不改个人的业务文件', async () => {
  await me.talk('', 'dm_chief', '个人先说一句');
  await until(() => fs.existsSync(path.join(dataDir, 'run-stats.json')), '个人这边的运行统计落盘');
  await sleep(1500);
  const files = personalFiles();
  const before = personalState();
  dev = await addSpace(me, '开发', model.slug);
  ops = await addSpace(me, '运营', model.slug);
  assert.match(await me.talk(ops.at, 'dm_chief', '运营说一句'), /运营说一句/);
  await sleep(1500);
  assert.deepEqual(personalFiles(), files);
  const after = personalState();
  const changed = Object.keys({ ...before, ...after }).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
  assert.deepEqual(changed.filter((key) => key !== 'adminAudit'), [], '只有管理记录会多');
  for (const space of [dev, ops]) {
    assert.equal(fs.existsSync(path.join(space.dir, 'data', 'local-token')), false, '子进程不签发本机凭据');
    assert.equal((await me.call('GET', space.at + '/api/state')).body.bots.filter((bot) => bot.role === 'main').length, 1);
  }
});

test('S3 杀子进程只影响它自己，过一秒自己回来', async () => {
  const [victim, other] = [await pidOf(me, dev.at), await pidOf(me, ops.at)];
  process.kill(victim, 'SIGKILL');
  await until(async () => (await stateOf(me, dev.id)).state !== 'running', '发现子进程没了');
  const during = await me.call('GET', dev.at + '/api/state');
  assert.equal(during.status, 503);
  assert.equal(during.body.code, 'SPACE_STARTING');
  assert.equal(await pidOf(me, ops.at), other, '另一个空间不受影响');
  await waitState(me, dev.id, 'running');
  assert.notEqual(await pidOf(me, dev.at), victim);
  assert.equal(await pidOf(me, ops.at), other);
});

test('S3 停用之后重启仍然停用，正常退出时存好数据', async () => {
  const pid = await pidOf(me, ops.at);
  const room = (await me.call('GET', ops.at + '/api/rooms/dm_chief/messages')).body.messages.length;
  assert.equal((await me.admin('POST', `/api/spaces/${ops.id}/stop`)).status, 200);
  await waitState(me, ops.id, 'stopped');
  assert.equal(alive(pid), false, '子进程已经退出');
  assert.equal((await me.call('GET', ops.at + '/api/state')).body.code, 'SPACE_STOPPED');
  await restart();
  await waitState(me, dev.id, 'running');
  assert.equal((await stateOf(me, ops.id)).state, 'stopped');
  await me.admin('POST', `/api/spaces/${ops.id}/start`);
  await waitState(me, ops.id, 'running');
  assert.equal((await me.call('GET', ops.at + '/api/rooms/dm_chief/messages')).body.messages.length, room);
});

test('S3 主服务被强杀，子进程跟着退出，马上重开也不会两个进程写同一份数据', async () => {
  const pids = [await pidOf(me, dev.at), await pidOf(me, ops.at)];
  // 退出的进程号很快会分给别的程序，所以从强杀起就盯着它有没有消失过，不看最后在不在
  const gone = [];
  const watching = pids.map((pid) => until(() => !alive(pid), '上一轮的子进程退出：' + pid).then(() => gone.push(pid)));
  await restart();
  for (const space of [dev, ops]) await waitState(me, space.id, 'running');
  assert.deepEqual(gone.toSorted(), pids.toSorted(), '新的能用之前，上一轮的都退了');
  await Promise.all(watching);
});

test('S3 模型已回复就能从盘上读到，立即强杀主服务、再恢复两次也不丢', async () => {
  const text = '确认交付后立即重启';
  const answer = await me.talk(dev.at, 'dm_chief', text);
  assert.match(answer, /确认交付后立即重启/);
  const history = path.join(dev.dir, 'data', 'rooms', 'dm_chief.json');
  const disk = fs.existsSync(history) ? JSON.parse(fs.readFileSync(history, 'utf8')) : [];
  for (let pass = 0; pass < 2; pass++) {
    await restart();
    await waitState(me, dev.id, 'running');
    const { messages } = (await me.call('GET', dev.at + '/api/rooms/dm_chief/messages')).body;
    assert.equal(messages.filter((m) => m.authorType === 'user' && m.text === text).length, 1);
    assert.equal(messages.filter((m) => m.authorType === 'bot' && m.status === 'done' && m.text === answer).length, 1);
  }
  assert.equal(disk.filter((m) => m.authorType === 'bot' && m.status === 'done' && m.text === answer).length, 1,
    '不能依赖主进程断开后还有时间保存消息');
});

test('S3 一时存不进去，答好的话照样送到，之后补存', async () => {
  const history = path.join(dev.dir, 'data', 'rooms', 'dm_chief.json');
  fs.rmSync(history, { force: true });
  fs.mkdirSync(history, { recursive: true }); // 同名的目录占着，存盘就会失败
  const answer = await me.talk(dev.at, 'dm_chief', '存不进去也要回答');
  assert.match(answer, /^收到：.*存不进去也要回答/);
  fs.rmdirSync(history);
  await me.admin('POST', `/api/spaces/${dev.id}/stop`);
  await waitState(me, dev.id, 'stopped');
  const saved = JSON.parse(fs.readFileSync(history, 'utf8'));
  assert.deepEqual(saved.filter((m) => m.text === answer).map((m) => m.status), ['done']);
});

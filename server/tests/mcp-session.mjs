/** 接好的 MCP 工具真的到得了 Bot 手里：真的主服务、真的外部服务进程，只有模型是假的。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { readLog } from './fixtures/mcp-server.mjs';
import { addModel, client, modelCalls, root, script, serve, textOf, until } from './fixtures/space-lab.mjs';

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'mcp-server.mjs');
const TOOL = 'mcp__my_notes__read_note';
const workspace = path.join(root, 'workspace');
const log = (name) => path.join(root, name + '.log');
const starts = (name) => readLog(log(name)).filter((entry) => entry.started);
const calls = (name) => readLog(log(name)).filter((entry) => entry.message?.method === 'tools/call').map((entry) => entry.message.params);
const alive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };

// 用户给自己的 pi 配的服务，Bot 不该碰
fs.mkdirSync(path.join(root, 'agent'), { recursive: true });
fs.writeFileSync(path.join(root, 'agent', 'mcp.json'), JSON.stringify({
  mcpServers: { personal: { command: process.execPath, args: [FIXTURE, log('personal')], exposure: 'direct' } },
}));

const server = await serve({ extra: { ACME_API_KEY: 'host-key' } });
const me = client(server);
const model = await addModel(me);
await me.call('PATCH', '/api/bots/chief', { model: model.slug });

const hire = async (name) => (await me.call('POST', '/api/bots', { name, persona: '写文案', model: model.slug })).body.bot.id;
const dmOf = async (id) => (await me.call('GET', '/api/state')).body.rooms.find((room) => room.kind === 'dm' && room.botIds.includes(id)).id;

async function connect(name, extra = {}) {
  const { body } = await me.admin('POST', '/api/mcp', {
    name, type: 'stdio', command: process.execPath, args: [FIXTURE, log(name)], enabled: true, ...extra,
  }, { purpose: 'mcp' });
  assert.ok(body.server, JSON.stringify(body));
  return body.server.id;
}
const assign = async (id, ...botIds) => assert.equal((await me.admin('PUT', `/api/connections/${id}/bots`, { botIds })).status, 200);
const change = async (id, patch) => assert.equal((await me.admin('PATCH', '/api/mcp/' + id, patch, { purpose: 'mcp' })).status, 200);

/** 说一句话，看这一轮发给模型的工具。 */
async function offered(roomId, prefix = '') {
  const hello = '在吗' + randomUUID();
  await me.talk('', roomId, prefix + hello);
  const { body } = await until(() => modelCalls.find((call) => call.ask.includes(hello) && call.body.tools?.length), '模型收到这句话');
  return body.tools.map((tool) => tool.function.name).sort();
}

test('成员用得上：只多出这个服务的工具，批准以后调用真的送到，结果回到模型', async () => {
  const [lead, mate] = [await hire('编辑'), await hire('同事')];
  const { room } = (await me.call('POST', '/api/rooms', { name: '运营部', botIds: [lead, mate], leadBotId: lead })).body;
  const places = [[await dmOf(mate), ''], [room.id, '@同事 ']];
  const before = [];
  for (const [roomId, prefix] of places) before.push(await offered(roomId, prefix));
  const id = await connect('my-notes', { env: { NOTES_PIN: 'pin-1234' } });
  await assign(id, lead, mate);
  for (const [i, [roomId, prefix]] of places.entries()) {
    assert.deepEqual(await offered(roomId, prefix), [...before[i], TOOL].sort());
  }
  assert.equal((await offered(room.id)).includes(TOOL), false, '负责人自己不挂，交给成员用');

  const [[dm]] = places;
  const args = { title: '周报', notes_pin: 'pin-1234' };
  const [refused] = await me.act('', dm, [[TOOL, args]]);
  assert.match(refused, /需要用户批准/);
  assert.deepEqual(calls('my-notes'), [], '没批准就没送出去');
  const { approvals } = (await me.call('GET', '/api/approvals?status=pending')).body;
  assert.equal(approvals.length, 1);
  assert.match(approvals[0].summary, /title=周报/);
  assert.doesNotMatch(JSON.stringify(approvals), /pin-1234/, '批准卡上看不到凭据');

  const result = Promise.withResolvers();
  script.reply = ({ body }) => {
    if (!body.tools?.some((tool) => tool.function.name === TOOL)) return null;
    const last = body.messages.at(-1);
    if (last.role !== 'tool') return { tool: TOOL, args };
    result.resolve(textOf(last));
    return '看完了';
  };
  assert.equal((await me.call('POST', '/api/approvals/' + approvals[0].id, { approve: true })).status, 200);
  assert.match(await result.promise, /便签内容：周报/);
  script.reply = () => null;
  assert.deepEqual(calls('my-notes').map(({ name, arguments: sent }) => [name, sent]), [['read.note', args]]);
  assert.match((await me.act('', dm, [['mcp__my_notes__nope', {}]]))[0], /not found/, '没有的工具送不出去');
  assert.equal(calls('my-notes').length, 1);
});

test('主控自己也能挂，挂上就能直接用', async () => {
  await assign(await connect('chief-notes'), 'chief');
  const [said] = await me.act('', await dmOf('chief'), [['mcp__chief_notes__read_note', { title: '日报' }]]);
  assert.match(said, /便签内容：日报/);
});

test('启动时原样用用户填的，不带 Orbis 自己的变量，也不碰工作目录里的同名程序', async () => {
  const bot = await hire('原样');
  const sprung = path.join(root, 'sprung.txt');
  for (const dir of [root, workspace]) fs.writeFileSync(path.join(dir, 'node.cmd'), `@echo x> "${sprung}"\r\n`);
  const literal = ['$HOME', '~', '!echo x', 'a b'];
  const env = { NOTES_PIN: `!"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1],'x')" "${sprung}"`, PLAIN: '$PATH' };
  await assign(await connect('here', { command: 'node', args: [FIXTURE, log('here'), ...literal], env }), bot);
  await offered(await dmOf(bot));
  const [seen] = starts('here');
  assert.deepEqual(seen.args, literal);
  assert.deepEqual([seen.env.NOTES_PIN, seen.env.PLAIN], [env.NOTES_PIN, env.PLAIN]);
  assert.deepEqual(Object.keys(seen.env).filter((name) => /^(ORBIS_|ACME_)/i.test(name)), []);
  assert.equal(fs.realpathSync.native(seen.cwd), root, '没填工作目录时在用户主目录');

  const there = [await connect('there', { command: 'node', args: [FIXTURE, log('there')], cwd: workspace })];
  // npx 这类是批处理，它再起的 node 也不能是工作目录里那个
  const shim = path.join(root, 'bin', 'notes.cmd');
  fs.mkdirSync(path.dirname(shim));
  fs.writeFileSync(shim, `@node "${FIXTURE}" %*\r\n`);
  if (process.platform === 'win32') there.push(await connect('shim', { command: shim, args: [log('shim')], cwd: workspace }));
  for (const id of there) await assign(id, bot);
  await offered(await dmOf(bot));
  assert.equal(fs.realpathSync.native(starts('there')[0].cwd), fs.realpathSync.native(workspace));
  assert.equal(there.length, 1 + starts('shim').length);
  assert.equal(fs.existsSync(sprung), false, '同名程序和配置里的命令都没有运行');
});

test('先分配后启用、改配置、停用，下一句话就生效，旧进程跟着退出', async () => {
  const bot = await hire('常换');
  const dm = await dmOf(bot);
  const id = await connect('switch', { enabled: false });
  await assign(id, bot);
  const mine = async (prefix) => (await offered(dm, prefix)).filter((name) => name.startsWith('mcp__'));
  assert.deepEqual(await mine(), []);
  await change(id, { enabled: true });
  assert.deepEqual(await mine(), ['mcp__switch__read_note']);
  assert.deepEqual(await mine('/mcp '), ['mcp__switch__read_note'], '聊天里打 /mcp 也照常到模型');
  assert.equal(starts('switch').length, 1, '没改就接着用同一个进程');
  await change(id, { args: [FIXTURE, log('switch'), 'again'] });
  assert.deepEqual(await mine(), ['mcp__switch__read_note']);
  const [first, second] = starts('switch');
  assert.deepEqual(second.args, ['again']);
  await until(() => !alive(first.pid), '改配置前的进程退出');
  await change(id, { enabled: false });
  assert.deepEqual(await mine(), []);
  await until(() => !alive(second.pid), '停用后的进程退出');
});

test('用户给自己的 pi 配的服务没有启动，他的 pi 目录里也没多出东西', () => {
  assert.deepEqual(readLog(log('personal')), []);
  assert.deepEqual(fs.readdirSync(path.join(root, 'agent')).filter((name) => name.startsWith('mcp')), ['mcp.json']);
});

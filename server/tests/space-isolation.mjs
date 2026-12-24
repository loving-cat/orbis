/** S6：两个空间同时跑完整协作，各埋一个标记。模型请求、磁盘、推送和下载里，自己的都在，没有对方的。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { addModel, addSpace, client, dataDir, modelCalls, script, serve, textOf, until } from './fixtures/space-lab.mjs';

// 每个空间用自己的模型组，看凭据就知道请求是谁发的。评审默认会换一家模型，这里不让它换。
const server = await serve({ extra: { ORBIS_MODEL_FALLBACK: 'off' } });
const me = client(server);
const spaces = [];
for (const name of ['开发', '运营']) {
  const model = await addModel(me, { name, apiKey: 'key-' + spaces.length });
  const space = await addSpace(me, name, model.slug);
  spaces.push({ ...space, key: 'Bearer key-' + spaces.length, mark: 'mark-' + randomUUID(), steps: [], reviewed: [] });
}

/** 假模型照着角色走完一件事：主控接单，负责人点名成员，成员写文件交付，评审读文件，主控汇总。 */
script.reply = ({ key, body, raw, ask }) => {
  const space = spaces.find((item) => item.key === key);
  const { mark, steps, reviewed, room } = space;
  const last = body.messages.at(-1);
  const tools = (body.tools ?? []).map((tool) => tool.function.name);
  const system = textOf(body.messages[0]);
  const file = mark + '.md';
  if (raw.includes('独立评审（Critic）通道规则')) {
    if (last.role !== 'tool') return { tool: 'read', args: { path: /^- (.+\.md)$/m.exec(ask)[1] } };
    reviewed.push([body.messages.at(-2).tool_calls[0].function.arguments, textOf(last)]);
    fs.rmSync(path.join(space.dir, 'workspace', file), { force: true }); // 原件没了，下一次评审只能读存档
    return JSON.stringify({ verdict: 'passed', summary: '看过了 ' + mark, defects: [] });
  }
  const role = tools.includes('accept_task') ? '主控' : ['负责人', '成员'].find((name) => system.includes(`${name}人设${mark}`));
  const first = !steps.includes(role);
  if (last.role === 'user' && (role === '主控' || tools.includes('task_report'))) steps.push(role);
  if (role === '主控' && ask.includes('请安排')) {
    return last.role === 'tool' ? '安排好了 ' + mark : { tool: 'accept_task', args: {
      kind: 'accept_task', routing: { type: 'existing', departmentId: room },
      goal: { requirement: '写一份说明 ' + mark, verification: [{ kind: 'expert', description: '讲清楚 ' + mark }] },
    } };
  }
  if (!tools.includes('task_report')) return null;
  if (role === '负责人' && first) return `@成员 请写一份说明 ${mark}，存成 ${file}`;
  if (role === '成员' && last.role === 'user') return { tool: 'write', args: { path: file, content: '正文 ' + mark } };
  return textOf(last).startsWith('报告已记录') ? `${role}交活了 ${mark}`
    : { tool: 'task_report', args: { phase: 'apply_completion', evidence: [{ ref: file }] } };
};

/** 目录里哪些文件带着这个标记。 */
function filesWith(dir, mark, skip = '') {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => !(skip && file.startsWith(skip)) && fs.readFileSync(file, 'latin1').includes(mark));
}

const file = async (at, id) => { const res = await me.call('GET', `${at}/api/files/${id}`); return [res.status, res.text]; };

test('两个空间同时把一件事做完，互相看不到', async () => {
  for (const space of spaces) {
    const hire = async (name) => (await me.call('POST', space.at + '/api/bots', { name, persona: `${name}人设${space.mark}` })).body.bot.id;
    const botIds = [await hire('负责人'), await hire('成员')];
    space.room = (await me.call('POST', space.at + '/api/rooms', { name: '部门', botIds, leadBotId: botIds[0] })).body.room.id;
    space.ws = me.socket(space.at + '/ws');
    await space.ws.wait((frame) => frame.t === 'hello', 'hello');
  }
  const home = me.socket('/ws');
  await Promise.all(spaces.map(async ({ at, mark, ws }) => {
    const sent = await fetch(`http://127.0.0.1:${server.port}${at}/api/uploads?name=brief.txt`, {
      method: 'POST', headers: { authorization: 'Bearer ' + server.token, 'x-orbis-client': 'test' }, body: '资料 ' + mark,
    });
    const { attachment } = await sent.json();
    ws.send(JSON.stringify({ t: 'send', roomId: 'dm_chief', text: '请安排 ' + mark, attachments: [attachment], clientId: 'c1', requestId: 'req_' + randomUUID() }));
  }));
  for (const { at, ws } of spaces) {
    await until(async () => (await me.call('GET', at + '/api/task-runs')).body.tasks.some((task) => !task.parentTaskId && task.state === 'completed'), '整件事做完');
    await ws.wait((frame) => frame.t === 'msg.done' && frame.msg.roomId === 'dm_chief' && frame.msg.text.startsWith('收到：'), '主控汇总');
  }

  for (const [index, mine] of spaces.entries()) {
    const other = spaces[1 - index];
    assert.deepEqual([...new Set(mine.steps)].sort(), ['主控', '成员', '负责人'].sort());
    assert.deepEqual(mine.reviewed.map(([, text]) => text), ['正文 ' + mine.mark, '正文 ' + mine.mark]);
    assert.ok(path.isAbsolute(JSON.parse(mine.reviewed[1][0]).path), '第二次评审读的是上传区里的存档');

    const asked = modelCalls.filter((call) => call.key === mine.key);
    assert.ok(asked.length > 8 && asked.some((call) => call.raw.includes(mine.mark)));
    assert.equal(asked.some((call) => call.raw.includes(other.mark)), false, '模型请求里没有对方的');

    const own = filesWith(mine.dir, mine.mark).map((name) => path.relative(mine.dir, name).split(path.sep).slice(0, 2).join('/'));
    for (const place of ['data/state.json', 'data/sessions', 'data/uploads']) assert.ok(own.includes(place), `${place} 里有自己的：${own}`);
    assert.deepEqual(filesWith(mine.dir, other.mark), [], '磁盘上没有对方的');
    assert.deepEqual(filesWith(dataDir, mine.mark, path.join(dataDir, 'spaces')), [], '也没有写进个人空间');

    assert.ok(JSON.stringify(mine.ws.frames).includes(mine.mark));
    assert.equal(JSON.stringify([other.ws.frames, home.frames]).includes(mine.mark), false, '推送只到自己的空间');
    const files = Object.keys(JSON.parse(fs.readFileSync(path.join(mine.dir, 'data', 'uploads.json'), 'utf8')));
    assert.ok(files.length >= 2, '用户发的和 Bot 交的');
    for (const id of files) {
      const [status, text] = await file(mine.at, id);
      assert.equal(status, 200);
      assert.ok(text.endsWith(mine.mark));
      for (const at of [other.at, '']) assert.equal((await file(at, id))[0], 404, '从别处下载不到');
    }
  }
});

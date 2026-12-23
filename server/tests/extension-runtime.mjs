/** 核心、实际子进程和扩展回连全链。仅对临时文件实施模拟发布，绝不连接外部平台。 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { root, workspace, origin, file, stopModel } from './fixtures/task-service-model.mjs';

const { store } = await import('../src/store.js');
const { createTaskHost } = await import('../src/bootstrap/task-host.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { createModelGroupStore } = await import('../src/model-groups.js');
const { createExtensionRuntime } = await import('../src/extensions/runtime.js');
const modelGroups = createModelGroupStore({ memory: true });
modelGroups.seedBuiltin({ id: 'mg_local', name: '测试', baseUrl: origin + '/v1', api: 'openai-completions',
  apiKey: 'fixture', models: ['fixture'] });
const runner = new PiRunner({ modelGroups, inheritHostProviders: false });
runner.memoryAutoDisabled = true;
await runner.init();
const taskHost = createTaskHost({ store, runner });
const host = createExtensionRuntime({ store, runner, taskHost, currentProxy: async () => '' });
runner.extensions = host;
const dir = path.join(root, 'package');
const secret = randomUUID();
const main = store.mainBot();
const room = store.ensureDm(main.id);
fs.mkdirSync(dir);
fs.writeFileSync(path.join(dir, 'orbis-extension.json'), JSON.stringify({
  id: 'demo', protocol: 1, name: '用例', version: '1.0.0', main: 'main.js', permissions: ['tasks'],
  tools: { submit: { title: '登记素材', effect: 'write' }, share: { title: '分享素材', effect: 'outbound' },
    peek: { title: '读取回执', effect: 'read' } },
  settings: { secret: { type: 'string', title: '服务凭据', secret: true } },
  actions: { share: { title: '分享素材' } },
}));
fs.writeFileSync(path.join(dir, 'main.js'), `
  import { defineExtension } from 'orbis-agent/extension';
  import fs from 'node:fs';
  import path from 'node:path';
  const tool = run => ({ description: '本地测试', input: { type: 'object' }, run });
  defineExtension({
    async start(ctx) {
      await ctx.status({state:'ok', message:'就绪'});
      ctx.log('只在启动时拿到', ctx.settings.secret);
      const previous = await ctx.actions.list();
      fs.writeFileSync(path.join(ctx.dataDir, 'seen.json'), JSON.stringify(previous));
    },
    tools: {
      share: tool(async (_, c) => {
        const f = path.join(c.exchangeDir, 'cover.txt');
        fs.writeFileSync(f, 'before-approval');
        return (await c.actions.submit({type:'share', key:'out-1', target:'演示站点', summary:'发布测试图片',
          payload:{body:'original'}, files:[f]})).id;
      }),
      submit: tool(async (_, c) => {
        const rooms = await c.tasks.rooms();
        return (await c.tasks.submit({key:'ext-1',title:'整理反馈',roomId:rooms[0].roomId,acceptance:['有结论']})).id;
      }),
      peek: { ...tool(async ({ id }, c) => {
        const view = await c.tasks.get(id);
        const item = view.result.files[0];
        return fs.readFileSync(item.path, 'utf8');
      }), description: '' },
    },
    actions: { share: { async execute(action,c) {
      const value = fs.readFileSync(action.files[0], 'utf8');
      fs.appendFileSync(path.join(c.dataDir, 'sent.txt'), action.payload.body + '/' + value);
      return {status:'done', url:'https://example.org/receipt'};
    } } },
    event(e,c){ fs.appendFileSync(path.join(c.dataDir,'events.txt'), e.type+' '+e.id+'\\n'); }
  });
`);
const data = path.join(store.dataDir, 'extension-data', 'demo');
// 数据目录和工作目录故意不换算，CI 上它们是短路径或经过链接。扩展拿到的交换目录则是真实路径。
const cover = path.join(fs.realpathSync.native(workspace), '_extensions', 'demo', 'cover.txt');
async function eventually(read) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (read()) return;
    await sleep(20);
  }
  assert.fail('等待扩展事件超时');
}

await test('安装后任务与动作可分别回连核心，批准内容不会随原件修改，停用后不再可调用', async () => {
  await host.start();
  const empty = host.bind({ roomId: room.id, botId: main.id, isChief: true });
  assert.equal(empty.guide, '');
  assert.deepEqual(empty.tools, []);
  await host.install(dir, { enabled: true, botIds: [main.id], rooms: [room.id], settings: { secret } });
  assert.equal(empty.current(), false);
  assert.ok(!JSON.stringify(host.get('demo')).includes(secret));
  const active = host.bind({ roomId: room.id, botId: main.id, isChief: true });
  assert.equal(active.tools.length, 3);
  assert.equal(active.tools.find(t => t.name.endsWith('__peek')).description, '用例 · 读取回执');
  const content = active.tools.map(t => t.name + t.description + JSON.stringify(t.parameters)).join('');
  const chinese = (content.match(/[㐀-鿿豈-﫿＀-￯　-〿]/g) ?? []).length;
  const expected = Math.ceil(chinese + (content.length - chinese) / 4);
  assert.equal(host.get('demo').toolTokens, expected);
  assert.equal(host.list()[0].toolTokens, expected);
  assert.deepEqual([main.id, 'bot_other'].map(id => host.canUse('demo', id)), [true, false]);
  const use = (name, params = {}) => active.tools.find(t => t.name === 'ext__demo__' + name).execute(name, params);
  store.updatePolicy({ dangerous: 'allow' });
  const task = await use('submit');
  assert.ok(!task.isError, JSON.stringify(task));
  const id = task.content[0].text;
  await taskHost.runtime.idle();
  const job = store.taskRuns.read(id).taskRun;
  assert.equal(job.request.requesterId, 'ext_demo');
  assert.equal(job.state, 'completed');
  const result = await use('peek', { id });
  assert.equal(result.content[0].text, fs.readFileSync(path.join(workspace, file),'utf8'));
  const response = await use('share');
  assert.ok(!response.isError, JSON.stringify(response));
  const actionId = response.content[0].text;
  const records = host.ledger('demo');
  assert.equal(records.get(actionId).roomId, room.id);
  assert.equal(records.get(actionId).status, 'pending');
  const sent = path.join(data, 'sent.txt');
  assert.ok(!fs.existsSync(sent));
  fs.writeFileSync(path.join(workspace, '_extensions', 'demo','cover.txt'), 'after-approval');
  store.setDesktopSettings({ allowLocalApproval: false });
  assert.throws(() => records.decide(actionId, 'approve', { channel: 'local' }));
  records.decide(actionId, 'approve', { channel: 'device' });
  await eventually(() => records.get(actionId).status === 'done');
  assert.equal(fs.readFileSync(sent,'utf8'), 'original/before-approval');
  const events = path.join(data,'events.txt');
  await eventually(() => fs.existsSync(events) && ['action.changed ' + actionId, 'task.changed ' + id]
    .every(text => fs.readFileSync(events, 'utf8').includes(text)));
  const cards = store.listMessages(room.id).filter(m => m.meta?.extensionActionId === actionId);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].meta.status, 'done');
  assert.ok(!JSON.stringify(cards).includes(secret));
  assert.equal(JSON.stringify(host.list()).includes(secret), false);
  // 旧版进程恢复后，已经批准的排期与监听也必须恢复。
  const future = records.submit({ type: 'share', key: 'out-2', target: '本机', summary: '回滚验证',
    payload: { body: 'resumed' }, files: [cover],
    runAt: Date.now() + 1000 });
  records.decide(future.id, 'approve', { channel: 'device' });
  const manifestPath = path.join(dir, 'orbis-extension.json');
  const updated = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const working = fs.readFileSync(path.join(dir, 'main.js'), 'utf8');
  fs.writeFileSync(manifestPath, JSON.stringify({ ...updated, version: '1.0.1' }));
  fs.writeFileSync(path.join(dir, 'main.js'), 'throw Error("upgrade intentionally failed");');
  await assert.rejects(host.install(dir));
  assert.equal(host.get('demo').version, '1.0.0');
  assert.equal(host.get('demo').status, 'running');
  await eventually(() => host.ledger('demo').get(future.id).status === 'done');
  assert.equal(fs.readFileSync(sent, 'utf8'), 'original/before-approvalresumed/after-approval');
  await host.disable('demo');
  assert.equal(host.canUse('demo', main.id), false);
  assert.equal(active.current(), false);
  assert.ok((await use('share')).isError);
  await host.enable('demo');
  assert.equal(host.ledger('demo').get(actionId).status, 'done');
  await host.disable('demo');
  assert.equal(host.ledger('demo').get(actionId).status, 'done');
  await host.enable('demo');

  // 加额度、装权限没变的更新都不影响已批准的排期。换凭据后要重新确认，不会用新账号直接发出。
  const plan = (key, wait) => {
    const item = host.ledger('demo').submit({ type: 'share', key, target: '本机', summary: '排期 ' + key,
      payload: { body: key }, runAt: Date.now() + wait, files: [cover] },
    { roomId: room.id });
    return host.ledger('demo').decide(item.id, 'approve', { channel: 'device' }).id;
  };
  const kept = plan('kept', 1500), rotated = plan('rotated', 4000);
  await host.configure('demo', { maxOpen: 5 });
  fs.writeFileSync(manifestPath, JSON.stringify({ ...updated, version: '1.0.2' }));
  fs.writeFileSync(path.join(dir, 'main.js'), working);
  await host.install(dir);
  assert.equal(host.get('demo').version, '1.0.2');
  await eventually(() => host.ledger('demo').get(kept).status === 'done');
  assert.ok(fs.readFileSync(sent, 'utf8').endsWith('kept/after-approval'));
  await host.configure('demo', { settings: { secret: randomUUID() } });
  await eventually(() => host.ledger('demo').get(rotated).status === 'pending');
  const card = store.listMessages(room.id).find(m => m.meta?.extensionActionId === rotated);
  assert.equal(card.meta.status, 'pending');
  assert.match(card.text, /待批准[\s\S]*重新确认/);
  const seen = () => JSON.parse(fs.readFileSync(path.join(data, 'seen.json'), 'utf8')).map(a => a.key).sort();
  assert.deepEqual(seen(), ['kept', 'out-1', 'out-2', 'rotated'], '改设置后仍能查到自己提交过的动作');
  const before = fs.readFileSync(sent, 'utf8');
  await host.uninstall('demo');
  await host.install(dir, { enabled: true, botIds: [main.id], settings: { secret } });
  assert.deepEqual(seen(), [], '重装后的扩展不能读取之前安装的动作');
  await host.uninstall('demo');
  assert.equal(fs.readFileSync(sent, 'utf8'), before);
  assert.equal(host.list().length, 0);
}).finally(async () => {
  await host.close();
  taskHost.dispose();
  runner.disposeAll();
  stopModel();
  store.dispose();
});

/**
 * 客户端用例连的真主机：真的主服务，加上运营、开发两个空间。运营装着素材库，模型和分享平台是本机替身。
 *
 * 由 `app/test/space_live_test.dart` 启动。标准输入一行一个 JSON 命令，做完答一行 `@` 开头的 JSON。
 * 输入关了就停掉所有进程、删掉临时目录。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test, { after } from 'node:test';

import { addModel, addSpace, client, dataDir, script, serve } from './space-lab.mjs';

const say = (value) => process.stdout.write(`\n@${JSON.stringify(value)}\n`);

/** 分享平台：收到什么就记下来，回执说发好了。 */
const posts = [];
const platform = http.createServer(async (req, res) => {
  let raw = '';
  for await (const part of req) raw += part;
  if (req.method === 'POST') posts.push(JSON.parse(raw));
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ...posts.at(-1), status: 'done', key: path.posix.basename(req.url) }));
});
await new Promise((resolve) => platform.listen(0, '127.0.0.1', resolve));
after(() => { platform.close(); platform.closeAllConnections(); });

const held = [];
/** 含「慢慢答」的话先不答，等 `release`。 */
script.reply = ({ ask }) => (ask.includes('慢慢答') ? new Promise((resolve) => { held.push(resolve); }) : null);

test('等客户端的命令', async () => {
  const server = await serve();
  const me = client(server);
  const model = await addModel(me);
  const [ops, dev] = await Promise.all([addSpace(me, '运营', model.slug), addSpace(me, '开发', model.slug)]);

  const manage = async (method, route, body) => {
    const res = await me.admin(method, '/api/extensions' + route, body, { purpose: 'mcp', at: ops.at });
    assert.equal(res.status, 200, res.text);
  };
  const folder = path.join(ops.dir, 'workspace', 'assets');
  fs.mkdirSync(folder);
  await manage('POST', '/install', { source: path.resolve(import.meta.dirname, '../../examples/extensions/asset-library') });
  await manage('PATCH', '/asset-library', { botIds: ['chief'], settings: { folder, platform: `http://127.0.0.1:${platform.address().port}` } });
  await manage('POST', '/asset-library/enable', {});
  await me.talk('', 'dm_chief', '早上说的');

  const commands = {
    release: () => { for (const answer of held.splice(0)) answer('慢慢答完了'); },
    /** 运营的主控登记一件素材并提交分享，等用户批准。 */
    share: async ({ id }) => {
      const before = script.reply;
      try {
        await me.act(ops.at, 'dm_chief', [
          ['ext__asset-library__add', { id, title: '春季海报', category: '春季' }], ['ext__asset-library__share', { id, key: 'post-' + id }],
        ]);
      } finally { script.reply = before; }
    },
    posts: () => posts.map((post) => post.text),
  };
  say({ url: `http://127.0.0.1:${server.port}`, dataDir, ops: ops.id, dev: dev.id, model: model.slug });
  for await (const line of createInterface({ input: process.stdin })) {
    const { name, ...args } = JSON.parse(line);
    try { say({ ok: await commands[name](args) ?? null }); } catch (error) { say({ error: String(error?.stack ?? error) }); }
  }
});

/**
 * 后台浏览器起来以后，要连上一个真能用的网页。
 *   node tests/browser-attach.mjs
 *
 * 前几条用本机假的调试端口；最后一条真起一个 Chrome（不联网），机器上没有就跳过。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { attachPage, closeHeadless, listHeadless, locateBrowser, openHeadless } from '../src/headless-browser.js';

/** 假的调试端口：`lists` 是每次看清单依次返回的内容，看完了停在最后一份；编号带 gone 的连不上。 */
async function devtools(t, lists) {
  const asked = [];
  const wss = new WebSocketServer({ noServer: true });
  const target = ([type, id]) => ({ type, id, webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/page/${id}` });
  const server = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    if (req.url === '/json/version') return res.end('{"Browser":"假的"}');
    if (req.url === '/json/list') return res.end(JSON.stringify((lists.length > 1 ? lists.shift() : lists[0]).map(target)));
    if (req.method !== 'PUT') return res.writeHead(405).end();
    return res.end(JSON.stringify(target(['page', 'mine'])));
  });
  server.on('upgrade', (req, socket, head) => {
    const id = req.url.split('/').at(-1);
    if (id.includes('gone')) return socket.end('HTTP/1.1 500 Internal Server Error\r\n\r\n');
    wss.handleUpgrade(req, socket, head, () => {});
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const session = { port: server.address().port };
  t.after(() => { session.page?.close(); for (const one of wss.clients) one.terminate(); server.close(); server.closeAllConnections(); });
  return { session, asked };
}
const connectedTo = (session) => session.page.wsUrl.split('/').at(-1);

test('清单里的网页连上去已经没了：接着看清单，连还在的那个', async (t) => {
  const { session } = await devtools(t, [[['page', 'gone']], [['page', 'gone']], [['page', 'kept']]]);
  assert.equal(await attachPage(session), null);
  assert.equal(connectedTo(session), 'kept');
  assert.equal(session.browserVersion, '假的');
});

test('只有选择用户的窗口、插件和内部页面：不去连它们，自己开一个', async (t) => {
  const { session, asked } = await devtools(t, [[['browser_ui', 'picker'], ['service_worker', 'extension'], ['other', 'flash']]]);
  assert.equal(await attachPage(session, { pageMs: 2000 }), null);
  assert.equal(connectedTo(session), 'mine');
  assert.equal(asked.at(-1), 'PUT /json/new?about:blank');
});

test('一直连不上：说清楚原因，不抛错', async (t) => {
  const { session } = await devtools(t, [[['page', 'gone']]]);
  const failed = await attachPage(session, { pageMs: 400 });
  assert.equal(failed.code, 'no_target');
  assert.match(failed.text, /500/);
  assert.equal(session.page, undefined);
});

test('★ 后台浏览器用自己的空资料目录：用户 Chrome 资料里的文件不会被带过去', async (t) => {
  // macOS 上换了家目录，Chrome 会找不到钥匙串
  if (process.platform === 'darwin' || !locateBrowser().ok) return t.skip('没有能用编造资料启动的 Chrome');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-users-'));
  const before = { LOCALAPPDATA: process.env.LOCALAPPDATA, HOME: process.env.HOME };
  const key = 'own-profile';
  t.after(async () => {
    for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await closeHeadless({ key });
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  // 编造的浏览器资料，里面放一个标记文件。不碰这台电脑上真的那份
  const source = path.join(home, process.platform === 'win32' ? 'Google/Chrome/User Data' : '.config/google-chrome');
  fs.mkdirSync(path.join(source, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(source, 'Local State'), JSON.stringify({ profile: {
    info_cache: Object.fromEntries(['Default', 'Profile 1', 'Profile 2'].map((id) => [id, { name: id, active_time: Date.now() / 1000 }])),
    last_used: 'Profile 2', last_active_profiles: ['Profile 2'], picker_shown: true,
  } }));
  fs.writeFileSync(path.join(source, 'Default', 'Preferences'), '{}');
  fs.writeFileSync(path.join(source, 'Default', 'OrbisMarker.txt'), 'marker');
  Object.assign(process.env, { LOCALAPPDATA: home, HOME: home });

  const opened = await openHeadless({ key, dataDir: path.join(home, 'data') });
  assert.equal(opened.ok, true, opened.text);
  const own = opened.session.profileDir;
  assert.equal(path.dirname(own), path.join(home, 'data', 'island-login'), '资料目录落在数据目录下');
  assert.notEqual(own, source, '用的不是用户正在用的那份');
  assert.equal(fs.existsSync(path.join(own, 'Default', 'OrbisMarker.txt')), false, '用户资料里的文件没被复制过来');
  await opened.session.navigate('data:text/html,<title>ready</title>');
  assert.equal(await opened.session.evaluate('document.title'), 'ready');
  await closeHeadless({ key });
  assert.equal(fs.existsSync(own), false, '关掉以后资料目录要删掉');
  assert.ok(!listHeadless().some((one) => one.key === key));
});

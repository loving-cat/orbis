/** 停用、改开关重载和父进程退出，入口都要先封。验证时只阻塞测试进程的收尾，不延长产品超时。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { addModel, addSpace, client, modelCalls, root, serve, sleep, until, waitState } from './fixtures/space-lab.mjs';

const entry = path.join(root, 'shutdown-lab.mjs');
const gate = path.join(root, 'hold');
const reached = path.join(root, 'arrived');
const quit = path.join(root, 'quit');
const prelude = path.join(root, 'before-child.mjs');
const original = new URL('../src/index.js', import.meta.url).href;
// 在子进程已收到停止、还没退出时，给客户端一个确定的窗口再投递。
// Windows 的 process.kill(SIGTERM) 直接强杀，父进程改由自己的事件循环触发正常收尾。
fs.writeFileSync(prelude, `
  import fs from 'node:fs';
  if (process.send) process.prependOnceListener('SIGTERM', () => {
    const gate = ${JSON.stringify(gate)};
    if (!fs.existsSync(gate)) return;
    fs.writeFileSync(${JSON.stringify(reached)}, '1');
    const waiter = new Int32Array(new SharedArrayBuffer(4));
    const end = performance.now() + 5000;
    while (fs.existsSync(gate) && performance.now() < end) Atomics.wait(waiter, 0, 0, 10);
  });
`);
fs.writeFileSync(entry, `
  import fs from 'node:fs';
  process.execArgv.push('--import=' + ${JSON.stringify(pathToFileURL(prelude).href)});
  await import(${JSON.stringify(original)});
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(quit)})) {
      clearInterval(timer);
      process.emit('SIGTERM');
    }
  }, 10);
  timer.unref();
`);

/** 正文只传一半。另一半要等空间已经进入收尾后才到。 */
async function sending(server, at, text) {
  const body = JSON.stringify({ text, requestId: 'req_' + text });
  const linked = Promise.withResolvers();
  const request = http.request({
    hostname: '127.0.0.1', port: server.port, method: 'POST', path: at + '/api/rooms/dm_chief/send',
    headers: { authorization: 'Bearer ' + server.token, 'x-orbis-client': 'test',
      'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
  });
  const result = new Promise((resolve) => {
    request.on('response', res => { res.resume(); resolve(res.statusCode); });
    request.on('error', () => resolve(0));
    request.on('close', () => resolve(0));
  });
  request.write(body.slice(0, -1), linked.resolve);
  await linked.promise;
  return { finish: () => request.end('}'), result };
}

const history = async (owner, space) => (await owner.call('GET', space.at + '/api/rooms/dm_chief/messages')).body.messages;

let server = await serve({ entry });
let owner = client(server);
const model = await addModel(owner);
const other = await addSpace(owner, '对照', model.slug);
const peer = owner.socket(other.at + '/ws');
await peer.wait(e => e.t === 'hello', '对照空间连上');

for (const mode of ['stop', 'reload', 'exit']) {
  test('收尾前断开旧的长连接和未完成上传，保留已成功的回复：' + mode, async () => {
    const space = await addSpace(owner, mode, model.slug);
    const route = '/api/spaces/' + space.id;
    const ws = owner.socket(space.at + '/ws');
    await ws.wait(e => e.t === 'hello', '已连接');
    const accepted = 'before_' + mode;
    ws.send(JSON.stringify({ t: 'send', roomId: 'dm_chief', text: accepted, requestId: 'req_' + accepted, clientId: accepted }));
    const answer = await ws.wait(e => e.t === 'msg.done' && e.msg?.authorType === 'bot', '已答复');
    await ws.wait(e => e.t === 'request.result' && e.kind === 'answer', '成功回执');
    const late = 'after_' + mode;
    const upload = await sending(server, space.at, 'http_' + late);
    // 后发的 ping 能返回，证明不是客户端还没发出请求或子进程已经先退了。
    ws.send(JSON.stringify({ t: 'ping', ts: 1 }));
    await ws.wait(e => e.t === 'pong', '停用前连通');
    fs.writeFileSync(gate, '1');
    let blocked;
    try {
      if (mode === 'stop') assert.equal((await owner.admin('POST', route + '/stop')).status, 200);
      if (mode === 'reload') assert.equal((await owner.admin('PATCH', route, { commands: true })).status, 200);
      if (mode === 'exit') fs.writeFileSync(quit, '1');
      await until(() => fs.existsSync(reached), '正在收尾');
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ t: 'send', roomId: 'dm_chief', text: late, clientId: late, requestId: 'req_' + late }));
      }
      upload.finish();
      blocked = await Promise.race([ws.ended.then(() => true), sleep(500).then(() => false)]);
      if (mode !== 'exit') {
        peer.send(JSON.stringify({ t: 'ping', ts: mode }));
        await peer.wait(e => e.t === 'pong' && e.ts === mode, '同一设备的其他空间照常工作');
      }
    } finally {
      fs.unlinkSync(gate);
      fs.rmSync(reached, { force: true });
    }
    await ws.ended;
    if (mode === 'stop') {
      await waitState(owner, space.id, 'stopped');
      await owner.admin('POST', route + '/start');
    } else if (mode === 'exit') {
      await server.exited;
      fs.unlinkSync(quit);
      server = await serve({ entry });
      owner = client(server);
    }
    await waitState(owner, space.id, 'running');
    const reply = await upload.result;
    assert.ok(reply === 0 || reply >= 400, '在途请求不能成功：' + reply);
    assert.equal(modelCalls.filter(c => c.ask.includes(late)).length, 0, '之后的消息没有进入模型');
    assert.equal(blocked, true, '尚未退出就要断开该空间旧的 WS');
    assert.ok(!ws.frames.some(e => (e.t === 'ack' && e.clientId === late) || (e.t === 'request.result' && e.requestId === 'req_' + late)));
    for (let round = 0; round < 2; round++) {
      const messages = await history(owner, space);
      assert.deepEqual(messages.filter(m => m.text.includes(accepted)).map(m => m.text), [accepted, answer.msg.text]);
      assert.ok(!messages.some(m => m.text.includes(late)));
      if (!round) {
        await owner.admin('POST', route + '/stop');
        await waitState(owner, space.id, 'stopped');
        await owner.admin('POST', route + '/start');
        await waitState(owner, space.id, 'running');
      }
    }
    await owner.admin('POST', route + '/stop');
    await waitState(owner, space.id, 'stopped');
  });
}

// 父进程验证登记并回信之前，目录可能被移走。Windows 和 POSIX 均只移动自建测试目录。
// 直接控制真实子进程的 IPC，确保在 prepared 和 activate 之间发生，不能靠固定延迟碰运气。
test('准备完成到允许启动之间丢失数据，禁止重新建空白空间', async () => {
  const home = path.join(root, 'activation-check');
  const data = path.join(home, 'data');
  const workspace = path.join(home, 'workspace');
  const agent = path.join(home, 'agent');
  for (const dir of [data, workspace, agent]) fs.mkdirSync(dir, { recursive: true });
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    ['SYSTEMROOT', 'PATH', 'WINDIR', 'PATHEXT', 'COMSPEC'].includes(key.toUpperCase())));
  const child = fork(new URL('../src/space-main.js', import.meta.url), [], {
    cwd: home, execArgv: [], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...clean, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, XDG_DATA_HOME: home,
      TMP: home, TEMP: home, TMPDIR: home, ORBIS_HOME: data, PI_CODING_AGENT_DIR: agent, ORBIS_WORKSPACE: workspace,
      ORBIS_HOST: '127.0.0.1', ORBIS_PORT: '0', ORBIS_PROBE: '0', ORBIS_TLS: '0', ORBIS_DISCOVERY: '0' },
  });
  const events = [];
  let diagnostic = '';
  for (const pipe of [child.stdout, child.stderr]) pipe.setEncoding('utf8').on('data', text => { diagnostic = (diagnostic + text).slice(-800); });
  const gone = new Promise(resolve => child.once('exit', resolve));
  child.on('message', msg => events.push(msg));
  try {
    child.send({ t: 'init', id: 's1234567890', initialized: false, groups: [], health: {}, tls: null, secret: randomUUID() });
    await until(() => events.some(m => m.t === 'prepared'), '空间准备完成');
    const moved = path.join(home, 'original');
    const before = fs.readFileSync(path.join(data, 'state.json'));
    fs.renameSync(data, moved);
    child.send({ t: 'activate' });
    const result = await until(() => {
      assert.equal(child.exitCode, null, diagnostic);
      return events.find(m => ['ready', 'problem', 'failed'].includes(m.t));
    }, '准备后复查');
    assert.deepEqual([result.t, result.problem], ['problem', 'missing']);
    assert.equal(fs.existsSync(data), false, '目录缺失不能重新创建空间');
    assert.ok(fs.readFileSync(path.join(moved, 'state.json')).equals(before));
  } finally {
    if (child.connected) child.send({ t: 'stop' });
    if (await Promise.race([gone, new Promise(resolve => setTimeout(resolve, 5000, 'late').unref())]) === 'late') child.kill('SIGKILL');
    await gone;
  }
});

/** 扩展宿主回归。真实 MCP、隔离目录、回环代理与测试 API，禁止调用真实平台。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { permissionArgs as buildPermissions } from '../src/extensions/manifest.js';

const worker = process.argv[2] === 'lifecycle-child';
// Windows 的 TEMP 常是 8.3 短名，macOS 的 /var 是链接。扩展按真实路径授权，测试也要用真实路径去读。
const root = worker ? process.argv[3] : fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-host-')));
Object.assign(process.env, {
  ORBIS_HOME: path.join(root, 'host'), ORBIS_WORKSPACE: path.join(root, 'work'),
  ORBIS_PROBE: '0', HOME: root, USERPROFILE: root, LOCALAPPDATA: root,
  PI_CODING_AGENT_DIR: path.join(root, 'agent'), ORBIS_SECRET_KEY: randomUUID(),
});
const secret = randomUUID();
const names = ['echo', 'probe', 'long', 'crash', 'share', 'sleep', 'outbound', 'stats', 'exit', 'permissions', 'invalid', 'error'];
const fixtureSource = `
import { defineExtension } from 'orbis-agent/extension';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
function tool(run) { return { description: '检查', input: { type: 'object' }, run }; }
let events = 0;
defineExtension({
  async start(ctx) {
    console.log('boot', ctx.settings.secret);
    if (ctx.settings.crash) process.exit(42);
    if (ctx.settings.hold) await new Promise(() => {});
    if (ctx.settings.child) {
      const proc = spawn(process.execPath, ['-e', 'setInterval(()=>{},2000)'], { stdio: 'ignore', windowsHide: true });
      fs.writeFileSync(path.join(ctx.dataDir, 'pid'), String(proc.pid));
    }
  },
  tools: {
    echo: tool(async ({ delay }, ctx) => {
      await new Promise(r => setTimeout(r, delay));
      return ctx.caller;
    }),
    probe: tool((p, ctx) => {
      process.stderr.write(ctx.settings.secret.slice(0, 10));
      process.stderr.write(ctx.settings.secret.slice(10) + '\\n');
      return { value: ctx.settings.secret, env: Object.values(process.env), loaded: process.permission !== undefined };
    }),
    long: tool((p, ctx) => '头' + '大'.repeat(16000) + ctx.settings.secret + '尾'),
    crash: tool(() => process.exit(91)),
    exit: tool(() => process.exit(92)),
    share: tool(async (p, ctx) => ctx.actions.submit({ key: 'share', type: 'share' })),
    outbound: tool(async (p, ctx) => (await fetch('http://mock-host.invalid/example')).text()),
    sleep: tool(async (p, ctx) => {
      await new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }));
      fs.writeFileSync(path.join(ctx.dataDir, 'cancelled'), 'ok');
      return 'late';
    }),
    permissions: tool((p, ctx) => {
      try { fs.readFileSync(p.path); return 'read'; } catch (err) { return err.code; }
    }),
    stats: tool(async (p, ctx) => ({ events, rooms: await ctx.tasks.rooms() })),
    hidden: tool(() => 'not declared'),
    invalid: tool(() => ({ content: [{type: 'image', mimeType: 'image/png', data: '!!'}] })),
    error: tool((p, ctx) => { throw Error('失败 ' + ctx.settings.secret); }),
  },
  actions: { share: {
    async execute(action, ctx) {
      if (action.key === 'bad') return { status: 'passed' };
      if (action.key === 'bad-kind') return { status: 'failed', retryable: true, message: {} };
      return { status: 'done', url: 'https://example.invalid/' + action.key };
    },
    async check(action) { return action.key === 'plain' ? 'not_done' : { status: 'not_done' }; },
  } },
  event() { events++; },
});
`;

function fixture(id, settings = {}) {
  const packageDir = path.join(root, 'pkgs', id);
  const dataDir = path.join(root, 'data', id);
  const exchangeDir = path.join(root, 'workspace', '_extensions', id);
  for (const dir of [packageDir, dataDir, exchangeDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'main.js'), fixtureSource);
  const manifest = {
    protocol: 1, id, version: '1.0.0', name: '测试', main: 'main.js', settings: { secret: { secret: true } },
    permissions: ['tasks'], actions: { share: { title: '分享' } },
    tools: Object.fromEntries(names.map(name => [name, { title: name, effect: 'read' }])),
  };
  if (settings.child) manifest.permissions.push('processes');
  // 真实回环和代理请求必须走生产参数生成器，避免在新 Node 下漏掉网络权限。
  const permissionArgs = buildPermissions({
    manifest, readRoots: [packageDir, dataDir, exchangeDir], writeRoots: [dataDir, exchangeDir],
    snapshotDir: path.join(root, 'snapshots', id),
  });
  return { id, manifest, version: manifest.version, packageDir, dataDir, exchangeDir, permissionArgs, enabled: true,
    settings: { secret, ...settings }, secretKeys: ['secret'], botIds: ['one', 'two'], rooms: ['room1'], revision: 1 };
}
const caller = id => ({ botId: id, botName: 'Test', roomId: 'room1', taskRunId: null, callId: 'call-' + id });
const logs = [], states = [], tokens = [], revoked = [];
const listening = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
};
const observations = [];
const api = http.createServer((req, res) => {
  observations.push({ url: req.url, auth: req.headers.authorization, call: req.headers['x-orbis-call'] });
  req.resume();
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(req.url.endsWith('/rooms') ? [{ roomId: 'r' }] : { id: 'a1' }));
});
const apiUrl = await listening(api) + '/api/ext/v1';
const proxy = http.createServer((req, res) => {
  observations.push({ proxy: req.url });
  res.end('mock proxy');
});
// 兼容内置 fetch 以 CONNECT 建通道的版本。只返回本地固定文本，不真正转发请求。
proxy.on('connect', (req, socket) => {
  observations.push({ proxy: req.url });
  socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nmock proxy'));
});
const proxyUrl = await listening(proxy);
const { createExtensionHost } = await import('../src/extensions/host.js');
const host = createExtensionHost({
  issueApi() {
    const token = randomUUID();
    tokens.push(token);
    return { url: apiUrl, token, revoke() { revoked.push(token); } };
  },
  onLog: (id, line) => logs.push(line),
  onState: (id, state) => states.push({ id, ...state }),
  currentProxy: async () => proxyUrl,
  retryDelaysMs: [70, 90, 110],
});
const read = async (id, name, args = {}, options = {}) => {
  const result = await host.call(id, name, args, { caller: caller('one'), ...options });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.content[0].text;
};
async function until(fn, timeout = 8000) {
  const start = Date.now();
  while (!fn() && Date.now() - start < timeout) await sleep(30);
  assert.ok(fn(), '超时，最后状态 ' + JSON.stringify(states.slice(-2)));
}
function dead(pid) {
  try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; }
}
if (worker) {
  const cfg = fixture('child', { child: true });
  await host.start(cfg);
  process.send({ pid: host.get(cfg.id).pid, nested: Number(fs.readFileSync(path.join(cfg.dataDir, 'pid'))) });
} else {
  const cleanup = async () => {
    await host.dispose();
    for (const server of [api, proxy]) { server.closeAllConnections(); server.close(); }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  };

  await test('MCP 真实握手，名称过滤、并发身份与撤掉的权限', async () => {
    const cfg = fixture('items');
    await host.start(cfg);
    assert.equal(host.get('items').status, 'running');
    assert.deepEqual(host.get('items').tools.map(t => t.name).sort(), [...names].sort());
    for (const hidden of ['hidden', 'orbis_start', 'orbis_action_execute', '__proto__']) {
      await assert.rejects(read('items', hidden));
    }
    const pair = await Promise.all(['one', 'two'].map((id, i) =>
      read('items', 'echo', { delay: 70 - i * 50, _meta: { 'orbis/caller': caller('fake') } }, { caller: caller(id) })));
    assert.deepEqual(pair.map(x => JSON.parse(x)), ['one', 'two'].map(caller));
    const privateFile = path.join(root, 'private');
    fs.writeFileSync(privateFile, 'sensitive');
    assert.equal(await read('items', 'permissions', { path: privateFile }), 'ERR_ACCESS_DENIED');
    assert.equal(await read('items', 'permissions', { path: path.join(cfg.packageDir, 'main.js') }), 'read');
    await assert.rejects(host.execute('items', { type: 'missing' }));
  });

  await test('日志、工具输出、环境无临时令牌和设置秘密，超长回复留存打码后的原文', async () => {
    const out = JSON.parse(await read('items', 'probe'));
    assert.equal(out.loaded, true);
    const text = await read('items', 'long');
    const cfg = fixture('items');
    assert.ok(Buffer.byteLength(text) <= 20 * 1024 && text.includes('头') && text.includes('尾'));
    const file = fs.readdirSync(cfg.exchangeDir).find(name => text.includes(name));
    assert.ok(file && path.isAbsolute(path.join(cfg.exchangeDir, file)));
    const original = fs.readFileSync(path.join(cfg.exchangeDir, file), 'utf8');
    assert.ok(original.length > 16000);
    await until(() => logs.some(line => line.includes('boot')));
    const publicText = JSON.stringify({ out, text, original, logs, states });
    for (const value of [secret, ...tokens, process.env.ORBIS_SECRET_KEY]) assert.ok(!publicText.includes(value));
  });

  await test('回连核心不走用户代理，外网走本地替身代理，事件与动作只走隐藏工具', async () => {
    await host.event('items', { type: 'task.changed', id: 'a1', phase: 'done' });
    const stats = JSON.parse(await read('items', 'stats'));
    assert.equal(stats.events, 1);
    assert.equal((await read('items', 'share')).includes('a1'), true);
    assert.equal(await read('items', 'outbound', {}, { timeoutMs: 5000 }), 'mock proxy');
    assert.ok(observations.some(x => x.proxy === 'http://mock-host.invalid/example' || x.proxy === 'mock-host.invalid:80'));
    assert.ok(observations.some(x => x.url?.endsWith('/rooms') && x.auth === 'Bearer ' + tokens[0]));
    assert.ok(observations.some(x => x.url?.endsWith('/actions') && x.call === 'call-one'));
    assert.equal((await host.execute('items', { type: 'share', key: 'test' })).status, 'done');
    assert.equal((await host.check('items', { type: 'share', key: 'test' })).status, 'not_done');
    await assert.rejects(host.execute('items', { type: 'share', key: 'bad' }));
    await assert.rejects(host.execute('items', { type: 'share', key: 'bad-kind' }));
    assert.equal((await host.check('items', { type: 'share', key: 'plain' })).status, 'not_done');
  });

  await test('工具取消和超时传到扩展，不影响其它调用', async () => {
    const cfg = fixture('items');
    const file = path.join(cfg.dataDir, 'cancelled');
    const controller = new AbortController();
    const call = read('items', 'sleep', {}, { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(call);
    await until(() => fs.existsSync(file));
    fs.unlinkSync(file);
    await assert.rejects(read('items', 'sleep', {}, { timeoutMs: 80 }));
    await until(() => fs.existsSync(file));
    assert.equal(host.get('items').status, 'running');
  });

  await test('改设置作废旧令牌，第四次崩溃只隔离当前扩展', async () => {
    const old = tokens[0];
    const cfg = fixture('items');
    await host.start({ ...cfg, revision: 2 });
    assert.ok(revoked.includes(old));
    assert.notEqual(tokens.at(-1), old);
    await host.start(fixture('other'));
    for (let i = 0; i < 4; i++) {
      await assert.rejects(read('items', 'crash'));
      if (i < 3) {
        await until(() => host.get('items').status === 'restarting');
        await assert.rejects(read('items', 'echo'), /重启/);
      }
      await until(() => host.get('items').status === (i < 3 ? 'running' : 'error'));
    }
    assert.equal(JSON.parse(await read('other', 'echo')).botId, 'one');
    await host.stop('items');
    await host.stop('other');
    assert.equal(tokens.length, new Set(revoked).size);
  });

  await test('坏响应不进模型，失败日志和异常不带设置，禁用期间拒绝调用', async () => {
    const cfg = fixture('safety');
    await host.start(cfg);
    await assert.rejects(read('safety', 'invalid'));
    await assert.rejects(read('safety', 'error'), err => !err.message.includes(secret) && err.message.includes('已隐藏'));
    await assert.rejects(read('safety', 'echo', {}, { caller: caller('unassigned') }));
    await host.stop('safety');
    await assert.rejects(read('safety', 'echo'));
    await assert.rejects(host.start({ ...cfg, enabled: false }));
  });

  await test('启动失败不会留下有效令牌，启动期间停用可以立即打断', async () => {
    const cfg = fixture('broken', { crash: true });
    await assert.rejects(host.start(cfg));
    assert.ok(revoked.includes(tokens.at(-1)));
    assert.equal(host.get('broken').status, 'error');
    const starting = host.start({ ...cfg, settings: { hold: true } });
    const rejected = assert.rejects(starting);
    await until(() => host.get('broken').pid > 0);
    const pid = host.get('broken').pid;
    await host.stop('broken');
    await rejected;
    await until(() => dead(pid));
    assert.ok(revoked.includes(tokens.at(-1)));
    assert.equal(host.get('broken').status, 'stopped');
  });

  await test('工具参数名不兼容、超出 4 KB 和缺少执行器均不能挂载', async () => {
    const cfg = fixture('large');
    const file = path.join(cfg.packageDir, 'main.js');
    for (const body of [
      fixtureSource.replace("description: '检查'", "description: 'd'.repeat(4096)"),
      fixtureSource.replace("type: 'object'", "type: 'object', properties: { 'x<y': { type: 'string' } }"),
      fixtureSource.replace("  actions: { share:", "  undeclared: { share:"),
    ]) {
      fs.writeFileSync(file, body);
      await assert.rejects(host.start(cfg));
      assert.ok(revoked.includes(tokens.at(-1)));
      assert.equal(host.get(cfg.id).tools.length, 0);
    }
  });

  await test('旧版 Node 的内置代理接口不存在时，随包 undici 仍能分开代理和回环流量', async () => {
    const cfg = fixture('old-proxy');
    const file = path.join(cfg.packageDir, 'main.js');
    fs.writeFileSync(file, "import http from 'node:http';http.setGlobalProxyFromEnv=undefined;\n" + fixtureSource);
    const method = http.setGlobalProxyFromEnv;
    try {
      http.setGlobalProxyFromEnv = undefined;
      await host.start(cfg);
      assert.ok((await read(cfg.id, 'stats')).includes('rooms'));
      assert.equal(await read(cfg.id, 'outbound', {}, { timeoutMs: 5000 }), 'mock proxy');
    } finally {
      http.setGlobalProxyFromEnv = method;
      await host.stop(cfg.id);
    }
  });

  await test('注册表实际权限只放行选择的目录，设置更新换令牌并在停用时关闭', async () => {
    const { createExtensionRegistry } = await import('../src/extensions/registry.js');
    const cfg = fixture('registry');
    const folder = path.join(root, 'authorised');
    fs.mkdirSync(folder);
    const document = path.join(folder, 'input.txt');
    fs.writeFileSync(document, 'test');
    const manifest = {
      ...cfg.manifest,
      settings: {
        secret: { type: 'string', title: '密钥', secret: true },
        folder: { type: 'folder', title: '素材' },
      },
    };
    fs.writeFileSync(path.join(cfg.packageDir, 'orbis-extension.json'), JSON.stringify(manifest));
    const registry = createExtensionRegistry({
      dataDir: path.join(root, 'orbis'), workspace: path.join(root, 'workspace'),
      secretsKey: randomBytes(32), start: host.start, stop: host.stop,
    });
    try {
      await registry.install(cfg.packageDir, { enabled: true, botIds: ['one'], settings: { secret, folder } });
      const token = tokens.at(-1);
      const loaded = registry.resolve(cfg.id);
      assert.equal(host.get(cfg.id).revision, loaded.revision);
      assert.equal(await read(cfg.id, 'permissions', { path: document }), 'read');
      assert.equal(await read(cfg.id, 'permissions', { path: path.join(root, 'private') }), 'ERR_ACCESS_DENIED');
      assert.ok(!(await read(cfg.id, 'probe')).includes(secret));
      await registry.configure(cfg.id, { settings: { secret: randomUUID() } });
      assert.ok(revoked.includes(token));
      assert.equal(host.get(cfg.id).status, 'running');
      await registry.disable(cfg.id);
      assert.ok(revoked.includes(tokens.at(-1)));
      assert.equal(host.get(cfg.id).status, 'stopped');
    } finally { await registry.close(); }
  });

  await test('真实 API 令牌、设置密钥不进入状态、异常、日志、动作结果和模型文本', async () => {
    const { createExtensionApi } = await import('../src/extensions/api.js');
    const cfg = fixture('sanitize');
    cfg.manifest.tools.inspect = { title: '核查', effect: 'read' };
    const publicData = [];
    let activeToken, local;
    const core = createExtensionApi({
      resolve: id => id === cfg.id ? cfg : null,
      onStatus: (_, value) => publicData.push(value),
      redact: (id, text) => local.redact(id, text),
      lookupCall: () => null,
    });
    await core.start();
    local = createExtensionHost({
      issueApi(id) {
        const auth = core.issue(id);
        activeToken = auth.token;
        return auth;
      },
      onState: (_, state) => publicData.push(state),
      onLog: (_, line) => publicData.push(line),
      currentProxy: async () => '',
    });
    const code = `
      import { defineExtension } from 'orbis-agent/extension';
      import { createInterface } from 'node:readline';
      let phrase = '';
      createInterface({ input: process.stdin }).on('line', s => {
        const message = JSON.parse(s);
        if (message.params?.name === 'orbis_start') phrase = message.params.arguments.api.token;
      });
      defineExtension({
        async start(ctx) {
          if (!phrase || Object.values(process.env).some(x => x.includes(phrase) || x.includes(ctx.settings.secret))) throw Error('凭据流向错误');
          phrase += ' ' + ctx.settings.secret;
          console.log('boot', phrase);
          await ctx.status({ state: 'attention', message: '配置 ' + phrase });
          if (ctx.settings.crash) throw Error('启动 ' + phrase);
        },
        tools: { inspect: { description: '测试',
          async run(args) { if (args.fail) throw Error('错误 ' + phrase); return phrase; },
        } },
        actions: { share: {
          async execute() { return { status: 'failed', message: '动作 ' + phrase }; },
          async check() { return { status: 'done', url: 'https://example.invalid/' + phrase }; },
        } },
      });
    `;
    fs.writeFileSync(path.join(cfg.packageDir, 'main.js'), code);
    try {
      await local.start(cfg);
      const first = activeToken;
      assert.ok(publicData.some(x => x.state === 'attention' && x.message.includes('已隐藏')));
      publicData.push(await local.call(cfg.id, 'inspect', {}, { caller: caller('one') }));
      await assert.rejects(local.call(cfg.id, 'inspect', { fail: true }, { caller: caller('one') }), err => {
        publicData.push(err.message);
        return err.message.includes('已隐藏');
      });
      publicData.push(await local.execute(cfg.id, { type: 'share' }));
      const reconciled = await local.check(cfg.id, { type: 'share' });
      assert.deepEqual(reconciled, { status: 'done' });
      await assert.rejects(local.start({ ...cfg, settings: { ...cfg.settings, crash: true } }), err => {
        publicData.push(err.message);
        return !err.message.includes(secret);
      });
      publicData.push(local.redact(cfg.id, activeToken));
      await local.stop(cfg.id);
      publicData.push(local.redact(cfg.id, first));
      for (const term of [secret, first, activeToken]) assert.ok(!JSON.stringify(publicData).includes(term));
    } finally { await local.dispose(); await core.close(); }
  });

  await test('canCheck 只反映本代实际声明的隐藏核对工具，停用或换代后不沿用', async () => {
    const cfg = fixture('checker');
    assert.equal(host.get(cfg.id).canCheck, false);
    await host.start(cfg);
    assert.equal(host.get(cfg.id).canCheck, true);
    fs.writeFileSync(path.join(cfg.packageDir, 'main.js'), fixtureSource.replace('async check(', 'async manual('));
    await host.start({ ...cfg, revision: 2 });
    assert.equal(host.get(cfg.id).canCheck, false);
    assert.deepEqual(await host.check(cfg.id, { type: 'share' }), { status: 'unknown' });
    await host.stop(cfg.id);
    assert.equal(host.get(cfg.id).canCheck, false);
  });

  await test('强制结束宿主，扩展和它的后代进程退出', { timeout: 20000 }, async () => {
    const owner = spawn(process.execPath, [import.meta.filename, 'lifecycle-child', root], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
    });
    const exited = once(owner, 'exit');
    try {
      const [message] = await Promise.race([
        once(owner, 'message'),
        exited.then(() => { throw Error('宿主在握手前退出'); }),
      ]);
      assert.ok(owner.kill('SIGKILL'));
      await exited;
      assert.ok(message.pid > 0 && message.nested > 0);
      await until(() => dead(message.pid) && dead(message.nested));
    } finally { if (owner.exitCode == null && owner.signalCode == null) owner.kill('SIGKILL'); }
  });
  await cleanup();
}

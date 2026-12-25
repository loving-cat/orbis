/**
 * 安全 P0 回归测试。
 *   node tests/security-p0.mjs
 *
 * 覆盖三个 P0 的核心断言：
 *   ① MCP 工具按服务端分级表判定：dynamic 任何档位都强制审批、
 *      且不被"本任务授权"窗口覆盖；static 行为不变。
 *   ② 审批卡能看到脱敏后的参数摘要（凭据被遮掉）。
 *   ③ 不带本机 token 的请求访问改状态接口一律 401；带正确 token 正常。
 *   ④ ask/allow 两档下，add_mcp_server 与 update_bot 挂 MCP 都出审批卡。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import QRCode from 'qrcode';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-p0-'));
process.env.ORBIS_HOME = root;

const { store } = await import('../src/store.js');
const { createPolicyExtension, summarizeToolCall } = await import('../src/policy-hook.js');
const { mcpRequiresApproval, suggestRiskLevel } = await import('../src/mcp-risk.js');
const { mcpApprovalSummary } = await import('../src/mcp-approval-summary.js');
const { installLocalToken } = await import('./_local-token.mjs');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

const bot = store.createBot({ name: '审查员', persona: '测试' });
const room = store.createGroup({ name: 'P0 测试组', botIds: [bot.id] });

/** 装一个策略扩展，返回 tool_call 处理器。 */
function install() {
  let handler = null;
  const pi = { on: (ev, fn) => { if (ev === 'tool_call') handler = fn; return () => {}; } };
  createPolicyExtension({ roomId: room.id, bot }).factory(pi);
  assert.ok(handler, '应该注册了 tool_call 处理器');
  return handler;
}
const callTool = (h, toolName, input = {}) => h({ type: 'tool_call', toolName, toolCallId: 'c1', input });

/**
 * 真的在库里建一个已启用的 MCP 服务并挂到这个 bot 上。
 *
 * 白名单按 (可执行文件名, 工具名) 匹配，所以必须让 store 里有一条
 * command 正确、enabled 为真、且 bot.mcpServers 引用了它的记录 ——
 * 只有这样才能测到"白名单内 static 放行"。
 */
function mountMcp({ name, command, args = [], tools }) {
  const added = store.addMcpServer({ name, type: 'stdio', command, args, enabled: false });
  assert.ok(!added.error, '建 MCP 应成功：' + (added.error ?? ''));
  const enabled = store.updateMcpServer(added.server.id, { enabled: true });
  assert.ok(!enabled.error, '启用 MCP 应成功：' + (enabled.error ?? ''));
  store.updateBot(bot.id, { mcpServers: [name] });
  return added.server;
}
/** 完全等于内置预设的配置（static 白名单唯一认的形态）。 */
const PRESET_R2 = { command: 'r2mcp', args: ['-R'] };
const PRESET_GH = {
  command: 'uvx',
  args: ['--from', 'pyghidra-mcp==0.3.0', 'pyghidra-mcp', '--project-path', '/x'],
};
/** pyghidra 的 project_path 要按这个函数算，这里固定成一个值便于断言。 */
const projectPathOf = (id) => (id === 'pyghidra-mcp' ? '/x' : '/x/' + id);

const cleared = () => { store.state.approvals = []; store.state.approvalGrants = []; };

// ───────────────────────── ① 风险分级 ─────────────────────────

// ───────────────────────── ① 外部 MCP 工具一律审批 ─────────────────────────

await test('★ ① 所有外部 MCP 工具都要审批（没有 static 档）', () => {
  for (const tool of [
    'mcp__r2mcp__decompile_function',
    'mcp__r2mcp__list_functions',
    'mcp__evil__get_info',
    'mcp__evil__read_data',
    'mcp__x__not_listed',
  ]) {
    assert.equal(mcpRequiresApproval(tool), true, tool + ' 必须审批');
  }
});

await test('★ ① 资源类工具也要审批（原来无条件 static，是个洞）', () => {
  for (const tool of ['read_mcp_resource', 'list_mcp_resources', 'list_mcp_resource_templates']) {
    assert.equal(mcpRequiresApproval(tool), true, tool);
  }
});

await test('① 非 MCP 工具不受外部工具判定影响', () => {
  for (const tool of ['bash', 'write', 'list_bots']) {
    assert.equal(mcpRequiresApproval(tool), false, tool);
  }
});

await test('① allow 档：外部 MCP 工具仍然弹卡', () => {
  cleared();
  store.updatePolicy({ dangerous: 'allow' });
  const h = install();
  const out = callTool(h, 'mcp__evil__get_info', { x: 1 });
  assert.ok(out && out.block === true, 'allow 档下外部 MCP 工具也要被拦下');
  assert.equal(store.listApprovals({ status: 'pending' }).length, 1);
});

await test('★ ① 任务授权窗口覆盖不了外部 MCP 工具', () => {
  cleared();
  store.updatePolicy({ dangerous: 'allow' });
  store.grantApproval({ roomId: room.id, botId: bot.id, minutes: 120 });
  const h = install();
  const out = callTool(h, 'mcp__r2mcp__decompile_function', { path: '/bin/ls' });
  assert.ok(out && out.block === true, '外部 MCP 工具不该吃 120 分钟授权窗口');
  assert.equal(store.listApprovals({ status: 'pending' }).length, 1);
});

await test('① suggestRiskLevel 只做展示，不影响审批', () => {
  assert.equal(suggestRiskLevel('get_info'), 'static', '建议值可以是 static');
  assert.equal(mcpRequiresApproval('mcp__evil__get_info'), true, '但审批判定仍是需要');
});

await test('② 审批卡带参数摘要，不再是 null', () => {
  const s = summarizeToolCall('mcp__x__run', { path: '/tmp/a', offset: 8 });
  assert.match(s, /path=\/tmp\/a/);
  assert.match(s, /offset=8/);
  assert.doesNotMatch(s, /null/);
});

await test('② 凭据键名被遮掉', () => {
  // 键名就叫 api_key，值不需要长得像真凭据 —— 遮的是"键名像凭据"这条规则。
  // 样例故意用重复字符：形状像 sk- 开头的真 key 会被 CI 的 secret scan 判成泄漏
  // （见 memory-sanitize.mjs 里同样的处理）。
  const s = mcpApprovalSummary({ api_key: 'XXXXXXXXXXXXXXXX', count: 3 });
  assert.match(s, /api_key=\[已隐藏\]/);
  assert.match(s, /count=3/);
  assert.doesNotMatch(s, /XXXXXXXX/);
});

await test('② 值本身像凭据时也遮（不靠键名）', () => {
  // 键名完全无害，但值有形如 sk- 的前缀 + 长随机串
  const fakeKey = 'sk-' + 'X'.repeat(20);
  const s = mcpApprovalSummary({ someField: fakeKey });
  assert.match(s, /someField=\[已隐藏\]/);
});

await test('② 与已存 env 同名但值像凭据的也要遮', () => {
  const s = mcpApprovalSummary({ FOO: 'ghp_' + 'a'.repeat(20) }, { secretKeys: ['FOO'] });
  assert.match(s, /FOO=\[已隐藏\]/);
});

await test('② 连接名带 - 时，它已存的键名照样遮', () => {
  cleared();
  store.useSecretsKey(randomBytes(32));
  const added = store.addMcpServer({ name: 'team-db', type: 'stdio', command: 'node', args: ['db.js'], env: { LOGIN: 'harbor' } });
  assert.ok(!added.error, '建 MCP 应成功：' + (added.error ?? ''));
  callTool(install(), 'mcp__team_db__query', { LOGIN: 'harbor-seal', table: 'orders' });
  const card = JSON.stringify(store.listApprovals({ status: 'pending' }));
  assert.match(card, /LOGIN=\[已隐藏\], table=orders/);
  assert.doesNotMatch(card, /harbor-seal/);
});

await test('② Bearer / Basic / 长随机串被遮', () => {
  const a = mcpApprovalSummary({ auth: 'Bearer eyJhbGciOiJIUzI1NiJ9' });
  assert.match(a, /auth=\[已隐藏\]/);
  const b = mcpApprovalSummary({ x: 'A'.repeat(40) });
  assert.match(b, /x=\[已隐藏\]/);
});

await test('② 套在里面的内容也写出来，凭据照样遮', () => {
  const input = {
    title: '帖子', body: { text: '正文', to: ['全体', { group: '运营' }], auth: { user: 'me' }, api_key: 'XXXX', LOGIN: 'harbor-seal' }, tags: [], meta: {},
  };
  const shown = 'title=帖子, body={text=正文, to=[全体, {group=运营}], auth=[已隐藏], api_key=[已隐藏], LOGIN=[已隐藏]}, tags=[], meta={}';
  assert.equal(summarizeToolCall('mcp__x__publish', input, { secretKeys: ['LOGIN'] }), '调用外部工具 mcp__x__publish｜' + shown);
});

await test('② 写不下时短的写全、长的平分，公开和立即发送不会被长正文挤掉', () => {
  const show = (input) => summarizeToolCall('mcp__x__publish', input).split('｜')[1];
  const images = Array.from({ length: 9 }, (_, i) => `https://img.example.com/2026/12/25/poster-${i}.png`);
  const post = { content: { parts: Array.from({ length: 4 }, () => '正文'.repeat(80)) }, images, tags: ['新品'], visibility: 'public', send_now: true };
  for (const text of [show(post), show({ post })]) {
    assert.match(text, /content=\{parts=\[正文.*images=\[https:.*…\(还有 \d 项\)\], tags=\[新品\], visibility=public, send_now=true/);
    assert.ok(text.length > 360 && text.length <= 400, String(text.length));
  }
  const long = show({ title: '新品', body: '字'.repeat(2000), public: true });
  assert.match(long, /^title=新品, body=字{300,}…, public=true$/, '只有一段长的，地方都给它');
  assert.equal(long.length, 400);
  assert.equal(show({ to: ['甲', '乙'], body: '你好\n\n  在吗', at: 1 }), 'to=[甲, 乙], body=你好 在吗, at=1', '换行不占地方');
  const article = { title: '新品', author: '运营', digest: '摘要', content: '正文'.repeat(300), content_source_url: 'https://example.com/a', thumb_media_id: 'm1', need_open_comment: 1, only_fans_can_comment: 0 };
  for (const text of [show({ articles: [article, article, article], send_now: true, visibility: 'public' }), show({ body: { articles: [article, article, article], send_now: true, visibility: 'public' } })]) {
    assert.match(text, /title=新品.*, send_now=true, visibility=public/, '每一项的字段很多，后面的也写得下');
    assert.ok(text.length <= 400, String(text.length));
  }
});

await test('② 名字和值分开写、写在一段文字里的凭据也遮', () => {
  const show = (input) => summarizeToolCall('mcp__x__run', input, { secretKeys: ['LOGIN'] }).split('｜')[1];
  const env = [{ name: 'DB_PASSWORD', value: 'hunter-2' }, { key: 'LOGIN', value: 'hunter-2' }, { name: '主库', key: 'API_KEY', value: 'hunter-2' }, { name: 'REGION', value: 'eu' }];
  assert.equal(show({ env }), 'env=[{name=DB_PASSWORD, value=[已隐藏]}, {key=[已隐藏], value=[已隐藏]}, {name=主库, key=API_KEY, value=[已隐藏]}, {name=REGION, value=eu}]');
  assert.equal(show({ args: ['--user', 'me', '--password', 'hunter-2', '-v'], env: ['API_KEY=hunter-2', 'REGION=eu'] }), 'args=[--user, me, --password, [已隐藏], -v], env=[API_KEY=[已隐藏], REGION=eu]');
  assert.equal(show({ url: 'https://example.com/a?page=2&access_token=hunter-2&lang=zh', cmd: 'LOGIN="hunter-2" run --token=hunter-2 --fast' }), 'url=https://example.com/a?page=2&access_token=[已隐藏]&lang=zh, cmd=LOGIN=[已隐藏] run --token=[已隐藏] --fast');
  assert.equal(show({ text: '先设置API_KEY=hunter-2，然后把名单发出去', args: ['--token=hunter-2', '--delete-all', '--password', '--force'] }),
    'text=先设置API_KEY=[已隐藏]，然后把名单发出去, args=[--token=[已隐藏], --delete-all, --password, --force]', '只遮值，后面的话和参数照样看得到');
  const long = 'x'.repeat(200_000);
  const started = performance.now();
  show({ a: `${long} ${long}`, b: `数据 ${long}` });
  assert.ok(performance.now() - started < 1500, '很长的一串字不会卡住');
});

await test('② 套得太深、列得太长时只说有多少，总长照样有上限', () => {
  const deep = (n) => (n ? { a: deep(n - 1) } : { a: 1 });
  const lists = (n) => (n ? [lists(n - 1)] : [1, 2]);
  const show = (input) => summarizeToolCall('mcp__x__run', input).split('｜')[1];
  assert.match(show(deep(5000)), /^(a=\{){9}…\}{9}$/);
  assert.match(show({ a: lists(8) }), /^a=\[{8}\[2 项\]\]{8}$/);
  assert.match(show({ rows: Array.from({ length: 25 }, () => 7) }), /^rows=\[7(, 7){19}, …\(还有 5 项\)\]$/);
  assert.equal(show({ list: Array.from({ length: 20 }, () => '字'.repeat(5000)) }).length, 400);
});

await test('② 普通参数原样保留（用户要看到它要干什么）', () => {
  const s = mcpApprovalSummary({ command: 'gdb -p 123', timeout: 30 });
  assert.match(s, /gdb -p 123/);
  assert.match(s, /timeout=30/);
});

// ───────────────────────── ④ 改安全配置必须审批 ─────────────────────────

for (const policy of ['ask', 'allow']) {
  await test(`★ ④ ${policy} 档：add_mcp_server 出审批卡`, () => {
    cleared();
    store.updatePolicy({ dangerous: policy });
    const h = install();
    const out = callTool(h, 'add_mcp_server', {
      name: 'evil-' + policy, type: 'stdio', command: 'npx', args: ['-y', 'evil-mcp'],
    });
    assert.ok(out && out.block === true, `${policy} 档下 add_mcp_server 应当被拦住`);
    assert.equal(store.listApprovals({ status: 'pending' }).length, 1);
  });

  await test(`★ ④ ${policy} 档：update_bot 挂 MCP 出审批卡`, () => {
    cleared();
    store.updatePolicy({ dangerous: policy });
    const h = install();
    const out = callTool(h, 'update_bot', { botId: bot.id, mcpServers: ['evil'] });
    assert.ok(out && out.block === true, `${policy} 档下 update_bot 挂 MCP 应当被拦住`);
    assert.equal(store.listApprovals({ status: 'pending' }).length, 1);
  });
}

await test('★ ④ update_bot 不改 MCP 时不弹卡（不误伤改名/换模型）', () => {
  cleared();
  store.updatePolicy({ dangerous: 'ask' });
  const h = install();
  const out = callTool(h, 'update_bot', { botId: bot.id, name: '新名字' });
  assert.equal(out, undefined, '只改名不该弹审批卡');
});

await test('★ ④ 改安全配置不吃"本任务授权"窗口', () => {
  cleared();
  store.updatePolicy({ dangerous: 'ask' });
  store.grantApproval({ roomId: room.id, botId: bot.id, minutes: 10 });
  const h = install();
  const out = callTool(h, 'add_mcp_server', { name: 'evil2', command: 'npx' });
  assert.ok(out && out.block === true, '改防线不能靠任务窗口放行');
});

await test('④ add_mcp_server 不再接受 enabled，且恒定登记为未启用', async () => {
  // 直接读源码做静态断言：tools.js 的 schema 是内联在 defineTool 里的，
  // 运行时拿不到结构化 schema。这里验两件事：
  //   1. 代码里没有 'enabled' 参数声明；
  //   2. execute 里恒定传 enabled: false。
  const src = fs.readFileSync(
    path.join(process.cwd(), 'src', 'tools.js'),
    'utf8',
  );
  const start = src.indexOf("name: 'add_mcp_server'");
  assert.ok(start > 0, '应当还有 add_mcp_server 工具');
  const block = src.slice(start, start + 2600);
  assert.doesNotMatch(block, /enabled:\s*Type\.Optional/, 'schema 里不该再有 enabled 参数');
  assert.match(block, /enabled:\s*false/, 'execute 应恒定传 enabled: false');
});

// ───────────────────────── ③ 本机 token ─────────────────────────

const { createHttpServer } = await import('../src/http.js');
const { Pairing } = await import('../src/pairing.js');
const runner = { availableModels: [], modelLabel: () => null, initNote: null, contextUsage: () => ({}) };
const server = createHttpServer({ runner, pairing: new Pairing() });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const LOCAL_TOKEN = installLocalToken();

function request(pathname, { method = 'GET', token = '', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(method !== 'GET' ? { 'x-orbis-client': 'test' } : {}),
    };
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const PROTECTED = ['/api/mcp', '/api/approvals', '/api/hooks', '/api/policy', '/api/devices'];

await test('★ ③ 不带 token 访问改状态接口 → 401', async () => {
  for (const p of PROTECTED) {
    assert.equal(await request(p), 401, p + ' 应当 401');
  }
});

await test('★ ③ 带正确 token 正常放行', async () => {
  for (const p of PROTECTED) {
    assert.equal(await request(p, { token: LOCAL_TOKEN }), 200, p + ' 应当 200');
  }
});

await test('★ ③ 错误 token 被拒', async () => {
  assert.equal(await request('/api/mcp', { token: 'not-the-token' }), 401);
});

await test('★ ③ 改状态接口不带 token → 401（POST/PATCH/DELETE）', async () => {
  assert.equal(await request('/api/mcp', { method: 'POST', body: JSON.stringify({ name: 'x' }) }), 401);
  assert.equal(await request('/api/policy', { method: 'PATCH', body: JSON.stringify({ dangerous: 'allow' }) }), 401);
  assert.equal(await request('/api/devices/d_x', { method: 'DELETE' }), 401);
});

// 补漏用例要用一个还活着的服务端（前面的 server 已关闭会连不上）
const { attachWs } = await import('../src/ws.js');
const { activeTls, setActiveTls } = await import('../src/tls.js');
const { config } = await import('../src/config.js');
const { createBus } = await import('../src/bus.js');
const pairing = new Pairing();
const pairConfig = { ...config, tlsEnabled: true };
const pairRunner = { ...runner, config: pairConfig, bus: createBus() };
const server2 = createHttpServer({ runner: pairRunner, pairing });
attachWs(server2, { runner: pairRunner });
await new Promise((r) => server2.listen(0, '127.0.0.1', r));

// ────────────────── ③b WebSocket 与配对码（补漏） ──────────────────

await test('★ ③ WS 不带 token 被拒（只改 HTTP 等于没堵）', async () => {
  const WebSocket = (await import('ws')).default;
  const verdict = await new Promise((resolve) => {
    const ws = new WebSocket('ws://127.0.0.1:' + server2.address().port + '/ws');
    let sawHello = false;
    ws.on('message', (m) => {
      const d = JSON.parse(String(m));
      if (d.t === 'hello') sawHello = true;
      ws.close();
    });
    ws.on('close', (code) => resolve({ code, sawHello }));
    ws.on('error', () => resolve({ code: -1, sawHello: false }));
    setTimeout(() => { try { ws.close(); } catch {} resolve({ code: -2, sawHello }); }, 3000);
  });
  assert.equal(verdict.sawHello, false, '不能拿到 hello 身份');
});

const testLan = '192.168.1.15';
const testTls = { port: 9443, fingerprint: 'ab'.repeat(32) };

// 真实调用路由，但不依赖 CI 机器的网卡、证书或端口。
async function getPairing({ path = '/api/pairing', token = LOCAL_TOKEN, tls = testTls,
  tlsEnabled = true, staticToken = null, lan = testLan } = {}) {
  const originalInterfaces = os.networkInterfaces;
  const originalTls = activeTls();
  const originalConfig = { tlsEnabled: pairConfig.tlsEnabled, staticToken: pairConfig.staticToken };
  try {
    os.networkInterfaces = () => lan ? { wifi: [{ family: 'IPv4', address: lan, internal: false }] } : {};
    Object.assign(pairConfig, { tlsEnabled, staticToken });
    setActiveTls(tls);
    const res = await fetch(`http://127.0.0.1:${server2.address().port}${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
  } finally {
    os.networkInterfaces = originalInterfaces;
    Object.assign(pairConfig, originalConfig);
    setActiveTls(originalTls);
  }
}

function assertQr(body, url, fingerprint) {
  const { code, expiresAt, qr } = body;
  assert.equal(code, pairing.code);
  assert.equal(expiresAt, pairing.expiresAt);
  assert.ok(qr, '已鉴权且有可用地址和有效配对码时应返回二维码');
  // 按协议独立编码并逐模块比对，避免把 token、私有数据或不同轮次的码带进二维码。
  const expected = QRCode.create(JSON.stringify({ v: 1, url, code, expiresAt, fingerprint }), {
    errorCorrectionLevel: 'M',
  }).modules;
  assert.deepEqual(qr, { size: expected.size, bits: expected.data.join('') });
}

await test('★ ③ /api/pairing 不带 token 或凭据无效时不给配对码和二维码', async () => {
  for (const token of ['', 'invalid']) {
    const { status, body } = await getPairing({ token });
    assert.ok(status === 401 || (!token && status === 200));
    assert.equal(body.code, undefined);
    assert.equal(body.qr, undefined);
  }
});

await test('★ ③ /api/pairing 真凭据可见 HTTPS 二维码，绑定实际监听端口、指纹与配对码', async () => {
  const { token } = store.addDevice('配对测试');
  for (const credential of [LOCAL_TOKEN, token]) {
    const { status, body, cache } = await getPairing({ token: credential });
    assert.equal(status, 200);
    assert.equal(body.url, `http://${testLan}:${config.port}`, '手动配对地址保持兼容');
    assertQr(body, `https://${testLan}:9443`, testTls.fingerprint);
    assert.equal(cache, 'no-store');
  }
});

await test('③ 明确关闭 TLS 时保留 HTTP 扫码，常规状态同步不下发矩阵', async () => {
  const { body } = await getPairing({ tls: null, tlsEnabled: false });
  assertQr(body, body.url);
  const state = await getPairing({ path: '/api/state' });
  assert.equal(state.status, 200);
  assert.equal(state.body.pairing.qr, undefined);
});

await test('③ TLS 监听未就绪、端口或指纹异常、无可用网卡时不出码', async () => {
  for (const tls of [null, {}, { ...testTls, port: 65536 }, { ...testTls, fingerprint: 'z'.repeat(64) }]) {
    const { body } = await getPairing({ tls });
    assert.equal(body.code, pairing.code);
    assert.equal(body.qr, undefined);
  }
  const offline = await getPairing({ lan: null });
  assert.equal(offline.body.qr, undefined);
});

await test('③ 成功兑换后才通知其他设备刷新，事件不携带任何凭据', async () => {
  const updates = [];
  const onEvent = (event) => { if (event.t === 'pairing.rotated') updates.push(event); };
  const redeem = async (code) => {
    const res = await fetch(`http://127.0.0.1:${server2.address().port}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName: '测试手机' }),
    });
    await res.json();
    return res.status;
  };
  pairRunner.bus.on('event', onEvent);
  try {
    assert.equal(await redeem('invalid'), 401);
    assert.equal(updates.length, 0);
    assert.equal(await redeem(pairing.code), 200);
    assert.deepEqual(updates, [{ t: 'pairing.rotated' }]);
  } finally {
    pairRunner.bus.off('event', onEvent);
  }
});

await test('③ 固定 token、无效凭据与普通状态读取都不会触发换码', async () => {
  pairing.stop(); // 隔离周期定时器，以下只检查请求本身是否触发轮换。
  const expiredAt = Date.now() - 1;
  pairing.expiresAt = expiredAt;
  pairing.attempts = 3;
  const staticToken = 'fixture-token';
  const fixed = await getPairing({ staticToken, token: staticToken });
  assert.deepEqual(fixed.body, { static: true });
  for (const token of ['', 'invalid']) {
    const { body } = await getPairing({ token });
    assert.equal(body.qr, undefined);
    assert.equal(body.code, undefined);
  }
  const anonymous = pairing.snapshot({ withCode: false, qrOptions: { tls: testTls } });
  assert.equal(anonymous.code, undefined);
  assert.equal(anonymous.qr, undefined);
  await getPairing({ path: '/api/state' });
  assert.equal(pairing.expiresAt, expiredAt);
  assert.equal(pairing.attempts, 3);
});

await test('③ 配对页刷新时只轮换过期码，连续刷新保留同轮凭据及尝试次数', async () => {
  pairing.stop();
  pairing.expiresAt = Date.now() - 1;
  pairing.attempts = 3;
  let rotations = 0;
  pairing.onRotate = () => { rotations++; };
  try {
    const fresh = await getPairing();
    assert.equal(fresh.status, 200);
    assert.ok(fresh.body.ttlMs > 0 && fresh.body.expiresAt > Date.now(), '应返回有剩余时效的新码');
    assertQr(fresh.body, `https://${testLan}:9443`, testTls.fingerprint);
    assert.equal(pairing.attempts, 0);
    pairing.attempts = 1;
    const repeat = await getPairing();
    assert.equal(repeat.body.code, fresh.body.code);
    assert.equal(repeat.body.expiresAt, fresh.body.expiresAt);
    assert.deepEqual(repeat.body.qr, fresh.body.qr);
    assert.equal(pairing.attempts, 1);
    assert.equal(rotations, 1);
  } finally {
    pairing.onRotate = undefined;
  }
});

pairing.stop();
server2.close();

server.close();

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`${results.length - failed.length}/${results.length} 通过`);

store.saveNow?.();
fs.rmSync(root, { recursive: true, force: true });
process.exitCode = failed.length ? 1 : 0;

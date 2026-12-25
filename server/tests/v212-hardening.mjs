/**
 * v2.1.2 安全与稳定性加固（六项）。
 *   node tests/v212-hardening.mjs
 *
 * 覆盖 GPT Daybreak Tier-2 复审里落地到代码的六条：
 *   1. [#1]  忙时挂 MCP：会话建的时候没有沙箱，就不许无沙箱执行命令；
 *   2/3.[#6/#16] workspace / worktree 的软链接逃逸（按**真实路径**判包含）；
 *   4. [#20] web_fetch 流式 4 MiB 上限 + 响应体读取超时；
 *   5. [#18] CSV/TSV 大文件进线程池 + ExtractPool 队列有界；
 *   6. [#13] stage_site / commit_site 的聊天明文口令脱敏（含 6 位阈值）。
 *
 * 全程不联网：抓取用注入的假 fetch，线程池用假 worker。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-v212-'));
Object.assign(process.env, {
  ORBIS_HOME: fixture,
  ORBIS_WORKSPACE: path.join(fixture, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_LESSON_REFLECT: '0',
});
for (const d of [process.env.ORBIS_HOME, process.env.ORBIS_WORKSPACE, process.env.PI_CODING_AGENT_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}
globalThis.fetch = () => {
  throw new Error('测试期间不允许联网');
};

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { store } = await import(src('store.js'));
const { createPolicyExtension } = await import(src('policy-hook.js'));
const { sessionMcp } = await import(src('mcp-hook.js'));
const { insideRealRoot, insideRoot } = await import(src('repo-trust.js'));
const { publicFetch } = await import(src('net-guard.js'));
const { webFetch } = await import(src('web.js'));
const { ExtractPool } = await import(src('extract-pool.js'));
const { redactChatSecrets } = await import(src('chat-redact.js'));
const { renderFileAsHtml } = await import(src('render-html.js'));

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readSrc = (f) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', f), 'utf8');

// ---------------------------------------------------------------------------
// [#1] 忙时挂 MCP：没沙箱的会话不许执行命令
// ---------------------------------------------------------------------------

/** 装一个假 pi，拿到 tool_call 钩子。 */
function installPolicy(opts = {}) {
  let handler = null;
  const pi = { on: (ev, fn) => { if (ev === 'tool_call') handler = fn; return () => {}; } };
  createPolicyExtension(opts).factory(pi);
  assert.ok(handler, 'policy 扩展必须注册 tool_call 钩子');
  return handler;
}
const callTool = (h, toolName, input = {}) => h({ type: 'tool_call', toolName, toolCallId: 'c1', input });

await test('#1 会话没沙箱 + Bot 挂了 MCP → 直接拒绝执行命令（不弹审批、不放过）', async () => {
  const bot = store.createBot({ name: '挂MCP的成员', role: 'member', persona: '测试' });
  const room = store.createGroup({ name: 'MCP沙箱组', botIds: [bot.id] });
  store.addMcpServer({ name: 'dbg_srv_v212', type: 'stdio', command: 'node', args: ['x.js'], enabled: true });
  const updated = store.updateBot(bot.id, { mcpServers: ['dbg_srv_v212'] });
  assert.equal(updated.error, undefined, updated.error ?? '');
  assert.ok(store.mcpServersFor(bot.id).length > 0, '前提：这个 Bot 真的挂了 MCP');

  const h = installPolicy({ roomId: room.id, bot: store.getBot(bot.id), store, sandboxedShell: false });
  const verdict = callTool(h, 'bash', { command: 'echo hi' });
  assert.equal(verdict?.block, true, '没沙箱 + 挂 MCP 时必须 block');
  assert.match(String(verdict.reason), /尚未挂载沙箱/);
  assert.match(String(verdict.reason), /外部 MCP/);

  // 同一会话里 write_stdin（往已批准的后台 shell 灌命令）也要一起拦
  assert.equal(callTool(h, 'write_stdin', { id: 's1', chars: 'ls\n' })?.block, true);
});

await test('#1 没传 sandboxedShell（旧调用方/单测）→ 保持原行为，不误伤', async () => {
  const bot = store.createBot({ name: '老会话成员', role: 'member', persona: '测试' });
  const room = store.createGroup({ name: '旧会话组', botIds: [bot.id] });
  store.addMcpServer({ name: 'dbg_srv_v212b', type: 'stdio', command: 'node', args: ['y.js'], enabled: true });
  store.updateBot(bot.id, { mcpServers: ['dbg_srv_v212b'] });

  const h = installPolicy({ roomId: room.id, bot: store.getBot(bot.id), store });
  const verdict = callTool(h, 'bash', { command: 'echo hi' });
  assert.notEqual(String(verdict?.reason ?? '').includes('尚未挂载沙箱'), true, '没传参数不能走新规则');
});

await test('#1 有沙箱的会话 → 新规则不触发（照旧走审批）', async () => {
  const bot = store.createBot({ name: '有沙箱成员', role: 'member', persona: '测试' });
  const room = store.createGroup({ name: '有沙箱组', botIds: [bot.id] });
  store.addMcpServer({ name: 'dbg_srv_v212c', type: 'stdio', command: 'node', args: ['z.js'], enabled: true });
  store.updateBot(bot.id, { mcpServers: ['dbg_srv_v212c'] });

  const h = installPolicy({ roomId: room.id, bot: store.getBot(bot.id), store, sandboxedShell: true });
  const verdict = callTool(h, 'bash', { command: 'echo hi' });
  assert.notEqual(String(verdict?.reason ?? '').includes('尚未挂载沙箱'), true);
});

await test('#1 接线：session-factory 传 sandboxedShell，外部能力从无到有时会话算过期', async () => {
  const text = readSrc('session-factory.js');
  assert.match(text, /sandboxedShell:\s*shellTools\.length > 0/, '必须把"这一版有没有沙箱"传下去');
  assert.match(text, /mcp\?\.current\(\)/, 'MCP 挂载状态要算进"会话是否过期"');
  // 名字先选上、服务后来才加，而且没启用：外部能力也算有了，要重建才有沙箱
  const bot = store.createBot({ name: '先选名字的成员', role: 'member', persona: '测试' });
  store.updateBot(bot.id, { mcpServers: ['dbg_srv_v212d'] });
  const mcp = sessionMcp({ store, roomId: store.ensureDm(bot.id).id, botId: bot.id });
  assert.equal(mcp.current(), true);
  store.addMcpServer({ name: 'dbg_srv_v212d', type: 'stdio', command: 'node', args: ['w.js'] });
  assert.equal(store.mcpServersFor(bot.id).length, 1);
  assert.equal(mcp.current(), false);
});

// ---------------------------------------------------------------------------
// [#6 / #16] 软链接逃逸：按真实路径判包含
// ---------------------------------------------------------------------------

const outsideDir = path.join(fixture, 'outside-target');
fs.mkdirSync(outsideDir, { recursive: true });
fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP-SECRET\n');

function makeWorkspaceRoot(name) {
  const root = path.join(fixture, name);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'inside.txt'), 'ok\n');
  return root;
}

/** Windows 上建目录软链接需要开发者模式/管理员；不行就返回 null 让用例跳过。 */
function trySymlink(target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch {
    return false;
  }
}

await test('#2/#16 insideRealRoot：词法在根内、真实路径在根外 → 拒绝', async () => {
  const root = makeWorkspaceRoot('ws-symlink');
  const ok = trySymlink(outsideDir, path.join(root, 'notes'), 'junction');
  if (!ok) {
    console.log('    （本机不允许建软链接，跳过符号链接部分；只验词法与不存在目标）');
  }
  assert.equal(insideRealRoot(root, path.join(root, 'inside.txt')).ok, true, '根内真实文件必须放行');
  assert.equal(
    insideRealRoot(root, path.join(root, 'not-created', 'a.txt')).ok,
    true,
    '还没创建的文件（最近存在祖先在根内）必须放行',
  );
  assert.equal(insideRealRoot(root, path.join(fixture, 'outside-target', 'secret.txt')).ok, false, '根外必须拒绝');
  assert.equal(insideRealRoot(root, path.join(fixture, 'outside-target', 'secret.txt')).reason, 'lexical_outside');

  if (ok) {
    const escaped = path.join(root, 'notes', 'evil.txt');
    assert.equal(insideRoot(root, escaped), true, '前提：词法上它确实看起来在根内');
    const verdict = insideRealRoot(root, escaped);
    assert.equal(verdict.ok, false, '软链接指向根外 → 必须拒绝');
    assert.equal(verdict.reason, 'symlink_outside');
  }
});

await test('链接断了也按它指的位置算：往里写会在外面新建文件（Linux 实测）', () => {
  const root = makeWorkspaceRoot('ws-broken');
  const later = path.join(outsideDir, 'later');
  if (!trySymlink(later, path.join(root, 'broken'), 'junction')) return;
  assert.equal(insideRealRoot(root, path.join(root, 'broken')).reason, 'symlink_outside');
  assert.equal(insideRealRoot(root, path.join(root, 'broken', 'a.txt')).reason, 'symlink_outside');
  // 指回自己里面的照样能用，绕圈的链接也不会卡住。
  // 工作目录有两个叫法时结果一样：Windows 的短文件名、macOS 的 /var 都是这样
  const alias = path.join(fixture, 'ws-alias');
  assert.equal(trySymlink(root, alias, 'junction'), true);
  assert.equal(trySymlink(path.join(alias, 'soon'), path.join(root, 'fine'), 'junction'), true);
  trySymlink(path.join(alias, 'two'), path.join(root, 'one'), 'junction');
  trySymlink(path.join(alias, 'one'), path.join(root, 'two'), 'junction');
  for (const at of [root, alias]) {
    assert.equal(insideRealRoot(at, path.join(at, 'fine', 'a.txt')).ok, true);
    assert.equal(insideRealRoot(at, path.join(at, 'one', 'a.txt')).ok, true);
  }
});

await test('断掉的链接带着 ..：先进它指的目录再退一级，不能先化简（Linux 实测写到了外面）', () => {
  if (process.platform === 'win32') return; // Windows 建这种链接要管理员权限
  const root = makeWorkspaceRoot('ws-dotdot');
  const deep = path.join(outsideDir, 'deep');
  fs.mkdirSync(deep);
  fs.symlinkSync(deep, path.join(root, 'in'));
  fs.symlinkSync('in/../made.txt', path.join(root, 'sneaky'));
  assert.equal(insideRealRoot(root, path.join(root, 'sneaky')).reason, 'symlink_outside');
  fs.writeFileSync(path.join(root, 'sneaky'), 'x');
  assert.equal(fs.existsSync(path.join(outsideDir, 'made.txt')), true, '前提：真写的话确实落在外面');
  fs.symlinkSync('./made.txt', path.join(root, 'plain'));
  assert.equal(insideRealRoot(root, path.join(root, 'plain')).ok, true);
});

await test('#2/#16 接线：tools.insideWorkspace 与 task-worktree 的落点都过真实路径校验', async () => {
  const tools = readSrc('tools.js');
  assert.match(tools, /insideRealRoot\(cfg\.workspace, full\)/, 'insideWorkspace 必须按真实路径再判一次');
  const worktree = readSrc(path.join('tasks', 'task-worktree.js'));
  assert.match(worktree, /insideRealRoot\(root, abs\)/, 'resolveRepoDir 必须按真实路径判');
  assert.match(worktree, /insideRealRoot\(root, worktreePath\)/, 'prepareWorktree 落点必须按真实路径判');
});

// ---------------------------------------------------------------------------
// [#20] web_fetch：流式 4 MiB 上限 + 响应体超时
// ---------------------------------------------------------------------------

const PUBLIC_LOOKUP = async () => ['93.184.216.34'];

/** 造一个永不结束的响应体（读一点就停在那里），用来验超时。 */
function endlessBody() {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      sent += 1;
      if (sent > 3) return new Promise(() => {}); // 卡住，永不再推数据
      controller.enqueue(new TextEncoder().encode('<p>chunk</p>'));
      return undefined;
    },
  });
}

await test('#20 web_fetch：超大响应在 4 MiB 处截断，不把整包读进内存', async () => {
  const MAX = 4 * 1024 * 1024;
  let served = 0;
  const blob = Buffer.alloc(1024 * 1024, 0x61); // 1 MiB 的 'a'
  const fetchImpl = async () => new Response(
    new ReadableStream({
      pull(controller) {
        if (served >= 12) {
          controller.close();
          return;
        }
        served += 1;
        controller.enqueue(new Uint8Array(blob));
      },
    }),
    { status: 200, headers: { 'content-type': 'text/plain' } },
  );

  const out = await webFetch('https://example.com/big', { fetchImpl, lookup: PUBLIC_LOOKUP, timeoutMs: 5000 });
  assert.ok(out.text.length <= MAX + 8, `正文必须被限在 4 MiB 内（实际 ${out.text.length}）`);
  assert.equal(out.truncated, true, '超上限要标成 truncated');
  assert.ok(served < 12, `不能在读满上限后还继续读（实际拉了 ${served} MiB）`);
});

await test('#20 web_fetch：响应体卡住 → 受超时约束，不会永远挂着', async () => {
  const fetchImpl = async () => new Response(endlessBody(), {
    status: 200, headers: { 'content-type': 'text/plain' },
  });
  const started = Date.now();
  await assert.rejects(
    () => webFetch('https://example.com/slow', { fetchImpl, lookup: PUBLIC_LOOKUP, timeoutMs: 250 }),
    /超时/,
    'body 读不动必须超时报错，而不是挂死',
  );
  assert.ok(Date.now() - started < 4000, `超时要及时（实测 ${Date.now() - started}ms）`);
});

await test('#20 webFetch：HTTP 404 也要先 cancel 响应体（释放超时定时器）', async () => {
  // ★ 拿到 404 就 throw 的话，publicFetch 绑在 body 上的超时定时器没人释放，
  //   它会把事件循环多压一个超时时长（默认 15s）。这条守"错误路径也要关流"。
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new TextEncoder().encode('nope')); },
    cancel() { cancelled = true; },
  });
  const fetchImpl = async () => new Response(body, { status: 404, statusText: 'Not Found' });
  await assert.rejects(
    () => webFetch('https://example.com/missing', { fetchImpl, lookup: PUBLIC_LOOKUP }),
    /404/,
  );
  assert.equal(cancelled, true, '404 必须在抛错前 cancel 响应体');
});

await test('#20 publicFetch：超时在响应体读完之后才释放（body 阶段仍有效）', async () => {
  const fetchImpl = async () => new Response(endlessBody(), {
    status: 200, headers: { 'content-type': 'text/plain' },
  });
  const { res } = await publicFetch('https://example.com/slow2', {}, {
    fetchImpl, lookup: PUBLIC_LOOKUP, timeoutMs: 200,
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const started = Date.now();
  await assert.rejects(async () => {
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  }, /超时/);
  assert.ok(Date.now() - started < 4000, `body 阶段超时要及时（实测 ${Date.now() - started}ms）`);
});

await test('#20 publicFetch：3xx 用 body.cancel() 丢弃响应体，不再无界 arrayBuffer', async () => {
  let cancelled = false;
  let buffered = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new TextEncoder().encode('x')); },
    cancel() { cancelled = true; },
  });
  const res = new Response(body, { status: 302, headers: { location: 'https://example.com/next' } });
  Object.defineProperty(res, 'arrayBuffer', {
    value: async () => { buffered = true; return new ArrayBuffer(0); },
  });
  const fetchImpl = async (url) => (String(url).endsWith('/next')
    ? new Response('done', { status: 200 })
    : res);
  const out = await publicFetch('https://example.com/hop', {}, { fetchImpl, lookup: PUBLIC_LOOKUP });
  assert.equal(out.url.pathname, '/next', '要跟着重定向走');
  assert.equal(cancelled, true, '重定向那一跳的 body 必须被 cancel 掉');
  assert.equal(buffered, false, '不许再调 arrayBuffer 把整包读进来');
});

// ---------------------------------------------------------------------------
// [#18] ExtractPool 队列有界 + CSV 大文件进池
// ---------------------------------------------------------------------------

await test('#18 ExtractPool：队列满 → pool_busy，不无限堆积', async () => {
  const pool = new ExtractPool({
    size: 1,
    maxQueue: 1,
    timeoutMs: 5000,
    createWorker: () => {
      const fake = new EventEmitter();
      fake.postMessage = () => {}; // 永不回复：占住唯一的槽位
      fake.terminate = async () => {};
      return fake;
    },
  });
  const first = pool.run({ op: 'text', filePath: path.join(fixture, 'a.csv') });
  const second = pool.run({ op: 'text', filePath: path.join(fixture, 'b.csv') });
  const third = pool.run({ op: 'text', filePath: path.join(fixture, 'c.csv') });
  const thirdOut = await third;
  assert.equal(thirdOut.ok, false);
  assert.equal(thirdOut.code, 'pool_busy');
  assert.match(thirdOut.error, /队列已满/);
  await pool.dispose();
  await Promise.all([first, second]);
});

await test('#18 CSV：小文件内联直出、大文件必须进线程池（注入假池验路由）', async () => {
  const small = path.join(fixture, 'small.csv');
  fs.writeFileSync(small, ['a,b', '1,2', ''].join(String.fromCharCode(10)));
  const smallOut = await renderFileAsHtml(small);
  assert.match(smallOut.html, /<table/i, '小 CSV 要渲染成表格');
  assert.match(smallOut.html, />1</);

  // ★ 大文件走池：注入一个只记账的假池，不真起 worker
  //   （本机 Windows + Node 24 上 worker 的 terminate 会偶发段错误，属于环境问题；
  //    这里要守的是「路由对不对」，不是 worker 本身）
  const big = path.join(fixture, 'big.csv');
  const rows = ['h1,h2'];
  for (let i = 0; i < 30_000; i += 1) rows.push(`${i},value-${i}`);
  fs.writeFileSync(big, rows.join(String.fromCharCode(10)));
  assert.ok(fs.statSync(big).size > 256 * 1024, '前提：这份 CSV 超过内联阈值');

  const calls = [];
  const fakePool = {
    async run(job) {
      calls.push(job);
      return { ok: true, value: { kind: 'sheet', html: '<table><tr><td>pool</td></tr></table>' } };
    },
  };
  const bigOut = await renderFileAsHtml(big, { pool: fakePool });
  assert.equal(calls.length, 1, '超过 256 KiB 的 CSV 必须交给线程池');
  assert.equal(calls[0].op, 'html');
  assert.equal(calls[0].filePath, big);
  assert.match(bigOut.html, /pool/, '池返回什么就用什么');

  // 小文件反过来：不许走池
  const direct = await renderFileAsHtml(small, { pool: fakePool });
  assert.equal(calls.length, 1, '小文件必须留在主线程直出（worker 往返更慢）');
  assert.match(direct.html, /<table/i);
});

// ---------------------------------------------------------------------------
// [#13] 站点口令脱敏
// ---------------------------------------------------------------------------

await test('#13 redactChatSecrets：可调阈值（6 位口令也能打码，默认 8 不误伤）', () => {
  const text = '我的口令是 abc123 别忘了';
  assert.ok(redactChatSecrets(text, ['abc123']).includes('abc123'), '默认阈值 8：6 位不处理（旧行为）');
  const masked = redactChatSecrets(text, ['abc123'], { minExtraLength: 6 });
  assert.equal(masked.includes('abc123'), false, '阈值 6 必须打码');
  assert.match(masked, /ab…/, '打码保留前两位便于辨认');
});

await test('#13 store.redactRoomSecrets：阈值透传，房间里已经发出去的明文被就地打码', () => {
  const bot = store.createBot({ name: '站点主控', role: 'main', persona: '测试' });
  const room = store.ensureDm(bot.id);
  const msg = store.appendMessage({
    roomId: room.id,
    authorType: 'user',
    authorName: '用户',
    text: '登录口令 abc123 收好',
    status: 'done',
  });
  const n = store.redactRoomSecrets(room.id, ['abc123'], { minExtraLength: 6 });
  assert.ok(n >= 1, '至少要改一条');
  const after = store.getMessage(room.id, msg.id);
  assert.equal(String(after.text).includes('abc123'), false, '明文必须被就地替换');
  assert.equal(after.meta?.secretRedacted, true, '要留脱敏标记');
});

await test('#13 接线：stage_site / commit_site 立刻脱敏，confirm_site 卡片文案也脱敏', () => {
  const tools = readSrc('tools.js');
  // stage_site：一收到口令就打码（6 位阈值）
  assert.match(tools, /store\.redactRoomSecrets\?\.\(roomId, \[staged\], \{ minExtraLength: 6 \}\)/);
  // commit_site：入库成功后再打一遍
  assert.match(tools, /store\.redactRoomSecrets\?\.\(roomId, \[committed\], \{ minExtraLength: 6 \}\)/);
  // confirm_site：卡片正文过 redactChatSecrets
  assert.match(tools, /redactChatSecrets\(\s*\n?\s*describeDraftForConfirm\(draft\)/);
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err}`}`);
console.log(`\nv2.1.2 加固：${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);

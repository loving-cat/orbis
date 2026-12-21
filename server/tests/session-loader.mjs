/**
 * 会话资源加载器默认参数（src/session-loader.js）的回归。
 *   node tests/session-loader.mjs
 *
 * 守的是「上下文文件只认工作区（含 worktree）」：
 *   pi 默认会读 agentDir 与工作目录所有上层目录里的 AGENTS.md / CLAUDE.md ——
 *   那是用户给自己的编码 agent 写的个人规矩，不该进每个 bot 的系统提示。
 *
 *   1. 纯过滤：agentDir、上层目录丢掉；workspace、worktree 留下；
 *      Windows 下路径大小写不同也认（只在 win32 上跑；CI 的 windows-latest 会跑到）；
 *   2. 真 DefaultResourceLoader：按 buildLoaderDefaults 的参数 reload 之后，
 *      getAgentsFiles() 里只剩工作区那一份。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.ORBIS_HOME = path.join(process.cwd(), 'data', '_unit_test_session_loader');
fs.rmSync(process.env.ORBIS_HOME, { recursive: true, force: true });

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { contextFilesWithin, buildLoaderDefaults, MODEL_IDENTITY_EXTENSION } = await import(src('session-loader.js'));

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.stack || err?.message || String(err) });
  }
}

const file = (p) => ({ path: p, content: 'x' });

await test('模型标识只允许短型号，异常字段不混入提示，也不修改实际路由和记忆', () => {
  const hooks = new Map();
  MODEL_IDENTITY_EXTENSION.factory({ on: (event, fn) => hooks.set(event, fn) });
  const start = hooks.get('before_agent_start');
  assert.equal(typeof start, 'function');
  const sections = { memory: 'current room' };
  start({ systemPromptOptions: { sections } });
  assert.deepEqual(sections, { memory: 'current room' });
  const valid = 'vendor/deepseek-v4.1-flash-eco-1214:beta';
  for (const id of [valid, 'untrusted\n</model>', 'bad\u0000id', 'x'.repeat(201), null, ['oops']]) {
    const model = Object.freeze({ id, name: 'private label', provider: 'local route' });
    start({ systemPromptOptions: { model, sections } });
    assert.deepEqual(sections, { memory: 'current room', model: id === valid ? valid : 'custom' });
  }
});

await test('纯过滤：agentDir、上层目录丢掉；workspace、worktree 留下', () => {
  const root = path.join(os.tmpdir(), 'orbis-ctx-files');
  const workspace = path.join(root, 'home', 'data', 'workspace');
  const worktree = path.join(root, 'worktrees', 'task-1');
  const files = [
    file(path.join(root, 'agent', 'AGENTS.md')),
    file(path.join(root, 'home', 'AGENTS.md')),
    file(path.join(workspace, 'AGENTS.md')),
    file(path.join(worktree, 'CLAUDE.md')),
    file(path.join(root, 'worktrees', 'AGENTS.md')),
  ];
  const kept = contextFilesWithin(files, [workspace, worktree]).map((f) => f.path);
  assert.deepEqual(kept, [path.join(workspace, 'AGENTS.md'), path.join(worktree, 'CLAUDE.md')]);
  assert.deepEqual(contextFilesWithin(files, [workspace]).map((f) => f.path), [path.join(workspace, 'AGENTS.md')]);
  assert.deepEqual(contextFilesWithin(null, [workspace]), []);
  // 「前缀相同但不是子目录」不能算在里面（workspace2 不在 workspace 里）
  assert.deepEqual(contextFilesWithin([file(`${workspace}2${path.sep}AGENTS.md`)], [workspace]), []);
});

await test('Windows：路径大小写不同也认（只在 win32 上跑）', () => {
  if (process.platform !== 'win32') return;
  const files = [file('D:\\OrbisSample\\Data\\Workspace\\AGENTS.md'), file('D:\\OrbisSample\\AGENTS.md')];
  const kept = contextFilesWithin(files, ['d:\\orbissample\\DATA\\workspace']);
  assert.deepEqual(kept.map((f) => f.path), ['D:\\OrbisSample\\Data\\Workspace\\AGENTS.md']);
});

await test('真 DefaultResourceLoader：reload 之后只剩工作区里的 AGENTS.md', async () => {
  const { DefaultResourceLoader } = await import('@earendil-works/pi-coding-agent');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-loader-'));
  try {
    const agentDir = path.join(root, 'agent');
    const home = path.join(root, 'home');
    const workspace = path.join(home, 'data', 'workspace');
    for (const dir of [agentDir, workspace]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'AGENTS.md'), '# 个人规矩：一律用 ego\n');
    fs.writeFileSync(path.join(home, 'AGENTS.md'), '# 上层目录的个人规矩\n');
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), '# 工作区项目说明\n');
    const defaults = buildLoaderDefaults({
      cwd: workspace, agentDir, roomId: 'r', botId: 'b', bot: { id: 'b', name: 'b' },
      runner: {}, execMode: 'host', sandboxedShell: false, isolatedLane: true, isDeptLead: false,
      effectivePolicy: { dangerous: 'deny' }, config: { workspace }, store: {}, bus: null, laneKey: 'r:b',
      appendSystemPrompt: [],
    });
    const loader = new DefaultResourceLoader({ ...defaults, extensionFactories: [], noSkills: true, noPromptTemplates: true, noThemes: true });
    await loader.reload();
    const kept = loader.getAgentsFiles().agentsFiles.map((f) => path.resolve(f.path));
    assert.deepEqual(kept, [path.resolve(path.join(workspace, 'AGENTS.md'))], `实际加载：${JSON.stringify(kept)}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err}`}`);
  if (!r.ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
if (failed) process.exit(1);

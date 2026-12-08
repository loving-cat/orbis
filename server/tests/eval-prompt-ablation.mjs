/**
 * 运行期提示词消融工具（`tools/eval-prompt-ablation.mjs`）。
 *   node tests/eval-prompt-ablation.mjs
 *
 * ## 守什么
 *
 * 这个工具是用来**裁决删不删提示词**的，所以它自己必须先可信：
 *
 *   1. `omitSections` 必须零副作用 —— 不传与传空集，输出逐字节一致；
 *      传了只剔除那一段，别把邻居带走（这是"改坏所有 bot 却没人发现"的经典形态）。
 *   2. 评分器必须**正反都判对**：good → pass、bad → fail。只跑正例的评分器永远绿。
 *   3. `--dry-run` 只能量成本、不许联网（CI 里没有网络也不该红）。
 *   4. `--live` 真的会发请求、真的会打分 —— 用一个本地假端点验一次，
 *      否则这条路径永远是"写完没人跑过"。
 */
import http from 'node:http';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import {
  CASES,
  SLICES,
  estimateTokens,
  promptWithout,
  representativeBot,
  selfCheckScorers,
  sliceCosts,
  splitBaselineItems,
  stripBaselineItems,
  verdictOf,
} from '../tools/eval-prompt-ablation.mjs';
import { buildAppendSystemPrompt } from '../src/system-prompt.js';
import { CODING_BASELINE_HOWTO } from '../src/coding-baseline.js';

const TOOL = path.join(import.meta.dirname, '..', 'tools', 'eval-prompt-ablation.mjs');

/** 异步跑子进程（父进程要保持事件循环可用，比如自己就是被测端点的宿主）。 */
function spawnAsync(argv, { timeout = 60_000, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, argv, { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status: status ?? (signal ? 1 : 0), stdout, stderr, signal });
    });
  });
}
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`✗ ${name}\n  ${err?.message || err}`);
  }
}

const bot = representativeBot();
const OPTS = { userName: '老板', platform: 'win32', teamRoster: '【团队】花名册快照' };
const full = buildAppendSystemPrompt(bot, OPTS);

await test('★ omitSections 零副作用：不传 / 传空集 / 传 Set() 三种写法逐字节一致', () => {
  const a = buildAppendSystemPrompt(bot, OPTS).join('\n');
  const b = buildAppendSystemPrompt(bot, { ...OPTS, omitSections: [] }).join('\n');
  const c = buildAppendSystemPrompt(bot, { ...OPTS, omitSections: new Set() }).join('\n');
  assert.equal(b, a, '传空数组必须与原样一致');
  assert.equal(c, a, '传空 Set 必须与原样一致');
  assert.ok(a.length > 1000, '夹具本身要够大，否则这条断言没有意义');
});

await test('★ 每个切片只剔除自己那一段（邻居还在、且确实短了）', () => {
  const fullText = full.join('\n');
  for (const slice of SLICES) {
    const cut = promptWithout(slice);
    assert.ok(cut.length < fullText.length, `${slice.key} 剔除后应当变短`);
    // 剔除量应当与体积表一致（同一套算法，互相印证）
    const row = sliceCosts().find((r) => r.key === slice.key);
    assert.ok(row && row.chars > 0, `${slice.key} 的体积统计应当 > 0`);
    assert.equal(fullText.length - cut.length, row.chars, `${slice.key} 的两条计算路径应当吻合`);
  }
});

await test('★ 剔除系统提示段时，别的段落必须还在（防"一刀切"）', () => {
  const cut = buildAppendSystemPrompt(bot, { ...OPTS, omitSections: ['fileRules'] }).join('\n');
  assert.equal(/> {0,2}?【关于文件】/.test(cut), false, '【关于文件】应当被剔除');
  assert.ok(/>?\s?【把活干完】/.test(cut), '【把活干完】不许被连带剔除');
  assert.ok(/>?\s?【别乱翻文件】/.test(cut), '【别乱翻文件】不许被连带剔除');
  assert.ok(cut.includes('【要操作界面时】'), '界面顺序段不许被连带剔除');
});

await test('identify：主控独有的贾维斯段只在 role=main 出现，剔除键对它有效', () => {
  const main = buildAppendSystemPrompt(bot, OPTS).join('\n');
  assert.ok(main.includes('【贾维斯总管家权限】'));
  const noJarvis = buildAppendSystemPrompt(bot, { ...OPTS, omitSections: ['jarvisPermissions'] }).join('\n');
  assert.equal(noJarvis.includes('【贾维斯总管家权限】'), false);
  const member = buildAppendSystemPrompt({ ...bot, role: 'member' }, OPTS).join('\n');
  assert.equal(member.includes('【贾维斯总管家权限】'), false, '非主控本来就没有这段');
});

await test('★ 评分器正反夹具全部符合预期（自检不许有假绿/假红）', () => {
  const broken = selfCheckScorers();
  assert.deepEqual(broken, [], broken.join(' | '));
  for (const [id, c] of Object.entries(CASES)) {
    assert.equal(typeof c.ask, 'string', `${id} 缺 ask`);
    assert.equal(c.judge(c.good), true, `${id} 正例必须 pass`);
    assert.equal(c.judge(c.bad), false, `${id} 反例必须 fail`);
    assert.ok(c.good !== c.bad);
  }
});

await test('每个切片至少挂 3 条用例（1~2 条太容易全对/全错），用例 id 都真实存在', () => {
  assert.ok(SLICES.length >= 8 && SLICES.length <= 9, `切片数应为 8~9，实际 ${SLICES.length}`);
  for (const slice of SLICES) {
    assert.ok(slice.cases.length >= 3, `${slice.key} 只有 ${slice.cases.length} 条用例（要 >= 3）`);
    for (const id of slice.cases) assert.ok(CASES[id], `${slice.key} 引用了不存在的用例 ${id}`);
  }
  const used = new Set(SLICES.flatMap((s) => s.cases));
  for (const id of Object.keys(CASES)) assert.ok(used.has(id), `用例 ${id} 没被任何切片使用（白写）`);
});

await test('baseline 拆条：编号与续行都完整，剔除后其余条目还在', () => {
  const items = splitBaselineItems(CODING_BASELINE_HOWTO);
  assert.ok(items.length >= 15, `baseline 条目数异常：${items.length}`);
  assert.equal(items[0].no, 1);
  const stripped = stripBaselineItems(CODING_BASELINE_HOWTO, [1, 2]);
  assert.equal(stripped.includes('1. Read before you write'), false);
  assert.equal(stripped.includes('2. Never run a destructive command'), false);
  assert.ok(stripped.includes('5. Definition of done'), '别的条目不许被带走');
});

await test('estimateTokens：中文按 0.65/字、ASCII 按 4 字符 1，量级合理', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('x'.repeat(400)), 100);
  assert.equal(estimateTokens('中'.repeat(100)), 65);
  // 同长度下中文更贵：0.65/字 vs 0.25/字
  assert.ok(
    estimateTokens('中'.repeat(40)) > estimateTokens('x'.repeat(40)) * 2,
    '同长度中文大约是 ASCII 的 2.6 倍',
  );
});

await test('verdictOf：Δ 越大越倾向删，负值一律保留', () => {
  assert.match(verdictOf(-0.5), /保留/);
  assert.match(verdictOf(-0.2), /保留/);
  assert.match(verdictOf(0), /下沉为代码护栏/);
  assert.match(verdictOf(0.2), /删除/);
});

await test('★ CLI --dry-run：零网络、退出码 0、表里有全量与切片', () => {
  const run = spawnSync(process.execPath, [TOOL, '--dry-run'], { encoding: 'utf8' });
  assert.equal(run.status, 0, `应当成功：\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /系统提示全量：\d+ 字/);
  assert.match(run.stdout, /identityAndTone/);
  assert.match(run.stdout, /评分器自检/);
  assert.equal(/✗/.test(run.stdout), false, 'dry-run 不许有红');
});

await test('CLI --dry-run --json：机器可读，字段齐全', () => {
  const run = spawnSync(process.execPath, [TOOL, '--dry-run', '--json'], { encoding: 'utf8' });
  assert.equal(run.status, 0);
  const json = JSON.parse(run.stdout);
  assert.equal(json.cases, Object.keys(CASES).length);
  assert.equal(json.slices.length, SLICES.length);
  for (const row of json.slices) {
    assert.ok(row.chars > 0 && row.tokens >= 0 && row.pct >= 0);
  }
});

await test('★ CLI --live：对着本地假端点真跑一轮（Δ 应为 0，判"下沉为代码护栏"）', async () => {
  // 假端点：无论 system 是哪一臂，都返回该用例的 good 样本 → 两臂都对 → Δ=0。
  const byAsk = new Map(Object.values(CASES).map((c) => [c.ask, c.good]));
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const payload = JSON.parse(body || '{}');
      const user = payload.messages?.find((m) => m.role === 'user')?.content ?? '';
      const content = byAsk.get(user) ?? '（假端点：没有这个用例）';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    // ★ 必须用异步 spawn：spawnSync 会阻塞父进程的事件循环，
    //   而假端点就跑在父进程里 —— 同步调用会自己把自己锁死。
    const run = await spawnAsync([TOOL, '--live', '--runs=1', '--slice=identityAndTone'], {
      timeout: 60_000,
      env: {
        ...process.env,
        ORBIS_EVAL_BASE_URL: `http://127.0.0.1:${port}/v1`,
        ORBIS_EVAL_API_KEY: 'test-key',
        ORBIS_EVAL_MODEL: 'fake-model',
      },
    });
    assert.equal(run.status, 0, `应当成功：\n${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /identityAndTone/);
    assert.match(run.stdout, /Δ\+?0/);
    assert.match(run.stdout, /下沉为代码护栏/);
  } finally {
    server.close();
  }
});

await test('CLI --live 缺环境变量：明确报错、不静默跳过', () => {
  const run = spawnSync(process.execPath, [TOOL, '--live'], {
    encoding: 'utf8',
    env: { ...process.env, ORBIS_EVAL_BASE_URL: '', ORBIS_EVAL_API_KEY: '', ORBIS_EVAL_MODEL: '' },
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /ORBIS_EVAL_BASE_URL/);
});

const failed = results.filter((r) => !r.ok);
console.log(`\neval-prompt-ablation：${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);

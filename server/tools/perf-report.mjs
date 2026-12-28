#!/usr/bin/env node
/**
 * 只读性能报告（SPEC-PERF-V1 §10）。
 *
 *   node tools/perf-report.mjs                 # 用默认数据目录
 *   node tools/perf-report.mjs --data=DIR      # 指定数据目录
 *   node tools/perf-report.mjs --json          # 输出机器可读 JSON
 *   node tools/perf-report.mjs --since=2026-12-22   # 调用类统计只看这天（UTC 0 点）之后
 *
 * ## 只打聚合，不打正文
 *
 * 这个报告是要**贴出去**的（贴进 issue、贴给同事、贴进提交说明），所以：
 *   · 不输出消息正文、工具参数、文件名、绝对路径；
 *   · 不输出供应商身份（baseUrl / endpoint / 密钥名），模型只用序号；
 *   · 不输出会话文件名（里面带时间戳与 id）。
 *
 * ## 数据来源
 *
 *   1. `<dataDir>/run-stats.json`：运行记录（`endedBy` / TTFT / SDK 重试等待 / 失败分类）；
 *   2. `<dataDir>/sessions/*.jsonl`：每条 assistant 消息带 `durationMs`，
 *      工具调用与工具结果按条计数 —— 用来切「等模型 vs 跑工具」；
 *      同一批文件再交给 `src/context-report.js` 算「上下文」段：每次调用的提示 token、
 *      在用会话（`state.json` 的 `sessions` 指着的文件）的当前构成、重复注入、
 *      工具重复执行与回放思考的计费系数。
 *
 * 两者都缺失时如实说"没有数据"，不造零。
 */
import fs from 'node:fs';
import path from 'node:path';

import { aggregateByDay, summarize } from '../src/run-stats.js';
import { analyzeSession, summarizeContext } from '../src/context-report.js';

const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a === `--${name}`) != null;
const value = (name) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};

// 只有没给 `--data` 时才去读 config（它会带来 store / 平台目录判断这些副作用；
// 测试与 CI 永远显式传 --data，走不到这条路径）。
let dataDir = value('data');
if (!dataDir) {
  try {
    const { config } = await import('../src/config.js');
    dataDir = config?.dataDir ?? '';
  } catch {
    dataDir = '';
  }
}

// `--since=YYYY-MM-DD`：只影响「上下文」段里按调用统计的数（提示 token、增量回归、工具重复），
// 当前构成永远看此刻。解析失败按不限处理，不猜。
const sinceArg = value('since');
const since = sinceArg && Number.isFinite(Date.parse(sinceArg)) ? Date.parse(sinceArg) : 0;

const pct = (sorted, q) => (sorted.length
  ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]
  : null);

function readRunStats(dir) {
  const file = path.join(dir, 'run-stats.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const records = Array.isArray(raw?.records) ? raw.records : [];
    return { records, days: raw?.days ?? {} };
  } catch {
    return { records: [], days: {} };
  }
}

/**
 * 扫会话文件：只取「一轮多久」与「工具调用/结果有多少、多久」。
 *
 * 会话行形状（pi）：`{ type:'message', message:{ role, durationMs?, usage?, content? } }`。
 * 认不出来的行直接跳过 —— 报告宁可少一行，也不能因为一条怪数据炸掉。
 */
/**
 * 还被 `state.json` 的 `sessions` 指着的会话文件名（模型当前真在用的上下文）。
 * 读不到 state.json 时返回 null：调用方把所有文件都当在用（测试 fixture 常见）。
 */
function liveSessionNames(dir) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    const files = Object.values(state?.sessions ?? {}).filter((v) => typeof v === 'string');
    return new Set(files.map((f) => path.basename(f.replace(/\\/g, '/'))));
  } catch {
    return null;
  }
}

function readSessions(dir) {
  const out = {
    files: 0, assistantRounds: 0, modelMs: [], toolCalls: 0, toolMs: [], skipped: 0,
    contextSessions: [],
  };
  let names = [];
  try {
    names = fs.readdirSync(path.join(dir, 'sessions')).filter((n) => n.endsWith('.jsonl'));
  } catch {
    return out;
  }
  out.files = names.length;
  const live = liveSessionNames(dir);
  for (const name of names) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(dir, 'sessions', name), 'utf8');
    } catch {
      out.skipped++;
      continue;
    }
    const entries = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row = null;
      try {
        row = JSON.parse(line);
      } catch {
        out.skipped++;
        continue;
      }
      if (row && typeof row === 'object') entries.push(row);
      const message = row?.message;
      if (row?.type !== 'message' || !message) continue;
      const ms = Number(message.durationMs);
      if (message.role === 'assistant') {
        out.assistantRounds++;
        if (Number.isFinite(ms) && ms > 0) out.modelMs.push(Math.round(ms));
        const parts = Array.isArray(message.content) ? message.content : [];
        out.toolCalls += parts.filter((p) => p?.type === 'toolCall' || p?.type === 'tool_use').length;
      } else if (message.role === 'toolResult' || message.role === 'tool') {
        if (Number.isFinite(ms) && ms > 0) out.toolMs.push(Math.round(ms));
      }
    }
    // 每个文件只留数字（正文不出这个函数）
    out.contextSessions.push({ stats: analyzeSession(entries, { since }), live: live ? live.has(name) : true });
  }
  return out;
}

function buildReport(dir) {
  const { records, days } = readRunStats(dir);
  const sessions = readSessions(dir);
  const summary = summarize(records);

  const modelMs = sessions.modelMs.slice().sort((a, b) => a - b);
  const toolMs = sessions.toolMs.slice().sort((a, b) => a - b);
  const modelTotal = modelMs.reduce((a, b) => a + b, 0);
  const toolTotal = toolMs.reduce((a, b) => a + b, 0);
  const busyTotal = modelTotal + toolTotal;

  const failed = records.filter((r) => r && r.ok === false);
  const failMs = failed.reduce((acc, r) => acc + (Number(r.ms) || 0), 0);
  const failDurations = failed.map((r) => Number(r.ms) || 0).filter((n) => n > 0).sort((a, b) => a - b);

  return {
    dataDirGiven: Boolean(dir),
    runs: {
      total: summary.runs,
      succeeded: summary.succeeded,
      failed: summary.failed,
      p50Ms: summary.p50Ms,
      p90Ms: summary.p90Ms,
      totalMs: summary.totalMs,
      // 失败运行吃掉了多少运行时长（立项值 53%）
      failTimeShare: summary.totalMs > 0 ? Number((failMs / summary.totalMs).toFixed(3)) : null,
      failedP50Ms: pct(failDurations, 0.5),
      failedP90Ms: pct(failDurations, 0.9),
    },
    endedBy: summary.endedBy,
    failKinds: summary.failKinds,
    timing: {
      // 每条记录先取自己最坏一轮，再取中位数/最大值（见 run-stats.summarize）
      ttftMsP50: summary.ttftMsP50,
      ttftMsMax: summary.ttftMsMax,
      sdkRetryWaitMs: summary.sdkRetryWaitMs,
      recordsWithTiming: summary.timingRecords,
    },
    cache: {
      hitRate: summary.cacheHitRate,
      inputTotal: summary.inputTotal,
      unknownRecords: summary.unknownCacheRecords,
      // 总数会盖住最近的下跌，另列最近几天
      recentDays: Object.entries(aggregateByDay(records)).sort(([a], [b]) => (a < b ? -1 : 1)).slice(-7)
        .map(([day, s]) => ({ day, hitRate: s.cacheHitRate, inputTotal: s.inputTotal })),
    },
    sessions: {
      files: sessions.files,
      assistantRounds: sessions.assistantRounds,
      skippedLines: sessions.skipped,
      modelMs: { p50: pct(modelMs, 0.5), p90: pct(modelMs, 0.9), total: modelTotal },
      toolCalls: sessions.toolCalls,
      toolMs: { p50: pct(toolMs, 0.5), p90: pct(toolMs, 0.9), total: toolTotal },
      // 「时间花在哪」：等模型 vs 跑工具（立项值 75% / 25%）
      modelShare: busyTotal > 0 ? Number((modelTotal / busyTotal).toFixed(3)) : null,
    },
    // 上下文段：上下文治理（收起旧输出 / 去重注入 / 压缩预算）前后的对照基线
    context: { since: since ? new Date(since).toISOString().slice(0, 10) : null, ...summarizeContext(sessions.contextSessions) },
    days: Object.keys(days).length,
  };
}

const report = buildReport(dataDir);

if (flag('json')) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  const r = report;
  const line = (label, value) => console.log(`  ${label.padEnd(22)} ${value ?? '—'}`);
  const pctOf = (v) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);
  console.log('\nOrbis 性能报告（只读聚合，不含正文/路径/供应商）\n');
  console.log('运行');
  line('总运行 / 成功 / 失败', `${r.runs.total} / ${r.runs.succeeded} / ${r.runs.failed}`);
  line('时长 p50 / p90', `${r.runs.p50Ms ?? '—'} ms / ${r.runs.p90Ms ?? '—'} ms`);
  line('失败吃掉时长占比', r.runs.failTimeShare == null ? '—' : `${(r.runs.failTimeShare * 100).toFixed(1)}%`);
  line('失败判定 p50 / p90', `${r.runs.failedP50Ms ?? '—'} ms / ${r.runs.failedP90Ms ?? '—'} ms`);
  console.log('\n结束方式（endedBy）');
  const ended = Object.entries(r.endedBy ?? {}).sort((a, b) => b[1] - a[1]);
  if (!ended.length) line('（无）', '—');
  for (const [kind, n] of ended) line(kind, n);
  console.log('\n失败分类（failKinds）');
  const kinds = Object.entries(r.failKinds ?? {}).sort((a, b) => b[1] - a[1]);
  if (!kinds.length) line('（无）', '—');
  for (const [kind, n] of kinds) line(kind, n);
  console.log('\n首字延迟（TTFT，每条运行先取最坏一轮）');
  line('p50 / 最大', `${r.timing.ttftMsP50 ?? '—'} ms / ${r.timing.ttftMsMax ?? '—'} ms`);
  line('SDK 重试等待合计', `${r.timing.sdkRetryWaitMs ?? '—'} ms`);
  line('带埋点的运行数', `${r.timing.recordsWithTiming}/${r.runs.total}`);
  console.log('\n缓存命中');
  line('命中率', pctOf(r.cache.hitRate) + (r.cache.unknownRecords ? `（另有 ${r.cache.unknownRecords} 条没有数字，未计入）` : ''));
  line('最近几天', r.cache.recentDays.map((d) => `${d.day.slice(5)} ${pctOf(d.hitRate)}`).join(' · ') || null);
  console.log('\n会话（时间花在哪）');
  line('会话文件 / assistant 轮', `${r.sessions.files} / ${r.sessions.assistantRounds}`);
  line('等模型 p50 / p90', `${r.sessions.modelMs.p50 ?? '—'} ms / ${r.sessions.modelMs.p90 ?? '—'} ms`);
  line('工具批次', r.sessions.toolCalls);
  line('跑工具 p50 / p90', `${r.sessions.toolMs.p50 ?? '—'} ms / ${r.sessions.toolMs.p90 ?? '—'} ms`);
  line('等模型占比', r.sessions.modelShare == null ? '—' : `${(r.sessions.modelShare * 100).toFixed(1)}%`);
  const c = r.context;
  const num = (v) => (v == null ? '—' : Number(v).toLocaleString('en-US'));
  console.log(`\n上下文（每次调用的提示与当前构成${c.since ? `；调用类统计自 ${c.since} 起` : ''}）`);
  line('调用次数 / 缓存命中', `${num(c.calls.n)} / ${pctOf(c.calls.cacheShare)}`);
  line('提示 p50 / p90', `${num(c.calls.promptP50)} / ${num(c.calls.promptP90)} token`);
  line('提示 p99 / 最大', `${num(c.calls.promptP99)} / ${num(c.calls.promptMax)} token`);
  line('在用会话 / 会话文件', `${c.sessions.live} / ${c.sessions.files}`);
  const labels = {
    toolResult: '工具输出', thinking: '回放思考', toolCall: '工具参数', assistantText: 'bot 正文',
    userTranscript: '群聊记录', userGroupRules: '群规与花名册', userBrief: '简报与前置', userOther: '用户原话等',
    summary: '压缩摘要', system: '系统提示', tools: '工具定义',
  };
  const shares = Object.entries(c.composition.shares ?? {}).filter(([, v]) => v).sort((a, b) => b[1] - a[1]);
  if (!shares.length) line('构成（在用会话）', '—');
  for (const [key, v] of shares) line(`构成·${labels[key] ?? key}`, pctOf(v));
  line('user 侧重复行', pctOf(c.userRepeatShare));
  line('工具重复执行', `${pctOf(c.toolReexecution.rate)}（${c.toolReexecution.repeats}/${c.toolReexecution.calls}）`);
  line('压缩次数', c.compactions);
  console.log('\n回放思考的计费系数（≈1 全额计费 / ≈0 未计；同回合 · 跨回合）');
  if (!c.reasoning.length) line('（无）', '—');
  for (const m of c.reasoning) {
    const fmt = (x) => (x.think == null ? `— (n=${x.n})` : `${x.think} (n=${x.n})`);
    line(`模型${m.label} ${m.family}`, `${fmt(m.within)} · ${fmt(m.cross)}`);
  }
  console.log('');
  if (!r.runs.total && !r.sessions.files) {
    console.log('（没有读到达数据：用 --data=<数据目录> 指定，或先跑一段时间）\n');
  }
}

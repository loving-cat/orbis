#!/usr/bin/env node
/**
 * 规格进度与台账真实性自检（CI 用）。
 *
 *   node scripts/check-spec-progress.mjs
 *
 * ## 为什么需要它
 *
 * 文档会随着提交慢慢“过期失真”：写了某个 commit 却不存在、列了某个路径但早被删掉或尚未新建。
 * 本脚本把 `docs/` 里的规格与进度台账当成可校验对象：
 *   1. 行内反引号里的 commit hash，必须能在 git 历史里查到且类型为 commit（浅克隆时跳过历史校验）；
 *      —— 只查下面那 7 份核心台账，别的文档里的历史 SHA 属于考古记录，不追；
 *   2. 行内反引号里的仓内文件路径（server/app/scripts/docs/.github），除非该行显式标明未落地，否则必须真实存在。
 *      —— 这一步扫**全部** `docs/*.md`。只查 7 份台账时，别的文档里的死路径
 *      （早就挪走/改名了）没人发现，读文档的人照着敲就是 404。
 *      构建产物（`app/build/...`、`dist/...`）不算文档引用的源文件，跳过。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

/**
 * `--paths-only`：只校路径，不碰 git 历史。
 *
 * 给「没有 .git 的沙箱」用（`scripts/eval-agent-docs.mjs` 会造这种沙箱来验证
 * 反面补丁会不会被拦住）。CI 不用它 —— 那儿 HISTORY 是能查的，不该放过。
 */
const PATHS_ONLY = process.argv.includes('--paths-only');

const LEDGER_FILES = [
  'docs/DEV-RULES.md',
  'docs/spec-convergence-v1.md',
  'docs/PERMISSIONS-INVENTORY.md',
  'docs/taskrun-gaps.md',
  'docs/acceptance-matrix.md',
  'docs/ROADMAP-2.0.md',
  'docs/SPEC-CHIEF-SUMMARY.md',
];

const PLANNED_MARKERS = ['待新增', '（新）', '未开始', '不存在', '❌'];

/** 全部文档：路径校验扫这一批（比台账宽，见文件头第 2 条）。 */
function allDocFiles() {
  const dir = path.join(ROOT, 'docs');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort();
  } catch {
    return [];
  }
  return names.map((n) => `docs/${n}`);
}

const LEDGER_SET = new Set(LEDGER_FILES);

function runGit(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
}

let isShallow = false;
if (!PATHS_ONLY) {
  try {
    isShallow = runGit(['rev-parse', '--is-shallow-repository']) === 'true';
  } catch (err) {
    console.error(`✗ 无法读取 git 仓库状态：${err?.message || err}`);
    process.exit(1);
  }
}

const problems = [];
const checkedShas = new Set();
const checkedPaths = new Set();

const ALL_DOCS = allDocFiles();
const PATH_DOCS = [...new Set([...LEDGER_FILES, ...ALL_DOCS])];

for (const relDoc of PATH_DOCS) {
  const fullDoc = path.join(ROOT, relDoc);
  if (!fs.existsSync(fullDoc)) {
    problems.push(`缺少台账文档：${relDoc}`);
    continue;
  }
  const checkShas = !PATHS_ONLY && LEDGER_SET.has(relDoc);

  const lines = fs.readFileSync(fullDoc, 'utf8').split(/\r?\n/);
  let inFence = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    if (checkShas) for (const m of line.matchAll(/`([0-9a-f]{7,40})`/g)) {
      const sha = m[1];
      if (/^\d+$/.test(sha)) continue;
      checkedShas.add(sha);
      if (isShallow) continue;
      try {
        const objType = runGit(['cat-file', '-t', sha]);
        if (objType !== 'commit') {
          problems.push(`${relDoc}:${idx + 1} 引用 \`${sha}\` 不是 commit（实际为 ${objType}）`);
        } else {
          // ★ 光「对象存在」不够（2026-11-19 实测踩到）：rebase 之后旧提交对象
          //   还躺在 .git/objects 里，cat-file 查得到，但它不在任何分支上 ——
          //   换台机器 clone 就核验不到了。必须真的在 HEAD 的祖先链上。
          try {
            runGit(['merge-base', '--is-ancestor', sha, 'HEAD']);
          } catch {
            problems.push(
              `${relDoc}:${idx + 1} 引用的 commit \`${sha}\` 不在 HEAD 的历史上（rebase 前的孤儿？）`,
            );
          }
        }
      } catch {
        problems.push(`${relDoc}:${idx + 1} 引用的 commit \`${sha}\` 在当前 git 历史中不存在`);
      }
    }

    const isPlannedLine = PLANNED_MARKERS.some((mark) => line.includes(mark));
    for (const m of line.matchAll(/`((?:server|app|scripts|docs|\.github)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)`/g)) {
      const target = m[1];
      if (target.includes('*') || target.includes('{') || isPlannedLine) continue;
      // 构建产物不是“仓内源文件”：谁 clone 下来都不会有 app/build / dist，不该判红
      if (target.startsWith('dist/') || target.includes('/build/')) continue;
      checkedPaths.add(target);
      if (!fs.existsSync(path.join(ROOT, target))) {
        problems.push(`${relDoc}:${idx + 1} 引用的文件 \`${target}\` 不存在`);
      }
    }
  }
}

if (problems.length) {
  console.log('✗ 规格台账校验失败：');
  for (const p of problems) console.log(`  · ${p}`);
  process.exit(1);
}

const shaNote = isShallow
  ? `${checkedShas.size} 个 commit SHA（浅克隆跳过历史查重）`
  : `${checkedShas.size} 个 commit SHA 已核验`;
console.log(
  `✓ 规格台账与仓库一致（${LEDGER_FILES.length} 份台账 / ${PATH_DOCS.length} 份文档的路径 / `
  + `${shaNote} / ${checkedPaths.size} 个路径真实存在）`,
);

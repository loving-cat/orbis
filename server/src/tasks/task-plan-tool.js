/**
 * 负责人**先列计划、再按计划派活**的工具。
 *
 * ## 为什么需要它
 *
 * 正常团队是这么运作的：先有一份分工方案（谁做什么、先后、交付什么），
 * 然后照着分发。没有这份方案的「派活」是一次性的、不可复核的 ——
 * 出了偏差没人知道该对齐到哪里。
 *
 * 有了计划之后：
 *   · 用户能在任务详情里看到「这件事打算怎么做」；
 *   · 负责人自己每一轮都能读到这份计划，按它对齐而不是每轮重新想；
 *   · 派活时可以标明属于计划里的哪一条，缺了哪条一目了然。
 *
 * ## 边界
 *
 *   · 只写计划，不派活、不改目标、不动验收；
 *   · 计划存在 progress.checkpoint（受版本保护，改版会重建）；
 *   · 同一轮重复调用是覆盖，不是追加（负责人可以修订自己的计划）。
 */
import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { readManagedSubmission, SUBMISSION } from '../coordination/task-context.js';
import { fileClaimList } from './task-file-claims.js';
import { detectDependencyCycle, normalizeDependsOn, planStepNote } from './task-dag.js';
import { applyPlanToChildren } from './task-subtasks.js';

const ok = (text, details = {}) => ({ content: [{ type: 'text', text }], details });
const error = (text) => ({ content: [{ type: 'text', text }], isError: true });

/** 计划最多几条分工：够表达一个部门的分工，又不会变成没人看的清单。 */
const MAX_STEPS = 12;

/** 单条分工的文本上限。 */
const MAX_STEP_CHARS = 300;

/**
 * 一条 step 的依赖步骤号（已洗成数字）。
 *
 * 只允许指向“已经出现的更早条目”：写在后面的依赖要么是笔误，要么就是环。
 * 洗不掉的原始值记到 `dependsOnRejected`，由 `normalizePlan` 统一报错 ——
 * 默默丢掉一条依赖等于偷瞄改计划，下游会提前开跑。
 */
function depsOfStep(raw, taken) {
  const known = [];
  for (let i = 1; i <= taken; i += 1) known.push(String(i));
  const out = normalizeDependsOn(raw?.dependsOn, known);
  return { ids: out.ids.map((n) => Number(n)), rejected: out.rejected };
}

/**
 * 把负责人给的分工整理成可存的结构。
 *
 * 每条可以带依赖（前置**步骤序号**，如 `[1, 2]`）与把关位（`checkpoint`）：
 *   · 依赖只允许指向本计划里已经出现的更早条目（向后依赖会成环）；
 *   · 整份计划落盘前跑一次环检测，有环就整份拒收（fail-closed）。
 *
 * @param {Array<object>} steps
 * @param {Array<object>} members 部门成员（用于解析 assignee）
 * @returns {{ok:boolean, steps?:Array, text?:string}}
 */
export function normalizePlan(steps, members = []) {
  if (!Array.isArray(steps) || !steps.length) return { ok: false, text: '计划至少要有一条分工。' };
  const byName = new Map();
  const byId = new Map();
  for (const m of members) {
    if (!m || !m.id) continue;
    byId.set(String(m.id), m);
    const name = String(m.name ?? '').trim();
    if (name && !byName.has(name)) byName.set(name, m);
  }
  const out = [];
  for (const raw of steps.slice(0, MAX_STEPS)) {
    const task = String(raw?.task ?? raw?.requirement ?? '').trim().slice(0, MAX_STEP_CHARS);
    if (!task) continue;
    const who = String(raw?.member ?? raw?.assignee ?? '').trim();
    // ★ 模型常直接把 botId 填进 member（它手里两个都有）。存进 memberName 的话，
    //   界面上「负责人」那一列就变成 `b_xxxx` —— 用户原话「任务面板里露出 botId」。
    //   命中成员时一律存真实 name，只有解析不到的人名才原样保留。
    const hit = byId.get(who) ?? byName.get(who) ?? null;
    const botId = hit ? String(hit.id) : null;
    const displayName = String(hit?.name ?? '').trim() || who || '未指定';
    const deps = depsOfStep(raw, out.length);
    out.push({
      task,
      memberName: displayName,
      memberBotId: botId,
      deliverable: String(raw?.deliverable ?? '').trim().slice(0, MAX_STEP_CHARS),
      // 这条分工要动哪些文件。派活时带上它，搅车的活才会排队。
      files: fileClaimList(raw?.files).files,
      // ★ 受控 DAG：前置步骤号 + 要不要先由负责人把关。
      //   步骤号只认“本计划里已出现的更早条目”，否则就是环或笔误。
      dependsOn: deps.ids,
      dependsOnRejected: deps.rejected,
      checkpoint: raw?.checkpoint === true,
    });
  }
  if (!out.length) return { ok: false, text: '没有可用的分工条目（每条要有 task）。' };
  const badDeps = [];
  out.forEach((step, index) => {
    for (const bad of step.dependsOnRejected ?? []) {
      badDeps.push(`第 ${index + 1} 条的依赖 ${String(bad.raw)} 不是前面已有的步骤号`);
    }
  });
  if (badDeps.length) return { ok: false, text: badDeps.join('；') + '（只能依赖排在它前面的条目）' };
  for (const step of out) delete step.dependsOnRejected;
  // 整份计划一次环检测：单条合法、合起来成环的情形（A→C, B→A…）只能在这里拦。
  const cycle = detectDependencyCycle(out.map((step, index) => ({
    id: String(index + 1),
    dependsOn: (step.dependsOn ?? []).map((n) => String(n)),
  })));
  if (!cycle.ok) {
    return { ok: false, text: '这份计划的依赖成环：' + cycle.cycle.join(' → ') + '（只能依赖排在它前面的条目）' };
  }
  return { ok: true, steps: out };
}

/** 把计划渲染成给模型/用户看的一段文本。
 *
 * 依赖与把关位必须看得见：负责人之后靠这段对齐，用户也靠它判断
 * “为什么第 3 条还没开始”。
 */
export function renderPlan(steps) {
  if (!Array.isArray(steps) || !steps.length) return '';
  return steps
    .map((s, i) => {
      // 与负责人每轮读到的计划同一句说明（task-dag.planStepNote），两处不会说成两样
      const note = planStepNote(s, i);
      return (i + 1) + '. ' + s.memberName + '：' + s.task
        + (s.deliverable ? '（交付：' + s.deliverable + '）' : '')
        + (note ? '［' + note + '］' : '');
    })
    .join('\n');
}

/**
 * 计划里可解析的候选成员：**房间成员优先，花名册兜底**。
 *
 * ★ 为什么不能只看 `room.botIds`：负责人会在主控私聊里派活给别的房间的 Bot，
 *   也可能直接引用花名册里的名字。少了兜底，这些条目解析不到成员，
 *   计划里的负责人就退化成一串 botId 显示给用户。
 *
 * 抽成独立函数是为了能单测这条收集规则（不依赖 runner 的受管提交流程）。
 *
 * @param {object} store
 * @param {string} roomId
 * @returns {Array<{id:string, name:string, role:string}>}
 */
export function planMembersFor(store, roomId) {
  const room = store?.getRoom?.(roomId);
  const members = [];
  const seen = new Set();
  const push = (b) => {
    if (!b?.id || seen.has(b.id)) return;
    seen.add(b.id);
    members.push({ id: b.id, name: b.name, role: b.role });
  };
  for (const id of room?.botIds ?? []) push(store.getBot?.(id));
  for (const b of store?.listBots?.() ?? []) push(b);
  return members;
}

/**
 * 构造「列出计划」工具。
 *
 * @param {object} p
 * @param {object} p.runner
 * @param {object} p.store
 * @param {string} p.roomId
 * @param {string} p.botId
 * @param {string|null} [p.laneKey] 本会话泳道键（分档/兜底换模型时负责人跑在 `#fb` 泳道上）
 */
export function buildPlanTool({ runner, store, roomId, botId, laneKey = null }) {
  const taskRuns = store.taskRuns;
  return defineTool({
    name: 'task_plan',
    label: '★ 列出这次的分工计划',
    description:
      '在派活**之前**先写出这件事怎么做：每条写清交给谁、要做什么、交付什么。'
      + '写好之后再照它一个一个派出去；之后每一轮你都会读到这份计划，按它对齐。'
      + '同一轮重复调用是修订计划（覆盖），不是追加。'
      + '仅在受管任务轮次可用；普通群聊直接在回复正文里用「@成员名字」派活或写分工即可，无需调用本工具。',
    parameters: Type.Object({
      steps: Type.Array(
        Type.Object({
          member: Type.String({ description: '交给谁（成员名字或 id）' }),
          task: Type.String({ description: '这个人要做什么' }),
          deliverable: Type.Optional(Type.String({ description: '交付什么' })),
          files: Type.Optional(
            Type.Array(Type.String(), {
              description:
                '这条分工要改的文件/目录（仓库内相对路径）。填了就能把撞车的活排开；不确定就留空。',
            }),
          ),
          dependsOn: Type.Optional(
            Type.Array(Type.Number(), {
              description: '前置步骤序号（如 [1, 2]）：它们都交付后这条才能开始。只能指向排在它前面的条目。',
            }),
          ),
          checkpoint: Type.Optional(
            Type.Boolean({
              description: '前置都完成后，先把你（负责人）叫起来审一下再放行这一条（默认直接开跑）。',
            }),
          ),
        }),
        { description: '分工清单：按你希望的执行先后排列' },
      ),
    }),
    execute: async (_toolCallId, params) => {
      const submission = readManagedSubmission({ runner, taskRuns, roomId, botId, laneKey });
      if (submission.kind === SUBMISSION.invalid) return error('现在不能写计划：' + submission.text);
      if (submission.kind !== SUBMISSION.managed) {
        // 普通群聊没有受管任务：直接说清替代做法，别让负责人以为系统坏了。
        return error(
          '当前没有受管任务（本轮是普通群聊），无需调用 task_plan；'
          + '请直接在回复正文里列出分工计划并用「@成员名字」派活。',
        );
      }
      // ★ 受管提交里没有 taskRun 对象，只有身份字段。
      //   原来读 submission.taskRun 恒为 undefined，这个工具一调用就崩
      //   （Cannot read properties of undefined），等于完全不可用。
      const loaded = taskRuns.read(submission.taskRunId);
      const run = loaded?.status === 'found' ? loaded.taskRun : null;
      if (!run) return error('找不到当前任务，不能写计划。');

      const members = planMembersFor(store, roomId);

      const normalized = normalizePlan(params?.steps, members);
      if (!normalized.ok) return error(normalized.text);

      const text = renderPlan(normalized.steps);
      const updated = await taskRuns.mutate(run.id, {
        mutate: (current) => {
          if (!current) return null;
          if (current.revision !== submission.revision) return null;
          return {
            ...current,
            progress: { ...(current.progress ?? {}), checkpoint: text },
            plan: { steps: normalized.steps, at: Date.now(), revision: current.revision },
          };
        },
      });
      // 版本对不上时 mutate 是「不改」（changed:false），不能当成写进去了
      if (!updated?.ok || updated.changed === false) return error('计划没写进去：任务已被改动，重新读一次再写。');

      // ★ 已经派出去、还没开始的活也按这份计划补上依赖/把关（先派活、后写计划的情形）；
      //   之前因前置没派出而挂起的活，按修订后的计划重新核一遍能不能接上。
      try {
        await applyPlanToChildren({ taskRuns, parentTaskRun: updated.taskRun ?? run });
      } catch {
        // 补依赖失败不影响计划本身已经登记（下一次派活时还会再核）
      }

      const missing = normalized.steps.filter((s) => !s.memberBotId);
      const gated = normalized.steps.some((s) => (s.dependsOn ?? []).length || s.checkpoint === true);
      return ok(
        '计划已登记，共 ' + normalized.steps.length + ' 条：\n' + text
          + (missing.length
            ? '\n注意：这些条目没对上部门成员：' + missing.map((s) => s.memberName).join('、')
            : '')
          + '\n接下来按这个顺序用 assign_member_task 或 @ 一个一个派出去。'
          + (gated ? '计划里写的依赖与把关会在派活时自动带上，不用再重复写。' : ''),
        { steps: normalized.steps },
      );
    },
  });
}
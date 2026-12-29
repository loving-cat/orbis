/** 任务成果与公开视图。只处理已核验的任务快照与附件元数据，不访问存储。 */
import { retriesByItself } from './task-contract.js';
import { userPhaseOf, USER_PHASE } from './task-transport.js';

const needs = {
  paused_budget: '额度已用完，请追加额度',
  waiting_input: '等待用户回答',
  waiting_approval: '等待批准',
  blocked: '任务受阻',
};

export function taskStatus(run) {
  const active = { phase: USER_PHASE.active, state: '', reason: '' };
  if (run.scanIssue) return { ...active, phase: USER_PHASE.needsUser, reason: '任务文件损坏或暂时无法读取，请检查任务看板' };
  if (run.state === 'cancelled') return { phase: USER_PHASE.done, state: 'cancelled', reason: run.reason || '用户已取消' };
  if (run.state === 'completed' && run.delivery) return { phase: USER_PHASE.done, state: 'completed', reason: '' };
  if (run.state === 'completed') return active;
  if (retriesByItself(run)) {
    const detail = run.flags?.blockedReason || run.reason || '暂时受阻';
    return { ...active, reason: detail + '，稍后自动重试' };
  }
  const phase = userPhaseOf(run.state);
  if (phase === USER_PHASE.paused) return { ...active, phase, reason: '用户已暂停' };
  if (phase !== USER_PHASE.needsUser) return active;
  const why = run.flags?.blockedReason || run.openGates?.[0]?.describe || run.reason || needs[run.state];
  const missing = run.progress?.unmet?.join('；');
  return { ...active, phase, reason: missing ? why + '。还缺：' + missing : why };
}

/** 通过验收就固定引用，之后删除文件也不会把同名旧附件当成本次交付。 */
export function recordReviewedFiles(run, reviewed) {
  if (!run.source || !Array.isArray(reviewed)) return run;
  const verifiedRefs = [...new Set(reviewed.map(item => item.ref))];
  return { ...run, progress: { ...run.progress, verifiedRefs } };
}

function deliveryText(run) {
  const attempt = run.attempts?.findLast(a => a.taskRunId === run.id && a.revision === run.revision
    && a.state === 'settled' && a.result?.phaseKind === 'apply_completion');
  return typeof attempt?.result?.text === 'string' ? attempt.result.text : '';
}

function publicFile(id, meta, local) {
  if (!meta) return { id, missing: true };
  const { name, mime, size, sha256, path } = meta;
  return { id, name, mime, size, sha256,
    ...(!path ? { missing: true } : local ? { path } : {}) };
}

export function taskView(run, { metadata = null, local = false } = {}) {
  const view = {
    id: run.id, key: run.key ?? run.request?.requestId ?? '', roomId: run.origin?.roomId ?? '',
    title: run.goal?.requirement ?? '', ...taskStatus(run), createdAt: run.createdAt, updatedAt: run.updatedAt,
  };
  if (view.state === 'completed' && metadata) {
    const ids = new Set(run.progress?.verifiedRefs ?? run.delivery.artifacts ?? metadata.keys());
    const files = [...ids].map(id => publicFile(id, metadata.get(id), local));
    view.result = { summary: deliveryText(run), files };
  }
  return view;
}

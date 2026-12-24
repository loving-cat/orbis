/**
 * 一句话、一件事里不止一个去处：再建一个组，或者再派给一个部门。
 *
 * 一件事只能交给一个部门；只建组没有活，建几个都行，不占那个位置。
 * 后面这几次要么真的办成，要么照实说没办，不能拿第一次的结果来答。
 */
import { createHash } from 'node:crypto';
import { ROUTE } from './department-policy.js';
import { newOperationId } from './department-service.js';
import { createHandoffHost } from './handoff-host.js';
import { ACTION, handleIntake } from './intake.js';
import { groundNewGroup, groupOnlyReceipt, startsNewGroup } from './user-ask.js';

const nameOf = (store, roomId) => store.getRoom(roomId)?.name ?? roomId ?? '';
/** 操作编号里按组名区分：重试找得回同一个组，换个名字就是另一个。 */
const tagOf = (name) => createHash('sha256').update(name).digest('hex').slice(0, 12);

/** 只建组。hasWork = 用户说了要它们现在做什么，但这次已经派过别的了。 */
async function buildGroup({ store, spec, operationId, hasWork }) {
  const { name } = spec;
  const made = await createHandoffHost({ store, taskRuns: store.taskRuns })
    .ensureDepartment({ route: ROUTE.new, departmentSpec: spec }, { operationId });
  if (!made.ok) return { ok: false, text: `部门「${name}」没建成：${made.text}` };
  return {
    ok: true, departmentId: made.departmentId, leadBotId: made.leadBotId, createOnly: true,
    text: hasWork ? `部门「${name}」已建好，但它的活还没派：一次只能派一件。告诉用户，请用户再单独说一声要它们做什么。`
      : groupOnlyReceipt(name, made.departmentId),
  };
}

/**
 * 活做到一半，主控再建部门。用户没说要它们现在做什么，就只建组，手上这件事仍由主控收尾。
 *
 * @param {object} p
 * @param {object} p.store
 * @param {object} p.submission readManagedSubmission 的结果
 * @param {string} p.roomId 主控所在的会话：用户原话在这里找
 * @param {object} p.request 建部门的原始规格
 * @param {string} [p.userAsk]
 * @param {Function} p.prepareSpec
 * @returns {Promise<{ok:boolean, text:string, departmentId?:string, leadBotId?:string, createOnly?:boolean}>}
 */
export async function createDepartmentInTask({ store, submission, roomId, request, userAsk, prepareSpec }) {
  const asked = groundNewGroup({ kind: 'accept_task', routing: { type: ROUTE.new, userAsk } }, { store, scope: { roomId } });
  if (!asked.ok) return asked;
  const prepared = prepareSpec(request ?? {});
  if (!prepared.ok) return { ok: false, text: prepared.text };
  const { name } = prepared.spec;
  const hasWork = asked.params.routing.departmentOnly !== true;
  const { handoff } = store.taskRuns.load(submission.taskRunId) ?? {};
  const givenAway = handoff?.revision === submission.revision && handoff.departmentSpec?.name !== name;
  if (!hasWork || givenAway) {
    return buildGroup({ store, spec: prepared.spec, hasWork, operationId: newOperationId(submission.taskRunId, submission.revision, tagOf(name)) });
  }
  const out = await handleIntake({
    action: { type: ACTION.createDepartment, request }, submission, store, taskRuns: store.taskRuns, prepareSpec,
  });
  if (!out.ok) return { ok: false, text: `交接没完成：${out.text ?? out.code}` };
  return {
    ok: true, departmentId: out.departmentId, leadBotId: out.leadBotId, createOnly: false,
    text: `已建部门「${nameOf(store, out.departmentId)}」(roomId=${out.departmentId})，这件事已经交给负责人 ${store.getBot(out.leadBotId)?.name ?? ''} 接着做。`,
  };
}

/** 活做到一半，主控把它派给一个部门。 */
export async function dispatchInTask({ store, submission, room }) {
  const owner = store.taskRuns.load(submission.taskRunId)?.owner?.departmentId;
  const bornHere = String(room.createdByOperation ?? '').startsWith(newOperationId(submission.taskRunId, submission.revision, ''));
  if (bornHere && owner !== room.id) {
    return { ok: false, text: `「${room.name}」刚建好，用户还没说要它们现在做什么，不能替用户派活。告诉用户组建好了，问一句先做什么。` };
  }
  const out = await handleIntake({
    action: { type: ACTION.dispatchExisting, departmentId: room.id, leadBotId: room.leadBotId ?? null },
    submission, store, taskRuns: store.taskRuns,
  });
  if (!out.ok) return { ok: false, text: `没能记进这个部门的待办：${out.text ?? out.code}` };
  if (out.departmentId !== room.id) {
    return { ok: false, text: `没有派给「${room.name}」：这件事已经交给「${nameOf(store, out.departmentId)}」了，一件事只能交给一个部门。` };
  }
  return {
    ok: true, queueRef: out.queueRef,
    text: `已把这件事记进「${room.name}」的待办（负责人 ${store.getBot(room.leadBotId)?.name ?? '?'}），由持续任务统一推进。`,
  };
}

/**
 * 这句话已经受理过一次，主控又提交了一次。
 *
 * @param {object} p
 * @param {object} p.store
 * @param {object} p.first 第一次受理的任务
 * @param {object} p.params 这次的入参（已核对过用户原话）
 * @param {Function} p.prepareSpec
 * @returns {Promise<null|{ok:boolean, text:string, departmentId?:string, leadBotId?:string}>} null = 说的是同一件，沿用
 */
export async function anotherInRequest({ store, first, params, prepareSpec }) {
  const routing = params?.routing ?? {};
  const admission = first?.admission ?? {};
  if (startsNewGroup(routing)) {
    const prepared = prepareSpec(routing.departmentSpec ?? {});
    if (!prepared.ok) return { ok: false, text: `部门没建成：${prepared.text}` };
    const { name } = prepared.spec;
    if (name === admission.routeSpec?.departmentSpec?.name) return null;
    return buildGroup({ store, spec: prepared.spec, hasWork: routing.departmentOnly !== true, operationId: `${admission.operationId}_${tagOf(name)}` });
  }
  const given = admission.departmentId ?? admission.routeSpec?.departmentId;
  if (routing.type !== ROUTE.existing || !routing.departmentId || routing.departmentId === given) return null;
  return {
    ok: false,
    text: `没有派给「${nameOf(store, routing.departmentId)}」：这句话已经受理过一件${given ? `（「${nameOf(store, given)}」）` : ''}，一次只能派一件。告诉用户，请用户再单独说一声。`,
  };
}

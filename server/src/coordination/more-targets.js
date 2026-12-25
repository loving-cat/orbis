/**
 * 一句话、一件事里不止一个去处：再建一个组，或者再派给一个部门。
 *
 * 活只派得出一件。只建组没有活，建几个都行，也不占那个位置：组建好之后，用户说过的活照样派得出去。
 * 后面这几次要么真的办成，要么照实说没办，不能拿第一次的结果来答。
 */
import { createHash } from 'node:crypto';
import { ROUTE } from './department-policy.js';
import { newOperationId } from './department-service.js';
import { createHandoffHost } from './handoff-host.js';
import { ACTION, handleIntake } from './intake.js';
import { groundNewGroup, groupOnlyReceipt, readUserAsk, startsNewGroup } from './user-ask.js';

const nameOf = (store, roomId) => store.getRoom(roomId)?.name ?? roomId ?? '';
/** 操作编号里按组名区分：重试找得回同一个组，换个名字就是另一个。 */
const tagOf = (name) => createHash('sha256').update(name).digest('hex').slice(0, 12);
/** 这句话、这件事里刚建的组：操作编号都以同一段开头。 */
const bornHere = (room, prefix) => room?.kind === 'group' && String(room.createdByOperation ?? '').startsWith(prefix);

/** 整件事交出去之后跟主控说的话。 */
const YOUR_PART_ENDS = '你这一段到这里就结束：告诉用户交给谁了，不用你申请完成。';

/** 派给刚建好的组要有用户原话，不能替用户派活。返回 null = 可以派。 */
function refuseInvented({ store, scope, room, userAsk }) {
  const asked = readUserAsk(userAsk, { store, scope });
  return asked.ok && asked.hasWork ? null : { ok: false, text: `${asked.text ?? ''}${groupOnlyReceipt(room.name, room.id)}` };
}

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
  const operationId = newOperationId(submission.taskRunId, submission.revision, tagOf(name));
  const { handoff } = store.taskRuns.load(submission.taskRunId) ?? {};
  const givenTo = handoff?.revision === submission.revision ? handoff.departmentSpec?.name ?? nameOf(store, handoff.departmentId) : null;
  if (givenTo ? givenTo === name : hasWork) {
    // 先前只建了组、现在才说到活：交给那个组，不再建一个同名的
    const built = store.listRooms().find((room) => room.createdByOperation === operationId);
    const action = built ? { type: ACTION.dispatchExisting, departmentId: built.id, leadBotId: built.leadBotId ?? null }
      : { type: ACTION.createDepartment, request };
    const out = await handleIntake({ action, submission, store, taskRuns: store.taskRuns, prepareSpec });
    if (!out.ok) return { ok: false, text: `交接没完成：${out.text ?? out.code}` };
    if (nameOf(store, out.departmentId) === name) {
      return {
        ok: true, departmentId: out.departmentId, leadBotId: out.leadBotId, createOnly: false,
        text: `已建部门「${name}」(roomId=${out.departmentId})，这件事已经交给负责人 ${store.getBot(out.leadBotId)?.name ?? ''} 接着做。${YOUR_PART_ENDS}`,
      };
    }
    // 同时在建的另一个组先接走了这件事：这个组照样建，活没有它的份
  }
  return buildGroup({ store, spec: prepared.spec, hasWork, operationId });
}

/** 活做到一半，主控把它派给一个部门。userAsk 只在派给刚建好的组时才看。 */
export async function dispatchInTask({ store, submission, room, roomId = null, userAsk = '' }) {
  const owner = store.taskRuns.load(submission.taskRunId)?.owner?.departmentId;
  const refused = owner !== room.id && bornHere(room, newOperationId(submission.taskRunId, submission.revision, ''))
    ? refuseInvented({ store, scope: { roomId }, room, userAsk }) : null;
  if (refused) return refused;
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
    text: `已把这件事记进「${room.name}」的待办（负责人 ${store.getBot(room.leadBotId)?.name ?? '?'}），由持续任务统一推进。${YOUR_PART_ENDS}`,
  };
}

/**
 * 接下这句话里的一次提交。一句话里可能提交好几次，也可能一次同时提交几件。
 *
 * @param {object} p
 * @param {object} p.store
 * @param {object} p.scope 这次用户请求
 * @param {object} p.params 这次的入参（已核对过用户原话）
 * @param {Function} p.prepareSpec
 * @param {(p:{scope:object, proposal:object})=>Promise<object>} p.admit 准入，见 admitFirstTask
 * @returns {Promise<{out?:object, reply?:object|null}>} 有 reply 就用它回话：out 说的是先前那一件
 */
export async function admitInRequest({ store, scope, params, prepareSpec, admit }) {
  const aim = () => afterGroupOnly({ store, scope, params, prepareSpec });
  for (;;) {
    const next = aim();
    if (!next.ok) return { reply: next };
    const out = await admit({ scope: next.scope, proposal: next.params });
    if (!out.reused) return { out };
    // 准入这会儿，同时提交的另一次先建好了组：组不算活，这次的重新接
    if (next.scope === scope && aim().scope !== scope) continue;
    return { out, reply: await anotherInRequest({ store, first: store.taskRuns.load(out.taskRunId), params: next.params, prepareSpec }) };
  }
}

/** 这句话先前只建了组：后面说的活照样接，另记一件（编号由请求编号推出来，重试找得回）。 */
function afterGroupOnly({ store, scope, params, prepareSpec }) {
  const found = store.taskRuns.findByRequest(scope.requesterId, scope.requestId);
  const first = found?.status === 'found' ? found.taskRun.admission : null;
  const routing = params?.routing ?? {};
  const isWork = params?.kind === 'accept_task' && routing.departmentOnly !== true;
  if (!isWork || first?.createOnly !== true || first.status !== 'done') return { ok: true, scope, params };
  const born = store.listRooms().filter((room) => bornHere(room, first.operationId));
  const own = Object.freeze({ ...scope, requestId: `${scope.requestId}_work`, leaseId: null });
  if (startsNewGroup(routing)) {
    const { spec } = prepareSpec(routing.departmentSpec ?? {});
    const room = born.find((one) => one.name === spec?.name);
    return { ok: true, scope: own, params: room ? { ...params, routing: { type: ROUTE.existing, departmentId: room.id } } : params };
  }
  const room = born.find((one) => one.id === routing.departmentId);
  return (room && refuseInvented({ store, scope, room, userAsk: routing.userAsk })) || { ok: true, scope: own, params };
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
async function anotherInRequest({ store, first, params, prepareSpec }) {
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

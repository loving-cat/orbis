/**
 * 新建部门默认只建组。要马上开工，得在 `routing.userAsk` 里照抄用户说的那件事，
 * 由宿主在用户自己的消息里核对到它才派活。
 */

/** `userAsk` 这一栏怎么填，两个能建部门的工具说法一致。 */
export const USER_ASK_HELP = '用户要这个组现在就做的那件事，照抄用户原话（前几句里说的也行）。'
  + '用户只说了建组、或者只说了这个组以后负责什么，就不要填。';

/** 往回看多少条消息：活可能是前几句说的，这一句只说「行，拉个组」。 */
const LOOK_BACK = 80;

const bare = (text) => String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
const clausesOf = (text) => String(text ?? '').split(/[\p{P}\p{S}\r\n]+/u).map(bare).filter(Boolean);

// 说的就是建组本身：「帮我拉一个选题组」
const ABOUT_GROUP = /^(?:请|麻烦你?|帮我?|给我|我想|我要|需要|想|再|先|就|那|行|好)*(?:新建|创建|建立|组建|搭建|成立|建|拉|开|搭|弄|搞|来)(?:起来)?(?:[一两三几]?[个支])?(?:(?![把将给替]).){0,24}(?:组|群|部门|团队|班子|小队)(?:起来|就行|就好|即可|吧|呢|呗|了)*$/;
const ABOUT_GROUP_EN = /^(?:please|canyou|help(?:me)?)*(?:create|build|make|setup|form|start)(?:a|an|the|me)*.{0,40}(?:team|group|department)$/;
// 只说了这个组以后管什么，没有要它交什么：「负责自动化运营」「主要负责客服」
const STANDING_DUTY = /^(?:让它?们?|它们?|主要|专门|以后|长期|用来|来)*负责(?!把|将).{0,30}$/;

const isNoWork = (clause) => ABOUT_GROUP.test(clause) || ABOUT_GROUP_EN.test(clause) || STANDING_DUTY.test(clause);

/** 这次接单会不会新建部门（没写去向、但给了部门规格，也按新建走）。 */
export const startsNewGroup = (routing) => routing.type === 'new'
  || (!['direct', 'existing'].includes(routing.type) && Boolean(routing.departmentSpec));

/**
 * @param {object} params accept_task 的入参
 * @param {object} p
 * @param {object} p.store
 * @param {{roomId:string, text?:string}} p.scope 这次用户请求；活做到一半再建组的只有房间，在聊天记录里找
 * @returns {{ok:true, params:object}|{ok:false, text:string}}
 */
export function groundNewGroup(params, { store, scope }) {
  const routing = params?.routing;
  if (params?.kind !== 'accept_task' || !routing || !startsNewGroup(routing)) return { ok: true, params };
  const { userAsk, ...rest } = routing;
  const clauses = clausesOf(userAsk);
  if (routing.departmentOnly === true || !clauses.length) {
    // 模型替用户写的目标一起丢掉：没有活，也就没有「完成了什么」
    return { ok: true, params: { ...params, goal: undefined, routing: { ...rest, departmentOnly: true } } };
  }
  const retry = '现在还没有建组。用户确实说了要它们做什么，就照抄那句再提交一次；没说，就去掉 userAsk 再提交，只建组。';
  if (clauses.every(isNoWork)) {
    return { ok: false, text: `userAsk 写的是建组本身，或者这个组以后管什么，不是要它们现在做的事。${retry}` };
  }
  const said = [scope?.text, ...(store.listMessages?.(scope?.roomId, { limit: LOOK_BACK }) ?? [])
    .filter((message) => message.authorType === 'user').map((message) => message.text)].map(bare);
  const invented = clauses.find((clause) => !said.some((words) => words.includes(clause)));
  if (invented) return { ok: false, text: `userAsk 里的「${invented.slice(0, 40)}」用户没说过，要照抄用户原话。${retry}` };
  return { ok: true, params: { ...params, routing: rest } };
}

/** 只建了组：告诉主控接下来该做什么，免得它又自己把活派下去。 */
export const groupOnlyReceipt = (name, departmentId) => `部门${name ? `「${name}」` : ''}已建好，没有派活：用户还没说要它们现在做什么。`
  + '告诉用户组建好了、都有谁，问一句先做什么。'
  + `用户说了再用 accept_task 派过去（routing.type=existing，departmentId=${departmentId ?? ''}）。`;

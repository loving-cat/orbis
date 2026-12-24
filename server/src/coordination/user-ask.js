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

/** 引用的这句落在用户的哪个分句上：从「建个公众号运营组」里摘出「公众号运营」，说的还是建组。 */
function quotesWork(text, clause) {
  const parts = clausesOf(text);
  const whole = parts.join('');
  for (let at = whole.indexOf(clause); at >= 0; at = whole.indexOf(clause, at + 1)) {
    let end = 0;
    for (const part of parts) {
      const begin = end;
      end += part.length;
      if (begin < at + clause.length && end > at && !isNoWork(part)) return true;
    }
  }
  return false;
}

/** 这次接单会不会新建部门（没写去向、但给了部门规格，也按新建走）。 */
export const startsNewGroup = (routing) => routing.type === 'new'
  || (!['direct', 'existing'].includes(routing.type) && Boolean(routing.departmentSpec));

/**
 * 用户有没有说要它们现在做什么。没填 = 没说；填了就得在用户自己的消息里找到。
 *
 * @param {string} [userAsk]
 * @param {object} p
 * @param {object} p.store
 * @param {{roomId:string, text?:string}} p.scope 这次用户请求；活做到一半的只有房间，在聊天记录里找
 * @returns {{ok:true, hasWork:boolean}|{ok:false, text:string}}
 */
export function readUserAsk(userAsk, { store, scope }) {
  const clauses = clausesOf(userAsk);
  if (!clauses.length) return { ok: true, hasWork: false };
  const said = [scope?.text, ...(store.listMessages?.(scope?.roomId, { limit: LOOK_BACK }) ?? [])
    .filter((message) => message.authorType === 'user').map((message) => message.text)];
  const invented = clauses.find((clause) => !said.some((text) => bare(text).includes(clause)));
  if (invented) return { ok: false, text: `userAsk 里的「${invented.slice(0, 40)}」用户没说过，要照抄用户原话。` };
  if (clauses.some((clause) => !isNoWork(clause) && said.some((text) => quotesWork(text, clause)))) return { ok: true, hasWork: true };
  return { ok: false, text: 'userAsk 写的是建组本身，或者这个组以后管什么，不是要它们现在做的事。' };
}

/**
 * @param {object} params accept_task 的入参
 * @param {{store:object, scope:object}} p 同 readUserAsk
 * @returns {{ok:true, params:object}|{ok:false, text:string}}
 */
export function groundNewGroup(params, { store, scope }) {
  const routing = params?.routing;
  if (params?.kind !== 'accept_task' || !routing || !startsNewGroup(routing)) return { ok: true, params };
  const { userAsk, ...rest } = routing;
  const asked = readUserAsk(routing.departmentOnly === true ? '' : userAsk, { store, scope });
  if (!asked.ok) {
    return { ok: false, text: `${asked.text}这次没有建组，也没有派活。用户确实说了要它们做什么，就照抄那句再提交一次；没说，就去掉 userAsk 再提交，只建组。` };
  }
  if (asked.hasWork) return { ok: true, params: { ...params, routing: rest } };
  // 模型替用户写的目标一起丢掉：没有活，也就没有「完成了什么」
  return { ok: true, params: { ...params, goal: undefined, routing: { ...rest, departmentOnly: true } } };
}

/** 只建了组：告诉主控接下来该做什么。用户说过的活可以接着派，没说过的不能替用户派。 */
export const groupOnlyReceipt = (name, departmentId) => `部门${name ? `「${name}」` : ''}已建好，没有派活。`
  + `用户说了要它们现在做什么，就用 accept_task 派过去：routing.type=existing，departmentId=${departmentId ?? ''}，userAsk 照抄那句原话。`
  + '还没说，就告诉用户组建好了、都有谁，问一句先做什么。';

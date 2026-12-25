/**
 * 听懂「停」：把一句话判成 停下 / 取消 / 重来 / 换成别的，或者都不是（纯逻辑、零 IO、不读时钟）。
 *
 * 为什么单独一个文件：
 *   以前只有一张「整句必须一模一样」的停止词表，两头都出错：
 *     · 「请停止」「先停一下」「停止当前任务」不在表里 → 当成补充塞给后台，脚本照跑；
 *     · 「停」和「停止原方案，改做 X」走同一条路 → 单独一个「停」也会另起一轮干活。
 *   所以这里先按分句看，再问三件事：有没有明说停、是不是在否定或引用、停完还要不要做别的。
 *
 * 判据偏保守：误停一个跑了半小时的任务，比慢一步停下贵得多。
 *   · 停止词必须占满一个分句。「停车场页面」「取消按钮」「停止发布」都不是在叫停；
 *   · 出现「别停」「先别取消」，或者停是有条件、要等以后、在转述别人，一律不算；
 *   · 拿不准就返回 null，由分流按补充或追问处理，绝不猜成停。
 */

export const STOP_ACT = Object.freeze({
  /** 只停下：受管任务转成「暂停」，还能继续 */
  stop: 'stop',
  /** 明说取消：受管任务取消 */
  cancel: 'cancel',
  /** 同一件事从头再来 */
  redo: 'redo',
  /** 停下手上的，改做这句话里说的 */
  replace: 'replace',
});

const LEAD_IN = '(?:(?:好了|好的?|行了?|嗯|喂|ok|那么?|就|你们?|大家|所有人|各位|都|全部?|全都|先|请|麻烦你?们?|赶紧|赶快|快点?|立刻|立即|马上|现在|直接|给我|帮我)\\s*)*';
const ASKING = '(?:(?:你们?)?(?:能不能|能否|可不可以|可以|能)(?:先|都|请|马上|现在)?)';
// 「当前任务」「这个」「原方案」「手上的活」这类泛指，不含任何具体的东西
const WHICH = '(?:当前|现在|目前|这个|这些|这件|那个|那些|那件|这次|这轮|本次|本轮|手上|手头|手里|正在(?:做|跑|进行|执行)|所有|全部|一切|原来|原先|原有|原|之前|刚才|刚刚)';
const WHAT = '(?:任务|工作|活儿?|执行|运行|操作|进程|方案|计划|流程|动作|事情?|东西|它们?|生成|输出)';
const THING = `(?:${WHICH}{0,3}的?${WHAT}|${WHICH}{1,2})`;
const HALT = '(?:停(?:停+|一停|止|下来?|掉|手|工)?|暂停|中止|终止|中断|打住|住手|收手)';
const DROP = '(?:取消|作废|撤销|放弃)';
const TAIL = '(?:一下|一会儿?|下来|掉|吧|啊|呀|啦|哈|哦|嘛)*';

const only = (body) => new RegExp(`^${body}$`, 'i');
/** 把 THING 放在动词前或后都行：「停止当前任务」「把任务停了」「任务取消吧」。 */
const command = (verb) => only(
  `(?:${LEAD_IN}|${ASKING}(?=.*))(?:(?:把|将)${THING}${verb}(?:了|掉了?)?|${THING}${verb}|${verb}(?:了(?=吧))?${THING}?)${TAIL}`,
);
const HALT_RE = command(HALT);
const DROP_RE = command(DROP);
const ASKING_RE = only(`${ASKING}.*`);
// 「别做了」「先不做了」「别做那个了」：带「了」才是叫停；「别做首页」是在提要求
const QUIT_RE = only(`${LEAD_IN}(?:别|不要|不用|不必|不)(?:再|继续)?(?:跑|做|干|弄|搞)${THING}?了${TAIL}`);
const REDO_RE = only(`${LEAD_IN}(?:(?:把|将)?${THING})?(?:${HALT})?(?:重来|重做|重写|重新(?:来|开始|做)|从头(?:再)?(?:来|开始|做)|推倒重来|换个方案)(?:过|一遍|一次)?${TAIL}`);
// 「算了」常常只是「这点小事不用改了」，整句就是它才算停
const NEVER_MIND_RE = /^(?:那|就)?算了(?:吧|啦)?$/;
const EN_RE = /^(?:(?:please|just|ok|okay|hey)\s+)*(stop|abort|halt|pause|cancel|redo|restart|start over)(?:\s+(?:it|this|that|now|all|everything|working|right now|please|(?:the|this|the current|all)\s+(?:task|tasks|work|job)))*$/i;

const NEGATED_RE = /(?:别|不要|不用|不必|不许|不准|莫|没让你|不是让你|不是要你|没说要?|没叫你)(?:现在|就|再|先|随便|马上|急着|全部?|都|把.{1,8})*\s*(?:停|取消|暂停|中断|中止|终止|重来|重做|重新|放弃|作废|撤销|打住)|停不下来|不停(?!地|的)|(?:don'?t|do not|never)\s+(?:stop|cancel|abort|pause)|keep going/i;
// 有条件的、以后的、转述别人的，都不是现在叫停
const CONDITIONAL_RE = /^(?:如果|要是|假如|万一|一旦|只要|除非)/;
const LATER_RE = /^(?:当|等(?!等|一?下|会))|(?:跑|做|写|弄|查|发|改|测|搞|处理|执行|生成|导出|整理|搞定|完成|结束)(?:完成?)?(?:了)?(?:之?后|以后)$|(?:跑|做|写|弄|查|发|改|测|搞|处理|执行|生成|导出|整理)完(?!全)/;
const REPORTING_RE = /(?:说|写|问|回复|提到|提示|显示|叫做|叫作|比如|例如|譬如)(?:的是|道|了|着)?$/;

// 停完还要做别的：后面这句是一件新的事，不是解释为什么停
const SWAP_RE = /^(?:然后|就|那|直接)*(?:改(?:做|去)|换做|转(?:做|去))/;
const NEW_WORK_RE = /^(?:请|麻烦|你们?|那|就|然后|接着|现在|直接|先|改)*(?:改(?:做|成|为|用|按|去)|换(?:成|做|个|一)|转(?:做|去)|去(?:做|写|查|跑)|回到|用回|把|将|按|用|做|写|画|查|跑|帮我|给我|开始|只(?:做|保留|要|看|用)|处理|整理|生成|导出|重新(?:做|写|按|用)|出一|来一)/;
const EN_NEW_WORK_RE = /^(?:and\s+|then\s+|instead\s+)*(?:do|use|make|change|switch|write|build|create|start|go with)\s/i;
// 同一分句里连着说：「停下来改做首页」「停止原方案改做 B」。前半段要有「下来 / 一下 / 原方案」收住，
// 「停止改成蓝色」说的是「别再改成蓝色」，不拆。
const JOINED_RE = /^(.*?(?:下来|一下|掉|吧|任务|工作|方案|计划|手上的活|这个))(?=(?:然后|改做|改成|改为|改用|改按|换成|换做|转做|转去|去做|先做|先把|重新|重来))/;

const QUOTED_RE = /“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"]*"|`[^`]*`/g;
/** 引号里的字是在引用、网址里的问号不是在问：都换成一个占位符。 */
export const withoutQuotes = (text) => String(text ?? '').replace(QUOTED_RE, '〃').replace(/https?:\/\/[^\s\u4e00-\u9fff，。；！？]+/gi, '〃');
const EVERYONE_RE = /[@＠](?:所有人|全体成员|全体|全员|大家|all|everyone)\s*/gi;

/** 拆成分句并记下是不是问句。中文里常用空格断句，两边都是汉字的空格也算。 */
export function splitClauses(text) {
  const out = [];
  const source = String(text ?? '').replace(/(?<=[\u4e00-\u9fff])[ \t]+(?=[\u4e00-\u9fff])/g, '，');
  for (const [, raw, mark] of source.matchAll(/([^，,、；;：:。.!！?？~～…\r\n]+)([，,、；;：:。.!！?？~～…\r\n]*)/g)) {
    const body = raw.trim();
    if (body) out.push({ text: body, question: /[?？]/.test(mark) });
  }
  return out;
}

/** 单个分句是哪一种叫停；不是就返回 null。 */
function haltOf({ text, question }) {
  const en = EN_RE.exec(text);
  if (en) {
    if (question) return null;
    const word = en[1].toLowerCase();
    return word === 'cancel' ? STOP_ACT.cancel : ['redo', 'restart', 'start over'].includes(word) ? STOP_ACT.redo : STOP_ACT.stop;
  }
  const bare = text.replace(/[吗么]$/, '');
  // 「停？」「取消吗？」是在问；「能不能先停一下？」是客气地叫停
  if ((question || bare !== text) && !ASKING_RE.test(bare)) return null;
  if (REDO_RE.test(bare)) return STOP_ACT.redo;
  if (DROP_RE.test(bare)) return STOP_ACT.cancel;
  if (HALT_RE.test(bare) || QUIT_RE.test(bare)) return STOP_ACT.stop;
  return null;
}

/**
 * 这句话是不是在叫停。
 *
 * @param {string} text
 * @returns {{act: 'stop'|'cancel'|'redo'|'replace', cancel: boolean, rest: string}|null}
 *   `cancel` 只对 replace 有意义：原来那件明确不要了（取消 / 改做），而不是先放一放。
 *   `rest` 是叫停之外还说了什么（「停止，别发布」里的「别发布」）。
 */
export function stopDirective(text) {
  const clean = String(text ?? '').replace(EVERYONE_RE, '').trim();
  // 点名某个成员停下，只跟那个成员有关；引号里的字是在引用
  if (!clean || /[@＠]/.test(clean) || NEGATED_RE.test(clean)) return null;
  if (NEVER_MIND_RE.test(clean.replace(/[!！。.~～…\s]+$/, ''))) return { act: STOP_ACT.stop, cancel: false, rest: '' };
  const quoted = QUOTED_RE.test(clean);
  QUOTED_RE.lastIndex = 0;
  const clauses = splitClauses(quoted ? clean.replace(QUOTED_RE, '〃') : clean).flatMap((clause) => {
    const joined = clause.text.length <= 60 ? JOINED_RE.exec(clause.text) : null;
    return joined && haltOf({ text: joined[1], question: false })
      ? [{ text: joined[1], question: false }, { ...clause, text: clause.text.slice(joined[1].length) }]
      : [clause];
  });
  const acts = clauses.map((clause) => (clause.text.length <= 30 ? haltOf(clause) : null));
  const first = acts.findIndex(Boolean);
  if (first < 0) return null;
  // 先说了一大段再说停：前面那段决定这个「停」是不是现在、是不是对它说的
  if (clauses.some(({ text: t }) => CONDITIONAL_RE.test(t))) return null;
  if (clauses.slice(0, first).some(({ text: t, question }) => t.length > 30 || REPORTING_RE.test(t) || (!question && LATER_RE.test(t)))) return null;
  const others = clauses.filter((_, i) => !acts[i]).map(({ text: t }) => t);
  const rest = others.join('，');
  const newWork = others.filter((t) => NEW_WORK_RE.test(t) || EN_NEW_WORK_RE.test(t));
  const said = new Set(acts.filter(Boolean));
  // 「重来，这次用蓝色」还是同一件事，带着新要求从头做；「重来，改做首页」才是换了一件
  const swaps = newWork.some((t) => SWAP_RE.test(t));
  if (newWork.length && (swaps || !said.has(STOP_ACT.redo))) {
    return { act: STOP_ACT.replace, cancel: swaps || said.has(STOP_ACT.cancel) || newWork.some((t) => /^(?:改|换|回到|用回)/.test(t)), rest };
  }
  for (const act of [STOP_ACT.redo, STOP_ACT.cancel, STOP_ACT.stop]) if (said.has(act)) return { act, cancel: false, rest };
  return null;
}

// 停止词后面得收住（句末、了、掉、这个、手上…）：「停车场」「取消按钮」「停止发布」不算提到停
const STOP_WORD_RE = /(?:停(?:止|下来?|掉|一?停|手|工)?|暂停|取消|中止|终止|中断|作废|放弃|撤销|打住|收手|重来|重做|重新(?:来|做|开始))(?=$|[，,、；;：:。.!！?？\s了吧掉一这那它当现目手所全任])|\b(?:stop|cancel|abort|pause|halt|redo|restart)\b/i;

/** 整句只是「算了」：多半在回 Bot 的话，不拿它去停别的房间。 */
export const isNeverMind = (text) => NEVER_MIND_RE.test(String(text ?? '').trim().replace(/[!！。.~～…\s]+$/, ''));

/** 有没有一句没被否定的「停 / 取消 / 重来」。外部判定器说要停时，用它核对一遍。 */
export function mentionsStop(text) {
  const clean = String(text ?? '').replace(QUOTED_RE, '〃');
  return !NEGATED_RE.test(clean) && STOP_WORD_RE.test(clean);
}

/** 「停下，先做这个」里的「先做这个」：指的是刚说过、还排在后面的那条要求。 */
export function pointsAtWaiting(rest) {
  return /^(?:然后|就|那|直接|现在|马上|立刻|先|请|赶紧|改|换)*(?:做|处理|弄|搞|干|看|来|成)(?:一下)?(?:(?:这|那)(?:个|条|件)|刚才(?:说的?)?(?:的?(?:这|那)(?:个|条|件))?|后面(?:的|(?:的?(?:这|那)(?:个|条|件)))|排(?:着|队)的(?:(?:这|那)(?:个|条|件))?)(?:吧|事)?$/
    .test(String(rest ?? '').trim());
}

/** 整句就是「继续」：用来接着做刚才停下的那件事。 */
export function isResumeWord(text) {
  return /^(?:好的?|行|那|就|你们?|可以|请|ok)*[，, ]*(?:继续(?:吧|做|干|跑|任务|执行)?|接着(?:做|干|跑|来)(?:吧)?|恢复(?:任务|执行)?|resume|continue)[!！。.~～\s]*$/i
    .test(String(text ?? '').trim());
}

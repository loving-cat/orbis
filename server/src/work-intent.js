/**
 * 听懂正忙时的一句话：在问什么、有没有提要求、还是只是一句反应（纯逻辑、零 IO、不读时钟）。
 * 「停 / 取消 / 重来」在 stop-intent.js。
 *
 * 为什么按分句看：
 *   以前整句里只要有个进度词，或者以问号结尾，就整句交给只读的旁路 ——
 *   「进度怎么样了？不要提交」只答了进度，「不要提交」正在干活的那一轮根本没听到。
 *   一句话可以同时是两样，所以分开答两个问题：
 *     · asks   有没有在问（旁路马上答）
 *     · demand 有没有要正在干活的人听见的要求（送进这一轮）
 *
 * 判据偏向「有要求」：多送一次只是让它多听一句，漏掉一次是真的会提交、会发布。
 * 引号里的字是在引用，不算要求。
 */
import { isResumeWord, splitClauses, withoutQuotes } from './stop-intent.js';

const anyOf = (list, flags = '') => new RegExp(`(?:${list.join('|')})`, flags);

// ---------------------------------------------------------------- 在问
const GREETING_RE = /^(?:在吗|在不在|你好|您好|嗨|hello|hi|hey|ping|status|progress)$/i;

const PROGRESS_RE =
  /(?:怎么样了|到哪一步|到哪步了|到哪了|到多少|多少了|什么进度|进度到|(?:进度|进展)(?:如何|怎样|怎么样)|跑得怎么样|做好了吗|跑完了吗|跑完没|好了吗|还在跑吗|还在干吗|在干[吗嘛]|在干什么|在做什么|正在干什么|正在做什么|卡住了吗|挂了吗|出什么错|报错是什么|为什么这么慢|还要多久|谁在干活|谁在跑)/;

/** 「汇报一下进度」「进展说下」：命令的口气，要的是回答。「每做完一步汇报进度」是给干活的人定规矩，不算。 */
const TELL_PROGRESS_RE =
  /^(?!.*(?:每|都要|以后|之后|做完|完成|定期|随时|就)).*(?:(?:汇报|同步|更新|说|讲|报|告诉|给我|发我|看).{0,6}(?:进度|进展)|(?:进度|进展).{0,4}(?:汇报|同步|发我|给我|报|说|讲))/;
const TELL_RE = /^(?:请|麻烦|你|给我|跟我|快|先|再|来)*(?:说|讲|汇报|告诉我|同步|报)(?:一?下|说|讲|一声|个数)*$/;

/**
 * 口语追问（「你现在在等啥」「卡在哪了」「什么情况」）：只认**整句就是这一问** ——
 * 短句、问法落在句末。
 *
 * ★ 不能并进上面「出现即算」的 PROGRESS_RE：这些词在指令里一样常见
 *   （「别等什么老师确认了，直接按 4 人排」「不管怎么回事，先把第二部分写完」），
 *   出现即算会把指令当成只读追问吞掉 —— 旁路只答一句，活不会照着改。
 */
const COLLOQUIAL_TAIL_RE =
  /(?:在等啥|在等什么|等啥|等什么|等谁|咋了|怎么了|啥情况|什么情况|怎么回事|卡在哪|卡哪了|卡住没|卡死了吗|卡死没|怎么不动|怎么不回|咋不回|为啥不回|为啥还不回|为什么不回|为什么还不回|为啥不动|为什么不动|还没好吗|还没回吗|在干啥|干啥呢|干嘛呢|在忙啥|忙啥呢)[了呢啊呀吗么嘛哈]*$/;
const STUCK_WHY_RE = /(?:为什么|为啥|怎么|咋)[^。！!\n]{0,24}(?:卡|慢|等|停|不动|不回|没动静|没反应)/;
/** 问的是做没做完：「把数据导出来了吗」「改成蓝色了没有」。 */
const COMPLETION_RE = /(?:了[吗么]|[了完好]没(?:有)?)$/;
const PARTICLE_RE = /(?:吗|么|呢|啥|没有?)$/;

function asksProgress(clause) {
  return PROGRESS_RE.test(clause) || TELL_PROGRESS_RE.test(clause) || COMPLETION_RE.test(clause) || GREETING_RE.test(clause)
    || (clause.length <= 20 && (COLLOQUIAL_TAIL_RE.test(clause) || STUCK_WHY_RE.test(clause) || TELL_RE.test(clause)));
}

// ---------------------------------------------------------------- 在提要求
const MODIFY_RE =
  /(?:顺便|另外|再帮我|还要(?!多久)|记得|务必|改成|换成|加上|删掉|去掉|别动|不要动|别改|不要改|重写|重做|新建|修改)/;
const START_RE =
  /^(?:(?:请|麻烦)你?)?(?:帮我)?(?:(?:先|直接|继续)?把|(?:先|直接|继续)(?:按|用|写|做|跑|发)|只(?:看|算|保留|用)|先别|继续$|还要(?:加|补|改|删|做|写|发)|(?:按|用).+(?:往下做|往下跑|继续))/;

/** 「能帮我跑下测试吗」「能不能把报告导出为 PDF」「可以先不要提交吗」：问的样子，提的是要求。 */
const FAVOR_RE = new RegExp(
  '^(?:那|你们?|请问?|麻烦|劳驾|顺便)*(?:能不能|能否|可不可以|可否|可以|能|是否可以|方便|麻烦|劳驾)(?:你们?|请|再|先|也|顺便|直接|现在|马上|同时|暂时)*'
  + '(?:帮|把|将|让它|给我(?!看|讲|说|解释|介绍)|别|不要|不(?!能|行|可以|好)|按|用(?!了|吗)'
  // 其余动词要带着宾语：「能加个图例吗」是要求，「能做完吗」「能跑通吗」是在问行不行
  + '|(?:加|改|换|删|去|写|画|做|跑|测|查|搜|找|发|导出|生成|翻译|整理|合并|拆分?|压缩|优化|调整?|补充?|提交|发布|上线|部署)(?:个|一|两|几|下|成|为|掉|些|点|份|张|条|列|行|[A-Za-z0-9]))'
  + '|^帮(?:我|忙)|^(?:please |(?:can|could|would|will) you )(?:please )?(?!(?:tell|explain|say|see|finish|make it|stop|cancel)\\b)[a-z]+',
  'i',
);
/** 说说看、讲一下：旁路就能答。 */
const EXPLAIN_RE = /(?:告诉|说(?:说|一?下|明)|讲(?:讲|一?下)|解释|介绍|汇报|回答|看到|知道)/;
/** 「标题用蓝色可以吗」：去掉句尾这一问，剩下的就是要求。「这样可以吗」剩不下什么，是在问。 */
const CONSENT_RE = /^(.+?)(?:这样)?(?:好吗|行吗|可以吗|成吗|ok吗|好不好|行不行|可不可以|好么|行么|可以么)$/i;

const EASY = '(?!急|着急|慌|怕|客气|谢|担心|紧|介意|误会|生气|催|闹|逗|理|管我|停|取消|中断|暂停|的|人|处|样|名|针|字|墅|了(?:$|吧|啊|，))';
/** 「不要提交」「数据库别动」「先不发布」「暂缓上线」「禁止改表结构」「don't push」。 */
const BAN_WORDS = '(?:不要|不许|不准|不得|不能|不可|不用|不必|无需|禁止|严禁|切勿|请勿|避免|别)';
const BAN_SPACE_RE = new RegExp(`(${BAN_WORDS}|先不|暂不|暂时不|暂缓|停止)[ \\t]+(?=[\\u4e00-\\u9fff])`, 'g');
const BAN_RE = new RegExp(
  `(?<![没是说叫让特分区差级类个性辨识告离鉴])${BAN_WORDS}\\s*${EASY}[\\u4e00-\\u9fffA-Za-z〃]`
  + "|(?:先不|暂不|暂时不|暂缓|停止)\\s*(?!急|着急|说|了$)[\\u4e00-\\u9fffA-Za-z]|(?:^|\\s)(?:don'?t|do not|never|no need to) (?!worry|stop|cancel|abort|pause|mind)[a-z]+",
  'i',
);
/** 「发布前先问我」「等我确认再提交」「给我看过才能发」。 */
const CONFIRM = '(?:确认|看|审|同意|点头|批准|过目|拍板|说)';
const ASK_FIRST_RE = new RegExp(
  '(?:之?前|以前|再|先|才).{0,6}(?:问|告诉|通知|找|叫|喊|跟|和|给|让|经|等)(?:一?下|一声)?我'
  + `|(?:等|经|让|给|得|要|先)我.{0,8}${CONFIRM}|我.{0,4}${CONFIRM}(?:过|完|了|好)?.{0,3}(?:再|才|之?后)`,
);
/** 陈述句里定规矩的说法：「标题用蓝色」「统一按新口径」「结果存到 D 盘」。 */
const RULE_RE = anyOf([
  '必须', '务必', '一定要?', '统一', '尽量', '最好', '优先', '保持', '保留', '只(?:要|用|做|看|发)',
  '(?<![使没有能不])用(?!了|过|户|时|量|处|法|途|例|得|的)', '按(?!钮|键|时|说|理)', '设(?:成|为)', '写(?:成|到|进)', '放(?:到|在|进)', '做成', '存(?:到|成|在)',
  '^我.{0,6}(?:把|改|加|换|更新|上传|发|放|传).*了', // 「我把新表格放桌面了」：干活的人得知道
]);

// ---------------------------------------------------------------- 两样都不是
/**
 * 只是一句反应，没有要做的事：道谢、夸、「别停」、觉得不太对但没说哪里；或者整句就是「好的」「收到」。
 *
 * 为什么要认：群里派活和插话是同一个入口，认不出来就会为一句「辛苦了」另起一轮。
 * 「继续」单说不算：它是在叫人接着干。
 */
const REMARK_RE = new RegExp(`^(?:${[
  '(?:好的?|嗯+|行|ok|真的?是?|大家|你们?|各位|太|都|很)*(?:辛苦(?:了|啦|大家|你们?|各位)*|多?谢+(?:你们?|大家|各位|啦|了|哈)*|感谢(?:你们?|大家|各位)?)',
  '(?:那|就|先|千万|可|请|你们?|大家|还是)*(?:别|不要|不用|不必)(?:现在|急着|先)?(?:停(?:下来?|止|掉)?|中断|暂停|取消)(?:啊|呀|哦|了|任务|工作|它)*',
  '(?:我|总|还是|这个?|结果|好像|感觉|觉得|似乎|貌似|看着|看起来|是不是|哪里|有点|有些|怎么)*(?:不(?:太|大|怎么)?对劲?|怪怪的?|奇怪|有点?问题)(?:了|啊|呀|的)*',
  '(?:真|太|很|挺|非常|干得|做得)*(?:棒|不错|厉害|牛|赞|漂亮)(?:了|啊|呀|的)*|加油[啊呀]?|[哈嘿呵]+|thanks?(?: you)?|thx|nice|good(?: job)?|great',
].join('|')})$`, 'i');
const ACK_RE = /^(?:好[的滴嘞哒啊呀]?|行[吧啊]?|可以|嗯+|哦+|噢+|收到|明白了?|知道[了啦]|了解了?|没事了?|没问题|不(?:用|必|需要)了|ok(?:ay)?|got it)$/i;
/** 催一句、打个招呼、说说自己的事：听见了也没有什么要照着做的。 */
const FILLER_RE = anyOf([
  '^我(?:先|去|刚|在|这边|得|有点|很|就|只是|随便|等)', '急', '催', '^(?:再|请|麻烦|(?:加?快|抓紧|赶紧|赶快)(?:一?[点些]|速度|[啊吧呀])*)+$', '慢慢来', '等(?:着|了|得|不及)', '问(?:一?下|问)$',
  '^(?:请问|打扰(?:了|一下)?|不好意思|抱歉|对了|话说|那个?|喂|麻烦[了你您]?|[〃\\s]*)$',
  // 「先回答我 你现在在做什么」「我问你，到哪了」：引出后面那一问
  '^(?:请|你|先|快|直接)*(?:回答|回复|答|告诉|理)(?:一?下)?我(?:的?(?:问题|话|消息))?(?:一?下|一声)?$', '^(?:我|想|再|就)*问(?:你|个)',
]);

const isNoise = (clause) => REMARK_RE.test(clause) || ACK_RE.test(clause) || FILLER_RE.test(clause);

/** 「进度怎么样了不要提交」：中间没写标点，也是两句。 */
const RUN_ON_RE = /^(.{2,}?)((?:先|暂时|千万|可|但是?|不过)*(?:不要|别(?!的)|不许|不准|禁止|暂不|先不).+)$/;

function clausesOf(text) {
  // 「不要 提交」之间的空格不是分句；「不要 `git push`」只看引号外的禁止词。
  return splitClauses(withoutQuotes(text).replace(BAN_SPACE_RE, '$1')).flatMap((clause) => {
    const body = clause.text.replace(/^[@＠]\S+\s*/, '').trim();
    const joined = RUN_ON_RE.exec(body);
    if (joined && asksProgress(joined[1])) return [{ text: joined[1], question: true }, { ...clause, text: joined[2] }];
    // 「先不要提交进度怎么样了」：禁止在前，句末的问号只属于进度问题。
    const progress = body.search(PROGRESS_RE);
    if (progress > 0 && BAN_RE.test(body.slice(0, progress))) {
      return [{ text: body.slice(0, progress), question: false }, { ...clause, text: body.slice(progress) }];
    }
    return body ? [{ ...clause, text: body }] : [];
  });
}

/** 这个分句是：ask 在问 / demand 在提要求 / noise 都不是 / other 说不准。 */
function kindOf({ text, question }) {
  if (COMPLETION_RE.test(text)) return 'ask';
  const asking = question || PARTICLE_RE.test(text);
  if (!asking && (START_RE.test(text) || BAN_RE.test(text)) && !TELL_PROGRESS_RE.test(text)) return 'demand';
  if (asksProgress(text)) return 'ask';
  if (MODIFY_RE.test(text) || START_RE.test(text)) return 'demand';
  if (asking) {
    if (FAVOR_RE.test(text) && !EXPLAIN_RE.test(text)) return 'demand';
    if (/^(?:请|先|暂时)*(?:不要|别|禁止|请勿)/.test(text) && BAN_RE.test(text) && !PARTICLE_RE.test(text)) return 'demand';
    const consent = CONSENT_RE.exec(text);
    return consent && (consent[1].length >= 4 || BAN_RE.test(consent[1])) && !EXPLAIN_RE.test(consent[1]) ? 'demand' : 'ask';
  }
  if (isResumeWord(text) || ASK_FIRST_RE.test(text) || RULE_RE.test(text)) return 'demand';
  return isNoise(text) ? 'noise' : 'other';
}

/**
 * 读一句正忙时收到的话。
 *
 * @returns {{asks:boolean, progress:boolean, demand:boolean, unsure:boolean}}
 *   progress：在问进度；unsure：提问之前还说了别的，看不出是不是要求。
 *   问完接着说的（「到哪了？标题蓝色」）多半是要求；说在前面的（「上午那份报表，到哪了？」）多半只是在交代问的是什么。
 */
export function readBusyText(text) {
  const clauses = clausesOf(text);
  const kinds = clauses.map(kindOf);
  const first = kinds.indexOf('ask');
  const progress = clauses.some((one, i) => kinds[i] === 'ask' && asksProgress(one.text));
  const before = first > 0 && kinds.slice(0, first).includes('other');
  // 「老师说不用了，怎么回事」：没打问号的口头追问，前面那半句才是正事
  const casual = before && !clauses.some((one, i) => kinds[i] === 'ask' && (one.question || PROGRESS_RE.test(one.text) || COMPLETION_RE.test(one.text)));
  return {
    // 贴进来的一大段里有个问号，不等于在问
    asks: progress || kinds.at(-1) === 'ask' || (first >= 0 && String(text).length <= 120),
    progress,
    demand: kinds.includes('demand') || casual || (first >= 0 && kinds.indexOf('other', first) > first),
    unsure: before && !casual,
  };
}

/** 有没有给正在做的事立规矩：不许做什么、做之前先问我。 */
export function hasConstraint(text) {
  return clausesOf(text).some((one) => kindOf(one) === 'demand' && (BAN_RE.test(one.text) || ASK_FIRST_RE.test(one.text)));
}

/** 整句只是一句反应。acks：「好的」「可以」、光一个表情也算进来（有卡片在等回答时，那是在回答）。 */
export function isRemark(text, { acks = true } = {}) {
  const said = String(text ?? '').trim();
  const clean = said.replace(/[@＠]\S+|[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f]+/gu, ' ').trim();
  // 只有表情、省略号
  if (!/[\p{L}\p{N}]/u.test(clean)) return acks && said.length > 0;
  const clauses = splitClauses(clean).map((one) => one.text);
  if (clauses.every((one) => ACK_RE.test(one))) return acks;
  return clauses.some((one) => REMARK_RE.test(one))
    && clauses.every((one) => REMARK_RE.test(one) || ACK_RE.test(one) || isResumeWord(one));
}

/** 有没有要照着做的内容：纯提问、道谢、催一句、「继续」都没有。 */
export function saysWhatToDo(text) {
  return !isRemark(text) && !isResumeWord(text) && clausesOf(text).some((one) => !['ask', 'noise'].includes(kindOf(one)));
}

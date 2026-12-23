/**
 * 正忙时的一句话：在问什么、有没有提要求（纯逻辑，零 IO）：
 *   node tests/work-intent.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DUPLEX_KIND, looksLikeSupplement, routeBusyInput } from '../src/duplex-router.js';
import { hasConstraint, readBusyText, saysWhatToDo } from '../src/work-intent.js';

const { sideReply, amend } = DUPLEX_KIND;
/** 判定器没开：一句话最后走哪条路。 */
const route = async (text, extra = {}) => (await routeBusyInput({ text, ...extra })).kind;

const BOTH = [
  '不要 提交，进度怎么样了？', '不要 `git push`，进度怎么样了？', '不要 git push，进度怎么样了？', '不要    push，跑完了没？', '进度怎么样了？别提交好吗？',
  '进度怎么样了？别发布可以吗？', '先不要提交进度怎么样了？', '到哪了？先不要提交？',
  '进度怎么样了？不要提交', '到哪了？不要发布', '进度怎么样？别合并', '不要提交，进度怎么样了？', '进度到哪了？生产环境不要碰',
  '进度怎么样了不要提交', '到哪了先别发布', '进度怎么样了\n不要合并到主干', '好了吗？README 不用更新', '到哪了？数据库别动',
  '进度如何？发布前先问我', '到哪一步了？等我确认再提交', '怎么样了？没好的话先发我一版', '好了吗？我把新表格放桌面了',
  '现在到哪了，标题用蓝色', '标题用蓝色，进度怎么样了？', '到哪了？那就按新口径来', '到哪了？对了，标题用蓝色',
  '别改数据库，这个字段是什么意思？', '标题用蓝色，你觉得呢？', '老师说不用了，怎么回事', "what is this? don't commit",
];
const ONLY_DEMAND = [
  '能帮我跑下测试吗？', '能把报告导出为 PDF 吗？', '能不能把报告导出为 PDF', '可以先不要提交吗？', '能不能别发布？',
  '可以加个图例吗？', '麻烦加个图例好吗？', '标题用蓝色可以吗？', '你能帮忙把日志清一下吗？', '可以导出成 Excel 吗？',
  '可以再加一列合计吗？', '帮我看看这个？', 'can you run the tests?', 'could you please export it as PDF?',
  '把进度到哪了写进日报', '不用等谁了，组员名字先用占位符', '参考 https://a.com/x?id=1 改成蓝色',
];
const ONLY_ASK = [
  '进度怎么样？', '标题改成蓝色了吗？', '提交了没有？', '测试通过了吗？没有提交吧？', '把数据导出来了吗？', '汇报一下进度', '说下进展',
  '辛苦了，进度怎么样了？', '进度怎么样了？谢谢', '进度怎么样了？我有点急', '好了吗？老板在催', '我刚回来，现在到哪了？',
  '不用急，到哪一步了？', '不急，慢慢来，到哪了', '不好意思问一下，到哪一步了？', '上午那份报表，到哪了？',
  '先回答我 你现在正在做什么', '你先回答我的问题，到哪了', '我问你，到哪一步了？', '现在在干嘛',
  '能做完吗？', '今天能做完吗？', '能跑通吗？', '这样可以吗？', '你能说一下为什么吗？', '能解释一下这个字段吗？', '能看到进度吗？',
];
/** 出现了禁止词，但那是在引用、举例、否定或者在问。 */
const MENTIONED = [
  '“不要 git push”是什么意思？', '我没说不要 git push，进度怎么样了？', '为什么不能 git push？',
  '“不要提交”是什么意思？', '为什么页面上写着「不要提交」？', '比如「别发布」这种话你会听吗？', '为什么不能提交？', '是不是不要提交了？',
  '我没说不要提交吧？', '你没有改数据库吧？', '特别慢是不是网络问题？', '别的都好了吧？',
];

test('★ 又问又提要求：两样都要认出来，要求送进正在干的那一轮', async () => {
  for (const text of BOTH) {
    const said = readBusyText(text);
    assert.deepEqual([said.asks, said.demand], [true, true], text);
    assert.equal(await route(text), amend, text);
    assert.equal(looksLikeSupplement(text), true, `群里也要当补充送进去：${text}`);
  }
});

test('★ 用问句客气地提要求：不能因为有问号就只答一句', async () => {
  for (const text of ONLY_DEMAND) {
    const said = readBusyText(text);
    assert.deepEqual([said.asks, said.demand], [false, true], text);
    assert.equal(await route(text), amend, text);
  }
});

test('只是在问：旁路答，不去打扰正在干的', async () => {
  for (const text of ONLY_ASK) {
    assert.equal(readBusyText(text).demand, false, text);
    assert.equal(await route(text), sideReply, text);
  }
});

test('★ 禁止词出现在引用、举例、否定、提问里：不是命令', async () => {
  for (const text of MENTIONED) {
    assert.equal(hasConstraint(text), false, text);
    assert.equal(await route(text), sideReply, text);
  }
});

test('★ 立规矩：不许做什么、做之前先问我', () => {
  for (const text of ['不要提交', '数据库别动', '先不发布', '暂缓上线', '发布前先问我', '等我确认再提交', '可以先不要提交吗？', "don't push yet"]) {
    assert.equal(hasConstraint(text), true, text);
    assert.equal(looksLikeSupplement(text), true, `群里要马上送到，不能等做完再说：${text}`);
  }
  for (const text of ['别急', '不用谢', '不用了', '别停', '不要紧', '特别好', '别的都行', '写一份新的产品介绍', '不要提交吗？', "don't worry"]) {
    assert.equal(hasConstraint(text), false, text);
  }
});

test('贴进来一大段里有问号，不等于在问', () => {
  const pasted = `按这份说明改成新格式：${'第一条是字段说明。'.repeat(20)}要不要空行？${'第二条是样例。'.repeat(20)}全部按这个来`;
  assert.deepEqual([readBusyText(pasted).asks, readBusyText(pasted).demand], [false, true]);
});

test('长消息里的禁令在群里仍是补充，明说第二轮则按新需求处理', () => {
  const background = '这是交付清单。'.repeat(60);
  assert.equal(looksLikeSupplement('进度怎么样了？不要提交。' + background), true);
  assert.equal(looksLikeSupplement(background + '未经确认请勿发布。'), true);
  assert.equal(looksLikeSupplement('第二轮需求：另写一个报告，不要发布。' + background), false);
  assert.equal(looksLikeSupplement('“不要提交”是什么意思？' + background), false);
});

test('★ 判定器说「只是在问」，话里却有要求：不采信；判定器坏了也一样送到', async () => {
  const says = (kind) => ({ askJev: async () => ({ ok: true, kind, confidence: 0.99 }) });
  assert.equal((await routeBusyInput({ text: '进度怎么样了？不要提交' }, says(sideReply))).kind, amend);
  assert.equal((await routeBusyInput({ text: '上午那份报表，到哪了？' }, says(sideReply))).decidedBy, 'jev');
  assert.equal((await routeBusyInput({ text: '到哪了？不要发布' }, { askJev: async () => { throw new Error('断网'); } })).kind, amend);
});

test('★ 哪些话要记进任务：要照着做的才记，提问、道谢、催一句、「继续」不记', () => {
  for (const text of [...BOTH, ...ONLY_DEMAND, '可以提交了', '算了不用改了', '参考这个', '颜色不对', '辛苦，标题改蓝', '对的，就这样做']) {
    assert.equal(saysWhatToDo(text), true, text);
  }
  for (const text of ['到哪一步了？', '为什么是红色？', '现在在干嘛', '谢谢', '辛苦了', '好的', '嗯嗯', '？？？', '加油', '再快点', '快点快点', '催一下', '不用了', '我先去吃饭了', '继续', '好的，继续']) {
    assert.equal(saysWhatToDo(text), false, text);
  }
});

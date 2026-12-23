/**
 * "这个文件是谁写的"判定规则（纯逻辑，时钟由测试拨）：
 *   node tests/write-log.mjs
 *
 * 真实执行链上的表现见 `shared-workspace.mjs`。这里守边界：★ 拿不准时必须说"说不清"，不能算到别人头上。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { openWrites } from '../src/runner/write-log.js';

let failed = 0;
let count = 0;
function test(name, fn) {
  count += 1;
  try {
    fn();
    console.log(`✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`✗ ${name}\n    ${err?.stack || err}`);
  }
}

let clock = 1_800_000_000_000;
Date.now = () => clock;
const START = clock;
const at = (seconds) => { clock = START + seconds * 1000; };
const root = path.resolve('/ws');
const lane = (who) => `dm_${who}:b_${who}`;

/** 一个人的一轮：`did(工具, 参数, 开始秒, 结束秒)`；结束秒不给就是还没跑完 */
function someone(runner, who, { parent = null, dir = root } = {}) {
  const writes = openWrites(runner, { root: dir, lane: who.includes(':') ? who : lane(who), parent });
  let n = 0;
  return {
    ...writes,
    did(toolName, args, from, to = null) {
      const toolCallId = `c${++n}`;
      at(from);
      writes.note({ type: 'tool_execution_start', toolName, toolCallId, args });
      if (to === null) return;
      at(to);
      writes.note({ type: 'tool_execution_end', toolName, toolCallId });
    },
    /** 收尾时看：第几秒写下的文件是谁的（给两个就是修改时间、状态时间）。没有别人动过手是 null */
    whose(rel, seconds, end = 100) {
      at(end);
      const [mtime, ctime = mtime] = [seconds].flat().map((s) => START + s * 1000);
      return writes.judge(START)?.whose(rel, { mtime, ctime }) ?? null;
    },
  };
}

test('写文件工具说得准：谁写的就是谁的，哪怕我同时也在跑命令', () => {
  for (const [command, rest] of [['npm test', 'mine'], ['cat 报告.md', 'unsure']]) {
    const runner = {};
    const me = someone(runner, 'me');
    const other = someone(runner, 'other');
    me.did('bash', { command }, 1, 30);
    other.did('write', { path: '报告.md' }, 10, 10.01);
    assert.equal(me.whose('报告.md', 10), 'theirs', command);
    assert.equal(other.whose('报告.md', 10), 'mine', command);
    assert.equal(me.whose('coverage.json', 10), rest, '同一时刻的其它文件是我的命令写的；只读命令写不出文件');
  }
});

test('路径写法不同也认得出：绝对路径、反斜杠、./、大小写', () => {
  for (const to of [path.join(root, 'out', 'A.md'), 'out\\a.md', './out/a.md', 'OUT/A.MD']) {
    if (process.platform !== 'win32' && to.includes('\\')) continue;
    const runner = {};
    const me = someone(runner, 'me');
    someone(runner, 'other').did('edit', { file_path: to }, 5, 5);
    assert.equal(me.whose('out/a.md', 5), 'theirs', to);
    assert.equal(me.whose('a.md', 5), 'unsure', '同名但不在那个目录');
  }
});

test('★ 我自己的写文件记录只要同名就算，不因为路径写法认不出来而弄丢', () => {
  for (const [command, owner] of [['python x.py', 'mine'], ['python x.py 报告.md', 'unsure']]) {
    const runner = {};
    const me = someone(runner, 'me');
    me.did('write', { path: '/c/somewhere/else/报告.md' }, 5, 5);
    someone(runner, 'other').did('bash', { command }, 1, 30);
    assert.equal(me.whose('报告.md', 5), owner, command);
  }
});

/** 两条命令，文件 `数据.csv` 在第 15 秒写下：站在我这边看是谁的 */
function commands(mine, theirs, { to }) {
  const runner = {};
  const me = someone(runner, 'me');
  me.did('bash', { command: mine }, 1, to);
  someone(runner, 'other').did('bash', { command: theirs }, 10, 20);
  return me.whose('数据.csv', 15);
}

test('我已经停手、只有对方在跑：算对方的；除非他没提、我点名写过', () => {
  for (const [mine, theirs, owner] of [
    ['python gen.py', 'prettier --write .', 'theirs'],
    ['cp a.csv 数据.csv', 'echo hi > 数据.csv', 'theirs'],
    ['cp a.csv 数据.csv', 'python all.py', 'unsure'],
    ['cp a.csv "out/数据.csv".', 'python all.py', 'unsure'],
    ['cp a.csv 数据.csv', 'cat 全部数据.csv 数据.csv.bak2', 'unsure'], // 半截名字不算提到
    ['cp a.csv 全部数据.csv', 'python all.py', 'theirs'],
  ]) assert.equal(commands(mine, theirs, { to: 2 }), owner, `${mine} / ${theirs}`);
});

test('同时跑命令：区分输出和只读参数，普通文件名不能用于排除真实作者', () => {
  for (const [mine, theirs, owner] of [
    ['python a.py', 'python b.py', 'unsure'],
    ['python a.py', 'echo hi > 数据.csv', 'theirs'],
    ['echo hi > 数据.csv', 'python b.py', 'mine'],
    ['echo hi > 数据.csv', 'cat 数据.csv', 'mine'],
    ['cat 数据.csv', 'echo hi > 数据.csv', 'theirs'],
    ['node build.mjs', 'node inspect.mjs 数据.csv', 'unsure'],
    ['node inspect.mjs 数据.csv', 'node build.mjs', 'unsure'],
    ['node build.mjs', 'cat docs/数据.csv', 'mine'],
    ['cat docs/数据.csv', 'node build.mjs', 'theirs'],
  ]) assert.equal(commands(mine, theirs, { to: 30 }), owner, `${mine} / ${theirs}`);
});

test('★ 调用返回后才落盘的（浏览器、桌面、外部工具）：这一轮后面都算我可能在写', () => {
  for (const [tool, late] of [['ego_browser', true], ['desktop_input', true], ['mcp__pdf__render', true], ['ext__x__y', true],
    ['bash', false], ['react_message', false]]) {
    const runner = {};
    const me = someone(runner, 'me');
    me.did(tool, { code: '点一下下载' }, 1, 2);
    const other = someone(runner, 'other');
    other.did('bash', { command: 'npm test' }, 10, 20);
    other.did('write', { path: '乙写的.md' }, 30, 30);
    assert.equal(me.whose('下载.pdf', 15), late ? 'unsure' : 'theirs', tool);
    assert.equal(me.whose('下载.pdf', 25), late ? 'mine' : 'unsure', `${tool}：那时别人没在跑`);
    assert.equal(me.whose('乙写的.md', 30), 'theirs', '说得准的还是别人的');
  }
});

test('只读工具不算在写；没登记的工具按会写算', () => {
  for (const [tool, owner] of [['read', null], ['message_bot', null], ['web_search', null], ['以后新加的工具', 'theirs']]) {
    const runner = {};
    const me = someone(runner, 'me');
    someone(runner, 'other').did(tool, { path: 'x' }, 1, 30);
    assert.equal(me.whose('用户放的.csv', 15), owner, tool);
  }
});

test('★ 时间信不过就说不清：早于开跑、晚于现在、两个时间说法不一、读不到', () => {
  const runner = {};
  const me = someone(runner, 'me');
  me.did('bash', { command: 'python finalize.py' }, 40, 41);
  someone(runner, 'other').did('bash', { command: 'python x.py' }, 10, 20);
  assert.equal(me.whose('b', 15), 'theirs', '对照：时间落在对方命令里');
  assert.equal(me.whose('b', [-999, 15]), 'theirs', '开跑前的修改时间不作数，看状态时间');
  assert.equal(me.whose('b', [-999, 40.5]), 'mine', '开跑前的修改时间不作数，看状态时间');
  assert.equal(me.whose('b', [500, 15]), 'theirs', '还没到的修改时间也不作数（压缩包里带的）');
  assert.equal(me.whose('b', [15, 40.5]), 'unsure', '改名保留旧时间，状态时间是我动的');
  for (const odd of [-999, 500, Number.NaN]) assert.equal(me.whose('b', odd), 'unsure', String(odd));
  assert.equal(me.whose('b', 30), 'unsure', '那时候谁都没在跑');
});

test('没有别人动过手时什么都不用筛', () => {
  const runner = {};
  const me = someone(runner, 'me');
  me.did('bash', { command: 'python x.py' }, 1, 2);
  assert.equal(me.judge(START), null);
  someone(runner, 'other').did('bash', { command: 'python x.py' }, 3, 4);
  assert.notEqual(me.judge(START), null);
  at(100);
  assert.equal(me.judge(START + 50_000), null, '对方早在我开跑前就停了');
});

test('★ 同步派活：成员、成员再派出去的都算我的；成员看我不算它的', () => {
  const runner = {};
  const me = someone(runner, 'me');
  const worker = someone(runner, 'worker', { parent: me.turn });
  const helper = someone(runner, 'helper', { parent: worker.turn });
  const other = someone(runner, 'other');
  me.did('bash', { command: 'a' }, 1, 2);
  worker.did('bash', { command: 'b' }, 3, 4);
  helper.did('bash', { command: 'c' }, 5, 6);
  other.did('bash', { command: 'd' }, 7, 8);
  const seenBy = (who) => [1.5, 3.5, 5.5, 7.5].map((t) => who.whose('x', t));
  assert.deepEqual(seenBy(me), ['mine', 'mine', 'mine', 'theirs']);
  assert.deepEqual(seenBy(worker), ['theirs', 'mine', 'mine', 'theirs']);
  assert.deepEqual(seenBy(helper), ['theirs', 'theirs', 'mine', 'theirs']);
});

test('★ 换了模型还是我；同一个 Bot 的分身、别的聊天里的它是别人', () => {
  const runner = {};
  const me = someone(runner, 'g:b1');
  someone(runner, 'g:b1#fb').did('bash', { command: 'a' }, 1, 2);
  someone(runner, 'g:b1#clone_x').did('bash', { command: 'a' }, 3, 4);
  someone(runner, 'dm:b1').did('bash', { command: 'a' }, 5, 6);
  assert.deepEqual([1.5, 3.5, 5.5].map((t) => me.whose('x', t)), ['mine', 'theirs', 'theirs']);
});

test('不同工作目录互不相干（子任务副本）', () => {
  const runner = {};
  const me = someone(runner, 'me');
  someone(runner, 'other', { dir: path.join(root, '.orbis-worktrees', 'ws_1') }).did('bash', { command: 'a' }, 1, 30);
  assert.equal(me.whose('用户放的.csv', 15), null);
});

test('★ 被中止的那条命令到收口为止，不会一直占着', () => {
  const runner = {};
  const me = someone(runner, 'me');
  const other = someone(runner, 'other');
  other.did('bash', { command: 'npm run watch' }, 1);
  assert.equal(me.whose('x', 50), 'theirs', '对照：还在跑');
  at(60);
  other.close();
  other.close();
  assert.deepEqual([50, 70].map((t) => me.whose('x', t)), ['theirs', 'unsure']);
});

test('★ 记录太多清掉旧的：清掉的那段时间说不清，不能算别人的', () => {
  const runner = {};
  const me = someone(runner, 'me');
  const other = someone(runner, 'other');
  me.did('bash', { command: 'python mine.py' }, 1, 2);
  other.did('bash', { command: 'npm run watch' }, 0.5);
  assert.equal(me.whose('x', 1.5), 'unsure', '两条都在跑');
  for (let i = 0; i < 4100; i++) other.did('write', { path: `log/${i}` }, 3 + i / 1000, 3 + i / 1000);
  assert.equal(me.whose('x', 1.5), 'unsure', '我自己那条已经清掉，对方那条还在');
  assert.equal(me.whose('x', 60), 'theirs', '没清掉的照常判');
});

console.log(`${count - failed}/${count} 通过`);
process.exit(failed ? 1 : 0);

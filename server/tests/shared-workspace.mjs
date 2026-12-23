/**
 * 几个 Bot 共用一个工作目录同时干活，各自只交付自己的文件（真存储、真执行器，不连网）：
 *   node tests/shared-workspace.mjs
 *
 * ## 守什么
 *
 * 收尾时靠"开跑前后目录对比"收附件、列改动，别人在这段时间写的也会对比出来。两头都不能错：
 *
 *   · 把别人的文件挂到自己的回复上 —— 别的聊天里的东西跑到这里来，自己的还可能被挤掉；
 *   · 把自己的文件当成别人的 —— 用户等的那份东西没了。★ 这个更严重，说不清的留着，
 *     但排在确定是自己的后面，不占它的名额。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gate, openScriptedBots, sleep, until } from './helpers/scripted-bots.mjs';

const {
  wsDir, makeRunner, hire, chief, ask, names, all, test, finish,
} = await openScriptedBots('shared-workspace');
const { openTurnFiles } = await import('../src/runner/turn-artifacts.js');
const { openWrites } = await import('../src/runner/write-log.js');

const put = (rel, body = rel) => {
  const file = path.join(wsDir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
};
const svg = (title) => `<svg xmlns="http://www.w3.org/2000/svg"><title>${title}</title></svg>`;
const write = (me, rel, body = rel) => me.run('write', { path: rel, content: body }, () => put(rel, body));
const bash = (me, command, work) => me.run('bash', { command }, work);
/** 模型在想下一步：手上没有工具在跑 */
const think = () => sleep(120);
/** 人到齐了再开始，保证每个人的"开跑前"都早于任何一次写入 */
const meet = (n) => {
  const full = gate();
  return () => { if (--n === 0) full.open(); return full.wait; };
};
/** 改动明细里列出来的文件 */
const changed = (who) => all(who).flatMap((m) => [...(m.meta?.changed?.added ?? []), ...(m.meta?.changed?.modified ?? [])])
  .map((f) => f.path).sort();
/** 甲先动手、停下来想，乙这时候动手；甲最后收尾 */
async function pair(first, second, { runner = makeRunner({ attach: true }) } = {}) {
  const here = meet(2);
  const turn = gate();
  const done = gate();
  const a = hire('甲', async (me) => {
    await here();
    await first(me);
    await think();
    turn.open();
    await done.wait;
    await think();
    me.say('甲好了');
  });
  const b = hire('乙', async (me) => {
    await here();
    await turn.wait;
    await second(me);
    await think();
    done.open();
    me.say('乙好了');
  });
  await Promise.all([ask(runner, a), ask(runner, b)]);
  return { a, b };
}

await test('★ 各写各的：附件和改动明细都只算自己的（写文件工具、命令生成都一样）', async () => {
  for (const how of ['write', 'bash']) {
    const make = (who) => async (me) => {
      if (how === 'bash') return bash(me, 'python make.py', () => { put(`${who}-${how}.md`); put(`${who}-${how}.svg`, svg(who + how)); });
      await write(me, `${who}-${how}.md`);
      return write(me, `${who}-${how}.svg`, svg(who + how));
    };
    const { a, b } = await pair(make('甲'), make('乙'));
    assert.deepEqual(names(all(a)).sort(), [`甲-${how}.md`, `甲-${how}.svg`], how);
    assert.deepEqual(names(all(b)).sort(), [`乙-${how}.md`, `乙-${how}.svg`], how);
    assert.deepEqual(changed(a), [`甲-${how}.md`, `甲-${how}.svg`], how);
    assert.deepEqual(changed(b), [`乙-${how}.md`, `乙-${how}.svg`], how);
  }
});

await test('★ 自己一步没动手：别人写的一份都不带', async () => {
  const { a, b } = await pair(async () => {}, (me) => bash(me, 'node build.js', () => put('只有乙写了.csv')));
  assert.deepEqual([names(all(a)), changed(a)], [[], []]);
  assert.deepEqual(names(all(b)), ['只有乙写了.csv']);
});

await test('★ 别人一口气产出很多：不占我的名额，我的照样交付', async () => {
  const { a, b } = await pair(async (me) => {
    await write(me, '我的报告.md');
    await write(me, '我的图.svg', svg('我的图'));
  }, (me) => bash(me, 'python batch.py', () => {
    for (let i = 0; i < 8; i++) { put(`批量/${i}.csv`, `第 ${i} 份`); put(`批量/${i}.svg`, svg(`批量 ${i}`)); }
    for (let i = 0; i < 60; i++) put(`批量/日志/${i}.log`);
  }));
  assert.deepEqual(names(all(a)).sort(), ['我的图.svg', '我的报告.md']);
  assert.deepEqual(changed(a), ['我的图.svg', '我的报告.md']);
  assert.equal(names(all(b)).length, 9, '乙自己的还是按原来的上限带：4 张图 + 5 份文档');
});

await test('★ 同名文件被别人改写：不拿别人的版本交差，改动明细仍记着我改过', async () => {
  for (const how of ['write', 'bash']) {
    const file = `同名-${how}.md`;
    const { a, b } = await pair((me) => write(me, file, '甲的版本'), (me) => (how === 'write'
      ? write(me, file, '乙的版本') : bash(me, `echo 乙的版本 > ${file}`, () => put(file, '乙的版本'))));
    assert.deepEqual(names(all(a)), [], how);
    assert.deepEqual(names(all(b)), [file], how);
    assert.deepEqual(changed(a), [file], how);
  }
});

await test('★ 同名但不在一个目录：各交各的，不混', async () => {
  const { a, b } = await pair((me) => write(me, '甲/index.html', '<p>甲</p>'), (me) => write(me, '乙/index.html', '<p>乙</p>'));
  assert.deepEqual([changed(a), changed(b)], [['甲/index.html'], ['乙/index.html']]);
  assert.deepEqual([names(all(a)), names(all(b))], [['index.html'], ['index.html']]);
});

await test('★ 我点名写的文件被别人批量格式化过：还是我的，照样交付', async () => {
  const { a } = await pair((me) => write(me, '方案.md', '方案'), (me) => bash(me, 'prettier --write .', () => put('方案.md', '方案\n')));
  assert.deepEqual([names(all(a)), changed(a)], [['方案.md'], ['方案.md']]);
});

await test('★ 两个人同时在跑命令，说不清是谁写的：都留着，谁的都不丢', async () => {
  const runner = makeRunner({ attach: true });
  const here = meet(2);
  const wrote = gate();
  const script = (file) => async (me) => {
    await here();
    await bash(me, `python ${file === '甲的.csv' ? 'a' : 'b'}.py`, async () => {
      await sleep(80);
      put(file);
      if (file === '乙的.csv') wrote.open();
      await wrote.wait;
      await sleep(80);
    });
    me.say('好了');
  };
  const a = hire('甲', script('甲的.csv'));
  const b = hire('乙', script('乙的.csv'));
  await Promise.all([ask(runner, a), ask(runner, b)]);
  assert.ok(names(all(a)).includes('甲的.csv'));
  assert.ok(names(all(b)).includes('乙的.csv'));
});

/** 甲跑着一条没点名文件的长命令，乙在这中间动手；乙弄完甲才收尾 */
async function during(second, { before = async () => {}, last = () => {} } = {}) {
  const runner = makeRunner({ attach: true });
  const here = meet(2);
  const building = gate();
  const wrote = gate();
  const a = hire('甲', async (me) => {
    await here();
    await before(me);
    await bash(me, 'npm run build', async () => { building.open(); await wrote.wait; last(); });
    me.say('构建好了');
  });
  const b = hire('乙', async (me) => {
    await here();
    await building.wait;
    await sleep(80);
    await second(me);
    await sleep(80);
    wrote.open();
    me.say('乙好了');
  });
  await Promise.all([ask(runner, a), ask(runner, b)]);
  return { a, b };
}

await test('★ 我在跑长命令时，别人写了一份（用写文件工具，或者命令里点了名）：认得出是别人的', async () => {
  for (const how of ['write', 'bash']) {
    const [doc, pic] = [`乙的说明-${how}.md`, `乙的配图-${how}.svg`];
    const { a, b } = await during(async (me) => {
      if (how === 'bash') return bash(me, `python draw.py -o ${doc} -o ${pic}`, () => { put(doc); put(pic, svg(pic)); });
      await write(me, doc);
      return write(me, pic, svg(pic));
    }, { last: () => put(`构建结果-${how}.csv`) });
    assert.deepEqual([names(all(a)), changed(a)], [[`构建结果-${how}.csv`], [`构建结果-${how}.csv`]], how);
    assert.deepEqual(names(all(b)).sort(), [doc, pic].sort(), how);
  }
});

await test('★ 说不清是谁写的排在后面：再多也挤不掉确定是我的', async () => {
  const { a } = await during((me) => bash(me, 'python batch.py', () => {
    for (let i = 0; i < 60; i++) put(`0批量/日志/${i}.log`);
    for (let i = 0; i < 8; i++) { put(`0批量/${i}.csv`, `第 ${i} 份`); put(`0批量/${i}.svg`, svg(`批量 ${i}`)); }
  }), {
    before: async (me) => {
      await write(me, '甲先写的报告.md');
      await write(me, '甲先画的图.svg', svg('甲先画的图'));
    },
  });
  for (const mine of ['甲先写的报告.md', '甲先画的图.svg']) {
    assert.ok(names(all(a)).includes(mine), mine);
    assert.ok(changed(a).includes(mine), mine);
  }
  assert.equal(names(all(a)).length, 9, '剩下的名额还是留给说不清的：可能是我那条命令写的');
});

await test('★ 点了下载就返回、文件过一会儿才落盘：算我的，别人写的仍然分得清', async () => {
  const { a } = await pair((me) => me.run('ego_browser', { code: 'page.click("下载")' }, () => {}), async (me) => {
    await bash(me, 'npm test', () => put('下载的.csv'));
    await write(me, '乙写的.csv');
  });
  assert.deepEqual(names(all(a)), ['下载的.csv']);
});

await test('★ 自动接着跑的下一段沿用上一段的起点：上一段里别人写的不会混进来', async () => {
  const runner = makeRunner({ attach: true });
  const other = openWrites(runner, { root: runner.config.workspace, lane: 'dm_x:b_x' });
  const event = (toolName, args) => ({ toolName, toolCallId: toolName, args });
  /** 一段：直接开收尾件，不经过模型 */
  const segment = (inherited) => {
    const entry = { startedAt: Date.now(), session: { subscribe: () => () => {} } };
    const files = openTurnFiles({ runner, entry, roomId: 'dm_y', isManaged: false, workDir: null, lane: 'dm_y:b_y' });
    const off = files.watch(() => {});
    files.start(inherited);
    return { files, off };
  };
  const first = segment(null);
  await think();
  other.note({ type: 'tool_execution_start', ...event('write', { path: '别人这时写的.md' }) });
  put('别人这时写的.md');
  other.note({ type: 'tool_execution_end', ...event('write') });
  put('我上一段写的.md');
  await think();
  first.off();
  const second = segment(first.files.before);
  assert.deepEqual(second.files.changes().added.map((f) => f.path), ['我上一段写的.md']);
  assert.deepEqual(second.files.collect([]).reply.map((a) => a.name), ['我上一段写的.md']);
  second.off();
});

await test('★ 保留旧时间的文件（解压、复制）：是谁放的就算谁的', async () => {
  const old = new Date('2020-01-02T03:04:05Z');
  const unpack = (rel) => (me) => bash(me, 'unzip -o pack.zip', () => { const f = put(rel); fs.utimesSync(f, old, old); });
  const { a, b } = await pair(unpack('甲解压的.csv'), unpack('乙解压的.csv'));
  assert.deepEqual(names(all(a)), ['甲解压的.csv']);
  assert.deepEqual(names(all(b)), ['乙解压的.csv']);
});

await test('★ 把别人的草稿改名成定稿：定稿是我的（改名不更新文件时间）', async () => {
  const runner = makeRunner({ attach: true });
  const here = meet(2);
  const drafted = gate();
  const b = hire('乙', async (me) => {
    await here();
    await write(me, '草稿.md', '正文');
    await think();
    drafted.open();
    me.say('草稿好了');
  });
  const a = hire('甲', async (me) => {
    await here();
    await drafted.wait;
    await bash(me, 'python finalize.py', () => fs.renameSync(path.join(wsDir, '草稿.md'), path.join(wsDir, '定稿.md')));
    me.say('定稿好了');
  });
  await Promise.all([ask(runner, a), ask(runner, b)]);
  assert.deepEqual(names(all(a)), ['定稿.md']);
});

await test('★ 我放在后台跑的命令：写完时我手上没有工具，也算我的', async () => {
  // 工具启动后会等一小会儿看有没有立刻报错，任务要比它更久
  put('job.js', "setTimeout(() => require('fs').writeFileSync('后台结果.md', 'ok'), 2000);");
  const runner = makeRunner({ attach: true });
  const here = meet(2);
  const finished = gate();
  const file = path.join(wsDir, '后台结果.md');
  const a = hire('甲', async (me) => {
    await here();
    assert.notEqual((await me.use('run_background', { command: 'node job.js' })).isError, true);
    assert.equal(fs.existsSync(file), false, '工具返回时还没写完');
    await finished.wait;
    await think();
    me.say('后台那份好了');
  });
  const b = hire('乙', async (me) => {
    await here();
    await bash(me, 'npm test', () => until(() => fs.existsSync(file), '后台命令写出文件'));
    await think();
    finished.open();
    me.say('测试过了');
  });
  await Promise.all([ask(runner, a), ask(runner, b)]);
  assert.deepEqual(names(all(a)), ['后台结果.md']);
});

await test('★ 别人一直挂着后台服务：照样分得清', async () => {
  put('serve.js', 'setTimeout(() => {}, 6000);');
  const { a, b } = await pair((me) => write(me, '甲的方案.md'), async (me) => {
    assert.notEqual((await me.use('run_background', { command: 'node serve.js' })).isError, true);
    await bash(me, 'python make.py', () => put('乙的数据.csv'));
  });
  assert.deepEqual([names(all(a)), names(all(b))], [['甲的方案.md'], ['乙的数据.csv']]);
});

await test('★ 同步派出去的活算我这一轮的；后台派出去的另行送达，不提前捎带', async () => {
  for (const tool of ['message_bot', 'dispatch_bot']) {
    const runner = makeRunner({ attach: true });
    const wrote = gate();
    const file = `成员写的-${tool}.md`;
    const worker = hire('成员', async (me) => {
      await write(me, file);
      await think();
      wrote.open();
      await think();
      me.say('写好了');
    });
    const boss = hire('派活人', async (me) => {
      await me.use(tool, { botId: worker.id, task: '写一份' });
      await wrote.wait;
      me.say('安排好了');
    });
    await ask(runner, boss);
    await until(() => all(boss).some((m) => m.kind === 'delegated'), '成员的结果送到');
    const own = all(boss).filter((m) => m.kind !== 'delegated');
    assert.deepEqual(names(own), [], '附件跟着成员那条交付走，不挂第二份');
    assert.deepEqual(names(all(boss)), [file], '交付一份不少');
    assert.deepEqual(changed(boss), tool === 'message_bot' ? [file] : [], tool);
  }
});

await test('★ 主控同步派活：成员的文件挂在主控这条回复上，旁边别人写的不带', async () => {
  const runner = makeRunner({ attach: true });
  const here = meet(2);
  const wrote = gate();
  const worker = hire('成员', async (me) => {
    await here();
    await wrote.wait;
    await bash(me, 'python report.py', () => { put('给主控的.csv'); put('给主控的.svg', svg('给主控的')); });
    me.say('写好了');
  });
  const other = hire('别人', async (me) => {
    await here();
    await write(me, '别人的.csv');
    await write(me, '别人的.svg', svg('别人的'));
    await think();
    wrote.open();
    me.say('好了');
  });
  const boss = chief(async (me) => {
    await me.use('message_bot', { botId: worker.id, task: '出一份报表' });
    me.say('报表好了');
  });
  await Promise.all([ask(runner, boss), ask(runner, other)]);
  assert.deepEqual(names(all(boss)).sort(), ['给主控的.csv', '给主控的.svg']);
  assert.deepEqual(changed(boss), ['给主控的.csv', '给主控的.svg']);
});

await test('只有自己在干活：和以前一样，用户这时放进来的文件也会带上', async () => {
  const runner = makeRunner({ attach: true });
  const a = hire('甲', async (me) => {
    await write(me, '独自写的.md');
    await think();
    put('用户放的.csv');
    await think();
    me.say('好了');
  });
  await ask(runner, a);
  assert.deepEqual(names(all(a)).sort(), ['独自写的.md', '用户放的.csv'].sort());
});

finish();

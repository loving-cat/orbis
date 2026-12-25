/** 角色能力与缓存回归；使用临时状态、SDK适配器和执行替身，不连接模型或外部服务。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Orbis-role-tools-'));
const keep = new Set(['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT']);
for (const name of Object.keys(process.env)) if (!keep.has(name)) delete process.env[name];
Object.assign(process.env, {
  HOME: path.join(root, 'home'), PI_CODING_AGENT_DIR: path.join(root, 'agent'),
  ORBIS_HOME: path.join(root, 'data'), ORBIS_WORKSPACE: path.join(root, 'workspace'),
  ORBIS_MODEL: '', ORBIS_WATCH_CHANGES: '0', ORBIS_AUTO_ATTACH_IMAGES: '0',
  ORBIS_EXTENSIONS: '1', ORBIS_MCP: '1',
});
for (const dir of [process.env.HOME, process.env.PI_CODING_AGENT_DIR, process.env.ORBIS_WORKSPACE]) fs.mkdirSync(dir, { recursive: true });
globalThis.fetch = () => { throw new Error('fixture forbids network'); };

const { isLeadOfRoom, roleConfigurationKey, toolsForRole, leadToolAllowed } = await import('../src/role-tools.js');
const { store } = await import('../src/store.js');
const { createSessionBuilder } = await import('../src/session-factory.js');
const { composeGroupPrompt, departmentOf } = await import('../src/group-prompt.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { createEscalator } = await import('../src/escalation.js');
const { shells } = await import('../src/shells.js');
let shellCalls = 0;
shells.start = () => { shellCalls++; assert.fail('fixture forbids real commands'); };
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`✓ ${name}`); }
  catch (error) { failed++; console.log(`✗ ${name}: ${error.stack ?? error}`); }
}
const model = { provider: 'fixture', id: 'fixture', contextWindow: 10000, maxTokens: 1000 };
const runners = [];
function fixture() {
  const captures = [], runner = new PiRunner(), control = { beforeCreate: null };
  runner.model = model;
  runner.modelRuntime = { completeSimple: () => assert.fail('fixture forbids model calls') };
  const sessionApi = {
    getAgentDir: () => process.env.PI_CODING_AGENT_DIR,
    SessionManager: { create: () => ({}), open: () => ({}) },
    DefaultResourceLoader: class {
      constructor(options) { this.options = options; this.handlers = new Map(); this.mcp = []; }
      async reload() {
        const pi = { on: (name, fn) => this.handlers.set(name, [...(this.handlers.get(name) ?? []), fn]),
          registerMcpServer: name => this.mcp.push(name), getAllTools: () => [] };
        for (const ext of this.options.extensionFactories) (ext.factory ?? ext)(pi);
      }
    },
    async createAgentSession(options) {
      captures.push(options);
      if (control.beforeCreate) await control.beforeCreate(captures.length);
      let listener;
      return { session: {
        model, options, disposed: false, settingsManager: { applyOverrides() {} },
        subscribe(fn) { listener = fn; return () => {}; },
        extensionRunner: { async emit() {} }, async bindExtensions() {},
        dispose() { this.disposed = true; }, async abort() {},
        async prompt() { listener({ type: 'message_end', message: {
          role: 'assistant', content: [{ type: 'text', text: 'fixture done' }],
        } }); },
      } };
    },
  };
  const builder = createSessionBuilder({ runner, health: null, resolveModel: () => null, modelLabel: () => '', sessionApi });
  runner.__buildSession = builder;
  runners.push(runner);
  return { runner, builder, captures, control };
}
function department() {
  const lead = store.createBot({ name: 'fixture lead' }), member = store.createBot({ name: 'fixture member' });
  return { lead, member, room: store.createGroup({ name: 'fixture department', botIds: [lead.id, member.id], leadBotId: lead.id }) };
}
const guard = (options, toolName) => options.resourceLoader.handlers.get('tool_call')
  .map(fn => fn({ toolName, input: { command: 'fixture-command' } }, {})).find(verdict => verdict?.block);
async function run(f, room, bot) {
  const result = await f.runner.run(room.id, bot.id, 'fixture task');
  assert.equal(result.ok, true, result.error);
  return f.runner.sessions.get(`${room.id}:${bot.id}`);
}

try {
  await test('单人、重复成员及私聊不降权；隐式负责人变化改变缓存签名', () => {
    assert.equal(isLeadOfRoom({ kind: 'group', botIds: ['a', 'a'] }, 'a'), false);
    assert.equal(isLeadOfRoom({ kind: 'dm', botIds: ['a', 'b'] }, 'a'), false);
    assert.equal(isLeadOfRoom({ kind: 'group', botIds: ['a', 'b'], leadBotId: 'missing' }, 'a'), true);
    assert.notEqual(roleConfigurationKey({ kind: 'group', botIds: ['a', 'b'] }, { id: 'a' }),
      roleConfigurationKey({ kind: 'group', botIds: ['b', 'a'] }, { id: 'a' }));
  });
  await test('负责人配置给了执行工具就给，不给就没有（配置说了算）', () => {
    // ★ 老版本这里是反的：即便把 bash 写进 leadTools 也会被静默过滤掉，
    //   而拦截理由写的是"请把这项操作交给成员执行"，用户根本看不出问题在哪。
    //   现在能力边界只由配置 + 只读策略决定。
    assert.deepEqual(
      toolsForRole({ isDeptLead: true, leadTools: ['read', 'bash', 'write', 'run_background'] }),
      ['read', 'bash', 'write', 'run_background'],
    );
    // 没配置的执行工具不会凭空出现
    assert.deepEqual(toolsForRole({ isDeptLead: true, leadTools: ['read', 'ls'] }), ['read', 'ls']);
    // 组织类工具恒放行（那是负责人的本职通道）
    assert.equal(leadToolAllowed('list_bots', ['read']), true);
    // 没配置 + 不是组织类 → 不给
    assert.equal(leadToolAllowed('mcp_fixture_write', ['read']), false);
  });
  await test('真实会话工厂只注册负责人的只读和调度工具，并禁止外部扩展', async () => {
    const f = fixture(), { room, lead } = department();
    const o = (await f.builder(room.id, lead.id)).session.options;
    // 负责人现在还有 git（用户产品要求：负责人对自己的任务有 git 权限）。
    // 只到本地提交这一层 —— push/merge 在 git-ops 的白名单里根本没有。
    // ★ 负责人现在有手：文件与命令工具都在（用户 2026-11-15 的产品要求）。
    //   「先派后干」是提示词层面的行为规矩，不再靠断能力实现。
    for (const tool of ['read', 'write', 'edit', 'bash']) {
      assert.ok(o.tools.includes(tool), `负责人应当能 ${tool}`);
    }
    for (const tool of ['list_bots', 'read_department', 'message_bot', 'git_commit']) {
      assert.ok(o.tools.includes(tool), `负责人应当能 ${tool}`);
    }
    assert.equal(o.resourceLoader.options.noExtensions, true);
    assert.equal(o.resourceLoader.options.noMcp, true);
    assert.equal(guard(o, 'read'), undefined);
    assert.notEqual((await o.customTools.find(t => t.name === 'list_bots').execute('fixture-call', {})).isError, true);
  });
  await test('负责人不挂载MCP，成员和主控的工具与外部能力保持原样', async () => {
    const f = fixture(), { room, lead, member } = department();
    assert.ok(store.addMcpServer({ name: 'fixture_mcp', command: 'fixture-command', enabled: true }).server);
    const chief = store.getBot('chief');
    for (const bot of [lead, member, chief]) store.updateBot(bot.id, { mcpServers: ['fixture_mcp'] });
    const a = (await f.builder(room.id, lead.id)).session.options;
    const b = (await f.builder(room.id, member.id)).session.options;
    const c = (await f.builder(store.ensureDm(chief.id).id, chief.id)).session.options;
    assert.deepEqual(a.resourceLoader.mcp, []);
    assert.deepEqual(b.resourceLoader.mcp, ['fixture_mcp']);
    assert.deepEqual(c.resourceLoader.mcp, ['fixture_mcp']);
    assert.ok(b.tools.includes('bash') && b.tools.includes('run_background'));
    assert.ok(c.tools.includes('create_bot') && c.tools.includes('run_background'));
    assert.equal(b.resourceLoader.options.noExtensions, false);
    assert.equal(c.resourceLoader.options.noMcp, false);
    assert.match(guard(b, 'run_background').reason, /需要用户批准/, '有外部能力的成员，命令要逐次批准');
    assert.equal(guard(c, 'run_background'), undefined);
  });
  await test('晋升后旧会话仍然能执行（能力不再随角色消失），审批也走原有路径', async () => {
    const f = fixture(), { room, member } = department();
    const o = (await f.builder(room.id, member.id)).session.options;
    store.updateRoom(room.id, { leadBotId: member.id });
    store.updatePolicy({ dangerous: 'ask' });
    store.grantApproval({ roomId: room.id, botId: member.id });
    // 负责人不再是“只能派活”的角色，所以晋升不该把能力收走 ——
    // 只读/审批那两道门照旧生效（这里 ask 档会要审批，但不会说“交给成员执行”）。
    store.updatePolicy({ dangerous: 'allow' });
    for (const tool of ['bash', 'write', 'edit', 'run_background']) {
      const v = guard(o, tool);
      assert.ok(!String(v?.reason ?? '').includes('交给成员执行'), `${tool} 不该因为“是负责人”被拦`);
    }
    assert.equal(guard(o, 'list_bots'), undefined);
  });
  await test('单人部门同时拿到执行工具和执行提示，不要求向不存在的同事派活', async () => {
    const f = fixture(), bot = store.createBot({ name: 'fixture solo' });
    const room = store.createGroup({ name: 'fixture solo department', botIds: [bot.id], leadBotId: bot.id });
    const o = (await f.builder(room.id, bot.id)).session.options;
    const prompt = composeGroupPrompt(room, bot, [], { isLead: true, ...departmentOf(room) });
    assert.ok(o.tools.includes('bash'));
    assert.match(prompt, /当前唯一的执行成员/);
    assert.match(prompt, /自行查询、执行并提交结果/);
    assert.doesNotMatch(prompt, /你不亲自干活|绝不自己上|@一个同事去查/);
  });
  await test('实际失败上报：负责人和主控都自己上，只是措辞不同', async () => {
    const { room, lead, member } = department();
    const calls = [];
    const escalate = createEscalator({ store, run: async (...args) => { calls.push(args); } });
    const delegated = await escalate({ roomId: room.id, fromBotId: member.id, reason: 'fixture failure' });
    assert.equal(delegated.hostId, lead.id);
    assert.equal(calls[0][0], room.id);
    assert.equal(calls[0][1], lead.id);
    // ★ 用户 2026-11-15 的要求：活不能因为“没人能接”就停在那里等用户。
    assert.match(calls[0][2], /你自己上/, '负责人没人能接时要自己上');
    assert.match(calls[0][2], /接手了/, '接手要公开说明');
    assert.doesNotMatch(calls[0][2], /等待用户决定，不自行执行/);
    // ★ 给模型的那份必须是**完整内部指令**（重派步骤 + 不许悄悄兜底）
    assert.match(calls[0][2], /请按这个顺序处理/, '内部指令的步骤不能丢');
    assert.match(calls[0][2], /不要悄悄把活接下/, '内部禁令不能丢');
    // ★ 而写进房间里（用户看得见）那条必须是**给人看的一行回执**，
    //   真机上这里曾把整段内部提示词原样弹出来（600 字原任务 + 1/2/3 步骤 + ★ 禁令）。
    const receipt = store.listMessages(room.id).find((m) => m.meta?.via === 'escalate');
    assert.ok(receipt, '要往房间写一条中断回执');
    assert.match(receipt.text, /已转交/, '回执要说清现在谁接');
    assert.ok(receipt.text.length < 120, `用户可见回执要短（实际 ${receipt.text.length} 字）：${receipt.text}`);
    for (const leaked of ['不要悄悄把活接下', '请按这个顺序处理', '原任务：', '你自己上']) {
      assert.ok(!receipt.text.includes(leaked), `内部提示词泄漏到聊天窗：${leaked}`);
    }
    const elevated = await escalate({ roomId: room.id, fromBotId: lead.id, reason: 'fixture failure' });
    assert.equal(elevated.hostId, store.mainBot().id);
    assert.equal(store.getRoom(calls[1][0]).kind, 'dm');
    assert.match(calls[1][2], /你自己上/);
  });
  await test('真实runner在负责人互换后重建双方会话，晋升和降级工具都更新', async () => {
    const f = fixture(), { room, lead, member } = department();
    const a = await run(f, room, lead), b = await run(f, room, member);
    store.updateRoom(room.id, { leadBotId: member.id });
    const newLead = await run(f, room, member), newMember = await run(f, room, lead);
    assert.equal(f.captures.length, 4);
    assert.equal(a.session.disposed, true);
    assert.equal(b.session.disposed, true);
    // 两个角色都有手，区别只在提示词里的行为规矩
    assert.equal(newLead.session.options.tools.includes('bash'), true);
    assert.equal(newMember.session.options.tools.includes('bash'), true);
  });
  await test('忙碌会话延后释放，期间执行守门生效，下一轮使用新能力', async () => {
    const f = fixture(), { room, member } = department();
    const entry = await run(f, room, member);
    entry.busy = true;
    store.updateRoom(room.id, { leadBotId: member.id });
    assert.equal((await f.runner.run(room.id, member.id, 'fixture second')).code, 'SESSION_BUSY');
    assert.equal(entry.session.disposed, false);
    assert.equal(entry.reloadPending, true);
    entry.busy = false;
    assert.equal((await run(f, room, member)).session.options.tools.includes('bash'), true);
    assert.equal(entry.session.disposed, true);
    assert.equal(f.captures.length, 2);
  });
  await test('建会话期间变更角色，过期结果不会用于首轮执行', async () => {
    const f = fixture(), { room, member } = department();
    let ready, release;
    const started = new Promise(resolve => { ready = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    f.control.beforeCreate = async count => { if (count === 1) { ready(); await gate; } };
    const pending = f.runner.run(room.id, member.id, 'fixture pending');
    await started;
    store.updateRoom(room.id, { leadBotId: member.id });
    release();
    assert.equal((await pending).ok, true);
    assert.equal(f.captures.length, 2);
    const current = f.runner.sessions.get(`${room.id}:${member.id}`);
    assert.equal(current.session.options.tools.includes('bash'), true);
    assert.equal(current.configurationCurrent(), true);
  });
  await test('★ 负责人这一轮跑在 #fb 泳道（分档 / 兜底换模型）：计划/派活/放行/验收工具按泳道查受管上下文', async () => {
    // 以前这四个工具只按 `roomId:botId` 查：受管上下文挂在 `…#fb` 那条泳道上，
    // 主泳道是空的 → 一律回「当前没有受管任务」，负责人这一轮什么都派不出去。
    const f = fixture(), { lead, room } = department();
    const o = (await f.builder(room.id, lead.id, {
      reportTool: true, modelOverride: 'fixture/strong', persist: false,
    })).session.options;
    const lane = `${room.id}:${lead.id}#fb`;
    // 主泳道没有上下文；#fb 泳道挂着一份（存储里并不存在的）受管上下文
    f.runner.sessions.set(lane, {
      managedContext: { taskRunId: 'tr_fixture_lane', revision: 1, attemptId: 'a_fixture_lane', botId: lead.id },
    });
    try {
      const inputs = {
        task_plan: { steps: [{ member: lead.id, task: 'fixture step' }] },
        assign_member_task: {
          memberBotId: 'b_fixture', requirement: 'fixture', verification: [{ kind: 'expert', description: 'x' }],
        },
        approve_subtask_checkpoint: {},
        task_expert_review: { conditionId: 'c1', verdict: 'passed', note: 'fixture' },
      };
      for (const [name, input] of Object.entries(inputs)) {
        const tool = o.customTools.find((t) => t.name === name);
        assert.ok(tool, `${name} 应该注册给负责人`);
        const text = (await tool.execute('fixture-call', input)).content[0].text;
        // 读到了 #fb 泳道上的上下文 → 按受管上下文核对（任务不存在 → 失效），而不是「没有受管任务」
        assert.doesNotMatch(text, /当前没有受管任务|不是受管验收回合/, `${name} 读错了泳道：${text}`);
        assert.match(text, /tr_fixture_lane/, `${name} 应按 #fb 泳道上的那份上下文核对：${text}`);
      }
    } finally {
      f.runner.sessions.delete(lane);
    }
  });
  await test('★ 普通群聊误调受管工具：报错要按真实成员名指路，并说明不是系统故障', async () => {
    // 现场：任意部门群（含新建群）直接对话 = 普通群聊轮次（managedContext 为 null）。
    // 旧实现只回「当前没有受管任务，不能派活。」，负责人以为任务系统挂了，
    // 转头自己包办全套活（Mac 实机老群 + 新群 100% 复现）。
    const f = fixture(), { room, lead, member } = department();
    const o = (await run(f, room, lead)).session.options;
    const tool = (name) => {
      const found = o.customTools.find((t) => t.name === name);
      assert.ok(found, `${name} 应该注册给负责人`);
      return found;
    };
    // 2.0.2 起普通群聊轮次用 setActiveToolsByName 硬摘掉这 6 个工具，
    // 工具栏上根本看不到它们 —— 说明里不再重复写"仅在受管轮次可用"（少一段念白）。
    for (const name of ['assign_member_task', 'approve_subtask_checkpoint', 'task_plan', 'task_blackboard', 'task_report']) {
      assert.doesNotMatch(tool(name).description, /仅在受管任务轮次可用/, `${name} 的说明不再重复受管限定`);
    }
    assert.doesNotMatch(tool('task_expert_review').description, /仅在受管验收轮次可用/, '验收工具不再重复受管限定');
    const assign = await tool('assign_member_task').execute('fixture-call', {
      memberBotId: member.id, requirement: 'fixture', verification: [{ kind: 'expert', description: 'x' }],
    });
    assert.equal(assign.isError, true);
    const assignText = assign.content[0].text;
    assert.match(assignText, /当前没有受管任务/, '老测试契约：前缀必须保留');
    assert.ok(assignText.includes(`@${member.name}`), `要按真实成员名指路（不是 id）：${assignText}`);
    assert.match(assignText, /不要因此替成员干活/, '要明确说这不是系统故障、不许自己包办');
    const plan = await tool('task_plan').execute('fixture-call', { steps: [{ member: member.id, task: 'fixture step' }] });
    assert.equal(plan.isError, true);
    assert.match(plan.content[0].text, /当前没有受管任务/);
    assert.match(plan.content[0].text, /@成员名字/, '要给出普通群聊替代做法');
    const board = await tool('task_blackboard').execute('fixture-call', { kind: 'fact', text: 'fixture' });
    assert.equal(board.isError, true);
    assert.match(board.content[0].text, /当前没有受管任务/);
    assert.match(board.content[0].text, /群回复正文/, '黑板工具要指回群回复正文');
    // task_report / task_expert_review 是同一类漏网：普通对话里一调就被拒
    const report = await tool('task_report').execute('fixture-call', { phase: 'progress', note: 'fixture' });
    assert.equal(report.isError, true);
    assert.match(report.content[0].text, /普通对话\/普通群聊无需调用 task_report/);
    assert.match(report.content[0].text, /回复正文/);
    const expert = await tool('task_expert_review').execute('fixture-call', { conditionId: 'c1', verdict: 'passed', note: 'fixture' });
    assert.equal(expert.isError, true);
    const expertText = expert.content[0].text;
    assert.match(expertText, /当前不是受管验收回合/, '#fb 用例的老契约：前缀要保留');
    assert.match(expertText, /无需调用 task_expert_review/);
    assert.match(expertText, /回复正文/);
    // 传成员名字或带 @ 名字也能解析出真实成员名（普通群聊模型经常误把名字当 memberBotId 传）
    const byName = await tool('assign_member_task').execute('fixture-call', {
      memberBotId: member.name, requirement: 'fixture', verification: [{ kind: 'expert', description: 'x' }],
    });
    assert.equal(byName.isError, true);
    assert.ok(byName.content[0].text.includes(`「@${member.name}」`), `按名字也能指路：${byName.content[0].text}`);
    const byAtName = await tool('assign_member_task').execute('fixture-call', {
      memberBotId: `@${member.name}`, requirement: 'fixture', verification: [{ kind: 'expert', description: 'x' }],
    });
    assert.equal(byAtName.isError, true);
    assert.ok(byAtName.content[0].text.includes(`「@${member.name}」`), `带 @ 名字也能指路：${byAtName.content[0].text}`);
    // 查不到的成员 id：回落「成员名字」，但仍是同一条指路文案（不能崩）
    const unknown = await tool('assign_member_task').execute('fixture-call', {
      memberBotId: 'b_missing', requirement: 'fixture', verification: [{ kind: 'expert', description: 'x' }],
    });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /「@成员名字」/);
  });
  await test('★ 成员增减不再改变执行能力（只改变提示词里的调度规矩）', async () => {
    // 老规则是“有同事就不能自己干”，于是同样一句话在单人部门和多人部门
    // 行为完全不同。现在两种房型都有手，差别只在提示词。
    const f = fixture(), bot = store.createBot({ name: 'fixture changing' }), peer = store.createBot({ name: 'fixture joining' });
    const room = store.createGroup({ name: 'fixture changing room', botIds: [bot.id], leadBotId: bot.id });
    const solo = (await run(f, room, bot)).session.options;
    assert.equal(solo.tools.includes('bash'), true);
    store.updateRoom(room.id, { botIds: [bot.id, peer.id] });
    const multi = (await run(f, room, bot)).session.options;
    assert.equal(multi.tools.includes('bash'), true, '多人部门里负责人也要能动手');
    assert.equal(f.captures.length, 2);
  });
  await test('★ 主控的服务端系统提示：只有团队快照，花名册/查记录改由工具 promptSnippet 承担', async () => {
    // 真机事故：主控声称「我看不到花名册」，要读聊天记录时去 bash 翻磁盘。
    // 现在的修法是「一处真源」：能力说明写在工具的 promptSnippet 里，
    // 系统提示不再抄一份静态规则（抄两份时改工具描述会漏改，还白占上下文）。
    const f = fixture();
    const chief = store.getBot('chief') ?? store.mainBot();
    const dept = store.createGroup({
      name: '快照验证组',
      botIds: [store.createBot({ name: '快照甲' }).id],
    });
    const dm = store.ensureDm(chief.id);
    const o = (await f.builder(dm.id, chief.id)).session.options;
    const prompt = (o.resourceLoader.options.appendSystemPrompt ?? []).join(String.fromCharCode(10));

    assert.ok(prompt.includes('快照验证组'), '要带建会话时的团队快照');
    assert.match(prompt, /最新以 list_bots \/ list_departments 为准/);
    // 静态规则必须已经删掉（否则又变成两处口径）
    assert.equal(prompt.includes('【团队花名册与聊天记录】'), false, '系统提示不许再抄一份能力说明');

    // 指引改由工具的 promptSnippet 承担
    const byName = new Map(o.customTools.map((tool) => [tool.name, tool]));
    const readDept = byName.get('read_department');
    assert.ok(readDept?.promptSnippet?.includes('groupId="here"'), 'read_department 的 snippet 要教它查本会话传 here');
    assert.match(readDept.promptSnippet, /不要用 bash 翻磁盘/);
    assert.ok(byName.get('list_bots')?.promptSnippet?.length >= 8);
    assert.ok(store.getRoom(dept.id), '（快照来源部门应当存在）');
  });

  await test('★ 工具自带 promptSnippet（否则在系统提示的 <tools> 区块里隐身）', async () => {
    const f = fixture();
    const chief = store.getBot('chief') ?? store.mainBot();
    const dm = store.ensureDm(chief.id);
    const o = (await f.builder(dm.id, chief.id)).session.options;
    const byName = new Map(o.customTools.map((tool) => [tool.name, tool]));
    for (const name of [
      'list_bots', 'list_departments', 'read_department', 'message_bot', 'dispatch_bot',
      'dispatch_to_department', 'create_bot', 'create_department', 'update_bot', 'delete_bot',
      'list_models', 'list_skills',
    ]) {
      const tool = byName.get(name);
      assert.ok(tool, `主控应当有 ${name} 工具`);
      assert.equal(typeof tool.promptSnippet, 'string', `${name} 必须有 promptSnippet`);
      assert.ok(tool.promptSnippet.length >= 8, `${name} 的 promptSnippet 不能是空壳`);
    }
  });

  await test('★ read_department：groupId="here"、按部门名、带时间戳', async () => {
    const f = fixture();
    const chief = store.getBot('chief') ?? store.mainBot();
    const room = store.createGroup({ name: '  广告投放组  ', botIds: [] });
    const now = Date.now();
    store.appendMessage({
      roomId: room.id, authorType: 'user', authorName: '用户',
      text: '今天先跑投放', status: 'done', createdAt: now,
    });
    store.appendMessage({
      roomId: room.id, authorType: 'bot', authorName: '投放助手',
      text: '收到，先出素材', status: 'done', createdAt: now + 1000,
    });

    const o = (await f.builder(room.id, chief.id)).session.options;
    const tool = o.customTools.find((t) => t.name === 'read_department');
    assert.ok(tool, '必须有 read_department');

    // ① here：当前会话
    const here = await tool.execute('c1', { groupId: 'here' });
    assert.notEqual(here.isError, true, JSON.stringify(here.content));
    const hereText = here.content[0].text;
    assert.ok(hereText.includes('今天先跑投放'), 'here 必须读到当前会话的消息');
    assert.match(hereText, /\[\d{2}-\d{2} \d{2}:\d{2}\]|\[\d{2}:\d{2}\]/, '每条消息要带时间前缀');

    // ② 按名字（首尾空格忽略）——真机见过模型传名字而不是 id
    const byName = await tool.execute('c2', { groupId: '广告投放组' });
    assert.notEqual(byName.isError, true, JSON.stringify(byName.content));
    assert.ok(byName.content[0].text.includes('先出素材'));

    // ③ 找不到时要说清怎么找，而不是空白
    const missing = await tool.execute('c3', { groupId: '不存在的部门' });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /here/);
  });

} finally {
  for (const runner of runners) for (const entry of runner.sessions.values()) entry.session?.dispose();
  clearTimeout(store.saveTimer);
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(`\n角色能力回归：${passed}/${passed + failed} 通过`);
process.exitCode = failed ? 1 : 0;

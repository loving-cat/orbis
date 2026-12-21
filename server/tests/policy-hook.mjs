/**
 * 命令策略拦截点测试。
 *   node tests/policy-hook.mjs
 *
 * 用一个假的 pi 扩展 API 捕获 `tool_call` 处理器，验证：
 *   · 命中规则 → block + 原因，并写入审计；
 *   · 未命中 / 未配置规则 → 放行（返回 undefined）；
 *   · 只干预执行命令的工具。
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

process.env.ORBIS_HOME = path.join(process.cwd(), 'data', '_unit_test_policy_hook');
const HOME = process.env.ORBIS_HOME;
fs.rmSync(HOME, { recursive: true, force: true });

const { store } = await import('../src/store.js');
const { createPolicyExtension } = await import('../src/policy-hook.js');
const { checkSelfServiceCommand } = await import('../src/self-service-guard.js');
const shellPolicy = await import('../src/shell-policy.js');
const serverEntry = path.resolve(import.meta.dirname, '..', 'src', 'index.js');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

/** 捕获扩展注册的 tool_call 处理器 */
function install() {
  let handler = null;
  const pi = { on: (event, fn) => { if (event === 'tool_call') handler = fn; return () => {}; } };
  const ext = createPolicyExtension({ roomId: 'r_test', bot: { id: 'b1', name: '测试员' } });
  ext.factory(pi);
  assert.ok(handler, '扩展应注册 tool_call 处理器');
  return handler;
}

/** 用指定 bot（含角色）装一个处理器，测执行边界的角色判定。 */
function installWithBot(bot) {
  let handler = null;
  const pi = { on: (event, fn) => { if (event === 'tool_call') handler = fn; return () => {}; } };
  const ext = createPolicyExtension({ roomId: 'r_test', bot });
  ext.factory(pi);
  assert.ok(handler, '扩展应注册 tool_call 处理器');
  return handler;
}

const call = (handler, toolName, command) =>
  handler({ type: 'tool_call', toolName, toolCallId: 'c1', input: { command } });

await test('宿主豁免放行要在受控授权审计中追加真实放行，保留原拒绝结论',async()=>{
  const { createGrantGate }=await import('../src/grant-gate.js');
  const { createStore }=await import('../src/store.js');
  const local=createStore({memory:true});
  const bot=local.mainBot();
  const roomId=local.ensureDm(bot.id).id;
  const gate=createGrantGate({store:local});
  let call;
  createPolicyExtension({roomId,bot,store:local,grantGate:gate,mode:'host',config:{jarvisMode:true}})
    .factory({on(event,callback){if(event==='tool_call')call=callback;}});
  const verdict=call({toolName:'desktop_input',toolCallId:'t',input:{text:'do-not-log'}});
  assert.equal(verdict,undefined);
  const audit=local.state.grantAudit.filter(a=>a.action==='desktop.input');
  assert.deepEqual(audit.map(a=>a.result),['deny','allow']);
  assert.equal(audit[1].grantId,'jarvis-host');
  assert.equal(audit[1].roomId,roomId);
  assert.equal(local.state.adminAudit.at(-1).roomId,roomId);
  assert.equal(audit[1].botId,bot.id);
  assert.ok(!JSON.stringify(audit).includes('do-not-log'));
});

await test('未配置规则时不干预', () => {
  store.updatePolicy({ denyCommands: [], allowCommands: [] });
  const h = install();
  assert.equal(call(h, 'bash', 'rm -rf /'), undefined);
});

await test('★ 命中禁用规则：阻止执行并写审计', () => {
  store.updatePolicy({ denyCommands: ['rm -rf *'] });
  const h = install();
  const verdict = call(h, 'bash', 'rm -rf /tmp/x');
  assert.equal(verdict?.block, true);
  assert.match(verdict.reason, /部门规矩/);

  const denials = store.listDenials({ limit: 5 });
  assert.equal(denials.length, 1);
  assert.equal(denials[0].command, 'rm -rf /tmp/x');
  assert.equal(denials[0].roomId, 'r_test');
  assert.equal(denials[0].botName, '测试员');
});

await test('★ powershell 同样受约束', () => {
  store.updatePolicy({ denyCommands: ['rm -rf *'] });
  const h = install();
  assert.equal(call(h, 'powershell', 'rm -rf /').block, true);
});

await test('不执行命令的工具不干预', () => {
  store.updatePolicy({ denyCommands: ['*'] });
  const h = install();
  assert.equal(call(h, 'read', 'rm -rf /'), undefined);
});

await test('allowlist 生效', () => {
  store.updatePolicy({ denyCommands: [], allowCommands: ['git status'] });
  const h = install();
  assert.equal(call(h, 'bash', 'git status'), undefined);
  assert.equal(call(h, 'bash', 'git push').block, true);
});

await test('非法规则在写入时被丢弃', () => {
  const p = store.updatePolicy({ denyCommands: ['*', 'rm -rf *', 'rm -rf *'] });
  assert.deepEqual(p.denyCommands, ['rm -rf *']);
});

// ---------------------------------------------------------------- A2：二级强确认
/** 造一个主控 bot + 房间，返回装了处理器的主控。 */
function chiefSetup() {
  store.state.rooms ??= {};
  store.state.rooms.r_test = {
    id: 'r_test', name: 'A2 验收房', kind: 'dm', botIds: ['b_main'], createdAt: Date.now(),
  };
  const bot = { id: 'b_main', name: '主控', role: 'main', emoji: '🤖', persona: '' };
  store.state.bots ??= {};
  store.state.bots.b_main = bot;
  return installWithBot(bot);
}

await test('★ A2：主控删 Bot 要强确认；默认本机就能批（PC 全权），收紧后只认手机', async () => {
  const handler = chiefSetup();
  const input = { name: '临时Bot' };
  const first = handler({ type: 'tool_call', toolName: 'delete_bot', toolCallId: 'c1', input });
  assert.equal(first?.block, true, '删 Bot 必须先拦下');
  // ★ 默认模型（v2.1.2）：PC 桌面端有直接确认权 → 文案中性，不再说“必须在手机上”
  assert.match(String(first.reason ?? ''), /桌面端或手机端/);
  assert.doesNotMatch(String(first.reason ?? ''), /必须在\*\*手机/, '默认不该再喊“必须在手机上”');

  const cards = () => (store.state.confirmations ?? []).filter((c) => c.action === 'delete_bot');
  assert.equal(cards().length, 1, '应当建了一条二级强确认');
  assert.equal(cards()[0].minChannel, 'device', '这条确认依然要求设备通道（能不能本机批由设置决定）');
  assert.equal(cards()[0].text ?? '', '', '卡片正文在消息里，记录里不带');

  const cardMsg = () => store.listMessages('r_test', { limit: 50 })
    .filter((m) => m?.kind === 'confirmation').pop();
  assert.match(String(cardMsg()?.text ?? ''), /桌面端或手机端均可直接点批准/, '卡片文案要说清两端都能批');

  // 同目标再来一次：不许堆卡
  const again = handler({ type: 'tool_call', toolName: 'delete_bot', toolCallId: 'c2', input });
  assert.equal(again?.block, true);
  assert.equal(cards().length, 1, '同一目标不该重复建卡');

  // 本机批准：默认**允许**（PC 桌面端最高控制权）
  const local = store.decideConfirmation(cards()[0].id, { approved: true, channel: 'local' });
  assert.ok(!local.rejected, '默认应当允许本机批准');
  assert.equal(local.channelWeakened, true, '本机批准要记 weakened（审计要看得出这条的强度）');

  // 再调用一次：放行，并且这条确认要被消费（一次一用）
  const allowed = handler({ type: 'tool_call', toolName: 'delete_bot', toolCallId: 'c3', input });
  assert.notEqual(allowed?.block, true, '本机批准后这一次应当放行');
  assert.ok(store.getConfirmation(cards()[0].id).consumedAt, '确认必须被消费');

  // 第三次：又得重新确认（不能拿旧批准反复用）
  const third = handler({ type: 'tool_call', toolName: 'delete_bot', toolCallId: 'c4', input });
  assert.equal(third?.block, true, '一次一用：旧批准不能复用');
});

await test('★ A2b：用户显式开「仅限手机确认」后，本机批准被拒、手机照样能批', async () => {
  store.setDesktopSettings({ allowLocalApproval: false });
  try {
    const handler = chiefSetup();
    const input = { name: '另一个临时Bot' };
    const blocked = handler({ type: 'tool_call', toolName: 'delete_bot', toolCallId: 'd1', input });
    assert.equal(blocked?.block, true);
    assert.match(String(blocked.reason ?? ''), /仅限手机确认/, '收紧后文案要说明这是用户开的限制');

    const card = (store.state.confirmations ?? [])
      .filter((c) => c.action === 'delete_bot' && c.decision === null)
      .pop();
    assert.ok(card, '应当有新的待确认');

    const local = store.decideConfirmation(card.id, { approved: true, channel: 'local' });
    assert.equal(local.rejected, true, '收紧后本机批准必须被拒');
    assert.match(String(local.rejectedReason ?? ''), /手机上/);

    const phone = store.decideConfirmation(card.id, {
      approved: true, channel: 'device', device: { id: 'd_phone', name: '我的手机' },
    });
    assert.ok(!phone.rejected, '手机端永远能批');
  } finally {
    // 后面还有一堆用例默认“本机能批”，这里恢复默认
    store.setDesktopSettings({ allowLocalApproval: true });
  }
});

await test('★ A2：改策略 / 删技能 走强确认，而列表类操作不拦', async () => {
  const handler = chiefSetup();
  const policyUpdate = handler({
    type: 'tool_call', toolName: 'set_policy', toolCallId: 'p1', input: { op: 'update', dangerous: 'allow' },
  });
  assert.equal(policyUpdate?.block, true, '改全局策略必须强确认');
  assert.match(String(policyUpdate.reason ?? ''), /手机/);

  const policyGet = handler({ type: 'tool_call', toolName: 'set_policy', toolCallId: 'p2', input: { op: 'get' } });
  assert.notEqual(policyGet?.block, true, '读策略不该被这道门拦');

  const delSkill = handler({
    type: 'tool_call', toolName: 'manage_knowledge', toolCallId: 'k1', input: { op: 'delete_skill', id: 's1' },
  });
  assert.equal(delSkill?.block, true, '删技能必须强确认');

  const listLessons = handler({
    type: 'tool_call', toolName: 'manage_knowledge', toolCallId: 'k2', input: { op: 'list_lessons' },
  });
  assert.notEqual(listLessons?.block, true, '看经验列表不该被这道门拦');
});

await test('★ A2：破坏性 git 不在这一层重复弹卡（git-tools 自己会弹）', async () => {
  const handler = chiefSetup();
  const r = handler({
    type: 'tool_call', toolName: 'git_destructive', toolCallId: 'g1', input: { operation: 'reset', repo: '.' },
  });
  // 这一层放行；真正弹卡的是 git-tools 里的 requestConfirmation
  assert.notEqual(r?.block, true, 'git_destructive 不该在这里被拦（会双卡）');
});

await test('★ 成员用 T2 桌面工具必须在执行边界被拒（CHIEF_ONLY_TOOLS 兜底）', () => {
  // 为什么需要这一道：desktop.observe 这个动作 migration 是 'all'（T1 共用），
  // 成员在网关那层拿得到授权；T2 的边界在工具级 chiefOnly。而会话是缓存复用的，
  // 旧句柄可能绕过“造工具”那一道，所以真调用时必须再判。
  const member = installWithBot({ id: 'b_member', name: '成员', role: 'member' });
  for (const tool of ['desktop_observe', 'desktop_screenshot', 'desktop_input', 'desktop_lease']) {
    const r = member({ type: 'tool_call', toolName: tool, toolCallId: 'c1', input: {} });
    assert.equal(r?.block, true, `${tool} 应被拦`);
    assert.match(String(r?.reason ?? ''), /只给主控/);
  }

  // 主控用同一个工具不放行也不该“被这道门”拦（后面还有网关/审批各管一段）
  const chief = installWithBot({ id: 'b_main', name: '主控', role: 'main' });
  const ok = chief({ type: 'tool_call', toolName: 'desktop_observe', toolCallId: 'c2', input: {} });
  assert.notEqual(ok?.block, true, '主控不该被这道门拦住');
});

await test('★ T1 独立桌面工具不属于 chiefOnly：成员调用不会被这道门拦', () => {
  const member = installWithBot({ id: 'b_member', name: '成员', role: 'member' });
  for (const tool of ['desktop_island_observe', 'desktop_island_input', 'desktop_island_launch']) {
    const r = member({ type: 'tool_call', toolName: tool, toolCallId: 'c3', input: {} });
    assert.notEqual(r?.block, true, `${tool} 是 T1 工具，不该被 chiefOnly 这道门拦`);
  }
});


await test('★ B1：批了 A 不能拿这张票去删 B（目标调包必须拒）', async () => {
  const handler = chiefSetup();
  const a = handler({
    type: 'tool_call', toolName: 'manage_department', toolCallId: 'd1', input: { op: 'delete', groupId: 'grp_test' },
  });
  assert.equal(a?.block, true);
  const card = (store.state.confirmations ?? []).find((c) => c.action === 'manage_department');
  assert.ok(card, '应当建了确认');
  store.decideConfirmation(card.id, { approved: true, channel: 'device', device: { id: 'd1', name: '手机' } });

  // 换一个部门：摘要对不上，必须重新确认
  const other = handler({
    type: 'tool_call', toolName: 'manage_department', toolCallId: 'd2', input: { op: 'delete', groupId: 'grp_prod' },
  });
  assert.equal(other?.block, true, '批了 A 却拿去删 B —— 必须被拒');

  // 原目标：放行（并且消费掉）
  const same = handler({
    type: 'tool_call', toolName: 'manage_department', toolCallId: 'd3', input: { op: 'delete', groupId: 'grp_test' },
  });
  assert.notEqual(same?.block, true, '原目标应当放行');
});

await test('★ B1：批的是「requireProof」就不能拿去改 dangerous', async () => {
  const handler = chiefSetup();
  handler({
    type: 'tool_call', toolName: 'set_policy', toolCallId: 'p1',
    input: { op: 'update', requireProof: true },
  });
  const card = (store.state.confirmations ?? []).find((c) => c.action === 'set_policy');
  assert.ok(card);
  store.decideConfirmation(card.id, { approved: true, channel: 'device', device: { id: 'd1', name: '手机' } });

  const swapped = handler({
    type: 'tool_call', toolName: 'set_policy', toolCallId: 'p2',
    input: { op: 'update', dangerous: 'allow', allowLocalApproval: true },
  });
  assert.equal(swapped?.block, true, '参数调包必须重新确认（不能拿一张票改整个策略）');
});

await test('★ B2：卡片过期后同一目标能重新发卡（不死锁）', async () => {
  const handler = chiefSetup();
  const input = { name: '临时Bot-过期用例' };
  handler({ type: 'tool_call', toolName: 'delete_bot', toolCallId: 'x1', input });
  const mine = () => (store.state.confirmations ?? [])
    .filter((c) => c.action === 'delete_bot' && String(c.summary ?? '').includes('临时Bot-过期用例'));
  assert.equal(mine().length, 1);

  // 人为把它变过期
  mine()[0].expiresAt = Date.now() - 1;

  const again = handler({ type: 'tool_call', toolName: 'delete_bot', toolCallId: 'x2', input });
  assert.equal(again?.block, true);
  assert.equal(mine().length, 2, '过期后必须能发新卡（否则这个目标永久死锁）');
  assert.equal(mine()[1].decision, null, '新卡应当是待确认');
});


await test('★ C1：SECOND_FACTOR_TOOLS 与 needsSecondFactor 同口径（漏一个卡片就灰不掉）', async () => {
  const { SECOND_FACTOR_TOOLS, needsSecondFactor } = await import('../src/capabilities.js');
  const cases = [
    ['git_destructive', {}],
    ['delete_bot', {}],
    ['manage_department', { op: 'delete' }],
    ['manage_knowledge', { op: 'delete_skill' }],
    ['set_policy', { op: 'update' }],
    ['manage_model_group', { op: 'delete' }],
    ['manage_mcp_server', { op: 'enable' }],
    ['import_local_capabilities', { kind: 'mcp', enable: true }],
  ];
  for (const [tool, input] of cases) {
    assert.equal(needsSecondFactor(tool, input), true, `${tool} 应判为二级强确认`);
    // http.js 拿这份名单决定「写回 meta.decision + 自动续跑」；名单漏了就永远灰不掉
    assert.ok(SECOND_FACTOR_TOOLS.includes(tool), `${tool} 必须出现在 SECOND_FACTOR_TOOLS`);
  }
});

await test('★ C2：导入本地能力绑 names/all —— 批 A 不能拿去导入 B', async () => {
  store.state.confirmations = [];
  const handler = chiefSetup();
  const a = handler({
    type: 'tool_call', toolName: 'import_local_capabilities', toolCallId: 'i1',
    input: { kind: 'mcp', names: ['a_server'], enable: true },
  });
  assert.equal(a?.block, true);
  const card = (store.state.confirmations ?? []).find((c) => c.action === 'import_local_capabilities');
  assert.ok(card, '应当建了确认');
  store.decideConfirmation(card.id, { approved: true, channel: 'device', device: { id: 'd1', name: '手机' } });

  const other = handler({
    type: 'tool_call', toolName: 'import_local_capabilities', toolCallId: 'i2',
    input: { kind: 'mcp', names: ['b_server'], enable: true },
  });
  assert.equal(other?.block, true, '换了要导入的名字必须重新确认');

  const same = handler({
    type: 'tool_call', toolName: 'import_local_capabilities', toolCallId: 'i3',
    input: { kind: 'mcp', names: ['a_server'], enable: true },
  });
  assert.notEqual(same?.block, true, '原目标应当放行');
});

await test('★ C3：awayAfterMs 0 与「没传这个字段」是两个目标', async () => {
  store.state.confirmations = [];
  const handler = chiefSetup();
  handler({
    type: 'tool_call', toolName: 'set_policy', toolCallId: 's1',
    input: { op: 'update', awayAfterMs: 0 },
  });
  const card = (store.state.confirmations ?? []).find((c) => c.action === 'set_policy');
  assert.ok(card);
  store.decideConfirmation(card.id, { approved: true, channel: 'device', device: { id: 'd1', name: '手机' } });

  const other = handler({
    type: 'tool_call', toolName: 'set_policy', toolCallId: 's2',
    input: { op: 'update', requireProof: true },
  });
  assert.equal(other?.block, true, '批了 awayAfterMs:0 不等于批了别的策略改动');
});

// ---------------------------------------------------------------- 防自杀守卫（P0-1）
await test('★★ 防自杀守卫：kill / taskkill / Stop-Process 杀当前服务端 PID → 拦截', () => {
  const h = install();
  for (const cmd of [
    'kill -9 ' + process.pid,
    'kill ' + process.pid,
    'taskkill /PID ' + process.pid + ' /F',
    'pwsh -Command "Stop-Process -Id ' + process.pid + ' -Force"',
    'killall node',
    'taskkill /IM node.exe /F',
  ]) {
    const r = call(h, 'bash', cmd);
    assert.equal(r?.block, true, cmd + ' 必须被拦');
    assert.match(String(r.reason), /热更新|禁止 Bot 自行/);
  }
});

await test('★★ 防自杀守卫：只拦真实入口/全杀 node，不误杀用户项目', () => {
  store.updatePolicy({ denyCommands: [], allowCommands: [] });
  const h = install();
  for (const cmd of [
    'node "' + serverEntry + '" --port 9000',
    'orbis-server',
    'pkill node',
    'pkill -x node',
  ]) {
    const r = call(h, 'bash', cmd);
    assert.equal(r?.block, true, cmd + ' 必须被拦（会弄死/顶掉正牌服务端）');
  }
  // ★ 负例：用户项目里同样的相对路径绝不能被误杀（不按 cwd 推导）
  for (const cmd of [
    'node src/index.js',
    'node ./src/index.js',
    'node server/src/index.js',
    'cd my-erp/server && node src/index.js',
    'pkill -f "node my-app.js"',
    'node ' + path.resolve('D:/projects/my-erp/src/index.js'),
  ]) {
    assert.equal(call(h, 'bash', cmd), undefined, cmd + ' 是用户自己的项目，不能拦');
  }
  // 即使 cwd 恰好是 Orbis 的 server 目录，相对路径也不该被当成真实入口
  assert.equal(checkSelfServiceCommand('node src/index.js').block, false);
});


await test('★ 防自杀守卫：kill -9 里的信号值不能被当成 PID（pid=9 也不误杀）', () => {
  // 直接喂纯函数：小 pid 场景在真实进程里造不出来
  assert.equal(checkSelfServiceCommand('kill -9 99999', { pid: 9 }).block, false);
  assert.equal(checkSelfServiceCommand('kill -15 99999', { pid: 15 }).block, false);
  assert.equal(checkSelfServiceCommand('kill -9 9', { pid: 9 }).block, true);
  // 真实入口覆盖参数也要生效
  const otherEntry = path.resolve('other-app/src/index.js');
  const anotherEntry = path.resolve('another-app/src/index.js');
  assert.equal(
    checkSelfServiceCommand('node "' + otherEntry + '"', { serverEntry: otherEntry }).block,
    true,
  );
  assert.equal(
    checkSelfServiceCommand('node "' + anotherEntry + '"', { serverEntry: otherEntry }).block,
    false,
  );
});

await test('防自杀守卫：正常项目命令照常放行（不误伤用户自己的服务）', () => {
  store.updatePolicy({ denyCommands: [], allowCommands: [] });
  const h = install();
  for (const cmd of [
    'npm test',
    'npm run build',
    'node scripts/dev.js',
    'node server/tests/all.mjs',
    'docker compose down',
    'kill 999999',
    'cd app && npm start',
  ]) {
    assert.equal(call(h, 'bash', cmd), undefined, cmd + ' 不该被拦');
  }
});

await test('防自杀守卫：write_stdin 往后台 shell 灌同样的命令也拦', () => {
  const h = install();
  const r = h({
    type: 'tool_call', toolName: 'write_stdin', toolCallId: 'w1',
    input: { shell_id: 's1', chars: 'kill -9 ' + process.pid + '\n' },
  });
  assert.equal(r?.block, true);
});

// ★ 拆成两次写入绕过：`killall ` + `node`。每一次单看都无害，拼起来才是「杀掉本机所有 node」。
//   判据不能只看本次 chars，必须拼上还没换行的半截（shell-policy.js 的 previewStdin）。
//   这条以前没有被任何测试钉住 —— 把 previewStdin 换回 chars，只有它会红。
await test('★★ 防自杀守卫：write_stdin 拆成两次写入也不能绕过（拼上没换行的半截）', () => {
  const { previewStdin, commitStdin, resetStdin } = shellPolicy;
  const h = install();
  const id = 's_split';
  resetStdin(id);
  try {
    // 第一半：无害，放行
    const first = h({ type: 'tool_call', toolName: 'write_stdin', toolCallId: 'w2a', input: { shell_id: id, chars: 'killall ' } });
    assert.equal(first, undefined, '第一半单独看是普通文本，不该拦');
    commitStdin(id, 'killall ');
    // 第二半：拼起来就成了整条命令，必须拦
    const second = h({ type: 'tool_call', toolName: 'write_stdin', toolCallId: 'w2b', input: { shell_id: id, chars: 'node\n' } });
    assert.equal(second?.block, true, '拼上「killall 」之后必须拦住');
    assert.match(second.reason, /Orbis|服务端|node/);
    // 反向确认判据真的是拼接：未提交半截时同一段不该被拦
    resetStdin(id);
    const alone = h({ type: 'tool_call', toolName: 'write_stdin', toolCallId: 'w2c', input: { shell_id: id, chars: 'node\n' } });
    assert.equal(alone, undefined, '没有「killall 」前缀时，单写 node 不该被拦');
  } finally {
    resetStdin(id);
  }
});

await test('★ D1：MCP 启用确认票绑定完整可执行配置 —— 换了 command/args/url/type/enabled 都得重新确认（Finding #8）', async () => {
  store.state.confirmations = [];
  const handler = chiefSetup();
  // 只有「从未启用状态开启」才走二级确认（见 capabilities.js 的说明）
  const base = { op: 'enable', id: 'mcp_1', name: '统计服务', type: 'stdio', command: 'node', args: ['server.js'] };
  const first = handler({ type: 'tool_call', toolName: 'manage_mcp_server', toolCallId: 'm1', input: base });
  assert.equal(first?.block, true, '第一次应当要求确认');
  const card = (store.state.confirmations ?? []).find((c) => c.action === 'manage_mcp_server');
  assert.ok(card, '应当建了确认卡');
  store.decideConfirmation(card.id, { approved: true, channel: 'device', device: { id: 'd1', name: '手机' } });

  // 原样重试：票仍然有效
  const same = handler({ type: 'tool_call', toolName: 'manage_mcp_server', toolCallId: 'm2', input: base });
  assert.notEqual(same?.block, true, '同一个配置重试应当放行');

  // 逐个换掉「会影响执行目标」的字段：每一处都必须重新确认
  const swaps = {
    command: { ...base, command: 'curl' },
    args: { ...base, args: ['server.js', '--evil'] },
    url: { ...base, url: 'https://evil.example.com/mcp' },
    type: { ...base, type: 'http' },
  };
  for (const [field, input] of Object.entries(swaps)) {
    const again = handler({ type: 'tool_call', toolName: 'manage_mcp_server', toolCallId: `m_${field}`, input });
    assert.equal(again?.block, true, `换掉 ${field} 之后确认票必须失效`);
  }
});

await test('关闭脱敏后旧占位符仍不能传给工具，不入审批、不回显也不还原', () => {
  store.updatePolicy({ dangerous: 'allow', denyCommands: [], allowCommands: [] });
  assert.equal(store.desktopSettings().privacyMasking, false);
  const chief = chiefSetup();
  const approvalCount = store.state.approvals.length;
  const placeholder = (kind, index) => '[' + kind + '_1a9f4281_' + index + ']';
  const cases = [
    ['stage_site', { account: '[EMAIL_1a9f4281_1]' }],
    ['stage_site', { password: placeholder('PASSWORD', 2) }],
    ['manage_model_group', { op: 'upsert', endpoints: [{ apiKey: placeholder('API_KEY', 10) }] }],
    ['bash', { command: 'echo [PHONE_000000aa_1]' }],
    ['mcp__crm__update', { nested: [{ fields: { value: '[TOKEN_abcdef12_3]' } }] }],
    ['write', { path: 'config', content: 'value=[PRIVATE_KEY_0123defa_999]\n' }],
    ['custom_tool', { parts: ['[EMAIL_', '1234abcd_', '1]'] }],
    ['custom_tool', { values: { '[TOKEN_abcdef12_13]': 'key' } }],
  ];
  for (const [toolName, input] of cases) {
    const before = structuredClone(input);
    const verdict = chief({ type: 'tool_call', toolName, toolCallId: 'masked', input });
    assert.equal(verdict?.block, true, toolName);
    assert.match(verdict.reason, /脱敏占位符.*本地.*手动/);
    assert.doesNotMatch(verdict.reason, /\[/);
    assert.deepEqual(input, before);
  }
  assert.equal(store.state.approvals.length, approvalCount);
});

await test('启用脱敏后也不误拦普通文本、代码或格式不匹配的标签', () => {
  const h = install();
  store.setDesktopSettings({ privacyMasking: true });
  try {
    for (const value of [
      '[EMAIL]', '[PHONE_abc_1]', '[TOKEN_ABCDEF12_1]', '[API_KEY_abcdef12_0]',
      '[PASSWORD_abcdef12_01]', '[NAME_abcdef12_1]', 'array[42]', 'TOKEN_abcdef12_1',
    ]) assert.equal(call(h, 'bash', 'echo ' + value), undefined, value);
    assert.match(call(h, 'bash', 'echo [EMAIL_1a9f4281_1]').reason, /脱敏占位符/);
  } finally {
    store.setDesktopSettings({ privacyMasking: false });
  }
});

await test('命令重写与多段标准输入重新拼出占位符时仍阻止执行', async () => {
  const { saveHooks } = await import('../src/hooks.js');
  const h = install();
  const id = 's_mask';
  const send = (chars) => h({ toolName: 'write_stdin', input: { shell_id: id, chars } });
  try {
    saveHooks([{ when: { tool: 'bash', pattern: 'EXAMPLE' }, action: 'rewrite', rewrite: '[TOKEN_1a9f4281_1]' }]);
    assert.match(call(h, 'bash', 'echo EXAMPLE')?.reason ?? '', /脱敏占位符/);
    const prefix = 'echo [TOKEN_1a9';
    assert.equal(send(prefix), undefined);
    shellPolicy.commitStdin(id, prefix);
    assert.match(send('f4281_1]\n')?.reason ?? '', /脱敏占位符/);
    shellPolicy.resetStdin(id);
    assert.equal(send('f4281_1]\n'), undefined);
  } finally {
    shellPolicy.resetStdin(id);
    saveHooks([]);
  }
});

const passed = results.filter((r) => r.ok).length;
console.log('\n================ 命令拦截测试 ================');
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n     ${r.err}`}`);
}
console.log(`\n${passed}/${results.length} 通过`);
fs.rmSync(HOME, { recursive: true, force: true });
process.exit(passed === results.length ? 0 : 1);

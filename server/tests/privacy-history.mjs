/** 保护用户消息与请求分流边界。只使用虚构值、临时回执和进程内模型替身。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-private-history-'));
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  PI_CODING_AGENT_DIR: path.join(root, 'agent'), ORBIS_HOME: path.join(root, 'data'),
  ORBIS_WORKSPACE: path.join(root, 'workspace'), ORBIS_PROBE: '0', ORBIS_WATCH_CHANGES: '0',
});
globalThis.fetch = () => { throw new Error('禁止联网'); };
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const { sendUserMessage } = await import('../src/runner/duplex-lane.js');
const { createRequestReceipts } = await import('../src/tasks/task-request-receipts.js');
const { createRequestLifecycle, openRequest } = await import('../src/coordination/task-request-gate.js');
const { admissionFingerprint } = await import('../src/coordination/task-admission.js');

const value = ['word', '6.+', 'x9!'].join('');
const user = 'sender@example.invalid';
const url = 'https://example.invalid/login';
const cmd = '请帮我登录 ' + url + '，账号是 ' + user + '，密码是 ' + value;
const ref = 'login_' + 'a'.repeat(32);
const safe = '请使用 browser_login 登录 ' + url + '，loginRef 为 ' + ref;
const sample = '标记 ' + value + '，密码：' + value + '，请仔细核对';
const masked = /\[PASSWORD_[a-f0-9]{8}_\d+\]/;
const noLeak = (object) => assert.equal(JSON.stringify(object).includes(value), false);

function fixture({ kind = 'dm', busy = false, on = true, merging = false } = {}) {
  const writes = [];
  const routes = [];
  const route = (name, input) => { routes.push(name); writes.push(input); };
  const room = { id: 'r1', kind, botIds: ['b1'] };
  const entry = { busy: true, liveMsgId: 'current', turnAmends: [], session: {
    async steer(input) { route('steer', input); return 'steered'; },
  } };
  const runner = {
    fullDuplexEnabled: false, taskIntakeEnabled: false, roundQueue: new Map(), aborting: new Set(), directDeliveryEpochs: new Map(),
    sessions: new Map(busy ? [['r1:b1', entry]] : []), targetBotFor: () => 'b1', isBusy: () => busy,
    mergeQueue: { hasPending: () => merging, push: (_, input) => route('merge', input), async flushAll() {} },
    bus: { emit: (_, event) => writes.push(event) },
    store: {
      getRoom: () => room, getBot: () => ({ id: 'b1', name: '小甲' }),
      desktopSettings: () => ({ privacyMasking: on, privacyPersonal: true }),
      getMessage: () => null, appendMessage(message) { route('store', message); return message; },
      answerPendingAsk: (_, input) => route('ask', input),
    },
    async buildInput(promptText) { route('prepare', promptText); return { promptText }; },
    async run(_, bot, input) { route('run', input); return { ok: true }; },
    async dispatchGroupRound(_, input) { route('group', input); },
    assertRequestEnvelope() {},
    enqueueRequest: (_, data) => writes.push(data),
    withRequestEnvelope(request, _roomId, _botId, fn) { writes.push(request); return fn(); },
    drainRequestQueue() {},
  };
  return { runner, room, writes, entry, routes };
}

await test('私聊投递、补充、连发合并与群聊均在写入与路由前遮盖口令和重复值', async () => {
  for (const options of [{}, { busy: true }, { merging: true }, { kind: 'group' }]) {
    const { runner, writes, entry, routes } = fixture(options);
    const result = await sendUserMessage(runner, 'r1', sample);
    const matches = result.userMessage.text.match(/\[PASSWORD_[a-f0-9]{8}_\d+\]/g);
    assert.equal(matches?.length, 2);
    assert.equal(matches[0], matches[1]);
    // 未答卡已不再被无关指令填上，逐个检查真正的投递目标，不能用重复写入凑次数。
    await new Promise((resolve) => setImmediate(resolve));
    const expected = options.busy ? ['prepare', 'steer', 'store']
      : options.merging ? ['store', 'merge'] : options.kind === 'group' ? ['store', 'group'] : ['store', 'prepare', 'run'];
    assert.deepEqual(routes, expected);
    assert.ok(writes.includes(result.userMessage));
    assert.equal(writes.filter((item) => item === result.userMessage.text).length, expected.length - 1);
    noLeak([writes, entry.turnAmends, result]);
  }
});

await test('裸口令含反斜杠、尖括号时完整识别，签发与降级路径都不泄漏后缀', async () => {
  for (const raw of ['abc\\def123','abc<def123','abc>def123','abc<def123>']) {
    const input = '登录 ' + url + '，账号=' + user + '，密码=' + raw;
    const { called, result } = await parse(input);
    assert.ok(!result.text.includes('def123'));
    assert.equal(called.length, 1);
    assert.equal(called[0].password, raw);
    const group = (await parse(input, { kind:'group' })).result.text;
    assert.match(group, masked);
    assert.ok(!group.includes('def123'));
    const partial = (await parse(input + '，继续聊天')).result.text;
    assert.match(partial, masked);
    assert.ok(!partial.includes('def123'));
  }
});

await test('首轮与忙时队列剔除 scope.text 明文，保留不可变作用域、请求身份和原始去重指纹', async () => {
  for (const busy of [true, false]) {
    const { runner, writes } = fixture({ busy });
    runner.taskIntakeEnabled = true;
    const scope = Object.freeze({ requesterId: 'me', requestId: 'req_42', text: sample, fingerprint: 'original' });
    const out = await sendUserMessage(runner, 'r1', sample, { request: { scope } });
    const item = writes.find((v) => v?.scope || v?.request?.scope);
    const next = item.scope ?? item.request.scope;
    assert.ok(Object.isFrozen(next));
    assert.deepEqual(next, { ...scope, text: out.userMessage.text });
    assert.equal(scope.text, sample);
    noLeak(writes);
  }
});

await test('关闭保护仍保留原文；开启后联系方式沿用原有策略，已脱敏、新旧登录提示不重复替换', async () => {
  for (const [on, input] of [[false, cmd], [true, user], [true, safe], [true, '密码=[PASSWORD_1234abcd_1]']]) {
    const { runner } = fixture({ on });
    const out = await sendUserMessage(runner, 'r1', input);
    assert.equal(out.userMessage.text, input);
  }
});

await test('群聊补充只写入脱敏文本，回执仍能区分原消息重发和换密码重发', async () => {
  const { runner, writes } = fixture({ kind: 'group', busy: true });
  const receipts = createRequestReceipts({ dir: path.join(root, 'group') });
  runner.requestLifecycle = createRequestLifecycle({ receipts });
  const opts = { receipts, requesterId: 'dev', requestId: 'req_17', roomId: 'r1', text: sample };
  const { scope } = openRequest(opts);
  const send = (input) => sendUserMessage(runner, 'r1', input, { groupScope: scope, duplexMode: 'amend' });
  await assert.rejects(send(sample + '!'));
  const out = await send(sample);
  assert.equal(out.amendStatus, 'delivered');
  assert.match(out.userMessage.text, masked);
  noLeak([writes, out]);
  const again = openRequest(opts);
  assert.equal(again.status, 'done');
  assert.equal(again.receipt.fingerprint, admissionFingerprint(opts));
  assert.equal(openRequest({ ...opts, text: sample + 'X' }).status, 'conflict');
  noLeak(again.receipt);
});

await test('待投递群聊补充重启后仍核对投递正文，拒绝伪造指纹、附件及改写', async () => {
  const { privateUserInput } = await import('../src/privacy-history.js');
  const { runner, room } = fixture({ kind: 'group' });
  const directory = path.join(root, 'managed');
  const receipts = createRequestReceipts({ dir: directory });
  const lifecycle = createRequestLifecycle({ receipts });
  const opts = { receipts, requesterId: 'dev', requestId: 'req_55', roomId: 'r1', text: sample };
  const { scope } = openRequest(opts);
  const { text, groupScope } = privateUserInput({ runner, room, roomId: room.id, botId: 'b1', text: sample, files: [], groupScope: scope });
  assert.match(text, masked);
  noLeak(groupScope);
  const binding = { text, roomId: 'r1', attachments: [], method: 'steer', mode: 'auto', messageId: 'm1',
    botId: 'b1', laneKey: 'r1:b1', taskRunId: 't1', attemptId: 'a1', revision: 1 };
  for (const forged of [{ text: text + '!' }, { attachments: ['f2'] }, { maskedFingerprint: scope.fingerprint }]) {
    assert.equal(lifecycle.beginAmend(groupScope, { ...binding, ...forged }).ok, false);
  }
  assert.equal(lifecycle.beginAmend({ ...groupScope }, binding).ok, false);
  assert.ok(lifecycle.beginAmend(groupScope, binding).ok);
  const reread = () => createRequestLifecycle({ receipts: createRequestReceipts({ dir: directory }) }).pendingAmends(binding);
  assert.equal(reread()[0].amend.text, text);
  const file = path.join(directory, fs.readdirSync(directory).find((f) => f.endsWith('.json')));
  const raw = fs.readFileSync(file, 'utf8');
  noLeak(raw);
  const record = JSON.parse(raw);
  record.receipt.amend.text += '!';
  fs.writeFileSync(file, JSON.stringify(record));
  assert.throws(reread);
});

function parse(input, opts = {}) {
  return import('../src/privacy-history.js').then(({ privateUserInput }) => {
    const { runner, room } = fixture(opts);
    const called = [];
    const result = privateUserInput({
      runner, room, roomId: room.id, botId: 'b1', text: input, files: opts.files ?? [], flushMerge: opts.flushMerge ?? true,
      issue(info) { called.push(info); if (opts.throw) throw new Error(info.password); return { prompt: safe, loginRef: ref }; },
    });
    return { result, called };
  });
}

await test('中英文单一明确登录指令只向本轮私聊签发，账号与原密码都不进入正文和队列', async () => {
  for (const input of [
    cmd, '请用账号 ' + user + ' 和密码 ' + value + ' 登录 ' + url,
    '用密码 ' + value + ' 帮我登录 ' + url + '，账号是 ' + user + '。',
    'Please sign in to ' + url + ' with username: ' + user + ' and password: "' + value + '"',
    '登录 ' + url + '\n用户名=' + user + '\n密码="' + value + '"',
  ]) {
    const { called, result } = await parse(input);
    assert.equal(called.length, 1);
    assert.deepEqual({ ...called[0], store: null }, { roomId: 'r1', botId: 'b1', store: null, account: user, url, password: value });
    assert.equal(result.text, safe);
    noLeak(result);
    assert.ok(!result.text.includes(user));
  }
});

await test('禁用、群聊、在途、合并、附件、含糊指令与多目标不签发；签发失败不能泄露真值', async () => {
  for (const opts of [{ kind: 'group' }, { busy: true }, { merging: true }, { files: ['f1'] }, { flushMerge: false }, { throw: true }]) {
    const { called, result } = await parse(cmd, opts);
    assert.equal(called.length, opts.throw ? 1 : 0);
    noLeak(result);
    assert.match(result.text, masked);
    assert.ok(!result.text.includes(user));
  }
  assert.equal((await parse(cmd, { on: false })).called.length, 0);
  for (const input of [
    '请勿' + cmd, '例子 ' + cmd, cmd + ' 转给同事', cmd + '，另一个 https://fake.invalid/',
    cmd.replace('https:', 'http:'), cmd.replace(url, url + '?x=y'), cmd.replace(url, url + '#part'),
    cmd.replace('example.invalid/login', 'name@example.invalid/login'), cmd.replace('账号是', '地址是'),
    cmd.replace('登录', '登出'), cmd + '，密码是 twice', cmd + '，账号是 second',
  ]) {
    const { called, result } = await parse(input);
    assert.equal(called.length, 0);
    noLeak(result);
  }
});

await test('同一条消息内 API 密钥、令牌和私钥只保留代号，不把代号绑定到其他消息', async () => {
  const bearer = ['synth', 'across', 'keys'].join('-');
  const marker = (side) => ['-'.repeat(5), side, ' PRIVATE KEY', '-'.repeat(5)].join('');
  const pem = [marker('BEGIN'), 'synthetic', marker('END')].join('\n');
  const input = 'Bearer ' + bearer + '，api_key="' + value + '"，' + pem;
  const a = (await parse(input)).result.text;
  const b = (await parse(input)).result.text;
  noLeak([a,b]);
  for (const text of [a,b]) {
    assert.doesNotMatch(text, /synth-across/);
    for (const kind of ['API_KEY','TOKEN','PRIVATE_KEY']) assert.ok(text.includes('[' + kind + '_'));
  }
  assert.notEqual(a, b);
});

await test('真实 Store 签发只把专用提示留给私聊、SDK 和首次接单，新的用户消息会撤销代号', async () => {
  const { createStore } = await import('../src/store.js');
  const { createBus } = await import('../src/bus.js');
  const { bindPrivateLogin, loginTarget } = await import('../src/private-login.js');
  const store = createStore({ bus: createBus(), memory: true });
  try {
    store.setDesktopSettings({ privacyMasking: true });
    const botId = store.createBot({ name: '测试' }).id;
    const roomId = store.ensureDm(botId).id;
    const { runner, writes } = fixture();
    runner.store = store;
    runner.targetBotFor = () => botId;
    const scope = Object.freeze({ text: cmd, fingerprint: 'not-stored', requesterId: 'me', requestId: 'req_live' });
    const { userMessage } = await sendUserMessage(runner, roomId, cmd, { request: { scope } });
    const content = userMessage.text;
    const loginRef = content.match(/login_[a-f0-9]{32}/)?.[0];
    assert.ok(loginRef);
    const sessionManager = { getSessionId: () => 'current' };
    bindPrivateLogin({ store, roomId, botId, sessionManager, sessionId: 'current', content });
    const target = () => loginTarget({ store, roomId, botId, input: { url, loginRef } });
    assert.ok(target());
    assert.ok(writes.some(item => item?.scope?.text === content));
    assert.ok(writes.includes(content));
    const snapshot = JSON.stringify([store.state, store.listMessages(roomId), writes]);
    noLeak(snapshot);
    assert.ok(!snapshot.includes(user));
    await sendUserMessage(runner, roomId, '继续');
    assert.equal(target(), null);
  } finally { store.dispose(); }
});

await test('原始信封中的附件在异步路由期间被改写时仍拒绝提交', async () => {
  const { privateUserInput } = await import('../src/privacy-history.js');
  const { runner, room } = fixture({ kind: 'group' });
  const receipts = createRequestReceipts({ dir: path.join(root, 'mutable') });
  const lifecycle = createRequestLifecycle({ receipts });
  const attachment = { id: 'original' };
  const opts = { receipts, requesterId: 'dev', requestId: 'req_62', roomId: 'r1', text: sample, attachments: [attachment] };
  const { scope } = openRequest(opts);
  const { text, groupScope } = privateUserInput({ runner, room, roomId: room.id, botId: 'b1', text: sample, files: [attachment], groupScope: scope });
  attachment.id = 'changed';
  const binding = { text, roomId: 'r1', attachments: [attachment.id], method: 'steer', mode: 'auto', messageId: 'm1',
    botId: 'b1', laneKey: 'r1:b1', taskRunId: 't1', attemptId: 'a1', revision: 1 };
  assert.equal(lifecycle.beginAmend(groupScope, binding).ok, false);
});

await test('登录地址中混有口令时不签发，也不在降级文本中留下原值', async () => {
  const hidden = ['demo', '7north'].join('-');
  const input = cmd.replace(url, url + '/' + hidden).replace(value, hidden);
  const { called, result } = await parse(input);
  assert.equal(called.length, 0);
  assert.ok(!result.text.includes(hidden));
});

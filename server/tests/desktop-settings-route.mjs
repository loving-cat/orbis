/**
 * 桌面设置接口（`/api/desktop-settings`）。
 *   node tests/desktop-settings-route.mjs
 *
 * ## 守什么
 *
 * 这个开关叫「信任合成输入」：打开之后，bot 会在"有人一直在动鼠标"的信号下
 * **继续操作**。它是一次**放宽**，所以：
 *
 *   1. 改它必须过管理门（nonce + 审计）—— 冒充者能改它，等于能悄悄让 bot
 *      无视用户的接管；
 *   2. GET 不该要 nonce（看一眼设置不该点一次确认）；
 *   3. 默认必须是**关**：读一次就得看到 false，不能因为写了脏数据变成 true；
 *   4. 诊断信息要跟着 GET 出去 —— 用户遇到"它不动鼠标"时唯一的解释来源。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-deskset-'));
Object.assign(process.env, {
  ORBIS_HOME: fixture,
  ORBIS_WORKSPACE: path.join(fixture, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_TASK_INTAKE: '0',
});
for (const d of [process.env.ORBIS_HOME, process.env.ORBIS_WORKSPACE, process.env.PI_CODING_AGENT_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}
globalThis.fetch = () => {
  throw new Error('测试期间不允许联网');
};

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { createStore, store } = await import(src('store.js'));
const { createGrantGate } = await import(src('grant-gate.js'));
const { createHttpServer } = await import(src('http.js'));
const { Pairing } = await import(src('pairing.js'));

const runner = {
  modelLabel: () => 'test', initNote: '', contextUsage: () => ({}),
  sessions: new Map(), isBusy: () => false, stats: null, health: null, model: 'test',
  escalate: async () => {}, abortManagedTask: () => {},
  grantGate: createGrantGate({
    store,
    currentPolicyRevision: () => store.policyVersion(),
    currentGeneration: () => 'gen-test',
  }),
};
const server = createHttpServer({ runner, pairing: new Pairing() });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
const { token: TOKEN } = store.addDevice('测试机');

function req(method, pathname, { body = null, nonce = null, relay = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const headers = { authorization: 'Bearer ' + TOKEN, 'x-orbis-client': 'test' };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(payload);
    }
    if (nonce) headers['x-orbis-nonce'] = nonce;
    if (relay) headers['x-pi-relay'] = '1';
    const r = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method, headers }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let j = {};
        try { j = JSON.parse(t); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json: j });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

await test('★ 默认是关的（放宽的事不能默认开）', async () => {
  const r = await req('GET', '/api/desktop-settings');
  assert.equal(r.status, 200);
  assert.equal(r.json.settings.trustPhantomInput, false);
});

await test('GET 不要 nonce，并且把输入环境诊断一起给出去', async () => {
  const r = await req('GET', '/api/desktop-settings');
  assert.equal(r.status, 200);
  assert.ok('environment' in r.json, '用户遇到"它不动鼠标"时唯一的解释来源就是这段');
});

await test('★ 诊断真的能拿到（`desktopInputSession` 漏导时会被 catch 吞成 null）', async () => {
  const r = await req('GET', '/api/desktop-settings');
  assert.equal(r.status, 200);
  // 以前这里永远是 null：路由里 `desktopInputSession()` 没 import，
  // ReferenceError 被「探针没装配就当 null」的 try/catch 吃掉 ——
  // 用户看到的诊断永远是空的，而且没有任何报错。
  assert.ok(r.json.environment, 'environment 不该是 null');
  assert.equal(typeof r.json.environment, 'object');
  assert.equal(typeof r.json.environment.trustPhantomInput, 'boolean', '诊断里要带当前信任开关');
  assert.ok('syntheticSource' in r.json.environment, '诊断里要带「有没有合成输入源」');
});

await test('★ 不带 nonce 改不了（这是一次放宽）', async () => {
  const r = await req('PATCH', '/api/desktop-settings', { body: { trustPhantomInput: true } });
  assert.ok(r.status >= 400, `应该被拦，实际 ${r.status}`);
  assert.equal(store.desktopSettings().trustPhantomInput, false);
});

await test('带 nonce 才能开，并且写进审计', async () => {
  const n = await req('POST', '/api/local-nonce', { body: { purpose: 'policy' } });
  const before = store.listAdminActions({ limit: 100 }).length;
  const r = await req('PATCH', '/api/desktop-settings', {
    body: { trustPhantomInput: true },
    nonce: n.json.nonce,
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.settings.trustPhantomInput, true);
  assert.equal(store.desktopSettings().trustPhantomInput, true);
  assert.ok(store.listAdminActions({ limit: 100 }).length > before, '放宽类的改动必须留痕');
});

await test('脏数据当关处理（不能因为写了字符串就变成开）', async () => {
  store.setDesktopSettings({ trustPhantomInput: 'yes' });
  assert.equal(store.desktopSettings().trustPhantomInput, false);
  store.setDesktopSettings({ trustPhantomInput: true });
});

await test('可以关回去', async () => {
  const n = await req('POST', '/api/local-nonce', { body: { purpose: 'policy' } });
  const r = await req('PATCH', '/api/desktop-settings', {
    body: { trustPhantomInput: false },
    nonce: n.json.nonce,
  });
  assert.equal(r.status, 200);
  assert.equal(store.desktopSettings().trustPhantomInput, false);
});

await test('★ allowLocalApproval 默认 true：PC 桌面端拥有直接确认权', async () => {
  const r = await req('GET', '/api/desktop-settings');
  assert.equal(r.json.settings.allowLocalApproval, true, '默认必须是“桌面端能批”');
});

await test('★ 老 state.json 兼容：没带 allowLocalExplicit 的旧 false 读成 true', async () => {
  // 旧版把 false 当默认值写进盘，那不是用户的选择，不能当成“显式关闭”
  const saved = store.state.desktop;
  try {
    store.state.desktop = { allowLocalApproval: false };
    assert.equal(store.desktopSettings().allowLocalApproval, true, '旧默认值不算显式关闭');

    store.state.desktop = { allowLocalApproval: false, allowLocalExplicit: true };
    assert.equal(store.desktopSettings().allowLocalApproval, false, '显式关闭才会真的关');
  } finally {
    store.state.desktop = saved;
  }
});

await test('★ 显式关闭会落盘（allowLocalExplicit），之后读多少遍都还是关', async () => {
  const saved = store.state.desktop;
  try {
    store.setDesktopSettings({ allowLocalApproval: false });
    assert.equal(store.desktopSettings().allowLocalApproval, false, '用户关掉之后必须真的关');
    assert.equal(store.state.desktop.allowLocalExplicit, true, '要记住“这是显式选择”');
    // 其它字段的改动不能把显式标记洗掉
    store.setDesktopSettings({ awayAfterMs: 30 });
    assert.equal(store.desktopSettings().allowLocalApproval, false, '只改别的字段不该悄悄把它打开');
    // 对外返回的 settings 不带内部元数据
    assert.equal('allowLocalExplicit' in store.desktopSettings(), false, '元数据不进设置接口');
  } finally {
    store.state.desktop = saved;
  }
});

async function patchSettings(body) {
  const n = await req('POST', '/api/local-nonce', { body: { purpose: 'policy' } });
  return req('PATCH', '/api/desktop-settings', { body, nonce: n.json.nonce });
}

await test('隐私开关兼容旧配置，鉴权后写入、广播，重启后读回', async () => {
  const path = '/api/desktop-settings';
  const initial = (await req('GET', path)).json.settings;
  assert.equal(initial.privacyMasking, false);
  assert.equal(initial.privacyPersonal, true);
  const events = [];
  const collect = (ev) => { if (ev.t === 'desktop.settings') events.push(ev.settings); };
  store.bus.on('event', collect);
  try {
    const body = { privacyMasking: true, privacyPersonal: false };
    assert.equal((await req('PATCH', path, { body })).status, 403);
    assert.deepEqual(store.desktopSettings(), initial);
    const r = await patchSettings(body);
    assert.equal(r.status, 200);
    const expected = { ...initial, ...body };
    assert.deepEqual(r.json.settings, expected);
    assert.deepEqual(events, [expected]);
    const [audit] = store.listAdminActions({ limit: 1 });
    assert.equal(audit.path, path);
    assert.equal(audit.level, 'defense');
    assert.match(audit.label, /隐私/);
    assert.equal(store.flushNow().ok, true);
    const restored = createStore({ dataDir: fixture });
    try {
      assert.deepEqual(restored.desktopSettings(), expected);
    } finally {
      restored.dispose();
    }
    const next = await patchSettings({ privacyMasking: false });
    assert.deepEqual(next.json.settings, { ...expected, privacyMasking: false });
  } finally {
    store.bus.off('event', collect);
  }
});

await test('拒绝字符串、数字和 null，混合补丁不写入部分字段', async () => {
  const initial = store.desktopSettings();
  for (const bad of ['false', 0, null]) {
    for (const key of ['privacyMasking', 'privacyPersonal']) {
      const r = await patchSettings({ [key]: bad, awayAfterMs: 123 });
      assert.equal(r.status, 400);
      assert.equal(r.json.code, 'INVALID_DESKTOP_SETTINGS');
      assert.deepEqual(store.desktopSettings(), initial);
    }
  }
});

await test('主控 set_policy 不能借其他桌面设置修改隐私开关', async () => {
  const { buildJarvisTools } = await import(src('jarvis-tools.js'));
  const botId = store.mainBot().id;
  const tools = buildJarvisTools({ runner, store, botId, roomId: store.ensureDm(botId).id });
  const policy = tools.find((t) => t.name === 'set_policy');
  const body = { privacyMasking: true, privacyPersonal: true };
  assert.equal((await patchSettings(body)).status, 200);
  for (const key of Object.keys(body)) assert.equal(key in policy.parameters.properties, false);
  await policy.execute('test', {
    op: 'update', awayAfterMs: 345, privacyMasking: false, privacyPersonal: false,
  });
  const settings = store.desktopSettings();
  assert.equal(settings.awayAfterMs, 345);
  assert.equal(settings.privacyMasking, true);
  assert.equal(settings.privacyPersonal, true);
});

await test('登录通道能力按连接返回，WS 和存储不共享；中转不能领取登录预检凭据', async () => {
  const get = async relay => (await req('GET','/api/desktop-settings',{relay})).json;
  assert.equal((await get(true)).privateLoginTransportAllowed,false);
  assert.equal((await get(false)).privateLoginTransportAllowed,true);
  assert.ok(!('privateLoginTransportAllowed' in store.desktopSettings()));
  const privateLogin={botId:store.mainBot().id,url:'https://accounts.example.org'};
  const check=await req('POST','/api/local-nonce',{relay:true,body:{purpose:'policy',privateLogin}});
  assert.equal(check.status,403);
  assert.equal(check.json.code,'LOGIN_TRANSPORT');
  assert.ok(!check.json.nonce);
});

await test('MCP 成员登录按实际执行模式、授权目标和发送权限预检，未授权时不能发往 Bot', async () => {
  const member=store.createBot({name:'mcp-test'});
  const saved=store.mcpServersFor;
  const config=runner.config;
  let sent=0;
  const prev=runner.send;
  try {
    runner.config={...store.config,tools:['bash']};
    store.mcpServersFor=()=>[{name:'attached'}];
    runner.send=async()=>{sent++;};
    const privateLogin={botId:member.id,url:'https://accounts.example.org'};
    const preflight=()=>req('POST','/api/local-nonce',{body:{purpose:'policy',privateLogin}});
    const grant=(mode,actions)=>runner.grantGate.add({
      source:'user',subject:{botId:member.id},mode,actions,risk:'high',
      resources:[{kind:'host',ref:'accounts.example.org'}],
    });
    assert.ok(grant('project',['net.fetch','net.send']).ok);
    const denied=await preflight();
    assert.equal(denied.status,403);
    assert.equal(denied.json.code,'LOGIN_NETWORK');
    const nonce=(await req('POST','/api/local-nonce',{body:{purpose:'policy'}})).json.nonce;
    const res=await req('POST','/api/private-login',{nonce,body:{...privateLogin,account:'sample',password:['fixture','only'].join('-')}});
    assert.equal(res.status,403);
    assert.equal(res.json.code,'LOGIN_NETWORK');
    assert.equal(sent,0);
    assert.ok(grant('isolated',['net.fetch']).ok);
    assert.equal((await preflight()).status,403);
    assert.ok(grant('isolated',['net.send']).ok);
    assert.equal((await preflight()).json.privateLoginAllowed,true);
    privateLogin.url='https://else.example.org';
    assert.equal((await preflight()).status,403);
  } finally {
    runner.config=config;
    runner.send=prev;
    store.mcpServersFor=saved;
  }
});

await test('专用登录需明确开启、合法目标、空闲私聊与单次授权，凭据不回显', async () => {
  const path = '/api/private-login';
  const model = store.mainBot();
  assert.ok(runner.grantGate.add({source:'user',subject:{botId:model.id},mode:'host',
    risk:'high',actions:['net.fetch','net.send'],resources:[]}).ok);
  const account = 'reader@example.invalid';
  const value = ['fake',Date.now().toString(36)].join('-');
  const form = { botId:model.id, url:'https://accounts.example.org/login', account, password:value };
  const post = async (body) => {
    const n = await req('POST','/api/local-nonce',{body:{purpose:'policy'}});
    const res = await req('POST',path,{body,nonce:n.json.nonce});
    assert.ok(!JSON.stringify(res).includes(value));
    return res;
  };
  assert.equal((await req('GET','/api/desktop-settings')).json.settings.privateLoginAvailable,true);
  assert.equal((await req('POST',path,{body:form})).status,403);
  await patchSettings({privacyMasking:false});
  assert.equal((await post(form)).status,403);
  await patchSettings({privacyMasking:true});
  for (const extra of [{script:'extra'},{url:'http://example.org/'},{account:''},{url:form.url+'?q=1'}]){
    assert.equal((await post({...form,...extra})).status,400);
  }
  runner.isBusy=()=>true;
  assert.equal((await post(form)).status,409);
  runner.isBusy=()=>false;
  const calls=[];
  runner.send = async (roomId,text,options) => {
    calls.push({roomId,text,options});
    return {userMessage:store.appendMessage({roomId,authorType:'user',text})};
  };
  const {status,json}=await post(form);
  assert.equal(status,200);
  assert.equal(json.ok,true);
  assert.equal(json.roomId,store.ensureDm(model.id).id);
  assert.ok(store.getMessage(json.roomId,json.messageId));
  assert.equal(calls.length,1);
  assert.match(calls[0].text,/browser_login .*login_[0-9a-f]{32}/);
  for(const item of [value,account]) assert.ok(!JSON.stringify([json,calls,store.state]).includes(item));
  runner.send=async()=>{throw Error(value);};
  assert.equal((await post(form)).status,409);
});

server.close();
clearTimeout(store.saveTimer);

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`${results.length - failed.length}/${results.length} 通过`);
fs.rmSync(fixture, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);

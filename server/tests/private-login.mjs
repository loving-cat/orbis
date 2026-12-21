/** 凭据只使用合成样本，模拟回传和执行，不向外发送。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStore } from '../src/store.js';
import { createBus } from '../src/bus.js';
import { createGrantGate } from '../src/grant-gate.js';
import { ACTION, MODE, RISK, SOURCE } from '../src/grants.js';
import { buildConfirmation } from '../src/confirm.js';
import {
  issuePrivateLogin, bindPrivateLogin, loginTarget, redeemPrivateLogin, cancelPrivateLogin,
} from '../src/private-login.js';

const site = 'https://login.example.org/accounts/sign-in';
const account = 'reader@example.invalid';
const secret = ['demo', Date.now().toString(36), '"!'].join('-');
const login = { url: site, account, password: secret };
function setup() {
  const store = createStore({bus:createBus(),memory:true});
  store.setDesktopSettings({privacyMasking:true});
  const bot = store.createBot({ name:'reader' });
  const botId = bot.id, roomId = store.ensureDm(bot.id).id;
  const scope = { store,botId,roomId };
  const manager = { getSessionId: () => 'session-one' };
  const gate = createGrantGate({ store, currentPolicyRevision:()=>store.policyVersion(), currentGeneration:()=>'test' });
  const net = gate.add({ source:SOURCE.user, subject:{botId}, mode:MODE.project, risk:RISK.high,
    actions:[ACTION.netFetch,ACTION.netSend], resources:[{kind:'host',ref:new URL(site).hostname}] });
  assert.ok(net.ok);
  const request = issuePrivateLogin({...scope,...login});
  assert.match(request.loginRef,/^login_[a-f0-9]{32}$/);
  const input = {url:site,loginRef:request.loginRef};
  const user = store.appendMessage({roomId,authorType:'user',text:request.prompt});
  const bind = () => bindPrivateLogin({ ...scope, sessionManager:manager, sessionId:'session-one', content:request.prompt });
  const target = () => loginTarget({...scope,input});
  const approve = (extra={}) => {
    const c = store.requestConfirmation(buildConfirmation({id:'card', action:'browser_login',
      target:target(),requestedBy:botId,roomId,minChannel:'device',policyRevision:store.policyVersion(),...extra}));
    return store.decideConfirmation(c.id,{approved:true,channel:'device'});
  };
  const calls = [];
  const run = (extra={}) => redeemPrivateLogin({...scope, input, sessionManager:manager, mode:MODE.project, gate,
    lookup:async()=>[{address:'192.0.2.3',family:4}],
    submit:async(args)=>{ assert.equal(await args.authorize(),true); calls.push(args); return 'submitted'; },...extra});
  return { ...scope,bot,net,gate,input,request,user,manager,calls,run,bind,target,approve };
}
test('只把随机代号交给模型，只有匹配的本轮授权可以取用一次',async()=>{
  const x=setup();
  assert.equal(x.target(),null);
  x.bind();
  assert.ok(x.target());
  assert.equal(await x.run(),'blocked');
  x.approve();
  assert.deepEqual((await Promise.all([x.run(),x.run()])).sort(),['blocked','submitted']);
  assert.equal(x.calls.length,1);
  assert.equal(x.calls[0].account,account);
  assert.equal(x.calls[0].password,secret);
  assert.equal(x.calls[0].url,site);
  assert.equal(await x.run(),'blocked');
  const dump=JSON.stringify([x.store.state,x.store.listMessages(x.roomId),x.input,x.request]);
  for(const raw of [account,secret]) assert.ok(!dump.includes(raw));
  const used=x.store.state.grants.filter(g=>g.actions.includes(ACTION.secretUse));
  assert.equal(used.length,1);
  assert.equal(used[0].usedUses,1);
  assert.equal(used[0].canDelegate,false);
});
test('拒绝不同 Bot、房间、store、会话实例、地址和额外字段',async()=>{
  const x=setup();
  x.bind(); x.approve();
  const other=setup();
  for(const patch of [
    {store:other.store},{botId:other.botId},{roomId:other.roomId},{sessionManager:other.manager},
    {input:{...x.input,url:site+'/other'}},{input:{...x.input,script:'untrusted'}},
    {input:{...x.input,loginRef:other.input.loginRef}},{input:null},{gate:null},
  ]) assert.equal(await x.run(patch),'blocked');
  assert.equal(x.calls.length,0);
  assert.equal(await x.run(),'submitted');
});
test('旧消息、会话切换、禁用、重启、撤销、拒绝与取消不能沿用授权',async()=>{
  for(const update of [
    x=>x.store.appendMessage({roomId:x.roomId,authorType:'user',text:x.request.prompt}),
    x=>x.manager.getSessionId=()=>'changed',
    x=>{x.store.setDesktopSettings({privacyMasking:false});x.store.setDesktopSettings({privacyMasking:true});},
    x=>x.gate.revoke(x.net.grant.id,'test'),
    x=>x.store.updatePolicy({dangerous:'deny'}),
    x=>cancelPrivateLogin(x.store,x.roomId),
    x=>x.store.updateBot(x.botId,{enabled:false}),
  ]){
    const x=setup(); x.bind(); x.approve(); update(x);
    assert.equal(await x.run(),'blocked');
    assert.equal(x.calls.length,0);
  }
});
test('无用户请求、摘要和别的 SDK 会话不会激活凭据',()=>{
  const x=setup();
  for (const [sessionId,content] of [['other',x.request.prompt],['session-one','not the prompt']]){
    bindPrivateLogin({...x,sessionManager:x.manager,sessionId,content});
    assert.equal(x.target(),null);
  }
});
test('输入白名单和网络检查，明文不得从异常或异常结果返回',async()=>{
  const x=setup();
  for(const url of ['https://127.0.0.1','http://example.org','https://foo:bar@example.org',
    site+'?next=abc', site+'#foo', site+'/'+encodeURIComponent(account), site+'/'+encodeURIComponent(secret),
    site+'/'+encodeURIComponent(encodeURIComponent(secret)), 'https://localhost','https://x.' + 'local','https://foo.example.org/../bad']){
    assert.throws(()=>issuePrivateLogin({...x,...login,url}));
  }
  for (const patch of [{account:''},{password:3},{password:'a\nb'},{account:'x'.repeat(321)}]){
    assert.throws(()=>issuePrivateLogin({...x,...login,...patch}));
  }
  x.bind();x.approve();
  assert.equal(await x.run({lookup:async()=>[{address:'127.0.0.1',family:4}]}),'blocked');
  assert.equal(x.calls.length,0);
  for(const submit of [async()=>{throw Error(secret);}, async()=>({status:'submitted',data:secret})]){
    const y=setup();y.bind();y.approve();
    assert.equal(await y.run({submit}),'failed');
    assert.equal(await y.run(),'blocked');
  }
});
test('限定五分钟，凭据发放前再次检查撤权和中止',async()=>{
  const x=setup(); x.bind(); x.approve();
  const saved=Date.now;
  try { Date.now=()=>saved()+300001;assert.equal(x.target(),null); } finally { Date.now=saved; }
  for(const mode of ['revoke','abort','disable','cancel']){
    const y=setup(); y.bind();y.approve();
    const c=new AbortController();
    let released;
    const result=await y.run({signal:c.signal,submit:async({authorize})=>{
      if(mode==='revoke')y.gate.revoke(y.net.grant.id,'test');
      if(mode==='abort')c.abort();
      if(mode==='disable')y.store.setDesktopSettings({privacyMasking:false});
      if(mode==='cancel')cancelPrivateLogin(y.store,y.roomId);
      released=await authorize();
      return 'blocked';
    }});
    assert.equal(released,false);
    assert.equal(result,'blocked');
  }
});

// 用实际的审批恢复入口，工作轮以 release 事件完成。不要靠等固定毫秒数碰运气。
const { PiRunner } = await import('../src/pi-runner.js');
function resumption() {
  const x = setup();
  x.bind();
  const card = x.approve();
  const { roomId, botId, store, manager } = x;
  const approval = { id: card.id, roomId, botId, tool: 'browser_login', summary: '不应采信调用方文字' };
  const entry = { session: { sessionManager: manager }, busy: true, turnController: new AbortController() };
  const runs = [];
  const runner = {
    store, bus: store.bus, sessions: new Map([[roomId + ':' + botId, entry]]), aborting: new Set(),
    isBusy: () => entry.busy,
    async run(r, b, prompt) {
      runs.push({ r, b, prompt });
      return entry.busy ? { ok: false, code: 'SESSION_BUSY' } : { ok: true };
    },
  };
  const resume = (patch = {}) => PiRunner.prototype.resumeAfterApproval.call(runner, { ...approval, ...patch });
  const release = (patch = {}) => runner.bus.emit('event', { t:'typing', roomId, botId, lane:'work', active:false, ...patch });
  return { ...x, card, runner, entry, runs, resume, release };
}

test('快速批准等当前工作轮结束再恢复一次，其他 Bot、旁路或完成前的事件无效', async () => {
  const x = resumption();
  const before = x.runner.bus.listenerCount('event');
  const first = x.resume();
  const repeated = x.resume();
  x.release();
  assert.equal(x.runs.length, 0);
  x.entry.busy = false;
  x.release({botId:'another'});
  x.release({roomId:'another'});
  x.release({lane:'talk'});
  x.release({active:true});
  await Promise.resolve();
  assert.equal(x.runs.length, 0);
  x.release();
  assert.equal((await first).ok, true);
  await repeated;
  await x.resume();
  assert.equal(x.runs.length, 1);
  assert.ok(!x.runs[0].prompt.includes('不应采信调用方文字'));
  assert.equal(x.runner.bus.listenerCount('event'), before);
});

test('等待中止、凭据取消、更新消息或登录已用时，监听结束且绝不重新唤起', async () => {
  for (const stop of [
    x => x.entry.turnController.abort(),
    x => cancelPrivateLogin(x.store,x.roomId),
    x => x.store.appendMessage({roomId:x.roomId, authorType:'user', text:'另一个请求'}),
    x => x.run(),
  ]) {
    const x = resumption();
    const before = x.runner.bus.listenerCount('event');
    const pending = x.resume();
    await stop(x);
    assert.equal((await pending).ok, false);
    x.entry.busy = false;
    x.release();
    assert.equal(x.runs.length, 0);
    assert.ok(x.runner.bus.listenerCount('event') <= before);
  }
});

test('恢复前重新核对登录会话和审批，不复活已经取消的私聊或已切换的会话', async () => {
  for (const change of [
    x => x.runner.aborting.add(x.roomId),
    x => x.entry.session.sessionManager = { getSessionId: () => 'session-one' },
    x => x.manager.getSessionId = () => 'next',
    x => x.runner.currentTaskContext = () => ({ taskId: 'other' }),
    x => x.runner.isSummaryTurn = () => true,
    x => x.store.consumeConfirmation(x.card.id),
    x => x.store.setDesktopSettings({privacyMasking:false}),
    x => x.store.updatePolicy({dangerous:'deny'}),
  ]) {
    const x = resumption();
    const pending = x.resume();
    change(x);
    x.entry.busy = false;
    x.release();
    assert.equal((await pending).ok, false);
    assert.equal(x.runs.length, 0);
  }
  const x = resumption();
  x.entry.busy = false;
  x.runner.aborting.add(x.roomId);
  await x.resume();
  assert.ok(x.runner.aborting.has(x.roomId));
  x.runner.aborting.clear();
  await x.resume({id:'unknown'});
  await x.resume({botId:'other'});
  assert.equal(x.runs.length, 0);
  assert.equal((await x.resume()).ok, true);
  assert.equal(x.runs.length, 1);
});

/** 登录工具接线测试。模型参数、授权和结果都走生产逻辑，禁止调用真实网站。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBus } from '../src/bus.js';
import { createStore } from '../src/store.js';
import { createPolicyExtension } from '../src/policy-hook.js';
import { createGrantGate } from '../src/grant-gate.js';
import { ACTION, MODE, RISK, SOURCE } from '../src/grants.js';
import { issuePrivateLogin } from '../src/private-login.js';
import { withRequestPrivacy } from '../src/privacy-runtime.js';
import { containsPrivacyPlaceholder } from '../src/chat-redact.js';
import { needsSecondFactor, SECOND_FACTOR_TOOLS, targetsForTool } from '../src/capabilities.js';
import { buildPrivateLoginTool } from '../src/private-login-tool.js';

const url = 'https://accounts.example.org/sign-in';
const account = 'test@example.invalid', pass = 'sample-' + Date.now();
function fixture({main=false,network=true,summary=false}={}) {
  const bus=createBus();
  const store=createStore({memory:true,bus});
  const bot=main ? store.listBots().find(b=>b.role==='main') : store.createBot({name:'Member'});
  const botId=bot.id,roomId=store.ensureDm(botId).id;
  const gate=createGrantGate({store,currentPolicyRevision:()=>store.policyVersion(),currentGeneration:()=>'one'});
  const mode=main?MODE.host:MODE.project;
  store.updatePolicy({dangerous:'allow'});
  store.setDesktopSettings({privacyMasking:true});
  if(network) assert.ok(gate.add({subject:{botId},source:SOURCE.user,mode,
    actions:[ACTION.netFetch,ACTION.netSend],resources:[{kind:'host',ref:'accounts.example.org'}],risk:RISK.high}).ok);
  const {prompt,loginRef}=issuePrivateLogin({store,botId,roomId,url,account,password:pass});
  store.appendMessage({roomId,authorType:'user',text:prompt});
  const sessionManager={getSessionId:()=>'current'};
  let sent;
  const runtime=withRequestPrivacy({streamSimple(_m,ctx){sent=ctx;return {};}},store,{directRoom:roomId,botId,sessionManager});
  runtime.streamSimple({}, {messages:[{role:'user',content:[{type:'text',text:prompt}]}]}, {sessionId:'current'});
  assert.ok(JSON.stringify(sent).includes(loginRef));
  const runner={grantGate:gate};
  const scope={runner,store,botId,roomId,sessionManager,mode};
  const tool=buildPrivateLoginTool(scope);
  let handler;
  createPolicyExtension({store,bus,bot,roomId,grantGate:gate,mode,config:{jarvisMode:true},isSummaryTurn:()=>summary})
    .factory({on(name,cb){if(name==='tool_call')handler=cb;}});
  const input={url,loginRef};
  const call=(params=input,name=tool.name)=>handler({toolName:name,input:params});
  return {call,store,bot,tool,input,runner,scope,roomId,sent};
}
test('工具只收原始代号和网址，原值不进模型、工具说明、强确认及审计',async()=>{
  for(const main of [true,false]){
    const {call,store,tool,input,roomId,sent}=fixture({main});
    assert.equal(tool.name,'browser_login');
    assert.match(tool.description,/loginRef/);
    assert.equal(tool.parameters.additionalProperties,false);
    assert.deepEqual(Object.keys(tool.parameters.properties).sort(),['loginRef','url']);
    assert.ok(SECOND_FACTOR_TOOLS.includes(tool.name)&&needsSecondFactor(tool.name,input));
    assert.deepEqual(targetsForTool(tool.name,input),[{kind:'host',ref:'accounts.example.org'}]);
    assert.equal(call().block,true);
    assert.equal(call().block,true);
    const cards=store.pendingConfirmations({roomId});
    assert.equal(cards.length,1);
    const card=cards[0];
    assert.equal(card.minChannel,'device');
    assert.match(card.summary,/https:\/\/accounts\.example\.org/);
    assert.ok(!card.summary.includes(input.loginRef));
    assert.ok((await tool.execute('no-approval',input)).isError);
    const dump=JSON.stringify([store.state,sent,store.listMessages(roomId),tool]);
    for(const raw of [pass,account])assert.ok(!dump.includes(raw));
    store.decideConfirmation(card.id,{approved:true,channel:'device'});
    assert.equal(call(),undefined);
    assert.equal(store.getConfirmation(card.id).consumedAt,null);
    assert.equal(call({...input,url:url+'/switch'}).block,true);
  }
});
test('他人、后台摘要、已经失效的代号不进模型，原会话只在授权有效期内保留',()=>{
  const x=fixture();
  const {loginRef}=x.input;
  const manager=x.scope.sessionManager;
  const ctx={messages:[{role:'user',content:loginRef}]};
  const echo={streamSimple(_m,c){return c;},completeSimple(_m,c){return c;}};
  const wrap=opts=>withRequestPrivacy(echo,x.store,opts);
  const direct=wrap({...x.scope,directRoom:x.roomId});
  const options={sessionId:manager.getSessionId()};
  assert.equal(direct.streamSimple({},ctx,options).messages[0].content,loginRef);
  assert.ok(!JSON.stringify(wrap({}).completeSimple({},ctx,options)).includes(loginRef));
  assert.ok(!JSON.stringify(direct.streamSimple({},ctx,{sessionId:'another'})).includes(loginRef));
  assert.ok(!JSON.stringify(wrap({...x.scope,directRoom:x.roomId,botId:'peer'}).streamSimple({},ctx,options)).includes(loginRef));
  x.store.appendMessage({roomId:x.roomId,authorType:'user',text:'结束登录'});
  assert.ok(!JSON.stringify(direct.streamSimple({},ctx,options)).includes(loginRef));
  assert.equal(ctx.messages[0].content,loginRef);
});
test('定时轮进入同一私聊前销毁授权，其他私聊不受影响',async()=>{
  const { PiRunner } = await import('../src/pi-runner.js');
  const x=fixture();
  const other=fixture();
  const runner={
    store:x.store, aborting:new Set(),
    run:async()=>x.call(),
  };
  const verdict=await PiRunner.prototype.runAutomation.call(runner,{
    id:'auto',title:'daily',roomId:x.roomId,botId:x.bot.id,prompt:'weekly',
  });
  assert.equal(verdict?.block,true);
  assert.equal(x.store.pendingConfirmations().length,0);
  assert.equal(other.call()?.block,true);
  assert.equal(other.store.pendingConfirmations().length,1);
});

test('主控总汇总启动前取消本房间的登录，不可引起确认卡',async()=>{
  const {createChiefSummaryRunner}=await import('../src/runner/chief-summary-runner.js');
  const x=fixture({main:true});
  x.store.chiefSummary=()=>({id:'batch',state:'sending',originRoomId:x.roomId,targets:[]});
  x.store.markChiefSummarySent=()=>{};
  let checked=false;
  const runner={runBotOnce:async()=>{
    checked=true;
    x.call();
    return {ok:true,messageId:'m'};
  }};
  await createChiefSummaryRunner({store:x.store,runner}).summarize('batch');
  assert.equal(checked,true);
  assert.equal(x.store.pendingConfirmations().length,0);
});

test('汇总轮拦在策略钩子，主控也不能消费登录授权',()=>{
  const x=fixture({main:true,summary:true});
  assert.equal(x.call().block,true);
  assert.equal(x.store.pendingConfirmations().length,0);
});

test('拒绝后不能再弹同一凭据；主控宿主模式不能豁免网络授权',()=>{
  const x=fixture();
  assert.ok(x.call().block);
  const card=x.store.pendingConfirmations({roomId:x.roomId})[0];
  x.store.decideConfirmation(card.id,{approved:false});
  assert.equal(x.call().block,true);
  assert.equal(x.store.state.confirmations.length,1);
  const noNet=fixture({main:true,network:false});
  assert.equal(noNet.call().block,true);
  assert.equal(noNet.store.pendingConfirmations().length,0);
});
test('禁止把凭据代号传给普通工具、脚本、同事或其它任务',async()=>{
  const x=fixture();
  const ref=x.input.loginRef;
  assert.ok(containsPrivacyPlaceholder(ref));
  for(const name of ['message_bot','ego_browser','bash','query_site','write']){
    assert.match(x.call({text:'hello '+ref},name).reason,/占位符/);
  }
  for(const params of [{...x.input,script:'extra'}, {...x.input,loginRef:ref+'!'},{}]){
    assert.equal(x.call(params).block,true);
  }
  x.runner.currentTaskContext=()=>({taskRunId:'foreign'});
  assert.ok((await x.tool.execute('bad-lane',x.input)).isError);
  assert.equal(x.store.pendingConfirmations().length,0);
});

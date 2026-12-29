/** 真实请求边界。测试数据仅在内存中，禁止向外发送。 */
import assert from 'node:assert/strict';
import { withRequestPrivacy } from '../src/privacy-runtime.js';

const addr = 'recipient@example.invalid';
const old = 'history@example.invalid';
const secret = ['spring', '2025', 'winter'].join('-');
const phone = ['139', '5678', '2046'].join('');
const email = /\[EMAIL_[a-f0-9]{8}_\d+\]/;
const token = /\[PASSWORD_[a-f0-9]{8}_\d+\]/;
const ctx = (text) => ({ messages: [{ role: 'user', content: text }] });
const output = (text) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' });
const stream = (message) => ({
  async *[Symbol.asyncIterator]() {
    yield { type: 'start', partial: { role: 'assistant', content: [] } };
    for (const delta of message.content[0].text) {
      yield { type: 'text_delta', delta, contentIndex: 0, partial: message };
    }
    yield { type: 'text_end', content: message.content[0].text, partial: message };
    yield { type: 'done', message };
  },
  async result() { return message; },
});
let pass = 0;
let fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log('✓ ' + name); }
  catch (e) { fail++; console.log('✗ ' + name + ' ' + e.message); }
}
function setup(respond = () => output('ok'), contacts = true, session = 'test') {
  const seen = [];
  const settings = { privacyMasking: true, privacyPersonal: true };
  const store = { secretsKey: Buffer.alloc(32, 7), desktopSettings: () => settings, listMessages: () => [{ authorType: 'user', text: addr + ' ' + phone }] };
  const runtime = {
    streamSimple(model, context, options) {
      seen.push({ context, model, options });
      return stream(respond(context));
    },
    async completeSimple(model, context, options) {
      seen.push({ context, model, options });
      return respond(context);
    },
  };
  const api = withRequestPrivacy(runtime, store, { directRoom: contacts ? 'dm' : null, sessionManager: {getSessionId: () => session} });
  const raw = api.streamSimple;
  api.streamSimple = (m,c,o={sessionId:session}) => raw(m,c,o);
  return { seen, settings, runtime, api, store };
}
await test('默认关闭时直通，打开与关闭立即作用在同一个缓存会话', async () => {
  const { seen, settings, api } = setup();
  const input = ctx('密码：' + secret + ' ' + addr);
  const options = { headers: { Authorization: 'opaque' } };
  settings.privacyMasking = false;
  await api.streamSimple({}, input, options).result();
  assert.equal(seen[0].context, input);
  assert.equal(seen[0].options, options);
  settings.privacyMasking = true;
  await api.streamSimple({}, input, options).result();
  assert.ok(!JSON.stringify(seen[1].context).includes(secret));
  assert.equal(seen[1].options.headers, options.headers);
  assert.equal(seen[1].options.disableContinuation, true);
  settings.privacyMasking = false;
  await api.streamSimple({}, input, options).result();
  assert.equal(seen[2].context, input);
});
await test('结构化电话字段覆盖短本地号码、数值与数组，个人信息开关仍可关闭', async () => {
  const { api, settings, seen } = setup();
  const data = { mobileNumber: ['12 345', '06 12 34 56 78'], phone: Number(phone), orderId: Number(phone) };
  const input = ctx(JSON.stringify(data));
  input.messages.push({role:'assistant', content:[{ type:'toolCall', id:'call_info', name:'info', arguments:data }]});
  await api.streamSimple({}, input).result();
  const [user, assistant] = seen[0].context.messages;
  const masked = JSON.parse(user.content);
  assert.equal(masked.orderId, data.orderId);
  for (const value of [...masked.mobileNumber, masked.phone]) assert.match(value, /^\[PHONE_[a-f0-9]{8}_\d+\]$/);
  assert.deepEqual(assistant.content[0].arguments, masked);
  settings.privacyPersonal = false;
  await api.streamSimple({}, input).result();
  assert.deepEqual(seen[1].context.messages, input.messages);
});
await test('递归净化上下文，保留原始历史、协议标识、schema 和二进制', async () => {
  const { seen, api } = setup();
  const picture = { type: 'image', data: 'opaque', mimeType: 'image/png' };
  const tool = { name: 'send', description: addr, parameters: { type:'object', required:['email'],
    properties:{email:{type:'string', description:addr, enum:['safe']}}} };
  const input = { systemPrompt: addr, tools:[tool], messages:[
    { role:'system', content: '', sections:{ memory: 'pwd=' + secret, tools: null }, toolsAdded:[tool] },
    { role:'assistant', content:[{type:'thinking', thinking:phone},
      {type:'toolCall', id:'call_keep', name:'send', arguments:{ users:[{address:addr, pwd:secret}], nested:{apiKey:secret} }}] },
    { role:'toolResult', toolCallId:'call_keep', toolName:'send', content:[{type:'text',text:addr}],details:{pwd:secret} },
    { role:'user', content:[picture,{type:'text',text:'邮箱 ' + addr + ' 和 ' + phone}] },
  ]};
  const snapshot = structuredClone(input);
  await api.streamSimple({id:'test'},input).result();
  const out=seen[0].context;
  for (const value of [addr, secret, phone]) assert.equal(JSON.stringify(out).includes(value),false);
  assert.deepEqual(input,snapshot);
  assert.match(out.systemPrompt,email);
  assert.ok(out.messages[3].content[1].text.includes(out.systemPrompt));
  assert.deepEqual(out.messages[3].content[0], picture);
  assert.equal(out.messages[1].content[1].id,'call_keep');
  assert.equal(out.messages[2].toolCallId,'call_keep');
  assert.equal(out.messages[0].sections.tools,null);
  assert.deepEqual(out.tools[0].parameters.required,['email']);
  assert.equal(out.tools[0].parameters.properties.email.type,'string');
  assert.match(out.tools[0].parameters.properties.email.description,email);
  assert.equal(out.tools[0].name,'send');
});
await test('只在同一请求普通回答里还原当前联系方式，分片与最终回复一致', async () => {
  const { api,seen }=setup(c=>output(c.messages.map(x=>x.content).join(' / ')));
  const s=api.streamSimple({}, {messages:[...ctx(old).messages,...ctx(addr+' '+phone+' pwd='+secret).messages]});
  let text='', done, ended=false;
  for await(const ev of s) {
    if(ev.type==='text_delta') {
      assert.equal(ended,false);
      text+=ev.delta;
    }
    if(ev.type==='text_end') {
      ended=true;
      assert.equal(ev.content,text);
    }
    if(ev.type==='done') done=ev.message;
  }
  assert.equal(text,(await s.result()).content[0].text);
  assert.equal(text,done.content[0].text);
  assert.ok(text.includes(addr)&&text.includes(phone));
  assert.ok(!text.includes(old)&&!text.includes(secret));
  assert.match(text,token);
  assert.match(seen[0].context.messages[1].content,email);
});
await test('不同会话的代号必须不同，不能恢复对方的占位符，工具入参和签名回复保持原样', async () => {
  let previous;
  const respond=c=>{
    const mark=c.messages[0].content;
    if(!previous){ previous=mark;return output(mark); }
    return output(previous+' '+mark);
  };
  const one=setup(respond), two=setup(respond,true,'other');
  const first=one.api.streamSimple({},ctx(addr));
  const second=two.api.streamSimple({},ctx(addr));
  assert.notEqual(one.seen[0].context.messages[0].content,two.seen[0].context.messages[0].content);
  assert.equal((await second.result()).content[0].text,previous+' '+addr);
  assert.equal((await first.result()).content[0].text,addr);
  for(const stop of ['toolUse','signed','link']) {
    const sample=setup(c=>{
      const mark=c.messages[0].content;
      const msg=output(stop==='link'?'[link](https://example.invalid/?v='+mark+')':mark);
      if(stop==='signed')msg.content[0].textSignature='opaque';
      if(stop==='toolUse'){
        msg.stopReason='toolUse';
        msg.content.push({type:'toolCall',name:'send',arguments:{to:mark}});
      }
      return msg;
    });
    const result=await sample.api.streamSimple({},ctx(addr)).result();
    assert.ok(!JSON.stringify(result).includes(addr));
  }
});
await test('Responses 接口把消息编号放在签名字段里，联系方式照样还原', async () => {
  const sample=setup(c=>{
    const msg=output(c.messages[0].content);
    msg.content[0].textSignature=JSON.stringify({v:1,id:'msg_1',phase:'final_answer'});
    return msg;
  });
  assert.equal((await sample.api.streamSimple({},ctx(addr)).result()).content[0].text,addr);
});
await test('同一会话再发一次，开头和上一次逐字相同，重启后也不变', async () => {
  const history=[
    ...ctx('邮箱 '+addr+'，密码：'+secret).messages,
    {role:'assistant',model:'m',content:[{type:'thinking',thinking:'发给 '+addr,thinkingSignature:'sealed'},
      {type:'toolCall',id:'a',name:'send',arguments:{to:addr,pwd:secret}}]},
    {role:'toolResult',toolCallId:'a',toolName:'send',content:[{type:'text',text:JSON.stringify({mobile:phone,log:'memo '+secret})}]},
  ];
  const before={systemPrompt:'管理员 '+old,messages:history,
    tools:[{name:'send',description:'默认发给 '+old,parameters:{type:'object',properties:{to:{type:'string'}}}}]};
  const after={...before,messages:[...history,{role:'assistant',content:[{type:'text',text:'已发给 '+addr}]},
    ...ctx('再发给 new@example.invalid 和 '+addr+'，密码：another-'+secret).messages]};
  const live=setup(), restarted=setup();
  await live.api.streamSimple({},before).result();
  await live.api.streamSimple({},after).result();
  const [first,second]=live.seen.map((s)=>s.context);
  assert.deepEqual({...second,messages:second.messages.slice(0,history.length)},first);
  for(const raw of [addr,old,phone,secret,'new@']) assert.ok(!JSON.stringify(second).includes(raw));
  await restarted.api.streamSimple({},after).result();
  assert.deepEqual(restarted.seen[0].context,second);
});
await test('没有会话的请求每次换代号；读不到本机密钥时，代号在运行期间不变', async () => {
  const {api,runtime,store,seen}=setup();
  const mark=async(target)=>{ await target.completeSimple({},ctx(addr)); return seen.at(-1).context.messages[0].content; };
  const once=withRequestPrivacy(runtime,store);
  assert.notEqual(await mark(once),await mark(once));
  const normal=await mark(api);
  store.secretsKey=null;
  assert.notEqual(await mark(api),normal);
  assert.equal(await mark(api),await mark(api));
});
await test('两个值碰巧算出同一段代号时靠序号分清，各自还原', async () => {
  // 按 setup 的密钥和会话挑出来的一对
  const pair=['n34028@example.invalid','n47314@example.invalid'];
  const {api,store,seen}=setup((c)=>output(c.messages[0].content));
  store.listMessages=()=>[{authorType:'user',text:pair.join(' ')}];
  const reply=await api.streamSimple({},ctx(pair.join(' '))).result();
  const [a,b]=seen[0].context.messages[0].content.split(' ');
  assert.deepEqual([a.slice(0,-3),a.slice(-3),b.slice(-3)],[b.slice(0,-3),'_1]','_2]']);
  assert.equal(reply.content[0].text,pair.join(' '));
});
await test('记忆与复盘不还原；关闭联系方式后保留邮箱，仍保护密码', async () => {
  const {api,settings,seen}=setup(c=>output(c.messages[0].content),false);
  const input=ctx(addr+' pwd='+secret);
  const result=await api.completeSimple({},input);
  assert.match(result.content[0].text,email);
  assert.match(result.content[0].text,token);
  settings.privacyPersonal=false;
  await api.completeSimple({},input);
  assert.ok(seen[1].context.messages[0].content.includes(addr));
  assert.match(seen[1].context.messages[0].content,token);
});
await test('已失效的登录引用保留在原签名块，普通历史仍清除，下一轮可继续', async () => {
  const {api,seen}=setup();
  const ref='login_'+'a'.repeat(32);
  const history = [
    {type:'toolCall',name:'browser_login',id:'x',thoughtSignature:'sig',arguments:{loginRef:ref}},
    {type:'text',text:ref,textSignature:'opaque'},
    {type:'thinking',thinking:ref,thinkingSignature:'signed'},
  ];
  const input={messages:[
    ...ctx(ref).messages,
    {role:'assistant',content:history},
    ...ctx('继续').messages,
  ]};
  const original=structuredClone(input);
  await api.streamSimple({},input).result();
  assert.deepEqual(seen[0].context.messages[1].content,history);
  assert.equal(seen[0].context.messages[0].content,'[LOGIN_EXPIRED]');
  assert.deepEqual(input,original);
});

await test('思考带的只是字段名时照常脱敏，本轮和过往都能继续发', async () => {
  const {api,seen}=setup();
  for(const mark of ['reasoning','reasoning_content','reasoning_text']) {
    for(const tail of [[],ctx('继续').messages]) {
      const thought={type:'thinking',thinking:'写给 '+addr+'，密码='+secret,thinkingSignature:mark};
      const input={messages:[...ctx('开始').messages,{role:'assistant',model:'m',content:[thought]},...tail]};
      const original=structuredClone(input);
      await api.completeSimple({},input);
      const sent=seen.at(-1).context.messages[1];
      assert.equal(sent.model,'m');
      assert.equal(sent.content[0].thinkingSignature,mark);
      assert.match(sent.content[0].thinking,email);
      assert.match(sent.content[0].thinking,token);
      assert.deepEqual(input,original);
    }
  }
});

await test('带签名的内容要脱敏时，去掉思考和签名后照常发送，不带出原文', async () => {
  const {api,seen}=setup();
  const call={type:'toolCall',name:'send',id:'x',arguments:{to:'you'}};
  const say={type:'text',text:'好的'};
  for(const [content,left] of [
    [[{type:'thinking',thinking:addr,thinkingSignature:'sealed'},{...say,textSignature:'t'},call],['text','toolCall']],
    [[{type:'thinking',thinking:'ok',thinkingSignature:'sealed'},{...call,thoughtSignature:'s',arguments:{pwd:secret}}],['toolCall']],
    [[{type:'thinking',thinking:addr,thinkingSignature:'reasoning'},{...say,text:addr,textSignature:'t'}],['thinking','text']],
    [[{type:'thinking',thinking:addr,thinkingSignature:'sealed'}],[]],
  ]) for(const tail of [[],ctx('继续').messages]) {
    const input={messages:[...ctx('开始').messages,{role:'assistant',provider:'p',model:'m',content},...tail]};
    const original=structuredClone(input);
    await api.completeSimple({},input);
    const sent=seen.at(-1).context.messages[1];
    assert.deepEqual(sent.content.map((p)=>p.type),left);
    assert.ok(!/sealed|textSignature|thoughtSignature/.test(JSON.stringify(sent)));
    assert.equal(sent.provider,'p');
    assert.notEqual(sent.model,'m','SDK 要按别的模型的回复重放');
    for(const raw of [addr,secret]) assert.ok(!JSON.stringify(sent).includes(raw));
    assert.deepEqual(input,original);
  }
  const clean={role:'assistant',model:'m',content:[{type:'thinking',thinking:'ok',thinkingSignature:'sealed'},{...call,thoughtSignature:'s'}]};
  await api.completeSimple({}, {messages:[clean,...ctx('继续 '+addr).messages]});
  assert.deepEqual(seen.at(-1).context.messages[0],clean,'没有要遮的内容时，签名原样保留');
});

await test('过往带 textSignature 的普通模型文本脱敏后去掉旧签名，只改本轮投影',async()=>{
  const {api,seen}=setup();
  for(const content of [
    [{type:'text',text:addr,textSignature:'msg_1'}],
    [{type:'text',text:'recipient@',textSignature:'msg_2'},{type:'text',text:'example.invalid'}],
  ]) {
    const input={messages:[{role:'assistant',content},...ctx('继续').messages]};
    const snapshot=structuredClone(input);
    await api.completeSimple({},input);
    const blocks=seen.at(-1).context.messages[0].content;
    assert.equal(blocks.length,1);
    assert.match(blocks[0].text,email);
    assert.equal(blocks[0].textSignature,undefined);
    assert.deepEqual(input,snapshot);
  }
});

await test('普通 JSON 文本中的联系方式键和深层凭据可脱敏，原文保持不变',async()=>{
  const {api,seen}=setup();
  const deep='['.repeat(100)+JSON.stringify({pwd:secret})+']'.repeat(100);
  for(const value of [JSON.stringify({[addr]:'yes',[phone]:'no'}),deep]){
    const input=ctx(value);
    await api.completeSimple({},input);
    const out=seen.at(-1).context.messages[0].content;
    const parsed=JSON.parse(out);
    if(value===deep) assert.match(parsed.flat(Infinity)[0].pwd,token);
    else {
      assert.deepEqual(Object.values(parsed).sort(),['no','yes']);
      assert.match(out,email);
      assert.match(out,/\[PHONE_[a-f0-9]{8}_\d+\]/);
    }
    for(const raw of [addr,phone,secret]) assert.ok(!out.includes(raw));
    assert.equal(input.messages[0].content,value);
  }
});

await test('极端嵌套 JSON 只隐藏过深子树，外层内容可正常阅读',async()=>{
  const {api,seen}=setup();
  const input='{"note":"safe","rows":'+'['.repeat(10000)+JSON.stringify({pwd:secret})+']'.repeat(10000)+'}';
  await api.completeSimple({},ctx(input));
  const out=seen[0].context.messages[0].content;
  assert.ok(!out.includes(secret));
  const data=JSON.parse(out);
  assert.equal(data.note,'safe');
  assert.equal(data.rows.flat(Infinity)[0],'[DEEP_JSON_OMITTED]');
});

await test('凭据只是协议属性名的子串时保留属性名，其他位置的重复真值仍遮盖',async()=>{
  const {api,seen}=setup();
  const word='output';
  const data={output_directory:'save '+word};
  const parameters={type:'object',properties:{output_directory:{type:'string'}},required:['output_directory']};
  await api.completeSimple({}, {messages:[
    ...ctx('pwd='+word).messages,
    {role:'assistant',content:[{type:'toolCall',name:'save',id:'a',arguments:data}]},
  ], tools:[{name:'save',parameters}]});
  const out=seen[0].context;
  assert.deepEqual(out.tools[0].parameters,parameters);
  assert.match(out.messages[1].content[0].arguments.output_directory,token);
  assert.match(out.messages[0].content,token);
});

await test('结构异常时阻止发送，错误不包含原文', async () => {
  const {api,seen}=setup();
  const bad={};bad.loop=bad;
  for (const content of [[{type:'text',text:{unexpected:addr}}], [{type:'thinking',thinking:undefined}],
    [{type:'toolCall',name:'send',arguments:bad}], [{type:'unknown',text:addr}]]) {
    await assert.rejects(async()=>api.streamSimple({},{messages:[{role:'assistant',content}]}).result(),e=>!e.message.includes(addr)&&/脱敏/.test(e.message));
  }
  assert.equal(seen.length,0);
});
await test('跨消息与工具字段重复出现已识别的凭据，连未标注的副本也隐藏', async () => {
  const {api,seen}=setup();
  const input = {systemPrompt:'旧摘要 '+secret, messages:[
    {role:'user',content:'请用 '+secret+' 重试'},
    {role:'assistant',content:[{type:'toolCall',id:'a1',name:'test',arguments:{pwd:secret,note:'memo '+secret}}]},
    {role:'toolResult',toolCallId:'a1',toolName:'test',content:[{type:'text',text:JSON.stringify({pwd:[secret]})}]},
    {role:'user',content:'密码：'+secret+'，重复 '+secret},
  ]};
  await api.streamSimple({},input).result();
  const data=JSON.stringify(seen[0].context);
  assert.ok(!data.includes(secret));
  const marks=data.match(new RegExp(token,'g'));
  assert.equal(marks.length,7);
  assert.equal(new Set(marks).size,1);
  const punctuation=setup();
  const mixed=secret + '.+*?^$';
  await punctuation.api.completeSimple({}, ctx('pwd="' + mixed + '", again ' + mixed));
  assert.ok(!JSON.stringify(punctuation.seen).includes(secret));
  const arrayOnly=setup();
  await arrayOnly.api.completeSimple({},ctx(JSON.stringify({pwd:[secret]})));
  assert.ok(!JSON.stringify(arrayOnly.seen).includes(secret));
});
await test('相邻文本分块统一识别，工具定义含敏感值则拒发，历史参数的键脱敏后照发', async () => {
  const {api,seen}=setup();
  await api.streamSimple({}, {messages:[{role:'user',content:[
    {type:'text',text:'recipient@'},{type:'text',text:'example.invalid'}]}]}).result();
  assert.match(seen[0].context.messages[0].content[0].text,email);
  await assert.rejects(async()=>api.completeSimple({}, {messages:[],tools:[{name:'t',parameters:{enum:[addr]}}]}),/脱敏/);
  assert.equal(seen.length,1);
  await api.completeSimple({}, {messages:[{role:'assistant', content:[
    {type:'toolCall',id:'call1',name:'demo',arguments:{[addr]:true}}]}]});
  const [key]=Object.keys(seen[1].context.messages[0].content[0].arguments);
  assert.match(key,email);
  assert.ok(!key.includes(addr));
});
await test('历史里被当成凭据的普通单词，正好是工具参数名时照常发送', async () => {
  const {api,seen}=setup();
  const parameters={type:'object',properties:{endpoints:{type:'string',enum:['running']}},required:['endpoints']};
  await api.completeSimple({}, {messages:[
    ...ctx('apiKey: endpoints\npwd: running\npwd='+secret).messages,
    {role:'assistant',content:[{type:'toolCall',id:'a',name:'open',arguments:{endpoints:'a',note:secret}}]},
    ...ctx('endpoints 用哪个').messages,
  ],tools:[{name:'open',parameters}]});
  const out=seen[0].context;
  assert.deepEqual(out.tools[0].parameters,parameters);
  assert.ok(!/apiKey: endpoints|pwd: running/.test(out.messages[0].content),'写明是凭据的那一处照样遮');
  assert.equal(out.messages[1].content[0].arguments.endpoints,'a');
  assert.match(out.messages[1].content[0].arguments.note,token);
  assert.equal(out.messages[2].content,'endpoints 用哪个');
  await assert.rejects(async()=>api.completeSimple({}, {messages:ctx('pwd='+secret).messages,
    tools:[{name:'open',parameters:{properties:{mode:{enum:[secret]}}}}]}),/脱敏/);
});
await test('合成用户上下文不具备回填权限，私聊也只还原本轮真实输入里的联系方式', async () => {
  const store={desktopSettings:()=>({privacyMasking:true}),listMessages:()=>[{authorType:'user',text:'回复给 '+addr}]};
  const runtime={streamSimple:(_,c)=>stream(output(c.messages[0].content))};
  const api=withRequestPrivacy(runtime,store,{directRoom:'r',sessionManager:{getSessionId:()=> 'real'}});
  for(const sessionId of [undefined,'summary','real']){
    const answer=await api.streamSimple({},ctx(old+' '+addr),{sessionId}).result();
    const text=answer.content[0].text;
    assert.equal(text.includes(old),false);
    assert.equal(text.includes(addr),sessionId==='real');
  }
});

await test('回填的邮箱含 www. 或 DSML 也只按原始回复决定一次，各分片与终态相同',async()=>{
  for (const contact of ['www.name@example.invalid','dsml@example.invalid']) {
    const store={desktopSettings:()=>({privacyMasking:true}),listMessages:()=>[{authorType:'user',text:contact}]};
    const runtime={streamSimple:(_,c)=>stream(output('发送给 '+c.messages[0].content))};
    const api=withRequestPrivacy(runtime,store,{directRoom:'r',sessionManager:{getSessionId:()=> 'real'}});
    const s=api.streamSimple({},ctx(contact),{sessionId:'real'});
    const result=await s.result();
    const want='发送给 '+contact;
    assert.equal(result.content[0].text,want);
    let deltas='',end,done;
    for await(const ev of s) {
      if(ev.type==='text_delta') deltas+=ev.delta;
      if(ev.type==='text_end') end=ev.content;
      if(ev.type==='done') done=ev.message.content[0].text;
    }
    assert.deepEqual([deltas,end,done],[want,want,want]);
  }
});

console.log('模型请求脱敏 '+pass+'/'+(pass+fail));
if(fail)process.exitCode=1;

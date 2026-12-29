/** 后台调研：只用内存中的会话替身与本机模拟协议，不启动浏览器、不访问外网。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { connectCdp } from '../src/cdp-client.js';
import { createBus } from '../src/bus.js';
import { createStore } from '../src/store.js';
import { createPolicyExtension } from '../src/policy-hook.js';
import { OPAQUE_SCRIPT_TOOLS } from '../src/capabilities.js';
import { __registerHeadlessSessionForTest, closeHeadless, listHeadless } from '../src/headless-browser.js';
import { buildResearchBrowserTools } from '../src/research-browser-tools.js';

const external = 'https://192.0.2.33/';
const blocked = [
  'file:///private', 'data:text/plain,x', 'about:blank', 'javascript:void(0)', 'not a URL',
  'https://user@192.0.2.33/', 'https://127.0.0.1/', 'http://10.1.2.3/', 'https://169.254.169.254/',
  'http://[::ffff:127.0.0.1]/', 'http://metadata.google.internal/',
];

let counter = 0;
function fixture(t, { failInstall = false, active = external } = {}) {
  const key = 'fixture-' + (++counter);
  const calls = [];
  const page = {
    onEvent(method, listener) {
      assert.equal(method, 'Fetch.requestPaused');
      assert.ok(!this.listener);
      this.listener = listener;
    },
    async send(method, params, options) {
      calls.push({ method, params, options });
      if (method === 'Fetch.enable' && failInstall) throw Error('cannot intercept');
      if (method === 'Page.getFrameTree') return {frameTree:{frame:{url:active}}};
      return {};
    },
  };
  const session = {
    key, page,
    async navigate(url) {
      calls.push({method:'navigate', url});
      if (url !== external) throw Error('invalid navigation reached mock');
    },
    async evaluate() {
      calls.push({method:'eval'});
      return {url:active, text:'fixture'};
    },
    async screenshot() { throw Error('unexpected screenshot'); },
  };
  __registerHeadlessSessionForTest(session);
  t.after(() => closeHeadless({key}));
  const [tool] = buildResearchBrowserTools({botId:key});
  const run = params => tool.execute('call', {mode:'headless', ...params});
  return {calls, run, page, session};
}

test('直接打开只允许公网 HTTP(S)，非法目标在接触浏览器前拒绝', async t => {
  const f = fixture(t);
  for (const url of blocked) {
    const out = await f.run({action:'open',url});
    assert.equal(out.isError, true);
    assert.ok(!JSON.stringify(out).includes(url));
  }
  assert.equal(f.calls.length,0);
});

test('浏览器没开着时，执行脚本和截图说清要先打开，不去起一个空白的', async () => {
  const [tool] = buildResearchBrowserTools({botId:'nobody'});
  for (const action of ['eval','shot']) {
    const out = await tool.execute('call', {action, js:'1'});
    assert.equal(out.isError, true);
    assert.match(out.content[0].text, /先用 open/);
  }
  assert.ok(!listHeadless().some(s => s.key === 'nobody'));
});

test('脚本限制只管调研工具的 eval，普通导航、截图、关闭不被误杀', () => {
  const bus = createBus();
  const store = createStore({memory:true, bus});
  const bot = store.createBot({name:'member'});
  const roomId = store.ensureDm(bot.id).id;
  let handle;
  createPolicyExtension({roomId, bot, store, bus}).factory({
    on(event, fn) { if (event === 'tool_call') handle = fn; },
  });
  assert.ok(OPAQUE_SCRIPT_TOOLS.includes('browser_research'));
  const call = (action, toolName='browser_research') => handle({toolName, input:{action}});
  for (const allow of [true, false]) {
    store.updatePolicy({dangerous:'allow', denyCommands:allow?[]:['disallowed'], allowCommands:allow?['safe']:[]});
    assert.match(call('eval')?.reason ?? '', /脚本/);
    assert.match(call('open','ego_browser')?.reason ?? '', /脚本/);
    for (const action of ['open','shot','close']) assert.equal(call(action),undefined);
  }
  store.updatePolicy({dangerous:'allow',denyCommands:[],allowCommands:[]});
  assert.equal(call('eval'),undefined);
});

test('拦截器安装失败不降级，失效标签页不能执行脚本或截图', async t => {
  const failure = fixture(t,{failInstall:true});
  assert.equal((await failure.run({action:'open',url:external})).isError,true);
  assert.ok(!failure.calls.some(c=>c.method==='navigate'));
  const f = fixture(t,{active:'http://127.0.0.1/'});
  for (const action of ['eval','shot']) {
    assert.equal((await f.run({action,js:'fixture'})).isError,true);
  }
  assert.ok(!f.calls.some(c=>c.method==='eval'));
});

test('单页会话仅安装一次，重定向与子请求逐一复核，拒绝地址不会放行', async t => {
  const f = fixture(t);
  assert.notEqual((await f.run({action:'open',url:external})).isError,true);
  assert.notEqual((await f.run({action:'eval',js:'fixture'})).isError,true);
  assert.equal(f.calls.filter(c => c.method==='Fetch.enable').length,1);
  const methods=f.calls.map(c=>c.method);
  assert.ok(methods.indexOf('Fetch.enable') < methods.indexOf('navigate'));
  let index=0;
  for (const url of [external, ...blocked]) {
    const requestId='case-'+(++index);
    await f.page.listener({requestId,request:{url},redirectedRequestId:'last'});
    const decisions=f.calls.filter(c=>c.params?.requestId===requestId);
    assert.equal(decisions.length,1);
    assert.equal(decisions[0].method,url===external?'Fetch.continueRequest':'Fetch.failRequest');
    assert.ok(decisions[0].options.timeout > 0);
  }
});

test('同时打开两个网址：一个读完再开下一个，各自拿到自己的内容', async t => {
  const f = fixture(t);
  let shown = '';
  const slow = (work) => new Promise(done => setTimeout(() => done(work()), 20));
  f.session.navigate = url => slow(() => { shown = url; });
  f.session.evaluate = () => slow(() => ({url:shown, title:shown, text:shown}));
  const urls = [external, 'https://192.0.2.34/'];
  const pages = await Promise.all(urls.map(url => f.run({action:'open',url})));
  assert.deepEqual(pages.map(one => one.details.url), urls);
});

test('会话未就绪或拦截协议异常时停止，仅关闭出错的受控标签页', async t => {
  const waiting = fixture(t);
  waiting.session.page = null;
  assert.equal((await waiting.run({action:'eval', js:'fixture'})).isError,true);
  const broken = fixture(t);
  const other = fixture(t);
  assert.notEqual((await broken.run({action:'eval',js:'fixture'})).isError,true);
  assert.notEqual((await other.run({action:'eval',js:'fixture'})).isError,true);
  await broken.page.listener({requestId:'',request:{url:external}});
  assert.equal(broken.calls.at(-1).method,'Page.close');
  assert.equal(other.calls.some(c=>c.method==='Page.close'),false);
  assert.equal((await broken.run({action:'eval',js:'fixture'})).isError,true);
  assert.notEqual((await other.run({action:'eval',js:'fixture'})).isError,true);
});

test('合成协议事件只到注册会话且不保留敏感请求详情', {timeout:4000}, async t => {
  const mock = new WebSocketServer({host:'127.0.0.1',port:0});
  t.after(()=>mock.close());
  await once(mock, 'listening');
  const wsUrl = 'ws://127.0.0.1:'+mock.address().port;
  const open = async () => {
    const socket = once(mock,'connection');
    const session = await connectCdp({wsUrl,timeoutMs:1000});
    t.after(()=>session.close());
    return {session, client:(await socket)[0]};
  };
  const a = await open(), b = await open();
  const signal = Promise.withResolvers();
  let wrongPage = false;
  b.session.onEvent('Fetch.requestPaused',()=>{wrongPage=true;});
  a.session.onEvent('Fetch.requestPaused',signal.resolve);
  a.client.send(JSON.stringify({method:'Fetch.requestPaused',params:{requestId:'test',request:{url:external}}}));
  assert.equal((await signal.promise).requestId,'test');
  assert.equal(wrongPage,false);
  assert.equal(a.session.recentEvents().length,0);
});

/** 专用登录执行器。只启动内存中的模拟 ego，管道使用真实本地 IPC。 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import childProcess from 'node:child_process';
import { PassThrough } from 'node:stream';
import vm from 'node:vm';
import { test } from 'node:test';
import { submitPrivateLogin } from '../src/login-ego.js';

const url = 'https://portal.example.invalid/login';
const account = 'recipient@example.invalid';
const password = ['example', '汉字', '"/&+X', '$()'].join('-');
const defaults = { url, account, password, authorize: () => true };

function browser(options = {}) {
  const username = { name: 'username', type: 'text', autocomplete: 'username', tagName: 'INPUT' };
  const secret = { name: 'pass', type: 'password', autocomplete: 'current-password', tagName: 'INPUT' };
  const token = { name: 'csrf', type: 'hidden', value: 'csrf-input', tagName: 'INPUT' };
  const button = { name: 'action', value: 'login', textContent: 'Sign in', type: 'submit', tagName: 'BUTTON' };
  const form = {
    action: url + '/post', method: 'post', target: '', enctype: 'application/x-www-form-urlencoded',
    elements: [username, secret, token, button],
    contains: () => true,
  };
  for (const field of form.elements) {
    Object.assign(field, {
      form, isConnected: true, value: field.value ?? '', id: '', placeholder: '',
      hasAttribute: () => false, matches: () => false, closest: () => null,
      getAttribute: (k) => field[k] ?? null, checkVisibility: () => true,
      getBoundingClientRect: () => ({ x: 20, y: form.elements.indexOf(field) * 40, width: 120, height: 36 }),
    });
  }
  const pageUrl = { href: url };
  const model = { form, username, secret, button, token, pageUrl, posts: [], snapshot: 0, handoff: 0, finish: 0 };
  options.before?.(model);
  const world = vm.createContext({
    location: pageUrl, isSecureContext: true, URL, URLSearchParams, AbortSignal, innerHeight: 500, innerWidth: 600,
    getComputedStyle: () => ({ display: 'block', opacity: '1', visibility: 'visible' }),
    document: {
      forms: [form], elementFromPoint: (_x, y) => options.covered ? {} : form.elements[Math.floor(y / 40)], body: { innerText: options.challenge ? '请输入验证码' : 'Login' },
      querySelector: (selector) => (options.frame && selector.includes('iframe')) ? {} : null,
      querySelectorAll: (selector) => {
        if (selector.includes('password')) return form.elements.filter(e => e.type === 'password');
        if (selector.includes('iframe')) return options.frame ? [{}] : [];
        return [];
      },
    },
    async fetch(target, opts) {
      model.posts.push({ target, opts });
      if (options.offline) throw new Error(password);
      return { type: 'basic', ok: true, status: 200, ...options.response };
    },
  });
  world.top = world.self = {};
  let submit;
  const page = {
    url: () => pageUrl.href,
    goto: async dest => assert.equal(dest, url),
    snapshot: async () => { model.snapshot++; return model.snapshot > 1 && options.otp ? '请输入验证码' : 'Login'; },
    async cdp(command, data) {
      if (command === 'Page.getFrameTree') return { frameTree: { frame: { id: 'tab', url: pageUrl.href } } };
      if (command === 'Page.createIsolatedWorld') {
        assert.equal(data.frameId, 'tab');
        return { executionContextId: 12 };
      }
      assert.equal(command, 'Runtime.callFunctionOn');
      const fn = vm.runInContext('(' + data.functionDeclaration + ')', world);
      const args = data.arguments.map(a => a.value);
      if (data.objectId) {
        assert.equal(data.objectId, 'bound-document');
        options.between?.(model);
        return { result: { type: 'string', value: await fn.apply(submit, args) } };
      }
      assert.equal(data.executionContextId, 12);
      if (options.corrupt) return { result: { type: 'object', value: password } };
      submit = await fn(...args);
      return { result: typeof submit === 'function'
        ? { type: 'function', objectId: 'bound-document' } : { type: 'string', value: submit } };
    },
  };
  model.space = {
    page: () => page, handOff: async () => model.handoff++, finish: async () => model.finish++,
  };
  return model;
}

async function invoke(options = {}, input = {}) {
  const model = browser(options);
  const original = childProcess.spawn;
  let scriptError;
  childProcess.spawn = (file, args, opts) => {
    model.spawned = true;
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => { model.killed = true; proc.emit('close', null); };
    let source = '';
    proc.stdin.setEncoding('utf8');
    proc.stdin.on('data', d => source += d);
    proc.stdin.on('end', async () => {
      try {
        const capture = source + JSON.stringify([args,opts]);
        assert.ok(!capture.includes(password) && !capture.includes(account), '凭据进入 CLI 脚本或启动配置');
        assert.equal(args[0], 'nodejs');
        assert.ok(!opts.shell);
        if (options.idle) return options.idle();
        const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
        await new AsyncFunction('createTaskSpace', source)(async () => model.space);
      } catch (e) { scriptError = e; }
      proc.emit('close', scriptError ? 1 : 0);
    });
    return proc;
  };
  try {
    model.result = await submitPrivateLogin({ ...defaults, ...input });
    if (scriptError) throw scriptError;
    assert.ok(['blocked', 'failed', 'handoff', 'submitted'].includes(model.result));
    return model;
  } finally {
    childProcess.spawn = original;
  }
}

await test('缺少授权、无效输入、预取消或非 HTTPS 登录页不启动浏览器', async () => {
  for (const input of [
    { url: url.replace('https:', 'http:') }, { url: url + '#other' }, { url: url + '?t=test' },
    { url: url.replace('//','//name@') }, { password: '' }, { account: '' }, { authorize: null },
    { signal: AbortSignal.abort() },
  ]) {
    const m = await invoke({}, input);
    assert.equal(m.result, 'blocked');
    assert.equal(m.spawned, undefined);
  }
});

await test('仅在单一可见同源密码表单中提交一次，保留隐藏字段，不把凭据写到 DOM', async () => {
  let count = 0;
  const m = await invoke({}, { authorize: () => { count++; return true; } });
  assert.equal(m.result, 'submitted');
  assert.equal(count, 1);
  assert.ok(m.snapshot > 0);
  assert.equal(m.posts.length, 1);
  const [{target, opts}] = m.posts;
  assert.equal(target, m.form.action);
  assert.equal(opts.method, 'POST');
  assert.equal(opts.mode, 'same-origin');
  assert.equal(opts.redirect, 'manual');
  assert.equal(opts.credentials, 'same-origin');
  const args = new URLSearchParams(opts.body);
  assert.equal(args.get('csrf'), 'csrf-input');
  assert.equal(args.get('username'), account);
  assert.equal(args.get('pass'), password);
  assert.equal(m.secret.value, '');
  assert.equal(m.username.value, '');
});

await test('跨域、注册、附加输入和覆盖提交均拒绝，不到取密阶段', async () => {
  for (const before of [
    m => m.form.action = 'https://other.example.invalid/login',
    m => m.form.action = url + '/signup',
    m => m.form.method = 'get',
    m => m.form.target = '_blank',
    m => m.secret.autocomplete = 'new-password',
    m => m.form.contains = () => false,
    m => { m.username.name = 'search'; m.username.autocomplete = ''; },
    m => m.form.action = url + '/reset',
    m => m.form.elements.splice(1, 1),
    m => m.secret.checkVisibility = () => false,
    m => m.button.textContent = 'Create account',
    m => m.form.elements.push({...m.secret}),
    m => m.button.hasAttribute = name => name === 'formaction',
    m => m.pageUrl.href = url + '/moved',
    m => m.form.elements.push({...m.token, name: 'pass'}),
  ]) {
    let count = 0;
    const m = await invoke({before}, {authorize: () => { count++; return true; }});
    assert.equal(m.posts.length, 0, before.toString());
    assert.equal(m.result, 'blocked', before.toString());
    assert.equal(count, 0);
  }
});

await test('授权撤销、异常返回与失效上下文不提交', async () => {
  for (const authorize of [() => false, () => 'yes', async () => {throw Error(password);}]) {
    const m = await invoke({}, {authorize});
    assert.equal(m.posts.length, 0);
    assert.equal(m.result, 'blocked');
  }
  assert.equal((await invoke({covered:true})).result, 'blocked');
  const bad = await invoke({corrupt:true});
  assert.equal(bad.posts.length,0);
  assert.notEqual(bad.result,'submitted');
  assert.equal((await invoke({offline:true})).result, 'failed');
});

await test('表单、页面或提交路径在检查与使用之间变化则拒绝', async () => {
  for (const between of [
    m => m.form.action = 'https://other.example.invalid/login',
    m => m.form.action = url + '/different',
    m => m.pageUrl.href = 'https://other.example.invalid/login',
    m => m.secret.name = 'different',
    m => m.form.elements[1] = {...m.secret},
  ]) {
    const m = await invoke({between});
    assert.equal(m.posts.length,0);
    assert.equal(m.result,'blocked');
  }
});

await test('验证码、iframe、额外验证均交给人处理，不自动重试', async () => {
  const otp = await invoke({otp:true});
  assert.equal(otp.posts.length, 1);
  assert.equal(otp.result, 'handoff');
  assert.equal(otp.handoff, 1);
  const stepTwo = await invoke({response:{ok:false,status:401}});
  assert.equal(stepTwo.handoff,1);
  assert.equal(stepTwo.result,'handoff');
  assert.equal(stepTwo.posts.length,1);
  for (const opt of [{challenge:true}, {frame:true}]) {
    const m = await invoke(opt);
    assert.equal(m.result,'handoff');
    assert.equal(m.handoff, 1);
    assert.equal(m.posts.length,0);
  }
});

await test('授权复核期间中止则不得送出凭据', async () => {
  const controller = new AbortController();
  const model = await invoke({}, {
    signal: controller.signal,
    authorize: async () => {
      controller.abort();
      return true;
    },
  });
  assert.equal(model.posts.length, 0);
  assert.equal(model.result, 'blocked');
});

await test('主动取消回收执行器', async () => {
  const controller = new AbortController();
  const m = await invoke({idle: () => controller.abort()}, {signal:controller.signal});
  assert.equal(m.result,'blocked');
  assert.equal(m.killed,true);
});

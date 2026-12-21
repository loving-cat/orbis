/**
 * 在 ego lite 的单独标签页提交一次标准登录表单。授权、Bot 与会话校验由调用方负责。
 * 仅在检查完页面、再次获得许可后，通过单次 IPC 给固定程序送值，不回传页面或异常文本。
 */
import childProcess from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

// 由 ego 在页面的隔离世界运行。页面 JS 不能改写本世界的 fetch 或 HTML 表单原型。
// 先返回绑定当前 document 的函数句柄，凭据只作为第二次调用的数据参数，永不写入 DOM。
function prepareLogin(expected) {
  const { document, location, top, self, isSecureContext } = globalThis;
  const visible = (field) => {
    if (!field.isConnected || field.matches(':disabled') || field.readOnly ||
        field.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    if (!field.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const { x, y, width, height } = field.getBoundingClientRect();
    if (width <= 1 || height <= 1) return false;
    const hit = document.elementFromPoint(x + width / 2, y + height / 2);
    return hit === field || (field.tagName === 'BUTTON' && field.contains(hit));
  };

  function inspect() {
    if (!isSecureContext || self !== top || location.href !== expected) return 'blocked';
    if (document.querySelector('iframe,frame,object,embed,input[autocomplete="one-time-code"],[data-sitekey]') ||
        /验证码|动态口令|二次验证|两步验证|扫码登录|captcha|one.time (?:code|pass)|verification code|two.factor/i
          .test(document.body.innerText)) return 'handoff';
    const passwords = document.querySelectorAll('input[type="password" i]');
    if (passwords.length !== 1) return 'blocked';
    const secret = passwords[0];
    const form = secret.form;
    if (!form || form.method !== 'post' || !['', '_self'].includes(form.target) ||
        form.enctype !== 'application/x-www-form-urlencoded') return 'blocked';
    const target = new URL(form.action);
    if (target.origin !== new URL(expected).origin || target.username || target.password ||
        target.hash || target.search || /(?:sign[-_]?up|register|registration|reset|recover|pass(?:word)?[-_]?change)/i
          .test(decodeURIComponent(target.pathname))) return 'blocked';

    const values = new URLSearchParams();
    let username, button, hasSecret = false;
    for (const field of form.elements) {
      if (!form.contains(field) || field.form !== form || !['INPUT', 'BUTTON'].includes(field.tagName)) return 'blocked';
      if (field.type === 'hidden' || field.type === 'checkbox') {
        if (!field.name || field.matches(':disabled') || (field.type === 'checkbox' && !field.checked)) continue;
        if (values.has(field.name)) return 'blocked';
        values.append(field.name, field.value);
        continue;
      }
      if (field.type === 'button') continue;
      if (!visible(field)) return 'blocked';
      if (field === secret) {
        hasSecret = true;
        if (!['', 'off', 'on', 'current-password'].includes(field.autocomplete)) return 'blocked';
      } else if (['email', 'text', 'tel'].includes(field.type)) {
        if (username || !['', 'off', 'on', 'username', 'email', 'tel'].includes(field.autocomplete)) return 'blocked';
        if (field.type === 'text' && !['username', 'email', 'tel'].includes(field.autocomplete) &&
            !/(?:user|login|account|email|mail|tel|phone|mobile|账号|邮箱|手机)/i.test(field.name)) return 'blocked';
        username = field;
      } else if (field.type === 'submit') {
        if (button || ['formaction', 'formmethod', 'formenctype', 'formtarget'].some(k => field.hasAttribute(k))) {
          return 'blocked';
        }
        const label = (field.textContent || field.value || '').trim();
        if (!/^(?:登[录入]|登录账号|立即登录|安全登录|log[\s-]?in|sign[\s-]?in|connexion|anmelden|iniciar sesión|ログイン|로그인|entrar|войти)$/iu.test(label)) return 'blocked';
        button = field;
      } else return 'blocked';
    }
    if (!hasSecret || !button || !username || !username.name || !secret.name || username.name === secret.name ||
        values.has(username.name) || values.has(secret.name)) return 'blocked';
    if (button.name) {
      if (button.name === username.name || button.name === secret.name || values.has(button.name)) return 'blocked';
      values.append(button.name, button.value);
    }
    const shape = JSON.stringify([target.href, username.name, secret.name, values.toString()]);
    return { target, form, secret, username, button, shape, values };
  }

  const first = inspect();
  if (typeof first === 'string') return first;
  return async function post(account, password) {
    const next = inspect();
    if (typeof next === 'string') return next;
    if (['form', 'secret', 'username', 'button', 'shape'].some(k => next[k] !== first[k])) return 'blocked';
    next.values.append(next.username.name, account);
    next.values.append(next.secret.name, password);
    // 不跟随 307/308，禁止携带密码向新地址重发。接受提交不代表登录成功。
    const res = await fetch(next.target.href, {
      method: 'POST', credentials: 'same-origin', redirect: 'manual', mode: 'same-origin',
      cache: 'no-store', body: next.values, signal: AbortSignal.timeout(15_000),
    });
    if (res.type === 'opaqueredirect') return 'submitted';
    if ([401, 403, 429].includes(res.status)) return 'handoff';
    if (!res.ok) return 'failed';
    return 'submitted';
  };
}

// 此函数在 ego-browser nodejs 内运行。只使用自己的空间，不遍历或接管别人的页面。
async function runLogin({ pipe, key, name }, prepare, createSpace) {
  const { createConnection } = await import('node:net');
  const { createInterface } = await import('node:readline');
  const socket = createConnection(pipe);
  socket.on('error', () => {});
  const replies = createInterface({ input: socket, crlfDelay: Infinity });
  replies.on('error', () => replies.close());
  const lines = replies[Symbol.asyncIterator]();
  async function request(command) {
    socket.write(command + '\n');
    const { value, done } = await lines.next();
    if (done) throw Error();
    return JSON.parse(value);
  }

  let task;
  async function attempt() {
    const url = await request(key);
    task = await createSpace(name);
    const page = task.page('p1');
    await page.goto(url);
    await page.snapshot();
    if (await page.url() !== url) return 'blocked';
    const { frameTree } = await page.cdp('Page.getFrameTree');
    if (frameTree.frame.url !== url) return 'blocked';
    const { executionContextId } = await page.cdp('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id, worldName: name,
    });
    if (!Number.isInteger(executionContextId)) return 'failed';
    const start = await page.cdp('Runtime.callFunctionOn', {
      executionContextId, functionDeclaration: prepare.toString(), arguments: [{ value: url }],
    });
    if (start.exceptionDetails) return 'failed';
    if (start.result?.type === 'string' && start.result.value === 'handoff') return 'handoff';
    if (start.result?.type !== 'function' || !start.result.objectId) return 'blocked';
    const credentials = await request('release');
    if (!credentials) return 'blocked';
    const sent = await page.cdp('Runtime.callFunctionOn', {
      objectId: start.result.objectId, functionDeclaration: 'function(a,p){return this(a,p)}',
      arguments: [{ value: credentials.account }, { value: credentials.password }],
      returnByValue: true, awaitPromise: true,
    });
    if (sent.exceptionDetails || sent.result?.type !== 'string') return 'failed';
    if (sent.result.value !== 'submitted') return sent.result.value;
    // 仅 GET 已确认的入口，让浏览器显示新登录态；切页、验证或无法核实时交还用户。
    try {
      if (await page.url() !== url) return 'handoff';
      await page.goto(url);
      const view = await page.snapshot();
      if (/验证码|动态口令|二次验证|两步验证|扫码登录|captcha|one.time (?:code|pass)|verification code|two.factor/i.test(view)) {
        return 'handoff';
      }
      return 'submitted';
    } catch { return 'handoff'; }
  }

  let status = 'failed';
  try {
    status = await attempt();
  } catch { /* 不把页面响应或工具异常返回给 Bot */ }
  if (!['submitted', 'handoff', 'blocked', 'failed'].includes(status)) status = 'failed';
  try {
    if (status === 'handoff' || status === 'submitted') await task.handOff();
    else if (task) await task.finish({ keep: [] });
  } catch { status = 'failed'; }
  replies.close();
  socket.end(status + '\n');
}

// 登录用的 CLI 不能让工作区/PATH 里的同名程序接到认证信息。
function egoCommand() {
  const bin = process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser';
  const active = path.join(os.homedir(), '.local', 'share', 'ego', 'active_version_dir', bin);
  if (process.platform === 'win32' || existsSync(active)) return active;
  const local = path.join(os.homedir(), '.local', 'bin', bin);
  return existsSync(local) ? local : '/opt/homebrew/bin/ego-browser';
}

function execute({ url, account, password, authorize, signal }) {
  const id = randomBytes(16).toString('hex');
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\orbis-' + id : '/tmp/orbis-' + id + '.sock';
  const key = randomBytes(32).toString('hex');
  const name = 'Orbis 登录 ' + id.slice(0, 10);
  const boot = JSON.stringify({ pipe, key, name });
  const program = 'await (' + runLogin.toString() + ')(' + boot + ', ' + prepareLogin.toString() + ', createTaskSpace);';
  return new Promise((resolve) => {
    const server = net.createServer();
    const sockets = new Set();
    let worker, peer, result;
    let done = false;
    let requested = false;
    let issued = false;
    const abort = () => finish('blocked');
    const timer = setTimeout(() => finish('failed'), 45_000);

    function finish(status) {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', abort);
      clearTimeout(timer);
      for (const s of sockets) s.destroy();
      server.close();
      if (!result && worker && worker.exitCode == null) {
        try { worker.kill(); } catch { /* 子进程可能刚好退出 */ }
      }
      resolve(status);
    }

    async function receive(socket, line) {
      if (!peer) {
        if (line !== key || done) return socket.destroy();
        peer = socket;
        return socket.write(JSON.stringify(url) + '\n');
      }
      if (socket !== peer || done) return socket.destroy();
      if (line === 'release' && !requested) {
        requested = true;
        try { issued = await authorize() === true; } catch { issued = false; }
        if (done || signal?.aborted || socket.destroyed) return;
        socket.write(JSON.stringify(issued ? { account, password } : null) + '\n');
        return;
      }
      if (line === 'submitted' && !issued) return finish('blocked');
      result = ['submitted', 'handoff', 'blocked', 'failed'].includes(line) ? line : 'failed';
    }

    server.on('connection', (socket) => {
      if (done || peer) return socket.destroy();
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => {
        sockets.delete(socket);
        if (socket === peer) finish(result ?? 'failed');
      });
      let bytes = 0;
      socket.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > 256) socket.destroy();
      });
      const lines = createInterface({ input: socket, crlfDelay: Infinity });
      lines.on('error', () => socket.destroy());
      lines.on('line', line => receive(socket, line).catch(() => finish('failed')));
      socket.setTimeout(35_000, () => socket.destroy());
    });
    server.on('error', () => finish('failed'));
    signal?.addEventListener('abort', abort, { once: true });
    server.listen(pipe, () => {
      if (done) return server.close();
      try {
        worker = childProcess.spawn(egoCommand(), ['nodejs'], {
          windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], cwd: os.tmpdir(),
        });
        worker.on('error', () => finish('failed'));
        worker.on('close', () => { if (!peer) finish('failed'); });
        worker.stdin.on('error', () => finish('failed'));
        worker.stdin.end(program);
      } catch { finish('failed'); }
    });
  });
}

/** 仅接受调用方已授权、通过出站检查的规范 HTTPS 地址。没有实时复核则拒绝。 */
export async function submitPrivateLogin(input) {
  try {
    const { url, account, password, signal, authorize } = input ?? {};
    if (typeof url !== 'string' || typeof authorize !== 'function' || signal?.aborted ||
        /[?#]/.test(url) || !URL.canParse(url)) return 'blocked';
    const target = new URL(url);
    if (target.href !== url || target.protocol !== 'https:' || target.username || target.password ||
        !target.hostname.includes('.') || net.isIP(target.hostname)) return 'blocked';
    for (const value of [account, password]) {
      if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\0\r\n]/.test(value)) return 'blocked';
    }
    return await execute({ url, account, password, signal, authorize });
  } catch { return 'failed'; }
}

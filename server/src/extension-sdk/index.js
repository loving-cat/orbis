/**
 * 开发者入口。显式调用 defineExtension 后才接管标准输入输出，导入本模块无副作用。
 * 每条 MCP 调用独享 caller 和 AbortSignal。启动令牌只保留在回连函数的闭包里。
 */
import http from 'node:http';
import { createInterface } from 'node:readline';
import { Console } from 'node:console';

const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const emptyInput = { type: 'object', properties: {} };
const builtin = name => ({ name, inputSchema: emptyInput, description: 'Orbis' });
const has = (dict, name) => typeof name === 'string' && object(dict) && Object.hasOwn(dict, name);
const record = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
const encode = name => {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(name)) throw Error('资源编号不正确');
  return encodeURIComponent(name);
};

/** 只允许宿主给出的本机地址。独立 Agent 不读取全局代理设置，也不跟随重定向。 */
function localApi(api) {
  const base = new URL(api.url);
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || !base.port
      || base.pathname !== '/api/ext/v1' || base.username || base.password || !api.token) {
    throw Error('核心接口地址不正确');
  }
  return (signal, callId) => {
    function send(method, suffix, body = undefined) {
      return new Promise((resolve, reject) => {
        const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
        const headers = {
          authorization: 'Bearer ' + api.token,
          ...(bytes ? { 'content-type': 'application/json', 'content-length': bytes.length } : {}),
          ...(callId ? { 'x-orbis-call': callId } : {}),
        };
        const req = http.request({
          host: base.hostname, port: base.port, path: base.pathname + suffix,
          method, agent: false, headers, signal,
        }, res => {
          let size = 0;
          const parts = [];
          res.on('data', chunk => {
            size += chunk.length;
            if (size > 8 * 1024 * 1024) return res.destroy(Error('核心响应过大'));
            parts.push(chunk);
          });
          res.on('error', reject);
          res.on('end', () => {
            let result;
            try { result = JSON.parse(Buffer.concat(parts).toString('utf8')); }
            catch { return reject(Error('核心返回了无效响应')); }
            if (res.statusCode < 200 || res.statusCode >= 300) {
              return reject(Object.assign(Error(String(result?.error || '核心请求被拒绝')), {
                code: result?.code, retryable: result?.retryable === true, status: res.statusCode,
              }));
            }
            resolve(result);
          });
        });
        req.on('error', reject);
        req.setTimeout(30_000, () => req.destroy(Error('核心接口超时')));
        req.end(bytes);
      });
    }
    function collection(key) {
      const root = '/' + key;
      return {
        submit: value => send('POST', root, value),
        get: id => send('GET', root + '/' + encode(id)),
        list: async ({ open = false } = {}) => {
          const response = await send('GET', root + (open ? '?open=1' : ''));
          return response?.[key] ?? response;
        },
        cancel: id => send('POST', root + '/' + encode(id) + '/cancel', {}),
      };
    }
    return {
      tasks: {
        ...collection('tasks'),
        rooms: async () => { const res = await send('GET', '/rooms'); return res?.rooms ?? res; },
      },
      actions: collection('actions'),
      status: body => send('PUT', '/status', body),
    };
  };
}

function describe(definition) {
  const tools = [builtin('orbis_start')];
  const actions = Object.values(definition.actions ?? {});
  if (actions.length) tools.push(builtin('orbis_action_execute'));
  if (actions.some(a => typeof a.check === 'function')) tools.push(builtin('orbis_action_check'));
  if (typeof definition.event === 'function') tools.push(builtin('orbis_event'));
  for (const [name, tool] of Object.entries(definition.tools ?? {})) {
    if (name.startsWith('orbis_') || typeof tool?.run !== 'function') throw Error('扩展工具声明错误');
    tools.push({ name, description: tool.description ?? '', inputSchema: tool.input ?? emptyInput });
  }
  return tools;
}

function output(result) {
  if (object(result) && Array.isArray(result.content)) return result;
  if (object(result) && result.type === 'image') return { content: [result] };
  return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result ?? null) }] };
}

/**
 * @typedef {{key:string, type:string, target:string, summary:string, payload:Record<string,any>,
 *   preview?:string, files?:string[], runAt?:number, expiresAt?:number, taskId?:string}} ActionInput
 * @typedef {{id:string, key:string, type:string, status:string}} ActionRef
 * @typedef {ActionRef & {extensionId:string, target:string, summary:string, createdAt:number, updatedAt:number,
 *   manual:boolean, runAt:number, expiresAt:number, roomId:string|null, taskId:string|null,
 *   message?:string, url?:string, files:Array<{name:string, size:number, sha256:string}>}} ActionSummary
 * @typedef {ActionSummary & {preview:string, payload:Record<string,any>}} ActionDetail
 * @typedef {Omit<ActionDetail,'files'> & {files:string[]}} Execution
 * @typedef {{key:string, roomId:string, title:string, detail?:string,
 *   acceptance?:string[], deliverables?:string[]}} TaskInput
 * @typedef {{id:string, key:string, roomId:string, title:string, state:string, phase:string, reason?:string,
 *   createdAt:number, updatedAt:number}} TaskSummary
 * @typedef {TaskSummary & {result?:{summary:string, files:Array<{id:string, name?:string,
 *   path?:string, size?:number, mime?:string, missing?:boolean}>}}} TaskDetail
 * @typedef {{open?:boolean}} ListOptions
 * @typedef {{submit:(value:ActionInput)=>Promise<ActionRef>, get:(id:string)=>Promise<ActionDetail>,
 *   list:(options?:ListOptions)=>Promise<ActionSummary[]>, cancel:(id:string)=>Promise<ActionDetail>}} Actions
 * @typedef {{submit:(value:TaskInput)=>Promise<TaskSummary>, get:(id:string)=>Promise<TaskDetail>,
 *   list:(options?:ListOptions)=>Promise<TaskSummary[]>, cancel:(id:string)=>Promise<TaskSummary>,
 *   rooms:()=>Promise<Array<{roomId:string, name:string, leadBotId:string}>>}} Tasks
 * @typedef {{botId:string, botName:string, roomId:string, taskRunId:string|null, callId:string}} Caller
 * @typedef {{extension:{id:string, version:string}, dataDir:string, exchangeDir:string,
 *   settings:Readonly<Record<string,any>>, caller:Caller|null, signal:AbortSignal,
 *   log:(...args:any[])=>void, actions:Actions, tasks:Tasks,
 *   status:(body:{state:'ok'|'attention',message?:string})=>Promise<{ok:boolean}>}} ExtensionContext
 * @typedef {{description?:string,input?:object,run:(input:any,ctx:ExtensionContext & {caller:Caller})=>unknown}} Tool
 * @typedef {(action:Execution,ctx:ExtensionContext)=>unknown} ActionHandler
 * @typedef {{type:'action.changed', id:string, status:string} |
 *   {type:'task.changed', id:string, key:string, state:string, phase:string}} ExtensionEvent
 */

/**
 * 注册一个基于标准输入输出的扩展。动作列表只给摘要，正文与预览请通过 actions.get 读取。
 * @param {{start?:(ctx:ExtensionContext)=>unknown,tools?:Record<string,Tool>,
 *          actions?:Record<string,{execute:ActionHandler,check?:ActionHandler}>,
 *          event?:(event:ExtensionEvent,ctx:ExtensionContext)=>unknown}} definition
 */
export function defineExtension(definition) {
  const tools = describe(definition);
  const running = new Map();
  let publishing = 0;
  const logger = new Console({ stdout: process.stderr, stderr: process.stderr });
  globalThis.console = logger;
  let grant = null;
  let ready = false;
  const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

  function context(signal, caller = null) {
    return {
      ...grant.config, caller, signal,
      ...grant.api(signal, caller?.callId),
      log: (...args) => logger.log(...args),
    };
  }

  async function invoke(params, signal) {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (!object(args)) throw Error('调用参数应为对象');
    if (name === 'orbis_start') {
      if (grant || args.protocol !== 1) throw Error('启动状态或协议不正确');
      if (args.proxy) {
        const noProxy = 'localhost,127.0.0.1,::1,[::1]';
        if (typeof http.setGlobalProxyFromEnv === 'function') {
          http.setGlobalProxyFromEnv({ HTTP_PROXY: args.proxy, HTTPS_PROXY: args.proxy, NO_PROXY: noProxy });
        } else {
          // 较早的 Node 22 没有内置代理设置。使用随核心分发的 undici，仍不写环境变量。
          const { EnvHttpProxyAgent, setGlobalDispatcher } = await import('undici');
          setGlobalDispatcher(new EnvHttpProxyAgent({ httpProxy: args.proxy, httpsProxy: args.proxy, noProxy }));
        }
      }
      const { dataDir, exchangeDir, settings, extension } = args;
      grant = {
        config: Object.freeze({ dataDir, exchangeDir, settings: Object.freeze(settings), extension }),
        api: localApi(args.api),
      };
      if (definition.start) await definition.start(context(signal));
      ready = true;
      // MCP 只声明一个共享的核对入口。开发命令还需要分辨每个动作是否真的实现了核对。
      const actions = Object.entries(definition.actions ?? {}).map(([name, action]) => ({
        name, execute: typeof action?.execute === 'function', check: typeof action?.check === 'function',
      }));
      return record({ protocol: 1, actions });
    }
    if (!ready) throw Error('扩展尚未就绪');
    if (name === 'orbis_event' && definition.event) {
      await definition.event(args, context(signal));
      return record({});
    }
    if (name === 'orbis_action_execute' || name === 'orbis_action_check') {
      if (!has(definition.actions, args.type)) throw Error('没有这个动作');
      const action = definition.actions[args.type];
      if (name === 'orbis_action_execute') {
        publishing++;
        try { return record(await action.execute(args, context(signal))); }
        finally { publishing--; }
      }
      if (!action.check) return record({ status: 'unknown' });
      const outcome = await action.check(args, context(signal));
      return record(typeof outcome === 'string' ? { status: outcome } : outcome);
    }
    if (!has(definition.tools, name) || name.startsWith('orbis_')) throw Error('没有这个工具');
    const caller = params?._meta?.['orbis/caller'];
    if (!object(caller) || !caller.botId || !caller.roomId || !caller.callId) throw Error('缺少调用者身份');
    return output(await definition.tools[name].run(args, context(signal, Object.freeze(caller))));
  }

  async function receive(message) {
    if (!object(message) || message.jsonrpc !== '2.0') return;
    const { id, method, params } = message;
    if (method === 'notifications/cancelled') {
      running.get(params?.requestId)?.abort();
      return;
    }
    if (id == null) return;
    const controller = new AbortController();
    running.set(id, controller);
    try {
      let result;
      if (method === 'initialize') {
        result = {
          protocolVersion: '2025-11-25', capabilities: { tools: {} },
          serverInfo: { name: 'orbis-extension', version: '1.0.0' },
        };
      } else if (method === 'ping') result = {};
      else if (method === 'tools/list') result = { tools };
      else if (method === 'tools/call') result = await invoke(params, controller.signal);
      else return send({ id, error: { code: -32601, message: '未支持的方法' } });
      if (!controller.signal.aborted) send({ id, result });
    } catch (err) {
      if (controller.signal.aborted) return;
      // 调用方只拿到一句原因。出错位置写进日志，作者才查得到。
      logger.error(String(err?.stack ?? err).split('\n').slice(0, 5).join('\n'));
      // 执行动作抛错不能被翻译成 failed（平台可能已经收到），留给核心按 unknown 核对。
      send({ id, error: { code: -32603, message: String(err?.message || '扩展执行异常') } });
    } finally { running.delete(id); }
  }

  const io = createInterface({ input: process.stdin, crlfDelay: Infinity });
  io.on('line', line => {
    let value;
    try { value = JSON.parse(line); } catch { return; }
    void receive(value);
  });
  io.once('close', () => {
    // 正在对外发布的立刻停手，结果已经没人接收，多跑一会儿就可能和重启后的核对撞上，造成重复发布。
    if (publishing) process.exit(0);
    // 其余的只通知停下，写到一半的文件才来得及写完。
    for (const ctrl of running.values()) ctrl.abort();
    setTimeout(() => process.exit(0), 500).unref();
  });
}

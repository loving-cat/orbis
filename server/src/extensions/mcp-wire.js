/** 扩展 MCP 传输层。唯一的进程创建点，负责权限、启动消息、工具筛选和出站内容。 */
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import http from 'node:http';
import { actionOutcome } from './action-contract.js';
import { McpClient, StdioTransport, isMcpInputSchemaDeclarable, normalizeMcpInputSchema } from '@earendil-works/pi-mcp';
import { buildChildEnv } from '../child-env-typed.js';
import { CHILD_ENV_MARKER, childEnvScrubInstalled } from '../child-env.js';

const SDK = path.resolve(import.meta.dirname, '../extension-sdk');
const BOOT = pathToFileURL(path.join(SDK, 'bootstrap.js')).href;
const VERSION = '2025-11-25';
const OUTPUT_BYTES = 20 * 1024;
const MAX_STDERR_LINE = 16 * 1024;
const VALID_IMAGE = /^image\/(?:png|jpeg|gif|webp)$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const record = value => value && typeof value === 'object' && !Array.isArray(value);

function maskFor(cfg, token, proxy) {
  const keys = new Set(cfg.secretKeys ?? []);
  for (const [key, field] of Object.entries(cfg.manifest.settings ?? {})) if (field.secret) keys.add(key);
  const values = [token, proxy, ...[...keys].map(k => cfg.settings?.[k])];
  if (proxy) {
    const url = new URL(proxy);
    if (url.password) values.push(url.password, decodeURIComponent(url.password));
  }
  const terms = [...new Set(values.filter(x => x != null && String(x)).flatMap(x => {
    const s = String(x);
    // 多行凭据的单个括号、逗号等也是合法的工具定义。只为长行追加片段匹配，整值永远保留。
    const lines = s.split(/[\r\n]/).filter(line => line.length >= 8);
    return [s, JSON.stringify(s).slice(1, -1), encodeURIComponent(s), ...lines];
  }))].filter(Boolean).sort((a, b) => b.length - a.length);
  return text => {
    let out = String(text);
    for (const part of terms) out = out.replaceAll(part, '[已隐藏]');
    return out;
  };
}

// stderr 不保证一次回调正好一行。分段输出的凭据必须合并后再脱敏，超长行整行丢弃。
function lineLog(redact, log) {
  let pending = '', overflow = false;
  return chunk => {
    const lines = chunk.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!overflow) pending += lines[i];
      if (pending.length > MAX_STDERR_LINE) { overflow = true; pending = ''; }
      if (i === lines.length - 1) break;
      const text = overflow ? '扩展日志单行过长，已省略' : redact(pending).trim().slice(0, 2000);
      if (text) log(text);
      pending = '';
      overflow = false;
    }
  };
}

function filterTools(manifest, list, redact) {
  const names = new Set();
  const tools = [];
  for (const tool of list) {
    const name = tool.name;
    if (names.has(name)) throw Error('工具名重复');
    names.add(name);
    if (name.startsWith('orbis_') || !Object.hasOwn(manifest.tools ?? {}, name)) continue;
    if (!record(tool.inputSchema) || (tool.inputSchema.type != null && tool.inputSchema.type !== 'object')
        || !isMcpInputSchemaDeclarable(tool.inputSchema)) throw Error('工具参数定义无效');
    const inputSchema = normalizeMcpInputSchema(tool.inputSchema);
    const description = typeof tool.description === 'string' ? tool.description : '';
    const serialized = JSON.stringify(inputSchema);
    if (Buffer.byteLength(serialized) + Buffer.byteLength(description) > 4096) throw Error('工具说明和参数超过 4 KB');
    if (redact(serialized) !== serialized) throw Error('工具参数包含敏感配置');
    tools.push({ name, description: redact(description), inputSchema });
    if (tools.length > 20) throw Error('工具数量超过 20');
  }
  if (!names.has('orbis_start')) throw Error('缺少 orbis_start');
  if (Object.keys(manifest.actions ?? {}).length && !names.has('orbis_action_execute')) throw Error('缺少动作执行器');
  return { names, tools };
}

function outputText(text, exchangeDir) {
  const bytes = Buffer.from(text);
  if (bytes.length <= OUTPUT_BYTES) return text;
  // 文件名由宿主生成。目录若被替换为链接，不向新指向的目录写入。
  if (fs.realpathSync.native(exchangeDir) !== exchangeDir) throw Error('交换目录已变更');
  const file = path.join(exchangeDir, 'result-' + randomUUID() + '.txt');
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  const notice = '\n… 全文在 ' + file + ' …\n';
  const half = Math.floor((OUTPUT_BYTES - Buffer.byteLength(notice) - 8) / 2);
  if (half < 1) throw Error('交换目录路径过长');
  return bytes.subarray(0, half).toString().replace(/\uFFFD$/, '') + notice
    + bytes.subarray(-half).toString().replace(/^\uFFFD+/, '');
}

function publicReply(result, redact, exchangeDir) {
  if (!Array.isArray(result?.content) || (result.isError != null && typeof result.isError !== 'boolean')) {
    throw Error('扩展返回了无效内容');
  }
  const texts = [], images = [];
  for (const block of result.content) {
    if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    else if (block?.type === 'image' && VALID_IMAGE.test(block.mimeType)
        && typeof block.data === 'string' && BASE64.test(block.data)) {
      const decoded = Buffer.from(block.data, 'base64').toString('utf8');
      if (redact(decoded) !== decoded) throw Error('图片包含敏感信息');
      images.push({ type: 'image', mimeType: block.mimeType, data: block.data });
    } else throw Error('扩展返回了不支持的内容类型');
  }
  const content = [];
  if (texts.length) content.push({ type: 'text', text: outputText(redact(texts.join('\n')), exchangeDir) });
  content.push(...images);
  if (!content.length) throw Error('扩展未返回内容');
  return { content, isError: result.isError === true };
}

/** 隐藏工具的返回是协议数据，普通字符串和格式损坏都不能当作已完成。 */
function structured(result) {
  if (!record(result) || result.isError) throw Error('扩展没有确认操作结果');
  const value = result.structuredContent ?? JSON.parse(result.content?.[0]?.text ?? 'null');
  if (!record(value)) throw Error('扩展没有返回有效的状态对象');
  return value;
}

function actionReply(result, check, redact) {
  const outcome = actionOutcome(structured(result), check ? 'check' : 'execute', redact);
  if (outcome.status === 'unknown' && !check) throw Error('动作状态不明，需要核对');
  return outcome;
}

// 额外的启动回执只用于开发诊断，不把清单以外的项目注册成工具或动作。
function inspection(manifest, names, reported, redact) {
  const extra = [];
  for (const name of names) {
    if (!name.startsWith('orbis_') && !Object.hasOwn(manifest.tools, name)) {
      extra.push(redact(name).slice(0, 128));
    }
  }
  const actions = new Map();
  if (Array.isArray(reported)) {
    for (const item of reported) {
      if (record(item) && typeof item.name === 'string' && Object.hasOwn(manifest.actions, item.name)
          && typeof item.execute === 'boolean' && typeof item.check === 'boolean') {
        actions.set(item.name, { execute: item.execute, check: item.check });
      }
    }
  }
  return { extra, actions: Array.isArray(reported) ? actions : null };
}

export function createWire(cfg, api, proxy, { log, onClose, onInspect }) {
  const { manifest, packageDir, dataDir, exchangeDir, permissionArgs } = cfg;
  if (!permissionArgs?.includes('--permission')) throw Error('缺少扩展权限配置');
  const main = fs.realpathSync.native(path.resolve(packageDir, manifest.main));
  const rel = path.relative(fs.realpathSync.native(packageDir), main);
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) throw Error('入口不在包内');
  const redact = maskFor(cfg, api.token, proxy);
  const tmpDir = path.join(dataDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const scratch = fs.realpathSync.native(exchangeDir);
  const allow = ['--allow-fs-read=' + SDK];
  if (proxy && typeof http.setGlobalProxyFromEnv !== 'function') {
    allow.push('--allow-fs-read=' + path.dirname(fileURLToPath(import.meta.resolve('undici'))));
  }
  const env = buildChildEnv({ kind: 'mcp', homeDir: dataDir, tmpDir });
  // 服务进程在 spawn 时消费此内部标记，独立 SDK 未安装全局钩子时须在启动前清除。
  if (!childEnvScrubInstalled) delete env[CHILD_ENV_MARKER];
  const transport = new StdioTransport({
    command: process.execPath,
    args: [...permissionArgs, ...allow, '--import', BOOT, '--', main],
    cwd: packageDir, env,
    inheritEnv: false, stderr: 'pipe', closeTimeoutMs: 1500,
    maxMessageBytes: 16 * 1024 * 1024, maxStderrBytes: 1, onStderr: lineLog(redact, log),
  });
  const client = new McpClient({ name: 'orbis', version: '1', protocolVersion: VERSION,
    requestTimeoutMs: 60_000, connectTimeoutMs: 15_000 });
  client.onClose(onClose);
  client.onError(() => log('扩展协议或进程异常'));
  let names = new Set();
  function rpc(name, args, options, caller) {
    return client.request('tools/call', {
      name, arguments: args, ...(caller ? { _meta: { 'orbis/caller': caller } } : {}),
    }, options);
  }
  return {
    get pid() { return transport.pid; },
    get canCheck() { return names.has('orbis_action_check'); },
    async close(force = false) {
      // 常规停止先关 stdin，0.5 秒后结束整个进程树，再过 1.5 秒仍没退出就不再等。超时动作可能
      // 完全忽略取消，甚至阻塞事件循环，必须先终止实际执行的进程，再等传输关闭。
      const pid = transport.pid;
      if (force && Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
        if (process.platform === 'win32' && permissionArgs.includes('--allow-child-process')) {
          const exe = path.join(process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'taskkill.exe');
          // taskkill 是外部进程，异步等待，不能阻塞其他扩展和会话。机器忙时它要 4 秒，掐掉就会留下扩展启动的程序。
          await new Promise(resolve => execFile(exe, ['/PID', String(pid), '/T', '/F'], {
            windowsHide: true, timeout: 10_000, env: buildChildEnv({ kind: 'probe' }),
          }, () => resolve()));
          if (transport.pid !== pid) return client.close();
        }
        try { process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL'); }
        catch { /* 进程可能刚退出，close 仍会回收传输及其管道 */ }
      }
      return client.close();
    },
    redact,
    async open(signal) {
      const init = await client.connect(transport);
      if (init.protocolVersion !== VERSION) throw Error('MCP 协议版本不匹配');
      const defs = filterTools(manifest, await client.listTools({ signal }), redact);
      names = defs.names;
      const reply = await rpc('orbis_start', {
        protocol: 1, extension: { id: cfg.id, version: manifest.version },
        api: { url: api.url, token: api.token }, dataDir, exchangeDir, settings: cfg.settings ?? {},
        ...(proxy ? { proxy } : {}),
      }, { signal });
      const start = structured(reply);
      if (start.protocol !== 1) throw Error('扩展启动协议不兼容');
      onInspect?.(inspection(manifest, names, start.actions, redact));
      return defs.tools;
    },
    async call(name, args, opts, caller) {
      return publicReply(await rpc(name, args, opts, caller), redact, scratch);
    },
    async action(action, check, opts) {
      const name = check ? 'orbis_action_check' : 'orbis_action_execute';
      if (check && !names.has(name)) return { status: 'unknown' };
      return actionReply(await rpc(name, action, opts), check, redact);
    },
    async event(event) {
      if (names.has('orbis_event')) await rpc('orbis_event', event, { timeoutMs: 5000 });
    },
  };
}

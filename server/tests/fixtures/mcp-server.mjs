/** 本机假 MCP 服务：记下自己怎么被启动的、收到了什么。直接运行时走标准输入输出，也能当模块给 HTTP 用例用。 */
import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

/** 一条请求怎么答。通知不用答。 */
export function answer({ id, method, params }) {
  if (id === undefined) return null;
  const result = {
    initialize: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } },
    'tools/list': { tools: [{ name: 'read.note', description: '读便签', inputSchema: { type: 'object', properties: { title: { type: 'string' } } } }] },
    'tools/call': { content: [{ type: 'text', text: '便签内容：' + params?.arguments?.title }] },
  }[method];
  return { jsonrpc: '2.0', id, ...(result ? { result } : { error: { code: -32601, message: 'Method not found' } }) };
}

/** 读回它记下的东西：每行是一次启动或一条消息。 */
export const readLog = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [log, ...args] = process.argv.slice(2);
  const note = (entry) => fs.appendFileSync(log, JSON.stringify({ pid: process.pid, ...entry }) + '\n');
  note({ started: true, args, env: process.env, cwd: process.cwd() });
  const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const message = JSON.parse(line);
    note({ message });
    const reply = answer(message);
    if (reply) send(reply);
    // 真的服务常会发几条日志过来
    if (message.method === 'notifications/initialized') send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: '起来了' } });
  });
}

/** 本机演示用平台。按 key 记录请求，模拟收下内容后丢失回执，不转发到任何外部服务。 */
import http from 'node:http';
import fs from 'node:fs';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

export async function startPlatform({ port = 19381, drop = false } = {}) {
  const posts = new Map();
  let origin = '', submissions = 0, checks = 0;
  const server = http.createServer(async (req, res) => {
    function send(code, body) {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    }
    const key = /^\/posts\/([A-Za-z0-9_-]{1,80})$/.exec(req.url || '')?.[1];
    if (!key) return send(404, { error: '路径应为 /posts/<key>' });
    if (req.method === 'GET') {
      checks++;
      return posts.has(key)
        ? send(200, { key, status: 'done', ...posts.get(key) }) : send(404, { key, status: 'not_done' });
    }
    if (req.method !== 'POST') return send(405, { error: '仅支持 GET 和 POST' });
    submissions++;
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 16 * 1024 * 1024) return send(413, { error: '演示请求上限为 16 MiB' });
        chunks.push(chunk);
      }
      const { text, target, image } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (typeof text !== 'string' || !text.trim() || typeof target !== 'string' || !target.trim()
          || typeof image !== 'string') return send(400, { error: '请检查文字、目标和图片' });
      const post = { target, text, image };
      const previous = posts.get(key);
      if (previous && JSON.stringify(previous) !== JSON.stringify(post)) {
        return send(409, { key, status: 'conflict' });
      }
      if (!previous) {
        posts.set(key, post);
        if (drop) return res.destroy();
      }
      send(200, { key, status: 'done', ...post });
    } catch {
      send(400, { error: '请求格式不正确' });
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('监听失败');
  origin = 'http://127.0.0.1:' + address.port;
  return {
    origin, posts, get submissions() { return submissions; }, get checks() { return checks; },
    close() {
      server.closeAllConnections();
      return new Promise(resolve => server.close(() => resolve(undefined)));
    },
  };
}

if (process.argv[1] && fs.realpathSync.native(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const drop = process.argv.includes('--drop');
  const { origin } = await startPlatform({ drop });
  console.log('模拟平台运行在 ' + origin + '，按 key 查询 ' + origin + '/posts/<key>');
  if (drop) console.log('首次收下每条内容后断开连接，等待扩展核对。');
}

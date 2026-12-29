/**
 * 启动时只加载马上要用的。
 *
 * 解析附件、读网页、认电话号码的库都很重，用到才加载。
 * 每个空间是单独的进程，启动时多加载一份，内存就按空间的个数多占一份。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import XLSX from 'xlsx';
import { client, root, serve } from './fixtures/space-lab.mjs';

const HEAVY = ['cheerio', 'libphonenumber-js', 'mammoth', 'pdf-parse', 'pdfjs-dist', 'xlsx'];

// 让真的服务端记下加载过哪些重的库；解析附件的线程也会带上它
const list = path.join(root, 'loaded.txt');
const recorder = path.join(root, 'recorder.mjs');
fs.writeFileSync(list, '');
fs.writeFileSync(recorder, `
import fs from 'node:fs';
import { registerHooks } from 'node:module';
const heavy = new Set(${JSON.stringify(HEAVY)});
registerHooks({ load(url, context, next) {
  const name = /.*\\/node_modules\\/((?:@[^/]+\\/)?[^/]+)/.exec(url)?.[1];
  if (heavy.delete(name)) fs.appendFileSync(${JSON.stringify(list)}, name + '\\n');
  return next(url, context);
} });
`);
const loaded = () => fs.readFileSync(list, 'utf8').split('\n').filter(Boolean).sort();

test('启动完一个重的库都没加载；看一张表格，只加载表格那个', async () => {
  const server = await serve({ extra: { NODE_OPTIONS: '--import=' + pathToFileURL(recorder).href } });
  const me = client(server);
  assert.equal((await me.call('GET', '/health')).status, 200);
  assert.deepEqual(loaded(), []);

  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['名称', '数量'], ['苹果', 3]]), '库存');
  const sent = await fetch(`http://127.0.0.1:${server.port}/api/uploads?name=${encodeURIComponent('库存.xlsx')}`, {
    method: 'POST', body: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }),
    headers: { 'x-orbis-client': 'test', authorization: 'Bearer ' + server.token, 'content-type': 'application/octet-stream' },
  });
  const { attachment } = await sent.json();
  const page = await me.call('GET', `/api/files/${attachment.id}/html`);
  assert.equal(page.status, 200);
  assert.match(page.text, /苹果/);
  assert.deepEqual(loaded(), ['xlsx']);
});

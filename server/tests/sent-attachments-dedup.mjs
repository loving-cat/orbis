/**
 * 借用附件去重：缺 sha256 的老消息要按 id 回查索引补齐（v2.1.4）。
 *   node tests/sent-attachments-dedup.mjs
 *
 * 守的是 `send_image` + `message_bot` 的主控汇总路径（Mac 实机 UX-2 的翻版）：
 * 子 Bot 把图写进共享工作区并用 `send_image` 发出去，收尾扫描又收了同一个文件 ——
 * 两条附件记录的 **id 不同、内容相同**，只能靠 sha256 认出「同一个文件」。
 * 而 `send_image` 早期只把 id/name/mime/size 写进消息，借出来的条目根本没有 sha ——
 * 只按 sha 判重就会挂两张一样的图。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-sent-attach-'));
const workspace = path.join(fixture, 'workspace');
fs.mkdirSync(workspace, { recursive: true });
Object.assign(process.env, {
  ORBIS_HOME: fixture,
  ORBIS_WORKSPACE: workspace,
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_TASK_INTAKE: '0',
});
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
globalThis.fetch = () => { throw new Error('test forbids network'); };

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { store } = await import(src('store.js'));
const { PiRunner } = await import(src('pi-runner.js'));
const { saveFromPath, metaFor } = await import(src('attachments.js'));
const { mergeBorrowedAttachments } = await import(src('runner/sent-attachments.js'));

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    pass++;
  } catch (err) {
    console.log(`✗ ${name}\n    ${err?.stack || err}`);
    fail++;
  }
}

const png = (name, seed = 1) => {
  const file = path.join(workspace, name);
  // 极小的合法 PNG 头 + 一点噪声，保证两个文件内容不同、可算 sha
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`seed-${seed}`),
  ]));
  return file;
};

const newBotRoom = () => {
  const bot = store.createBot({ name: `附图${Math.random().toString(36).slice(2, 6)}`, persona: '测试' });
  return { bot, room: store.ensureDm(bot.id) };
};

// ---------------------------------------------------------------------------
// (1) send_image 落库的附件要带 sha256（新数据自证，不必回查）
// ---------------------------------------------------------------------------
await test('(1) send_image 的消息附件带 sha256', () => {
  const { bot, room } = newBotRoom();
  const runner = new PiRunner();
  const file = png('shot-a.png', 'a');
  const { meta, msg } = runner.sendImage({ roomId: room.id, botId: bot.id, filePath: file, caption: '看图' });
  assert.ok(meta.sha256, '落盘的元信息本身有 sha');
  const att = msg.attachments?.[0];
  assert.equal(att.sha256, meta.sha256, '消息上的附件也要带 —— 不然借用方拿不到指纹');
  assert.equal(att.id, meta.id);
});

// ---------------------------------------------------------------------------
// (2) 老消息（借用条目无 sha256）→ 按 id 回查索引补齐后去重
// ---------------------------------------------------------------------------
await test('(2) 借用条目缺 sha256 → 回查索引补齐，与工作区那份只留一张', () => {
  const file = png('same-file.png', 'same');
  const produced = saveFromPath(file, { relPath: 'same-file.png' }); // 收尾扫描新收的一份
  const borrowed = { id: produced.id, name: 'same-file.png', mime: produced.mime, kind: 'image', size: produced.size };
  delete borrowed.sha256; // 老消息：只有 id
  const merged = mergeBorrowedAttachments([produced], [borrowed]);
  assert.equal(merged.length, 1, '同一个附件 id：不许挂两份');
});

await test('(3) 同一个文件被收成两条记录（id 不同、sha 相同）也只留一张', () => {
  const file = png('dup.png', 'dup');
  const first = saveFromPath(file, { relPath: 'dup.png' });
  const second = saveFromPath(file, { relPath: 'dup.png' }); // 工作区扫描又收了一次
  assert.notEqual(first.id, second.id, '夹具前提：两次收进来是两个 id');
  assert.equal(first.sha256, second.sha256);
  const borrowed = { id: first.id, name: first.name, mime: first.mime, kind: 'image', size: first.size };
  const merged = mergeBorrowedAttachments([second], [borrowed]);
  assert.equal(merged.length, 1, '靠回查出来的 sha 认成同一个文件');
  assert.equal(merged[0].id, second.id, '保留收尾扫描那一份（原顺序在前）');
});

await test('(4) 两个条目都缺 sha256，但 id 相同 → 仍按 id 去重（补查不影响原判据）', () => {
  const meta = { id: 'att_x', name: 'x.png', mime: 'image/png', kind: 'image', size: 10 };
  const merged = mergeBorrowedAttachments([meta], [{ ...meta }], { lookupMeta: () => null });
  assert.equal(merged.length, 1);
});

// ---------------------------------------------------------------------------
// (4b) 索引查不到 / 查崩了不许误删：不同文件照常都挂上
// ---------------------------------------------------------------------------
await test('(4b) 索查找不到 sha 时不能误合并：不同 id 不同内容的两张都留下', () => {
  const a = saveFromPath(png('a.png', 'A'), { relPath: 'a.png' });
  const b = saveFromPath(png('b.png', 'B'), { relPath: 'b.png' });
  const merged = mergeBorrowedAttachments([a], [{ id: b.id, name: b.name, mime: b.mime, kind: 'image', size: b.size }]);
  assert.equal(merged.length, 2, '内容不同的两张图必须都在');
});

await test('(4c) lookupMeta 抛错 → 退回「只按 id 判重」，不炸也不误删', () => {
  const borrowedLive = { id: 'att_live', name: 'live.png', kind: 'image', size: 3 };
  const merged = mergeBorrowedAttachments([], [borrowedLive], {
    lookupMeta: () => { throw new Error('索引坏了'); },
  });
  assert.equal(merged.length, 1, '查不到指纹时按 id 照旧挂上（宁可多一张，不许丢图）');
});

// ---------------------------------------------------------------------------
// (5) 端到端：子 Bot send_image → 主控借用 → 气泡只挂 1 张
// ---------------------------------------------------------------------------
await test('(5) 子 Bot send_image 后主控汇总：同一张工作区图只挂一次', () => {
  const runner = new PiRunner();
  const child = newBotRoom();
  const chief = newBotRoom();
  const file = png('workdir-shot.png', 'wd');
  // 子 Bot 在工作区里发图（消息附件现在带 sha256）
  const { msg } = runner.sendImage({ roomId: child.room.id, botId: child.bot.id, filePath: file, caption: '子 Bot 的图' });
  // 主控收尾扫描：同一个文件又被收了一份（新 id，同内容）
  const scanned = saveFromPath(file, { relPath: 'workdir-shot.png' });
  // 借用：把子 Bot 消息里的附件拿过来（老数据里没有 sha256，这里故意删掉）
  const borrowed = (msg.attachments ?? []).map(({ sha256, ...rest }) => rest);
  const merged = mergeBorrowedAttachments([scanned], borrowed);
  assert.equal(merged.length, 1, '主控气泡里只能挂 1 张图');
  assert.equal(merged[0].sha256, scanned.sha256);
  assert.ok(metaFor(merged[0].id), '留下的那份必须在附件索引里可引用');
});

console.log(`\n${pass}/${pass + fail} 通过`);
if (fail > 0) process.exitCode = 1;

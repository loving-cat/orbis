/**
 * 群产物去重 / 修改覆盖（纯逻辑 + 端到端）。
 *
 * 守的真机事故：一个房间里堆了 **22 份**一模一样的
 * `verify-foreign-instance-2.0.2.md`。根因是每轮收尾无条件 saveFromPath ——
 * 文件没变也再存一份、再挂一条消息。
 *
 * 这里盯三件事：
 *   1. 内容没变 → 不重复附带（skip_duplicate）；
 *   2. 内容变了 → 覆盖旧版（supersede），不是并排再来一份；
 *   3. 老数据没有 sha256 → 用大小兜底，宁可少挂也不堆重复。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  artifactLogicalKey,
  buildRoomArtifactIndex,
  decideArtifactAction,
} from '../src/artifact-dedup.js';
import { collectDedupedArtifacts } from '../src/artifact-watch.js';
import { snapshotWorkspace } from '../src/change-watch.js';

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    pass += 1;
  } catch (err) {
    console.log(`✗ ${name}\n    ${err.message}`);
    fail += 1;
  }
}

await test('artifactLogicalKey：优先 relPath，去 ./、统一斜杠、小写', () => {
  assert.equal(artifactLogicalKey({ relPath: './Reports/A.MD', name: 'a.MD' }), 'reports/a.md');
  assert.equal(artifactLogicalKey({ relPath: 'a\\b\\c.md' }), 'a/b/c.md');
  // 没有 relPath 的老附件按文件名
  assert.equal(artifactLogicalKey({ name: 'Report.XLSX' }), 'report.xlsx');
  assert.equal(artifactLogicalKey({}), '');
});

await test('buildRoomArtifactIndex：同一逻辑键只保留**最新**那条', () => {
  const messages = [
    { id: 'm1', attachments: [{ id: 'att_old', name: '报告.md', relPath: 'out/报告.md', sha256: 'aaa', size: 10 }] },
    { id: 'm2', attachments: [{ id: 'att_new', name: '报告.md', relPath: 'out/报告.md', sha256: 'bbb', size: 12 }] },
    { id: 'm3', attachments: [{ id: 'att_other', name: '别的.md', relPath: 'out/别的.md' }] },
  ];
  const index = buildRoomArtifactIndex(messages);
  assert.equal(index.size, 2);
  assert.equal(index.get('out/报告.md').id, 'att_new', '倒序扫描：最新那条胜出');
  assert.equal(index.get('out/别的.md').id, 'att_other');
});

await test('decideArtifactAction：没出现过 → attach', () => {
  const d = decideArtifactAction(new Map(), { relPath: 'a.md', sha256: 'x', size: 1 });
  assert.equal(d.action, 'attach');
  assert.equal(d.key, 'a.md');
});

await test('decideArtifactAction：指纹相同 → skip_duplicate（不再堆一份）', () => {
  const index = buildRoomArtifactIndex([
    { id: 'm1', attachments: [{ id: 'att_1', name: 'a.md', relPath: 'a.md', sha256: 'same', size: 10 }] },
  ]);
  const d = decideArtifactAction(index, { relPath: 'a.md', sha256: 'same', size: 10, kind: 'modified' });
  assert.equal(d.action, 'skip_duplicate');
  assert.equal(d.existingId, 'att_1');
});

await test('decideArtifactAction：指纹不同 → supersede（改了要覆盖）', () => {
  const index = buildRoomArtifactIndex([
    { id: 'm1', attachments: [{ id: 'att_1', name: 'a.md', relPath: 'a.md', sha256: 'v1', size: 10 }] },
  ]);
  const d = decideArtifactAction(index, { relPath: 'a.md', sha256: 'v2', size: 20, kind: 'modified' });
  assert.equal(d.action, 'supersede');
  assert.equal(d.previousId, 'att_1');
});

await test('decideArtifactAction：老数据无 sha256 → 同大小且非修改时按重复处理', () => {
  const index = buildRoomArtifactIndex([
    { id: 'm1', attachments: [{ id: 'att_1', name: 'old.xlsx', size: 64 }] },
  ]);
  assert.equal(
    decideArtifactAction(index, { name: 'old.xlsx', size: 64, sha256: 'nowhas' }).action,
    'skip_duplicate',
    '老附件没有指纹，同大小 + added 视为同一份',
  );
  assert.equal(
    decideArtifactAction(index, { name: 'old.xlsx', size: 64, kind: 'modified' }).action,
    'supersede',
    '明确是修改就不该被当成重复吞掉',
  );
  assert.equal(
    decideArtifactAction(index, { name: 'old.xlsx', size: 99 }).action,
    'supersede',
    '大小不同就是变了',
  );
});

await test('老记录无 relPath + 新候选带子目录路径：认得出是同一份，不裂成两条', () => {
  // 早期附件只存了文件名；后来的产物带 docs/ 前缀。
  // 不做这层回查的话，资料库里同一份文件会变成「foo.md」和「docs/foo.md」两条。
  const index = buildRoomArtifactIndex([
    { id: 'm1', attachments: [{ id: 'legacy_1', name: 'foo.md', sha256: 'sha_v1', size: 100 }] },
  ]);

  const same = decideArtifactAction(index, {
    relPath: 'docs/foo.md', name: 'foo.md', size: 100, sha256: 'sha_v1', kind: 'added',
  });
  assert.equal(same.action, 'skip_duplicate', '内容没变 → 不重复附带');
  assert.equal(same.existingId, 'legacy_1');

  const changed = decideArtifactAction(index, {
    relPath: 'docs/foo.md', name: 'foo.md', size: 120, sha256: 'sha_v2', kind: 'modified',
  });
  assert.equal(changed.action, 'supersede', '内容变了 → 覆盖旧版');
  assert.equal(changed.previousId, 'legacy_1');
});

await test('两个目录都有 relPath 时互不干扰（a/报告.md 与 b/报告.md 是两份）', () => {
  const index = buildRoomArtifactIndex([
    { id: 'm1', attachments: [{ id: 'a1', name: '报告.md', relPath: 'a/报告.md', sha256: 'sa', size: 10 }] },
    { id: 'm2', attachments: [{ id: 'b1', name: '报告.md', relPath: 'b/报告.md', sha256: 'sb', size: 10 }] },
  ]);
  const intoA = decideArtifactAction(index, { relPath: 'a/报告.md', name: '报告.md', size: 10, sha256: 'sa' });
  assert.equal(intoA.action, 'skip_duplicate');
  assert.equal(intoA.existingId, 'a1', '只能命中 a/ 那一份');
  const intoC = decideArtifactAction(index, { relPath: 'c/报告.md', name: '报告.md', size: 10, sha256: 'sa' });
  assert.equal(intoC.action, 'attach', '第三个目录是另一份，不能被并掉');
});

await test('collectDedupedArtifacts 端到端：未变更不重复附带，改了覆盖', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Orbis-artifact-dedup-'));
  const reports = path.join(root, 'reports');
  fs.mkdirSync(reports, { recursive: true });
  const file = path.join(reports, '周报.md');
  // 先拍快照，再写文件 —— 不然它不在 diff 里，用例就是空转
  const before = snapshotWorkspace(root);
  fs.writeFileSync(file, '第一版内容');
  const saved = [];
  const save = (abs, opts = {}) => {
    const meta = {
      id: `att_${saved.length + 1}`,
      name: path.basename(abs),
      relPath: opts.relPath ?? null,
      supersedes: opts.supersedes ?? null,
      size: fs.statSync(abs).size,
      // 真指纹：去重判定靠它，桩里写死会让"内容没变"这条用例假绿
      sha256: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex'),
    };
    saved.push(meta);
    return meta;
  };

  // 第一轮：文件是新增的 → 正常附带
  const first = collectDedupedArtifacts({ root, before, roomMessages: [], save });
  assert.equal(first.length, 1, '新增产物要附带');
  assert.equal(first[0].relPath, 'reports/周报.md');

  // 第二轮：内容没变（又"改"了一次但字节相同）→ 不重复附带
  const again = collectDedupedArtifacts({
    root,
    before,
    roomMessages: [{ id: 'm1', attachments: first }],
    save,
  });
  assert.equal(again.length, 0, '内容一样就不能再挂一份（这就是 22 份重复的根因）');

  // 第三轮：内容真变了 → 覆盖旧版
  fs.writeFileSync(file, '第二版内容，确实不一样了');
  const changed = collectDedupedArtifacts({
    root,
    before,
    roomMessages: [{ id: 'm1', attachments: first }],
    save: (abs, opts = {}) => {
      const meta = { id: 'att_v2', name: path.basename(abs), relPath: opts.relPath ?? null,
        supersedes: opts.supersedes ?? null, size: fs.statSync(abs).size,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex') };
      saved.push(meta);
      return meta;
    },
  });
  assert.equal(changed.length, 1, '改过的文件要更新');
  assert.equal(changed[0].supersedes, 'att_1', '要指向被覆盖的旧附件');
});

await test('collectDedupedArtifacts：单轮内同一个文件被改两次只留最新一份', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Orbis-artifact-once-'));
  const before = snapshotWorkspace(root);
  // 快照之后写两遍：diff 里只有一条 added，内容是最后那版
  fs.writeFileSync(path.join(root, 'a.md'), 'v1');
  fs.writeFileSync(path.join(root, 'a.md'), 'v2-final');
  const saved = [];
  const out = collectDedupedArtifacts({
    root,
    before,
    save: (abs, opts = {}) => {
      const meta = { id: `id${saved.length}`, name: path.basename(abs), relPath: opts.relPath,
        size: fs.statSync(abs).size,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex') };
      saved.push(meta);
      return meta;
    },
  });
  assert.equal(out.length, 1, '同一轮同一文件只附带一次');
});

const failed = fail;
console.log(`\n群产物去重：${pass}/${pass + failed} 通过`);
if (failed) process.exit(1);

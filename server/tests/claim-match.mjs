/** 受管任务完成申请的文件选择回归。只借助真实账本入口，不使用全局附件名反查。 */
import assert from 'node:assert/strict';
import { collectTrustedEvidence } from '../src/tasks/task-verification.js';

const meta = new Map([
  ['first', 'src/demo.py'], ['second', 'src/demo.py'], ['both', 'out/demo.py'],
  ['other', 'release/交付 报告.pdf'], ['old', 'docs/old.md'], ['same', 'docs/first.md'],
  ['kid', 'child/part.txt'], ['foreign', 'foreign/unrelated.md'], ['updated', 'docs/old.md'],
  ['report', 'old/报告.pdf'],
]);
function turn(attemptId, artifacts, changes = {}) {
  return { attemptId, state: 'settled', taskRunId: 'tr_task', revision: 2, result: { artifacts }, ...changes };
}

function select(refs, { root = '/repo', attemptId = null, aliases = [], turns = [] } = {}) {
  const finish = turn('a3', ['same']);
  Object.assign(finish.result, { phaseKind: 'apply_completion', completionSelection: refs, claimedFiles: aliases });
  const task = {
    id: 'tr_task', revision: 2, attempts: [
      turn('old1', ['foreign'], { revision: 1 }), turn('old2', ['old'], { revision: 1 }),
      turn('a1', ['first']), turn('a2', ['second', 'both', 'other', 'report']),
      turn('wrong', ['foreign'], { taskRunId: 'tr_other' }),
      turn('unsettled', ['foreign'], { state: 'registered' }), ...turns, finish,
    ],
  };
  const child = { id: 'tr_kid', state: 'completed', parentTaskId: task.id, parentRevision: 2,
    revision: 1, attempts: [turn('c', ['kid'], { taskRunId: 'tr_kid', revision: 1 })] };
  const seen = [];
  const result = collectTrustedEvidence(task, {
    taskRuns: { listAll: () => [task, child] }, attemptId, workspace: root,
    describe(id) {
      seen.push(id);
      const relPath = meta.get(id);
      return relPath ? { id, name: relPath.split('/').at(-1), relPath } : null;
    },
  });
  assert.ok(!seen.includes('foreign'), '禁止通过模型原文查询其他任务的附件');
  return result;
}

const cases = [
  ['登记编号', ['first'], ['first']],
  ['相对路径', ['src/demo.py'], ['second']],
  ['相对路径含空格', ['release/交付 报告.pdf'], ['other']],
  ['相同执行中同名多份', ['demo.py'], ['second', 'both']],
  ['绝对路径', ['/repo/out/demo.py'], ['both']],
  ['Windows 工作目录', ['C:\\Repo\\out\\demo.py'], ['both'], { root: 'C:\\Repo' }],
  ['工作目录前缀严格限定', ['/repo2/src/demo.py'], []],
  ['其他目录不借同名', ['missing/demo.py'], []],
  ['拒绝含父目录的路径', ['out/../src/demo.py'], []],
  ['更长的文件名不误认', ['my-demo.py'], []],
  ['不能用报告.pdf 代替最终报告.pdf', ['最终报告.pdf'], []],
  ['不能跨目录匹配中文文件名后缀', ['docs/最终报告.pdf'], []],
  ['补充平面汉字也属于文件名', ['𠮷报告.pdf'], []],
  ['中文文件名后缀仍是文件名的一部分', ['报告.pdf副本'], []],
  ['中文标点包围的文件名可以选择', ['已交付：报告.pdf，见附件'], ['report']],
  ['文件名和附加说明', ['交付 demo.py，已通过检查'], ['second', 'both']],
  ['附说明的相对路径', ['已交付 src/demo.py，详见代码'], ['second']],
  ['同版本旧执行仍可点名', ['first', 'first'], ['first']],
  ['本版完成子任务与上版最近产物', ['part.txt', 'old.md'], ['kid', 'old']],
  ['缺时间戳时不可优先选择历史同名文件', ['old.md'], ['updated'], { turns: [turn('update', ['updated'])] }],
  ['语句默认用最近交付', ['已完成修改，全部测试通过。'], ['same']],
  ['百分比说明不当文件', ['99.5%'], ['same']],
  ['版本说明不当文件', ['v2.1'], ['same']],
  ['含数字版本的文件仍需登记', ['v2.1.md'], []],
  ['数字结尾的路径仍需登记', ['out/backup.01'], []],
  ['网址不视为待交付文件', ['https://example.org/demo.py'], ['same']],
  ['带说明的网址不视为文件', ['外部说明见 https://example.org/demo.py'], ['same']],
  ['非本任务且不在历史最后交付的文件', ['unrelated.md'], []],
  ['指定尝试只看本次真实交付', ['part.txt'], ['first'], { attemptId: 'a1' }],
  ['复用已登记的相同内容', ['docs/second.md'], ['same'],
    { aliases: [{ ref: 'docs/second.md', artifactId: 'same' }] }],
  ['别名不能指向其他执行的文件', ['docs/second.md'], [],
    { aliases: [{ ref: 'docs/second.md', artifactId: 'first' }] }],
];
let failed = 0;
for (const [title, claims, wanted, options] of cases) {
  try {
    const result = select(claims, options);
    assert.deepEqual([...result.refs], wanted);
    assert.deepEqual(result.entries.map(x => x.ref), wanted);
    if (!wanted.length) assert.equal(result.claimErrors?.[0].ref, claims[0]);
    console.log('✓', title);
  } catch (err) {
    failed += 1;
    console.log('✗', title, err.message);
  }
}
console.log(`${cases.length - failed}/${cases.length} 通过`);
if (failed) process.exitCode = 1;

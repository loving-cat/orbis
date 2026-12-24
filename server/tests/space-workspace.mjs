/** 空间的工作目录会在停用期间被移动或改成链接。用真实服务验证每次启动都要复核。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { addModel, addSpace, client, dataDir, root, serve, stateOf, until, waitState } from './fixtures/space-lab.mjs';

let service = await serve();
let me = client(service);
const model = await addModel(me);
const folder = (name) => { const dir = path.join(root, name); fs.mkdirSync(dir); return dir; };
const post = (id, act) => me.admin('POST', '/api/spaces/' + id + '/' + act);
async function stop(id) {
  await post(id, 'stop');
  await waitState(me, id, 'stopped');
}
async function unavailable(space) {
  const row = await until(async () => {
    const s = await stateOf(me, space.id);
    return ['problem', 'failed', 'running'].includes(s.state) && s;
  }, '明确报告目录错误', 12000);
  assert.ok(['problem', 'failed'].includes(row.state), row.state);
  assert.ok(row.reason);
  assert.equal((await me.call('GET', space.at + '/api/state')).status, 503);
}

const controlDir = folder('正常对照');
const control = await addSpace(me, '运营', model.slug, { workspace: controlDir });
for (const custom of [true, false]) {
  test('R5 停用后换成其他空间的目录链接：' + (custom ? '自选路径' : '默认路径'), async () => {
    const chosen = custom ? folder('开发-自选') : null;
    const dev = await addSpace(me, '开发', model.slug, chosen ? { workspace: chosen } : {});
    const dir = chosen ?? path.join(dev.dir, 'workspace');
    await stop(dev.id);
    fs.renameSync(dir, dir + '.kept');
    try {
      fs.symlinkSync(controlDir, dir, 'junction');
      await post(dev.id, 'start');
      await unavailable(dev);
      assert.equal((await stateOf(me, control.id)).state, 'running');
    } finally {
      await stop(dev.id);
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(dir);
      fs.renameSync(dir + '.kept', dir);
    }
    await post(dev.id, 'start');
    await waitState(me, dev.id, 'running');
    await stop(dev.id);
  });
}

test('R6 自选目录不再是目录，显示原因且修复后能再启动', async () => {
  const workspace = folder('临时不可用');
  const job = await addSpace(me, '项目', model.slug, { workspace });
  await stop(job.id);
  fs.renameSync(workspace, workspace + '.kept');
  fs.writeFileSync(workspace, '已被其他文件占用');
  await post(job.id, 'start');
  await unavailable(job);
  assert.equal(fs.readFileSync(workspace, 'utf8'), '已被其他文件占用');
  fs.renameSync(workspace, workspace + '.txt');
  fs.renameSync(workspace + '.kept', workspace);
  await post(job.id, 'start');
  await waitState(me, job.id, 'running');
  await stop(job.id);
});

test('R6 日志不可写时有失败原因，不能只在日志里报错', async () => {
  const job = await addSpace(me, '日志', model.slug);
  await stop(job.id);
  const log = path.join(job.dir, 'server.log');
  fs.renameSync(log, log + '.kept');
  fs.mkdirSync(log);
  await post(job.id, 'start');
  await unavailable(job);
  assert.equal((await stateOf(me, control.id)).state, 'running');
  fs.rmdirSync(log);
  await post(job.id, 'start');
  await waitState(me, job.id, 'running');
  await stop(job.id);
});

test('R5 主服务改用已登记工作目录后，只隔离冲突空间', async () => {
  await service.kill();
  service = await serve({ extra: { ORBIS_WORKSPACE: controlDir } });
  me = client(service);
  await unavailable(control);
  assert.equal((await me.call('GET', '/api/state')).status, 200);
  const st = JSON.parse(fs.readFileSync(path.join(dataDir, 'spaces', 'registry.json'), 'utf8'));
  assert.equal(st.spaces.find(row => row.id === control.id).workspace, controlDir);
});

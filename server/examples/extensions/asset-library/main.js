/** 素材库示例。工具只登记素材、发起请求。只有宿主调用动作执行器时才联系分享平台。 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { defineExtension } from 'orbis-agent/extension';

const idPattern = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const recordPattern = /^orbis-asset-([a-z0-9][a-z0-9_-]{0,47})\.json$/;
const keyPattern = /^[A-Za-z0-9_-]{1,80}$/;
const imagePattern = /^[^\\/:*?"<>|\x00-\x1f]+\.(png|jpe?g|webp|gif)$/i;
const label = (value, name, max = 120) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\r\n\0]/.test(value)) {
    throw Error('请检查' + name + '，应为 1 到 ' + max + ' 个字符的单行文字');
  }
  return value.trim();
};
/** @param {any} err */
const reason = err => String(err?.message || err);
function recordFile(folder, id) {
  if (typeof id !== 'string' || !idPattern.test(id)) throw Error('素材编号只能用小写字母、数字、短横线和下划线');
  return path.join(folder, 'orbis-asset-' + id + '.json');
}

// 只接受所选目录顶层的普通图片。登记、检索和提交分享时分别核对，拒绝后来被替换的链接。
function imageFile(folder, file) {
  if (typeof file !== 'string' || !imagePattern.test(file)) throw Error('请填写素材目录中的图片文件名');
  const source = path.join(folder, file);
  const stat = fs.lstatSync(source, { throwIfNoEntry: false });
  if (!stat?.isFile() || fs.realpathSync.native(source) !== source) throw Error('图片不存在或路径不正确');
  return source;
}

function read(folder, id) {
  const file = recordFile(folder, id);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw Error('找不到素材 ' + id);
  let entry;
  try { entry = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 下面统一报损坏 */ }
  if (entry?.id !== id || typeof entry.title !== 'string' || typeof entry.category !== 'string'
      || typeof entry.copy !== 'string' || typeof entry.file !== 'string') throw Error('素材记录损坏 ' + id);
  return entry;
}

// Node 的权限模型不允许直接调用 fsync。先以独占方式写临时文件，再原子替换，读者看不到半份内容。
function replaceFile(target, write) {
  const temp = target + '.' + randomUUID() + '.tmp';
  try {
    write(temp);
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function save(folder, entry) {
  replaceFile(recordFile(folder, entry.id), temp => {
    fs.writeFileSync(temp, JSON.stringify(entry, null, 2), { flag: 'wx' });
  });
}

// 派稿和分享的关联只属于当前宿主。预演用完就丢弃自己的数据，不能把演示编号留在真实素材里。
function links(ctx, item) {
  const key = JSON.stringify([ctx.settings.folder, item.id, item.title, item.category, item.file]);
  const tag = createHash('sha256').update(key).digest('hex');
  const file = path.join(ctx.dataDir, tag + '.json');
  const get = () => {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return {};
    if (!stat.isFile()) throw Error('素材关联文件不可用');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  };
  return {
    get,
    update(fields) {
      // 一个出站调用可能正在等响应，写回前合并期间收到的另一个调用的编号。
      const record = { ...get(), ...fields };
      replaceFile(file, temp => fs.writeFileSync(temp, JSON.stringify(record), { flag: 'wx' }));
    },
  };
}

function assetIds(folder) {
  return fs.readdirSync(folder).flatMap(name => {
    const match = recordPattern.exec(name);
    return match ? [match[1]] : [];
  });
}

/** @param {import('orbis-agent/extension').ExtensionContext} ctx */
async function collectCopy(ctx, id, taskId) {
  const { folder } = ctx.settings;
  const task = await ctx.tasks.get(taskId);
  if (task.state !== 'completed') return;
  const entry = read(folder, id);
  const link = links(ctx, entry);
  const current = link.get();
  // 每个任务只存一次。存好以后用户可能改过文案，不能再盖回去。
  if (current.taskId !== task.id || current.savedTask === task.id) return;
  const text = task.result?.summary;
  if (typeof text !== 'string' || !text.trim()) throw Error('团队没有交付文案正文');
  save(folder, { ...entry, copy: text.trim() });
  link.update({ savedTask: task.id });
}

// 事件可能早于 submit 的响应到达，停机期间也可能错过。收到编号、启动和结束事件时都可补读。
// 一条素材读不出来，只跳过它自己。
/** @param {import('orbis-agent/extension').ExtensionContext} ctx */
async function collectAll(ctx, only = '') {
  const { folder } = ctx.settings;
  for (const id of assetIds(folder)) {
    try {
      const { taskId, savedTask } = links(ctx, read(folder, id)).get();
      if (taskId && taskId !== savedTask && (!only || taskId === only)) await collectCopy(ctx, id, taskId);
    } catch { ctx.log('素材或对应任务暂时不可读', id); }
  }
}

/**
 * 还没结束的任务。找不到的按结束算，例如会话的授权已经取消。
 * @param {import('orbis-agent/extension').ExtensionContext} ctx
 */
async function unfinished(ctx, taskId) {
  if (!taskId) return null;
  const task = await ctx.tasks.get(taskId).catch(/** @param {any} err */ err => {
    if (err.code !== 'E_NOT_FOUND') throw err;
  });
  return task && task.phase !== 'done' ? task : null;
}

function endpoint(settings, key) {
  if (typeof key !== 'string' || !keyPattern.test(key)) throw Error('请检查分享编号 key');
  const base = new URL(settings.platform);
  const local = base.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname);
  if ((!local && base.protocol !== 'https:') || base.username || base.password || base.search || base.hash) {
    throw Error('平台地址请使用 HTTPS 或本机 HTTP，不要在地址中包含凭据');
  }
  return new URL('/posts/' + key, base).href;
}

/**
 * @param {import('orbis-agent/extension').Execution} action
 * @param {import('orbis-agent/extension').ExtensionContext} ctx
 */
async function publish(action, ctx, check) {
  const url = endpoint(ctx.settings, action.key);
  const token = ctx.settings.token;
  // 只读批准时的副本。核对无需重传原文，更不能重新发一遍。
  const approved = {
    target: action.target, text: action.payload.text,
    image: action.files.length ? fs.readFileSync(action.files[0]).toString('base64') : '',
  };
  const body = check ? undefined : JSON.stringify(approved);
  const response = await fetch(url, {
    method: check ? 'GET' : 'POST', signal: ctx.signal, redirect: 'error', body,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
  });
  const reply = await response.json();
  if (!reply || typeof reply !== 'object' || !('key' in reply) || reply.key !== action.key
      || !('status' in reply) || 'error' in reply) throw Error('平台回执无效，等待核对');
  if (!check && response.status === 409 && reply.status === 'conflict') {
    return { status: 'failed', retryable: false, message: '分享编号冲突，请核对原帖，再用新的 key 提交' };
  }
  // 平台可能已经有别人用过的 key。编号相同不足以证明用户批准的内容已发出。
  if (response.ok && reply.status === 'done' && 'target' in reply && reply.target === approved.target
      && 'text' in reply && reply.text === approved.text && 'image' in reply && reply.image === approved.image) {
    return { status: 'done', url };
  }
  if (check && response.status === 404 && reply.status === 'not_done') return { status: 'not_done' };
  throw Error('平台没有返回可确认的结果，HTTP ' + response.status);
}

function input(properties, required) {
  return { type: 'object', properties, required, additionalProperties: false };
}
const idField = { type: 'string', pattern: idPattern.source, description: '素材编号，例如 spring' };

defineExtension({
  async start(ctx) {
    const { folder } = ctx.settings;
    if (!folder) throw Error('请先选择素材目录');
    endpoint(ctx.settings, 'check');
    await collectAll(ctx);
  },
  async event(event, ctx) {
    if (event.type === 'task.changed' && event.state === 'completed') await collectAll(ctx, event.id);
  },
  tools: {
    search: {
      description: '按关键词和分类查素材。返回文案、最近一次分享状态及可发送的图片路径。error 说明这一条的问题。',
      input: input({ keyword: { type: 'string' }, category: { type: 'string' } }, []),
      async run({ keyword = '', category = '' }, ctx) {
        const { folder } = ctx.settings;
        if (typeof keyword !== 'string' || typeof category !== 'string') throw Error('关键词和分类须为文字');
        const hits = [];
        for (const id of assetIds(folder)) {
          // 一条素材有问题，不能让其他素材也查不到。把原因交给 Bot，用户才知道该修哪一条。
          let item;
          try { item = read(folder, id); }
          catch (err) { hits.push({ id, error: reason(err) }); continue; }
          if (category && item.category !== category) continue;
          if (![id, item.title, item.copy].some(t => t.toLowerCase().includes(keyword.toLowerCase()))) continue;
          let image = '', error = '';
          try {
            if (item.file) {
              const file = imageFile(folder, item.file);
              const copy = path.join(ctx.exchangeDir, 'asset-' + id + path.extname(file));
              replaceFile(copy, temp => fs.copyFileSync(file, temp, fs.constants.COPYFILE_EXCL));
              image = copy;
            }
          } catch (err) { error = reason(err); }
          let shareStatus = '未分享';
          try {
            const { actionId } = links(ctx, item).get();
            if (actionId) shareStatus = (await ctx.actions.get(actionId)).status;
          } catch { shareStatus = '暂时无法查询'; }
          hits.push({ id, title: item.title, category: item.category, copy: item.copy, image, shareStatus,
            ...(error && { error }) });
        }
        return hits;
      },
    },
    add: {
      description: '登记新素材。图片写素材目录内的文件名，例如 cover.png。',
      input: input({ id: idField, title: { type: 'string' }, category: { type: 'string' }, file: { type: 'string' } },
        ['id', 'title', 'category']),
      run({ id, title, category, file = '' }, ctx) {
        const { folder } = ctx.settings;
        if (fs.lstatSync(recordFile(folder, id), { throwIfNoEntry: false })) throw Error('素材编号已使用');
        if (file !== '') imageFile(folder, file);
        const item = { id, title: label(title, '标题'), category: label(category, '分类'),
          file, copy: '' };
        save(folder, item);
        return { id, title: item.title, category: item.category };
      },
    },
    'request-copy': {
      description: '请已授权会话的 Bot 为素材写文案，完成后自动存回该素材。还没写完时返回原任务，写完后再请就是重写。',
      input: input({ id: idField, roomId: { type: 'string' } }, ['id', 'roomId']),
      async run({ id, roomId }, ctx) {
        const { folder } = ctx.settings;
        const item = read(folder, id);
        const link = links(ctx, item);
        const last = link.get().taskId;
        const active = await unfinished(ctx, last);
        if (active) return { id: active.id, phase: active.phase };
        // 上次的任务已经结束，这是新的一次。等待期间别的调用可能已经换过编号，换过就沿用它的。
        if (last && link.get().taskId === last) link.update({ taskId: '', copyKey: '' });
        const saved = link.get();
        // 先保留请求编号，提交途中断开也能用它重试，不会派两份。换了会话就换编号。
        const copyKey = saved.roomId === roomId && saved.copyKey || 'copy-' + randomUUID();
        link.update({ copyKey, roomId });
        const task = await ctx.tasks.submit({
          key: copyKey, roomId, title: '为《' + item.title + '》写一条分享文案',
          detail: '素材分类为「' + item.category + '」，请在交付正文中直接写出文案。',
          acceptance: ['文案与素材主题相符', '只交付一条可直接分享的文案，不超过 120 字'],
        });
        link.update({ taskId: task.id });
        try { await collectCopy(ctx, id, task.id); }
        catch { ctx.log('任务已提交，等完成通知后再取文案', task.id); }
        return { id: task.id, phase: task.phase };
      },
    },
    share: {
      description: '请用户批准分享。每次新分享使用新的 key，同一次请求重试沿用原 key。',
      input: input({ id: idField, key: { type: 'string', pattern: keyPattern.source }, target: { type: 'string' } },
        ['id', 'key']),
      async run({ id, key, target = '示例平台 / 官方号' }, ctx) {
        const { folder } = ctx.settings;
        const item = read(folder, id);
        const text = item.copy || item.title;
        const action = await ctx.actions.submit({
          key, type: 'share', target: label(target, '目标账号'), summary: '分享' + item.title,
          preview: text, payload: { id, text }, files: item.file ? [imageFile(folder, item.file)] : [],
        });
        links(ctx, item).update({ actionId: action.id });
        return { id: action.id, status: action.status };
      },
    },
  },
  actions: {
    share: {
      execute: (action, ctx) => publish(action, ctx, false),
      check: (action, ctx) => publish(action, ctx, true),
    },
  },
});

/** 任务提交字段的白名单、默认验收条件和幂等指纹。正式接单与扩展预演共用，不访问用户数据。 */
import { createHash } from 'node:crypto';

const ID = /^[A-Za-z0-9_-]{1,80}$/;
export const validId = id => typeof id === 'string' && ID.test(id);

function invalid(message) {
  throw Object.assign(Error(message), { code: 'E_INVALID', status: 400, retryable: false });
}

export function parseTaskInput(input) {
  const { key, roomId, title, detail = '', deliverables = [], acceptance = [] } = input ?? {};
  if (!validId(key)) invalid('key 需要 1 到 80 个英文字母、数字、短横线或下划线');
  if (!validId(roomId)) invalid('需要有效的会话编号');
  if (typeof title !== 'string' || !title.trim() || /[\r\n\u2028\u2029]/.test(title) || title.length > 200) {
    invalid('标题应为一行，不能为空或超过 200 字');
  }
  if (typeof detail !== 'string' || detail.length > 2000) invalid('说明应为不超过 2000 字的文本');
  function texts(value, size, label) {
    if (!Array.isArray(value) || value.length > 20) invalid(label + '最多 20 条');
    return Array.from(value, item => {
      if (typeof item !== 'string' || !item.trim() || item.length > size) {
        invalid(label + '每条必须是非空文本且不超过 ' + size + ' 字');
      }
      return item;
    });
  }
  const files = texts(deliverables, 300, '交付物');
  const checks = texts(acceptance, 500, '验收条件');
  const fingerprint = createHash('sha256').update(JSON.stringify([key, roomId, title, detail, files, checks])).digest('hex');
  return { key, roomId, fingerprint, defaultAcceptance: !checks.length, goal: {
    requirement: title, scope: detail, deliverables: files,
    verification: (checks.length ? checks : ['已按要求交付']).map((description, i) =>
      ({ id: 'vc' + (i + 1), kind: 'expert', description, required: true })),
  } };
}

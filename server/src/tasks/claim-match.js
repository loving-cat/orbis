/**
 * 完成申请只在宿主提供的候选中选交付。纯逻辑，不打开路径、不查附件索引。
 * 登记编号、名称和相对路径来自运行层，模型的原话只供匹配与提示缺项。
 */
const URLS = /\b[a-z][a-z\d+.-]+:\/\/\S+/gi;
const WINDOWS = /^(?:[a-z]:\/|\/\/)/i;
const FILE = /(?:^|\/)[^/]*\.[^\s./\\:<>?"|，。；：、！]+$/u;
// 只有没有命中实际候选时才识别纯版本号和百分比，保留带目录或扩展名的文件语义。
const NUMERIC_NOTE = /^(?:v\d+(?:\.\d+)+|\d+(?:\.\d+)?[%％])$/i;
const PARENT = /(?:^|\/)\.\.(?:\/|$)/;
const LEFT_WORD = /[\p{L}\p{N}\p{M}_./-]$/u;
const RIGHT_WORD = /^[\p{L}\p{N}\p{M}_./-]/u;
const slashes = value => String(value ?? '').replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');

// 只剥掉本次执行根目录。不同盘、目录前缀碰巧相同或含 .. 的路径不能退回同名匹配。
function relative(text, root) {
  if (PARENT.test(text)) return null;
  if (!text.startsWith('/') && !WINDOWS.test(text)) return text;
  if (!root) return null;
  const dir = root.replace(/\/+$/, '') + '/';
  return text.startsWith(dir) ? text.slice(dir.length) : null;
}

// 支持“生成完毕：report.md，见附件”。不能把其他路径或更长文件名误当成它。
function mentions(text, value) {
  if (!value) return false;
  let start = 0;
  while (start < text.length) {
    const i = text.indexOf(value, start);
    if (i < 0) return false;
    // 每侧取两个 UTF-16 单元，避免把补充平面的汉字截成半个字符。
    const end = i + value.length;
    if (!LEFT_WORD.test(text.slice(Math.max(0, i - 2), i)) && !RIGHT_WORD.test(text.slice(end, end + 2))) return true;
    start = i + value.length;
  }
  return false;
}

function rank(row, text) {
  if (row.rel && row.rel === text) return 3;
  if (row.name && row.name === text) return 2;
  return mentions(text, row.rel) || mentions(text, row.name) ? 1 : 0;
}

function latest(rows) {
  let newest = null;
  for (const row of rows) {
    if (!newest || row.time > newest.time || (row.time === newest.time && row.order > newest.order)) newest = row;
  }
  return rows.filter(row => row.item.sourceTaskId === newest.item.sourceTaskId
    && row.item.attemptId === newest.item.attemptId);
}

/**
 * 同一优先级只取最近一次执行，保留那次的所有命中。同内容复用登记产生的别名
 * 必须属于这次完成申请里的真实产物，不能拿旧尝试、子任务或别人的 ID 补位。
 */
export function matchClaims({ refs, candidates, metadata, workspace, completion }) {
  const dir = slashes(workspace);
  const key = WINDOWS.test(dir) ? value => slashes(value).toLowerCase() : slashes;
  const rows = candidates.map((item, order) => {
    const meta = metadata.get(item.ref);
    return {
      // 候选中的历史记录排在末尾。老账本缺少结算时间时仍优先当版交付。
      item, order, time: item.source === 'historical' ? -1 : item.settledAt ?? 0,
      rel: key(meta?.relPath ?? item.ref),
      name: key(meta?.name ?? item.ref).split('/').at(-1),
    };
  });
  const aliases = Array.isArray(completion.result?.claimedFiles) ? completion.result.claimedFiles : [];
  const selected = new Map();
  const errors = [];
  for (const raw of refs) {
    let hits = rows.filter(row => row.item.ref === raw);
    const hint = raw.replace(URLS, '').trim();
    const text = relative(key(hint), key(dir));
    if (!hits.length && text) {
      const alias = aliases.find(a => a?.ref === raw);
      if (alias) hits = rows.filter(({ item }) => item.ref === alias.artifactId
        && item.sourceTaskId === completion.taskRunId && item.attemptId === completion.attemptId);
      if (!hits.length) {
        let best = 0;
        for (const row of rows) {
          const score = rank(row, text);
          if (score > best) { best = score; hits = []; }
          if (score && score === best) hits.push(row);
        }
      }
    }
    if (hits.length) {
      for (const { item } of latest(hits)) selected.set(item.ref, item);
    } else if (!NUMERIC_NOTE.test(hint) && FILE.test(slashes(hint))) {
      errors.push({ ref: raw, reason: '你申请交付的「' + raw + '」没有登记。文件要真实存在、不是空的、在工作目录里，单个不超过 100 MB' });
    }
  }
  return { entries: [...selected.values()], errors };
}

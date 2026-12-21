/**
 * 单轮提示词的两类「按需注入」：技能库（skills）与经验库（lessons）。
 *
 * 从 `turn-executor` 抽出来的原因：执行器行预算贴着上限，而这两块是**独立、
 * 可单测的提示词拼装**——输入是「这一轮的正文 + 触发消息 + 会话状态」，
 * 输出是要塞进 prompt 前缀的三五行文字。执行器只保留接线。
 *
 * 三条不变量（都有真机事故背书）：
 *   1. 技能**增量注入**：压缩后（`entry.compactedSinceInjection`）必须重注，
 *      否则模型在压缩后"忘掉"了技能，开始瞎猜接口；
 *   2. 经验只给主 Bot、只记 `hit`（被注入过一次），绝不在这里记 win/fail ——
 *      本轮 ok 只说明模型没报错，答非所问也是 ok；429/超时也不算 fail；
 *   3. 注入失败**绝不打断这一轮**：拼装出错就返回原文，日志留痕即可。
 *
 * 纯拼装：只读注入进来的 store/entry，不自己开 IO、不读系统时钟
 * （`lessonsInjected.at` 由调用方传入的 `now` 决定）。
 */
import { log } from '../util.js';
import { selectSkillsFor, skillFingerprint, skillsPromptLines, skillsToInject, skillBudgetForContext } from '../skills.js';
import { selectLessonsFor, lessonsPromptLines, resolveModelFamilyForModel } from '../lessons.js';

/**
 * 技能注入器：返回 `(text) => text`，把匹配到的技能说明放在正文前面。
 *
 * @param {object} p
 * @param {object} p.runner 运行器（只用 store / config 这几个读接口）
 * @param {object} p.entry 会话条目（记 `skillsInjected` / `compactedSinceInjection`）
 * @param {string} [p.metaText] 触发这一轮的消息原文（参与相关度打分）
 * @param {(fp:string)=>void} [p.onAdded] 这一次新注入的指纹（失败回滚时要用）
 */
const SKILL_HEADER = '【可用的做法（技能库）】';

/** 扫描当前存活会话里的 user 消息，收集仍在上下文里的技能标题行（重启后防重发、压缩后自动重发）。 */
function skillsPresentInSession(messages) {
  const present = new Set();
  if (!Array.isArray(messages)) return present;
  for (const m of messages) {
    if (m?.role !== 'user') continue;
    const text = typeof m.content === 'string'
      ? m.content
      : (Array.isArray(m.content) ? m.content.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('\n') : '');
    const start = text.indexOf(SKILL_HEADER);
    if (start < 0) continue;
    const lines = text.slice(start + SKILL_HEADER.length).split(/\r?\n/);
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      if (line.startsWith('【')) break;
      const match = /^\d+\.\s+(.+)$/.exec(line);
      if (match) present.add(match[1].trim());
    }
  }
  return present;
}

export function createSkillSplicer({ runner, entry, metaText = '', onAdded = null } = {}) {
  return (text) => {
    try {
      const library = runner.store.skillLibrary();
      if (!library.length) return text;
      const task = text + '\n' + String(metaText ?? '');
      // 小窗口模型（≤128k）收紧成 2 条 / 6,000 字：技能是参考，不是必需输入
      const skillBudget = skillBudgetForContext(entry?.session?.model?.contextWindow);
      const picked = selectSkillsFor(library, task, { max: skillBudget.max });
      const already = entry.skillsInjected ?? null;
      const afterCompaction = Boolean(entry.compactedSinceInjection);
      const { skills: candidate } = skillsToInject(picked, {
        alreadyGiven: already,
        afterCompaction,
      });
      const present = afterCompaction ? null : skillsPresentInSession(entry?.session?.messages);
      const fresh = present && present.size
        ? candidate.filter((s) => {
            const heading = s.summary ? `${s.title}（${s.summary}）` : s.title;
            if (!present.has(heading)) return true;
            // 若内存里记过同一 id 但 updatedAt 不同，说明技能改版了，不能按旧标题跳过
            const prefix = `${s.id}@`;
            const fp = skillFingerprint(s);
            if (already) {
              for (const given of already) {
                if (given.startsWith(prefix) && given !== fp) return true;
              }
            }
            return false;
          })
        : candidate;
      entry.compactedSinceInjection = false;
      if (!fresh.length) return text;
      const lines = skillsPromptLines(fresh, { maxChars: skillBudget.maxChars });
      if (!lines.length) return text;
      if (!entry.skillsInjected) entry.skillsInjected = new Set();
      for (const s of fresh) {
        const fp = skillFingerprint(s);
        if (!entry.skillsInjected.has(fp) && typeof onAdded === 'function') onAdded(fp);
        entry.skillsInjected.add(fp);
      }
      return lines.join('\n') + '\n\n' + text;
    } catch (err) {
      log('技能库匹配失败：', err?.message || err);
      return text;
    }
  };
}

/**
 * 经验注入器：只给主 Bot（`role === 'main'`），并把本轮注入过的经验记一次 hit。
 *
 * @param {object} p
 * @param {object} p.runner
 * @param {object} p.entry
 * @param {object} p.bot
 * @param {string} p.roomId
 * @param {string} [p.metaText]
 * @param {() => number} [p.now] 注入时间（默认不读钟：由调用方给，缺省就不写 at）
 */
export function createLessonSplicer({ runner, entry, bot, roomId, metaText = '', now = null } = {}) {
  return (text) => {
    try {
      if (bot?.role !== 'main') return text;
      // ★ 经验库整体关掉时（ORBIS_LESSON_REFLECT=0）**不注入、也不 touchLessons**：
      //   以前只关了"收尾复盘"，注入与 hit 计数照旧落盘 —— 那个开关等于没关。
      if (typeof runner.store.lessonsEnabled === 'function' && !runner.store.lessonsEnabled()) return text;
      const library = runner.store.lessonLibrary();
      if (!library.length) return text;
      const task = text + '\n' + String(metaText ?? '');
      // SIM-Lite：把「当前模型的族」与「关系边」一起传进去 —— 不传的话，
      // 同族加成与矛盾排除在真实注入里等于没做。
      const modelFamily = resolveModelFamilyForModel(entry.session?.model ?? runner.model);
      const edges = runner.store.lessonEdges?.() ?? [];
      const picked = selectLessonsFor(library, task, { roomId, modelFamily, edges });
      const lines = lessonsPromptLines(picked);
      if (!lines.length) return text;
      try {
        // ★ 只记 `hit`（被注入过一次）。**绝不在这里记 win/fail**：
        //   本轮 ok 只说明模型没报错（答非所问也是 ok）；429/超时/用户终止也不是 fail。
        //   真实胜率只来自复盘评估 / 已验收 TaskRun / 用户反馈。
        runner.store.touchLessons(picked.map((l) => l.id), { modelFamily });
        entry.lessonsInjected = {
          ids: picked.map((l) => l.id),
          modelFamily,
          ...(typeof now === 'function' ? { at: now() } : {}),
        };
      } catch {}
      return lines.join('\n') + '\n\n' + text;
    } catch (err) {
      log('经验库匹配失败：', err?.message || err);
      return text;
    }
  };
}

/**
 * 一段正文里引用的文件清单（受管交付/证据用）：只认稳定字符串，最多 200 条。
 *
 * 搬自执行器：它跟"这一轮产出了什么"属于同一类事实，放在这里能顺手被单测覆盖。
 */
export function artifactPathsOf(list) {
  return (Array.isArray(list) ? list : [])
    .map((a) => (typeof a === 'string' ? a : (a?.id ?? a?.rel ?? a?.path ?? a?.ref ?? '')))
    .filter((a) => typeof a === 'string' && a.trim())
    .slice(0, 200);
}

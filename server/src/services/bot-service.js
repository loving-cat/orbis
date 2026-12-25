/**
 * Bot 与部门/会话管理领域服务（SDK / HTTP / Agent 工具共用）。
 *
 * 复用统一模型校验、开发角色工程基线挂载、开场招呼与会话失效策略，
 * 不再让 HTTP 路由与 Bot 工具各自维护不一致的分支。
 */
import { modelGroups as defaultModelGroups } from '../model-groups.js';
import { capacityError } from '../model-capacity.js';
import { resolveBotModelSelection } from '../model-dispatch.js';
import { checkAssignableModel } from '../coordination/department-spec.js';
import { CODING_BASELINE_HOWTO, CODING_BASELINE_TITLE, isCodingRole } from '../coding-baseline.js';
import { shells as defaultShells } from '../shells.js';
import { previewDepartment } from '../department-preview.js';
import { findCopy, planBotCopy } from './bot-copy.js';
export function normalizeAvatarShape(raw) {
  if (raw === -1 || raw === null) return null;
  if (Number.isInteger(raw)) return Math.max(0, Math.min(15, raw));
  return undefined;
}

export function createBotService({
  store,
  runner = null,
  modelGroups = defaultModelGroups,
  shells = defaultShells,
  config = null,
}) {
  /**
   * 这个成员是不是"正在干活"（规格 §3.5 在跑成员保护）。
   *
   * 三种情况任一成立就拒绝删除/移出：
   *   1. 在任意房间 busy（正在跑这一轮）；
   *   2. 承担着未终结的 TaskRun；
   *   3. 是某个未终结主控汇总批次里**还在跑**的目标部门的成员。
   * 不拦的话会留下孤儿任务，或者让主控汇总永远等不到那个部门。
   */
  function runningReason(botId) {
    try {
      for (const room of store.listRooms()) {
        if (runner?.isBusy?.(room.id, botId) === true) {
          return `该成员正在「${room.name ?? room.id}」里执行任务，请先终止或等完成后再操作`;
        }
      }
    } catch {
      // 判忙失败就当不忙（别把删除永远锁死）
    }
    try {
      // ⚠️ `listAll()` 返回的是 `{ complete, taskRuns, problems }`，不是数组 ——
      //    直接 `.find()` 会次次抛 TypeError 被 catch 吞掉，等于这条保护根本没生效。
      const scan = typeof store.taskRuns?.listAll === 'function' ? store.taskRuns.listAll() : null;
      const runs = Array.isArray(scan) ? scan : (scan?.taskRuns ?? []);
      const active = new Set(['queued', 'running', 'waiting_approval', 'paused_budget', 'blocked']);
      const mine = runs.find(
        (r) =>
          r &&
          active.has(r.state) &&
          (r.owner?.botId === botId || r.owner?.leadBotId === botId || r.assignee?.botId === botId),
      );
      if (mine) return '该成员还有未完成的受管任务，请先终止或等完成后再操作';
    } catch {
      // 读不到任务库就不拦
    }
    try {
      // ⚠️ 必须读**全部非终态**批次：正常在跑的部门目标躺在 `collecting` 里，
      //    而 `pendingChiefSummaries()` 已经把 collecting 排除了（那是给界面用的）。
      const batches = (store.chiefSummaries?.() ?? []).filter(
        (b) => b.state !== 'sent' && b.state !== 'ignored',
      );
      for (const batch of batches) {
        for (const t of batch.targets ?? []) {
          if (t.status !== 'running') continue;
          const room = store.getRoom(t.departmentId);
          if (room?.leadBotId === botId || (Array.isArray(room?.botIds) && room.botIds.includes(botId))) {
            return '该成员所在部门还在为主控汇总执行任务，请等交付完成后再操作';
          }
        }
      }
    } catch {
      // 汇总账本读不到就不拦
    }
    return '';
  }

  /** 核对一个模型在这里能不能用。空值表示用默认模型。 */
  const pickModel = (model) => resolveBotModelSelection(model, {
    entries: modelGroups.menuEntries(),
    groups: modelGroups.list(),
    availableModels: runner?.availableModels ?? [],
    resolveModel: (slug) => runner?.resolveModel?.(slug),
  });

  const bots = {
    list() {
      return store.listBots();
    },

    get(id) {
      return store.getBot(id);
    },

    main() {
      return store.mainBot();
    },

    create(input = {}, {
      uniqueName = false,
      autoBaseline = false,
      validateModel = false,
      greet = true,
      createdBy = null,
      health = runner?.health ?? null,
    } = {}) {
      if (!input?.name) {
        return { ok: false, status: 400, code: 'NAME_REQUIRED', error: '需要 name' };
      }
      if (uniqueName) {
        const existing = store.listBots().find((b) => b.name === input.name);
        if (existing) {
          return {
            ok: false,
            status: 409,
            code: 'BOT_DUPLICATE',
            error: `已经有一个叫「${input.name}」的了（id=${existing.id}）。`,
            botId: existing.id,
          };
        }
      }

      const next = { ...input };
      if (Object.hasOwn(next, 'avatarShape')) {
        const normalized = normalizeAvatarShape(next.avatarShape);
        if (normalized === undefined) delete next.avatarShape;
        else next.avatarShape = normalized;
      }

      if (validateModel && runner) {
        const check = checkAssignableModel({ runner, slug: next.model, health });
        if (!check.ok) {
          return {
            ok: false,
            status: 400,
            code: 'MODEL_INVALID',
            error: `模型「${next.model}」不可用`,
            suggestions: check.suggestions ?? [],
          };
        }
        next.model = check.resolved ?? null;
      }

      let coding = false;
      if (autoBaseline) {
        const skills = [...(next.skills ?? [])];
        coding = isCodingRole({
          name: next.name,
          persona: next.persona ?? '',
          tagline: next.tagline ?? '',
        });
        if (coding && !skills.some((k) => k?.title === CODING_BASELINE_TITLE)) {
          skills.unshift({ title: CODING_BASELINE_TITLE, howto: CODING_BASELINE_HOWTO });
        }
        next.skills = skills;
      }

      if (createdBy !== null && next.createdBy === undefined) next.createdBy = createdBy;
      const bot = store.createBot(next);
      if (greet && typeof runner?.greetDm === 'function') {
        const dm = store.findDm(bot.id);
        if (dm) void runner.greetDm(dm.id, bot.id).catch(() => {});
      }
      return { ok: true, bot, coding };
    },

    /** 从其他空间复制：只收 bot-copy.js 里列的内容，得到一个普通成员。同一次提交只建一个。 */
    copy(body) {
      const plan = planBotCopy(body);
      if (!plan.ok) return plan;
      const made = findCopy(store.listBots(), plan.by);
      if (made?.same) return { ok: true, bot: made.bot };
      if (made) return { ok: false, status: 409, code: 'BOT_OP', error: '这个操作号已经用来建了另一个 Bot。' };
      const { model, error } = pickModel(plan.input.model);
      if (error) return { ok: false, status: 400, code: 'MODEL_INVALID', error };
      return bots.create({ ...plan.input, model }, { uniqueName: true, createdBy: plan.by });
    },

    update(id, patch = {}, {
      checkModel = 'none', // 'none' | 'resolve' | 'assignable'
      checkCapacity = false,
      verifyMcp = false,
      resetOnModelChange = false,
      health = runner?.health ?? null,
    } = {}) {
      const previous = store.getBot(id);
      if (!previous) {
        return { ok: false, status: 404, code: 'BOT_NOT_FOUND', error: 'bot 不存在' };
      }

      const nextPatch = { ...patch };
      if (Object.hasOwn(nextPatch, 'avatarShape')) {
        const normalized = normalizeAvatarShape(nextPatch.avatarShape);
        if (normalized === undefined) delete nextPatch.avatarShape;
        else nextPatch.avatarShape = normalized;
      }

      let selectedModel = null;
      let modelWarning = null;
      if (checkModel === 'resolve' && Object.hasOwn(nextPatch, 'model')) {
        const checked = pickModel(nextPatch.model);
        if (checked.error) return { ok: false, status: 400, code: 'MODEL_INVALID', error: checked.error };
        nextPatch.model = checked.model;
        selectedModel = checked.resolved ?? runner?.model;
      } else if (checkModel === 'assignable' && nextPatch.model !== undefined && nextPatch.model !== '') {
        if (runner) {
          const check = checkAssignableModel({ runner, slug: nextPatch.model, health });
          if (!check.ok) {
            return {
              ok: false,
              status: 400,
              code: 'MODEL_INVALID',
              error: `模型「${nextPatch.model}」不可用`,
              suggestions: check.suggestions ?? [],
            };
          }
          nextPatch.model = check.resolved;
          if (check.warning) modelWarning = check.warning;
        }
      }

      if (checkCapacity) {
        const model = Object.hasOwn(nextPatch, 'model')
          ? selectedModel ?? {}
          : runner?.resolveModel?.(previous.model) ?? runner?.model ?? {};
        const problem = capacityError({ ...previous, ...nextPatch }, model, { allowNull: true });
        if (problem) return { ok: false, status: 400, code: 'CAPACITY_INVALID', error: problem };
      }

      if (verifyMcp && Array.isArray(nextPatch.mcpServers) && nextPatch.mcpServers.length) {
        const known = new Map(store.mcpLibrary().map((s) => [s.name.toLowerCase(), s]));
        const missing = nextPatch.mcpServers.filter((n) => !known.has(String(n).toLowerCase()));
        if (missing.length) {
          return { ok: false, status: 400, code: 'MCP_MISSING', error: `没有这些 MCP 服务：${missing.join('、')}` };
        }
        const disabled = nextPatch.mcpServers.filter(
          (n) => known.get(String(n).toLowerCase())?.enabled !== true,
        );
        if (disabled.length) {
          return {
            ok: false,
            status: 400,
            code: 'MCP_DISABLED',
            error: `${disabled.join('、')} 还没启用（在设置里打开开关才行）—— 没启用的服务不会真的去连，配上去也没用。`,
          };
        }
      }

      const bot = store.updateBot(id, nextPatch);
      if (!bot) return { ok: false, status: 404, code: 'BOT_NOT_FOUND', error: 'bot 不存在' };

      if (resetOnModelChange && (nextPatch.model !== undefined || nextPatch.thinking !== undefined)) {
        runner?.resetSessionForBot?.(bot.id);
      } else if (
        // ★ 改名 / 改人设 / 改技能也要热重载：只重建内存会话套新 systemPrompt，
        //   绝不 reset 清空历史（历史在 session 文件里，reload 不会动它）。
        ['model', 'thinking', 'contextWindow', 'maxTokens', 'reserveTokens', 'keepRecentTokens', 'mcpServers',
          'name', 'persona', 'tagline', 'skills']
          .some((k) => nextPatch[k] !== undefined)
      ) {
        runner?.reloadSessionForBot?.(bot.id);
      }
      return { ok: true, bot, warning: modelWarning };
    },

    remove(id) {
      const busy = runningReason(id);
      if (busy) return { ok: false, status: 409, code: 'BOT_BUSY', error: busy };
      const r = store.deleteBot(id);
      if (!r) return { ok: false, status: 400, code: 'CANNOT_DELETE_MAIN_BOT', error: '删不了（不存在或它是主控）' };
      return { ok: true, ...r };
    },
  };

  const rooms = {
    list() {
      return store.listRooms({ summaries: true });
    },

    get(id) {
      return store.getRoom(id);
    },

    ensureDm(botId, { greet = true } = {}) {
      const room = store.ensureDm(botId);
      if (!room) return { ok: false, status: 404, code: 'BOT_NOT_FOUND', error: 'bot 不存在' };
      if (greet && typeof runner?.greetDm === 'function') {
        void runner.greetDm(room.id, botId).catch(() => {});
      }
      return { ok: true, room: store.roomSummary(room), rawRoom: room };
    },

    createGroup(input = {}) {
      const room = store.createGroup(input);
      return { ok: true, room: store.roomSummary(room), rawRoom: room };
    },

    createDepartment(input = {}) {
      const res = store.createDepartment(input);
      return { ok: true, ...res, summary: store.roomSummary(res.room) };
    },

    update(id, patch = {}) {
      // 把一个还在干活的成员移出部门 → 会留下孤儿任务 / 让汇总永远等不到这个部门
      const before = store.getRoom(id);
      if (before && Array.isArray(patch?.botIds) && Array.isArray(before.botIds)) {
        const removed = before.botIds.filter((b) => !patch.botIds.includes(b));
        for (const botId of removed) {
          const busy = runningReason(botId);
          if (busy) return { ok: false, status: 409, code: 'BOT_BUSY', error: busy };
        }
      }
      const room = store.updateRoom(id, patch);
      if (!room) return { ok: false, status: 404, code: 'ROOM_NOT_FOUND', error: '会话不存在' };
      return { ok: true, room: store.roomSummary(room), rawRoom: room };
    },

    remove(id, { killShells = true } = {}) {
      if (killShells) shells?.killRoom?.(id);
      const r = store.deleteRoom(id);
      if (!r) return { ok: false, status: 400, code: 'CANNOT_DELETE_DM', error: '删不了（不存在或是 DM）' };
      return { ok: true, ...r };
    },

    groupLimits() {
      return store.groupLimits();
    },

    updateGroupLimits(patch = {}) {
      const limits = store.updateGroupLimits(patch);
      return { ok: true, limits };
    },

    /**
     * 部门预览（T2.10）：开之前先看清会开出来什么样、每个人会拿到哪些工具。
     *
     * `input` 与 `createDepartment` 同形；也可以直接给 `templateId`
     * （模板里就是 `{name, topic, members, lead}`）。
     */
    previewDepartment(input = {}) {
      const tpl = input?.templateId
        ? store.templates().find((t) => t.id === input.templateId || t.name === input.templateId)
        : null;
      if (input?.templateId && !tpl) {
        return { ok: false, status: 404, code: 'TEMPLATE_NOT_FOUND', error: '没有这个模板' };
      }
      const plan = tpl
        ? { name: input.name || tpl.name, topic: tpl.topic, members: tpl.members, lead: tpl.lead }
        : input;
      const result = previewDepartment(plan, {
        existingBots: store.listBots().map((b) => ({ id: b.id, name: b.name })),
        leadTools: config?.leadTools ?? [],
        memberTools: config?.tools ?? [],
        policy: store.policy(),
      });
      if (!result.ok) return { ok: false, status: 400, code: 'DEPARTMENT_INVALID', error: result.error };
      return { ok: true, ...result, templateId: tpl?.id ?? null };
    },

    saveTemplateFromRoom(roomId, opts = {}) {
      const r = store.saveTemplateFromRoom(roomId, opts);
      if (r.error) return { ok: false, status: 400, code: 'TEMPLATE_INVALID', error: r.error };
      return { ok: true, template: r.template };
    },
  };

  return { bots, rooms };
}

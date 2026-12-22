/**
 * 团队花名册快照（只给主控，建会话时生成一次）。
 *
 * 格式刻意**紧凑单行**：`- 广告投放组：甲、乙、丙（负责人 甲）`。
 * 最多 30 行 —— 系统提示是提示词缓存的前缀，塞太长既贵又容易把别的规矩挤掉。
 *
 * @param {object} store
 * @returns {string}
 */
export function buildTeamRosterSnapshot(store) {
  try {
    const rooms = (store.listRooms?.() ?? []).filter((r) => r && r.kind === 'group');
    if (!rooms.length) return '';
    const lines = rooms.slice(0, 30).map((room) => {
      const members = (room.botIds ?? [])
        .map((id) => store.getBot(id))
        .filter(Boolean)
        .map((bot) => bot.name || bot.id);
      const lead = room.leadBotId ? store.getBot(room.leadBotId)?.name ?? '' : '';
      const head = room.name || room.id;
      const list = members.length ? members.join('、') : '（暂无成员）';
      return `- ${head}：${list}${lead ? `（负责人 ${lead}）` : ''}`;
    });
    return [
      '【建会话时的团队快照】',
      ...lines,
      '（这是建会话时的快照，最新以 list_bots / list_departments 为准）',
    ].join(String.fromCharCode(10));
  } catch {
    return '';
  }
}

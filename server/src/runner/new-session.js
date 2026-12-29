/**
 * 「开新会话」：手上的活先停下，前面的对话不再进模型，聊天记录照旧看得到。
 * 记忆由用户选：留着（还没整理的由 memoryPrompt 先带上原话），或者连手写的一起清掉。
 */
import { NEW_SESSION } from '../message-history.js';
import { disposeMatching } from '../session-pool.js';
import { abortByUser } from './stop-work.js';

/** @returns {Promise<number>} 清掉了几个会话 */
export async function startNewSession(runner, roomId, { keepMemory = false } = {}) {
  const { store, bus } = runner;
  const room = store.getRoom(roomId);
  if (!room) return 0;
  await abortByUser(runner, roomId, { wait: true });
  runner.aborting.delete(roomId);

  const mine = (key) => key.startsWith(`${roomId}:`);
  // 没开着的会话只剩文件，要一起清，不然下一句话又读回来
  const keys = new Set([...disposeMatching(runner.sessions, mine), ...Object.keys(store.state.sessions).filter(mine)]);
  for (const key of keys) store.clearSessionFile(roomId, key.slice(roomId.length + 1));
  for (const key of [...runner.pendingSideContext.keys()].filter(mine)) runner.pendingSideContext.delete(key);
  if (!keepMemory) store.forgetMemory(roomId);

  const line = store.appendMessage({
    roomId, authorType: 'system', authorName: '新会话', status: 'done',
    text: keepMemory ? '从这里重新开始。前面的对话不再带着，记忆还在。' : '从这里重新开始。前面的对话和记忆都忘掉了。',
    meta: { via: NEW_SESSION, memory: keepMemory ? 'keep' : 'forget' },
  });
  for (const botId of room.botIds) {
    // 群里每个人都从这里往后看，不把前面的又带进来
    store.setCursor(roomId, botId, line.id);
    // 界面上的上下文占用归零，不然还显示着上一段的
    const { contextWindow } = runner.resolveModel(store.getBot(botId)?.model) ?? runner.model ?? {};
    bus.emit('event', { t: 'context', roomId, botId, tokens: 0, contextWindow, percent: 0 });
  }
  return keys.size;
}

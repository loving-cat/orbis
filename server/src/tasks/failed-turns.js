/**
 * 受管任务里没跑成的那几轮。它们的气泡写着「正在重试」，还试不试要等推进器定：
 * 定下来以前先记着，定下来就把气泡收掉，不让它一直转。
 */
import { settleRetryMessage } from '../retry-messages.js';

export function createFailedTurns(storeOf) {
  const turns = new Map();
  return {
    /** 记下这一轮的结果，再原样交回。 */
    note(taskRunId, roomId, result) {
      if (result?.ok === false && result.messageId) turns.set(taskRunId, { roomId, result });
      return result;
    },
    /** 任务记录变了：已经定下来的就收。 */
    settle(run) {
      const turn = turns.get(run.id);
      if (!turn || run.nextAction?.status === 'running') return;
      turns.delete(run.id);
      settleRetryMessage(storeOf(), turn.roomId, turn.result, {
        willRetry: Number.isFinite(run.retryAt), aborted: ['cancelled', 'paused_user'].includes(run.state),
      });
    },
  };
}

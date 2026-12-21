/**
 * RSI 确定性信号闸门、TaskRun 客观评估与陈旧候选自动归档测试（无模型调用、无网络）。
 */
import assert from 'node:assert/strict';

import {
  CANDIDATE_TTL_MS,
  MIN_REAL_EPOCH_MS,
  assessReflectSignal,
  deriveObjectiveOutcomes,
  shouldRunOutcomeModel,
  staleCandidateIds,
} from '../src/lesson-signals.js';
import { createLessonReflector } from '../src/lesson-reflect.js';
import { createCapabilityService } from '../src/services/capability-service.js';

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    pass++;
  } catch (err) {
    console.log(`✗ ${name}\n    ${err.message}`);
    fail++;
  }
}

const NOW = 1_800_000_000_000;

await test('assessReflectSignal：普通闲聊跳过（shouldReflect=false）', () => {
  const out = assessReflectSignal({
    round: [
      { id: 'm1', authorType: 'user', text: '今天帮我看看天气' },
      { id: 'm2', authorType: 'bot', text: '晴，24 度。' },
    ],
    now: NOW,
  });
  assert.equal(out.shouldReflect, false);
  assert.deepEqual(out.reasons, []);
});

await test('assessReflectSignal：明确教导 / 用户纠偏 / 工具报错 / 任务返工均放行', () => {
  assert.ok(
    assessReflectSignal({
      round: [{ id: 'm1', authorType: 'user', text: '以后提交前记得跑单测' }],
      now: NOW,
    }).reasons.includes('explicit-teach'),
  );
  assert.ok(
    assessReflectSignal({
      round: [{ id: 'm1', authorType: 'user', text: '不对，这里漏了版本号校验' }],
      now: NOW,
    }).reasons.includes('user-correction'),
  );
  assert.ok(
    assessReflectSignal({
      round: [{ id: 'm1', authorType: 'bot', text: '执行完毕', steps: [{ ok: false, error: 'boom' }] }],
      now: NOW,
    }).reasons.includes('tool-error'),
  );
  assert.ok(
    assessReflectSignal({
      round: [{ id: 'm1', authorType: 'user', text: '看看' }],
      taskRuns: [{ id: 't1', state: 'blocked', updatedAt: NOW - 1000 }],
      now: NOW,
    }).reasons.includes('task-failure'),
  );
  assert.ok(
    assessReflectSignal({
      round: [{ id: 'm1', authorType: 'user', text: '看看' }],
      taskRuns: [{ id: 't2', state: 'completed', revision: 2, updatedAt: NOW - 1000 }],
      now: NOW,
    }).reasons.includes('task-rework'),
  );
});

await test('deriveObjectiveOutcomes：completed→helped，blocked/paused_budget→hurt，cancelled 不误伤', () => {
  const lessons = [{ id: 'les_1' }, { id: 'les_2' }];
  const okOut = deriveObjectiveOutcomes({
    lessons,
    taskRuns: [{ id: 'tr_ok', state: 'completed', updatedAt: NOW - 500 }],
    sinceAt: NOW - 10_000,
    modelFamily: 'deepseek',
    now: NOW,
  });
  assert.equal(okOut.length, 2);
  assert.equal(okOut[0].verdict, 'helped');
  assert.equal(okOut[0].source, 'objective');
  assert.equal(okOut[0].taskId, 'tr_ok');

  const blockedOut = deriveObjectiveOutcomes({
    lessons,
    taskRuns: [{ id: 'tr_b', state: 'blocked', updatedAt: NOW - 500 }],
    sinceAt: NOW - 10_000,
    modelFamily: 'deepseek',
    now: NOW,
  });
  assert.equal(blockedOut[0].verdict, 'hurt');

  const cancelledOut = deriveObjectiveOutcomes({
    lessons,
    taskRuns: [{ id: 'tr_c', state: 'cancelled', updatedAt: NOW - 500 }],
    sinceAt: NOW - 10_000,
    now: NOW,
  });
  assert.deepEqual(cancelledOut, []);

  // completed 但中间有失败尝试时，不盲目记 helped
  const flakyOut = deriveObjectiveOutcomes({
    lessons,
    taskRuns: [
      {
        id: 'tr_f',
        state: 'completed',
        updatedAt: NOW - 500,
        attempts: [{ settledAt: NOW - 1000, result: { ok: false, stop: 'failed' } }],
      },
    ],
    sinceAt: NOW - 10_000,
    now: NOW,
  });
  assert.deepEqual(flakyOut, []);
});

await test('shouldRunOutcomeModel：无信号跳过，有反馈或报错放行', () => {
  assert.equal(
    shouldRunOutcomeModel({ round: [{ authorType: 'user', text: '嗯嗯收到' }], now: NOW }),
    false,
  );
  assert.equal(
    shouldRunOutcomeModel({ round: [{ authorType: 'user', text: '这样挺好，没问题' }], now: NOW }),
    true,
  );
  assert.equal(
    shouldRunOutcomeModel({ round: [{ authorType: 'user', text: '还是不对' }], now: NOW }),
    true,
  );
  assert.equal(
    shouldRunOutcomeModel({ round: [{ authorType: 'bot', text: 'x', meta: { toolError: true } }], now: NOW }),
    true,
  );
});

await test('staleCandidateIds：仅淘汰超 14 天的 candidate，忽略合成时间戳', () => {
  const list = [
    { id: 'old_cand', status: 'candidate', updatedAt: NOW - CANDIDATE_TTL_MS - 1000 },
    { id: 'fresh_cand', status: 'candidate', updatedAt: NOW - CANDIDATE_TTL_MS + 1000 },
    { id: 'old_active', status: 'active', updatedAt: NOW - CANDIDATE_TTL_MS - 1000 },
    { id: 'old_archived', status: 'archived', updatedAt: NOW - CANDIDATE_TTL_MS - 1000 },
    { id: 'synth_cand', status: 'candidate', updatedAt: 1000 },
  ];
  assert.ok(1000 < MIN_REAL_EPOCH_MS);
  assert.deepEqual(staleCandidateIds(list, { now: NOW }), ['old_cand']);
  assert.deepEqual(staleCandidateIds(list, { now: 2000 }), []);
});

await test('createLessonReflector：无信号直接 no-signal 不碰模型；顺手归档过期候选', async () => {
  let modelTouches = 0;
  const archivedIds = [];
  const oldAt = Date.now() - CANDIDATE_TTL_MS - 60_000;
  const reflector = createLessonReflector({
    runner: {
      config: { lessonReflect: true },
      resolveModel: () => {
        modelTouches++;
        return null;
      },
      get model() {
        modelTouches++;
        return null;
      },
    },
    config: { lessonReflect: true },
    store: {
      getRoom: () => ({ id: 'r1', kind: 'group', name: '一组', leadBotId: 'b1' }),
      getBot: () => ({ id: 'b1', model: 'deepseek-chat' }),
      listMessages: () => [
        { id: 'm0', authorType: 'user', status: 'done', text: '旧消息', createdAt: Date.now() - 5000 },
        { id: 'm1', authorType: 'user', status: 'done', text: '早上好', createdAt: Date.now() - 2000 },
        { id: 'm2', authorType: 'bot', status: 'done', text: '早！', createdAt: Date.now() - 1000 },
      ],
      lessonLibrary: () => [{ id: 'stale_1', status: 'candidate', updatedAt: oldAt }],
      updateLesson: (id, patch) => {
        if (patch?.status === 'archived') archivedIds.push(id);
        return { lesson: { id, status: patch.status } };
      },
      taskRuns: { listAll: () => ({ taskRuns: [] }) },
    },
    logFn: () => {},
  });

  const res = await reflector({ roomId: 'r1', sinceIndex: 0 });
  assert.deepEqual(res, { skipped: 'no-signal' });
  assert.equal(modelTouches, 0);
  assert.deepEqual(archivedIds, ['stale_1']);
});

await test('createLessonReflector.evaluateInjected：TaskRun 客观记账 & 低信号 skipped', async () => {
  const recorded = [];
  let modelTouches = 0;
  const now = Date.now();
  const baseStore = (tasks, msgs) => ({
    getRoom: () => ({ id: 'r1', kind: 'group', name: '一组' }),
    getBot: () => ({ id: 'b1', model: 'deepseek-chat' }),
    lessonLibrary: () => [{ id: 'les_1', cue: 'c', lesson: 'l', status: 'active' }],
    listMessages: () => msgs,
    recordLessonOutcomes: (items) => {
      recorded.push(...items);
      return { applied: items.length, ignored: [], decayed: [] };
    },
    taskRuns: { listAll: () => ({ taskRuns: tasks }) },
  });
  const runner = {
    config: { lessonReflect: true },
    resolveModel: () => {
      modelTouches++;
      return null;
    },
    model: null,
  };

  const r1 = createLessonReflector({
    runner,
    config: { lessonReflect: true },
    store: baseStore(
      [{ id: 'tr_1', origin: { roomId: 'r1' }, state: 'completed', updatedAt: now }],
      [{ id: 'm1', authorType: 'user', status: 'done', text: '嗯', createdAt: now }],
    ),
    logFn: () => {},
  });
  const out1 = await r1.evaluateInjected({
    roomId: 'r1',
    botId: 'b1',
    injected: { ids: ['les_1'], at: now - 1000, modelFamily: 'deepseek' },
  });
  assert.equal(out1.source, 'objective');
  assert.equal(out1.applied, 1);
  assert.equal(recorded[0].verdict, 'helped');
  assert.equal(recorded[0].source, 'objective');
  assert.equal(modelTouches, 0);

  const r2 = createLessonReflector({
    runner,
    config: { lessonReflect: true },
    store: baseStore([], [{ id: 'm2', authorType: 'user', status: 'done', text: '好的', createdAt: now }]),
    logFn: () => {},
  });
  const out2 = await r2.evaluateInjected({
    roomId: 'r1',
    botId: 'b1',
    injected: { ids: ['les_1'], at: now - 1000, modelFamily: 'deepseek' },
  });
  assert.deepEqual(out2, { skipped: 'low-signal' });
  assert.equal(modelTouches, 0);
});

await test('capabilityService.listLessons：自动归档超 14 天候选并返回最新列表', () => {
  const oldAt = Date.now() - CANDIDATE_TTL_MS - 5000;
  const lessons = [
    { id: 'c_old', status: 'candidate', updatedAt: oldAt },
    { id: 'c_new', status: 'candidate', updatedAt: Date.now() },
    { id: 'c_synth', status: 'candidate', updatedAt: 100 },
  ];
  const service = createCapabilityService({
    store: {
      lessonLibrary: () => lessons.map((l) => ({ ...l })),
      updateLesson: (id, patch) => {
        const hit = lessons.find((l) => l.id === id);
        if (hit) Object.assign(hit, patch);
        return { lesson: hit };
      },
    },
  });
  const result = service.listLessons();
  assert.equal(result.find((l) => l.id === 'c_old').status, 'archived');
  assert.equal(result.find((l) => l.id === 'c_new').status, 'candidate');
  assert.equal(result.find((l) => l.id === 'c_synth').status, 'candidate');
});

console.log(`\n${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

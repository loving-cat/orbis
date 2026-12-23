/**
 * 假 Bot 剧场：每个 Bot 的模型是一段剧本，存储、工具、执行器都是真的，不连网。
 *
 * 用来测"几个 Bot 同时干活会不会互相串"：谁先动、谁停在哪一步由剧本里的 `gate()` 决定，
 * 不靠 sleep 碰运气。用法见 `delegated-isolation.mjs`。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const model = { provider: 'fixture', id: 'fixture', contextWindow: 16000, maxTokens: 1000 };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const until = async (check, what, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(15)) if (await check()) return;
  assert.fail(`等不到：${what}`);
};
/** 一道门：`wait` 等着，`open()` 放行 */
export const gate = () => {
  let open;
  const wait = new Promise((r) => { open = r; });
  return { wait, open };
};

export async function openScriptedBots(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-${tag}-`));
  const wsDir = path.join(root, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  Object.assign(process.env, {
    HOME: root,
    PI_CODING_AGENT_DIR: path.join(root, 'agent'),
    ORBIS_HOME: path.join(root, 'data'),
    ORBIS_WORKSPACE: wsDir,
    ORBIS_PROBE: '0',
    ORBIS_LESSON_REFLECT: '0',
    ORBIS_TASK_INTAKE: '0',
    ORBIS_FULL_DUPLEX: '1',
  });
  fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
  globalThis.fetch = () => { throw new Error('test forbids network'); };

  const { store } = await import('../../src/store.js');
  const { PiRunner } = await import('../../src/pi-runner.js');
  const { buildCommonTools } = await import('../../src/tools.js');
  const { computeRoomUnread } = await import('../../src/unread.js');

  /** 每个 Bot 一段剧本。`me` 上的工具就是它在真实会话里用的那一套。 */
  const scripts = new Map();
  let calls = 0;

  function makeRunner({ duplex = true, attach = false, sideAnswer = '还在做' } = {}) {
    const runner = new PiRunner();
    runner.config = { ...runner.config, autoAttachImages: attach, autoAttachArtifacts: attach };
    runner.model = model;
    runner.modelRuntime = { completeSimple: () => assert.fail('test forbids completeSimple') };
    runner.memoryAutoDisabled = true;
    runner.fullDuplexEnabled = duplex;
    runner.__buildSession = async (roomId, botId, opts = {}) => {
      const bot = store.getBot(botId);
      const tools = buildCommonTools({ runner, roomId, botId, isMain: bot.role === 'main', laneKey: `${roomId}:${botId}` });
      let emit = () => {};
      let heard = gate();
      const me = {
        begin(text) {
          emit({ type: 'message_start', message: { role: 'assistant' } });
          if (text) emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
        },
        end(text) { emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } }); },
        say(text) { me.begin(text); me.end(text); },
        /** 跑一个工具：`work` 是它真正做的事，前后照真会话的样子发事件 */
        async run(toolName, args, work) {
          const toolCallId = `call_${++calls}`;
          emit({ type: 'tool_execution_start', toolCallId, toolName, args });
          const result = await work(toolCallId);
          emit({ type: 'tool_execution_end', toolCallId, toolName, isError: result?.isError === true });
          return result;
        },
        use: (toolName, args) => me.run(toolName, args,
          (id) => tools.find((t) => t.name === toolName).execute(id, args)),
        /** 画一张图落进工作目录，再单独发出来 */
        async sendImage(name, caption = name) {
          fs.writeFileSync(path.join(wsDir, name), `<svg xmlns="http://www.w3.org/2000/svg"><title>${name}</title></svg>`);
          assert.notEqual((await me.use('send_image', { path: name, caption })).isError, true);
        },
        /** 等到用户插的那句话送进会话 */
        heard: () => heard.wait,
      };
      return {
        bot,
        configurationCurrent: () => true,
        session: {
          model,
          subscribe(fn) { emit = fn; return () => { emit = () => {}; }; },
          dispose() {},
          async abort() {},
          // 和真会话一样先排队：等服务端把用户那句话落好、气泡安置完，模型才看到它
          async steer(text) { const now = heard; heard = gate(); setTimeout(() => now.open(text), 30); return 'steered'; },
          // 旁路问答走另一条轨：Bot 在忙时用户问一句，由它回答
          async prompt(text) { return opts.talkLane ? me.say(sideAnswer) : scripts.get(botId)(me, text); },
        },
      };
    };
    return runner;
  }

  let count = 0;
  /** 造一个 Bot 和它的私聊 */
  function hire(name, script = null) {
    const bot = store.createBot({ name: `${name}${++count}`, persona: '认真' });
    if (script) scripts.set(bot.id, script);
    return { ...bot, dm: store.ensureDm(bot.id).id };
  }
  /** 让主控按这段剧本跑 */
  function chief(script) {
    const bot = store.mainBot();
    scripts.set(bot.id, script);
    return { ...bot, dm: store.ensureDm(bot.id).id };
  }

  const all = (who) => store.listMessages(who.dm, { limit: 400 });
  const results = [];
  return {
    wsDir, store, makeRunner, hire, chief, all,
    ask: (runner, who, text = '开始') => runner.run(who.dm, who.id, text),
    names: (messages) => messages.flatMap((m) => (m.attachments ?? []).map((a) => a.name)),
    /** 用户在 App 里看得到的气泡：不含折叠的进度，也不含已经搬走的 */
    shown: (who) => all(who).filter((m) => m.meta?.internal !== true && m.meta?.progress !== true && m.kind !== 'ref'),
    unread: (who) => computeRoomUnread(store.getRoom(who.dm), all(who)),
    async test(name, fn) {
      try {
        await fn();
        results.push({ name, ok: true });
      } catch (err) {
        results.push({ name, ok: false, err: err?.stack || err?.message || String(err) });
      }
    },
    finish() {
      const failed = results.filter((r) => !r.ok);
      for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err}`}`);
      console.log(`${results.length - failed.length}/${results.length} 通过`);
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows 上句柄还没放开 */ }
      process.exit(failed.length ? 1 : 0);
    },
  };
}

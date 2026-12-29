/**
 * 纯单测统一入口（不需要起服务端、不需要网络）。
 *   node tests/all.mjs
 *
 * 集成测试（smoke/org/steer/attach）需要先起服务端，单独跑：见 README。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TESTS = [
  'model-config',
  'bot-rename-sync',
  'model-thinking',
  'models-route-thinking',
  'eval-prompt-ablation',
  'version',
  'pi-args',
  'console-inherit',
  'closing-turn',
  'transcript-budget',
  'skills',
  'lessons',
  'chief-summary',
  'chief-summary-flow',
  'task-runtime-chief-summary',
  'lessons-sim-lite',
  'lesson-injection',
  'lesson-reflect',
  'lesson-signals',
  'lessons-invariants',
  'site-draft',
  'merge-messages',
  'local-capabilities',
  'mcp',
  'mcp-capability',
  'ego-browser',
  'attachment-delete',
  'relay-safety',
  'boot-failure',
  'sites',
  'secrets',
  'retry-policy',
  'retry-transient',
  'update-check',
  'update-checker',
  'session-resources',
  'relay-frames',
  'unit',
  'tasks',
  'task-projection',
  'auth-device-token',
  'credential-target-reuse',
  'task-plan-tool',
  'task-supervisor',
  'task-next-action',
  'task-commands',
  'task-budget',
  'task-reduce',
  'run-managed-attempt',
  'task-controls',
  'task-dept-visibility',
  'task-file-claims',
  'task-claim-admission',
  'capabilities',
  'exec-mode',
  'reclamation',
  'desktop-lease',
  'desktop-takeover',
  'desktop-input',
  'desktop-input-mac',
  'desktop-tools',
  'overrides',
  'action-catalog',
  'template-grants',
  'grants',
  'grant-task-isolation',
  'desktop-observe',
  'http-admin',
  'extensions/manifest',
  'extensions/install',
  'extensions/registry',
  'action-contract',
  'extension-center',
  'extension-cards',
  'extension-cli',
  'extension-history',
  'extension-actions',
  'extension-approvals',
  'extension-host',
  'extension-lifecycle',
  'extension-timeout',
  'extension-tools',
  'extension-api',
  'extension-routes',
  'extension-runtime',
  'extension-session',
  'extension-offline',
  'extension-boot',
  'extension-snapshot-retention',
  'extensions/package-lifecycle',
  'extension-ledger-io',
  'extension-startup',
  'space-registry',
  'space-registry-io',
  'space-commit',
  'space-workspace',
  'space-protection',
  'space-shutdown',
  'killed-right-after',
  'stopped-halfway',
  'spoken-stays',
  'space-lifecycle',
  'space-recovery',
  'space-gateway',
  'space-sharing',
  'space-scope',
  'space-isolation',
  'space-extensions',
  'bot-copy',
  'space-copy',
  'git-ops',
  'confirm',
  'git-push-flow',
  'admin-view',
  'security-p0',
  'security-shell',
  'mcp-tool-registry',
  'mcp-session',
  'mcp-hook',
  'mcp-transport',
  'mcp-verify',
  'mcp-attach-keeps-memory',
  'mcp-presets',
  'reply-bot-guard',
  'dm-greeting',
  'session-signature',
  'automations',
  'uploads',
  'approvals',
  'hooks',
  'shell-policy',
  'shell-bypass-regress',
  'policy-hook',
  'provider-updates',
  'http-health',
  'readonly-regress',
  'role-tools',
  // 上游原始 DSML 工具调用泄露：识别/剥离/流式遮罩/解析/挽救（纯逻辑 + 薄代理）
  'raw-tool-call',
  'privacy-text',
  'privacy-runtime',
  'private-login',
  'login-ego',
  'private-login-tool',
  'privacy-history',
  // DSML 三条隐性缺陷回归：扩展注册形状 / 流式闭合反吐 / 跨 invoke 参数边界
  'dsml-rescue-regression',
  'reactions',
  'group-delegation',
  'unread',
  'memory-edit',
  'memory-persistence',
  'group-mode',
  'artifact-dedup',
  'shells',
  'child-env-typed',
  'local-nonce',
  'sandbox',
  'sandbox-win',
  'change-watch',
  'artifacts',
  'dm',
  'progress-senders',
  'progress-flow',
  'ask-guard',
  'ask-card',
  'auth',
  'discovery',
  'pair-request',
  'tls',
  'pair-request-http',
  'device-revoke',
  'disk',
  'room-lock',
  'group-cursor',
  'group-limits-migration',
  'abort-placeholder',
  'reap-orphan-streaming',
  // 孤儿文件清理（orbis prune-orphans）：默认预览、apply 挪进备份、有引用的不碰
  'prune-orphans',
  'data-migration',
  'server-mode',
  'model-health',
  'net-guard',
  'research-browser-tools',
  'browser-attach',
  'security-regress',
  'relay-openstream',
  'ssrf-regress',
  'secrets-regress',
  'local-csrf',
  'mcp-credential-target',
  'render-html',
  'startup-light',
  'memory-policy',
  'memory-prompt',
  'memory-digest',
  'memory-sanitize',
  'policy-version',
  'policy-change',
  'run-slots',
  'compact-retry',
  'decision-router',
  'model-recommend',
  'decision-settings',
  'model-health-forget',
  'circuit-breaker',
  'model-endpoints',
  'model-store-isolation',
  'decision-mode',
  'skills-once',
  'skills-compaction-reset',
  'compact-threshold',
  'context-overhead',
  'onboarding',
  'onboarding-route',
  'desktop-island',
  'desktop-island-win',
  'desktop-island-tools',
  'grant-context',
  'desktop-settings-route',
  'island-login',
  'repo-trust',
  'task-grant-reclaim',
  'repo-lock',
  'grant-request',
  'grant-reconcile',
  'delegated-delivery',
  'delegated-isolation',
  'delegated-turn',
  'delegated-visibility',
  'output-ownership',
  'managed-output',
  'worktree-writes',
  'write-log',
  'shared-workspace',
  'room-activity',
  'preferences',
  'grant-generation',
  'headless-browser',
  'duplex-router',
  'live-work-snapshot',
  'full-duplex',
  'stop-intent',
  'stop-work',
  'idle-group',
  'clone-typing',
  'group-queue-restart',
  'duplex-turn-exit',
  'group-busy-routing',
  'work-intent',
  'mixed-request',
  'side-questions',
  'ask-answers',
  'live-view',
  'kept-supplement',
  'supplement-restart',
  'group-amend',
  'group-amend-routing',
  'dm-blackhole',
  'abort-and-hello-typing',
  'session-append-array',
  'real-sdk-lanes',
  'jarvis-mode',
  'sdk-runtime',
  'sdk-errors',
  'sdk-lifecycle',
  'sdk-injection',
  'sdk-examples',
  'sdk-session-format',
  'sdk-session-isolation',
  'audit-query',
  'department-preview',
  'migrate-home',
  'pending-migration',
  'state-guard',
  'state-recovery',
  'config-no-dirs',
  'turn-step-settle',
  'group-round-dispatch',
  'compaction-wait',
  'diagnostics-log',
  'group-stream-order',
  'talk-failure-diagnostics',
  'user-dirs',
  'storage-retention',
  'storage-housekeeping',
  'sdk-contract',
  'brand',
  'brand-deprecation',
  'task-title',
  'tasks/legacy-task-migration',
  'opening-reply',
  // 私聊开场：弹完卡片就停，用户开口才动手（真服务 + 假模型）
  'opening-turn',
  // 开新会话（清记忆）：重启之后清也要真的忘掉
  'new-session-forgets',
  'pass-marker',
  'model-failure-hint',
  'runner-modular',
  'task-admission',
  'task-request-gate',
  'task-verification',
  'claim-match',
  'claimed-artifacts',
  'task-critic-delivery',
  'task-closing',
  'task-chat-restart',
  'task-result',
  'task-service',
  'task-http',
  'sdk-task-lifecycle',
  'task-run-store',
  'task-run-query',
  'task-scan-integrity',
  'task-scan-guard',
  'task-transport',
  'task-intake-e2e',
  // 长任务：分段续跑、续跑守卫、两档停滞、默认自主
  'turn-continuation',
  'hard-cap-tools',
  'sent-attachments-dedup',
  'ws-presence',
  'ws-stream-throttle',
  'message-payload',
  'long-task-turn',
  'long-task-supervisor',
  'long-task-parallel',
  // 排期唤醒不许被墙钟回拨吞掉（v2.1.1 ubuntu CI 红：静死）
  'task-clock-step',
  'long-task-guardrails',
  // 受控子任务 DAG（dependsOn + checkpoint）与根任务共享黑板（2.0 集群 C1）
  'long-task-dag-blackboard',
  // 独立评审 / 质检回路（2.0 集群 C2）
  'long-task-critic',
  'task-critic-verdict',
  // 评审回复的 25 种写法全部读对，前后矛盾的仍然拒绝
  'task-critic-reply',
  // 同角色临时分身 + 任务难度模型分档（2.0 集群 C3）
  'long-task-clone-tier',
  // 并发编码的 Git worktree 隔离与合入（2.0 集群 C4）
  'long-task-worktree',
  // 集群全景投影 + 候选经验通知（2.0 集群 C5）
  'long-task-waterfall-lessons',
  // v2.1.2 安全与稳定性加固（MCP/沙箱、软链接逃逸、抓取上限、队列有界、口令脱敏）
  'v212-hardening',
  // 长度上限截断止血 + 高水位压缩补盲 + 小窗口技能预算（真机 3b）
  'turn-length-truncation',
  // 技能注入真的接线（复审 P0：skillBudget 未声明导致静默 ReferenceError）
  'skill-injection-live',
  // 熔断按模型隔离：404 一次即熔断 / 同组不连坐 / C2-C3 选模（GA 接入层）
  'model-breaker-scope',
  // 接单假设折叠 / ask_user 默认不阻塞 / 群聊续段
  'task-intake-assumptions',
  'ask-user-default',
  'group-continuation',
  'continuation-baseline',
  // 上游故障不丢活：分钟级退避续派 / 可恢复阻塞 / 重启审计续跑
  'group-retry',
  'long-task-upstream',
  'long-task-failfast',
  'long-task-restart',
  // 运行统计埋点 + 只读性能报告（SPEC-PERF-V1 M1-b）
  'perf-report',
  // 上下文构成报告：投影 / 构成分桶 / 重复注入 / 工具重复执行 / 回放思考计费回归
  'context-report',
  // 会话加载器：上下文文件只认工作区与 worktree，不读宿主个人 AGENTS.md
  'session-loader',
  // 群聊团队记忆一群一份：共用 / 回退 / 一次性提升 / 全群重载 / 单飞
  'memory-team',
  // 上下文卫生钩子：收起旧输出 / 数据块去重 / 思考裁剪 / 双口径估算 / 会话态技能去重
  'context-hygiene',
  // 房间安静后的后台压缩：零竞态 / 私聊让路 / 回合前阈值不变
  'idle-compaction',
  // 长对话整条链路：窗口填大 / 换小模型 / 一次贴太多 / 照片太多，都不能卡死
  'long-chat',
  'message-archive',
  // 旁观成员回归补课：内存缺口 / 保留首缺口 / 过滤内部讨论 / 群提示词装饰
  'bystander-catchup',
  // Windows 桌面助手（SPEC-PERF-V1 P1-2 阶段 A）：契约 + 回退
  'desktop-helper-win',
  // 流式期间不重写 state.json（SPEC-PERF-V1 §8 / P2-4）
  'store-state-dirty',
  // 模型组探测：三协议 / /v1 自动补全 / 1-token 真鉴权 / SSRF 拦截
  'model-probe',
  'write-json-atomic',
];

/** node:test 里值得进日志的行：哪个用例红了、为什么、实际值和期望值。 */
const FAILED_LINE = /^\s*(?:not ok \d|✖ |error: |expected: |actual: |\w*Error(?: \[\w+\])?: )/;

/** 同时跑几个文件。每个文件自己一个进程，有的还会再起几个服务，所以只占一半的核。 */
const LANES = Math.max(2, Math.floor(os.availableParallelism() / 2));
/** 一个文件最多跑这么久，卡住的按红算，别的照样跑完。 */
const LIMIT_MS = 5 * 60_000;

/** 这一轮用自己的临时目录，跑完整个删掉，用例没删的也不会留下。每个文件的数据目录也在里面，不碰本机真的那份。 */
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-tests-'));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = TEMP;

const run = (name) => new Promise((resolve) => {
  const child = spawn(process.execPath, [`tests/${name}.mjs`], { env: { ...process.env, ORBIS_HOME: path.join(TEMP, `home-${name}`) }, timeout: LIMIT_MS, killSignal: 'SIGKILL' });
  const out = { stdout: '', stderr: '' };
  for (const key of Object.keys(out)) child[key].setEncoding('utf8').on('data', (text) => { out[key] += text; });
  child.stdin.end();
  // 它起的程序可能还占着输出管道，它自己退出后最多再等 2 秒
  child.once('exit', () => setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 2000).unref());
  child.once('close', (code, signal) => resolve({ ok: code === 0, signal, ...out }));
});

function report(name, { ok, signal, stdout, stderr }, seconds) {
  const lines = stdout.split(/\r?\n/);
  const tail = signal ? `被 ${signal} 停掉` : lines.map((line) => line.trimEnd()).filter(Boolean).pop() ?? '';
  console.log(`${ok ? '✓' : '✗'} ${name.padEnd(16)} ${tail}（${seconds} 秒）`);
  if (ok) return;
  // 把子文件里红的用例打出来：CI 日志只留最后一行的话，
  // 根本看不出是哪一个用例红的（排查一次要重跑一轮）。
  // 自己写的 runner 用 ✗。node:test 的写法随 Node 版本变：22 是 not ok 和 error 行，24 是 ✖ 和 Error 行。
  const detail = lines
    .filter((line, i) => (line.includes('✗') && !line.includes('通过'))
      || FAILED_LINE.test(line) || (lines[i - 1] ?? '').endsWith('error: |-'))
    .slice(0, 24);
  if (detail.length) console.log(detail.map((line) => `    ${line.trim()}`).join('\n'));
  if (stderr.trim()) console.log(stderr.trim().split(/\r?\n/).slice(-3).join('\n'));
}

// 跑完一个就打一行，整轮超时的时候也看得出停在哪
console.log(`${TESTS.length} 个测试文件，同时跑 ${LANES} 个`);
const waiting = TESTS.values();
const failed = [];
await Promise.all(Array.from({ length: LANES }, async () => {
  for (const name of waiting) {
    const started = performance.now();
    const result = await run(name);
    if (!result.ok) failed.push(name);
    report(name, result, Math.round((performance.now() - started) / 1000));
  }
}));
try {
  fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
} catch (err) {
  console.log(`临时目录没删干净：${TEMP}（${err.code}）`);
}
console.log(`\n${TESTS.length - failed.length}/${TESTS.length} 个测试文件通过${failed.length ? `，没过的：${failed.join('、')}` : ''}`);
process.exitCode = failed.length ? 1 : 0;

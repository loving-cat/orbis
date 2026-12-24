/** 启动时打印在控制台的说明：目录、模型，以及手机怎么连。 */
import { config, describeConfig } from '../config.js';
import { lanAddresses } from '../pairing.js';

export function banner(pairing, runner) {
  const c = describeConfig();
  const lines = [
    '',
    '  ┌───────────────────────────────────────────────┐',
    '  │               Orbis   server                 │',
    '  └───────────────────────────────────────────────┘',
    `  工作目录   ${c.workspace}`,
    `  数据目录   ${c.dataDir}`,
    `  模型       ${runner.modelLabel() ?? '(无)'}    思考 ${c.thinking}`,
    `  工具       ${c.tools}`,
    '',
  ];
  if (c.migratedFrom) {
    lines.push(
      `  ★ 数据已从旧位置搬过来：${c.migratedFrom}`,
      '    搬的是会话、消息、附件和配置；bot 的工作目录（workspace）没搬，还在旧位置。',
      '    旧目录原样保留。里面有要留的文件，先拷出来再删。',
      '',
    );
  }
  console.log(lines.join('\n'));

  if (config.staticToken) {
    console.log('  ★ 已配置固定 token（ORBIS_TOKEN），手机端直接填这个 token 即可');
    console.log(
      config.trustLocal
        ? '  ⚠ 本机请求仍免 token（ORBIS_TRUST_LOCAL=1）：经反向代理进来的请求会被当成本机，公网部署不要这样设\n'
        : '  服务器模式：所有请求（包括本机）都要带 token\n',
    );
    return;
  }

  if (!pairing) return; // 空间子进程不直接连手机
  const snap = pairing.snapshot();
  console.log('  ┌─ 手机连接 ────────────────────────────────────┐');
  console.log('  │  在 Orbis App 的配对页填下面这两项               │');
  console.log('  └───────────────────────────────────────────────┘');
  console.log(`  有效地址   ${snap.url}`);
  for (const { name, address } of lanAddresses()) {
    console.log(`             http://${address}:${config.port}      (${name})`);
  }
  console.log(`  配对码     ${snap.code}   （${Math.round(config.pairTtlMs / 60000)} 分钟轮换）`);
  console.log(`  网页版     ${snap.url}/pair     ← 手机上不想手输地址就开这个`);
  console.log('');
}

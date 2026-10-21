/**
 * e2e-vision-probe.ts — 视觉 MCP × deepseek 系列模型对接探针（Electron main 环境）。
 *
 * 覆盖（真实 MiniMax 转写 + 各引擎真实 modelId 触发行为）：
 *  1. 视觉模型真实转写一张测试图（识图质量）；
 *  2. transcribeForModel 对 codex/opencode/omp-rpc/claude 的 deepseek modelId
 *     触发行为（transcribed 字段）—— 复现 claude 别名不命中；
 *  3. 各引擎主动 MCP 工具注入面（view_image 是否可用）的静态判定。
 *
 * 运行（esbuild 打包后用 electron 执行）：
 *   npx esbuild scripts/e2e-vision-probe.ts --bundle --format=esm --platform=node \
 *     --external:electron --alias:@shared=./src/shared --outfile=.dev/workdir/e2e-vision-probe.mjs
 *   ./node_modules/.bin/electron .dev/workdir/e2e-vision-probe.mjs
 */
import { app } from 'electron';
import { existsSync } from 'node:fs';

import { SettingsStore } from '../src/main/config/settings';
import { VisionService } from '../src/main/vision/VisionService';
import { transcribeForModel } from '../src/main/engine/visionBridge';
import { resolveClaudeActualModelId } from '../src/main/engine/claude/resolveClaude';

const USERDATA = 'C:/Users/user/AppData/Roaming/CyberSlots';
const TEST_IMG = 'C:/Users/user/AppData/Roaming/CyberSlots/pasted/008ce467-e64c-4f5a-83f0-29b9bcb5143b.png';

async function main(): Promise<void> {
  app.setPath('userData', USERDATA);
  await app.whenReady();

  const settings = new SettingsStore();
  const vision = new VisionService(settings);
  const cfg = settings.get().vision;

  console.log(`视觉配置: enabled=${cfg.enabled} model=${cfg.model} baseUrl=${cfg.baseUrl}`);
  console.log(`targets: ${cfg.targets.map((t) => `${t.engine}:[${t.models.join(',')}]`).join('  ')}`);
  console.log('');

  if (!existsSync(TEST_IMG)) {
    console.error(`测试图不存在: ${TEST_IMG}`);
    return;
  }

  // 1. 真实 MiniMax 转写（识图质量）
  console.log('=== 1. 视觉模型真实转写 ===');
  try {
    const desc = await vision.describeImagePath(TEST_IMG);
    console.log(`转写成功（${desc.length} 字）：`);
    console.log(desc.slice(0, 400));
  } catch (err) {
    console.error('转写失败:', err instanceof Error ? err.message : err);
  }
  console.log('');

  // 2. transcribeForModel 各引擎 deepseek modelId 触发行为
  console.log('=== 2. 各引擎 deepseek modelId 触发行为（transcribed 字段）===');
  const cases: Array<[string, string, string]> = [
    ['codex', 'deepseek-v4-flash', '裸 slug'],
    ['codex', 'deepseek-v4-pro', '裸 slug'],
    ['opencode', 'gateway/deepseek-v4', 'provider 前缀'],
    ['opencode', 'ai-server/deepseek-v4-flash', 'provider 前缀'],
    ['omp-rpc', 'ai-server/deepseek-v4-pro', 'provider 前缀'],
    ['omp-rpc', 'trae/DeepSeek-V4-Flash', 'provider 前缀(大写)'],
    ['claude', 'sonnet', '别名槽位(实际映射 deepseek-v4-pro)'],
    ['claude', 'haiku', '别名槽位(实际映射 deepseek-v4-flash)'],
  ];
  for (const [engine, modelId, note] of cases) {
    // claude 修复：别名解析为实际模型名（SessionManager.visionModelId 逻辑）
    const effective = engine === 'claude' ? resolveClaudeActualModelId(modelId) : modelId;
    const r = await transcribeForModel(cfg, engine as never, effective, '看看这张图', [TEST_IMG], vision);
    const show = effective === modelId ? modelId : `${modelId}→${effective}`;
    console.log(`  ${engine.padEnd(9)} ${show} [${note}] -> transcribed=${r.transcribed} failed=${r.failed}`);
    if (r.transcribed) {
      const head = r.text.slice(r.text.indexOf('】') + 1, r.text.indexOf('】') + 80).trim();
      console.log(`      └ 注入描述开头: ${head}`);
    }
  }
  console.log('');

  // 3. MCP 注入面静态判定（view_image 是否可用）
  console.log('=== 3. 各引擎 MCP 注入面（主动 view_image 可用性）===');
  const surface: Record<string, string> = {
    codex: '有（codexConfigArgs）',
    kimi: '有（ACP；KAP 无）',
    opencode: '无（logDegraded，只能自动转写）',
    'omp-rpc': '有（host tools 桥）',
    claude: '有（claudeMcpConfigPath）',
  };
  for (const [engine, s] of Object.entries(surface)) {
    console.log(`  ${engine.padEnd(9)} ${s}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

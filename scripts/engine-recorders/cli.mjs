/**
 * engine-wire-recorder CLI 参数解析与用法说明。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  DEFAULT_SCENARIO,
  ENGINE_NAMES,
  EngineWireRecorderError,
  ROOT,
  RecorderErrorCode,
  engineDefaults,
} from './constants.mjs';

export const DEFAULT_BATCH_SCENARIOS = Object.freeze([
  'basic-turn',
  'edit',
  'shell',
  'shell-error',
  'question',
  'question-multi',
  'approval',
  'cancel',
  'steer',
  'subagent',
]);

function takeValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, `${flag} 需要一个值`);
  }
  return value;
}

export function createCliHelpers({ scenarioDefinitions, scenarioNames, defaultScenarioPrompt }) {
  function parseArgs(argv) {
    const args = {
      selftest: false,
      checkBundle: false,
      preflight: false,
      skipPreflight: false,
      help: false,
      force: false,
      keepWire: false,
      useRealHome: false,
      isolatedHome: false,
      sawUseRealHome: false,
      sawIsolatedHome: false,
      engine: undefined,
      scenario: DEFAULT_SCENARIO,
      sawScenario: false,
      scenarios: undefined,
      resumeDir: undefined,
      retry: 0,
      output: undefined,
      prompt: undefined,
      engineVersion: undefined,
      protocolGen: undefined,
      description: undefined,
      modelId: undefined,
      switchModelId: undefined,
      effort: undefined,
      systemPrompt: undefined,
      antigravitySlot: undefined,
      cwd: undefined,
      cwdExplicit: false,
      idleTimeoutSec: undefined,
      settleAfterTurnSec: undefined,
      configProfile: 'probe-default',
    };
    for (let i = 0; i < argv.length; i += 1) {
      const flag = argv[i];
      switch (flag) {
        case '--selftest':
          args.selftest = true;
          break;
        case '--check-bundle':
          args.checkBundle = true;
          break;
        case '--preflight':
          args.preflight = true;
          break;
        case '--skip-preflight':
          args.skipPreflight = true;
          break;
        case '--help':
        case '-h':
          args.help = true;
          break;
        case '--keep-wire':
          args.keepWire = true;
          break;
        case '--force':
          args.force = true;
          break;
        case '--use-real-home':
          args.useRealHome = true;
          args.sawUseRealHome = true;
          break;
        case '--isolated-home':
          args.isolatedHome = true;
          args.sawIsolatedHome = true;
          break;
        case '--engine':
          args.engine = takeValue(argv, i, flag);
          i += 1;
          break;
        case '--scenario':
          args.scenario = takeValue(argv, i, flag);
          args.sawScenario = true;
          i += 1;
          break;
        case '--scenarios': {
          const raw = takeValue(argv, i, flag);
          const list = raw
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean);
          if (list.length === 0) {
            throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, '--scenarios 至少包含一个场景名');
          }
          args.scenarios = [...new Set(list)];
          i += 1;
          break;
        }
        case '--resume-dir':
          args.resumeDir = resolve(process.cwd(), takeValue(argv, i, flag));
          i += 1;
          break;
        case '--retry': {
          const raw = takeValue(argv, i, flag);
          const count = Number(raw);
          if (!Number.isInteger(count) || count < 0) {
            throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, '--retry 必须是非负整数');
          }
          args.retry = count;
          i += 1;
          break;
        }
        case '--output':
          args.output = takeValue(argv, i, flag);
          i += 1;
          break;
        case '--prompt':
          args.prompt = takeValue(argv, i, flag);
          i += 1;
          break;
        case '--prompt-file': {
          const file = takeValue(argv, i, flag);
          if (args.prompt !== undefined) {
            throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, '--prompt 与 --prompt-file 只能给一个');
          }
          try {
            args.prompt = readFileSync(file, 'utf8');
          } catch (error) {
            throw new EngineWireRecorderError(
              RecorderErrorCode.BAD_ARGS,
              `--prompt-file 读不到：${file}（${error instanceof Error ? error.message : String(error)}）`,
            );
          }
          i += 1;
          break;
        }
        case '--engine-version':
          args.engineVersion = takeValue(argv, i, flag);
          i += 1;
          break;
        case '--protocol-gen':
          args.protocolGen = takeValue(argv, i, flag);
          i += 1;
          break;
        case '--description':
          args.description = takeValue(argv, i, flag);
          i += 1;
          break;
        case '--model-id': {
          const modelId = takeValue(argv, i, flag).trim();
          if (!modelId) {
            throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, '--model-id 不能为空');
          }
          args.modelId = modelId;
          i += 1;
          break;
        }
        case '--switch-model-id': {
          const switchModelId = takeValue(argv, i, flag).trim();
          if (!switchModelId) {
            throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, '--switch-model-id 不能为空');
          }
          args.switchModelId = switchModelId;
          i += 1;
          break;
        }
        case '--effort':
          args.effort = takeValue(argv, i, flag);
          i += 1;
          break;
        case '--system-prompt':
          args.systemPrompt = takeValue(argv, i, flag);
          i += 1;
          break;
        case '--antigravity-slot': {
          const slot = Number(takeValue(argv, i, flag));
          if (!Number.isInteger(slot) || slot <= 0) {
            throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, '--antigravity-slot 必须是正整数');
          }
          args.antigravitySlot = slot;
          i += 1;
          break;
        }
        case '--cwd':
          args.cwd = takeValue(argv, i, flag);
          i += 1;
          break;
        case '--config-profile': {
          const profile = takeValue(argv, i, flag);
          if (!/^[a-z][a-z0-9-]*$/.test(profile)) {
            throw new EngineWireRecorderError(
              RecorderErrorCode.BAD_ARGS,
              '--config-profile 必须是 kebab-case 标识（如 probe-default / permission-ask）',
            );
          }
          args.configProfile = profile;
          i += 1;
          break;
        }
        case '--idle-timeout': {
          const seconds = Number(takeValue(argv, i, flag));
          if (!Number.isFinite(seconds) || seconds <= 0) {
            throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, '--idle-timeout 必须是正数秒');
          }
          args.idleTimeoutSec = seconds;
          i += 1;
          break;
        }
        case '--settle-after-turn': {
          const seconds = Number(takeValue(argv, i, flag));
          if (!Number.isFinite(seconds) || seconds < 0) {
            throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, '--settle-after-turn 必须是非负数秒');
          }
          args.settleAfterTurnSec = seconds;
          i += 1;
          break;
        }
        default:
          throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, `未知参数：${flag}`);
      }
    }
    if (args.selftest || args.checkBundle || args.help) return args;
    if (!args.engine) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.BAD_ARGS,
        `缺少 --engine ${ENGINE_NAMES.join('|')}`,
      );
    }
    engineDefaults(args.engine);
    if (args.sawUseRealHome && args.sawIsolatedHome) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.BAD_ARGS,
        '--use-real-home 与 --isolated-home 互斥（默认已是 real-home）',
      );
    }
    if (args.resumeDir !== undefined && args.output !== undefined) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.BAD_ARGS,
        '--resume-dir 与 --output 互斥（--resume-dir 按 <dir>/<scenario> 组织输出）',
      );
    }
    if (
      args.switchModelId !== undefined &&
      args.modelId !== undefined &&
      args.switchModelId.trim() === args.modelId.trim()
    ) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.BAD_ARGS,
        `--switch-model-id 不能与 --model-id 相同（收到 ${args.switchModelId}），无法区分热切是否生效`,
      );
    }
    const validateScenario = (name) => {
      if (name === '.' || name === '..') {
        throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, `--scenario 不能是 '.' 或 '..'`);
      }
      if (!scenarioNames.includes(name) || !scenarioDefinitions[name]) {
        throw new EngineWireRecorderError(
          RecorderErrorCode.BAD_ARGS,
          `--scenario 只能是 ${scenarioNames.join(' / ')}，收到：${name}`,
        );
      }
    };
    validateScenario(args.scenario);
    if (args.scenarios !== undefined) {
      for (const s of args.scenarios) validateScenario(s);
    } else if (args.resumeDir !== undefined) {
      args.scenarios = args.sawScenario ? [args.scenario] : [...DEFAULT_BATCH_SCENARIOS];
    }
    const effectiveScenarios = args.scenarios ?? [args.scenario];
    if (effectiveScenarios.includes('model-hot-switch') && !args.switchModelId) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.BAD_ARGS,
        'model-hot-switch: 必须显式传入 --switch-model-id <目标模型>（且不同于初始模型）',
      );
    }
    args.prompt = args.prompt ?? defaultScenarioPrompt(args.scenario, args.engine);
    if (args.output === undefined) {
      args.output = join(ROOT, 'test', 'snapshots', args.engine, args.scenario);
    } else {
      args.output = resolve(process.cwd(), args.output);
    }
    if (args.cwd) {
      args.cwd = resolve(process.cwd(), args.cwd);
      args.cwdExplicit = true;
    }
    if (args.configProfile !== 'probe-default' && args.engine !== 'opencode') {
      throw new EngineWireRecorderError(
        RecorderErrorCode.BAD_ARGS,
        `--config-profile ${args.configProfile} 目前只对 opencode 实现（其它引擎没有对应的注入缝，不能谎报配置档）`,
      );
    }
    return args;
  }

  function usage() {
    return [
      '用法：',
      `  node scripts/engine-wire-recorder.mjs --engine ${ENGINE_NAMES.join('|')} --scenario ${scenarioNames.join('|')} \\`,
      '    [--output test/snapshots/<engine>/<scenario>] [--prompt <text>]',
      '    [--engine-version <v>] [--protocol-gen <id>] [--description <text>] [--model-id <id>] [--switch-model-id <id>]',
      '    [--effort <档>] [--system-prompt <text>] [--antigravity-slot <n>] [--cwd <dir>] [--isolated-home] [--use-real-home] [--force] [--keep-wire]',
      '    [--idle-timeout <秒>] [--settle-after-turn <秒>] [--retry <n>] [--skip-preflight]',
      '  node scripts/engine-wire-recorder.mjs --engine <id> --preflight [--model-id <id>]',
      '  node scripts/engine-wire-recorder.mjs --engine <id> --resume-dir <dir> [--scenarios s1,s2] [--retry <n>] [--force]',
      '  node scripts/engine-wire-recorder.mjs --selftest',
      '  node scripts/engine-wire-recorder.mjs --check-bundle   # 只验证 bundle 构建/导入，不启动引擎',
      '',
      '通道：http / ws / rpc / proc（proc = stdio 子进程；out = 适配器写 stdin，in = 读 stdout）。',
      '注意：本命令会启动真实引擎、创建真实会话并调用模型，产生真实 token 用量与费用。',
      '默认 home=real（让 CLI 正常读自己的凭据）但绝不 adopt 用户正在跑的 KAP server；',
      'kimi 强制自有 spawn，录制结束自行 stop；cwd 默认临时目录，--cwd 才用真实工作区。',
      '--isolated-home 使用完全临时 home（可能没有凭据，需自行完成引擎登录/config）。',
      '--use-real-home 保留兼容（默认已是 real-home），与 --isolated-home 互斥。',
      `场景默认 prompt：${scenarioNames.join(' / ')}；--prompt 可覆盖（dsh 的 approval 默认走沙箱提权）。`,
      '录制是显式手动通道；默认不写 expected.json、不后台运行。',
      '--preflight：只核验 CLI 二进制、版本探测与配置健康度，不发起真实模型对话。',
      '--retry <n>：单场景遇到可重试故障时最多重试 N 次；缺失 CLI / 凭据失败 / BAD_ARGS 等不重试。',
      '--resume-dir <dir>：批量断续录目录，已通过（recorded + 非空 wire）的场景自动跳过（除非 --force）。',
      '已有 snapshot.json / wire.jsonl / expected.json 一律拒绝覆盖，需显式 --force。',
      '--keep-wire：断言失败时仍把现场写到 wire.failed.jsonl（排障通道；成功路径不受影响，',
      '  绝不把失败录制伪装成 recorded 证据）。engine-doctor 同名开关会一路透传到本命令。',
      '--idle-timeout：多久没任何协议帧就判「引擎无响应」并中止（默认 240s）。',
      '--effort：思考档（低/中/高，按引擎值域原样下发；同时用于适配器启动参数与 prompt）。',
      '--settle-after-turn：回合结算后再观察 N 秒（默认 0.5s）—— 给「后台任务在回合结束后',
      '  才通知」的引擎留窗口（agy 的转录通知属于这类）。',
    ].join('\n');
  }

  return { parseArgs, usage };
}

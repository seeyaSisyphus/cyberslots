#!/usr/bin/env node
/**
 * engine-wire-recorder — 九引擎本机脱敏 wire 录制编排器。
 *
 * 公共子模块拆分于 `scripts/engine-recorders/`（constants / sanitizer / taps /
 * bundle / observer / engines / cli / selftest）；本文件持有场景定义 SSOT、Pre-flight
 * 健康校验、单场景重试与 `--resume-dir` 断点续录编排，并重导出全部既有公开 API。
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  buildRecorderBundle,
  checkRecorderBundle,
  createBundleTempRoot,
} from './engine-recorders/bundle.mjs';
import { createCliHelpers } from './engine-recorders/cli.mjs';
import {
  CANCEL_STATES,
  ENGINE_NAMES,
  EngineWireRecorderError,
  REQUIRED_CHANNELS,
  REQUIRED_CHANNEL_DIRECTIONS,
  RecorderErrorCode,
  SANITIZER_POLICY,
  STATUSLESS_FAILURE_ENGINES,
  TRAILING_SETTLE_MS,
  WIRE_CHANNELS,
  assertOutputWritable,
  assertRequiredChannels,
  atomicWriteFile,
  engineDefaults,
  hasRecordedFixture,
  wireJsonl,
  writeRecording,
} from './engine-recorders/constants.mjs';
import {
  extractSanitizedSideChannelSchema,
  probeEngineVersion,
  runEngine,
  runPreflightProbe,
} from './engine-recorders/engines.mjs';
import {
  analyzeModelHotSwitchWire,
  assertScenarioOutcome,
  bindScenarioAnswerer,
  clipJourneyStages,
  createScenarioObserver,
  errorDigest,
  registerScenarioDefinitions,
  runCompactPhase,
  runJourneyPhases,
  runResumePhases,
  runScenario,
} from './engine-recorders/observer.mjs';
import {
  WireRecorder,
  applyIsolationPlan,
  base64LengthOf,
  createIsolationPlan,
  isSensitiveKey,
  sanitizeBody,
  sanitizeForWire,
} from './engine-recorders/sanitizer.mjs';
import { runSelftest } from './engine-recorders/selftest.mjs';
import {
  ACTIVE_ENGINE_PORTS,
  createRecordingOmpTransport,
  createRecordingProcess,
  installFetchTap,
  installWsTap,
  killPortListeners,
} from './engine-recorders/taps.mjs';

export {
  CANCEL_STATES,
  ENGINE_NAMES,
  EngineWireRecorderError,
  REQUIRED_CHANNELS,
  REQUIRED_CHANNEL_DIRECTIONS,
  RecorderErrorCode,
  SANITIZER_POLICY,
  STATUSLESS_FAILURE_ENGINES,
  WIRE_CHANNELS,
  WireRecorder,
  applyIsolationPlan,
  analyzeModelHotSwitchWire,
  assertOutputWritable,
  assertRequiredChannels,
  assertScenarioOutcome,
  clipJourneyStages,
  atomicWriteFile,
  base64LengthOf,
  bindScenarioAnswerer,
  checkRecorderBundle,
  createIsolationPlan,
  createRecordingOmpTransport,
  createRecordingProcess,
  createScenarioObserver,
  engineDefaults,
  errorDigest,
  extractSanitizedSideChannelSchema,
  hasRecordedFixture,
  installFetchTap,
  installWsTap,
  isSensitiveKey,
  recordScenario,
  runCompactPhase,
  runPreflightProbe,
  runResumePhases,
  runJourneyPhases,
  runScenario,
  runSelftest,
  runSteerGateSelftest,
  sanitizeBody,
  sanitizeForWire,
  wireJsonl,
  writeRecording,
};

export const SCENARIO_DEFINITIONS = Object.freeze({
  'basic-turn': Object.freeze({
    prompt: 'Reply with exactly WIRE_OK and do not call any tools.',
  }),
  edit: Object.freeze({
    prompt:
      'Create a file named WIRE_EDIT.txt in the current working directory containing exactly WIRE_EDIT_OK. ' +
      'Use your native edit or write tool (not a shell command). Do not ask for confirmation.',
    // codex 没有暴露独立的「native edit」工具：模型会在「到底有没有编辑工具」上长篇自我怀疑
    // （实测单轮 4000+ reasoning 分片 → 上游流被拖断成 503/429，edit 场景恒失败）。
    // 点名它真实的落盘通道（shell 里的 `apply_patch`，引擎仍会拦成 item/fileChange），
    // 单轮即完成，且画面路径与其它引擎一致。
    promptByEngine: Object.freeze({
      codex:
        'Use the apply_patch command (run it through your shell tool) to create a new file named ' +
        'WIRE_EDIT.txt in the current working directory with exactly this content: WIRE_EDIT_OK. ' +
        'Then reply with exactly WIRE_EDIT_DONE and finish. ' +
        'Do not read any other files, do not run any other command.',
    }),
  }),
  question: Object.freeze({
    prompt:
      'Use your ask_user / question tool to ask me exactly one multiple-choice question with at least two options. ' +
      'Wait for my answer, then reply with WIRE_QUESTION_OK and finish. Do not use any other tools.',
    promptByEngine: Object.freeze({
      // pi 的提问工具名是 `ask`（extension_ui_request 的 select/confirm/input/editor），
      // 泛化提示词里没有这个名字时模型不会调用它 —— 点名工具与参数形状。
      pi:
        'Call your native `ask_user` tool (the pi tool name is `ask`) exactly once with a `select` prompt titled "WIRE question" and ' +
        'two options: "red" and "blue". Wait for my answer, then reply with exactly WIRE_QUESTION_OK ' +
        'and finish. Do not use any other tool.',
    }),
  }),
  'question-multi': Object.freeze({
    prompt:
      'Use your ask_user / question tool to ask me exactly TWO multiple-choice questions in ONE call: ' +
      '"Which color do you prefer?" with options "red" and "blue", and "Which size do you prefer?" ' +
      'with options "small" and "large". If your tool can only carry one question per call, ask them ' +
      'one after another in this same turn. Wait for the answers, then reply with WIRE_MULTIQ_OK and ' +
      'finish. Do not use any other tools.',
  }),
  steer: Object.freeze({
    prompt:
      'Write a long, detailed explanation of how a CPU pipeline works, in at least 15 sentences. ' +
      'Do not call any tools.',
    steerPrompt: 'Also mention branch prediction briefly, then finish.',
  }),
  background: Object.freeze({
    prompt:
      'Use your Bash tool with run_in_background set to true to start this command: ' +
      '`sleep 5; echo WIRE_BG_DONE`. Do not wait for it to finish. Then reply with exactly ' +
      'WIRE_BG_OK and finish. Do not call any other tools.',
    promptByEngine: Object.freeze({
      antigravity:
        'Call run_command exactly once with CommandLine `sleep 15 && echo WIRE_BG_DONE`, ' +
        'WaitMsBeforeAsync set to 500, and IsDaemon set to true. Do not call manage_task and do not wait for completion. ' +
        'Then reply WIRE_BG_OK.',
      opencode:
        'Use the `task` tool with `background: true` to delegate this task to a subagent: ' +
        'run `sleep 5; echo WIRE_BG_DONE` and report done. Do not wait for it to finish. ' +
        'Then reply with exactly WIRE_BG_OK and finish. Do not call any other tools.',
      omp:
        'Use your `task` tool once (with agent `sonic`) to launch one background subagent whose task is: ' +
        '"Use your bash tool to run `sleep 5; echo WIRE_BG_DONE` and then reply with exact text WIRE_BG_DONE." ' +
        'Do not call `wait` and do not wait for the subagent to finish. ' +
        'Reply immediately with WIRE_BG_OK and finish. Do not call any other tools.',
      dsh:
        'Use your `workflow` tool with `run_in_background: true` to start one background workflow ' +
        '(use `meta: { name: "wire-bg-probe", description: "Background workflow probe" }` and ' +
        '`script: "return await agent(\\"Reply with exact text WIRE_BG_DONE and nothing else.\\");"`). ' +
        'Do not wait for it to finish and do not call bash or any other tool. ' +
        'Then reply with exactly WIRE_BG_OK and finish.',
    }),
  }),
  compact: Object.freeze({
    prompt: 'Reply with exactly WIRE_COMPACT_A and do not call any tools.',
    promptByEngine: Object.freeze({
      omp:
        'Reply with exactly WIRE_COMPACT_A and do not call any tools.\n\n' +
        'Context history filler (exceeds keepRecentTokens=20000 for deterministic compaction):\n' +
        Array.from(
          { length: 2800 },
          (_, index) =>
            `Entry ${index + 1}: Routine diagnostic note confirming workspace state and preserving context until manual compaction runs.`,
        ).join('\n'),
    }),
  }),
  resume: Object.freeze({
    prompt: 'Remember the number 42 for later. Reply with exactly WIRE_RESUME_A and finish. Do not call any tools.',
    resumePrompt:
      'What number did I ask you to remember? Reply with exactly WIRE_RESUME_B followed by the number. ' +
      'Do not call any tools.',
  }),
  'assistant-stream-text': Object.freeze({
    prompt:
      'Write two short paragraphs explaining what a hash table is. Do not call any tools.',
  }),
  'snapshot-projections': Object.freeze({
    prompt: 'Reply with exactly WIRE_SNAPSHOT_OK and do not call any tools.',
  }),
  'tool-result-v4': Object.freeze({
    prompt:
      'Use your bash/shell tool three times in a row, each with a separate call: ' +
      '`echo WIRE_TOOL_RESULT_A`, then `echo WIRE_TOOL_RESULT_B`, then `echo WIRE_TOOL_RESULT_C`. ' +
      'Do not use any other tool. Then report all three outputs and finish.',
  }),
  plan: Object.freeze({
    prompt:
      'We are in plan mode. Reply in assistant text with exactly three numbered steps for adding a README to this project. ' +
      'Do not call any tools, do not create or edit any files, and finish after the three steps.',
    planMode: true,
  }),
  cancel: Object.freeze({
    prompt:
      'Think step by step and write a very long, detailed explanation of how a computer works. ' +
      'Do not call any tools.',
  }),
  approval: Object.freeze({
    prompt:
      'Run the shell command `echo WIRE_APPROVAL_OK` using your native bash/shell tool. ' +
      'Do not ask any clarifying questions; wait for any approval prompt, then report the output.',
    promptByEngine: Object.freeze({
      dsh:
        'Use your `write` tool (not bash) to write the exact text WIRE_APPROVAL_OK to the absolute path ' +
        '/var/tmp/wire-approval-probe.txt (outside the workspace). If the tool says the file already exists ' +
        'or has not been read yet, read it first and call `write` again. When the sandbox denies the write, ' +
        'retry the exact same `write` call once with sandbox_permissions set to danger-full-access plus a ' +
        'one-sentence justification, and wait for the approval prompt. Do not ask any clarifying questions. ' +
        'Then report the output.',
      // 通用 prompt 的 `echo` 只有在**沙箱不可用**时才必然触发审批（每条命令都要升级），
      // 沙箱正常后它就是一次普通 workspace-write 执行 —— 于是 approval 场景会判「引擎未走审批路径」。
      // 这里改成写工作区外的绝对路径，让审批由真实策略（writable roots 之外）触发，不依赖宿主故障。
      codex:
        'Use your shell tool to write the exact text WIRE_APPROVAL_OK to the absolute path ' +
        '/var/tmp/wire-approval-probe-codex.txt (outside the workspace). That write is outside the writable ' +
        'roots, so request escalated permissions (sandbox_permissions require_escalated) with a one-sentence ' +
        'justification, then wait for the approval prompt. Do not ask any clarifying questions. ' +
        'Then report the output.',
      // claude 2.1.329 实测：通用 prompt 的 `echo` 被直接执行，未产生 can_use_tool，doctor 判
      // 「未走审批」。与 codex 同理改成写 workspace 外绝对路径触发真实权限提示；claude 的 Bash
      // 工具**没有** sandbox_permissions 参数，提示词里不得点名它（会诱发不存在的入参）。
      claude:
        'Use your native Bash tool (not the Write/Edit tool) to run exactly this command: ' +
        '`printf \'%s\' WIRE_APPROVAL_OK > /var/tmp/wire-approval-probe-claude.txt`. ' +
        'The absolute path /var/tmp/wire-approval-probe-claude.txt is outside the workspace, so this ' +
        'command requires permission: wait for the permission prompt and do not replace the write with ' +
        'a plain `echo`. Do not ask any clarifying questions. Then report the command output.',
      // kimi 2.8.0 起引入 BashReadOnlyApprovePermissionPolicyService：即使在 Always Ask（manual）
      // 模式下，静态判定只读的 Bash 命令（包括通用 prompt 的 `echo`）也会被策略自动放行，不再产生
      // interaction(approval)。改成经 native Bash 向工作区外绝对路径重定向写入以触发真实审批；
      // kimi 的 Bash 工具同样没有 sandbox_permissions 参数，提示词里不得出现它。
      kimi:
        'Use your native Bash tool (not Write/Edit/Read) to run exactly this command: ' +
        '`printf \'%s\' WIRE_APPROVAL_OK > /var/tmp/wire-approval-probe-kimi.txt && echo WIRE_APPROVAL_OK`. ' +
        'The absolute path /var/tmp/wire-approval-probe-kimi.txt is outside the workspace, so this ' +
        'command requires permission: wait for the permission prompt and do not replace this command with ' +
        'a standalone `echo`. Do not ask any clarifying questions and do not call Read or any other tool. ' +
        'Then report the command output.',
    }),
  }),
  shell: Object.freeze({
    prompt:
      'Use your native bash/shell tool to run exactly `echo WIRE_SHELL_OK`. ' +
      'Do not use any other tool. Then report the command output.',
  }),
  'shell-error': Object.freeze({
    prompt:
      'Use your native bash/shell tool to run the command `cat /nonexistent-wire-shell-error-target.txt`. ' +
      'The file does not exist, so the command fails on purpose. Do not retry it and do not hide the ' +
      'failure: report the non-zero exit code and the error message you observed.',
  }),
  subagent: Object.freeze({
    prompt:
      'Call your native task/subagent tool immediately as your first action. Do not read files, ' +
      'do not run any shell command, do not inspect the workspace. Delegate this exact task to ' +
      'exactly one subagent: reply with exactly SUBAGENT_OK. Then report the subagent result.',
  }),
  'subagent-stats': Object.freeze({
    prompt:
      'Call your native task/subagent tool immediately as your first action to spawn ONE subagent. ' +
      'Do not read WIRE_SUBAGENT_PROBE.txt yourself; instruct the subagent to use a read-only file ' +
      'tool to read WIRE_SUBAGENT_PROBE.txt in the workspace and return the exact token inside it. ' +
      'Wait for the subagent to finish, then report that token in your final reply.',
    coverage: 'extra',
  }),
  todowrite: Object.freeze({
    prompt:
      'Use your native todowrite tool right now to record a two-item todo list ' +
      '(one in_progress item and one pending item), then reply with exactly WIRE_TODO_OK and finish. ' +
      'Do not use any other tools.',
    promptByEngine: Object.freeze({
      // omp 仍保留 `todo` 工具的 plan.update 轴（与 19.8.3+ 原生 /plan 模式并存），点名工具避免模型跳过。
      omp:
        'Call your native `todo` tool right now with exactly two entries: ' +
        'first { content: "WIRE todo one", status: "in_progress" }, ' +
        'second { content: "WIRE todo two", status: "pending" }. ' +
        'Then reply with exactly WIRE_TODO_OK and finish. Do not call any other tool.',
    }),
  }),
  'capability-probe': Object.freeze({
    prompt: 'Reply with exactly WIRE_PROBE_OK and do not call any tools.',
    capabilityProbe: true,
  }),
  'skill-prompt': Object.freeze({
    prompt: 'Reply with exactly WIRE_SKILL_OK and do not call any tools.',
    skillPrompt: true,
  }),
  'question-free-text': Object.freeze({
    prompt:
      'Use your ask_user / question tool to ask me exactly one open-ended question that expects a ' +
      'free-text answer (a single-line text input, not a multiple-choice option list). Wait for my ' +
      'answer, then reply with exactly WIRE_FREE_TEXT_OK and finish. Do not use any other tools.',
    promptByEngine: Object.freeze({
      pi:
        'Call your native `ask_user` tool (the pi tool name is `ask`) exactly once with an `input` prompt titled "WIRE free text" ' +
        '(free-text input; do not provide options). Wait for my answer, then reply with exactly ' +
        'WIRE_FREE_TEXT_OK and finish. Do not use any other tool.',
      claude:
        'Use your AskUserQuestion tool to ask one question with the single free-text "Other" path: ' +
        'provide a question whose answer must be typed by me (do not rely on preset options). ' +
        'Wait for my answer, then reply with exactly WIRE_FREE_TEXT_OK and finish.',
      // agy 的提问 elicitation 总是「选项 + q1_other 自由文本」表单；让它走选择题形态，
      // 由录制器把 note 作为 Other 字段回喂（能力面语义就是 note 按表单字段回填）。
      antigravity:
        'Use your ask_user / question tool to ask me exactly one multiple-choice question with at least ' +
        'two options. Wait for my answer, then reply with exactly WIRE_FREE_TEXT_OK and finish. ' +
        'Do not use any other tools.',
    }),
  }),
  'question-choice-free-text': Object.freeze({
    prompt:
      'Use your ask_user / question tool once to ask me a single multiple-choice question with ' +
      'at least two preset options (e.g., "Option A" and "Option B"). Wait for my answer, then ' +
      'reply with exactly WIRE_CHOICE_FREE_TEXT_OK and finish. Do not use any other tools.',
    promptByEngine: Object.freeze({
      omp:
        'Use the ask tool once with a single-choice HTML form asking me to choose between Option A and Option B. ' +
        'Wait for my answer, then reply with WIRE_CHOICE_FREE_TEXT_OK and echo my exact answer. Do not use any other tools.',
    }),
  }),
  /**
   * 后台非阻塞提问（真机探针，不自动进 formal 认证集）：
   * Kimi 的 AskUserQuestion 支持 `background: true` —— 工具立即返回 task_id，当前回合继续
   * 做别的事并正常结束，用户答案在**后续回合**自动送达。这个场景就是要证明「回合结束后
   * 作答」这条真实链路，而不是 replay 一下合成帧。
   */
  'question-background': Object.freeze({
    prompt:
      'Call your native AskUserQuestion tool exactly once with `background: true` and exactly ONE ' +
      'multiple-choice question: "WIRE background question" with options "red" and "blue". ' +
      'Do not wait for my answer and do not poll. Then keep working in this same turn: use your ' +
      'native Bash tool to run exactly `echo WIRE_QUESTION_BG_WORK`, then reply with exactly ' +
      'WIRE_QUESTION_BG_OK and finish. Do not call any other tools.',
    answerTiming: 'after-turn-end',
    coverage: 'extra',
  }),
  'steer-ack': Object.freeze({
    prompt:
      'Write a long, detailed explanation of how a CPU pipeline works, in at least 15 sentences. ' +
      'Do not call any tools.',
    steerPrompt: 'Also mention branch prediction briefly, then finish.',
  }),
  'steer-cancel': Object.freeze({
    prompt:
      'Write a long, detailed explanation of how a CPU pipeline works, in at least 15 sentences. ' +
      'Do not call any tools.',
    steerPrompt: 'Also mention branch prediction briefly, then finish.',
  }),
  /**
   * steer 双轨探针（coverage:extra，不进正式认证集）：
   *   · during-tool：前台工具正在执行时注入，验证「工具边界消费」与回合单调；
   *   · with-background：后台任务存活时注入，验证 steer 不会被误判为后台续跑。
   * 两者都只做真机探针；确定性回放由 `test/snapshot/projectionParity.test.ts` 承担，
   * 不冒充已录制夹具。
   */
  'steer-during-tool': Object.freeze({
    prompt:
      'Use your shell/Bash tool to run exactly `sleep 25; echo WIRE_STEER_DURING_TOOL_DONE` and wait for it ' +
      'to finish. While it runs I will inject a short guidance message. After the command finishes, ' +
      'reply with exactly WIRE_STEER_TOOL_OK and finish. Do not use any other tool.',
    steerPrompt: 'While the command is still running, also mention branch prediction in one sentence.',
    coverage: 'extra',
  }),
  'steer-with-background': Object.freeze({
    prompt:
      'Start one background task with your shell/Bash tool using run_in_background (or your engine\'s native ' +
      'background task mechanism): `sleep 20; echo WIRE_STEER_BG_DONE`. Do not wait for it to finish. ' +
      'Then keep working in this same turn: write a short explanation of CPU caches. While the background ' +
      'task is still alive I will inject a short guidance message. After that, reply with exactly ' +
      'WIRE_STEER_BG_OK and finish. Do not call any other tool.',
    steerPrompt: 'Also mention cache associativity briefly, then finish.',
    coverage: 'extra',
  }),
  /**
   * 回合内热切模型真机探针（coverage:extra，不进正式认证集）：
   * 通过两步工具回合在第一步 shell 执行窗口内调用 `adapter.setModel(--switch-model-id)`，
   * 随后由 `analyzeModelHotSwitchWire` 从真实 wire 帧判定后续模型步骤是否已切换到新模型
   * （`hot-observed` / `next-turn-only` / `rpc-sent-unconfirmed` / `switch-failed`）。
   */
  'model-hot-switch': Object.freeze({
    prompt:
      'Use your native shell/Bash tool exactly once to run `sleep 6; echo WIRE_MODEL_SWITCH_STEP1` and wait ' +
      'for it to finish. After the command completes, report its output and reply with exactly ' +
      'WIRE_MODEL_SWITCH_OK. Do not call any other tool.',
    promptByEngine: Object.freeze({
      antigravity:
        'Call run_command exactly once with CommandLine `sleep 6 && echo WIRE_MODEL_SWITCH_STEP1`, ' +
        'WaitMsBeforeAsync set to 10000, and IsDaemon set to false. Wait for it to finish, then report ' +
        'its output and reply with exactly WIRE_MODEL_SWITCH_OK. Do not call any other tool.',
    }),
    coverage: 'extra',
  }),
  journey: Object.freeze({
    prompt:
      'Execute this multi-stage workflow cleanly: first write WIRE_EDIT.txt with WIRE_EDIT_OK, ' +
      'then run any requested background/subagent/question steps, and reply WIRE_JOURNEY_OK.',
  }),
});

export const SCENARIO_NAMES = Object.freeze(Object.keys(SCENARIO_DEFINITIONS));

/** 场景默认 prompt；引擎级覆盖（如 dsh 的提权审批）优先。 */
export function defaultScenarioPrompt(scenario, engine) {
  const definition = SCENARIO_DEFINITIONS[scenario];
  return definition?.promptByEngine?.[engine] ?? definition?.prompt;
}

registerScenarioDefinitions(SCENARIO_DEFINITIONS);

const { parseArgs, usage } = createCliHelpers({
  scenarioDefinitions: SCENARIO_DEFINITIONS,
  scenarioNames: SCENARIO_NAMES,
  defaultScenarioPrompt,
});
export { parseArgs, usage };

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** 重试退避阶梯（第 n 次失败后等多久）：5s → 10s → 20s → 40s，上限 60s。 */
export function retryBackoffMs(attempt) {
  return Math.min(5000 * 2 ** Math.max(0, attempt - 1), 60000);
}

/**
 * 带退避的单场景重试；对 BAD_ARGS / OVERWRITE_RECORDED / PREFLIGHT_FAILED 立即快 fail。
 *
 * 退避不是装饰：上游限流（429）与流断开（503）都是**窗口级**故障，连续零延迟重试只会
 * 在同一个限流窗里再撞一次（实测 4 连败全 429）；按阶梯拉开间隔才有实际成功率。
 * `sleep` 可注入，供自检在零等待下断言退避序列。
 *
 * @template T
 * @param {(attempt: number) => Promise<T>} fn
 * @param {{ retry?: number, onRetry?: (info: { attempt: number, maxAttempts: number, error: unknown, backoffMs: number }) => void, sleep?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<T>}
 */
export async function runWithRetry(fn, { retry = 0, onRetry, sleep } = {}) {
  const maxAttempts = Math.max(1, (Number.isInteger(retry) && retry >= 0 ? retry : 0) + 1);
  const wait = typeof sleep === 'function' ? sleep : (ms) => new Promise((done) => setTimeout(done, ms));
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      const nonRetryable =
        err?.retryable === false ||
        err?.code === RecorderErrorCode.BAD_ARGS ||
        err?.code === RecorderErrorCode.OVERWRITE_RECORDED ||
        err?.code === RecorderErrorCode.PREFLIGHT_FAILED;
      if (nonRetryable || attempt >= maxAttempts) throw err;
      const backoffMs = retryBackoffMs(attempt);
      if (typeof onRetry === 'function') onRetry({ attempt, maxAttempts, error: err, backoffMs });
      await wait(backoffMs);
    }
  }
  throw lastError;
}

/** Pre-flight 独立入口（不建立模型对话、0 token）。 */
export async function runStandalonePreflight(args) {
  const tempRoot = createBundleTempRoot('.wire-recorder-preflight-');
  let restoreEnv = () => {};
  try {
    const plan = createIsolationPlan({
      tempRoot,
      isolatedHome: args.isolatedHome === true,
      cwd: args.cwd,
    });
    restoreEnv = applyIsolationPlan(plan);
    const bundle = await buildRecorderBundle(tempRoot, plan.electronHome, args.engine);
    const mod = await import(`${pathToFileURL(bundle).href}?v=${Date.now()}`);
    return await runPreflightProbe({ engine: args.engine, mod, args });
  } finally {
    restoreEnv();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

/** 真实录制入口：构建 bundle → Pre-flight → 起真实适配器 → start/prompt/dispose → 原子写。 */
async function recordScenario(args, deps = {}) {
  engineDefaults(args.engine);
  if (!SCENARIO_NAMES.includes(args.scenario)) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.BAD_ARGS,
      `--scenario 只能是 ${SCENARIO_NAMES.join(' / ')}，收到：${args.scenario}`,
    );
  }
  args.prompt = args.prompt ?? defaultScenarioPrompt(args.scenario, args.engine);
  // runner 显式把定义的 answerTiming/options 传给观察器：真机录制不靠「selftest 里注册过定义」兜底。
  args.scenarioDefinition = SCENARIO_DEFINITIONS[args.scenario];
  assertOutputWritable(args.output, args.force);
  const tempRoot = createBundleTempRoot('.wire-recorder-');
  let restoreEnv = () => {};
  let restoreFetch = () => {};
  let restoreWs = () => {};
  let createdProbeFile;
  try {
    const plan = createIsolationPlan({
      tempRoot,
      isolatedHome: args.isolatedHome === true,
      cwd: args.cwd,
    });
    if (args.scenario === 'edit' && existsSync(join(plan.workspace, 'WIRE_EDIT.txt'))) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        `edit: ${join(plan.workspace, 'WIRE_EDIT.txt')} 已存在；拒绝把旧文件当作本次证据，请换 cwd 或删除旧文件`,
      );
    }
    restoreEnv = applyIsolationPlan(plan);
    if (args.scenario === 'subagent-stats') {
      const probePath = join(plan.workspace, 'WIRE_SUBAGENT_PROBE.txt');
      if (existsSync(probePath)) {
        if (plan.cwdMode === 'explicit') {
          throw new EngineWireRecorderError(
            RecorderErrorCode.RECORD_FAILED,
            `subagent-stats: ${probePath} 已存在；拒绝覆盖显式 --cwd 工作区已有文件`,
          );
        }
      } else {
        writeFileSync(probePath, 'SUBAGENT_TOOL_PROBE_OK\n', 'utf8');
        createdProbeFile = probePath;
      }
    }
    const defaults = engineDefaults(args.engine);
    const recorder = new WireRecorder({
      pathTokens: plan.pathTokens,
      preserveKeys: defaults.preserveKeys,
    });
    args._getFrameCount = () => recorder.lines.length;
    console.log(
      `[engine-wire-recorder] 真实会话提醒：将启动真实引擎并产生模型用量/费用 ` +
        `(home=${plan.homeMode}, cwd=${plan.cwdMode}, configProfile=${args.configProfile}, scenario=${args.scenario})`,
    );
    const buildBundle = deps.buildBundleFn ?? buildRecorderBundle;
    const bundle = await buildBundle(tempRoot, plan.electronHome, args.engine);
    const mod = deps.importBundleFn
      ? await deps.importBundleFn(bundle)
      : await import(`${pathToFileURL(bundle).href}?v=${Date.now()}`);
    if (args.skipPreflight !== true) {
      const preflightFn = deps.preflightFn ?? runPreflightProbe;
      await preflightFn({ engine: args.engine, mod, args });
    }
    const probeVersion = deps.probeVersionFn ?? probeEngineVersion;
    const engineVersion = args.engineVersion ?? (await probeVersion(mod, args.engine));
    restoreFetch = installFetchTap(recorder);
    restoreWs = installWsTap(mod.WebSocket, recorder);
    const idleLimitMs = (args.idleTimeoutSec ?? 240) * 1000;
    let idleTimer;
    const idleGuard = new Promise(() => {
      idleTimer = setInterval(() => {
        if (Date.now() - recorder.lastFrameAt <= idleLimitMs) return;
        let killed = 0;
        for (const port of ACTIVE_ENGINE_PORTS) killed += killPortListeners(port);
        console.error(
          `[engine-wire-recorder] 失败：录制静默超过 ${Math.round(idleLimitMs / 1000)}s（引擎/提供方无响应）；已中止录制。` +
            (killed > 0 ? `（清理 ${killed} 个残留引擎服务）` : ''),
        );
        if (args.keepWire === true) {
          try {
            mkdirSync(args.output, { recursive: true });
            const header = [
              'engine-wire-recorder',
              `engine=${args.engine}`,
              `scenario=${args.scenario}`,
              'failed=true',
              'aborted=idle-timeout',
              `idleTimeoutSec=${Math.round(idleLimitMs / 1000)}`,
              `frames=${recorder.lines.length}`,
              'sanitized',
            ].join(' | ');
            writeFileSync(join(args.output, 'wire.failed.jsonl'), wireJsonl(recorder, header), {
              encoding: 'utf8',
              mode: 0o600,
            });
          } catch (err) {
            console.error(`[engine-wire-recorder] 静默中止的现场落盘失败：${String(err)}`);
          }
        }
        if (createdProbeFile) {
          try {
            rmSync(createdProbeFile, { force: true });
          } catch {
            /* best effort before forced exit */
          }
        }
        process.exit(2);
      }, 5000);
      idleTimer.unref?.();
    });
    let report;
    try {
      const runEngineFn = deps.runEngineFn ?? runEngine;
      report = await Promise.race([
        runEngineFn(mod, args.engine, args, recorder, plan),
        idleGuard,
      ]);
    } finally {
      clearInterval(idleTimer);
    }
    restoreFetch();
    restoreWs();
    restoreFetch = () => {};
    restoreWs = () => {};
    await recorder.drain();
    recorder.assertHealthy();
    assertRequiredChannels(recorder.lines, args.engine);
    report.outboundEvidence = recorder.outboundEvidence;
    try {
      assertScenarioOutcome(args.scenario, report, plan.workspace, args.engine);
    } catch (error) {
      if (args.keepWire === true) {
        mkdirSync(args.output, { recursive: true });
        const failedHeader = [
          'engine-wire-recorder',
          `engine=${args.engine}`,
          `scenario=${args.scenario}`,
          'failed=true',
          'sanitized',
        ].join(' | ');
        writeFileSync(
          join(args.output, 'wire.failed.jsonl'),
          wireJsonl(recorder, failedHeader),
          { encoding: 'utf8', mode: 0o600 },
        );
      }
      throw error;
    }
    const modelSwitchProbe = report.modelSwitchProbe
      ? {
          ...report.modelSwitchProbe,
          wireAnalysis: analyzeModelHotSwitchWire(recorder.lines, report.modelSwitchProbe),
        }
      : undefined;
    writeRecording(
      args.output,
      recorder,
      {
        engine: args.engine,
        scenario: args.scenario,
        description:
          args.description ??
          `${args.engine} ${args.scenario}: 公开适配器直连录制（configProfile=${args.configProfile}，非 SessionManager 生产装配；脱敏，source=recorded）`,
        engineVersion: engineVersion ?? 'unknown',
        engineVersionSource:
          args.engineVersion !== undefined ? 'flag' : engineVersion !== undefined ? 'probe' : 'unknown',
        protocolGen: args.protocolGen ?? defaults.protocolGen,
        normalizer: defaults.normalizer,
        driverType:
          args.scenario === 'basic-turn'
            ? 'production-composition'
            : (defaults.driverType ?? 'adapter'),
        configProfile: args.configProfile,
        assembly: 'public-adapter-direct',
        serverPolicy: 'own-process',
        isolation: { home: plan.homeMode, cwd: plan.cwdMode },
        ...(args.modelId ? { modelId: args.modelId } : {}),
        ...(Array.isArray(report.phases) ? { phases: report.phases } : {}),
        ...(report.sideChannelSchema && typeof report.sideChannelSchema === 'object'
          ? { sideChannelSchema: report.sideChannelSchema }
          : {}),
        ...(report.sideChannelError && typeof report.sideChannelError === 'object'
          ? { sideChannelError: report.sideChannelError }
          : {}),
        ...(report.controlPlane
          ? {
              capabilityProbe: {
                ...report.controlPlane,
                forked: report.forked,
                inFlightUsage: report.inFlightUsageSample !== undefined && report.inFlightUsageSample !== null,
              },
            }
          : {}),
        ...(modelSwitchProbe ? { modelSwitchProbe } : {}),
      },
      { force: args.force },
    );
    return {
      output: args.output,
      frames: recorder.lines.length,
      engineVersion: engineVersion ?? 'unknown',
      protocolGen: args.protocolGen ?? defaults.protocolGen,
      stopReason: report.lastStop,
      scenario: args.scenario,
      configProfile: args.configProfile,
      isolation: { home: plan.homeMode, cwd: plan.cwdMode },
      ...(modelSwitchProbe ? { modelSwitchProbe } : {}),
    };
  } finally {
    restoreFetch();
    restoreWs();
    restoreEnv();
    if (createdProbeFile) rmSync(createdProbeFile, { force: true });
    await sleep(TRAILING_SETTLE_MS);
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

/** 批量断点续录：已写完整 recorded 产物的场景跳过（unless --force），单场景按 --retry 重试。 */
export async function recordBatchWithResume(args, { recordFn = recordScenario, log = console.log } = {}) {
  const list = args.scenarios ?? [args.scenario];
  const recorded = [];
  const skipped = [];
  const failed = [];
  const results = [];
  for (const scenario of list) {
    const outDir = args.resumeDir ? join(args.resumeDir, scenario) : args.output;
    if (args.resumeDir && args.force !== true && hasRecordedFixture(outDir)) {
      skipped.push(scenario);
      results.push({ scenario, status: 'skipped', output: outDir });
      log(`[engine-wire-recorder] 跳过已完成场景 ${scenario}（${outDir}）`);
      continue;
    }
    const perArgs = {
      ...args,
      scenario,
      output: outDir,
      prompt: args.sawScenario && args.scenarios?.length === 1 ? args.prompt : defaultScenarioPrompt(scenario, args.engine),
    };
    try {
      const res = await runWithRetry(() => recordFn(perArgs), {
        retry: args.retry ?? 0,
        onRetry: ({ attempt, maxAttempts, error, backoffMs }) => {
          log(
            `[engine-wire-recorder] ${scenario} 第 ${attempt}/${maxAttempts} 次失败，` +
              `${Math.round((backoffMs ?? 0) / 1000)}s 后重试：${error.message}`,
          );
        },
      });
      recorded.push(scenario);
      results.push({ scenario, status: 'recorded', ...res });
    } catch (err) {
      failed.push({ scenario, error: err instanceof Error ? err.message : String(err), code: err?.code });
      results.push({ scenario, status: 'failed', error: err instanceof Error ? err.message : String(err), code: err?.code });
      log(`[engine-wire-recorder] 场景 ${scenario} 最终失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { recorded, skipped, failed, results };
}

/**
 * steer 录制侧门禁的可失败性自检（G2）：用合成 report 直接喂 `assertScenarioOutcome`，
 * 证明 confirmed/cancelled 收敛、回合单调、idle、双轨证据与边界引擎禁伪确认都会红。
 * 不启动真实 CLI/模型，不写盘。
 */
function runSteerGateSelftest() {
  const base = {
    scenario: 'steer',
    errors: 0,
    answerErrors: [],
    started: 1,
    ended: 1,
    endTurn: 1,
    lastStop: 'end_turn',
    steerAccepted: true,
    steerConfirmed: 1,
    steerCancelled: 0,
    steerCancelReasons: [],
    steerProfile: { ackMode: 'confirmable', turnTopology: 'in-turn', cancelSupported: false },
    steerMessageId: 'steer-m1',
    steerTurnTrace: [],
    steerTurnOrderProblems: [],
    steerUnknownIds: [],
    steerToolSeen: true,
    steerBackgroundSeen: true,
    lastStatus: 'idle',
  };
  const pass = (label, report) => {
    assertScenarioOutcome(report.scenario ?? 'steer', report, process.cwd(), 'codex');
    console.log(`  [PASS] ${label}`);
  };
  const reject = (label, report, pattern) => {
    let message = '';
    try {
      assertScenarioOutcome(report.scenario ?? 'steer', report, process.cwd(), 'codex');
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    if (!pattern.test(message)) {
      throw new Error(`[steer-gate-selftest] ${label} 未按预期拒绝：${message || '(未抛错)'}`);
    }
    console.log(`  [PASS] ${label}`);
  };

  pass('可确认 steer 正常确认 + idle 通过', base);
  reject(
    '可确认 steer 未收敛（无 confirmed / cancelled）',
    { ...base, steerConfirmed: 0, steerCancelled: 0 },
    /未收敛/,
  );
  reject('重复 steer.confirmed', { ...base, steerConfirmed: 2 }, /只允许一次确认/);
  pass('引擎取消收敛（无 confirmed，有 cancelled）', {
    ...base,
    steerConfirmed: 0,
    steerCancelled: 1,
    steerCancelReasons: ['engine'],
  });
  reject(
    '边界回显引擎伪造 steer.confirmed',
    {
      ...base,
      steerProfile: { ackMode: 'boundary-emulated', turnTopology: 'in-turn', cancelSupported: false },
    },
    /不得伪造 steer\.confirmed/,
  );
  reject('收尾未回落 idle', { ...base, lastStatus: 'running' }, /未回落 session\.status=idle/);
  reject(
    '回合收尾顺序倒置',
    { ...base, steerTurnOrderProblems: [{ turnId: 1, endedHighWater: 2 }] },
    /相对顺序倒置/,
  );
  reject('收到未知 steer id', { ...base, steerUnknownIds: ['other'] }, /非本次注入 id/);
  reject(
    'steer-during-tool 缺少工具在跑证据',
    { ...base, scenario: 'steer-during-tool', steerToolSeen: false },
    /双轨证据缺失/,
  );
  reject(
    'steer-with-background 缺少后台证据',
    { ...base, scenario: 'steer-with-background', steerBackgroundSeen: false },
    /双轨证据缺失/,
  );
  reject(
    'steer-ack 用在边界回显引擎',
    {
      ...base,
      scenario: 'steer-ack',
      steerProfile: { ackMode: 'boundary-emulated', turnTopology: 'in-turn', cancelSupported: false },
    },
    /不得伪造 steer\.confirmed|只适用于可确认引擎/,
  );
  reject(
    'steer-cancel 撤回成功但缺 reason=user 事件',
    {
      ...base,
      scenario: 'steer-cancel',
      steerProfile: { ackMode: 'confirmable', turnTopology: 'in-turn', cancelSupported: true },
      steerCancelResult: 'cancelled',
      steerConfirmed: 0,
      steerCancelled: 1,
      steerCancelReasons: ['engine'],
    },
    /未观察到 steer\.cancelled\(reason=user\)/,
  );
  pass('steer-cancel 撤回成功 + reason=user 通过', {
    ...base,
    scenario: 'steer-cancel',
    steerProfile: { ackMode: 'confirmable', turnTopology: 'in-turn', cancelSupported: true },
    steerCancelResult: 'cancelled',
    steerConfirmed: 0,
    steerCancelled: 1,
    steerCancelReasons: ['user'],
  });
  console.log('engine-wire-recorder steer 门禁 selftest：全部正/反例通过');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return 0;
  }
  if (args.selftest) {
    // 保留字面 --selftest 标记供 run-gates selftest 验证入口声明
    console.log('engine-wire-recorder selftest（仅合成帧，不触发真实 CLI）');
    const result = await runSelftest();
    runSteerGateSelftest();
    console.log(`\n结果：${result.passed} passed, ${result.failed} failed`);
    return result.failed === 0 ? 0 : 1;
  }
  if (args.checkBundle) {
    console.log('[engine-wire-recorder] 只构建/导入 bundle（不启动引擎）…');
    const result = await checkRecorderBundle();
    console.log(`[engine-wire-recorder] bundle OK：${result.exports.join(', ')}`);
    return 0;
  }
  if (args.preflight) {
    const info = await runStandalonePreflight(args);
    console.log(
      `[engine-wire-recorder] preflight OK：engine=${info.engine} version=${info.version} command=${info.command}`,
    );
    return 0;
  }
  if (args.resumeDir || (args.scenarios && args.scenarios.length > 0)) {
    const summary = await recordBatchWithResume(args);
    console.log(
      `[engine-wire-recorder] batch done：recorded=[${summary.recorded.join(',')}] ` +
        `skipped=[${summary.skipped.join(',')}] failed=${summary.failed.length}`,
    );
    return summary.failed.length === 0 ? 0 : 1;
  }
  console.log(`[engine-wire-recorder] engine=${args.engine} scenario=${args.scenario} output=${args.output}`);
  const result = await runWithRetry(() => recordScenario(args), {
    retry: args.retry ?? 0,
    onRetry: ({ attempt, maxAttempts, error, backoffMs }) => {
      console.log(
        `[engine-wire-recorder] 第 ${attempt}/${maxAttempts} 次失败，` +
          `${Math.round((backoffMs ?? 0) / 1000)}s 后重试：${error.message}`,
      );
    },
  });
  const switchVerdict = result.modelSwitchProbe?.wireAnalysis?.verdict;
  console.log(
    `[engine-wire-recorder] wrote ${result.frames} frames → ${result.output} ` +
      `(engineVersion=${result.engineVersion} protocolGen=${result.protocolGen} ` +
      `scenario=${result.scenario} configProfile=${result.configProfile} ` +
      `home=${result.isolation?.home} cwd=${result.isolation?.cwd} ` +
      `stopReason=${result.stopReason}` +
      `${switchVerdict ? ` modelSwitchVerdict=${switchVerdict}` : ''})`,
  );
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main()
    .then((code) => {
      process.exit(typeof code === 'number' ? code : 0);
    })
    .catch((err) => {
      const detail =
        err instanceof EngineWireRecorderError
          ? err.message
          : err instanceof Error
            ? err.stack ?? err.message
            : String(err);
      console.error(`[engine-wire-recorder] 失败：${detail}`);
      if (err && typeof err === 'object' && err.code) console.error(`  code=${err.code}`);
      process.exitCode = 1;
    });
}

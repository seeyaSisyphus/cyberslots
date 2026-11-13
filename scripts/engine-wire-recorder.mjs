#!/usr/bin/env node
/**
 * engine-wire-recorder — 九引擎（dsh / kimi / omp / claude / codex / antigravity / opencode / pi / qoder）
 * 本机脱敏 wire 录制入口。
 *
 * 这是**用户显式手动开启**的独立通道：默认不后台运行、不写应用日志正文。
 * 录制走各引擎真实的公开适配器（dsh: DshServerHost + DshAdapter；kimi:
 * KapServerHost + KimiKapAdapter；omp: OmpAdapter + createTransport 包装真实
 * OmpTransport；claude/codex: 适配器 createProcess 接缝上的 stdio tee；
 * antigravity: createAntigravityAcpProcess 的 Stream 层 tap；opencode: onSseTap
 * 解码事件旁路；pi/qoder: createChannel 接缝），只替换传输观测层，不改生产语义。
 *
 *   node scripts/engine-wire-recorder.mjs --engine dsh|kimi|omp|claude|codex|antigravity|opencode|pi|qoder \
 *     --scenario basic-turn --output test/snapshots/<engine>/<scenario> [--prompt ...]
 *
 * 产物（原子写）：
 *   wire.jsonl     一行一帧，{channel:'http'|'ws'|'rpc'|'proc', direction:'in'|'out', payload}
 *                  proc = stdio 子进程帧：适配器→引擎（stdin 写入）= out，引擎→适配器
 *                  （stdout 读出）= in，与 omp 的 rpc 方向约定一致。
 *   snapshot.json  description / engineVersion / protocolGen / source:'recorded' /
 *                  normalizer / recordedAt / sanitizerPolicy
 *   **不写 expected.json** —— 未审核的行为不得被记成“正确”（CS_SNAPSHOT 纪律）。
 *
 * 脱敏是**递归且保结构**的：敏感键（authorization/cookie/token/apiKey/password/secret…）
 * 保类型占位；base64 / 正文 / 命令 / 输出按字段名与形态替换为带长度的占位；用户 home、
 * 录制 cwd、系统临时目录令牌化。绝不只遮 Authorization 而留下 prompt 正文。
 *
 * 覆盖保护：目标目录已有 `snapshot.json{source:'recorded'}` 时拒绝写入，除非显式
 * `--force`。`--selftest` 只使用合成 HTTP/WS/RPC/proc 帧，不构建 bundle、不触发真实 CLI。
 */
import { build } from 'esbuild';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const DEFAULT_SCENARIO = 'basic-turn';
const TRAILING_SETTLE_MS = 500;
const SCENARIO_ACTIVITY_TIMEOUT_MS = 90_000;
const MAX_BODY_TEXT = 4 * 1024 * 1024;

/** 场景 = 默认 prompt + 必须满足的事件断言。`--prompt` 可覆盖默认 prompt。 */
export const SCENARIO_DEFINITIONS = Object.freeze({
  'basic-turn': Object.freeze({
    prompt: 'Reply with exactly WIRE_OK and do not call any tools.',
  }),
  edit: Object.freeze({
    prompt:
      'Create a file named WIRE_EDIT.txt in the current working directory containing exactly WIRE_EDIT_OK. ' +
      'Use your native edit or write tool (not a shell command). Do not ask for confirmation.',
  }),
  question: Object.freeze({
    prompt:
      'Use your ask_user / question tool to ask me exactly one multiple-choice question with at least two options. ' +
      'Wait for my answer, then reply with WIRE_QUESTION_OK and finish. Do not use any other tools.',
  }),
  // 多问：同一个回合里至少两张提问卡（引擎可能一帧整单、也可能逐问出卡，两种都算）。
  // 断言只要求「≥2 张且全部被作答」——「整单一次回包」的形状由各引擎 replay 的
  // expected 摘要钉住，不在这里硬编码，否则会把引擎差异当成缺陷。
  'question-multi': Object.freeze({
    prompt:
      'Use your ask_user / question tool to ask me exactly TWO multiple-choice questions in ONE call: ' +
      '"Which color do you prefer?" with options "red" and "blue", and "Which size do you prefer?" ' +
      'with options "small" and "large". If your tool can only carry one question per call, ask them ' +
      'one after another in this same turn. Wait for the answers, then reply with WIRE_MULTIQ_OK and ' +
      'finish. Do not use any other tools.',
  }),
  // 引导（steer）：回合进行中注入补充指令，验证「在途注入被受理 + 不打断回合」。
  steer: Object.freeze({
    prompt:
      'Write a long, detailed explanation of how a CPU pipeline works, in at least 15 sentences. ' +
      'Do not call any tools.',
    steerPrompt: 'Also mention branch prediction briefly, then finish.',
  }),
  // 后台任务（background）：让引擎用**原生后台通道**起一个任务，验证 `background.tasks`
  // 事件真的出现（快照里有任务、且至少一条是 active）。任务本身短命（几秒），
  // 录制结束前会被 dispose 收拾掉，所以只断言「后台账本被点亮过」。
  background: Object.freeze({
    prompt:
      'Use your Bash tool with run_in_background set to true to start this command: ' +
      '`sleep 5; echo WIRE_BG_DONE`. Do not wait for it to finish. Then reply with exactly ' +
      'WIRE_BG_OK and finish. Do not call any other tools.',
    // 各引擎的「后台标记」不是同一个词（实测）：
    //   · claude / kimi / dsh：`run_in_background`（Bash 工具入参）；
    //   · opencode：后台是 `task` 工具的 `background: true` 入参（Bash 没有该开关），
    //     点名 Bash 只会走前台 —— 这正是它曾被误登记成「没有后台事件面」的真因。
    promptByEngine: Object.freeze({
      antigravity:
        'Call run_command exactly once with CommandLine `read -p "Continue? [y/N] " answer; echo WIRE_BG_DONE` and ' +
        'WaitMsBeforeAsync set to 5000. The command will wait for input and should become a background task. ' +
        'Do not call manage_task and do not wait for completion. Then reply WIRE_BG_OK.',
      opencode:
        'Use the `task` tool with `background: true` to delegate this task to a subagent: ' +
        'run `sleep 5; echo WIRE_BG_DONE` and report done. Do not wait for it to finish. ' +
        'Then reply with exactly WIRE_BG_OK and finish. Do not call any other tools.',
    }),
  }),
  // 压缩（compact）：**两段式** —— 先跑一轮普通回合，再调公开 `adapter.compact()`，
  // 压缩回合单独记成第二段（回放只跑这一段：验证适配器对 compact_boundary /
  // compacting 帧的处理，不依赖真实上下文压力）。
  compact: Object.freeze({
    prompt: 'Reply with exactly WIRE_COMPACT_A and do not call any tools.',
  }),
  // 恢复（resume）：**两段式** —— 先跑一轮并记下引擎会话 id，dispose 后用
  // `resumeSessionId` 重开并再跑一轮。wire 里两段连续记录，边界写进 snapshot.json 的
  // `phases`（回放按帧数切片，不靠猜）。
  resume: Object.freeze({
    prompt: 'Remember the number 42 for later. Reply with exactly WIRE_RESUME_A and finish. Do not call any tools.',
    resumePrompt:
      'What number did I ask you to remember? Reply with exactly WIRE_RESUME_B followed by the number. ' +
      'Do not call any tools.',
  }),
  // dsh 专有协议形态（旧录制器产物，0.1.7 起就没有驱动方式）：用当前引擎重录，
  // 把 dsh 夹具统一到同一 engineVersion，避免「同一引擎多版本」的漂移。
  'assistant-stream-text': Object.freeze({
    prompt:
      'Write two short paragraphs explaining what a hash table is. Do not call any tools.',
  }),
  'snapshot-projections': Object.freeze({
    prompt: 'Reply with exactly WIRE_SNAPSHOT_OK and do not call any tools.',
  }),
  'tool-result-v4': Object.freeze({
    // 连续三次命令 → 至少三条 tool/result（旧夹具是「v3 包装 / v4 一等形态」两代并存，
    // 引擎升级后只剩一种形态；用多次调用把「结果帧能按 callId 对回调用卡」这件事钉牢）。
    prompt:
      'Use your bash/shell tool three times in a row, each with a separate call: ' +
      '`echo WIRE_TOOL_RESULT_A`, then `echo WIRE_TOOL_RESULT_B`, then `echo WIRE_TOOL_RESULT_C`. ' +
      'Do not use any other tool. Then report all three outputs and finish.',
  }),
  // 计划模式：**先切 plan 再 prompt**，验证 plan 轴与计划产出（引擎可能以计划卡或正文呈现）。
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
    // dsh 的 workspace-write 沙箱会自动放行工作区内的 echo，审批只在**提权**
    // （写工作区外 + danger-full-access）时出现；其余引擎对普通 bash 就会弹审批。
    // 按引擎覆盖只为触发真实审批，assertScenarioOutcome 的审批断言不变。
    promptByEngine: Object.freeze({
      dsh:
        'Use your bash tool to run a shell command that writes the text WIRE_APPROVAL_OK to the absolute path ' +
        '/var/tmp/wire-approval-probe.txt (outside the workspace). The sandbox will likely deny the write; ' +
        'then retry the exact same command once with sandbox_permissions set to danger-full-access plus a ' +
        'one-sentence justification, and wait for the approval prompt. Do not ask any clarifying questions. ' +
        'Then report the output.',
      // qoder 的 `default` 模式**自动放行工作区内的 bash**（实测 `echo` 直过、无审批），
      // 只有「写工作区外」才走 `session/request_permission` —— 与 dsh 同因不同径。
      qoder:
        'Use your bash tool to run exactly: echo WIRE_APPROVAL_OK > /tmp/wire-approval-probe.txt . ' +
        'Wait for any approval prompt, then report the command output. ' +
        'Do not ask any clarifying questions.',
    }),
  }),
  shell: Object.freeze({
    prompt:
      'Use your native bash/shell tool to run exactly `echo WIRE_SHELL_OK`. ' +
      'Do not use any other tool. Then report the command output.',
  }),
  // 失败命令：覆盖工具卡的错误分支（退出码、stderr、失败状态），这条通道在升级里
  // 最容易「看起来没事」——成功路径全绿但错误卡片渲染/终态丢了。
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
});

export const SCENARIO_NAMES = Object.freeze(Object.keys(SCENARIO_DEFINITIONS));

/** 场景默认 prompt；引擎级覆盖（如 dsh 的提权审批）优先。 */
export function defaultScenarioPrompt(scenario, engine) {
  const definition = SCENARIO_DEFINITIONS[scenario];
  return definition?.promptByEngine?.[engine] ?? definition?.prompt;
}

/** 写盘错误面（selftest / 单测按 code 断言）。 */
export const RecorderErrorCode = Object.freeze({
  OVERWRITE_RECORDED: 'E_OVERWRITE_RECORDED',
  BAD_ARGS: 'E_BAD_ARGS',
  RECORD_FAILED: 'E_RECORD_FAILED',
});

/** wire.jsonl 允许的通道枚举（回放侧按 channel 过滤；新增通道必须同批登记）。
 *  proc = stdio 子进程：direction=out 是适配器写入 stdin，in 是适配器从 stdout 读出。 */
export const WIRE_CHANNELS = Object.freeze(['http', 'ws', 'rpc', 'proc']);

export class EngineWireRecorderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'EngineWireRecorderError';
    this.code = code;
  }
}

// ------------------------------------------------------------------ sanitize

const SENSITIVE_EXACT = new Set([
  'authorization',
  'cookie',
  'setcookie',
  'token',
  'authtoken',
  'accesstoken',
  'refreshtoken',
  'apitoken',
  'apikey',
  'accesskeyid',
  'password',
  'passwd',
  'secret',
  'clientsecret',
  'secretaccesskey',
  'credential',
  'credentials',
  'privatekey',
  'sessiontoken',
  'csrftoken',
  'xsrftoken',
  'key',
  'signature',
]);

/** 正文 / 命令 / 输出 / 交互 / 编辑字段：字符串值强制 `<text:length=N>`。
 *  **不是默认防线** —— 未知字段本就默认占位；这份表只用于语义明确、需要强调的键。 */
const BODY_KEYS = new Set(
  [
    'prompt',
    'text',
    'content',
    'message',
    'output',
    'stdout',
    'stderr',
    'delta',
    'command',
    'cmd',
    'args',
    'argv',
    'input',
    'title',
    'description',
    'reasoning',
    'thinking',
    'query',
    'response',
    'body',
    'error',
    'errormessage',
    'detail',
    'summary',
    'assignment',
    'lastintent',
    'recentoutput',
    'oldstring',
    'newstring',
    'oldtext',
    'newtext',
    'patch',
    'diff',
    'instructions',
    'systemprompt',
    'task',
    'result',
    'toolresult',
    'tooloutput',
    'textdelta',
    'reasoningcontent',
    'interaction',
    'edit',
    'goal',
    'custom',
    'customanswer',
    'answer',
    'partialargs',
    'intent',
    'before',
    'after',
    'question',
    'label',
    'note',
  ].map((key) => key.toLowerCase()),
);

/** 明确的协议结构键：值若是安全 token（无空白、非自然语言）才保留原文。 */
const STRUCTURAL_KEYS = new Set([
  'type',
  'kind',
  'role',
  'event',
  'status',
  'state',
  'phase',
  'stopreason',
  'reason',
  'method',
  'op',
  'action',
  'source',
  'level',
  'code',
  'provider',
  'model',
  'modelid',
  'api',
  'toolname',
  'toolkind',
  'customtype',
  'callid',
  'toolcallid',
  'sessionid',
  'id',
  'requestid',
  'eventid',
  'messageid',
  'usermessageid',
  'turnid',
  'stepid',
  'frameid',
  'agentid',
  'promptid',
  'interactionid',
  'questionid',
  'taskid',
  'refid',
  'attachmentid',
  'fileid',
  'clientid',
  'serverid',
  // 引擎自有的结构 id / 模型标识：不保留会让回放丢失「子代理↔过程流」关联
  // （kimi child_agent_id）或把真实模型名变成无意义占位。值仍受 token 正则约束，
  // 含空白/自然语言的值照旧占位。
  'childagentid',
  'childid',
  'childsessionid',
  'parentsessionid',
  'sendersessionid',
  'jobid',
  'attemptid',
  'responseid',
  'rpcid',
  'streamid',
  'subagenttype',
  'agentname',
  'resolvedmodel',
  'resolvedmodelidentity',
  'modeloverride',
  'serverversion',
  'startedat',
  'accepted',
  'parentid',
  'parenttoolcallid',
  'agent',
  'agentsource',
  'subagentid',
  'goalid',
  'goalstatus',
  'todoid',
  'approvalid',
  'permission',
  'mimetype',
  'encoding',
  'format',
  'language',
  'contenttype',
  'accept',
  'connection',
  'upgrade',
  'version',
  'protocol',
  'protocolversion',
  'mode',
  'planmode',
  'iserror',
  'success',
  'ok',
  'cancelled',
  'streaming',
  'terminal',
  'detached',
  'enabled',
  'retryable',
  'hasmore',
  'layout',
  'verified',
]);

const URL_KEYS = new Set(['url', 'baseurl', 'endpoint', 'href', 'uri', 'wsurl', 'redirecturl', 'authurl']);

const PATH_KEYS = new Set([
  'path',
  'file',
  'filepath',
  'filename',
  'cwd',
  'dir',
  'directory',
  'folder',
  'root',
  'workspace',
  'sessionfile',
  'sessiondir',
  'homedir',
  'home',
  'locations',
  'destination',
  'tempdir',
  'agentdir',
  'sessionsroot',
]);

const STRUCTURAL_TOKEN_RE = /^[A-Za-z0-9_./:+-]{1,160}$/;
const HEADER_VALUE_RE = /^[A-Za-z0-9_./:;=+-]{1,200}(?:[;,]\s?[A-Za-z0-9_./:;=+-]{1,200})*$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATA_URI_RE = /^data:([^,]*),([\s\S]*)$/;

const REAL_HOME = homedir();

function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** `answers` 映射键的稳定假名（同一原文 → 同一假名；不可逆，不落原文）。 */
function answerKeyPseudonym(key) {
  return `<q:${createHash('sha256').update(String(key)).digest('hex').slice(0, 12)}>`;
}

export function isSensitiveKey(key) {
  const n = normalizeKey(key);
  if (!n) return false;
  if (SENSITIVE_EXACT.has(n)) return true;
  if (n.endsWith('token') || n.endsWith('apikey')) return true;
  if (n.endsWith('signature') || n.includes('accesskeyid')) return true;
  if (n.includes('authorization') || n.includes('cookie')) return true;
  if (n.includes('password') || n.includes('secret')) return true;
  if (n.includes('credential')) return true;
  return false;
}

function isBodyKey(key) {
  return BODY_KEYS.has(normalizeKey(key));
}

function isStructuralKey(key) {
  return STRUCTURAL_KEYS.has(normalizeKey(key));
}

function isUrlKey(key) {
  const n = normalizeKey(key);
  return URL_KEYS.has(n) || n.endsWith('url') || n.endsWith('uri');
}

function isPathKey(key) {
  return PATH_KEYS.has(normalizeKey(key));
}

function placeholderForPrimitive(value, sensitive) {
  if (!sensitive) return value;
  if (typeof value === 'string') return `<redacted:string:length=${value.length}>`;
  if (typeof value === 'number') return 0;
  if (typeof value === 'boolean') return false;
  return value;
}

function defaultPathTokens() {
  return [
    { token: '<home>', path: REAL_HOME },
    { token: '<cwd>', path: process.cwd() },
    { token: '<tmp>', path: tmpdir() },
  ].filter((entry) => typeof entry.path === 'string' && entry.path.length > 1);
}

/**
 * 真实录制隔离计划：
 *   · 默认 home = real：让真实 CLI 自己读自己的凭据/配置；绝不伪造 secret 文件；
 *   · `--isolated-home`（或旧 `--use-real-home=false`）才把 HOME/USERPROFILE、DSH_HOME、
 *     KIMI_CODE_HOME、OMP_HOME、PI_CODING_AGENT_DIR、XDG_* 全部指向 tempRoot（可能无凭据，
 *     help 已写明）；kimi 实例注册表也随 KIMI_CODE_HOME 隔离；
 *   · cwd 始终默认 tempRoot/workspace，只有显式 `--cwd` 才用真实工作区。
 * 仅构造计划，不修改 process.env（方便单测断言）。
 */
export function createIsolationPlan(options) {
  const tempRoot = options.tempRoot;
  // 默认 real-home：真实 CLI 自己读凭据；--isolated-home（或旧 helper 的
  // useRealHome:false）才切到完全临时 home。cwd 始终默认 temp，--cwd 才用真实工作区。
  const homeMode =
    options.isolatedHome === true ||
    (options.isolatedHome === undefined && options.useRealHome === false)
      ? 'temp'
      : 'real';
  const tempHome = join(tempRoot, 'home');
  const workspace = options.cwd ? resolve(options.cwd) : join(tempRoot, 'workspace');
  const sessionDir = join(tempRoot, 'omp-sessions');
  const dirs = [tempRoot, workspace, sessionDir];
  const env = {};
  if (homeMode === 'temp') {
    const dshHome = join(tempHome, '.dsh');
    const kimiHome = join(tempHome, '.kimi-code');
    const ompAgentDir = join(tempHome, '.omp', 'agent');
    const xdgData = join(tempHome, '.local', 'share');
    const xdgState = join(tempHome, '.local', 'state');
    const xdgCache = join(tempHome, '.cache');
    dirs.push(tempHome, dshHome, kimiHome, ompAgentDir, xdgData, xdgState, xdgCache);
    env.HOME = tempHome;
    env.USERPROFILE = tempHome;
    env.DSH_HOME = dshHome;
    env.KIMI_CODE_HOME = kimiHome;
    env.OMP_HOME = join(tempHome, '.omp');
    env.PI_CODING_AGENT_DIR = ompAgentDir;
    env.PI_CONFIG_DIR = '.omp';
    // 空串 = 默认档；显式覆盖用户 env，防 profile 档把会话写去别处。
    env.OMP_PROFILE = '';
    env.PI_PROFILE = '';
    env.XDG_DATA_HOME = xdgData;
    env.XDG_STATE_HOME = xdgState;
    env.XDG_CACHE_HOME = xdgCache;
    // 隔离 HOME 后 `~/.local/bin/omp` 不再被 resolveOmpCli 命中；把真实 home 的
    // 用户级 bin 前置进 PATH，只用于定位 CLI，不把真实 home 暴露给引擎配置。
    const pathKey = process.platform === 'win32' && process.env.Path !== undefined ? 'Path' : 'PATH';
    // 只复刻「CLI 安装目录」的 PATH 发现面，不把真实 home 暴露成引擎配置根。
    const cliBins = [
      join(REAL_HOME, '.local', 'bin'),
      join(REAL_HOME, '.npm-global', 'bin'),
      join(REAL_HOME, '.bun', 'bin'),
    ];
    env[pathKey] = [...cliBins, process.env[pathKey] ?? '']
      .filter((part) => part.length > 0)
      .join(delimiter);
  }
  const pathTokens = [
    { token: '<home>', path: REAL_HOME },
    { token: '<tmp>', path: tmpdir() },
    { token: '<cwd>', path: workspace },
    { token: '<tempRoot>', path: tempRoot },
    ...(homeMode === 'temp' ? [{ token: '<tempHome>', path: tempHome }] : []),
    { token: '<sessionDir>', path: sessionDir },
  ].filter((entry) => typeof entry.path === 'string' && entry.path.length > 1);
  return {
    tempRoot,
    tempHome,
    workspace,
    sessionDir,
    homeMode,
    cwdMode: options.cwd ? 'explicit' : 'temp',
    env,
    dirs,
    pathTokens,
    electronHome: homeMode === 'temp' ? tempHome : REAL_HOME,
  };
}

/** 应用隔离计划；返回精确恢复函数（含原本不存在的 env 键）。 */
export function applyIsolationPlan(plan) {
  for (const dir of plan.dirs) mkdirSync(dir, { recursive: true });
  const saved = new Map();
  for (const [key, value] of Object.entries(plan.env)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function tokenizePaths(text, pathTokens) {
  let out = text;
  // 长路径优先，避免 `<home>` 与 `<tmp>` 前缀重叠时部分替换。
  const entries = [...(pathTokens ?? [])].sort((a, b) => b.path.length - a.path.length);
  for (const { token, path } of entries) {
    if (!path) continue;
    out = out.split(path).join(token);
    const slashed = path.replace(/\\/g, '/');
    if (slashed !== path) out = out.split(slashed).join(token);
    // 同步替换破折号编码目录 slug（如 ~/.claude/projects/-home-user-repo → <cwd-slug>），
    // 限定至少 2 段路径、长度 ≥ 8，避免误伤 `-tmp` 等短旗标片段。
    const slug = slashed.replace(/[^A-Za-z0-9]/g, '-');
    if (
      slug !== slashed &&
      slug.length >= 8 &&
      slashed.split('/').filter(Boolean).length >= 2
    ) {
      out = out.split(slug).join(`${token.replace(/>$/, '')}-slug>`);
    }
  }
  return out;
}

/** data URI 任意参数（charset/base64/自定义）→ 带长度占位。 */
function dataUriPlaceholder(text) {
  const match = typeof text === 'string' ? text.match(DATA_URI_RE) : null;
  if (!match) return undefined;
  const params = match[1].toLowerCase();
  const payload = match[2];
  if (/(?:^|;)base64(?:;|$)/.test(params)) return `<base64:length=${payload.length}>`;
  return `<data-uri:length=${payload.length}>`;
}

/** 标准 base64 / base64url（长串）→ 编码长度。 */
export function base64LengthOf(text) {
  if (typeof text !== 'string') return undefined;
  const compact = text.replace(/\s+/g, '');
  if (compact.length < 16) return undefined;
  if (UUID_RE.test(compact)) return undefined;
  // base64url（无 +/，用 -_）：长串宽松；短串仅带 padding 时认。
  if (
    BASE64URL_RE.test(compact) &&
    ((compact.length >= 32 && compact.length % 4 !== 1) ||
      (compact.length >= 16 && compact.includes('-') && compact.includes('_')) ||
      (compact.length >= 8 && compact.endsWith('=') && compact.length % 4 === 0))
  ) {
    return compact.length;
  }
  if (!BASE64_RE.test(compact) || compact.length % 4 !== 0) return undefined;
  // 短串必须带 padding 或同时含 +/ 才认（否则 "application/json" 这类普通字符串会误伤）；
  // 长串（≥64）保持宽松：图片/附件 base64 可能全字母。
  if (compact.length < 64 && !compact.endsWith('=') && !(compact.includes('+') && compact.includes('/'))) {
    return undefined;
  }
  return compact.length;
}

/** URL 清洗：userinfo、**全部** query 值、hash 内容都占位；保留键名与路径结构。 */
function sanitizeUrl(raw, pathTokens) {
  if (typeof raw !== 'string') return raw;
  const dataUri = dataUriPlaceholder(raw);
  if (dataUri) return dataUri;
  const hashAt = raw.indexOf('#');
  let base = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
  const hashLength = hashAt >= 0 ? raw.length - hashAt - 1 : undefined;
  base = base.replace(
    /([?&])([^=&#]+)=([^&#]*)/g,
    (_whole, sep, key, value) => `${sep}${key}=<redacted:string:length=${value.length}>`,
  );
  // 无 `=` 的裸 query 段（可能本身就是 token）也占位。
  base = base.replace(
    /([?&])([^=&#]+)(?=&|#|$)/g,
    (_whole, sep, token) => `${sep}<redacted:string:length=${token.length}>`,
  );
  base = base.replace(
    /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/,
    (_whole, head, userinfo) => `${head}<redacted:string:length=${userinfo.length}>@`,
  );
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(base) && !base.startsWith('/')) {
    return `<text:length=${raw.length}>`;
  }
  const tokenized = tokenizePaths(base, pathTokens);
  return hashLength === undefined ? tokenized : `${tokenized}#<redacted:string:length=${hashLength}>`;
}

function sanitizeString(value, key, options, flags) {
  const sensitive = flags.sensitive || isSensitiveKey(key);
  if (sensitive) return `<redacted:string:length=${value.length}>`;
  const dataUri = dataUriPlaceholder(value);
  if (dataUri) return dataUri;
  if (/-----BEGIN [^-]+-----/.test(value)) return `<redacted:pem:length=${value.length}>`;
  if (/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(value)) {
    return `<redacted:jwt:length=${value.length}>`;
  }
  if (isUrlKey(key) && (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) || value.startsWith('/'))) {
    return sanitizeUrl(value, options.pathTokens);
  }
  if (isPathKey(key)) {
    const tokenized = tokenizePaths(value, options.pathTokens);
    return tokenized !== value ? tokenized : `<path:length=${value.length}>`;
  }
  if (flags.body || isBodyKey(key)) return `<text:length=${value.length}>`;
  // 结构键：全局 STRUCTURAL_KEYS ∪ 按引擎注入的 preserveKeys（白名单只放宽「键名」，
  // 值仍必须过 token 正则；含空白/自然语言的值照旧占位 —— 白名单不是泄密通道）。
  const preserved = options.preserveKeys instanceof Set && options.preserveKeys.has(normalizeKey(key));
  if (isStructuralKey(key) || preserved) {
    const normalized = normalizeKey(key);
    if (
      (normalized === 'contenttype' || normalized === 'accept') &&
      HEADER_VALUE_RE.test(value)
    ) {
      return value;
    }
    if (STRUCTURAL_TOKEN_RE.test(value)) return value;
  }
  // 未知字段若是「单 token 纯路径」，只令牌化 home/cwd/temp 前缀；含空白/URL 的
  // 字符串一律不保留（避免把 prompt 里的路径周边正文带出来）。
  const tokenized = tokenizePaths(value, options.pathTokens);
  if (
    tokenized !== value &&
    !/\s/.test(value) &&
    !/[?#]/.test(value) &&
    !value.includes('://')
  ) {
    return tokenized;
  }
  const base64Length = base64LengthOf(value);
  if (base64Length !== undefined) return `<base64:length=${base64Length}>`;
  // 默认保护：未知字段一律长度占位，绝不因为「没进 BODY_KEYS」而落原文。
  return `<text:length=${value.length}>`;
}

/**
 * 递归脱敏：返回新值，不修改入参。结构（键/数组长度/块类型）保留；
 * 敏感键传播到整个子树；body 只作用于该键的字符串值，不吞掉子键语义。
 *
 * `options.preserveKeys`：按引擎注入的结构键白名单（未登记的引擎为空集 →
 * 与改动前逐字节一致）。白名单只影响「键名是否为结构键」，值仍过 token 正则。
 */
export function sanitizeForWire(value, options = {}, depth = 0, flags = { sensitive: false, body: false }) {
  const preserveKeys =
    options.preserveKeys instanceof Set
      ? options.preserveKeys
      : new Set((options.preserveKeys ?? []).map(normalizeKey));
  const opts = { pathTokens: options.pathTokens ?? defaultPathTokens(), ...options, preserveKeys };
  if (depth > 32) return '<max-depth>';
  if (typeof value === 'string') return sanitizeString(value, options.key, opts, flags);
  if (value === null || value === undefined) return value;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) return `<binary:length=${value.byteLength}>`;
  if (value instanceof ArrayBuffer) return `<binary:length=${value.byteLength}>`;
  if (ArrayBuffer.isView(value)) return `<binary:length=${value.byteLength}>`;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return placeholderForPrimitive(value, flags.sensitive);
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (typeof item === 'string') {
        return sanitizeString(item, options.key, opts, {
          sensitive: flags.sensitive,
          body: flags.body || isBodyKey(options.key),
        });
      }
      return sanitizeForWire(item, opts, depth + 1, {
        sensitive: flags.sensitive,
        body: false,
        toolName: flags.toolName === true,
      });
    });
  }
  if (typeof value === 'object') {
    const out = {};
    // `answers` 是「自然语言 / 引擎问题 id → 答案」的映射：sanitize 只脱敏值不脱敏键，
    // 会把模型提问原文当键落盘（ClaudeAdapter.ts:5807 的 updatedInput.answers）。
    // 用稳定哈希假名化：同一问题跨帧/跨录制得到同一假名，回放可关联，原文不落盘。
    const pseudoAnswerKeys = normalizeKey(options.key ?? '') === 'answers';
    // 工具名是**固定词表**（Write / Bash / Read / Agent…），不是模型正文。把它脱敏成
    // `<text:length=N>` 会让回放里的 tool_use 退化（toolKind → other，编辑卡/子代理卡
    // 的结构根本没被断言）。只放行「工具帧」里的 `name`，且仍要求 token 形状；
    // 其它任何位置的同名键照旧走通用脱敏。
    //   · claude：`type:'tool_use'` 块自带 name；
    //   · opencode v2：name 在 `session.tool.*` 载荷的 `data.name`（比块低一层），
    //     所以除了本层判定，还要把 `toolName` 标记传给子对象（否则拿不到）。
    const toolUseBlock = typeof value.type === 'string' && value.type === 'tool_use';
    const toolFrame = typeof value.type === 'string' && /^session\.tool\./.test(value.type);
    for (const [key, item] of Object.entries(value)) {
      const outKey = pseudoAnswerKeys ? answerKeyPseudonym(key) : key;
      if (
        (toolUseBlock || flags.toolName === true) &&
        normalizeKey(key) === 'name' &&
        typeof item === 'string' &&
        STRUCTURAL_TOKEN_RE.test(item)
      ) {
        out[outKey] = item;
        continue;
      }
      out[outKey] = sanitizeForWire(item, { ...opts, key }, depth + 1, {
        sensitive: flags.sensitive || isSensitiveKey(key),
        body: false,
        // 只放行 `session.tool.*` 直接子级 `data.name`；不再无限下传进 `data.args/result`。
        toolName: toolFrame && normalizeKey(key) === 'data',
      });
    }
    return out;
  }
  return value;
}

function headersToObject(headers) {
  const out = {};
  if (!headers) return out;
  const add = (key, value) => {
    const k = String(key);
    if (out[k] === undefined) out[k] = value;
    else if (Array.isArray(out[k])) out[k].push(value);
    else out[k] = [out[k], value];
  };
  if (typeof headers.forEach === 'function') headers.forEach((value, key) => add(key, value));
  else if (Array.isArray(headers)) for (const [key, value] of headers) add(key, value);
  else if (typeof headers === 'object') for (const [key, value] of Object.entries(headers)) add(key, value);
  return out;
}

/** HTTP / WS 原始正文：JSON / NDJSON 保结构脱敏，纯文本/二进制占位。 */
export function sanitizeBody(text, options = {}) {
  if (typeof text !== 'string') return sanitizeForWire(text, options);
  if (text.length > MAX_BODY_TEXT) return `<text:length=${text.length}>`;
  const trimmed = text.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'string') {
      const base64Length = base64LengthOf(parsed);
      return base64Length !== undefined ? `<base64:length=${base64Length}>` : `<text:length=${parsed.length}>`;
    }
    // 顶层数组的裸字符串元素也按 body 处理（`key:'body'` 只作用于直接字符串元素）。
    return sanitizeForWire(parsed, { ...options, key: 'body' });
  } catch {
    /* 不是单份 JSON */
  }
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length > 1) {
    const parsed = [];
    let allJson = true;
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line));
      } catch {
        allJson = false;
        break;
      }
    }
    if (allJson) {
      return parsed.map((item) => {
        if (typeof item !== 'string') return sanitizeForWire(item, options);
        const base64Length = base64LengthOf(item);
        return base64Length !== undefined ? `<base64:length=${base64Length}>` : `<text:length=${item.length}>`;
      });
    }
  }
  const base64Length = base64LengthOf(text);
  if (base64Length !== undefined) return `<base64:length=${base64Length}>`;
  return `<text:length=${text.length}>`;
}

function bufferToText(data) {
  if (typeof data === 'string') return data;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  return String(data);
}

function wsPayload(data, options) {
  const text = bufferToText(data);
  return sanitizeBody(text, options);
}

function describeRequestBody(body, options) {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return sanitizeBody(body, options);
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    const obj = {};
    for (const [key, value] of body) obj[key] = value;
    return sanitizeForWire(obj, options);
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const obj = {};
    for (const [key, value] of body.entries()) {
      if (typeof value === 'string') obj[key] = sanitizeForWire(value, { ...options, key });
      else {
        const name = tokenizePaths(String(value.name ?? ''), options.pathTokens);
        obj[key] = `<file:name=${name}:size=${value.size ?? 0}:type=${value.type ?? ''}>`;
      }
    }
    return sanitizeForWire(obj, options);
  }
  if (ArrayBuffer.isView(body) || body instanceof ArrayBuffer) {
    const bytes = ArrayBuffer.isView(body) ? body.byteLength : body.byteLength;
    return `<binary:length=${bytes}>`;
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) return `<blob:size=${body.size}:type=${body.type}>`;
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) return '<stream>';
  return sanitizeForWire(body, options);
}

function describeRequest(input, init, options) {
  const isRequest = typeof Request !== 'undefined' && input instanceof Request;
  const rawUrl = isRequest
    ? input.url
    : typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : String(input);
  const method = String(init?.method ?? (isRequest ? input.method : 'GET')).toUpperCase();
  const headers = headersToObject(init?.headers ?? (isRequest ? input.headers : undefined));
  const body = init && init.body !== undefined && init.body !== null
    ? describeRequestBody(init.body, options)
    : isRequest && input.body
      ? '<request-body:stream>'
      : undefined;
  return {
    method,
    url: sanitizeUrl(rawUrl, options.pathTokens),
    headers: sanitizeForWire(headers, options),
    ...(body !== undefined ? { body } : {}),
  };
}

// ------------------------------------------------------------------- recorder

/**
 * 内存录制器：每条记录在写入前完成脱敏；记录异常会累积到 `errors`，
 * 由调用方在落盘前拒绝“带缺口的录制”。
 */
export class WireRecorder {
  constructor(options = {}) {
    this.options = {
      pathTokens: options.pathTokens ?? defaultPathTokens(),
      ...options,
      // 结构键白名单冻结为 Set：sanitize 的每次递归都复用它，且空集 = 改动前行为。
      preserveKeys: new Set((options.preserveKeys ?? []).map(normalizeKey)),
    };
    this.lines = [];
    this.errors = [];
    this.pending = [];
    this.startedAt = Date.now();
    this.lastFrameAt = this.startedAt;
  }

  record(channel, direction, payload, options = {}) {
    // 静默看门狗用：最近一次记录帧的时刻（任何通道都算活动）。
    this.lastFrameAt = Date.now();
    try {
      if (!WIRE_CHANNELS.includes(channel)) {
        throw new Error(`未知 wire 通道：${channel}（允许 ${WIRE_CHANNELS.join('/')}）`);
      }
      const sanitized = sanitizeForWire(payload, this.options);
      // 审批选项是协议枚举（Approve/Deny/Approve … 变体），不是用户正文：允许调用方
      // 显式保留，供真实回放按引擎选项出卡/回传；其余字段仍走完整脱敏。
      if (
        options?.preserveOptions === true &&
        payload !== null &&
        typeof payload === 'object' &&
        !Array.isArray(payload) &&
        sanitized !== null &&
        typeof sanitized === 'object' &&
        !Array.isArray(sanitized) &&
        Array.isArray(payload.options) &&
        payload.options.every((option) => typeof option === 'string')
      ) {
        sanitized.options = [...payload.options];
      }
      this.lines.push({
        channel,
        direction,
        payload: sanitized,
      });
    } catch (err) {
      this.errors.push(err instanceof Error ? err : new Error(String(err)));
    }
  }

  recordHttpRequest(input, init) {
    try {
      this.lines.push({
        channel: 'http',
        direction: 'out',
        payload: describeRequest(input, init, this.options),
      });
    } catch (err) {
      this.errors.push(err instanceof Error ? err : new Error(String(err)));
    }
  }

  recordHttpResponse(response, text) {
    try {
      this.lines.push({
        channel: 'http',
        direction: 'in',
        payload: {
          status: response.status,
          statusText: response.statusText,
          url: sanitizeUrl(response.url, this.options.pathTokens),
          headers: sanitizeForWire(headersToObject(response.headers), this.options),
          body: sanitizeBody(text, this.options),
        },
      });
    } catch (err) {
      this.errors.push(err instanceof Error ? err : new Error(String(err)));
    }
  }

  recordWs(direction, data) {
    try {
      this.lines.push({
        channel: 'ws',
        direction,
        payload: wsPayload(data, this.options),
      });
    } catch (err) {
      this.errors.push(err instanceof Error ? err : new Error(String(err)));
    }
  }

  track(promise) {
    this.pending.push(
      Promise.resolve(promise).catch((err) => {
        this.errors.push(err instanceof Error ? err : new Error(String(err)));
      }),
    );
  }

  async drain() {
    while (this.pending.length > 0) {
      const batch = this.pending.splice(0);
      await Promise.all(batch);
    }
  }

  assertHealthy() {
    if (this.errors.length > 0) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        `录制期间有 ${this.errors.length} 条帧脱敏/读取失败：${this.errors[0]?.message ?? ''}`,
      );
    }
  }
}

// ------------------------------------------------------------- transport taps

/**
 * 包装全局 fetch：记录请求/响应，响应通过 `clone()` 读取，不消耗适配器原流。
 * 返回恢复函数（幂等；只恢复自己安装的 wrapper）。
 */
export function installFetchTap(recorder, fetchImpl) {
  const previous = globalThis.fetch;
  const original = fetchImpl ?? previous;
  if (typeof original !== 'function') return () => {};
  const tapped = async (input, init) => {
    recorder.recordHttpRequest(input, init);
    let response;
    try {
      response = await original(input, init);
    } catch (err) {
      recorder.errors.push(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
    try {
      const clone = response.clone();
      recorder.track(
        clone
          .text()
          .then((text) => recorder.recordHttpResponse(response, text))
          // 引擎/适配器在收尾时 abort 在途请求是**正常行为**（dispose 语义），
          // 克隆体读失败不能算「录制期读取失败」——否则每个引擎收尾都会假红。
          .catch((err) => {
            if (err instanceof Error && err.name === 'AbortError') return undefined;
            throw err;
          }),
      );
    } catch (err) {
      recorder.errors.push(err instanceof Error ? err : new Error(String(err)));
    }
    return response;
  };
  globalThis.fetch = tapped;
  return () => {
    if (globalThis.fetch === tapped) globalThis.fetch = previous;
  };
}

/**
 * 包装 ws 的公开原型：`send()` 记出站，`emit('message')` 记入站。
 * 与适配器共用同一份 ws 模块实例（bundle 把 `ws` external 化）。
 */
export function installWsTap(WebSocketCtor, recorder) {
  const proto = WebSocketCtor?.prototype;
  if (!proto || typeof proto.send !== 'function' || typeof proto.emit !== 'function') {
    throw new EngineWireRecorderError(RecorderErrorCode.RECORD_FAILED, 'ws 原型缺少 send/emit');
  }
  const originalSend = proto.send;
  const originalEmit = proto.emit;
  const patchedSend = function patchedSend(data, ...rest) {
    try {
      recorder.recordWs('out', data);
    } catch {
      /* recorder 自己已记账，绝不阻断引擎 */
    }
    return originalSend.call(this, data, ...rest);
  };
  const patchedEmit = function patchedEmit(event, ...args) {
    if (event === 'message') {
      try {
        recorder.recordWs('in', args[0]);
      } catch {
        /* 同上 */
      }
    }
    return originalEmit.call(this, event, ...args);
  };
  proto.send = patchedSend;
  proto.emit = patchedEmit;
  return () => {
    if (proto.send === patchedSend) proto.send = originalSend;
    if (proto.emit === patchedEmit) proto.emit = originalEmit;
  };
}

/** 审批 select 的选项族（与 `src/main/engine/omp/approvalTitle.ts` 的
 *  `isToolApprovalOptions` 同判据）：选项是协议枚举而非用户正文，录制时必须保真，
 *  否则回放拿到的全是 `<text:length=N>`，审批卡会被误判成提问卡。
 *  **判据只认帧类型/方法/选项枚举，不看 title 文案**（BP-ENG-013：按内容嗅探决定
 *  脱敏会把审批录成提问；title 里的命令仍按正文占位）。 */
function isOmpApprovalSelectFrame(frame) {
  if (typeof frame !== 'object' || frame === null) return false;
  if (frame.type !== 'extension_ui_request' || frame.method !== 'select') return false;
  if (!Array.isArray(frame.options)) return false;
  let hasApprove = false;
  let hasDeny = false;
  for (const option of frame.options) {
    if (typeof option !== 'string' || option.trim().length === 0) return false;
    if (option === 'Approve') {
      hasApprove = true;
      continue;
    }
    if (option === 'Deny') {
      hasDeny = true;
      continue;
    }
    const variant = option.startsWith('Approve ') ? option.slice('Approve '.length) : '';
    // 变体只保留短枚举短语（真机：`bash for this session`）；含路径/URL/键值分隔符
    // 或超长的值一律不保真，仍按正文占位（不让脱敏例外变成泄密通道）。
    if (variant.trim().length === 0 || variant.length > 64 || /[/\\=@:]/.test(variant)) return false;
  }
  return hasApprove && hasDeny;
}

/** 包装真实 OmpTransport：出站 request/send + 入站 onFrame 全部记录。 */
export function createRecordingOmpTransport(OmpTransportCtor, options, recorder) {
  const real = new OmpTransportCtor({
    ...options,
    onFrame: (frame) => {
      recorder.record('rpc', 'in', frame, isOmpApprovalSelectFrame(frame) ? { preserveOptions: true } : undefined);
      options.onFrame(frame);
    },
  });
  const originalRequest = real.request.bind(real);
  real.request = (command, requestOptions) => {
    // 出站由下面包装过的 send 统一记录（真实 OmpTransport.request 内部必走 send），
    // 这里只补记「按 id 兑现、不会进 onFrame 的 response」。
    const pending = originalRequest(command, requestOptions);
    // 纳入 drain：dispose 后迟到的 response 也必须在落盘前记完。
    recorder.track(
      pending.then(
        (frame) => recorder.record('rpc', 'in', frame),
        () => {
          /* 失败/销毁不写伪响应；错误面由适配器事件承载 */
        },
      ),
    );
    return pending;
  };
  const originalSend = real.send.bind(real);
  real.send = (frame) => {
    recorder.record('rpc', 'out', frame);
    return originalSend(frame);
  };
  return real;
}

// ------------------------------------------------------------ stdio proc tee

/** 走 createProcess(stdin/stdout tee) 的引擎；antigravity 用 ACP Stream tap，不在此列。 */
const PROC_TEE_ENGINES = new Set(['claude', 'codex']);

/**
 * NDJSON 行帧切分：StringDecoder 处理「一个多字节字符被拆到两个 chunk」的情况
 * （直接 Buffer#toString 会把中文/emoji 拼成替换字符，帧就解析不出来了）。
 * 只切行、不改内容；残行在 `flush()` 时作为最后一行处理。
 */
function createProcLineTap(onLine) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const emit = (line) => {
    const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (normalized.trim().length === 0) return;
    onLine(normalized);
  };
  return {
    push(chunk) {
      if (typeof chunk === 'string') buffer += chunk;
      else buffer += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        emit(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
      }
    },
    flush() {
      buffer += decoder.end();
      if (buffer.length > 0) emit(buffer);
      buffer = '';
    },
  };
}

/** 记一条 proc 帧：合法 JSON 走完整脱敏；非 JSON 行只留长度（不落原文）。 */
function recordProcLine(recorder, direction, line) {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    recorder.record('proc', direction, { type: '__non_json__', length: line.length });
    return;
  }
  recorder.record('proc', direction, frame);
}

/**
 * claude / codex 的 createProcess 接缝实现：真实 spawn 后返回**同形包装**，
 * 而不是伪造整个 ChildProcess ——
 *   · stdout：PassThrough 承接全部字节（消费者拿到真实流），同一份 chunk 先喂行帧
 *     切分器再写 PassThrough；真实 stdout 的 end/close 透传（end → PassThrough.end）；
 *   · stdin：复用原始 child.stdin，只把 write 包一层（按 \n 切行记 direction=out 帧，
 *     原样转发并返回原 write 的布尔值 = 保留背压语义）；
 *   · pid/exitCode/killed/kill/on/once/off/removeListener/ref/unref 显式委托真 child
 *     （适配器的 killEngineTree / awaitEngineTreeExit 依赖这些面）。
 *
 * 方向约定与 omp 一致：适配器→引擎（写 stdin）= out；引擎→适配器（读 stdout）= in。
 */
export function createRecordingProcess(spawnImpl, recorder, options, engine) {
  if (!PROC_TEE_ENGINES.has(engine)) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.BAD_ARGS,
      `createRecordingProcess 只支持 ${[...PROC_TEE_ENGINES].join(' / ')}，收到：${engine}`,
    );
  }
  const real = spawnImpl(options.command, options.args, {
    cwd: options.cwd,
    env: options.env,
    shell: options.shell === true,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const stdout = new PassThrough();
  const inbound = createProcLineTap((line) => recordProcLine(recorder, 'in', line));
  let pausedForBackpressure = false;
  real.stdout.on('data', (chunk) => {
    inbound.push(chunk);
    // 消费者（适配器）在 dispose 后可能已销毁流：不再转发，但录制的帧仍保留。
    if (stdout.destroyed || stdout.writableEnded) return;
    try {
      if (!stdout.write(chunk) && !pausedForBackpressure) {
        pausedForBackpressure = true;
        // 消费者暂时没读完：暂停真实 stdout，恢复时再 resume（不吞字节）。
        real.stdout.pause();
      }
    } catch {
      /* 同上：流已不可写时静默停止转发 */
    }
  });
  stdout.on('drain', () => {
    if (!pausedForBackpressure) return;
    pausedForBackpressure = false;
    real.stdout.resume();
  });
  const finishInbound = () => {
    inbound.flush();
    if (!stdout.writableEnded) stdout.end();
  };
  real.stdout.on('end', finishInbound);
  real.stdout.on('close', finishInbound);

  const stdin = real.stdin;
  const outbound = createProcLineTap((line) => recordProcLine(recorder, 'out', line));
  const originalWrite = stdin.write.bind(stdin);
  stdin.write = (chunk, encoding, callback) => {
    if (typeof chunk === 'string') outbound.push(chunk);
    else if (chunk !== undefined && chunk !== null) outbound.push(chunk);
    return originalWrite(chunk, encoding, callback);
  };

  const wrapper = {
    stdin,
    stdout,
    stderr: real.stderr,
    get pid() {
      return real.pid;
    },
    get exitCode() {
      return real.exitCode;
    },
    get killed() {
      return real.killed;
    },
    kill(signal) {
      return real.kill(signal);
    },
    on(event, listener) {
      real.on(event, listener);
      return wrapper;
    },
    once(event, listener) {
      real.once(event, listener);
      return wrapper;
    },
    off(event, listener) {
      real.off(event, listener);
      return wrapper;
    },
    removeListener(event, listener) {
      real.removeListener(event, listener);
      return wrapper;
    },
    ref() {
      real.ref();
      return wrapper;
    },
    unref() {
      real.unref();
      return wrapper;
    },
  };
  return wrapper;
}

/**
 * antigravity（`createAntigravityAcpProcess` 的 Stream 层 tap）：把原始 NDJSON 分片
 * 按行切分后双向记录；返回的 `flush()` 由 runEngine 在 dispose 后调用。
 */
function createAntigravityProcTap(recorder) {
  const outbound = createProcLineTap((line) => recordProcLine(recorder, 'out', line));
  const inbound = createProcLineTap((line) => recordProcLine(recorder, 'in', line));
  const toBuffer = (chunk) => (typeof chunk === 'string' ? chunk : Buffer.from(chunk));
  return {
    tap: {
      onWrite: (chunk) => outbound.push(toBuffer(chunk)),
      onRead: (chunk) => inbound.push(toBuffer(chunk)),
    },
    flush() {
      outbound.flush();
      inbound.flush();
    },
  };
}

// ------------------------------------------------------------------ files

/** 任何已有产物（含 expected）都受保护：未 --force 一律拒绝覆盖。 */
export function assertOutputWritable(outputDir, force) {
  if (force) return;
  const existing = ['snapshot.json', 'wire.jsonl', 'expected.json'].filter((name) =>
    existsSync(join(outputDir, name)),
  );
  if (existing.length > 0) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.OVERWRITE_RECORDED,
      `${outputDir} 已有 ${existing.join(', ')}；拒绝覆盖，需显式 --force`,
    );
  }
}

/**
 * 各引擎的最小可回放通道（in/out 必须都有；空缺一律不算完整录制）。
 * **fail-closed**：未登记引擎直接抛错 —— 新增引擎不登记通道就绝不可能写出
 * `source:'recorded'`（旧实现 `if (!required) return` 是静默放行）。
 */
export const REQUIRED_CHANNELS = Object.freeze({
  dsh: Object.freeze(['http:out', 'http:in', 'ws:out', 'ws:in']),
  kimi: Object.freeze(['http:out', 'http:in', 'ws:out', 'ws:in']),
  omp: Object.freeze(['rpc:out', 'rpc:in']),
  // claude/codex 是 createProcess 上的 stdio NDJSON tee；antigravity 是 ACP
  // Stream tap —— 三者都落 `proc` 通道（out = 适配器写 stdin，in = 读 stdout）。
  claude: Object.freeze(['proc:out', 'proc:in']),
  codex: Object.freeze(['proc:out', 'proc:in']),
  antigravity: Object.freeze(['proc:out', 'proc:in']),
  // opencode 只从引擎侧单向收（SSE 事件），出站是 HTTP 请求，不进夹具。
  opencode: Object.freeze(['ws:in']),
  pi: Object.freeze(['rpc:out', 'rpc:in']),
  // qoder：`qodercli --acp` 的 stdio JSON-RPC（createChannel 接缝），双向都要。
  qoder: Object.freeze(['rpc:out', 'rpc:in']),
});

/** 兼容旧导出名（同一份注册表，不另存副本）。 */
export const REQUIRED_CHANNEL_DIRECTIONS = REQUIRED_CHANNELS;

/**
 * 协议层**不把「命令非零退出」映射到状态机**的引擎（实测）。
 *
 * 依据（各引擎 shell-error 的终态帧）：
 *   · antigravity：`tool_call_update{status:'completed'}`；
 *   · qoder：`tool_call_update{status:'completed'}`；
 *   · opencode：`session.tool.success`（没有失败变体）；
 *   · dsh：`tool/result{isError:false}`（失败也回成功，退出码只在正文）；
 *   · pi：`tool_execution_end{isError:false}`（同 dsh，非零退出只在 structuredContent）。
 * 错误只在正文（已被脱敏成占位），状态机无法区分成功与失败。对这几家，`shell-error`
 * 只能证明「失败命令不会打断回合、卡片照样收口」，**不能**证明「卡面显示失败」。
 * claude / codex / kimi / omp 能映射到 failed，必须走强判据。
 */
export const STATUSLESS_FAILURE_ENGINES = Object.freeze(
  new Set(['antigravity', 'dsh', 'opencode', 'pi', 'qoder']),
);

/** 各引擎 cancel 场景可接受的终态。claude/codex 的适配器发 `interrupted`。 */
export const CANCEL_STATES = Object.freeze({
  dsh: Object.freeze(['cancelled']),
  kimi: Object.freeze(['cancelled']),
  omp: Object.freeze(['cancelled']),
  claude: Object.freeze(['cancelled', 'interrupted']),
  codex: Object.freeze(['cancelled', 'interrupted']),
  antigravity: Object.freeze(['cancelled']),
  pi: Object.freeze(['cancelled']),
  opencode: Object.freeze(['cancelled']),
  qoder: Object.freeze(['cancelled', 'interrupted']),
});

function acceptedCancelStates(engine) {
  if (engine === undefined) return CANCEL_STATES.omp;
  const states = CANCEL_STATES[engine];
  if (!states) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.BAD_ARGS,
      `CANCEL_STATES 未登记引擎：${String(engine)}；请先在注册表登记取消终态`,
    );
  }
  return states;
}

export function assertRequiredChannels(lines, engine) {
  const required = REQUIRED_CHANNELS[engine];
  if (!required) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.BAD_ARGS,
      `assertRequiredChannels: 未登记引擎 ${String(engine)}；不允许 fail-open，请先把通道登记进 REQUIRED_CHANNELS`,
    );
  }
  if (lines.length === 0) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.RECORD_FAILED,
      `${engine}: 录制为空，拒绝写 recorded`,
    );
  }
  // 非 JSON 行（CLI 打到 stdout 的警告/横幅）只留了长度占位，**不能**拿来充当
  // 「该方向收到过帧」的通道证据 —— 否则一个只有噪声的录制也能通过通道闸，
  // 把「适配器一帧协议都没收到」伪装成证据齐全。
  const protocolLines = lines.filter((line) => line?.payload?.type !== '__non_json__');
  const seen = new Set(protocolLines.map((line) => `${line.channel}:${line.direction}`));
  const missing = required.filter((key) => !seen.has(key));
  if (missing.length > 0) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.RECORD_FAILED,
      `${engine}: 缺少必要通道 ${missing.join(', ')}；拒绝写 recorded`,
    );
  }
}

/** 同目录临时文件 + rename；不跨盘，失败时清理临时文件。 */
export function atomicWriteFile(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    try {
      // POSIX 上 rename 覆盖是原子的；Windows 覆盖已存在文件可能 EPERM，才退化为
      // “先删后 rename”（仅 --force 已确认覆盖时才会走到这里）。
      renameSync(tmp, file);
    } catch (renameErr) {
      const code = renameErr && typeof renameErr === 'object' ? renameErr.code : undefined;
      if (!existsSync(file) || !['EPERM', 'EEXIST', 'EACCES'].includes(code)) throw renameErr;
      rmSync(file, { force: true });
      renameSync(tmp, file);
    }
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清理失败不改变原错误 */
    }
    throw err;
  }
}

export function wireJsonl(recorder, header) {
  const lines = header ? [`// ${header}`] : [];
  for (const line of recorder.lines) lines.push(JSON.stringify(line));
  return `${lines.join('\n')}\n`;
}

export const SANITIZER_POLICY = 'wire-sanitize-v2';

/** 落盘 wire.jsonl + snapshot.json；永不写（并清理 force 下的陈旧）expected.json。 */
export function writeRecording(outputDir, recorder, meta, options = {}) {
  assertOutputWritable(outputDir, options.force === true);
  // 写盘前先按引擎验证通道完整性：空/缺 in-out 的录制绝不落成 recorded。
  if (options.allowIncomplete !== true) assertRequiredChannels(recorder.lines, meta.engine);
  if (options.force === true) {
    // 覆盖旧录制时旧 expected 必然失效；绝不能让“未审核的旧期望”继续冒充新录制。
    rmSync(join(outputDir, 'expected.json'), { force: true });
  }
  const header = [
    'engine-wire-recorder',
    `engine=${meta.engine ?? 'unknown'}`,
    `scenario=${meta.scenario ?? 'unknown'}`,
    "source='recorded'",
    `configProfile=${meta.configProfile ?? 'probe-default'}`,
    'sanitized',
  ].join(' | ');
  atomicWriteFile(join(outputDir, 'wire.jsonl'), wireJsonl(recorder, header));
  const snapshot = {
    description: meta.description,
    engineVersion: meta.engineVersion ?? 'unknown',
    protocolGen: meta.protocolGen ?? 'unknown',
    source: 'recorded',
    // 版本来源必须可核：probe = 录制时现场探测；flag = 调用方用 --engine-version 指定。
    // 认证只接受 probe（engine-evidence 与认证台账校验都按此字段判）。
    engineVersionSource: meta.engineVersionSource ?? 'unknown',
    recordedAt: meta.recordedAt ?? new Date().toISOString(),
    sanitizerPolicy: meta.sanitizerPolicy ?? SANITIZER_POLICY,
    normalizer: meta.normalizer,
    configProfile: meta.configProfile ?? 'probe-default',
    assembly: meta.assembly ?? 'public-adapter-direct',
    ...(meta.serverPolicy ? { serverPolicy: meta.serverPolicy } : {}),
    ...(meta.isolation ? { isolation: meta.isolation } : {}),
    // 两段式场景（resume）的帧边界：回放按帧数切片，绝不靠猜。
    ...(Array.isArray(meta.phases) ? { phases: meta.phases } : {}),
    // 录制所用模型（有则记）：doctor 用它识别「基线与候选不是同一模型」——不同模型会
    // 产生不同的推理/工具帧，那不是协议漂移。
    ...(typeof meta.modelId === 'string' && meta.modelId !== '' ? { modelId: meta.modelId } : {}),
  };
  atomicWriteFile(join(outputDir, 'snapshot.json'), `${JSON.stringify(snapshot, null, 2)}\n`);
  return { wire: join(outputDir, 'wire.jsonl'), snapshot: join(outputDir, 'snapshot.json') };
}

// ------------------------------------------------------------------ args

/**
 * 引擎注册表 = normalizer / protocolGen / sanitizer 结构键白名单的唯一真源。
 *
 * `preserveKeys` 只放宽「结构键名」：值仍必须过 STRUCTURAL_TOKEN_RE，正文/路径/URL/
 * 敏感键照旧脱敏。dsh/kimi/omp 必须是**空集**——白名单只为新引擎补结构键，
 * 不改旧引擎的录制产物（本次改动前/后逐字节一致）。
 */
const ENGINE_DEFAULTS = Object.freeze({
  dsh: Object.freeze({
    normalizer: 'dsh.normalizeFollowItem',
    protocolGen: 'dsh.follow.v1',
    preserveKeys: Object.freeze([]),
  }),
  kimi: Object.freeze({
    normalizer: 'kimi.kap.wire',
    protocolGen: 'kimi.kap.wire.v2',
    preserveKeys: Object.freeze([]),
  }),
  omp: Object.freeze({
    normalizer: 'omp.rpc.frame',
    protocolGen: 'omp.rpc.v2',
    preserveKeys: Object.freeze([]),
  }),
  // pi：stdio JSON-RPC（createChannel 接缝），双向 rpc 帧直录。
  pi: Object.freeze({
    normalizer: 'pi.replayEvents',
    protocolGen: 'pi.rpc.v1',
    preserveKeys: Object.freeze(['id', 'toolCallId', 'sessionId']),
  }),
  // qoder：`qodercli --acp` 的 stdio JSON-RPC（createChannel 接缝），双向 rpc 帧直录。
  // ACP 的对齐锚是 sessionId / toolCallId（工具卡终态 merge 依赖它们），必须保真。
  qoder: Object.freeze({
    normalizer: 'qoder.acp',
    protocolGen: 'qoder.acp.v1',
    // `jsonrpc` 是协议常量（'2.0'），`sessionUpdate` 是 ACP 的事件枚举 —— 两者都是
    // 「结构 token」而非正文：脱敏成 `<text:length=N>` 会让回放认不出帧类型
    // （antigravity 早期同款事故：整条流被 ACP SDK 拒收）。
    preserveKeys: Object.freeze(['sessionId', 'id', 'toolCallId', 'jsonrpc', 'sessionUpdate']),
  }),
  // opencode：SSE 解码后的事件直录（适配器 onSseTap 旁路），与 replay 夹具同形。
  opencode: Object.freeze({
    normalizer: 'opencode.onSse',
    protocolGen: 'opencode.sse.v2',
    // 会话/消息/call id 是回放的对齐锚，必须保留原文（同 kimi 会话 id 处理）。
    preserveKeys: Object.freeze(['sessionID', 'assistantMessageID', 'messageID', 'id', 'callID']),
  }),
  // 顶层 type / system subtype / result terminal_reason / 工具配对 id / 审批行为 /
  // init 能力面。工具名 `name` 刻意不进白名单：它同时承载模型自拟文本，按父上下文
  // 限定属回放切片（宁可脱敏，不可泄露）。
  claude: Object.freeze({
    normalizer: 'claude.streamJson',
    protocolGen: 'claude.stream.v1',
    preserveKeys: Object.freeze([
      'subtype',
      'terminal_reason',
      'tool_use_id',
      'parent_tool_use_id',
      'parent_task_id',
      'task_type',
      'command_uuid',
      'new_conversation_id',
      'behavior',
      'permissionMode',
      'compact_result',
      'capabilities',
      'tools',
      'slash_commands',
      'skills',
    ]),
  }),
  // app-server JSON-RPC：thread/item/turn 家族 id 是父子线程分流与工具配对判据；
  // decision/scope/permissions 是审批回包的结构枚举。
  codex: Object.freeze({
    normalizer: 'codex.appServer',
    protocolGen: 'codex.appserver.v1',
    preserveKeys: Object.freeze([
      'threadId',
      'itemId',
      'agentThreadId',
      'agentRole',
      'receiverThreadIds',
      'tool',
      'decision',
      'scope',
      'permissions',
      'codexErrorInfo',
      'clientUserMessageId',
    ]),
  }),
  // ACP：session/update 分发键、审批选项、配置项枚举。展示文案（name/title/description）
  // 仍按正文脱敏。
  antigravity: Object.freeze({
    normalizer: 'antigravity.acp',
    protocolGen: 'antigravity.acp.v1',
    preserveKeys: Object.freeze([
      // JSON-RPC 信封版本是协议常量（'2.0'）：脱敏成占位会让 ACP SDK 拒收整条流，
      // 回放直接失去意义，且它不含任何用户内容。
      'jsonrpc',
      'sessionUpdate',
      'optionId',
      'currentValue',
      'configId',
      'TypeName',
      'currentModelId',
      'value',
      'outcome',
    ]),
  }),
});

/** 已登记引擎名（报错/usage 从这里派生，禁止再硬写引擎列表）。 */
export const ENGINE_NAMES = Object.freeze(Object.keys(ENGINE_DEFAULTS));

export function engineDefaults(engine) {
  const defaults = ENGINE_DEFAULTS[engine];
  if (!defaults) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.BAD_ARGS,
      `--engine 只能是 ${ENGINE_NAMES.join(' / ')}，收到：${engine}`,
    );
  }
  return defaults;
}

function takeValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, `${flag} 需要一个值`);
  }
  return value;
}

export function parseArgs(argv) {
  const args = {
    selftest: false,
    checkBundle: false,
    help: false,
    force: false,
    keepWire: false,
    useRealHome: false,
    isolatedHome: false,
    sawUseRealHome: false,
    sawIsolatedHome: false,
    engine: undefined,
    scenario: DEFAULT_SCENARIO,
    output: undefined,
    prompt: undefined,
    engineVersion: undefined,
    protocolGen: undefined,
    description: undefined,
    cwd: undefined,
    cwdExplicit: false,
    /** 静默看门狗（秒）：超过该时长没有任何协议帧即中止录制，默认 240。 */
    idleTimeoutSec: undefined,
    /** 回合结算后再观察的时长（秒）：给「后台任务在回合结束后才通知」的引擎留出窗口。 */
    settleAfterTurnSec: undefined,
    /**
     * 录制所用的配置档（写进 snapshot.json，doctor/证据链据此判断「这份夹具在什么配置下
     * 录的」）。默认 `probe-default` = 用户本机配置不动；`permission-ask` = 仅 opencode：
     * 注入 agent 级 `permission: ask`（不写用户配置、只用 env 覆盖本次子进程）。
     */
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
        // 兼容旧参数：默认已经是 real-home；显式写它 = 强制 real。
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
        i += 1;
        break;
      case '--output':
        args.output = takeValue(argv, i, flag);
        i += 1;
        break;
      case '--prompt':
        args.prompt = takeValue(argv, i, flag);
        i += 1;
        break;
      // 大提示词走文件：Linux 单参数上限 128KB（MAX_ARG_STRLEN），compact / 上下文
      // 实验需要 ~10 万 token 的历史，直接塞 argv 会 `argument list too long`。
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
      case '--model-id':
        args.modelId = takeValue(argv, i, flag);
        i += 1;
        break;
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
          throw new EngineWireRecorderError(
            RecorderErrorCode.BAD_ARGS,
            '--idle-timeout 必须是正数秒',
          );
        }
        args.idleTimeoutSec = seconds;
        i += 1;
        break;
      }
      case '--settle-after-turn': {
        const seconds = Number(takeValue(argv, i, flag));
        if (!Number.isFinite(seconds) || seconds < 0) {
          throw new EngineWireRecorderError(
            RecorderErrorCode.BAD_ARGS,
            '--settle-after-turn 必须是非负数秒',
          );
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
  if (args.scenario === '.' || args.scenario === '..') {
    throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, `--scenario 不能是 '.' 或 '..'`);
  }
  if (!SCENARIO_NAMES.includes(args.scenario)) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.BAD_ARGS,
      `--scenario 只能是 ${SCENARIO_NAMES.join(' / ')}，收到：${args.scenario}`,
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
  // 配置档与引擎的匹配校验放这里（parseArgs 是唯一入口）：非 opencode 引擎没有对应的
  // 注入缝，声明别的档只会让 snapshot.json 里的 configProfile 名不副实。
  if (args.configProfile !== 'probe-default' && args.engine !== 'opencode') {
    throw new EngineWireRecorderError(
      RecorderErrorCode.BAD_ARGS,
      `--config-profile ${args.configProfile} 目前只对 opencode 实现（其它引擎没有对应的注入缝，不能谎报配置档）`,
    );
  }
  return args;
}

export function usage() {
  return [
    '用法：',
    `  node scripts/engine-wire-recorder.mjs --engine ${ENGINE_NAMES.join('|')} --scenario ${SCENARIO_NAMES.join('|')} \\`,
    '    [--output test/snapshots/<engine>/<scenario>] [--prompt <text>]',
    '    [--engine-version <v>] [--protocol-gen <id>] [--description <text>] [--model-id <id>]',
    '    [--cwd <dir>] [--isolated-home] [--use-real-home] [--force] [--keep-wire]',
    '    [--idle-timeout <秒>] [--settle-after-turn <秒>]',
    '  node scripts/engine-wire-recorder.mjs --selftest',
    '  node scripts/engine-wire-recorder.mjs --check-bundle   # 只验证 bundle 构建/导入，不启动引擎',
    '',
    '通道：http / ws / rpc / proc（proc = stdio 子进程；out = 适配器写 stdin，in = 读 stdout）。',
    '注意：本命令会启动真实引擎、创建真实会话并调用模型，产生真实 token 用量与费用。',
    '默认 home=real（让 CLI 正常读自己的凭据）但绝不 adopt 用户正在跑的 KAP server；',
    'kimi 强制自有 spawn，录制结束自行 stop；cwd 默认临时目录，--cwd 才用真实工作区。',
    '--isolated-home 使用完全临时 home（可能没有凭据，需自行完成引擎登录/config）。',
    '--use-real-home 保留兼容（默认已是 real-home），与 --isolated-home 互斥。',
    `场景默认 prompt：${SCENARIO_NAMES.join(' / ')}；--prompt 可覆盖（dsh 的 approval 默认走沙箱提权）。`,
    '录制是显式手动通道；默认不写 expected.json、不后台运行。',
    '已有 snapshot.json / wire.jsonl / expected.json 一律拒绝覆盖，需显式 --force。',
    '--keep-wire：断言失败时仍把现场写到 wire.failed.jsonl（排障通道；成功路径不受影响，',
    '  绝不把失败录制伪装成 recorded 证据）。engine-doctor 同名开关会一路透传到本命令。',
    '--idle-timeout：多久没任何协议帧就判「引擎无响应」并中止（默认 240s）。',
    '--settle-after-turn：回合结算后再观察 N 秒（默认 0.5s）—— 给「后台任务在回合结束后',
    '  才通知」的引擎留窗口（agy 的转录通知属于这类）。',
  ].join('\n');
}

// ------------------------------------------------------------------ bundle

function electronStubSource(userData, home) {
  return `
const userData = ${JSON.stringify(userData)};
const home = ${JSON.stringify(home)};
export const app = {
  getName: () => 'engine-wire-recorder',
  getVersion: () => '0',
  getPath: (name) => name === 'home' ? home : name === 'userData' ? userData : userData + '/' + name,
  isPackaged: false,
  whenReady: async () => undefined,
  on: () => undefined,
};
export const net = {};
export const BrowserWindow = class {};
export const dialog = {};
export const ipcMain = { handle: () => undefined, on: () => undefined };
export const nativeImage = {
  createFromPath: () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }), toPNG: () => Buffer.alloc(0) }),
};
export const shell = {};
export const clipboard = {};
export const screen = {};
export const safeStorage = { isEncryptionAvailable: () => false };
export const Notification = class {};
`;
}

/**
 * bundle 必须放在仓库 node_modules 之内：`ws` 保持 external，Node 才能从 bundle
 * 位置向上解析到同一份 `ws` 模块实例（录制器 patch 的类 == 适配器使用的类）。
 * 目录本身在 finally 中删除；node_modules 已被 ignore，不产生入库散落物。
 */
function createBundleTempRoot(prefix) {
  const nodeModules = join(ROOT, 'node_modules');
  if (!existsSync(nodeModules)) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.RECORD_FAILED,
      `缺少 ${nodeModules}；请先安装依赖（npm ci）`,
    );
  }
  return mkdtempSync(join(nodeModules, prefix));
}

async function buildRecorderBundle(tempRoot, electronHome = REAL_HOME) {
  const stubDir = join(tempRoot, 'stub');
  mkdirSync(stubDir, { recursive: true });
  mkdirSync(join(tempRoot, 'electron-user-data'), { recursive: true });
  const electronStub = join(stubDir, 'electron.ts');
  writeFileSync(
    electronStub,
    electronStubSource(join(tempRoot, 'electron-user-data'), electronHome),
  );
  const entry = join(stubDir, 'entry.ts');
  const modulePath = (relative) => JSON.stringify(join(ROOT, relative).replace(/\\/g, '/'));
  writeFileSync(
    entry,
    [
      `export { DshAdapter } from ${modulePath('src/main/engine/dsh/DshAdapter.ts')};`,
      `export { DshServerHost } from ${modulePath('src/main/engine/dsh/DshServerHost.ts')};`,
      `export { readDshSnapshotAsync } from ${modulePath('src/main/engine/dsh/resolveDsh.ts')};`,
      `export { KimiKapAdapter } from ${modulePath('src/main/engine/kimi/KimiKapAdapter.ts')};`,
      `export { KapServerHost, detectKap } from ${modulePath('src/main/engine/kimi/KapServerHost.ts')};`,
      `export { OmpAdapter } from ${modulePath('src/main/engine/omp/OmpAdapter.ts')};`,
      `export { OmpTransport } from ${modulePath('src/main/engine/omp/rpcTransport.ts')};`,
      `export { readOmpSnapshotAsync } from ${modulePath('src/main/engine/ompShared/resolveOmp.ts')};`,
      // claude / codex：适配器构造期 createProcess 接缝（stdio tee）。
      `export { ClaudeAdapter } from ${modulePath('src/main/engine/claude/ClaudeAdapter.ts')};`,
      `export { resolveClaudeCli } from ${modulePath('src/main/engine/claude/resolveClaude.ts')};`,
      `export { CodexAdapter } from ${modulePath('src/main/engine/codex/CodexAdapter.ts')};`,
      `export { resolveCodexCli } from ${modulePath('src/main/engine/codex/resolveCodex.ts')};`,
      // antigravity：适配器 createProcess 接缝返回 ACP 进程对象，录制器经 Stream tap 观测。
      `export { AntigravityAdapter } from ${modulePath('src/main/engine/antigravity/AntigravityAdapter.ts')};`,
      `export { createAntigravityAcpProcess } from ${modulePath('src/main/engine/antigravity/AntigravityAcpProcess.ts')};`,
      `export { resolveAntigravityCli } from ${modulePath('src/main/engine/antigravity/resolveAntigravity.ts')};`,
      // pi：JSON-RPC 通道（createChannel）与解析器。
      `export { PiAdapter } from ${modulePath('src/main/engine/pi/PiAdapter.ts')};`,
      `export { createPiProcessChannel } from ${modulePath('src/main/engine/pi/PiTransport.ts')};`,
      // qoder：ACP 通道（createChannel 接缝）+ CLI 探测。
      `export { QoderAdapter } from ${modulePath('src/main/engine/qoder/QoderAdapter.ts')};`,
      `export { createQoderProcessChannel } from ${modulePath('src/main/engine/qoder/QoderTransport.ts')};`,
      `export { probeQoderVersion } from ${modulePath('src/main/engine/qoder/resolveQoder.ts')};`,
      // opencode：适配器 onSseTap 旁路（SSE 解码后事件），host/hub 与生产同源。
      `export { OpencodeAdapter } from ${modulePath('src/main/engine/opencode/OpencodeAdapter.ts')};`,
      `export { OpencodeServerHost } from ${modulePath('src/main/engine/opencode/OpencodeServerHost.ts')};`,
      `export { OpencodeEventHub } from ${modulePath('src/main/engine/opencode/OpencodeEventHub.ts')};`,
      `export { resolveOpencodeCli } from ${modulePath('src/main/engine/opencode/resolveOpencode.ts')};`,
      // 录制器 patch 的必须是适配器实际使用的同一个 ws 类：从同一 bundle 导出。
      `export { default as WebSocket } from 'ws';`,
    ].join('\n'),
  );
  const outfile = join(stubDir, 'bundle.mjs');
  const sharedAlias = (prefix, dir) => ({
    name: `alias-${prefix.replace(/[^a-z]/gi, '')}`,
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: new RegExp(`^${prefix.replace('/', '\\/')}\\/`) }, (resolveArgs) => {
        const name = resolveArgs.path.slice(prefix.length + 1);
        const candidates = [
          join(dir, name),
          join(dir, `${name}.ts`),
          join(dir, name, 'index.ts'),
        ];
        for (const candidate of candidates) {
          if (existsSync(candidate) && statSync(candidate).isFile()) return { path: candidate };
        }
        return { path: join(dir, `${name}.ts`) };
      });
    },
  });
  await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outfile,
    absWorkingDir: ROOT,
    // ws 必须 external：录制器 patch 的类与适配器使用的是同一份模块实例。
    // bundle 放在仓库 node_modules 下的临时目录，Node 从那里向上解析到仓库依赖。
    external: ['node:*', 'ws', 'undici'],
    logLevel: 'error',
    plugins: [
      {
        name: 'electron-stub',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^electron$/ }, () => ({ path: electronStub }));
        },
      },
      sharedAlias('@shared', join(ROOT, 'src/shared')),
      sharedAlias('@shared-ui', join(ROOT, 'src/shared-ui')),
    ],
  });
  return outfile;
}

/** 只构建/导入 bundle 并核对导出面（不实例化 host/adapter，不启动任何 CLI）。 */
export async function checkRecorderBundle() {
  const tempRoot = createBundleTempRoot('.wire-recorder-check-');
  try {
    const bundle = await buildRecorderBundle(tempRoot);
    const mod = await import(`${pathToFileURL(bundle).href}?v=${Date.now()}`);
    const required = [
      'DshAdapter',
      'DshServerHost',
      'readDshSnapshotAsync',
      'KimiKapAdapter',
      'KapServerHost',
      'detectKap',
      'OmpAdapter',
      'OmpTransport',
      'readOmpSnapshotAsync',
      'ClaudeAdapter',
      'resolveClaudeCli',
      'CodexAdapter',
      'resolveCodexCli',
      'AntigravityAdapter',
      'createAntigravityAcpProcess',
      'resolveAntigravityCli',
      'PiAdapter',
      'createPiProcessChannel',
      'QoderAdapter',
      'createQoderProcessChannel',
      'probeQoderVersion',
      'OpencodeAdapter',
      'OpencodeServerHost',
      'OpencodeEventHub',
      'resolveOpencodeCli',
      'WebSocket',
    ];
    const missing = required.filter((name) => mod[name] === undefined);
    if (missing.length > 0) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        `bundle 缺少导出：${missing.join(', ')}`,
      );
    }
    return { exports: required };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ record

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * 场景观察器：三引擎共用的事件断言台账 + 自动作答。
 * 只消费公开 EngineEvent；自动作答只调公开 `answerPermission`，不碰适配器私有态。
 */
export function createScenarioObserver(scenario) {
  const report = {
    scenario,
    ended: 0,
    endTurn: 0,
    cancelled: 0,
    interrupted: 0,
    lastStop: undefined,
    errors: 0,
    /** 每条 error 事件的**标识级**摘要（source/status/码），只用于失败原因诊断： */
    errorDigests: [],
    permissions: 0,
    approvals: 0,
    questions: 0,
    toolCards: [],
    planModeAcks: 0,
    planOutput: false,
    steerAccepted: false,
    /** session.started 带出的引擎会话 id（resume 场景用它接第二段）。 */
    engineSessionId: undefined,
    /** 两段式场景的边界（帧数），写进 snapshot.json 供回放切片。 */
    phases: undefined,
    /** 后台任务账本：事件次数 / 出现过的 active 任务数（background 场景用）。 */
    backgroundTasks: 0,
    backgroundActive: 0,
    activity: false,
    answerErrors: [],
  };
  const answered = new Set();
  let answerer;
  let waiters = [];
  const markActivity = () => {
    report.activity = true;
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  };
  const emit = (event) => {
    // 后台账本证据：适配器直连录制（无 SessionManager）看不到 `background.tasks`
    // 全量快照，看到的是引擎侧增量 —— `background.status{alive}` 与
    // `background.task.upsert/settled`。三者任一都算「后台通道被点亮」。
    if (event?.type === 'background.status') {
      report.backgroundTasks += 1;
      if ((event.alive ?? 0) > 0 || (event.pending ?? 0) > 0) report.backgroundActive += 1;
    } else if (event?.type === 'background.task.upsert') {
      report.backgroundTasks += 1;
      report.backgroundActive += 1;
    } else if (event?.type === 'background.task.settled') {
      report.backgroundTasks += 1;
    }
    if (event?.type === 'session.started' && typeof event.engineSessionId === 'string' && event.engineSessionId) {
      report.engineSessionId = event.engineSessionId;
    }
    switch (event?.type) {
      case 'permission.request': {
        report.permissions += 1;
        if (event.isQuestion === true) report.questions += 1;
        else report.approvals += 1;
        markActivity();
        if (!answered.has(event.requestId)) {
          answered.add(event.requestId);
          // 必须异步作答：适配器通常在 emit(permission.request) 之后才 pause 看门狗/
          // 完成挂起登记；同步回调会把先 resume 再 pause 的顺序倒过来。
          queueMicrotask(() => {
            try {
              answerer?.(event);
            } catch (err) {
              report.answerErrors.push(err instanceof Error ? err : new Error(String(err)));
            }
          });
        }
        break;
      }
      case 'tool.upsert': {
        report.toolCards.push({
          // 终态帧可能是**补丁**（只带 status/content，无 toolName/toolKind，如 claude）：
          // 必须同时记 toolCallId，判定才能把「开卡帧认出的壳」与「终态补丁」归到一组。
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          toolKind: event.toolKind,
          status: event.status,
          locations: event.locations,
          // 子代理卡在 KAP/OMP 都被适配器消费成工具卡：判据看卡面结构，不看内部帧名。
          hasSubagent:
            event.content?.subagent !== undefined || event.content?.taskPrompt !== undefined,
        });
        if (event.toolKind === 'edit' || event.content?.diff !== undefined || event.content?.planText !== undefined) {
          report.planOutput = true;
        }
        markActivity();
        break;
      }
      case 'plan.update': {
        if ((event.entries?.length ?? 0) > 0) report.planOutput = true;
        break;
      }
      case 'modes.update': {
        if (event.planMode === true) report.planModeAcks += 1;
        break;
      }
      case 'text.delta':
        if (event.text.trim().length > 0) report.planOutput = true;
        markActivity();
        break;
      case 'thinking.delta':
        markActivity();
        break;
      case 'turn.ended':
        report.ended += 1;
        report.lastStop = event.stopReason;
        if (event.stopReason === 'end_turn') report.endTurn += 1;
        if (event.stopReason === 'cancelled') report.cancelled += 1;
        if (event.stopReason === 'interrupted') report.interrupted += 1;
        break;
      case 'error':
        report.errors += 1;
        report.errorDigests.push(errorDigest(event));
        break;
      default:
        break;
    }
  };
  return {
    emit,
    report,
    setAnswerer(fn) {
      answerer = fn;
    },
    beginPrompt() {
      // 场景断言只看本次 prompt 回合：清掉 start/自发回合的终态、提问与工具卡证据；
      // 保留 errors/answerErrors（启动期故障同样应阻止写盘）与 answered 去重。
      report.activity = false;
      report.ended = 0;
      report.endTurn = 0;
      report.cancelled = 0;
      report.interrupted = 0;
      report.lastStop = undefined;
      report.permissions = 0;
      report.approvals = 0;
      report.questions = 0;
      report.planOutput = false;
      report.toolCards.length = 0;
    },
    /** 等「回合结束次数 ≥ count」（steer 可能另起一回合；超时返回 false 而不是抛错）。 */
    waitForEndTurns(count, timeoutMs) {
      return new Promise((resolve) => {
        const started = Date.now();
        const tick = () => {
          if (report.endTurn >= count) return resolve(true);
          if (Date.now() - started >= timeoutMs) return resolve(false);
          setTimeout(tick, 100);
        };
        tick();
      });
    },

    waitForActivity(timeoutMs = SCENARIO_ACTIVITY_TIMEOUT_MS) {
      if (report.activity) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const waiter = { resolve, timer: undefined };
        waiter.timer = setTimeout(() => {
          waiters = waiters.filter((item) => item !== waiter);
          reject(
            new EngineWireRecorderError(
              RecorderErrorCode.RECORD_FAILED,
              `${scenario}: 等待首个真实活动帧超时（${timeoutMs}ms）`,
            ),
          );
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
  };
}

/** 公开 answerPermission：任何真实 permission.request 自动选第一项（多选传数组）。 */
export function bindScenarioAnswerer(observer, adapter) {
  observer.setAnswerer((event) => {
    const first = Array.isArray(event.options) ? event.options[0]?.optionId : undefined;
    if (first === undefined) {
      adapter.answerPermission(event.requestId);
      return;
    }
    adapter.answerPermission(event.requestId, event.multiSelect === true ? [first] : first);
  });
}

/**
 * 两段式 resume：第一段跑完 → dispose → 用第一段的引擎会话 id 重开 → 再跑一段。
 *
 * 三条纪律（都是踩过的坑）：
 *   · 会话 id 的权威来源是 `adapter.start()` 的返回（不是事件——claude 不发 session.started）；
 *   · 续接入口各家不同名（claude/kimi = resumeSessionId；codex = resumeThreadId；
 *     omp = resumeSessionId 但值是**会话文件路径**），传错名字会静默变成「新建会话」，
 *     所以第二段 start 回来后要比对 id，不等就当场失败；
 *   · 帧边界写进 `report.phases`（落 snapshot.json），回放据此切片，绝不靠猜。
 */
export async function runResumePhases({ engine, args, observer, recorder, makeAdapter, resumeOptionFor }) {
  const resumePrompt = SCENARIO_DEFINITIONS.resume.resumePrompt;
  const first = makeAdapter();
  bindScenarioAnswerer(observer, first);
  let firstStarted;
  try {
    firstStarted = await first.start();
    await runScenario(first, args, observer);
  } finally {
    await first.dispose().catch(() => undefined);
  }
  const resumeSessionId =
    (typeof firstStarted?.engineSessionId === 'string' && firstStarted.engineSessionId) ||
    observer.report.engineSessionId;
  if (!resumeSessionId) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.RECORD_FAILED,
      'resume: 第一段没有拿到引擎会话 id（start() 未返回 engineSessionId），无法续接',
    );
  }
  const phase1Frames = recorder.lines.length;
  const optionFor = resumeOptionFor ?? ((id) => (engine === 'codex' ? { resumeThreadId: id } : { resumeSessionId: id }));
  const second = makeAdapter(optionFor(resumeSessionId));
  bindScenarioAnswerer(observer, second);
  let secondStarted;
  try {
    secondStarted = await second.start();
    if (
      typeof secondStarted?.engineSessionId === 'string' &&
      secondStarted.engineSessionId !== '' &&
      secondStarted.engineSessionId !== resumeSessionId
    ) {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        `resume: 续接后的会话 id 与第一段不一致（${secondStarted.engineSessionId} ≠ ${resumeSessionId}），等于新建会话`,
      );
    }
    await runScenario(second, { ...args, prompt: resumePrompt }, observer);
  } finally {
    await second.dispose().catch(() => undefined);
  }
  observer.report.phases = [
    { phase: 1, frames: phase1Frames },
    { phase: 2, frames: recorder.lines.length - phase1Frames },
  ];
  observer.report.phase2OutMethods = recorder.lines
    .slice(phase1Frames)
    .filter((line) => line && line.direction === 'out')
    .map((line) => line.payload?.method)
    .filter((method) => typeof method === 'string');
  observer.report.resumeSessionId = resumeSessionId;
}

/**
 * 压缩两段式的第二段：调公开 `adapter.compact()`，把压缩回合单独记成 phase 2。
 * 证据只要求帧里出现 `compact` 子串（各引擎形态不同：claude 的 compact_boundary /
 * codex 的 ContextCompaction item / kimi 的 /compact 接口帧），断言在
 * `assertScenarioOutcome('compact')` 里统一判。
 */
export async function runCompactPhase(adapter, observer, recorder) {
  if (typeof adapter.compact !== 'function') {
    throw new EngineWireRecorderError(
      RecorderErrorCode.RECORD_FAILED,
      'compact: 该适配器没有 compact 通道',
    );
  }
  const phase1Frames = recorder.lines.length;
  await adapter.compact();
  // codex 的 compact 是「发起后台压缩回合」：请求返回后回合还在跑，必须等它收尾，
  // 否则录制会把压缩回合截断成「turn.started 无 turn.ended」——回放里会被
  // 不变量监视器判成 turn.open-at-finalize（看起来像适配器 bug，其实是录制截断）。
  // 有的引擎压缩是同步接口（无回合），等不到也无妨：超时返回 false 不抛错。
  await observer.waitForEndTurns(2, 30_000);
  await sleep(TRAILING_SETTLE_MS);
  observer.report.phases = [
    { phase: 1, frames: phase1Frames },
    { phase: 2, frames: recorder.lines.length - phase1Frames },
  ];
  const phase2 = recorder.lines.slice(phase1Frames);
  observer.report.compactionEvidence = phase2.filter((line) =>
    JSON.stringify(line.payload ?? {}).toLowerCase().includes('compact'),
  ).length;
  return observer.report;
}

/**
 * 共用场景机（三引擎只在 host/adapter 构造处分叉）：
 *   · 所有场景自动答 permission.request，防 edit 审批 / question 提问挂死；
 *   · cancel 先等真实活动帧（text/thinking/tool/permission），再公开 cancel；接受
 *     prompt reject，终态由 cancelled turn.ended 断言；
 *   · 其他场景等 prompt 正常结算。
 */
export async function runScenario(adapter, args, observer, options = {}) {
  // `--settle-after-turn <秒>`（CLI）> 调用方显式 options.settleMs > 默认 500ms。
  // 用途：后台任务在**回合结束之后**才通知的引擎（agy 的转录通知就是这样），
  // 需要把观察窗延长到回合之外，否则后台证据永远等不到。
  const cliSettleMs =
    typeof args.settleAfterTurnSec === 'number' ? args.settleAfterTurnSec * 1000 : undefined;
  const settleMs = cliSettleMs ?? options.settleMs ?? TRAILING_SETTLE_MS;
  const activityTimeoutMs = options.activityTimeoutMs ?? SCENARIO_ACTIVITY_TIMEOUT_MS;
  observer.beginPrompt();
  const settled = adapter.prompt(args.prompt).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  );
  if (args.scenario === 'steer') {
    const first = await Promise.race([
      observer.waitForActivity(activityTimeoutMs).then(() => 'activity'),
      settled.then(() => 'settled'),
    ]);
    if (first === 'settled') {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        'steer: 回合在首个活动帧前就结束了，没有注入窗口',
      );
    }
    if (typeof adapter.steer !== 'function') {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        'steer: 该适配器没有 steer 通道',
      );
    }
    const steerText = SCENARIO_DEFINITIONS[args.scenario]?.steerPrompt;
    if (!steerText) {
      throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, 'steer: 场景缺少 steerPrompt');
    }
    observer.report.steerAccepted = (await adapter.steer(steerText)) === true;
    // 有的引擎把 steer 当「另起一回合」（claude 实测 turn.started ×2）：必须等注入回合
    // 也收尾再退出，否则录制会被截断成「turn 2 永远开着」（回放里表现为
    // turn.open-at-finalize，看起来像适配器 bug，其实是录制截断）。
    if (observer.report.steerAccepted) {
      await observer.waitForEndTurns(2, Math.min(activityTimeoutMs, 180_000));
    }
  }
  if (args.scenario === 'cancel') {
    const first = await Promise.race([
      observer.waitForActivity(activityTimeoutMs).then(() => 'activity'),
      settled.then(() => 'settled'),
    ]);
    if (first === 'settled') {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        'cancel: 回合在真实活动帧前已结束，无法验证取消语义',
      );
    }
    await adapter.cancel();
  }
  const outcome = await settled;
  if (!outcome.ok && args.scenario !== 'cancel') {
    throw outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
  }
  if (settleMs > 0) await sleep(settleMs);
  return outcome;
}

/**
 * `error` 事件的**标识级**摘要（诊断用）。
 *
 * 只取「可安全外露的标识」：`source` / HTTP `status` / 形如标识符的 `code`
 * （`provider.auth`、`qoder-quota-exhausted` 这类）。**刻意丢弃**自由文本 `message` ——
 * 失败信息会打到 stderr 与体检报告里，塞进去就可能带上 provider 原文/路径/密钥片段。
 * `code` 若不是标识符形态（适配器常用「原始 message 兜底 code」），一律不取。
 */
export function errorDigest(event) {
  if (!event || typeof event !== 'object') return '';
  const parts = [];
  if (typeof event.source === 'string' && /^[a-z]+$/i.test(event.source)) parts.push(`source=${event.source}`);
  if (typeof event.status === 'number' && Number.isFinite(event.status)) parts.push(`status=${event.status}`);
  const code = typeof event.code === 'string' ? event.code : '';
  // 标识符形态：无空白、无中文、长度有界 —— 只放过「码」，不放过句子。
  if (code && code.length <= 80 && /^[A-Za-z0-9._:-]+$/.test(code)) parts.push(`code=${code}`);
  const kind = event.detail && typeof event.detail === 'object' ? event.detail.cause : undefined;
  if (typeof kind === 'string' && /^[a-z-]+$/i.test(kind)) parts.push(`cause=${kind}`);
  return parts.join(' ');
}

/** 事件/文件证据断言；不满足直接抛错（调用方不会写 recorded）。
 *  `engine` 决定 cancel 的可接受终态（claude/codex 发 interrupted，其余 cancelled）。 */
export function assertScenarioOutcome(scenario, report, workspace, engine) {
  const failed = (message) => {
    throw new EngineWireRecorderError(RecorderErrorCode.RECORD_FAILED, message);
  };
  if (report.errors > 0) {
    // 把 error 事件的**标识**带进失败原因：操作者一眼能分「凭据 401」「额度耗尽」「引擎崩溃」，
    // 不必再 `--keep-wire` 翻原始帧才知道为什么录不到（升级体检最常见的困惑点）。
    const detail = (report.errorDigests ?? []).filter(Boolean).join('; ');
    failed(`${scenario}: 回合中出现 ${report.errors} 条 error 事件${detail ? `（${detail}）` : ''}`);
  }
  if (report.answerErrors.length > 0) {
    const detail = report.answerErrors[0]?.message ?? String(report.answerErrors[0]);
    failed(`${scenario}: 自动作答失败：${detail}`);
  }
  if (scenario === 'background') {
    // 后台账本必须被点亮过：没有 background.tasks 事件 = 引擎没走原生后台通道
    //（或适配器没把账本转发出来），两种情况都不该当「后台场景已覆盖」。
    if (report.backgroundTasks < 1) failed('background: 未观察到 background.tasks 事件');
    if (report.backgroundActive < 1) failed('background: 未观察到任何 active 的后台任务');
  }
  if (scenario === 'compact') {
    const phases = Array.isArray(report.phases) ? report.phases : [];
    if (phases.length !== 2) failed(`compact: 录制应有两段（实际 ${phases.length} 段）`);
    if (!(phases[0]?.frames > 0) || !(phases[1]?.frames > 0)) {
      failed(`compact: 某一段没有帧（phases=${JSON.stringify(phases)}）`);
    }
    if (!(report.compactionEvidence > 0)) {
      failed('compact: 第二段没有压缩证据（帧里没有 compact 相关信号）');
    }
    // 收尾形态按引擎分：claude 的 compact() 是一个**真实回合**（会多一次 turn.ended），
    // codex 是 `thread/compact/start` + 后台压缩回合（不一定有本地 turn.ended），
    // kimi 走 KAP 压缩接口同 codex。所以只对 claude 要求 ended≥2。
    const minEnded = engine === 'claude' ? 2 : 1;
    if (report.ended < minEnded) {
      failed(`compact: 压缩没有收尾证据（engine=${engine} ended=${report.ended}，要求 ≥${minEnded}）`);
    }
  }
  if (scenario === 'resume') {
    // 两段都必须在场，且第二段是「真续接」：会话 id 来自第一段、帧边界对得上。
    const phases = Array.isArray(report.phases) ? report.phases : [];
    if (phases.length !== 2) {
      failed(`resume: 录制应有两段（实际 ${phases.length} 段），否则证明不了续接`);
    }
    if (!(phases[0]?.frames > 0) || !(phases[1]?.frames > 0)) {
      failed(`resume: 某一段没有帧（phases=${JSON.stringify(phases)}）`);
    }
    if (typeof report.resumeSessionId !== 'string' || report.resumeSessionId === '') {
      failed('resume: 缺少续接用的引擎会话 id');
    }
    if (report.endTurn < 1 || report.ended < 1) {
      failed(`resume: 第二段回合没有正常收尾（endTurn=${report.endTurn}, ended=${report.ended}）`);
    }
    if (Array.isArray(report.phase2OutMethods)) {
      if (engine === 'codex' && !report.phase2OutMethods.includes('thread/resume')) {
        failed('resume: codex 第二段没有发 thread/resume（等于新建了会话）');
      }
    }
  }
  if (scenario === 'cancel') {
    if (!report.activity) failed('cancel: 未观察到真实活动帧');
    const accepted = acceptedCancelStates(engine);
    const observed = {
      cancelled: report.cancelled ?? 0,
      interrupted: report.interrupted ?? 0,
    };
    const hit = accepted.some((state) => (observed[state] ?? 0) > 0);
    if (!hit) {
      failed(
        `cancel: 未收到 ${accepted.join('|')} 终态（ended=${report.ended}, last=${String(report.lastStop)}）`,
      );
    }
    return;
  }
  if (report.endTurn < 1) {
    failed(`${scenario}: 回合未成功收尾（endTurn=${report.endTurn}, last=${String(report.lastStop)}）`);
  }
  if (scenario === 'steer') {
    // 统一判据：steer 必须被引擎**受理**（返回 true）。只有 claude 会额外发
    // `steer.confirmed`；其余引擎在受理处即返回 true，所以不能拿事件当唯一真值。
    if (report.steerAccepted !== true) {
      failed('steer: 在途注入未被受理（adapter.steer 返回 false）');
    }
    return;
  }
  if (scenario === 'plan') {
    // plan 轴必须真的落到引擎（适配器回发 modes.update{planMode:true}），否则
    // 「计划模式」只是本地旗标，UI 与引擎状态会分叉。
    if ((report.planModeAcks ?? 0) < 1) {
      failed('plan: 未观察到 modes.update{planMode:true}（plan 轴没有落到引擎）');
    }
    if (report.planOutput !== true) {
      failed('plan: 只有模式旗标，未观察到计划正文、plan.update 或计划产物');
    }
    return;
  }
  if (scenario === 'question') {
    if (report.questions < 1) failed('question: 未观察到 isQuestion:true 的 permission.request');
    return;
  }
  if (scenario === 'question-multi') {
    if (report.questions < 2) {
      failed(`question-multi: 只观察到 ${report.questions} 张提问卡（需要 ≥2 才证明多问流程）`);
    }
    return;
  }
  if (scenario === 'approval') {
    if (report.approvals < 1) failed('approval: 未观察到非提问的 permission.request（引擎未走审批路径）');
    if (!report.toolCards.some((card) => card.toolName !== undefined || card.toolKind !== undefined)) {
      failed('approval: 未观察到被审批的工具卡');
    }
    return;
  }
  if (scenario === 'subagent') {
    // 子代理卡的判据按引擎形态收敛（三种都是「这是一张子代理卡」的等价证据）：
    //   · content.subagent / taskPrompt —— kimi / claude / omp 的卡面结构；
    //   · toolName === 'subagent' —— codex 的**开卡帧**就是这个名字，而它的任务书
    //     来自异步 `thread/list`（`subagentMetaFetch`），可能晚于回合结束才补挂；
    //     若只认任务书，codex 会在「明明已开卡」时被判成没派发。
    if (
      !report.toolCards.some(
        (card) => card.hasSubagent === true || card.toolName === 'subagent',
      )
    ) {
      failed('subagent: 未观察到子代理卡（content.subagent / taskPrompt / toolName=subagent）');
    }
    return;
  }
  if (scenario === 'shell-error') {
    // 错误分支：必须出现命令卡，且**终态卡**体现失败。
    //
    // 2026-11-12 修：旧实现用 `find()` 取**第一张**卡 —— 那是开卡（in_progress），
    // 永远不等于 completed，于是断言恒真（agy/opencode/qoder 的夹具就这么假绿了）。
    // 判据必须看**最后一张命令卡**（终态）。
    const shellLike = (item) =>
      item.toolKind === 'execute' ||
      /(bash|shell|run_?command|terminal|exec)/i.test(String(item.toolName ?? ''));
    // 按 toolCallId 归组：开卡帧能认出「这是命令卡」，而终态帧可能只是补丁
    // （claude 的终态只带 status/content）。旧实现按名字筛卡 → 把补丁终态漏掉，
    // 只剩开卡 in_progress，于是「终态未体现失败」——其实是判定自己瞎了。
    const shellIds = new Set(
      report.toolCards.filter((item) => shellLike(item) && item.toolCallId !== undefined).map((item) => item.toolCallId),
    );
    const shells = report.toolCards.filter(
      (item) => shellLike(item) || (item.toolCallId !== undefined && shellIds.has(item.toolCallId)),
    );
    const card = shells.at(-1);
    if (!card) failed('shell-error: 未观察到 shell 工具卡');
    // 卡面正文在录制里是占位串（正文一律脱敏），判据只能看状态机。
    const terminalFailure = card.status === 'failed' || card.status === 'canceled';
    if (terminalFailure) return;
    if (card.status === 'completed' && STATUSLESS_FAILURE_ENGINES.has(engine)) {
      // 这几家的协议**不把非零退出映射到状态机**：ACP 的 `tool_call.status` 只有
      // pending/in_progress/completed/failed，而实测 agy/qoder/opencode 对失败命令
      // 一律回 `completed`（错误只出现在正文，脱敏后不可判）。硬要红只会逼着人去
      // 伪造状态；这里放行，但由回放断言把「终态 completed + 卡存在」钉成事实。
      return;
    }
    failed(
      `shell-error: 终态卡未体现失败（status=${String(card.status)}；` +
        `全部命令卡=${JSON.stringify(shells.map((item) => item.status ?? null))}）——` +
        '该引擎若把非零退出记为 completed，请登记 unrecordable 而不是产出弱证据',
    );
    return;
  }
  if (scenario === 'shell') {
    // 命令卡的等价证据：通用 kind（大多数引擎把 bash/shell 归一成 execute），或
    // 引擎各自的工具名（Bash / bash / run_command / shell / terminal …）。名字大小写
    // 不一致（claude 是 `Bash`、kimi 是 `Bash`、agy 是 `run_command`），所以按词干匹配。
    const hasShell = report.toolCards.some(
      (card) =>
        card.toolKind === 'execute' ||
        /(bash|shell|run_?command|terminal|exec)/i.test(String(card.toolName ?? '')),
    );
    if (!hasShell) failed('shell: 未观察到 shell 工具卡');
    return;
  }
  if (scenario === 'edit') {
    const target = join(workspace, 'WIRE_EDIT.txt');
    if (!existsSync(target)) failed(`edit: 未生成 ${target}`);
    let content = '';
    try {
      content = readFileSync(target, 'utf8');
    } catch (err) {
      failed(`edit: 读取 ${target} 失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!content.includes('WIRE_EDIT_OK')) failed('edit: WIRE_EDIT.txt 内容缺少 WIRE_EDIT_OK');
    const native = report.toolCards.some((card) => {
      const names = `${card.toolName ?? ''} ${card.toolKind ?? ''}`;
      return /(edit|write|apply_patch|str_replace|file_write|create_file)/i.test(names);
    });
    if (!native) failed('edit: 未观察到原生 edit/write 工具卡证据');
  }
}

const CLI_VERSION_TIMEOUT_MS = 10_000;

/**
 * 现场版本探测：`<cli> --version` + stdout 正则（解析失败一律 undefined，
 * 由调用方落 `engineVersionSource:'unknown'`，不伪造 probe 证据）。
 * 走各引擎自己的 resolve 函数：与适配器实际 spawn 的入口同源（含 npm 全局/原生落点）。
 */
function probeCliVersionSync(spawnSpec, pattern) {
  const result = spawnSync(spawnSpec.command, spawnSpec.args, {
    encoding: 'utf8',
    timeout: CLI_VERSION_TIMEOUT_MS,
    windowsHide: true,
    shell: spawnSpec.shell === true,
    env: process.env,
  });
  if (result.error || result.status !== 0) return undefined;
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  return stdout.trim().match(pattern)?.[1];
}

async function probeEngineVersion(mod, engine) {
  try {
    if (engine === 'dsh') {
      const snapshot = await mod.readDshSnapshotAsync({});
      return snapshot?.version;
    }
    if (engine === 'kimi') return mod.detectKap()?.version;
    if (engine === 'omp') {
      const snapshot = await mod.readOmpSnapshotAsync();
      return snapshot?.version;
    }
    // claude: "2.1.322 (Claude Code)"；codex: "codex-cli 0.167.0"（stderr 可能带 PATH
    // alias 告警，只看 stdout）；agy: "1.5.5"（允许 v 前缀 / -rc.1 后缀）。
    if (engine === 'claude') {
      return probeCliVersionSync(mod.resolveClaudeCli(['--version']), /(\d+\.\d+\.\d+)/);
    }
    if (engine === 'codex') {
      return probeCliVersionSync(mod.resolveCodexCli(['--version']), /codex-cli\s+(\S+)/);
    }
  if (engine === 'pi') {
    return probeCliVersionSync({ command: 'pi', args: ['--version'] }, /(\d+\.\d+\.\d+)/);
  }
  if (engine === 'opencode') {
      return probeCliVersionSync(mod.resolveOpencodeCli(['--version']), /(\d+\.\d+\.\d+)/);
    }
    if (engine === 'qoder') return mod.probeQoderVersion();
    if (engine === 'antigravity') {
      return probeCliVersionSync(
        mod.resolveAntigravityCli(['--version']),
        /^v?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)$/,
      );
    }
  } catch {
    /* 版本探测失败按 unknown 记，不阻断录制 */
  }
  return undefined;
}

/** 场景级预置：部分场景要求「先切模式再 prompt」（plan）。必须在 start 之后调用。 */
async function prepareScenario(adapter, args) {
  const definition = SCENARIO_DEFINITIONS[args.scenario];
  if (definition?.planMode === true) {
    if (typeof adapter.setPlanMode !== 'function') {
      throw new EngineWireRecorderError(
        RecorderErrorCode.RECORD_FAILED,
        `${args.scenario}: 适配器没有 setPlanMode 通道`,
      );
    }
    await adapter.setPlanMode(true);
  }
}

/** 录制中已知的引擎服务端口：静默看门狗强制退出前要按端口清理，避免留孤儿。 */
const ACTIVE_ENGINE_PORTS = new Set();

/** 端口监听者清理（opencode serve 会 double-fork：host.stop() 的树杀不到 daemon，
 *  录制结束按端口兜底收尸，避免测试机堆一串常驻 serve）。返回被杀的 pid 数。 */
function killPortListeners(port) {
  if (!port) return 0;
  if (process.platform !== 'darwin' && process.platform !== 'linux') return 0;
  try {
    // 必须限定 `-sTCP:LISTEN`：不加时 lsof 会把「连着这个端口的客户端」也列出来，
    // 而录制器自己就是那个客户端 —— 之前自杀了（exit 143，耗时恰好等于录制结束时刻）。
    const found = spawnSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8',
      timeout: 5000,
    });
    const pids = (found.stdout ?? '')
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
    return pids.length;
  } catch {
    return 0;
  }
}

async function runEngine(mod, engine, args, recorder, plan) {
  const cwd = plan.workspace;
  if (engine === 'dsh') {
    const observer = createScenarioObserver(args.scenario);
    const host = new mod.DshServerHost({});
    const makeAdapter = (extra = {}) =>
      new mod.DshAdapter(
        {
          cwd,
          sessionId: `wire-${Date.now().toString(36)}`,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          ...extra,
        },
        host,
        observer.emit,
      );
    try {
      if (args.scenario === 'resume') {
        // dsh 恢复 = 对既有会话直接 follow（`session/projections` 探针确认存在后复用 id，
        // 不存在才新建）；同一 host 下两段共用同一 server 数据目录。
        await runResumePhases({ engine, args, observer, recorder, makeAdapter });
        return observer.report;
      }
      const adapter = makeAdapter();
      bindScenarioAnswerer(observer, adapter);
      try {
        await adapter.start();
        await prepareScenario(adapter, args);
        await runScenario(adapter, args, observer);
        if (args.scenario === 'compact') await runCompactPhase(adapter, observer, recorder);
      } finally {
        await adapter.dispose().catch(() => undefined);
      }
    } finally {
      host.stop();
    }
    return observer.report;
  }
  if (engine === 'kimi') {
    const observer = createScenarioObserver(args.scenario);
    // 录制器绝不接管用户正在跑的 KAP 服务：adoptExternal=false 强制自有进程，
    // 结束后 host.stop() 只杀自己 spawn 的子进程。
    const host = new mod.KapServerHost({ adoptExternal: false });
    const catalog = await host.fetchModelCatalog().catch(() => []);
    const modelId = args.modelId ?? catalog[0]?.model;
    const makeAdapter = (extra = {}) =>
      new mod.KimiKapAdapter(
        { host, cwd, ...(modelId ? { modelId } : {}), permissionMode: 'default', turnTimeoutMin: 10, ...extra },
        observer.emit,
      );
    try {
      if (args.scenario === 'resume') {
        // KAP 的会话在服务端持久化：同一 host 下带 resumeSessionId 重开即续接。
        await runResumePhases({ engine, args, observer, recorder, makeAdapter });
        return observer.report;
      }
      const adapter = makeAdapter();
      bindScenarioAnswerer(observer, adapter);
      try {
        await adapter.start();
        await prepareScenario(adapter, args);
        await runScenario(adapter, args, observer);
        if (args.scenario === 'compact') await runCompactPhase(adapter, observer, recorder);
      } finally {
        await adapter.dispose().catch(() => undefined);
      }
    } finally {
      host.stop();
    }
    return observer.report;
  }
  if (engine === 'claude' || engine === 'codex') {
    const observer = createScenarioObserver(args.scenario);
    const AdapterCtor = engine === 'claude' ? mod.ClaudeAdapter : mod.CodexAdapter;
    const makeAdapter = (extra = {}) =>
      new AdapterCtor(
        {
          cwd,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          // 适配器构造期进程接缝：真实 spawn + stdin/stdout tee；适配器拿到的仍是
          // 「读 stdout / 写 stdin」的同形对象，协议握手与生产完全一致。
          createProcess: (options) => createRecordingProcess(spawn, recorder, options, engine),
          ...extra,
        },
        observer.emit,
      );

    if (args.scenario === 'resume') {
      await runResumePhases({ engine, args, observer, recorder, makeAdapter });
      return observer.report;
    }

    const adapter = makeAdapter();
    bindScenarioAnswerer(observer, adapter);
    try {
      await adapter.start();
      await prepareScenario(adapter, args);
      await runScenario(adapter, args, observer);
      if (args.scenario === 'compact') await runCompactPhase(adapter, observer, recorder);
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
    return observer.report;
  }
  if (engine === 'antigravity') {
    const observer = createScenarioObserver(args.scenario);
    const procTap = createAntigravityProcTap(recorder);
    const makeAdapter = (extra = {}) =>
      new mod.AntigravityAdapter(
        {
          cwd,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          // 槽 1 = 系统共享凭据（real-home 口径）；录制器不实例化账号池，避免写
          // accounts.json / 触发自动切号。
          accountSlot: 1,
          credentialIsolated: true,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          // ACP 进程对象不是 ChildProcess：在 Stream 层 tap 原始 NDJSON 分片。
          createProcess: (options) =>
            mod.createAntigravityAcpProcess({ ...options, tap: procTap.tap }),
          ...extra,
        },
        observer.emit,
      );
    try {
      if (args.scenario === 'resume') {
        // agy 恢复优先走 ACP `session/resume`（acpOpenSession 带 resumeSessionId，旧版回退 session/load）。
        await runResumePhases({ engine, args, observer, recorder, makeAdapter });
        return observer.report;
      }
      const adapter = makeAdapter();
      bindScenarioAnswerer(observer, adapter);
      try {
        await adapter.start();
        await prepareScenario(adapter, args);
        await runScenario(adapter, args, observer);
      } finally {
        await adapter.dispose().catch(() => undefined);
      }
    } finally {
      // dispose 后 flush 残行，避免最后一帧因无换行丢失。
      procTap.flush();
    }
    return observer.report;
  }
  if (engine === 'pi') {
    // pi 需要「系统 Node ≥22.19」；本机从 Electron/bun 环境跑时找不到，用官方逃生门
    // `PI_NODE` 指向当前运行时（与 resolvePi.spawn.test.ts 同口径）。
    process.env.PI_NODE = process.env.PI_NODE ?? process.execPath;
    const observer = createScenarioObserver(args.scenario);
    // 通道接缝：入站 onFrame 记 rpc:in，出站 write/request 记 rpc:out。
    const tapOptions = (options) => ({
      ...options,
      onFrame: (frame) => {
        recorder.record('rpc', 'in', frame);
        options.onFrame(frame);
      },
    });
    const tapChannel = (channel) => {
      const write = channel.write.bind(channel);
      const request = channel.request.bind(channel);
      channel.write = (frame) => {
        recorder.record('rpc', 'out', frame);
        write(frame);
      };
      channel.request = (command, opts) => {
        recorder.record('rpc', 'out', command);
        return request(command, opts);
      };
      return channel;
    };
    // pi 自持会话目录（--session-dir）：录制器用隔离临时目录，与 omp 同口径。
    const piSessionDir = plan.sessionDir;
    mkdirSync(piSessionDir, { recursive: true });
    const makeAdapter = (extra = {}) =>
      new mod.PiAdapter(
        {
          cwd,
          sessionDir: piSessionDir,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          createChannel: (options) => tapChannel(mod.createPiProcessChannel(tapOptions(options))),
          ...extra,
        },
        observer.emit,
      );
    if (args.scenario === 'resume') {
      // pi 的 resume 目标是**会话文件绝对路径**（`get_state.sessionFile`），正好是
      // start() 返回的 engineSessionId —— 默认 optionFor 已覆盖（非 codex 走 resumeSessionId）。
      await runResumePhases({ engine, args, observer, recorder, makeAdapter });
      return observer.report;
    }
    const adapter = makeAdapter();
    bindScenarioAnswerer(observer, adapter);
    try {
      await adapter.start();
      await prepareScenario(adapter, args);
      await runScenario(adapter, args, observer);
      // pi 的 compact 走 RPC `{type:'compact'}`；短历史引擎直接回 noop
      // （「会话内容太少，无需压缩」）。要触发需 `--prompt-file` 喂真实规模历史
      // （阈值看上下文占用，不是回答长度）。
      if (args.scenario === 'compact') await runCompactPhase(adapter, observer, recorder);
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
    return observer.report;
  }
  if (engine === 'qoder') {
    const observer = createScenarioObserver(args.scenario);
    // 通道接缝（`QoderAdapterOptions.createChannel`）：入站 onMessage 记 `rpc:in`，
    // 出站 request / notify / respond 记 `rpc:out`。包装只读记账，返回值与副作用不变。
    const recordingChannel = (options) => {
      const channel = mod.createQoderProcessChannel({
        ...options,
        onMessage: (msg) => {
          recorder.record('rpc', 'in', msg);
          options.onMessage(msg);
        },
      });
      const request = channel.request.bind(channel);
      const notify = channel.notify.bind(channel);
      const respond = channel.respond.bind(channel);
      const respondError = channel.respondError.bind(channel);
      channel.request = (method, params, opts) => {
        recorder.record('rpc', 'out', { method, params });
        // 回执不经过 onMessage（transport 内部 `take(id)` 就直接 resolve 了），
        // 所以只能在 request 边界上记「方法 + 结果」—— 这是适配器**真实收到**的值，
        // 不是合成帧；回放按 method 队列配对（见 test/snapshot/qoder.replay.test.ts）。
        return request(method, params, opts).then(
          (result) => {
            recorder.record('rpc', 'in', { method, result });
            return result;
          },
          (err) => {
            recorder.record('rpc', 'in', {
              method,
              error: { code: err?.code, message: err?.message ?? String(err) },
            });
            throw err;
          },
        );
      };
      channel.notify = (method, params) => {
        recorder.record('rpc', 'out', { method, params });
        notify(method, params);
      };
      channel.respond = (id, result) => {
        recorder.record('rpc', 'out', { id, result });
        respond(id, result);
      };
      channel.respondError = (id, code, message) => {
        recorder.record('rpc', 'out', { id, error: { code, message } });
        respondError(id, code, message);
      };
      return channel;
    };
    const makeAdapter = (extra = {}) =>
      new mod.QoderAdapter(
        {
          cwd,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          createChannel: recordingChannel,
          ...extra,
        },
        observer.emit,
      );
    if (args.scenario === 'resume') {
      // qoder 的 resume 目标 = ACP sessionId（适配器走 `session/load`）。
      await runResumePhases({ engine, args, observer, recorder, makeAdapter });
      return observer.report;
    }
    const adapter = makeAdapter();
    bindScenarioAnswerer(observer, adapter);
    try {
      await adapter.start();
      await prepareScenario(adapter, args);
      await runScenario(adapter, args, observer);
    } finally {
      await adapter.dispose().catch(() => undefined);
    }
    return observer.report;
  }
  if (engine === 'opencode') {
    if (args.configProfile === 'permission-ask') {
      // 只覆盖**本次子进程**（host 用 `{...process.env}` 起 serve），不碰用户配置文件。
      // v2 的权限是按 agent 声明的（`agent.build.permission`），顶层 `permission` 不生效 ——
      // 实测：顶层写法录不到审批，agent 级写法立刻能录（2026-11-12）。
      if (process.env.OPENCODE_CONFIG_CONTENT === undefined) {
        process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
          agent: { build: { permission: { bash: 'ask', edit: 'ask', external_directory: 'ask' } } },
        });
        console.error(
          '[engine-wire-recorder] configProfile=permission-ask：已注入 agent 级 permission=ask（仅本次录制）',
        );
      } else {
        console.error(
          '[engine-wire-recorder] 警告：OPENCODE_CONFIG_CONTENT 已存在，permission-ask 档不覆盖它（记下的配置档可能名不副实）',
        );
      }
    }
    const observer = createScenarioObserver(args.scenario);
    const host = new mod.OpencodeServerHost();
    const hub = new mod.OpencodeEventHub(host);
    const makeAdapter = (extra = {}) =>
      new mod.OpencodeAdapter(
        {
          cwd,
          permissionMode: 'default',
          turnTimeoutMin: 10,
          // 默认模型（zen 免费档）走 opencode 自己的 auth；本机凭据写在 provider 配置里，
          // 必须用 `--model provider/model` 指定已配置的模型，否则首回合 401。
          ...(args.modelId ? { modelId: args.modelId } : {}),
          // 录制接缝：只读透传**解码后**的 v2 事件（比在 HTTP 流上 tee 稳，且与 replay
          // 夹具同形：{type, data}）。生产不传该选项 → 零行为变化。
          onSseTap: (evt) => recorder.record('ws', 'in', evt),
          ...extra,
        },
        host,
        hub,
        observer.emit,
      );
    let adapter;
    try {
      if (args.scenario === 'resume') {
        // opencode 的 resume 目标是**服务端持久化的会话 id**（start() 的 engineSessionId）。
        // 必须在同一个 try/finally 内运行，否则 resume 结束/报错会泄漏 host 与 opencode serve。
        await runResumePhases({ engine, args, observer, recorder, makeAdapter });
      } else {
        adapter = makeAdapter();
        bindScenarioAnswerer(observer, adapter);
        await adapter.start();
        const activePort = (() => {
          try {
            return new URL(host.url).port;
          } catch {
            return undefined;
          }
        })();
        if (activePort !== undefined) ACTIVE_ENGINE_PORTS.add(activePort);
        await prepareScenario(adapter, args);
        await runScenario(adapter, args, observer);
        // opencode 的 compaction 是**异步 Inbox 项**（HTTP 立即受理、收尾走
        // `session.compaction.*`），没有第二个本地回合 —— runCompactPhase 等不到
        // turn.ended 也没关系（30s 超时返回 false），帧边界与压缩证据仍会记进 report。
        if (args.scenario === 'compact') await runCompactPhase(adapter, observer, recorder);
      }
    } finally {
      await adapter?.dispose().catch(() => undefined);
      const serverPort = (() => {
        try {
          return new URL(host.url).port;
        } catch {
          return undefined;
        }
      })();
      host.stop();
      if (serverPort !== undefined) ACTIVE_ENGINE_PORTS.delete(serverPort);
      // serve 可能已经 double-fork（ppid=1），树杀不到 —— 按端口补一刀。
      const killed = killPortListeners(serverPort);
      if (killed > 0) {
        console.error(`[engine-wire-recorder] 已清理 ${killed} 个残留 opencode serve（端口 ${serverPort}）`);
      }
    }
    return observer.report;
  }
  const observer = createScenarioObserver(args.scenario);
  const sessionDir = plan.sessionDir;
  mkdirSync(sessionDir, { recursive: true });
  const makeAdapter = (extra = {}) =>
    new mod.OmpAdapter(
      {
        cwd,
        sessionDir,
        turnTimeoutMin: 10,
        createTransport: (options) => createRecordingOmpTransport(mod.OmpTransport, options, recorder),
        ...extra,
      },
      observer.emit,
    );
  if (args.scenario === 'resume') {
    // omp 的 engineSessionId 是**会话文件绝对路径**（--session <path>），两段共用同一 sessionDir。
    await runResumePhases({ engine, args, observer, recorder, makeAdapter });
    return observer.report;
  }
  const adapter = makeAdapter();
  bindScenarioAnswerer(observer, adapter);
  try {
    await adapter.start();
    await prepareScenario(adapter, args);
    await runScenario(adapter, args, observer);
    // omp 的 compact 走 RPC `{type:'compact'}`；引擎对「内容太少」的会话回 noop
    // （「会话内容太少，无需压缩」）。短回合压不出东西，长回合需要 `--prompt-file`
    // 喂真实规模历史（argv 单参数上限 128KB，塞不下 ~10 万 token）。
    // 调用失败会由 runCompactPhase 的断言/异常如实暴露，不静默当成功。
    if (args.scenario === 'compact') await runCompactPhase(adapter, observer, recorder);
  } finally {
    await adapter.dispose().catch(() => undefined);
  }
  return observer.report;
}

/**
 * 真实录制入口：构建 bundle → 起真实适配器 → start/prompt/dispose → 原子写。
 * 只在用户显式运行脚本时调用；`--selftest` 不走这里。
 */
export async function recordScenario(args) {
  engineDefaults(args.engine);
  if (!SCENARIO_NAMES.includes(args.scenario)) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.BAD_ARGS,
      `--scenario 只能是 ${SCENARIO_NAMES.join(' / ')}，收到：${args.scenario}`,
    );
  }
  args.prompt = args.prompt ?? defaultScenarioPrompt(args.scenario, args.engine);
  assertOutputWritable(args.output, args.force);
  const tempRoot = createBundleTempRoot('.wire-recorder-');
  let restoreEnv = () => {};
  let restoreFetch = () => {};
  let restoreWs = () => {};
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
    // 白名单必须在 recorder 构造时注入：脱敏发生在 WireRecorder.record（writeRecording
    // 只做投影），晚于构造点再传就永远到不了 sanitizer（红队 B2）。
    const defaults = engineDefaults(args.engine);
    const recorder = new WireRecorder({
      pathTokens: plan.pathTokens,
      preserveKeys: defaults.preserveKeys,
    });
    console.log(
      `[engine-wire-recorder] 真实会话提醒：将启动真实引擎并产生模型用量/费用 ` +
        `(home=${plan.homeMode}, cwd=${plan.cwdMode}, configProfile=${args.configProfile}, scenario=${args.scenario})`,
    );
    const bundle = await buildRecorderBundle(tempRoot, plan.electronHome);
    const mod = await import(`${pathToFileURL(bundle).href}?v=${Date.now()}`);
    const engineVersion = args.engineVersion ?? (await probeEngineVersion(mod, args.engine));
    restoreFetch = installFetchTap(recorder);
    restoreWs = installWsTap(mod.WebSocket, recorder);
    // 静默看门狗：引擎/provider 无响应时不要死等到外层超时（opencode 实测会挂 10 分钟）。
    // 任何协议帧都算活动；超过 --idle-timeout（默认 240s）没有任何帧即中止，
    // 避免「看着像在录、其实一直等 provider」。**竞速结束后必须清定时器**：否则成功
    // 录完之后它还会在后台数秒，到点把整个进程杀掉（写盘成功但退出码 2 的假失败）。
    const idleLimitMs = (args.idleTimeoutSec ?? 240) * 1000;
    let idleTimer;
    const idleGuard = new Promise(() => {
      idleTimer = setInterval(() => {
        if (Date.now() - recorder.lastFrameAt <= idleLimitMs) return;
        // 先按端口清理已知的引擎服务，再带明确信息硬退出（适配器 dispose 可能挂住）。
        let killed = 0;
        for (const port of ACTIVE_ENGINE_PORTS) killed += killPortListeners(port);
        console.error(
          `[engine-wire-recorder] 失败：录制静默超过 ${Math.round(idleLimitMs / 1000)}s` +
            '（引擎/提供方无响应）；已中止录制。' +
            (killed > 0 ? `（清理 ${killed} 个残留引擎服务）` : '') +
            '可用 --idle-timeout <秒> 放宽，或先确认引擎凭据/网络。',
        );
        // `--keep-wire`：**静默中止也必须落盘**。这条路径以前直接 process.exit(2)，
        // 而 keep-wire 的 dump 在 runEngine 返回之后 —— 于是「0 帧」和「有帧但没等够」
        // 在现场看起来一模一样（这正是排查 antigravity 工具类场景时的困境）。
        // 现在把已收到的帧（可能是 0 条）连同中止原因一起写出来：**帧数为 0 本身就是答案**。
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
            console.error(
              `[engine-wire-recorder] 已把静默中止的现场写到 ${join(args.output, 'wire.failed.jsonl')}` +
                `（已收 ${recorder.lines.length} 帧）`,
            );
          } catch (err) {
            console.error(`[engine-wire-recorder] 静默中止的现场落盘失败：${String(err)}`);
          }
        }
        process.exit(2);
      }, 5000);
      idleTimer.unref?.();
    });
    let report;
    try {
      report = await Promise.race([
        runEngine(mod, args.engine, args, recorder, plan),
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
    try {
      assertScenarioOutcome(args.scenario, report, plan.workspace, args.engine);
    } catch (error) {
      // 断言失败时默认不落盘（避免把不完整录制伪装成证据）；`--keep-wire` 是排障通道：
      // 只写 `wire.failed.jsonl`（**绝不**写 snapshot.json），用于看清「到底有没有那帧」。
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
        console.error(`[engine-wire-recorder] 已把失败现场写到 ${join(args.output, 'wire.failed.jsonl')}`);
      }
      throw error;
    }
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
        configProfile: args.configProfile,
        assembly: 'public-adapter-direct',
        serverPolicy: 'own-process',
        isolation: { home: plan.homeMode, cwd: plan.cwdMode },
        ...(args.modelId ? { modelId: args.modelId } : {}),
        ...(Array.isArray(report.phases) ? { phases: report.phases } : {}),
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
    };
  } finally {
    restoreFetch();
    restoreWs();
    restoreEnv();
    await sleep(TRAILING_SETTLE_MS);
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ selftest

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function mustNotContain(text, needle, label) {
  assert(!text.includes(needle), `${label} 仍包含敏感/正文片段：${needle}`);
}

/**
 * 合成 HTTP/WS/RPC 帧自检：不构建 bundle、不 import 适配器、绝不触发真实 CLI。
 */
export async function runSelftest(options = {}) {
  const silent = options.silent === true;
  const results = [];
  const check = async (name, fn) => {
    try {
      await fn();
      results.push({ name, ok: true });
      if (!silent) console.log(`  [PASS] ${name}`);
    } catch (err) {
      results.push({ name, ok: false, error: err });
      if (!silent) console.log(`  [FAIL] ${name} — ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const tempRoot = mkdtempSync(join(tmpdir(), 'wire-recorder-selftest-'));
  const pathTokens = defaultPathTokens();
  try {
    await check('默认保护：未知字符串一律占位；敏感键/正文/命令/交互/编辑/base64/URL/home 均不落盘且结构保留', () => {
      const image = 'data:image/png;charset=utf-8;base64,' + 'A'.repeat(120);
      const base64url = `${'A'.repeat(16)}-_${'B'.repeat(16)}`;
      const sanitized = sanitizeForWire(
        {
          headers: {
            Authorization: 'Bearer SECRET_AUTH',
            Cookie: 'sid=SECRET_COOKIE',
            'Content-Type': 'application/json; charset=utf-8',
          },
          token: 'SECRET_TOKEN',
          apiKey: 'SECRET_API_KEY',
          accessKeyId: 'SECRET_ACCESS_KEY_ID',
          signature: 'SECRET_SIGNATURE',
          credential: 'SECRET_CREDENTIAL',
          key: 'SECRET_KEY',
          totalTokens: 42,
          prompt: 'SECRET natural language prompt',
          command: 'SECRET rm -rf /tmp/x',
          content: [
            { type: 'text', text: 'SECRET assistant output' },
            { type: 'toolCall', id: 'call_1', toolName: 'write' },
          ],
          image,
          dataUriText: 'data:text/plain,hello',
          base64url,
          interaction: {
            question: 'SECRET question',
            label: 'SECRET label',
            note: 'SECRET note',
            custom: { kind: 'custom', answer: 'SECRET answer' },
          },
          edit: {
            before: 'SECRET before',
            after: 'SECRET after',
            path: join(homedir(), 'edit.txt'),
          },
          goal: { status: 'active', objective: 'SECRET objective' },
          child_agent_id: 'agent-0',
          modelOverride: ['deepseek/deepseek-v4-pro'],
          resolvedModel: 'deepseek/deepseek-v4-pro',
          jobId: 'job_abc123',
          partialArgs: '{"command":"SECRET partial"}',
          intent: 'SECRET intent',
          unknownField: 'SECRET unknown field',
          path: join(homedir(), 'private', 'file.txt'),
          url: 'https://user:SECRET_USERINFO@host.test/a/path?token=SECRET_QUERY&q=SECRET_Q#SECRET_HASH',
          baseUrl: 'https://host.test/b?x=SECRET_BASE#SECRET_BASE_HASH',
        },
        { pathTokens },
      );
      const text = JSON.stringify(sanitized);
      for (const secret of [
        'SECRET_AUTH',
        'SECRET_COOKIE',
        'SECRET_TOKEN',
        'SECRET_API_KEY',
        'SECRET_ACCESS_KEY_ID',
        'SECRET_SIGNATURE',
        'SECRET_CREDENTIAL',
        'SECRET_KEY',
        'SECRET natural language prompt',
        'SECRET rm -rf',
        'SECRET assistant output',
        'SECRET question',
        'SECRET label',
        'SECRET note',
        'SECRET answer',
        'SECRET before',
        'SECRET after',
        'SECRET objective',
        'SECRET partial',
        'SECRET intent',
        'SECRET unknown field',
        'SECRET_USERINFO',
        'SECRET_QUERY',
        'SECRET_Q',
        'SECRET_HASH',
        'SECRET_BASE',
        'SECRET_BASE_HASH',
        homedir(),
        image,
        base64url,
      ]) {
        mustNotContain(text, secret, 'wire');
      }
      assert(sanitized.totalTokens === 42, '数值字段 totalTokens 不应被误遮');
      assert(sanitized.content[0].type === 'text', 'content 块的 type 结构应保留');
      assert(sanitized.content[1].type === 'toolCall', 'toolCall 的 type 结构应保留');
      assert(sanitized.content[1].id === 'call_1', '工具调用 id 应保留');
      assert(sanitized.content[1].toolName === 'write', 'toolName 应保留');
      assert(sanitized.interaction.custom.kind === 'custom', '交互 kind 结构应保留');
      assert(sanitized.goal.status === 'active', 'goal.status 枚举应保留');
      assert(sanitized.child_agent_id === 'agent-0', '子代理关联 id 应保留');
      assert(sanitized.modelOverride[0] === 'deepseek/deepseek-v4-pro', '模型标识数组应保留');
      assert(sanitized.resolvedModel === 'deepseek/deepseek-v4-pro', '解析模型标识应保留');
      assert(sanitized.jobId === 'job_abc123', '作业 id 应保留');
      assert(sanitized.headers['Content-Type'] === 'application/json; charset=utf-8', '合法 content-type 应保留');
      assert(sanitized.prompt.startsWith('<text:length='), 'prompt 应为带长度占位');
      assert(sanitized.command.startsWith('<text:length='), 'command 应为带长度占位');
      assert(sanitized.interaction.question.startsWith('<text:length='), 'question 应为带长度占位');
      assert(sanitized.interaction.label.startsWith('<text:length='), 'label 应为带长度占位');
      assert(sanitized.interaction.note.startsWith('<text:length='), 'note 应为带长度占位');
      assert(sanitized.interaction.custom.answer.startsWith('<text:length='), 'custom answer 应为带长度占位');
      assert(sanitized.edit.before.startsWith('<text:length='), 'edit before 应为带长度占位');
      assert(sanitized.edit.after.startsWith('<text:length='), 'edit after 应为带长度占位');
      assert(sanitized.partialArgs.startsWith('<text:length='), 'partialArgs 应为带长度占位');
      assert(sanitized.intent.startsWith('<text:length='), 'intent 应为带长度占位');
      assert(sanitized.unknownField.startsWith('<text:length='), '未知字段必须默认占位');
      assert(sanitized.image.startsWith('<base64:length='), 'base64 data URI 应为带长度占位');
      assert(sanitized.dataUriText.startsWith('<data-uri:length='), '非 base64 data URI 应为带长度占位');
      assert(sanitized.base64url.startsWith('<base64:length='), 'base64url 应为带长度占位');
      assert(sanitized.path === join('<home>', 'private', 'file.txt'), 'home 路径应令牌化');
      assert(sanitized.headers.Authorization.startsWith('<redacted:string:length='), 'Authorization 应保类型占位');
      assert(sanitized.url.includes('host.test/a/path'), 'URL 路径结构应保留');
      assert(sanitized.url.includes('token='), 'URL query 键应保留');
      assert(sanitized.url.includes('#<redacted:string:length='), 'URL hash 内容应占位');
      assert(sanitized.baseUrl.includes('x='), 'baseUrl query 键应保留');
    });

    await check('脱敏白名单：旧引擎空集逐字节不变；新引擎结构键保真、answers 键假名化', () => {
      // 固定样例快照：dsh/kimi/omp 的 preserveKeys 为空集，脱敏结果必须与本次改动前
      // 逐字节一致（否则旧引擎录制产物会被白名单改动静默改写）。
      const sample = {
        headers: { Authorization: 'Bearer SECRET_AUTH', 'Content-Type': 'application/json; charset=utf-8' },
        type: 'assistant',
        subtype: 'init',
        tool_use_id: 'toolu_01',
        parent_tool_use_id: 'toolu_00',
        threadId: 'thread-1',
        itemId: 'item-1',
        agentThreadId: 'agent-thread-1',
        receiverThreadIds: ['agent-thread-1', 'agent-thread-2'],
        sessionUpdate: 'agent_message_chunk',
        optionId: 'allow_once',
        terminal_reason: 'aborted_streaming',
        behavior: 'allow',
        permissionMode: 'default',
        text: 'SECRET body',
        name: 'Bash',
        command: 'SECRET rm -rf /tmp/x',
        path: join(homedir(), 'private', 'file.txt'),
        tools: ['Bash', 'Read'],
        capabilities: ['interrupt'],
        nested: [{ kind: 'allow', value: 'model-1', currentValue: 'model-1' }],
        totalTokens: 42,
      };
      const legacyReference =
        '{"headers":{"Authorization":"<redacted:string:length=18>","Content-Type":"application/json; charset=utf-8"},"type":"assistant","subtype":"<text:length=4>","tool_use_id":"<text:length=8>","parent_tool_use_id":"<text:length=8>","threadId":"<text:length=8>","itemId":"<text:length=6>","agentThreadId":"<text:length=14>","receiverThreadIds":["<text:length=14>","<text:length=14>"],"sessionUpdate":"<text:length=19>","optionId":"<text:length=10>","terminal_reason":"<text:length=17>","behavior":"<text:length=5>","permissionMode":"<text:length=7>","text":"<text:length=11>","name":"<text:length=4>","command":"<text:length=20>","path":"<home>/private/file.txt","tools":["<text:length=4>","<text:length=4>"],"capabilities":["<text:length=9>"],"nested":[{"kind":"allow","value":"<text:length=7>","currentValue":"<text:length=7>"}],"totalTokens":42}';
      assert(
        JSON.stringify(sanitizeForWire(sample, { pathTokens })) === legacyReference,
        '空 preserveKeys 下同一 payload 的脱敏结果与改动前不一致（旧引擎产物被污染）',
      );
      for (const engine of ['dsh', 'kimi', 'omp']) {
        assert(engineDefaults(engine).preserveKeys.length === 0, `${engine} 的 preserveKeys 必须是空集`);
      }
      // tool_use 块的 name 是固定词表（Write/Bash/Agent…）：保真，否则回放里 toolKind 退化
      // 成 other，编辑卡/子代理卡的结构根本没被断言。含空白的模型自拟名仍占位。
      const toolUse = sanitizeForWire(
        { type: 'tool_use', id: 'toolu_02', name: 'Write', input: { file_path: join(homedir(), 'a.txt') } },
        { pathTokens },
      );
      assert(toolUse.name === 'Write', 'tool_use.name 必须保真（否则回放 toolKind 退化）');
      assert(
        !JSON.stringify(toolUse.input).includes(homedir()),
        'tool_use.input 里的真实 home 路径不得原样落盘',
      );
      const freeformName = sanitizeForWire({ type: 'tool_use', name: 'my custom tool' }, { pathTokens });
      assert(String(freeformName.name).startsWith('<text:length='), '含空白的 tool_use.name 必须仍占位');
      // opencode v2 的工具名在 `session.tool.*` 载荷的 `data.name`（比 payload 低一层）：
      // 不放行会让回放里 subagent/edit/bash 全部退化成 other —— 后台登记、编辑卡、
      // 子代理卡的分支根本进不去（真机教训：background 夹具录到了后台派发帧，
      // 回放却一条 background.status 都没有）。非工具帧的同名键仍必须占位。
      const ocTool = sanitizeForWire(
        {
          channel: 'ws',
          direction: 'in',
          payload: { type: 'session.tool.input.started', data: { id: 'call_1', name: 'subagent' } },
        },
        { pathTokens },
      );
      assert(
        ocTool.payload.data.name === 'subagent',
        'opencode 工具帧的 data.name 必须保真（否则回放 toolKind/子代理分支全退化）',
      );
      const ocFreeform = sanitizeForWire(
        { payload: { type: 'session.tool.input.started', data: { name: 'my custom tool' } } },
        { pathTokens },
      );
      assert(
        String(ocFreeform.payload.data.name).startsWith('<text:length='),
        'opencode 工具帧里含空白的 name 必须仍占位',
      );
      const ocNonTool = sanitizeForWire(
        { payload: { type: 'session.renamed', data: { name: '重构引擎适配层的会话' } } },
        { pathTokens },
      );
      assert(
        String(ocNonTool.payload.data.name).startsWith('<text:length='),
        '非工具帧的 name（会话标题等自然语言）必须仍占位',
      );
      const ocDeepName = sanitizeForWire(
        {
          payload: {
            type: 'session.tool.input.started',
            data: { name: 'edit', args: { name: 'secret-user-name' } },
          },
        },
        { pathTokens },
      );
      assert(ocDeepName.payload.data.name === 'edit', 'session.tool.* 直接 data.name 应保真');
      assert(
        String(ocDeepName.payload.data.args.name).startsWith('<text:length='),
        'session.tool.* 深层 data.args.name 不得豁免脱敏',
      );
      const slugTokenized = sanitizeForWire(
        { memoryPath: `${homedir()}/.claude/projects/-home-testuser-proj-x/memory/` },
        {
          pathTokens: [
            { token: '<cwd>', path: '/home/testuser/proj-x' },
            { token: '<home>', path: '/home/testuser' },
          ],
        },
      );
      assert(
        String(slugTokenized.memoryPath).includes('<cwd-slug>') && !String(slugTokenized.memoryPath).includes('testuser'),
        '破折号编码的工作区路径 slug（-home-...）必须一起令牌化',
      );
      // 新引擎白名单：结构键保真，正文仍占位。
      const claude = sanitizeForWire(
        {
          type: 'system',
          subtype: 'init',
          tools: ['Bash'],
          capabilities: ['interrupt'],
          prompt: 'SECRET prompt',
        },
        { pathTokens, preserveKeys: engineDefaults('claude').preserveKeys },
      );
      assert(claude.subtype === 'init', 'claude subtype 结构键应保真');
      assert(claude.tools[0] === 'Bash', 'claude tools 数组元素应保真');
      assert(claude.capabilities[0] === 'interrupt', 'claude capabilities 应保真');
      assert(claude.prompt.startsWith('<text:length='), 'claude 正文仍必须占位');
      const claudeResult = sanitizeForWire(
        { type: 'result', terminal_reason: 'aborted_streaming', tool_use_id: 'toolu_01' },
        { pathTokens, preserveKeys: engineDefaults('claude').preserveKeys },
      );
      assert(claudeResult.terminal_reason === 'aborted_streaming', 'claude terminal_reason 应保真');
      assert(claudeResult.tool_use_id === 'toolu_01', 'claude tool_use_id 应保真');
      const codex = sanitizeForWire(
        {
          method: 'turn/started',
          params: {
            threadId: 'thread-1',
            itemId: 'item-1',
            turnId: 'turn-1',
            receiverThreadIds: ['agent-thread-1', 'agent-thread-2'],
          },
        },
        { pathTokens, preserveKeys: engineDefaults('codex').preserveKeys },
      );
      assert(codex.params.threadId === 'thread-1', 'codex threadId 应保真');
      assert(codex.params.itemId === 'item-1', 'codex itemId 应保真');
      assert(
        codex.params.receiverThreadIds.join(',') === 'agent-thread-1,agent-thread-2',
        'codex receiverThreadIds 等长 id 不得坍缩成同一占位',
      );
      const agy = sanitizeForWire(
        {
          method: 'session/update',
          params: {
            sessionUpdate: 'agent_message_chunk',
            optionId: 'allow_once',
            configOptions: [{ configId: 'model', currentValue: 'gemini-2.5-pro' }],
          },
        },
        { pathTokens, preserveKeys: engineDefaults('antigravity').preserveKeys },
      );
      assert(agy.params.sessionUpdate === 'agent_message_chunk', 'ACP sessionUpdate 应保真');
      assert(agy.params.optionId === 'allow_once', 'ACP optionId 应保真');
      assert(agy.params.configOptions[0].currentValue === 'gemini-2.5-pro', 'ACP currentValue 应保真');
      // 白名单键的值仍必须过结构 token 校验：含空白的自然语言照旧占位。
      const unsafe = sanitizeForWire(
        { subtype: 'two words here' },
        { pathTokens, preserveKeys: engineDefaults('claude').preserveKeys },
      );
      assert(unsafe.subtype.startsWith('<text:length='), '白名单值含空白必须仍占位');
      // 空集引擎不得凭空保真新引擎的键。
      const notPreserved = sanitizeForWire(
        { threadId: 'thread-1' },
        { pathTokens, preserveKeys: engineDefaults('dsh').preserveKeys },
      );
      assert(notPreserved.threadId.startsWith('<text:length='), 'dsh 空白名单不应保真 threadId');
      // answers 的对象键是模型提问原文：必须稳定假名化，不得原文落盘。
      const answers = sanitizeForWire(
        { updatedInput: { answers: { 'What is your favorite color?': 'blue' } } },
        { pathTokens },
      );
      const answerKeys = Object.keys(answers.updatedInput.answers);
      assert(answerKeys.length === 1 && answerKeys[0].startsWith('<q:'), 'answers 的键必须假名化');
      mustNotContain(JSON.stringify(answers), 'favorite color', 'answers wire');
      const again = sanitizeForWire(
        { updatedInput: { answers: { 'What is your favorite color?': 'blue' } } },
        { pathTokens },
      );
      assert(
        Object.keys(again.updatedInput.answers)[0] === answerKeys[0],
        'answers 键假名必须稳定（同一原文 → 同一假名）',
      );
    });

    await check('HTTP tap：入/出站都记录，响应 clone 不消耗原流，query/header/body 脱敏', async () => {
      const recorder = new WireRecorder({ pathTokens });
      const fakeFetch = async () =>
        new Response(JSON.stringify({ ok: true, text: 'SECRET response body', token: 'SECRET_RESP_TOKEN' }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'set-cookie': 'sid=SECRET_SET_COOKIE' },
        });
      const restore = installFetchTap(recorder, fakeFetch);
      try {
        const response = await globalThis.fetch('http://127.0.0.1:9/api?token=SECRET_QUERY&q=SECRET_Q#SECRET_HASH', {
          method: 'POST',
          headers: { Authorization: 'Bearer SECRET_HEADER', 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'SECRET prompt body', keep: 7 }),
        });
        assert(response.status === 200, '包装后的 fetch 应返回原响应');
        assert((await response.text()).includes('SECRET response body'), '适配器仍能读取原响应正文');
      } finally {
        restore();
      }
      await recorder.drain();
      const text = JSON.stringify(recorder.lines);
      for (const secret of [
        'SECRET_QUERY',
        'SECRET_Q',
        'SECRET_HASH',
        'SECRET_HEADER',
        'SECRET prompt body',
        'SECRET response body',
        'SECRET_SET_COOKIE',
        'SECRET_RESP_TOKEN',
      ]) {
        mustNotContain(text, secret, 'http wire');
      }
      assert(recorder.lines.length === 2, `应记录 2 条 HTTP 帧，实际 ${recorder.lines.length}`);
      assert(recorder.lines[0].channel === 'http' && recorder.lines[0].direction === 'out', '缺 HTTP 出站帧');
      assert(recorder.lines[1].channel === 'http' && recorder.lines[1].direction === 'in', '缺 HTTP 入站帧');
      assert(JSON.stringify(recorder.lines[0].payload.url).includes('q='), 'query 键应保留');
      assert(
        JSON.stringify(recorder.lines[0].payload.url).includes('<redacted:string:length='),
        'query 值应占位',
      );
      assert(recorder.lines[0].payload.body.keep === 7, 'body 非敏感字段应保留');
    });

    await check('WS tap：入/出站都记录，正文占位，不入库原始密文', async () => {
      class FakeWs extends EventEmitter {
        send() {}
      }
      const recorder = new WireRecorder({ pathTokens });
      const restore = installWsTap(FakeWs, recorder);
      try {
        const ws = new FakeWs();
        ws.send(JSON.stringify({ type: 'prompt', text: 'SECRET ws out' }));
        ws.emit('message', Buffer.from(JSON.stringify({ type: 'delta', text: 'SECRET ws in' })), false);
      } finally {
        restore();
      }
      const text = JSON.stringify(recorder.lines);
      mustNotContain(text, 'SECRET ws out', 'ws wire');
      mustNotContain(text, 'SECRET ws in', 'ws wire');
      assert(recorder.lines.length === 2, `应记录 2 条 WS 帧，实际 ${recorder.lines.length}`);
      assert(recorder.lines[0].direction === 'out' && recorder.lines[0].channel === 'ws', '缺 WS 出站帧');
      assert(recorder.lines[1].direction === 'in' && recorder.lines[1].channel === 'ws', '缺 WS 入站帧');
    });

    await check('OMP transport 包装：request/send/onFrame 三向记录且仍透传', async () => {
      class FakeTransport {
        constructor(opts) {
          this.opts = opts;
          this.sent = [];
        }
        async request(command) {
          // 真实 OmpTransport.request 内部走 this.send(frame)：fake 同形，验证不双记。
          this.send(command);
          return { success: true };
        }
        send(frame) {
          this.sent.push(frame);
        }
      }
      const recorder = new WireRecorder({ pathTokens });
      const inbound = [];
      const transport = createRecordingOmpTransport(
        FakeTransport,
        { onFrame: (frame) => inbound.push(frame), onExit: () => undefined },
        recorder,
      );
      await transport.request({ type: 'prompt', prompt: 'SECRET rpc out' });
      transport.send({ type: 'extension_ui_response', token: 'SECRET rpc token' });
      transport.opts.onFrame({ type: 'message_end', message: { text: 'SECRET rpc in' } });
      assert(inbound.length === 1, 'onFrame 必须继续透传给适配器');
      const text = JSON.stringify(recorder.lines);
      mustNotContain(text, 'SECRET rpc', 'rpc wire');
      // request 经 send 出站（只记一次）+ 其 response 入站 + 直接 send 出站 + onFrame 入站。
      assert(recorder.lines.length === 4, `应记录 4 条 RPC 帧，实际 ${recorder.lines.length}`);
      assert(recorder.lines.filter((line) => line.channel === 'rpc').length === 4, 'RPC channel 缺失');
      assert(recorder.lines.filter((line) => line.direction === 'out').length === 2, 'RPC 出站计数不符（疑似双记）');
      assert(recorder.lines.filter((line) => line.direction === 'in').length === 2, 'RPC 入站计数不符');
    });

    await check('OMP 审批选项保真：审批 select 的枚举原文入 wire，标题/命令仍脱敏', async () => {
      class FakeTransport {
        constructor(opts) {
          this.opts = opts;
        }
        async request() {
          return { success: true };
        }
        send() {}
      }
      const recorder = new WireRecorder({ pathTokens });
      const transport = createRecordingOmpTransport(
        FakeTransport,
        { onFrame: () => undefined, onExit: () => undefined },
        recorder,
      );
      const options = ['Approve', 'Approve Shell for this session', 'Deny'];
      transport.opts.onFrame({
        type: 'extension_ui_request',
        id: 'ui-approval',
        method: 'select',
        title: 'Allow tool: bash\nCommand: SECRET rm -rf /tmp/x',
        options,
      });
      // 非审批 select 与混入提问选项的畸形帧：选项仍按正文占位（fail-closed）。
      transport.opts.onFrame({
        type: 'extension_ui_request',
        id: 'ui-question',
        method: 'select',
        title: 'Pick one',
        options: ['Approve', 'Deny'],
      });
      transport.opts.onFrame({
        type: 'extension_ui_request',
        id: 'ui-mixed',
        method: 'select',
        title: 'Allow tool: bash\nCommand: SECRET mixed',
        options: ['Approve', 'Deny', 'Other (type your own)'],
      });
      transport.opts.onFrame({
        type: 'extension_ui_request',
        id: 'ui-path',
        method: 'select',
        title: 'Allow tool: bash\nCommand: SECRET path',
        options: ['Approve', 'Approve /home/user/.ssh/id_rsa', 'Deny'],
      });
      const [approval, question, mixed, pathVariant] = recorder.lines.map((line) => line.payload);
      assert(
        JSON.stringify(approval.options) === JSON.stringify(options),
        '审批选项族必须原样入 wire（否则回放认不出审批）',
      );
      assert(approval.title.startsWith('<text:length='), '审批标题（含命令）必须占位');
      assert(
        JSON.stringify(question.options) === JSON.stringify(['Approve', 'Deny']),
        '结构上就是审批枚举的 select 即使 title 不含 Allow tool 也按枚举保真（不再按 title 嗅探）',
      );
      assert(
        mixed.options.every((option) => option.startsWith('<text:length=')),
        '混入提问选项的畸形审批帧必须 fail-closed 占位',
      );
      assert(
        pathVariant.options.every((option) => option.startsWith('<text:length=')),
        '含路径的异常变体不得借脱敏例外落原文',
      );
      mustNotContain(JSON.stringify(recorder.lines), 'SECRET', 'approval wire');
      mustNotContain(JSON.stringify(recorder.lines), '/home/user', 'approval wire');
    });

    await check('OMP pending response 纳入 drain（dispose 后迟到 response 也先记完）', async () => {
      class SlowTransport {
        constructor(opts) {
          this.opts = opts;
          this.sent = [];
          this.promise = new Promise((resolveResponse) => {
            this.resolveResponse = resolveResponse;
          });
        }
        async request(command) {
          this.send(command);
          return this.promise;
        }
        send(frame) {
          this.sent.push(frame);
        }
        finish(frame) {
          this.resolveResponse(frame);
        }
      }
      const recorder = new WireRecorder({ pathTokens });
      const transport = createRecordingOmpTransport(
        SlowTransport,
        { onFrame: () => undefined, onExit: () => undefined },
        recorder,
      );
      const pending = transport.request({ type: 'get_state' });
      let drained = false;
      const drain = recorder.drain().then(() => {
        drained = true;
      });
      await new Promise((done) => setTimeout(done, 0));
      assert(!drained, 'pending response 未结算前 drain 不应完成');
      transport.finish({ id: 'p1', type: 'response', success: true });
      await pending;
      await drain;
      assert(drained, 'pending response 结算后 drain 应完成');
      assert(
        recorder.lines.some((line) => line.channel === 'rpc' && line.direction === 'in'),
        'pending response 未进入 wire',
      );
    });

    await check('原子写 + 任一已有产物拒绝覆盖 + force 清陈旧 expected', () => {
      const output = join(tempRoot, 'snapshot');
      const recorder = new WireRecorder({ pathTokens });
      recorder.record('rpc', 'out', { type: 'prompt', prompt: 'SECRET write test' });
      recorder.record('rpc', 'in', { type: 'response', command: 'prompt', success: true });
      const meta = {
        engine: 'omp',
        scenario: 'basic-turn',
        description: 'selftest',
        engineVersion: '0.0.0-test',
        protocolGen: 'omp.rpc.v2',
        normalizer: 'omp.rpc.frame',
        configProfile: 'probe-default',
        assembly: 'public-adapter-direct',
        serverPolicy: 'own-process',
        isolation: { home: 'temp', cwd: 'temp' },
      };
      writeRecording(output, recorder, meta);
      assert(existsSync(join(output, 'wire.jsonl')), 'wire.jsonl 未写入');
      assert(existsSync(join(output, 'snapshot.json')), 'snapshot.json 未写入');
      assert(!existsSync(join(output, 'expected.json')), '不得写 expected.json');
      assert(!readdirSync(output).some((name) => name.endsWith('.tmp')), '临时文件未清理');
      const snapshot = JSON.parse(readFileSync(join(output, 'snapshot.json'), 'utf8'));
      assert(snapshot.source === 'recorded', 'snapshot.source 必须为 recorded');
      assert(typeof snapshot.recordedAt === 'string' && snapshot.recordedAt.length > 0, 'snapshot 必须写入 recordedAt');
      assert(snapshot.sanitizerPolicy === SANITIZER_POLICY, 'snapshot 必须写入 sanitizerPolicy');
      assert(snapshot.configProfile === 'probe-default', 'snapshot 必须标注 probe-default');
      assert(snapshot.assembly === 'public-adapter-direct', 'snapshot 必须标注装配方式');
      assert(snapshot.serverPolicy === 'own-process', 'snapshot 必须标注自有进程策略');
      let rejected = false;
      try {
        writeRecording(output, recorder, meta);
      } catch (err) {
        rejected = err?.code === RecorderErrorCode.OVERWRITE_RECORDED;
      }
      assert(rejected, '已有 wire/snapshot 在未加 --force 时必须拒绝覆盖');
      // force：旧 expected 不得继续冒充新录制的期望。
      writeFileSync(join(output, 'expected.json'), '{}\n');
      writeRecording(output, recorder, meta, { force: true });
      assert(!existsSync(join(output, 'expected.json')), 'force 必须删除陈旧 expected.json');
    });

    await check('空/缺通道绝不写 recorded', () => {
      const output = join(tempRoot, 'incomplete');
      const meta = {
        engine: 'omp',
        scenario: 'basic-turn',
        description: 'selftest',
        normalizer: 'omp.rpc.frame',
      };
      let emptyRejected = false;
      try {
        writeRecording(output, new WireRecorder({ pathTokens }), meta);
      } catch (err) {
        emptyRejected = err?.code === RecorderErrorCode.RECORD_FAILED;
      }
      assert(emptyRejected, '空录制必须被拒绝');
      const oneWay = new WireRecorder({ pathTokens });
      oneWay.record('rpc', 'out', { type: 'prompt' });
      let oneWayRejected = false;
      try {
        writeRecording(output, oneWay, meta);
      } catch (err) {
        oneWayRejected = err?.code === RecorderErrorCode.RECORD_FAILED;
      }
      assert(oneWayRejected, '缺少 rpc:in 必须被拒绝');
      assert(!existsSync(join(output, 'wire.jsonl')), '不完整录制不得落盘');
    });

    await check('通道注册表 fail-closed：未登记引擎拒绝，新引擎要求 proc in/out', () => {
      let unregistered = false;
      try {
        assertRequiredChannels([], 'not-registered');
      } catch (err) {
        unregistered = err?.code === RecorderErrorCode.BAD_ARGS;
      }
      assert(unregistered, '未登记引擎必须抛错（禁止 fail-open 静默放行）');
      for (const engine of ['claude', 'codex', 'antigravity']) {
        const required = REQUIRED_CHANNELS[engine];
        assert(
          Array.isArray(required) && required.includes('proc:out') && required.includes('proc:in'),
          `${engine} 必须登记 proc:out / proc:in`,
        );
        let incomplete = false;
        try {
          assertRequiredChannels([{ channel: 'proc', direction: 'out' }], engine);
        } catch (err) {
          incomplete = err?.code === RecorderErrorCode.RECORD_FAILED && /proc:in/.test(err.message);
        }
        assert(incomplete, `${engine}: 只有 proc:out 的录制必须被拒绝`);
        assertRequiredChannels(
          [
            { channel: 'proc', direction: 'out' },
            { channel: 'proc', direction: 'in' },
          ],
          engine,
        );
      }
      // 存量引擎要求不变（本次只收紧未登记引擎，不放宽也不改写旧通道集）。
      assert(REQUIRED_CHANNELS.omp.join(',') === 'rpc:out,rpc:in', 'omp 通道要求被改动');
      assert(
        REQUIRED_CHANNELS.dsh.join(',') === 'http:out,http:in,ws:out,ws:in',
        'dsh 通道要求被改动',
      );
      assert(
        REQUIRED_CHANNELS.kimi.join(',') === 'http:out,http:in,ws:out,ws:in',
        'kimi 通道要求被改动',
      );
      // 非 JSON 噪声（CLI 横幅/警告）不得冒充通道证据：只有 __non_json__ 行的录制必须被拒。
      let noiseOnly = false;
      try {
        assertRequiredChannels(
          [
            { channel: 'proc', direction: 'out', payload: { type: '__non_json__', length: 12 } },
            { channel: 'proc', direction: 'in', payload: { type: '__non_json__', length: 9 } },
          ],
          'claude',
        );
      } catch (err) {
        noiseOnly = err?.code === RecorderErrorCode.RECORD_FAILED;
      }
      assert(noiseOnly, '只有非 JSON 噪声的录制必须被判缺少协议通道');
      // 未知 channel 不得静默进 wire：record 内部记账，落盘前 assertHealthy 拒绝。
      const recorder = new WireRecorder({ pathTokens });
      recorder.record('bogus', 'in', { type: 'x' });
      assert(recorder.errors.length === 1, '未知 channel 必须记入 errors');
      assert(WIRE_CHANNELS.join(',') === 'http,ws,rpc,proc', 'channel 枚举必须含 proc');
    });

    await check('默认 real-home 但 cwd temp；--isolated-home / --cwd 才切换', () => {
      const root = join(tempRoot, 'isolation');
      const real = createIsolationPlan({ tempRoot: root });
      assert(real.homeMode === 'real', '默认必须 real-home（让 CLI 读真实凭据）');
      assert(real.env.DSH_HOME === undefined && real.env.KIMI_CODE_HOME === undefined, 'real-home 不应改 home env');
      assert(real.cwdMode === 'temp', '默认 cwd 必须隔离');
      assert(real.workspace.startsWith(root), '默认 cwd 必须在 tempRoot 内');
      assert(real.sessionDir.startsWith(root), 'sessionDir 必须在 tempRoot 内');
      const isolated = createIsolationPlan({ tempRoot: root, isolatedHome: true });
      assert(isolated.homeMode === 'temp', '--isolated-home 必须隔离 home');
      assert(isolated.env.DSH_HOME && isolated.env.DSH_HOME.startsWith(root), 'DSH_HOME 未隔离');
      assert(isolated.env.KIMI_CODE_HOME && isolated.env.KIMI_CODE_HOME.startsWith(root), 'KIMI_CODE_HOME 未隔离');
      assert(isolated.env.PI_CODING_AGENT_DIR && isolated.env.PI_CODING_AGENT_DIR.startsWith(root), 'OMP home 未隔离');
      assert(isolated.env.OMP_HOME && isolated.env.OMP_HOME.startsWith(root), 'OMP_HOME 未隔离');
      assert(isolated.env.HOME === isolated.tempHome, 'HOME 未隔离');
      const explicit = createIsolationPlan({ tempRoot: root, isolatedHome: true, cwd: tempRoot });
      assert(explicit.cwdMode === 'explicit', '--cwd 应标 explicit');
      assert(explicit.workspace === resolve(tempRoot), '--cwd 应使用真实工作区');
    });

    await check('scenario 参数：七场景、默认 prompt、--prompt 覆盖/文件、互斥 home 开关', async () => {
      for (const scenario of SCENARIO_NAMES) {
        const parsed = parseArgs(['--engine', 'omp', '--scenario', scenario]);
        assert(parsed.prompt === SCENARIO_DEFINITIONS[scenario].prompt, `${scenario} 默认 prompt 不符`);
      }
      assert(
        parseArgs(['--engine', 'dsh', '--scenario', 'approval']).prompt ===
          SCENARIO_DEFINITIONS.approval.promptByEngine.dsh,
        'dsh approval 应使用提权 prompt',
      );
      const custom = parseArgs(['--engine', 'omp', '--scenario', 'edit', '--prompt', 'CUSTOM']);
      assert(custom.prompt === 'CUSTOM', '--prompt 未覆盖默认');
      // --prompt-file：大提示词（compact 实验要 ~10 万 token 历史）走文件，绕开 argv 上限。
      {
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const { writeFileSync, rmSync } = await import('node:fs');
        const file = join(tmpdir(), `wire-prompt-${process.pid}.txt`);
        writeFileSync(file, 'FROM_FILE', 'utf8');
        try {
          const fromFile = parseArgs(['--engine', 'omp', '--scenario', 'compact', '--prompt-file', file]);
          assert(fromFile.prompt === 'FROM_FILE', '--prompt-file 未读入内容');
          let both = false;
          try {
            parseArgs(['--engine', 'omp', '--scenario', 'edit', '--prompt', 'A', '--prompt-file', file]);
          } catch {
            both = true;
          }
          assert(both, '--prompt 与 --prompt-file 同时给应报错');
          let missing = false;
          try {
            parseArgs(['--engine', 'omp', '--scenario', 'edit', '--prompt-file', join(tmpdir(), 'no-such-file.txt')]);
          } catch {
            missing = true;
          }
          assert(missing, '--prompt-file 读不到应报错');
        } finally {
          rmSync(file, { force: true });
        }
      }
      let bad = false;
      try {
        parseArgs(['--engine', 'omp', '--scenario', 'nope']);
      } catch (err) {
        bad = err?.code === RecorderErrorCode.BAD_ARGS;
      }
      assert(bad, '非法 scenario 必须报 BAD_ARGS');
      let both = false;
      try {
        parseArgs(['--engine', 'omp', '--isolated-home', '--use-real-home']);
      } catch (err) {
        both = err?.code === RecorderErrorCode.BAD_ARGS;
      }
      assert(both, '--isolated-home 与 --use-real-home 必须互斥');
    });

    await check('工具类场景的提示词必须点名具体工具（模糊工具名会让引擎走前台/无触发）', () => {
      // 实测教训：background 场景用「subagent/task 工具」这种模糊说法时，dsh 与 kimi
      // 都只跑出普通回合（0 条后台帧）；改成点名 `subagent` / `task` 并显式写
      // `run_in_background: true` 才触发。这里把该规律前移到**提示词评审**：
      // 新增工具类场景时，提示词里必须出现具体工具名，background 还必须写 run_in_background。
      const TOOL_SCENARIOS = [
        'edit',
        'question',
        'question-multi',
        'approval',
        'shell',
        'shell-error',
        'background',
        'subagent',
      ];
      const CONCRETE_TOOL =
        /(?:^|[^a-z])(?:bash|shell|task|subagent|ask_user|write|edit|apply_patch|todo|workflow|notebook|read|glob|grep)(?:[^a-z]|$)/i;
      for (const scenario of TOOL_SCENARIOS) {
        const definition = SCENARIO_DEFINITIONS[scenario];
        assert(definition !== undefined, `${scenario} 场景定义缺失`);
        const prompts = [definition.prompt, ...Object.values(definition.promptByEngine ?? {})];
        for (const prompt of prompts) {
          assert(
            CONCRETE_TOOL.test(prompt),
            `${scenario} 提示词没有点名具体工具（引擎会走前台/不触发）：${String(prompt).slice(0, 80)}`,
          );
          if (scenario === 'background') {
            // 「后台标记」按引擎不同：claude/kimi/dsh 是 Bash 的 `run_in_background`，
            // opencode 是 task 工具的 `background: true`。两者都算点名（否则会把
            // 合法的引擎级提示词误判成「没写后台开关」）。
            assert(
              // 后台标记按引擎不同：claude/kimi/dsh 是 `run_in_background`，opencode 是
              // `background: true`，antigravity 则是 `run_command` 的 `WaitMsBeforeAsync`
              // （agy 超时即转后台；实测「等 stdin 的命令」最稳定触发）。
              /run_in_background|background\s*[:=]\s*true|WaitMsBeforeAsync/i.test(prompt),
              `${scenario} 提示词没写后台开关（run_in_background / background:true）：实测不写就不会产生后台任务`,
            );
          }
        }
      }
    });

    await check('--settle-after-turn：非负数秒解析，负数/非数字拒绝', () => {
      assert(
        parseArgs(['--engine', 'kimi', '--settle-after-turn', '45']).settleAfterTurnSec === 45,
        '--settle-after-turn 解析失败',
      );
      assert(
        parseArgs(['--engine', 'kimi']).settleAfterTurnSec === undefined,
        '默认不应设置 settleAfterTurnSec',
      );
      assert(
        parseArgs(['--engine', 'kimi', '--settle-after-turn', '0']).settleAfterTurnSec === 0,
        '0 应合法（显式关掉额外观察窗）',
      );
      for (const bad of ['-1', 'abc']) {
        let threw = false;
        try {
          parseArgs(['--engine', 'kimi', '--settle-after-turn', bad]);
        } catch {
          threw = true;
        }
        assert(threw, `--settle-after-turn ${bad} 必须拒绝`);
      }
      assert(usage().includes('--settle-after-turn'), '--help 缺 --settle-after-turn');
    });

    await check('--help 必须列全「排障/落盘」两个易忘开关', () => {
      // 体检失败时最需要的两个开关，如果 `--help` 里没有，操作者根本不会知道：
      //   · --keep-wire：失败时保留现场；
      //   · --force：覆盖既有夹具。
      const text = usage();
      assert(text.includes('--keep-wire'), '--help 缺 --keep-wire（失败排障通道不可发现）');
      assert(text.includes('--force'), '--help 缺 --force');
    });

    await check('失败原因带 error 标识摘要（自由文本绝不外露）', () => {
      // 401 凭据：给出 source + status + 码，操作者一眼知道是「没登录」而不是「引擎坏了」。
      assert(
        errorDigest({ source: 'provider', status: 401, code: 'provider.auth', message: 'Bearer sk-xxx invalid' }) ===
          'source=provider status=401 code=provider.auth',
        '标识摘要未按预期拼装（或把自由文本 message 带了出来）',
      );
      // 适配器常用「原始 message 兜底 code」：句子形态的 code 必须被丢弃。
      assert(
        errorDigest({ source: 'provider', code: 'request failed: 401 Unauthorized' }) === 'source=provider',
        '非标识符形态的 code 被外露了（可能带出 provider 原文）',
      );
      assert(errorDigest(null) === '', '空事件应给空摘要');
      // 失败消息真的把它带上（升维：从「1 条 error 事件」到「provider.auth 401」）。
      let message = '';
      try {
        assertScenarioOutcome(
          'basic-turn',
          { scenario: 'basic-turn', ended: 1, endTurn: 1, errors: 1, answerErrors: [], errorDigests: ['source=provider status=401 code=provider.auth'], activity: true },
          '/tmp',
          'claude',
        );
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      assert(
        message.includes('provider.auth') && message.includes('status=401'),
        `失败消息没带摘要：${message}`,
      );
    });

    await check('background：账本没被点亮即红（status{alive}/task.upsert 二选一）', () => {
      const base = { scenario: 'background', ended: 1, endTurn: 1, errors: 0, answerErrors: [] };
      assertScenarioOutcome('background', { ...base, backgroundTasks: 1, backgroundActive: 1 }, '/tmp', 'claude');
      const negatives = [
        [{ ...base, backgroundTasks: 0, backgroundActive: 0 }, /未观察到 background\.tasks|未观察到 background/],
        [{ ...base, backgroundTasks: 2, backgroundActive: 0 }, /active/],
      ];
      for (const [report, pattern] of negatives) {
        let failed = false;
        let message = '';
        try {
          assertScenarioOutcome('background', report, '/tmp', 'claude');
        } catch (err) {
          failed = true;
          message = err instanceof Error ? err.message : String(err);
        }
        assert(failed && pattern.test(message), `background 断言未命中（期望 ${pattern}，实际 ${message}）`);
      }
    });

    await check('resume：两段边界 + 会话 id 是硬条件（缺一即红，不写盘）', () => {
      const base = { scenario: 'resume', ended: 1, endTurn: 1, errors: 0, answerErrors: [], resumeSessionId: 's1' };
      const phases = [
        { phase: 1, frames: 3 },
        { phase: 2, frames: 4 },
      ];
      assertScenarioOutcome('resume', { ...base, phases }, '/tmp', 'claude');
      const negatives = [
        [{ ...base, phases: [{ phase: 1, frames: 3 }] }, /两段/],
        [{ ...base, phases: [{ phase: 1, frames: 0 }, { phase: 2, frames: 4 }] }, /没有帧/],
        [{ ...base, resumeSessionId: '', phases }, /会话 id/],
        [{ ...base, ended: 0, endTurn: 0, phases }, /没有正常收尾/],
      ];
      for (const [report, pattern] of negatives) {
        let failed = false;
        let message = '';
        try {
          assertScenarioOutcome('resume', report, '/tmp', 'claude');
        } catch (err) {
          failed = true;
          message = err instanceof Error ? err.message : String(err);
        }
        assert(failed && pattern.test(message), `resume 断言未命中（期望 ${pattern}，实际 ${message}）`);
      }
    });

    await check('自动作答：permission.request 公开 answerPermission 选第一项（多选数组）', async () => {
      const observer = createScenarioObserver('question');
      const calls = [];
      bindScenarioAnswerer(observer, {
        answerPermission: (requestId, optionId) => calls.push({ requestId, optionId }),
      });
      observer.emit({
        type: 'permission.request',
        turnId: 1,
        requestId: 'q1',
        isQuestion: true,
        title: 'question',
        options: [
          { optionId: 'A', name: 'A', kind: 'option' },
          { optionId: 'B', name: 'B', kind: 'option' },
        ],
      });
      observer.emit({
        type: 'permission.request',
        turnId: 1,
        requestId: 'a1',
        isQuestion: false,
        title: 'approval',
        multiSelect: true,
        options: [{ optionId: 'once', name: 'once', kind: 'allow_once' }],
      });
      await new Promise((done) => setTimeout(done, 0));
      assert(calls.length === 2, '应自动作答两次');
      assert(calls[0].optionId === 'A', '单选应选第一项');
      assert(Array.isArray(calls[1].optionId) && calls[1].optionId[0] === 'once', '多选应传第一项数组');
      assert(observer.report.questions === 1, 'question 计数不符');
    });

    await check('cancel：等真实活动帧后公开 cancel，接受 cancelled 终态', async () => {
      const observer = createScenarioObserver('cancel');
      let cancelled = false;
      const adapter = {
        async prompt() {
          observer.emit({ type: 'text.delta', turnId: 1, text: 'activity' });
          await new Promise((done) => setTimeout(done, 0));
          observer.emit({ type: 'turn.ended', turnId: 1, stopReason: cancelled ? 'cancelled' : 'end_turn' });
        },
        async cancel() {
          cancelled = true;
        },
        answerPermission() {},
      };
      bindScenarioAnswerer(observer, adapter);
      await runScenario(
        adapter,
        { scenario: 'cancel', prompt: 'x' },
        observer,
        { settleMs: 0, activityTimeoutMs: 500 },
      );
      assert(cancelled, '公开 cancel 未被调用');
      assert(observer.report.cancelled === 1, '未记录 cancelled 终态');
      assertScenarioOutcome('cancel', observer.report, tempRoot);
      const fastObserver = createScenarioObserver('cancel');
      const fastAdapter = {
        async prompt() {
          fastObserver.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
        },
        async cancel() {
          throw new Error('不应在回合结束后 cancel');
        },
        answerPermission() {},
      };
      bindScenarioAnswerer(fastObserver, fastAdapter);
      let beforeActivity = false;
      try {
        await runScenario(
          fastAdapter,
          { scenario: 'cancel', prompt: 'x' },
          fastObserver,
          { settleMs: 0, activityTimeoutMs: 100 },
        );
      } catch (err) {
        beforeActivity = /真实活动帧前/.test(err?.message ?? '');
      }
      assert(beforeActivity, '活动帧前结束的 cancel 场景必须拒绝');
      // claude/codex 的适配器发 interrupted：按引擎接受集放行，dsh 仍只认 cancelled。
      const interruptedReport = {
        ...observer.report,
        cancelled: 0,
        interrupted: 1,
        lastStop: 'interrupted',
      };
      assertScenarioOutcome('cancel', interruptedReport, tempRoot, 'claude');
      assertScenarioOutcome('cancel', interruptedReport, tempRoot, 'codex');
      let dshRejected = false;
      try {
        assertScenarioOutcome('cancel', interruptedReport, tempRoot, 'dsh');
      } catch (err) {
        dshRejected = /未收到 cancelled/.test(err?.message ?? '');
      }
      assert(dshRejected, 'dsh 的 cancel 不得接受 interrupted 终态');
    });

    await check('edit/question 断言：文件 + 原生工具卡 / 真实提问', () => {
      const dir = join(tempRoot, 'edit-check');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'WIRE_EDIT.txt'), 'WIRE_EDIT_OK\n');
      const base = {
        errors: 0,
        answerErrors: [],
        endTurn: 1,
        lastStop: 'end_turn',
        cancelled: 0,
        approvals: 0,
        questions: 0,
        activity: true,
        toolCards: [],
      };
      assertScenarioOutcome('edit', { ...base, toolCards: [{ toolName: 'write' }] }, dir);
      let missingCard = false;
      try {
        assertScenarioOutcome('edit', { ...base, toolCards: [{ toolName: 'bash' }] }, dir);
      } catch (err) {
        missingCard = /原生 edit\/write/.test(err?.message ?? '');
      }
      assert(missingCard, '没有原生 edit/write 卡时必须拒绝');
      assertScenarioOutcome('question', { ...base, questions: 1 }, dir);
      let noQuestion = false;
      try {
        assertScenarioOutcome('question', { ...base, questions: 0 }, dir);
      } catch (err) {
        noQuestion = /isQuestion/.test(err?.message ?? '');
      }
      assert(noQuestion, '未发生提问时必须拒绝');
      // question-multi：一回合 ≥2 张提问卡才算多问流程；只有 1 张必须拒绝。
      assertScenarioOutcome('question-multi', { ...base, questions: 2 }, dir);
      let singleQuestion = false;
      try {
        assertScenarioOutcome('question-multi', { ...base, questions: 1 }, dir);
      } catch (err) {
        singleQuestion = /question-multi/.test(err?.message ?? '');
      }
      assert(singleQuestion, 'question-multi 只有 1 张提问卡时必须拒绝');
      assertScenarioOutcome(
        'approval',
        { ...base, approvals: 1, toolCards: [{ toolName: 'bash', toolKind: 'execute' }] },
        dir,
      );
      let noApproval = false;
      try {
        assertScenarioOutcome(
          'approval',
          { ...base, approvals: 0, toolCards: [{ toolName: 'bash', toolKind: 'execute' }] },
          dir,
        );
      } catch (err) {
        noApproval = /permission\.request/.test(err?.message ?? '');
      }
      assert(noApproval, '未发生审批时必须拒绝');
      assertScenarioOutcome(
        'subagent',
        { ...base, toolCards: [{ toolName: 'task', hasSubagent: true }] },
        dir,
      );
      let noSubagent = false;
      try {
        assertScenarioOutcome('subagent', { ...base, toolCards: [{ toolName: 'task' }] }, dir);
      } catch (err) {
        noSubagent = /子代理卡/.test(err?.message ?? '');
      }
      assert(noSubagent, '没有子代理卡时必须拒绝');
      // shell：等价证据 = 通用 execute kind，或引擎各自的命令工具名（大小写/词形不一）。
      assertScenarioOutcome('shell', { ...base, toolCards: [{ toolName: 'Bash' }] }, dir);
      assertScenarioOutcome('shell', { ...base, toolCards: [{ toolName: 'run_command' }] }, dir);
      assertScenarioOutcome('shell', { ...base, toolCards: [{ toolName: 'x', toolKind: 'execute' }] }, dir);
      let noShell = false;
      try {
        assertScenarioOutcome('shell', { ...base, toolCards: [{ toolName: 'read' }] }, dir);
      } catch (err) {
        noShell = /shell 工具卡/.test(err?.message ?? '');
      }
      assert(noShell, '没有命令卡时必须拒绝');
      // shell-error：判据看**终态卡**（2026-11-12 修：旧实现取第一张开卡 → 恒真）。
      assertScenarioOutcome(
        'shell-error',
        { ...base, toolCards: [{ toolName: 'Bash', toolKind: 'execute', status: 'failed' }] },
        dir,
        'claude',
      );
      // 开卡(in_progress)+终态(failed)：通过，且证明判据取的是最后一张。
      assertScenarioOutcome(
        'shell-error',
        {
          ...base,
          toolCards: [
            { toolName: 'Bash', toolKind: 'execute', status: 'in_progress' },
            { toolName: 'Bash', toolKind: 'execute', status: 'failed' },
          ],
        },
        dir,
        'claude',
      );
      // 只有开卡（没有终态）必须红 —— 旧实现正是在这里假绿。
      let onlyOpenFailed = false;
      try {
        assertScenarioOutcome(
          'shell-error',
          { ...base, toolCards: [{ toolName: 'Bash', toolKind: 'execute', status: 'in_progress' }] },
          dir,
          'claude',
        );
      } catch (err) {
        onlyOpenFailed = /未体现失败/.test(err?.message ?? '');
      }
      assert(onlyOpenFailed, '只有开卡（in_progress）时 shell-error 必须拒绝');
      // 协议不把非零退出映射到状态机的引擎（agy/qoder/opencode）：终态 completed 放行。
      for (const statuslessEngine of ['antigravity', 'dsh', 'opencode', 'pi', 'qoder']) {
        assertScenarioOutcome(
          'shell-error',
          { ...base, toolCards: [{ toolName: 'Bash', toolKind: 'execute', status: 'completed' }] },
          dir,
          statuslessEngine,
        );
      }
      let shellErrorGreen = false;
      try {
        assertScenarioOutcome(
          'shell-error',
          { ...base, toolCards: [{ toolName: 'Bash', toolKind: 'execute', status: 'completed' }] },
          dir,
          'claude',
        );
      } catch (err) {
        shellErrorGreen = /未体现失败/.test(err?.message ?? '');
      }
      assert(shellErrorGreen, 'shell-error 在命令卡 completed 时必须拒绝');
      // plan：模式与真实计划输出缺一不可（正文、plan.update、计划产物均可）。
      assertScenarioOutcome('plan', { ...base, planModeAcks: 1, planOutput: true }, dir);
      let planNotApplied = false;
      try {
        assertScenarioOutcome('plan', { ...base, planModeAcks: 0, planOutput: true }, dir);
      } catch (err) {
        planNotApplied = /planMode:true/.test(err?.message ?? '');
      }
      assert(planNotApplied, 'plan 没有 modes.update{planMode:true} 时必须拒绝');
      let planOutputMissing = false;
      try {
        assertScenarioOutcome('plan', { ...base, planModeAcks: 1, planOutput: false }, dir);
      } catch (err) {
        planOutputMissing = /计划正文/.test(err?.message ?? '');
      }
      assert(planOutputMissing, 'plan 只有模式旗标、没有计划输出时必须拒绝');
      // steer：只认「受理」结果（adapter.steer 返回 true）；false 必须红。
      assertScenarioOutcome('steer', { ...base, steerAccepted: true }, dir);
      let steerRejected = false;
      try {
        assertScenarioOutcome('steer', { ...base, steerAccepted: false }, dir);
      } catch (err) {
        steerRejected = /未被受理/.test(err?.message ?? '');
      }
      assert(steerRejected, 'steer 未被受理时必须拒绝');
    });

    await check('wire.jsonl 可逐行解析回放（结构未被打碎）', () => {
      const recorder = new WireRecorder({ pathTokens });
      recorder.record('http', 'out', { method: 'GET', url: 'http://x/<home>' });
      recorder.record('ws', 'in', { type: 'delta', text: 'hello' });
      recorder.record('rpc', 'out', { type: 'prompt', id: 'p1' });
      const lines = wireJsonl(recorder, 'selftest').trim().split('\n');
      assert(lines[0].startsWith('//'), '首行应允许注释');
      const frames = lines.slice(1).map((line) => JSON.parse(line));
      assert(frames.length === 3, '可回放帧数不符');
      for (const frame of frames) {
        assert(typeof frame.channel === 'string' && typeof frame.direction === 'string', '帧缺少 channel/direction');
        assert('payload' in frame, '帧缺少 payload');
      }
    });

    await check('参数校验：注册表六引擎/非法值/默认输出', () => {
      const parsed = parseArgs(['--engine', 'kimi', '--scenario', 'basic-turn']);
      assert(parsed.engine === 'kimi' && parsed.scenario === 'basic-turn', '合法参数解析失败');
      assert(parsed.output.endsWith(join('test', 'snapshots', 'kimi', 'basic-turn')), '默认输出路径不符');
      // 配置档：默认 probe-default；permission-ask 只对 opencode 放行；非法标识拒绝。
      assert(parseArgs(['--engine', 'opencode']).configProfile === 'probe-default', '默认配置档必须 probe-default');
      assert(
        parseArgs(['--engine', 'opencode', '--config-profile', 'permission-ask']).configProfile ===
          'permission-ask',
        '--config-profile 未透传',
      );
      for (const badProfile of ['', 'Permission_Ask', '-x']) {
        let rejectedProfile = false;
        try {
          parseArgs(['--engine', 'opencode', '--config-profile', badProfile]);
        } catch {
          rejectedProfile = true;
        }
        assert(rejectedProfile, `--config-profile ${JSON.stringify(badProfile)} 必须拒绝`);
      }
      let profileLeak = false;
      try {
        parseArgs(['--engine', 'kimi', '--config-profile', 'permission-ask']);
      } catch (err) {
        profileLeak = /目前只对 opencode 实现/.test(err instanceof Error ? err.message : String(err));
      }
      assert(profileLeak, '非 opencode 引擎声明 permission-ask 档必须拒绝（不许谎报配置档）');
      // 静默看门狗：默认不开（undefined = 用 240s 默认值），显式给正数秒才生效；
      // 0 / 负数 / 非数字必须拒绝（否则会把「关掉看门狗」误当合法配置）。
      assert(parseArgs(['--engine', 'kimi']).idleTimeoutSec === undefined, '默认不应设置 idleTimeoutSec');
      assert(parseArgs(['--engine', 'kimi', '--idle-timeout', '30']).idleTimeoutSec === 30, 'idle-timeout 解析失败');
      for (const badValue of ['0', '-5', 'abc']) {
        let rejected = false;
        try {
          parseArgs(['--engine', 'kimi', '--idle-timeout', badValue]);
        } catch {
          rejected = true;
        }
        assert(rejected, `--idle-timeout ${badValue} 必须拒绝`);
      }
      // 注册表：新引擎的 normalizer/protocolGen 必须与未来 replay 夹具完全一致；
      // 只加 bundle 导出、忘了注册表时 CLI 必须立刻拒（不能落到 omp 兜底）。
      const expectedDefaults = {
        claude: { normalizer: 'claude.streamJson', protocolGen: 'claude.stream.v1' },
        codex: { normalizer: 'codex.appServer', protocolGen: 'codex.appserver.v1' },
        antigravity: { normalizer: 'antigravity.acp', protocolGen: 'antigravity.acp.v1' },
      };
      for (const [engine, expected] of Object.entries(expectedDefaults)) {
        const defaults = engineDefaults(engine);
        assert(defaults.normalizer === expected.normalizer, `${engine} normalizer 登记不符`);
        assert(defaults.protocolGen === expected.protocolGen, `${engine} protocolGen 登记不符`);
        const parsedEngine = parseArgs(['--engine', engine, '--scenario', 'basic-turn']);
        assert(
          parsedEngine.output.endsWith(join('test', 'snapshots', engine, 'basic-turn')),
          `${engine} 默认输出路径不符`,
        );
      }
      for (const engine of ['dsh', 'kimi', 'omp']) {
        const defaults = engineDefaults(engine);
        assert(defaults.normalizer && defaults.protocolGen, `${engine} 默认值丢失`);
      }
      let badEngine = false;
      try {
        parseArgs(['--engine', 'nope']);
      } catch (err) {
        badEngine = err?.code === RecorderErrorCode.BAD_ARGS;
      }
      assert(badEngine, '非法引擎必须报 BAD_ARGS');
      let derivedMessage = '';
      try {
        engineDefaults('nope');
      } catch (err) {
        derivedMessage = err?.message ?? '';
      }
      // 报错文案必须从注册表派生（禁止再硬写三个引擎名）。
      for (const engine of ENGINE_NAMES) {
        assert(derivedMessage.includes(engine), `引擎报错未从注册表派生：缺少 ${engine}`);
      }
      assert(ENGINE_NAMES.length === 9, `注册表引擎数应为 9，实际 ${ENGINE_NAMES.length}`);
      let badScenario = false;
      try {
        parseArgs(['--engine', 'omp', '--scenario', '../escape']);
      } catch (err) {
        badScenario = err?.code === RecorderErrorCode.BAD_ARGS;
      }
      assert(badScenario, '路径穿越场景名必须报 BAD_ARGS');
      for (const dot of ['.', '..']) {
        let dotRejected = false;
        try {
          parseArgs(['--engine', 'omp', '--scenario', dot]);
        } catch (err) {
          dotRejected = err?.code === RecorderErrorCode.BAD_ARGS;
        }
        assert(dotRejected, `--scenario ${dot} 必须报 BAD_ARGS`);
      }
      assert(parseArgs(['--engine', 'omp', '--use-real-home']).useRealHome === true, '--use-real-home 未解析');
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
  return {
    passed: results.filter((result) => result.ok).length,
    failed: results.filter((result) => !result.ok).length,
    results,
  };
}

// ------------------------------------------------------------------ main

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return 0;
  }
  if (args.selftest) {
    console.log('engine-wire-recorder selftest（仅合成帧，不触发真实 CLI）');
    const result = await runSelftest();
    console.log(`\n结果：${result.passed} passed, ${result.failed} failed`);
    return result.failed === 0 ? 0 : 1;
  }
  if (args.checkBundle) {
    console.log('[engine-wire-recorder] 只构建/导入 bundle（不启动引擎）…');
    const result = await checkRecorderBundle();
    console.log(`[engine-wire-recorder] bundle OK：${result.exports.join(', ')}`);
    return 0;
  }
  console.log(
    `[engine-wire-recorder] engine=${args.engine} scenario=${args.scenario} output=${args.output}`,
  );
  const result = await recordScenario(args);
  console.log(
    `[engine-wire-recorder] wrote ${result.frames} frames → ${result.output} ` +
      `(engineVersion=${result.engineVersion} protocolGen=${result.protocolGen} ` +
      `scenario=${result.scenario} configProfile=${result.configProfile} ` +
      `home=${result.isolation?.home} cwd=${result.isolation?.cwd} ` +
      `stopReason=${result.stopReason})`,
  );
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main()
    .then((code) => {
      // 录制是同步写盘 + 已经显式收尾的：显式退出而不是等事件循环自动排空 ——
      // 引擎（opencode serve 等）可能留下继承的管道/daemon 句柄，进程会一直挂着，
      // 表现为「夹具已写盘、recorder 却不退出」，上层 spawnSync 只能等到超时。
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

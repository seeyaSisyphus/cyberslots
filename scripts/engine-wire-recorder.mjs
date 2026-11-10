#!/usr/bin/env node
/**
 * engine-wire-recorder — 三引擎（dsh / kimi / omp）本机脱敏 wire 录制入口。
 *
 * 这是**用户显式手动开启**的独立通道：默认不后台运行、不写应用日志正文。
 * 录制走各引擎真实的公开适配器（dsh: DshServerHost + DshAdapter；kimi:
 * KapServerHost + KimiKapAdapter；omp: OmpAdapter + createTransport 包装真实
 * OmpTransport），只替换传输观测层，不改生产语义。
 *
 *   node scripts/engine-wire-recorder.mjs --engine dsh|kimi|omp \
 *     --scenario basic-turn --output test/snapshots/<engine>/<scenario> [--prompt ...]
 *
 * 产物（原子写）：
 *   wire.jsonl     一行一帧，{channel:'http'|'ws'|'rpc', direction:'in'|'out', payload}
 *   snapshot.json  description / engineVersion / protocolGen / source:'recorded' / normalizer
 *   **不写 expected.json** —— 未审核的行为不得被记成“正确”（CS_SNAPSHOT 纪律）。
 *
 * 脱敏是**递归且保结构**的：敏感键（authorization/cookie/token/apiKey/password/secret…）
 * 保类型占位；base64 / 正文 / 命令 / 输出按字段名与形态替换为带长度的占位；用户 home、
 * 录制 cwd、系统临时目录令牌化。绝不只遮 Authorization 而留下 prompt 正文。
 *
 * 覆盖保护：目标目录已有 `snapshot.json{source:'recorded'}` 时拒绝写入，除非显式
 * `--force`。`--selftest` 只使用合成 HTTP/WS/RPC 帧，不构建 bundle、不触发真实 CLI。
 */
import { build } from 'esbuild';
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
    }),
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
  if (isStructuralKey(key)) {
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
 */
export function sanitizeForWire(value, options = {}, depth = 0, flags = { sensitive: false, body: false }) {
  const opts = { pathTokens: options.pathTokens ?? defaultPathTokens(), ...options };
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
      return sanitizeForWire(item, opts, depth + 1, { sensitive: flags.sensitive, body: false });
    });
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = sanitizeForWire(item, { ...opts, key }, depth + 1, {
        sensitive: flags.sensitive || isSensitiveKey(key),
        body: false,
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
    };
    this.lines = [];
    this.errors = [];
    this.pending = [];
  }

  record(channel, direction, payload, options = {}) {
    try {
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
        clone.text().then((text) => recorder.recordHttpResponse(response, text)),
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
 *  仅当帧本身是 omp 审批 select（title 以 `Allow tool: ` 开头）时才走此例外。 */
function isOmpApprovalSelectFrame(frame) {
  if (typeof frame !== 'object' || frame === null) return false;
  if (frame.type !== 'extension_ui_request' || frame.method !== 'select') return false;
  if (typeof frame.title !== 'string' || !frame.title.startsWith('Allow tool: ')) return false;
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

/** 各引擎的最小可回放通道（in/out 必须都有；空缺一律不算完整录制）。 */
export const REQUIRED_CHANNEL_DIRECTIONS = Object.freeze({
  dsh: Object.freeze(['http:out', 'http:in', 'ws:out', 'ws:in']),
  kimi: Object.freeze(['http:out', 'http:in', 'ws:out', 'ws:in']),
  omp: Object.freeze(['rpc:out', 'rpc:in']),
});

export function assertRequiredChannels(lines, engine) {
  const required = REQUIRED_CHANNEL_DIRECTIONS[engine];
  if (!required) return;
  if (lines.length === 0) {
    throw new EngineWireRecorderError(
      RecorderErrorCode.RECORD_FAILED,
      `${engine}: 录制为空，拒绝写 recorded`,
    );
  }
  const seen = new Set(lines.map((line) => `${line.channel}:${line.direction}`));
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
    normalizer: meta.normalizer,
    configProfile: meta.configProfile ?? 'probe-default',
    assembly: meta.assembly ?? 'public-adapter-direct',
    ...(meta.serverPolicy ? { serverPolicy: meta.serverPolicy } : {}),
    ...(meta.isolation ? { isolation: meta.isolation } : {}),
  };
  atomicWriteFile(join(outputDir, 'snapshot.json'), `${JSON.stringify(snapshot, null, 2)}\n`);
  return { wire: join(outputDir, 'wire.jsonl'), snapshot: join(outputDir, 'snapshot.json') };
}

// ------------------------------------------------------------------ args

const ENGINE_DEFAULTS = {
  dsh: { normalizer: 'dsh.normalizeFollowItem', protocolGen: 'dsh.follow.v1' },
  kimi: { normalizer: 'kimi.kap.wire', protocolGen: 'kimi.kap.wire.v2' },
  omp: { normalizer: 'omp.rpc.frame', protocolGen: 'omp.rpc.v2' },
};

export function engineDefaults(engine) {
  const defaults = ENGINE_DEFAULTS[engine];
  if (!defaults) {
    throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, `--engine 只能是 dsh / kimi / omp，收到：${engine}`);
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
      default:
        throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, `未知参数：${flag}`);
    }
  }
  if (args.selftest || args.checkBundle || args.help) return args;
  if (!args.engine) throw new EngineWireRecorderError(RecorderErrorCode.BAD_ARGS, '缺少 --engine dsh|kimi|omp');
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
  return args;
}

export function usage() {
  return [
    '用法：',
    `  node scripts/engine-wire-recorder.mjs --engine dsh|kimi|omp --scenario ${SCENARIO_NAMES.join('|')} \\`,
    '    [--output test/snapshots/<engine>/<scenario>] [--prompt <text>]',
    '    [--engine-version <v>] [--protocol-gen <id>] [--description <text>]',
    '    [--cwd <dir>] [--isolated-home] [--use-real-home] [--force]',
    '  node scripts/engine-wire-recorder.mjs --selftest',
    '  node scripts/engine-wire-recorder.mjs --check-bundle   # 只验证 bundle 构建/导入，不启动引擎',
    '',
    '注意：本命令会启动真实引擎、创建真实会话并调用模型，产生真实 token 用量与费用。',
    '默认 home=real（让 CLI 正常读自己的凭据）但绝不 adopt 用户正在跑的 KAP server；',
    'kimi 强制自有 spawn，录制结束自行 stop；cwd 默认临时目录，--cwd 才用真实工作区。',
    '--isolated-home 使用完全临时 home（可能没有凭据，需自行完成引擎登录/config）。',
    '--use-real-home 保留兼容（默认已是 real-home），与 --isolated-home 互斥。',
    `场景默认 prompt：${SCENARIO_NAMES.join(' / ')}；--prompt 可覆盖（dsh 的 approval 默认走沙箱提权）。`,
    '录制是显式手动通道；默认不写 expected.json、不后台运行。',
    '已有 snapshot.json / wire.jsonl / expected.json 一律拒绝覆盖，需显式 --force。',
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
    external: ['node:*', 'ws'],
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
    lastStop: undefined,
    errors: 0,
    permissions: 0,
    approvals: 0,
    questions: 0,
    toolCards: [],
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
          toolName: event.toolName,
          toolKind: event.toolKind,
          status: event.status,
          locations: event.locations,
          // 子代理卡在 KAP/OMP 都被适配器消费成工具卡：判据看卡面结构，不看内部帧名。
          hasSubagent:
            event.content?.subagent !== undefined || event.content?.taskPrompt !== undefined,
        });
        markActivity();
        break;
      }
      case 'text.delta':
      case 'thinking.delta':
        markActivity();
        break;
      case 'turn.ended':
        report.ended += 1;
        report.lastStop = event.stopReason;
        if (event.stopReason === 'end_turn') report.endTurn += 1;
        if (event.stopReason === 'cancelled') report.cancelled += 1;
        break;
      case 'error':
        report.errors += 1;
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
      report.lastStop = undefined;
      report.permissions = 0;
      report.approvals = 0;
      report.questions = 0;
      report.toolCards.length = 0;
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
 * 共用场景机（三引擎只在 host/adapter 构造处分叉）：
 *   · 所有场景自动答 permission.request，防 edit 审批 / question 提问挂死；
 *   · cancel 先等真实活动帧（text/thinking/tool/permission），再公开 cancel；接受
 *     prompt reject，终态由 cancelled turn.ended 断言；
 *   · 其他场景等 prompt 正常结算。
 */
export async function runScenario(adapter, args, observer, options = {}) {
  const settleMs = options.settleMs ?? TRAILING_SETTLE_MS;
  const activityTimeoutMs = options.activityTimeoutMs ?? SCENARIO_ACTIVITY_TIMEOUT_MS;
  observer.beginPrompt();
  const settled = adapter.prompt(args.prompt).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  );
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

/** 事件/文件证据断言；不满足直接抛错（调用方不会写 recorded）。 */
export function assertScenarioOutcome(scenario, report, workspace) {
  const failed = (message) => {
    throw new EngineWireRecorderError(RecorderErrorCode.RECORD_FAILED, message);
  };
  if (report.errors > 0) failed(`${scenario}: 回合中出现 ${report.errors} 条 error 事件`);
  if (report.answerErrors.length > 0) {
    const detail = report.answerErrors[0]?.message ?? String(report.answerErrors[0]);
    failed(`${scenario}: 自动作答失败：${detail}`);
  }
  if (scenario === 'cancel') {
    if (!report.activity) failed('cancel: 未观察到真实活动帧');
    if (report.cancelled < 1) {
      failed(`cancel: 未收到 cancelled 终态（ended=${report.ended}, last=${String(report.lastStop)}）`);
    }
    return;
  }
  if (report.endTurn < 1) {
    failed(`${scenario}: 回合未成功收尾（endTurn=${report.endTurn}, last=${String(report.lastStop)}）`);
  }
  if (scenario === 'question') {
    if (report.questions < 1) failed('question: 未观察到 isQuestion:true 的 permission.request');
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
    if (!report.toolCards.some((card) => card.hasSubagent === true)) {
      failed('subagent: 未观察到子代理卡（content.subagent / taskPrompt）');
    }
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
  } catch {
    /* 版本探测失败按 unknown 记，不阻断录制 */
  }
  return undefined;
}

async function runEngine(mod, engine, args, recorder, plan) {
  const cwd = plan.workspace;
  if (engine === 'dsh') {
    const observer = createScenarioObserver(args.scenario);
    const host = new mod.DshServerHost({});
    const adapter = new mod.DshAdapter(
      {
        cwd,
        sessionId: `wire-${Date.now().toString(36)}`,
        permissionMode: 'default',
        turnTimeoutMin: 10,
      },
      host,
      observer.emit,
    );
    bindScenarioAnswerer(observer, adapter);
    try {
      await adapter.start();
      await runScenario(adapter, args, observer);
    } finally {
      await adapter.dispose().catch(() => undefined);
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
    const adapter = new mod.KimiKapAdapter(
      { host, cwd, ...(modelId ? { modelId } : {}), permissionMode: 'default', turnTimeoutMin: 10 },
      observer.emit,
    );
    bindScenarioAnswerer(observer, adapter);
    try {
      await adapter.start();
      await runScenario(adapter, args, observer);
    } finally {
      await adapter.dispose().catch(() => undefined);
      host.stop();
    }
    return observer.report;
  }
  const observer = createScenarioObserver(args.scenario);
  const sessionDir = plan.sessionDir;
  mkdirSync(sessionDir, { recursive: true });
  const adapter = new mod.OmpAdapter(
    {
      cwd,
      sessionDir,
      turnTimeoutMin: 10,
      createTransport: (options) => createRecordingOmpTransport(mod.OmpTransport, options, recorder),
    },
    observer.emit,
  );
  bindScenarioAnswerer(observer, adapter);
  try {
    await adapter.start();
    await runScenario(adapter, args, observer);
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
    const recorder = new WireRecorder({ pathTokens: plan.pathTokens });
    console.log(
      `[engine-wire-recorder] 真实会话提醒：将启动真实引擎并产生模型用量/费用 ` +
        `(home=${plan.homeMode}, cwd=${plan.cwdMode}, configProfile=probe-default, scenario=${args.scenario})`,
    );
    const bundle = await buildRecorderBundle(tempRoot, plan.electronHome);
    const mod = await import(`${pathToFileURL(bundle).href}?v=${Date.now()}`);
    const engineVersion = args.engineVersion ?? (await probeEngineVersion(mod, args.engine));
    const defaults = engineDefaults(args.engine);
    restoreFetch = installFetchTap(recorder);
    restoreWs = installWsTap(mod.WebSocket, recorder);
    const report = await runEngine(mod, args.engine, args, recorder, plan);
    restoreFetch();
    restoreWs();
    restoreFetch = () => {};
    restoreWs = () => {};
    await recorder.drain();
    recorder.assertHealthy();
    assertRequiredChannels(recorder.lines, args.engine);
    assertScenarioOutcome(args.scenario, report, plan.workspace);
    writeRecording(
      args.output,
      recorder,
      {
        engine: args.engine,
        scenario: args.scenario,
        description:
          args.description ??
          `${args.engine} ${args.scenario}: 公开适配器直连录制（configProfile=probe-default，非 SessionManager 生产装配；脱敏，source=recorded）`,
        engineVersion: engineVersion ?? 'unknown',
        engineVersionSource:
          args.engineVersion !== undefined ? 'flag' : engineVersion !== undefined ? 'probe' : 'unknown',
        protocolGen: args.protocolGen ?? defaults.protocolGen,
        normalizer: defaults.normalizer,
        configProfile: 'probe-default',
        assembly: 'public-adapter-direct',
        serverPolicy: 'own-process',
        isolation: { home: plan.homeMode, cwd: plan.cwdMode },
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
      configProfile: 'probe-default',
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
        question.options.every((option) => option.startsWith('<text:length=')),
        '普通 select 选项必须占位',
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

    await check('scenario 参数：六个场景、默认 prompt、--prompt 覆盖、互斥 home 开关', () => {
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

    await check('参数校验：三引擎/非法值/默认输出', () => {
      const parsed = parseArgs(['--engine', 'kimi', '--scenario', 'basic-turn']);
      assert(parsed.engine === 'kimi' && parsed.scenario === 'basic-turn', '合法参数解析失败');
      assert(parsed.output.endsWith(join('test', 'snapshots', 'kimi', 'basic-turn')), '默认输出路径不符');
      let badEngine = false;
      try {
        parseArgs(['--engine', 'nope']);
      } catch (err) {
        badEngine = err?.code === RecorderErrorCode.BAD_ARGS;
      }
      assert(badEngine, '非法引擎必须报 BAD_ARGS');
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
      if (typeof code === 'number') process.exitCode = code;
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

/**
 * engine-wire-recorder 递归保结构脱敏与环境隔离计划。
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

import {
  EngineWireRecorderError,
  MAX_BODY_TEXT,
  REAL_HOME,
  RecorderErrorCode,
  WIRE_CHANNELS,
} from './constants.mjs';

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
    'arguments',
    'argumentsdelta',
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

export function defaultPathTokens() {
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
 * `extension_ui_request{method:"form"}` 的 HTML 表单骨架：**结构保真、正文脱敏**。
 *
 * 为什么不整段占位：`omp 19.1.0` 起 `ask` 工具改发整张 HTML `<form>`，回放要能重新
 * 解析出同样的字段（名字/类型/选项值/预选位/必填），否则夹具退化成"一张空表单"，
 * 提问场景的回放证据就没了（适配器只会回 cancelled）。
 *
 * 口径：
 *   · 标签只保留表单语义白名单（其余标签整对丢弃，正文仍会按文本占位）；
 *   · 属性只保留结构白名单，值必须过 token 正则，否则 `<text:length=N>`；
 *   · 文本节点一律 `<text:length=N>`（题干/选项文案/占位提示都属自然语言）；
 *   · `<script>`/`<style>`/`<template>`/`<svg>` 整棵子树跳过（`<svg>` 内是任意 XML）。
 */
const FORM_SKELETON_TAGS = new Set([
  'form',
  'fieldset',
  'legend',
  'label',
  'input',
  'select',
  'option',
  'textarea',
  'p',
  'ul',
  'ol',
  'li',
  'pre',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'br',
  'img',
  'svg',
]);

const FORM_SKELETON_ATTRS = new Set([
  'type',
  'name',
  'value',
  'checked',
  'selected',
  'required',
  'multiple',
  'disabled',
  'rows',
  'min',
  'max',
  'minlength',
  'maxlength',
  'for',
]);

const FORM_SKELETON_SKIP_SUBTREE = new Set(['script', 'style', 'template', 'svg']);

const FORM_SKELETON_ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function formSkeletonAttrs(source) {
  const kept = new Map();
  if (!source) return '';
  FORM_SKELETON_ATTR_RE.lastIndex = 0;
  let match;
  while ((match = FORM_SKELETON_ATTR_RE.exec(source)) !== null) {
    const name = String(match[1] ?? '').toLowerCase();
    if (!name || !FORM_SKELETON_ATTRS.has(name) || kept.has(name)) continue;
    const raw = match[2] ?? match[3] ?? match[4];
    if (raw === undefined) {
      kept.set(name, ` ${name}`);
      continue;
    }
    const value = STRUCTURAL_TOKEN_RE.test(raw) ? raw : `<text:length=${raw.length}>`;
    kept.set(name, ` ${name}="${value.replace(/"/g, '&quot;')}"`);
  }
  return [...kept.keys()]
    .sort()
    .map((name) => kept.get(name))
    .join('');
}

export function formHtmlSkeleton(html) {
  if (typeof html !== 'string' || html === '') return html;
  const pieces = [];
  const pushText = (text) => {
    const collapsed = text.replace(/\s+/g, ' ').trim();
    if (collapsed) pieces.push(`<text:length=${collapsed.length}>`);
  };
  let cursor = 0;
  let skipTag;
  while (cursor < html.length) {
    const lt = html.indexOf('<', cursor);
    if (lt < 0) {
      if (skipTag === undefined) pushText(html.slice(cursor));
      break;
    }
    if (lt > cursor && skipTag === undefined) pushText(html.slice(cursor, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      cursor = end < 0 ? html.length : end + 3;
      continue;
    }
    const gt = html.indexOf('>', lt + 1);
    if (gt < 0) {
      if (skipTag === undefined) pushText(html.slice(lt));
      break;
    }
    const inner = html.slice(lt + 1, gt).trim();
    cursor = gt + 1;
    if (inner.startsWith('!') || inner.startsWith('?')) continue;
    const closing = inner.startsWith('/');
    const body = (closing ? inner.slice(1) : inner).trim();
    const selfClosing = !closing && body.endsWith('/');
    const core = (selfClosing ? body.slice(0, -1) : body).trim();
    const spaceAt = core.search(/[\s/]/);
    const name = (spaceAt < 0 ? core : core.slice(0, spaceAt)).trim().toLowerCase();
    if (!/^[a-z][a-z0-9:-]*$/.test(name)) continue;
    if (skipTag !== undefined) {
      if (closing && name === skipTag) skipTag = undefined;
      continue;
    }
    if (!closing && FORM_SKELETON_SKIP_SUBTREE.has(name)) {
      const sameLine = html.indexOf(`</${name}`, cursor - 1);
      if (sameLine < 0) {
        skipTag = name;
        continue;
      }
      const closeGt = html.indexOf('>', sameLine);
      cursor = closeGt < 0 ? html.length : closeGt + 1;
      continue;
    }
    if (!FORM_SKELETON_TAGS.has(name)) continue;
    if (closing) {
      pieces.push(`</${name}>`);
      continue;
    }
    pieces.push(`<${name}${formSkeletonAttrs(spaceAt < 0 ? '' : core.slice(spaceAt))}>`);
  }
  return pieces.join('');
}

/**
 * 递归脱敏：返回新值，不修改入参。结构（键/数组长度/块类型）保留；
 * 敏感键传播到整个子树；body 只作用于该键的字符串值，不吞掉子键语义。
 *
 * `options.preserveKeys`：按引擎注入的结构键白名单（未登记的引擎为空集 →
 * 与改动前逐字节一致）。白名单只影响「键名是否为结构键」，值仍过 token 正则。
 */
const DSH_KNOWN_TOOL_NAMES = new Set([
  'bash',
  'pwsh',
  'shell',
  'read',
  'read_file',
  'read_image',
  'write',
  'edit',
  'str_replace_editor',
  'apply_patch',
  'grep',
  'glob',
  'find',
  'ls',
  'list',
  'search',
  'web_search',
  'web_fetch',
  'workflow',
  'subagent',
  'todo',
  'todowrite',
  'todo_write',
  'ask',
  'ask_user',
  'ask_question',
  'plan',
  'task',
  'job_output',
  'job_kill',
  'send_message',
  'list_agents',
  'wait',
  'sleep',
  'notebook',
  'notebook_edit',
]);

const DSH_MCP_TOOL_RE = /^mcp_{1,2}[a-z0-9_-]{1,64}$/i;

function isAllowedDshToolName(name) {
  return typeof name === 'string' && (DSH_KNOWN_TOOL_NAMES.has(name.toLowerCase()) || DSH_MCP_TOOL_RE.test(name));
}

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
        dshToolName: flags.dshToolName === true,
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
    //   · kimi Conversation v1：`type:'tool_call'` 条目与 `type:'item.updated'` 的 `set` 携带 name；
    //   · opencode v2：name 在 `session.tool.*` 载荷的 `data.name`；
    //   · dsh：`type:'tool-call'` 块与 `type:'tool/call'` `data.name` 必须额外过受控工具名白名单或 MCP 前缀。
    const toolUseBlock =
      typeof value.type === 'string' &&
      (value.type === 'tool_use' || value.type === 'tool_call');
    const dshToolBlock = typeof value.type === 'string' && value.type === 'tool-call';
    const toolFrame = typeof value.type === 'string' && /^session\.tool\./.test(value.type);
    const dshToolCallFrame = typeof value.type === 'string' && value.type === 'tool/call';
    const itemUpdatedFrame = typeof value.type === 'string' && value.type === 'item.updated';
    // omp 19.1.0+ 的 `method:"form"` 提问帧：`html` 必须结构保真（否则回放退化成空表单），
    // 正文/自然语言属性由 `formHtmlSkeleton` 占位。
    const formRequestFrame = value.type === 'extension_ui_request' && value.method === 'form';
    for (const [key, item] of Object.entries(value)) {
      const outKey = pseudoAnswerKeys ? answerKeyPseudonym(key) : key;
      if (formRequestFrame && normalizeKey(key) === 'html' && typeof item === 'string') {
        out[outKey] = formHtmlSkeleton(item);
        continue;
      }
      if (normalizeKey(key) === 'name' && typeof item === 'string') {
        if (dshToolBlock || flags.dshToolName === true) {
          if (isAllowedDshToolName(item)) {
            out[outKey] = item;
            continue;
          }
        } else if ((toolUseBlock || flags.toolName === true) && STRUCTURAL_TOKEN_RE.test(item)) {
          out[outKey] = item;
          continue;
        }
      }
      out[outKey] = sanitizeForWire(item, { ...opts, key }, depth + 1, {
        sensitive: flags.sensitive || isSensitiveKey(key),
        body: false,
        // 只放行 `session.tool.*` / `tool/call` 直接子级 `data.name` 与 `item.updated` 直接子级 `set.name`；不再无限下传。
        toolName:
          (toolFrame && normalizeKey(key) === 'data') ||
          (itemUpdatedFrame && normalizeKey(key) === 'set'),
        dshToolName: dshToolCallFrame && normalizeKey(key) === 'data',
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
const OMP_OTHER_SENTINEL_RE = /^Other \(type your own\)(?: \(\d+\))?$/;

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
    this.outboundEvidence = {
      sentFreeTextMarker: false,
      ompFallbackSelectUsed: false,
      ompSelectOtherSent: false,
      ompFollowupValueSent: false,
    };
    this._ompSelectOtherIds = new Set();
    this._ompFollowupIds = new Set();
  }

  observeFrameEvidence(direction, payload) {
    try {
      if (direction === 'out') {
        const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload ?? null);
        if (typeof serialized === 'string' && serialized.includes('WIRE_FREE_TEXT_ANSWER')) {
          this.outboundEvidence.sentFreeTextMarker = true;
        }
      }
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        if (direction === 'in' && payload.type === 'extension_ui_request' && typeof payload.id === 'string') {
          if (
            payload.method === 'select' &&
            Array.isArray(payload.options) &&
            payload.options.some((opt) => typeof opt === 'string' && OMP_OTHER_SENTINEL_RE.test(opt))
          ) {
            this.outboundEvidence.ompFallbackSelectUsed = true;
            this._ompSelectOtherIds.add(payload.id);
          } else if (payload.method === 'input' || payload.method === 'editor') {
            this._ompFollowupIds.add(payload.id);
          }
        } else if (
          direction === 'out' &&
          payload.type === 'extension_ui_response' &&
          typeof payload.id === 'string'
        ) {
          if (
            this._ompSelectOtherIds.has(payload.id) &&
            typeof payload.value === 'string' &&
            OMP_OTHER_SENTINEL_RE.test(payload.value)
          ) {
            this.outboundEvidence.ompSelectOtherSent = true;
          }
          if (
            this._ompFollowupIds.has(payload.id) &&
            typeof payload.value === 'string' &&
            payload.value.includes('WIRE_FREE_TEXT_ANSWER')
          ) {
            this.outboundEvidence.ompFollowupValueSent = true;
          }
        }
      }
    } catch {
      /* 纯内存观测失败不影响脱敏落盘 */
    }
  }

  record(channel, direction, payload, options = {}) {
    // 静默看门狗用：最近一次记录帧的时刻（任何通道都算活动）。
    this.lastFrameAt = Date.now();
    try {
      if (!WIRE_CHANNELS.includes(channel)) {
        throw new Error(`未知 wire 通道：${channel}（允许 ${WIRE_CHANNELS.join('/')}）`);
      }
      this.observeFrameEvidence(direction, payload);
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
      } else if (
        payload !== null &&
        typeof payload === 'object' &&
        !Array.isArray(payload) &&
        sanitized !== null &&
        typeof sanitized === 'object' &&
        !Array.isArray(sanitized)
      ) {
        if (
          payload.type === 'extension_ui_request' &&
          payload.method === 'select' &&
          Array.isArray(payload.options) &&
          Array.isArray(sanitized.options) &&
          !(payload.options.includes('Approve') && payload.options.includes('Deny'))
        ) {
          sanitized.options = sanitized.options.map((item, idx) => {
            const raw = payload.options[idx];
            return typeof raw === 'string' && OMP_OTHER_SENTINEL_RE.test(raw) ? raw : item;
          });
        } else if (
          payload.type === 'extension_ui_response' &&
          typeof payload.value === 'string' &&
          OMP_OTHER_SENTINEL_RE.test(payload.value)
        ) {
          sanitized.value = payload.value;
        }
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
      this.observeFrameEvidence('out', init?.body);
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
      this.observeFrameEvidence(direction, data);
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

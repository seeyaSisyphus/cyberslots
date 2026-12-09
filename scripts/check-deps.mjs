#!/usr/bin/env node
/**
 * check-deps — 产品源码依赖方向门禁（棘轮）。
 *
 * 为什么要有它：「改 A 坏 B」的结构根因之一是模块边界只靠自觉。现有门禁里
 * arch-budget 只数单文件体量，check-reuse R7 只守 shared-ui 一个方向，没有任何一道门
 * 回答「谁不许 import 谁」。本门禁把层级与功能边界写成数据，存量违规进基线、
 * 只许减不许增；新增一条越界 import 即红。
 *
 * 规则（id → 含义）：
 *   D1 shared-pure       src/shared 只许依赖 src/shared 与外部包（禁 electron、禁 main/renderer/mobile/preload/shared-ui）
 *   D2 client-no-main    renderer / mobile / shared-ui 禁止 import src/main（含 type）；renderer ⇄ mobile 互不 import
 *   D3 core-no-feature   src/main/engine（会话内核）禁止 import 功能模块 race / cron / remote / ipc / index
 *   D4 feature-type-only race / cron 对 src/main/engine 只许 `import type`（值依赖须经注入的端口）
 *   D5 adapters-isolated 引擎适配器目录互不 import（以 *Shared 结尾的目录是共享件，不受限）
 *   D6 feature-leaf      race / cron 只许被 index.ts、ipc.ts、remote/**、src/main/app（仅 type）
 *                        与自身 import（其余功能不得反向依赖；应用层经注入认识特征，type 编译期擦除）
 *   D7 no-new-cycle      值依赖（静态 import / export from）形成的文件级环：存量进基线，新环即红
 *   D8 browser-webbrowser-boundary  src/main/browser（Agent 工具链）与 src/main/webbrowser（用户面板）
 *                        之间禁止运行时依赖：value 与 dynamic 都拦，type 放行（编译期擦除、不成环）
 *   D9 app-no-transport  src/main/app（传输无关应用服务层）禁止 import src/main/remote/**、src/main/ipc.ts、
 *                        src/main/composition/**、src/main/index.ts、src/preload/**、src/renderer/**、
 *                        mobile/src/** 与包 electron；value / type / dynamic 全拦
 *                        （应用层被桌面 IPC 与手机 RPC 共用，反向认识传输层/客户端即失去跨端复用）
 *   D10 session-manager-no-engine-import
 *                        SessionManager.ts 与 src/main/engine/session/** 禁止 import 具体引擎适配模块（含 *Shared / providers/<engine>）
 *   D11 core-no-remote   core / app / cron / race / xagent 禁止 import src/main/remote/**（value / type / dynamic 全拦）
 *   D12 transport-no-bypass
 *                        传输层（ipc.ts / ipc/** / remote/**）与客户端不得绕过 ApplicationServices 直连已收口模块
 *                        （fs/browse / skillProposalStatus / shared/worktreeMergePrompt / shared/sidechat / shared/projects）；
 *                        remote/rpc*(Handlers|Routes).ts 对 cron / race / worktree / extension / notify
 *                        及 ipc/*.ipc.ts 对 cron / race / worktree 只许 import type（value / dynamic 拦）
 *   D13 ipc-composer-no-direct-engine-import
 *                        src/main/ipc.ts、src/main/ipc/** 与 src/renderer/src/components/Composer.tsx
 *                        禁止直接 import 具体引擎实现或引擎 UI 子模块（需通过端口/引擎注册中心解耦）
 *   D14 dialect-pure     引擎方言/纯解码器（dialect/**、dialect.ts、dialectInbound.ts、*WireDecoder.ts）
 *                        禁止依赖 Node 内置 I/O/进程/网络/加密包与 Adapter/ServerHost/WsClient/SessionManager/
 *                        AccountPool/Warmup/session/** / providers/**（value / type / dynamic 全拦）
 *   D15 non-chat-no-heavy-data
 *                        导航、总控台、设置与新建非正文组件禁止 import chatStoreRuntime 淘汰内部 API
 *                        与 messageStore/messageFold/messageOps/messageWindow 等重消息数据模块（全依赖类型）
 *
 * 口径：
 *   - 边分三类：value（静态 import / export … from / require）、type（`import type` / 全部说明符
 *     均为 type / `typeof import()` 类型节点）、dynamic（`import()` 表达式）。D4 只放行 type；D7 只看 value
 *     （type 编译期擦除、dynamic 是显式的惰性解环手段）；D8 同样只放行 type —— `await import()` 仍是
 *     用户面板进程在运行时加载 Agent 工具层代码，确需惰性解耦应下沉 src/main/util。D9 不设任何豁免：
 *     应用层的契约须自持，借传输层的类型同样会把 wire 形状拖进来（remote→app 是合法方向，不受拦）。
 *   - 扫描面：src/**、mobile/src/** 下的 ts/tsx/mts/cts；排除 .test./.spec.、.d.ts、__fixtures__/、node_modules。
 *     测试文件不在扫描面（D8/D9 的测试侧跨层边不计违规；OK 行打印跳过数）。
 *   - 别名：`@/`→src/renderer/src、`@shared/`→src/shared、`@shared-ui/`→src/shared-ui、`@test/`→test。
 *   - 显式盲区：不解析运行时拼接的路径；不做符号级（只文件级）依赖；.js/.jsx 不在宇宙内。
 *
 * 棘轮：scripts/deps-baseline.json 记录存量违规键与存量环；history 追加每次变更的日期与理由。
 *
 * 命令：
 *   node scripts/check-deps.mjs                      门禁（0 通过 / 1 失败）
 *   node scripts/check-deps.mjs --report             只读清单（按规则分组）
 *   node scripts/check-deps.mjs --update-baseline --reason <理由>
 *       仅剪除已修复项；出现新增违规时整次拒绝，除非再加 --accept-regression
 *   node scripts/check-deps.mjs --selftest           封闭夹具自检（每条规则正/反例）
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const BASELINE_PATH = path.join(ROOT, 'scripts', 'deps-baseline.json');

const SCAN_DIRS = ['src', 'mobile/src'];
const EXT_RE = /\.(ts|tsx|mts|cts)$/;
const ALIASES = [
  ['@shared-ui/', 'src/shared-ui/'],
  ['@shared/', 'src/shared/'],
  ['@test/', 'test/'],
  ['@/', 'src/renderer/src/'],
];
const ENGINE_ADAPTERS = ['claude', 'codex', 'omp', 'opencode', 'kimi', 'dsh', 'antigravity', 'pi'];

export const RULES = {
  D1: 'shared-pure',
  D2: 'client-no-main',
  D3: 'core-no-feature',
  D4: 'feature-type-only',
  D5: 'adapters-isolated',
  D6: 'feature-leaf',
  D7: 'no-new-cycle',
  D8: 'browser-webbrowser-boundary',
  D9: 'app-no-transport',
  D10: 'session-manager-no-engine-import',
  D11: 'core-no-remote',
  D12: 'transport-no-bypass',
  D13: 'ipc-composer-no-direct-engine-import',
  D14: 'dialect-pure',
  D15: 'non-chat-no-heavy-data',
};

// ------------------------------------------------------------------ 扫描与解析

function isProductFile(rel) {
  if (!EXT_RE.test(rel)) return false;
  if (/\.d\.(ts|mts|cts)$/.test(rel)) return false;
  if (/\.(test|spec)\./.test(rel)) return false;
  if (/(^|\/)(__fixtures__|fixtures|node_modules)\//.test(rel)) return false;
  return true;
}

/** 扫描面之外的测试文件（用于 OK 行自陈「跳过了多少」，契约 205）。 */
function isTestFile(rel) {
  return EXT_RE.test(rel) && /\.(test|spec)\./.test(rel);
}

function walk(root, rel, out, skippedTests) {
  const abs = path.join(root, rel);
  let entries;
  try {
    entries = readdirSync(abs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name === 'out' || e.name === '.git') continue;
      walk(root, r, out, skippedTests);
    } else if (isProductFile(r)) out.push(r);
    else if (isTestFile(r)) skippedTests.push(r);
  }
}

/** 解析单个说明符到仓库相对路径；外部包返回 `pkg:<name>`；解析不到返回 null。 */
function resolveSpec(spec, fromRel, fileSet) {
  let base = null;
  if (spec.startsWith('.')) base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  else {
    for (const [prefix, target] of ALIASES) {
      if (spec.startsWith(prefix)) {
        base = target + spec.slice(prefix.length);
        break;
      }
    }
  }
  if (base == null) return `pkg:${spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]}`;
  base = base.replace(/\.(js|mjs|cjs)$/, '');
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.cts`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (fileSet.has(cand)) return cand;
  }
  return null;
}

function extractSpecs(text, fileName) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const specs = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const c = node.importClause;
      let kind = 'value';
      if (c) {
        if (c.isTypeOnly) kind = 'type';
        else if (!c.name && c.namedBindings && ts.isNamedImports(c.namedBindings) && c.namedBindings.elements.length > 0 && c.namedBindings.elements.every((e) => e.isTypeOnly)) kind = 'type';
      }
      specs.push({ spec: node.moduleSpecifier.text, kind });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      let kind = 'value';
      if (node.isTypeOnly) kind = 'type';
      else if (node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.length > 0 && node.exportClause.elements.every((e) => e.isTypeOnly)) kind = 'type';
      specs.push({ spec: node.moduleSpecifier.text, kind });
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
      specs.push({ spec: node.moduleReference.expression.text, kind: 'value' });
    } else if (ts.isCallExpression(node)) {
      const [arg] = node.arguments;
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && arg && ts.isStringLiteralLike(arg)) specs.push({ spec: arg.text, kind: 'dynamic' });
      else if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && arg && ts.isStringLiteralLike(arg)) specs.push({ spec: arg.text, kind: 'value' });
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      specs.push({ spec: node.argument.literal.text, kind: 'type' });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

/** 构建依赖图：edges = [{from, to, kind}]，to 可能是 `pkg:xxx`；skippedTests 只用于自陈覆盖面。 */
export function buildGraph(root = ROOT) {
  const files = [];
  const skippedTests = [];
  for (const d of SCAN_DIRS) walk(root, d, files, skippedTests);
  const fileSet = new Set(files);
  const edges = [];
  for (const f of files) {
    const text = readFileSync(path.join(root, f), 'utf8');
    for (const { spec, kind } of extractSpecs(text, f)) {
      const to = resolveSpec(spec, f, fileSet);
      if (to) edges.push({ from: f, to, kind });
    }
  }
  return { files, edges, skippedTests };
}

// ------------------------------------------------------------------ 规则

const under = (p, prefix) => p === prefix || p.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`);
const isClient = (p) => under(p, 'src/renderer') || under(p, 'mobile/src') || under(p, 'src/shared-ui');
const isBrowser = (p) => under(p, 'src/main/browser');
const isWebBrowser = (p) => under(p, 'src/main/webbrowser');
const FEATURES = ['src/main/race', 'src/main/cron', 'src/main/sessionLink'];
const FEATURE_ALLOWED_IMPORTERS = ['src/main/index.ts', 'src/main/ipc.ts', 'src/main/ipc', 'src/main/remote'];
const CORE_FORBIDDEN = ['src/main/race', 'src/main/cron', 'src/main/sessionLink', 'src/main/remote', 'src/main/ipc.ts', 'src/main/ipc', 'src/main/index.ts'];
/** D9：应用服务层的反向禁入面（传输层 + 客户端 + 宿主装配/进程入口）。 */
const APP_FORBIDDEN = [
  'src/main/remote',
  'src/main/ipc.ts',
  'src/main/ipc',
  'src/main/composition',
  'src/main/index.ts',
  'src/preload',
  'src/renderer',
  'mobile/src',
];
/** D11：核心与业务模块禁止反向依赖 remote 传输投影层（value / type / dynamic 全拦）。 */
const CORE_NO_REMOTE_DIRS = [
  'src/main/engine',
  'src/main/app',
  'src/main/cron',
  'src/main/race',
  'src/main/xagent',
  'src/main/sessionLink',
];
/** D12：已收口至 ApplicationServices 的纯逻辑/真源模块，传输层与客户端不得绕过直连。 */
const TRANSPORT_FORBIDDEN_DIRECT = [
  'src/main/fs/browse.ts',
  'src/main/extension/skillProposalStatus.ts',
  'src/main/slash/slashService.ts',
  'src/shared/worktreeMergePrompt.ts',
  'src/shared/sidechat.ts',
  'src/shared/projects.ts',
];
/** D12：客户端 UI 禁止直接引用已由主进程 ApplicationServices 接管的提示词/护栏模块。 */
const CLIENT_FORBIDDEN_BYPASS = ['src/shared/worktreeMergePrompt.ts', 'src/shared/sidechat.ts'];
/** D12：远端分组处理器/路由模块禁止运行时直连已由 ApplicationServices 封装的领域目录（type 放行）。 */
const RPC_HANDLER_MOD_RE = /^src\/main\/remote\/rpc.*(?:Handlers|Routes)\.ts$/;
const RPC_HANDLER_DOMAIN_DIRS = [
  'src/main/cron',
  'src/main/race',
  'src/main/worktree',
  'src/main/extension',
  'src/main/notify',
  'src/main/sessionLink',
];
/** D12：IPC 域注册模块禁止运行时直连已由 ApplicationServices 封装的领域目录（type 放行）。 */
const IPC_DOMAIN_MOD_RE = /^src\/main\/ipc\/[^/]+\.ipc\.ts$/;
const IPC_CONVERGED_DOMAIN_DIRS = ['src/main/cron', 'src/main/race', 'src/main/worktree', 'src/main/sessionLink'];
const D15_FROM_RE = /^src\/renderer\/src\/components\/|^mobile\/src\/(?:components|pages)\//u;
const D15_CONVERSATION_RE = /(?:^|\/)(?:ChatView|MessageList|MessageItem|MessageBubble|Race[^/]*|SideChat[^/]*|StreamPane|SessionPage|TurnParts|TurnRail|PermissionSheet|QuestionPin|PlanDocPanel|PlanWidget|BackgroundRail|WorkflowRail|SessionUsageChip|Composer)\.tsx$|\/(?:race|stream)\/|^mobile\/src\/pages\/session\//u;
const D15_TARGET_RE = /(?:chatStoreRuntime|messageStore|messageFold|messageFoldHelpers|messageOps|messageWindow)\.ts$/u;

function adapterOf(p) {
  const m = /^src\/main\/engine\/([^/]+)\//.exec(p);
  return m && !/Shared$/.test(m[1]) && ENGINE_ADAPTERS.includes(m[1]) ? m[1] : null;
}

function isConcreteEngineModule(p) {
  const eng = /^src\/main\/engine\/([^/]+)\//.exec(p);
  if (eng) {
    const sub = eng[1];
    const base = sub.endsWith('Shared') ? sub.slice(0, -'Shared'.length) : sub;
    if (ENGINE_ADAPTERS.includes(base)) return true;
  }
  const prov = /^src\/main\/providers\/([^/]+)\//.exec(p);
  if (prov && ENGINE_ADAPTERS.includes(prov[1])) return true;
  return false;
}

/** D14：引擎方言/纯解码器模块路径模式与禁入边界。 */
const DIALECT_MOD_RE = /^src\/main\/engine\/[^/]+\/(?:dialect(?:\/|Inbound\.ts$|\.ts$)|[a-z]+WireDecoder\.ts$)/;
const DIALECT_FORBIDDEN_PKGS = new Set([
  'pkg:electron',
  'pkg:fs',
  'pkg:child_process',
  'pkg:net',
  'pkg:http',
  'pkg:https',
  'pkg:ws',
  'pkg:os',
  'pkg:crypto',
  'pkg:worker_threads',
]);
const DIALECT_FORBIDDEN_TARGET_RE = /(?:Adapter|ServerHost|WsClient|SessionManager|AccountPool|Warmup)\.ts$/;

/** 返回违规键数组（稳定、可入基线）：`<rule>|<from>-><to>`。 */
export function violationsOf(edges) {
  const out = new Set();
  const add = (rule, e) => out.add(`${rule}|${e.from}->${e.to}`);
  for (const e of edges) {
    const { from, to, kind } = e;
    // D9：应用服务层（src/main/app）被桌面 IPC 与手机 RPC 共用，反向认识传输层（remote / ipc.ts /
    // composition / index.ts / electron）即失去跨端复用。type 与 dynamic 一并拦（借 wire 类型同样耦合）；
    // remote→app 是设计方向，不拦。
    if (under(from, 'src/main/app')) {
      const forbidden = to === 'pkg:electron' || (!to.startsWith('pkg:') && APP_FORBIDDEN.some((p) => under(to, p)));
      if (forbidden) add('D9', e);
    }
    if (DIALECT_MOD_RE.test(from) && to.startsWith('pkg:')) {
      if (to.startsWith('pkg:node:') || DIALECT_FORBIDDEN_PKGS.has(to)) add('D14', e);
    }
    if (to.startsWith('pkg:')) {
      if (to === 'pkg:electron' && under(from, 'src/shared')) add('D1', e);
      continue;
    }
    if (under(from, 'src/shared') && (under(to, 'src/main') || isClient(to) || under(to, 'src/preload'))) add('D1', e);
    if (isClient(from) && under(to, 'src/main')) add('D2', e);
    if (under(from, 'src/renderer') && under(to, 'mobile/src')) add('D2', e);
    if (under(from, 'mobile/src') && under(to, 'src/renderer')) add('D2', e);
    if (under(from, 'src/main/engine') && CORE_FORBIDDEN.some((p) => under(to, p))) add('D3', e);
    if (FEATURES.some((p) => under(from, p)) && under(to, 'src/main/engine') && kind !== 'type') add('D4', e);
    const fa = adapterOf(from);
    const ta = adapterOf(to);
    if (fa && ta && fa !== ta) add('D5', e);
    for (const feat of FEATURES) {
      if (!under(to, feat) || under(from, feat)) continue;
      if (FEATURE_ALLOWED_IMPORTERS.some((p) => under(from, p))) continue;
      // 应用层只认 type 边：依赖经注入到达（CronService / RaceManager 只是类型契约），
      // 编译期擦除，不构成运行时反向依赖（与 D4/D8 的 type 放行同口径）。
      if (under(from, 'src/main/app') && kind === 'type') continue;
      add('D6', e);
    }
    // D8：用户面板（webbrowser）不得在运行时加载 Agent 工具链（browser），反向亦然。
    // type 边是宿主契约（编译期擦除、不成环）故放行；value + dynamic 都拦。
    if ((isBrowser(from) && isWebBrowser(to)) || (isWebBrowser(from) && isBrowser(to))) {
      if (kind !== 'type') add('D8', e);
    }
    // D10：SessionManager.ts 与 src/main/engine/session/** 禁止新增对具体引擎模块（含 *Shared / providers/<engine>）的 import（value / type / dynamic 全拦）。
    if (
      (from === 'src/main/engine/SessionManager.ts' || under(from, 'src/main/engine/session')) &&
      isConcreteEngineModule(to)
    ) {
      add('D10', e);
    }
    // D14：引擎方言/纯解码器禁止反向依赖宿主、适配器、传输或账号池模块（value / type / dynamic 全拦）。
    if (
      DIALECT_MOD_RE.test(from) &&
      (DIALECT_FORBIDDEN_TARGET_RE.test(to) || under(to, 'src/main/engine/session') || under(to, 'src/main/providers'))
    ) {
      add('D14', e);
    }
    // D11：core/app/feature 层禁止 import src/main/remote/**（value / type / dynamic 全拦）。
    if (CORE_NO_REMOTE_DIRS.some((p) => under(from, p)) && under(to, 'src/main/remote')) {
      add('D11', e);
    }
    // D12：传输层（ipc.ts / ipc/** / remote/**）与客户端不得绕过 ApplicationServices 直连已收口模块；
    // remote/rpc*(Handlers|Routes).ts 与 ipc/*.ipc.ts 对已封装领域目录仅允许 type 边。
    if (from === 'src/main/ipc.ts' || under(from, 'src/main/ipc') || under(from, 'src/main/remote')) {
      if (TRANSPORT_FORBIDDEN_DIRECT.some((p) => under(to, p))) add('D12', e);
    }
    if (RPC_HANDLER_MOD_RE.test(from) && kind !== 'type') {
      if (RPC_HANDLER_DOMAIN_DIRS.some((p) => under(to, p))) add('D12', e);
    }
    if (IPC_DOMAIN_MOD_RE.test(from) && kind !== 'type') {
      if (IPC_CONVERGED_DOMAIN_DIRS.some((p) => under(to, p))) add('D12', e);
    }
    if (isClient(from) && CLIENT_FORBIDDEN_BYPASS.some((p) => under(to, p))) {
      add('D12', e);
    }
    // D13：IPC 层与 Composer 禁止新增直接依赖具体引擎目录（仅允许经引擎插件/共享清单端口接入）。
    if ((under(from, 'src/main/ipc') || from === 'src/main/ipc.ts') && isConcreteEngineModule(to)) {
      add('D13', e);
    }
    if (
      from === 'src/renderer/src/components/Composer.tsx' &&
      (isConcreteEngineModule(to) ||
        /^src\/renderer\/src\/components\/composer\/(?:Antigravity|Codex|Claude|Kimi|Opencode|Omp|Dsh|Pi)/.test(to))
    ) {
      add('D13', e);
    }
    if (D15_FROM_RE.test(from) && !D15_CONVERSATION_RE.test(from) && D15_TARGET_RE.test(to)) add('D15', e);
  }
  return [...out].sort();
}

/** Tarjan SCC（迭代版，避免深图爆栈）；只看 value 边；返回规模>1 的分量（成员排序）。 */
export function cyclesOf(files, edges) {
  const adj = new Map(files.map((f) => [f, []]));
  for (const e of edges) if (e.kind === 'value' && adj.has(e.from) && adj.has(e.to) && e.from !== e.to) adj.get(e.from).push(e.to);
  let index = 0;
  const idx = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];
  for (const start of files) {
    if (idx.has(start)) continue;
    const work = [[start, 0]];
    idx.set(start, index);
    low.set(start, index);
    index++;
    stack.push(start);
    onStack.add(start);
    while (work.length) {
      const top = work[work.length - 1];
      const [v, i] = top;
      const ns = adj.get(v);
      if (i < ns.length) {
        top[1]++;
        const w = ns[i];
        if (!idx.has(w)) {
          idx.set(w, index);
          low.set(w, index);
          index++;
          stack.push(w);
          onStack.add(w);
          work.push([w, 0]);
        } else if (onStack.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
      } else {
        work.pop();
        if (work.length) {
          const p = work[work.length - 1][0];
          low.set(p, Math.min(low.get(p), low.get(v)));
        }
        if (low.get(v) === idx.get(v)) {
          const comp = [];
          let w;
          do {
            w = stack.pop();
            onStack.delete(w);
            comp.push(w);
          } while (w !== v);
          if (comp.length > 1) sccs.push(comp.sort());
        }
      }
    }
  }
  return sccs.sort((a, b) => a[0].localeCompare(b[0]));
}

// ------------------------------------------------------------------ 基线与判定

function loadBaseline(file = BASELINE_PATH) {
  if (!existsSync(file)) return { violations: [], cycles: [], history: [] };
  return JSON.parse(readFileSync(file, 'utf8'));
}

function isValidIsoDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** 校验基线账本完整性（fail-closed：防手改 violations/cycles 却不写 history 账本）。 */
export function validateBaselineLedger(baseline) {
  const problems = [];
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
    return ['基线文件顶层必须是 JSON 对象'];
  }
  if (!Array.isArray(baseline.violations)) problems.push('baseline.violations 必须是数组');
  if (!Array.isArray(baseline.cycles)) problems.push('baseline.cycles 必须是数组');
  if (!Array.isArray(baseline.history) || baseline.history.length === 0) {
    problems.push('baseline.history 必须是非空数组（每条基线变更都必须留痕）');
  }
  if (problems.length > 0) return problems;

  let net = 0;
  for (let i = 0; i < baseline.history.length; i++) {
    const h = baseline.history[i];
    if (!h || typeof h !== 'object' || Array.isArray(h)) {
      problems.push(`history[${i}] 必须是对象`);
      continue;
    }
    if (!isValidIsoDate(h.date)) {
      problems.push(`history[${i}].date 无效（要求 YYYY-MM-DD）：${String(h.date)}`);
    }
    if (typeof h.reason !== 'string' || h.reason.trim().length === 0 || h.reason.length > 500) {
      problems.push(`history[${i}].reason 必须是非空字符串且 <= 500 字符`);
    }
    if (!Number.isInteger(h.added) || h.added < 0 || !Number.isInteger(h.removed) || h.removed < 0) {
      problems.push(`history[${i}] 的 added/removed 必须是非负整数`);
      continue;
    }
    net += h.added - h.removed;
  }
  const actualTotal = baseline.violations.length + baseline.cycles.length;
  if (problems.length === 0 && net !== actualTotal) {
    problems.push(
      `history 净值 (${net}) 与当前存量总计 (violations=${baseline.violations.length} + cycles=${baseline.cycles.length} = ${actualTotal}) 不一致`,
    );
  }
  return problems;
}

/** 纯函数：当前状态 vs 基线 → 新增/已修复。环按「是否被某个基线环完整包含」判新旧。 */
export function diffAgainstBaseline(current, baseline) {
  const baseV = new Set(baseline.violations ?? []);
  const newViolations = current.violations.filter((v) => !baseV.has(v));
  const fixedViolations = [...baseV].filter((v) => !current.violations.includes(v));
  const baseCycles = (baseline.cycles ?? []).map((c) => new Set(c));
  const newCycles = current.cycles.filter((c) => !baseCycles.some((b) => c.every((m) => b.has(m))));
  const stillCovered = (b) => current.cycles.some((c) => c.some((m) => b.has(m)));
  const fixedCycles = (baseline.cycles ?? []).filter((b) => !stillCovered(new Set(b)));
  const shrunkCycles = (baseline.cycles ?? []).filter((b) => current.cycles.some((c) => c.length < b.length && c.every((m) => b.includes(m))));
  return { newViolations, fixedViolations, newCycles, fixedCycles, shrunkCycles };
}

function snapshot(root) {
  const { files, edges, skippedTests } = buildGraph(root);
  return {
    violations: violationsOf(edges),
    cycles: cyclesOf(files, edges),
    fileCount: files.length,
    edgeCount: edges.length,
    skippedTestCount: skippedTests.length,
  };
}

function ruleOf(key) {
  return key.slice(0, key.indexOf('|'));
}

function printReport(cur) {
  const byRule = {};
  for (const v of cur.violations) (byRule[ruleOf(v)] ??= []).push(v);
  console.log(`[check-deps] 扫描 ${cur.fileCount} 个文件 / ${cur.edgeCount} 条边（跳过测试文件 ${cur.skippedTestCount} 个）`);
  for (const [id, name] of Object.entries(RULES)) {
    if (id === 'D7') {
      console.log(`  ${id} ${name}: ${cur.cycles.length} 个环（成员数 ${cur.cycles.map((c) => c.length).join(',') || '-'}）`);
      continue;
    }
    console.log(`  ${id} ${name}: ${(byRule[id] ?? []).length} 条`);
    for (const v of byRule[id] ?? []) console.log(`      ${v.slice(v.indexOf('|') + 1)}`);
  }
}

function main(argv) {
  const args = new Set(argv);
  const reasonIdx = argv.indexOf('--reason');
  const reason = reasonIdx >= 0 ? argv[reasonIdx + 1] : null;
  if (args.has('--selftest')) return selftest();
  const cur = snapshot(ROOT);
  if (args.has('--report')) {
    printReport(cur);
    return 0;
  }
  let baseline = { violations: [], cycles: [], history: [] };
  if (existsSync(BASELINE_PATH)) {
    try {
      baseline = loadBaseline();
    } catch (err) {
      console.error(`[check-deps] 基线文件解析失败（fail-closed）：${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    const ledgerProblems = validateBaselineLedger(baseline);
    if (ledgerProblems.length > 0) {
      for (const p of ledgerProblems) console.error(`[check-deps] 基线账本校验失败（fail-closed）：${p}`);
      return 1;
    }
  }
  const d = diffAgainstBaseline(cur, baseline);
  if (args.has('--update-baseline')) {
    const regress = d.newViolations.length + d.newCycles.length;
    if (regress > 0 && !args.has('--accept-regression')) {
      console.error(`[check-deps] 拒绝更新：存在 ${regress} 项新增违规/新环，需先修复，或显式 --accept-regression --reason <理由>`);
      return 1;
    }
    if (!reason || !reason.trim() || reason.length > 500) {
      console.error('[check-deps] --update-baseline 必须带有效 --reason <理由>（非空且 <= 500 字符）');
      return 2;
    }
    const next = {
      violations: cur.violations,
      cycles: cur.cycles,
      history: [
        ...(baseline.history ?? []),
        { date: new Date().toISOString().slice(0, 10), reason, added: d.newViolations.length + d.newCycles.length, removed: d.fixedViolations.length + d.fixedCycles.length },
      ],
    };
    writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`[check-deps] 基线已更新：违规 ${cur.violations.length}，环 ${cur.cycles.length}`);
    return 0;
  }
  let bad = false;
  for (const v of d.newViolations) {
    bad = true;
    console.error(`[check-deps] 新增越界 ${ruleOf(v)} ${RULES[ruleOf(v)]}: ${v.slice(v.indexOf('|') + 1)}`);
  }
  for (const c of d.newCycles) {
    bad = true;
    console.error(`[check-deps] 新增依赖环 D7（${c.length} 个文件）：${c.slice(0, 6).join(' ⇄ ')}${c.length > 6 ? ' …' : ''}`);
  }
  if (bad) {
    console.error('[check-deps] 修复方式：改走端口 / import type / 下沉到 shared（D9 无 import type 豁免：应用层不得反向认识传输层）；确属有意的迁移，用 --update-baseline --accept-regression --reason 登记。');
    return 1;
  }
  const fixed = d.fixedViolations.length + d.fixedCycles.length + d.shrunkCycles.length;
  console.log(`[check-deps] OK：${cur.violations.length} 条存量违规 / ${cur.cycles.length} 个存量环，无新增${fixed ? `（已有 ${fixed} 项可收紧，跑 --update-baseline 落账）` : ''}；跳过测试文件 ${cur.skippedTestCount} 个`);
  return 0;
}

// ------------------------------------------------------------------ 自检

function selftest() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'check-deps-'));
  const fails = [];
  const put = (rel, text = '') => {
    mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    writeFileSync(path.join(tmp, rel), text);
  };
  const expect = (cond, msg) => {
    if (!cond) fails.push(msg);
  };
  try {
    // 反例：每条规则一个违规
    put('src/shared/a.ts', "import { x } from '../main/engine/m';\nimport e from 'electron';\nexport const a = x;\n");
    put('src/main/engine/m.ts', "import { r } from '../race/r';\nexport const x = r;\n");
    put('src/main/race/r.ts', "import { x } from '../engine/m';\nexport const r = x;\n"); // D4 值依赖 + D3 + 环
    put('src/renderer/src/c.ts', "import { x } from '../../main/engine/m';\nimport { m } from '../../../mobile/src/mm';\nexport const c = [x, m];\n"); // D2 ×2
    put('mobile/src/mm.ts', 'export const m = 1;\n');
    put('src/main/engine/claude/a.ts', "import { b } from '../codex/b';\nexport const a = b;\n"); // D5
    put('src/main/engine/codex/b.ts', 'export const b = 1;\n');
    put('src/main/browser/s.ts', "import { r } from '../race/r';\nexport const s = r;\n"); // D6
    // D6 应用层豁免只认 type：app→cron 值依赖仍拦、import type 放行
    put('src/main/cron/CronService.ts', 'export type CronService = { tag: string };\n');
    put('src/main/cron/runner.ts', 'export const runner = 1;\n');
    put('src/main/app/typeCron.ts', "import type { CronService } from '../cron/CronService';\nexport type C = CronService;\n"); // 正例：app→cron 仅类型
    put('src/main/app/valueCron.ts', "import { runner } from '../cron/runner';\nexport const v = runner;\n"); // 反例：app→cron 值依赖
    // 正例：不应产生违规
    put('src/main/race/ok.ts', "import type { T } from '../engine/m';\nexport type U = T;\n"); // type-only 放行
    put('src/main/index.ts', "import { r } from './race/r';\nexport const i = r;\n"); // 允许的 importer
    put('src/main/engine/omp/o.ts', "import { s } from '../ompShared/s';\nexport const o = s;\n"); // 共享件放行
    put('src/main/engine/ompShared/s.ts', 'export const s = 1;\n');
    put('src/main/engine/lazy.ts', "export const lazy = () => import('./lazy2');\n");
    put('src/main/engine/lazy2.ts', "import { lazy } from './lazy';\nexport const l2 = lazy;\n"); // dynamic 不成环
    put('src/main/engine/t.test.ts', "import { r } from '../race/r';\nexport const t = r;\n"); // 测试排除
    // D8：browser（Agent 工具链）⇄ webbrowser（用户面板）边界 —— value/dynamic 拦、type 放行
    put('src/main/browser/p.ts', 'export const p = 1;\n');
    put('src/main/browser/p2.ts', 'export type T = 1;\n');
    put('src/main/webbrowser/w.ts', "import { p } from '../browser/p';\nexport const w = p;\n"); // 反例：webbrowser→browser 值依赖
    put('src/main/browser/b.ts', "import { w } from '../webbrowser/w';\nexport const b = w;\n"); // 反例：browser→webbrowser 值依赖
    put('src/main/webbrowser/badExport.ts', "export * from '../browser/p';\n"); // 反例：re-export 值
    put('src/main/webbrowser/dyn.ts', "export async function f(){ return import('../browser/p'); }\n"); // 反例：dynamic
    put('src/main/webbrowser/okType.ts', "import type { T } from '../browser/p2';\nexport type U = T;\n"); // 正例：import type
    put('src/main/webbrowser/okExportType.ts', "export type { T } from '../browser/p2';\n"); // 正例：export type
    put('src/main/webbrowser/t.test.ts', "import { p } from '../browser/p';\nexport const t = p;\n"); // D8 测试侧不在扫描面
    // D9：应用服务层（src/main/app）⇄ 传输层 —— 反向全拦（value/type/dynamic），remote→app 是设计方向
    put('src/main/app/svc.ts', 'export const svc = 1;\n');
    put('src/main/app/engineType.ts', "import type { T } from '../engine/m';\nexport type U = T;\n"); // 正例：app→engine 仅类型
    put('src/main/remote/rpc.ts', 'export const rpc = 1;\n');
    put('src/main/remote/callsApp.ts', "import { svc } from '../app/svc';\nexport const c = svc;\n"); // 正例：remote→app
    put('src/main/composition/wiring.ts', 'export const wiring = 1;\n');
    put('src/main/ipc.ts', 'export const x = 1;\n');
    put('src/main/app/remoteUser.ts', "import { rpc } from '../remote/rpc';\nexport const u = rpc;\n"); // 反例：app→remote 值
    put('src/main/app/remoteTypeOnly.ts', "import type { R } from '../remote/rpc';\nexport type V = R;\n"); // 反例：type 不放行
    put('src/main/app/remoteLazy.ts', "export async function f(){ return import('../remote/rpc'); }\n"); // 反例：dynamic
    put('src/main/app/compositionUser.ts', "import { wiring } from '../composition/wiring';\nexport const w = wiring;\n"); // 反例：app→composition
    put('src/main/app/ipcUser.ts', "import { x } from '../ipc';\nexport const i = x;\n"); // 反例：app→ipc.ts
    put('src/main/app/indexUser.ts', "import { i } from '../index';\nexport const j = i;\n"); // 反例：app→index.ts
    put('src/main/app/electronUser.ts', "import { app } from 'electron';\nexport const e = app;\n"); // 反例：app→electron
    // D9 新增禁入面：客户端与 preload 同属传输/宿主侧，应用层不得反向认识
    put('src/preload/pre.ts', 'export const pre = 1;\n');
    put('src/renderer/src/plain.ts', 'export const plain = 1;\n');
    put('src/shared/pure.ts', 'export const pure = 1;\n');
    put('src/main/app/preloadUser.ts', "import { pre } from '../../preload/pre';\nexport const p = pre;\n"); // 反例：app→preload
    put('src/main/app/rendererUser.ts', "import { plain } from '../../renderer/src/plain';\nexport const r = plain;\n"); // 反例：app→renderer
    put('src/main/app/mobileUser.ts', "import { m } from '../../../mobile/src/mm';\nexport const mm = m;\n"); // 反例：app→mobile
    put('src/main/app/sharedUser.ts', "import { pure } from '../../shared/pure';\nexport const s = pure;\n"); // 正例：app→shared
    // D10：SessionManager.ts 禁止 import 具体引擎模块（value/type/dynamic 全拦）
    put('src/main/engine/engineRegistry.ts', 'export const reg = 1;\n');
    put('src/main/providers/kimi/p.ts', 'export const kp = 1;\n');
    put(
      'src/main/engine/SessionManager.ts',
      [
        "import { reg } from './engineRegistry';",
        "import { a } from './claude/a';",
        "import type { T } from './codex/b';",
        "import { kp } from '../providers/kimi/p';",
        "export const sm = [reg, a, kp, () => import('./ompShared/s')];",
        'export type SM_T = T;',
      ].join('\n'),
    );
    // D11：core/app/cron/race/xagent 禁止 import src/main/remote/**（value/type/dynamic 全拦）
    put('src/main/engine/remoteLeaker.ts', "import { rpc } from '../remote/rpc';\nexport const rl = rpc;\n");
    put('src/main/cron/remoteTypeLeaker.ts', "import type { R } from '../remote/rpc';\nexport type CR = R;\n");
    put('src/main/race/remoteDynLeaker.ts', "export const f = () => import('../remote/rpc');\n");
    put('src/main/xagent/xSvc.ts', 'export const xSvc = 1;\n');
    put('src/main/xagent/remoteLeaker.ts', "import { rpc } from '../remote/rpc';\nexport const xl = rpc;\n");
    put('src/main/remote/callsXagent.ts', "import { xSvc } from '../xagent/xSvc';\nexport const cx = xSvc;\n");
    put('src/main/indexRemoteOk.ts', "import { rpc } from './remote/rpc';\nexport const ir = rpc;\n");
    // D12：传输层与客户端不得绕过 ApplicationServices 直连已收口模块
    put('src/main/fs/browse.ts', 'export const browse = 1;\n');
    put('src/main/extension/skillProposalStatus.ts', 'export type Status = 1;\n');
    put('src/main/slash/slashService.ts', 'export const listSlashItems = 1;\n');
    put('src/main/ipc.ts', "import { listSlashItems } from './slash/slashService';\nexport const sl = listSlashItems;\n");
    put('src/shared/worktreeMergePrompt.ts', 'export const mergePrompt = 1;\n');
    put('src/shared/sidechat.ts', 'export const guard = 1;\n');
    put('src/shared/projects.ts', 'export const projects = 1;\n');
    put('src/main/worktree/svc.ts', 'export const wtSvc = 1;\n');
    put('src/main/app/okBrowse.ts', "import { browse } from '../fs/browse';\nexport const okB = browse;\n"); // 正例：app→browse
    put('src/renderer/src/okProjects.ts', "import { projects } from '@shared/projects';\nexport const okP = projects;\n"); // 正例：renderer→projects
    put('src/main/remote/rpcOkHandlers.ts', "import type { R } from '../race/r';\nexport type RO = R;\n"); // 正例：rpc*Handlers→race type-only
    put(
      'src/main/remote/rpcBadHandlers.ts',
      [
        "import { browse } from '../fs/browse';",
        "import type { Status } from '../extension/skillProposalStatus';",
        "import { wtSvc } from '../worktree/svc';",
        "export const rb = [browse, wtSvc, () => import('@shared/sidechat')];",
        'export type RB_S = Status;',
      ].join('\n'),
    ); // 反例：transport→browse / skillProposalStatus(type) / sidechat(dynamic) / worktree(value)
    put('src/renderer/src/badBypass.ts', "import { mergePrompt } from '@shared/worktreeMergePrompt';\nexport const bb = mergePrompt;\n"); // 反例：renderer→worktreeMergePrompt
    put('mobile/src/badBypass.ts', "import { guard } from '@shared/sidechat';\nexport const mb = guard;\n"); // 反例：mobile→sidechat
    put('src/main/remote/rpcBadRoutes.ts', "import { wtSvc } from '../worktree/svc';\nexport const rbr = wtSvc;\n"); // 反例：rpc*Routes→worktree 值依赖
    put('src/main/ipc/cron.ipc.ts', "import { runner } from '../cron/runner';\nexport const ic = runner;\n"); // 反例：ipc/*.ipc→cron 值依赖
    put('src/main/ipc/race.ipc.ts', "import type { R } from '../race/r';\nexport type IR = R;\n"); // 正例：ipc/*.ipc→race type-only
    put('src/main/sessionLink/s.ts', 'export const sl = 1;\n');
    put('src/main/sessionLink/badEng.ts', "import { x } from '../engine/m';\nexport const b = x;\n"); // D4/D3 反例
    put('src/main/sessionLink/okEng.ts', "import type { M } from '../engine/m';\nexport type O = M;\n"); // D4 正例
    put('src/main/sessionLink/badRemote.ts', "import { rpc } from '../remote/rpc';\nexport const br = rpc;\n"); // D11 反例
    put('src/main/ipc/sessionLinkBad.ipc.ts', "import { sl } from '../sessionLink/s';\nexport const isb = sl;\n"); // D12 反例
    put('src/main/ipc/sessionLink.ipc.ts', "import type { sl } from '../sessionLink/s';\nexport type IS = typeof sl;\n"); // D12 正例
    // D10 扩面：src/main/engine/session/** 同样禁止直接 import 具体引擎模块
    put(
      'src/main/engine/session/badCoord.ts',
      [
        "import { a } from '../claude/a';",
        "import { kp } from '../../providers/kimi/p';",
        'export const bad = [a, kp];',
      ].join('\n'),
    );
    put('src/main/engine/session/okCoord.ts', "import { reg } from '../engineRegistry';\nexport const ok = reg;\n");
    // D14：dialect / *WireDecoder 纯净性（禁 Node I/O 包与 Adapter/Session 等宿主依赖）
    put('src/main/engine/codex/CodexAdapter.ts', 'export const adapter = 1;\n');
    put(
      'src/main/engine/codex/codexWireDecoder.ts',
      [
        "import { readFileSync } from 'node:fs';",
        "import WebSocket from 'ws';",
        "import { adapter } from './CodexAdapter';",
        "import { ok } from '../session/okCoord';",
        'export const dec = [readFileSync, WebSocket, adapter, ok];',
      ].join('\n'),
    );
    put('src/main/engine/codex/dialect/ok.ts', "import { pure } from '../../../shared/pure';\nexport const ok = pure;\n");
    // D13：IPC 与 Composer 禁止直接依赖具体引擎模块
    put('src/main/ipc/engine.ipc.ts', "import { T } from '../engine/codex/b';\nexport type IpcBad = T;\n");
    put('src/renderer/src/components/composer/AntigravityAccountMenu.tsx', 'export const A = 1;\n');
    put(
      'src/renderer/src/components/Composer.tsx',
      "import { A } from './composer/AntigravityAccountMenu';\nexport const C = A;\n",
    );
    // D15：非正文功能组件不得回读重消息数据；正文组件保持合法
    put('src/renderer/src/store/chatStoreRuntime.ts', 'export const runtime = 1;\n');
    put('src/shared/messageFold.ts', 'export const fold = 1;\n');
    put('src/renderer/src/components/mission/BadPanel.tsx', "import { runtime } from '../../store/chatStoreRuntime';\nexport const bad = runtime;\n");
    put('src/renderer/src/components/SettingsView.tsx', "import { fold } from '@shared/messageFold';\nexport const bad = fold;\n");
    put('src/renderer/src/components/MessageList.tsx', "import { fold } from '@shared/messageFold';\nexport const good = fold;\n");
    put('src/renderer/src/components/Sidebar.tsx', "import { fold } from '@shared/messageFold';\nexport const sidebar = fold;\n");
    put('src/renderer/src/components/SettingsAccountDialog.tsx', "import { fold } from '@shared/messageFold';\nexport const settings = fold;\n");
    put('src/renderer/src/components/ArchivedView.tsx', "import { fold } from '@shared/messageFold';\nexport const archived = fold;\n");
    put('mobile/src/pages/ArchivePage.tsx', "import { fold } from '@shared/messageFold';\nexport const archive = fold;\n");
    put('src/renderer/src/components/newPanel/FuturePanel.tsx', "import { fold } from '@shared/messageFold';\nexport const future = fold;\n");
    const { files, edges, skippedTests } = buildGraph(tmp);
    const v = violationsOf(edges);
    const has = (rule, from, to) => v.includes(`${rule}|${from}->${to}`);
    expect(has('D1', 'src/shared/a.ts', 'src/main/engine/m.ts'), 'D1 应拦 shared→main');
    expect(has('D1', 'src/shared/a.ts', 'pkg:electron'), 'D1 应拦 shared→electron');
    expect(has('D3', 'src/main/engine/m.ts', 'src/main/race/r.ts'), 'D3 应拦 engine→race');
    expect(has('D4', 'src/main/race/r.ts', 'src/main/engine/m.ts'), 'D4 应拦 race→engine 值依赖');
    expect(!has('D4', 'src/main/race/ok.ts', 'src/main/engine/m.ts'), 'D4 不应拦 import type');
    expect(has('D2', 'src/renderer/src/c.ts', 'src/main/engine/m.ts'), 'D2 应拦 renderer→main');
    expect(has('D2', 'src/renderer/src/c.ts', 'mobile/src/mm.ts'), 'D2 应拦 renderer→mobile');
    expect(has('D5', 'src/main/engine/claude/a.ts', 'src/main/engine/codex/b.ts'), 'D5 应拦适配器互引');
    expect(!v.some((k) => k.startsWith('D5|') && k.includes('ompShared')), 'D5 不应拦 *Shared 共享件');
    expect(has('D6', 'src/main/browser/s.ts', 'src/main/race/r.ts'), 'D6 应拦其它功能反向依赖 race');
    expect(!has('D6', 'src/main/index.ts', 'src/main/race/r.ts'), 'D6 不应拦 index.ts');
    expect(!has('D6', 'src/main/app/typeCron.ts', 'src/main/cron/CronService.ts'), 'D6 不应拦 app→cron 的 import type');
    expect(has('D6', 'src/main/app/valueCron.ts', 'src/main/cron/runner.ts'), 'D6 仍应拦 app→cron 值依赖');
    expect(!v.some((k) => k.includes('t.test.ts')), '测试文件应排除');
    expect(has('D8', 'src/main/webbrowser/w.ts', 'src/main/browser/p.ts'), 'D8 应拦 webbrowser→browser 值依赖');
    expect(has('D8', 'src/main/browser/b.ts', 'src/main/webbrowser/w.ts'), 'D8 应拦 browser→webbrowser 值依赖');
    expect(has('D8', 'src/main/webbrowser/badExport.ts', 'src/main/browser/p.ts'), 'D8 应拦 export * 再导出值');
    expect(has('D8', 'src/main/webbrowser/dyn.ts', 'src/main/browser/p.ts'), 'D8 应拦 dynamic import');
    expect(!has('D8', 'src/main/webbrowser/okType.ts', 'src/main/browser/p2.ts'), 'D8 不应拦 import type');
    expect(!has('D8', 'src/main/webbrowser/okExportType.ts', 'src/main/browser/p2.ts'), 'D8 不应拦 export type');
    expect(!has('D8', 'src/main/webbrowser/t.test.ts', 'src/main/browser/p.ts'), 'D8 不应拦测试文件（不在扫描面）');
    expect(has('D9', 'src/main/app/remoteUser.ts', 'src/main/remote/rpc.ts'), 'D9 应拦 app→remote 值依赖');
    expect(has('D9', 'src/main/app/remoteTypeOnly.ts', 'src/main/remote/rpc.ts'), 'D9 应拦 app→remote 的 import type');
    expect(has('D9', 'src/main/app/remoteLazy.ts', 'src/main/remote/rpc.ts'), 'D9 应拦 app→remote 的 dynamic import');
    expect(has('D9', 'src/main/app/compositionUser.ts', 'src/main/composition/wiring.ts'), 'D9 应拦 app→composition');
    expect(has('D9', 'src/main/app/ipcUser.ts', 'src/main/ipc.ts'), 'D9 应拦 app→ipc.ts');
    expect(has('D9', 'src/main/app/indexUser.ts', 'src/main/index.ts'), 'D9 应拦 app→index.ts');
    expect(has('D9', 'src/main/app/electronUser.ts', 'pkg:electron'), 'D9 应拦 app→electron');
    expect(has('D9', 'src/main/app/preloadUser.ts', 'src/preload/pre.ts'), 'D9 应拦 app→preload');
    expect(has('D9', 'src/main/app/rendererUser.ts', 'src/renderer/src/plain.ts'), 'D9 应拦 app→renderer');
    expect(has('D9', 'src/main/app/mobileUser.ts', 'mobile/src/mm.ts'), 'D9 应拦 app→mobile');
    expect(!has('D9', 'src/main/remote/callsApp.ts', 'src/main/app/svc.ts'), 'D9 不应拦 remote→app（合法方向）');
    expect(!has('D9', 'src/main/app/engineType.ts', 'src/main/engine/m.ts'), 'D9 不应拦 app→engine 类型依赖');
    expect(!has('D9', 'src/main/app/sharedUser.ts', 'src/shared/pure.ts'), 'D9 不应拦 app→shared');
    const d9 = v.filter((k) => k.startsWith('D9|'));
    expect(d9.length === 10, `D9 应恰有 10 条反例，实际 ${JSON.stringify(d9)}`);
    expect(has('D10', 'src/main/engine/SessionManager.ts', 'src/main/engine/claude/a.ts'), 'D10 应拦 SessionManager→claude');
    expect(has('D10', 'src/main/engine/SessionManager.ts', 'src/main/engine/codex/b.ts'), 'D10 应拦 SessionManager→codex type import');
    expect(has('D10', 'src/main/engine/SessionManager.ts', 'src/main/engine/ompShared/s.ts'), 'D10 应拦 SessionManager→ompShared dynamic');
    expect(has('D10', 'src/main/engine/SessionManager.ts', 'src/main/providers/kimi/p.ts'), 'D10 应拦 SessionManager→providers/kimi');
    expect(!has('D10', 'src/main/engine/SessionManager.ts', 'src/main/engine/engineRegistry.ts'), 'D10 不应拦 SessionManager→engineRegistry');
    expect(has('D10', 'src/main/engine/session/badCoord.ts', 'src/main/engine/claude/a.ts'), 'D10 应拦 session/→claude');
    expect(has('D10', 'src/main/engine/session/badCoord.ts', 'src/main/providers/kimi/p.ts'), 'D10 应拦 session/→providers/kimi');
    expect(!has('D10', 'src/main/engine/session/okCoord.ts', 'src/main/engine/engineRegistry.ts'), 'D10 不应拦 session/→engineRegistry');
    expect(has('D14', 'src/main/engine/codex/codexWireDecoder.ts', 'pkg:node:fs'), 'D14 应拦 decoder→node:fs');
    expect(has('D14', 'src/main/engine/codex/codexWireDecoder.ts', 'pkg:ws'), 'D14 应拦 decoder→ws');
    expect(has('D14', 'src/main/engine/codex/codexWireDecoder.ts', 'src/main/engine/codex/CodexAdapter.ts'), 'D14 应拦 decoder→CodexAdapter');
    expect(has('D14', 'src/main/engine/codex/codexWireDecoder.ts', 'src/main/engine/session/okCoord.ts'), 'D14 应拦 decoder→session/');
    expect(!has('D14', 'src/main/engine/codex/dialect/ok.ts', 'src/shared/pure.ts'), 'D14 不应拦 dialect→shared');
    expect(has('D11', 'src/main/engine/remoteLeaker.ts', 'src/main/remote/rpc.ts'), 'D11 应拦 engine→remote');
    expect(has('D11', 'src/main/app/remoteUser.ts', 'src/main/remote/rpc.ts'), 'D11 应拦 app→remote');
    expect(has('D11', 'src/main/cron/remoteTypeLeaker.ts', 'src/main/remote/rpc.ts'), 'D11 应拦 cron→remote type import');
    expect(has('D11', 'src/main/race/remoteDynLeaker.ts', 'src/main/remote/rpc.ts'), 'D11 应拦 race→remote dynamic import');
    expect(has('D11', 'src/main/xagent/remoteLeaker.ts', 'src/main/remote/rpc.ts'), 'D11 应拦 xagent→remote');
    expect(!has('D11', 'src/main/remote/callsXagent.ts', 'src/main/xagent/xSvc.ts'), 'D11 不应拦 remote→xagent（合法方向）');
    expect(!has('D11', 'src/main/indexRemoteOk.ts', 'src/main/remote/rpc.ts'), 'D11 不应拦非核心目录→remote');
    expect(has('D12', 'src/main/remote/rpcBadHandlers.ts', 'src/main/fs/browse.ts'), 'D12 应拦 transport→fs/browse');
    expect(has('D12', 'src/main/remote/rpcBadHandlers.ts', 'src/main/extension/skillProposalStatus.ts'), 'D12 应拦 transport→skillProposalStatus type');
    expect(has('D12', 'src/main/ipc.ts', 'src/main/slash/slashService.ts'), 'D12 应拦 ipc.ts→slashService');
    expect(has('D12', 'src/main/remote/rpcBadHandlers.ts', 'src/shared/sidechat.ts'), 'D12 应拦 transport→sidechat dynamic');
    expect(has('D12', 'src/main/remote/rpcBadHandlers.ts', 'src/main/worktree/svc.ts'), 'D12 应拦 rpc*Handlers→worktree 值依赖');
    expect(has('D12', 'src/renderer/src/badBypass.ts', 'src/shared/worktreeMergePrompt.ts'), 'D12 应拦 renderer→worktreeMergePrompt');
    expect(has('D12', 'mobile/src/badBypass.ts', 'src/shared/sidechat.ts'), 'D12 应拦 mobile→sidechat');
    expect(!has('D12', 'src/main/app/okBrowse.ts', 'src/main/fs/browse.ts'), 'D12 不应拦 app→fs/browse');
    expect(!has('D12', 'src/renderer/src/okProjects.ts', 'src/shared/projects.ts'), 'D12 不应拦 renderer→projects');
    expect(!has('D12', 'src/main/remote/rpcOkHandlers.ts', 'src/main/race/r.ts'), 'D12 不应拦 rpc*Handlers→race type');
    expect(!has('D12', 'src/main/remote/callsApp.ts', 'src/main/app/svc.ts'), 'D12 不应拦 remote→app');
    expect(has('D12', 'src/main/remote/rpcBadRoutes.ts', 'src/main/worktree/svc.ts'), 'D12 应拦 rpc*Routes→worktree 值依赖');
    expect(has('D12', 'src/main/ipc/cron.ipc.ts', 'src/main/cron/runner.ts'), 'D12 应拦 ipc/*.ipc→cron 值依赖');
    expect(!has('D12', 'src/main/ipc/race.ipc.ts', 'src/main/race/r.ts'), 'D12 不应拦 ipc/*.ipc→race type');
    expect(has('D4', 'src/main/sessionLink/badEng.ts', 'src/main/engine/m.ts'), 'D4 应拦 sessionLink→engine 值依赖');
    expect(!has('D4', 'src/main/sessionLink/okEng.ts', 'src/main/engine/m.ts'), 'D4 不应拦 sessionLink→engine type');
    expect(has('D11', 'src/main/sessionLink/badRemote.ts', 'src/main/remote/rpc.ts'), 'D11 应拦 sessionLink→remote');
    expect(has('D12', 'src/main/ipc/sessionLinkBad.ipc.ts', 'src/main/sessionLink/s.ts'), 'D12 应拦 ipc/*.ipc→sessionLink 值依赖');
    expect(!has('D12', 'src/main/ipc/sessionLink.ipc.ts', 'src/main/sessionLink/s.ts'), 'D12 不应拦 ipc/*.ipc→sessionLink type');
    expect(has('D13', 'src/main/ipc/engine.ipc.ts', 'src/main/engine/codex/b.ts'), 'D13 应拦 ipc→具体引擎');
    expect(has('D13', 'src/renderer/src/components/Composer.tsx', 'src/renderer/src/components/composer/AntigravityAccountMenu.tsx'), 'D13 应拦 Composer→具体引擎 UI 子模块');
    expect(has('D15', 'src/renderer/src/components/mission/BadPanel.tsx', 'src/renderer/src/store/chatStoreRuntime.ts'), 'D15 应拦总控台→chatStoreRuntime');
    expect(has('D15', 'src/renderer/src/components/SettingsView.tsx', 'src/shared/messageFold.ts'), 'D15 应拦设置→messageFold');
    expect(!has('D15', 'src/renderer/src/components/MessageList.tsx', 'src/shared/messageFold.ts'), 'D15 不应拦正文组件');
    expect(has('D15', 'src/renderer/src/components/Sidebar.tsx', 'src/shared/messageFold.ts'), 'D15 默认应拦 Sidebar');
    expect(has('D15', 'src/renderer/src/components/SettingsAccountDialog.tsx', 'src/shared/messageFold.ts'), 'D15 默认应拦全部设置面板');
    expect(has('D15', 'src/renderer/src/components/ArchivedView.tsx', 'src/shared/messageFold.ts'), 'D15 应拦桌面归档页');
    expect(has('D15', 'mobile/src/pages/ArchivePage.tsx', 'src/shared/messageFold.ts'), 'D15 应拦手机归档页');
    expect(has('D15', 'src/renderer/src/components/newPanel/FuturePanel.tsx', 'src/shared/messageFold.ts'), 'D15 应拦未来非正文面板');
    expect(
      skippedTests.includes('src/main/engine/t.test.ts') && skippedTests.includes('src/main/webbrowser/t.test.ts'),
      `测试文件应计入跳过面（实际 ${JSON.stringify(skippedTests)}）`,
    );
    const cyc = cyclesOf(files, edges);
    expect(cyc.length === 1 && cyc[0].join() === 'src/main/engine/m.ts,src/main/race/r.ts', `D7 应恰有 m⇄r 一个环，实际 ${JSON.stringify(cyc)}`);
    // 棘轮：基线吃下存量后，新增违规/新环必须红，已修复必须被识别
    const base = { violations: v, cycles: cyc };
    let d = diffAgainstBaseline({ violations: v, cycles: cyc }, base);
    expect(d.newViolations.length === 0 && d.newCycles.length === 0, '与基线一致时不应有新增');
    d = diffAgainstBaseline({ violations: [...v, 'D6|x->y'], cycles: [...cyc, ['p.ts', 'q.ts']] }, base);
    expect(d.newViolations.length === 1 && d.newCycles.length === 1, '新增违规与新环必须被识别');
    d = diffAgainstBaseline({ violations: v.slice(1), cycles: [] }, base);
    expect(d.fixedViolations.length === 1 && d.fixedCycles.length === 1, '已修复项必须被识别');
    // 空扫描拒绝
    expect(buildGraph(path.join(tmp, 'nonexistent')).files.length === 0, '空宇宙应返回 0 文件（真跑时由 snapshot 断言非空）');
    // 基线账本防篡改校验正反例
    expect(
      validateBaselineLedger({
        violations: [],
        cycles: [],
        history: [{ date: '2026-11-19', reason: 'ok', added: 0, removed: 0 }],
      }).length === 0,
      '合法零债基线账本应通过校验',
    );
    expect(
      validateBaselineLedger({
        violations: ['D13|a->b'],
        cycles: [['p.ts', 'q.ts']],
        history: [{ date: '2026-11-19', reason: 'seed', added: 2, removed: 0 }],
      }).length === 0,
      '合法非空基线账本应通过校验',
    );
    expect(
      validateBaselineLedger({
        violations: ['D13|a->b'],
        cycles: [],
        history: [{ date: '2026-11-19', reason: 'ok', added: 0, removed: 0 }],
      }).length > 0,
      '手改注入违规却不记入 history 必须失败',
    );
    expect(
      validateBaselineLedger({
        violations: [],
        cycles: [],
        history: [{ date: '2026-99-99', reason: '', added: 0, removed: 0 }],
      }).length > 0,
      '非法日期或空 reason 必须失败',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (fails.length) {
    for (const f of fails) console.error(`[check-deps selftest] FAIL: ${f}`);
    return 1;
  }
  console.log('[check-deps selftest] OK（D1–D15 正反例 + 棘轮三态）');
  return 0;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const code = main(process.argv.slice(2));
  process.exit(code);
}

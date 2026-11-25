#!/usr/bin/env node
/**
 * engine-lifecycle-bypass-guard — G6「生命周期内核旁路棘轮」。
 *
 * 架构文档 §3 G6：适配器不得绕过 `ToolCardRegistry` 直接构造生命周期事件；
 * 工具卡只能经 `buildToolCard` 产出，终态必须先 `settle/openAndSettle`。
 *
 * 为什么需要它：registry 的 `settle` 只做逐键 merge，能结构性地防止「终态帧把
 * 开卡时写入的 diff/locations 冲掉」（kimi 7b50f10b、dsh/omp 同族事故）。但只要
 * 适配器自己拼一张 `status: 'completed'` 的卡，registry 就被绕过，回归锚点仍在
 * 单测里，线上照样丢字段。本门禁把「终态只能经 registry」从口头约定变成可执行论断。
 *
 * 规则：
 *   1. **零容忍**：引擎目录下不得出现 `type: 'tool.upsert'` 事件字面量构造
 *      （注释/测试不算；共享件 `toolCard.ts` 不在扫描面）。
 *   2. **棘轮**：`buildToolCard({... status: <终态字面量 / as const / 三元 / && / ||> })`
 *      属旁路，存量记基线（`scripts/engine-lifecycle-bypass-baseline.json`），只减不增；
 *      baseline 之外新增即红，减少则提示收紧基线；同文件等量替换构造点按指纹判红。
 *   3. **棘轮**：引擎子目录内直接调用非终态 `buildToolCard(...)` 同理记基线只减不增。
 *   4. **棘轮**：引擎子目录内裸构 `{ type: 'turn.ended', ... }`（绕过 `CanonicalLifecycleKernel` / `decode*Frame`）存量记基线，只减不增（pi/dsh/antigravity 等核驱引擎为零基准）。
 *   5. **棘轮**：引擎子目录内裸构 `{ type: 'session.status', ... }` 存量记基线，只减不增。
 *   6. **棘轮（P1.2）**：引擎子目录内裸构其余任意 `IR_FRAME_KINDS` 的 `EngineEvent` 字面量
 *      （`{ type: '<irKind>', ... }`；`'error'` 需带 `source` 属性以排除 wire 错误帧），只减不增。
 *   7. **棘轮（P1.2）**：引擎子目录内直调 `compatAudit.record(..., 'unknown-event', ...)` /
 *      `TurnLifecycleKernel.applyDecodeResult`）只减不增（当前零存量）。
 *   8. **棘轮（P1.2）**：引擎子目录内直调 `*.ingest(...)`（`direct-kernel-ingest`），只减不增（P2 迁移上收时逐引擎清退）。
 *   9. **棘轮（P1.2）**：方言目录外读取 raw wire（`asRecord(...)` / `isRecord(...)` / `JSON.parse(...)`；排除 `dialect/`、`dialect*.ts`、`*WireDecoder.ts`、`dsh/{dshNormalize,protocol}.ts`），只减不增。
 *      基线由**提交树**生成（HEAD），避免并发会话的脏工作区把存量算错。
 *  10. **零容忍（G6 K6 接线真值）**：扫描 `src/main/engine/**` 全部生产文件（含 lifecycle / ir helper），
 *      `new QuestionKernelController(...)` 唯一允许点在 `ir/engineSessionPipeline.ts`；其余位置
 *      （含工厂函数与 import 别名）一律红。`new QuestionFlowController(...)` 必须静态证明注入了
 *      pipeline K6：允许 `pipeline.question` / `*.questionKernel` / 合法 shorthand / 可解析到
 *      对象字面量的 spread；缺属性、`undefined` / `null`、未知 spread 等一律红。authoritative
 *      引擎由插件 `kernels.question` 判定，形状无法识别时 fail-closed 报错（不静默降档棘轮）。
 *  11. **零容忍（G6 交互终态单点写口）**：`src/` 与 `mobile/src/` 生产代码中的 `'__cancelled__'`
 *      字面量只允许 `src/shared/interactionPolicy.ts` 的 `CANCELLED_INTERACTION_OPTION_ID` 定义
 *      与读取比较（===/!==/switch/includes/has）；异地同名定义与其余写口一律红。测试文件不算生产。
 *  12. **零容忍（G6 解码入口单点）**：引擎目录内禁止 `kernel / turnKernel.applyDecodeResult(...)`；
 *      解码结果只经 `pipeline.applyDecodeResult(...)` 或注入的 `host.applyDecodeResult(...)` 消费。
 *  13. **零容忍（G6 K8 装配点）**：`src/main/engine/**` 全域禁止 `new SteerKernelController(...)`；
 *      唯一装配点 `ir/engineSessionPipeline.ts`；`host.steerKernel ?? new …`（生产注入 + 单测兜底）
 *      不算孤立台账。Adapter 不得裸拼 `{ type: 'steer.confirmed' }`（零容忍），canonical
 *      `kind:` 直投 / `applyIntent` 在 K8 迁移期按基线棘轮，只减不增。
 *  14. **confirmable 接线（G6）**：插件 `steer.ackMode === 'confirmable'` 的引擎目录必须出现
 *      `pipeline.steer.*`（registerPending/confirm/beginCancel/settleCancel/cancelByEngine/forget/
 *      onTurnEnded）；存量未接线按 `<engine>/` 基线键盘冻结，只减不增，新 confirmable 引擎未接线即红。
 *      `steer.ackMode` 只从插件顶层显式对象字面量静态求值；含未知 spread 或非字面量即 fail-closed。
 * 明示局限（避免「结构上做不到」的过度宣称）：变量/简写/spread 传入终态、别名
 * import 包装不在静态判据内；它们由 G6 的后续棘轮或 code review 兜底。
 * steer 的 `versionOverrides[].patch.steer` 目前不参与静态求值（现存插件均在顶层声明）。
 *
 * 扫描面：`src/main/engine/<engine>/`（含 *Adapter.ts 的目录）下所有 `.ts`，
 * 排除 `*.test.ts` / `*.spec.ts` / `fixtures/`。必须包含引擎内 helper
 * （omp/compactCard.ts 等），否则可从 helper 旁路。
 *
 * 命令：
 *   node scripts/engine-lifecycle-bypass-guard.mjs
 *   node scripts/engine-lifecycle-bypass-guard.mjs --json
 *   node scripts/engine-lifecycle-bypass-guard.mjs --selftest
 *   node scripts/engine-lifecycle-bypass-guard.mjs --update-baseline --reason <理由>
 *
 * 退出码：0 通过 / 1 违规 / 2 用法或环境错误。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_FILE = 'scripts/engine-lifecycle-bypass-baseline.json';
const TERMINAL = new Set(['completed', 'failed', 'canceled']);

const TEST_FILE_RE = /\.(test|spec)\.tsx?$/u;
const SPECIALIZED_IR_EVENT_KINDS = new Set(['tool.upsert', 'turn.ended', 'session.status']);
const DEFAULT_EXTRA_IR_FRAME_KINDS = new Set([
  'session.meta',
  'session.contextLost',
  'turn.started',
  'user.echo',
  'steer.confirmed',
  'steer.cancelled',
  'text.delta',
  'thinking.delta',
  'thinking.promote',
  'plan.update',
  'plan.document',
  'permission.request',
  'permission.resolved',
  'commands.update',
  'models.update',
  'subagents.update',
  'subagents.conflict',
  'modes.update',
  'thinking.update',
  'usage.update',
  'usage.subagent-duration',
  'swarm.update',
  'tower.update',
  'tower.members',
  'goal.update',
  'background.status',
  'background.task.upsert',
  'background.task.settled',
  'background.task.lost',
  'background.task.reset',
  'turn.retry.scheduled',
  'turn.retry.started',
  'turn.retry.recovered',
  'turn.retry.exhausted',
  'turn.retry.cancelled',
  'system.notice',
  'error',
]);

function loadExtraIrFrameKinds(root) {
  try {
    const typesSrc = readFileSync(join(root, 'src', 'main', 'engine', 'ir', 'types.ts'), 'utf8');
    const match = typesSrc.match(/export const IR_FRAME_KINDS\s*=\s*\[([\s\S]*?)\]\s*as const/u);
    if (!match) return DEFAULT_EXTRA_IR_FRAME_KINDS;
    const kinds = new Set();
    for (const m of match[1].matchAll(/'([^']+)'/gu)) {
      if (!SPECIALIZED_IR_EVENT_KINDS.has(m[1])) kinds.add(m[1]);
    }
    return kinds.size > 0 ? kinds : DEFAULT_EXTRA_IR_FRAME_KINDS;
  } catch {
    return DEFAULT_EXTRA_IR_FRAME_KINDS;
  }
}

function toPosix(path) {
  return path.split(sep).join('/');
}

function isDialectFile(filePath) {
  return /(?:^|\/)(?:dialect(?:\/|Inbound\.ts$|\.ts$)|[a-z]+WireDecoder\.ts$|dsh\/(?:dshNormalize|protocol)\.ts$)/u.test(
    toPosix(filePath),
  );
}

function listEngineDirs(root) {
  const base = join(root, 'src', 'main', 'engine');
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const engines = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const files = readdirSync(join(base, entry.name));
      if (files.some((file) => file.endsWith('Adapter.ts'))) engines.push(join(base, entry.name));
    } catch {
      /* 读不到的目录由空扫描拒绝兜底 */
    }
  }
  return engines.sort();
}

const KERNEL_MODES = new Set(['legacy', 'shadow', 'authoritative']);
/** confirmable 引擎必须把确认/撤回接到 K8（pipeline.steer）；只认公开台账方法。 */
const STEER_WIRING_RE =
  /\.steer(?:Kernel)?\.(?:registerPending|confirm|beginCancel|settleCancel|cancelByEngine|forget|onTurnEnded)\b|pipeline\.steer\b/;

function pluginShapeError(file, reason) {
  return new Error(
    `[engine-lifecycle-guard] 无法识别 ${file} 的 kernels 形状：${reason}（fail-closed，拒绝静默降档）`,
  );
}

/**
 * 从各插件源码解析 `kernels.question` 是否 authoritative（G6 K6 接线真值）。
 *
 * 只读插件单源（`src/main/engine/plugins/<engine>.plugin.ts`）：协议档是 K6 模式
 * 的唯一声明处，适配器/测试都从它派生。`createAuthoritativeKernelModes(...)` 视为
 * 全 authoritative（除非显式 `question` 覆盖）。任何无法静态求值的形态都必须抛错，
 * 不能回落成「非 authoritative + 基线棘轮」—— 那会让新增 K6 旁路被静默冻结。
 */
function loadQuestionAuthoritativeEngines(root) {
  const pluginsDir = join(root, 'src', 'main', 'engine', 'plugins');
  const result = new Map();
  let files;
  try {
    files = readdirSync(pluginsDir).filter((file) => file.endsWith('.plugin.ts'));
  } catch {
    throw new Error(
      `[engine-lifecycle-guard] 无法读取 ${toPosix(relative(root, pluginsDir)) || pluginsDir}：K6 接线真值不可判定（fail-closed）`,
    );
  }
  if (files.length === 0) {
    throw new Error('[engine-lifecycle-guard] plugins 目录没有 .plugin.ts：K6 接线真值不可判定（fail-closed）');
  }
  for (const file of files) {
    const engineId = file.slice(0, -'.plugin.ts'.length);
    let text;
    try {
      text = readFileSync(join(pluginsDir, file), 'utf8');
    } catch {
      throw new Error(`[engine-lifecycle-guard] 无法读取 plugins/${file}：K6 接线真值不可判定（fail-closed）`);
    }
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const profileObject = findProtocolProfileObject(source);
    if (profileObject === undefined) {
      throw pluginShapeError(`plugins/${file}`, '未找到 defineProtocolProfile({...}) 或含 kernels 的顶层对象字面量');
    }
    const kernelsProp = findProperty(profileObject, 'kernels');
    if (kernelsProp === undefined) {
      throw pluginShapeError(`plugins/${file}`, 'profile 缺少 kernels 属性');
    }
    const mode = questionModeOfKernels(kernelsProp.initializer, `plugins/${file}`);
    result.set(engineId, mode === 'authoritative');
  }
  return result;
}

/** 从各插件源码解析 `steer.ackMode`（G6 confirmable 引擎接线的静态真值）。 */
function loadSteerAckModes(root) {
  const pluginsDir = join(root, 'src', 'main', 'engine', 'plugins');
  const result = new Map();
  let files;
  try {
    files = readdirSync(pluginsDir).filter((file) => file.endsWith('.plugin.ts'));
  } catch {
    throw new Error(
      `[engine-lifecycle-guard] 无法读取 ${toPosix(relative(root, pluginsDir)) || pluginsDir}：steer 画像不可判定（fail-closed）`,
    );
  }
  const allowed = new Set(['confirmable', 'boundary-emulated', 'unsupported']);
  for (const file of files) {
    const engineId = file.slice(0, -'.plugin.ts'.length);
    const text = readFileSync(join(pluginsDir, file), 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const profileObject = findProtocolProfileObject(source);
    if (profileObject === undefined) {
      throw pluginShapeError(`plugins/${file}`, '未找到 defineProtocolProfile({...}) 或含 kernels 的顶层对象字面量');
    }
    const steerProp = findProperty(profileObject, 'steer');
    if (steerProp === undefined) {
      if (profileObject.properties.some((prop) => ts.isSpreadAssignment(prop))) {
        throw pluginShapeError(
          `plugins/${file}`,
          'profile 含未知 spread 且没有显式 steer，无法静态判定 steer.ackMode',
        );
      }
      result.set(engineId, 'unsupported');
      continue;
    }
    const steerObject = unwrap(steerProp.initializer);
    if (!ts.isObjectLiteralExpression(steerObject)) {
      throw pluginShapeError(`plugins/${file}`, 'steer 不是可静态求值的对象字面量');
    }
    const ackProp = findProperty(steerObject, 'ackMode');
    if (ackProp === undefined) {
      if (steerObject.properties.some((prop) => ts.isSpreadAssignment(prop))) {
        throw pluginShapeError(
          `plugins/${file}`,
          'steer 对象含 spread 且没有显式 ackMode，无法静态判定',
        );
      }
      result.set(engineId, 'unsupported');
      continue;
    }
    const ack = stringValue(ackProp.initializer);
    if (ack === undefined || !allowed.has(ack)) {
      throw pluginShapeError(`plugins/${file}`, `steer.ackMode 不是合法的静态字面量（${String(ack)}）`);
    }
    result.set(engineId, ack);
  }
  return result;
}

function findProtocolProfileObject(source) {
  let profile;
  const visit = (node) => {
    if (profile !== undefined) return;
    if (ts.isCallExpression(node) && calleeName(node.expression) === 'defineProtocolProfile') {
      const first = node.arguments[0];
      if (first !== undefined && ts.isObjectLiteralExpression(unwrap(first))) {
        profile = unwrap(first);
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (profile !== undefined) return profile;
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (declaration.initializer === undefined) continue;
      const init = unwrap(declaration.initializer);
      if (ts.isObjectLiteralExpression(init) && findProperty(init, 'kernels') !== undefined) return init;
    }
  }
  return undefined;
}

/** 求值 `kernels` 初始化式里的 `question` 模式；无法静态证明时抛错（fail-closed）。 */
function questionModeOfKernels(node, file) {
  const cur = unwrap(node);
  if (ts.isObjectLiteralExpression(cur)) {
    const mode = questionModeOfObject(cur, file, true);
    if (mode === undefined) throw pluginShapeError(file, 'kernels 对象未声明 question');
    return mode;
  }
  if (ts.isCallExpression(cur)) {
    const name = calleeName(cur.expression);
    if (name === 'createAuthoritativeKernelModes' || name === 'createLegacyKernelModes') {
      const fallback = name === 'createAuthoritativeKernelModes' ? 'authoritative' : 'legacy';
      if (cur.arguments.length === 0) return fallback;
      if (cur.arguments.length > 1) throw pluginShapeError(file, `${name} 参数数量无法静态判定`);
      const overrides = unwrap(cur.arguments[0]);
      if (!ts.isObjectLiteralExpression(overrides)) {
        throw pluginShapeError(file, `${name} 的覆盖参数不是对象字面量`);
      }
      return questionModeOfObject(overrides, file, true) ?? fallback;
    }
  }
  throw pluginShapeError(file, 'kernels 既不是对象字面量也不是 create*KernelModes(...)');
}

/** 返回 question 模式；allowAbsent=true 时允许对象未声明 question（覆盖参数）。 */
function questionModeOfObject(objectLiteral, file, allowAbsent) {
  let mode;
  for (const prop of objectLiteral.properties) {
    if (ts.isPropertyAssignment(prop) && propName(prop.name) === 'question') {
      mode = questionModeOfValue(prop.initializer, file);
      continue;
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'question') {
      throw pluginShapeError(file, 'question 使用 shorthand，无法静态判定');
    }
    if (ts.isSpreadAssignment(prop)) {
      const spread = unwrap(prop.expression);
      if (ts.isObjectLiteralExpression(spread)) {
        const spreadMode = questionModeOfObject(spread, file, true);
        if (spreadMode !== undefined) mode = spreadMode;
        continue;
      }
      if (ts.isCallExpression(spread)) {
        const name = calleeName(spread.expression);
        if (name === 'createAuthoritativeKernelModes' || name === 'createLegacyKernelModes') {
          mode = questionModeOfKernels(spread, file);
          continue;
        }
      }
      throw pluginShapeError(file, 'kernels spread 不是可静态求值的对象字面量 / create*KernelModes(...)');
    }
    if (
      (ts.isMethodDeclaration(prop) ||
        ts.isGetAccessorDeclaration(prop) ||
        ts.isSetAccessorDeclaration(prop) ||
        ts.isPropertyAssignment(prop)) &&
      propName(prop.name) === 'question'
    ) {
      throw pluginShapeError(file, 'question 不是字符串字面量赋值');
    }
    if (ts.isPropertyAssignment(prop) && ts.isComputedPropertyName(prop.name)) {
      if (stringValue(prop.name.expression) === 'question') {
        mode = questionModeOfValue(prop.initializer, file);
        continue;
      }
      throw pluginShapeError(file, 'kernels 含无法静态判定的计算属性');
    }
  }
  if (mode === undefined && !allowAbsent) throw pluginShapeError(file, 'kernels 未声明 question');
  return mode;
}

function questionModeOfValue(node, file) {
  const cur = unwrap(node);
  if (!isStringLiteral(cur)) throw pluginShapeError(file, 'question 不是字符串字面量');
  if (!KERNEL_MODES.has(cur.text)) throw pluginShapeError(file, `question 取值 ${JSON.stringify(cur.text)} 不在 legacy/shadow/authoritative`);
  return cur.text;
}

function collectProductionFiles(root) {
  const out = [];
  for (const relBase of ['src', 'mobile/src']) {
    const base = join(root, relBase);
    let exists = true;
    try {
      readdirSync(base);
    } catch {
      exists = false;
    }
    if (!exists) continue;
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'fixtures' || entry.name === '__fixtures__' || entry.name === 'node_modules') continue;
          walk(full);
          continue;
        }
        if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx')) continue;
        if (entry.name.endsWith('.d.ts')) continue;
        if (TEST_FILE_RE.test(entry.name)) continue;
        out.push(full);
      }
    };
    walk(base);
  }
  return out.sort();
}

/** `'__cancelled__'` 字面量的合法读取上下文（唯一常量定义 / 比较 / switch / includes）。 */
function isSentinelReadContext(node, relPath) {
  let cur = node;
  for (;;) {
    const parent = cur.parent;
    if (parent === undefined) break;
    if (
      ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isTypeAssertionExpression(parent) ||
      ts.isNonNullExpression(parent)
    ) {
      cur = parent;
      continue;
    }
    // `['__cancelled__'].includes(x)` / `.has(...)`：数组只是比较的接收者。
    if (
      ts.isArrayLiteralExpression(parent) &&
      ts.isPropertyAccessExpression(parent.parent) &&
      (parent.parent.name.text === 'includes' || parent.parent.name.text === 'has') &&
      parent.parent.expression === parent
    ) {
      cur = parent;
      continue;
    }
    break;
  }
  const parent = cur.parent;
  if (parent === undefined) return false;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    return (
      parent.name.text === 'CANCELLED_INTERACTION_OPTION_ID' &&
      toPosix(relPath) === 'src/shared/interactionPolicy.ts'
    );
  }
  if (
    ts.isBinaryExpression(parent) &&
    (parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
      parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
  ) {
    return true;
  }
  if (ts.isCaseClause(parent) && parent.expression === cur) return true;
  if (
    ts.isPropertyAccessExpression(parent) &&
    (parent.name.text === 'includes' || parent.name.text === 'has') &&
    parent.expression === cur
  ) {
    return true;
  }
  if (ts.isCallExpression(parent)) {
    const callee = parent.expression;
    if (
      ts.isPropertyAccessExpression(callee) &&
      (callee.name.text === 'includes' || callee.name.text === 'has')
    ) {
      return parent.arguments.includes(cur);
    }
  }
  return false;
}

function collectFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'fixtures' || entry.name === '__fixtures__') continue;
      out.push(...collectFiles(full));
      continue;
    }
    if (!entry.name.endsWith('.ts')) continue;
    if (entry.name.endsWith('.d.ts')) continue;
    if (TEST_FILE_RE.test(entry.name)) continue;
    out.push(full);
  }
  return out;
}

/** `src/main/engine/**` 全部生产 `.ts`（含 lifecycle / ir helper；测试与 fixtures 除外）。 */
function collectEngineProductionFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'fixtures' || entry.name === '__fixtures__') continue;
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts')) continue;
      if (entry.name.endsWith('.d.ts')) continue;
      if (TEST_FILE_RE.test(entry.name)) continue;
      out.push(full);
    }
  };
  walk(join(root, 'src', 'main', 'engine'));
  return out.sort();
}

function isPipelineFile(relPath) {
  return toPosix(relPath) === 'src/main/engine/ir/engineSessionPipeline.ts';
}

/** `host.steerKernel ?? new SteerKernelController(...)`：生产注入 + 单测兜底，不是孤立台账。 */
function isInjectedSteerFallback(node) {
  const parent = node.parent;
  if (parent === undefined || !ts.isBinaryExpression(parent)) return false;
  if (parent.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken) return false;
  if (parent.right !== node) return false;
  const left = unwrap(parent.left);
  return ts.isPropertyAccessExpression(left) && left.name.text === 'steerKernel';
}

function collectCtorAliases(source) {
  const aliases = new Map();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (
        imported === 'QuestionKernelController' ||
        imported === 'QuestionFlowController' ||
        imported === 'SteerKernelController'
      ) {
        aliases.set(element.name.text, imported);
      }
    }
  }
  return aliases;
}

/** `new QuestionKernelController` / `new K6`（import 别名）统一解析成原始类名。 */
function resolveCtorName(expression, aliases) {
  const name = calleeName(expression);
  if (name === undefined) return undefined;
  if (ts.isIdentifier(expression)) return aliases.get(name) ?? name;
  return name;
}

function isPipelineQuestion(node) {
  const cur = unwrap(node);
  if (!ts.isPropertyAccessExpression(cur) || cur.name.text !== 'question') return false;
  const receiver = unwrap(cur.expression);
  if (ts.isIdentifier(receiver)) return receiver.text === 'pipeline';
  return ts.isPropertyAccessExpression(receiver) && receiver.name.text === 'pipeline';
}

function isInjectedKernelRef(node) {
  const cur = unwrap(node);
  return ts.isPropertyAccessExpression(cur) && cur.name.text === 'questionKernel';
}

/** 单个 `questionKernel:` 值的静态状态：valid / invalid / branch（分支表达式待合并）。 */
function kernelValueState(node) {
  const cur = unwrap(node);
  if (isPipelineQuestion(cur) || isInjectedKernelRef(cur)) return 'valid';
  if (ts.isConditionalExpression(cur)) {
    return kernelValueState(cur.whenTrue) === 'valid' && kernelValueState(cur.whenFalse) === 'valid'
      ? 'valid'
      : 'invalid';
  }
  if (
    ts.isBinaryExpression(cur) &&
    (cur.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      cur.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return kernelValueState(cur.left) === 'valid' && kernelValueState(cur.right) === 'valid'
      ? 'valid'
      : 'invalid';
  }
  return 'invalid';
}

function collectObjectLiteralEnv(source) {
  const env = new Map();
  const ambiguous = new Set();
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (node.initializer === undefined) {
        ambiguous.add(node.name.text);
      } else {
        const init = unwrap(node.initializer);
        if (ts.isObjectLiteralExpression(init) && !env.has(node.name.text)) {
          env.set(node.name.text, init);
        } else {
          ambiguous.add(node.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const name of ambiguous) env.delete(name);
  return env;
}

function spreadKernelState(node, env, visiting) {
  const cur = unwrap(node);
  if (ts.isObjectLiteralExpression(cur)) return objectKernelState(cur, env, visiting);
  if (!ts.isIdentifier(cur)) return 'unknown';
  if (visiting.has(cur.text)) return 'unknown';
  const target = env.get(cur.text);
  if (target === undefined) return 'unknown';
  visiting.add(cur.text);
  const state = objectKernelState(target, env, visiting);
  visiting.delete(cur.text);
  return state;
}

/**
 * 求值 QuestionFlowController 首参对象里 `questionKernel` 的最终状态。
 * `absent` = 从未声明；`unknown` = 有无法解析的 spread / 计算属性可能覆盖。
 */
function objectKernelState(objectLiteral, env, visiting = new Set()) {
  let state = 'absent';
  for (const prop of objectLiteral.properties) {
    if (ts.isPropertyAssignment(prop)) {
      if (ts.isComputedPropertyName(prop.name)) {
        state = 'unknown';
        continue;
      }
      if (propName(prop.name) === 'questionKernel') {
        state = kernelValueState(prop.initializer);
      }
      continue;
    }
    if (ts.isShorthandPropertyAssignment(prop)) {
      if (prop.name.text === 'questionKernel') state = 'valid';
      continue;
    }
    if (ts.isSpreadAssignment(prop)) {
      const spread = spreadKernelState(prop.expression, env, visiting);
      if (spread !== 'absent') state = spread;
      continue;
    }
    if (
      (ts.isMethodDeclaration(prop) || ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) &&
      propName(prop.name) === 'questionKernel'
    ) {
      state = 'invalid';
    }
  }
  return state;
}

/** K6 接线扫描：全 engine 面共用（引擎目录 + lifecycle/ir helper）。 */
export function scanK6Source(filePath, text, relPath = toPosix(filePath)) {
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const aliases = collectCtorAliases(source);
  const env = collectObjectLiteralEnv(source);
  const violations = [];
  const visit = (node) => {
    if (ts.isNewExpression(node)) {
      const ctor = resolveCtorName(node.expression, aliases);
      if (ctor === 'QuestionKernelController') {
        if (!isPipelineFile(relPath)) {
          violations.push({
            kind: 'k6-local-kernel',
            line: lineOf(source, node.getStart(source)),
            text: normalizeSource(node.getText(source)),
          });
        }
      } else if (ctor === 'SteerKernelController') {
        // K8 唯一装配点同样是 ir/engineSessionPipeline.ts；`host.steerKernel ?? new …`
        // 是「生产注入 + 单测兜底」形态，不算孤立台账。
        if (!isPipelineFile(relPath) && !isInjectedSteerFallback(node)) {
          violations.push({
            kind: 'steer-local-kernel',
            line: lineOf(source, node.getStart(source)),
            text: normalizeSource(node.getText(source)),
          });
        }
      } else if (ctor === 'QuestionFlowController') {
        const first = node.arguments?.[0];
        const state =
          first !== undefined && ts.isObjectLiteralExpression(unwrap(first))
            ? objectKernelState(unwrap(first), env)
            : 'unknown';
        if (state !== 'valid') {
          violations.push({
            kind: 'k6-flow-without-kernel',
            line: lineOf(source, node.getStart(source)),
            text: normalizeSource(node.getText(source)),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations.sort((a, b) => a.line - b.line);
}

function propName(node) {
  if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) return node.text;
  return undefined;
}

/**
 * G6 steer 单点写口：adapters 不得自己拼 `steer.confirmed` / `steer.cancelled`。
 *
 *   · `steer-raw-event`（零容忍）：EngineEvent 形状的 `type:` 字面量；
 *   · `steer-direct-emit`（棘轮）：canonical frame 的 `kind:` 字面量或
 *     `applyIntent/emitFrame/ingest` 直投 —— 存量适配器在 K8 迁移前先冻结，只减不增。
 *
 * 方言/解码文件按设计把 wire 映射成 canonical frame（`kind:`），不算旁路；宿主
 * 合成事件（session/steerLifecycleCoordinator）不在引擎目录扫描面内。
 */
export function scanSteerEmitSource(filePath, text) {
  if (isDialectFile(filePath)) return [];
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const violations = [];
  const steerKind = (node) => {
    const cur = unwrap(node);
    if (!ts.isObjectLiteralExpression(cur)) return undefined;
    for (const name of ['type', 'kind']) {
      const prop = findProperty(cur, name);
      if (prop === undefined) continue;
      const value = stringValue(prop.initializer);
      if (value === 'steer.confirmed' || value === 'steer.cancelled') {
        return { name, value };
      }
    }
    return undefined;
  };
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const hit = steerKind(node);
      if (hit !== undefined) {
        violations.push({
          kind: hit.name === 'type' ? 'steer-raw-event' : 'steer-direct-emit',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      }
    }
    if (ts.isCallExpression(node)) {
      const fn = calleeName(node.expression);
      if (fn === 'applyIntent' || fn === 'emitFrame' || fn === 'ingest') {
        const first = node.arguments[0];
        const hit = steerKind(first);
        if (hit !== undefined) {
          violations.push({
            kind: 'steer-direct-emit',
            line: lineOf(source, node.getStart(source)),
            text: normalizeSource(node.getText(source)),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations.sort((a, b) => a.line - b.line);
}

function findProperty(objectLiteral, name) {
  for (const prop of objectLiteral.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    if (propName(prop.name) === name) return prop;
  }
  return undefined;
}

function isStringLiteral(node) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

/** 去掉括号 / `as const` / 类型断言 / 非空断言，拿到真实表达式。 */
function unwrap(node) {
  let cur = node;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function stringValue(node) {
  const cur = unwrap(node);
  return isStringLiteral(cur) ? cur.text : undefined;
}

/** 初始化表达式是否直接/经三元/逻辑表达式携带终态字面量。 */
function hasTerminalLiteral(node) {
  const cur = unwrap(node);
  if (stringValue(cur) !== undefined && TERMINAL.has(stringValue(cur))) return true;
  if (ts.isConditionalExpression(cur)) {
    return hasTerminalLiteral(cur.whenTrue) || hasTerminalLiteral(cur.whenFalse);
  }
  if (ts.isBinaryExpression(cur)) {
    return hasTerminalLiteral(cur.left) || hasTerminalLiteral(cur.right);
  }
  return false;
}

/** `buildToolCard(...)` 与 `x.buildToolCard(...)` 都算同一构造器。 */
function calleeName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

/** `this.kernel.applyDecodeResult(...)` → `kernel`；元素访问同口径。 */
function applyDecodeReceiverName(expression) {
  let receiver;
  if (ts.isPropertyAccessExpression(expression) && expression.name.text === 'applyDecodeResult') {
    receiver = expression.expression;
  } else if (
    ts.isElementAccessExpression(expression) &&
    stringValue(expression.argumentExpression) === 'applyDecodeResult'
  ) {
    receiver = expression.expression;
  } else {
    return undefined;
  }
  const cur = unwrap(receiver);
  if (ts.isIdentifier(cur)) return cur.text;
  if (ts.isPropertyAccessExpression(cur)) return cur.name.text;
  return undefined;
}

function normalizeSource(text) {
  return text.replace(/\s+/gu, ' ').trim();
}

/** 扫描单个文件，返回旁路清单（不抛错，便于 selftest 直接喂源码）。 */
export function scanSource(filePath, text, extraIrKinds = DEFAULT_EXTRA_IR_FRAME_KINDS, relPath = toPosix(filePath)) {
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const inDialect = isDialectFile(filePath);
  const violations = [];
  const visit = (node) => {
    // 规则 1 / 4 / 5 / 6：裸生命周期事件字面量（tool.upsert 零容忍；turn.ended / session.status / 其余 IR_FRAME_KINDS 棘轮收敛）。
    if (ts.isObjectLiteralExpression(node)) {
      const typeProp = findProperty(node, 'type');
      const kindVal = typeProp ? stringValue(typeProp.initializer) : undefined;
      if (kindVal === 'tool.upsert') {
        violations.push({
          kind: 'raw-tool-upsert',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      } else if (kindVal === 'turn.ended') {
        violations.push({
          kind: 'raw-turn-ended',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      } else if (kindVal === 'session.status') {
        violations.push({
          kind: 'raw-session-status',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      } else if (kindVal !== undefined && extraIrKinds.has(kindVal)) {
        const isWireError = kindVal === 'error' && findProperty(node, 'source') === undefined;
        if (!isWireError) {
          violations.push({
            kind: 'raw-ir-event',
            line: lineOf(source, node.getStart(source)),
            text: normalizeSource(node.getText(source)),
          });
        }
      }
    }
    // 规则 2 & 3：
    //   · 规则 2（terminal-build）：buildToolCard 首参里直接给终态（含 as const / 三元 / &&）
    //   · 规则 3（raw-build-tool-card）：引擎子目录内直接调用 buildToolCard(...)（零基线，须走 ToolCardController / CanonicalLifecycleKernel）
    if (ts.isCallExpression(node)) {
      const fnName = calleeName(node.expression);
      const decodeReceiver = applyDecodeReceiverName(node.expression);
      if (decodeReceiver === 'kernel' || decodeReceiver === 'turnKernel') {
        violations.push({
          kind: 'kernel-apply-decode-result',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      }
      if (fnName === 'buildToolCard') {
        const first = node.arguments[0];
        const statusProp = first && ts.isObjectLiteralExpression(first) ? findProperty(first, 'status') : undefined;
        if (statusProp && hasTerminalLiteral(statusProp.initializer)) {
          violations.push({
            kind: 'terminal-build',
            line: lineOf(source, statusProp.getStart(source)),
            text: normalizeSource(node.getText(source)),
          });
        } else {
          violations.push({
            kind: 'raw-build-tool-card',
            line: lineOf(source, node.getStart(source)),
            text: normalizeSource(node.getText(source)),
          });
        }
      } else if (
        (fnName === 'record' && node.arguments.length >= 2 && stringValue(node.arguments[1]) === 'unknown-event') ||
        (fnName === 'ompAudit' && node.arguments.length >= 1 && stringValue(node.arguments[0]) === 'unknown-event')
      ) {
        // 规则 7：引擎子目录内不得直接 record(..., 'unknown-event', ...) 绕过 DialectFrameCatalog / reportProtocolIssue。
        violations.push({
          kind: 'raw-unknown-event-audit',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      } else if (fnName === 'ingest') {
        violations.push({
          kind: 'direct-kernel-ingest',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      } else if (
        !inDialect &&
        (fnName === 'asRecord' ||
          fnName === 'isRecord' ||
          (ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === 'JSON' &&
            fnName === 'parse'))
      ) {
        violations.push({
          kind: 'raw-wire-outside-dialect',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [
    ...violations,
    ...scanK6Source(filePath, text, relPath),
    ...scanSteerEmitSource(filePath, text),
  ].sort((a, b) => a.line - b.line);
}

/**
 * G6 交互终态单点写口：生产代码中的 `'__cancelled__'` 只允许常量定义与读取比较。
 *
 * 禁止的是「写口」：`answeredOptionId: '__cancelled__'`、`return '__cancelled__'`、
 * `resolve('__cancelled__')` 等任何会产出哨兵的裸字面量。合法读取上下文由
 * `isSentinelReadContext` 定义（`CANCELLED_INTERACTION_OPTION_ID` 定义、===/!== 比较、
 * switch case、includes/has 参数）。零基线，不允许新增豁免。
 */
export function scanSentinelSource(filePath, text, relPath = toPosix(filePath)) {
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const violations = [];
  const visit = (node) => {
    if (isStringLiteral(node) && node.text === '__cancelled__') {
      if (!isSentinelReadContext(node, relPath)) {
        violations.push({
          kind: 'cancelled-sentinel-write',
          line: lineOf(source, node.getStart(source)),
          text: normalizeSource(node.getText(source)),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations.sort((a, b) => a.line - b.line);
}

function lineOf(source, pos) {
  const { line } = source.getLineAndCharacterOfPosition(pos);
  return line + 1;
}

/** 读基线；缺失 = 空基线（零容忍存量）。 */
export function readBaseline(root) {
  try {
    const parsed = JSON.parse(readFileSync(join(root, BASELINE_FILE), 'utf8'));
    const files = parsed && typeof parsed.files === 'object' && parsed.files !== null ? parsed.files : {};
    return { version: 1, ...parsed, files };
  } catch {
    return { version: 1, files: {} };
  }
}

/** 扫描整个仓库，返回按文件聚合的计数与违规。 */
export function evaluate(root, baseline = readBaseline(root)) {
  const engines = listEngineDirs(root);
  const extraIrKinds = loadExtraIrFrameKinds(root);
  const authoritative = loadQuestionAuthoritativeEngines(root);
  const steerAckModes = loadSteerAckModes(root);
  const counts = new Map();
  const violations = [];
  const engineDirFiles = new Set();
  let scanned = 0;
  for (const engineDir of engines) {
    const engineId = engineDir.split(sep).pop();
    if (!authoritative.has(engineId)) {
      throw new Error(
        `[engine-lifecycle-guard] 引擎目录 ${toPosix(relative(root, engineDir))} 缺少 plugins/${engineId}.plugin.ts：K6 接线真值不可判定（fail-closed）`,
      );
    }
    const k6Authoritative = authoritative.get(engineId) === true;
    const steerAckMode = steerAckModes.get(engineId) ?? 'unsupported';
    let steerWired = false;
    for (const file of collectFiles(engineDir)) {
      scanned += 1;
      engineDirFiles.add(file);
      const rel = toPosix(relative(root, file));
      const text = readFileSync(file, 'utf8');
      if (STEER_WIRING_RE.test(text)) steerWired = true;
      const findings = scanSource(file, text, extraIrKinds, rel);
      const raw = findings.filter((item) => item.kind === 'raw-tool-upsert').length;
      const terminal = findings.filter((item) => item.kind === 'terminal-build').length;
      const rawBuild = findings.filter((item) => item.kind === 'raw-build-tool-card').length;
      const rawTurnEnded = findings.filter((item) => item.kind === 'raw-turn-ended').length;
      const rawSessionStatus = findings.filter((item) => item.kind === 'raw-session-status').length;
      const rawIrEvent = findings.filter((item) => item.kind === 'raw-ir-event').length;
      const rawUnknownEventAudit = findings.filter((item) => item.kind === 'raw-unknown-event-audit').length;
      const directIngest = findings.filter((item) => item.kind === 'direct-kernel-ingest').length;
      const rawWireRead = findings.filter((item) => item.kind === 'raw-wire-outside-dialect').length;
      const k6LocalKernel = findings.filter((item) => item.kind === 'k6-local-kernel').length;
      const k6FlowWithoutKernel = findings.filter((item) => item.kind === 'k6-flow-without-kernel').length;
      const steerLocalKernel = findings.filter((item) => item.kind === 'steer-local-kernel').length;
      const steerRawEvent = findings.filter((item) => item.kind === 'steer-raw-event').length;
      const steerDirectEmit = findings.filter((item) => item.kind === 'steer-direct-emit').length;
      const fingerprint = findings.length
        ? createHash('sha256')
            .update(findings.map((item) => item.text).sort().join('\n'))
            .digest('hex')
            .slice(0, 16)
        : '';
      const currentTotal =
        raw +
        terminal +
        rawBuild +
        rawTurnEnded +
        rawSessionStatus +
        rawIrEvent +
        rawUnknownEventAudit +
        directIngest +
        rawWireRead +
        k6LocalKernel +
        k6FlowWithoutKernel +
        steerLocalKernel +
        steerRawEvent +
        steerDirectEmit;
      if (currentTotal > 0) {
        counts.set(rel, {
          raw,
          terminal,
          rawBuild,
          rawTurnEnded,
          rawSessionStatus,
          rawIrEvent,
          rawUnknownEventAudit,
          directIngest,
          rawWireRead,
          k6LocalKernel,
          k6FlowWithoutKernel,
          steerLocalKernel,
          steerRawEvent,
          steerDirectEmit,
          fingerprint,
        });
      }
      if (raw > 0) {
        for (const finding of findings.filter((item) => item.kind === 'raw-tool-upsert')) {
          violations.push({ file: rel, ...finding, rule: 'raw-tool-upsert' });
        }
      }
      const allowed = baseline.files[rel] ?? {
        raw: 0,
        terminal: 0,
        rawBuild: 0,
        rawTurnEnded: 0,
        rawSessionStatus: 0,
        rawIrEvent: 0,
        rawUnknownEventAudit: 0,
        directIngest: 0,
        rawWireRead: 0,
        k6LocalKernel: 0,
        k6FlowWithoutKernel: 0,
        steerLocalKernel: 0,
        steerRawEvent: 0,
        steerDirectEmit: 0,
      };
      if (terminal > (allowed.terminal ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'terminal-build')) {
          violations.push({ file: rel, ...finding, rule: 'terminal-build' });
        }
      }
      if (rawBuild > (allowed.rawBuild ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'raw-build-tool-card')) {
          violations.push({ file: rel, ...finding, rule: 'raw-build-tool-card' });
        }
      }
      if (rawTurnEnded > (allowed.rawTurnEnded ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'raw-turn-ended')) {
          violations.push({ file: rel, ...finding, rule: 'raw-turn-ended' });
        }
      }
      if (rawSessionStatus > (allowed.rawSessionStatus ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'raw-session-status')) {
          violations.push({ file: rel, ...finding, rule: 'raw-session-status' });
        }
      }
      if (rawIrEvent > (allowed.rawIrEvent ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'raw-ir-event')) {
          violations.push({ file: rel, ...finding, rule: 'raw-ir-event' });
        }
      }
      if (rawUnknownEventAudit > (allowed.rawUnknownEventAudit ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'raw-unknown-event-audit')) {
          violations.push({ file: rel, ...finding, rule: 'raw-unknown-event-audit' });
        }
      }
      if (directIngest > (allowed.directIngest ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'direct-kernel-ingest')) {
          violations.push({ file: rel, ...finding, rule: 'direct-kernel-ingest' });
        }
      }
      if (rawWireRead > (allowed.rawWireRead ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'raw-wire-outside-dialect')) {
          violations.push({ file: rel, ...finding, rule: 'raw-wire-outside-dialect' });
        }
      }
      // G6 解码入口单点：引擎目录内不得直调 kernel / turnKernel.applyDecodeResult。
      for (const finding of findings.filter((item) => item.kind === 'kernel-apply-decode-result')) {
        violations.push({ file: rel, ...finding, rule: 'kernel-apply-decode-result', zeroTolerance: true });
      }
      // K6 接线：`new QuestionKernelController` 绝对零容忍（唯一装配点 = ir/engineSessionPipeline）。
      // flow 注入在 authoritative 引擎零容忍；非 authoritative 只许随基线棘轮收敛。
      for (const finding of findings.filter((item) => item.kind === 'k6-local-kernel')) {
        violations.push({ file: rel, ...finding, rule: 'k6-local-kernel', zeroTolerance: true });
      }
      if (k6Authoritative) {
        for (const finding of findings.filter((item) => item.kind === 'k6-flow-without-kernel')) {
          violations.push({ file: rel, ...finding, rule: 'k6-flow-without-kernel', zeroTolerance: true });
        }
      } else if (k6FlowWithoutKernel > (allowed.k6FlowWithoutKernel ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'k6-flow-without-kernel')) {
          violations.push({ file: rel, ...finding, rule: 'k6-flow-without-kernel' });
        }
      }
      // G6 steer：孤立 K8 台账 / 裸 EngineEvent 字面量零容忍；canonical kind
      // 直投（applyIntent/emitFrame）在迁移前按基线棘轮，只减不增。
      for (const finding of findings.filter((item) => item.kind === 'steer-local-kernel')) {
        violations.push({ file: rel, ...finding, rule: 'steer-local-kernel', zeroTolerance: true });
      }
      for (const finding of findings.filter((item) => item.kind === 'steer-raw-event')) {
        violations.push({ file: rel, ...finding, rule: 'steer-raw-event', zeroTolerance: true });
      }
      if (steerDirectEmit > (allowed.steerDirectEmit ?? 0)) {
        for (const finding of findings.filter((item) => item.kind === 'steer-direct-emit')) {
          violations.push({ file: rel, ...finding, rule: 'steer-direct-emit' });
        }
      }
      // 等量替换：计数相同但构造点指纹不同，说明用一处新旁路抵掉了一处旧旁路。
      const allowedTotal =
        (allowed.raw ?? 0) +
        (allowed.terminal ?? 0) +
        (allowed.rawBuild ?? 0) +
        (allowed.rawTurnEnded ?? 0) +
        (allowed.rawSessionStatus ?? 0) +
        (allowed.rawIrEvent ?? 0) +
        (allowed.rawUnknownEventAudit ?? 0) +
        (allowed.directIngest ?? 0) +
        (allowed.rawWireRead ?? 0) +
        (allowed.k6LocalKernel ?? 0) +
        (allowed.k6FlowWithoutKernel ?? 0) +
        (allowed.steerLocalKernel ?? 0) +
        (allowed.steerRawEvent ?? 0) +
        (allowed.steerDirectEmit ?? 0);
      if (
        allowedTotal === currentTotal &&
        allowed.fingerprint !== undefined &&
        allowed.fingerprint !== fingerprint &&
        currentTotal > 0
      ) {
        violations.push({ file: rel, line: 0, rule: 'site-drift' });
      }
    }
    // confirmable 引擎必须把确认/撤回接到 K8；迁移期允许用基线冻结「尚未接线」的
    // 存量引擎（只减不增），新增 confirmable 引擎未接线仍立即红。
    if (steerAckMode === 'confirmable' && !steerWired) {
      const relDir = `${toPosix(relative(root, engineDir))}/`;
      counts.set(relDir, {
        raw: 0,
        terminal: 0,
        rawBuild: 0,
        rawTurnEnded: 0,
        rawSessionStatus: 0,
        rawIrEvent: 0,
        rawUnknownEventAudit: 0,
        directIngest: 0,
        rawWireRead: 0,
        k6LocalKernel: 0,
        k6FlowWithoutKernel: 0,
        steerLocalKernel: 0,
        steerRawEvent: 0,
        steerDirectEmit: 0,
        steerUnwired: 1,
        fingerprint: '',
      });
      const allowedUnwired = baseline.files[relDir]?.steerUnwired ?? 0;
      if (allowedUnwired < 1) {
        violations.push({ file: relDir, line: 0, rule: 'steer-unwired' });
      }
    }
  }
  // K6 接线真值不只在「有 *Adapter.ts 的引擎目录」：lifecycle / ir helper 同样可能
  // 自行造核或构造未注入的 QuestionFlowController。共享 helper 没有引擎归属，
  // 一律零容忍，不进基线。
  let helperScanned = 0;
  for (const file of collectEngineProductionFiles(root)) {
    if (engineDirFiles.has(file)) continue;
    helperScanned += 1;
    const rel = toPosix(relative(root, file));
    const findings = scanK6Source(file, readFileSync(file, 'utf8'), rel);
    for (const finding of findings) {
      violations.push({ file: rel, ...finding, rule: finding.kind, zeroTolerance: true });
    }
  }
  // G6 交互终态单点写口：`'__cancelled__'` 裸写 / 异地同名定义零容忍（跨 src / mobile/src 生产代码）。
  let sentinelScanned = 0;
  for (const file of collectProductionFiles(root)) {
    sentinelScanned += 1;
    const rel = toPosix(relative(root, file));
    const findings = scanSentinelSource(file, readFileSync(file, 'utf8'), rel);
    for (const finding of findings) {
      violations.push({ file: rel, ...finding, rule: 'cancelled-sentinel-write', zeroTolerance: true });
    }
  }
  const tighten = [];
  for (const [file, count] of Object.entries(baseline.files)) {
    const current = counts.get(file) ?? {
      raw: 0,
      terminal: 0,
      rawBuild: 0,
      rawTurnEnded: 0,
      rawSessionStatus: 0,
      rawIrEvent: 0,
      rawUnknownEventAudit: 0,
      directIngest: 0,
      rawWireRead: 0,
      k6LocalKernel: 0,
      k6FlowWithoutKernel: 0,
      steerLocalKernel: 0,
      steerRawEvent: 0,
      steerDirectEmit: 0,
    };
    if (
      (count.raw ?? 0) > current.raw ||
      (count.terminal ?? 0) > current.terminal ||
      (count.rawBuild ?? 0) > current.rawBuild ||
      (count.rawTurnEnded ?? 0) > current.rawTurnEnded ||
      (count.rawSessionStatus ?? 0) > current.rawSessionStatus ||
      (count.rawIrEvent ?? 0) > current.rawIrEvent ||
      (count.rawUnknownEventAudit ?? 0) > current.rawUnknownEventAudit ||
      (count.directIngest ?? 0) > current.directIngest ||
      (count.rawWireRead ?? 0) > current.rawWireRead ||
      (count.k6LocalKernel ?? 0) > current.k6LocalKernel ||
      (count.k6FlowWithoutKernel ?? 0) > current.k6FlowWithoutKernel ||
      (count.steerLocalKernel ?? 0) > current.steerLocalKernel ||
      (count.steerRawEvent ?? 0) > current.steerRawEvent ||
      (count.steerDirectEmit ?? 0) > current.steerDirectEmit
    ) {
      tighten.push({ file, baseline: count, current });
    }
  }
  return { scanned, helperScanned, sentinelScanned, engines: engines.length, authoritativeEngines: [...authoritative].filter(([, v]) => v).map(([k]) => k), counts, violations, tighten };
}

export function formatReport(result) {
  if (result.scanned === 0) {
    return '[engine-lifecycle-guard] 违规：扫描面为空（引擎目录未发现，拒绝空转通过）';
  }
  if (result.violations.length === 0) {
    const tighten = result.tighten.length
      ? `\n  · 可收紧：${result.tighten.map((item) => item.file).join(', ')}`
      : '';
    const k6 = result.authoritativeEngines?.length
      ? `，K6 authoritative=${result.authoritativeEngines.join('/')}`
      : '';
    return `[engine-lifecycle-guard] OK：${result.engines} 个引擎 / ${result.scanned} 文件 + ${result.helperScanned ?? 0} 个 helper / ${result.sentinelScanned ?? 0} 个生产文件（取消哨兵）${k6}，无新增生命周期旁路。${tighten}`;
  }
  return [
    '[engine-lifecycle-guard] 违规：适配器绕过了生命周期内核（G6）',
    ...result.violations.map((item) => `  · ${item.file}:${item.line} [${item.rule}]`),
    '',
    '补救：',
    '  · 引擎内请走 ToolCardController / CanonicalLifecycleKernel / reportProtocolIssue，不得直调 buildToolCard(...)、裸拼 IR 事件或直调 unknown-event 审计；',
    '  · K6 只由 EngineSessionPipeline 装配：src/main/engine 全域不得 new QuestionKernelController（唯一装配点 ir/engineSessionPipeline.ts），QuestionFlowController 必须静态证明注入了 pipeline 的 questionKernel；',
    '  · K8 steer 台账同理：src/main/engine 全域不得 new SteerKernelController（唯一装配点 ir/engineSessionPipeline.ts）；confirmable 引擎必须接 pipeline.steer.*，不得自己 emit steer.confirmed / steer.cancelled；',
    '  · 解码结果只经 pipeline.applyDecodeResult / host.applyDecodeResult 消费，引擎目录不得直调 kernel / turnKernel.applyDecodeResult；',
    '  · 取消哨兵只许引用 @shared/interactionPolicy 的 CANCELLED_INTERACTION_OPTION_ID，不得手写 \'__cancelled__\' 字面量或异地定义同名常量；',
    '  · 确属无法归 registry 的合成卡，才用 --update-baseline --accept-increase 并写机制级理由。',
  ].join('\n');
}

export function writeBaseline(root, result, reason, options = {}) {
  const zeroTolerance = result.violations.filter(
    (item) =>
      item.rule === 'cancelled-sentinel-write' ||
      item.rule === 'k6-local-kernel' ||
      item.rule === 'kernel-apply-decode-result' ||
      item.rule === 'steer-local-kernel' ||
      item.rule === 'steer-raw-event' ||
      (item.rule === 'k6-flow-without-kernel' && item.zeroTolerance === true),
  );
  if (zeroTolerance.length > 0) {
    throw new Error(
      `零容忍违规不得写入基线：${zeroTolerance.map((item) => `${item.file}:${item.line} [${item.rule}]`).join(', ')}`,
    );
  }
  const previous = readBaseline(root);
  const files = {};
  for (const [file, count] of [...result.counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    files[file] = {
      raw: count.raw,
      terminal: count.terminal,
      ...(count.rawBuild ? { rawBuild: count.rawBuild } : {}),
      ...(count.rawTurnEnded ? { rawTurnEnded: count.rawTurnEnded } : {}),
      ...(count.rawSessionStatus ? { rawSessionStatus: count.rawSessionStatus } : {}),
      ...(count.rawIrEvent ? { rawIrEvent: count.rawIrEvent } : {}),
      ...(count.rawUnknownEventAudit ? { rawUnknownEventAudit: count.rawUnknownEventAudit } : {}),
      ...(count.directIngest ? { directIngest: count.directIngest } : {}),
      ...(count.rawWireRead ? { rawWireRead: count.rawWireRead } : {}),
      ...(count.k6LocalKernel ? { k6LocalKernel: count.k6LocalKernel } : {}),
      ...(count.k6FlowWithoutKernel ? { k6FlowWithoutKernel: count.k6FlowWithoutKernel } : {}),
      ...(count.steerLocalKernel ? { steerLocalKernel: count.steerLocalKernel } : {}),
      ...(count.steerRawEvent ? { steerRawEvent: count.steerRawEvent } : {}),
      ...(count.steerDirectEmit ? { steerDirectEmit: count.steerDirectEmit } : {}),
      ...(count.steerUnwired ? { steerUnwired: count.steerUnwired } : {}),
      fingerprint: count.fingerprint,
    };
  }
  // 棘轮只许收紧：已有基线里的文件计数不得上涨；空基线才允许首次 seed。
  const seeded = Object.keys(previous.files).length === 0;
  if (!seeded && options.allowIncrease !== true) {
    for (const [file, next] of Object.entries(files)) {
      const before = previous.files[file] ?? {
        raw: 0,
        terminal: 0,
        rawBuild: 0,
        rawTurnEnded: 0,
        rawSessionStatus: 0,
        rawIrEvent: 0,
        rawUnknownEventAudit: 0,
        directIngest: 0,
        rawWireRead: 0,
        k6LocalKernel: 0,
        k6FlowWithoutKernel: 0,
        steerLocalKernel: 0,
        steerRawEvent: 0,
        steerDirectEmit: 0,
        steerUnwired: 0,
      };
      const grew =
        next.raw > (before.raw ?? 0) ||
        next.terminal > (before.terminal ?? 0) ||
        (next.rawBuild ?? 0) > (before.rawBuild ?? 0) ||
        (next.rawTurnEnded ?? 0) > (before.rawTurnEnded ?? 0) ||
        (next.rawSessionStatus ?? 0) > (before.rawSessionStatus ?? 0) ||
        (next.rawIrEvent ?? 0) > (before.rawIrEvent ?? 0) ||
        (next.rawUnknownEventAudit ?? 0) > (before.rawUnknownEventAudit ?? 0) ||
        (next.directIngest ?? 0) > (before.directIngest ?? 0) ||
        (next.rawWireRead ?? 0) > (before.rawWireRead ?? 0) ||
        (next.k6LocalKernel ?? 0) > (before.k6LocalKernel ?? 0) ||
        (next.k6FlowWithoutKernel ?? 0) > (before.k6FlowWithoutKernel ?? 0) ||
        (next.steerLocalKernel ?? 0) > (before.steerLocalKernel ?? 0) ||
        (next.steerRawEvent ?? 0) > (before.steerRawEvent ?? 0) ||
        (next.steerDirectEmit ?? 0) > (before.steerDirectEmit ?? 0) ||
        (next.steerUnwired ?? 0) > (before.steerUnwired ?? 0);
      const nextTotal =
        next.raw +
        next.terminal +
        (next.rawBuild ?? 0) +
        (next.rawTurnEnded ?? 0) +
        (next.rawSessionStatus ?? 0) +
        (next.rawIrEvent ?? 0) +
        (next.rawUnknownEventAudit ?? 0) +
        (next.directIngest ?? 0) +
        (next.rawWireRead ?? 0) +
        (next.k6LocalKernel ?? 0) +
        (next.k6FlowWithoutKernel ?? 0) +
        (next.steerLocalKernel ?? 0) +
        (next.steerRawEvent ?? 0) +
        (next.steerDirectEmit ?? 0) +
        (next.steerUnwired ?? 0);
      const replaced =
        !grew &&
        nextTotal > 0 &&
        next.raw === (before.raw ?? 0) &&
        next.terminal === (before.terminal ?? 0) &&
        (next.rawBuild ?? 0) === (before.rawBuild ?? 0) &&
        (next.rawTurnEnded ?? 0) === (before.rawTurnEnded ?? 0) &&
        (next.rawSessionStatus ?? 0) === (before.rawSessionStatus ?? 0) &&
        (next.rawIrEvent ?? 0) === (before.rawIrEvent ?? 0) &&
        (next.rawUnknownEventAudit ?? 0) === (before.rawUnknownEventAudit ?? 0) &&
        (next.directIngest ?? 0) === (before.directIngest ?? 0) &&
        (next.rawWireRead ?? 0) === (before.rawWireRead ?? 0) &&
        (next.k6LocalKernel ?? 0) === (before.k6LocalKernel ?? 0) &&
        (next.k6FlowWithoutKernel ?? 0) === (before.k6FlowWithoutKernel ?? 0) &&
        (next.steerLocalKernel ?? 0) === (before.steerLocalKernel ?? 0) &&
        (next.steerRawEvent ?? 0) === (before.steerRawEvent ?? 0) &&
        (next.steerDirectEmit ?? 0) === (before.steerDirectEmit ?? 0) &&
        (next.steerUnwired ?? 0) === (before.steerUnwired ?? 0) &&
        before.fingerprint !== undefined &&
        before.fingerprint !== next.fingerprint;
      if (grew || replaced) {
        throw new Error(
          `基线只许收紧：${file}（${replaced ? '等量替换构造点' : '计数上涨'}）；新增旁路请先修代码，不许放宽基线`,
        );
      }
    }
  }
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString().slice(0, 10),
    reason,
    files,
  };
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, BASELINE_FILE), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}

// ------------------------------------------------------------------- selftest

function initTree() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-engine-lifecycle-'));
  const write = (rel, body) => {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body, 'utf8');
  };
  write('src/main/engine/fake/FakeAdapter.ts', 'export const a = 1;\n');
  write('src/main/engine/plugins/fake.plugin.ts', "export const profile = { kernels: { question: 'authoritative' } };\n");
  write('src/main/engine/toolCard.ts', 'export const b = 2;\n');
  write('README.md', 'seed\n');
  return { dir, write };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function runSelftest() {
  const { dir, write } = initTree();
  try {
    const adapter = 'src/main/engine/fake/FakeAdapter.ts';
    const evaluateNow = () => evaluate(dir, readBaseline(dir));

    // ① 裸 tool.upsert 事件 → 红（零容忍）。
    write(adapter, "export const e = { type: 'tool.upsert', toolCallId: 'x' };\n");
    let out = evaluateNow();
    assert(out.violations.some((v) => v.rule === 'raw-tool-upsert'), '裸 tool.upsert 必须红');

    // ② buildToolCard 直接终态 → 红（基线为空）。
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: 'completed' });\n");
    out = evaluateNow();
    assert(out.violations.some((v) => v.rule === 'terminal-build'), 'buildToolCard 直接终态必须红');

    // ③ 三元里的终态也算。
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: ok ? 'completed' : 'failed' });\n");
    out = evaluateNow();
    assert(out.violations.some((v) => v.rule === 'terminal-build'), '三元终态必须红');

    // ④ ToolCardController / kernel 正常路径 → 绿；直接调用非终态 buildToolCard → 红（raw-build-tool-card）。
    write(
      adapter,
      "toolCards.emitSettle({ turnId: 1, toolCallId: 'x', mode: 'patch', status: 'completed' });\n",
    );
    out = evaluateNow();
    assert(out.violations.length === 0, 'ToolCardController 路径必须绿');
    write(
      adapter,
      "const state = toolCards.settle('x', 1, { status: 'completed' });\nbuildToolCard({ turnId: 1, toolCallId: 'x', status: state.status });\n",
    );
    out = evaluateNow();
    assert(out.violations.some((v) => v.rule === 'raw-build-tool-card'), '非终态直调 buildToolCard 必须红（raw-build-tool-card）');
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: 'in_progress' });\n");
    out = evaluateNow();
    assert(out.violations.some((v) => v.rule === 'raw-build-tool-card'), '开卡直调 buildToolCard 必须红（raw-build-tool-card）');

    // ⑤ 测试文件与共享件不扫。
    write(adapter, 'export const a = 1;\n');
    write('src/main/engine/fake/FakeAdapter.test.ts', "const e = { type: 'tool.upsert' };\nbuildToolCard({ turnId: 1, toolCallId: 'x' });\n");
    write('src/main/engine/toolCard.ts', "const e = { type: 'tool.upsert' };\nbuildToolCard({ turnId: 1, toolCallId: 'x' });\n");
    out = evaluateNow();
    assert(out.violations.length === 0, '测试文件与共享件不得误报');

    // ⑥ 基线棘轮：冻结 1 处后新增第 2 处 → 红；回到 1 处 → 绿。
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: 'completed' });\n");
    writeBaseline(dir, evaluateNow(), 'selftest 冻结');
    write(
      adapter,
      "buildToolCard({ turnId: 1, toolCallId: 'x', status: 'completed' });\nbuildToolCard({ turnId: 2, toolCallId: 'y', status: 'failed' });\n",
    );
    out = evaluateNow();
    assert(out.violations.some((v) => v.rule === 'terminal-build'), '基线外新增旁路必须红');
    let refused = false;
    try {
      writeBaseline(dir, out, '试图放宽基线');
    } catch {
      refused = true;
    }
    assert(refused, '新增旁路时 update-baseline 必须拒绝（只许收紧）');
    writeBaseline(dir, out, '显式接受合成卡', { allowIncrease: true });
    assert(evaluateNow().violations.length === 0, '显式 accept-increase 后基线应覆盖新增旁路');
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: 'completed' });\n");
    writeBaseline(dir, evaluateNow(), '收紧回 1', { allowIncrease: true });
    out = evaluateNow();
    assert(out.violations.length === 0, '回到基线数量必须绿');

    // ⑦ 形态扩展：as const / && / 属性访问都要抓（先清基线，排除 site-drift 干扰）。
    rmSync(join(dir, BASELINE_FILE), { force: true });
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: 'completed' as const });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'terminal-build'), 'as const 终态必须红');
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: ok && 'completed' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'terminal-build'), '&& 终态必须红');
    write(adapter, "toolCard.buildToolCard({ turnId: 1, toolCallId: 'x', status: 'failed' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'terminal-build'), '属性访问 buildToolCard 必须红');

    // ⑧ 等量替换：构造点换了一个但数量不变 → 红（site-drift）。
    write(adapter, "buildToolCard({ turnId: 1, toolCallId: 'x', status: 'completed' });\n");
    writeBaseline(dir, evaluateNow(), 'selftest 站点指纹', { allowIncrease: true });
    write(adapter, "buildToolCard({ turnId: 9, toolCallId: 'z', status: 'failed' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'site-drift'), '等量替换构造点必须红');

    // ⑨ 减少 → 绿（只提示收紧）。
    write(adapter, 'export const a = 1;\n');
    out = evaluateNow();
    assert(out.violations.length === 0 && out.tighten.length === 1, '减少必须绿并提示收紧');

    // ⑩ 裸 turn.ended / session.status 事件字面量（绕过 CanonicalLifecycleKernel）→ 红。
    rmSync(join(dir, BASELINE_FILE), { force: true });
    write(adapter, "emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'raw-turn-ended'), '裸 turn.ended 必须红');
    write(adapter, "emit({ type: 'session.status', status: 'idle' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'raw-session-status'), '裸 session.status 必须红');

    // ⑪ 裸其余 IR_FRAME_KINDS 事件字面量 → 红；wire { type: 'error', streamId } 与 pipeline 解码入口 → 绿。
    write(adapter, "emit({ type: 'text.delta', turnId: 1, text: 'hi' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'raw-ir-event'), '裸 text.delta 必须红');
    write(adapter, "emit({ type: 'error', turnId: 1, source: 'provider', message: 'boom' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'raw-ir-event'), '裸 IR error 必须红');
    write(adapter, "const wire = { type: 'error', streamId: 's1', code: 'x' };\nthis.pipeline.applyDecodeResult(res);\n");
    assert(evaluateNow().violations.length === 0, 'wire 错误帧与 pipeline.applyDecodeResult 必须绿');

    // ⑫ 直接 compatAudit.record(..., 'unknown-event', ...) / ompAudit('unknown-event', ...) → 红；reportProtocolIssue → 绿。
    write(adapter, "compatAudit.record('fake', 'unknown-event', 'evt:x', {});\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'raw-unknown-event-audit'), '直调 unknown-event 审计必须红');
    write(adapter, "ompAudit('unknown-event', 'frame:x', {});\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'raw-unknown-event-audit'), 'ompAudit unknown-event 必须红');
    write(adapter, "reportProtocolIssue({ kind: 'unknown', engine: 'fake', detail: 'evt:x' });\n");
    assert(evaluateNow().violations.length === 0, 'reportProtocolIssue 必须绿');

    // ⑬ P1.2：direct-kernel-ingest 与 raw-wire-outside-dialect 棘轮。
    write(adapter, "kernel.ingest({ kind: 'text.delta', turnId: 1, text: 'ok' });\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'direct-kernel-ingest'), '直调 kernel.ingest 超基线必须红');
    write(adapter, "const r = asRecord(raw);\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'raw-wire-outside-dialect'), '方言目录外 asRecord 必须红');
    write(adapter, 'export const a = 1;\n');
    write('src/main/engine/fake/dialectInbound.ts', "const r = asRecord(JSON.parse('{}'));\n");
    assert(evaluateNow().violations.length === 0, '方言文件内读 raw 必须绿');

    // ⑭ G6 K6：authoritative 引擎目录内孤立 new K6 / 工厂造核 / import 别名 → 红，且不得进基线。
    rmSync(join(dir, BASELINE_FILE), { force: true });
    write(adapter, 'const q = new QuestionKernelController(profile, kernel);\n');
    assert(evaluateNow().violations.some((v) => v.rule === 'k6-local-kernel'), '孤立 new QuestionKernelController 必须红');
    let refusedK6 = false;
    try {
      writeBaseline(dir, evaluateNow(), '试图豁免孤立 K6');
    } catch {
      refusedK6 = true;
    }
    assert(refusedK6, 'authoritative K6 违规不得写入基线');
    write(adapter, 'function makeKernel() { return new QuestionKernelController(profile, kernel); }\n');
    assert(evaluateNow().violations.some((v) => v.rule === 'k6-local-kernel'), '工厂本地造核必须红');
    write(adapter, "import { QuestionKernelController as K6 } from '../ir';\nconst q = new K6(profile, kernel);\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'k6-local-kernel'), 'import 别名造核必须红');

    // ⑮ lifecycle / ir helper 也进扫描面：唯一允许的装配点是 ir/engineSessionPipeline.ts。
    write(adapter, 'export const a = 1;\n');
    write('src/main/engine/lifecycle/someHelper.ts', 'const q = new QuestionKernelController(profile, kernel);\n');
    assert(evaluateNow().violations.some((v) => v.rule === 'k6-local-kernel'), 'lifecycle helper 造核必须红');
    let refusedHelperKernel = false;
    try {
      writeBaseline(dir, evaluateNow(), '试图豁免 helper 造核');
    } catch {
      refusedHelperKernel = true;
    }
    assert(refusedHelperKernel, 'helper 造核零容忍不得写入基线');
    write('src/main/engine/lifecycle/someHelper.ts', 'const q = new QuestionFlowController({ emit: () => {} });\n');
    assert(
      evaluateNow().violations.some((v) => v.rule === 'k6-flow-without-kernel'),
      'lifecycle helper 未注入 K6 的 QuestionFlowController 必须红',
    );
    write('src/main/engine/lifecycle/someHelper.ts', 'export {};\n');
    write('src/main/engine/ir/engineSessionPipeline.ts', 'const q = new QuestionKernelController(this.profile.question, this.turnKernel, {});\n');
    assert(evaluateNow().violations.length === 0, 'ir/engineSessionPipeline.ts 是唯一允许的 K6 装配点');
    write('src/main/engine/ir/engineSessionPipeline.ts', 'export {};\n');

    // ⑯ QuestionFlowController 注入判据：缺属性 / undefined / null / 未知 spread 全红；
    //    合法 shorthand / host.questionKernel / 可静态证明的 spread 绿。
    write(adapter, 'const q = new QuestionFlowController({ emit: () => {} });\n');
    assert(
      evaluateNow().violations.some((v) => v.rule === 'k6-flow-without-kernel'),
      '未传 questionKernel 的 QuestionFlowController 必须红',
    );
    write(adapter, 'const q = new QuestionFlowController({ questionKernel: undefined });\n');
    assert(evaluateNow().violations.some((v) => v.rule === 'k6-flow-without-kernel'), 'questionKernel: undefined 必须红');
    write(adapter, 'const q = new QuestionFlowController({ questionKernel: null });\n');
    assert(evaluateNow().violations.some((v) => v.rule === 'k6-flow-without-kernel'), 'questionKernel: null 必须红');
    write(adapter, 'function build(questionKernel) { return new QuestionFlowController({ questionKernel }); }\n');
    assert(evaluateNow().violations.length === 0, '合法 shorthand 注入必须绿');
    write(adapter, 'const q = new QuestionFlowController({ questionKernel: host.questionKernel });\n');
    assert(evaluateNow().violations.length === 0, 'host.questionKernel 注入必须绿');
    write(
      adapter,
      'const base = { questionKernel: this.pipeline.question };\nconst q = new QuestionFlowController({ ...base, emit: () => {} });\n',
    );
    assert(evaluateNow().violations.length === 0, '可静态证明含 pipeline question 的 spread 必须绿');
    write(adapter, 'const q = new QuestionFlowController({ ...unknownOptions });\n');
    assert(evaluateNow().violations.some((v) => v.rule === 'k6-flow-without-kernel'), '未知 spread 必须红');
    write(adapter, 'const base = { questionKernel: undefined };\nconst q = new QuestionFlowController({ ...base });\n');
    assert(evaluateNow().violations.some((v) => v.rule === 'k6-flow-without-kernel'), 'spread 里的 undefined 注入必须红');
    write(adapter, 'const q = new QuestionFlowController({ questionKernel: this.localKernel });\n');
    assert(evaluateNow().violations.some((v) => v.rule === 'k6-flow-without-kernel'), '非 pipeline/host 表达式必须红');

    // ⑰ 正确注入 pipeline K6 + 合法 applyIntent → 绿（applyIntent 函数名不得误伤）。
    write(
      adapter,
      'const q = new QuestionFlowController({ questionKernel: pipeline.question, emit: () => {} });\nkernel.applyIntent({ kind: \'permission.resolved\', requestId: \'r1\' });\n',
    );
    assert(evaluateNow().violations.length === 0, '正确注入 pipeline K6 与 applyIntent 必须绿');

    // ⑱ 解码入口单点：kernel / turnKernel.applyDecodeResult 红；pipeline / host / 自身方法绿。
    write(adapter, "const wire = { type: 'error', streamId: 's1', code: 'x' };\nthis.kernel.applyDecodeResult(wire);\n");
    assert(
      evaluateNow().violations.some((v) => v.rule === 'kernel-apply-decode-result'),
      'this.kernel.applyDecodeResult 必须红',
    );
    write(adapter, "this.turnKernel.applyDecodeResult(wire);\n");
    assert(
      evaluateNow().violations.some((v) => v.rule === 'kernel-apply-decode-result'),
      'this.turnKernel.applyDecodeResult 必须红',
    );
    write(adapter, "kernel['applyDecodeResult'](wire);\n");
    assert(
      evaluateNow().violations.some((v) => v.rule === 'kernel-apply-decode-result'),
      'kernel[applyDecodeResult] 必须红',
    );
    write(adapter, 'this.pipeline.applyDecodeResult(wire);\n');
    assert(evaluateNow().violations.length === 0, 'pipeline.applyDecodeResult 必须绿');
    write(adapter, 'this.host.applyDecodeResult(wire);\n');
    assert(evaluateNow().violations.length === 0, 'host.applyDecodeResult 必须绿');
    write(adapter, 'this.applyDecodeResult(wire);\n');
    assert(evaluateNow().violations.length === 0, '适配器自身 applyDecodeResult 必须绿');

    // ⑲ 交互终态单点写口：裸写 → 红；定义只允许 src/shared/interactionPolicy.ts，异地同名定义也红。
    write('src/shared/interactionPolicy.ts', "export const CANCELLED_INTERACTION_OPTION_ID = '__cancelled__';\n");
    assert(evaluateNow().violations.length === 0, 'interactionPolicy 内的唯一常量定义必须绿');
    write('src/shared/someFold.ts', "export const m = { answeredOptionId: '__cancelled__' };\n");
    let out19 = evaluateNow();
    assert(
      out19.violations.some((v) => v.rule === 'cancelled-sentinel-write'),
      '手写取消哨兵写口必须红',
    );
    let refusedSentinel = false;
    try {
      writeBaseline(dir, out19, '试图豁免取消哨兵');
    } catch {
      refusedSentinel = true;
    }
    assert(refusedSentinel, '取消哨兵零容忍不得写入基线');
    write('src/shared/someFold.ts', "export const CANCELLED_INTERACTION_OPTION_ID = '__cancelled__';\n");
    assert(
      evaluateNow().violations.some((v) => v.rule === 'cancelled-sentinel-write'),
      '异地同名常量定义必须红',
    );
    write(
      'src/shared/someFold.ts',
      "import { CANCELLED_INTERACTION_OPTION_ID } from './interactionPolicy';\nexport const same = (id) => id === CANCELLED_INTERACTION_OPTION_ID;\nexport const list = [CANCELLED_INTERACTION_OPTION_ID].includes(id);\n",
    );
    out19 = evaluateNow();
    assert(out19.violations.length === 0, '读取比较 / includes 引用共享常量必须绿');
    const anchor = 'src/main/engine/fake/FakeAdapter.test.ts';
    write(anchor, "export const m = { answeredOptionId: '__cancelled__' };\n");
    out19 = evaluateNow();
    assert(out19.violations.length === 0, '测试文件不得算生产写口');

    // ⑳ 非 authoritative 引擎：flow 注入随基线棘轮；本地造核仍绝对零容忍。
    write('src/main/engine/plugins/fake.plugin.ts', "export const profile = { kernels: { question: 'legacy' } };\n");
    write(adapter, 'const q = new QuestionFlowController({ emit: () => {} });\n');
    let out20 = evaluateNow();
    assert(out20.violations.some((v) => v.rule === 'k6-flow-without-kernel'), '非 authoritative 零基线仍须红');
    writeBaseline(dir, out20, 'selftest legacy flow 棘轮');
    assert(evaluateNow().violations.length === 0, '非 authoritative flow 冻结基线后须绿');
    write('src/main/engine/plugins/fake.plugin.ts', "export const profile = { kernels: { question: 'authoritative' } };\n");
    out20 = evaluateNow();
    assert(out20.violations.some((v) => v.rule === 'k6-flow-without-kernel'), 'authoritative 引擎不得被基线豁免');
    write('src/main/engine/plugins/fake.plugin.ts', "export const profile = { kernels: { question: 'legacy' } };\n");
    write(adapter, 'const q = new QuestionKernelController(profile, kernel);\n');
    out20 = evaluateNow();
    assert(out20.violations.some((v) => v.rule === 'k6-local-kernel'), '非 authoritative 本地造核仍须红');
    let refusedLegacyKernel = false;
    try {
      writeBaseline(dir, out20, '试图豁免 legacy 本地造核');
    } catch {
      refusedLegacyKernel = true;
    }
    assert(refusedLegacyKernel, '本地造核零容忍不得写入基线');
    write('src/main/engine/plugins/fake.plugin.ts', "export const profile = { kernels: { question: 'authoritative' } };\n");
    rmSync(join(dir, BASELINE_FILE), { force: true });

    // ㉑ G6 steer：K8 唯一装配点 / confirmable 接线 / 裸事件单点写口。
    const pluginFile = 'src/main/engine/plugins/fake.plugin.ts';
    write(adapter, 'export const a = 1;\n');
    write(pluginFile, "export const profile = { kernels: { question: 'authoritative' }, steer: { ackMode: 'confirmable' } };\n");
    // 声明 confirmable 却没有 pipeline.steer 接线 → 红（零容忍，不得进基线）。
    let out21 = evaluateNow();
    assert(out21.violations.some((v) => v.rule === 'steer-unwired'), 'confirmable 引擎绕过 pipeline.steer 必须红');
    writeBaseline(dir, out21, 'steer G6 迁移基线（存量未接线冻结）', { allowIncrease: true });
    assert(evaluateNow().violations.length === 0, '冻结存量未接线基线后必须绿（只减不增）');
    write(adapter, 'this.pipeline.steer.confirm(messageId);\n');
    assert(evaluateNow().violations.length === 0, '接 pipeline.steer 后必须绿');
    // 新增 confirmable 引擎未接线：基线不得掩盖。
    write('src/main/engine/fake2/Fake2Adapter.ts', 'export const a = 1;\n');
    write('src/main/engine/plugins/fake2.plugin.ts', "export const profile = { kernels: { question: 'authoritative' }, steer: { ackMode: 'confirmable' } };\n");
    assert(
      evaluateNow().violations.some((v) => v.rule === 'steer-unwired' && v.file.includes('fake2')),
      '新增 confirmable 引擎未接线必须红（基线只覆盖存量）',
    );
    rmSync(join(dir, 'src', 'main', 'engine', 'fake2'), { recursive: true, force: true });
    rmSync(join(dir, 'src', 'main', 'engine', 'plugins', 'fake2.plugin.ts'), { force: true });

    // 孤立 SteerKernelController：引擎目录 / helper 都红，唯一装配点 pipeline 绿。
    write(adapter, 'const s = new SteerKernelController(profile.steer, turnKernel);\n');
    assert(evaluateNow().violations.some((v) => v.rule === 'steer-local-kernel'), '孤立 new SteerKernelController 必须红');
    write(adapter, "import { SteerKernelController as K8 } from '../ir';\nconst s = new K8(profile.steer, turnKernel);\n");
    assert(evaluateNow().violations.some((v) => v.rule === 'steer-local-kernel'), 'import 别名的 K8 造核必须红');
    write(adapter, 'const s = host.steerKernel ?? new SteerKernelController(profile.steer, turnKernel);\nthis.pipeline.steer.confirm(messageId);\n');
    assert(evaluateNow().violations.length === 0, 'host.steerKernel ?? new K8（生产注入 + 单测兜底）不得误报');
    write(adapter, 'export const a = 1;\nthis.pipeline.steer.confirm(messageId);\n');
    write('src/main/engine/lifecycle/steerHelper.ts', 'const s = new SteerKernelController(profile.steer, turnKernel);\n');
    assert(evaluateNow().violations.some((v) => v.rule === 'steer-local-kernel'), 'lifecycle helper 造 K8 必须红');
    write('src/main/engine/lifecycle/steerHelper.ts', "this.forward(sessionId, { type: 'steer.cancelled', messageId, reason: 'engine' });\n");
    assert(evaluateNow().violations.length === 0, '宿主合成 steer.cancelled（helper）不得误报');
    write('src/main/engine/ir/engineSessionPipeline.ts', 'this.steer = new SteerKernelController(this.profile.steer, this.turnKernel);\n');
    assert(evaluateNow().violations.length === 0, 'ir/engineSessionPipeline.ts 是唯一允许的 K8 装配点');
    write('src/main/engine/ir/engineSessionPipeline.ts', 'export {};\n');

    // 裸 EngineEvent 字面量：零容忍，不得进基线。
    write(adapter, "emit({ type: 'steer.confirmed', turnId: 1, messageId: 'm' });\n");
    out21 = evaluateNow();
    assert(out21.violations.some((v) => v.rule === 'steer-raw-event'), '裸 steer.confirmed EngineEvent 必须红');
    let refusedSteerRaw = false;
    try {
      writeBaseline(dir, out21, '试图豁免裸 steer 事件');
    } catch {
      refusedSteerRaw = true;
    }
    assert(refusedSteerRaw, 'steer-raw-event 零容忍不得写入基线');

    // canonical kind 直投：迁移前按基线棘轮；新增第 2 处必须红。
    write(adapter, "this.kernel.applyIntent({ kind: 'steer.confirmed', turnId: 1, messageId: 'm' });\nthis.pipeline.steer.confirm('m');\n");
    out21 = evaluateNow();
    assert(out21.violations.some((v) => v.rule === 'steer-direct-emit'), 'applyIntent 直投 steer.confirmed 必须红');
    writeBaseline(dir, out21, 'steer 直投迁移前冻结', { allowIncrease: true });
    assert(evaluateNow().violations.length === 0, 'steer 直投冻结基线后必须绿');
    write(
      adapter,
      "this.kernel.applyIntent({ kind: 'steer.confirmed', turnId: 1, messageId: 'm' });\nthis.kernel.applyIntent({ kind: 'steer.cancelled', messageId: 'm', reason: 'engine' });\nthis.pipeline.steer.confirm('m');\n",
    );
    assert(evaluateNow().violations.some((v) => v.rule === 'steer-direct-emit'), '基线外新增 steer 直投必须红');
    // 方言/解码文件把 wire 映射成 canonical frame 是合法路径，不得误报。
    write(adapter, 'export const a = 1;\nthis.pipeline.steer.confirm(messageId);\n');
    write('src/main/engine/fake/fakeWireDecoder.ts', "export function decode() { return { kind: 'steer.confirmed', turnId: 1, messageId: 'm' }; }\n");
    assert(evaluateNow().violations.length === 0, 'wire 解码器返回 canonical steer frame 不得误报');
    rmSync(join(dir, 'src', 'main', 'engine', 'fake', 'fakeWireDecoder.ts'), { force: true });
    // boundary-emulated / unsupported 不要求 pipeline.steer 接线。
    write(pluginFile, "export const profile = { kernels: { question: 'authoritative' }, steer: { ackMode: 'boundary-emulated' } };\n");
    write(adapter, 'export const a = 1;\n');
    assert(evaluateNow().violations.length === 0, 'boundary-emulated 引擎不要求 pipeline.steer 接线');
    write(pluginFile, "export const profile = { kernels: { question: 'authoritative' } };\n");
    rmSync(join(dir, BASELINE_FILE), { force: true });

    // ㉒ authoritative kernels 形状无法静态识别 → fail-closed 抛错，不静默降档。
    const plugin = 'src/main/engine/plugins/fake.plugin.ts';
    const expectThrow = (label) => {
      let threw = false;
      try {
        evaluateNow();
      } catch {
        threw = true;
      }
      assert(threw, `${label} 必须 fail-closed 抛错`);
    };
    write(plugin, 'const unknownModes = {};\nexport const profile = { kernels: unknownModes };\n');
    expectThrow('kernels 为变量');
    write(plugin, "export const profile = { kernels: { ...unknownModes, question: 'authoritative' } };\n");
    expectThrow('kernels 含未知 spread');
    write(plugin, "export const profile = { kernels: { question: someMode } };\n");
    expectThrow('question 非字符串字面量');
    write(plugin, "export const profile = { kernels: createAuthoritativeKernelModes(unknownOverrides) };\n");
    expectThrow('createAuthoritativeKernelModes 覆盖参数不可静态求值');
    write(plugin, "export const profile = { kernels: { question: 'authoritative' } };\n");

    // ㉒ 引擎目录缺少插件单源 → fail-closed（无法判定 K6 接线真值）。
    write('src/main/engine/ghost/GhostAdapter.ts', 'export const a = 1;\n');
    expectThrow('引擎目录缺少 plugin');
    rmSync(join(dir, 'src', 'main', 'engine', 'ghost'), { recursive: true, force: true });

    // ㉓ 空扫描面拒绝空转。
    write(adapter, 'export const a = 1;\n');
    write(anchor, 'export {};\n');
    rmSync(join(dir, 'src', 'main', 'engine', 'fake'), { recursive: true, force: true });
    out = evaluateNow();
    assert(out.scanned === 0, '扫描面为空时 scanned=0');

    console.log('engine-lifecycle-bypass-guard selftest：全部正/反例通过');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ----------------------------------------------------------------------- main

function parseArgs(argv) {
  const args = { json: false, selftest: false, root: undefined, updateBaseline: false, acceptIncrease: false, reason: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--json') args.json = true;
    else if (flag === '--selftest') args.selftest = true;
    else if (flag === '--root') args.root = argv[++i];
    else if (flag === '--update-baseline') args.updateBaseline = true;
    else if (flag === '--accept-increase') args.acceptIncrease = true;
    else if (flag === '--reason') {
      args.reason = argv[++i];
      if (args.reason === undefined || args.reason.startsWith('--')) throw new Error('--reason 需要理由');
    } else throw new Error(`未知参数：${flag}`);
  }
  if (args.updateBaseline && (args.reason ?? '').trim() === '') {
    throw new Error('--update-baseline 必须带 --reason <机制级理由>');
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.selftest) {
    runSelftest();
    return 0;
  }
  const root = resolve(args.root ?? ROOT);
  const result = evaluate(root);
  if (args.updateBaseline) {
    const payload = writeBaseline(root, result, String(args.reason).trim(), { allowIncrease: args.acceptIncrease });
    console.log(`[engine-lifecycle-guard] 基线已更新（${Object.keys(payload.files).length} 个文件）`);
    return 0;
  }
  if (result.scanned === 0) {
    console.error('[engine-lifecycle-guard] 扫描面为空：引擎目录未发现，拒绝空转通过');
    return 2;
  }
  if (args.json) console.log(JSON.stringify({ ...result, counts: Object.fromEntries(result.counts) }, null, 2));
  else console.log(formatReport(result));
  return result.violations.length > 0 ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`engine-lifecycle-guard: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}

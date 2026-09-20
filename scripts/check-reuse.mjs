#!/usr/bin/env node
/**
 * check-reuse — 跨端复用守门（防「改两处漏一处」的回抄与越界）。
 *
 * 与 hooks-guard.mjs 同模式：TypeScript AST 扫描、`文件:行` 报错、exit 1、`--selftest`。
 * 挂在既有 `npm run typecheck:web` 链路上（不新增 CI、不动构建配置）。
 *
 * 规则 R1（重复定义 denylist）：
 *   名单内的纯函数（时间/用量/路径/文本格式化）**只允许在 src/shared/ 定义一次**，
 *   src/main、src/renderer、mobile/src 里再次 `function X` / `const X = () => {}` 一律拦截。
 *   动机：这些符号历史上在两端各抄一份，改一处漏一处导致行为漂移。
 *   契约性分叉（两端刻意不同款）走 DIVERGENCE_ALLOWLIST，并在两端源码注释标记。
 *
 * 规则 R2（shared 纯净性）：
 *   src/shared/** 只允许 shared 内部相对依赖（+ 测试的 vitest），
 *   禁止 import react / react-dom / electron / zustand / DOM 与 node 内置，
 *   禁止直接碰 DOM 全局（document/window/localStorage/...）。
 *   动机：shared 是两端共用的非交互层，一旦引入平台依赖就会把双实例 /
 *   Node 专用 API 泄漏给另一端；这条是「只下沉非交互层」的机制兜底。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const PKG_ROOT = join(import.meta.dirname, '..');

/** 扫描根（TS/TSX 全量）：桌面主/渲染 + 手机端。 */
const SCAN_ROOTS = ['src', 'mobile/src'];
/** 唯一真源目录（相对仓库根，posix 分隔）。 */
const SHARED_DIR = 'src/shared';

/**
 * R1 denylist：这些符号的实现只允许出现在 src/shared/。
 * 名单随迁移梯队推进收紧 —— 加名字前先把全部副本切到共享实现。
 */
const REPEAT_DENYLIST = [
  // 时间 / 相对时间
  'timeAgo',
  'timeAgoHuman',
  'timeAgoLong',
  'countdown',
  'formatMtime',
  // 路径
  'baseName',
  // 用量 / 费用 / 数字
  'fmtInt',
  'fmtShort',
  'fmtCost',
  'fmtCostNative',
  'fmtMoney',
  'fmtK',
  'fmtTokens',
  'fmtCtxWindow',
  'fmtBytes',
  'formatFileSize',
  // 时长
  'fmtSeconds',
  'fmtElapsed',
  'fmtElapsedClock',
  'fmtDuration',
  'fmtDurationPadded',
  'fmtDurationShort',
  'fmtDurationUsage',
  'fmtDurationCron',
  'fmtDur',
  'formatElapsed',
  'fmtClock',
  // 图表几何
  'niceCeil',
  'fmtAxis',
  'smoothPath',
  'buildPoints',
  // 文本
  'escapeHtml',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'hasUnclosedFence',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'isFenceOnlyText',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'changesSignature',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'resolveVisibleChanges',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'planSignature',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'latestTurnId',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'planDismissKey',
  // 可见性谓词 / 围栏检测（shared 单源化后禁止再抄）
  'resolveVisiblePlan',
  // 审批/提问选项分类（shared 单源化）
  'KIND_MAIN',
  // 审批/提问选项分类（shared 单源化）
  'isRejectOption',
  // 审批/提问选项分类（shared 单源化）
  'isRejectKind',
  // 回合流构建 / 折叠 / 工具标签（shared 单源化）
  'buildStream',
  // 回合流构建 / 折叠 / 工具标签（shared 单源化）
  'foldFinishedTurns',
  // 回合流构建 / 折叠 / 工具标签（shared 单源化）
  'hasVisibleActivity',
  // 回合流构建 / 折叠 / 工具标签（shared 单源化）
  'toolLabel',
  // 代理间消息（SendMessage / ListAgents）行标签与明细的人话化（shared 单源化）
  'agentMessageView',
  'agentMessageDetail',
  // 引擎档位标签
  'effortLabel',
];

/**
 * R1 allowlist：契约性分叉（两端刻意不同款，**不**收敛）。
 * 每条都要有理由，且端内源码需带「刻意分叉」注释标记。
 */
const DIVERGENCE_ALLOWLIST = [
  {
    symbol: 'fmtEta',
    file: 'src/renderer/src/components/mission/cronNext.ts',
    reason: '桌面定时任务用紧凑款（3m / 2h）',
  },
  {
    symbol: 'fmtEta',
    file: 'mobile/src/components/cron/cronFmt.ts',
    reason: '手机端要用「3分钟」人话款（窄屏可读性）',
  },
];

/** R2：shared 里禁止出现的模块说明符（精确名 / 前缀）。 */
const FORBIDDEN_MODULE_PREFIXES = ['react', 'react-dom', 'electron', 'zustand', 'node:', '@shared'];
const FORBIDDEN_MODULES = new Set([
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  'electron',
  'zustand',
  'fs',
  'path',
  'os',
  'crypto',
  'child_process',
  'url',
  'util',
  'stream',
  'events',
  'buffer',
]);
/** R2：shared 里禁止触碰的 DOM 全局标识符。 */
const FORBIDDEN_GLOBALS = new Set([
  'document',
  'window',
  'localStorage',
  'sessionStorage',
  'navigator',
  'XMLHttpRequest',
  'HTMLElement',
  'HTMLDivElement',
  'getComputedStyle',
]);
/** R2：shared 内被豁免的模块说明符（单测依赖）。 */
const SHARED_IMPORT_ALLOWLIST = new Set(['vitest']);

const FILE_RE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

function walk(dir, acc) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === 'out') continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(full, acc);
    else if (FILE_RE.test(name)) acc.push(full);
  }
  return acc;
}

function scriptKindOf(file) {
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.ts$/.test(file)) return ts.ScriptKind.TS;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

/** 变量声明是否是「函数定义」（箭头 / 函数表达式）——纯值声明不算重定义。 */
function isFunctionInitializer(init) {
  return ts.isArrowFunction(init) || ts.isFunctionExpression(init);
}

/**
 * 纯函数式规则引擎：输入 [{ path, text }]（path 为仓库根相对 posix 路径），
 * 返回 `文件:行: 说明` 违规数组。CLI 与 --selftest 共用同一实现。
 */
export function checkSources(sources) {
  const violations = [];
  const allowed = (symbol, relPath) =>
    DIVERGENCE_ALLOWLIST.some((e) => e.symbol === symbol && e.file === relPath);

  for (const { path: relPath, text } of sources) {
    const sf = ts.createSourceFile(
      relPath,
      text,
      ts.ScriptTarget.Latest,
      /* setParentNodes */ true,
      scriptKindOf(relPath),
    );
    const at = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const inShared = relPath === SHARED_DIR || relPath.startsWith(`${SHARED_DIR}/`);

    const visit = (node) => {
      // ---- R1 重复定义
      if (!inShared) {
        if (ts.isFunctionDeclaration(node) && node.name && REPEAT_DENYLIST.includes(node.name.text)) {
          if (!allowed(node.name.text, relPath)) {
            violations.push(
              `${relPath}:${at(node)}: R1 重复定义 ${node.name.text}() — 唯一实现必须位于 ${SHARED_DIR}/`,
            );
          }
        } else if (ts.isVariableStatement(node)) {
          for (const d of node.declarationList.declarations) {
            if (!ts.isIdentifier(d.name) || !d.initializer) continue;
            if (!REPEAT_DENYLIST.includes(d.name.text)) continue;
            if (!isFunctionInitializer(d.initializer)) continue;
            if (allowed(d.name.text, relPath)) continue;
            violations.push(
              `${relPath}:${at(d)}: R1 重复定义 ${d.name.text}() — 唯一实现必须位于 ${SHARED_DIR}/`,
            );
          }
        }
      }

      // ---- R2 shared 纯净性
      if (inShared) {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
          const spec = node.moduleSpecifier;
          if (spec && ts.isStringLiteral(spec)) {
            const name = spec.text;
            const bare = !name.startsWith('.');
            const forbidden =
              FORBIDDEN_MODULES.has(name) ||
              FORBIDDEN_MODULE_PREFIXES.some((p) => name === p || name.startsWith(`${p}/`));
            if (forbidden) {
              violations.push(`${relPath}:${at(node)}: R2 shared 禁止依赖 \`${name}\`（只允许 shared 内部相对依赖）`);
            } else if (bare && !SHARED_IMPORT_ALLOWLIST.has(name)) {
              violations.push(`${relPath}:${at(node)}: R2 shared 禁止外部依赖 \`${name}\`（只允许 shared 内部相对依赖）`);
            }
          }
        }
        if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.has(node.text)) {
          const parent = node.parent;
          const isPropertyName =
            (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
            (ts.isPropertyAssignment(parent) && parent.name === node) ||
            (ts.isPropertySignature(parent) && parent.name === node);
          if (!isPropertyName) {
            violations.push(`${relPath}:${at(node)}: R2 shared 禁止直接使用平台全局 \`${node.text}\``);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return violations;
}

function loadSources() {
  const files = SCAN_ROOTS.flatMap((root) => {
    const abs = join(PKG_ROOT, root);
    try {
      statSync(abs);
    } catch {
      return [];
    }
    return walk(abs, []);
  });
  return files.map((f) => ({
    path: relative(PKG_ROOT, f).replace(/\\/g, '/'),
    text: readFileSync(f, 'utf8'),
  }));
}

/** --selftest：合成样本断言两条规则真的会拦（不依赖仓库内容）。 */
function selftest() {
  const bad = [
    { path: 'src/renderer/src/components/Fake.tsx', text: 'function fmtDuration(ms: number) { return `${ms}ms`; }\n' },
    { path: 'mobile/src/pages/Fake.ts', text: 'export const baseName = (p: string): string => p;\n' },
    { path: 'src/shared/fake.ts', text: "import react from 'react';\nexport const a = 1;\n" },
    { path: 'src/shared/fake2.ts', text: "import { readFileSync } from 'node:fs';\nexport const b = 2;\n" },
    { path: 'src/shared/fake3.ts', text: 'export function dom(): unknown { return document.body; }\n' },
  ];
  const good = [
    { path: 'src/shared/format.ts', text: "import type { X } from './types';\nexport function timeAgo(): string { return ''; }\n" },
    { path: 'src/renderer/src/components/Good.tsx', text: "import { timeAgo } from '@shared/format';\nexport const x = timeAgo();\n" },
    { path: 'mobile/src/components/Good.tsx', text: "import { timeAgo } from '@shared/format';\nexport const y = timeAgo;\n" },
    { path: 'src/shared/allow.ts', text: 'export const effortLabel = (x: string): string => x;\n' },
    { path: 'src/renderer/src/components/mission/cronNext.ts', text: 'export function fmtEta(ms: number): string { return `${ms}`; }\n' },
  ];

  const badViolations = checkSources(bad);
  const goodViolations = checkSources(good);
  const failures = [];
  if (badViolations.length !== bad.length) {
    failures.push(`合成违例应命中 ${bad.length} 条，实际 ${badViolations.length} 条：\n${badViolations.join('\n')}`);
  }
  if (goodViolations.length) failures.push(`合成正例不应报错：\n${goodViolations.join('\n')}`);
  if (failures.length) {
    console.error('check-reuse --selftest: FAIL');
    for (const f of failures) console.error(`  ${f}`);
    process.exit(1);
  }
  console.log(`check-reuse --selftest: OK（${badViolations.length} 条违例全部命中 / ${good.length} 条正例无误报）`);
}

const isMain = process.argv[1] && process.argv[1].endsWith('check-reuse.mjs');
if (isMain) {
  if (process.argv.includes('--selftest')) {
    selftest();
  } else {
    const sources = loadSources();
    const violations = checkSources(sources);
    if (violations.length) {
      console.error(`check-reuse: 发现 ${violations.length} 处复用违规：`);
      for (const v of violations) console.error(`  ${v}`);
      process.exit(1);
    }
    console.log(`check-reuse: OK（${sources.length} 个文件 / R1 ${REPEAT_DENYLIST.length} 个符号 / R2 shared 纯净性）`);
  }
}

/**
 * stream 内核依赖方向守卫（设计 §3.5）。
 *
 * 桌面流内核 `src/renderer/src/components/stream/**` 是「无宿主」层：只做分派与
 * 纯表现，**不得** import 宿主组件（`MessageItem` / `MessageList` /
 * `SubagentTranscript` / `ExecTranscriptModalHost`）、全局 store（`chatStore` /
 * `execTranscriptStore`）或路由。跨层依赖一律走 props/插槽，否则内核会重新长出
 * 对会话流与单槽弹窗宿主的耦合，抽取就白做了。
 *
 * 为什么用 vitest 用例而不是新门禁脚本：契约 205 要求新门禁带 `--selftest` 并接进
 * `run-gates`，而 `scripts/check-reuse.mjs` 已明写「再加一类判据应拆独立脚本」。
 * 本设计不默认走那条路，先用一条可失败的单测把边界钉住（设计 §3.5 原文）。
 *
 * 能红自检（2026-10-23 实测记录）：在 `stream/ToolRow.tsx` 顶部加一行
 * `import { openExecTranscript } from '../../store/execTranscriptStore';` →
 * 本文件「内核不依赖宿主组件」用例红；删除后复绿。
 *
 * 覆盖面：递归扫描 `stream/**` 下全部 `.ts`/`.tsx`（跳过同目录 `*.test.*` ——
 * 用例不是内核产物，允许直接渲染真实叶子做断言），逐条 import / re-export /
 * 动态 import 都要过判据；未登记的包与相对模块同样判违规（白名单是显式的）。
 *
 * **宿主叶子例外（设计 §4.2 B10 / R15）**：`stream/leaves/*` 是「宿主叶子」而不是
 * 无宿主内核 —— 它们按原签名携带 store / hooks / 端内组件依赖（`ToolImages` 的
 * `chatStore`、`ShellCard` 的 `useCopyFeedback`、`ThinkingBlock` 的
 * `ThinkingRevealWindow`）。抽它们出来的唯一目的是让 `SubagentTranscript` /
 * `TranscriptItem` 不再 import `MessageItem`。故叶子走**更窄**的判据：允许宿主
 * 依赖与任意相对模块，但**仍禁止** import 壳模块（`MessageItem` / `MessageList` /
 * `SubagentTranscript` / `ExecTranscriptModalHost`）—— 否则环照旧。两条判据各自
 * 有「能红」自检，叶子放行不等于内核放行。
 *
 * **R18 收口**：`UserBubble` / `MdCode` 已搬到 `stream/leaves/*`（宿主依赖随行），
 * `SubagentTranscript` 直接 import 叶子、不再经 `MessageItem` —— `MessageItem ↔
 * SubagentTranscript` 的 ESM 环已彻底解除。叶子判据同时覆盖这两个新叶子：
 * 它们可以依赖 chatStore / undo / selections，但**仍不得** import 壳模块。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const STREAM_DIR = resolve(ROOT, 'src/renderer/src/components/stream');

/** 内核禁止依赖的宿主模块（按解析后的模块基名匹配，路径深浅无关）。 */
const FORBIDDEN_MODULES = new Set([
  'MessageItem',
  'MessageList',
  'SubagentTranscript',
  'ExecTranscriptModalHost',
  'execTranscriptStore',
  'chatStore',
]);

/** 宿主叶子目录（设计 §4.2 B10）：叶子允许宿主依赖，但不许把壳 import 回来。 */
const LEAVES_DIR = resolve(STREAM_DIR, 'leaves');

/** 叶子禁止依赖的壳模块 —— import 它们等于把 R15 刚拆掉的环重新长出来。 */
const FORBIDDEN_SHELL_MODULES = new Set([
  'MessageItem',
  'MessageList',
  'SubagentTranscript',
  'ExecTranscriptModalHost',
]);

/** 内核禁止依赖的路由包（内核不参与导航）。 */
const FORBIDDEN_PACKAGES = new Set(['react-router', 'react-router-dom']);

/** 内核允许的第三方包：纯表现内核只用这两个。 */
const ALLOWED_PACKAGES = new Set(['react', 'react/jsx-runtime', 'lucide-react']);

/** 内核允许的跨端共享层别名（依赖方向：stream → shared-ui → shared）。 */
const ALLOWED_PREFIXES = ['@shared/', '@shared-ui/'];

/** 内核允许的端内相对依赖：解析成绝对路径比较，与写法深浅无关。
 *  `RowIconSlot` 是 Step 4 的 shared-ui 薄包装器；`MdRender` 是 markdown 唯一壳
 *  （契约 277）；`useStickToBottom` 是桌面贴底唯一实现（契约 221）。 */
const ALLOWED_RELATIVE_TARGETS = new Set(
  ['../Tip', '../RowIconSlot', '../MdRender', '../brand', '../ThinkingRevealWindow', '../../i18n', '../../hooks/useStickToBottom'].map((p) =>
    resolve(STREAM_DIR, p),
  ),
);

/** 递归收集内核文件（跳过 `*.test.*`）。 */
function kernelFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      kernelFiles(join(dir, entry.name), out);
      continue;
    }
    if (!/\.(ts|tsx)$/.test(entry.name)) continue;
    if (/\.test\.(ts|tsx)$/.test(entry.name)) continue;
    out.push(join(dir, entry.name));
  }
  return out;
}

/** 源码里出现的模块说明符：`import ... from` / `export ... from` / 副作用 import /
 *  动态 import。 */
function importSpecifiers(src: string): string[] {
  const specs = new Set<string>();
  for (const re of [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /^\s*import\s+['"]([^'"]+)['"]/gm,
  ]) {
    for (const m of src.matchAll(re)) specs.add(m[1]!);
  }
  return [...specs];
}

/** 单条依赖判据：返回违规说明，`undefined` 即合规。 */
function violationOf(spec: string, file: string): string | undefined {
  if (!spec.startsWith('.')) {
    const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]!;
    if (FORBIDDEN_PACKAGES.has(pkg)) return `${file} 依赖了路由包 ${spec}`;
    if (ALLOWED_PACKAGES.has(spec) || ALLOWED_PREFIXES.some((p) => spec.startsWith(p))) return undefined;
    return `${file} 依赖了未登记的包 ${spec}`;
  }
  const target = resolve(dirname(file), spec);
  if (FORBIDDEN_MODULES.has(basename(target))) return `${file} 依赖了宿主模块 ${spec}`;
  if (target === STREAM_DIR || target.startsWith(STREAM_DIR + sep)) {
    // 内核只能经 props/插槽接收宿主叶子；直接 import leaves 会把叶子的
    // chatStore / i18n / DOM 依赖重新带回内核（依赖方向倒置）。
    if (target.startsWith(LEAVES_DIR + sep)) return `${file} 依赖了宿主叶子 ${spec}（内核只能经插槽接收）`;
    return undefined;
  }
  if (ALLOWED_RELATIVE_TARGETS.has(target)) return undefined;
  return `${file} 依赖了未登记的相对模块 ${spec}`;
}

/** 宿主叶子的窄判据：只拦「壳模块」与路由包，其余宿主依赖放行（见文件头）。 */
function leafViolationOf(spec: string, file: string): string | undefined {
  if (!spec.startsWith('.')) {
    const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]!;
    return FORBIDDEN_PACKAGES.has(pkg) ? `${file} 依赖了路由包 ${spec}` : undefined;
  }
  const target = resolve(dirname(file), spec);
  if (FORBIDDEN_SHELL_MODULES.has(basename(target))) return `${file} 依赖了壳模块 ${spec}（环会重新长出）`;
  return undefined;
}

function isLeaf(file: string): boolean {
  return file.startsWith(LEAVES_DIR + sep);
}

const allFiles = kernelFiles(STREAM_DIR);
const files = allFiles.filter((f) => !isLeaf(f));
const leafFiles = allFiles.filter(isLeaf);
const imports = files.flatMap((file) =>
  importSpecifiers(readFileSync(file, 'utf8')).map((spec) => ({ file, spec })),
);
const leafImports = leafFiles.flatMap((file) =>
  importSpecifiers(readFileSync(file, 'utf8')).map((spec) => ({ file, spec })),
);
const violations = imports
  .map(({ file, spec }) => violationOf(spec, file))
  .filter((v): v is string => v !== undefined);
const leafViolations = leafImports
  .map(({ file, spec }) => leafViolationOf(spec, file))
  .filter((v): v is string => v !== undefined);

describe('stream 内核依赖方向（设计 §3.5）', () => {
  it('扫描覆盖面：stream/** 递归覆盖（内核 + 宿主叶子），import 逐条进入判据', () => {
    // 只锁「当前已存在的内核文件」，后续步骤新增文件不需要改这里。
    expect(files.map((f) => basename(f))).toEqual(expect.arrayContaining(['TailWindowed.tsx', 'ToolRow.tsx']));
    // R15 的叶子必须真的被扫到（否则「叶子不 import 壳」是一句空话）。
    expect(leafFiles.map((f) => basename(f))).toEqual(
      expect.arrayContaining(['Collapsible.tsx', 'ThinkingBlock.tsx', 'ToolLine.tsx', 'SnapshotRun.tsx', 'ShellCard.tsx', 'ToolImages.tsx']),
    );
    expect(imports.length).toBeGreaterThan(0);
    expect(leafImports.length).toBeGreaterThan(0);
  });

  it('内核不依赖宿主组件 / 全局 store / 路由', () => {
    expect(violations).toEqual([]);
  });

  it('宿主叶子不依赖壳模块 / 路由（宿主依赖本身放行）', () => {
    expect(leafViolations).toEqual([]);
  });

  it('判据自检：宿主 import 必须被判红，合法 import 必须放行', () => {
    const toolRow = join(STREAM_DIR, 'ToolRow.tsx');
    /** 走与扫描同一条正则，再交给判据 —— 样本写成真实 import 行。 */
    const check = (line: string, file = toolRow): string | undefined => violationOf(importSpecifiers(line)[0]!, file);
    // 反例：设计 §3.5 的「能红」样本，逐字取自本次自检。
    expect(check("import { openExecTranscript } from '../../store/execTranscriptStore';")).toContain('宿主模块');
    expect(check("import MessageItem from '../MessageItem';")).toContain('宿主模块');
    expect(check("import { useNavigate } from 'react-router-dom';")).toContain('路由包');
    // 正例：共享层、内核内部与白名单内的端内依赖。
    expect(check("import type { CollapsedRow } from '@shared/turnFold';")).toBeUndefined();
    expect(check("import { TailWindowed } from './TailWindowed';")).toBeUndefined();
    expect(check("import { useT } from '../../i18n';")).toBeUndefined();
  });

  it('叶子判据自检：壳 import 必须判红，宿主 store / hooks / 组件放行', () => {
    const shellCard = join(LEAVES_DIR, 'ShellCard.tsx');
    const checkLeaf = (line: string): string | undefined => leafViolationOf(importSpecifiers(line)[0]!, shellCard);
    // 反例：叶子把壳 import 回来 → 环复原，必须红。
    expect(checkLeaf("import { MdCode } from '../MessageItem';")).toContain('壳模块');
    expect(checkLeaf("import { SubagentStats } from '../SubagentTranscript';")).toContain('壳模块');
    expect(checkLeaf("import { useNavigate } from 'react-router-dom';")).toContain('路由包');
    // 正例：叶子的宿主依赖（设计 §4.2 B10 的原签名依赖）必须放行。
    expect(checkLeaf("import { useChatStore } from '../../../store/chatStore';")).toBeUndefined();
    expect(checkLeaf("import { useCopyFeedback } from '../../../hooks/useCopyFeedback';")).toBeUndefined();
    expect(checkLeaf("import { Collapsible } from './Collapsible';")).toBeUndefined();
  });
});

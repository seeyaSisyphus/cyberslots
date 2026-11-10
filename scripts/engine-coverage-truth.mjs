#!/usr/bin/env node
/**
 * engine-coverage-truth — conformance 面覆盖的**独立**真实性核对（只读）。
 *
 * ## 为什么需要它（与 capability.conformance.test.ts 的分工）
 *
 * 该测试里每个能力面都会声明一份 `covered` 清单，再由 `assertFaceCoverage` 宣称
 * 「这些引擎在本面有探针」。它自己的取证是 `it('<engine>：…')` 标题。问题是：
 *
 *   · 标题写成 `it('antigravity：负锚点——…')` 时，**负锚点也会被算成 positive** ——
 *     「声明 native、实际只验了不发射」的假绿；
 *   · `it.skip` / `it.todo` 即使标题像 positive 也不得算覆盖（本脚本排除）；
 *   · 取证逻辑与被测声明在同一个文件里，测试自己腐烂时没有第二双眼睛。
 *
 * 本脚本用**独立解析器**只读这两份文件（不编辑它们）：
 *
 *   · `capability.conformance.test.ts` —— 面声明与 `assertFaceCoverage` 调用；
 *   · `capability.anchors.test.ts`     —— 逐引擎的 `<engine>.<face>：…` 锚点。
 *
 * 逐面核对：`covered` 里（扣除 knownGaps）的每个引擎都必须在**任一文件**里有一条
 * **真 positive** 用例；标题含「负锚点 / negative」或在 skip/todo 中的一律不计入。
 *
 * ## 为什么必须跨文件
 *
 * `turnEnvelope` 的 antigravity positive 在 anchors（`antigravity.turnEnvelope：…`），
 * conformance 里只有负锚点。只看单文件会把它误报成缺口；反过来只看 anchors 又会让
 * 「面声明与覆盖清单」失去核对对象。两份都读才是完整取证。
 *
 * ## 已知缺口
 *
 * `KNOWN_NEGATIVE_ONLY` 是**人工确认过的存量负锚点假绿**（不是允许新增的豁免）。
 * 每个条目必须在该面**同时存在负锚点**才被承认 —— 没有负锚点的条目不是「缺口」，
 * 而是凭空豁免，直接红。补上 positive 用例后应删除对应项（脚本会打印「可移除」）。
 * 新增的面/引擎不在本清单内却只有负锚点 → 直接红。
 *
 * ## 面地板
 *
 * `FACE_FLOOR` 固定 7 个能力面。删掉任意一个 `assertFaceCoverage` 调用、把面名
 * 改成不存在的字面量、或同一面登记两次，都必须红 —— 否则「少一个面」会静默通过。
 *
 * ## 外部测试本体的负锚点口径（2026-11-10 已修）
 *
 * `capability.conformance.test.ts` 的 `enginesTestedInFace()` 曾把标题里的「负锚点」
 * 也算成 positive；该实现已改为排除 `负锚点|negative`，并补了 antigravity 的
 * turnEnvelope positive 用例。本门禁仍**独立解析**同一口径（只认真正的 positive），
 * 不依赖被测文件的自述，作为双保险。
 *
 * ## 命令
 *
 *   node scripts/engine-coverage-truth.mjs
 *   node scripts/engine-coverage-truth.mjs --selftest
 *   node scripts/engine-coverage-truth.mjs --source <conformance-file> --anchors <file>
 *
 * 退出码：0 = 无新增负锚点假绿；1 = 存在；2 = 用法/解析错误。
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
export const CONFORMANCE_SOURCE = join(
  ROOT,
  'test',
  'conformance',
  'capability.conformance.test.ts',
);
export const ANCHORS_SOURCE = join(
  ROOT,
  'test',
  'conformance',
  'capability.anchors.test.ts',
);
/** 兼容旧 CLI 的默认值：主 conformance 文件。 */
export const DEFAULT_SOURCE = CONFORMANCE_SOURCE;

/**
 * 能力面地板：固定 7 面。删面、改名、重复登记都必须红。
 * 新增面时先改这里，再补 conformance 声明与覆盖清单。
 */
export const FACE_FLOOR = Object.freeze([
  'usageMetering',
  'backgroundLedger',
  'compact',
  'askUserForm',
  'thinkingTier',
  'planStream',
  'turnEnvelope',
]);

/**
 * 已确认的存量缺口（face + engine）：该面目前**只有**负锚点用例。
 * 只允许删除：补 positive 后脚本会提示可移除；新增缺口不在本清单内一律红。
 *
 * 当前为空：turnEnvelope/antigravity 的 positive 已存在于 anchors
 * （`antigravity.turnEnvelope：prompt 结束后…`），跨文件计数后不再是缺口。
 */
export const KNOWN_NEGATIVE_ONLY = Object.freeze([]);

/** 外部测试本体把负锚点标题计入 tested 的取证问题（不修改该文件，只报告）。 */
export const EXTERNAL_NEGATIVE_COUNT_NOTE =
  'capability.conformance.test.ts 的 enginesTestedInFace() 已排除「负锚点」标题（2026-11-10 修）；' +
  '本门禁仍独立解析、不计 negative，两边口径一致。';

/** 标题里的负锚点标记：命中的用例不构成 positive 覆盖。 */
const NEGATIVE_TITLE_RE = /负锚点|negative/iu;
/** 面覆盖调用：`assertFaceCoverage('<face>', covered[, knownGaps])`。 */
const FACE_CALL_RE = /assertFaceCoverage\(\s*(['"])([^'"]+)\1/gu;
/** `it(...)` / `it.skip(...)` / `it.todo(...)` / `it.failing(...)` 的标题。 */
const IT_TITLE_RE = /it(?:\.(skip|todo|failing))?\(\s*(['"`])([^'"`\n]+)\2/gu;
/** anchors 标题：`<engine>.<face>：…`（也允许 `<engine>.<face> 负锚点：…`）。 */
const ANCHOR_TITLE_RE = /^([a-z][\w-]*)\.([A-Za-z][\w-]*)(?=[：\s])/u;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** 从 `from` 处的 `(` 起做括号配对，返回闭括号下标（忽略字符串里的括号）。 */
function matchingParen(source, openIndex) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 解析 `[ 'a', 'b' ]` 字面量里的引擎名；非字面量返回 null。 */
function parseArrayLiteral(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  return [...trimmed.matchAll(/(['"])([A-Za-z][\w-]*)\1/gu)].map((match) => match[2]);
}

/** 取 `assertFaceCoverage` 调用所在 `it(...)` 块（允许 `it` 位于文件首行）。 */
function enclosingItBlock(source, callIndex) {
  const atNewline = source.lastIndexOf('\n  it(', callIndex);
  const start = atNewline >= 0 ? atNewline + 1 : source.startsWith('  it(') ? 0 : -1;
  if (start < 0) return '';
  const end = source.indexOf('\n  });', callIndex);
  return source.slice(start, end < 0 ? source.length : end);
}

/** 取调用所在顶层 `describe(...)` 块（用于收标题；允许 `describe` 位于文件首行）。 */
function enclosingDescribeBlock(source, callIndex) {
  const atNewline = source.lastIndexOf('\ndescribe(', callIndex);
  const start = atNewline >= 0 ? atNewline + 1 : source.startsWith('describe(') ? 0 : -1;
  if (start < 0) return '';
  const end = source.indexOf('\n});', callIndex);
  return source.slice(start, end < 0 ? source.length : end);
}

/** 读某 `it` 块里 `const covered... = [...]` 的引擎清单。 */
function parseCovered(block, variable = 'covered') {
  const re = new RegExp(
    `const\\s+${escapeRegExp(variable)}\\b[^=]*=\\s*(\\[[\\s\\S]*?\\])`,
    'u',
  );
  const match = re.exec(block);
  return match ? parseArrayLiteral(match[1]) : null;
}

/**
 * 收集 anchors 里的正/负锚点（`<engine>.<face>：`）。
 * 只认标题自带面名的用例；`<engine> 负锚点：…` 无法归属到具体面，不参与豁免判据。
 *
 * @param {string} source
 * @returns {{ positives: Set<string>, negatives: Set<string> }}
 */
function collectAnchorCoverage(source) {
  const positives = new Set();
  const negatives = new Set();
  for (const titleMatch of source.matchAll(IT_TITLE_RE)) {
    const modifier = titleMatch[1];
    const title = titleMatch[3];
    const anchor = ANCHOR_TITLE_RE.exec(title);
    if (!anchor) continue;
    const key = `${anchor[2]}\u0000${anchor[1]}`;
    if (NEGATIVE_TITLE_RE.test(title)) negatives.add(key);
    else if (!modifier) positives.add(key); // skip / todo / failing 不算覆盖
  }
  return { positives, negatives };
}

/**
 * 纯函数：分析 conformance + anchors 源码，返回每个面/引擎的覆盖事实与违规。
 *
 * @param {string} conformanceSource
 * @param {ReadonlyArray<{face:string,engine:string}>} [knownNegativeOnly]
 * @param {string} [anchorsSource]
 * @param {{enforceFaceFloor?: boolean}} [options]
 * @returns {{ faces: Array<{face:string,covered:string[],knownGaps:string[],positives:string[],negatives:string[],violations:string[],notes:string[]}>, violations: Array<{face:string,engine:string,reason:string}>, notes: string[] }}
 */
export function analyzeCoverage(
  conformanceSource,
  knownNegativeOnly = KNOWN_NEGATIVE_ONLY,
  anchorsSource = '',
  options = {},
) {
  const enforceFaceFloor = options.enforceFaceFloor !== false;
  const faces = [];
  const violations = [];
  const notes = [];
  const known = new Set(knownNegativeOnly.map((entry) => `${entry.face}\u0000${entry.engine}`));
  const usedKnown = new Set();
  const anchorCoverage = collectAnchorCoverage(anchorsSource);
  const seenFaces = new Set();
  const duplicateFaces = new Set();

  for (const match of conformanceSource.matchAll(FACE_CALL_RE)) {
    const face = match[2];
    const callIndex = match.index ?? 0;
    const open = conformanceSource.indexOf('(', callIndex);
    const close = open < 0 ? -1 : matchingParen(conformanceSource, open);
    if (open < 0 || close < 0) continue;
    const callText = conformanceSource.slice(open + 1, close);
    const args = [];
    let depth = 0;
    let quote = null;
    let current = '';
    for (let i = 0; i < callText.length; i += 1) {
      const ch = callText[i];
      if (quote) {
        current += ch;
        if (ch === '\\') {
          current += callText[i + 1] ?? '';
          i += 1;
        } else if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === '[' || ch === '(' || ch === '{') depth += 1;
      else if (ch === ']' || ch === ')' || ch === '}') depth -= 1;
      if (ch === ',' && depth === 0) {
        args.push(current.trim());
        current = '';
        continue;
      }
      current += ch;
    }
    if (current.trim()) args.push(current.trim());
    if (args.length < 2) continue;

    // 面字面量校验：只认 FACE_FLOOR 里的名字。改名/拼错不能被当成新面静默通过。
    if (!FACE_FLOOR.includes(face)) {
      violations.push({ face, engine: '*', reason: '未知能力面字面量（不在 FACE_FLOOR 7 面内）' });
      continue;
    }
    if (seenFaces.has(face)) {
      if (!duplicateFaces.has(face)) {
        duplicateFaces.add(face);
        violations.push({ face, engine: '*', reason: '同一能力面重复登记 assertFaceCoverage' });
      }
      continue;
    }
    seenFaces.add(face);

    const itBlock = enclosingItBlock(conformanceSource, callIndex);
    const covered = parseCovered(itBlock, args[1]);
    if (!covered) {
      // 覆盖清单不是本块的字面量（例如来自变量/表驱动）：本解析器不猜，直接报红，
      // 让人改成显式清单或扩展解析器 —— 静默跳过等于门禁瞎了。
      violations.push({ face, engine: '*', reason: '无法解析 covered 清单（不是本 it 块内的数组字面量）' });
      continue;
    }
    const knownGaps = args[2] ? (parseArrayLiteral(args[2]) ?? []) : [];
    if (args[2] && parseArrayLiteral(args[2]) === null) {
      violations.push({ face, engine: '*', reason: '无法解析 knownGaps（不是数组字面量）' });
      continue;
    }

    const describeBlock = enclosingDescribeBlock(conformanceSource, callIndex);
    const conformancePositives = new Set();
    const positives = new Set();
    const negatives = new Set();
    for (const titleMatch of describeBlock.matchAll(IT_TITLE_RE)) {
      const modifier = titleMatch[1];
      const title = titleMatch[3];
      const engineMatch = /^([a-z][\w-]*)：/u.exec(title);
      if (!engineMatch) continue;
      const engine = engineMatch[1];
      if (NEGATIVE_TITLE_RE.test(title)) {
        negatives.add(engine);
        continue;
      }
      if (modifier) continue; // skip / todo / failing 不算覆盖
      positives.add(engine);
      conformancePositives.add(engine);
    }

    // 跨文件合并：anchors 的 positive/negative 同样计入本面。
    for (const engine of covered) {
      if (anchorCoverage.positives.has(`${face}\u0000${engine}`)) positives.add(engine);
      if (anchorCoverage.negatives.has(`${face}\u0000${engine}`)) negatives.add(engine);
    }

    const faceViolations = [];
    for (const engine of covered) {
      if (knownGaps.includes(engine)) {
        // knownGaps 是 conformance 文件自己的「本文件尚无 positive」声明；只有该文件
        // 真补了 positive 才算未收紧。anchors 的 positive 可以证明能力存在，却不能
        // 替 conformance 的静态取证背书（否则外部测试的 knownGaps 会被本门禁逼红，
        // 而那份文件不归本门禁维护）。
        if (conformancePositives.has(engine)) {
          const reason = `已补 positive 用例，但 knownGaps 仍未收紧（删除 '${engine}'）`;
          faceViolations.push({ face, engine, reason });
        }
        continue;
      }
      if (positives.has(engine)) continue;
      const key = `${face}\u0000${engine}`;
      if (known.has(key)) {
        // 允许清单不是免死金牌：必须确实存在负锚点，证明这是「已确认的假绿」，
        // 而不是随手把一个没测过的引擎写进清单。
        if (!negatives.has(engine)) {
          faceViolations.push({
            face,
            engine,
            reason: 'KNOWN_NEGATIVE_ONLY 条目缺少负锚点（不能凭空豁免）',
          });
          continue;
        }
        usedKnown.add(key);
        notes.push(`${face}/${engine}：命中 KNOWN_NEGATIVE_ONLY 存量缺口（补 positive 后删除该项）`);
        continue;
      }
      const reason = negatives.has(engine)
        ? '只有「负锚点」用例，未构成 positive 覆盖'
        : '缺少 positive 用例（标题必须是 `<engine>：…` 或 `<engine>.<face>：…`，且不得含负锚点/negative）';
      faceViolations.push({ face, engine, reason });
    }

    faces.push({
      face,
      covered,
      knownGaps,
      positives: [...positives].sort(),
      negatives: [...negatives].sort(),
      violations: faceViolations.map((entry) => `${entry.engine}: ${entry.reason}`),
      notes: [],
    });
    violations.push(...faceViolations);
  }

  if (enforceFaceFloor) {
    for (const face of FACE_FLOOR) {
      if (seenFaces.has(face)) continue;
      violations.push({
        face,
        engine: '*',
        reason: '缺少 assertFaceCoverage 调用（面地板固定 7 面，删面必须红）',
      });
    }
  }

  for (const entry of knownNegativeOnly) {
    const key = `${entry.face}\u0000${entry.engine}`;
    if (!usedKnown.has(key)) {
      notes.push(`${entry.face}/${entry.engine}：KNOWN_NEGATIVE_ONLY 已不再命中（可移除）`);
    }
  }
  notes.push(EXTERNAL_NEGATIVE_COUNT_NOTE);

  return { faces, violations, notes };
}

function report(sourcePath, anchorsPath) {
  let conformanceSource;
  let anchorsSource;
  try {
    conformanceSource = readFileSync(sourcePath, 'utf8');
    anchorsSource = readFileSync(anchorsPath, 'utf8');
  } catch (err) {
    console.error(
      `[coverage-truth] 无法读取 conformance/anchors 源：${err instanceof Error ? err.message : String(err)}`,
    );
    return 2;
  }
  const result = analyzeCoverage(conformanceSource, KNOWN_NEGATIVE_ONLY, anchorsSource);
  console.log(
    `[coverage-truth] sources: ${sourcePath} + ${anchorsPath}；face floor=${FACE_FLOOR.length}`,
  );
  for (const face of result.faces) {
    console.log(
      `[coverage-truth] ${face.face.padEnd(18)} covered=${face.covered.length} ` +
        `positive=${face.positives.length} negative=${face.negatives.length}` +
        (face.knownGaps.length ? ` knownGaps=${face.knownGaps.join(',')}` : ''),
    );
    for (const violation of face.violations) console.log(`  ✗ ${violation}`);
  }
  for (const note of result.notes) console.log(`[coverage-truth] note: ${note}`);
  for (const violation of result.violations) {
    if (violation.engine === '*') console.log(`  ✗ ${violation.face}: ${violation.reason}`);
  }
  if (result.violations.length) {
    console.error(
      `[coverage-truth] ${result.violations.length} 处负锚点假绿/覆盖缺失/面地板缺口（必须补 positive 用例或登记存量缺口）`,
    );
    return 1;
  }
  console.log(
    `[coverage-truth] ${result.faces.length}/${FACE_FLOOR.length} 个面均无新增负锚点假绿`,
  );
  return 0;
}

// ---------------------------------------------------------------- selftest

function selftest() {
  const problems = [];
  const titles = (items) => items.map((item) => `it(${JSON.stringify(item)}, async () => {});`);
  const fixture = ({
    titleLines,
    covered = "['alpha']",
    knownGaps,
    face = 'usageMetering',
    anchors = '',
  }) => ({
    conformance: `
describe('demo face', () => {
${titleLines.map((line) => `  ${line}`).join('\n')}
  it('★ 声明 native 的引擎必须都在本面覆盖', () => {
    const covered: EngineId[] = ${covered};
    assertFaceCoverage('${face}', covered${knownGaps === undefined ? '' : `, ${knownGaps}`});
  });
});
`,
    anchors,
  });
  const expectViolation = (label, sources, want, options = {}) => {
    const result = analyzeCoverage(
      sources.conformance,
      options.knownNegativeOnly ?? [],
      sources.anchors ?? '',
      { enforceFaceFloor: options.enforceFaceFloor ?? false },
    );
    const got = result.violations.length > 0;
    if (got !== want) {
      problems.push(
        `${label}：期望 ${want ? '红' : '绿'}，实得 ${got ? '红' : '绿'}${
          got
            ? `（${result.violations
                .map((violation) => `${violation.face}/${violation.engine} ${violation.reason}`)
                .join('；')}）`
            : ''
        }`,
      );
    }
    return result;
  };
  /** 七个面各一条 positive 的最小源码；用于面地板正反例。 */
  const multiFace = ({
    faces = FACE_FLOOR,
    omit = [],
    variable = 'covered',
    callVariable = variable,
    extraCall = '',
  } = {}) =>
    faces
      .filter((face) => !omit.includes(face))
      .map(
        (face) => `
describe('${face}', () => {
  it('alpha：positive', async () => {});
  it('★ ${face} 覆盖声明', () => {
    const ${variable}: EngineId[] = ['alpha'];
    assertFaceCoverage('${face}', ${callVariable});
  });
});`,
      )
      .join('\n') + extraCall;

  // 1) 只有负锚点 → 红。
  expectViolation(
    '只有负锚点',
    fixture({ titleLines: titles(['alpha：负锚点——不合成回合', '★ alpha 负锚点：无该面产物']) }),
    true,
  );
  // 2) 有 positive → 绿（负锚点存在也无妨）。
  expectViolation(
    'positive + 负锚点',
    fixture({ titleLines: titles(['alpha：真实帧自起回合并收尾', 'alpha：负锚点——空闲帧不合成']) }),
    false,
  );
  // 3) skip / todo 不算覆盖 → 红。
  expectViolation(
    'skip/todo 不计入',
    fixture({
      titleLines: [
        "it.skip('alpha：真实帧自起回合', async () => {});",
        "it.todo('alpha：真实帧自起回合');",
      ],
    }),
    true,
  );
  // 4) knownGaps 声明的缺口 → 绿；补了 positive 却未收紧 knownGaps → 红。
  expectViolation(
    'knownGaps 豁免',
    fixture({ titleLines: titles(['alpha：负锚点——无该面产物']), knownGaps: "['alpha']" }),
    false,
  );
  expectViolation(
    'knownGaps 未收紧',
    fixture({ titleLines: titles(['alpha：真实帧自起回合']), knownGaps: "['alpha']" }),
    true,
  );
  // anchors 的 positive 可以证明能力存在，但不能替 conformance 文件自己的 knownGaps
  // 背书（该文件不归本门禁维护）—— 保持绿，避免门禁逼红外部测试。
  expectViolation(
    'knownGaps + anchors positive（不逼红外部文件）',
    fixture({
      titleLines: titles(['alpha：负锚点——本文件未覆盖']),
      knownGaps: "['alpha']",
      anchors: "it('alpha.usageMetering：真实帧自起回合', async () => {});",
    }),
    false,
  );
  // 5) 存量缺口清单只压指定 face/engine，不压其它面；且必须真有负锚点。
  const known = [{ face: 'usageMetering', engine: 'alpha' }];
  expectViolation(
    '存量缺口命中（有负锚点）',
    fixture({ titleLines: titles(['alpha：负锚点——不合成']) }),
    false,
    { knownNegativeOnly: known },
  );
  expectViolation(
    '存量缺口命中（负锚点在 anchors）',
    fixture({
      titleLines: [],
      anchors: "it('alpha.usageMetering 负锚点：空闲帧不合成', async () => {});",
    }),
    false,
    { knownNegativeOnly: known },
  );
  expectViolation(
    '存量缺口条目缺少负锚点',
    fixture({ titleLines: [] }),
    true,
    { knownNegativeOnly: known },
  );
  expectViolation(
    '存量缺口不跨面',
    fixture({ titleLines: titles(['alpha：负锚点——不合成']), face: 'compact' }),
    true,
    { knownNegativeOnly: known },
  );
  // 6) 跨文件取证：conformance 只有负锚点，anchors 有 positive → 不算缺口。
  expectViolation(
    'positive 在 anchors（跨文件）',
    fixture({
      titleLines: titles(['alpha：负锚点——不合成回合']),
      anchors: "it('alpha.usageMetering：真实帧自起回合并收尾', async () => {});",
    }),
    false,
  );
  // 7) 面地板：7 面全在 → 绿；删一面 / 未知面 / 改变量名 → 红。
  expectViolation(
    '面地板完整',
    { conformance: multiFace() },
    false,
    { enforceFaceFloor: true },
  );
  expectViolation(
    '删掉一个 assertFaceCoverage 调用',
    { conformance: multiFace({ omit: ['compact'] }) },
    true,
    { enforceFaceFloor: true },
  );
  expectViolation(
    '面名字面量非法',
    { conformance: multiFace({ faces: [...FACE_FLOOR.slice(0, 6), 'bogus'] }) },
    true,
    { enforceFaceFloor: true },
  );
  // 变异：只改声明名、调用处仍传旧名（典型手滑/半截重命名）→ 清单解析不到，必须红。
  expectViolation(
    '改变量名（声明 declared / 调用 covered）',
    { conformance: multiFace({ variable: 'declared', callVariable: 'covered' }) },
    true,
    { enforceFaceFloor: true },
  );
  expectViolation(
    '同一面重复登记',
    {
      conformance: multiFace({
        extraCall: `
describe('compact again', () => {
  it('★ duplicate', () => {
    const covered: EngineId[] = ['alpha'];
    assertFaceCoverage('compact', covered);
  });
});`,
      }),
    },
    true,
    { enforceFaceFloor: true },
  );
  // 8) 真实文件：无未登记缺口 + antigravity 的 turnEnvelope positive 来自 anchors。
  try {
    const real = analyzeCoverage(
      readFileSync(CONFORMANCE_SOURCE, 'utf8'),
      KNOWN_NEGATIVE_ONLY,
      readFileSync(ANCHORS_SOURCE, 'utf8'),
    );
    for (const violation of real.violations) {
      problems.push(`真实文件仍有未登记缺口：${violation.face}/${violation.engine} ${violation.reason}`);
    }
    if (real.faces.length !== FACE_FLOOR.length) {
      problems.push(`真实文件面数 ${real.faces.length} ≠ 面地板 ${FACE_FLOOR.length}`);
    }
    const turn = real.faces.find((face) => face.face === 'turnEnvelope');
    if (!turn) problems.push('真实文件缺少 turnEnvelope 面');
    else if (!turn.positives.includes('antigravity')) {
      problems.push('turnEnvelope 未把 anchors 里的 antigravity positive 计入（跨文件取证失效）');
    }
    if (KNOWN_NEGATIVE_ONLY.length !== 0) {
      problems.push('KNOWN_NEGATIVE_ONLY 应为空（anchors 已有 antigravity.turnEnvelope positive）');
    }
    if (!real.notes.includes(EXTERNAL_NEGATIVE_COUNT_NOTE)) {
      problems.push('报告未记录外部测试本体的负锚点计数问题');
    }
  } catch (err) {
    problems.push(`无法分析真实 conformance/anchors 文件：${err instanceof Error ? err.message : String(err)}`);
  }

  if (problems.length) {
    console.error('[coverage-truth] selftest 失败：');
    for (const problem of problems) console.error(`  ✗ ${problem}`);
    return 1;
  }
  console.log(
    '[coverage-truth] selftest OK：负锚点/skip/knownGaps/存量缺口/跨文件 positive/面地板/变量名 反例均按预期红绿',
  );
  return 0;
}

// -------------------------------------------------------------------- main

function parseArgs(argv) {
  const args = {
    source: CONFORMANCE_SOURCE,
    anchors: ANCHORS_SOURCE,
    selftest: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--selftest') args.selftest = true;
    else if (flag === '--source') {
      const value = argv[++i];
      if (!value) throw new Error('--source 缺少路径');
      args.source = resolve(value);
    } else if (flag === '--anchors') {
      const value = argv[++i];
      if (!value) throw new Error('--anchors 缺少路径');
      args.anchors = resolve(value);
    } else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`未知参数：${flag}`);
  }
  return args;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`engine-coverage-truth: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (args.help) {
    console.log(
      '用法：node scripts/engine-coverage-truth.mjs [--source <conformance-file>] [--anchors <file>] [--selftest]\n' +
        '  核对 conformance + anchors 面覆盖里的负锚点假绿（只读，不改 capability 测试）',
    );
    return 0;
  }
  return args.selftest ? selftest() : report(args.source, args.anchors);
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  process.exitCode = main();
}

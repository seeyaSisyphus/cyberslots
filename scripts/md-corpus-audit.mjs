#!/usr/bin/env node
/**
 * md-corpus-audit — 全语料「正文被误渲染成代码块」不变量回归（只读）。
 *
 * 为什么要有这个脚本：判定层改对一次不等于**彻底**。本次缺陷的全部教训是
 * 「逐场景打补丁会在下一个包裹姿势上复发」，故完成标准不是「修好指出的场景」，
 * 而是**全语料不变量 0 违规**。本脚本把全部持久化消息里的 `kind:'text'` 正文
 * 过一遍判定层与真实解析，产出可断言的统计。
 *
 * 只读铁律（勿破）：
 *   · 只读 messages 目录；**绝不写入** userData 或任何位置（无落盘产物）；
 *   · 只输出统计与文本 **hash**（cyrb53 变体，不可逆）；**绝不输出正文**；
 *   · 失败清单只给 `文件:消息id:hash` 三元组，正文要靠 hash 反查（见下）。
 *
 * 用法：
 *   node scripts/md-corpus-audit.mjs                 # 只报统计（exit 0）
 *   node scripts/md-corpus-audit.mjs --assert        # 不变量断言，违规非 0 退出
 *   node scripts/md-corpus-audit.mjs --dir <path>    # 覆盖 messages 目录
 *   node scripts/md-corpus-audit.mjs --find <hash>   # 按 hash 反查（复发闭环）
 *   node scripts/md-corpus-audit.mjs --baseline      # 打印修复前基线判定
 *
 * 数据目录可能被用户迁移（`src/main/config/dataDir.ts` 的指针文件机制），
 * 故默认读本机 messages 目录并支持 `--dir` 覆盖 —— 硬编码 %APPDATA% 迁移后即失效。
 *
 * 复发闭环（hash 不可逆，必须经全量重扫反查）：
 *   日志 scope `md.fence` 里只有文本 hash → `--find <hash>` 在**全量重扫**中定位
 *   到 文件:消息id → 人工取回原文 → 固化进 `src/shared/mdFenceIncident.ts` → 判据按
 *   证据升级。缺了这一步，日志里的 hash 永远只是一串死字符。
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const PKG_ROOT = join(import.meta.dirname, '..');

/**
 * 判定层从 TS 源码直接 import —— 本脚本必须用 vitest 的 TS 管线跑，
 * 但作为纯 node 脚本又要能独立执行，故此处以 esbuild 注册的 TS 加载器为前置。
 * 若加载失败，脚本以明确提示退出（不静默降级成「跳过不变量」那种假绿）。
 */
let mdFence;
let incidentFixture;
let echoFixture;
let outerFixture;
try {
  mdFence = await import('../src/shared/mdFence.ts');
  incidentFixture = await import('../src/shared/mdFenceIncident.ts');
  echoFixture = await import('../src/shared/mdFenceEchoIncident.ts');
  outerFixture = await import('../src/shared/mdFenceOuterIncident.ts');
} catch (err) {
  // 生产路径：node --experimental-strip-types 或已编译产物
  try {
    mdFence = await import('../node_modules/.tsout/node/src/shared/mdFence.js');
    incidentFixture = await import('../node_modules/.tsout/node/src/shared/mdFenceIncident.js');
    echoFixture = await import('../node_modules/.tsout/node/src/shared/mdFenceEchoIncident.js');
    outerFixture = await import('../node_modules/.tsout/node/src/shared/mdFenceOuterIncident.js');
  } catch {
    console.error('[md-corpus-audit] 无法加载 src/shared/mdFence.ts —— 请用 `node --experimental-strip-types` 运行。');
    console.error(String(err));
    process.exit(2);
  }
}
const { analyzeFences, detectProseSignals, normalizeMarkdownForRender, repairStrayFence, hasUnclosedFence, mdTextHash, stripToolCallEchoFences, shouldRenderCodeBlockAsProse, hasInScopeProseBlock, isProseScopeInfo, looksLikeProseBlock, isAlignmentDependent } = mdFence;
const { MD_FENCE_INCIDENT_TEXT, MD_FENCE_INCIDENT_LEGACY, MD_FENCE_INCIDENT_META } = incidentFixture;
const { MD_FENCE_OUTER_INCIDENT_TEXT, MD_FENCE_OUTER_INCIDENT_META } = outerFixture;

/* ────────────────────────── 参数 ────────────────────────── */

const argv = process.argv.slice(2);
const hasFlag = (n) => argv.includes(n);
const optVal = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};

/** 默认 messages 目录：%APPDATA%/CyberSlots/messages（可被 --dir 覆盖）。 */
function defaultMessagesDir() {
  const appData = process.env.APPDATA;
  if (!appData) return null;
  return join(appData, 'CyberSlots', 'messages');
}

const MESSAGES_DIR = optVal('--dir') ?? defaultMessagesDir();

/**
 * 白名单：每条必须附 **hash + 解释**（`--assert` 会校验两者都非空，缺一即失败）。
 *
 * 为什么是 4 条而不是 0 条（逐条实证，非「懒得修」）：
 * 不变量按「lang 空/非法」限定适用范围后，绝大多数形态已被判据覆盖（全语料 53k 条
 * 消息里归一改动 16 条、真代码块 5.1 万条零误改）。剩下这 4 条各自有明确的结构性理由，
 * 逐条记在下方 `note`。**白名单只作例外兜底**：任何新增条目都必须先有 hash 与实证解释。
 */
const INVARIANT_ALLOWLIST = [
  {
    hash: '2b300bf3a2cb95e8',
    note:
      '浏览器录制回执（<browser-recording> 数据块，模型按工具约定包进裸围栏）。内容含 ' +
      '`## 1 Action: click …` 与 `Component: … ← React fiber 组件链名` 这类元数据行，' +
      '被内容判据的「连续长自然语言段落」子判据误纳。它是工具产物而非叙述性正文，' +
      '按裸围栏数据块呈现才是正确形态；摘围栏会把它降级成散段（且违反 post ⊆ pre）。',
  },
  {
    hash: '05ee7a7c53b24051',
    note:
      '同族浏览器录制回执（`Browser recording (2 steps) — …` + `## 1 click …` 元数据行），' +
      '与 2b300bf3a2cb95e8 同因：工具数据块，非模型叙述正文。',
  },
  {
    hash: 'aa63a65f930ffd5d',
    note:
      '对齐式流程示意图（`【1/5 出方案】      → 六段方案（…）` 与 `1) 最终方案…` 对齐列）。' +
      '这是**裸围栏示意图的合法展示形态** —— 对齐靠等宽字体维持，摘掉围栏会让列对齐塌掉。' +
      '判据把它计入「连续列表项 + 长段落」两类命中，属阈值边缘的已知取舍' +
      '（方向：宁可漏修，不可误修 —— 不与示意图抢围栏）。',
  },
  // 原条目 `b0f99108cdb71802`（「真·正文被吞」，post ⊆ pre 结构性阻断）已由
  // mdFence 形态 D 支（`stripMisplacedOuterFence`）根治，白名单条目删除 ——
  // 该消息现由 normalize 正确修复（只摘错位外层开栏、正文归位、viol → 0）。
];

/** 白名单自校验：hash 必须是 16 位十六进制、note 必须有实质解释（≥20 字）。 */
function validateAllowlist() {
  const bad = [];
  for (const w of INVARIANT_ALLOWLIST) {
    if (!/^[0-9a-f]{16}$/.test(w.hash ?? '')) bad.push(`hash 非法：${JSON.stringify(w.hash)}`);
    if (typeof w.note !== 'string' || w.note.trim().length < 20) bad.push(`note 过短或缺失：${JSON.stringify(w.hash)}`);
  }
  return bad;
}


/* ────────────────────────── 语料读取 ────────────────────────── */

/** 递归收集 messages 目录下的 .json 会话文件。 */
function collectSessionFiles(dir) {
  const out = [];
  const walk = (d) => {
    let names;
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(d, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full);
      else if (name.endsWith('.json')) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/** 一行 AST 级复刻：code 节点的内容是否落在「lang 空或非语言标识」的适用面内。
 *
 *  ⚠️ 唯一真源已下沉 `@shared/mdFence` 的 `isProseScopeInfo` —— 本脚本**不再自留第二份
 *  正则**（消除口径漂移）。`LANG_TAG_RE` 保留仅供 `allLangsLegal` 反向红线判据使用。 */
const LANG_TAG_RE = /^[a-zA-Z0-9#+._-]{0,24}$/;

/**
 * 不变量判定（**逐 code 节点**，非整篇）：
 *   凡「开栏语言为空或非语言标识」的 code 节点，其内容不得出现
 *   ATX 标题 / 表格分隔行 / 编号列表首行。
 *
 * 为什么限定适用范围（裁判补充，回应 C 的反驳）：`#` 注释与 ATX 同形，
 * 不限定则带 `#` 注释的 shell / Python 真代码块会永远违规、硬 0 不可达、白名单膨胀
 * 到失去意义。带合法语言标签的块不在适用面内。
 */
function codeNodeInScope(langRaw) {
  return isProseScopeInfo(langRaw); // 复用共享真源（裸围栏 / 非语言标识 → 在适用面内）
}

/**
 * 用 analyzeFences 的配对结果还原「每个 code 节点」的 (lang, body)，
 * 再看该节点内容是否含正文结构。
 */
function scanTextForViolations(text) {
  const lines = text.split('\n');
  const a = analyzeFences(text);
  const nodes = [];
  for (const p of a.pairs) {
    nodes.push({
      lang: p.open.info,
      body: lines.slice(p.open.index + 1, p.close.index).join('\n'),
      start: p.open.index + 1,
      end: p.close.index + 1,
    });
  }
  // 未配对开栏：内容延伸到文末（流式正常态，**刻意不判违规** ——
  // 未配对开栏在流式期间是常态，把它当终态缺陷处理会逐帧翻转）。
  const hits = [];
  for (const n of nodes) {
    if (!codeNodeInScope(n.lang)) continue;
    const sig = detectProseSignals(n.body, n.lang);
    if (sig.hits < 2) continue;
    hits.push({
      lang: n.lang.slice(0, 24),
      start: n.start,
      end: n.end,
      signals: {
        headings: sig.headingLines.length,
        tables: sig.tableLines.length,
        lists: sig.listLines.length,
        paragraphs: sig.paragraphLines.length,
      },
    });
  }
  return { nodes, hits, unpaired: a.unpaired.length };
}

/* ────────────────────────── 主流程 ────────────────────────── */

function main() {
  if (!MESSAGES_DIR || !statSync(MESSAGES_DIR, { throwIfNoEntry: false })) {
    console.error(`[md-corpus-audit] messages 目录不可达：${MESSAGES_DIR ?? '(未找到 APPDATA)'}`);
    console.error('  用 --dir <path> 指定（数据目录可被迁移，见 src/main/config/dataDir.ts）。');
    return 2;
  }

  const files = collectSessionFiles(MESSAGES_DIR);
  const stats = {
    files: files.length,
    messages: 0,
    clean: 0,
    unclosed: 0,
    /** 存在「已配平但内容像正文」的块（归一的适用面）。 */
    balancedImplausible: 0,
    /** 归一实际改动的条数。 */
    normalized: 0,
    /** 形态 C（工具调用回执围栏）被摘除的条数。 */
    callEchoStripped: 0,
    /** 兜底自检（prose 降级）会命中的块数 —— 外观改动面，供越界/回归对账。 */
    proseFallbackBlocks: 0,
    violations: 0,
    /** 真代码块逐字节相等红线（改动计数必须 = 0）。 */
    realCodeBlocksChecked: 0,
    realCodeBlocksChanged: 0,
    subSetViolations: 0,
    idempotenceViolations: 0,
  };
  const failures = [];
  const found = [];
  const allowlistErrors = validateAllowlist();
  for (const e of allowlistErrors) failures.push(`白名单非法条目：${e}`);

  const wantFind = optVal('--find');
  const wantBaseline = hasFlag('--baseline');
  const wantIncident = hasFlag('--incident');

  for (const file of files) {
    let arr;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      arr = Array.isArray(raw) ? raw : (raw.messages ?? raw.items ?? []);
    } catch {
      continue;
    }
    if (!Array.isArray(arr)) continue;
    for (const m of arr) {
      if (!m || m.kind !== 'text' || typeof m.text !== 'string') continue;
      const text = m.text;
      if (!text) continue;
      stats.messages++;

      const hash = mdTextHash(text);
      const before = scanTextForViolations(text);
      const normalized = normalizeMarkdownForRender(text);
      const after = scanTextForViolations(normalized);

      if (wantFind && hash === wantFind) {
        found.push({ file: relative(PKG_ROOT, file), id: m.id ?? '(no-id)', hash, chars: text.length, lines: text.split('\n').length });
      }

      // 分类
      if (before.unpaired > 0) stats.unclosed++;
      else if (before.hits.length > 0) stats.balancedImplausible++;
      else stats.clean++;

      // 不变量（修复后必须 0）
      for (const h of after.hits) {
        if (INVARIANT_ALLOWLIST.some((w) => w.hash === hash)) continue;
        stats.violations++;
        failures.push(`${relative(PKG_ROOT, file)}:${m.id ?? '(no-id)'}:${hash} 行${h.start}-${h.end} lang=${JSON.stringify(h.lang)} 信号=${JSON.stringify(h.signals)}`);
      }

      if (normalized !== text) stats.normalized++;

      // 幂等
      if (normalizeMarkdownForRender(normalized) !== normalized) {
        stats.idempotenceViolations++;
        failures.push(`${relative(PKG_ROOT, file)}:${m.id ?? '(no-id)'}:${hash} 幂等失败`);
      }

      // 单向不变量 post ⊆ pre（**2026-10-01 细化**）
      //
      // 原口径「归一后新增的代码行必须 ⊆ 归一前」在形态 D 上是结构性不成立的：
      // 形态 D 的正确修复本就是「把被误当正文的 ASCII 示意图还原为代码块」——
      // 示意图行（原渲染为正文，不在 pre）修好后**必须**进入代码块（在 post）。
      // 若不做区分，本不变量会把正确修复判成违规（前任会话正因此把本消息列入白名单）。
      //
      // 细化：`post \ pre` 的行**必须落在归一后「内容非正文」的已配平块内**
      // （即伪正文还原为真代码，合法）；落在**内容仍像正文**的块内的，仍判违规。
      // 这保留了本不变量的原意「绝不把正文关进代码块」——正文若被关进块，块体
      // 必被判为正文 → 不在豁免集 → 仍红。
      const preLines = analyzeFences(text).codeLines;
      const afterAnalysis = analyzeFences(normalized);
      const postLines = afterAnalysis.codeLines;
      const afterLines = normalized.split('\n');
      const legitRestoredCodeLine = new Set();
      for (const p of afterAnalysis.pairs) {
        const body = afterLines.slice(p.open.index + 1, p.close.index).join('\n');
        if (looksLikeProseBlock(body, p.open.info)) continue; // 块体仍像正文 → 不豁免
        // 仅豁免**等宽对齐依赖**的块（ASCII 示意图 / 线框稿 / 列对齐日志 —— 形态 D 把
        // 被误当正文的示意图还原为代码块，是意图内）；非对齐块内出现新行仍判违规 ——
        // 防止「把薄正文（单行/短行）顺带吞进重配后的裸块」这一对抗评审构造的实证窗口。
        if (!isAlignmentDependent(body)) continue;
        for (let i = p.open.index + 1; i < p.close.index; i++) legitRestoredCodeLine.add(i);
      }
      let subOk = true;
      for (const i of postLines) {
        if (preLines.has(i)) continue;
        if (legitRestoredCodeLine.has(i)) continue; // 伪正文还原为真代码块：合法
        subOk = false;
      }
      if (!subOk) {
        stats.subSetViolations++;
        failures.push(`${relative(PKG_ROOT, file)}:${m.id ?? '(no-id)'}:${hash} 违反 post ⊆ pre`);
      }

      // 反向红线：旧口径认定的「已闭合且合法」真代码块，归一前后必须逐字节相等。
      // 判据：该文本 repairStrayFence 不动 + **至少有一对围栏**且全部配对都带合法语言
      // 标签 → 归一也必须不动。
      //
      // ⚠️ 必须显式要求 pairs.length > 0（2026-09-30 修正）：`[].every()` 恒真，缺了这条
      // 会让「零配对的文本」（未配对开栏 / 仅粘尾收尾的形态 C 回执行）被误判成
      // 「已闭合合法真代码块」，此后一切归一改动（形态 C 分支正是要摘这类围栏）都会被
      // 报成红线违规 —— 判据保护的对象必须是「真有块」的文本。
      const pairs = analyzeFences(text).pairs;
      const allLangsLegal = pairs.length > 0 && pairs.every((p) => {
        const t = p.open.info.trim();
        return t !== '' && LANG_TAG_RE.test(t);
      });
      if (allLangsLegal && repairStrayFence(text) === text) {
        stats.realCodeBlocksChecked++;
        if (normalized !== text) {
          stats.realCodeBlocksChanged++;
          failures.push(`${relative(PKG_ROOT, file)}:${m.id ?? '(no-id)'}:${hash} 真代码块被误改（红线）`);
        }
      }
      // 形态 C 证据：归一摘掉了工具调用回执围栏（独立计数，便于复发时对账）。
      if (normalized !== text && stripToolCallEchoFences(text) !== text) stats.callEchoStripped++;
      // 兜底自检（外观层）：逐块统计「会被降级为文本段落」的块数。
      // 这是**外观改动面**（不改内容、不改落库），供判据升级时对账；
      // 裸围栏只认报告行集合（等宽对齐守卫保护示意图/日志）。
      {
        const lines = text.split('\n');
        for (const p of analyzeFences(text, lines).pairs) {
          const info = p.open.info.trim();
          if (info !== '' && !LANG_TAG_RE.test(info)) continue; // 只统计「合法围栏形态」
          const body = lines.slice(p.open.index + 1, p.close.index).join('\n');
          if (shouldRenderCodeBlockAsProse(body, info)) stats.proseFallbackBlocks++;
        }
      }
    }
  }

  /* ---- 输出（只统计与 hash，绝不落正文） ---- */
  if (wantFind) {
    if (found.length === 0) {
      console.log(`[md-corpus-audit] --find ${wantFind}：全量重扫 ${stats.messages} 条消息未命中（该 hash 不在本机语料中）。`);
      return 1;
    }
    console.log(`[md-corpus-audit] --find ${wantFind}：命中 ${found.length} 条：`);
    for (const f of found) console.log(`  ${f.file}  id=${f.id}  ${f.chars} 字符 / ${f.lines} 行`);
    console.log('  （hash 不可逆：正文需人工从该文件该消息取回，再固化进 src/shared/mdFenceIncident.ts）');
    return 0;
  }

  console.log('[md-corpus-audit] 全语料扫描（只读，仅统计与 hash，绝不落正文）');
  console.log(`  目录：${MESSAGES_DIR}`);
  console.log(`  会话文件 ${stats.files} 个 / kind:'text' 消息 ${stats.messages} 条`);
  console.log('  分类：');
  console.log(`    clean（无适用面内问题）        ${stats.clean}`);
  console.log(`    unclosed（存在未配对开栏）      ${stats.unclosed}`);
  console.log(`    balanced-implausible（配平但像正文）${stats.balancedImplausible}`);
  console.log(`  归一实际改动 ${stats.normalized} 条`);
  console.log(`  其中形态 C（工具调用回执围栏）摘除 ${stats.callEchoStripped} 条`);
  console.log(`  兜底自检（外观降级为文本段落）命中块数 ${stats.proseFallbackBlocks}（不改内容、不改落库）`);
  console.log('  不变量：');
  console.log(`    违规（白名单外，应为 0）      ${stats.violations}`);
  console.log(`    幂等失败（应为 0）            ${stats.idempotenceViolations}`);
  console.log(`    post ⊆ pre 违反（应为 0）     ${stats.subSetViolations}`);
  console.log(`  反向红线（真代码块逐字节相等）：检查 ${stats.realCodeBlocksChecked} 条，被误改 ${stats.realCodeBlocksChanged}（应为 0）`);
  console.log(`  白名单在册 ${INVARIANT_ALLOWLIST.length} 条（每条 hash + 解释，逐条见脚本溯源）`);

  /* ---- 口径对拍：共享 `hasInScopeProseBlock` 与脚本自身 `scanTextForViolations` 必须同判
   *      （防止两处实现漂移 → 本支自证与 --assert 计数一红一绿，假绿/假红）。 ---- */
  {
    const probes = [MD_FENCE_INCIDENT_TEXT, MD_FENCE_OUTER_INCIDENT_TEXT, '普通正文，无围栏。', '```ts\nconst a = 1;\n```', '```\n## 标题\n1. 甲\n2. 乙\n```'];
    let mismatch = 0;
    for (const s of probes) {
      if (hasInScopeProseBlock(s) !== (scanTextForViolations(s).hits.length > 0)) mismatch++;
    }
    if (mismatch > 0) failures.push(`口径对拍失败：hasInScopeProseBlock 与 scanTextForViolations 在 ${mismatch} 个探针上不一致`);
  }

  /* ---- 事故固件基线自证（默认纳入 --assert，是「修复前基线」的机器证据） ---- */
  {
    const clamp = (s) => (s.length > 60 ? `${s.slice(0, 60)}…` : s);
    const rawHits = scanTextForViolations(MD_FENCE_INCIDENT_TEXT).hits;
    const fixedHits = scanTextForViolations(normalizeMarkdownForRender(MD_FENCE_INCIDENT_TEXT)).hits;
    console.log('  事故固件自证（src/shared/mdFenceIncident.ts 逐字节原文）：');
    console.log(`    固件：${MD_FENCE_INCIDENT_META.lines} 行 / ${MD_FENCE_INCIDENT_META.chars} 字符 / hash ${mdTextHash(MD_FENCE_INCIDENT_TEXT)}`);
    console.log(
      `    旧逻辑重放：hasUnclosedFence=${hasUnclosedFence(MD_FENCE_INCIDENT_TEXT)}（固件记录 ${MD_FENCE_INCIDENT_LEGACY.hasUnclosedFence}）/ repairStrayFence ${
        repairStrayFence(MD_FENCE_INCIDENT_TEXT) === MD_FENCE_INCIDENT_TEXT ? 'UNCHANGED' : 'CHANGED'
      }（固件记录 ${MD_FENCE_INCIDENT_LEGACY.repairUnchanged ? 'UNCHANGED' : 'CHANGED'}）`,
    );
    if (hasUnclosedFence(MD_FENCE_INCIDENT_TEXT) !== MD_FENCE_INCIDENT_LEGACY.hasUnclosedFence) {
      failures.push('事故固件旧逻辑重放不符：hasUnclosedFence 实测与固件记录不一致');
    }
    if ((repairStrayFence(MD_FENCE_INCIDENT_TEXT) === MD_FENCE_INCIDENT_TEXT) !== MD_FENCE_INCIDENT_LEGACY.repairUnchanged) {
      failures.push('事故固件旧逻辑重放不符：repairStrayFence 实测与固件记录不一致');
    }
    console.log(`    修复前（原文）违规块 ${rawHits.length} 个${rawHits.length ? ` 行${rawHits.map((h) => h.start).join(',')}` : ''} → ${rawHits.length > 0 ? '✅ 被计为违规（基线成立）' : '❌ 基线不成立'}`);
    console.log(`    修复后（归一）违规块 ${fixedHits.length} 个 → ${fixedHits.length === 0 ? '✅ 已修复' : '❌ 仍违规'}`);
    if (rawHits.length === 0) failures.push('事故固件基线不成立：修复前原文未被计为违规（不变量写错了？）');
    if (fixedHits.length > 0) failures.push(`事故固件未被修复：修复后仍有 ${fixedHits.length} 个违规块`);
    void clamp;
  }

  /* ---- 形态 C（工具调用回执围栏）固件自证：原文→期望 逐字节对齐（--assert 生效） ---- */
  {
    const { MD_FENCE_ECHO_BALANCED_TEXT, MD_FENCE_ECHO_BALANCED_EXPECTED, MD_FENCE_ECHO_UNPAIRED_TEXT, MD_FENCE_ECHO_UNPAIRED_EXPECTED } = echoFixture;
    const balancedOk = normalizeMarkdownForRender(MD_FENCE_ECHO_BALANCED_TEXT) === MD_FENCE_ECHO_BALANCED_EXPECTED;
    const unpairedOk = normalizeMarkdownForRender(MD_FENCE_ECHO_UNPAIRED_TEXT) === MD_FENCE_ECHO_UNPAIRED_EXPECTED;
    console.log('  形态 C 固件自证（src/shared/mdFenceEchoIncident.ts 逐字节原文）：');
    console.log(`    配平形态（${MD_FENCE_ECHO_BALANCED_TEXT.length} 字符）→ ${balancedOk ? '✅ 归一等于机械推导期望' : '❌ 与期望不符'}`);
    console.log(`    未配平形态（${MD_FENCE_ECHO_UNPAIRED_TEXT.length} 字符）→ ${unpairedOk ? '✅ 归一等于机械推导期望' : '❌ 与期望不符'}`);
    if (!balancedOk) failures.push('形态 C 固件（配平）归一结果与期望不符');
    if (!unpairedOk) failures.push('形态 C 固件（未配平）归一结果与期望不符');
  }

  /* ---- 形态 D（错位外层围栏）固件自证：原文 → 归一后正文归位、违规归零 ---- */
  {
    const rawHits = scanTextForViolations(MD_FENCE_OUTER_INCIDENT_TEXT).hits;
    const fixed = normalizeMarkdownForRender(MD_FENCE_OUTER_INCIDENT_TEXT);
    const fixedHits = scanTextForViolations(fixed).hits;
    const fixedPairs = analyzeFences(fixed).pairs.map((p) => [p.open.index, p.close.index]);
    const expectedPairs = outerFixture.MD_FENCE_OUTER_INCIDENT_EXPECTED.pairs;
    const pairsOk =
      fixedPairs.length === expectedPairs.length &&
      fixedPairs.every((p, i) => p[0] === expectedPairs[i][0] && p[1] === expectedPairs[i][1]);
    console.log('  形态 D 固件自证（src/shared/mdFenceOuterIncident.ts 逐字节原文）：');
    console.log(`    固件：${MD_FENCE_OUTER_INCIDENT_META.lines} 行 / ${MD_FENCE_OUTER_INCIDENT_META.chars} 字符 / hash ${mdTextHash(MD_FENCE_OUTER_INCIDENT_TEXT)}`);
    console.log(`    修复前（原文）违规块 ${rawHits.length} 个 → ${rawHits.length > 0 ? '✅ 被计为违规（基线成立）' : '❌ 基线不成立'}`);
    console.log(`    修复后（归一）违规块 ${fixedHits.length} 个 → ${fixedHits.length === 0 ? '✅ 已修复' : '❌ 仍违规'}`);
    console.log(`    修复后围栏配对 ${JSON.stringify(fixedPairs)} → ${pairsOk ? '✅ 等于期望' : '❌ 与期望不符'}`);
    if (mdTextHash(MD_FENCE_OUTER_INCIDENT_TEXT) !== MD_FENCE_OUTER_INCIDENT_META.hash) {
      failures.push('形态 D 固件 hash 与 META 记录不符（固件漂移）');
    }
    if (rawHits.length === 0) failures.push('形态 D 固件基线不成立：修复前原文未被计为违规');
    if (fixedHits.length > 0) failures.push(`形态 D 固件未被修复：修复后仍有 ${fixedHits.length} 个违规块`);
    if (!pairsOk) failures.push('形态 D 固件修复后围栏配对与期望不符');
    // 既有固件 202deffe（形态 B，unpaired=0）必须仍被修复且不受形态 D 支影响
    if (scanTextForViolations(normalizeMarkdownForRender(MD_FENCE_INCIDENT_TEXT)).hits.length > 0) {
      failures.push('形态 B 固件（202deffe）在本次改动后未被修复（回归）');
    }
  }

  if (wantBaseline) {
    // 修复前基线判定：用**旧口径**（repairStrayFence）跑一遍，证明本次事故在旧口径下
    // 是「漏修」的（即：不变量违规存在、而旧修复一行不改）。
    let legacyMissed = 0;
    for (const file of files) {
      let arr;
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        arr = Array.isArray(raw) ? raw : (raw.messages ?? raw.items ?? []);
      } catch {
        continue;
      }
      if (!Array.isArray(arr)) continue;
      for (const m of arr) {
        if (!m || m.kind !== 'text' || typeof m.text !== 'string' || !m.text) continue;
        const legacy = repairStrayFence(m.text);
        const legacyAfter = scanTextForViolations(legacy);
        if (legacyAfter.hits.length > 0) legacyMissed++;
      }
    }
    console.log(`  [--baseline] 旧口径（repairStrayFence）修复后仍有违规的消息数：${legacyMissed}`);
    console.log('    （>0 即证明「仅未闭合才动手」的旧判据修不干净这些形态）');
  }

  if (hasFlag('--assert')) {
    if (failures.length === 0) {
      console.log('  ✅ 不变量断言通过：0 违规。');
      return 0;
    }
    console.error(`  ❌ 不变量断言失败：${failures.length} 条。`);
    for (const f of failures.slice(0, 40)) console.error(`     ${f}`);
    if (failures.length > 40) console.error(`     …另有 ${failures.length - 40} 条`);
    console.error('  说明：清单只给 hash（不可逆）。取回正文用 `--find <hash>` 全量重扫反查。');
    return 1;
  }
  return 0;
}

process.exitCode = main();

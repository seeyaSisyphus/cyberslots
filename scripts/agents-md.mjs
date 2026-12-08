#!/usr/bin/env node
/**
 * agents-md.mjs — AGENTS.md 分域拆分维护与门禁（单一真源工具）。
 *
 * 背景：AGENTS.md 原为 ~475KB 单文件（含 332 条编号契约 + 头部架构散文 + 具名 UI 规范），
 * 作为引擎原生 repo-memory 每次请求全量注入，占满 20 万窗口的 ~60%。本脚本把它按领域拆到
 * `docs/agents/*.md`；全量契约标题索引生成到 `docs/agents/INDEX.md`（不注入），AGENTS.md
 * 只留核心 + 9 行领域路由，并受体积门禁约束（引擎对 AGENTS.md 的建议上限为 32KB）。
 * 契约编号是代码里「契约 N」引用的稳定 ID，跨分域保持不变。
 *
 * 命令：
 *   node scripts/agents-md.mjs preview   # 只读：打印契约分域结果（迁移前核对）
 *   node scripts/agents-md.mjs migrate   # 一次性：AGENTS.md → docs/agents/*.md + 索引
 *   node scripts/agents-md.mjs sync      # 由 docs/agents/*.md 重生成 INDEX.md 与 AGENTS.md 路由区
 *   node scripts/agents-md.mjs check     # 门禁（接进 typecheck）：编号唯一 / INDEX 与路由无漂移 / 引用可解析 / AGENTS.md 体积 / 领域文档体积预算
 *   node scripts/agents-md.mjs check --selftest   # 合成反例自检（证明 check 真会红）
 *   node scripts/agents-md.mjs budget    # 只读：领域文档体积预算 vs 现值
 *   node scripts/agents-md.mjs budget --update --reason <理由>   # 刷新预算（任何上涨必须有理由，写进 history）
 *   node scripts/agents-md.mjs verify-migration   # 一次性：对照 .dev 基线断言契约正文逐字节未变
 *
 * 纪律：本脚本只碰 AGENTS.md、docs/agents/、.dev/agents-split-baseline.md；不改业务代码。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const AGENTS = path.join(ROOT, 'AGENTS.md');
const DIR = path.join(ROOT, 'docs', 'agents');
const INDEX_FILE = path.join(DIR, 'INDEX.md');
const BASELINE = path.join(ROOT, '.dev', 'agents-split-baseline.md');
/** 领域文档体积预算（只减不增）：AI 改某个子系统前要读整篇领域契约，体积就是上下文税。 */
const DOC_BUDGET = path.join(ROOT, 'scripts', 'agents-md-doc-budget.json');
/** AGENTS.md 体积上限（字节）：取引擎建议的 32KB 的保守口径，超限即判红。 */
const AGENTS_BUDGET_BYTES = 32000;
const START = '<!-- agents-index:start -->';
const END = '<!-- agents-index:end -->';
const CONTRACT_HEADING = '## 契约';
const CONTAINER_HEADING = '## 移动端无硬线'; // 误标题：实为「所有全局契约」的容器

/**
 * 领域清单（顺序 = 路由 / 索引展示顺序）。
 * `trigger` 是 AGENTS.md 路由区的命中条件：按「改动面（路径 / 界面 / 子系统）」写，
 * 模型总知道自己在改哪些文件，按改动面路由比按契约标题关键词回忆更可靠。
 */
const DOMAINS = [
  { key: 'mobile', file: 'mobile.md', title: '移动端 / PWA', trigger: '`mobile/src/**` 任何改动；手机端交互、手势、抽屉/弹层、软键盘、触觉、PWA 安装与更新、语音输入（双端共享视觉另读 ui.md）' },
  { key: 'race', file: 'race.md', title: '赛马（模型竞速）', trigger: '`src/main/race/**`、`src/renderer/src/components/race/**`、移动端赛马面板；角色/环节/审计/产物/rail/重跑' },
  { key: 'engine', file: 'engine.md', title: '引擎适配层', trigger: '`src/main/engine/**`；协议帧、子代理/后台任务、提问与审批、模型目录、能力面、Goal、steer、切引擎、用量入账、CLI spawn/升级' },
  { key: 'session', file: 'session.md', title: '会话 / 消息库 / 用量与费用', trigger: '会话生命周期、消息库、用量/费用（`src/main/usage`、`src/main/storage`）、定时/自动任务（`src/main/cron`）、归档/删除、侧栏会话列表、标题生成、压缩、错误重试' },
  { key: 'remote', file: 'remote.md', title: '远程控制 / 中继 / 跨端', trigger: '`src/main/remote/**`；中继链路、跨端 RPC/推送/投影、跨端设置合并、手机端附件与图片链路、待审批投影' },
  { key: 'worktree', file: 'worktree.md', title: '工作区 / Worktree / Git', trigger: '`src/main/worktree/**`、任何 git 子进程；影子 git、隔离工作区与合流、文件预览与变更清单、数据目录迁移' },
  { key: 'browser-computer', file: 'browser-computer.md', title: '内置浏览器 / 电脑控制', trigger: '`src/main/webbrowser`、`src/main/browser`、`src/main/computer`；内置浏览器窗口/网络/下载/权限闸、录制、桌面侧车' },
  { key: 'ui', file: 'ui.md', title: '双端 UI 规范', trigger: '渲染层任何视觉/交互改动（桌面及双端共享）：弹层/浮层、滚动与贴底、TopRails、输入框、Markdown/代码块、工具卡、圆角/动效/主题' },
  { key: 'process', file: 'process.md', title: '工程流程 / 门禁 / 测试', trigger: '`scripts/**`、测试/门禁/构建/打包、性能/热路径/预算/豁免、i18n 新增键、原子写、开机自启注册、公共件提取与架构体量棘轮' },
];
const ARCH_FILE = 'architecture.md';

/** 具名整节 → 领域（heading 前缀匹配）。 */
const SECTION_DOMAIN = [
  ['快捷键体系约定', 'ui'],
  ['弹窗点击外部关闭策略', 'ui'],
  ['可点元素的', 'process'],
  ['Tooltip 规范', 'ui'],
  ['品牌 loading', 'ui'],
  ['页面过渡动画', 'ui'],
  ['行内混排对齐', 'ui'],
];
/** 保留在 AGENTS.md 核心的具名整节（heading 前缀匹配）。 */
const KEEP_SECTIONS = [
  '常用命令',
  '改动边界',
  '完成定义',
  'Antigravity 引擎冻结',
  '文档编写时机',
  'React Hook 规则',
  '日志系统规范',
];

/** 人工覆盖：分类器易误判的编号（迁移前用 preview 核对）。 */
const OVERRIDES = {
  1: 'mobile', 2: 'mobile', 5: 'mobile', 8: 'mobile', 11: 'mobile', 14: 'mobile', 15: 'mobile', 18: 'mobile',
  59: 'ui', 64: 'ui', 65: 'ui', 68: 'ui', 98: 'session', 102: 'ui', 108: 'session', 112: 'ui', 125: 'ui',
  126: 'session', 132: 'ui', 136: 'ui', 147: 'ui', 149: 'ui', 157: 'ui', 166: 'process', 184: 'session',
  198: 'engine', 202: 'process', 206: 'process', 216: 'session', 219: 'ui', 220: 'ui', 221: 'ui',
  223: 'process', 227: 'ui', 238: 'process', 245: 'ui', 252: 'process', 253: 'session', 254: 'ui',
  258: 'ui', 275: 'ui', 277: 'ui', 278: 'session', 290: 'ui', 292: 'ui', 298: 'process', 301: 'process',
  306: 'process', 312: 'ui', 313: 'ui', 314: 'ui', 316: 'ui', 326: 'engine', 329: 'ui', 330: 'ui', 331: 'ui',
};

const CONTRACT_LINE_RE = /^(\d+)\. \*\*(.+?)\*\*/;
const CODE_REF_RE = /契约\s?(\d{1,3})/g;

// ------------------------------------------------------------------ utils

const read = (p) => fs.readFileSync(p, 'utf8');
const readLines = (p) => read(p).replace(/\r\n?/g, '\n').split('\n');

function walk(dir, acc = []) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of ents) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(e.name)) acc.push(p);
  }
  return acc;
}

/** 从一组行里解析编号契约（按「下一个编号行 / ## 标题」为界，保留完整正文块）。 */
function parseContractLines(lines) {
  const out = [];
  let cur = null;
  for (const line of lines) {
    const m = line.match(CONTRACT_LINE_RE);
    if (m) {
      if (cur) out.push(cur);
      cur = { n: Number(m[1]), title: m[2].replace(/（强制）\s*$/, '').trim(), block: [line] };
    } else if (cur) {
      if (/^## /.test(line)) { out.push(cur); cur = null; }
      else cur.block.push(line);
    }
  }
  if (cur) out.push(cur);
  for (const c of out) {
    while (c.block.length && c.block[c.block.length - 1].trim() === '') c.block.pop();
    c.text = c.block.join('\n');
  }
  return out;
}

/** 解析领域文件：只认 `## 契约` 之后的编号区（避免具名规范里的 `N. **...**` 误入）。 */
function parseDomainFile(filePath) {
  const lines = readLines(filePath);
  const idx = lines.findIndex((l) => l.trim() === CONTRACT_HEADING);
  if (idx < 0) return [];
  return parseContractLines(lines.slice(idx + 1));
}

/** 分类器：按领域特异性排序，feature 域优先于 mobile/ui。 */
function classify(n, title) {
  if (OVERRIDES[n]) return OVERRIDES[n];
  const t = title;
  if (/赛马/.test(t)) return 'race';
  if (/浏览器|电脑控制|录制|批注|下载|computer|browser|权限闸|网页|Omnibox|书签/.test(t)) return 'browser-computer';
  if (/工作区|worktree|影子|git|Git|文件预览|数据目录|文件树|变更|diff|Diff|检出|合流|目录迁移/.test(t)) return 'worktree';
  if (/引擎|适配器|codex|kimi|omp|opencode|claude|dsh|KAP|子代理|看门狗|CLI|watchdog|workflow|goal|Goal|能力面|会话落库/.test(t)) return 'engine';
  if (/中继|远程|跨端|推送|通知|RPC|relay|配对|设备|远端/.test(t)) return 'remote';
  if (/会话|消息库|压缩|上下文|用量|费用|token|Token|已读|归档|标题|回退|回合|排队|steer|cron|定时任务|自动任务|计费/.test(t)) return 'session';
  if (/移动端|手机端|PWA|语音|麦克风|触控|软键盘|safe-area|手势|抽屉|灯箱|图库/.test(t)) return 'mobile';
  if (/对齐|圆角|图标|内边距|字号|行高|间距|插槽|胶囊|滚动条|像素|居中|同轴|过渡|动画|loading|Tooltip|发光|布局|排版|卡片|按钮|输入框|弹窗|气泡|字体/.test(t)) return 'ui';
  if (/门禁|测试|单测|check|守卫|parity|回归|锚点|日志|文档|改动边界|完成定义|typecheck|scope|原子写|判据/.test(t)) return 'process';
  return 'OTHER';
}

// ------------------------------------------------------- domain file build

function domainHeader(d) {
  return [
    `# ${d.title} — CyberSlots 规则`,
    '',
    '> 本文件是根 `AGENTS.md` 的分域正文（由 `scripts/agents-md.mjs` 拆分而来）。',
    '> 契约编号为全局稳定 ID，代码中以「契约 N」引用；**编号不随分域改变**。',
    '> 修改后运行 `node scripts/agents-md.mjs sync` 重生成 `docs/agents/INDEX.md` 标题索引。',
    '',
  ].join('\n');
}

function buildDomainFiles({ contractsByDomain, namedByDomain }) {
  fs.mkdirSync(DIR, { recursive: true });
  for (const d of DOMAINS) {
    const contracts = (contractsByDomain.get(d.key) || []).sort((a, b) => a.n - b.n);
    const named = namedByDomain.get(d.key) || [];
    const parts = [domainHeader(d)];
    if (named.length) {
      parts.push('## 具名规范\n');
      parts.push(named.map((s) => s.trimEnd()).join('\n\n'));
      parts.push('');
    }
    parts.push(CONTRACT_HEADING);
    parts.push('');
    parts.push(contracts.map((c) => c.text).join('\n\n'));
    parts.push('');
    fs.writeFileSync(path.join(DIR, d.file), parts.join('\n'), 'utf8');
  }
}

// --------------------------------------------------------------- index

/** 全量契约标题索引（docs/agents/INDEX.md 全文；不注入上下文，供按关键词检索编号）。 */
function buildFullIndex(contractsByDomain) {
  const lines = [
    '# 契约标题索引 — CyberSlots',
    '',
    '> 由 `node scripts/agents-md.mjs sync` 从 `docs/agents/<域>.md` 生成，**勿手改**；`agents-md check` 校验漂移。',
    '> 用法：按关键词搜到编号与领域，再到领域文件搜 `^N\\. \\*\\*` 读正文。标题只是目录，约束在正文。',
    '',
  ];
  for (const d of DOMAINS) {
    const contracts = (contractsByDomain.get(d.key) || []).sort((a, b) => a.n - b.n);
    if (!contracts.length) continue;
    lines.push(`## ${d.title} → [\`${d.file}\`](${d.file})`);
    for (const c of contracts) lines.push(`${c.n}. ${c.title}`);
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * AGENTS.md 标记区：路由说明 + 每领域一行路由。
 * 不含契约条数，新增契约只重写 INDEX.md、不改动 AGENTS.md（减少并发会话冲突）。
 */
function buildRoutes() {
  return [
    '**动手前按改动面命中下列领域（可多命中）**：打开对应 `docs/agents/<域>.md`，按关键词检索相关契约并读完正文再动手。契约正文只在领域文件，本区只做路由。',
    '契约编号全局稳定，代码里以「契约 N」引用；查编号或按关键词找契约 → [`docs/agents/INDEX.md`](docs/agents/INDEX.md)（全量标题索引，生成物），再到领域文件搜 `^N\\. \\*\\*` 读正文。',
    `新增/修改契约：编辑领域文件 \`## 契约\` 节，然后运行 \`node scripts/agents-md.mjs sync\`（重生成 INDEX.md 与本标记区，勿手改）。契约正文与标题**禁止回流 AGENTS.md**：\`agents-md check\` 守 AGENTS.md ≤ ${AGENTS_BUDGET_BYTES} 字节。`,
    '',
    ...DOMAINS.map((d) => `- **${d.title}** → [\`docs/agents/${d.file}\`](docs/agents/${d.file})：${d.trigger}`),
  ].join('\n');
}

function replaceIndexRegion(text, indexBody) {
  const s = text.indexOf(START);
  const e = text.indexOf(END);
  if (s < 0 || e < 0 || e < s) throw new Error(`AGENTS.md 缺少索引标记 ${START} / ${END}`);
  return text.slice(0, s + START.length) + '\n' + indexBody + '\n' + text.slice(e);
}

function gatherFromDomainFiles() {
  const byDomain = new Map();
  const flat = new Map();
  const duplicates = [];
  for (const d of DOMAINS) {
    const p = path.join(DIR, d.file);
    if (!fs.existsSync(p)) continue;
    const cs = parseDomainFile(p);
    byDomain.set(d.key, cs);
    for (const c of cs) {
      if (flat.has(c.n)) duplicates.push({ n: c.n, a: flat.get(c.n).domain, b: d.key });
      else flat.set(c.n, { ...c, domain: d.key });
    }
  }
  return { byDomain, flat, duplicates };
}

// --------------------------------------------------------------- migrate

function cmdMigrate() {
  const lines = readLines(AGENTS);
  const h2 = [];
  lines.forEach((l, i) => { if (/^## /.test(l)) h2.push(i); });
  if (!h2.length) throw new Error('AGENTS.md 无 ## 段落');

  const headEnd = h2[0];
  const head = lines.slice(0, headEnd);
  const archBody = head.slice(4).join('\n').trimEnd();          // L5..headEnd-1
  const coreHead = head.slice(0, 4).join('\n');                 // # 标题 + 速览

  const contractsByDomain = new Map(DOMAINS.map((d) => [d.key, []]));
  const namedByDomain = new Map(DOMAINS.map((d) => [d.key, []]));
  const coreSections = [];
  let mobileIntro = '';

  for (let k = 0; k < h2.length; k++) {
    const start = h2[k];
    const end = k + 1 < h2.length ? h2[k + 1] : lines.length;
    const heading = lines[start];
    const body = lines.slice(start, end).join('\n').trimEnd();

    if (heading.startsWith(CONTAINER_HEADING)) {
      const bodyLines = lines.slice(start, end);
      const firstContract = bodyLines.findIndex((l) => CONTRACT_LINE_RE.test(l));
      const introLines = bodyLines.slice(1, firstContract < 0 ? bodyLines.length : firstContract)
        .filter((l) => l.trim() && !l.startsWith('## '));
      mobileIntro = introLines.join(' ').trim();
      const contracts = parseContractLines(bodyLines.slice(firstContract));
      for (const c of contracts) {
        const key = classify(c.n, c.title);
        const list = contractsByDomain.get(key) || contractsByDomain.get('ui');
        list.push(c);
      }
      continue;
    }
    if (KEEP_SECTIONS.some((k2) => heading.includes(k2))) { coreSections.push(body); continue; }
    const mapped = SECTION_DOMAIN.find(([k2]) => heading.includes(k2));
    if (mapped) { (namedByDomain.get(mapped[1]) || []).push(body); continue; }
    // 未登记的具名节：保守放进 process 域，绝不丢。
    (namedByDomain.get('process') || []).push(body);
  }

  // 校验契约无遗漏/重复
  const all = [...contractsByDomain.values()].flat();
  const seen = new Set();
  for (const c of all) {
    if (seen.has(c.n)) throw new Error(`契约编号重复：${c.n}`);
    seen.add(c.n);
  }

  // 架构正文落盘
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(
    path.join(DIR, ARCH_FILE),
    `# 架构与子系统速览 — CyberSlots\n\n> 由根 \`AGENTS.md\` 头部架构块拆分而来。\n\n${archBody}\n`,
    'utf8',
  );
  buildDomainFiles({ contractsByDomain, namedByDomain });
  if (mobileIntro) {
    const p = path.join(DIR, 'mobile.md');
    const cur = read(p);
    fs.writeFileSync(p, cur.replace('## 具名规范', `## 概述\n\n${mobileIntro}\n\n## 具名规范`), 'utf8');
  }

  // 基线快照（内容保真用，不入库）
  fs.mkdirSync(path.dirname(BASELINE), { recursive: true });
  fs.writeFileSync(BASELINE, read(AGENTS), 'utf8');

  // 新 AGENTS.md
  const coreText = [
    coreHead.replace(/^# AGENTS\.md/, '# AGENTS.md'),
    '',
    '各子系统架构与模块职责详见 [`docs/agents/architecture.md`](docs/agents/architecture.md)。',
    '',
    '## 规则路由（强制）',
    '',
    START,
    buildRoutes(),
    END,
    ...coreSections.flatMap((s) => ['', s.trimEnd()]),
    '',
  ].join('\n');
  fs.writeFileSync(AGENTS, coreText, 'utf8');
  fs.writeFileSync(INDEX_FILE, buildFullIndex(contractsByDomain), 'utf8');

  const total = all.length;
  console.log(`[agents-md] migrate 完成：契约 ${total} 条 → ${DOMAINS.length} 个领域文件；AGENTS.md ${read(AGENTS).length} 字符。`);
}

// ------------------------------------------------------------------ sync

function cmdSync() {
  const { byDomain } = gatherFromDomainFiles();
  fs.writeFileSync(INDEX_FILE, buildFullIndex(byDomain), 'utf8');
  fs.writeFileSync(AGENTS, replaceIndexRegion(read(AGENTS), buildRoutes()), 'utf8');
  const n = [...byDomain.values()].flat().length;
  console.log(`[agents-md] sync 完成：INDEX.md 已按 ${n} 条契约重写，AGENTS.md 路由区已同步。`);
}

// ----------------------------------------------------------------- check

function checkCore({ agentsText, indexText, flat, codeRefs, duplicates = [] }) {
  const errors = [];
  // 1. 编号唯一（跨领域文件，由 gather 收集）
  for (const d of duplicates) errors.push(`契约编号 ${d.n} 在 ${d.a} 与 ${d.b} 重复`);
  // 2. AGENTS.md 路由区与 DOMAINS 一致
  if (extractIndex(agentsText) !== buildRoutes().trim()) {
    errors.push('AGENTS.md 路由区与 DOMAINS 漂移（运行 sync 重生成）');
  }
  // 3. INDEX.md 与领域文件一致
  if (indexText.trim() !== buildFullIndex(groupFlat(flat)).trim()) {
    errors.push('docs/agents/INDEX.md 与 docs/agents/*.md 漂移（运行 sync 重生成）');
  }
  // 4. AGENTS.md 体积预算（每次请求全量注入，超限即挤占上下文）
  const bytes = Buffer.byteLength(agentsText, 'utf8');
  if (bytes > AGENTS_BUDGET_BYTES) {
    errors.push(`AGENTS.md 体积超限：${bytes} 字节 > ${AGENTS_BUDGET_BYTES}（契约正文/标题放 docs/agents/，勿回流 AGENTS.md）`);
  }
  // 5. 代码引用可解析
  for (const n of codeRefs) {
    if (!flat.has(n)) errors.push(`代码引用「契约 ${n}」在 docs/agents/ 中不存在`);
  }
  return errors;
}

/** 领域文档体积预算：AI 改某个子系统前要读整篇领域契约，体积就是上下文税。 */
function readDocBudget() {
  if (!fs.existsSync(DOC_BUDGET)) return { files: {}, history: [] };
  return JSON.parse(read(DOC_BUDGET));
}

/** 领域文档现值（字节）。只算 DOMAINS 里登记的文件，architecture.md 不设预算。 */
function docBytes() {
  const m = new Map();
  for (const d of DOMAINS) {
    const p = path.join(DIR, d.file);
    if (fs.existsSync(p)) m.set(d.file, Buffer.byteLength(read(p), 'utf8'));
  }
  return m;
}

/** 只减不增：预算里登记的每个文件都不得超出现值上限；未登记的文件本期不设预算。 */
function checkDocBudgets(actual, budget) {
  const errors = [];
  for (const [file, entry] of Object.entries(budget.files ?? {})) {
    const bytes = actual.get(file);
    if (bytes === undefined) {
      errors.push(`docs/agents/${file} 在体积预算里但文件不存在（基线陈旧，跑 budget --update --reason <理由>）`);
      continue;
    }
    if (bytes > entry.max) {
      errors.push(
        `docs/agents/${file} 体积 ${bytes} > 预算 ${entry.max}（领域文档只减不增：新规则优先写成门禁/回放断言；确需增长跑 budget --update --reason <理由>）`,
      );
    }
  }
  return errors;
}

/** 一次性迁移保真：契约正文须与拆分前基线逐字节相等（不进永久门禁，见 verify-migration）。 */
function checkFidelity(flat, baselineText) {
  const errors = [];
  const base = baselineParse(baselineText);
  for (const [n, bc] of base) {
    const cur = flat.get(n);
    if (!cur) { errors.push(`内容保真：契约 ${n} 在拆分后丢失`); continue; }
    if (cur.text !== bc.text) errors.push(`内容保真：契约 ${n} 正文与基线不一致`);
  }
  for (const n of flat.keys()) if (!base.has(n)) errors.push(`内容保真：契约 ${n} 为基线外新增（无基线对照）`);
  return errors;
}

function extractIndex(text) {
  const s = text.indexOf(START);
  const e = text.indexOf(END);
  if (s < 0 || e < 0) return '';
  return text.slice(s + START.length, e).trim();
}
function groupFlat(flat) {
  const m = new Map();
  for (const [n, c] of flat) {
    if (!m.has(c.domain)) m.set(c.domain, []);
    m.get(c.domain).push({ n, title: c.title });
  }
  return m;
}
function baselineParse(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const idx = lines.findIndex((l) => l.startsWith(CONTAINER_HEADING));
  const m = new Map();
  if (idx < 0) return m;
  for (const c of parseContractLines(lines.slice(idx + 1))) m.set(c.n, c);
  return m;
}
function collectCodeRefs() {
  const roots = ['src', 'mobile/src', 'scripts', 'test'].map((d) => path.join(ROOT, d));
  const refs = new Set();
  for (const root of roots) {
    for (const f of walk(root)) {
      if (path.resolve(f) === path.resolve(fileURLToPath(import.meta.url))) continue; // 跳过本脚本
      const txt = read(f);
      let m;
      CODE_REF_RE.lastIndex = 0;
      while ((m = CODE_REF_RE.exec(txt))) refs.add(Number(m[1]));
    }
  }
  return refs;
}

function cmdCheck(selftest) {
  const agentsText = read(AGENTS);
  const indexText = fs.existsSync(INDEX_FILE) ? read(INDEX_FILE) : '';
  const { flat, duplicates } = gatherFromDomainFiles();
  const codeRefs = collectCodeRefs();

  let errors = checkCore({ agentsText, indexText, flat, codeRefs, duplicates });
  errors = errors.concat(checkDocBudgets(docBytes(), readDocBudget()));

  if (selftest) errors = errors.concat(runSelftest({ agentsText, indexText, flat }));

  const cov = `契约 ${flat.size} 条 / 领域 ${DOMAINS.length} / 代码引用 ${codeRefs.size} 个编号`;
  if (errors.length) {
    console.error(`[agents-md] check 失败（${cov}）：`);
    for (const e of errors.slice(0, 40)) console.error('  ✗ ' + e);
    if (errors.length > 40) console.error(`  … 其余 ${errors.length - 40} 条省略`);
    process.exit(1);
  }
  console.log(`[agents-md] check 通过（${cov} / AGENTS.md ${Buffer.byteLength(agentsText, 'utf8')}/${AGENTS_BUDGET_BYTES} 字节）。`);
}

/** 一次性迁移保真验证：对照 .dev/agents-split-baseline.md 断言契约正文逐字节未变。 */
function cmdVerifyMigration() {
  if (!fs.existsSync(BASELINE)) {
    console.error('[agents-md] verify-migration 失败：缺少基线 .dev/agents-split-baseline.md');
    process.exit(1);
  }
  const { flat } = gatherFromDomainFiles();
  const errors = checkFidelity(flat, read(BASELINE));
  const base = baselineParse(read(BASELINE));
  const cov = `基线契约 ${base.size} 条 / 现行 ${flat.size} 条`;
  if (errors.length) {
    console.error(`[agents-md] verify-migration 失败（${cov}）：`);
    for (const e of errors.slice(0, 40)) console.error('  ✗ ' + e);
    process.exit(1);
  }
  console.log(`[agents-md] verify-migration 通过（${cov}）：契约正文与拆分前逐字节一致。`);
}

/** 合成反例：证明编号重复 / 路由漂移 / INDEX 漂移 / 体积超限 / 悬空引用 / 保真都会被判红。 */
function runSelftest(good) {
  const errs = [];
  const base = { ...good, codeRefs: new Set() };
  const redFor = (label, input, needle) => {
    if (!checkCore({ ...base, ...input }).some((e) => e.includes(needle))) errs.push(`[selftest] ${label}未被检出`);
  };
  redFor('编号重复', { duplicates: [{ n: 999999, a: 'a', b: 'b' }] }, '重复');
  redFor('悬空代码引用', { codeRefs: new Set([987654]) }, '不存在');
  redFor('路由漂移', { agentsText: good.agentsText.replace(/^- \*\*/m, '- **X') }, '路由区');
  redFor('INDEX 漂移', { indexText: `${good.indexText}\n987654. 伪造契约\n` }, 'INDEX.md');
  redFor('体积超限', { agentsText: good.agentsText + 'x'.repeat(AGENTS_BUDGET_BYTES) }, '体积超限');
  const baseErr = checkFidelity(good.flat, '# AGENTS.md\n## 移动端无硬线\n1. **X**：y\n').filter((e) => e.includes('内容保真'));
  if (!baseErr.length) errs.push('[selftest] 基线保真未被检出');
  const budgetErr = checkDocBudgets(new Map([['engine.md', 999]]), { files: { 'engine.md': { max: 10 } } });
  if (!budgetErr.some((e) => e.includes('只减不增'))) errs.push('[selftest] 领域文档超预算未被检出');
  const staleErr = checkDocBudgets(new Map(), { files: { 'engine.md': { max: 10 } } });
  if (!staleErr.some((e) => e.includes('基线陈旧'))) errs.push('[selftest] 预算指向缺失文件未被检出');
  return errs;
}

/** 领域文档体积预算：只读清单 / --update 显式刷新（任何上涨必须带理由，留档进 history）。 */
function cmdBudget() {
  const actual = docBytes();
  const budget = readDocBudget();
  const argv = process.argv;
  const update = argv.includes('--update');
  const reasonIdx = argv.indexOf('--reason');
  const reason = reasonIdx >= 0 ? argv[reasonIdx + 1] : undefined;
  const addIdx = argv.indexOf('--add');
  const add = addIdx >= 0 ? argv[addIdx + 1] : undefined;
  const known = Object.keys(budget.files ?? {});
  if (!update) {
    const files = known.length ? known : [];
    if (!files.length) { console.log('[agents-md] 未登记任何领域文档体积预算。'); return; }
    for (const file of files) {
      const bytes = actual.get(file);
      const max = budget.files[file].max;
      const state = bytes === undefined ? '文件缺失' : bytes > max ? `超预算 +${bytes - max}` : `余量 ${max - bytes}`;
      console.log(`  ${file.padEnd(22)} ${String(bytes ?? '-').padStart(7)} / ${String(max).padStart(7)}  ${state}`);
    }
    return;
  }
  if (!reason) throw new Error('budget --update 必须带 --reason <理由>（预算上涨要留档，别静默放宽）');
  if (add && !actual.has(add)) throw new Error(`--add ${add}：docs/agents/ 下没有这个文件`);
  const at = new Date().toISOString().slice(0, 10);
  const files = {};
  const history = [...(budget.history ?? [])];
  const targets = [...new Set([...known, ...(add ? [add] : [])])];
  for (const file of targets) {
    const bytes = actual.get(file);
    if (bytes === undefined) continue;
    const prev = budget.files?.[file]?.max;
    files[file] = { max: bytes, updatedAt: at, reason };
    if (bytes !== prev) history.push({ at, file, from: prev ?? null, to: bytes, reason });
  }
  const next = {
    $comment: 'docs/agents/*.md 体积预算（只减不增）：check 超预算即红；上涨必须 budget --update --reason <理由> 并留档。',
    files,
    history,
  };
  fs.writeFileSync(DOC_BUDGET, JSON.stringify(next, null, 2) + '\n', 'utf8');
  console.log(`[agents-md] 体积预算已刷新（${Object.keys(files).length} 个文件，新增 ${history.length - (budget.history ?? []).length} 条记录）。`);
}

// ----------------------------------------------------------------- preview

function cmdPreview() {
  const lines = readLines(AGENTS);
  const idx = lines.findIndex((l) => l.startsWith(CONTAINER_HEADING));
  const contracts = parseContractLines(lines.slice(idx + 1));
  const counts = {};
  const other = [];
  for (const c of contracts) {
    const k = classify(c.n, c.title);
    counts[k] = (counts[k] || 0) + 1;
    if (k === 'OTHER') other.push(c.n + ' ' + c.title);
  }
  console.log(`契约总数 ${contracts.length}`);
  for (const [k, v] of Object.entries(counts).sort((a, b) => b[1] - a[1])) console.log('  ' + k.padEnd(18) + v);
  if (other.length) { console.log('=== OTHER ==='); for (const o of other) console.log('  ' + o); }
}

// -------------------------------------------------------------------- main

const cmd = process.argv[2] || 'check';
const selftest = process.argv.includes('--selftest');
try {
  if (cmd === 'preview') cmdPreview();
  else if (cmd === 'migrate') cmdMigrate();
  else if (cmd === 'sync') cmdSync();
  else if (cmd === 'check') cmdCheck(selftest);
  else if (cmd === 'budget') cmdBudget();
  else if (cmd === 'verify-migration') cmdVerifyMigration();
  else { console.error(`未知命令：${cmd}`); process.exit(2); }
} catch (err) {
  console.error(`[agents-md] ${err.message}`);
  process.exit(1);
}

/**
 * engineCapability.rules — 能力面的**门禁规则**（Phase 3）。
 *
 * 与 `engineParity.guard` 的分工：guard 管「注册/兜底散点面有没有登记」，
 * 本模块管「**能力声明**与源码/消费闭环是否自洽」。六条规则：
 *
 *  ① `CAPABILITY_ANCHOR_MISSING` —— native/emulated 登记的锚点必须**存在且未被 skip**
 *     （「契约锚点必须存在且未被跳过」从人工核对变机器检查，方案 §Phase 3 #15）。
 *  ② `CAPABILITY_SOURCE_DRIFT` —— 命令型面的声明必须与源码实况一致：
 *     adapter-method 的 native 必须有实现、unsupported 必须没有实现。
 *     ⚠ **版本门引擎**（claude / antigravity）的「声明 native 但实例无实现」是**预期
 *     降级**（旧 CLI 摘方法），故对它们只查「unsupported 却有实现」这一个方向。
 *  ③ `CAPABILITY_CONSUMED_MISSING` —— 每个快照位必须有 ≥1 个 UI/编排消费点，
 *     否则是**死字段**（声明了没人用，形同虚设，方案 §Phase 3 #12）。
 *     判据前先剥注释：注释里提到 `capabilities.<bit>` 不算消费。
 *  ④ `SILENT_STUB` —— 命令型可选方法体不得是「裸 return / 空体」的假实现
 *     （方案 §约束 1：严禁空实现）。豁免两类：事件型面（无方法体可查）、
 *     接口注释已声明的「只记账 + 标记待生效」同步记账方法（走 allowlist）。
 *  ⑤ `LEGACY_RATCHET` —— legacy 格**计数单调不升**（方案 §Phase 3 #14）。
 *  ⑥ `ADAPTER_SOURCE_MISSING` —— `ADAPTER_SOURCE` 键集必须覆盖声明表全部引擎
 *     （漏引擎会让规则 ② / ④ 对它静默跳过，是**假绿通道**）。
 *
 * 全部为**纯函数 + 可注入源码**，便于 `--selftest` 用合成样本证明「真会拦」。
 *
 * ## 已知局限（诚实声明，对抗评审列出；均为**假绿通道**而非现行误报）
 *
 *   · **E2 缩进敏感**：`methodBody` 要求成员从第 3 列（2 空格缩进）起。仓内 7 个
 *     adapter 全部 2 空格缩进，故规则实际生效；但若将来某引擎用 4 空格缩进或箭头
 *     函数成员，规则 ② / ④ 会**漏抽**（返回 undefined → 静默放行）。改法：把
 *     `[ 	]{2}` 放宽为 `[ 	]+` 并加「缩进一致性」自检。
 *   · **E3 消费点按拼接文本判**：6 个消费文件拼成一整块再跑正则。已先逐文件
 *     `stripCommentsForStub` 剥注释（注释不再算消费），但**字符串字面量内**同形
 *     文本仍可能命中（如 `'capabilities.goal'`）；改法：逐文件解析而非拼接。
 *   · **F2/F3 锚点按子串判**：`anchorExists` 用 `indexOf(title)`，故标题被抽成常量
 *     再引用、或只在注释里抄一遍，都会判「存在」。锚点标题长且唯一，实际风险低；
 *     改法：要求标题出现在 `it(` / `describe(` 的**参数位**。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  CAPABILITY_FACE_IDS,
  CAPABILITY_FACE_META,
  ENGINE_CAPABILITIES,
  FACE_ADAPTER_MEMBER,
  SNAPSHOT_BIT_FACE,
  checkCapabilityConsistency,
  type CapabilityFaceId,
  type CapabilitySnapshotBits,
} from '../src/shared/engineCapabilities';
import type { EngineId } from '../src/shared/types';
import type { Violation } from './engineParity.guard';
import { ENGINE_PARITY, LEGACY_CELL_BASELINE } from './engineParity.matrix';

const ROOT = process.cwd();
const cache = new Map<string, string | undefined>();
function readSource(rel: string): string | undefined {
  if (!cache.has(rel)) {
    try {
      cache.set(rel, readFileSync(join(ROOT, rel), 'utf8'));
    } catch {
      cache.set(rel, undefined);
    }
  }
  return cache.get(rel);
}

/** 适配器源码路径（命令型面「实现存在性」核对的对象）。
 *
 *  ⚠ 键集 = `EngineId`（`omp` 已是其成员）——
 *  信息与 `test/engineCapabilityEmitParity.test.ts` 的 `ADAPTER_SRC` **手写两份**，
 *  两处必须同步（该重复是既有的，见 plan「最容易漏登记 Top 10」第 8 条）。
 *  本表的**覆盖性**由规则 ⑥ `collectAdapterSourceCoverage` 机器核对：漏一个引擎
 *  会让规则 ② / ④ 对它静默跳过（假绿），故缺键必须报 `ADAPTER_SOURCE_MISSING`。
 *
 */
export const ADAPTER_SOURCE: Record<EngineId, string> = {
  kimi: 'src/main/engine/kimi/KimiKapAdapter.ts',
  codex: 'src/main/engine/codex/CodexAdapter.ts',
  opencode: 'src/main/engine/opencode/OpencodeAdapter.ts',
  'omp': 'src/main/engine/omp/OmpAdapter.ts',
  antigravity: 'src/main/engine/antigravity/AntigravityAdapter.ts',
  claude: 'src/main/engine/claude/ClaudeAdapter.ts',
  dsh: 'src/main/engine/dsh/DshAdapter.ts',
  pi: 'src/main/engine/pi/PiAdapter.ts',
};

/**
 * **版本门引擎**：adapter 构造期会按 CLI 版本主动摘掉方法（实例属性遮蔽原型），
 * 故「声明 native 但实例无实现」对它们是**预期降级**，不记漂移。
 *
 * **权威真源 = 主进程 `engineCapabilityAudit.VERSION_GATED`**。这里刻意**不 import**
 * 它：本模块被 `.agents/skills/engine-onboard/parity-report.mjs` 用 esbuild 打包
 * （platform=node，无 `@shared` 别名），而 audit → compatAudit 链带 `@shared/ipc` /
 * `@shared/engineCapabilities` 别名导入，打包会直接失败（实测）。故保留只读副本，
 * 由 `engineCapability.rules.test.ts` 的**两处源码集合同源断言**看守漂移。
 * antigravity 豁免语义逐字保留（冻结纪律：只动 test 侧引用，不改 main 侧语义）。
 */
export const VERSION_GATED_ENGINES: readonly EngineId[] = ['claude', 'antigravity'];

/**
 * `SILENT_STUB` 豁免名单：接口注释已明写「只记账 + 标记待生效」的**同步记账方法**
 * —— 它们合法地没有 await/throw（真正的换进程发生在回合边界），不是假实现。
 * 与 `EngineAdapter` 上的注释一一对应。
 */
export const SILENT_STUB_EXEMPT: ReadonlySet<string> = new Set([
  'setSubagentModels',
  'setBuiltinAgentSwitches',
  'setBuiltinAgentTakeovers',
]);

/**
 * 能力位的**消费点**声明：这些文件里必须至少有一处引用（否则死字段）。
 *
 * ⚠ 现状（Phase 5 对账结论，诚实记录）：`fork` 位**全仓无消费点** —— 桌面 sidechat
 * 不按它门控，因为 fork 对用户恒可用（原生 `adapter.fork` 失败即回落历史种子重放，
 * 见 `SessionManager.forkSession` 的 `useSeed` 分支）。故该位是**真死字段**，
 * 但**不是缺陷**：fork 面在所有引擎都标 native/emulated，UI 无需按位收敛。
 * 该发现由 `CAPABILITY_CONSUMED_MISSING` 报出；按方案 §Phase 5 #21「修完后门禁转硬」
 * 的纪律，它当前**只警告**（`engineParity.guard.collectReport`）。若将来确要收敛
 * （例如给某引擎真的去掉 fork），应改为硬违例并从快照里删掉该位。
 */
export const CAPABILITY_CONSUMER_FILES: readonly string[] = [
  'src/renderer/src/components/Composer.tsx',
  'src/renderer/src/store/chatStore.ts',
  'src/main/remote/rpcHandler.ts',
  'mobile/src/pages/SessionPage.tsx',
  'mobile/src/components/SessionToolbar.tsx',
  'mobile/src/components/GoalStatusPill.tsx',
];

/** 已知的**已登记**无消费点能力位（只警告；还清后从名单删除 —— 可进可出）。 */
export const CAPABILITY_CONSUMED_WAIVED: ReadonlySet<string> = new Set(['fork']);

// ---------------------------------------------------------------- 工具

/** 括号配对（跳过字符串与注释）；返回闭合括号下标，找不到返回 -1。 */
function matchBracket(src: string, open: number): number {
  const closeOf: Record<string, string> = { '{': '}', '[': ']', '(': ')' };
  const openCh = src[open]!;
  const closeCh = closeOf[openCh];
  if (!closeCh) return -1;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      for (i++; i < src.length; i++) {
        if (src[i] === '\\') i++;
        else if (src[i] === quote) break;
      }
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i = src.indexOf('\n', i);
      if (i < 0) break;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 类成员定义（含签名与花括号体）；找不到返回 undefined。
 *
 * ⚠ **不能取「第一个 `{`」当方法体起点**：返回类型里就常带花括号
 * （`async fork(): Promise<{ engineSessionId: string } | null> {` —— 实测把类型
 * 当成了方法体，于是 `await this.api(...)` 全在体外，静默 stub 规则整批假阳性）。
 * 故：先括号配对参数表，再从 `)` 之后按**尖括号深度**跳过泛型，取深度 0 的首个 `{`。
 * 属性形态（`readonly x: T = …`）无方法体，返回该行。
 */
export function methodBody(src: string, member: string): string | undefined {
  const re = new RegExp(
    `(?:^|\\n)[ \\t]{2}(?:(?:public|private|protected)\\s+)?(?:async\\s+)?(?:readonly\\s+)?${member}\\s*[(<:=]`,
  );
  const m = re.exec(src);
  if (!m) return undefined;
  const at = m.index + (m[0].startsWith('\n') ? 1 : 0);
  const lineEnd = src.indexOf('\n', at);
  const paren = src.indexOf('(', at);
  const colon = src.indexOf(':', at);
  // 属性形态：成员名后直接是 `:`（`readonly x: ReadonlySet<string> = …`）→ 无方法体。
  if (paren < 0 || (colon >= 0 && colon < paren)) {
    return src.slice(at, lineEnd < 0 ? undefined : lineEnd);
  }
  const parenClose = matchBracket(src, paren);
  if (parenClose < 0) return undefined;
  // 从 `)` 起按尖括号深度找方法体的 `{`。
  let angle = 0;
  for (let i = parenClose + 1; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '<') angle++;
    else if (ch === '>') angle = Math.max(0, angle - 1);
    else if (ch === ';' && angle === 0) return undefined; // 抽象签名（无体）
    else if (ch === '{' && angle === 0) {
      const close = matchBracket(src, i);
      return close < 0 ? undefined : src.slice(at, close + 1);
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- 工具

/**
 * 剥掉注释（块注释 + 行注释），用于 SILENT_STUB 的「真实现判据」。
 *
 * 为什么不复用 `engineParity.guard.stripComments`：那条按行尾 ` // ` 切，会把
 * 字符串字面量里的 ` // ` 也切掉（已知局限）；本模块要求**独立可测**且语义收窄。
 * 这里只处理两种形态，且**保留字符串内容**（避免把 `'a=b'` 里的 `=` 误当赋值）：
 *   · 块注释 `/* … *\/`；
 *   · 行注释 `// …`（**不在字符串内**才算）。
 */
export function stripCommentsForStub(src: string): string {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out += ch;
      for (i++; i < src.length; i++) {
        out += src[i];
        if (src[i] === '\\') {
          if (i + 1 < src.length) out += src[++i];
          continue;
        }
        if (src[i] === quote) break;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      const nl = src.indexOf('\n', i);
      if (nl < 0) break;
      i = nl - 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    out += ch;
  }
  return out;
}

// ---------------------------------------------------------------- 规则

/** ① 锚点存在且未 skip（复用声明层的双向自检，只跑锚点那半边）。
 *
 */
export function collectCapabilityAnchorViolations(read: (rel: string) => string | undefined = readSource): Violation[] {
  const engines = Object.keys(ENGINE_CAPABILITIES) as EngineId[];
  const v = checkCapabilityConsistency({ engines, readSource: read });
  return v
    .filter((x) => x.code === 'NATIVE_ANCHOR_MISSING' || x.code === 'EMULATED_ANCHOR_MISSING')
    .map((x) => ({ face: `capability.anchor:${x.face}`, engine: x.engine, code: x.code, detail: x.detail }));
}

/** ② 声明 ↔ 源码实现（命令型面）。 */
export function collectCapabilitySourceDrift(
  read: (rel: string) => string | undefined = readSource,
): Violation[] {
  const out: Violation[] = [];
  for (const engine of Object.keys(ADAPTER_SOURCE) as EngineId[]) {
    const src = read(ADAPTER_SOURCE[engine]);
    if (src === undefined) {
      out.push({ face: 'capability.source', engine, code: 'PROBE_FILE_MISSING', detail: `${ADAPTER_SOURCE[engine]} 读不到` });
      continue;
    }
    for (const face of CAPABILITY_FACE_IDS) {
      const meta = CAPABILITY_FACE_META[face];
      if (meta.seam !== 'adapter-method') continue;
      const member = FACE_ADAPTER_MEMBER[face];
      if (!member) continue;
      const decl = ENGINE_CAPABILITIES[engine][face];
      const has = methodBody(src, member) !== undefined;
      if (decl.state === 'unsupported' && has) {
        out.push({
          face: `capability.source:${face}`,
          engine,
          code: 'CAPABILITY_SOURCE_DRIFT',
          detail: `声明 unsupported 但源码有 ${member} 实现 —— 声明与实况矛盾`,
        });
      }
      if (decl.state === 'native' && !has && !VERSION_GATED_ENGINES.includes(engine)) {
        out.push({
          face: `capability.source:${face}`,
          engine,
          code: 'CAPABILITY_SOURCE_DRIFT',
          detail: `声明 native 但源码无 ${member} 实现，且该引擎不在版本门名单`,
        });
      }
    }
  }
  return out;
}

/** ③ 消费点存在性（死字段检测）。 */
export function collectCapabilityConsumed(
  read: (rel: string) => string | undefined = readSource,
  consumers: readonly string[] = CAPABILITY_CONSUMER_FILES,
  waived: ReadonlySet<string> = CAPABILITY_CONSUMED_WAIVED,
): Violation[] {
  const out: Violation[] = [];
  // **先逐文件剥注释再拼接**：注释里写 `capabilities.goal` 不算消费（旧实现会把
  // 「计划中的消费点」误判成已消费 → 死字段门禁假绿）。字符串字面量仍保留，
  // 故同形字面量仍可能命中（已知局限 E3，见文件头）。
  const texts = consumers.map((f) => stripCommentsForStub(read(f) ?? '')).join('\n');
  for (const bit of Object.keys(SNAPSHOT_BIT_FACE) as (keyof CapabilitySnapshotBits)[]) {
    const re = new RegExp(`capabilities\\??\\.\\s*${bit}\\b`);
    if (!re.test(texts)) {
      // 已登记的「无消费点」位只报**警告级**（在 guard 里转 warnings）；未登记者按
      // 死字段处理。这样新增位若没人用会立刻可见，而已核实的存量不阻塞迁移。
      out.push({
        face: `capability.consumed:${bit}`,
        engine: '-',
        code: waived.has(bit) ? 'CAPABILITY_CONSUMED_WAIVED' : 'CAPABILITY_CONSUMED_MISSING',
        detail: waived.has(bit)
          ? `快照位 ${bit} 无消费点（已登记豁免：该位对所有引擎**恒有可用路径** —— native 或客户端降级，故 UI 无需按位门控）`
          : `快照位 ${bit} 在任何消费点文件里都未被引用 —— 死字段（声明了没人用）`,
      });
    }
  }
  return out;
}

/** ④ 静默 stub（假实现）。 */
export function collectSilentStub(
  read: (rel: string) => string | undefined = readSource,
  exempt: ReadonlySet<string> = SILENT_STUB_EXEMPT,
): Violation[] {
  const out: Violation[] = [];
  for (const engine of Object.keys(ADAPTER_SOURCE) as EngineId[]) {
    const src = read(ADAPTER_SOURCE[engine]);
    if (src === undefined) continue;
    for (const face of CAPABILITY_FACE_IDS) {
      const meta = CAPABILITY_FACE_META[face];
      if (meta.seam !== 'adapter-method') continue; // 事件型面无方法体可查（豁免）
      const member = FACE_ADAPTER_MEMBER[face];
      if (!member || exempt.has(member)) continue; // 合法同步记账方法（豁免）
      const body = methodBody(src, member);
      if (body === undefined) continue;
      // 属性形态（readonly x: T = …）没有方法体，不判。
      if (!body.includes('{')) continue;
      // 真实现判据：体内出现 await / throw / compatAudit / emit / 适配器 I/O
      // **或任何非平凡语句**（赋值 / 方法调用 / 带表达式的 return）。
      // 只有「裸 `return <字面量>` / 空体」才算静默 stub —— 那正是「把协议写错
      // 伪装成引擎不支持」的形态。同步记账方法（无 await 但有赋值 + emit）不误杀。
      // ⚠ **必须先剥注释**：`// 不 await，直接返回` 这类注释会让下面的关键字
      // 判据误判成「有真实现」（对抗评审实测的假绿通道）。剥注释的实现在本模块内
      // 自持（不复用 parity guard 的 stripComments：那条会剥掉字符串里的 ` // `，
      // 且本模块要独立可测）。
      const bodyInner = stripCommentsForStub(body.replace(/^[^{]*\{/, ''));
      // ⚠ 判据**只作用于 bodyInner**（已剥注释）：旧实现第一条用的是 `body`
      //（含注释），于是 `// 不 await，直接返回` 这类注释会让空体假绿 —— 对抗评审
      // 实测的绕过通道。全部四条都统一到 bodyInner。
      const real =
        /\bawait\b|\bthrow\b|compatAudit|\.emit\s*\(|\bemit\s*\(|this\.api|this\.host|this\.rpc|this\.client|\.request\s*\(/.test(bodyInner) ||
        /=/.test(bodyInner) ||
        /\.\w+\s*\(/.test(bodyInner) ||
        /return\s+(?!null\b|undefined\b|false\b|true\b|0\b)[^;\s]/.test(bodyInner);
      if (!real) {
        out.push({
          face: `capability.stub:${face}`,
          engine,
          code: 'SILENT_STUB',
          detail: `${member} 的方法体内无 await/throw/compatAudit/emit —— 疑似空实现（严禁把「协议写错」伪装成「引擎不支持」）`,
        });
      }
    }
  }
  return out;
}

/** ⑤ legacy 棘轮：计数单调不升。 */
export function collectLegacyRatchet(
  matrix: Record<string, Record<string, { kind: string }>> = ENGINE_PARITY as never,
  baseline: number = LEGACY_CELL_BASELINE,
): Violation[] {
  let count = 0;
  for (const row of Object.values(matrix)) {
    for (const cell of Object.values(row)) if (cell?.kind === 'legacy') count++;
  }
  if (count > baseline) {
    return [
      {
        face: 'capability.legacy-ratchet',
        engine: '-',
        code: 'LEGACY_RATCHET',
        detail: `legacy 格计数上升：${count} > 基线 ${baseline}（棘轮只许不升；还清借款后请下调基线）`,
      },
    ];
  }
  return [];
}

/**
 * ⑥ `ADAPTER_SOURCE` 覆盖性：键集必须覆盖声明表全部引擎。
 *
 * 为什么单列：规则 ② / ④ 都按 `Object.keys(ADAPTER_SOURCE)` 迭代 —— 表里漏一个
 * 引擎时，该引擎的「声明 ↔ 源码」与「静默 stub」检查**一条都不跑**且不报错
 * （假绿通道）。新增引擎若只填声明表而漏适配器路径，本规则必须立刻可见。
 */
export function collectAdapterSourceCoverage(
  adapterSource: Readonly<Record<string, string>> = ADAPTER_SOURCE,
  engines: readonly string[] = Object.keys(ENGINE_CAPABILITIES),
): Violation[] {
  const out: Violation[] = [];
  for (const engine of engines) {
    if (engine in adapterSource) continue;
    out.push({
      face: 'capability.adapter-source',
      engine,
      code: 'ADAPTER_SOURCE_MISSING',
      detail: `ADAPTER_SOURCE 缺 ${engine} 的适配器源码路径 —— 源码漂移/stub 规则会对该引擎静默跳过`,
    });
  }
  return out;
}

/** 全部能力面规则（供门禁与 `--selftest` 共用）。 */
export function collectCapabilityRules(): Violation[] {
  return [
    ...collectCapabilityAnchorViolations(),
    ...collectCapabilitySourceDrift(),
    ...collectCapabilityConsumed(),
    ...collectSilentStub(),
    ...collectLegacyRatchet(),
    ...collectAdapterSourceCoverage(),
  ];
}

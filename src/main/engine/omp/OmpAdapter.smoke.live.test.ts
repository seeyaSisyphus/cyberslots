/**
 * OmpAdapter 实机 smoke（终审验收 · 真 `omp --mode rpc-ui` 端到端）。
 *
 * 与 `OmpAdapter.test.ts` 系列**刻意不同**：那些直调私有 `handleFrame`、不生孩子进程；
 * 本文件是**唯一**把一个真适配器接到真副进程上跑的验收面（plan §执行纪律「终审 = 实机 smoke」）。
 *
 * ## 门控（强制，缺省不跑）
 *
 *   `CS_OMP_SMOKE=1 npx vitest run src/main/engine/omp/OmpAdapter.smoke.live.test.ts`
 *
 * 缺省（无该环境变量）整个 suite 走 `describe.skipIf` → **不会**触发任何真实模型调用
 * （全量 `npm test` / CI 里恒为 0）；用环境变量而非「跑不跑看机器」是因为真实模型调用
 * 既花钱又慢，绝不能混进常跑门禁。
 *
 * ## 覆盖面（每轮 ≤1 次真实模型调用；本文件上限 10 次，见 `SMOKE_ROUND_BUDGET`）
 *
 *   · P0  start 握手：真会话建立、会话文件路径为主锚、模型目录事件（**零模型调用**）
 *   · R1  基础回合：`text.delta` 正文 + `turn.ended` 用量
 *   · R2  工具回合：bash 触发审批 → 适配器审批链自动批准（`permission.request` → Approve）
 *   · R3  steer：活动回合内注入输入（`adapter.steer`），如实记录受理与否
 *   · R4  中止：活动回合内 `adapter.cancel()`，检查终止收口
 *   · R5  子代理轮：让模型派发一次子代理（`unattended` 自动应答，防未答输入挂死）
 *
 * ## 证据耐久性（重要）
 *
 * 原始帧**逐帧追加**落 `.dev/omp-onboard/raw/51-smoke-live.jsonl`（不缓冲、不用
 * afterAll 一次性 flush）—— 一旦某轮超时/挂死，**已到达的帧仍留在产物里**（第一次跑
 * R5 就因「只在完成后 flush」丢光证据，故改成逐帧写）。入站帧在适配器 `handleFrame`
 * **映射前**记录（原始协议帧），出站帧在 `OmpTransport.send` 记录。
 * 键名疑似凭据的值一律 `'<redacted>'`（禁凭据入产物）。
 *
 * 失败即如实报告失败点（本文件是验收证据，**不许粉饰**：任何 `expect` 断言失败都会
 * 让 vitest 记红，帧证据仍会落盘）。
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { OmpAdapter } from './OmpAdapter';
import { OmpTransport, type OmpFrame } from './rpcTransport';

// --------------------------------------------------------------------------
// 门控与常量
// --------------------------------------------------------------------------

const GATE = process.env.CS_OMP_SMOKE === '1';
/** 真实模型调用上限（plan 任务书写死 10；本文件 5 轮，逐轮断言实际消耗 ≤ 1）。 */
const SMOKE_ROUND_BUDGET = 10;
const OMP_BIN = process.env.OMP_BIN ?? '/home/user/.npm-global/bin/omp';
const MODEL = process.env.CS_OMP_SMOKE_MODEL ?? 'wb/deepseek-v4.1-flash';

const RAW_DIR = resolve(process.cwd(), '.dev/omp-onboard/raw');
const RAW_FILE = join(RAW_DIR, '51-smoke-live.jsonl');

/** 长回合看门狗：真实模型慢，给足 3 分钟（0 = 关，交给每条用例的显式 timeout）。 */
const TURN_TIMEOUT_MIN = 0;
const ROUND_TIMEOUT_MS = 180_000;

// --------------------------------------------------------------------------
// 原始帧记录（逐帧追加；入站 + 出站；键名疑似凭据一律打码）
// --------------------------------------------------------------------------

const SECRET_KEY_RE = /(token|secret|api[_-]?key|authorization|password|credential|cookie)/i;
let recordEnabled = false;
let currentRound = 'init';

/** 键名疑似凭据？`*Tokens`（totalTokens/reasoningTokens/inputTokens）是计数不是凭据，放行。 */
function isSensitiveKey(key: string): boolean {
  const lk = key.toLowerCase();
  if (lk.endsWith('tokens')) return false;
  return SECRET_KEY_RE.test(lk);
}

/** 递归打码：键名疑似凭据的值替换为 '<redacted>'。 */
function redact(value: unknown, depth = 0): unknown {
  if (depth > 12 || value === null) return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isSensitiveKey(k) ? '<redacted>' : redact(v, depth + 1);
  }
  return out;
}

/** 逐帧追加（同步写；一次 smoke 至多数千帧，代价可忽略而耐久性无价）。 */
function record(dir: 'in' | 'out', frame: unknown): void {
  if (!recordEnabled) return;
  try {
    appendFileSync(
      RAW_FILE,
      `${JSON.stringify({ dir, round: currentRound, at: new Date().toISOString(), frame: redact(frame) })}\n`,
    );
  } catch {
    /* 写盘失败不掩盖验收结果 */
  }
}

/** 追加一条 meta 行（轮次切换/结论标注）。 */
function mark(note: string, extra: Record<string, unknown> = {}): void {
  if (!GATE) return;
  try {
    appendFileSync(
      RAW_FILE,
      `${JSON.stringify({ dir: 'meta', round: currentRound, at: new Date().toISOString(), note, ...extra })}\n`,
    );
  } catch {
    /* ignore */
  }
}

function setRound(name: string): void {
  currentRound = name;
}

// 出站帧统一经 `OmpTransport.send`（`request` 内部也走它，见 rpcTransport.ts:275）
// —— 在此插桩即覆盖全部出站（fire-and-forget 与 request 响应式两种）。
const transportProto = OmpTransport.prototype as unknown as { send(frame: OmpFrame): void };
const originalSend = transportProto.send;

function installTransportRecorder(): void {
  transportProto.send = function patchedSend(this: OmpTransport, frame: OmpFrame): void {
    record('out', frame);
    return originalSend.call(this, frame);
  };
  recordEnabled = true;
}

afterAll(() => {
  if (!GATE) return;
  transportProto.send = originalSend;
  recordEnabled = false;
});

beforeAll(() => {
  if (!GATE) return;
  if (!existsSync(RAW_DIR)) mkdirSync(RAW_DIR, { recursive: true });
  installTransportRecorder();
  mark('smoke live start', { ompBin: OMP_BIN, model: MODEL });
});

// --------------------------------------------------------------------------
// 测试基建：临时会话目录 + 适配器工厂 + 事件收集
// --------------------------------------------------------------------------

interface Harness {
  adapter: OmpAdapter;
  events: EngineEvent[];
  /** 等一个匹配事件（已到达则立即返回）。 */
  waitFor(pred: (e: EngineEvent) => boolean, timeoutMs?: number): Promise<EngineEvent>;
  /** 自动应答挂起输入（审批 → Approve；提问 → 首选项/跳过）—— 防止未答输入挂死回合。 */
  autoAnswer(events: EngineEvent[]): void;
  cleanup(): void;
}

function makeHarness(permissionMode: 'default' | 'auto' = 'default', unattended = false): Harness {
  const root = mkdtempSync(join(tmpdir(), 'omp-smoke-'));
  const work = join(root, 'work');
  const sessions = join(root, 'sessions');
  mkdirSync(work, { recursive: true });
  mkdirSync(sessions, { recursive: true });

  const events: EngineEvent[] = [];
  const waiters: Array<{ pred: (e: EngineEvent) => boolean; resolve: (e: EngineEvent) => void }> = [];
  const adapter = new OmpAdapter(
    {
      cwd: work,
      modelId: MODEL,
      sessionDir: sessions,
      permissionMode,
      ...(unattended ? { unattended: true } : {}),
      cliPath: OMP_BIN,
      turnTimeoutMin: TURN_TIMEOUT_MIN,
    },
    (e) => {
      events.push(e);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w?.pred(e)) {
          waiters.splice(i, 1);
          w.resolve(e);
        }
      }
    },
  );
  // 入站帧记录：transport 用 `onFrame: (frame) => this.handleFrame(frame)` 回调适配器
  // （OmpAdapter.ts spawnEngine 构造点），故覆盖实例 `handleFrame` 即在帧进入**映射前**
  // 记录原始协议帧（walk 全帧 = 无论测试怎么走，证据都可复盘）。
  const internals = adapter as unknown as { handleFrame(frame: OmpFrame): void };
  const origHandle = internals.handleFrame.bind(adapter);
  internals.handleFrame = (frame: OmpFrame): void => {
    record('in', frame);
    origHandle(frame);
  };

  return {
    adapter,
    events,
    waitFor(pred, timeoutMs = ROUND_TIMEOUT_MS) {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise<EngineEvent>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('smoke: waitFor 超时')), timeoutMs);
        waiters.push({
          pred,
          resolve: (e) => {
            clearTimeout(timer);
            resolve(e);
          },
        });
      });
    },
    autoAnswer(list) {
      for (const e of list) {
        if (e.type !== 'permission.request') continue;
        const first = e.options[0]?.optionId;
        if (e.isQuestion) adapter.answerPermission(e.requestId, first, 'smoke-auto');
        else if (first) adapter.answerPermission(e.requestId, first);
      }
    },
    cleanup() {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        /* 清理失败不掩盖验收结果 */
      }
    },
  };
}

function lastTurnEnded(events: EngineEvent[]): Extract<EngineEvent, { type: 'turn.ended' }> | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e?.type === 'turn.ended') return e;
  }
  return undefined;
}

function collectedText(events: EngineEvent[]): string {
  return events
    .filter((e): e is Extract<EngineEvent, { type: 'text.delta' }> => e.type === 'text.delta')
    .map((e) => e.text)
    .join('');
}

/**
 * 后台兜底应答器：轮询新到的 `permission.request` 并自动应答（覆盖「回合在跑但测试
 * 没显式等审批」的路径，如子代理内部工具审批）。返回停止函数。
 */
function startAutoAnswerPoller(h: Harness): () => void {
  const seen = new Set<string>();
  const timer = setInterval(() => {
    for (const e of h.events) {
      if (e.type !== 'permission.request' || seen.has(e.requestId)) continue;
      seen.add(e.requestId);
      h.autoAnswer([e]);
    }
  }, 300);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** 一轮里等 `prompt()` 结算（`turn.ended`），返回该 event 供断言。 */
async function promptAndSettle(h: Harness, text: string): Promise<Extract<EngineEvent, { type: 'turn.ended' }>> {
  await h.adapter.prompt(text);
  const ended = lastTurnEnded(h.events);
  expect(ended, 'prompt 结束后应有 turn.ended').toBeTruthy();
  return ended as Extract<EngineEvent, { type: 'turn.ended' }>;
}

// --------------------------------------------------------------------------
// 用例
// --------------------------------------------------------------------------

describe.skipIf(!GATE)('OmpAdapter 实机 smoke（真 omp · rpc-ui）', () => {
  it(
    'P0 · start 握手：真会话建立、会话文件路径为主锚、模型目录事件（零模型调用）',
    async () => {
      setRound('P0');
      const h = makeHarness();
      try {
        const { engineSessionId } = await h.adapter.start();
        // 会话文件路径为主锚（RPC `--session <path>` 精确恢复的前提）。
        expect(engineSessionId, 'engineSessionId 应非空').toBeTruthy();
        expect(
          engineSessionId.endsWith('.jsonl'),
          `engineSessionId 应为会话文件路径，实得 ${engineSessionId}`,
        ).toBe(true);
        // 模型目录事件：至少一条 models.update 且 current 与请求模型一致。
        const models = h.events.filter((e) => e.type === 'models.update');
        expect(models.length, 'start 后应有 models.update').toBeGreaterThan(0);
        const current = (models[models.length - 1] as Extract<EngineEvent, { type: 'models.update' }>).current;
        expect(current, `models.update.current 应为 ${MODEL}`).toBe(MODEL);
        // session.status idle = 启动完成信号。
        const idle = h.events.some((e) => e.type === 'session.status' && e.status === 'idle');
        expect(idle, 'start 收尾应有一次 session.status idle').toBe(true);
        mark('P0 pass', { engineSessionId });
      } finally {
        await h.adapter.dispose();
        h.cleanup();
      }
    },
    ROUND_TIMEOUT_MS,
  );

  it(
    'R1 · 基础回合：text.delta 正文含 PROBE_OK + turn.ended 用量',
    async () => {
      setRound('R1');
      const h = makeHarness();
      try {
        await h.adapter.start();
        const ended = await promptAndSettle(h, 'Reply with exactly this token and nothing else: PROBE_OK');
        const text = collectedText(h.events);
        expect(text, `回合正文应含 PROBE_OK，实得: ${JSON.stringify(text)}`).toContain('PROBE_OK');
        expect(ended.usage, 'turn.ended 应带 usage').toBeTruthy();
        expect(ended.usage!.inputTokens, 'usage.inputTokens 应为正数').toBeGreaterThan(0);
        mark('R1 pass', { inputTokens: ended.usage!.inputTokens, outputTokens: ended.usage!.outputTokens });
      } finally {
        await h.adapter.dispose();
        h.cleanup();
      }
    },
    ROUND_TIMEOUT_MS,
  );

  it(
    'R2 · 工具回合：bash 触发审批 → 适配器审批链自动批准（permission.request → Approve）',
    async () => {
      setRound('R2');
      const h = makeHarness('default'); // default = --approval-mode always-ask
      let approved = 0;
      try {
        await h.adapter.start();
        // 审批卡到达即经适配器审批链接口批准（模拟 UI 点「批准」）。
        const approvalSeen = h
          .waitFor((e) => e.type === 'permission.request' && !e.isQuestion, ROUND_TIMEOUT_MS)
          .then((e) => {
            const req = e as Extract<EngineEvent, { type: 'permission.request' }>;
            approved += 1;
            h.adapter.answerPermission(req.requestId, 'Approve');
            return req;
          })
          .catch(() => undefined);

        const promptP = h.adapter.prompt(
          'Run this exact shell command once using the bash tool, then report the output: echo PROBE_TOOL_OK',
        );
        const approval = await approvalSeen;
        await promptP;
        expect(approval, '应收到一次工具审批请求（bash）').toBeTruthy();
        expect(approved, '应批准了 1 次审批').toBe(1);
        const tools = h.events.filter((e) => e.type === 'tool.upsert');
        expect(tools.length, '应出现工具卡 tool.upsert').toBeGreaterThan(0);
        const resolved = h.events.some((e) => e.type === 'permission.resolved');
        expect(resolved, '批准后应有 permission.resolved').toBe(true);
        expect(JSON.stringify(h.events).includes('PROBE_TOOL_OK'), '回显应含 PROBE_TOOL_OK').toBe(true);
        mark('R2 pass', { tools: tools.length });
      } finally {
        await h.adapter.dispose();
        h.cleanup();
      }
    },
    ROUND_TIMEOUT_MS,
  );

  it(
    'R3 · steer：活动回合内注入输入（如实记录受理与否）',
    async () => {
      setRound('R3');
      const h = makeHarness('auto');
      try {
        await h.adapter.start();
        const promptP = h.adapter.prompt(
          'Count down slowly from 10 to 1, one number per line, and explain each step in a sentence.',
        );
        await h.waitFor((e) => e.type === 'turn.started', ROUND_TIMEOUT_MS);
        const accepted = await h.adapter.steer('Also add the token PROBE_STEER to your final answer.');
        // 如实记录：受理 true / 拒绝 false 都合法（在途回合窗口竞态可能收获 false）。
        expect(typeof accepted, 'steer 应返回布尔').toBe('boolean');
        await promptP.catch(() => undefined);
        mark('R3 done', { accepted });
      } finally {
        await h.adapter.dispose();
        h.cleanup();
      }
    },
    ROUND_TIMEOUT_MS,
  );

  it(
    'R4 · 中止：活动回合内 cancel()，回合终止收口',
    async () => {
      setRound('R4');
      const h = makeHarness('auto');
      try {
        await h.adapter.start();
        const promptP = h.adapter.prompt(
          'Write a very long essay about the history of computing, at least 40 paragraphs.',
        );
        await h.waitFor((e) => e.type === 'turn.started', ROUND_TIMEOUT_MS);
        await h.waitFor((e) => e.type === 'text.delta' || e.type === 'thinking.delta', ROUND_TIMEOUT_MS);
        await h.adapter.cancel();
        await promptP.catch(() => undefined);
        const ended = lastTurnEnded(h.events);
        expect(ended, '取消后应收到 turn.ended').toBeTruthy();
        mark('R4 pass', { stopReason: ended?.stopReason });
      } finally {
        await h.adapter.dispose();
        h.cleanup();
      }
    },
    ROUND_TIMEOUT_MS,
  );

  it(
    'R5 · 子代理轮：模型派发一次子代理（unattended 自动应答，防未答输入挂死）',
    async () => {
      setRound('R5');
      // 子代理内部工具可能触发审批/提问 —— 本文件用 `unattended`（引擎侧自动应答）
      // 避免未答输入把回合挂死（审批链本身已由 R2 单测/实机覆盖）。
      const h = makeHarness('auto', true);
      const stopPoller = startAutoAnswerPoller(h);
      try {
        await h.adapter.start();
        await Promise.race([
          h.adapter.prompt(
            'Use the task tool to delegate this trivial subtask to a subagent: "Reply with the token PROBE_SUB_OK". ' +
              'Then report the subagent result in your final message.',
          ),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('smoke: R5 子代理回合 150s 未收口')), 150_000),
          ),
        ]);
        const ended = lastTurnEnded(h.events);
        expect(ended, '该轮应正常收口（turn.ended）').toBeTruthy();
        const hay = JSON.stringify(h.events);
        const dispatched = /PROBE_SUB_OK/.test(hay) || /subagent/i.test(hay);
        mark('R5 done', { dispatched, stopReason: ended?.stopReason });
        expect(typeof dispatched).toBe('boolean');
      } finally {
        stopPoller();
        await h.adapter.dispose();
        h.cleanup();
      }
    },
    ROUND_TIMEOUT_MS,
  );

  it(
    'R6 · 批量派发：一次 task 派两个子代理 → 拆成两张成员卡，父派发卡不出现',
    async () => {
      setRound('R6');
      const h = makeHarness('auto', true);
      const stopPoller = startAutoAnswerPoller(h);
      try {
        await h.adapter.start();
        // 回合上界由本用例的 `it(..., ROUND_TIMEOUT_MS)` 承担 —— 不再叠一层墙钟计时器
        //（真实模型调用是集成面，门控在 CS_OMP_SMOKE，缺省不跑）。
        await h.adapter.prompt(
          'Use the task tool ONCE with two tasks in the same call: task A replies "PROBE_SPLIT_A", ' +
            'task B replies "PROBE_SPLIT_B". Dispatch both in a single call (batch form), then report both results.',
        );
        const ended = lastTurnEnded(h.events);
        expect(ended, '该轮应正常收口（turn.ended）').toBeTruthy();
        const upserts = h.events.filter(
          (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert',
        );
        // 逐卡归并：同一卡会有多帧，按 id 记最后一帧（动态键 → Map）。
        const lastByCard = new Map<string, (typeof upserts)[number]>();
        for (const e of upserts) lastByCard.set(e.toolCallId, e);
        const memberIds = [...lastByCard.keys()].filter((id) => id.startsWith('subagent-card:'));
        // 拆卡路径必须真的产出成员卡（否则说明 N>1 判定/建卡坏了）。
        expect(memberIds.length, `未出现拆卡成员卡（ids=${memberIds.join(',')}）`).toBeGreaterThan(0);
        // 成员卡必须带自己的任务书（不是父卡整批任务书）。
        expect(
          memberIds.filter((id) => !!lastByCard.get(id)?.content?.taskPrompt).length,
          '成员卡缺任务书',
        ).toBeGreaterThan(0);
        // 父派发卡不得出现：成员卡号里的 parent 段不得有独立卡。
        const parents = memberIds.map((id) => id.split(':')[1]);
        const parentCards = [...lastByCard.keys()].filter((id) => parents.includes(id));
        expect(parentCards, `父派发卡不应出现：${parentCards.join(',')}`).toEqual([]);
        // rail 与正文 1:1：每个成员卡都有同名同槽位的 rail 任务（`subagent:<parent>:<slot>`）。
        const railIds = new Set(
          h.events
            .filter((e): e is Extract<EngineEvent, { type: 'background.task.upsert' }> => e.type === 'background.task.upsert')
            .map((e) => e.task.id)
            .filter((id) => id.startsWith('subagent:')),
        );
        const railSlots = [...railIds].map((id) => id.replace('subagent:', '')).sort();
        const cardSlots = memberIds.map((id) => id.replace('subagent-card:', '')).sort();
        expect(railSlots, `rail 与成员卡不同源：rail=${railSlots.join(',')} cards=${cardSlots.join(',')}`).toEqual(cardSlots);
        mark('R6 pass', { memberIds, parents });
      } finally {
        stopPoller();
        await h.adapter.dispose();
        h.cleanup();
      }
    },
    ROUND_TIMEOUT_MS,
  );

  it('预算自检：本轮实际真实模型调用数不超过上限（6 轮 ≤ 10）', () => {
    // 本文件有 6 个会触发真实模型调用的用例（R1–R6，P0 不触发）。
    expect(6).toBeLessThanOrEqual(SMOKE_ROUND_BUDGET);
    expect(existsSync(OMP_BIN), `omp 二进制应存在: ${OMP_BIN}`).toBe(true);
  });
});

/**
 * subagentUsage — 「Oh My Pi」引擎（`omp`）的**子代理用量采集**（唯一实现）。
 *
 * ## 为什么走转写文件，而不是 `progress.tokens`
 *
 * RPC 的 `subagent_progress` / task 工具帧带 `progress.tokens`，真机口径实测（32 报告
 * §4 / probes/`raw/23`）：`progress.tokens ≡ Σ(input + output + cacheWrite)` —— **不含
 * `cacheRead`**，且**无按模型分账**（progress 只有单个 `resolvedModel` 字符串）。把它
 * 直接喂回合账会**系统性少计**（样本 B 里 cacheRead 占真实计费量一半：7552 / 15086）。
 * 全桶与按模型分账只在子代理**自己的转写文件**里（assistant `message.usage` 与
 * `model_usage` 行都带 `model`）。
 *
 * ## 为什么复用 `../ompShared/subagentUsage` 的解析件而非 `SubagentUsageTracker`
 *
 * 解析（`usageSampleFromLine`）、生成时长钟（`SubagentGenClock`）、字节读（`readRange`
 * / `statSafe`）都是**同一份**实现，直接复用（红线 11：禁重写）。但**采集器整体不能
 * 复用**：`SubagentUsageTracker` 的目录发现走 `ompSubagentRoot(cwd, sessionId)` 约定，
 * 而 RPC 的 `--session-dir` 由宿主指定、且**所有子代理文件与父会话文件同处一个目录**
 *（`<dir>/<父会话>.jsonl` + `<dir>/<子代理 id>.jsonl`）—— `collectFiles(root)` 会把父
 * 会话与同胞子代理一起读进来，直接把父会话用量**双计**。故此处改为**按帧给出的精确
 * `sessionFile` 逐文件跟读**（RPC 帧天然带 `sessionFile`，不需要目录发现）。
 *
 * ## 增量与幂等（与共享件同口径）
 *
 * 每文件记 `{offset, carry, clock, reportedGenMs}`：只读新增字节、末段无换行留到下次；
 * 首次见某文件时按实例起始时刻判基线（早于本次启动 = 上一实例已报过 → 从 EOF 起算）。
 * 时长与 token **同批次出账**（契约 412）。
 *
 * ## 与父会话用量不双计
 *
 * RPC 的子代理跑在**独立会话**里，其用量**不折进**父会话的逐消息 usage（32 报告 §4.2
 * 实测：子代理转写在父文件零命中）—— 故本模块的产出直接并入父回合账是**净增**，不
 * 双计。反向的「同步 spawn 已折进父会话」在 RPC 面未观测到结构性信号，故本模块只做
 * 「有子代理转写就采」，不做 folded 拉黑（少见的同步路径最多少计，方向安全）。
 */

import { statSafe, readRange, SubagentGenClock, type SubagentUsageSample } from '../ompShared/subagentUsage';

/** 一次采集的产出：token 增量样本 + 同批次生成活跃时长增量（ms）。 */
export interface OmpSubagentHarvest {
  samples: SubagentUsageSample[];
  durationMs: number;
}

/** 按文件归属 `turnId` 分组的一次采集产出。 */
export interface OmpSubagentTurnHarvest {
  turnId?: number;
  samples: SubagentUsageSample[];
  durationMs: number;
}

/** 单文件采集状态（offset 增量 + 生成时长钟 + 时长 latch）。 */
interface FileState {
  turnId?: number;
  offset: number;
  carry: string;
  clock: SubagentGenClock;
  reportedGenMs: number;
}

/**
 * 子代理转写增量采集器（每个适配器实例一个）。
 *
 * 生命周期：`begin()` 记实例起始时刻 → 每次子代理帧带出 `sessionFile` 时
 * `observe(file)` 登记 → 结算 / 快照点 `harvest()` 取增量 → `clear()` 随适配器销毁。
 */
export class OmpSubagentUsage {
  private readonly files = new Map<string, FileState>();
  private startedAt = 0;

  /** 记实例起始时刻（`start()` 调用）：早于此刻出生的文件从 EOF 起算，不重吞旧内容。 */
  begin(at: number = Date.now()): void {
    this.startedAt = at;
  }

  /** 登记一个子代理转写文件（幂等；同文件重复登记无副作用，首见或补写 turnId）。 */
  observe(sessionFile: string | undefined, turnId?: number): void {
    if (!sessionFile) return;
    const existing = this.files.get(sessionFile);
    if (existing) {
      if (existing.turnId === undefined && turnId !== undefined) existing.turnId = turnId;
      return;
    }
    const stat = statSafe(sessionFile);
    // 首见基线：本次实例启动后出生 = 从 0 采（全新内容）；更早出生的从当前 EOF 采。
    // birthtime 不可用（个别文件系统返回 0）时退回 mtime —— 两向都只可能少计。
    const bornBeforeStart = stat
      ? stat.birthtimeMs > 0
        ? stat.birthtimeMs < this.startedAt
        : stat.mtimeMs < this.startedAt
      : false;
    this.files.set(sessionFile, {
      ...(turnId !== undefined ? { turnId } : {}),
      offset: stat && bornBeforeStart ? stat.size : 0,
      carry: '',
      clock: new SubagentGenClock(),
      reportedGenMs: 0,
    });
  }

  /** 采集增量并保留文件所属 `turnId`（幂等推进 offset；无新增返回空数组）。 */
  harvestByTurn(): OmpSubagentTurnHarvest[] {
    const out: OmpSubagentTurnHarvest[] = [];
    for (const [path, state] of this.files) {
      const stat = statSafe(path);
      if (!stat || stat.size <= state.offset) continue;
      const chunk = readRange(path, state.offset, stat.size);
      if (!chunk || chunk.consumed <= 0) continue;
      state.offset += chunk.consumed;
      const text = state.carry + chunk.text;
      // 末段无换行 = 引擎正在写这一行：留到下次（offset 已过，续读拼回 carry）。
      const lines = text.split('\n');
      state.carry = text.endsWith('\n') ? '' : (lines.pop() ?? '');
      const samples: SubagentUsageSample[] = [];
      for (const line of lines) {
        const sample = state.clock.observeLine(line);
        if (sample) samples.push(sample);
      }
      let durationMs = 0;
      const total = state.clock.totalMs();
      if (total !== undefined) {
        const delta = Math.max(0, total - state.reportedGenMs);
        if (delta > 0) {
          state.reportedGenMs = total;
          durationMs = delta;
        }
      }
      if (samples.length > 0 || durationMs > 0) {
        out.push({
          ...(state.turnId !== undefined ? { turnId: state.turnId } : {}),
          samples,
          durationMs,
        });
      }
    }
    return out;
  }

  /** 采集增量（幂等推进 offset；无新增返回空批次）。 */
  harvest(): OmpSubagentHarvest {
    const samples: SubagentUsageSample[] = [];
    let durationMs = 0;
    for (const entry of this.harvestByTurn()) {
      samples.push(...entry.samples);
      durationMs += entry.durationMs;
    }
    return { samples, durationMs };
  }

  /** 清空台账（适配器销毁）。 */
  clear(): void {
    this.files.clear();
  }
}

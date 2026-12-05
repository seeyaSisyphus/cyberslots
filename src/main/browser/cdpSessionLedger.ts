/**
 * cdpSessionLedger —— 虚拟 CDP 会话的有状态域/仿真覆写账本（契约 448 叶子）。
 *
 * WebContentsDebugger 全局共享在 tab 上，一旦 Playwright / agent 通过桥接开启
 * Fetch、Profiler、CSS、HeapProfiler 或设置 CPU/Focus 仿真后 WS 断连或 session detach，
 * 若不回滚就会把僵尸拦截器或降速留在用户的真实标签页上。
 * 本账本只记录「本会话显式启用」的状态并在 dropSession / dispose 时尽力有界回滚。
 */

import { withTimeout } from "../util/async";

export interface SessionStateEntry {
  fetch?: boolean;
  profiler?: boolean;
  preciseCoverage?: boolean;
  css?: boolean;
  ruleUsageTracking?: boolean;
  heapProfiler?: boolean;
  heapSampling?: boolean;
  cpuThrottlingRate?: number;
  focusEmulation?: boolean;
  screencast?: boolean;
  interceptDrags?: boolean;
}

export interface RollbackCommand {
  method: string;
  params: Record<string, unknown>;
}

const ROLLBACK_TIMEOUT_MS = 1_500;

export class CdpSessionLedger {
  private readonly entries = new Map<string, SessionStateEntry>();

  recordCommand(
    sessionKey: string,
    method: string,
    params: Record<string, unknown> = {},
  ): void {
    let entry = this.entries.get(sessionKey);
    const ensure = (): SessionStateEntry => {
      if (!entry) {
        entry = {};
        this.entries.set(sessionKey, entry);
      }
      return entry;
    };

    switch (method) {
      case "Fetch.enable":
        ensure().fetch = true;
        return;
      case "Fetch.disable":
        if (entry) delete entry.fetch;
        break;
      case "Profiler.enable":
        ensure().profiler = true;
        return;
      case "Profiler.disable":
        if (entry) {
          delete entry.preciseCoverage;
          delete entry.profiler;
        }
        break;
      case "Profiler.startPreciseCoverage": {
        const cur = ensure();
        cur.profiler = true;
        cur.preciseCoverage = true;
        return;
      }
      case "Profiler.stopPreciseCoverage":
        if (entry) delete entry.preciseCoverage;
        break;
      case "CSS.enable":
        ensure().css = true;
        return;
      case "CSS.disable":
        if (entry) {
          delete entry.ruleUsageTracking;
          delete entry.css;
        }
        break;
      case "CSS.startRuleUsageTracking": {
        const cur = ensure();
        cur.css = true;
        cur.ruleUsageTracking = true;
        return;
      }
      case "CSS.stopRuleUsageTracking":
        if (entry) delete entry.ruleUsageTracking;
        break;
      case "HeapProfiler.enable":
        ensure().heapProfiler = true;
        return;
      case "HeapProfiler.disable":
        if (entry) {
          delete entry.heapSampling;
          delete entry.heapProfiler;
        }
        break;
      case "HeapProfiler.startSampling": {
        const cur = ensure();
        cur.heapProfiler = true;
        cur.heapSampling = true;
        return;
      }
      case "HeapProfiler.stopSampling":
        if (entry) delete entry.heapSampling;
        break;
      case "Emulation.setCPUThrottlingRate": {
        const rate = typeof params.rate === "number" ? params.rate : 1;
        if (rate > 1) {
          ensure().cpuThrottlingRate = rate;
          return;
        }
        if (entry) delete entry.cpuThrottlingRate;
        break;
      }
      case "Emulation.setFocusEmulationEnabled":
        if (params.enabled === true) {
          ensure().focusEmulation = true;
          return;
        }
        if (entry && params.enabled === false) delete entry.focusEmulation;
        break;
      case "Page.startScreencast":
        ensure().screencast = true;
        return;
      case "Page.stopScreencast":
        if (entry) delete entry.screencast;
        break;
      case "Input.setInterceptDrags":
        if (params.enabled === true) {
          ensure().interceptDrags = true;
          return;
        }
        if (entry && params.enabled === false) delete entry.interceptDrags;
        break;
      default:
        return;
    }

    if (entry && Object.keys(entry).length === 0) {
      this.entries.delete(sessionKey);
    }
  }

  getEntry(sessionKey: string): Readonly<SessionStateEntry> | undefined {
    const entry = this.entries.get(sessionKey);
    return entry ? { ...entry } : undefined;
  }

  buildRollbackCommands(sessionKey: string): RollbackCommand[] {
    const entry = this.entries.get(sessionKey);
    if (!entry) return [];
    const cmds: RollbackCommand[] = [];
    if (entry.fetch) cmds.push({ method: "Fetch.disable", params: {} });
    if (entry.preciseCoverage) cmds.push({ method: "Profiler.stopPreciseCoverage", params: {} });
    if (entry.profiler) cmds.push({ method: "Profiler.disable", params: {} });
    if (entry.ruleUsageTracking) cmds.push({ method: "CSS.stopRuleUsageTracking", params: {} });
    if (entry.css) cmds.push({ method: "CSS.disable", params: {} });
    if (entry.heapSampling) cmds.push({ method: "HeapProfiler.stopSampling", params: {} });
    if (entry.heapProfiler) cmds.push({ method: "HeapProfiler.disable", params: {} });
    if (entry.cpuThrottlingRate && entry.cpuThrottlingRate > 1) {
      cmds.push({ method: "Emulation.setCPUThrottlingRate", params: { rate: 1 } });
    }
    if (entry.focusEmulation) {
      cmds.push({ method: "Emulation.setFocusEmulationEnabled", params: { enabled: false } });
    }
    if (entry.screencast) {
      cmds.push({ method: "Page.stopScreencast", params: {} });
    }
    if (entry.interceptDrags) {
      cmds.push({ method: "Input.setInterceptDrags", params: { enabled: false } });
    }
    return cmds;
  }

  takeRollbackCommands(sessionKey: string): RollbackCommand[] {
    const cmds = this.buildRollbackCommands(sessionKey);
    this.entries.delete(sessionKey);
    return cmds;
  }

  async rollbackSession(
    sessionKey: string,
    send: (method: string, params: Record<string, unknown>) => Promise<unknown>,
    timeoutMs = ROLLBACK_TIMEOUT_MS,
  ): Promise<void> {
    const cmds = this.takeRollbackCommands(sessionKey);
    if (cmds.length === 0) return;
    for (const cmd of cmds) {
      await withTimeout(send(cmd.method, cmd.params), timeoutMs, `${cmd.method} rollback timeout`).catch(
        () => undefined,
      );
    }
  }

  clearAll(): void {
    this.entries.clear();
  }
}

/** 计算单条在途命令晚于会话关闭才落定时的即时回滚命令集。 */
export function rollbackCommandsForSingle(
  method: string,
  params: Record<string, unknown> = {},
): RollbackCommand[] {
  const temp = new CdpSessionLedger();
  temp.recordCommand("single", method, params);
  return temp.takeRollbackCommands("single");
}

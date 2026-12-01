/** 浏览器动作历史（契约 448 叶子）：条目、序号与截断策略唯一持有。 */

import type { BrowserActionRecord, BrowserToolTier } from "@shared/types";

import { truncateMain } from "../i18n";
import { log } from "../log/logger";
import type { BrowserToolDef } from "./policy";

const ACTION_HISTORY_MAX = 100;

/** 有界动作历史；只记摘要，不接触 DOM、截图或输入正文。 */
export class BrowserActionHistory {
  private readonly actions: BrowserActionRecord[] = [];
  private seq = 0;

  constructor(private readonly pushState: () => void) {}

  /** 面板读取：最新在前，返回副本。 */
  list(): BrowserActionRecord[] {
    return [...this.actions].reverse();
  }

  record(
    def: BrowserToolDef,
    summary: string,
    durationMs: number,
    ok: boolean,
    error?: string,
    sessionId?: string,
  ): void {
    const record: BrowserActionRecord = {
      sessionId,
      id: `ba-${++this.seq}`,
      tool: def.name,
      tier: def.tier as BrowserToolTier,
      summary,
      at: Date.now(),
      durationMs,
      ok,
      error,
    };
    this.actions.push(record);
    if (this.actions.length > ACTION_HISTORY_MAX)
      this.actions.splice(0, this.actions.length - ACTION_HISTORY_MAX);
    log.info("browser", "tool executed", {
      tool: def.name,
      tier: def.tier,
      summary,
      durationMs,
      ok,
      ...(error ? { error: truncateMain(error, 200) } : {}),
    });
    this.pushState();
  }
}

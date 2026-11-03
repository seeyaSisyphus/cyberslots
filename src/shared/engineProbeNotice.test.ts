/**
 * engineProbeNotice 判据锚点（两处共用：messageFold 折叠 / legacyNotes 剥离；
 * 适配器照实上报，刻意不在引擎层做专属过滤 —— 见 engineProbeNotice.ts 头注）。
 *
 * 钉住的事故形态（2026-11-03）：omp `tools.xdevNotices` 默认 true，适配器每次重建
 * 都会发 `xd://: mounted …`（32 个工具、1169 字符），旧实现无条件透传落库 → 会话
 * 首屏第 0 条 13 行灰字，且随 idle-sweep 恢复线性堆到 10 份。
 */
import { describe, expect, it } from 'vitest';

import { isEngineProbeNotice } from './engineProbeNotice';

// 真机原文（会话 c9ed1328… 落库文本的前缀片段，逐字保真）。
const REAL_MOUNTED =
  'xd://: mounted mcp__chrome_devtools_click, mcp__chrome_devtools_close_page, ' +
  'mcp__chrome_devtools_drag, mcp__chrome_devtools_emulate';

describe('isEngineProbeNotice（引擎内部工具面状态回显判据）', () => {
  it('命中 mounted / unmounted 两种真实 wire 形态', () => {
    expect(isEngineProbeNotice(REAL_MOUNTED)).toBe(true);
    expect(isEngineProbeNotice('xd://: unmounted mcp__chrome_devtools_click')).toBe(true);
    // 换行/前导空白：公告文本可能带换行，判据只看开头。
    expect(isEngineProbeNotice('\n  ' + REAL_MOUNTED)).toBe(true);
  });

  it('空工具清单（裸前缀）也命中 —— 判据不依赖列表非空', () => {
    expect(isEngineProbeNotice('xd://: mounted')).toBe(true);
    expect(isEngineProbeNotice('xd://: unmounted')).toBe(true);
    expect(isEngineProbeNotice('  xd://: mounted\n')).toBe(true);
  });

  it('不误伤普通会话公告（含 MCP 注入面降级提示）', () => {
    expect(isEngineProbeNotice('MCP 注入面降级：工具提示未送达引擎')).toBe(false);
    expect(isEngineProbeNotice('⚠ omp 未能恢复自己的会话记录，已按新会话继续')).toBe(false);
    expect(isEngineProbeNotice('🔀 额度耗尽，已自动切换账号：a → b，正在继续任务…')).toBe(false);
    expect(isEngineProbeNotice('后台任务已完成：运行测试')).toBe(false);
    expect(isEngineProbeNotice('')).toBe(false);
  });

  it('只认精确前缀：正文引用 / 同 scheme 的审批路径 / 扩展词都不命中', () => {
    // 用户让模型排查这条公告时，正文里会出现它 —— 不得因此被剥离。
    expect(isEngineProbeNotice('帮我看看 xd://: mounted mcp__foo 这条是什么意思')).toBe(false);
    expect(isEngineProbeNotice('为什么会有 xd://: mounted 公告？')).toBe(false);
    // 同 scheme 的虚拟命名空间（审批面走独立通道）不在此列。
    expect(isEngineProbeNotice('xd://propose 已提交')).toBe(false);
    expect(isEngineProbeNotice('xd://: mountedness')).toBe(false);
  });
});

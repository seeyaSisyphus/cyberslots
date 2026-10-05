/**
 * @vitest-environment jsdom
 *
 * 事故固件双端渲染锚点（桌面端）—— 2026-09-30 根治验收 1/5。
 *
 * 输入是 `@shared/mdFenceIncident` 的**逐字节原文**（会话 af0ab84c…／消息
 * 202deffe-…，97 行 / 3359 字符），走**真实渲染路径**（`MessageItem` 的 text 分支
 * → MdRender 壳 → normalizeMarkdownForRender → ReactMarkdown）。
 *
 * 旧行为（修复前，其实测证据见固件的 `MD_FENCE_INCIDENT_LEGACY`）：
 * `hasUnclosedFence=false` 且 `repairStrayFence=UNCHANGED` —— 判据挂在「扫描结束仍
 * 未闭合」上，而本条第 1 行开栏被第 19 行内层裸闭栏提前配平，扫描判定「配平」直接
 * 早退、一行不改 → 整篇 3359 字正文被解析成**单个巨型代码块**。
 *
 * 期望结构（验收 1）：
 *   · `### 一、现状：底层已通，前端为什么还锁着？` → `h3`
 *   · `1.` / `2.` → 有序列表项
 *   · `resolveRoleAgentPreset` 段 → 语言标签为 `ts` 的代码卡
 *   · 两段 ASCII 示意图 → 各自的裸围栏代码卡（合计 3 个 `pre`）
 *   · ```ts 不再作为字面文本出现在任何代码卡内
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import { useChatStore } from '../store/chatStore';
import type { UnifiedMessage } from '../../../shared/types';
import {
  MD_FENCE_INCIDENT_EXPECTED,
  MD_FENCE_INCIDENT_SHAPE,
  MD_FENCE_INCIDENT_SHAPE_SEQ,
  MD_FENCE_INCIDENT_TEXT,
  mdIncidentShapeOf,
} from '../../../shared/mdFenceIncident';
import {
  MD_FENCE_OUTER_INCIDENT_EXPECTED,
  MD_FENCE_OUTER_INCIDENT_SHAPE,
  MD_FENCE_OUTER_INCIDENT_SHAPE_SEQ,
  MD_FENCE_OUTER_INCIDENT_TEXT,
} from '../../../shared/mdFenceOuterIncident';

const textMsg = (text: string): UnifiedMessage =>
  ({ kind: 'text', id: 'fixture-202deffe', turnId: 1, text, createdAt: 1 }) as UnifiedMessage;

let host: HTMLDivElement;
let root: Root;

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="s-fixture" />);
  });
  return host;
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  useChatStore.setState({ settings: { language: 'zh' } } as never);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('事故固件（桌面端）：正文不得被误渲染成代码块', () => {
  it('h3 标题归位、有序列表归位、嵌套 ts 代码卡保留、示意图仍是裸围栏卡', async () => {
    await render(textMsg(MD_FENCE_INCIDENT_TEXT));

    // ① `### 一、现状…` 是 h3（旧行为：整篇落进一个 code 节点，一个标题都没有）
    const h3s = [...host.querySelectorAll('h3')];
    expect(h3s.length).toBeGreaterThanOrEqual(MD_FENCE_INCIDENT_EXPECTED.headings);
    expect(h3s.some((h) => h.textContent?.includes('现状：底层已通，前端为什么还锁着'))).toBe(true);

    // ② `1.` / `2.` 是列表项
    const listItems = host.querySelectorAll('ol > li, ul > li');
    expect(listItems.length).toBeGreaterThanOrEqual(MD_FENCE_INCIDENT_EXPECTED.minListItems);
    expect(host.textContent).toContain('历史包袱（已失效）');
    expect(host.textContent).toContain('底层已解决');

    // ③ 合计 3 个 pre：嵌套 ts 块 + 两段 ASCII 示意图裸围栏块
    const pres = [...host.querySelectorAll('pre')];
    expect(pres).toHaveLength(MD_FENCE_INCIDENT_EXPECTED.pres);

    // ④ 其中一个是 ts 代码卡，且含 resolveRoleAgentPreset 段
    const tsCard = pres.find((p) => p.textContent?.includes('resolveRoleAgentPreset'));
    expect(tsCard, '应存在含 resolveRoleAgentPreset 的代码卡').toBeTruthy();
    // 语言标签由 MdPre 头部渲染（`.md-code-block` 首行 span）
    const tsBlock = tsCard!.closest('.md-code-block');
    expect(tsBlock?.textContent).toContain('ts');

    // ⑤ 两段 ASCII 示意图仍在（各自的裸围栏代码卡）
    expect(host.textContent).toContain('🐋 选手 A');
    expect(host.textContent).toContain('选手 B');

    // ⑥ ```ts 不再作为**字面文本**出现在任何代码卡内
    //    （它必须被消费成语言标签；裸出现即说明围栏被当成了代码内容）
    for (const p of pres) {
      expect(p.textContent ?? '').not.toContain('```');
    }
  });

  it('不再出现吞掉标题/列表的巨型代码卡（正文段落不在 pre 内）', async () => {
    await render(textMsg(MD_FENCE_INCIDENT_TEXT));

    const pres = [...host.querySelectorAll('pre')];
    // 每个 pre 都不该是「巨型」的：事故形态下整篇 3359 字都在这一个块里
    for (const p of pres) {
      const len = (p.textContent ?? '').length;
      expect(len, `代码卡不应吞掉整篇正文（实测 ${len} 字符）`).toBeLessThan(700);
    }

    // 关键正文句必须落在 pre **之外**（即已归位为正常正文）
    const outsideText = [...host.querySelectorAll('p, li, h3, h4, td')]
      .map((el) => el.textContent ?? '')
      .join('\n');
    expect(outsideText).toMatch(/历史包袱|底层已解决|前端遗留门禁/);
    expect(outsideText).toContain('现状：底层已通，前端为什么还锁着');
  });

  it('mdast 形状快照：与手机端断言**同一**快照（双端同源）', async () => {
    await render(textMsg(MD_FENCE_INCIDENT_TEXT));
    const shape = mdIncidentShapeOf(host);

    // 与手机端用例断言同一份共享快照常量：任何一端的口径漂移（漏接壳、
    // 喂未归一文本、pre 覆写丢失）都会让形状对不上而当场报红。
    const counts = shape.reduce<Record<string, number>>((m, t) => ((m[t] = (m[t] ?? 0) + 1), m), {});
    for (const [tag, n] of Object.entries(MD_FENCE_INCIDENT_SHAPE)) {
      expect(counts[tag], `结构节点 ${tag} 计数应与共享快照一致`).toBe(n);
    }
    expect(shape).toEqual([...MD_FENCE_INCIDENT_SHAPE_SEQ]);
    expect(shape.join('\n')).not.toContain('```');
  });
});

/**
 * 形态 D 事故固件（桌面端）—— 2026-10-01 判据升级验收。
 *
 * 输入是 `@shared/mdFenceOuterIncident` 的逐字节原文（会话 af0ab84c…／消息
 * 7de407fc-…，73 行 / 2422 字符）：第 0 行 ` ``` ` 粘着正文首句，与第 21 行合法闭栏
 * 错误配对 → 吞掉 1–20 行正文。修复 = 只摘第 0 行 → 两个 ASCII 线框图重配为 21/27、43/49。
 */
describe('形态 D 事故固件（桌面端）：错位外层围栏修复', () => {
  it('h3 标题归位、有序列表归位、两个 ASCII 线框图成为 pre', async () => {
    await render(textMsg(MD_FENCE_OUTER_INCIDENT_TEXT));

    // ① 三个 h3 标题（事故形态：整篇落进一个 code 节点，一个标题都没有）
    const h3s = [...host.querySelectorAll('h3')];
    expect(h3s).toHaveLength(MD_FENCE_OUTER_INCIDENT_EXPECTED.headings);
    expect(h3s.some((h) => h.textContent?.includes('问题根因剖析'))).toBe(true);
    expect(h3s.some((h) => h.textContent?.includes('设计重构方案对比'))).toBe(true);

    // ② 正文列表项归位
    const listItems = host.querySelectorAll('ol > li, ul > li');
    expect(listItems.length).toBeGreaterThanOrEqual(5);
    expect(host.textContent).toContain('为什么离 Key 太远');

    // ③ 两个 ASCII 线框图成为 pre
    const pres = [...host.querySelectorAll('pre')];
    expect(pres).toHaveLength(MD_FENCE_OUTER_INCIDENT_EXPECTED.pres);
    expect(pres.some((p) => p.textContent?.includes('标准模式'))).toBe(true);

    // ④ 无巨型代码卡；关键正文句落在 pre 之外
    for (const p of pres) expect((p.textContent ?? '').length).toBeLessThan(500);
    const outsideText = [...host.querySelectorAll('p, li, h3, h4')].map((el) => el.textContent ?? '').join('\n');
    expect(outsideText).toContain('问题根因剖析');
    expect(outsideText).toContain('亲密性原则');
  });

  it('mdast 形状快照：与手机端断言**同一**快照（双端同源）', async () => {
    await render(textMsg(MD_FENCE_OUTER_INCIDENT_TEXT));
    const shape = mdIncidentShapeOf(host);

    const counts = shape.reduce<Record<string, number>>((m, t) => ((m[t] = (m[t] ?? 0) + 1), m), {});
    for (const [tag, n] of Object.entries(MD_FENCE_OUTER_INCIDENT_SHAPE)) {
      expect(counts[tag], `结构节点 ${tag} 计数应与共享快照一致`).toBe(n);
    }
    expect(shape).toEqual([...MD_FENCE_OUTER_INCIDENT_SHAPE_SEQ]);
    expect(shape.join('\n')).not.toContain('```');
  });
});

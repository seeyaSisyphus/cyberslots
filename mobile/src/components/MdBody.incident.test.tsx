/**
 * @vitest-environment jsdom
 *
 * 事故固件双端渲染锚点（手机端）—— 2026-09-30 根治验收 1/5。
 *
 * 与桌面端 `MessageItem.incident.test.tsx` **共用同一输入**（`@shared/mdFenceIncident`
 * 的逐字节原文）并断言**同一结构与同一 mdast 形状快照** —— 这是「双端同源」的机器证明：
 * 两端共用 `@shared/mdFence` 真源与各自唯一渲染壳，同一固件必须产出同一形状。
 *
 * 本用例走手机端真实壳路径（`Md` → `MdShell` → normalize → MdFenceScope → ReactMarkdown），
 * 而非手工拼 `MdFenceScope` —— 后者正是修复前 3 张卡的缺陷形态（把**未归一**原文喂进 scope）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Md } from './MdBody';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { PublicSettings } from '../rpc/protocol';
import {
  MD_FENCE_INCIDENT_EXPECTED,
  MD_FENCE_INCIDENT_SHAPE,
  MD_FENCE_INCIDENT_SHAPE_SEQ,
  MD_FENCE_INCIDENT_TEXT,
  mdIncidentShapeOf,
} from '../../../src/shared/mdFenceIncident';
import {
  MD_FENCE_OUTER_INCIDENT_EXPECTED,
  MD_FENCE_OUTER_INCIDENT_SHAPE,
  MD_FENCE_OUTER_INCIDENT_SHAPE_SEQ,
  MD_FENCE_OUTER_INCIDENT_TEXT,
} from '../../../src/shared/mdFenceOuterIncident';
import {
  MD_FENCE_GLUED_INCIDENT_REPORT_LINE,
  MD_FENCE_GLUED_INCIDENT_TEXT,
} from '../../../src/shared/mdFenceGluedIncident';

type IOCallback = IntersectionObserverCallback;
class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  readonly root: Element | null = null;
  readonly rootMargin = '400px';
  readonly thresholds: readonly number[] = [];
  private readonly cb: IOCallback;
  constructor(cb: IOCallback) {
    this.cb = cb;
    MockIntersectionObserver.instances.push(this);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
  fire(isIntersecting: boolean): void {
    this.cb([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

vi.mock('./htmlPreviewSandbox', () => ({
  SANDBOX_PROBE_SOURCE: 'cs-sandbox-probe',
  probeSandboxEnforced: () => Promise.resolve(true),
}));

/** 每个用例独立 host + root，并在 afterEach 里**真正 unmount**。
 *  挂载后清 body 却不 unmount 会让 vitest 记 unhandled error（用例全绿也把退出码
 *  打成 1，2026-09-29 pack:dir 事故），故这里走标准生命周期。 */
let host: HTMLDivElement;
let root: Root;

async function renderMd(text: string): Promise<HTMLElement> {
  await act(async () => {
    root.render(<Md text={text} />);
  });
  return host;
}

describe('事故固件（手机端）：正文不得被误渲染成代码块', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    useRemoteStore.setState({ settings: { codeCollapseThreshold: 20 } as unknown as PublicSettings });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('h3 标题归位、有序列表归位、嵌套 ts 代码卡保留、示意图仍是裸围栏卡', async () => {
    await renderMd(MD_FENCE_INCIDENT_TEXT);

    // ① `### 一、现状…` 是 h3
    const h3s = [...host.querySelectorAll('h3')];
    expect(h3s.length).toBeGreaterThanOrEqual(MD_FENCE_INCIDENT_EXPECTED.headings);
    expect(h3s.some((h) => h.textContent?.includes('现状：底层已通，前端为什么还锁着'))).toBe(true);

    // ② `1.` / `2.` 是列表项
    const listItems = host.querySelectorAll('ol > li, ul > li');
    expect(listItems.length).toBeGreaterThanOrEqual(MD_FENCE_INCIDENT_EXPECTED.minListItems);
    expect(host.textContent).toContain('历史包袱（已失效）');

    // ③ 合计 3 个 pre
    const pres = [...host.querySelectorAll('pre')];
    expect(pres).toHaveLength(MD_FENCE_INCIDENT_EXPECTED.pres);

    // ④ 含 resolveRoleAgentPreset 的 ts 代码卡
    const tsCard = pres.find((p) => p.textContent?.includes('resolveRoleAgentPreset'));
    expect(tsCard, '应存在含 resolveRoleAgentPreset 的代码卡').toBeTruthy();
    expect(tsCard!.closest('.md-code-block')?.textContent).toContain('ts');

    // ⑤ 两段 ASCII 示意图仍在
    expect(host.textContent).toContain('🐋 选手 A');
    expect(host.textContent).toContain('选手 B');

    // ⑥ ```ts 不得作为字面文本出现在任何代码卡内
    for (const p of pres) expect(p.textContent ?? '').not.toContain('```');
  });

  it('不再出现吞掉标题/列表的巨型代码卡', async () => {
    await renderMd(MD_FENCE_INCIDENT_TEXT);
    for (const p of [...host.querySelectorAll('pre')]) {
      expect((p.textContent ?? '').length).toBeLessThan(700);
    }
    const outside = [...host.querySelectorAll('p, li, h3, h4, td')].map((el) => el.textContent ?? '').join('\n');
    expect(outside).toMatch(/历史包袱|底层已解决|前端遗留门禁/);
    expect(outside).toContain('现状：底层已通，前端为什么还锁着');
  });

  it('mdast 形状快照：与桌面端断言**同一**快照（双端同源）', async () => {
    await renderMd(MD_FENCE_INCIDENT_TEXT);
    const shape = mdIncidentShapeOf(host);

    // 计数与文档序都与共享快照逐项相等 —— 这是「双端同源」的机器证明。
    const counts = shape.reduce<Record<string, number>>((m, t) => ((m[t] = (m[t] ?? 0) + 1), m), {});
    for (const [tag, n] of Object.entries(MD_FENCE_INCIDENT_SHAPE)) {
      expect(counts[tag], `结构节点 ${tag} 计数应与共享快照一致`).toBe(n);
    }
    expect(shape).toEqual([...MD_FENCE_INCIDENT_SHAPE_SEQ]);
    // 形状里不得出现任何围栏字面量
    expect(shape.join('\n')).not.toContain('```');
  });
});

/**
 * 形态 D 事故固件（手机端）—— 与桌面端共用同一输入与同一 mdast 形状快照。
 *
 * 输入 `@shared/mdFenceOuterIncident` 的逐字节原文（会话 af0ab84c…／消息 7de407fc-…）：
 * 第 0 行错位外层围栏抢占内层闭栏 → 正文被吞。修复 = 只摘第 0 行。
 */
describe('形态 D 事故固件（手机端）：错位外层围栏修复', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    useRemoteStore.setState({ settings: { codeCollapseThreshold: 20 } as unknown as PublicSettings });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('h3 标题归位、有序列表归位、两个 ASCII 线框图成为 pre', async () => {
    await renderMd(MD_FENCE_OUTER_INCIDENT_TEXT);

    const h3s = [...host.querySelectorAll('h3')];
    expect(h3s).toHaveLength(MD_FENCE_OUTER_INCIDENT_EXPECTED.headings);
    expect(h3s.some((h) => h.textContent?.includes('问题根因剖析'))).toBe(true);

    const listItems = host.querySelectorAll('ol > li, ul > li');
    expect(listItems.length).toBeGreaterThanOrEqual(5);

    const pres = [...host.querySelectorAll('pre')];
    expect(pres).toHaveLength(MD_FENCE_OUTER_INCIDENT_EXPECTED.pres);
    for (const p of pres) expect((p.textContent ?? '').length).toBeLessThan(500);

    const outside = [...host.querySelectorAll('p, li, h3, h4')].map((el) => el.textContent ?? '').join('\n');
    expect(outside).toContain('问题根因剖析');
    expect(outside).toContain('亲密性原则');
  });

  it('mdast 形状快照：与桌面端断言**同一**快照（双端同源）', async () => {
    await renderMd(MD_FENCE_OUTER_INCIDENT_TEXT);
    const shape = mdIncidentShapeOf(host);

    const counts = shape.reduce<Record<string, number>>((m, t) => ((m[t] = (m[t] ?? 0) + 1), m), {});
    for (const [tag, n] of Object.entries(MD_FENCE_OUTER_INCIDENT_SHAPE)) {
      expect(counts[tag], `结构节点 ${tag} 计数应与共享快照一致`).toBe(n);
    }
    expect(shape).toEqual([...MD_FENCE_OUTER_INCIDENT_SHAPE_SEQ]);
    expect(shape.join('\n')).not.toContain('```');
  });
});

describe('形态 E 事故固件（手机端）：粘在正文行尾的开栏', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    useRemoteStore.setState({ settings: { codeCollapseThreshold: 20 } as unknown as PublicSettings });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('拆分粘尾开栏后：报告回到正文，列表内代码块仍是 pre', async () => {
    await renderMd(MD_FENCE_GLUED_INCIDENT_TEXT);

    // 报告标题与首行必须在正文节点里，而不是被吞进代码卡。
    const h3s = [...host.querySelectorAll('h3')];
    expect(h3s.some((h) => h.textContent?.includes('文档维护与规范沉淀'))).toBe(true);
    const outside = [...host.querySelectorAll('p, li, h3, h4')].map((el) => el.textContent ?? '').join('\n');
    expect(outside).toContain(MD_FENCE_GLUED_INCIDENT_REPORT_LINE);

    // 列表内的 ```text 文件清单仍渲染为代码块；任何代码块都不得吞掉报告正文。
    const pres = [...host.querySelectorAll('pre')];
    expect(pres.length).toBeGreaterThanOrEqual(1);
    expect(pres.some((p) => (p.textContent ?? '').includes('AGENTS.md'))).toBe(true);
    for (const p of pres) expect(p.textContent ?? '').not.toContain(MD_FENCE_GLUED_INCIDENT_REPORT_LINE);
  });
});

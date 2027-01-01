/**
 * BrowserService × ActionScope 接线单测（spec §7.2 action.fill-form-abort /
 * action.uid-nav / action.evaluate-timeout-skips-settle / action.snapshot-uses-active）。
 *
 * electron / playwright-core / BrowserHost / logger 全部 mock；页面走共享替身
 * （__fixtures__/fakePage.ts），真实执行体 + 真实 ActionScope，不拉浏览器。
 * 每条用例注释写「变异点 + 预期红」（契约 203）；等待类用假时钟，不靠测试超时。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { setMainLang } from '../i18n';

vi.mock('electron', () => ({
  app: { getPath: () => mkdtempSync(join(tmpdir(), 'cyberslots-browser-scope-test-')) },
}));

vi.mock('playwright-core', () => ({ chromium: { connectOverCDP: vi.fn() } }));

vi.mock('./BrowserHost', () => ({
  BrowserHost: class {
    running = true;
    exitHook: (() => void) | undefined;
    setExitHook(fn: () => void): void {
      this.exitHook = fn;
    }
    async ensure(): Promise<number> {
      return 0;
    }
    stop(): void {}
  },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { BrowserService } from './BrowserService';
import { FakePage } from './__fixtures__/fakePage';

type ToolResultWire = {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
};

function resultText(r: ToolResultWire): string {
  const c = r.content[0];
  return c && c.type === 'text' ? c.text : '';
}

/** 受管模式 harness：yolo 免审批直通 + 真实 run 执行体（同 BrowserService.test.ts 口径）。 */
function harness(): { svc: BrowserService; anySvc: Record<string, unknown> } {
  const store = {
    get: () => ({
      browserUse: {
        enabled: true,
        mode: 'managed',
        warmStart: true,
        navWhitelist: [],
        agentTabs: true,
        devtoolsReadPolicy: 'ask',
      },
      claudeMcpConfig: '',
    }),
  };
  const svc = new BrowserService(store as never);
  const anySvc = svc as unknown as Record<string, unknown>;
  (svc as unknown as { status: string }).status = 'running';
  // execute() 的 CDP 活性检查：测试不拉真实浏览器，假装连接健康。
  anySvc.pwBrowser = { isConnected: () => true, contexts: () => [] };
  svc.bindSessionResolver((() => ({ engine: 'kimi', permissionMode: 'yolo' })) as never);
  svc.attach({ send: vi.fn(), isDestroyed: () => false } as never);
  anySvc.run = (BrowserService.prototype as unknown as Record<string, unknown>).run;
  return { svc, anySvc };
}

/** settle 探针是否跑过（ActionScope 的 afterAction 用同一脚本）。 */
function settleProbeCalls(page: FakePage): number {
  return page.evaluateCalls.filter(
    (c) =>
      typeof c.pageFunction === 'string' &&
      c.pageFunction.includes('MutationObserver'),
  ).length;
}

describe('BrowserService 动作作用域接线', () => {
  it('uid click 触发导航：不把「元素失效」吞成成功，回执带结果未知与已观察 URL', async () => {
    // 变异点：uid 错误 + 导航时吞错改写「已点击」（旧实现）→ isError 断言红；
    // 直接 return 不跑 afterAction → settle 探针 0 次，第二处断言红。
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    anySvc.sessionPage = vi.fn(async () => page);
    anySvc.clickByUid = vi.fn(async () => {
      page.emitNavigate('https://new.example/');
      return 'uid=1 元素已失效（页面已变化或快照过期），请重新调用 snapshot 获取最新 uid';
    });
    anySvc.maybeAppendSnapshot = vi.fn(
      async (_ref: unknown, _page: unknown, base: string) => base,
    );

    const r = await svc.execute('s1', 'click', { uid: 1 });

    expect(r.isError).toBe(true);
    const text = resultText(r);
    expect(text).toContain('失效');
    expect(text).not.toContain('已点击 uid=1');
    expect(text).toContain('https://new.example/');
    expect(settleProbeCalls(page)).toBeGreaterThan(0);
  });

  it('uid fill 失败：错误回执保留，但仍跑 afterAction（提前 return 即红）', async () => {
    // 变异点：fill uid 错误直接 return → settle 探针 0 次（旧实现如此）。
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    anySvc.sessionPage = vi.fn(async () => page);
    anySvc.fillByUid = vi.fn(
      async () => 'uid=2 元素已失效（页面已变化或快照过期），请重新调用 snapshot 获取最新 uid',
    );

    const r = await svc.execute('s1', 'fill', { uid: 2, value: 'x' });

    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain('失效');
    expect(settleProbeCalls(page)).toBeGreaterThan(0);
  });

  it('fill_form 逐项中止：第 1 个字段触发导航 → 第 2 个不填，回执 1/2（被导航中止）', async () => {
    // 变异点：删掉循环里的 scope.interrupted 判据 → 填 2 个字段、回执 2/2。
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    anySvc.sessionPage = vi.fn(async () => page);
    const fill = vi.fn(async (_ref: unknown, _page: unknown, uid: number) => {
      if (uid === 1) page.emitNavigate('https://step2.example/');
      return undefined;
    });
    anySvc.fillByUid = fill;
    anySvc.maybeAppendSnapshot = vi.fn(
      async (_ref: unknown, _page: unknown, base: string) => base,
    );

    const r = await svc.execute('s1', 'fill_form', {
      fields: [
        { uid: 1, value: 'a' },
        { uid: 2, value: 'b' },
      ],
    });

    expect(r.isError).toBe(true);
    expect(fill).toHaveBeenCalledTimes(1);
    const text = resultText(r);
    expect(text).toContain('1/2');
    expect(text).toContain('成功 1 个，失败 0 个，未尝试 1 个');
    expect(text).toContain('被导航中止');
  });

  it('fill_form 逐项中止：第 1 个字段弹窗 → 第 2 个不填，回执标明剩余未填', async () => {
    // 变异点：批处理判据只用 scope.interrupted（不含 dialog）→ 填 2 个字段、回执 2/2。
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    anySvc.sessionPage = vi.fn(async () => page);
    const fill = vi.fn(async (_ref: unknown, _page: unknown, uid: number) => {
      if (uid === 1) page.emitDialog('confirm');
      return undefined;
    });
    anySvc.fillByUid = fill;
    anySvc.maybeAppendSnapshot = vi.fn(
      async (_ref: unknown, _page: unknown, base: string) => base,
    );

    const r = await svc.execute('s1', 'fill_form', {
      fields: [
        { uid: 1, value: 'a' },
        { uid: 2, value: 'b' },
      ],
    });

    expect(r.isError).toBe(true);
    expect(fill).toHaveBeenCalledTimes(1);
    const text = resultText(r);
    expect(text).toContain('1/2');
    expect(text).toContain('成功 1 个，失败 0 个，未尝试 1 个');
    expect(text).toContain('被弹窗中止');
    expect(text).toContain('剩余 1 个未填');
  });

  it('evaluate_script 动作超时：skipWait，导航等待/settle 0 次（仍进 settle 即红）', async () => {
    // 变异点：afterAction 不看 skipWait → settle 被调用 1 次；本用例断言 0 次。
    vi.useFakeTimers();
    try {
      const { svc, anySvc } = harness();
      const page = new FakePage('a', {
        url: 'https://a.example/',
        evaluate: () => new Promise(() => undefined),
      });
      anySvc.sessionPage = vi.fn(async () => page);
      const settle = vi.fn(async () => undefined);
      anySvc.settleDomQuiet = settle;
      const waitNav = vi.fn(async () => undefined);
      anySvc.waitActionNavigated = waitNav;

      const pending = svc.execute('s1', 'evaluate_script', {
        script: 'await new Promise(()=>{})',
      });
      await vi.advanceTimersByTimeAsync(30_000);
      // 变异（忽略 skipWait）时 afterAction 会挂 500ms grace 定时器：把它推完，
      // 让失败落在下面的断言上，而不是靠 vitest 60s 测试超时（契约 203）。
      await vi.advanceTimersByTimeAsync(600);
      const r = await pending;

      expect(r.isError).toBe(true);
      expect(resultText(r)).toContain('脚本执行超时');
      expect(settle).not.toHaveBeenCalled();
      expect(waitNav).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['fill', 'fill_form'] as const)('%s 后 80ms 延迟导航：100ms grace 内等待并回传新 URL', async (tool) => {
    // 变异点：fill/fillForm 仍用 grace=0 → afterAction 已 settle 返回，回执无新 URL。
    vi.useFakeTimers();
    try {
      const { svc, anySvc } = harness();
      const page = new FakePage('a', { url: 'https://a.example/' });
      anySvc.sessionPage = vi.fn(async () => page);
      anySvc.fillBySelector = vi.fn(async () => {
        setTimeout(() => page.emitNavigate('https://fill-late.example/'), 80);
      });
      anySvc.maybeAppendSnapshot = vi.fn(
        async (_ref: unknown, _page: unknown, base: string) => base,
      );
      const args = tool === 'fill'
        ? { selector: '#x', value: 'v' }
        : { fields: [{ selector: '#x', value: 'v' }] };

      const pending = svc.execute('s1', tool, args);
      await vi.advanceTimersByTimeAsync(80);
      const r = await pending;

      expect(r.isError).toBeUndefined();
      expect(resultText(r)).toContain('已导航到 https://fill-late.example/');
    } finally {
      vi.useRealTimers();
    }
  });

  it('click 后 80ms 延迟导航：100ms grace 内等待并给新 URL', async () => {
    // 变异点：navGraceMs 回退成 0/50ms → 80ms 的导航错过观察窗，回执无新 URL。
    vi.useFakeTimers();
    try {
      const { svc, anySvc } = harness();
      const page = new FakePage('a', { url: 'https://a.example/' });
      page.click = async () => {
        setTimeout(() => page.emitNavigate('https://late.example/'), 80);
      };
      anySvc.sessionPage = vi.fn(async () => page);
      anySvc.maybeAppendSnapshot = vi.fn(
        async (_ref: unknown, _page: unknown, base: string) => base,
      );

      const pending = svc.execute('s1', 'click', { selector: '#go' });
      await vi.advanceTimersByTimeAsync(80);
      const r = await pending;

      expect(r.isError).toBeUndefined();
      expect(resultText(r)).toContain('已导航到 https://late.example/');
    } finally {
      vi.useRealTimers();
    }
  });

  it('click 期间 confirm()：不再自动 dismiss，挂起交由 handle_dialog(accept) 后放行，releaseSession 清理残留弹窗', async () => {
    vi.useFakeTimers();
    try {
      const { svc, anySvc } = harness();
      const page = new FakePage('a', { url: 'https://a.example/' });
      let dialog: ReturnType<FakePage['emitDialog']> | undefined;
      page.click = async () => {
        dialog = page.emitDialog('confirm', 'sure?');
      };
      anySvc.sessionPage = vi.fn(async () => page);
      anySvc.maybeAppendSnapshot = vi.fn(
        async (_ref: unknown, _page: unknown, base: string) => base,
      );

      const pending = svc.execute('s1', 'click', { selector: '#confirm' });
      await vi.advanceTimersByTimeAsync(50);
      const r = await pending;

      expect(r.isError).toBeUndefined();
      expect(resultText(r)).toContain('dialog:confirm');
      expect(resultText(r)).toContain('handle_dialog');
      expect(dialog?.dismissCalls).toBe(0);
      expect(dialog?.acceptCalls).toBe(0);

      // 对话框挂起期间常规 DOM 动作被阻断，避免在暂停页面死等
      const blocked = await svc.execute('s1', 'click', { selector: '#other' });
      expect(blocked.isError).toBe(true);
      expect(resultText(blocked)).toContain('handle_dialog');

      const handled = await svc.execute('s1', 'handle_dialog', {
        action: 'accept',
        promptText: 'ok',
      });
      expect(handled.isError).toBeUndefined();
      expect(resultText(handled)).toContain('已确认');
      expect(dialog?.acceptCalls).toBe(1);
      expect(dialog?.acceptedTexts).toEqual(['ok']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('popup 认领后 includeSnapshot 的快照作用页是 popup（用入参页即红）', async () => {
    // 变异点：maybeAppendSnapshot 传 page（入参页）而不是 scope.activePage → 快照 URL 仍是旧页。
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    const popup = new FakePage('pop', { url: 'https://popup.example/' });
    page.click = async () => {
      page.emitPopup(popup);
    };
    anySvc.sessionPage = vi.fn(async () => page);
    const snap = vi.fn(
      async (_ref: unknown, p: { url(): string }, base: string) =>
        `${base}\nSNAP:${p.url()}`,
    );
    anySvc.maybeAppendSnapshot = snap;

    const r = await svc.execute('s1', 'click', {
      selector: '#open',
      includeSnapshot: true,
    });

    expect(r.isError).toBeUndefined();
    expect(snap).toHaveBeenCalledTimes(1);
    expect(snap.mock.calls[0]?.[1]).toBe(popup);
    const text = resultText(r);
    expect(text).toContain('SNAP:https://popup.example/');
    expect(text).toContain('pageId=');
  });

  it('navigate_page 动作期 dialog：未传 dialogAction 时挂起交由 handle_dialog，传 dialogAction 时就地处理且监听已摘', async () => {
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    let dialog: ReturnType<FakePage['emitDialog']> | undefined;
    page.goto = async (url: string) => {
      page.currentUrl = url;
      page.emitNavigate(url);
      dialog = page.emitDialog('beforeunload');
    };
    anySvc.sessionPage = vi.fn(async () => page);

    const r = await svc.execute('s1', 'navigate_page', {
      url: 'https://b.example/',
    });

    expect(r.isError).toBeUndefined();
    const text = resultText(r);
    expect(text).toContain('已导航到 https://b.example/');
    expect(text).toContain('dialog:beforeunload');
    expect(dialog?.dismissCalls).toBe(0);
    expect(page.listenerCount('dialog')).toBe(0);

    await svc.execute('s1', 'handle_dialog', { action: 'dismiss' });
    expect(dialog?.dismissCalls).toBe(1);

    const rInline = await svc.execute('s1', 'navigate_page', {
      url: 'https://c.example/',
      dialogAction: 'accept',
    });
    expect(rInline.isError).toBeUndefined();
    expect(dialog?.acceptCalls).toBe(1);
    expect(page.listenerCount('dialog')).toBe(0);
  });

  it('turnEnded 中途打断动作等待：回执带来源 warning（abortSource 丢失即红）', async () => {
    // 变异点：registry.abort 只 dispose、ActionScopeOutcome 无 abortSource（旧实现）→
    // 回执没有任何「回合已结束」说明，本用例第二处断言红。
    vi.useFakeTimers();
    try {
      const { svc, anySvc } = harness();
      const page = new FakePage('a', { url: 'https://a.example/' });
      anySvc.sessionPage = vi.fn(async () => page);
      anySvc.maybeAppendSnapshot = vi.fn(
        async (_ref: unknown, _page: unknown, base: string) => base,
      );

      const pending = svc.execute('s1', 'click', { selector: '#go' });
      await vi.advanceTimersByTimeAsync(0);
      const scopes = anySvc.actionScopes as {
        get: (sid: string) => ReadonlySet<{
          signal: AbortSignal;
          actionSettled: Promise<void>;
        }> | undefined;
      };
      const scope = [...scopes.get('s1')!][0]!;
      await scope.actionSettled;
      await vi.advanceTimersByTimeAsync(0); // 进入 100ms afterAction grace
      expect(scope.signal.aborted).toBe(false);
      svc.turnEnded('s1');
      await vi.advanceTimersByTimeAsync(10);
      const r = await pending;

      expect(r.isError, resultText(r)).toBeUndefined();
      const text = resultText(r);
      expect(text).toContain('已点击 #go');
      expect(text).toContain('回合已结束，动作等待已中断');
    } finally {
      vi.useRealTimers();
    }
  });

  it('go_back 动作期 dialog：默认挂起交 handle_dialog、dialogAction 可就地处理、监听已摘', async () => {
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    let dialog: ReturnType<FakePage['emitDialog']> | undefined;
    (page as unknown as { goBack: () => Promise<unknown> }).goBack = async () => {
      page.emitNavigate('https://back.example/');
      dialog = page.emitDialog('beforeunload');
      return null;
    };
    anySvc.sessionPage = vi.fn(async () => page);

    const r = await svc.execute('s1', 'go_back', {});

    expect(r.isError).toBeUndefined();
    const text = resultText(r);
    expect(text).toContain('已后退到 https://back.example/');
    expect(text).toContain('dialog:beforeunload');
    expect(dialog?.dismissCalls).toBe(0);
    expect(page.listenerCount('dialog')).toBe(0);

    await svc.execute('s1', 'handle_dialog', { action: 'dismiss' });
    expect(dialog?.dismissCalls).toBe(1);

    await svc.execute('s1', 'go_back', { dialogAction: 'dismiss' });
    expect(dialog?.dismissCalls).toBe(1);
    expect(page.listenerCount('dialog')).toBe(0);
  });

  it('go_back 支持 waitUntil/initScript/persistInitScript（变异点：历史导航仍忽略增强参数 → CDP 注册与回执断言红）', async () => {
    const { svc, anySvc } = harness();
    const page = new FakePage('a', {
      url: 'https://a.example/',
      evaluate: (fn) => String(fn).includes('globalThis[key]') ? true : undefined,
    });
    page.goBack = vi.fn(async () => {
      page.emitNavigate('https://back.example/');
      return null;
    });
    anySvc.sessionPage = vi.fn(async () => page);
    const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    anySvc.getPageCdp = vi.fn(async () => ({
      send: async (method: string, params?: Record<string, unknown>) => {
        cdpCalls.push({ method, params });
        return method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: 'init-history-1' } : {};
      },
    }));

    const r = await svc.execute('s1', 'go_back', {
      waitUntil: 'commit',
      initScript: 'globalThis.__historyProbe = 1',
      persistInitScript: true,
    });

    expect(r.isError).toBeUndefined();
    const registration = cdpCalls.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument');
    expect(registration?.params?.source).toContain('globalThis.__historyProbe = 1');
    expect(cdpCalls.some((c) => c.method === 'Page.removeScriptToEvaluateOnNewDocument')).toBe(false);
    expect(resultText(r)).toContain('initScriptExecuted=true');
    const ref = (anySvc.refFor as (sid: string) => { tabInitScripts?: Map<string, string> }).call(svc, 's1');
    expect(ref.tabInitScripts?.get('page')).toBe('globalThis.__historyProbe = 1');
  });

  it('find 无快照时自动抓一次受限快照（变异点：仍直接 SNAPSHOT_REQUIRED/要求先手拍 → snapshotResilient 未调用且结果报错）', async () => {
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    anySvc.sessionPage = vi.fn(async () => page);
    anySvc.snapshotResilient = vi.fn(async (_sid: string, ref: { lastSnapshotText?: string; lastSnapshotFullText?: string }) => {
      const text = 'uid=1 RootWebArea "App"\n  uid=2 button "Save"';
      ref.lastSnapshotText = text;
      ref.lastSnapshotFullText = text;
      return text;
    });

    const r = await svc.execute('s1', 'find', { query: 'Save' });

    expect(anySvc.snapshotResilient).toHaveBeenCalledTimes(1);
    expect(r.isError).toBeUndefined();
    expect(resultText(r)).toContain('Save');
  });

  it('敏感动作取消审批返回结构化 POLICY_DENIED（变异点：退回裸 Action denied 文本 → JSON 字段断言红）', async () => {
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    anySvc.sessionPage = vi.fn(async () => page);
    anySvc.resolveProbePage = vi.fn(async () => page);
    anySvc.probeActionSensitive = vi.fn(async () => true);
    anySvc.requestApproval = vi.fn(async () => ({ approved: false, denialReason: 'cancelled' }));

    const r = await svc.execute('s1', 'fill', { selector: '#pwd', value: 'secret' });

    expect(r.isError).toBe(true);
    const payload = JSON.parse(resultText(r)) as Record<string, unknown>;
    expect(payload).toMatchObject({
      ok: false,
      errorCode: 'POLICY_DENIED',
      category: 'policy',
      retryable: true,
      approvalState: 'denied',
      action: 'fillSensitiveField',
      denialReason: 'cancelled',
      grantEstablished: false,
    });
    expect(payload.policyReason).toContain('敏感字段');
  });

  it('evaluate_script 普通业务 errorCode 不冒充内部序列化失败（变异点：反向解析用户 errorCode → isError 红）', async () => {
    const { svc, anySvc } = harness();
    const page = new FakePage('a', {
      url: 'https://a.example/',
      evaluate: async () => ({ errorCode: 'UNSERIALIZABLE_RESULT', domain: 'ordinary-business-value' }),
    });
    anySvc.sessionPage = vi.fn(async () => page);

    const result = await svc.execute('s1', 'evaluate_script', {
      script: '() => ({ errorCode: "UNSERIALIZABLE_RESULT", domain: "ordinary-business-value" })',
    });

    expect(result.isError).toBeUndefined();
    expect(resultText(result)).toContain('ordinary-business-value');
  });

  it('自签导航返回指纹，审批后按 origin/指纹临时信任并重试（变异点：信任绕过审批或指纹不匹配仍 goto → 红）', async () => {
    const { svc, anySvc } = harness();
    anySvc.host = {
      mode: 'builtin',
      running: true,
      setExitHook: vi.fn(),
      ensure: async () => 0,
      stop: vi.fn(),
      ensureAgentTab: vi.fn(),
      agentViewReady: () => false,
      onAgentViewReady: () => () => undefined,
      agentListTabs: () => [],
      agentListTargets: () => [],
      agentNewTab: vi.fn(),
      agentCloseTab: vi.fn(async () => true),
      closeAgentTabs: vi.fn(),
      agentMountZeroBounds: vi.fn(),
      agentSetBackgroundViewport: vi.fn(),
      agentActivateTab: vi.fn(),
      agentTabQuota: vi.fn(),
    };
    const page = new FakePage('cert', { url: 'about:blank' });
    anySvc.sessionPage = vi.fn(async () => page);
    const ref = (anySvc.refFor as (sid: string) => { builtinPageMeta: Map<unknown, unknown> }).call(svc, 's1');
    ref.builtinPageMeta.set(page, {
      targetId: 'cert', tabId: 'tab-cert', epoch: 1, owner: 'agent', active: true, url: page.currentUrl, title: 'Cert',
    });
    const origin = 'https://localhost:9531';
    const retryUrl = `${origin}/app/icons`;
    const certificate = {
      origin,
      host: 'localhost',
      fingerprint: 'sha256/fp-current',
      error: 'ERR_CERT_AUTHORITY_INVALID',
      retryUrl,
    };
    const trust = vi.fn((_sid: string, actualOrigin: string, fingerprint: string, identity: { tabId: string }) =>
      actualOrigin === origin && fingerprint === 'sha256/fp-current' && identity.tabId === 'tab-cert'
        ? { ok: true as const, certificate }
        : { ok: false as const, reason: 'fingerprint-mismatch' as const },
    );
    anySvc.builtinWebBrowser = () => ({
      agentCertificateError: (_sid: string, _origin: string, identity: { tabId: string }) =>
        identity.tabId === 'tab-cert' ? certificate : undefined,
      agentIsCertificateTrusted: () => false,
      agentTrustCertificate: trust,
    });
    const approval = vi.fn(async () => ({ approved: true, optionId: 'allow' }));
    anySvc.requestApproval = approval;
    let attempts = 0;
    page.goto = vi.fn(async (url: string) => {
      attempts++;
      if (attempts === 1) {
        page.currentUrl = 'chrome-error://chromewebdata/';
        throw new Error('net::ERR_CERT_AUTHORITY_INVALID');
      }
      page.currentUrl = url;
    });

    const first = await svc.execute('s1', 'navigate_page', { url: retryUrl });
    expect(first.isError).toBe(true);
    expect(approval).not.toHaveBeenCalled();
    expect(JSON.parse(resultText(first))).toMatchObject({
      errorCode: 'DEGRADED_PAGE',
      certificate: { origin, fingerprint: 'sha256/fp-current', retryUrl },
    });

    const trusted = await svc.execute('s1', 'navigate_page', {
      url: retryUrl,
      certificateFingerprint: 'sha256/fp-current',
    });
    expect(trusted.isError).toBeUndefined();
    expect(approval).toHaveBeenCalledTimes(1);
    expect(trust).toHaveBeenCalledWith('s1', origin, 'sha256/fp-current', { epoch: 1, tabId: 'tab-cert' }, { sessionScope: false });
    expect(attempts).toBe(2);

    const rejected = await svc.execute('s1', 'navigate_page', {
      url: retryUrl,
      certificateFingerprint: 'sha256/fp-stale',
    });
    expect(rejected.isError).toBe(true);
    expect(JSON.parse(resultText(rejected))).toMatchObject({
      errorCode: 'CERTIFICATE_FINGERPRINT_MISMATCH',
      origin,
    });
    expect(attempts).toBe(2);
  });

  it('go_forward 动作期 dialog：回执含 dialog:type、挂起后 handle_dialog 可解、监听已摘', async () => {
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    let dialog: ReturnType<FakePage['emitDialog']> | undefined;
    (page as unknown as { goForward: () => Promise<unknown> }).goForward = async () => {
      page.emitNavigate('https://forward.example/');
      dialog = page.emitDialog('confirm');
      return null;
    };
    anySvc.sessionPage = vi.fn(async () => page);

    const r = await svc.execute('s1', 'go_forward', {});

    expect(r.isError).toBeUndefined();
    const text = resultText(r);
    expect(text).toContain('已前进到 https://forward.example/');
    expect(text).toContain('dialog:confirm');
    expect(dialog?.dismissCalls).toBe(0);
    expect(page.listenerCount('dialog')).toBe(0);
    await svc.execute('s1', 'handle_dialog', { action: 'accept' });
    expect(dialog?.acceptCalls).toBe(1);
  });

  it('reload 动作期 dialog：回执含 dialog:type、releaseSession 会兜底 dismiss、监听已摘', async () => {
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    let dialog: ReturnType<FakePage['emitDialog']> | undefined;
    (page as unknown as { reload: () => Promise<unknown> }).reload = async () => {
      page.emitNavigate('https://reload.example/');
      dialog = page.emitDialog('alert');
      return null;
    };
    anySvc.sessionPage = vi.fn(async () => page);

    const r = await svc.execute('s1', 'reload', {});

    expect(r.isError).toBeUndefined();
    const text = resultText(r);
    expect(text).toContain('已刷新 https://reload.example/');
    expect(text).toContain('dialog:alert');
    expect(dialog?.dismissCalls).toBe(0);
    expect(page.listenerCount('dialog')).toBe(0);
    await svc.releaseSession('s1');
    expect(dialog?.dismissCalls).toBe(1);
  });

  it('new_page 动作期 dialog：回执含 dialog:type、挂起交 handle_dialog、监听已摘', async () => {
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    let dialog: ReturnType<FakePage['emitDialog']> | undefined;
    (anySvc.refFor as (sid: string) => { setActivePage: (p: unknown) => void }).call(
      svc,
      's1',
    ).setActivePage(page);
    anySvc.runNewPage = vi.fn(async () => {
      dialog = page.emitDialog('confirm');
      return { content: [{ type: 'text', text: '已新建标签页 pageId=p1' }] };
    });

    const r = await svc.execute('s1', 'new_page', {});

    expect(r.isError).toBeUndefined();
    const text = resultText(r);
    expect(text).toContain('已新建标签页 pageId=p1');
    expect(text).toContain('dialog:confirm');
    expect(dialog?.dismissCalls).toBe(0);
    expect(page.listenerCount('dialog')).toBe(0);
    await svc.execute('s1', 'handle_dialog', { action: 'dismiss' });
    expect(dialog?.dismissCalls).toBe(1);
  });

  it('外部 abort（turnEnded）期间 uid 失效：仍按错误回执，不误判成「导航带走元素」（interrupted 含 abortSource 即红）', async () => {
    // 变异点：interrupted 把 abortSource 也算中断 → uidErr 被吞、回执变成
    // 「已点击 uid=1」成功文案；本用例 isError / 文案两处断言同时红。
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    anySvc.sessionPage = vi.fn(async () => page);
    anySvc.clickByUid = vi.fn(async () => {
      svc.turnEnded('s1'); // 动作在途时外部收口（abortSource=turnEnded）
      return 'uid=1 元素已失效（页面已变化或快照过期），请重新调用 snapshot 获取最新 uid';
    });

    const r = await svc.execute('s1', 'click', { uid: 1 });

    expect(r.isError).toBe(true);
    const text = resultText(r);
    // 外部 abort 与 uid 失效同时发生：两者都是错误出口，绝不能改写成成功。
    expect(text).toMatch(/失效|动作已被中断/);
    expect(text).not.toContain('已点击 uid=1');
  });

  it('managed 页面关闭 + 动作 reject：失败回执附「页面已关闭/崩溃」，不是裸 Target closed', async () => {
    // 变异点：scoped 失败不把 scope 交给 execute catch（旧实现）→ 回执只有
    // 「执行失败：Target closed」，页面关闭出口丢失。
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    page.click = async () => {
      page.emitClose();
      throw new Error('Target closed');
    };
    anySvc.sessionPage = vi.fn(async () => page);

    const r = await svc.execute('s1', 'click', { selector: '#gone' });

    expect(r.isError).toBe(true);
    const text = resultText(r);
    expect(text).toContain('Target closed');
    expect(text).toContain('页面已关闭/崩溃');
  });

  it('fill_form 部分完成：成功/失败/未尝试分列，任何未完成都 isError', async () => {
    // 变异点：isError 仍用 filled===0 → 本用例会假成功；未跟踪 attempted → 未尝试数错。
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    anySvc.sessionPage = vi.fn(async () => page);
    const fill = vi.fn(async (_page: unknown, selector: string) => {
      if (selector === '#bad') {
        page.emitNavigate('https://form-next.example/');
        throw new Error('invalid field');
      }
      return undefined;
    });
    anySvc.fillBySelector = fill;
    anySvc.maybeAppendSnapshot = vi.fn(
      async (_ref: unknown, _page: unknown, base: string) => base,
    );

    const r = await svc.execute('s1', 'fill_form', {
      fields: [
        { selector: '#good', value: 'a' },
        { selector: '#bad', value: 'b' },
        { selector: '#later', value: 'c' },
      ],
    });

    expect(r.isError).toBe(true);
    expect(fill.mock.calls.map((call) => call[1])).toEqual(['#good', '#bad']);
    const text = resultText(r);
    expect(text).toContain('1/3');
    expect(text).toContain('成功 1 个，失败 1 个，未尝试 1 个');
    expect(text).toContain('invalid field');
  });

  it('deferred 敏感探测在 turnEnded 后返回：复查父 epoch/signal，不再写值', async () => {
    // 变异点：sensitiveWriteBlocked 后直接 beginActionScope → fill 被调用，本用例红。
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    let resolveProbe!: (value: null) => void;
    const probe = new Promise<null>((resolve) => {
      resolveProbe = resolve;
    });
    const probeFn = vi.fn(() => probe);
    page.$eval = probeFn;
    anySvc.sessionPage = vi.fn(async () => page);
    anySvc.probeActionSensitive = vi.fn(async () => false);
    const fill = vi.fn(async () => undefined);
    anySvc.fillBySelector = fill;

    const pending = svc.execute('s1', 'fill', { selector: '#pwd', value: 'x' });
    await vi.waitFor(() => expect(probeFn).toHaveBeenCalledTimes(1));
    svc.turnEnded('s1');
    resolveProbe(null);
    const r = await pending;

    expect(r.isError).toBe(true);
    expect(resultText(r)).toMatch(/会话已回收或回合已结束|动作已被中断/);
    expect(fill).not.toHaveBeenCalled();
  });

  it('remoteInput 取页等待期间 release：epoch/signal 复核阻止迟到输入', async () => {
    // 变异点：取页 await 后不查 epoch/signal → mouse.click 被调用，本用例红。
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    let resolvePage!: (value: FakePage) => void;
    const pageGate = new Promise<FakePage>((resolve) => {
      resolvePage = resolve;
    });
    const sessionPage = vi.fn(() => pageGate);
    anySvc.sessionPage = sessionPage;
    const click = vi.fn(async () => undefined);
    page.mouse.click = click;

    const pending = svc.remoteInput('s1', { kind: 'click', x: 1, y: 2 });
    await vi.waitFor(() => expect(sessionPage).toHaveBeenCalledTimes(1));
    const released = svc.releaseSession('s1');
    resolvePage(page);

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await released;
    expect(click).not.toHaveBeenCalled();
  });

  it('remoteInput 排队后 release：在途 abort 立即回错，排队动作不执行', async () => {
    // 变异点：remoteInput 不注册父 abort → 两个调用都等底层闸门，本用例无法得到回执。
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    anySvc.sessionPage = vi.fn(async () => page);
    let releaseClick!: () => void;
    const clickGate = new Promise<void>((resolve) => {
      releaseClick = resolve;
    });
    const click = vi.fn(() => clickGate);
    page.mouse.click = click;

    const first = svc.remoteInput('s1', { kind: 'click', x: 1, y: 2 });
    await vi.waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    const second = svc.remoteInput('s1', { kind: 'key', key: 'Enter' });
    const firstResult = first.catch((err: unknown) => err);
    const secondResult = second.catch((err: unknown) => err);
    const released = svc.releaseSession('s1');
    const [firstError, secondError] = await Promise.all([firstResult, secondResult]);
    await released;

    expect(firstError).toBeInstanceOf(Error);
    expect(secondError).toBeInstanceOf(Error);
    expect(click).toHaveBeenCalledTimes(1);
    releaseClick();
  });

  it('scroll_to_text 正负例：真实 FakePage locator 命中成功、未命中报错', async () => {
    // 变异点：getByText 恒 resolve → 负例红；恒 reject → 正例红。
    const { svc, anySvc } = harness();
    const page = new FakePage('a', {
      url: 'https://a.example/',
      text: 'Hello scroll target',
    });
    anySvc.sessionPage = vi.fn(async () => page);

    const hit = await svc.execute('s1', 'scroll_to_text', { text: 'scroll' });
    const miss = await svc.execute('s1', 'scroll_to_text', { text: 'absent' });

    expect(hit.isError).toBeUndefined();
    expect(resultText(hit)).toContain('已滚动到文本');
    expect(miss.isError).toBe(true);
    expect(resultText(miss)).toContain('未找到文本');
    expect(page.scrollToTextCalls).toEqual([
      { text: 'scroll', exact: false },
      { text: 'absent', exact: false },
    ]);
  });

  it('Batch 1 端到端接线：get_css_styles / emulate / drag / click(dblClick) / click_at(dblClick) / take_screenshot(filePath 拦截)', async () => {
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    const cdpSends: Array<{ method: string; params: unknown }> = [];
    const cdp = {
      on: vi.fn(),
      off: vi.fn(),
      send: vi.fn(async (method: string, params?: unknown) => {
        cdpSends.push({ method, params });
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', loaderId: 'f1' } } };
        if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-12' } };
        if (method === 'DOM.pushNodesByBackendIdsToFrontend') return { nodeIds: [55] };
        if (method === 'CSS.getMatchedStylesForNode') {
          return { inlineStyle: { cssProperties: [{ name: 'color', value: 'navy' }] } };
        }
        if (method === 'CSS.getComputedStyleForNode') {
          return { computedStyle: [{ name: 'display', value: 'block' }] };
        }
        return {};
      }),
    };
    const ref = (anySvc.refFor as (sid: string) => {
      setActivePage: (p: unknown) => { uidRegistry: { getOrAssign: (k: string) => number } };
    }).call(svc, 's1');
    const uid = ref.setActivePage(page).uidRegistry.getOrAssign('f1_12');
    anySvc.sessionPage = vi.fn(async () => page);
    anySvc.getPageCdp = vi.fn(async () => cdp);
    anySvc.rectByUid = vi.fn(async (_r: unknown, _p: unknown, id: number) =>
      id === 1 ? { x: 0, y: 0, width: 10, height: 10 } : { x: 100, y: 100, width: 20, height: 20 },
    );

    const css = await svc.execute('s1', 'get_css_styles', { uid });
    expect(css.isError).toBeUndefined();
    expect(resultText(css)).toContain('color: navy;');

    const emu = await svc.execute('s1', 'emulate', {
      colorScheme: 'dark',
      networkConditions: 'Offline',
    });
    expect(emu.isError).toBeUndefined();
    expect(cdpSends).toContainEqual({
      method: 'Emulation.setEmulatedMedia',
      params: { features: [{ name: 'prefers-color-scheme', value: 'dark' }] },
    });

    const dblCalls: Array<{ x: number; y: number }> = [];
    page.mouse.dblclick = (async (x: number, y: number) => {
      dblCalls.push({ x, y });
    }) as typeof page.mouse.dblclick;
    const cat = await svc.execute('s1', 'click_at', { x: 12, y: 34, space: 'css', dblClick: true });
    expect(cat.isError).toBeUndefined();
    expect(resultText(cat)).toContain('已双击');
    expect(dblCalls).toEqual([{ x: 12, y: 34 }]);

    const clk = await svc.execute('s1', 'click', { selector: '#btn', dblClick: true, force: true });
    expect(clk.isError).toBeUndefined();
    expect(page.dblclickCalls).toEqual([{ selector: '#btn', options: { timeout: 10_000, force: true } }]);

    const drg = await svc.execute('s1', 'drag', { from_uid: 1, to_uid: 2, steps: 4 });
    expect(drg.isError).toBeUndefined();
    expect(resultText(drg)).toContain('已拖拽');

    const deniedShot = await svc.execute('s1', 'take_screenshot', {
      filePath: '/etc/outside-shot.png',
    });
    expect(deniedShot.isError).toBe(true);
    expect(resultText(deniedShot)).toContain('拒绝保存截图');
  });

  afterEach(() => {
    setMainLang('zh');
  });

  it('mainLang=en 时 sessionPage 等待期间 turnEnded 返回英文 staleSessionText', async () => {
    setMainLang('en');
    const { svc, anySvc } = harness();
    const page = new FakePage('a', { url: 'https://a.example/' });
    let resolvePage!: (value: FakePage) => void;
    const pageGate = new Promise<FakePage>((resolve) => {
      resolvePage = resolve;
    });
    const sessionPage = vi.fn(() => pageGate);
    anySvc.sessionPage = sessionPage;
    const click = vi.fn(async () => undefined);
    page.mouse.click = click;

    const pending = svc.execute('s1', 'click_at', { x: 10, y: 20, space: 'css' });
    await vi.waitFor(() => expect(sessionPage).toHaveBeenCalledTimes(1));
    svc.turnEnded('s1');
    resolvePage(page);
    const res = await pending;

    expect(res.isError).toBe(true);
    expect(resultText(res)).toBe('Execution failed: Action was aborted (turn ended, session recycled, or connection closed)');
    expect(click).not.toHaveBeenCalled();
  });

  it('Round-2 P1-2/P1-7: click 触发 confirm 挂起后 navigate_page(dialogAction=accept) 先解挂屏障再导航；close_page(dialogAction=dismiss) 取消 beforeunload 保留账本', async () => {
    const { svc, anySvc } = harness();
    const page1 = new FakePage('p1', { url: 'https://a.example/start', title: 'Start', goto: 'navigate' });
    const page2 = new FakePage('p2', { url: 'https://a.example/other', title: 'Other' });
    const fakeCtx = { pages: () => [page1, page2], newPage: vi.fn(async () => page2) };
    anySvc.pwBrowser = { isConnected: () => true, contexts: () => [fakeCtx] };
    const ledger = anySvc.ledger as {
      bind: (p: unknown, opts: unknown) => { id: string };
      get: (id: string) => unknown;
      idOf: (p: unknown) => string | undefined;
    };
    const rec1 = ledger.bind(page1, { origin: 'browser', ownsPage: true, owner: 's1' });
    ledger.bind(page2, { origin: 'browser', ownsPage: true, owner: 's1' });
    const ref = (anySvc.refFor as (sid: string) => {
      origin?: string;
      activePage: () => unknown;
      setActivePage: (p: unknown, id?: string) => void;
      pendingDialogForPage: (p: unknown) => unknown;
    })('s1');
    ref.setActivePage(page1, rec1.id);
    ref.origin = 'browser';
    (anySvc.watchPage as (sid: string, r: unknown, p: unknown) => void)('s1', ref, page1);

    // 1) click 触发 confirm() 对话框，使旧写入屏障处于 dialogHeld=true 且 pendingDialog 挂起
    let confirmDlg: ReturnType<FakePage['emitDialog']> | undefined;
    page1.click = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        confirmDlg = page1.emitDialog('confirm', 'Proceed?');
        const origAccept = confirmDlg.accept.bind(confirmDlg);
        confirmDlg.accept = async (txt?: string) => {
          await origAccept(txt);
          resolve();
        };
      });
    }) as unknown as typeof page1.click;

    const clickRes = await svc.execute('s1', 'click', { selector: '#trigger-confirm' });
    expect(clickRes.isError).toBeUndefined();
    expect(ref.pendingDialogForPage(page1)).toBeDefined();

    // 紧接着调用 navigate_page({ dialogAction: 'accept' })：必须在 sessionPage isPageBlocked 之前先解挂 dialog 并 settle 屏障
    const navRes = await svc.execute('s1', 'navigate_page', {
      url: 'https://a.example/next',
      dialogAction: 'accept',
    });
    expect(navRes.isError).toBeUndefined();
    expect(confirmDlg?.acceptCalls).toBe(1);
    expect(ref.pendingDialogForPage(page1)).toBeUndefined();
    expect(page1.url()).toBe('https://a.example/next');

    // 2) close_page({ dialogAction: 'dismiss' }) 遇到 beforeunload 取消时页面未关闭：账本与 ref 必须保留，不 markStale
    let unloadDlg: ReturnType<FakePage['emitDialog']> | undefined;
    page1.close = vi.fn(async (opts?: { runBeforeUnload?: boolean }) => {
      if (opts?.runBeforeUnload) {
        unloadDlg = page1.emitDialog('beforeunload', 'Leave?');
        return; // beforeunload dismissed -> page stays open!
      }
      page1.closed = true;
    }) as unknown as typeof page1.close;

    const closeRes = await svc.execute('s1', 'close_page', {
      pageId: rec1.id,
      dialogAction: 'dismiss',
    });
    expect(closeRes.isError).toBeUndefined();
    expect(unloadDlg?.dismissCalls).toBe(1);
    expect(JSON.parse(resultText(closeRes))).toMatchObject({
      pageId: rec1.id,
      closed: false,
      reason: 'beforeunload-dismissed',
    });
    expect(page1.isClosed()).toBe(false);
    expect(ledger.idOf(page1)).toBe(rec1.id);
    expect(ref.activePage()).toBe(page1);
    expect(ref.pendingDialogForPage(page1)).toBeUndefined();
  });
});

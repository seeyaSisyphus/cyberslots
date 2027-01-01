/**
 * 内置浏览器批注 / DOM 拾取 / 操作录制 / 通知注入宿主（从 WebBrowserService 拆出）：
 *  - isolated world 创建与 JS 注入（批注、DOM 拾取、录制、页面大纲）
 *  - 主世界网页通知注入与 binding 分发
 *  - 录制步骤状态机、裁图临时目录管理与交付产物组装
 *  - 页面要素截图裁剪与 iframe/shadow 深度定位复验
 */
import { nativeImage, type BrowserWindow, type WebContents } from 'electron';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { IPC } from '../../shared/ipc';
import type { ResolvedMode } from '../../shared/types';
import { cutDetachedText } from '../../shared/text';
import type {
  WebAnnotation, WebAnnotationEvent, WebBrowserSettings, WebDebugSnapshot,
  WebRecaptureRequest, WebRecaptureResult, WebRecordingAttachResult, WebRecordingEvent,
  WebRecordingSnapshot, WebRecordingState, WebRecordingStep, WebRecordStopReason, WebShortcutEvent,
} from '../../shared/webBrowser';
import { saveTempAttachment } from '../fs/fsService';
import type { SecretContextRegistry } from '../infra/secretContextRegistry';
import { currentDocumentErrorTexts } from '../util/documentEvidence';
import { log } from '../log/logger';
import {
  canKeepRecordedStep,
  cleanupAnnotationTempFiles,
  filterTabDebugSnapshot,
  isNotifyTabBlocked,
  isRecorderTabBlocked,
  isRecorderTabViewBlocked,
  isTabIsolated,
  isTabReadStillClean,
  isTabTainted,
  resolveCleanAnnotationGroup,
  resolveCleanRecordEntry,
} from './webSecretTaintGuard';
import { ANNOTATION_LAYER_SRC } from './annotationLayer';
import { CDP_NET_ENABLE_PARAMS } from './captureDebugger';
import {
  PAGE_OUTLINE_EXPR,
  applyRecordOutline,
  captureValidRecordViewport,
  computeLocalCropRect,
  computeRecaptureDiffFields,
  drainTabRecordSteps,
  freezeRecordNet,
  isRecordViewportShifted,
  resetRecordState,
  resolveTargetRecordTab,
  trackTabRecordStep,
  withTabRecordSerial,
  type CropRectInput,
} from './recordArtifacts';

export { computeLocalCropRect, type CropRectInput };
import { ensureStepCrops, storeRecordCrop } from './recordCrop';
import { attachEvidence, collectRecordEvidence } from './recordEvidence';
import { shrinkToDataUrl } from './recordFrame';
import { RECORD_ACTIONS, buildRecordingStep, normalizeSourcePath } from './recordStep';
import { WEB_NOTIFY_LAYER_SRC } from './webNotifyLayer';
import { parseWebNotifyPayload } from './webNotifyPayload';
import {
  AGENT_INPUT_WINDOW_MS, REC_CROPS_ROOT, REC_FLUSH_DRAIN_MS,
  type LayerFrameNode, type WebGroup, type WebTab,
} from './webBrowserTypes';
import { WebDebugWatchRegistry } from './webDebugWatchRegistry';

export interface WebAnnotationEnv {
  groups: Map<string, WebGroup>;
  activeTab: (g: WebGroup) => WebTab;
  annotateSupported: (g: WebGroup) => boolean;
  lang: () => 'en' | 'zh';
  theme: () => ResolvedMode;
  cfg: () => WebBrowserSettings;
  ensureDebugger: (g: WebGroup, tab: WebTab) => Promise<Electron.Debugger>;
  ensureCapture: (g: WebGroup, tab: WebTab) => Promise<void>;
  effectiveViewportSize?: (g: WebGroup, tab: WebTab) => { width: number; height: number } | null;
  focusMainWindow: () => void;
  pushState: (g: WebGroup) => void;
  send: (channel: string, payload: unknown) => void;
  sendPopupShortcut?: (popup: BrowserWindow, evt: WebShortcutEvent) => void;
  secretRegistry?: SecretContextRegistry;
  getSecretRegistry?: () => SecretContextRegistry | undefined;
}

export class WebAnnotationRecorder {
  private readonly watchRegistry = new WebDebugWatchRegistry();

  constructor(private readonly env: WebAnnotationEnv) {}

  private registry(): SecretContextRegistry | undefined {
    return this.env.secretRegistry ?? this.env.getSecretRegistry?.();
  }

  private taintGen(): number {
    return this.registry()?.taintedGeneration() ?? 0;
  }

  clearDebugWatchers(sessionId: string): void {
    this.watchRegistry.clearSession(sessionId);
  }

  /** 弹出窗工具条「复核录制」：已弹出时原地打开复核栏，否则转发主窗面板。 */
  recordReviewOpen(sessionId: string): void {
    const g = this.env.groups.get(sessionId);
    const evt: WebShortcutEvent = { sessionId, key: 'record-review' };
    if (g?.popped && g.popup && !g.popup.isDestroyed() && this.env.sendPopupShortcut) {
      this.env.sendPopupShortcut(g.popup, evt);
      return;
    }
    this.env.send(IPC.webShortcut, evt);
  }

  private resolveRecordTab(g: WebGroup, tabId?: string, epoch?: number): WebTab | null {
    return resolveTargetRecordTab(g.tabs, this.env.activeTab(g), tabId, g.epoch, epoch);
  }

  recordingState(tab: WebTab): WebRecordingState {
    const stopSeq = tab.recordStopSeq ?? 0;
    return {
      active: tab.recording,
      paused: tab.recordPaused,
      stepCount: tab.recordSteps.length,
      ...(stopSeq > 0 ? { stopSeq, stopReason: tab.recordStopReason, stoppedTabId: tab.id } : {}),
    };
  }

  /** 弹出窗工具条：已弹出时原地打开报错复核槽，否则唤回主窗面板。 */
  errorReportSend(sessionId: string): void {
    const g = this.env.groups.get(sessionId);
    const tab = g ? this.env.activeTab(g) : undefined;
    if (isRecorderTabBlocked(tab, this.registry()) || (
      currentDocumentErrorTexts(tab!.consoleErrorEntries, tab!.consoleErrors, tab!.debugDocumentSeq).length === 0 &&
      currentDocumentErrorTexts(tab!.netErrorEntries, tab!.netErrors, tab!.debugDocumentSeq).length === 0
    )) return;
    const evt: WebShortcutEvent = { sessionId, key: 'weberrorreport' };
    if (g?.popped && g.popup && !g.popup.isDestroyed() && this.env.sendPopupShortcut) {
      this.env.sendPopupShortcut(g.popup, evt);
      return;
    }
    this.env.focusMainWindow();
    this.env.send(IPC.webShortcut, evt);
  }

  /** 调试抽屉：活动 tab console/network 全量缓冲快照。 */
  async debugSnapshot(sessionId: string): Promise<WebDebugSnapshot> {
    const g = this.env.groups.get(sessionId);
    if (!g) return { console: [], network: [] };
    const tab = this.env.activeTab(g);
    const genBefore = this.taintGen();
    if (isTabTainted(tab, this.registry())) return { console: [], network: [] };
    try {
      if (tab.view && !tab.dead) await this.env.ensureCapture(g, tab);
    } catch {
      /* debugger 不可用：返回已捕获缓冲（可能为空） */
    }
    if (!isTabReadStillClean(tab, genBefore, this.registry())) return { console: [], network: [] };
    return filterTabDebugSnapshot(tab);
  }

  /** 调试增量推送开关（按 watcherId 引用计数；仅全部观察者退订或销毁后才停采并清待发）。 */
  async debugWatch(
    sessionId: string,
    on: boolean,
    preserve?: boolean,
    watcherId = 0,
    sender?: WebContents,
  ): Promise<void> {
    const g = this.env.groups.get(sessionId);
    if (!g) return;
    const tab = this.env.activeTab(g);
    if (isTabTainted(tab, this.registry())) return;
    const genBefore = this.taintGen();
    const wanted = this.watchRegistry.update(sessionId, on, watcherId, sender, (sid) => {
      const grp = this.env.groups.get(sid);
      if (!grp) return;
      grp.debugWatchWanted = false;
      const active = this.env.activeTab(grp);
      active.debugWatch = false;
      active.debugPending = { console: [], network: [] };
      if (active.debugFlushTimer) { clearTimeout(active.debugFlushTimer); active.debugFlushTimer = null; }
    });
    g.debugWatchWanted = wanted;
    if (typeof preserve === 'boolean') tab.debugPreserve = preserve;
    tab.debugWatch = wanted;
    if (wanted) {
      try {
        if (tab.view && !tab.dead) {
          await this.env.ensureCapture(g, tab);
          if (!isTabReadStillClean(tab, genBefore, this.registry())) {
            tab.debugWatch = false;
            return;
          }
          await tab.dbg?.sendCommand('Network.enable', CDP_NET_ENABLE_PARAMS);
        }
      } catch { /* 采集保持 best-effort，失败不阻塞 UI */ }
    }
    if (!wanted) {
      tab.debugPending = { console: [], network: [] };
      if (tab.debugFlushTimer) { clearTimeout(tab.debugFlushTimer); tab.debugFlushTimer = null; }
    }
  }

  /** 活动 tab 当前页 localStorage 快照（value 截 8KB；非 http 页/异常返回 null）。 */
  async localStorageEntries(sessionId: string): Promise<{ entries: [string, string][] } | null> {
    const g = this.env.groups.get(sessionId);
    if (!g) return null;
    const tab = this.env.activeTab(g);
    if (isRecorderTabViewBlocked(tab, this.registry()) || !/^https?:/.test(tab.url)) return null;
    const genBefore = this.taintGen();
    try {
      const raw = await tab.view!.webContents.executeJavaScript('JSON.stringify(Object.entries(localStorage))', true);
      if (!isTabReadStillClean(tab, genBefore, this.registry())) return null;
      if (typeof raw !== 'string') return null;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return null;
      const entries = parsed.map((p) => [String(p[0]), String(p[1]).slice(0, 8192)] as [string, string]);
      log.info('web.debug', 'localStorage snapshot', { sessionId, count: entries.length });
      return { entries };
    } catch { return null; }
  }

  private sanitizeSubmittedHtml(
    rawHtml: unknown,
    rawTruncated: unknown,
    allowed: boolean,
  ): { html?: string; htmlTruncated?: boolean } {
    if (!allowed || typeof rawHtml !== 'string' || !rawHtml) return {};
    const clipped = cutDetachedText(rawHtml, 100_000);
    if (!clipped) return {};
    const htmlTruncated = rawTruncated === true || clipped.length < rawHtml.length;
    return htmlTruncated ? { html: clipped, htmlTruncated: true } : { html: clipped };
  }

  async evalInLayer(g: WebGroup, tab: WebTab, expression: string): Promise<unknown> {
    const dbg = await this.env.ensureDebugger(g, tab);
    if (!tab.isoContextId) await new Promise((r) => setTimeout(r, 150));
    const call = async (contextId?: number): Promise<unknown> => {
      const res = await dbg.sendCommand('Runtime.evaluate', {
        expression, contextId, returnByValue: true, awaitPromise: true,
      }) as { result?: { value?: unknown }; exceptionDetails?: unknown };
      if (res.exceptionDetails) throw new Error('layer eval failed');
      return res.result?.value;
    };
    if (tab.isoContextId) return call(tab.isoContextId);
    return call(undefined);
  }

  /** 确保当前文档的批注隔离世界已建好（批注 / DOM 拾取共用链路）。 */
  async ensureLayerWorld(g: WebGroup, tab: WebTab): Promise<void> {
    const dbg = await this.env.ensureDebugger(g, tab);
    if (tab.isoContextId || !tab.mainFrameId) return;
    const { executionContextId } = await dbg.sendCommand('Page.createIsolatedWorld', {
      frameId: tab.mainFrameId, worldName: 'cyber-annotate', grantUniveralAccess: true,
    }) as { executionContextId: number };
    tab.isoContextId = executionContextId;
    try {
      await dbg.sendCommand('Runtime.addBinding', { name: '__cyberAnnotateSend', executionContextId });
    } catch { /* binding 已存在 */ }
    await dbg.sendCommand('Runtime.evaluate', { expression: ANNOTATION_LAYER_SRC, contextId: executionContextId });
  }

  /** 为当前文档补注入网页通知层（主世界；隔离/tainted 页签出生即跳过）。 */
  async ensureNotifyInjected(g: WebGroup, tab: WebTab): Promise<void> {
    if (isNotifyTabBlocked(tab, this.registry())) return;
    if (!tab.captureReady) return;
    const dbg = await this.env.ensureDebugger(g, tab);
    await dbg.sendCommand('Runtime.evaluate', { expression: WEB_NOTIFY_LAYER_SRC });
  }

  /** 批注模式开关（活动 tab）。失败（注入层缺席/页面不支持）= 状态不变。 */
  async annotate(sessionId: string, active: boolean): Promise<void> {
    const g = this.env.groups.get(sessionId);
    if (!g) return;
    const tab = this.env.activeTab(g);
    if (isRecorderTabBlocked(tab, this.registry()) || !this.env.annotateSupported(g)) return;
    if (active === tab.annotating) return;
    const genBefore = this.taintGen();
    if (active && tab.recording) await this.setRecord(sessionId, false, undefined, 'other');
    try {
      await this.ensureLayerWorld(g, tab);
      if (!isTabReadStillClean(tab, genBefore, this.registry())) return;
      const ok = await this.evalInLayer(
        g, tab,
        `window.__cyberAnnotate ? window.__cyberAnnotate.setActive(${active}, ${JSON.stringify(this.annotateOpts(tab))}) : false`,
      );
      if (ok !== true || !isTabReadStillClean(tab, genBefore, this.registry())) {
        log.warn('web.annotate', 'layer activation rejected', { sessionId, active });
        return;
      }
      tab.annotating = active;
      this.env.pushState(g);
    } catch (err) {
      log.warn('web.annotate', 'activate failed', { sessionId, active }, err);
    }
  }

  private annotationsOf(g: WebGroup): WebAnnotation[] {
    return (g.annotations ??= []);
  }

  private cleanGroup(sessionId: string): WebGroup | null {
    return resolveCleanAnnotationGroup(this.env.groups, sessionId, this.env.activeTab, this.registry());
  }

  annotationsSnapshot(sessionId: string): WebAnnotation[] {
    const g = this.cleanGroup(sessionId);
    if (!g) return [];
    return [...this.annotationsOf(g)];
  }

  annotationUpdate(sessionId: string, annotationId: string, instruction: string): void {
    const g = this.cleanGroup(sessionId);
    if (!g) return;
    const trimmed = instruction.trim();
    if (!trimmed) return;
    const item = this.annotationsOf(g).find((a) => a.id === annotationId);
    if (!item || item.instruction === trimmed) return;
    item.instruction = trimmed;
    void this.broadcastAnnotations(g, false);
  }

  annotationRemove(sessionId: string, annotationId: string): void {
    const g = this.cleanGroup(sessionId);
    if (!g) return;
    const prev = this.annotationsOf(g);
    const next = prev.filter((a) => a.id !== annotationId);
    if (next.length === prev.length) return;
    g.annotations = next;
    void this.broadcastAnnotations(g, true);
  }

  annotationClear(sessionId: string, ids?: string[]): void {
    const g = this.cleanGroup(sessionId);
    if (!g || !g.annotations?.length) return;
    if (ids && ids.length > 0) {
      const drop = new Set(ids);
      const next = g.annotations.filter((a) => !drop.has(a.id));
      if (next.length === g.annotations.length) return;
      g.annotations = next;
    } else {
      g.annotations = [];
    }
    void this.broadcastAnnotations(g, true);
  }

  /** 主题切换时同步刷新已挂载 Shadow DOM（含常驻批注胶囊）的色板。 */
  syncThemeToAll(mode: ResolvedMode): void {
    for (const g of this.env.groups.values()) {
      const tab = this.env.activeTab(g);
      if (!tab || tab.dead || tab.frozen || !tab.view || !tab.isoContextId) continue;
      if (tab.view.webContents.isDestroyed()) continue;
      void this.evalInLayer(
        g,
        tab,
        `window.__cyberAnnotate && window.__cyberAnnotate.setTheme && window.__cyberAnnotate.setTheme(${JSON.stringify(mode)})`,
      ).catch(() => undefined);
    }
  }

  async annotateListToggle(sessionId: string): Promise<void> {
    const g = this.env.groups.get(sessionId);
    if (!g) return;
    const tab = this.env.activeTab(g);
    if (!tab.dead && !tab.frozen && this.env.annotateSupported(g)) {
      try {
        await this.ensureLayerWorld(g, tab);
        await this.syncAnnotationListToTab(g, tab);
        const ok = await this.evalInLayer(g, tab, 'window.__cyberAnnotate ? window.__cyberAnnotate.toggleList() : false');
        if (ok === true) return;
      } catch {
        /* 注入不可用则回退主窗面板 */
      }
    }
    this.env.focusMainWindow();
    this.env.send(IPC.webShortcut, { sessionId, key: 'annotate-list' });
  }

  private async broadcastAnnotations(g: WebGroup, pushViewState: boolean): Promise<void> {
    const items = [...this.annotationsOf(g)];
    this.env.send(IPC.webAnnotationsSync, { sessionId: g.sessionId, items });
    if (pushViewState) this.env.pushState(g);
    const tab = this.env.activeTab(g);
    if (tab && !tab.dead && !tab.frozen && tab.view) {
      await this.syncAnnotationListToTab(g, tab).catch(() => undefined);
    }
  }

  async syncAnnotationListToTab(g: WebGroup, tab: WebTab): Promise<void> {
    if (tab.dead || tab.frozen || !tab.view || tab.view.webContents.isDestroyed()) return;
    const items = this.annotationsOf(g);
    if (!items.length && !tab.isoContextId) return;
    if (!this.env.annotateSupported(g)) return;
    try {
      await this.ensureLayerWorld(g, tab);
      const compact = items.map((a) => ({
        id: a.id,
        instruction: a.instruction,
        selector: a.selector,
        url: a.url,
        title: a.title,
        region: a.region,
        frameStale: a.frameStale,
        ownership: a.ownership,
        thumbDataUrl: a.thumbDataUrl,
      }));
      const opts = { lang: this.env.lang(), theme: this.env.theme() };
      await this.evalInLayer(
        g,
        tab,
        `window.__cyberAnnotate && window.__cyberAnnotate.setList(${JSON.stringify(compact)}, ${JSON.stringify(opts)})`,
      );
    } catch {
      /* 页面尚在跳转或未建好隔离世界时不阻塞；did-stop-loading 会补同步 */
    }
  }

  /** 录制开关（活动 tab）。三态：`pause` 缺省 = 起/停；显式布尔 = 暂停/继续。 */
  async setRecord(
    sessionId: string,
    active: boolean,
    pause?: boolean,
    stopReason: WebRecordStopReason = 'user',
  ): Promise<void> {
    const g = this.env.groups.get(sessionId);
    if (!g) return;
    const tab = this.env.activeTab(g);
    if (tab.dead || !this.env.annotateSupported(g)) return;
    if (typeof pause === 'boolean') {
      await withTabRecordSerial(tab, async () => {
        if (tab.dead || !tab.recording || pause === tab.recordPaused) return;
        await this.applyRecordStateLocked(g, tab, { paused: pause }, stopReason);
      });
      return;
    }
    await withTabRecordSerial(tab, async () => {
      if (tab.dead || !this.env.annotateSupported(g) || active === tab.recording) return;
      if (active) {
        if (tab.annotating) await this.annotate(sessionId, false);
        for (const other of g.tabs ?? []) {
          if (other.id !== tab.id && other.recording) await this.applyRecordState(g, other, { recording: false }, 'other');
        }
        this.sweepRecordCrops(tab);
        resetRecordState(tab);
        tab.recordStartedAt = Date.now();
      }
      await this.applyRecordStateLocked(g, tab, { recording: active }, stopReason);
    });
  }

  /** 把录制态推给注入层（同 tab 串行防并发 double-stop；停录先排空异步 step 再固化大纲与全分辨率裁图）。 */
  applyRecordState(
    g: WebGroup, tab: WebTab,
    next: { recording?: boolean; paused?: boolean },
    stopReason: WebRecordStopReason = 'other',
  ): Promise<void> {
    return withTabRecordSerial(tab, () => this.applyRecordStateLocked(g, tab, next, stopReason));
  }

  private async applyRecordStateLocked(
    g: WebGroup, tab: WebTab,
    next: { recording?: boolean; paused?: boolean },
    stopReason: WebRecordStopReason = 'other',
  ): Promise<void> {
      const wasRecording = tab.recording;
      const targetRecording = typeof next.recording === 'boolean' ? next.recording : tab.recording;
      const targetPaused = typeof next.paused === 'boolean' ? next.paused : tab.recordPaused;
      if (targetPaused || !targetRecording) tab.recordDrainUntil = Date.now() + REC_FLUSH_DRAIN_MS;
      if (next.recording === true) {
        tab.recordStopReason = undefined;
        tab.recordViewport = captureValidRecordViewport(
          this.env.effectiveViewportSize?.(g, tab), tab.recordViewport, g.viewportPreset, tab,
        );
      }
      try {
        await this.ensureLayerWorld(g, tab);
        const state = {
          count: tab.recordSteps.length,
          elapsed: this.recordElapsedSec(tab),
          paused: targetPaused,
        };
        const ok = await this.evalInLayer(
          g, tab,
          `window.__cyberAnnotate && window.__cyberAnnotate.setRecord(${targetRecording}, ${JSON.stringify({
            lang: this.env.lang(),
            theme: this.env.theme(),
          })}, ${JSON.stringify(state)})`,
        );
        if (ok !== true && targetRecording) {
          log.warn('web.record', 'record activation rejected', { sessionId: g.sessionId });
          tab.recording = false;
          tab.recordPaused = false;
          tab.recordPausedAt = 0;
        } else {
          this.commitRecordState(tab, targetRecording, targetPaused);
        }
      } catch (err) {
        log.warn('web.record', 'activate failed', { sessionId: g.sessionId, on: targetRecording }, err);
        if (next.recording === true) tab.recording = false;
        else if (next.recording === false) this.commitRecordState(tab, false, false);
      }
      if (wasRecording && !tab.recording) {
        // 先排空在途异步 step（iframe 偏移/缩略图），再在不覆写为 0×0 的前提下固化大纲与高分裁图。
        await drainTabRecordSteps(tab);
        tab.recordViewport = captureValidRecordViewport(
          this.env.effectiveViewportSize?.(g, tab), tab.recordViewport, g.viewportPreset, tab,
        );
        await this.captureRecordOutline(g, tab);
        tab.recordStopSeq = (tab.recordStopSeq ?? 0) + 1;
        tab.recordStopReason = stopReason;
        if (stopReason === 'user' && tab.recordSteps.length > 0) {
          const cropIds = new Set(tab.recordSteps.filter((s) => s.box).map((s) => s.id));
          if (cropIds.size > 0) {
            await ensureStepCrops(tab.recordSteps, cropIds, (s) => this.cropRecordingStep(tab, s.box!, s));
          }
        }
      }
      this.env.pushState(g);
  }

  private commitRecordState(tab: WebTab, recording: boolean, paused: boolean): void {
    const now = Date.now();
    if (recording && !tab.recording) {
      tab.recordStartedAt = now;
      tab.recordPausedMs = 0;
      tab.recordPausedAt = 0;
    }
    const p = recording && paused;
    if (p && tab.recordPausedAt === 0) tab.recordPausedAt = now;
    else if (!p && tab.recordPausedAt !== 0) {
      tab.recordPausedMs += now - tab.recordPausedAt;
      tab.recordPausedAt = 0;
    }
    tab.recording = recording;
    tab.recordPaused = p;
  }

  private recordElapsedSec(tab: WebTab): number {
    if (!tab.recordStartedAt) return 0;
    const now = Date.now();
    const inPause = tab.recordPausedAt ? now - tab.recordPausedAt : 0;
    return Math.max(0, Math.floor((now - tab.recordStartedAt - tab.recordPausedMs - inPause) / 1000));
  }

  recordSnapshot(sessionId: string, tabId?: string, epoch?: number): WebRecordingSnapshot {
    const g = this.env.groups.get(sessionId);
    const rawTab = g ? this.resolveRecordTab(g, tabId, epoch) : null;
    const tab = rawTab && !isTabTainted(rawTab, this.registry()) ? rawTab : null;
    return {
      sessionId,
      epoch: g?.epoch,
      tabId: tab?.id,
      stopSeq: tab?.recordStopSeq,
      stopReason: tab?.recordStopReason,
      active: tab?.recording ?? false,
      paused: tab?.recordPaused ?? false,
      startedAt: tab?.recordStartedAt ?? 0,
      steps: tab ? [...tab.recordSteps] : [],
    };
  }

  async recordClear(sessionId: string, keepCrops = false, tabId?: string, epoch?: number): Promise<void> {
    const g = this.env.groups.get(sessionId);
    if (!g) {
      if (epoch !== undefined && epoch > 0) throw new Error('stale-epoch');
      return;
    }
    const tab = this.resolveRecordTab(g, tabId, epoch);
    if (!tab) {
      if (epoch !== undefined && epoch > 0 && g.epoch !== epoch) throw new Error('stale-epoch');
      return;
    }
    if (isTabTainted(tab, this.registry())) return;
    await withTabRecordSerial(tab, async () => {
      const latestGroup = this.env.groups.get(sessionId);
      const latestTab = latestGroup === g ? this.resolveRecordTab(g, tabId, epoch) : null;
      if (!latestTab) {
        if (epoch !== undefined && epoch > 0) throw new Error('stale-epoch');
        return;
      }
      if (isTabTainted(latestTab, this.registry())) return;
      if (latestTab.recording) await this.applyRecordStateUnlockedClearHelper(g, latestTab);
      await drainTabRecordSteps(latestTab);
      resetRecordState(latestTab, keepCrops);
      latestTab.recordStartedAt = 0;
      if (keepCrops) latestTab.recordCropDirs.clear();
      else this.sweepRecordCrops(latestTab);
      this.env.pushState(g);
    });
  }

  private async applyRecordStateUnlockedClearHelper(g: WebGroup, tab: WebTab): Promise<void> {
    tab.recording = false;
    tab.recordPaused = false;
    tab.recordStopReason = 'other';
    try {
      await this.evalInLayer(g, tab, `window.__cyberAnnotate && window.__cyberAnnotate.setRecord(false)`);
    } catch { /* ignore */ }
  }

  recordRemoveStep(sessionId: string, stepId: string, tabId?: string, epoch?: number): void {
    const hit = resolveCleanRecordEntry(this.env.groups, sessionId, (grp) => this.resolveRecordTab(grp, tabId, epoch), this.registry());
    if (!hit) return;
    const { g, tab } = hit;
    const step = tab.recordSteps.find((s) => s.id === stepId);
    if (!step) return;
    tab.recordSteps = tab.recordSteps.filter((s) => s.id !== stepId);
    if (step.attachmentPath) {
      const dir = dirname(step.attachmentPath);
      if (tab.recordCropDirs.delete(dir)) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* 占用/权限：交给 OS 清理 */ }
      }
    }
    this.env.pushState(g);
  }

  recordMoveStep(sessionId: string, stepId: string, delta: number, tabId?: string, epoch?: number): void {
    const hit = resolveCleanRecordEntry(this.env.groups, sessionId, (grp) => this.resolveRecordTab(grp, tabId, epoch), this.registry());
    if (!hit) return;
    const { g, tab } = hit;
    const i = tab.recordSteps.findIndex((s) => s.id === stepId);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= tab.recordSteps.length) return;
    const list = [...tab.recordSteps];
    const a = list[i];
    const b = list[j];
    if (!a || !b) return;
    list[i] = b;
    list[j] = a;
    tab.recordSteps = list;
    this.env.pushState(g);
  }

  markAgentInput(tab: WebTab, method: string): void {
    if (!tab.recording || tab.recordPaused || isTabIsolated(tab) || isTabTainted(tab, this.registry())) return;
    if (method === 'Input.dispatchMouseEvent' || method === 'Input.dispatchKeyEvent' || method === 'Input.insertText') {
      tab.agentInputUntil = Date.now() + AGENT_INPUT_WINDOW_MS;
    }
  }

  onRecordStep(
    g: WebGroup, tab: WebTab, raw: Record<string, unknown>, executionContextId?: number,
  ): Promise<void> {
    const p = this.handleRecordStep(g, tab, raw, executionContextId);
    trackTabRecordStep(tab, p);
    return p;
  }

  private async handleRecordStep(
    g: WebGroup, tab: WebTab, raw: Record<string, unknown>, executionContextId?: number,
  ): Promise<void> {
    if (isTabTainted(tab, this.registry())) return;
    const genBefore = this.taintGen();
    const draining = Date.now() <= tab.recordDrainUntil;
    if (!draining && (!tab.recording || tab.recordPaused)) return;
    const action = raw.action as WebRecordingStep['action'];
    if (!RECORD_ACTIONS.has(action)) return;
    const step = buildRecordingStep(raw, {
      id: `rec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      title: tab.title,
      fallbackUrl: tab.url,
      root: g.root,
      ownership: tab.ownership,
      byAgent: Date.now() < tab.agentInputUntil ? true : undefined,
      createdAt: Date.now(),
    });
    const startEpoch = g.epoch;
    const startTabId = tab.id;
    const startRecGen = tab.recordGeneration ?? 0;
    tab.recordViewport = captureValidRecordViewport(
      this.env.effectiveViewportSize?.(g, tab), tab.recordViewport, g.viewportPreset, tab,
    );
    let box = step.box;
    tab.recordSteps.push(step);
    if (executionContextId !== undefined) {
      const frameId = [...tab.layerContexts.entries()].find(([, ctx]) => ctx === executionContextId)?.[0];
      if (frameId && frameId !== tab.mainFrameId) {
        const loc = await this.layerFrameLocation(tab, frameId).catch(() => ({ path: [] as string[], offset: { x: 0, y: 0 } }));
        if (loc.path.length) step.framePath = loc.path;
        if (box) {
          box = { ...box, x: box.x + loc.offset.x, y: box.y + loc.offset.y };
          step.box = box.width > 0 && box.height > 0 ? box : undefined;
        }
      }
    }
    if (step.box) step.thumbDataUrl = await this.recordThumb(tab, step.box).catch(() => undefined);
    if (!canKeepRecordedStep({
      groups: this.env.groups, g, tab, startEpoch, startTabId, startRecGen, genBefore, registry: this.registry(),
    })) {
      return;
    }
    const index = tab.recordSteps.indexOf(step);
    if (index < 0) return;
    const evt: WebRecordingEvent = {
      sessionId: g.sessionId,
      epoch: g.epoch,
      tabId: tab.id,
      step,
      index,
      total: tab.recordSteps.length,
    };
    this.env.send(IPC.webRecordingEvent, evt);
    this.env.pushState(g);
  }

  private async captureRecordOutline(g: WebGroup, tab: WebTab): Promise<void> {
    applyRecordOutline(tab, await this.evalInLayer(g, tab, PAGE_OUTLINE_EXPR).catch(() => ''));
    freezeRecordNet(tab);
    tab.recordEvidence = collectRecordEvidence(tab, tab.recordSteps);
  }

  async recordAttach(sessionId: string, stepIds: string[], includeNetwork = false, tabId?: string, epoch?: number): Promise<WebRecordingAttachResult> {
    const g = this.env.groups.get(sessionId);
    if (!g) return { steps: [] };
    const tab = this.resolveRecordTab(g, tabId, epoch);
    if (!tab || isTabTainted(tab, this.registry())) return { steps: [] };
    const genBefore = this.taintGen();
    return withTabRecordSerial(tab, async () => {
      const latestGroup = this.env.groups.get(sessionId);
      const latest = latestGroup === g ? this.resolveRecordTab(g, tabId, epoch) : null;
      if (!latest || !isTabReadStillClean(latest, genBefore, this.registry())) return { steps: [] };
      await this.evalInLayer(
        g, latest,
        'window.__cyberAnnotate && window.__cyberAnnotate.flushPending ? window.__cyberAnnotate.flushPending() : false',
      ).catch(() => undefined);
      await drainTabRecordSteps(latest);
      if (!isTabReadStillClean(latest, genBefore, this.registry())) return { steps: [] };
      await ensureStepCrops(latest.recordSteps, new Set(stepIds), (s) => this.cropRecordingStep(latest, s.box!, s));
      if (!isTabReadStillClean(latest, genBefore, this.registry())) return { steps: [] };
      return { steps: [...latest.recordSteps], evidence: attachEvidence(latest, latest.recordSteps, includeNetwork) };
    });
  }

  private async recordThumb(tab: WebTab, box: WebAnnotation['box']): Promise<string | undefined> {
    const img = await this.captureElementCrop(tab, box, 16);
    return img ? shrinkToDataUrl(img, 200) : undefined;
  }

  private annotateOpts(tab: WebTab): { lang: string; primary: WebBrowserSettings['annotateDefaultAction']; theme: string; regionOnly: boolean } {
    return {
      lang: this.env.lang(),
      primary: this.env.cfg().annotateDefaultAction,
      theme: this.env.theme(),
      regionOnly: tab.ownership === 'external',
    };
  }

  pushAnnotateMode(g: WebGroup, tab: WebTab): void {
    void this.evalInLayer(
      g, tab,
      `window.__cyberAnnotate && window.__cyberAnnotate.setActive(true, ${JSON.stringify(this.annotateOpts(tab))})`,
    ).catch(() => { /* 隔离世界未建好：rearmAnnotation 兜底 */ });
  }

  async rearmAnnotation(g: WebGroup, tab: WebTab): Promise<void> {
    const wasOn = tab.annotating;
    tab.annotating = false;
    if (!wasOn) return;
    try {
      const ok = await this.evalInLayer(
        g, tab,
        `window.__cyberAnnotate ? window.__cyberAnnotate.setActive(true, ${JSON.stringify(this.annotateOpts(tab))}) : false`,
      );
      tab.annotating = ok === true;
    } catch { tab.annotating = false; }
    this.env.pushState(g);
  }

  private async listLayerFrames(tab: WebTab): Promise<LayerFrameNode[]> {
    const tree = await tab.dbg?.sendCommand('Page.getFrameTree') as
      { frameTree?: { frame?: LayerFrameNode } } | undefined;
    const out: LayerFrameNode[] = [];
    const walk = (f?: LayerFrameNode): void => {
      if (!f) return;
      out.push(f);
      for (const c of f.children ?? []) walk(c);
    };
    walk(tree?.frameTree?.frame);
    return out;
  }

  private async layerFrameOwner(tab: WebTab, childFrameId: string): Promise<{ selector: string; box: { x: number; y: number; width: number; height: number } } | null> {
    const dbg = tab.dbg;
    if (!dbg) return null;
    try {
      const owner = await dbg.sendCommand('DOM.getFrameOwner', { frameId: childFrameId }) as { backendNodeId?: number };
      if (!owner.backendNodeId) return null;
      const resolved = await dbg.sendCommand('DOM.resolveNode', { backendNodeId: owner.backendNodeId }) as { object?: { objectId?: string } };
      const objectId = resolved.object?.objectId;
      if (!objectId) return null;
      const sel = await dbg.sendCommand('Runtime.callFunctionOn', {
        objectId,
        returnByValue: true,
        functionDeclaration: `function(){
          const el = this;
          const esc = (v) => (window.CSS && CSS.escape) ? CSS.escape(v) : v.replace(/[^a-zA-Z0-9_-]/g, (c) => '\\' + c);
          if (el.id) return '#' + esc(el.id);
          for (const attr of ['data-testid','data-cy','data-test']) {
            const v = el.getAttribute && el.getAttribute(attr);
            if (v) return '[' + attr + '="' + v.replace(/"/g, '\\"') + '"]';
          }
          const parts = [];
          let cur = el;
          for (let d = 0; cur && cur.nodeType === 1 && d < 6; d++) {
            let part = cur.localName || cur.tagName.toLowerCase();
            if (cur.id) { part += '#' + esc(cur.id); parts.unshift(part); break; }
            const parent = cur.parentElement;
            if (parent) {
              const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
              if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
            }
            parts.unshift(part);
            cur = cur.parentElement;
          }
          return parts.join(' > ');
        }`,
      }) as { result?: { value?: unknown } };
      const box = await dbg.sendCommand('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }) as
        { model?: { content?: number[] } } | undefined;
      const c = box?.model?.content;
      if (!c || c.length < 8) return null;
      return {
        selector: typeof sel.result?.value === 'string' && sel.result.value ? sel.result.value : `iframe[data-frame="${childFrameId}"]`,
        box: { x: c[0]!, y: c[1]!, width: c[2]! - c[0]!, height: c[7]! - c[1]! },
      };
    } catch {
      return null;
    }
  }

  private async layerFrameLocation(tab: WebTab, targetFrameId: string): Promise<{ path: string[]; offset: { x: number; y: number } }> {
    const frames = await this.listLayerFrames(tab);
    const byId = new Map(frames.map((f) => [f.id, f]));
    const chain: LayerFrameNode[] = [];
    let cur = byId.get(targetFrameId);
    while (cur) {
      chain.unshift(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    const path: string[] = [];
    const offset = { x: 0, y: 0 };
    for (let i = 1; i < chain.length; i++) {
      const owner = await this.layerFrameOwner(tab, chain[i]!.id);
      if (!owner) return { path, offset };
      path.push(owner.selector);
      offset.x += owner.box.x;
      offset.y += owner.box.y;
    }
    return { path, offset };
  }

  onNotifyMessage(g: WebGroup, tab: WebTab, payload: string): void {
    if (isTabIsolated(tab) || isTabTainted(tab, this.registry())) return;
    const parsed = parseWebNotifyPayload(payload);
    if (!parsed) return;
    if (parsed.type === 'badge') {
      log.info('web.notify', 'badge', { sessionId: g.sessionId, tabId: tab.id, count: parsed.count });
      return;
    }
    if (!tab.keepAlive && tab.id !== g.activeTabId) return;
    if (!this.env.cfg().pageNotifications) return;
    log.info('web.notify', 'notification', {
      sessionId: g.sessionId, tabId: tab.id, titleLen: parsed.title.length, bodyLen: parsed.body.length,
    });
    this.env.send(IPC.webNotify, {
      sessionId: g.sessionId,
      tabId: tab.id,
      title: parsed.title,
      body: parsed.body,
      tag: parsed.tag,
      ts: parsed.ts,
    });
  }

  async onLayerMessage(g: WebGroup, tab: WebTab, payload: string, executionContextId?: number): Promise<void> {
    if (isTabTainted(tab, this.registry())) return;
    const genBefore = this.taintGen();
    let data: Record<string, unknown>;
    try { data = JSON.parse(payload) as Record<string, unknown>; } catch { return; }
    log.info('web.annotate', 'layer message', { sessionId: g.sessionId, type: String(data.type ?? '?') });
    if (data.type === 'exit') {
      tab.annotating = false;
      this.env.pushState(g);
      return;
    }
    if (data.type === 'record-step') {
      await this.onRecordStep(g, tab, (data.step ?? {}) as Record<string, unknown>, executionContextId);
      return;
    }
    if (data.type === 'record-paused') {
      if (tab.recording) {
        this.commitRecordState(tab, true, data.paused === true);
        this.env.pushState(g);
      }
      return;
    }
    if (data.type === 'record-stop') {
      if (data.discard === true) void this.recordClear(g.sessionId, false, tab.id);
      else void this.applyRecordState(g, tab, { recording: false }, data.reason === 'other' ? 'other' : 'user');
      return;
    }
    if (data.type === 'ann-update') {
      const id = String(data.id ?? '');
      const instruction = String(data.instruction ?? '').trim();
      if (id && instruction) this.annotationUpdate(g.sessionId, id, instruction);
      return;
    }
    if (data.type === 'ann-remove') {
      const id = String(data.id ?? '');
      if (id) this.annotationRemove(g.sessionId, id);
      return;
    }
    if (data.type === 'ann-clear') {
      this.annotationClear(g.sessionId);
      return;
    }
    if (data.type === 'ann-resume') {
      void this.annotate(g.sessionId, true);
      return;
    }
    if (data.type === 'ann-send-all') {
      this.env.send(IPC.webShortcut, { sessionId: g.sessionId, key: 'annotate-send-all' });
      return;
    }
    if (data.type !== 'submit') return;
    const info = (data.info ?? {}) as Record<string, unknown>;
    const action = data.action === 'collect' ? 'collect' : data.action === 'tochat' ? 'tochat' : 'send';
    let framePath: string[] | undefined;
    let box = (info.box as WebAnnotation['box']) ?? { x: 0, y: 0, width: 0, height: 0 };
    if (executionContextId !== undefined) {
      const frameId = [...tab.layerContexts.entries()].find(([, ctx]) => ctx === executionContextId)?.[0];
      if (frameId && frameId !== tab.mainFrameId) {
        const loc = await this.layerFrameLocation(tab, frameId).catch(() => ({ path: [] as string[], offset: { x: 0, y: 0 } }));
        if (loc.path.length) framePath = loc.path;
        box = { ...box, x: box.x + loc.offset.x, y: box.y + loc.offset.y };
      }
    }
    const shadowPath = Array.isArray(info.shadowPath)
      ? (info.shadowPath as unknown[]).filter((x): x is string => typeof x === 'string')
      : undefined;
    const withDom = data.includeDomInfo !== false;
    const ann: WebAnnotation = {
      id: `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      url: tab.url,
      title: tab.title,
      ownership: tab.ownership,
      selector: withDom ? String(info.selector ?? '') : '',
      framePath: withDom ? framePath : undefined,
      shadowPath: withDom && shadowPath?.length ? shadowPath : undefined,
      componentPath: withDom && typeof info.componentPath === 'string' && info.componentPath ? info.componentPath : undefined,
      microApp: withDom && info.microApp && typeof info.microApp === 'object'
        ? {
            name: String((info.microApp as Record<string, unknown>).name ?? ''),
            url: String((info.microApp as Record<string, unknown>).url ?? ''),
          }
        : undefined,
      componentSource: withDom && typeof info.componentSource === 'string' && info.componentSource
        ? normalizeSourcePath(info.componentSource, g.root) : undefined,
      elementText: withDom && typeof info.elementText === 'string' ? info.elementText : undefined,
      box,
      styleSummary: withDom && typeof info.styleSummary === 'string' ? info.styleSummary : undefined,
      viewport: (info.viewport as WebAnnotation['viewport']) ?? { width: 0, height: 0, dpr: 1 },
      scroll: (info.scroll as WebAnnotation['scroll']) ?? { x: 0, y: 0 },
      instruction: String(data.instruction ?? ''),
      consoleErrors: data.includeConsoleErrors === true && tab.ownership !== 'external'
        ? currentDocumentErrorTexts(tab.consoleErrorEntries, tab.consoleErrors, tab.debugDocumentSeq)
        : undefined,
      ...this.sanitizeSubmittedHtml(data.html, data.htmlTruncated, tab.ownership !== 'external' && info.region !== true),
      region: info.region === true ? true : undefined,
      frameStale: typeof data.frameHash === 'string' && data.frameHash !== data.enableHash,
      createdAt: Date.now(),
    };
    if (!isTabReadStillClean(tab, genBefore, this.registry())) return;
    const pastedPaths: string[] = [];
    try {
      const rawImages = Array.isArray(data.images) ? (data.images as unknown[]) : [];
      for (const item of rawImages.slice(0, 4)) {
        const dataUrl = item && typeof item === 'object' && typeof (item as { dataUrl?: unknown }).dataUrl === 'string'
          ? (item as { dataUrl: string }).dataUrl
          : '';
        const m = /^data:image[/](png|jpe?g|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
        if (!m) continue;
        const bytes = Buffer.from(m[2]!, 'base64');
        if (!bytes.length || bytes.length > 6 * 1024 * 1024) continue;
        const ext = m[1] === 'jpeg' ? 'jpg' : m[1]!;
        pastedPaths.push(await saveTempAttachment(bytes, ext));
      }
    } catch { /* 粘贴图落盘失败不阻断批注 */ }
    if (pastedPaths.length) ann.pastedPaths = pastedPaths;
    try {
      const crop = await this.cropElement(tab, ann.box, ann.region === true ? 0 : 16);
      if (crop) { ann.attachmentPath = crop.path; ann.thumbDataUrl = crop.dataUrl; }
    } catch { /* 截图失败不阻塞批注 */ } finally {
      // 截图完毕由主进程精确恢复被临时隐藏的页内胶囊/抽屉，避免固定短定时提前显影拍进截图。
      void this.evalInLayer(
        g,
        tab,
        'window.__cyberAnnotate && window.__cyberAnnotate.restoreOverlay && window.__cyberAnnotate.restoreOverlay()',
      ).catch(() => undefined);
    }
    if (!isTabReadStillClean(tab, genBefore, this.registry())) {
      await cleanupAnnotationTempFiles(ann.pastedPaths, ann.attachmentPath);
      return;
    }
    const evt: WebAnnotationEvent = { sessionId: g.sessionId, action, annotation: ann };
    if (action === 'collect') {
      this.annotationsOf(g).push(ann);
      // 确立 IPC.webAnnotationsSync 为收集清单唯一写通道（不再补发 IPC.webAnnotation，避免与清空/发送竞态复活）。
      await this.broadcastAnnotations(g, true);
      const count = this.annotationsOf(g).length;
      if (tab.annotating && count > 0) {
        void this.evalInLayer(g, tab, `window.__cyberAnnotate && window.__cyberAnnotate.flashBadge(${count}, ${JSON.stringify(ann.box)})`).catch(() => undefined);
      }
      return;
    }
    this.env.send(IPC.webAnnotation, evt);
    if (action === 'send') {
      tab.annotating = false;
      this.env.pushState(g);
    }
  }

  private async captureElementCrop(tab: WebTab, box: WebAnnotation['box'], pad = 16): Promise<Electron.NativeImage | null> {
    const view = tab.view;
    if (!view) return null;
    const g = this.env.groups.get(tab.sessionId);
    const b = (g && this.env.effectiveViewportSize?.(g, tab)) ?? view.getBounds();
    if (!b || b.width === 0 || b.height === 0) return null;
    const dbg = view.webContents.debugger;
    if (!dbg.isAttached()) return null;
    try {
      // 契约 605：WebContentsView 截图必须走 fromSurface:true（Windows 下 false 会捕获宿主窗口）；
      // 刻意不传 captureBeyondViewport / clip，避免 Chromium 视口 override 引发页面闪烁，改为本地裁剪。
      const result = await dbg.sendCommand('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
      }) as { data?: string };
      if (!result.data) return null;
      const img = nativeImage.createFromBuffer(Buffer.from(result.data, 'base64'));
      if (img.isEmpty()) return null;
      const zoom = typeof view.webContents.getZoomFactor === 'function' ? view.webContents.getZoomFactor() : 1;
      const rect = computeLocalCropRect({
        box,
        pad,
        bounds: { width: b.width, height: b.height },
        imageSize: img.getSize(),
        zoomFactor: zoom,
      });
      if (!rect) return null;
      const cropped = img.crop(rect.crop);
      if (cropped.isEmpty()) return null;
      const dsf = cropped.getSize().width / rect.targetSize.width;
      return dsf > 1.01
        ? cropped.resize({ width: rect.targetSize.width, height: rect.targetSize.height, quality: 'good' })
        : cropped;
    } catch {
      return null;
    }
  }

  private async cropElement(tab: WebTab, box: WebAnnotation['box'], pad = 16): Promise<{ path: string; dataUrl: string; image?: Electron.NativeImage } | null> {
    const out = await this.captureElementCrop(tab, box, pad);
    if (!out || isTabTainted(tab, this.registry())) return null;
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-ann-'));
    const p = join(dir, `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`);
    writeFileSync(p, out.toPNG());
    return { path: p, dataUrl: out.toDataURL(), image: out };
  }

  private async cropRecordingStep(
    tab: WebTab, box: WebAnnotation['box'], step?: WebRecordingStep,
  ): Promise<string | undefined> {
    const g = this.env.groups.get(tab.sessionId);
    const liveBounds = (g && this.env.effectiveViewportSize?.(g, tab)) ?? tab.view?.getBounds() ?? null;
    const vpShifted = isRecordViewportShifted(tab.recordViewport, liveBounds, g?.viewportPreset, tab);
    const out = vpShifted ? null : await this.captureElementCrop(tab, box, 16);
    const saved = storeRecordCrop({ root: REC_CROPS_ROOT, image: out, thumbDataUrl: step?.thumbDataUrl });
    if (!saved) return undefined;
    tab.recordCropDirs.add(saved.dir);
    return saved.path;
  }

  sweepRecordCrops(tab: WebTab | undefined): void {
    if (!tab || !tab.recordCropDirs.size) return;
    let removed = 0;
    for (const dir of [...tab.recordCropDirs]) {
      try { rmSync(dir, { recursive: true, force: true }); removed++; } catch { /* 占用/权限：交给 OS 清理 */ }
    }
    tab.recordCropDirs.clear();
    if (removed) log.debug('web.record', 'recording crops swept', { sessionId: tab.sessionId, removed });
  }

  private async evalDeepRect(
    tab: WebTab,
    framePath: string[] | undefined,
    shadowPath: string[] | undefined,
    selector: string,
    scrollIntoView = false,
  ): Promise<{ x: number; y: number; width: number; height: number } | null> {
    const dbg = tab.dbg;
    if (!dbg || !tab.mainFrameId) return null;
    let frameId = tab.mainFrameId;
    let offset = { x: 0, y: 0 };
    try {
      for (const frameSel of framePath ?? []) {
        const contextId = tab.layerContexts.get(frameId) ?? (frameId === tab.mainFrameId ? tab.isoContextId : undefined);
        if (!contextId) return null;
        const frameExpr = scrollIntoView
          ? `(function(){const f=document.querySelector(${JSON.stringify(frameSel)});if(!f)return null;const r=f.getBoundingClientRect();if((r.bottom<=0||r.right<=0||r.top>=window.innerHeight||r.left>=window.innerWidth)&&typeof f.scrollIntoView==="function"){f.scrollIntoView({block:"nearest",inline:"nearest"});}return f;})()`
          : `document.querySelector(${JSON.stringify(frameSel)})`;
        const found = await dbg.sendCommand('Runtime.evaluate', {
          expression: frameExpr,
          contextId,
          returnByValue: false,
        }) as { result?: { objectId?: string } };
        const objectId = found.result?.objectId;
        if (!objectId) return null;
        const node = await dbg.sendCommand('DOM.requestNode', { objectId }) as { backendNodeId?: number };
        if (!node.backendNodeId) return null;
        const box = await dbg.sendCommand('DOM.getBoxModel', { backendNodeId: node.backendNodeId }) as
          { model?: { content?: number[] } } | undefined;
        const c = box?.model?.content;
        if (c && c.length >= 8) {
          offset = { x: offset.x + c[0]!, y: offset.y + c[1]! };
        }
        const desc = await dbg.sendCommand('DOM.describeNode', { backendNodeId: node.backendNodeId }) as { node?: { frameId?: string } };
        if (!desc.node?.frameId) return null;
        frameId = desc.node.frameId;
      }
      const leafContext = tab.layerContexts.get(frameId) ?? (frameId === tab.mainFrameId ? tab.isoContextId : undefined);
      if (!leafContext) return null;
      const scrollSnippet = scrollIntoView
        ? `if((r.bottom<=0||r.right<=0||r.top>=window.innerHeight||r.left>=window.innerWidth)&&typeof el.scrollIntoView==="function"){el.scrollIntoView({block:"nearest",inline:"nearest"});r=el.getBoundingClientRect();}`
        : '';
      const expression = `(function(){
        let root = document;
        for (const s of ${JSON.stringify(shadowPath ?? [])}) {
          const host = root.querySelector(s);
          if (!host || !host.shadowRoot) return null;
          root = host.shadowRoot;
        }
        const el = root.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        let r = el.getBoundingClientRect();
        ${scrollSnippet}
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      })()`;
      const res = await dbg.sendCommand('Runtime.evaluate', {
        expression,
        contextId: leafContext,
        returnByValue: true,
      }) as { result?: { value?: { x: number; y: number; width: number; height: number } } };
      const rect = res.result?.value;
      if (!rect || rect.width <= 0 || rect.height <= 0) return null;
      return { ...rect, x: rect.x + offset.x, y: rect.y + offset.y };
    } catch {
      return null;
    }
  }

  async annotateProbe(sessionId: string, selector: string, framePath?: string[], shadowPath?: string[]): Promise<boolean> {
    const g = this.env.groups.get(sessionId);
    if (!g) return false;
    const tab = this.env.activeTab(g);
    if (isRecorderTabBlocked(tab, this.registry())) return false;
    const genBefore = this.taintGen();
    try {
      const ok = framePath?.length || shadowPath?.length
        ? (await this.evalDeepRect(tab, framePath, shadowPath, selector)) !== null
        : (await this.evalInLayer(g, tab, `!!document.querySelector(${JSON.stringify(selector)})`)) === true;
      return ok && isTabReadStillClean(tab, genBefore, this.registry());
    } catch { return false; }
  }

  async recapture(sessionId: string, req: WebRecaptureRequest): Promise<WebRecaptureResult> {
    const g = this.env.groups.get(sessionId);
    if (!g) return { ok: false, reason: 'no-view' };
    const tab = this.env.activeTab(g);
    if (isRecorderTabViewBlocked(tab, this.registry())) return { ok: false, reason: 'no-view' };
    const genBefore = this.taintGen();
    const done = (crop: { path: string; dataUrl: string; image?: Electron.NativeImage } | null): WebRecaptureResult => {
      if (!crop || !isTabReadStillClean(tab, genBefore, this.registry())) return { ok: false, reason: 'error' };
      const diffFields = this.computeRecaptureDiff(req.baselineDataUrl, crop.image);
      return {
        ok: true,
        attachmentPath: crop.path,
        dataUrl: crop.dataUrl,
        ...diffFields,
      };
    };
    try {
      if (req.full) {
        const b = this.env.effectiveViewportSize?.(g, tab) ?? tab.view!.getBounds();
        if (!b || b.width === 0 || b.height === 0) return { ok: false, reason: 'no-view' };
        const zoom = typeof tab.view!.webContents.getZoomFactor === 'function' ? (tab.view!.webContents.getZoomFactor() || 1) : 1;
        return done(await this.cropElement(tab, { x: 0, y: 0, width: b.width / zoom, height: b.height / zoom }, 0));
      }
      if (!req.box) return { ok: false, reason: 'error' };
      const pad = req.region === true ? 0 : 16;
      if (tab.ownership !== 'external') {
        if (req.selector) {
          let rect: { x: number; y: number; width: number; height: number } | null = null;
          try {
            if (req.framePath?.length || req.shadowPath?.length) {
              rect = await this.evalDeepRect(tab, req.framePath, req.shadowPath, req.selector, true);
            } else {
              rect = await this.evalInLayer(
                g, tab,
                `(function(){const el=document.querySelector(${JSON.stringify(req.selector)});if(!el)return null;`
                + 'let r=el.getBoundingClientRect();'
                + 'if((r.bottom<=0||r.right<=0||r.top>=window.innerHeight||r.left>=window.innerWidth)&&typeof el.scrollIntoView==="function"){el.scrollIntoView({block:"nearest",inline:"nearest"});r=el.getBoundingClientRect();}'
                + 'return {x:r.x,y:r.y,width:r.width,height:r.height};})()',
              ) as { x: number; y: number; width: number; height: number } | null;
            }
          } catch { rect = null; }
          if (!rect) return { ok: false, reason: 'stale' };
          return done(await this.cropElement(tab, rect, pad));
        }
        if (req.region === true && req.scroll) {
          const cur = await this.evalInLayer(g, tab, '({x: window.scrollX, y: window.scrollY})').catch(() => null);
          if (cur && typeof cur === 'object') {
            const s = cur as { x: number; y: number };
            return done(await this.cropElement(tab, {
              x: req.box.x + req.scroll.x - s.x,
              y: req.box.y + req.scroll.y - s.y,
              width: req.box.width,
              height: req.box.height,
            }, 0));
          }
        }
      }
      return done(await this.cropElement(tab, req.box, pad));
    } catch {
      return { ok: false, reason: 'error' };
    }
  }

  /** 基线图 vs 当前重裁图：YIQ 感知差异率 + diff 热力图 data URL（尺寸不等返回 mismatch）。 */
  private computeRecaptureDiff(
    baselineDataUrl: string | undefined,
    currentImage: Electron.NativeImage | undefined,
  ): Pick<WebRecaptureResult, 'diffStatus' | 'diffRatio' | 'diffPixels' | 'totalPixels' | 'diffDataUrl'> {
    if (!baselineDataUrl || !baselineDataUrl.startsWith('data:image/') || !currentImage) return {};
    try {
      const baselineImg = nativeImage.createFromDataURL(baselineDataUrl);
      return computeRecaptureDiffFields(baselineImg, currentImage, (buf, width, height) =>
        nativeImage.createFromBitmap(buf, { width, height }).toDataURL(),
      );
    } catch {
      return {};
    }
  }
}

/**
 * webExternalAnnotateStore — 来源 2「日常浏览器批注」浮层状态（V1.5 无 CDP 降级形态）。
 *
 * 流程：WebBrowserPanel「···」菜单打开 → pick（枚举系统窗口，缩略图网格）
 * → 选定后主进程整窗原分辨率截图 → edit（截图上拖框 ≥6px + 每框写指令）
 * → send：渲染层 canvas 按框从原图裁剪（图像像素坐标）→ attachmentSaveTemp
 * 落盘 → chatStore.sendExternalAnnotation 过脱敏闸 + 组消息进发送管线。
 *
 * 没有 DOM/selector 信息（刻意降级，消息里明说）；不进验收闭环（任意外部
 * 窗口无法重裁复验，chatStore 侧跳过 record）。
 *
 * 独立成 store 的原因同 webSendGateStore：入口（WebBrowserPanel 菜单）与
 * 浮层（WebExternalAnnotateDialog，App 根部挂载）分处两棵子树，且
 * WebBrowserPanel 要读 phase 接 airspace 隐藏链（浮层打开时隐藏原生 view）。
 */

import { create } from 'zustand';

import type { WebExternalCapture, WebExternalWindow } from '@shared/webBrowser';
import { rlog } from '../log/logger';
import { useChatStore } from './chatStore';

/** 编辑浮层里的一个框（box = 截图像素坐标；instruction 由用户填写）。 */
export interface ExtRegion {
  id: string;
  box: { x: number; y: number; width: number; height: number };
  instruction: string;
}

interface WebExternalAnnotateStore {
  /** null = 浮层关闭；pick = 选窗口；edit = 截图批注编辑。 */
  phase: 'pick' | 'edit' | null;
  /** 目标会话（打开浮层时记录，发送按它走）。 */
  sessionId: string | null;
  windows: WebExternalWindow[];
  /** 枚举/截图在途（pick 与 edit 共用，按 phase 区分文案）。 */
  loading: boolean;
  /** 截图失败（窗口已最小化/关闭），pick 阶段顶部提示。 */
  captureFailed: boolean;
  capture: WebExternalCapture | null;
  regions: ExtRegion[];
  /** 新建框 id（编辑浮层自动聚焦其指令输入）。 */
  activeRegionId: string | null;
  sending: boolean;
  open(sessionId: string): void;
  close(): void;
  /** 重新枚举窗口列表（pick 阶段刷新按钮 + 打开时自动调用）。 */
  refresh(): Promise<void>;
  /** 选定窗口：整窗原分辨率截图，成功进 edit。 */
  pick(id: string): Promise<void>;
  addRegion(box: ExtRegion['box']): void;
  updateRegion(id: string, instruction: string): void;
  removeRegion(id: string): void;
  /** 设置待聚焦指令输入的框（点图上的框 = 聚焦其输入行）。 */
  setActiveRegion(id: string | null): void;
  /** 裁剪落盘 → 交给 chatStore 过闸发送；成功后关闭浮层。 */
  /** extraPaths = 指令输入框里粘贴的图片（已落盘绝对路径），随消息附件发送。 */
  send(extraPaths?: string[]): Promise<void>;
}

/** data URL → 已解码图片（canvas 裁剪的图源）。 */
function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image decode failed'));
    img.src = src;
  });
}

/** 单个框从整窗截图裁剪成 PNG 并落盘，返回附件路径（图像像素坐标，失败返回 null）。 */
async function cropRegion(img: HTMLImageElement, box: ExtRegion['box']): Promise<string | null> {
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(box.width);
  canvas.height = Math.round(box.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(
    img,
    Math.round(box.x), Math.round(box.y), canvas.width, canvas.height,
    0, 0, canvas.width, canvas.height,
  );
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return null;
  return window.cyberslots.attachmentSaveTemp(new Uint8Array(await blob.arrayBuffer()), 'png');
}

export const useWebExternalAnnotateStore = create<WebExternalAnnotateStore>((set, get) => ({
  phase: null,
  sessionId: null,
  windows: [],
  loading: false,
  captureFailed: false,
  capture: null,
  regions: [],
  activeRegionId: null,
  sending: false,

  open(sessionId) {
    set({
      phase: 'pick', sessionId, windows: [], loading: false, captureFailed: false,
      capture: null, regions: [], activeRegionId: null, sending: false,
    });
    void get().refresh();
  },

  close() {
    set({ phase: null, sessionId: null, capture: null, regions: [], activeRegionId: null, sending: false });
  },

  async refresh() {
    set({ loading: true });
    try {
      const windows = await window.cyberslots.webExternalList();
      // 期间用户已关闭/进 edit（不应发生，双保险）→ 丢弃回包
      if (get().phase !== 'pick') return;
      set({ windows, loading: false });
    } catch (err) {
      rlog.error('web.ext', 'webExternalList ipc failed', {}, err);
      if (get().phase === 'pick') set({ windows: [], loading: false });
    }
  },

  async pick(id) {
    set({ loading: true, captureFailed: false });
    try {
      const capture = await window.cyberslots.webExternalCapture(id);
      if (get().phase !== 'pick') return; // 期间已关闭
      if (!capture) {
        set({ loading: false, captureFailed: true });
        return;
      }
      set({ phase: 'edit', capture, loading: false, regions: [], activeRegionId: null });
    } catch (err) {
      rlog.error('web.ext', 'webExternalCapture ipc failed', { id }, err);
      if (get().phase === 'pick') set({ loading: false, captureFailed: true });
    }
  },

  addRegion(box) {
    const id = crypto.randomUUID();
    set((s) => ({ regions: [...s.regions, { id, box, instruction: '' }], activeRegionId: id }));
  },

  updateRegion(id, instruction) {
    set((s) => ({ regions: s.regions.map((r) => (r.id === id ? { ...r, instruction } : r)) }));
  },

  removeRegion(id) {
    set((s) => ({
      regions: s.regions.filter((r) => r.id !== id),
      activeRegionId: s.activeRegionId === id ? null : s.activeRegionId,
    }));
  },

  setActiveRegion(id) {
    set({ activeRegionId: id });
  },

  async send(extraPaths) {
    const { capture, regions, sessionId, sending } = get();
    if (!capture || !sessionId || !regions.length || sending) return;
    // 指令为空不允许发送（UI 已禁用按钮，此处双保险）
    if (regions.some((r) => !r.instruction.trim())) return;
    set({ sending: true });
    try {
      const img = await loadImage(capture.dataUrl);
      const items = [];
      for (const r of regions) {
        const attachmentPath = await cropRegion(img, r.box);
        if (!attachmentPath) throw new Error('crop save failed');
        items.push({ instruction: r.instruction.trim(), box: r.box, attachmentPath });
      }
      // 过闸/组消息/发送归 chatStore（与内置浏览器批注同一条管线）；
      // 闸上取消（false）保留浮层现状，用户可继续编辑或再次发送
      const sent = await useChatStore.getState().sendExternalAnnotation(sessionId, {
        windowTitle: capture.windowTitle,
        width: capture.width,
        height: capture.height,
        fullShotPath: capture.attachmentPath,
        items,
        extraAttachmentPaths: extraPaths?.length ? extraPaths : undefined,
      });
      if (sent) get().close();
      else set({ sending: false });
    } catch (err) {
      rlog.error('web.ext', 'external annotation send failed', { sessionId }, err);
      set({ sending: false });
    }
  },
}));

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileDown,
  Folder,
  Monitor,
  Smartphone,
  X,
} from 'lucide-react';

import type { SessionExportDataResult, SessionExportFormat, SessionExportToHostResult } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT, useI18nStore, translate } from '../i18n';
import { haptics } from '../services/haptics';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { BrandSpinner } from './BrandSpinner';
import { FolderBrowser } from './FolderBrowser';
import { Sheet } from './Sheet';

export interface ExportSheetProps {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  sessionTitle?: string;
  sessionCwd?: string;
}

type ExportLocation = 'local' | 'host';

const FORMAT_EXTS: Record<SessionExportFormat, string> = {
  markdown: 'md',
  json: 'json',
  text: 'txt',
};

const MIME_TYPES: Record<SessionExportFormat, string> = {
  markdown: 'text/markdown;charset=utf-8',
  json: 'application/json;charset=utf-8',
  text: 'text/plain;charset=utf-8',
};

/** 安全文件名格式化 */
function sanitizeFileName(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim();
  return (cleaned || 'chat').slice(0, 80);
}

/** 剥离已有扩展名 */
function stripExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return name;
  const ext = name.slice(dot + 1).toLowerCase();
  if (ext === 'md' || ext === 'json' || ext === 'txt') {
    return name.slice(0, dot);
  }
  return name;
}

/**
 * ExportSheet — 移动端对话导出抽屉。
 *
 * 核心特性：
 * 1. 支持选择文件导出位置：
 *    - 【当前手机】：优先拉起 File System Access API 原生文件保存选择器（可在手机文件管理器中自由浏览并选定文件夹）；
 *      若不支持则调起系统文件分享（iOS Files 应用自由选择保存文件夹）或标准浏览器下载回退；
 *    - 【电脑主机】：通过 FolderBrowser 浏览并选定电脑上的任意文件夹，经 session.exportToHost 写入电脑端；
 * 2. 支持自定义文件名：智能提取会话标题、去除非法字符，支持实时输入与清空；
 * 3. 支持多格式选择：Markdown (.md) / JSON (.json) / 纯文本 (.txt)；
 * 4. 导出选项：自由选择是否包含思考过程（Thinking）与工具执行调用（Tool calls）；
 * 5. 实时统计与内容折叠预览，支持一键全文复制；
 * 6. 遵循移动端无硬线、通透优雅的高质感视觉风格。
 */
export function ExportSheet({
  open,
  onClose,
  sessionId,
  sessionTitle,
  sessionCwd,
}: ExportSheetProps): JSX.Element | null {
  const t = useT();
  const isZh = useI18nStore((s) => s.locale) === 'zh';
  const showToast = useRemoteStore((s) => s.showToast);

  // 导出参数状态
  const [location, setLocation] = useState<ExportLocation>('local');
  const [format, setFormat] = useState<SessionExportFormat>('markdown');
  const [includeThinking, setIncludeThinking] = useState(true);
  const [includeTools, setIncludeTools] = useState(true);

  // 文件名状态
  const [rawName, setRawName] = useState(() => sanitizeFileName(sessionTitle || 'chat'));
  const userEditedNameRef = useRef(false);

  // 电脑端目录状态
  const [hostDir, setHostDir] = useState<string>(() => sessionCwd || '');
  const [folderBrowserOpen, setFolderBrowserOpen] = useState(false);

  // 数据与加载状态
  const [exportData, setExportData] = useState<SessionExportDataResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  // 反馈态与触觉反馈走唯一实现：此前是本地 setCopied + 裸 setTimeout，抽屉在 2s 内
  // 关闭就是卸载后 setState（React 18 静默，但正是本 hook 要消灭的那类定时器泄漏）。
  const { isCopied, copy: copyText } = useCopyFeedback(2000);
  const copied = isCopied();

  // 关闭处理：同步收起内部二级浮层
  const handleClose = useCallback(() => {
    setFolderBrowserOpen(false);
    onClose();
  }, [onClose]);

  // 弹层状态复位：外层关闭时重置内部目录浏览器状态
  useEffect(() => {
    if (!open) {
      setFolderBrowserOpen(false);
    }
  }, [open]);

  // 根据当前格式与输入基础名合成完整文件名
  const fullFileName = useMemo(() => {
    const base = stripExtension(rawName).trim() || 'chat';
    const ext = FORMAT_EXTS[format];
    return `${base}.${ext}`;
  }, [rawName, format]);

  // 拉取服务端导出的序列化内容
  const loadExportData = useCallback(async () => {
    if (!sessionId || !open) return;
    setLoading(true);
    try {
      const res = await client.call<SessionExportDataResult>('session.exportData', {
        sessionId,
        format,
        includeThinking,
        includeTools,
      });
      setExportData(res);
      // 若尚未手动修改过文件名，跟随服务端的规范建议名
      if (!userEditedNameRef.current && res.fileName) {
        setRawName(stripExtension(res.fileName));
      }
      // 若尚未设置电脑端路径，跟随服务端推荐路径
      setHostDir((prev) => prev || res.defaultHostDir || '');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      useRemoteStore.getState().showToast(msg || translate('failed'));
    } finally {
      setLoading(false);
    }
  }, [sessionId, open, format, includeThinking, includeTools]);

  useEffect(() => {
    if (open) {
      void loadExportData();
    }
  }, [open, loadExportData]);

  // 格式切换时同步触感
  const handleFormatChange = (nextFormat: SessionExportFormat): void => {
    if (nextFormat === format) return;
    haptics.selection();
    setFormat(nextFormat);
  };

  // 导出位置切换
  const handleLocationChange = (nextLoc: ExportLocation): void => {
    if (nextLoc === location) return;
    haptics.selection();
    setLocation(nextLoc);
  };

  // 复制全文
  const handleCopy = async (): Promise<void> => {
    if (!exportData?.content) return;
    if (await copyText(exportData.content)) showToast(t('exportCopySuccess'));
    else showToast(t('failed'));
  };

  // 保存到手机本地（原生选择器 / Web Share / 下载）
  const saveToLocal = async (content: string, name: string): Promise<void> => {
    const mimeType = MIME_TYPES[format];
    const ext = FORMAT_EXTS[format];

    // 1. File System Access API（浏览器原生保存文件位置选择器）
    if (typeof window !== 'undefined' && 'showSaveFilePicker' in window) {
      try {
        const picker = (window as unknown as {
          showSaveFilePicker: (opts: unknown) => Promise<FileSystemFileHandle>;
        }).showSaveFilePicker;
        const handle = await picker({
          suggestedName: name,
          types: [
            {
              description: format === 'json' ? 'JSON File' : format === 'text' ? 'Text File' : 'Markdown File',
              accept: {
                [mimeType.split(';')[0]!]: [`.${ext}`],
              },
            },
          ],
        });
        const writable = await handle.createWritable();
        await writable.write(content);
        await writable.close();
        haptics.notification('success');
        showToast(isZh ? '文件保存成功' : 'File saved successfully');
        handleClose();
        return;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          // 用户在系统弹窗中主动取消保存
          return;
        }
        // 若不支持或调用异常，平滑降级到后续策略
      }
    }

    // 2. Web Share API（iOS Safari / Android 支持分享到系统「文件」应用任意目录）
    if (typeof navigator !== 'undefined' && navigator.share && navigator.canShare) {
      try {
        const file = new File([content], name, { type: mimeType });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: name,
          });
          haptics.notification('success');
          handleClose();
          return;
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
      }
    }

    // 3. 浏览器标准 Blob 下载回退
    try {
      const blob = new Blob([content], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      haptics.notification('success');
      showToast(isZh ? '已开始下载文件' : 'Download started');
      handleClose();
    } catch {
      showToast(t('failed'));
    }
  };

  // 保存到电脑主机指定目录
  const saveToHost = async (content: string, name: string): Promise<void> => {
    if (!hostDir.trim()) {
      showToast(t('exportSelectHostDir'));
      setFolderBrowserOpen(true);
      return;
    }
    setSaving(true);
    try {
      const res = await client.call<SessionExportToHostResult>('session.exportToHost', {
        sessionId,
        targetDir: hostDir,
        fileName: name,
        content,
      });
      if (res.ok) {
        haptics.notification('success');
        showToast(t('exportSavedToHost', { path: res.path ?? hostDir }));
        handleClose();
      } else {
        showToast(t('failed'));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(msg || t('failed'));
    } finally {
      setSaving(false);
    }
  };

  // 执行最终导出
  const handleExport = async (): Promise<void> => {
    if (!exportData?.content || saving) return;
    haptics.impact('medium');
    if (location === 'local') {
      await saveToLocal(exportData.content, fullFileName);
    } else {
      await saveToHost(exportData.content, fullFileName);
    }
  };

  const previewLines = useMemo(() => {
    if (!exportData?.content) return '';
    const lines = exportData.content.split('\n');
    return lines.slice(0, 30).join('\n') + (lines.length > 30 ? '\n…' : '');
  }, [exportData]);

  return (
    <>
      <Sheet
        open={open}
        onClose={handleClose}
        dock
        dismissable={false}
        cardClassName="max-h-[88vh] flex flex-col bg-bg border-t border-line/60 rounded-t-[28px] overflow-hidden"
      >
        {/* 顶部把手与标题 */}
        <div className="flex shrink-0 flex-col px-4 pb-2.5 pt-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="flex h-7 w-7 items-center justify-center rounded-xl bg-accent/15 text-accent">
                <FileDown size={16} />
              </div>
              <div>
                <h3 className="text-[14px] font-semibold text-ink">{t('exportChat')}</h3>
                {exportData ? (
                  <p className="text-[10.5px] text-ink-faint">
                    {t('exportStats', { turns: exportData.totalTurns, count: exportData.messageCount })}
                    <span className="mx-1.5 opacity-40">·</span>
                    <span className="font-mono tabular-nums">
                      {(exportData.size / 1024).toFixed(1)} KB
                    </span>
                  </p>
                ) : (
                  <p className="text-[10.5px] text-ink-faint">{t('exportLoading')}</p>
                )}
              </div>
            </div>
            <button
              onClick={handleClose}
              className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
              aria-label={t('close')}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* 主内容滚动区 */}
        <div className="flex-1 space-y-3.5 overflow-y-auto overscroll-contain px-4 py-3.5">
          {/* 1. 文件导出位置选择 */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between px-0.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
                {t('exportLocation')}
              </span>
            </div>
            {/* 分段 Tab 选择器 */}
            <div className="grid grid-cols-2 rounded-xl bg-bg-panel p-1">
              <button
                type="button"
                onClick={() => handleLocationChange('local')}
                className={`flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-[12px] font-medium transition ${
                  location === 'local'
                    ? 'bg-bg text-accent shadow-sm font-semibold'
                    : 'text-ink-soft active:bg-bg-hover'
                }`}
              >
                <Smartphone size={13} />
                <span>{t('exportToLocal')}</span>
              </button>
              <button
                type="button"
                onClick={() => handleLocationChange('host')}
                className={`flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-[12px] font-medium transition ${
                  location === 'host'
                    ? 'bg-bg text-accent shadow-sm font-semibold'
                    : 'text-ink-soft active:bg-bg-hover'
                }`}
              >
                <Monitor size={13} />
                <span>{t('exportToHost')}</span>
              </button>
            </div>

            {/* 位置详情提示/目录选择卡片 */}
            {location === 'local' ? (
              <div className="rounded-2xl bg-bg-panel px-3 py-2.5 text-[11.5px] leading-relaxed text-ink-soft">
                <span className="flex items-center gap-1.5 font-medium text-ink">
                  <Smartphone size={12} className="text-accent" />
                  {isZh ? '手机本地保存' : 'Save to phone storage'}
                </span>
                <p className="mt-0.5 text-[11px] text-ink-faint">{t('exportLocalHint')}</p>
              </div>
            ) : (
              <div className="flex flex-col gap-2 rounded-2xl bg-bg-panel p-3">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-ink-soft">{t('exportCurrentHostDir')}</span>
                  <button
                    type="button"
                    onClick={() => {
                      haptics.impact('light');
                      setFolderBrowserOpen(true);
                    }}
                    className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-accent transition active:scale-95 active:bg-bg-hover"
                  >
                    <Folder size={12} />
                    <span>{isZh ? '更改目录' : 'Change'}</span>
                  </button>
                </div>
                <div className="flex items-center gap-2 rounded-xl border border-line/50 bg-bg px-2.5 py-1.5 font-mono text-[11px] text-ink">
                  <Folder size={13} className="shrink-0 text-accent" />
                  <span className="min-w-0 flex-1 truncate" title={hostDir}>
                    {hostDir || (isZh ? '未指定目录（点击右侧选择）' : 'No folder selected')}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* 2. 文件名输入 */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between px-0.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
                {t('exportFileName')}
              </span>
            </div>
            <div className="flex items-center gap-2 rounded-2xl bg-bg-panel px-3 py-2">
              <span className="flex h-5 items-center justify-center rounded bg-accent/15 px-1.5 font-mono text-[10px] font-semibold uppercase text-accent">
                {FORMAT_EXTS[format]}
              </span>
              <input
                type="text"
                value={rawName}
                onChange={(e) => {
                  userEditedNameRef.current = true;
                  setRawName(e.target.value);
                }}
                placeholder={isZh ? '输入文件名' : 'File name'}
                maxLength={80}
                className="min-w-0 flex-1 bg-transparent text-[13px] font-medium text-ink outline-none placeholder:text-ink-faint"
              />
              {rawName && (
                <button
                  type="button"
                  onClick={() => {
                    userEditedNameRef.current = true;
                    setRawName('');
                  }}
                  className="flex h-5 w-5 items-center justify-center rounded-full text-ink-faint active:text-ink"
                  aria-label={t('cancel')}
                >
                  <X size={12} />
                </button>
              )}
              <span className="font-mono text-[11.5px] text-ink-faint">.{FORMAT_EXTS[format]}</span>
            </div>
          </div>

          {/* 3. 导出格式选择 */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between px-0.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
                {t('exportFormat')}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-2">
              {(['markdown', 'json', 'text'] as const).map((fmt) => {
                const selected = format === fmt;
                return (
                  <button
                    key={fmt}
                    type="button"
                    onClick={() => handleFormatChange(fmt)}
                    className={`flex flex-col items-center justify-center rounded-2xl border p-2.5 text-center transition active:scale-[0.98] ${
                      selected
                        ? 'border-accent/80 bg-accent/10 text-accent font-semibold'
                        : 'border-transparent bg-bg-panel text-ink-soft active:bg-bg-hover'
                    }`}
                  >
                    <span className="text-[12px] font-semibold">
                      {fmt === 'markdown' ? 'Markdown' : fmt === 'json' ? 'JSON' : isZh ? '纯文本' : 'Plain Text'}
                    </span>
                    <span className="font-mono text-[10px] text-ink-faint opacity-80">
                      .{FORMAT_EXTS[fmt]}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 4. 导出内容选项 */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between px-0.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-ink-faint">
                {t('exportOptions')}
              </span>
            </div>
            <div className="space-y-1.5 rounded-2xl bg-bg-panel p-2.5">
              <label className="flex cursor-pointer items-center justify-between rounded-xl px-1.5 py-1 text-[12.5px] text-ink transition active:opacity-75">
                <span>{t('exportIncludeThinking')}</span>
                <input
                  type="checkbox"
                  checked={includeThinking}
                  onChange={(e) => setIncludeThinking(e.target.checked)}
                  className="h-4 w-4 rounded accent-accent"
                />
              </label>
              <label className="flex cursor-pointer items-center justify-between rounded-xl px-1.5 py-1 text-[12.5px] text-ink transition active:opacity-75">
                <span>{t('exportIncludeTools')}</span>
                <input
                  type="checkbox"
                  checked={includeTools}
                  onChange={(e) => setIncludeTools(e.target.checked)}
                  className="h-4 w-4 rounded accent-accent"
                />
              </label>
            </div>
          </div>

          {/* 5. 可折叠内容预览 */}
          <div className="space-y-1.5">
            <button
              type="button"
              onClick={() => {
                haptics.selection();
                setPreviewOpen(!previewOpen);
              }}
              className="flex w-full items-center justify-between rounded-xl bg-bg-panel px-3 py-2 text-[12px] font-medium text-ink transition active:bg-bg-hover"
            >
              <span className="flex items-center gap-1.5">
                <span>{t('exportPreview')}</span>
                {exportData && (
                  <span className="text-[10.5px] text-ink-faint">
                    ({exportData.content.length} {isZh ? '字' : 'chars'})
                  </span>
                )}
              </span>
              {previewOpen ? <ChevronDown size={14} className="text-ink-faint" /> : <ChevronRight size={14} className="text-ink-faint" />}
            </button>
            {previewOpen && (
              <div className="relative rounded-2xl bg-bg-panel p-3">
                <button
                  type="button"
                  onClick={handleCopy}
                  className="absolute right-2.5 top-2.5 flex items-center gap-1 rounded-lg bg-bg px-2 py-1 text-[10.5px] font-medium text-ink-soft shadow-sm transition active:scale-95 active:text-accent"
                >
                  {copied ? <Check size={11} className="text-accent" /> : <Copy size={11} />}
                  <span>{copied ? t('copiedShort') : t('exportCopy')}</span>
                </button>
                <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-all font-mono text-[10.5px] leading-relaxed text-ink-soft scroll-quiet">
                  {loading ? (
                    <div className="flex items-center gap-2 py-4 text-ink-faint">
                      <BrandSpinner size={12} color="var(--accent)" />
                      <span>{t('exportLoading')}</span>
                    </div>
                  ) : (
                    previewLines || (isZh ? '（暂无内容）' : '(No content)')
                  )}
                </pre>
              </div>
            )}
          </div>
        </div>

        {/* 底部固定操作栏 */}
        <div className="flex shrink-0 items-center gap-2.5 border-t border-line/40 bg-bg px-4 py-3">
          <button
            type="button"
            onClick={handleCopy}
            disabled={loading || !exportData?.content}
            className="flex h-11 items-center justify-center gap-1.5 rounded-2xl bg-bg-panel px-3.5 text-[12.5px] font-medium text-ink transition active:scale-[0.98] disabled:opacity-40"
          >
            {copied ? <Check size={14} className="text-accent" /> : <Copy size={14} />}
            <span>{t('exportCopy')}</span>
          </button>
          <button
            type="button"
            onClick={handleExport}
            disabled={loading || saving || !exportData?.content}
            className="flex h-11 flex-1 items-center justify-center gap-2 rounded-2xl text-[13px] font-medium text-white shadow-lg transition active:scale-[0.98] disabled:opacity-50"
            style={{
              background: 'linear-gradient(135deg, var(--brand-hi, #d4a340), var(--brand-mid, #b48324))',
            }}
          >
            {saving ? (
              <>
                <BrandSpinner size={14} color="#fff" />
                <span>{isZh ? '正在导出…' : 'Exporting…'}</span>
              </>
            ) : (
              <>
                <FileDown size={15} />
                <span>{location === 'local' ? t('exportSaveLocal') : t('exportSaveHost')}</span>
              </>
            )}
          </button>
        </div>
      </Sheet>

      {/* 电脑端目标目录选择器 */}
      {folderBrowserOpen && (
        <FolderBrowser
          open={folderBrowserOpen}
          multi={false}
          onClose={() => setFolderBrowserOpen(false)}
          onPick={(dir) => {
            setHostDir(dir);
            setFolderBrowserOpen(false);
          }}
        />
      )}
    </>
  );
}

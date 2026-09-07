/**
 * MdMermaid — language-mermaid 围栏代码块的图表渲染。
 * 动态 import mermaid（独立 chunk，不占首屏体积）；主题跟随 <html data-mode>
 * （light→default / white→neutral / dark→dark），MutationObserver 热切重绘。
 * 解析失败（含流式期间未闭合围栏的半截语法）回退为普通代码块展示源码。
 * 图表就绪后可导出 PNG（2x 光栅化）与 SVG 矢量文件。
 */

import { useEffect, useMemo, useState } from 'react';
import { Check, Copy, FileCode2, ImageDown } from 'lucide-react';
import { BrandSpinner } from './brand';
import { Tip } from './Tip';
import { useT } from '../i18n';
import { rlog } from '../log/logger';

type MermaidApi = (typeof import('mermaid'))['default'];
type MermaidTheme = 'default' | 'neutral' | 'dark';

let mermaidPromise: Promise<MermaidApi> | null = null;

/** htmlLabels 关闭：标签走纯 SVG text —— foreignObject 无法经 <img> 光栅化，
 *  开着会导致 PNG 导出丢文字；SVG 文本导出后在其他工具里也更通用。 */
const MERMAID_BASE_CONFIG = {
  startOnLoad: false,
  securityLevel: 'strict',
  htmlLabels: false,
  flowchart: { htmlLabels: false },
  class: { htmlLabels: false },
} as const;

function loadMermaid(): Promise<MermaidApi> {
  mermaidPromise ??= import('mermaid').then((m) => {
    m.default.initialize({ ...MERMAID_BASE_CONFIG });
    return m.default;
  });
  return mermaidPromise;
}

function themeForMode(mode: string): MermaidTheme {
  if (mode === 'dark') return 'dark';
  if (mode === 'white') return 'neutral';
  return 'default';
}

/** 模型生成的 mermaid 常见把英文括号直接写进未加引号的方括号节点文本
 *  （如 A[主目录文件变动 (Working Copy)]），mermaid v11 会把 "(" 当作
 *  形状语法导致解析失败；未加引号的 subgraph 标题里若带冒号/括号也会失败。
 *  这里在原始语法解析失败后做保守补引号，再重试一次。 */
function normalizeMermaidSource(code: string): string {
  const squareLabelsQuoted = code.replace(/\b([A-Za-z_][\w-]*)\[([^\]\n"]*[()][^\]\n]*)\]/g, (_m, id, label) => {
    const escaped = label.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `${id}["${escaped}"]`;
  });
  return squareLabelsQuoted.replace(/^([ \t]*)subgraph[ \t]+([^\n\[]+?)[ \t]*$/gm, (line, indent, title) => {
    const text = title.trim();
    if (/^".*"$/.test(text) || !/[:()]/.test(text)) return line;
    return `${indent}subgraph "${text}"`;
  });
}

/** 失败渲染可能在 body 残留临时节点（id 与 d 前缀错误容器），兜底清扫。 */
function sweepTempNodes(id: string): void {
  document.getElementById(id)?.remove();
  document.getElementById(`d${id}`)?.remove();
}

/** 从源码首 token 推导导出文件名：flowchart → mermaid-flowchart.png */
function deriveExportName(code: string): string {
  const kind = /^\s*([A-Za-z][\w-]*)/.exec(code)?.[1]?.toLowerCase() ?? 'diagram';
  return `mermaid-${kind}`;
}

/** 归一化根 svg 为独立尺寸（去响应式 width/style，按 viewBox 显式定尺寸），
 *  否则 <img> 按 width=100%/max-width 解析，光栅化尺寸不可控。 */
function standaloneSvg(svg: string): { text: string; width: number; height: number } {
  const vb = /viewBox="\S+\s+\S+\s+(\S+)\s+(\S+)"/.exec(svg);
  const width = Math.ceil(parseFloat(vb?.[1] ?? '800'));
  const height = Math.ceil(vb ? parseFloat(vb[2] ?? '600') : 600);
  const text = svg.replace(/<svg([^>]*)>/, (_m, attrs: string) => {
    const cleaned = attrs.replace(/\s(width|height)="[^"]*"/g, '').replace(/\sstyle="[^"]*"/g, '');
    return `<svg${cleaned} width="${width}" height="${height}">`;
  });
  return { text, width, height };
}

function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export default function MdMermaid({ code }: { code: string }): JSX.Element {
  const t = useT();
  const [mode, setMode] = useState(() => document.documentElement.dataset.mode ?? 'light');
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const observer = new MutationObserver(() => {
      setMode(document.documentElement.dataset.mode ?? 'light');
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setSvg(null);
    setFailed(false);
    void (async () => {
      const id = `mmd-${Math.random().toString(36).slice(2, 10)}`;
      try {
        const mermaid = await loadMermaid();
        // initialize 可重复调用：换肤时以新主题重初始化，render 按当前配置出图
        mermaid.initialize({ ...MERMAID_BASE_CONFIG, theme: themeForMode(mode) });
        let source = code;
        try {
          await mermaid.parse(source);
        } catch {
          // 原图解析失败时，先尝试修复模型常见的「未引号括号节点 / subgraph 标题」写法
          source = normalizeMermaidSource(code);
          await mermaid.parse(source);
        }
        const { svg: out } = await mermaid.render(id, source);
        if (!cancelled) setSvg(out);
      } catch {
        if (!cancelled) setFailed(true);
      } finally {
        sweepTempNodes(id);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [code, mode]);

  const exportName = useMemo(() => deriveExportName(code), [code]);

  const copy = (): void => {
    void navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const exportSvgFile = (): void => {
    if (!svg) return;
    download(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), `${exportName}.svg`);
  };

  const exportPngFile = (): void => {
    if (!svg) return;
    void (async () => {
      try {
        const { text, width, height } = standaloneSvg(svg);
        // data URL 不污染 canvas，可安全 toBlob
        const img = new Image();
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error('svg image decode failed'));
          img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;
        });
        const scale = 2; // 2x 光栅化，高 DPI 下清晰
        const canvas = document.createElement('canvas');
        canvas.width = width * scale;
        canvas.height = height * scale;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('canvas 2d context unavailable');
        // 铺当前主题面板底色：暗肤下透明底导出的浅色字在白底查看器里不可读
        const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg-panel').trim() || '#ffffff';
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
        if (!blob) throw new Error('canvas toBlob returned null');
        download(blob, `${exportName}.png`);
      } catch (err) {
        rlog.error('ui.error', 'mermaid png export failed', { name: exportName }, err);
      }
    })();
  };

  const iconBtn =
    'flex shrink-0 items-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink';

  return (
    <div className="md-code-block">
      <div className="flex items-center gap-2 rounded-t-lg border border-b-0 border-line bg-bg-panel px-3 py-1">
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-4 text-ink-faint">mermaid</span>
        {svg && (
          <>
            <Tip content={t('mermaidExportPng')}>
              <button type="button" onClick={exportPngFile} className={iconBtn}>
                <ImageDown size={12} />
              </button>
            </Tip>
            <Tip content={t('mermaidExportSvg')}>
              <button type="button" onClick={exportSvgFile} className={iconBtn}>
                <FileCode2 size={12} />
              </button>
            </Tip>
          </>
        )}
        <Tip content={copied ? t('copied') : t('copyCode')}>
          <button type="button" onClick={copy} className={iconBtn}>
            {copied ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
          </button>
        </Tip>
      </div>
      {failed ? (
        <div className="md-mermaid-status md-mermaid-failed">
          <span>{t('mermaidInvalid')}</span>
          <pre>{code}</pre>
        </div>
      ) : svg ? (
        // securityLevel: 'strict' 已对 mermaid 输出做净化
        <div className="md-mermaid" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : (
        <div className="md-mermaid-status">
          <BrandSpinner size={14} />
          <span>{t('mermaidRendering')}</span>
        </div>
      )}
    </div>
  );
}

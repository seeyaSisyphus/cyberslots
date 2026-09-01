/**
 * FilePreviewView  手机端只读文件预览：
 *  - 白名单小图直接渲染；
 *  - Markdown 默认渲染预览、可切源码；
 *  - 其他文本走 CodeViewer（语法高亮 + 行号 + git gutter）。
 * 只读：没有编辑态，因此不存在桌面端「截断文件保存丢后半段」的写路径。
 * 「添加到对话」：头部按钮引用整个文件（`name(path)` 标记）；源码视图选中
 * 一段文本后弹「添加到对话」气泡，引用选区快照（<selection> 块）—— 两种
 * 片段格式与桌面 ChipInput/serializeSelections 同构，经 onAddToDraft 交
 * 上层追加进输入框草稿。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MessageSquarePlus } from 'lucide-react';

import type { RemoteFileContent, RemoteGitBaseContent } from '../../rpc/protocol';
import { client } from '../../store/remoteStore';
import { rpcErrorMessage } from '../../rpc/errors';
import FileIcon from './fileIcons';
import { BrandSpinner } from '../BrandSpinner';
import { CodeViewer } from './CodeViewer';
import type { CodeViewerSelection } from './CodeViewer';
import { fileRefSnippet, selectionSnippet } from './draftQuote';
import { EMPTY_LINE_DIFF } from './diffRows';
import { formatFileSize, previewLineDiff } from './sourcePreview';

const GIT_COLORS: Record<string, string> = {
  M: 'var(--warn)',
  A: 'var(--ok)',
  U: 'var(--ok)',
  D: 'var(--err)',
  R: 'var(--info)',
};

const MD_EXTS = new Set(['md', 'markdown', 'mdx']);

export function FilePreviewView({
  sessionId,
  path,
  refreshKey,
  onAddToDraft,
}: {
  sessionId: string;
  path: string;
  refreshKey: number | string;
  /** 片段引用出口（文件引用 / 选区引用），未传则两条链路都关闭。 */
  onAddToDraft?: (snippet: string) => void;
}): JSX.Element {
  const [data, setData] = useState<RemoteFileContent | null>(null);
  const [gitBase, setGitBase] = useState<RemoteGitBaseContent | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [mode, setMode] = useState<'preview' | 'source'>('preview');
  const pathRef = useRef(path);
  const lastLoadedPathRef = useRef('');

  // 切文件才复位模式；refreshKey 触发的是同一文件重读，保留用户当前预览/源码选择。
  useEffect(() => {
    if (pathRef.current === path) return;
    pathRef.current = path;
    const ext = path.split('.').pop()?.toLowerCase() ?? '';
    setMode(MD_EXTS.has(ext) ? 'preview' : 'source');
  }, [path]);

  useEffect(() => {
    let alive = true;
    const firstLoad = lastLoadedPathRef.current !== path;
    lastLoadedPathRef.current = path;
    if (firstLoad) setLoading(true);
    setError('');
    void Promise.all([
      client.call<RemoteFileContent>('fs.read', { sessionId, path }, 30_000),
      client.call<RemoteGitBaseContent>('fs.gitBase', { sessionId, path }, 30_000).catch(() => ({ base: null, status: '' })),
    ])
      .then(([content, base]) => {
        if (!alive) return;
        setData(content);
        setGitBase(base);
      })
      .catch((err) => {
        if (!alive) return;
        setError(rpcErrorMessage(err, '读取文件失败'));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [sessionId, path, refreshKey]);

  const lineDiff = useMemo(() => previewLineDiff(gitBase, data?.text ?? ''), [gitBase, data?.text]);
  const fileName = path.split(/[\\/]/).pop() ?? path;

  const addFileRef = (): void => {
    onAddToDraft?.(fileRefSnippet(path));
  };
  const addSelection = (sel: CodeViewerSelection): void => {
    // CodeViewer 的行号是 number | null（行号识别失败的兜底），这里收窄成可选。
    onAddToDraft?.(
      selectionSnippet({
        path,
        ext: data?.ext,
        text: sel.text,
        startLine: sel.startLine ?? undefined,
        endLine: sel.endLine ?? undefined,
      }),
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 文件信息栏（无生硬底线，纯净排版） */}
      <div className="flex shrink-0 items-center gap-2 px-4 py-2.5">
        <FileIcon name={fileName} size={14} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] font-medium text-ink">{fileName}</span>
        {gitBase?.status ? (
          <span
            className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-bold"
            style={{ color: GIT_COLORS[gitBase.status] ?? 'var(--ink-faint)', background: 'var(--bg-active)' }}
          >
            {gitBase.status}
          </span>
        ) : null}
        {data?.size !== undefined && (
          <span className="shrink-0 font-mono text-[11px] text-ink-faint">
            {formatFileSize(data.size)}
          </span>
        )}
        {MD_EXTS.has(data?.ext ?? '') && (
          <button
            onClick={() => setMode((m) => (m === 'preview' ? 'source' : 'preview'))}
            className="shrink-0 rounded-lg bg-bg-panel px-2.5 py-1 text-[11px] font-medium text-ink transition active:scale-95 active:bg-bg-hover"
          >
            {mode === 'preview' ? '源码' : '预览'}
          </button>
        )}
        {data && onAddToDraft && (
          <button
            onClick={addFileRef}
            className="flex shrink-0 items-center gap-1 rounded-lg bg-bg-panel px-2.5 py-1 text-[11px] font-medium text-ink transition active:scale-95 active:bg-bg-hover"
          >
            <MessageSquarePlus size={13} className="shrink-0" />
            添加到对话
          </button>
        )}
      </div>

      {data?.truncated && (
        <div className="shrink-0 bg-warn/10 px-4 py-1.5 text-[11px] text-warn">
          文件超过 512KB，仅预览前 512KB（只读视图不会截断保存）。
        </div>
      )}

      <div className="min-h-0 flex-1">
        {loading ? (
          <div className="flex h-full items-center justify-center gap-2 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <BrandSpinner size={14} /> 正在读取
          </div>
        ) : error ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <span>{error}</span>
          </div>
        ) : data?.imageUrl ? (
          <div className="h-full overflow-auto p-3" style={{ background: 'var(--bg-panel)' }}>
            <img src={data.imageUrl} alt={fileName} className="mx-auto max-h-full max-w-full rounded-lg object-contain" />
          </div>
        ) : data?.binary ? (
          <div className="flex h-full items-center justify-center px-6 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            二进制文件，暂不支持手机预览
          </div>
        ) : data ? (
          MD_EXTS.has(data.ext) && mode === 'preview' ? (
            <div className="h-full overflow-auto px-4 py-3">
              <div className="md-body">
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  components={{
                    a: (props) => <a {...props} target="_blank" rel="noopener noreferrer" />,
                  }}
                >
                  {data.text}
                </ReactMarkdown>
              </div>
            </div>
          ) : (
            <CodeViewer text={data.text} ext={data.ext} lineDiff={lineDiff} onAddSelection={onAddToDraft ? addSelection : undefined} />
          )
        ) : null}
      </div>
    </div>
  );
}

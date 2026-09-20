/**
 * FilePreviewView  手机端文件预览 + 编辑：
 *  - 白名单小图直接渲染；
 *  - Markdown 与 HTML（html/htm）默认渲染预览、可切源码（HTML 预览由
 *    HtmlFilePreview 承担：与 MdHtmlPreview 同管道、同安全边界，仅壳形态不同）；
 *  - 其他文本走 CodeViewer（语法高亮 + 行号 + git gutter）。
 *
 * 编辑态（与桌面 FilePreview 同口径，继承其踩坑收口）：
 *  - 预览/编辑分离：显式「编辑」按钮进入，绝不直接可编辑（只读视图才能保住
 *    语法高亮/虚拟化/划选「添加到对话」，也避免触控误改）；
 *  - 预览读盘统一由主进程 readFilePreview 定口径：≤2MB 整篇读、>2MB 只回前
 *    2MB 并置 truncated（提示条展示）；本文件不按扩展名自行决定读全文；
 *  - 截断文件（>2MB）进入编辑前经 fs.read full 全量读，超 2MB 主进程拒绝
 *    （file_too_large）提示回电脑端编辑——绝不拿截断文本当草稿，防保存时把文件
 *    后半段静默删掉；
 *  - 编辑中 refreshKey 触发的重读盘只做冲突检测（磁盘 ≠ 基线 → 冲突条，用户
 *    选保留/放弃），绝不覆盖未保存草稿；干净编辑中（无输入可丢）跟随磁盘；
 *  - 未保存草稿离开（返回/系统返回/关闭/退出编辑）弹三选确认（保存并退出/
 *    放弃/取消）；保存失败关确认框露出错误条，草稿保留；
 *  - 未保存草稿快照存模块级 Map（sessionId+path 键），切文件/弹层关闭重开后
 *    原位恢复编辑态（桌面 chatStore setFilePreviewView 同款语义）；恢复后读盘
 *    发现磁盘已变走同一条冲突条；
 *  - 编辑器 = CodeEditor（透明 textarea 叠行号 + git gutter + 语法高亮底层，手机端不引
 *    CodeMirror），原文进原文出、不动行尾；超 60KB/3000 行退化纯文本高亮
 *    （防逐键整块 hljs 卡输入）；gutter 随未保存草稿实时重算（同桌面口径）；
 *
 * 「添加到对话」：头部按钮引用整个文件 —— 优先经 onAddFileRef 落成输入框
 * 魔法贴胶囊（发送时正文拼装 `name(path)` 标记 + fileAttachments 附件通道）；
 * 未提供时回退 onAddToDraft 文本标记。源码视图选中一段文本后弹「添加到对话」
 * 气泡，引用选区快照（<selection> 块，维持文本形态）—— 与桌面
 * ChipInput/serializeSelections 同构。编辑态下两个入口都关闭（草稿与磁盘可能不一致）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import { defaultRemarkPlugins, defaultRehypePlugins, markdownUrlTransform } from '../mdPlugins';
import { MessageSquarePlus, Pencil, Save } from 'lucide-react';

import type { RemoteFileContent, RemoteGitBaseContent } from '../../rpc/protocol';
import { client, useRemoteStore } from '../../store/remoteStore';
import { rpcErrorMessage } from '../../rpc/errors';
import FileIcon from './fileIcons';
import HtmlFilePreview from './HtmlFilePreview';
import { BrandSpinner } from '../BrandSpinner';
import { MobileMdLink, type OpenLocalFile } from '../MobileMdLink';
import { CodeViewer } from './CodeViewer';
import type { CodeViewerSelection } from './CodeViewer';
import { CodeEditor } from './CodeEditor';
import { useEnterLeave } from '../../hooks/useEnterLeave';
import { useBackIntercept } from '../../hooks/useBackIntercept';
import { fileRefSnippet, selectionSnippet } from './draftQuote';
import { previewLineDiff } from './sourcePreview';
import { fmtBytes } from '@shared/format';

const GIT_COLORS: Record<string, string> = {
  M: 'var(--warn)',
  A: 'var(--ok)',
  U: 'var(--ok)',
  D: 'var(--err)',
  R: 'var(--info)',
};

const MD_EXTS = new Set(['md', 'markdown', 'mdx']);
/** HTML 预览口径与桌面端 isHtml 一致：只认 html / htm。 */
const HTML_EXTS = new Set(['html', 'htm']);


/** 未保存草稿快照（模块级）：弹层关闭/系统返回卸载组件后，重开同一文件原位恢复。
 *  只存脏草稿（draft ≠ baseline）；干净态、保存成功、放弃修改都不留痕。 */
interface DraftSnapshot {
  draft: string;
  baseline: string;
}
const draftSnapshots = new Map<string, DraftSnapshot>();

export function FilePreviewView({
  sessionId,
  path,
  refreshKey,
  onAddToDraft,
  onAddFileRef,
  registerLeaveGuard,
  onOpenFile,
}: {
  sessionId: string;
  path: string;
  refreshKey: number | string;
  /** 片段引用出口（选区引用 / 文件引用缺省回退），未传则引用按钮与选区气泡关闭。 */
  onAddToDraft?: (snippet: string) => void;
  /** 文件引用魔法贴出口（输入框胶囊行）；提供后「添加到对话」优先走胶囊通道。 */
  onAddFileRef?: (ref: { name: string; path: string }) => void;
  /** 父层（返回/关闭/系统返回）注册的离开拦截：有未保存草稿时先弹确认再走 proceed。 */
  registerLeaveGuard?: (guard: ((proceed: () => void) => void) | null) => void;
  /** Markdown 正文里的本地文件链接出口（同抽屉内切换预览文件）；未传则链接不外跳、不动作。 */
  onOpenFile?: OpenLocalFile;
}): JSX.Element {
  const showToast = useRemoteStore((s) => s.showToast);
  const [data, setData] = useState<RemoteFileContent | null>(null);
  const [gitBase, setGitBase] = useState<RemoteGitBaseContent | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [mode, setMode] = useState<'preview' | 'source'>('preview');

  // -------------------------------------------------------------- 编辑态
  const fileKey0 = `${sessionId}|${path}`;
  // 挂载时若该文件留有未保存快照，直接恢复编辑态（桌面 restoreDirty 同款语义）。
  const [editing, setEditing] = useState<boolean>(() => draftSnapshots.has(fileKey0));
  const [draft, setDraft] = useState<string | null>(() => draftSnapshots.get(fileKey0)?.draft ?? null);
  const [baseline, setBaseline] = useState<string>(() => draftSnapshots.get(fileKey0)?.baseline ?? '');
  const [enteringEdit, setEnteringEdit] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  /** 编辑期间磁盘被外部改动时的磁盘文本（冲突条；null = 无冲突）。 */
  const [conflictText, setConflictText] = useState<string | null>(null);
  const [unsavedAsk, setUnsavedAsk] = useState(false);
  const pendingProceedRef = useRef<(() => void) | null>(null);

  const fileKeyRef = useRef(fileKey0);
  const lastLoadedKeyRef = useRef('');
  // 保存成功后 bump 触发一次重读：快照恢复场景 data 可能为 null，
  // 且 git 状态/文件大小保存后也需要刷新。
  const [reloadTick, setReloadTick] = useState(0);
  // 供异步回调读最新值（渲染期同步赋值，与 CodeViewer onAddSelectionRef 同手法）。
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const baselineRef = useRef(baseline);
  baselineRef.current = baseline;

  const dirty = editing && draft !== null && draft !== baseline;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  /** 当前 key 有脏草稿则入快照，否则清除（保存成功/放弃/干净退出不留痕）。 */
  const persistSnapshot = useCallback((): void => {
    const key = fileKeyRef.current;
    if (editingRef.current && draftRef.current !== null && draftRef.current !== baselineRef.current) {
      draftSnapshots.set(key, { draft: draftRef.current, baseline: baselineRef.current });
    } else {
      draftSnapshots.delete(key);
    }
  }, []);

  // 组件卸载（弹层关闭/切页面）时落快照，重开恢复。
  useEffect(() => persistSnapshot, [persistSnapshot]);

  // 切文件/切会话才复位模式与编辑态；refreshKey 触发的是同一文件重读，保留当前选择。
  useEffect(() => {
    const key = `${sessionId}|${path}`;
    if (fileKeyRef.current === key) return;
    persistSnapshot(); // 旧文件的脏草稿先入快照（此刻 fileKeyRef 还是旧 key）
    fileKeyRef.current = key;
    setEditing(false);
    setDraft(null);
    setBaseline('');
    setConflictText(null);
    setSaveError('');
    setUnsavedAsk(false);
    const ext = path.split('.').pop()?.toLowerCase() ?? '';
    setMode(MD_EXTS.has(ext) || HTML_EXTS.has(ext) ? 'preview' : 'source');
  }, [sessionId, path, persistSnapshot]);

  useEffect(() => {
    let alive = true;
    const key = `${sessionId}|${path}`;
    const firstLoad = lastLoadedKeyRef.current !== key;
    lastLoadedKeyRef.current = key;
    if (firstLoad) setLoading(true);
    setError('');
    void Promise.all([
      client.call<RemoteFileContent>('fs.read', { sessionId, path }, 30_000),
      client.call<RemoteGitBaseContent>('fs.gitBase', { sessionId, path }, 30_000).catch(() => ({ base: null, status: '' })),
    ])
      .then(([content, base]) => {
        if (!alive) return;
        // 编辑中：磁盘内容绝不覆盖草稿——脏草稿只读盘做冲突检测；
        // 干净编辑中（无用户输入可丢）跟随磁盘并同步草稿。
        if (editingRef.current && draftRef.current !== null) {
          if (content.binary || content.imageUrl) return;
          // gitBase 无论干净/脏草稿都必须落地：恢复未保存快照进入编辑态时原先会
          // 跳过 setGitBase，导致行号 gutter 与头部 git 状态徽标一直缺失。
          setGitBase(base);
          if (draftRef.current !== baselineRef.current) {
            if (content.text !== baselineRef.current) setConflictText(content.text);
          } else {
            setData(content);
            setBaseline(content.text);
            setDraft(content.text);
          }
          return;
        }
        setData(content);
        setGitBase(base);
        if (!content.binary && !content.imageUrl) setBaseline(content.text);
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
  }, [sessionId, path, refreshKey, reloadTick]);

  // 预览态对已加载文本；编辑态对未保存草稿实时重算（桌面 FilePreview 同口径：
  // 改一行立刻看到 gutter 色条变化，不必等保存）。
  const lineDiff = useMemo(
    () => previewLineDiff(gitBase, editing && draft !== null ? draft : data?.text ?? ''),
    [gitBase, editing, draft, data?.text],
  );
  const fileName = path.split(/[\\/]/).pop() ?? path;

  const addFileRef = (): void => {
    // 魔法贴胶囊通道优先；未提供时回退纯文本标记（旧行为）。
    if (onAddFileRef) onAddFileRef({ name: fileName, path });
    else onAddToDraft?.(fileRefSnippet(path));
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

  /** 进入编辑：截断文件先全量读（防截断草稿覆盖全文件）；未截断直接用已加载文本。 */
  const enterEdit = async (): Promise<void> => {
    if (!data || enteringEdit) return;
    setSaveError('');
    setConflictText(null);
    if (data.truncated) {
      setEnteringEdit(true);
      try {
        const full = await client.call<RemoteFileContent>('fs.read', { sessionId, path, full: true }, 60_000);
        if (full.binary || full.imageUrl) return;
        setData(full);
        setBaseline(full.text);
        setDraft(full.text);
        setEditing(true);
      } catch (err) {
        showToast(
          err instanceof Error && err.message.includes('file_too_large')
            ? '文件超过 2MB，请在电脑端编辑'
            : rpcErrorMessage(err, '读取完整文件失败'),
        );
      } finally {
        setEnteringEdit(false);
      }
      return;
    }
    setDraft(data.text);
    setEditing(true);
  };

  /** 保存并退回预览；失败时关确认框、露出错误条，草稿保留。proceed = 「保存并退出」的后续动作。 */
  const doSave = async (proceed?: () => void): Promise<void> => {
    if (draft === null || saving) return;
    setSaving(true);
    setSaveError('');
    try {
      await client.call('fs.write', { sessionId, path, text: draft }, 60_000);
      const size = new TextEncoder().encode(draft).length;
      setData((d) => (d ? { ...d, text: draft, truncated: false, size } : d));
      setBaseline(draft);
      draftSnapshots.delete(fileKeyRef.current);
      // 先同步 ref 再走 proceed：proceed 可能同帧卸载本组件，卸载快照读的是 ref。
      editingRef.current = false;
      draftRef.current = null;
      baselineRef.current = draft;
      setEditing(false);
      setDraft(null);
      setConflictText(null);
      setUnsavedAsk(false);
      showToast('已保存');
      setReloadTick((n) => n + 1);
      proceed?.();
    } catch (err) {
      setUnsavedAsk(false);
      pendingProceedRef.current = null;
      setSaveError(rpcErrorMessage(err, '保存失败'));
    } finally {
      setSaving(false);
    }
  };

  /** 有未保存草稿时先弹三选确认，否则直接 proceed。 */
  const requestLeave = useCallback((proceed: () => void): void => {
    if (!dirtyRef.current) {
      proceed();
      return;
    }
    pendingProceedRef.current = proceed;
    setUnsavedAsk(true);
  }, []);

  // 父层返回/关闭/系统返回接入未保存拦截。
  useEffect(() => {
    registerLeaveGuard?.(requestLeave);
    return () => registerLeaveGuard?.(null);
  }, [registerLeaveGuard, requestLeave]);

  /** 头部「退出」按钮：无改动直接退出，有改动走三选确认。 */
  const exitEdit = (): void => {
    requestLeave(() => {
      draftSnapshots.delete(fileKeyRef.current);
      setEditing(false);
      setDraft(null);
      setConflictText(null);
      setSaveError('');
    });
  };

  const discardAndProceed = (): void => {
    draftSnapshots.delete(fileKeyRef.current);
    // 先同步 ref 再走 proceed：proceed 可能同帧卸载本组件，卸载快照读的是 ref。
    editingRef.current = false;
    draftRef.current = null;
    setUnsavedAsk(false);
    setEditing(false);
    setDraft(null);
    const proceed = pendingProceedRef.current;
    pendingProceedRef.current = null;
    proceed?.();
  };

  /** 冲突条「放弃我的修改并重载」：磁盘内容成为新基线与新草稿（留在编辑态）。 */
  const takeDiskVersion = (): void => {
    if (conflictText === null) return;
    setData((d) => (d ? { ...d, text: conflictText, truncated: false } : d));
    setBaseline(conflictText);
    setDraft(conflictText);
    setConflictText(null);
  };

  // 未保存确认弹层（编辑类：不接遮罩点击关闭；系统返回 = 取消，草稿保留）。
  const { mounted: askMounted, leaving: askLeaving } = useEnterLeave(unsavedAsk, 160);
  useBackIntercept(unsavedAsk, () => { if (!saving) setUnsavedAsk(false); }, { modal: 'file-unsaved' });

  const canEdit = !!data && !data.binary && !data.imageUrl;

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
            {fmtBytes(data.size)}
          </span>
        )}
        {editing ? (
          <>
            <button
              onClick={() => void doSave()}
              disabled={!dirty || saving}
              className="flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium text-white transition active:scale-95 disabled:opacity-40"
              style={{ background: 'var(--accent)' }}
            >
              {saving ? <BrandSpinner size={12} color="#fff" /> : <Save size={13} className="shrink-0" />}
              保存
            </button>
            <button
              onClick={exitEdit}
              disabled={saving}
              className="shrink-0 rounded-lg bg-bg-panel px-2.5 py-1 text-[11px] font-medium text-ink transition active:scale-95 active:bg-bg-hover disabled:opacity-40"
            >
              退出
            </button>
          </>
        ) : (
          <>
            {canEdit && (
              <button
                onClick={() => void enterEdit()}
                disabled={enteringEdit}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-bg-panel text-ink transition active:scale-90 active:bg-bg-hover disabled:opacity-40"
                aria-label="编辑"
              >
                {enteringEdit ? <BrandSpinner size={12} color="var(--accent)" /> : <Pencil size={13} />}
              </button>
            )}
            {(MD_EXTS.has(data?.ext ?? '') || HTML_EXTS.has(data?.ext ?? '')) && (
              <button
                onClick={() => setMode((m) => (m === 'preview' ? 'source' : 'preview'))}
                className="shrink-0 rounded-lg bg-bg-panel px-2.5 py-1 text-[11px] font-medium text-ink transition active:scale-95 active:bg-bg-hover"
              >
                {mode === 'preview' ? '源码' : '预览'}
              </button>
            )}
            {data && (onAddToDraft || onAddFileRef) && (
              <button
                onClick={addFileRef}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-bg-panel text-ink transition active:scale-90 active:bg-bg-hover"
                aria-label="添加到对话"
              >
                <MessageSquarePlus size={13} />
              </button>
            )}
          </>
        )}
      </div>

      {!editing && data?.truncated && (
        <div className="shrink-0 bg-warn/10 px-4 py-1.5 text-[11px] text-warn">
          文件超过 2MB，预览仅显示前 2MB。
        </div>
      )}
      {editing && conflictText !== null && (
        <div className="flex shrink-0 items-center gap-2 bg-warn/10 px-4 py-1.5">
          <span className="min-w-0 flex-1 text-[11px] text-warn">磁盘上的文件已被外部修改</span>
          <button
            onClick={takeDiskVersion}
            className="shrink-0 rounded-lg bg-bg-panel px-2 py-0.5 text-[11px] font-medium text-ink transition active:scale-95"
          >
            放弃我的修改并重载
          </button>
          <button
            onClick={() => setConflictText(null)}
            className="shrink-0 rounded-lg bg-bg-panel px-2 py-0.5 text-[11px] font-medium text-ink transition active:scale-95"
          >
            保留我的修改
          </button>
        </div>
      )}
      {editing && saveError && (
        <div className="shrink-0 bg-err/10 px-4 py-1.5 text-[11px] text-err">{saveError}</div>
      )}

      <div className="min-h-0 flex-1">
        {loading ? (
          <div className="flex h-full items-center justify-center gap-2 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <BrandSpinner size={14} color="var(--accent)" /> 正在读取
          </div>
        ) : error ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <span>{error}</span>
          </div>
        ) : editing && draft !== null ? (
          <CodeEditor draft={draft} ext={data?.ext ?? path.split('.').pop()?.toLowerCase() ?? ''} lineDiff={lineDiff} onChange={setDraft} />
        ) : data?.imageUrl ? (
          <div className="h-full overflow-auto p-3" style={{ background: 'var(--bg-panel)' }}>
            <img src={data.imageUrl} alt={fileName} className="mx-auto max-h-full max-w-full rounded-lg object-contain" />
          </div>
        ) : data?.binary ? (
          <div className="flex h-full items-center justify-center px-6 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            二进制文件，暂不支持手机预览
          </div>
        ) : data ? (
          HTML_EXTS.has(data.ext) && mode === 'preview' ? (
            <HtmlFilePreview text={data.text} path={path} />
          ) : MD_EXTS.has(data.ext) && mode === 'preview' ? (
            <div className="h-full overflow-auto px-4 py-3">
              <div className="md-body">
                <ReactMarkdown
                  remarkPlugins={defaultRemarkPlugins}
                  urlTransform={markdownUrlTransform}
                  rehypePlugins={defaultRehypePlugins}
                  components={{
                    a: (props) => <MobileMdLink {...props} onOpenFile={onOpenFile} />,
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

      {/* 未保存修改三选确认（保存并退出 / 放弃修改 / 取消） */}
      {askMounted && (
        <div
          className={`fixed inset-0 z-[60] flex items-center justify-center bg-black/45 px-8 backdrop-blur-sm ${
            askLeaving ? 'overlay-out' : 'overlay-in'
          }`}
          style={askLeaving ? { pointerEvents: 'none' } : undefined}
          role="dialog"
          aria-modal="true"
        >
          <div
            className={`w-full max-w-xs rounded-2xl p-5 shadow-2xl ${askLeaving ? 'pop-out' : 'pop-in'}`}
            style={{ background: 'var(--bg)', border: '1px solid var(--line)' }}
          >
            <div className="text-[15px] font-semibold leading-tight" style={{ color: 'var(--ink)' }}>
              有未保存的修改
            </div>
            <div className="mt-2 text-[13px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
              当前文件有尚未保存的编辑内容，离开前请选择处理方式。
            </div>
            <div className="mt-4 flex flex-col gap-2">
              <button
                type="button"
                onClick={() => void doSave(pendingProceedRef.current ?? undefined)}
                disabled={saving}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-[13px] font-medium text-white transition active:scale-[0.98] disabled:opacity-40"
                style={{ background: 'var(--accent)' }}
              >
                {saving && <BrandSpinner size={13} color="#fff" />}
                保存并退出
              </button>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setUnsavedAsk(false)}
                  disabled={saving}
                  className="rounded-xl px-4 py-2 text-[13px] font-medium transition active:scale-[0.98] disabled:opacity-40"
                  style={{ background: 'var(--bg-panel)', color: 'var(--ink)' }}
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={discardAndProceed}
                  disabled={saving}
                  className="rounded-xl px-4 py-2 text-[13px] font-medium transition active:scale-[0.98] disabled:opacity-40"
                  style={{ background: 'var(--bg-panel)', color: 'var(--err)' }}
                >
                  放弃修改
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

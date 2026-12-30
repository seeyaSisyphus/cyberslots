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
import { createPortal } from 'react-dom';
import type { Components } from 'react-markdown';
import { MdFileBody } from '../MdBody';
import { Lock, Maximize2, MessageSquarePlus, Pencil, Save } from 'lucide-react';

import type { RemoteFileContent, RemoteFsExistsResult, RemoteGitBaseContent } from '../../rpc/protocol';
import { client, useRemoteStore } from '../../store/remoteStore';
import { rpcErrorMessage } from '../../rpc/errors';
import FileIcon from './fileIcons';
import HtmlFilePreview from './HtmlFilePreview';
import { InlineImageZoom } from './InlineImageZoom';
import { MOBILE_IMAGE_PREVIEW_MAX_BYTES } from '../imageZoomMath';
import { BrandSpinner } from '../BrandSpinner';
import { Lightbox } from '../Lightbox';
import { MobileMdLink, type OpenLocalFile } from '../MobileMdLink';
import { MdPreviewImg } from './MdPreviewImg';
import { CodeViewer } from './CodeViewer';
import type { CodeViewerSelection } from './CodeViewer';
import { CodeEditor } from './CodeEditor';
import { useEnterLeave } from '../../hooks/useEnterLeave';
import { useForeground } from '../../hooks/useForeground';
import { useI18nStore, useT } from '../../i18n';
import { useBackIntercept } from '../../hooks/useBackIntercept';
import { MOBILE_Z_CLASS } from '../../layers/zIndex';
import { haptics } from '../../services/haptics';
import { fileRefSnippet, selectionSnippet } from './draftQuote';
import { previewLineDiff } from './sourcePreview';
import { FILE_CHIP_IMAGE_RE } from '@shared/fileChips';
import { fmtBytes } from '@shared/format';
import { resolveMdLinkHref } from '@shared/localLinks';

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
  root,
  refreshKey,
  readOnly = false,
  onAddToDraft,
  onAddFileRef,
  registerLeaveGuard,
  onLeaveAborted,
  onOpenFile,
  onRequestClose,
}: {
  sessionId: string;
  path: string;
  /** 文件归属的工作区根：《失效探针》用它区分「文件被删」与「整盘掉线」——
   *  root 也探不到即视为网络盘瞬断，保守不动（桌面 FilePreview 同源判据）。 */
  root: string;
  refreshKey: number | string;
  /** 工作区外只读文档（如引擎产物目录下的计划/报告）：隐藏编辑入口、禁写盘与 git 基准查询。 */
  readOnly?: boolean;
  /** 片段引用出口（选区引用 / 文件引用缺省回退），未传则引用按钮与选区气泡关闭。 */
  onAddToDraft?: (snippet: string) => void;
  /** 文件引用魔法贴出口（输入框胶囊行）；提供后「添加到对话」优先走胶囊通道。 */
  onAddFileRef?: (ref: { name: string; path: string }) => void;
  /** 父层（返回/关闭/系统返回）注册的离开拦截：有未保存草稿时先弹确认再走 proceed。 */
  registerLeaveGuard?: (guard: ((proceed: () => void) => void) | null) => void;
  /** 未保存确认框在取消/系统返回/保存失败后关闭且仍停留当前文件时回调（供父层重装返回栈帧）。 */
  onLeaveAborted?: () => void;
  /** Markdown 正文里的本地文件链接出口（同抽屉内切换预览文件）；未传则链接不外跳、不动作。 */
  onOpenFile?: OpenLocalFile;
  /** 磁盘文件已确认被删除且无未保存改动 → 请求父层关闭预览（桌面 onClose 同款）。 */
  onRequestClose?: () => void;
}): JSX.Element {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
  const fileKey0 = `${sessionId}|${path}`;
  const [data, setData] = useState<RemoteFileContent | null>(null);
  const [dataKey, setDataKey] = useState(fileKey0);
  const [gitBase, setGitBase] = useState<RemoteGitBaseContent | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{ key: string; msg: string } | null>(null);
  const [mode, setMode] = useState<'preview' | 'source'>('preview');

  // -------------------------------------------------------------- 编辑态
  // 挂载时若该文件留有未保存快照，直接恢复编辑态（桌面 restoreDirty 同款语义）。
  const [editing, setEditing] = useState<boolean>(() => !readOnly && draftSnapshots.has(fileKey0));
  const [draft, setDraft] = useState<string | null>(() => (readOnly ? null : draftSnapshots.get(fileKey0)?.draft ?? null));
  const [baseline, setBaseline] = useState<string>(() => (readOnly ? '' : draftSnapshots.get(fileKey0)?.baseline ?? ''));
  const [enteringEdit, setEnteringEdit] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  /** 编辑期间磁盘被外部改动时的磁盘文本（冲突条；null = 无冲突）。 */
  const [conflictText, setConflictText] = useState<string | null>(null);
  /** 磁盘上的文件已不存在（orphan 态）。与 dirty 正交（删除是外部事件而非本地
   *  编辑）；内容一律保留。桌面 FilePreview.deleted 同款语义。 */
  const [deleted, setDeleted] = useState(false);
  const [unsavedAsk, setUnsavedAsk] = useState(false);
  const [lightboxState, setLightboxState] = useState<{
    src: string;
    isFile: boolean;
    name: string;
    size?: number;
  } | null>(null);
  const lastLightboxHeaderRef = useRef<{ isFile: boolean; name: string; size?: number }>({ isFile: false, name: '' });
  if (lightboxState) {
    lastLightboxHeaderRef.current = {
      isFile: lightboxState.isFile,
      name: lightboxState.name,
      size: lightboxState.size,
    };
  }
  const pendingProceedRef = useRef<(() => void) | null>(null);

  const fileKeyRef = useRef(fileKey0);
  const enterEditSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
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

  /** 读盘失败后的失效判定：**只认「确定不存在」**，不匹配错误字符串（RPC 包装 +
   *  本地化后不可靠，且权限/网络抖动与真删除同形）。RPC 走网络，二次确认的间隔
   *  取 300ms 抵抖动（桌面 150ms 的本地 stat 口径不适用）。返回 true = 确认已删除。 */
  const confirmGone = useCallback(async (): Promise<boolean> => {
    const startKey = fileKeyRef.current;
    const probe = async (p: string): Promise<boolean | null> => {
      try {
        const r = await client.call<RemoteFsExistsResult>('fs.exists', { sessionId, path: p }, 15_000);
        return r.exists === false;
      } catch {
        return null; // 探测本身失败 → 无法确认，不当作已删除。
      }
    };
    if ((await probe(path)) !== true) return false;
    await new Promise((r) => setTimeout(r, 300));
    if ((await probe(path)) !== true) return false;
    // 在途期间用户可能已切到别的文件：本结果属于旧文件，绝不能作用到新文件上。
    if (fileKeyRef.current !== startKey) return false;
    // root 也探不到 → 大概率网络盘掉线而非单文件被删；保守起见不动（桌面同源判据）。
    return (await probe(root)) !== true;
  }, [sessionId, path, root]);

  /** onRequestClose / onLeaveAborted 的稳定引用：探针与确认框回调可能是异步的。 */
  const onRequestCloseRef = useRef(onRequestClose);
  onRequestCloseRef.current = onRequestClose;
  const onLeaveAbortedRef = useRef(onLeaveAborted);
  onLeaveAbortedRef.current = onLeaveAborted;

  /** 确认已删除后的统一收尾：有未保存改动 → 进 orphan 态保留内容；
   *  干净 → 清快照并请求父层关闭（桌面 handleConfirmedGone 同款）。 */
  const handleConfirmedGone = useCallback((): void => {
    if (editingRef.current && draftRef.current !== null && draftRef.current !== baselineRef.current) {
      setDeleted(true);
      setErrorState(null);
      return;
    }
    draftSnapshots.delete(fileKeyRef.current);
    onRequestCloseRef.current?.();
  }, []);

  // 外部删除感知：回前台时探针一次（复用仓内三通道 useForeground —— 手机端
  // 切后台再切回 / bfcache 还原 / 飞行模式恢复三条路径都覆盖）。refreshKey
  // 重读是另一路兜底，两者都只幂等地设置 deleted。
  useForeground(() => {
    void confirmGone().then((gone) => {
      if (gone) handleConfirmedGone();
      else if (deleted) {
        // 文件回来了（外部重建/撤销删除）→ 解除 orphan 并重读内容。
        setDeleted(false);
        setReloadTick((n) => n + 1);
      }
    });
  }, { enabled: !loading });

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
    setDeleted(false); // 切文件：orphan 态归属旧文件，随新文件读盘重新判定。
    setLightboxState(null);
    enterEditSeqRef.current += 1;
    setEnteringEdit(false);
    const ext = path.split('.').pop()?.toLowerCase() ?? '';
    setMode(MD_EXTS.has(ext) || HTML_EXTS.has(ext) ? 'preview' : 'source');
  }, [sessionId, path, persistSnapshot]);

  useEffect(() => {
    let alive = true;
    const key = `${sessionId}|${path}`;
    const firstLoad = lastLoadedKeyRef.current !== key;
    lastLoadedKeyRef.current = key;
    if (firstLoad) setLoading(true);
    setErrorState(null);
    void Promise.all([
      client.call<RemoteFileContent>('fs.read', { sessionId, path }, 30_000),
      readOnly
        ? Promise.resolve<RemoteGitBaseContent>({ base: null, status: '' })
        : client.call<RemoteGitBaseContent>('fs.gitBase', { sessionId, path }, 30_000).catch(() => ({ base: null, status: '' })),
    ])
      .then(([content, base]) => {
        if (!alive) return;
        // 读盘成功 = 文件确实还在 → 无条件解除 orphan（含下面提前 return 的脏编辑
        // 分支：否则 orphan 期间被外部重建时会留下「已删除」横幅 + 文件名划线）。
        setDeleted(false);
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
            setDataKey(key);
            setBaseline(content.text);
            setDraft(content.text);
          }
          return;
        }
        setData(content);
        setDataKey(key);
        setGitBase(base);
        if (!content.binary && !content.imageUrl) setBaseline(content.text);
      })
      .catch((err) => {
        if (!alive) return;
        // 读盘失败：先探针确认是否已被删除（干净 → 请求父层关闭；有未保存
        // 改动 → 进 orphan 态保留内容）；未确认（权限/网络抖动）→ 维持错误条。
        void confirmGone().then((gone) => {
          if (!alive) return;
          if (gone) handleConfirmedGone();
          else setErrorState({ key, msg: rpcErrorMessage(err, t('readFileFailed'), { path }) });
        });
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [sessionId, path, refreshKey, reloadTick, readOnly]);

  // 按当前 fileKey0 同步派生有效数据/错误/gitBase：切文件加载中与失败首帧绝不消费或泄漏上一文件状态
  const currentData = dataKey === fileKey0 ? data : null;
  const currentGitBase = dataKey === fileKey0 ? gitBase : null;
  const error = errorState && errorState.key === fileKey0 ? errorState.msg : '';

  // 预览态对已加载文本；编辑态对未保存草稿实时重算（桌面 FilePreview 同口径：
  // 改一行立刻看到 gutter 色条变化，不必等保存）。
  const lineDiff = useMemo(
    () => previewLineDiff(currentGitBase, editing && draft !== null ? draft : currentData?.text ?? ''),
    [currentGitBase, editing, draft, currentData?.text],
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
      selectionSnippet(
        {
          path,
          ext: currentData?.ext,
          text: sel.text,
          startLine: sel.startLine ?? undefined,
          endLine: sel.endLine ?? undefined,
        },
        useI18nStore.getState().locale,
      ),
    );
  };

  /** 进入编辑：截断文件先全量读（防截断草稿覆盖全文件）；未截断直接用已加载文本。 */
  const enterEdit = async (): Promise<void> => {
    if (readOnly || !currentData || enteringEdit) return;
    const startKey = fileKeyRef.current;
    setSaveError('');
    setConflictText(null);
    if (currentData.truncated) {
      const seq = ++enterEditSeqRef.current;
      setEnteringEdit(true);
      try {
        const full = await client.call<RemoteFileContent>('fs.read', { sessionId, path, full: true }, 60_000);
        if (!mountedRef.current || fileKeyRef.current !== startKey || enterEditSeqRef.current !== seq) return;
        if (full.binary || full.imageUrl) return;
        setData(full);
        setDataKey(startKey);
        setBaseline(full.text);
        setDraft(full.text);
        setEditing(true);
      } catch (err) {
        if (!mountedRef.current || fileKeyRef.current !== startKey || enterEditSeqRef.current !== seq) return;
        showToast(
          err instanceof Error && err.message.includes('file_too_large')
            ? t('fileTooLargeEdit')
            : rpcErrorMessage(err, t('readFullFileFailed')),
        );
      } finally {
        if (mountedRef.current && fileKeyRef.current === startKey && enterEditSeqRef.current === seq) {
          setEnteringEdit(false);
        }
      }
      return;
    }
    setDraft(currentData.text);
    setEditing(true);
  };

  /** 保存并退回预览；失败时关确认框、露出错误条，草稿保留。proceed = 「保存并退出」的后续动作。 */
  const doSave = async (proceed?: () => void): Promise<void> => {
    if (readOnly || draft === null || saving) return;
    setSaving(true);
    setSaveError('');
    try {
      await client.call('fs.write', { sessionId, path, text: draft }, 60_000);
      const size = new TextEncoder().encode(draft).length;
      setData((d) => (d ? { ...d, text: draft, truncated: false, size } : d));
      setDataKey(fileKeyRef.current);
      setBaseline(draft);
      // 保存到已删除路径 = 重新创建文件（主进程 writeFileChecked 无 ENOENT 分支，
      // 静默重建）→ 退出 orphan 态。桌面 doSave 同款。
      setDeleted(false);
      draftSnapshots.delete(fileKeyRef.current);
      // 先同步 ref 再走 proceed：proceed 可能同帧卸载本组件，卸载快照读的是 ref。
      editingRef.current = false;
      draftRef.current = null;
      baselineRef.current = draft;
      setEditing(false);
      setDraft(null);
      setConflictText(null);
      setUnsavedAsk(false);
      showToast(t('saved'));
      setReloadTick((n) => n + 1);
      proceed?.();
    } catch (err) {
      setUnsavedAsk(false);
      pendingProceedRef.current = null;
      setSaveError(rpcErrorMessage(err, t('saveFailed')));
      onLeaveAbortedRef.current?.();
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

  /** orphan 横幅的「放弃并关闭」：与 discardAndProceed 同款顺序 —— 必须先把
   *  editing/draft 的 ref 同步置空再关，否则父层同帧卸载时卸载 cleanup 跑
   *  persistSnapshot，会把刚丢弃的脏草稿**重新写回**快照（幽灵草稿复活）。 */
  const discardDeletedAndClose = (): void => {
    draftSnapshots.delete(fileKeyRef.current);
    editingRef.current = false;
    draftRef.current = null;
    setEditing(false);
    setDraft(null);
    onRequestCloseRef.current?.();
  };

  /** 冲突条「放弃我的修改并重载」：磁盘内容成为新基线与新草稿（留在编辑态）。 */
  const takeDiskVersion = (): void => {
    if (conflictText === null) return;
    setData((d) => (d ? { ...d, text: conflictText, truncated: false } : d));
    setDataKey(fileKeyRef.current);
    setBaseline(conflictText);
    setDraft(conflictText);
    setConflictText(null);
  };

  // 未保存确认弹层（编辑类：不接遮罩点击关闭；系统返回 = 取消，草稿保留）。
  const { mounted: askMounted, leaving: askLeaving } = useEnterLeave(unsavedAsk, 160);
  const cancelUnsaved = (): void => {
    if (saving) return;
    setUnsavedAsk(false);
    pendingProceedRef.current = null;
    onLeaveAbortedRef.current?.();
  };
  useBackIntercept(unsavedAsk, cancelUnsaved, { modal: 'file-unsaved' });

  const openStandaloneLightbox = useCallback((): void => {
    if (!currentData?.imageUrl) return;
    haptics.impact('light');
    setLightboxState({ src: currentData.imageUrl, isFile: true, name: fileName, size: currentData.size });
  }, [currentData?.imageUrl, currentData?.size, fileName]);

  const openMdLightbox = useCallback((src: string): void => {
    haptics.impact('light');
    setLightboxState({ src, isFile: false, name: '' });
  }, []);

  const canEdit = !readOnly && !!currentData && !currentData.binary && !currentData.imageUrl;
  const showReadOnlyHint =
    readOnly && !loading && !error && !!currentData && !currentData.binary && !currentData.imageUrl;
  const mdComponents = useMemo<Components>(
    () => ({
      a: (props) => (
        <MobileMdLink
          {...props}
          href={resolveMdLinkHref(path, props.href, readOnly)}
          onOpenFile={onOpenFile}
        />
      ),
      img: (props) => (
        <MdPreviewImg
          {...props}
          docPath={path}
          sessionId={sessionId}
          refreshKey={refreshKey}
          onImageClick={openMdLightbox}
        />
      ),
    }),
    [path, readOnly, onOpenFile, sessionId, refreshKey, openMdLightbox],
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 文件信息栏（无生硬底线，纯净排版） */}
      <div className="flex shrink-0 items-center gap-2 px-4 py-2.5">
        <FileIcon name={fileName} size={14} className="shrink-0" />
        {/* orphan（磁盘已删）→ 划线 + 降透明（桌面 FilePreview 同款语义）。 */}
        <span className={`min-w-0 flex-1 truncate font-mono text-[12.5px] font-medium text-ink${deleted ? ' line-through opacity-60' : ''}`}>{fileName}</span>
        {showReadOnlyHint && (
          <Lock
            size={12}
            data-readonly-badge="outside-workspace"
            aria-hidden="true"
            className="shrink-0 text-ink-faint"
          />
        )}
        {currentGitBase?.status ? (
          <span
            className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-bold"
            style={{ color: GIT_COLORS[currentGitBase.status] ?? 'var(--ink-faint)', background: 'var(--bg-active)' }}
          >
            {currentGitBase.status}
          </span>
        ) : null}
        {currentData?.size !== undefined && (
          <span className="shrink-0 font-mono text-[11px] text-ink-faint">
            {fmtBytes(currentData.size)}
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
              {t('save')}
            </button>
            <button
              onClick={exitEdit}
              disabled={saving}
              className="shrink-0 rounded-lg bg-bg-panel px-2.5 py-1 text-[11px] font-medium text-ink transition active:scale-95 active:bg-bg-hover disabled:opacity-40"
            >
              {t('exit')}
            </button>
          </>
        ) : (
          <>
            {canEdit && (
              <button
                onClick={() => void enterEdit()}
                disabled={enteringEdit}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-bg-panel text-ink transition active:scale-90 active:bg-bg-hover disabled:opacity-40"
                aria-label={t('goalEdit')}
              >
                {enteringEdit ? <BrandSpinner size={12} color="var(--accent)" /> : <Pencil size={13} />}
              </button>
            )}
            {(MD_EXTS.has(currentData?.ext ?? '') || HTML_EXTS.has(currentData?.ext ?? '')) && (
              <button
                onClick={() => setMode((m) => (m === 'preview' ? 'source' : 'preview'))}
                className="shrink-0 rounded-lg bg-bg-panel px-2.5 py-1 text-[11px] font-medium text-ink transition active:scale-95 active:bg-bg-hover"
              >
                {mode === 'preview' ? t('sourceCode') : t('preview')}
              </button>
            )}
            {currentData?.imageUrl && (
              <button
                type="button"
                onClick={openStandaloneLightbox}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-bg-panel text-ink transition active:scale-90 active:bg-bg-hover"
                aria-label={t('imageFullscreen')}
              >
                <Maximize2 size={13} />
              </button>
            )}
            {currentData && (onAddToDraft || onAddFileRef) && (
              <button
                onClick={addFileRef}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-bg-panel text-ink transition active:scale-90 active:bg-bg-hover"
                aria-label={t('addToChat')}
              >
                <MessageSquarePlus size={13} />
              </button>
            )}
          </>
        )}
      </div>

      {showReadOnlyHint && (
        <div
          data-readonly-banner="outside-workspace"
          className="flex shrink-0 items-center gap-1.5 bg-bg-panel/70 px-4 py-1.5 text-[11px] text-ink-soft"
        >
          <Lock size={11} aria-hidden="true" className="shrink-0 text-ink-faint" />
          <span className="min-w-0 flex-1">{t('fpReadOnlyOutsideBanner')}</span>
        </div>
      )}
      {!editing && currentData?.truncated && (
        <div className="shrink-0 bg-warn/10 px-4 py-1.5 text-[11px] text-warn">
          {t('fileTooLargePreview')}
        </div>
      )}
      {deleted && (
        <div className="flex shrink-0 items-center gap-2 bg-err/10 px-4 py-1.5">
          <span className="min-w-0 flex-1 text-[11px] text-err">{dirty ? t('fpDeletedDirty') : t('fpDeletedClean')}</span>
          {dirty ? (
            <>
              {/* 保存 = 重建文件（主进程 writeFileChecked 无 ENOENT 分支）。 */}
              <button
                onClick={() => void doSave()}
                disabled={saving}
                className="shrink-0 rounded-lg bg-bg-panel px-2 py-0.5 text-[11px] font-medium text-ink transition active:scale-95 disabled:opacity-40"
              >
                {t('fpDeletedSave')}
              </button>
              <button
                onClick={discardDeletedAndClose}
                className="shrink-0 rounded-lg bg-bg-panel px-2 py-0.5 text-[11px] font-medium text-ink transition active:scale-95"
              >
                {t('fpDeletedDiscard')}
              </button>
            </>
          ) : (
            <button
              onClick={discardDeletedAndClose}
              className="shrink-0 rounded-lg bg-bg-panel px-2 py-0.5 text-[11px] font-medium text-ink transition active:scale-95"
            >
              {t('close')}
            </button>
          )}
        </div>
      )}
      {editing && conflictText !== null && (
        <div className="flex shrink-0 items-center gap-2 bg-warn/10 px-4 py-1.5">
          <span className="min-w-0 flex-1 text-[11px] text-warn">{t('fileChangedOnDisk')}</span>
          <button
            onClick={takeDiskVersion}
            className="shrink-0 rounded-lg bg-bg-panel px-2 py-0.5 text-[11px] font-medium text-ink transition active:scale-95"
          >
            {t('discardAndReload')}
          </button>
          <button
            onClick={() => setConflictText(null)}
            className="shrink-0 rounded-lg bg-bg-panel px-2 py-0.5 text-[11px] font-medium text-ink transition active:scale-95"
          >
            {t('keepMyChanges')}
          </button>
        </div>
      )}
      {editing && saveError && (
        <div className="shrink-0 bg-err/10 px-4 py-1.5 text-[11px] text-err">{saveError}</div>
      )}

      <div className="min-h-0 flex-1">
        {loading || (!currentData && !error) ? (
          <div className="flex h-full items-center justify-center gap-2 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <BrandSpinner size={14} color="var(--accent)" /> {t('reading')}
          </div>
        ) : error ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <span>{error}</span>
          </div>
        ) : editing && draft !== null ? (
          <CodeEditor draft={draft} ext={currentData?.ext ?? path.split('.').pop()?.toLowerCase() ?? ''} lineDiff={lineDiff} onChange={setDraft} />
        ) : currentData?.imageUrl ? (
          <InlineImageZoom src={currentData.imageUrl} alt={fileName} onOpenFullscreen={openStandaloneLightbox} />
        ) : currentData?.binary ? (
          <div className="flex h-full items-center justify-center px-6 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            {FILE_CHIP_IMAGE_RE.test(fileName) && currentData.size > MOBILE_IMAGE_PREVIEW_MAX_BYTES
              ? t('imageTooLargePreview')
              : t('binaryNoPreview')}
          </div>
        ) : currentData ? (
          HTML_EXTS.has(currentData.ext) && mode === 'preview' ? (
            <HtmlFilePreview text={currentData.text} path={path} />
          ) : MD_EXTS.has(currentData.ext) && mode === 'preview' ? (
            <div className="h-full overflow-auto px-4 py-3">
              <MdFileBody
                text={currentData.text}
                docKey={fileKey0}
                a={mdComponents.a}
                img={mdComponents.img}
              />
            </div>
          ) : (
            <CodeViewer text={currentData.text} ext={currentData.ext} lineDiff={lineDiff} onAddSelection={onAddToDraft ? addSelection : undefined} />
          )
        ) : null}
      </div>

      <Lightbox
        srcs={lightboxState ? [lightboxState.src] : []}
        index={lightboxState ? 0 : null}
        onIndexChange={() => {}}
        onClose={() => setLightboxState(null)}
        headerLeft={
          lastLightboxHeaderRef.current.isFile ? (
            <div className="flex min-w-0 items-baseline gap-2">
              <span className="min-w-0 truncate font-mono text-[12.5px] font-medium text-white">
                {lastLightboxHeaderRef.current.name}
              </span>
              {lastLightboxHeaderRef.current.size !== undefined && (
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-white/65">
                  {fmtBytes(lastLightboxHeaderRef.current.size)}
                </span>
              )}
            </div>
          ) : undefined
        }
      />

      {/* 未保存修改三选确认（保存并退出 / 放弃修改 / 取消）：Portal 逃逸外层 Sheet z-40 层叠上下文，让 z-[60] 真正高于 Toast */}
      {askMounted &&
        createPortal(
          <div
            className={`fixed inset-0 ${MOBILE_Z_CLASS.confirm} flex items-center justify-center bg-black/45 px-8 backdrop-blur-sm ${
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
                {t('unsavedTitle')}
              </div>
              <div className="mt-2 text-[13px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
                {t('unsavedBody')}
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
                  {t('saveAndExit')}
                </button>
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={cancelUnsaved}
                    disabled={saving}
                    className="rounded-xl px-4 py-2 text-[13px] font-medium transition active:scale-[0.98] disabled:opacity-40"
                    style={{ background: 'var(--bg-panel)', color: 'var(--ink)' }}
                  >
                    {t('cancel')}
                  </button>
                  <button
                    type="button"
                    onClick={discardAndProceed}
                    disabled={saving}
                    className="rounded-xl px-4 py-2 text-[13px] font-medium transition active:scale-[0.98] disabled:opacity-40"
                    style={{ background: 'var(--bg-panel)', color: 'var(--err)' }}
                  >
                    {t('discardChanges')}
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

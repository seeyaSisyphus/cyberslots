/**
 * MdCode — markdown 行内代码 / 可点文件 chip 叶子（自 `MessageItem.tsx` 逐字搬出）。
 *
 * react-markdown v9 的 code 渲染分流：围栏块保持默认；行内代码若像文件路径 →
 * 可点击文件 chip（codex 同款）。`FileChip` 随行走：它只服务本件与用户气泡正文的
 * 行内 chip，故与 `MdCode` 同文件（`UserBubble` 叶子从这里取）。
 *
 * 抽出的目的：彻底破 `MessageItem ↔ SubagentTranscript` 的 ESM 环 —— 转录壳直接
 * import 本叶子，不再经 `MessageItem`（契约 202 单一实现；依赖方向由
 * `test/streamKernel.imports.test.ts` 的宿主叶子窄判据守门：叶子可依赖宿主，
 * 但禁止 import 壳模块）。
 */
import { useContext, type ReactNode } from 'react';

import { FileLinkTip } from '../../FileLinkTip';
import { FileTypeIcon } from '../../FileTypeIcon';
import { MdInPreContext } from '../../MdCodeBlock';
import { looksLikeFilePath, parseLocalFileHref } from '../../MdLink';
import { Tip } from '../../Tip';
import { activateLocalFileLink, requestFilePreviewWithFeedback } from '../../../linkActions';
import { useT } from '../../../i18n';
import { useStreamNavigateToSession } from '../StreamFoldContext';

/** react-markdown v9 的 code 渲染分流：围栏块保持默认；
 *  行内代码若像文件路径 → 可点击文件 chip（codex 同款）。
 *  v9 没有 inline 参数，className 也不可靠（裸 ``` 围栏没有 language-
 *  前缀，单看 className 会把块级误判成行内、把整块路径换成 chip 后又被
 *  MdPre 吞掉），块级判定改由 MdPre 下发的 MdInPreContext 权威提供。 */
export function MdCode({
  className,
  children,
  sessionId,
}: {
  className?: string;
  children?: ReactNode;
  sessionId: string;
}): JSX.Element {
  const inPre = useContext(MdInPreContext);
  const raw = typeof children === 'string' ? children : null;
  if (!inPre && raw && looksLikeFilePath(raw))
    return <FileChip path={raw.trim()} sessionId={sessionId} className={className} />;
  return <code className={className}>{children}</code>;
}

/** 最终回复里的可点击文件 chip：与 MdLink 共用 linkActions 的修饰键分流，
 *  普通点击预览 / Alt 内置浏览器 / Ctrl 系统浏览器，结果保持一致。 */
export function FileChip({
  path,
  sessionId,
  className,
}: {
  path: string;
  sessionId: string;
  className?: string;
}): JSX.Element {
  const t = useT();
  const navigateToSession = useStreamNavigateToSession();
  const base = path.split(/[\\/]/).pop() ?? path;
  const target = parseLocalFileHref(path);
  // 与聊天链接共用同一份三键说明（浏览器入口按类型裁剪，见 FileLinkTip）。
  const tip = target ? <FileLinkTip target={target} /> : `${path} — ${t('openFileInPanel')}`;
  return (
    <Tip content={tip}>
    <button
      type="button"
      onClick={(e) => {
        const onInternalOpen = navigateToSession ? (id: string): void => navigateToSession(id) : undefined;
        if (!target) {
          void requestFilePreviewWithFeedback(sessionId, path, undefined, onInternalOpen);
          return;
        }
        e.preventDefault();
        activateLocalFileLink(
          sessionId,
          target,
          {
            altKey: e.altKey,
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
            shiftKey: e.shiftKey,
          },
          onInternalOpen ? { onInternalOpen } : undefined,
        );
      }}
      className={
        'file-chip inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-bg-panel px-1.5 py-px align-baseline font-mono text-[0.9em] text-ink-soft transition hover:bg-bg-hover hover:text-ink ' +
        (className ?? '')
      }
    >
      {/* -translate-y-px 光学校正：items-center 几何居中后，mono 正文质量集中
          在 x 字高带（f/k/b/l 上升部拉高视心）、FileText 图标墨迹偏底部
          （三条横线+底边），实测观感下沉约 0.8px；上移 1px 后质量中心重合。 */}
      <span className="inline-flex shrink-0 -translate-y-px self-center">
        <FileTypeIcon name={base} size={12} />
      </span>
      {/* 文字不做纵向校正：align-baseline 下容器基线退化为图标（首 flex 项，
          无基线）的 border box 底边，15px/1.7 正文环境实测此锚定本身即居中
          （墨迹质心偏差 ≈+0.1px）；历史上加过 translate-y-px 下移 1px 是
          13px 测试页的失真结论，真实环境反而偏低 +1.1px——勿恢复。 */}
      <span className="truncate">{path}</span>
    </button>
    </Tip>
  );
}

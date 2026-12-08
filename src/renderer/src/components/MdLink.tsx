import type { MouseEvent, ReactNode } from 'react';

import { parseLocalFileHref, WEB_URL_RE, type LocalLinkTarget } from '@shared/localLinks';
import { FileLinkTip } from './FileLinkTip';
import { Tip } from './Tip';
import { useT } from '../i18n';
import { activateLocalFileLink, activateWebLink } from '../linkActions';
import { formatShortcutText } from '../shortcuts';
import { useStreamNavigateToSession } from './stream/StreamFoldContext';

export { looksLikeFilePath } from '@shared/fileChips';
export { markdownUrlTransform, parseLocalFileHref } from '@shared/localLinks';

type T = ReturnType<typeof useT>;

function WebLinkTip({ href, t }: { href: string; t: T }): JSX.Element {
  return (
    <div className="space-y-0.5">
      <div className="break-all font-mono text-[11px]">{href}</div>
      <div>{t('webLinkOpenDefault')}</div>
      <div>{formatShortcutText(t('fileLinkOpenInternal'))}</div>
      <div>{formatShortcutText(t('fileLinkOpenExternal'))}</div>
    </div>
  );
}

/**
 * MdLink — react-markdown 的统一 a 渲染器。
 * 网页外链与本地文件引用都经 linkActions 统一分流；修饰键与失败反馈
 * 不在本组件另写一套（行内路径 chip 复用同一函数）。
 */
export default function MdLink({ href, children, sessionId }: {
  href?: string;
  children?: ReactNode;
  sessionId?: string;
}): JSX.Element {
  const t = useT();
  const navigateToSession = useStreamNavigateToSession();
  const onInternalOpen = navigateToSession ? (id: string): void => navigateToSession(id) : undefined;
  const trimmed = (href ?? '').trim();
  if (WEB_URL_RE.test(trimmed)) {
    const onClick = (e: MouseEvent<HTMLAnchorElement>): void => {
      e.preventDefault();
      activateWebLink(
        sessionId,
        href ?? trimmed,
        {
          altKey: e.altKey,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          shiftKey: e.shiftKey,
        },
        onInternalOpen ? { onInternalOpen } : undefined,
      );
    };
    return (
      <Tip content={<WebLinkTip href={href ?? trimmed} t={t} />}>
        <a href={href} target="_blank" rel="noreferrer" onClick={onClick}>
          {children}
        </a>
      </Tip>
    );
  }
  const parsed = parseLocalFileHref(trimmed);
  if (parsed === null) {
    return (
      <Tip content={href}>
        <a href={href} onClick={(e: MouseEvent<HTMLAnchorElement>) => e.preventDefault()}>
          {children}
        </a>
      </Tip>
    );
  }
  const onLocalClick = (e: MouseEvent<HTMLAnchorElement>): void => {
    e.preventDefault();
    activateLocalFileLink(
      sessionId,
      parsed,
      {
        altKey: e.altKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
      },
      onInternalOpen ? { onInternalOpen } : undefined,
    );
  };
  return (
    <Tip content={<FileLinkTip target={parsed} />}>
      <a href={href} target="_blank" rel="noreferrer" onClick={onLocalClick}>
        {children}
      </a>
    </Tip>
  );
}

/**
 * MobileMdLink — 手机端 react-markdown 的统一 `a` 渲染器。
 *
 * 手机端没有浏览器入口（既无内置浏览器也无系统浏览器 RPC），本地文件链接只有一条
 * 去路：落到既有文件预览面板 —— 与桌面「普通点击」语义对齐，这里不做任何浏览器分流。
 *  - 本地文件引用（parseLocalFileHref 命中：file:/盘符/相对路径 + 行号）：
 *    preventDefault 后交给调用方 onOpenFile 打开预览面板，绝不交给浏览器导航；
 *  - 网页（http(s) / blob / mailto / tel）与页内锚点（#…）：保持默认锚点行为；
 *  - **其它一律 preventDefault 不导航**（与桌面 MdLink 同名语义）：手机端是 PWA，
 *    相对路径会被解析成站点自身 URL —— 点一下就把整个 PWA 重新加载（实测：
 *    `SessionManager.ts:5394` 这类 AI 正文相对路径、`vscode://` 之类自定义协议、
 *    以及被 urlTransform 清成空串的 href 都会触发整页刷新）。扩展名白名单外的
 *    本地文件（Makefile 等）同样按此处理：宁可不动作，也不让 PWA 被导航走。
 *
 * 调用点必须同时补 `urlTransform={markdownUrlTransform}`（@shared/localLinks 单实现，
 * 经 ./mdPlugins 转出），否则 react-markdown v9 默认 urlTransform 会先把 file:/盘符
 * href 清成空串，本地链接根本到不了本组件。
 */

import type { AnchorHTMLAttributes, MouseEvent } from 'react';
import type { ExtraProps } from 'react-markdown';

import { parseLocalFileHref, type LocalLinkTarget } from '@shared/localLinks';

/** 本地文件链接打开回调：path 为解析后的路径，target 携带行号等原始定位信息。 */
export type OpenLocalFile = (path: string, target?: LocalLinkTarget) => void;

type Props = AnchorHTMLAttributes<HTMLAnchorElement> & ExtraProps & { onOpenFile?: OpenLocalFile };

/** 允许浏览器自己处理的 href（其余一律不导航，见文件头契约）。 */
const WEB_HREF_RE = /^(?:https?:|blob:|mailto:|tel:)/i;

export function MobileMdLink({ href, children, onOpenFile, node: _node, ...rest }: Props): JSX.Element {
  const trimmed = (href ?? '').trim();
  // react-markdown 只会把 href 走一遍 urlTransform；http(s) 由 parseLocalFileHref 直接排除。
  const target = trimmed ? parseLocalFileHref(trimmed) : null;
  if (target === null && (WEB_HREF_RE.test(trimmed) || trimmed.startsWith('#'))) {
    return (
      <a {...rest} href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  }
  return (
    <a
      {...rest}
      href={href}
      onClick={(e: MouseEvent<HTMLAnchorElement>): void => {
        e.preventDefault();
        // target 为空 = 不认识的本地引用（扩展名白名单外 / 空 href）：只拦不动作。
        if (target) onOpenFile?.(target.path, target);
      }}
    >
      {children}
    </a>
  );
}

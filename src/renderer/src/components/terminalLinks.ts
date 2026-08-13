/**
 * 终端多行 URL 链接提供器。
 *
 * xterm 自带的 WebLinksAddon 只会在「同一逻辑行」内识别 URL：
 * 视觉折行（isWrapped）能拼回，但输出里自带硬换行（引擎/CLI 把长 URL
 * 断成两行、或用户粘贴时被拆开）时，点击只会打开换行前第一段，第二段被吞。
 *
 * 这里在保留视觉折行拼接的基础上，按保守规则把硬换行后的下一行片段
 * 续接进同一个链接，并让点击续行也能命中完整链接。
 */

import type { IBuffer, ILink, ILinkProvider, Terminal } from '@xterm/xterm';

// 与 @xterm/addon-web-links 默认一致：仅 http/https，排除常见终止符。
const URL_REGEX = /(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\\^<>`]*[^\s"':,.!?{}|\\\^~\[\]`()<>]/;

/** 硬换行续接最多跨过的逻辑行数 */
const MAX_CONTINUATION_LINES = 4;
/** 拼接后 URL 长度上限（与 addon 窗口的 2048 上限一致） */
const MAX_URL_LENGTH = 2048;
/** 一次 provideLinks 最多扫描的物理行数 */
const MAX_WINDOW_ROWS = 512;
/** 向 hover 行之前回看的逻辑行数（让续行也能命中同一个链接） */
const MAX_PREV_LINES = 2;

export interface TerminalRowInfo {
  text: string;
  isWrapped: boolean;
}

export interface LogicalLine {
  startRow: number;
  endRow: number;
  text: string;
}

/** 把物理行按 xterm 折行标记（isWrapped）拼成逻辑行 */
export function groupLogicalLines(rows: TerminalRowInfo[]): LogicalLine[] {
  const lines: LogicalLine[] = [];
  let i = 0;
  while (i < rows.length) {
    const start = i;
    const first = rows[i];
    if (!first) break;
    let text = first.text;
    i++;
    let next = rows[i];
    while (i < rows.length && next?.isWrapped) {
      text += next.text;
      i++;
      next = rows[i];
    }
    lines.push({ startRow: start, endRow: i - 1, text });
  }
  return lines;
}

/**
 * 判断硬换行后的一行是否像上一行 URL 的续接片段。
 *
 * 保守规则（宁可不拼，也不能把两句不相干的话拼成一个错 URL）：
 * 1. 续行以 URL 特征字符开头（?/&/=/%/…）→ 续接；
 * 2. 上一段以 URL 特征字符结尾（/、-、_、=、…）且续行片段足够「URL 味」→ 续接；
 * 3. 两侧都是普通字母数字（中间断开）→ 续行必须足够长且明显含 URL 特征。
 */
export function shouldJoinUrlContinuation(currentUrl: string, nextToken: string): boolean {
  if (!nextToken) return false;
  if (/^https?:\/\//i.test(nextToken)) return false;
  if (!/^[A-Za-z0-9/?#%=+~_.\-:@$;]/.test(nextToken)) return false;

  const strongStart = /^[/?#%=+~_.\-:@$;]/.test(nextToken);
  if (strongStart) return nextToken.length >= 2;

  const strongEnd = /[/\-_%&=#+;@$*~:]$/.test(currentUrl);
  const urlishToken = /[/?#%=+~_\-.:@$;\d]/.test(nextToken);
  if (strongEnd) return nextToken.length >= 5 && urlishToken;

  return nextToken.length >= 8 && urlishToken;
}

export interface UrlSpan {
  /** 起始逻辑行下标（相对传入的 lines） */
  lineIndex: number;
  /** 起始 offset（含） */
  start: number;
  /** 结束逻辑行下标 */
  endLineIndex: number;
  /** 结束 offset（不含） */
  end: number;
  text: string;
}

function isUrl(urlString: string): boolean {
  try {
    const url = new URL(urlString);
    const parsedBase =
      url.password && url.username
        ? `${url.protocol}//${url.username}:${url.password}@${url.host}`
        : url.username
          ? `${url.protocol}//${url.username}@${url.host}`
          : `${url.protocol}//${url.host}`;
    return urlString.toLowerCase().startsWith(parsedBase.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * 在逻辑行序列中找 URL；命中行尾的匹配会尝试向后续逻辑行做保守续接。
 */
export function findUrlSpans(lines: LogicalLine[]): UrlSpan[] {
  const spans: UrlSpan[] = [];
  const re = new RegExp(URL_REGEX.source, 'g');

  for (let i = 0; i < lines.length; i++) {
    const current = lines[i];
    if (!current) continue;
    const text = current.text;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      let url = m[0];
      let endLine = i;
      let end = m.index + url.length;

      // 只有命中逻辑行行尾，才尝试跨硬换行续接后续逻辑行的第一个无空白 token
      let joined = 0;
      if (end === text.length) {
        while (joined < MAX_CONTINUATION_LINES && endLine + 1 < lines.length) {
          const nextLine = lines[endLine + 1];
          if (!nextLine) break;
          const token = /^\S+/.exec(nextLine.text)?.[0] ?? '';
          if (!token || /^https?:\/\//i.test(token) || !shouldJoinUrlContinuation(url, token)) break;
          if (url.length + token.length > MAX_URL_LENGTH) break;
          url += token;
          endLine++;
          end = token.length;
          joined++;
        }
      }

      if (isUrl(url)) {
        spans.push({ lineIndex: i, start: m.index, endLineIndex: endLine, end, text: url });
      }

      if (m[0].length === 0) re.lastIndex++;
    }
  }

  return spans;
}

export class TerminalLinkProvider implements ILinkProvider {
  constructor(
    private readonly _terminal: Terminal,
    private readonly _activate: (event: MouseEvent, uri: string) => void,
  ) {}

  provideLinks(y: number, callback: (links: ILink[] | undefined) => void): void {
    const buffer = this._terminal.buffer.active;
    const total = buffer.length;
    const hover = y - 1;
    if (hover < 0 || hover >= total) {
      callback(undefined);
      return;
    }

    // 找到 hover 行所在逻辑行的起始物理行
    let hoverStart = hover;
    while (hoverStart > 0) {
      const line = buffer.getLine(hoverStart);
      if (!line || !line.isWrapped) break;
      hoverStart--;
    }

    const lines: LogicalLine[] = [];
    let rowsSeen = 0;
    const collectLine = (startRow: number): LogicalLine | null => {
      const first = buffer.getLine(startRow);
      if (!first) return null;
      let text = first.translateToString(true);
      let endRow = startRow;
      let r = startRow + 1;
      while (r < total) {
        const l = buffer.getLine(r);
        if (!l || !l.isWrapped) break;
        text += l.translateToString(true);
        endRow = r;
        r++;
      }
      rowsSeen += r - startRow;
      if (rowsSeen > MAX_WINDOW_ROWS) return null;
      return { startRow, endRow, text };
    };

    // 回看几行：让点击续行也能命中同一个完整链接
    let prevStart = hoverStart - 1;
    const prev: LogicalLine[] = [];
    while (prevStart >= 0 && prev.length < MAX_PREV_LINES && rowsSeen < MAX_WINDOW_ROWS) {
      let s = prevStart;
      while (s > 0) {
        const l = buffer.getLine(s);
        if (!l || !l.isWrapped) break;
        s--;
      }
      const line = collectLine(s);
      if (!line) break;
      prev.unshift(line);
      prevStart = s - 1;
    }

    const hoverLine = collectLine(hoverStart);
    if (!hoverLine) {
      callback(undefined);
      return;
    }
    lines.push(...prev, hoverLine);

    // 向后多看几个逻辑行，供硬换行续接
    let next = hoverLine.endRow + 1;
    while (
      next < total &&
      lines.length < MAX_CONTINUATION_LINES + prev.length + 1 &&
      rowsSeen < MAX_WINDOW_ROWS
    ) {
      const line = collectLine(next);
      if (!line) break;
      lines.push(line);
      next = line.endRow + 1;
    }

    const links: ILink[] = [];
    for (const span of findUrlSpans(lines)) {
      const startLine = lines[span.lineIndex];
      const endLine = lines[span.endLineIndex];
      if (!startLine || !endLine) continue;
      const start = mapStrIdx(buffer, startLine.startRow, 0, span.start);
      const end = mapStrIdx(buffer, endLine.startRow, 0, span.end);
      if (start[0] < 0 || start[1] < 0 || end[0] < 0 || end[1] < 0) continue;
      links.push({
        range: {
          start: { x: start[1] + 1, y: start[0] + 1 },
          end: { x: end[1], y: end[0] + 1 },
        },
        text: span.text,
        activate: this._activate,
      });
    }

    callback(links.length > 0 ? links : undefined);
  }
}

/**
 * 把字符串 offset 映射回 buffer 单元格坐标（0-based [row, col]）。
 * 与 @xterm/addon-web-links 的 LinkComputer._mapStrIdx 同逻辑，含宽字符折行修正。
 */
function mapStrIdx(buffer: IBuffer, lineIndex: number, rowIndex: number, stringIndex: number): [number, number] {
  const cell = buffer.getNullCell();
  let start = rowIndex;
  while (stringIndex) {
    const line = buffer.getLine(lineIndex);
    if (!line) return [-1, -1];
    for (let i = start; i < line.length; i++) {
      line.getCell(i, cell);
      const chars = cell.getChars();
      const width = cell.getWidth();
      if (width) {
        stringIndex -= chars.length || 1;

        // 修正宽字符恰好在行尾折行时的索引偏移
        if (i === line.length - 1 && chars === '') {
          const nextLine = buffer.getLine(lineIndex + 1);
          if (nextLine && nextLine.isWrapped) {
            nextLine.getCell(0, cell);
            if (cell.getWidth() === 2) stringIndex += 1;
          }
        }
      }
      if (stringIndex < 0) return [lineIndex, i];
    }
    lineIndex++;
    start = 0;
  }
  return [lineIndex, start];
}

/**
 * ChipInput — contenteditable 输入框，支持行内「文件引用胶囊」。
 *
 * 为什么不用 <textarea>：需求是「输入框里显示成彩色 chip，但 Ctrl+C /
 * 发送时序列化为纯文本 `文件名(路径)`」。textarea 是纯文本控件无法内嵌
 * 带样式的节点，故用 contenteditable + 自定义序列化/复制拦截。
 *
 * 设计约束（保持与 Composer 现有 text 字符串模型兼容）：
 * - value 是「排除胶囊后的纯文本」；选区胶囊由 Composer 的 selections
 *   store 单独跟踪，文件/文件夹胶囊由 onFileChipsChange 回报给父组件、
 *   同步进 attachments —— 发送/排队/草稿/回退都以附件列表为准，避免
 *   chip 被序列化跳过而丢失。
 * - chip 只由 insertSelectionChip / insertFileChip 以命令式插入，绝不从
 *   字符串反解析回 chip —— value 外部变更（清空 / 回填队列消息）只作纯
 *   文本渲染，并把当前存活的文件胶囊重新插回末尾（不丢失文件引用）。
 * - onCopy 拦截：按选区片段序列化为 `名(路径)` 写入剪贴板 text/plain；
 *   同时附带 text/html 副本（胶囊节点带 data-chip 数据集），粘贴回输入框
 *   时据此把胶囊结构化还原（纯文本里「正文与文件名」无边界，无法可靠回解）。
 * - onPaste 图片交父组件处理；含 data-chip 的应用内 HTML → 还原胶囊；
 *   其余强制纯文本粘贴（去格式）。
 */

import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';

export interface ChipInputHandle {
  focus(): void;
  /** 在当前光标处插入代码选区引用胶囊（显示 `文件名 #L起-止`，序列化为 `名#L…(路径)`）。 */
  insertSelectionChip(sel: { id: string; fileName: string; rangeLabel: string; path: string }): void;
  /** 在当前光标处插入文件/文件夹引用胶囊（显示文件名，序列化为 `名(路径)`）。
   *  silent=true 时不触发 emit（恢复草稿/回退时用，父组件已同步 attachments）。 */
  insertFileChip(name: string, path: string, dir?: boolean, silent?: boolean): void;
  /** 整体替换为纯文本并把光标移到末尾（斜线命令菜单插入触发词）。 */
  setPlainText(v: string): void;
  /** 在插入点插入纯文本（打字即聚焦路由用）：先聚焦，字符落到当前/最后光标处。 */
  insertTextAtCaret(s: string): void;
}

interface Props {
  value: string;
  onChange: (v: string) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  /** 处理粘贴的图片项；返回 true 表示已消费（阻止默认粘贴）。 */
  onImagePaste?: (items: DataTransferItem[]) => boolean;
  /** 编辑导致选区胶囊增减后回报当前存活的选区 id（Composer 据此同步删除 store 快照）。 */
  onSelChipsChange?: (ids: string[]) => void;
  /** 编辑导致文件/文件夹胶囊增减后回报当前存活清单（Composer 据此同步 attachments）。 */
  onFileChipsChange?: (refs: Array<{ name: string; path: string; dir: boolean }>) => void;
  placeholder?: string;
  className?: string;
}

/** DOM → 纯文本：chip → `名(路径)`，<br> → 换行，其余取文本。 */
function serialize(root: Node, includeChipText = true): string {
  let out = '';
  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      // emit 模式下 nbsp 折成单空格（chip 插的空位），保留其它字符原样。
      const t = child.textContent ?? '';
      out += includeChipText ? t : t.replace(/\u00A0/g, ' ');
    } else if (child instanceof HTMLElement) {
      if (child.dataset.chip) {
        // chip 节点序列化为 `name(path)` 文本，UserBubble 据此解析回行内 chip 渲染。
        if (includeChipText) out += `${child.dataset.name}(${child.dataset.path})`;
      } else if (child.tagName === 'BR') {
        out += '\n';
      } else if (child.tagName === 'DIV') {
        // Chromium 锅倒尔用 <div> 包住换行块。
        if (out && !out.endsWith('\n')) out += '\n';
        out += serialize(child, includeChipText);
      } else {
        out += serialize(child, includeChipText);
      }
    }
  }
  return out;
}

const ChipInput = forwardRef<ChipInputHandle, Props>(function ChipInput(
  { value, onChange, onKeyDown, onImagePaste, onSelChipsChange, onFileChipsChange, placeholder, className },
  ref,
) {
  const elRef = useRef<HTMLDivElement>(null);

  const syncEmpty = (): void => {
    const el = elRef.current;
    if (el) el.dataset.empty = el.textContent || el.querySelector('[data-chip]') ? 'false' : 'true';
  };

  /** 序列化 + 空态 + 选区胶囊存活名单一次性同步给父组件。 */
  const emit = (): void => {
    const el = elRef.current;
    if (!el) return;
    // includeChipText=true：把行内文件名胶囊写进 msg.text，发送后用户气泡
    // 可以按 name(path) 解析成 chip 节点渲染（与输入框视觉一致）。
    onChange(serialize(el, true));
    syncEmpty();
    onSelChipsChange?.(
      Array.from(el.querySelectorAll<HTMLElement>('[data-selid]')).map((n) => n.dataset.selid!),
    );
    onFileChipsChange?.(
      Array.from(el.querySelectorAll<HTMLElement>('[data-filepath]')).map((n) => ({
        name: n.dataset.name ?? '',
        path: n.dataset.path ?? '',
        dir: n.dataset.dir === '1',
      })),
    );
  };

  // 记住输入框内最后的光标位置：焦点移去文件预览等外部区域后，
  // 「添加到对话」仍能回插到原光标处（而非永远追加到末尾）。
  const lastRange = useRef<Range | null>(null);
  useEffect(() => {
    const remember = (): void => {
      const el = elRef.current;
      const sel = window.getSelection();
      if (el && sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
        lastRange.current = sel.getRangeAt(0).cloneRange();
      }
    };
    document.addEventListener('selectionchange', remember);
    return () => document.removeEventListener('selectionchange', remember);
  }, []);

  /** 插入点：当前光标在框内 → 用之；否则用记忆的最后光标；再兑底末尾。 */
  const resolveInsertRange = (): Range => {
    const el = elRef.current!;
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) return sel.getRangeAt(0);
    const saved = lastRange.current;
    if (saved && el.contains(saved.startContainer)) return saved.cloneRange();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    return range;
  };

  /** 把胶囊插到插入点，光标落在胶囊后的空格之后。 */
  const insertChipNode = (chip: HTMLElement, silent = false): void => {
    const el = elRef.current;
    if (!el) return;
    // 先解析插入点再 focus — focus 可能把光标重置到开头。
    const range = resolveInsertRange();
    el.focus();
    range.deleteContents();
    const space = document.createTextNode('\u00A0');
    range.insertNode(space);
    range.insertNode(chip);
    range.setStartAfter(space);
    range.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    lastRange.current = range.cloneRange();
    if (!silent) emit();
  };

  // 外部 value 变更（清空 / 回填）→ 纯文本渲染并把光标移到末尾；与当前
  // 序列化一致则不动，避免打字/插 chip 过程中被回写清掉光标。
  // 比较口径必须和 emit 一致用 includeChipText=true——emit 把胶囊序列化成
  // `名(路径)` 存进 value，若用 false 比较永远不等，会误触发重写把
  // `名(路径)` 纯文本显示进输入框（还销毁无 data-filepath 的选区胶囊）。
  useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    if (serialize(el, true) !== value) {
      // 文件胶囊是独立数据通道：先把存活清单暂存，回填正文后再插回末尾，
      // 避免回退/队列回填/切会话时把行内文件引用清掉。
      const chips = Array.from(el.querySelectorAll<HTMLElement>('[data-filepath]')).map((n) => ({
        name: n.dataset.name ?? '',
        path: n.dataset.path ?? '',
        dir: n.dataset.dir === '1',
      }));
      el.textContent = value;
      for (const c of chips) {
        const chip = document.createElement('span');
        chip.dataset.chip = '1';
        chip.dataset.filepath = c.path;
        chip.dataset.name = c.name;
        chip.dataset.path = c.path;
        if (c.dir) chip.dataset.dir = '1';
        chip.contentEditable = 'false';
        chip.className = 'oc-file-chip';
        chip.title = c.path;
        chip.textContent = c.name;
        el.appendChild(chip);
        el.appendChild(document.createTextNode('\u00A0'));
      }
      syncEmpty();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
  }, [value]);

  useImperativeHandle(ref, () => ({
    focus: () => elRef.current?.focus(),
    insertSelectionChip: ({ id, fileName, rangeLabel, path }) => {
      const chip = document.createElement('span');
      chip.dataset.chip = '1';
      // 序列化为 `名#L起-止(路径)` — 复用文件胶囊的 serialize 分支。
      chip.dataset.name = `${fileName}${rangeLabel}`;
      chip.dataset.path = path;
      chip.dataset.selid = id;
      chip.contentEditable = 'false';
      chip.className = 'oc-file-chip oc-sel-chip';
      chip.title = `${path} ${rangeLabel}`;
      const nameEl = document.createElement('span');
      nameEl.textContent = fileName;
      const rangeEl = document.createElement('span');
      rangeEl.className = 'oc-sel-range';
      rangeEl.textContent = rangeLabel;
      chip.append(nameEl, rangeEl);
      insertChipNode(chip);
    },
    insertFileChip: (name, path, dir, silent) => {
      const el = elRef.current;
      if (!el) return;
      // 同路径只插一个（附件列表按路径去重，避免发送重复引用）。
      if (Array.from(el.querySelectorAll<HTMLElement>('[data-filepath]')).some((n) => n.dataset.path === path)) return;
      const chip = document.createElement('span');
      chip.dataset.chip = '1';
      chip.dataset.filepath = path;
      chip.dataset.name = name;
      chip.dataset.path = path;
      if (dir) chip.dataset.dir = '1';
      chip.contentEditable = 'false';
      chip.className = 'oc-file-chip';
      chip.title = path;
      chip.textContent = name;
      insertChipNode(chip, silent);
    },
    setPlainText: (v) => {
      const el = elRef.current;
      if (!el) return;
      el.textContent = v;
      el.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel?.removeAllRanges();
      sel?.addRange(range);
      emit();
    },
    insertTextAtCaret: (s) => {
      const el = elRef.current;
      if (!el) return;
      // 与 insertChipNode 同序：先解析插入点再 focus — focus 可能重置光标。
      const range = resolveInsertRange();
      el.focus();
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.execCommand('insertText', false, s);
      emit();
    },
  }));

  const onInput = (): void => {
    emit();
  };

  const onCopyCut = (e: React.ClipboardEvent<HTMLDivElement>): void => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
    const frag = sel.getRangeAt(0).cloneContents();
    const holder = document.createElement('div');
    holder.appendChild(frag);
    e.clipboardData.setData('text/plain', serialize(holder, true));
    // 附带 HTML 副本（克隆片段自带 data-chip/data-path 等数据集）——粘贴回
    // 输入框时据此结构化还原胶囊；外部应用读到的仍是纯文本序列化。
    e.clipboardData.setData('text/html', holder.innerHTML);
    e.preventDefault();
    if (e.type === 'cut') {
      sel.getRangeAt(0).deleteContents();
      onInput();
    }
  };

  /** 剪贴板 HTML 里的胶囊节点 → 干净胶囊重建（只认白名单数据集，防外部 HTML 注入）。 */
  const restoreChip = (src: HTMLElement): void => {
    const putText = (s: string): void => {
      document.execCommand('insertText', false, s);
    };
    const name = src.dataset.name ?? '';
    const path = src.dataset.path ?? '';
    if (!name || !path) {
      putText(src.textContent ?? '');
      return;
    }
    const selid = src.dataset.selid;
    // 与 insertFileChip 同规则：同路径文件胶囊只留一个，重复粘贴退回序列化文本。
    if (!selid && elRef.current?.querySelector(`[data-filepath="${CSS.escape(path)}"]`)) {
      putText(`${name}(${path})`);
      return;
    }
    const chip = document.createElement('span');
    chip.dataset.chip = '1';
    chip.dataset.name = name;
    chip.dataset.path = path;
    chip.contentEditable = 'false';
    chip.title = src.title || path;
    if (selid) {
      chip.dataset.selid = selid;
      chip.className = 'oc-file-chip oc-sel-chip';
      // dataset.name 是「文件名 + 范围标签」拼接，按源节点的范围子节点拆回。
      const rangeText = src.querySelector('.oc-sel-range')?.textContent ?? '';
      if (rangeText && name.endsWith(rangeText)) {
        const nameEl = document.createElement('span');
        nameEl.textContent = name.slice(0, name.length - rangeText.length);
        const rangeEl = document.createElement('span');
        rangeEl.className = 'oc-sel-range';
        rangeEl.textContent = rangeText;
        chip.append(nameEl, rangeEl);
      } else {
        chip.textContent = name;
      }
    } else {
      chip.dataset.filepath = path;
      if (src.dataset.dir === '1') chip.dataset.dir = '1';
      chip.className = 'oc-file-chip';
      chip.textContent = name;
    }
    insertChipNode(chip);
  };

  /** 应用内复制的 HTML 片段 → 逐节点还原：文本原样插入，data-chip 节点重建胶囊。 */
  const pasteHtmlFragment = (root: HTMLElement): void => {
    // Chromium 换行用 <div> 包块 / <br> 软换行，还原时补回 '\n'。
    let emitted = false;
    let lastChar = '';
    const putText = (s: string): void => {
      if (!s) return;
      document.execCommand('insertText', false, s);
      emitted = true;
      lastChar = s.slice(-1);
    };
    const walk = (node: Node): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        putText(node.textContent ?? '');
        return;
      }
      if (!(node instanceof HTMLElement)) return;
      if (node.dataset.chip) {
        restoreChip(node);
        emitted = true;
        return;
      }
      if (node.tagName === 'BR') {
        putText('\n');
        return;
      }
      if (node.tagName === 'DIV' && emitted && lastChar !== '\n') putText('\n');
      for (const child of Array.from(node.childNodes)) walk(child);
    };
    for (const child of Array.from(root.childNodes)) walk(child);
  };

  const onPaste = (e: React.ClipboardEvent<HTMLDivElement>): void => {
    // 图片交父组件（Composer 走临时文件 + 缩略图）。
    if (onImagePaste?.(Array.from(e.clipboardData.items))) {
      e.preventDefault();
      return;
    }
    // 应用内复制附带的 text/html 含 data-chip 胶囊节点 → 结构化还原。
    const html = e.clipboardData.getData('text/html');
    if (html.includes('data-chip')) {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      if (doc.querySelector('[data-chip]')) {
        e.preventDefault();
        pasteHtmlFragment(doc.body);
        onInput();
        return;
      }
    }
    // 其余强制纯文本粘贴（避免 contenteditable 吞入富文本格式）。
    const text = e.clipboardData.getData('text/plain');
    e.preventDefault();
    document.execCommand('insertText', false, text);
    onInput();
  };

  return (
    <div
      ref={elRef}
      role="textbox"
      aria-multiline="true"
      contentEditable
      suppressContentEditableWarning
      data-composer-input=""
      data-empty="true"
      data-placeholder={placeholder}
      onInput={onInput}
      onKeyDown={onKeyDown}
      onPaste={onPaste}
      onCopy={onCopyCut}
      onCut={onCopyCut}
      className={`oc-chip-input whitespace-pre-wrap break-words outline-none ${className ?? ''}`}
    />
  );
});

export default ChipInput;

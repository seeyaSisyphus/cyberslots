/**
 * webContextMenu 单测：内置浏览器页面右键菜单的两张纯表（契约 415）。
 *
 * 钉死的不是「菜单长得像 Chrome」这个感觉，而是可判红的映射规则：
 *  1. 五种上下文形态（链接 / 媒体 / 可编辑 / 选中 / 页面兜底）各自的确切条目序列；
 *  2. enabled 映射（editFlags、canGoBack/Forward、http 白名单、hasImageContents、
 *     页签余量）逐项对应；
 *  3. 组间单分隔符、inspect 恒定垫底、导航组只在纯页面兜底出现；
 *  4. 文案 zh/en 成对完备，关键措辞与渲染层工具栏同源（后退/前进/重新加载）；
 *  5. 17 个动作的完整调用序列（目标方法 + 实参 + 顺序），以及 service 侧
 *     executor / effects / click 接线的 AST 守卫（错接方法必须判红）；
 *  6. 契约 415 的地址脱敏端到端守卫：导航日志里的 url/target 字段必须过
 *     redactUrlForTool —— 右键「在新页签打开」最终落进 newTab/loadTabUrl 的
 *     同一条日志链，菜单自身不记地址并不等于链路不记。
 */

import { readFileSync } from 'node:fs';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
  WEB_CONTEXT_MENU_ACTIONS,
  buildWebContextMenuEntries,
  executeWebContextMenuAction,
  type WebContextMenuAction,
  type WebContextMenuActionParams,
  type WebContextMenuDevtoolsMode,
  type WebContextMenuEffects,
  type WebContextMenuEntry,
  type WebContextMenuInput,
  type WebContextMenuItem,
  type WebContextMenuTarget,
} from './webContextMenu';

function input(over: Partial<WebContextMenuInput> = {}): WebContextMenuInput {
  return {
    linkURL: '',
    mediaType: null,
    srcURL: '',
    hasImageContents: true,
    isEditable: false,
    hasSelection: false,
    editFlags: { canUndo: false, canRedo: false, canCut: false, canCopy: false, canPaste: false, canSelectAll: true },
    canGoBack: false,
    canGoForward: false,
    canOpenInTab: true,
    ...over,
  };
}

/** 条目压扁为动作序列（分隔符 = '|'），便于整形态精确断言。 */
function actions(entries: WebContextMenuEntry[]): string[] {
  return entries.map((e) => (e === 'separator' ? '|' : e.action));
}

function item(entries: WebContextMenuEntry[], action: string): WebContextMenuItem {
  const hit = entries.find((e): e is WebContextMenuItem => e !== 'separator' && e.action === action);
  if (!hit) throw new Error(`missing item: ${action}`);
  return hit;
}

describe('页面兜底形态（什么都没命中）', () => {
  it('纯页面 = 导航组 + 检查，导航可用性按 canGoBack/Forward 映射', () => {
    const entries = buildWebContextMenuEntries(input({ canGoBack: true, canGoForward: false }));
    expect(actions(entries)).toEqual(['back', 'forward', 'reload', '|', 'inspect']);
    expect(item(entries, 'back').enabled).toBe(true);
    expect(item(entries, 'forward').enabled).toBe(false);
    expect(item(entries, 'reload').enabled).toBe(true);
  });

  it('措辞与渲染层工具栏同源：后退/前进/重新加载/检查', () => {
    const entries = buildWebContextMenuEntries(input());
    expect(item(entries, 'back').zh).toBe('后退');
    expect(item(entries, 'forward').zh).toBe('前进');
    expect(item(entries, 'reload').zh).toBe('重新加载');
    expect(item(entries, 'reload').en).toBe('Reload');
    expect(item(entries, 'inspect').zh).toBe('检查');
    expect(item(entries, 'inspect').en).toBe('Inspect');
  });
});

describe('链接形态', () => {
  it('http(s) 链接：新页签/系统浏览器/复制地址全可用，不出导航组', () => {
    const entries = buildWebContextMenuEntries(input({ linkURL: 'https://example.com/a' }));
    expect(actions(entries)).toEqual(['openLinkInTab', 'openLinkExternal', 'copyLink', '|', 'inspect']);
    expect(item(entries, 'openLinkInTab').enabled).toBe(true);
    expect(item(entries, 'openLinkExternal').enabled).toBe(true);
    expect(item(entries, 'copyLink').enabled).toBe(true);
  });

  it('非 http(s) 链接（mailto:）：打开两项禁用、复制地址仍可用，且不混入导航组', () => {
    const entries = buildWebContextMenuEntries(input({ linkURL: 'mailto:a@b.c' }));
    expect(actions(entries)).toEqual(['openLinkInTab', 'openLinkExternal', 'copyLink', '|', 'inspect']);
    expect(item(entries, 'openLinkInTab').enabled).toBe(false);
    expect(item(entries, 'openLinkExternal').enabled).toBe(false);
    expect(item(entries, 'copyLink').enabled).toBe(true);
  });

  it('页签打满（canOpenInTab=false）时「在新页签打开」置灰，系统浏览器不受影响', () => {
    const link = buildWebContextMenuEntries(input({ linkURL: 'https://example.com/a', canOpenInTab: false }));
    expect(item(link, 'openLinkInTab').enabled).toBe(false);
    expect(item(link, 'openLinkExternal').enabled).toBe(true);
    expect(item(link, 'copyLink').enabled).toBe(true);
  });
});

describe('媒体形态', () => {
  it('图片：打开/复制图/另存/复制地址，名词用「图片」', () => {
    const entries = buildWebContextMenuEntries(input({ mediaType: 'image', srcURL: 'https://example.com/x.png' }));
    expect(actions(entries)).toEqual(['openMediaInTab', 'copyImage', 'saveMedia', 'copyMediaAddress', '|', 'inspect']);
    expect(item(entries, 'openMediaInTab').zh).toBe('在新页签打开图片');
    expect(item(entries, 'saveMedia').zh).toBe('图片另存为…');
    expect(item(entries, 'saveMedia').en).toBe('Save Image As…');
    expect(item(entries, 'copyMediaAddress').zh).toBe('复制图片地址');
  });

  it('视频/音频无「复制图片」，名词随类型切换', () => {
    const video = buildWebContextMenuEntries(input({ mediaType: 'video', srcURL: 'https://example.com/v.mp4' }));
    expect(actions(video)).toEqual(['openMediaInTab', 'saveMedia', 'copyMediaAddress', '|', 'inspect']);
    expect(item(video, 'saveMedia').zh).toBe('视频另存为…');
    const audio = buildWebContextMenuEntries(input({ mediaType: 'audio', srcURL: 'https://example.com/a.mp3' }));
    expect(item(audio, 'saveMedia').zh).toBe('音频另存为…');
    expect(item(audio, 'copyMediaAddress').en).toBe('Copy Audio Address');
  });

  it('blob: 图片不出「新页签打开」（脱离源文档打不开），另存/复制保留', () => {
    const entries = buildWebContextMenuEntries(input({ mediaType: 'image', srcURL: 'blob:https://example.com/uuid' }));
    expect(actions(entries)).toEqual(['copyImage', 'saveMedia', 'copyMediaAddress', '|', 'inspect']);
  });

  it('图片无内容（404 / 懒加载失败）时「复制图片」置灰，另存与地址仍可用', () => {
    const entries = buildWebContextMenuEntries(input({
      mediaType: 'image',
      srcURL: 'https://example.com/broken.png',
      hasImageContents: false,
    }));
    expect(actions(entries)).toEqual(['openMediaInTab', 'copyImage', 'saveMedia', 'copyMediaAddress', '|', 'inspect']);
    expect(item(entries, 'copyImage').enabled).toBe(false);
    expect(item(entries, 'saveMedia').enabled).toBe(true);
    expect(item(entries, 'copyMediaAddress').enabled).toBe(true);
  });

  it('页签打满（canOpenInTab=false）时「在新页签打开图片」置灰', () => {
    const entries = buildWebContextMenuEntries(input({
      mediaType: 'image',
      srcURL: 'https://example.com/x.png',
      canOpenInTab: false,
    }));
    expect(item(entries, 'openMediaInTab').enabled).toBe(false);
    expect(item(entries, 'copyImage').enabled).toBe(true);
  });
});

describe('图链接并存', () => {
  it('链接组 + 媒体组依次出场，组间恰好一条分隔符', () => {
    const entries = buildWebContextMenuEntries(input({
      linkURL: 'https://example.com/a',
      mediaType: 'image',
      srcURL: 'https://example.com/x.png',
    }));
    expect(actions(entries)).toEqual([
      'openLinkInTab', 'openLinkExternal', 'copyLink', '|',
      'openMediaInTab', 'copyImage', 'saveMedia', 'copyMediaAddress', '|',
      'inspect',
    ]);
  });
});

describe('可编辑形态', () => {
  it('撤销/重做 | 剪切/复制/粘贴 | 全选，enabled 逐项映射 editFlags', () => {
    const entries = buildWebContextMenuEntries(input({
      isEditable: true,
      editFlags: { canUndo: true, canRedo: false, canCut: true, canCopy: false, canPaste: true, canSelectAll: true },
    }));
    expect(actions(entries)).toEqual(['undo', 'redo', '|', 'cut', 'copy', 'paste', '|', 'selectAll', '|', 'inspect']);
    expect(item(entries, 'undo').enabled).toBe(true);
    expect(item(entries, 'redo').enabled).toBe(false);
    expect(item(entries, 'cut').enabled).toBe(true);
    expect(item(entries, 'copy').enabled).toBe(false);
    expect(item(entries, 'paste').enabled).toBe(true);
    expect(item(entries, 'selectAll').enabled).toBe(true);
  });

  it('可编辑 + 选中不重复出选中组（复制由编辑组覆盖，整序列钉死）', () => {
    const entries = buildWebContextMenuEntries(input({
      isEditable: true,
      hasSelection: true,
      editFlags: { canUndo: true, canRedo: true, canCut: true, canCopy: true, canPaste: true, canSelectAll: true },
    }));
    // 只断言「copy 出现 1 次 + 无 back」会让「选中优先于可编辑」的分支反转全绿
    // （那样 textarea 里选中右键会丢掉剪切/粘贴/撤销），故必须钉整序列与关键 enabled。
    expect(actions(entries)).toEqual(['undo', 'redo', '|', 'cut', 'copy', 'paste', '|', 'selectAll', '|', 'inspect']);
    expect(item(entries, 'cut').enabled).toBe(true);
    expect(item(entries, 'paste').enabled).toBe(true);
    expect(item(entries, 'undo').enabled).toBe(true);
    expect(actions(entries).filter((a) => a === 'selectAll')).toHaveLength(1);
  });
});

describe('命中组合（链接 / 媒体 与 选中文本并存）', () => {
  it('链接 + 选中：链接组在前、复制文本组在后，两组都在', () => {
    const entries = buildWebContextMenuEntries(input({ linkURL: 'https://example.com/a', hasSelection: true }));
    expect(actions(entries)).toEqual([
      'openLinkInTab', 'openLinkExternal', 'copyLink', '|',
      'copy', 'selectAll', '|',
      'inspect',
    ]);
    expect(item(entries, 'copy').enabled).toBe(true);
  });

  it('图片 + 选中：媒体组在前、复制文本组在后，两组都在', () => {
    const entries = buildWebContextMenuEntries(input({
      mediaType: 'image',
      srcURL: 'https://example.com/x.png',
      hasSelection: true,
    }));
    expect(actions(entries)).toEqual([
      'openMediaInTab', 'copyImage', 'saveMedia', 'copyMediaAddress', '|',
      'copy', 'selectAll', '|',
      'inspect',
    ]);
    expect(item(entries, 'copy').enabled).toBe(true);
  });
});

describe('选中文本形态', () => {
  it('非可编辑有选中 = 复制 + 全选 + 检查', () => {
    const entries = buildWebContextMenuEntries(input({ hasSelection: true }));
    expect(actions(entries)).toEqual(['copy', 'selectAll', '|', 'inspect']);
    expect(item(entries, 'copy').enabled).toBe(true);
  });
});

describe('文案完备性', () => {
  it('所有形态的每个条目 zh/en 均非空', () => {
    const forms: WebContextMenuInput[] = [
      input(),
      input({ linkURL: 'https://example.com' }),
      input({ mediaType: 'image', srcURL: 'https://example.com/x.png' }),
      input({ mediaType: 'video', srcURL: 'https://example.com/v.mp4' }),
      input({ mediaType: 'audio', srcURL: 'https://example.com/a.mp3' }),
      input({ isEditable: true }),
      input({ hasSelection: true }),
    ];
    for (const form of forms) {
      for (const e of buildWebContextMenuEntries(form)) {
        if (e === 'separator') continue;
        expect(e.zh.length, `${e.action}.zh`).toBeGreaterThan(0);
        expect(e.en.length, `${e.action}.en`).toBeGreaterThan(0);
      }
    }
  });
});

/** 一次被调用记录：目标 webContents 或宿主 effects 的通道 + 方法 + 实参（顺序即执行顺序）。 */
interface RecordedCall {
  via: 'target' | 'effects';
  method: string;
  args: unknown[];
}

const PARAMS: WebContextMenuActionParams = {
  linkURL: 'https://example.com/a?token=s',
  srcURL: 'https://cdn.example.com/x.png',
  x: 42,
  y: 17,
};

interface HarnessOptions {
  devtoolsOpen?: boolean;
  mode?: WebContextMenuDevtoolsMode;
}

/**
 * 假 target / 假 effects 共用一条有序调用日志：动作接错方法、实参串台、顺序反转
 * 都会在完整序列断言里现形。`once` 只记事件名、不记 listener —— 回调体由
 * 「devtools-opened 事件落点」用例单独覆盖，两者不可互相替代。
 */
function makeHarness(opts: HarnessOptions = {}) {
  const calls: RecordedCall[] = [];
  const devtoolsOpen = opts.devtoolsOpen ?? false;
  const opened: Array<() => void> = [];
  const target: WebContextMenuTarget = {
    downloadURL: (url) => calls.push({ via: 'target', method: 'downloadURL', args: [url] }),
    copyImageAt: (x, y) => calls.push({ via: 'target', method: 'copyImageAt', args: [x, y] }),
    undo: () => calls.push({ via: 'target', method: 'undo', args: [] }),
    redo: () => calls.push({ via: 'target', method: 'redo', args: [] }),
    cut: () => calls.push({ via: 'target', method: 'cut', args: [] }),
    copy: () => calls.push({ via: 'target', method: 'copy', args: [] }),
    paste: () => calls.push({ via: 'target', method: 'paste', args: [] }),
    selectAll: () => calls.push({ via: 'target', method: 'selectAll', args: [] }),
    reload: () => calls.push({ via: 'target', method: 'reload', args: [] }),
    isDevToolsOpened: () => {
      calls.push({ via: 'target', method: 'isDevToolsOpened', args: [] });
      return devtoolsOpen;
    },
    openDevTools: (options) => calls.push({ via: 'target', method: 'openDevTools', args: [options] }),
    inspectElement: (x, y) => calls.push({ via: 'target', method: 'inspectElement', args: [x, y] }),
    once: (event, listener) => {
      calls.push({ via: 'target', method: 'once', args: [event] });
      opened.push(listener);
    },
    navigationHistory: {
      goBack: () => calls.push({ via: 'target', method: 'goBack', args: [] }),
      goForward: () => calls.push({ via: 'target', method: 'goForward', args: [] }),
    },
  };
  const effects: WebContextMenuEffects = {
    openNewTab: (url) => calls.push({ via: 'effects', method: 'openNewTab', args: [url] }),
    openExternal: (url) => calls.push({ via: 'effects', method: 'openExternal', args: [url] }),
    writeClipboard: (text) => calls.push({ via: 'effects', method: 'writeClipboard', args: [text] }),
    devtoolsMode: () => {
      calls.push({ via: 'effects', method: 'devtoolsMode', args: [] });
      return opts.mode ?? 'bottom';
    },
    markDevtoolsOpen: () => calls.push({ via: 'effects', method: 'markDevtoolsOpen', args: [] }),
    logOpenExternal: () => calls.push({ via: 'effects', method: 'logOpenExternal', args: [] }),
  };
  const run = (action: WebContextMenuAction): void => {
    executeWebContextMenuAction(action, target, PARAMS, effects);
  };
  const fireDevtoolsOpened = (): void => {
    for (const listener of opened) listener();
  };
  return { calls, run, fireDevtoolsOpened };
}

/** 17 个动作的完整期望调用序列（通道 / 方法 / 实参 / 顺序四者同时钉死）。 */
const MATRIX: Record<WebContextMenuAction, RecordedCall[]> = {
  openLinkInTab: [{ via: 'effects', method: 'openNewTab', args: [PARAMS.linkURL] }],
  openLinkExternal: [
    { via: 'effects', method: 'logOpenExternal', args: [] },
    { via: 'effects', method: 'openExternal', args: [PARAMS.linkURL] },
  ],
  copyLink: [{ via: 'effects', method: 'writeClipboard', args: [PARAMS.linkURL] }],
  openMediaInTab: [{ via: 'effects', method: 'openNewTab', args: [PARAMS.srcURL] }],
  saveMedia: [{ via: 'target', method: 'downloadURL', args: [PARAMS.srcURL] }],
  copyImage: [{ via: 'target', method: 'copyImageAt', args: [PARAMS.x, PARAMS.y] }],
  copyMediaAddress: [{ via: 'effects', method: 'writeClipboard', args: [PARAMS.srcURL] }],
  undo: [{ via: 'target', method: 'undo', args: [] }],
  redo: [{ via: 'target', method: 'redo', args: [] }],
  cut: [{ via: 'target', method: 'cut', args: [] }],
  copy: [{ via: 'target', method: 'copy', args: [] }],
  paste: [{ via: 'target', method: 'paste', args: [] }],
  selectAll: [{ via: 'target', method: 'selectAll', args: [] }],
  back: [{ via: 'target', method: 'goBack', args: [] }],
  forward: [{ via: 'target', method: 'goForward', args: [] }],
  reload: [{ via: 'target', method: 'reload', args: [] }],
  inspect: [
    { via: 'target', method: 'isDevToolsOpened', args: [] },
    { via: 'effects', method: 'devtoolsMode', args: [] },
    { via: 'target', method: 'openDevTools', args: [{ mode: 'bottom' }] },
    { via: 'effects', method: 'markDevtoolsOpen', args: [] },
    { via: 'target', method: 'once', args: ['devtools-opened'] },
  ],
};

describe('动作执行矩阵（纯函数，零 Electron）', () => {
  for (const action of WEB_CONTEXT_MENU_ACTIONS) {
    it(`${action}：完整调用序列（通道/方法/实参/顺序）`, () => {
      const h = makeHarness();
      h.run(action);
      // 防「什么都没调」的真空绿：任何动作都必须至少产生一次副作用。
      expect(h.calls.length).toBeGreaterThan(0);
      expect(h.calls).toEqual(MATRIX[action]);
    });
  }

  it('inspect（devtools 已开）：只查状态 + 落点，不再开门', () => {
    const h = makeHarness({ devtoolsOpen: true });
    h.run('inspect');
    expect(h.calls).toEqual([
      { via: 'target', method: 'isDevToolsOpened', args: [] },
      { via: 'target', method: 'inspectElement', args: [PARAMS.x, PARAMS.y] },
    ]);
  });

  it('inspect（devtools 未开）：devtools-opened 事件触发后只在原坐标落点一次', () => {
    const h = makeHarness();
    h.run('inspect');
    h.fireDevtoolsOpened();
    expect(h.calls).toEqual([
      ...MATRIX.inspect,
      { via: 'target', method: 'inspectElement', args: [PARAMS.x, PARAMS.y] },
    ]);
    expect(h.calls.filter((c) => c.method === 'openDevTools')).toHaveLength(1);
  });

  it('inspect：effects.devtoolsMode() 的返回值原样透传给 openDevTools', () => {
    const h = makeHarness({ mode: 'right' });
    h.run('inspect');
    const open = h.calls.find((c) => c.method === 'openDevTools');
    expect(open?.args).toEqual([{ mode: 'right' }]);
  });

  it('矩阵完备：17 个动作与预期表一一对应，无遗漏无多余', () => {
    expect(WEB_CONTEXT_MENU_ACTIONS).toHaveLength(17);
    expect(Object.keys(MATRIX).sort()).toEqual([...WEB_CONTEXT_MENU_ACTIONS].sort());
    for (const action of WEB_CONTEXT_MENU_ACTIONS) expect(MATRIX[action].length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 接线层静态守卫（AST 正向 found）
// ---------------------------------------------------------------------------

const SERVICE_SRC = readFileSync(new URL('./WebBrowserService.ts', import.meta.url), 'utf8');
const SERVICE_SF = ts.createSourceFile('WebBrowserService.ts', SERVICE_SRC, ts.ScriptTarget.Latest, true);

/** 收集子树里所有满足类型谓词（含谓词内的附加条件）的节点。 */
function collect<T extends ts.Node>(root: ts.Node, isMatch: (node: ts.Node) => node is T): T[] {
  const out: T[] = [];
  const visit = (node: ts.Node): void => {
    if (isMatch(node)) out.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return out;
}

/** 空白折叠后的源码文本：条件 / 实参的精确比对口径（排版换行不误报）。
 *  注意它也会折叠字符串字面量内部空白，故闭包体比对改用 tokenTexts。 */
function norm(node: ts.Node, sf: ts.SourceFile): string {
  return node.getText(sf).replace(/\s+/g, ' ').trim();
}

/** 源码片段 → token 序列（Scanner 跳过 trivia）。字符串字面量保留原始 token 文本：
 *  文案里多一个空格 / 制表符会判红，而 `writeText( text )` 这类纯排版差异仍判绿。 */
function tokenTexts(code: string): string[] {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, /* skipTrivia */ true, ts.LanguageVariant.Standard, code);
  const out: string[] = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    out.push(scanner.getTokenText());
  }
  return out;
}

/** 属性名归一化：`url` / `'url'` / `["url"]` / `` `url` `` 都是同一个字段。
 *  无法静态求值的计算属性名返回 null，调用方必须按违规 fail-closed（否则
 *  `['target']: target` 能从守卫眼皮下溜过去）。 */
function normalizePropName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) {
    const expr = name.expression;
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
    return null;
  }
  return null;
}

function methodNamed(name: string): ts.MethodDeclaration {
  const methods = collect(SERVICE_SF, (n): n is ts.MethodDeclaration =>
    ts.isMethodDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name);
  expect(methods, `缺少方法 ${name}`).toHaveLength(1);
  const [method] = methods;
  if (!method) throw new Error(`缺少方法 ${name}`);
  return method;
}

function enclosingMethod(node: ts.Node): ts.MethodDeclaration | null {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (ts.isMethodDeclaration(current)) return current;
    current = current.parent;
  }
  return null;
}

function callExpressionsIn(root: ts.Node, calleeText: string): ts.CallExpression[] {
  return collect(root, (n): n is ts.CallExpression =>
    ts.isCallExpression(n) && n.expression.getText(SERVICE_SF) === calleeText);
}

describe('接线层守卫（静态源 AST）', () => {
  it("context-menu 挂接点：listener 内只调 showWebContextMenu(g, tab, wc, params)", () => {
    const onCalls = collect(SERVICE_SF, (n): n is ts.CallExpression =>
      ts.isCallExpression(n)
      && ts.isPropertyAccessExpression(n.expression)
      && n.expression.expression.getText(SERVICE_SF) === 'wc'
      && n.expression.name.text === 'on');
    const contextMenuCalls = onCalls.filter((c) => {
      const first = c.arguments[0];
      return first !== undefined && ts.isStringLiteral(first) && first.text === 'context-menu';
    });
    expect(contextMenuCalls).toHaveLength(1);
    const hook = contextMenuCalls[0];
    if (!hook) throw new Error('缺少 wc.on(context-menu) 挂接点');
    const listener = hook.arguments[1];
    expect(listener !== undefined).toBe(true);
    if (!listener || (!ts.isArrowFunction(listener) && !ts.isFunctionExpression(listener))) {
      throw new Error('context-menu listener 不是函数');
    }
    const showCalls = callExpressionsIn(listener, 'this.showWebContextMenu');
    expect(showCalls).toHaveLength(1);
    const show = showCalls[0];
    if (!show) throw new Error('listener 内缺少 showWebContextMenu 调用');
    expect(show.arguments.map((a) => norm(a, SERVICE_SF))).toEqual(['g', 'tab', 'wc', 'params']);

    // 「只调」要钉成结构，不能只数 showWebContextMenu 出现几次：在调用前插一条
    // wc.reload() / wc.stop() / this.pushState(g) 的旁路动作时计数仍然为 1。
    const listenerBody = listener.body;
    expect(ts.isBlock(listenerBody)).toBe(true);
    if (!ts.isBlock(listenerBody)) throw new Error('context-menu listener 体不是块');
    expect(listenerBody.statements).toHaveLength(1);
    const statement = listenerBody.statements[0];
    expect(statement !== undefined && ts.isExpressionStatement(statement)).toBe(true);
    if (!statement || !ts.isExpressionStatement(statement)) throw new Error('listener 体不是单条表达式语句');
    expect(statement.expression).toBe(show);
    // 未来确需额外 emit 时，必须在这里显式扩白名单；当前只允许这一个调用。
    const callees = collect(listener, (n): n is ts.CallExpression => ts.isCallExpression(n))
      .map((n) => n.expression.getText(SERVICE_SF));
    expect([...new Set(callees)]).toEqual(['this.showWebContextMenu']);
  });

  it('click 回调：唯一 click 属性，5 实参含 entry.action', () => {
    const showMethod = methodNamed('showWebContextMenu');
    const clicks = collect(showMethod, (n): n is ts.PropertyAssignment =>
      ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && n.name.text === 'click');
    expect(clicks).toHaveLength(1);
    const click = clicks[0];
    if (!click) throw new Error('showWebContextMenu 内缺少 click 属性');
    expect(ts.isArrowFunction(click.initializer)).toBe(true);
    if (!ts.isArrowFunction(click.initializer)) throw new Error('click 不是箭头函数');
    const body = click.initializer.body;
    expect(ts.isCallExpression(body)).toBe(true);
    if (!ts.isCallExpression(body)) throw new Error('click 回调体不是调用');
    expect(body.expression.getText(SERVICE_SF)).toBe('this.runWebContextMenuAction');
    expect(body.arguments.map((a) => norm(a, SERVICE_SF))).toEqual(['g', 'tab', 'wc', 'params', 'entry.action']);
    // 同方法内该执行入口只能出现一次（防「另一条路径偷偷改传 entry.action」）。
    expect(callExpressionsIn(showMethod, 'this.runWebContextMenuAction')).toHaveLength(1);
  });

  it('params → WebContextMenuInput 投影：10 个字段逐项同源，错接字段必须判红', () => {
    const showMethod = methodNamed('showWebContextMenu');
    const buildCalls = callExpressionsIn(showMethod, 'buildWebContextMenuEntries');
    expect(buildCalls).toHaveLength(1);
    const build = buildCalls[0];
    if (!build) throw new Error('showWebContextMenu 内缺少 buildWebContextMenuEntries 调用');
    expect(build.arguments).toHaveLength(1);
    const arg = build.arguments[0];
    expect(arg !== undefined && ts.isObjectLiteralExpression(arg)).toBe(true);
    if (!arg || !ts.isObjectLiteralExpression(arg)) throw new Error('投影实参不是对象字面量');

    const fields = new Map<string, ts.Node>();
    for (const prop of arg.properties) {
      if (!ts.isPropertyAssignment(prop)) throw new Error(`投影含非 PropertyAssignment：${ts.SyntaxKind[prop.kind]}`);
      const name = normalizePropName(prop.name);
      if (name === null) throw new Error(`投影字段名无法静态求值：${prop.name.getText(SERVICE_SF)}`);
      if (fields.has(name)) throw new Error(`投影字段重复：${name}`);
      fields.set(name, prop.initializer);
    }
    // 键序 = 表单形态的阅读顺序，同时保证既没有漏项也没有多出的影子字段。
    expect([...fields.keys()]).toEqual([
      'linkURL', 'mediaType', 'srcURL', 'hasImageContents', 'isEditable', 'hasSelection',
      'editFlags', 'canGoBack', 'canGoForward', 'canOpenInTab',
    ]);
    const textOf = (name: string): string => {
      const node = fields.get(name);
      if (!node) throw new Error(`投影缺字段 ${name}`);
      return norm(node, SERVICE_SF);
    };
    // 红队已实测会静默通过的错接：linkURL←srcURL、hasSelection→false、
    // hasImageContents→true、canOpenInTab→true、mediaType 只保留 image、canCopy←canCut。
    expect(textOf('linkURL')).toBe('params.linkURL');
    expect(textOf('mediaType')).toBe(
      "params.mediaType === 'image' || params.mediaType === 'audio' || params.mediaType === 'video' ? params.mediaType : null",
    );
    expect(textOf('srcURL')).toBe('params.srcURL');
    expect(textOf('hasImageContents')).toBe('params.hasImageContents');
    expect(textOf('isEditable')).toBe('params.isEditable');
    expect(textOf('hasSelection')).toBe('params.selectionText.trim().length > 0');
    expect(textOf('canGoBack')).toBe('wc.navigationHistory.canGoBack()');
    expect(textOf('canGoForward')).toBe('wc.navigationHistory.canGoForward()');
    expect(textOf('canOpenInTab')).toBe('g.tabs.length < this.tabLimit()');

    const editFlags = fields.get('editFlags');
    expect(editFlags !== undefined && ts.isObjectLiteralExpression(editFlags)).toBe(true);
    if (!editFlags || !ts.isObjectLiteralExpression(editFlags)) throw new Error('editFlags 不是对象字面量');
    const flags = new Map<string, string>();
    for (const prop of editFlags.properties) {
      if (!ts.isPropertyAssignment(prop)) throw new Error('editFlags 含非 PropertyAssignment');
      const name = normalizePropName(prop.name);
      if (name === null) throw new Error('editFlags 字段名无法静态求值');
      flags.set(name, norm(prop.initializer, SERVICE_SF));
    }
    expect([...flags.entries()]).toEqual([
      ['canUndo', 'params.editFlags.canUndo'],
      ['canRedo', 'params.editFlags.canRedo'],
      ['canCut', 'params.editFlags.canCut'],
      ['canCopy', 'params.editFlags.canCopy'],
      ['canPaste', 'params.editFlags.canPaste'],
      ['canSelectAll', 'params.editFlags.canSelectAll'],
    ]);
  });

  it('执行注入：唯一 import / 方法 / 调用 / 引用，4 实参精确', () => {
    // 唯一 import 且非 type-only、无 alias。
    const imports = collect(SERVICE_SF, (n): n is ts.ImportDeclaration =>
      ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text === './webContextMenu');
    expect(imports).toHaveLength(1);
    const importDecl = imports[0];
    if (!importDecl) throw new Error('缺少 ./webContextMenu import');
    const bindings = importDecl.importClause?.namedBindings;
    expect(bindings !== undefined && ts.isNamedImports(bindings)).toBe(true);
    if (!bindings || !ts.isNamedImports(bindings)) throw new Error('缺少 named imports');
    const execImports = bindings.elements.filter((e) => e.name.text === 'executeWebContextMenuAction');
    expect(execImports).toHaveLength(1);
    const execImport = execImports[0];
    if (!execImport) throw new Error('缺少 executeWebContextMenuAction import');
    expect(execImport.isTypeOnly).toBe(false);
    expect(execImport.propertyName).toBeUndefined();

    // 方法唯一。
    const runMethod = methodNamed('runWebContextMenuAction');

    // 全文件调用唯一，且位于 run 方法体内、父节点是表达式语句。
    const execCalls = collect(SERVICE_SF, (n): n is ts.CallExpression =>
      ts.isCallExpression(n) && n.expression.getText(SERVICE_SF) === 'executeWebContextMenuAction');
    expect(execCalls).toHaveLength(1);
    const execCall = execCalls[0];
    if (!execCall) throw new Error('缺少 executeWebContextMenuAction 调用');
    expect(execCall.parent !== undefined && ts.isExpressionStatement(execCall.parent)).toBe(true);
    expect(enclosingMethod(execCall)).toBe(runMethod);

    // 非 import 的标识符引用唯一，且就是被调 callee（挡住二次包装 / 改名后真空通过）。
    const refs = collect(SERVICE_SF, (n): n is ts.Identifier =>
      ts.isIdentifier(n) && n.text === 'executeWebContextMenuAction' && !ts.isImportSpecifier(n.parent));
    expect(refs).toHaveLength(1);
    expect(refs[0]).toBe(execCall.expression);

    // 实参精确：action / wc / params / effects 对象字面量。
    expect(execCall.arguments).toHaveLength(4);
    expect(execCall.arguments.map((a) => norm(a, SERVICE_SF)).slice(0, 3)).toEqual(['action', 'wc', 'params']);
    const effectsLiteral = execCall.arguments[3];
    expect(effectsLiteral !== undefined && ts.isObjectLiteralExpression(effectsLiteral)).toBe(true);

    // 禁止用 as 绕过 service 调用点的结构兼容检查。
    const casts = collect(runMethod, (n): n is ts.AsExpression => ts.isAsExpression(n))
      .filter((n) => ['WebContextMenuTarget', 'WebContextMenuEffects'].includes(n.type.getText(SERVICE_SF)));
    expect(casts).toEqual([]);
  });

  it('存活守卫：两条 early-return 原样保留且先于执行，wc 直调仅 isDestroyed', () => {
    const runMethod = methodNamed('runWebContextMenuAction');
    const body = runMethod.body;
    if (!body || !ts.isBlock(body)) throw new Error('runWebContextMenuAction 缺少块体');
    const earlyIfs = body.statements.filter((s): s is ts.IfStatement =>
      ts.isIfStatement(s) && ts.isReturnStatement(s.thenStatement));
    expect(earlyIfs).toHaveLength(2);
    const conditions = earlyIfs.map((s) => s.expression.getText(SERVICE_SF).replace(/\s+/g, ''));
    expect(conditions).toEqual([
      'wc.isDestroyed()||this.groups.get(g.sessionId)!==g||!g.tabs.includes(tab)',
      'tab.view?.webContents!==wc',
    ]);
    // 顺序：两条守卫在前，执行调用在后（且方法体内没有第三类语句）。
    expect(body.statements).toHaveLength(3);
    expect(body.statements[0]).toBe(earlyIfs[0]);
    expect(body.statements[1]).toBe(earlyIfs[1]);
    const execStatement = body.statements[2];
    expect(execStatement !== undefined && ts.isExpressionStatement(execStatement)).toBe(true);
    expect(execStatement && ts.isExpressionStatement(execStatement)
      && execStatement.expression.getText(SERVICE_SF).startsWith('executeWebContextMenuAction(')).toBe(true);

    // 覆盖证明：方法体内 wc 接收者调用集合精确等于 ['isDestroyed']。
    const wcCalls = collect(body, (n): n is ts.CallExpression =>
      ts.isCallExpression(n)
      && ts.isPropertyAccessExpression(n.expression)
      && ts.isIdentifier(n.expression.expression)
      && n.expression.expression.text === 'wc');
    const wcMethods = wcCalls.flatMap((c) => (ts.isPropertyAccessExpression(c.expression) ? [c.expression.name.text] : []));
    expect([...new Set(wcMethods)]).toEqual(['isDestroyed']);
  });

  it('effects 六个闭包：键序 / 闭包体精确 / 字面量外无第二份宿主映射', () => {
    const runMethod = methodNamed('runWebContextMenuAction');
    const execCalls = callExpressionsIn(runMethod, 'executeWebContextMenuAction');
    expect(execCalls).toHaveLength(1);
    const execCall = execCalls[0];
    if (!execCall) throw new Error('缺少 executeWebContextMenuAction 调用');
    const literal = execCall.arguments[3];
    expect(literal !== undefined && ts.isObjectLiteralExpression(literal)).toBe(true);
    if (!literal || !ts.isObjectLiteralExpression(literal)) throw new Error('effects 不是对象字面量');

    const props = literal.properties.map((p) => {
      if (!ts.isPropertyAssignment(p)) throw new Error(`effects 含非 PropertyAssignment：${ts.SyntaxKind[p.kind]}`);
      return p.name.getText(SERVICE_SF);
    });
    expect(props).toEqual([
      'openNewTab', 'openExternal', 'writeClipboard', 'devtoolsMode', 'markDevtoolsOpen', 'logOpenExternal',
    ]);

    // 闭包体 = 「callee + 实参」的可读真源：错调宿主方法 / 忽略实参 / 语句对调都会红。
    // 用 token 序列比对而非 norm（空白折叠）：否则 'open  link external' 这种字面量内
    // 双空格会被折成同一个字符串而漏判（契约 415 复核）。
    const bodies = literal.properties.map((p) => {
      if (!ts.isPropertyAssignment(p)) throw new Error('effects 含非 PropertyAssignment');
      return tokenTexts(p.initializer.getText(SERVICE_SF));
    });
    expect(bodies).toEqual([
      '(url) => { this.newTab(g, url); }',
      '(url) => { void shell.openExternal(url); }',
      '(text) => { void clipboard.writeText(text); }',
      '() => this.cfg().devtoolsMode',
      '() => { tab.devtoolsOpen = true; this.pushState(g); }',
      "() => { log.info('web.ctxmenu', 'open link external', { sessionId: g.sessionId, tabId: tab.id }); }",
    ].map(tokenTexts));

    // 字面量之外不得出现第二份宿主映射（挡住「effects 只是装饰、真正执行另有 switch」）。
    const runBody = runMethod.body;
    if (!runBody || !ts.isBlock(runBody)) throw new Error('runWebContextMenuAction 缺少块体');
    const leaks: string[] = [];
    const visit = (n: ts.Node): void => {
      if (n === literal) return; // 整个 effects 字面量子树跳过
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const access = n.expression;
        const receiver = access.expression.getText(SERVICE_SF);
        if (['shell', 'clipboard', 'log'].includes(receiver)) leaks.push(`${receiver}.${access.name.text}`);
        if (receiver === 'this' && ['newTab', 'pushState', 'cfg'].includes(access.name.text)) leaks.push(`this.${access.name.text}`);
      }
      if (ts.isPropertyAccessExpression(n) && n.name.text === 'devtoolsOpen') leaks.push('tab.devtoolsOpen');
      ts.forEachChild(n, visit);
    };
    visit(runBody);
    expect(leaks).toEqual([]);
  });

  it('effects 闭包比对口径自检：字面量内空白判红、纯排版差异判绿', () => {
    const base = tokenTexts("log.info('web.ctxmenu', 'open link external', { sessionId: g.sessionId })");
    expect(tokenTexts("log.info('web.ctxmenu', 'open  link external', { sessionId: g.sessionId })")).not.toEqual(base);
    expect(tokenTexts("log.info('web.ctxmenu', 'open\tlink external', { sessionId: g.sessionId })")).not.toEqual(base);
    // 反向：括号 / 逗号周围的排版空白不是行为，不能误报。
    expect(tokenTexts('clipboard.writeText( text )')).toEqual(tokenTexts('clipboard.writeText(text)'));
  });

  it('动作全集与类型声明同源：每个 action 至少产出于一种形态', () => {
    const forms: WebContextMenuInput[] = [
      input(),
      input({ linkURL: 'https://example.com' }),
      input({ mediaType: 'image', srcURL: 'https://example.com/x.png' }),
      input({ mediaType: 'video', srcURL: 'https://example.com/v.mp4' }),
      input({ isEditable: true }),
      input({ hasSelection: true }),
    ];
    const emitted = new Set<string>();
    for (const form of forms) {
      for (const e of buildWebContextMenuEntries(form)) if (e !== 'separator') emitted.add(e.action);
    }
    expect([...emitted].sort()).toEqual([...WEB_CONTEXT_MENU_ACTIONS].sort());
  });
});

describe('纯模块零 Electron 依赖（静态源 AST）', () => {
  const src = readFileSync(new URL('./webContextMenu.ts', import.meta.url), 'utf8');
  const sf = ts.createSourceFile('webContextMenu.ts', src, ts.ScriptTarget.Latest, true);

  it("webContextMenu.ts 无 electron import / require('electron')", () => {
    const electronImports = collect(sf, (n): n is ts.ImportDeclaration =>
      ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text === 'electron');
    expect(electronImports).toEqual([]);
    const electronRequires = collect(sf, (n): n is ts.CallExpression =>
      ts.isCallExpression(n)
      && ts.isIdentifier(n.expression)
      && n.expression.text === 'require'
      && n.arguments.some((a) => ts.isStringLiteral(a) && a.text === 'electron'));
    expect(electronRequires).toEqual([]);
  });
});

/**
 * 契约 415 端到端：导航日志地址脱敏。
 *
 * 右键菜单自身只记动作摘要（不含 URL），但「在新页签打开」会复用
 * `newTab` → `loadTabUrl` → `did-finish-load` 的既有导航链，那条链路上
 * `web.tab` / `web.nav` / `web.pop` 都记 URL。地址可能携带 SSO token，
 * 故必须在落盘前过数据出口真源 `redactUrlForTool`（敏感 query 打码、
 * hash 剥除）。本守卫用 TS AST 扫 WebBrowserService 的全部 `log.*` 调用：
 * 对象字面量里名为 `url` / `target` 的字段，其值必须是 `redactUrlForTool(...)`；
 * 简写属性（`{ sessionId, url }`）同样判红 —— 那正是回归时的写法。
 *
 * 属性名必须先归一化再比较：`'target': …` / `['target']: …` 与 `target: …`
 * 是同一个字段，直接拿 getText() 比对会把前两者当成「不是 url/target」跳过
 * （契约 415 复核的 bypass）。无法静态求值的计算属性名一律 fail-closed。
 */
function scanNavLogRedaction(sf: ts.SourceFile): { violations: string[]; seen: string[] } {
  const LOG_METHODS = new Set(['info', 'warn', 'debug', 'error']);
  const violations: string[] = [];
  const seen: string[] = [];
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      // 同时覆盖 log.info(...) 与 log['info'](...)：元素访问是另一条等价写法。
      let method: string | null = null;
      let receiver: ts.Node | undefined;
      if (ts.isPropertyAccessExpression(callee)) {
        method = callee.name.text;
        receiver = callee.expression;
      } else if (ts.isElementAccessExpression(callee)) {
        const key = callee.argumentExpression;
        if (ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) method = key.text;
        receiver = callee.expression;
      }
      const isLogCall = method !== null
        && LOG_METHODS.has(method)
        && receiver !== undefined
        && ts.isIdentifier(receiver)
        && receiver.text === 'log';
      if (isLogCall) {
        for (const arg of node.arguments) {
          if (!ts.isObjectLiteralExpression(arg)) continue;
          for (const prop of arg.properties) {
            // 简写属性（{ sessionId, url }）没有 initializer，等价于裸透传 → 直接判红。
            if (ts.isShorthandPropertyAssignment(prop)) {
              const name = normalizePropName(prop.name);
              if (name === 'url' || name === 'target') {
                seen.push(name);
                violations.push(`${name}（简写透传）@${lineOf(prop)}`);
              }
              continue;
            }
            if (!ts.isPropertyAssignment(prop)) continue;
            const name = normalizePropName(prop.name);
            if (name === null) {
              // [expr]: … 静态判不出字段名（可能就是 url/target），不能默认放行。
              violations.push(`无法静态求值的属性名 ${prop.name.getText(sf)} @${lineOf(prop)}`);
              continue;
            }
            if (name !== 'url' && name !== 'target') continue;
            seen.push(name);
            const init = prop.initializer;
            const wrapped = ts.isCallExpression(init) && init.expression.getText(sf) === 'redactUrlForTool';
            if (!wrapped) violations.push(`${name}: ${init.getText(sf)} @${lineOf(prop)}`);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { violations, seen };
}

describe('契约 415 端到端：导航日志地址脱敏（静态源）', () => {
  it('所有 log 调用的 url/target 字段都经 redactUrlForTool 出口', () => {
    const src = readFileSync(new URL('./WebBrowserService.ts', import.meta.url), 'utf8');
    const sf = ts.createSourceFile('WebBrowserService.ts', src, ts.ScriptTarget.Latest, true);
    const { violations, seen } = scanNavLogRedaction(sf);

    expect(violations).toEqual([]);
    // 防「守卫真空」：扫描面必须真的覆盖到两类字段（日志被改名/删除时这里会先红）。
    expect(seen).toContain('url');
    expect(seen).toContain('target');
  });

  it('守卫可失败性自检：引号 / 计算属性名 / 元素访问同样判红，redact 包裹仍判绿', () => {
    const bad = ts.createSourceFile('bad.ts', [
      "log.info('s', 'm', { 'target': target });",
      "log.info('s', 'm', { ['target']: target });",
      "log.info('s', 'm', { 'url': wc.getURL() });",
      "log.warn('s', 'm', { sessionId, target });",
      "log['debug']('s', 'm', { url });",
      "log.info('s', 'm', { [field]: target });",
    ].join('\n'), ts.ScriptTarget.Latest, true);
    const badResult = scanNavLogRedaction(bad);
    expect(badResult.violations).toHaveLength(6);
    expect(badResult.seen).toEqual(['target', 'target', 'url', 'target', 'url']);

    const good = ts.createSourceFile('good.ts', [
      "log.info('s', 'm', { 'target': redactUrlForTool(target), ['url']: redactUrlForTool(wc.getURL()) });",
      "log['warn']('s', 'm', { target: redactUrlForTool(d.target) });",
    ].join('\n'), ts.ScriptTarget.Latest, true);
    expect(scanNavLogRedaction(good).violations).toEqual([]);
  });
});

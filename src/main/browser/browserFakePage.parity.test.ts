/**
 * 共享 Page 替身（`__fixtures__/fakePage.ts`）的 parity + 行为守卫（契约 204）。
 *
 * 替身存在的理由：把 5 处手抄 FakePage 收敛成一份（S0c）。但一份**没有校验**的
 * 替身只是把漂移源从 5 个变成 1 个 —— 真实 `Page` 加成员、或替身悄悄少一个方法时
 * 没有任何机制提醒。三道守卫：
 *
 * 1. **编译期**（夹具内 `FakePageParity` / `RealPageContextParity` / `FakeCdpSessionParity`
 *    / `CannedCdpMethodParity`）：`FakePage` 必须可赋值给
 *    `Pick<Page, on|off|once|mainFrame|waitForLoadState|isClosed|evaluate|url|title|close|setInputFiles|getByText>`；
 *    `context()` 的返回窄面与 CDP 会话窄面另有断言。变异验证：删掉 `waitForLoadState`
 *    → `tsc` 报 TS2344（上一轮）；本轮删 `viewportSize` → 扫描用例点名
 *    `browserScreencast.ts, screenshot.ts`。
 * 2. **运行期成员表**（本文件）：手维护的那份 Pick 面一个不缺 + 属性成员存在。
 * 3. **真实消费面扫描**（本文件，契约 204 的正题）：用 TypeScript **类型检查器**扫
 *    `src/main/browser` 与 `src/main/webbrowser` 的全部产品 ts（排除 test/fixture），
 *    凡是接收者类型为 `Page` 的属性访问，成员都必须在替身上。类型判定而非正则，才能
 *    覆盖别名（`np` / `p` / `this.page` / `ref.page`）、换行链（`page\n  .$eval(…)`）
 *    与晚出现的消费面（`pageRuntime` / `screenshot` / `actionPreview` / `browserScreencast`
 *    / `domQuiet` / `probePage` / `snapshotWire`）。**并配反例自检**：同一台扫描器在合成
 *    源里读到替身没有的成员（`tap` / `dragAndDrop`）必须报出来，否则扫描器本身是瞎的。
 *
 * 每条用例注释里写明「改坏哪里会红」（契约 203）——「全绿」本身不是完成证据。
 */

import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { FakeDialog, FakePage, fakeCdpSession } from './__fixtures__/fakePage';

/** spec §7.2 的 Page 公开面（`listenerCount` 不在内：真实 Page 类型未声明，见夹具注释）。
 *  只列**函数**成员；`mouse` / `keyboard` 这类属性成员见 `PARITY_PROPERTIES`。
 *  `context` 也在这里：它虽不进编译期 Pick（真实返回全宽 BrowserContext，见夹具注释），
 *  但已是真实消费面（`pageRuntime` / `browserScreencast`），必须被运行期表盯着。 */
const PARITY_MEMBERS = [
  'on',
  'off',
  'once',
  'mainFrame',
  'waitForLoadState',
  'isClosed',
  'evaluate',
  'url',
  'title',
  'close',
  'setInputFiles',
  'getByText',
  'context',
  'route',
  'unroute',
] as const;

/** 真实消费面里以**属性**（非函数）形式使用的成员：存在即可，不能是 undefined。 */
const PARITY_PROPERTIES = ['mouse', 'keyboard'] as const;

// ------------------------------------------------------------ 真实消费面扫描器

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SCAN_ROOTS = ['src/main/browser', 'src/main/webbrowser'] as const;

/** 产品 ts：排除 `*.test.ts` / `*.spec.ts` / `*.d.ts` 与 `__fixtures__` 目录。 */
function isProductTs(name: string): boolean {
  return (
    /\.tsx?$/.test(name) &&
    !/\.(test|spec)\.tsx?$/.test(name) &&
    !name.endsWith('.d.ts')
  );
}

function listProductTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__fixtures__' || entry.name === 'node_modules') continue;
      listProductTs(abs, out);
    } else if (isProductTs(entry.name)) {
      out.push(abs);
    }
  }
  return out;
}

const SCAN_FILES = SCAN_ROOTS.flatMap((root) => listProductTs(join(REPO_ROOT, root))).sort();

/** 反例自检用的合成源：不在磁盘上，只作为额外 rootName 注入同一个 TS program。
 *  故意同时用三种写法，证明扫描器对它们都成立：别名 `np`、换行链、直接调用。 */
const PROBE_FILE = join(REPO_ROOT, 'src/main/browser/__parityProbe__.ts');
const PROBE_TEXT = `import type { Page } from 'playwright-core';

declare const ctx: { newPage(): Promise<Page> };
declare const page: Page;

export async function probe(): Promise<void> {
  const np = await ctx.newPage();
  await np.tap('#alias');
  await page
    .dragAndDrop('#from', '#to');
  await page.url();
}
`;

/** 归一化路径键：Windows 下 TS 与 node 的斜杠/大小写口径可能不同。 */
function pathKey(fileName: string): string {
  const normalized = fileName.replace(/\\/g, '/');
  return ts.sys.useCaseSensitiveFileNames ? normalized : normalized.toLowerCase();
}

/** 只建一次 program（约 2s：58 个产品 ts + 其依赖 + 合成反例源）。 */
let cachedProgram: ts.Program | undefined;

function scanProgram(): ts.Program {
  if (cachedProgram) return cachedProgram;
  const configPath = join(REPO_ROOT, 'tsconfig.node.json');
  const config = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  });
  if (!config) throw new Error(`读不到 ${configPath}`);
  const options: ts.CompilerOptions = {
    ...config.options,
    // `paths`（`@shared/*`）在没有 baseUrl 时相对 **configFilePath** 解析：直接 createProgram
    // 必须显式带上，否则解析基准会退化成 cwd（换工作目录跑测试就会解析失败）。
    configFilePath: configPath,
    noEmit: true,
    composite: false,
    incremental: false,
  };
  const host = ts.createCompilerHost(options, true);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  const originalFileExists = host.fileExists.bind(host);
  const originalReadFile = host.readFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) =>
    pathKey(fileName) === pathKey(PROBE_FILE)
      ? ts.createSourceFile(fileName, PROBE_TEXT, languageVersion, true)
      : originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
  host.fileExists = (fileName) => pathKey(fileName) === pathKey(PROBE_FILE) || originalFileExists(fileName);
  host.readFile = (fileName) =>
    pathKey(fileName) === pathKey(PROBE_FILE) ? PROBE_TEXT : originalReadFile(fileName);
  cachedProgram = ts.createProgram({
    rootNames: [...SCAN_FILES, PROBE_FILE],
    options,
    host,
  });
  return cachedProgram;
}

/** 接收者是不是 `Page`（含 `Page | undefined` 这类联合：任一成分是 Page 即算）。 */
function isPageType(type: ts.Type): boolean {
  const parts = type.isUnion() ? type.types : [type];
  return parts.some(
    (part) => part.getSymbol()?.getName() === 'Page' || part.aliasSymbol?.getName() === 'Page',
  );
}

interface PageUsage {
  /** 是否被**直接调用**（`page.x(...)`）——调用面必须是函数。 */
  called: boolean;
  count: number;
  /** 出现位置（相对仓库根，便于失败时点名）。 */
  files: Set<string>;
}

/**
 * 扫描给定文件里所有「接收者类型为 Page」的属性访问。
 *
 * 为什么用类型检查器而不是正则：正则在 `page.` 上只能覆盖一种写法，别名（`np.goto`）、
 * 换行链（`page\n  .$eval`）、`this.page` / `ref.page`（带 `undefined` 收窄）全部漏掉
 * —— 而这些正是本轮新增消费面的主要写法。
 */
function scanPageUsage(program: ts.Program, fileNames: readonly string[]): Map<string, PageUsage> {
  const checker = program.getTypeChecker();
  const byPath = new Map(program.getSourceFiles().map((sf) => [pathKey(sf.fileName), sf]));
  const usage = new Map<string, PageUsage>();
  for (const fileName of fileNames) {
    const sourceFile = byPath.get(pathKey(fileName));
    if (!sourceFile) throw new Error(`扫描目标没被 TS program 收录：${fileName}`);
    const visit = (node: ts.Node): void => {
      if (
        ts.isPropertyAccessExpression(node) &&
        isPageType(checker.getTypeAtLocation(node.expression))
      ) {
        const member = node.name.text;
        const hit = usage.get(member) ?? { called: false, count: 0, files: new Set<string>() };
        hit.count += 1;
        hit.files.add(relative(REPO_ROOT, sourceFile.fileName).split(sep).join('/'));
        if (ts.isCallExpression(node.parent) && node.parent.expression === node) hit.called = true;
        usage.set(member, hit);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return usage;
}

/** 替身上真正缺的成员（`called` 的成员必须是函数，属性成员存在即可）。 */
function missingOnFakePage(usage: Map<string, PageUsage>): string[] {
  const surface = new FakePage('PARITY') as unknown as Record<string, unknown>;
  const missing: string[] = [];
  for (const [member, hit] of usage) {
    const value = surface[member];
    if (value === undefined) {
      missing.push(`${member}（${[...hit.files].join(', ')}）`);
    } else if (hit.called && typeof value !== 'function') {
      missing.push(`${member} 被调用但替身上不是函数（${[...hit.files].join(', ')}）`);
    }
  }
  return missing;
}

/** 断言 Promise 在两个宏任务内仍未 settle —— 比 Promise.race 单微任务采样更严格，
 *  不会因被测 Promise 已立即完成而把「pending」误判为通过（契约 203）。 */
async function expectStillPending(promise: Promise<unknown>): Promise<void> {
  let settled = false;
  void promise.then(
    () => { settled = true; },
    () => { settled = true; },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settled).toBe(false);
}

describe('FakePage ↔ 真实 Page 公开面 parity', () => {
  it('公开面一个不缺（运行期成员表）', () => {
    // 改坏哪里会红：从夹具删掉任一成员（如 `setInputFiles` / `context`）→ 这里列出
    // missing；同时夹具内的编译期断言 FakePageParity 先报 TS2344。
    const page = new FakePage('P');
    const surface = page as unknown as Record<string, unknown>;
    const missing = PARITY_MEMBERS.filter((m) => typeof surface[m] !== 'function');
    expect(missing, `替身缺这些 Page 公开成员：${missing.join(', ')}`).toEqual([]);
    const missingProps = PARITY_PROPERTIES.filter((m) => surface[m] === undefined);
    expect(missingProps, `替身缺这些 Page 属性成员：${missingProps.join(', ')}`).toEqual([]);
  });

  it('真实消费面扫描：src/main/browser + src/main/webbrowser 全部产品 ts 的 page 成员都在替身上', () => {
    // 改坏哪里会红：①替身漏掉任何真实消费方法（如 `viewportSize` / `$eval` / `goto`）→
    // missing 列出成员并点名文件；②把扫描收窄回「4 个文件」或换成只认 `page.` 的正则 →
    // 下面的覆盖面自陈（文件清单 + 成员出处）先红，不会静默退化成假绿。
    const program = scanProgram();
    const usage = scanPageUsage(program, SCAN_FILES);
    const missing = missingOnFakePage(usage);
    expect(missing, `替身缺真实消费成员：\n${missing.join('\n')}`).toEqual([]);

    // 覆盖面自陈（契约 205）：扫了多少文件、哪些目录、命中多少成员。
    const scanned = SCAN_FILES.map((f) => relative(REPO_ROOT, f).split(sep).join('/'));
    const MUST_SCAN = [
      // 本轮之前只覆盖这 4 个；它们必须继续在扫描集里（防回退）。
      'src/main/browser/BrowserService.ts',
      'src/main/browser/pageTools.ts',
      'src/main/browser/actionScope.ts',
      'src/main/browser/navProbe.ts',
      // 本轮新增覆盖的消费面：任一从扫描集里消失，本条先红。
      'src/main/browser/pageRuntime.ts',
      'src/main/browser/screenshot.ts',
      'src/main/browser/actionPreview.ts',
      'src/main/browser/browserScreencast.ts',
      'src/main/browser/domQuiet.ts',
      'src/main/browser/probePage.ts',
      'src/main/browser/snapshotWire.ts',
      'src/main/browser/actionOverlay.ts',
      'src/main/browser/remoteInput.ts',
    ];
    expect(scanned).toEqual(expect.arrayContaining(MUST_SCAN));
    // 第二个根目录必须真的参与（webbrowser 目前没有 Page 消费，但根目录不能被摘掉）。
    expect(scanned.filter((f) => f.startsWith('src/main/webbrowser/')).length).toBeGreaterThanOrEqual(10);
    expect(scanned.length).toBeGreaterThanOrEqual(40);
    expect(usage.size, `扫描只命中 ${usage.size} 个成员，扫描器可能已失效`).toBeGreaterThanOrEqual(24);

    // 成员 → 出处：证明「新消费面真的被读到」，且别名与换行链没有回退。
    const filesUsing = (member: string): string[] => [...(usage.get(member)?.files ?? [])];
    expect(filesUsing('context')).toEqual(
      expect.arrayContaining(['src/main/browser/pageRuntime.ts', 'src/main/browser/browserScreencast.ts']),
    );
    expect(filesUsing('viewportSize')).toEqual(
      expect.arrayContaining(['src/main/browser/screenshot.ts', 'src/main/browser/browserScreencast.ts']),
    );
    expect(filesUsing('screenshot')).toContain('src/main/browser/screenshot.ts');
    expect(filesUsing('evaluate')).toContain('src/main/browser/domQuiet.ts');
    expect(filesUsing('title')).toContain('src/main/browser/actionPreview.ts');
    expect(filesUsing('url')).toContain('src/main/browser/snapshotWire.ts');
    expect(filesUsing('once')).toContain('src/main/browser/browserScreencast.ts');
    expect(filesUsing('mouse')).toContain('src/main/browser/remoteInput.ts');
    // 换行链：probePage 的 `page\n  .$eval(...)` 只能靠 AST 读到（旧正则漏）。
    expect(filesUsing('$eval')).toContain('src/main/browser/probePage.ts');
    // 别名：`np.goto`（pageTools 的 new_page）与 `p.isClosed`（probePage 的 for-of）。
    expect(filesUsing('goto')).toContain('src/main/browser/pageTools.ts');
    expect(filesUsing('isClosed')).toContain('src/main/browser/probePage.ts');
  });

  it('反例自检：合成源里新增消费面（别名 / 换行链）缺失必须判红', () => {
    // 改坏哪里会红（这是守卫自己的守卫）：①扫描器退化成只认 `page.` 正则 → `tap` 仍能
    // 命中（直接调用），但 `np.tap` 漏掉 → 'tap' 出处断言红；②扫描器不读换行链 →
    // `dragAndDrop` 消失 → 断言红；③扫描器恒返回空 → 上面三条 arrayContaining 全红。
    // 同时 `url` 是替身**有**的成员，必须不在 missing 里 —— 证明反例不是「一律报缺」。
    const usage = scanPageUsage(scanProgram(), [PROBE_FILE]);
    expect([...usage.keys()]).toEqual(expect.arrayContaining(['tap', 'dragAndDrop', 'url']));
    const missing = missingOnFakePage(usage);
    expect(missing.join('\n')).toContain('tap');
    expect(missing.join('\n')).toContain('dragAndDrop');
    expect(missing.join('\n')).not.toContain('url');
  });

  it('listenerCount 是替身额外提供的能力（Page 类型未声明，但泄漏断言需要它）', () => {
    // 改坏哪里会红：删掉 listenerCount → S2/S3 的「监听必摘除」断言失去判据
    // （只能用「console.error 未被调用」这类恒真判据，契约 203 明令禁止）。
    const page = new FakePage('P');
    expect(page.listenerCount('close')).toBe(0);
    page.on('close', () => undefined);
    expect(page.listenerCount('close')).toBe(1);
  });
});

describe('FakePage 默认返回值（迁移时逐个对齐原手抄件，契约 204）', () => {
  it('默认：about:blank / `${tag}-title` / 未关闭 / evaluate undefined / $eval null', async () => {
    // 改坏哪里会红：把 evaluate 默认改成 `true`（Builtin 语义）→ Everyday/Sessions/
    // CdpApp 的快照降级链与导航探针用例从「未命中」变成「命中」，假通过。
    const page = new FakePage('P1');
    expect(page.url()).toBe('about:blank');
    expect(page.isClosed()).toBe(false);
    expect(page.closeCalls).toBe(0);
    expect(page.gotoCalls).toEqual([]);
    expect(await page.title()).toBe('P1-title');
    expect(await page.evaluate()).toBeUndefined();
    expect(await page.$eval()).toBeNull();
    expect((await page.screenshot()).toString()).toBe('jpeg-bytes');
    expect(page.context()).toBeUndefined();
    expect(page.viewportSize()).toEqual({ width: 1280, height: 800 });
  });

  it('title/url 可覆盖（写动作 settle 用例的 `t` / 应用页的 file:// 链接）', async () => {
    // 改坏哪里会红：忽略 options.title/options.url → 各文件里对 `-title`、file:// 的断言失配。
    const page = new FakePage('X', { title: 't', url: 'file:///myapp/index.html' });
    expect(await page.title()).toBe('t');
    expect(page.url()).toBe('file:///myapp/index.html');
  });

  it("goto='record' 只记录不改 currentUrl；'navigate' 同步更新", async () => {
    // 改坏哪里会红：把默认改成 'navigate' → Everyday「用户标签绝不被导航」用例的
    // url 判据失真（它断言用户页 url 不变）；反之把 'navigate' 档改回只记录 →
    // Sessions/CdpApp 的 getState().pageUrl、list_pages url 断言全红。
    const record = new FakePage('R', { url: 'https://r.example/' });
    await record.goto('https://next.example/');
    expect(record.gotoCalls).toEqual(['https://next.example/']);
    expect(record.url()).toBe('https://r.example/');

    const nav = new FakePage('N', { url: 'https://n.example/', goto: 'navigate' });
    await nav.goto('https://next.example/');
    expect(nav.gotoCalls).toEqual(['https://next.example/']);
    expect(nav.url()).toBe('https://next.example/');
  });

  it("goto='hang' 记录 URL 后永不 settle（内置宿主丢 lifecycleEvent 场景）", async () => {
    // 改坏哪里会红：'hang' 档改为立即 resolve → Builtin 的「goto 永不 settle 时经
    // 文档就绪探针收口」两条回归用例失去触发条件（变成普通 goto，恒真）。
    const page = new FakePage('H', { goto: 'hang' });
    await expectStillPending(page.goto('https://slow.example/'));
    expect(page.gotoCalls).toEqual(['https://slow.example/']);
  });

  it('waitForNavigation 永不 settle（waitAfterAction 监听窗口自然超时放行）', async () => {
    // 改坏哪里会红：改为 resolve → 写动作会立刻「跟随到导航」，settle 用例的回执
    // 与 evaluate 调用次数都变（旧手抄件恒 pending 的语义丢失）。
    const page = new FakePage('W');
    await expectStillPending(page.waitForNavigation());
  });

  it('evaluate 记录调用参数并返回注入值（原 vi.fn 断言的等价面）', async () => {
    // 改坏哪里会红：不记录 evaluateCalls → BrowserService.test.ts 的 settle 探针
    // 断言（首个脚本含 MutationObserver、恰好调用一次）失去判据。
    const page = new FakePage('E', {
      evaluate: async (pageFunction) =>
        typeof pageFunction === 'string' && pageFunction.includes('MutationObserver') ? 'quiet' : 'other',
    });
    expect(await page.evaluate('new MutationObserver(() => {})')).toBe('quiet');
    expect(page.evaluateCalls).toHaveLength(1);
    expect(page.evaluateCalls[0]?.pageFunction).toContain('MutationObserver');
  });
});

describe('FakePage 事件通道（emit* 全部真实派发，不靠 stub）', () => {
  it('emitClose 置 closed 并派发；close() 另计 closeCalls；off 后不再派发', async () => {
    // 改坏哪里会红：①emitClose 里给 closeCalls++ → 「外部关页不计主动 close」断言红
    // （CdpApp 的 closeCalls===0 判据同源）；②off 变 no-op（原 Everyday 手抄件就是
    // 空实现）→ listenerCount 归零断言红，S2 的「监听必摘除」将失去判别力。
    const page = new FakePage('P');
    const seen: string[] = [];
    const onClose = (): void => {
      seen.push('close');
    };
    page.on('close', onClose);
    expect(page.listenerCount('close')).toBe(1);

    page.emitClose();
    expect(page.closed).toBe(true);
    expect(seen).toEqual(['close']);
    expect(page.closeCalls).toBe(0);

    page.off('close', onClose);
    expect(page.listenerCount('close')).toBe(0);

    const reopened = new FakePage('Q');
    reopened.on('close', onClose);
    await reopened.close();
    expect(reopened.closed).toBe(true);
    expect(reopened.closeCalls).toBe(1);
    expect(seen).toEqual(['close', 'close']);
  });

  it('emitNavigate 更新 currentUrl 并派发主 frame（与 mainFrame() 同一引用）', () => {
    // 改坏哪里会红：派发时另造 frame 对象 → S2 的「只认主 frame 导航」判据
    // （`frame === page.mainFrame()`）恒假，主 frame 导航被静默丢弃。
    const page = new FakePage('P', { url: 'https://a.example/' });
    const frames: unknown[] = [];
    page.on('framenavigated', (frame: unknown) => frames.push(frame));

    page.emitNavigate('https://b.example/');
    expect(page.url()).toBe('https://b.example/');
    expect(frames).toHaveLength(1);
    expect(frames[0]).toBe(page.mainFrame());
    expect((frames[0] as { url: () => string }).url()).toBe('https://b.example/');
  });

  it('emitPopup 派发弹出页；默认新建独立页（tag 派生 -popup）', () => {
    // 改坏哪里会红：emitPopup 不派发（只 return）→ S2 的 popup 绑定用例永远拿不到
    // 事件；默认页 tag 不派生 → 「只绑第一个」用例无法区分 opener 与 popup。
    const opener = new FakePage('opener');
    const got: FakePage[] = [];
    opener.on('popup', (p: FakePage) => got.push(p));

    const popup = opener.emitPopup();
    expect(got).toEqual([popup]);
    expect(popup).not.toBe(opener);
    expect(popup.tag).toBe('opener-popup');
    expect(popup.url()).toBe('about:blank');
  });

  it('emitDialog 派发 dialog；只读 type 时不触发 message（调用计数可断言）', async () => {
    // 改坏哪里会红：派发前预读 message（或 emit 里记 message）→ messageCalls 归零
    // 断言红（S2 的 dialog-no-message 判据：只记 type，不把页面文案带进日志）。
    const page = new FakePage('P');
    const dialogs: FakeDialog[] = [];
    page.on('dialog', (d: FakeDialog) => dialogs.push(d));

    const dialog = page.emitDialog('confirm', '确定吗');
    expect(dialogs).toEqual([dialog]);
    expect(dialog.type()).toBe('confirm');
    expect(dialog.typeCalls).toBe(1);
    expect(dialog.messageCalls).toBe(0);

    await dialog.dismiss();
    expect(dialog.dismissCalls).toBe(1);
    expect(dialog.acceptCalls).toBe(0);

    expect(dialog.message()).toBe('确定吗');
    expect(dialog.messageCalls).toBe(1);
    await dialog.accept('输入值');
    expect(dialog.acceptedTexts).toEqual(['输入值']);
  });

  it('once 只派发一次（真实 EventEmitter 语义）', () => {
    // 改坏哪里会红：once 退化成 on → 第二次 emit 仍回调，计数变 2。
    const page = new FakePage('P');
    let calls = 0;
    page.once('close', () => {
      calls++;
    });
    page.emitClose();
    page.emitClose();
    expect(calls).toBe(1);
    expect(page.listenerCount('close')).toBe(0);
  });
});

describe('FakePage getByText 消费面', () => {
  it('first().scrollIntoViewIfNeeded：命中 resolve、未命中 reject 且都记录', async () => {
    // 改坏哪里会红：getByText 恒成功 → 负例红；恒 reject/不记录 → 正例或调用记录红。
    const page = new FakePage('T', { text: 'Hello browser world' });
    await expect(
      page.getByText('browser', { exact: false }).first().scrollIntoViewIfNeeded(),
    ).resolves.toBeUndefined();
    await expect(
      page.getByText('missing', { exact: false }).first().scrollIntoViewIfNeeded(),
    ).rejects.toThrow('did not resolve');

    expect(page.scrollToTextCalls).toEqual([
      { text: 'browser', exact: false },
      { text: 'missing', exact: false },
    ]);
  });
});

describe('fakeCdpSession 罐装数据', () => {
  it('AX/DOM/FrameTree/screenshot/resolveNode/targetInfo 全按 tag 派生', async () => {
    // 改坏哪里会红：按钮名或 loaderId 不派生 tag → Sessions/CdpApp 的「两会话 uid
    // 分桶互不串扰」用例（P1-btn / P2-btn）无法区分页面，跨桶串扰变成假绿。
    const cdp = fakeCdpSession({ tag: 'T9' });

    const ax = (await cdp.send('Accessibility.getFullAXTree')) as {
      nodes: Array<{ role: { value: string }; name: { value: string } }>;
    };
    expect(ax.nodes.map((n) => n.role.value)).toEqual(['RootWebArea', 'button']);
    expect(ax.nodes[1]!.name.value).toBe('T9-btn');

    const dom = (await cdp.send('DOM.getDocument')) as { root: { children: Array<{ backendNodeId: number }> } };
    expect(dom.root.children[0]!.backendNodeId).toBe(10);

    const tree = (await cdp.send('Page.getFrameTree')) as { frameTree: { frame: { id: string; loaderId: string } } };
    expect(tree.frameTree.frame).toEqual({ id: 'F1', loaderId: 'L-T9' });

    const shot = (await cdp.send('Page.captureScreenshot')) as { data: string };
    expect(Buffer.from(shot.data, 'base64').toString()).toBe('cdp-jpeg-bytes');

    expect(await cdp.send('DOM.resolveNode')).toEqual({ object: { objectId: 'obj-T9' } });
    expect(await cdp.send('Target.getTargetInfo')).toEqual({ targetInfo: { targetId: 'T9' } });
  });

  it('未列出的方法回 {}（与原手抄件 default 分支一致），detach 可 await 且真实计数', async () => {
    // 改坏哪里会红：default 分支改为 throw → BrowserService 的宽松 CDP 调用链
    // （如 Runtime.releaseObject 的 fire-and-forget）会在用例里炸成未处理拒绝；
    // detach 不计数 → 主线程的「断连必须 detach」集成断言失去判据（只能证明没抛错）。
    const cdp = fakeCdpSession({ tag: 'Z' });
    expect(await cdp.send('Runtime.releaseObject', { objectId: 'x' })).toEqual({});
    expect(cdp.detachCalls).toBe(0);
    await expect(cdp.detach()).resolves.toBeUndefined();
    expect(cdp.detachCalls).toBe(1);
  });

  it('on/off/once 按真实窄面工作（screencastFrame 推帧 + detach 派发 close）', async () => {
    // 改坏哪里会红：①on 不登记监听 → screencast 用例推帧收不到（browserScreencast 的
    // 帧链只能靠 send 断言）；②once 退化成 on → close 回调计数变 2；③detach 不派发
    // close → 与真实 CDPSession 语义分叉（types.d.ts:17749）。
    const cdp = fakeCdpSession({ tag: 'S1' });
    const frames: unknown[] = [];
    const onFrame = (frame: unknown): void => {
      frames.push(frame);
    };
    // 链式返回（运行期返回自身，类型面是真实 CDPSession —— 与 FakePage.on 同一手法）。
    expect(cdp.on('Page.screencastFrame', onFrame)).toBe(cdp);
    cdp.emit('Page.screencastFrame', { data: 'frame-1' });
    expect(frames).toEqual([{ data: 'frame-1' }]);
    expect(cdp.listenerCount('Page.screencastFrame')).toBe(1);

    cdp.off('Page.screencastFrame', onFrame);
    expect(cdp.listenerCount('Page.screencastFrame')).toBe(0);
    cdp.emit('Page.screencastFrame', { data: 'frame-2' });
    expect(frames).toHaveLength(1);

    let closeCalls = 0;
    cdp.once('close', () => {
      closeCalls++;
    });
    await cdp.detach();
    await cdp.detach();
    expect(cdp.detachCalls).toBe(2);
    expect(closeCalls).toBe(1);
    expect(cdp.listenerCount('close')).toBe(0);
  });
});

describe('FakePage 归属上下文与动作记录', () => {
  it('ctx 回填后 context() 可供 newCDPSession 复用（getPageCdp 路径）', async () => {
    // 改坏哪里会红：context() 恒返回 undefined → Sessions/CdpApp 的快照用例在
    // `page.context().newCDPSession` 处抛 TypeError（快照降级链被误触发）；
    // 工厂产物少了事件面 → 下方 typeof 断言红（CdpApp 手写 harness 的类型面只到
    // send/detach，事件面只能靠运行期这条兜住，见夹具 FakeCdp 注释）。
    const page = new FakePage('C');
    expect(page.context()).toBeUndefined();

    const ctx = { newCDPSession: (p: FakePage) => fakeCdpSession(p) };
    page.ctx = ctx;
    expect(page.context()).toBe(ctx);
    const cdp = await page.context()!.newCDPSession(page);
    expect(await cdp.send('Page.getFrameTree')).toMatchObject({
      frameTree: { frame: { loaderId: 'L-C' } },
    });

    // 窄面运行期兑现：真实产品代码走的就是 `page.context().newCDPSession(page).on(...)`
    // （browserScreencast.ts:143-149），替身这条路必须能 on/off/once + 计数 detach。
    const session = cdp as unknown as Record<string, unknown>;
    for (const member of ['on', 'off', 'once', 'detach']) {
      expect(typeof session[member], `context().newCDPSession() 产物缺 ${member}`).toBe('function');
    }
    expect(session.detachCalls).toBe(0);
    await cdp.detach();
    expect(session.detachCalls).toBe(1);
  });

  it('keyboard/click/upload/mouse 调用被记录（Builtin 的 force 断言靠 clickCalls）', async () => {
    // 改坏哪里会红：click 不记录 options → Builtin「后台 agent 页点击走 force」用例
    // 的 `clickCalls.at(-1)?.options?.force` 变 undefined；press 不记录 → 写动作
    // 的按键断言失去判据。
    const page = new FakePage('K');
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('x');
    await page.click('#b', { force: true });
    await page.setInputFiles('#f', ['/tmp/a.png']);
    await page.mouse.click(1, 2);
    await page.mouse.move(3, 4);
    await page.mouse.wheel(0, 10);
    await page.setViewportSize();
    await page.fill();

    expect(page.pressCalls).toEqual(['Enter']);
    expect(page.clickCalls).toEqual([{ selector: '#b', options: { force: true } }]);
    expect(page.uploadCalls).toEqual([{ selector: '#f', files: ['/tmp/a.png'] }]);
  });

  it('targetId 与 tag 同一标识（内置宿主按 targetId 映射 Page）', () => {
    // 改坏哪里会红：targetId 改成派生别的前缀 → Builtin 用例里 agentListTabs 的
    // targetId 与 CDP Target.getTargetInfo 对不上，映射恒失败。
    const page = new FakePage('builtin-wc-s1');
    expect(page.targetId).toBe(page.tag);
    expect(page.targetId).toBe('builtin-wc-s1');
  });
});

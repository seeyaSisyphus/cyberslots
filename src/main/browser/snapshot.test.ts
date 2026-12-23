/**
 * snapshot 纯函数层单测：uid 注册表（复用/稳定/prune）、缩进树渲染
 * （interestingOnly 提升、depth、target 子树、属性白名单、单值截断、
 * 总量硬上限 + page_info 提示）、敏感剥离判定、find 行级搜索（±3 行上下文 +
 * 命中区间祖先路径 path 行）。
 */

import { describe, expect, it } from 'vitest';

import {
  ATTR_WHITELIST,
  SNAPSHOT_TRUNCATED_HINT,
  UidRegistry,
  ancestorPath,
  findSubtreeByUid,
  hasRedundantStaticTextChildren,
  isInteresting,
  isPasswordField,
  renderSnapshot,
  searchSnapshot,
  type SnapNode,
} from './snapshot';

function node(partial: Partial<SnapNode> & { role: string }): SnapNode {
  return { name: '', attrs: {}, children: [], ...partial };
}

describe('UidRegistry', () => {
  it('同 key 复用同 uid，不同 key 递增分配', () => {
    const r = new UidRegistry();
    expect(r.getOrAssign('L1_10')).toBe(1);
    expect(r.getOrAssign('L1_11')).toBe(2);
    expect(r.getOrAssign('L1_10')).toBe(1); // 跨快照稳定
    expect(r.resolve(2)).toBe('L1_11');
  });

  it('prune 清理本轮未出现的节点，保留出现的', () => {
    const r = new UidRegistry();
    r.getOrAssign('L1_10');
    r.getOrAssign('L1_11');
    r.getOrAssign('L1_12');
    expect(r.prune(new Set(['L1_10', 'L1_12']))).toBe(1);
    expect(r.resolve(2)).toBeUndefined();
    expect(r.size).toBe(2);
    // 清理后 uid 不复用旧号（避免回指错位）。
    expect(r.getOrAssign('L1_99')).toBe(4);
  });

  it('clear 全清', () => {
    const r = new UidRegistry();
    r.getOrAssign('L1_10');
    r.clear();
    expect(r.size).toBe(0);
    expect(r.resolve(1)).toBeUndefined();
  });

  it('导出的 uid 身份可跨连接恢复，且 next 单调不复用旧号', () => {
    const first = new UidRegistry();
    const uid = first.getOrAssign('L1_10');
    first.setFingerprint(uid, { role: 'button', name: 'Save', inputType: undefined });
    const exported = first.exportEntries();
    const second = new UidRegistry();
    second.restoreEntries(exported);
    expect(second.getOrAssign('L1_10')).toBe(uid);
    expect(second.fingerprintOf(uid)).toMatchObject({ role: 'button', name: 'Save' });
    expect(second.getOrAssign('L1_11')).toBeGreaterThan(uid);
    second.restoreEntries([{ uid: 1, key: 'fake', fingerprint: { role: 'textbox', name: 'x', inputType: 'text' } }]);
    expect(second.resolve(1)).toBe('L1_10');
    expect(second.resolve(2)).toBe('L1_11');
  });

  it('页面重载后凭水位续号，旧 uid 绝不会分配给新节点', () => {
    const first = new UidRegistry();
    first.getOrAssign('L1_10');
    first.getOrAssign('L1_11');
    expect(first.exportNext()).toBe(3);
    const reloaded = new UidRegistry();
    reloaded.reserveNext(first.exportNext());
    expect(reloaded.resolve(1)).toBeUndefined();
    expect(reloaded.getOrAssign('L2_1')).toBe(3);
    expect(reloaded.getOrAssign('L2_2')).toBe(4);
    reloaded.reserveNext(2);
    expect(reloaded.exportNext()).toBe(5);
  });
});

describe('isPasswordField / isInteresting', () => {
  it('type=password 或 AX protected 命中', () => {
    expect(isPasswordField('password', undefined)).toBe(true);
    expect(isPasswordField('Password', undefined)).toBe(true);
    expect(isPasswordField(undefined, true)).toBe(true);
    expect(isPasswordField('text', undefined)).toBe(false);
    expect(isPasswordField(undefined, false)).toBe(false);
  });

  it('容器角色不 interesting；交互角色/有名节点 interesting', () => {
    expect(isInteresting(node({ role: 'generic' }))).toBe(false);
    expect(isInteresting(node({ role: 'none' }))).toBe(false);
    expect(isInteresting(node({ role: 'button' }))).toBe(true); // 无名也保留
    expect(isInteresting(node({ role: 'StaticText', name: '正文' }))).toBe(true);
    expect(isInteresting(node({ role: 'region' }))).toBe(false);
    expect(isInteresting(node({ role: 'region', attrs: { expanded: false } }))).toBe(false);
    expect(isInteresting(node({ role: 'region', attrs: { expanded: true } }))).toBe(true);
  });
});

describe('renderSnapshot', () => {
  const tree: SnapNode[] = [
    node({
      role: 'RootWebArea',
      name: '登录页',
      key: 'L1_1',
      children: [
        node({
          role: 'generic', // 非 interesting：不占行，子节点提升
          children: [
            node({ role: 'textbox', name: '账号', key: 'L1_10', attrs: { required: true, ignoredAxProp: 'x' } as SnapNode['attrs'] }),
            node({ role: 'textbox', name: '密码', key: 'L1_11', value: undefined }), // value 已剥离
            node({
              role: 'button',
              name: '提交"订单"\n换行',
              key: 'L1_12',
              attrs: { disabled: false, description: 'd'.repeat(150) },
            }),
          ],
        }),
      ],
    }),
  ];

  it('缩进树格式：uid=N role "name" attr=...，非 interesting 节点子级提升', () => {
    const r = new UidRegistry();
    const out = renderSnapshot(tree, r, { maxChars: 40_000, valueMaxChars: 100 });
    const lines = out.text.split('\n');
    expect(lines[0]).toBe('uid=1 RootWebArea "登录页"');
    // generic 不占行，textbox 直接在一级缩进。
    expect(lines[1]).toBe('  uid=2 textbox "账号" required=true');
    expect(lines[2]).toBe('  uid=3 textbox "密码"');
    expect(lines[3]).toContain('  uid=4 button "提交\\"订单\\"\\n换行"');
    expect(out.truncated).toBe(false);
  });

  it('属性白名单过滤 + 单值 100 字符截断', () => {
    const r = new UidRegistry();
    const out = renderSnapshot(tree, r, { maxChars: 40_000, valueMaxChars: 100 });
    expect(out.text).not.toContain('ignoredAxProp'); // 白名单外属性不下发
    expect(ATTR_WHITELIST.has('description')).toBe(true);
    const desc = out.text.split('\n').find((l) => l.includes('button'))!;
    expect(desc).toContain(`${'d'.repeat(100)}…`); // 单值截断
    expect(desc).not.toContain('d'.repeat(101));
    expect(desc).toContain('disabled=false');
  });

  it('uid 跨快照稳定（同 key 复用编号）', () => {
    const r = new UidRegistry();
    const a = renderSnapshot(tree, r, { maxChars: 40_000, valueMaxChars: 100 }).text;
    const b = renderSnapshot(tree, r, { maxChars: 40_000, valueMaxChars: 100 }).text;
    expect(b).toBe(a);
  });

  it('depth 限制渲染层级', () => {
    const r = new UidRegistry();
    const out = renderSnapshot(tree, r, { depth: 0, maxChars: 40_000, valueMaxChars: 100 });
    expect(out.text.split('\n')).toHaveLength(1);
    expect(out.renderedNodes).toBe(1);
  });

  it('target 只渲染 uid 子树；失效 uid 给重拍提示', () => {
    const r = new UidRegistry();
    renderSnapshot(tree, r, { maxChars: 40_000, valueMaxChars: 100 }); // 先分配
    const uid = r.getOrAssign('L1_10');
    const out = renderSnapshot(tree, r, { targetUid: uid, maxChars: 40_000, valueMaxChars: 100 });
    expect(out.text.split('\n')).toEqual([`uid=${uid} textbox "账号" required=true`]);

    const stale = renderSnapshot(tree, r, { targetUid: 999, maxChars: 40_000, valueMaxChars: 100 });
    expect(stale.text).toContain('stale');
  });

  it('findSubtreeByUid 命中与未命中', () => {
    const r = new UidRegistry();
    const uid = r.getOrAssign('L1_12');
    expect(findSubtreeByUid(tree, r, uid)?.role).toBe('button');
    expect(findSubtreeByUid(tree, r, 999)).toBeUndefined();
  });

  it('interestingOnly=false 时容器角色也占行', () => {
    const r = new UidRegistry();
    const out = renderSnapshot(tree, r, { interestingOnly: false, maxChars: 40_000, valueMaxChars: 100 });
    expect(out.text).toContain('generic');
  });

  it('总量硬上限截断并附 page_info 提示', () => {
    const many: SnapNode[] = [
      node({
        role: 'RootWebArea',
        name: 'root',
        key: 'L1_1',
        children: Array.from({ length: 50 }, (_, i) =>
          node({ role: 'button', name: `按钮${i}-${'x'.repeat(30)}`, key: `L1_${100 + i}` }),
        ),
      }),
    ];
    const r = new UidRegistry();
    const out = renderSnapshot(many, r, { maxChars: 500, valueMaxChars: 100 });
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBeLessThan(500 + SNAPSHOT_TRUNCATED_HINT.length + 2);
    expect(out.text).toContain(SNAPSHOT_TRUNCATED_HINT);
    // 截断发生在整行边界（不放半行出去）。
    const body = out.text.replace(SNAPSHOT_TRUNCATED_HINT, '').trimEnd();
    expect(body.split('\n').every((l) => l.length <= 500)).toBe(true);
  });
});

describe('searchSnapshot', () => {
  const snap = [
    '# url: https://a.b/c',
    'uid=1 RootWebArea "页面"',
    '  uid=2 textbox "账号"',
    '  uid=3 button "登录"',
    '  uid=4 StaticText "帮助中心"',
    '  uid=5 link "忘记密码"',
    '  uid=6 button "注册"',
    '  uid=7 StaticText "页脚"',
    '  uid=8 link "隐私政策"',
    '  uid=9 link "用户协议"',
    '  uid=10 button "提交"',
  ].join('\n');

  it('text 搜索：大小写不敏感子串，回匹配行 ±3 行上下文（开头补 path 祖先路径）', () => {
    const r = searchSnapshot(snap, 'STATICTEXT "帮助', { maxChars: 4000 });
    expect(r.matches).toBe(1);
    const lines = r.text.split('\n');
    expect(lines).toContain('  uid=4 StaticText "帮助中心"');
    // 命中行（缩进 2）的唯一祖先是 RootWebArea；path 行在区间开头。
    expect(lines[0]).toBe('path: uid=1 RootWebArea "页面"');
    expect(lines[1]).toBe('uid=1 RootWebArea "页面"'); // 上沿 -3 行
    expect(lines).toContain('  uid=7 StaticText "页脚"'); // 下沿 +3
    expect(lines).not.toContain('uid=8');
  });

  it('regex 搜索 + 相邻命中区间合并', () => {
    const r = searchSnapshot(snap, '忘记密码|注册', { regex: true, maxChars: 4000 });
    expect(r.matches).toBe(2);
    expect(r.text).not.toContain('...'); // ±3 行区间重叠 → 合并为一段
    expect(r.text).toContain('uid=5');
    expect(r.text).toContain('uid=6');
  });

  it('相远区间以 ... 分隔', () => {
    const r = searchSnapshot(snap, 'https|提交', { regex: true, maxChars: 4000 });
    expect(r.matches).toBe(2);
    expect(r.text).toContain('...');
  });

  it('无匹配返回空文本与 0', () => {
    const r = searchSnapshot(snap, '不存在的词', { maxChars: 4000 });
    expect(r.matches).toBe(0);
    expect(r.text).toBe('');
  });

  it('非法正则抛错（由调用方转为用户可读错误）', () => {
    expect(() => searchSnapshot(snap, '(', { regex: true, maxChars: 4000 })).toThrow();
  });

  it('结果总量受 maxChars 约束并标注', () => {
    const r = searchSnapshot(snap, 'uid=', { maxChars: 120 });
    expect(r.text.length).toBeLessThan(200);
    expect(r.text).toContain('omitted');
  });
});

describe('ancestorPath（find 祖先路径）', () => {
  const tree = [
    '# url: https://a.b/c',
    'uid=1 RootWebArea "页面"',
    '  uid=2 form "登录表单"',
    '    uid=3 textbox "账号"',
    '    uid=4 button "提交"',
    '  uid=5 link "忘记密码"',
  ];

  it('深层命中：逐级向上拼 根 > … > 父（段去缩进）', () => {
    expect(ancestorPath(tree, 3)).toBe('uid=1 RootWebArea "页面" > uid=2 form "登录表单"');
    // 同级的 uid=5（缩进 2）命中：祖先是 RootWebArea，不会穿进 form 分支。
    expect(ancestorPath(tree, 5)).toBe('uid=1 RootWebArea "页面"');
  });

  it('顶级树行 / `#` 头行命中：无祖先返回 undefined', () => {
    expect(ancestorPath(tree, 1)).toBeUndefined();
    expect(ancestorPath(tree, 0)).toBeUndefined();
  });

  it('每段截断到 segMaxChars（40 + …）', () => {
    const long = ['uid=1 RootWebArea "' + '长'.repeat(60) + '"', '  uid=2 button "x"'];
    const p = ancestorPath(long, 1)!;
    expect(p.endsWith('…')).toBe(true);
    expect(p.length).toBe(41);
  });

  it('命中区间开头补 path 行；path 行计入 maxChars 总预算', () => {
    const snap = tree.join('\n');
    const r = searchSnapshot(snap, '账号', { maxChars: 4000 });
    const lines = r.text.split('\n');
    expect(lines[0]).toBe('path: uid=1 RootWebArea "页面" > uid=2 form "登录表单"');
    expect(lines).toContain('    uid=3 textbox "账号"');

    // maxChars 恰好容下无 path 的正文 → 加上 path 行即超预算，整段让位并标注
    const over = searchSnapshot(snap, '账号', { maxChars: snap.length });
    expect(over.text).toContain('omitted');
    expect(over.text).not.toContain('uid=3 textbox');
  });
});

describe('Snapshot v2 — 冗余 StaticText 剪枝 / boxes / picked / annotated', () => {
  it('button/link 同名纯文本 StaticText 子节点被剪枝，boxes/picked/annotated 正常渲染', () => {
    const r = new UidRegistry();
    const tree: SnapNode[] = [
      node({
        role: 'RootWebArea',
        name: 'App',
        key: 'L1_1',
        children: [
          node({
            role: 'button',
            name: 'Save Changes',
            key: 'L1_2',
            picked: true,
            annotated: true,
            box: { x: 12, y: 34, width: 120, height: 36 },
            children: [
              node({ role: 'StaticText', name: 'Save', key: 'L1_3' }),
              node({ role: 'StaticText', name: 'Changes', key: 'L1_4' }),
            ],
          }),
          node({
            role: 'link',
            name: 'Offscreen Link',
            key: 'L1_5',
            box: { x: 10, y: 1200, width: 80, height: 20, offscreen: true },
            children: [node({ role: 'StaticText', name: 'Different child', key: 'L1_6' })],
          }),
        ],
      }),
    ];
    expect(hasRedundantStaticTextChildren(tree[0]!.children[0]!)).toBe(true);
    const out = renderSnapshot(tree, r, { maxChars: 40_000, valueMaxChars: 100, showBoxes: true });
    expect(out.text).toContain('button "Save Changes" [picked] [annotated] [box=12,34,120,36]');
    expect(out.text).not.toContain('"Save"');
    expect(out.text).not.toContain('"Changes"');
    expect(out.text).toContain('[box=10,1200,80,20] [offscreen]');
    expect(out.text).toContain('StaticText "Different child"');
  });

  it('Windows 反馈 #4：支持 offset 分页、nextOffset 续读与 fullMaxChars 完整检索索引', () => {
    const r = new UidRegistry();
    const many: SnapNode[] = [
      node({
        role: 'RootWebArea',
        name: 'Schedule Dialog',
        key: 'L1_1',
        children: Array.from({ length: 650 }, (_, i) =>
          node({ role: 'checkbox', name: `成员复选项-${String(i).padStart(3, '0')}-${'a'.repeat(40)}`, key: `L1_${10 + i}` }),
        ),
      }),
    ];

    const page1 = renderSnapshot(many, r, {
      maxChars: 5_000,
      valueMaxChars: 100,
      offset: 0,
      fullMaxChars: 400_000,
    });
    expect(page1.truncated).toBe(true);
    expect(page1.totalLines).toBe(651);
    expect(page1.startLine).toBe(0);
    expect(page1.endLine).toBeGreaterThan(10);
    expect(page1.nextOffset).toBe(page1.endLine);
    expect(page1.text).not.toContain('成员复选项-649');
    expect(page1.fullText).toContain('成员复选项-649');

    // 从 fullText 检索被截断的末项，精确命中并带完整祖先路径
    const hit = searchSnapshot(page1.fullText!, '成员复选项-649', { maxChars: 4_000 });
    expect(hit.matches).toBe(1);
    expect(hit.text).toContain('RootWebArea "Schedule Dialog"');

    // 分页续读直到末尾，所有行不丢不重且 UID 稳定
    const page2 = renderSnapshot(many, r, {
      maxChars: 5_000,
      valueMaxChars: 100,
      offset: page1.nextOffset,
    });
    expect(page2.startLine).toBe(page1.endLine);
    expect(page2.endLine).toBeGreaterThan(page2.startLine);

    const lastPage = renderSnapshot(many, r, {
      maxChars: 20_000,
      valueMaxChars: 100,
      offset: 640,
    });
    expect(lastPage.truncated).toBe(false);
    expect(lastPage.nextOffset).toBeUndefined();
    expect(lastPage.text).toContain('成员复选项-649');

    // offset 越界时给清晰 page_info 提示
    const pastEnd = renderSnapshot(many, r, {
      maxChars: 5_000,
      valueMaxChars: 100,
      offset: 999,
    });
    expect(pastEnd.truncated).toBe(false);
    expect(pastEnd.renderedNodes).toBe(0);
    expect(pastEnd.text).toContain('past the end');
  });

  it('单行超出 maxChars 时仍前进一步并返回 nextOffset（不卡死分页）', () => {
    const r = new UidRegistry();
    const nodes: SnapNode[] = [
      node({ role: 'button', name: 'x'.repeat(120), key: 'L1_1' }),
      node({ role: 'button', name: 'next-line', key: 'L1_2' }),
    ];
    const page1 = renderSnapshot(nodes, r, { maxChars: 40, valueMaxChars: 200, offset: 0 });
    expect(page1.renderedNodes).toBe(1);
    expect(page1.endLine).toBe(1);
    expect(page1.truncated).toBe(true);
    expect(page1.nextOffset).toBe(1);

    const page2 = renderSnapshot(nodes, r, { maxChars: 40, valueMaxChars: 200, offset: page1.nextOffset });
    expect(page2.startLine).toBe(1);
    expect(page2.text).toContain('next-line');
    expect(page2.nextOffset).toBeUndefined();
  });
});

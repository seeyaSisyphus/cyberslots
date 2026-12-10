import { describe, expect, it } from 'vitest';

import type { SessionLinkDraftItem } from './sessionLink';
import {
  attachSessionLinkPrefix,
  buildImplicitSessionLinkPrompt,
  expandSessionLinkDisplayText,
  extractSessionLinkMarkerIds,
  filterStandaloneSessionLinks,
  formatSessionLinkPlainText,
  formatSessionLinkTitleSource,
  makeSessionLinkMarker,
  pruneAndExpandSessionLinkText,
  pruneOrphanSessionLinkMarkers,
  splitSessionLinkMarkers,
  stripSessionLinkMarkers,
  validateSessionLinkDispatchInput,
} from './sessionLinkChips';

function link(over: Partial<SessionLinkDraftItem> = {}): SessionLinkDraftItem {
  return {
    id: 'l1',
    targetSessionId: 't1',
    targetTitle: 'Target',
    mode: 'read',
    readScope: 'recent_3',
    ...over,
  };
}

describe('sessionLinkChips · 标记序列化', () => {
  it('make / split / strip / extract 往返', () => {
    expect(makeSessionLinkMarker('l1')).toBe('⟦SL:l1⟧');
    expect(splitSessionLinkMarkers('')).toEqual([]);
    expect(splitSessionLinkMarkers('plain')).toEqual([{ kind: 'text', text: 'plain' }]);
    expect(splitSessionLinkMarkers('a⟦SL:l1⟧b⟦SL:l2⟧')).toEqual([
      { kind: 'text', text: 'a' },
      { kind: 'link', id: 'l1' },
      { kind: 'text', text: 'b' },
      { kind: 'link', id: 'l2' },
    ]);
    expect(splitSessionLinkMarkers('⟦SL:⟧')).toEqual([{ kind: 'text', text: '⟦SL:⟧' }]);
    expect(stripSessionLinkMarkers('a⟦SL:l1⟧b')).toBe('ab');
    expect(stripSessionLinkMarkers('plain')).toBe('plain');
    expect(extractSessionLinkMarkerIds('a⟦SL:l1⟧b⟦SL:l2⟧')).toEqual(['l1', 'l2']);
    expect(extractSessionLinkMarkerIds('plain')).toEqual([]);
  });

  it('expandSessionLinkDisplayText：已知胶囊展开、未知胶囊按空格规则剔除', () => {
    expect(expandSessionLinkDisplayText('plain', [link()])).toBe('plain');
    expect(expandSessionLinkDisplayText('⟦SL:l1⟧', [link()])).toBe('[📖 Target]');
    expect(expandSessionLinkDisplayText('see ⟦SL:l1⟧ here', [link()])).toBe('see [📖 Target] here');
    expect(expandSessionLinkDisplayText('a ⟦SL:missing⟧ b', [link()])).toBe('a b');
    expect(expandSessionLinkDisplayText('⟦SL:missing⟧', [link()])).toBe('');
    expect(expandSessionLinkDisplayText('⟦SL:l2⟧', [link({ id: 'l2', mode: 'dispatch', targetTitle: '' })])).toBe(
      '[⚡ t1]',
    );
  });

  it('pruneOrphanSessionLinkMarkers：保留有效标记，剔除孤立标记', () => {
    expect(pruneOrphanSessionLinkMarkers('plain', [link()])).toBe('plain');
    expect(pruneOrphanSessionLinkMarkers('a ⟦SL:l1⟧ b ⟦SL:x⟧', [link()])).toBe('a ⟦SL:l1⟧ b ');
  });

  it('pruneAndExpandSessionLinkText：先剔孤立再展开', () => {
    expect(pruneAndExpandSessionLinkText('a ⟦SL:l1⟧ ⟦SL:x⟧', [link()])).toBe('a [📖 Target] ');
    expect(pruneAndExpandSessionLinkText('plain', undefined)).toBe('plain');
  });
});

describe('sessionLinkChips · 隐式指令与派发校验', () => {
  it('buildImplicitSessionLinkPrompt：用户有正文时原样，否则按读/派生成默认指令', () => {
    expect(buildImplicitSessionLinkPrompt('  hello  ', [link()], 'zh')).toBe('hello');
    const dispatch = link({ mode: 'dispatch', targetSessionId: 't2' });
    expect(buildImplicitSessionLinkPrompt('⟦SL:l1⟧', [dispatch], 'zh')).toContain('接续处理');
    expect(
      buildImplicitSessionLinkPrompt('⟦SL:l1⟧', [dispatch, link({ id: 'r1' })], 'zh'),
    ).toContain('参考对话上下文');
    expect(
      buildImplicitSessionLinkPrompt('⟦SL:l1⟧', [dispatch], 'en'),
    ).toContain('Continue handling');
    expect(buildImplicitSessionLinkPrompt('⟦SL:l1⟧', [link()], 'zh')).toContain('总结重点');
    expect(buildImplicitSessionLinkPrompt('⟦SL:l1⟧', [link()], 'en')).toContain('summarize key takeaways');
  });

  it('validateSessionLinkDispatchInput：无派发直接放行，空派发拒绝，有正文/附件/选区/读引用放行', () => {
    expect(validateSessionLinkDispatchInput({ text: '' })).toEqual({ ok: true });
    const dispatch = link({ mode: 'dispatch', targetSessionId: 't2' });
    expect(validateSessionLinkDispatchInput({ text: '', links: [dispatch] })).toEqual({
      ok: false,
      reason: 'empty_dispatch',
    });
    expect(validateSessionLinkDispatchInput({ text: 'go', links: [dispatch] })).toEqual({ ok: true });
    expect(
      validateSessionLinkDispatchInput({ text: '⟦SL:l1⟧', links: [dispatch], hasAttachments: true }),
    ).toEqual({ ok: true });
    expect(
      validateSessionLinkDispatchInput({ text: '⟦SL:l1⟧', links: [dispatch], hasSelections: true }),
    ).toEqual({ ok: true });
    expect(
      validateSessionLinkDispatchInput({ text: '⟦SL:l1⟧', links: [dispatch, link({ id: 'r1' })] }),
    ).toEqual({ ok: true });
    expect(
      validateSessionLinkDispatchInput({
        text: '⟦SL:l1⟧',
        links: [dispatch, link({ id: 'r1', mode: 'dispatch' })],
      }),
    ).toEqual({ ok: false, reason: 'empty_dispatch' });
    expect(
      validateSessionLinkDispatchInput({ text: '⟦SL:l1⟧', links: [link({ mode: 'read' })] }),
    ).toEqual({ ok: true });
  });
});

describe('sessionLinkChips · 载荷拼装与展示', () => {
  it('attachSessionLinkPrefix：空前缀原样，斜杠命令后置，普通正文前置', () => {
    expect(attachSessionLinkPrefix('body', '')).toBe('body');
    expect(attachSessionLinkPrefix('body', 'prefix')).toBe('prefix\n\nbody');
    expect(attachSessionLinkPrefix('', 'prefix')).toBe('prefix');
    expect(attachSessionLinkPrefix('/compact', 'prefix', true)).toBe('/compact\n\nprefix');
    expect(attachSessionLinkPrefix('body', 'prefix', true)).toBe('prefix\n\nbody');
  });

  it('filterStandaloneSessionLinks：行内标记或展开标签已呈现的不再重复列出', () => {
    const links = [link(), link({ id: 'l2', targetSessionId: 't2', targetTitle: 'T2' })];
    expect(filterStandaloneSessionLinks(undefined, undefined)).toEqual([]);
    expect(filterStandaloneSessionLinks(links, '⟦SL:l1⟧')).toEqual([links[1]]);
    expect(filterStandaloneSessionLinks(links, '[📖 Target]')).toEqual([links[1]]);
    expect(filterStandaloneSessionLinks(links, 'plain')).toEqual(links);
    expect(filterStandaloneSessionLinks([link({ mode: 'dispatch' })], 'plain')).toEqual([
      link({ mode: 'dispatch' }),
    ]);
  });

  it('formatSessionLinkPlainText：行内胶囊展开 + 非行内链接摘要', () => {
    const links = [link(), link({ id: 'l2', targetSessionId: 't2', targetTitle: 'T2', mode: 'dispatch' })];
    expect(formatSessionLinkPlainText(undefined, undefined)).toBe('');
    expect(formatSessionLinkPlainText('see ⟦SL:l1⟧', links)).toBe('⚡ T2 see [📖 Target]');
    expect(formatSessionLinkPlainText('plain', links)).toBe('📖 Target ⚡ T2 plain');
    expect(formatSessionLinkPlainText('', [link()])).toBe('📖 Target');
  });

  it('formatSessionLinkTitleSource：无标记原样，有标记展开，全空时回落首个胶囊', () => {
    expect(formatSessionLinkTitleSource('plain')).toBe('plain');
    expect(formatSessionLinkTitleSource('a  ⟦SL:l1⟧  b', [link()])).toBe('a [📖 Target] b');
    expect(formatSessionLinkTitleSource('⟦SL:x⟧', [link()])).toBe('[📖 Target]');
    expect(formatSessionLinkTitleSource('⟦SL:x⟧', [])).toBe('');
  });
});

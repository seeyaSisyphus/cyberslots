import { describe, expect, it } from 'vitest';

import {
  SESSION_LINK_RETURN_SUFFIX_EN,
  SESSION_LINK_RETURN_SUFFIX_ZH,
  extractFallbackSessionLinkReturn,
  formatSessionLinkReturnPlainText,
  isStrictSessionLinkReturnText,
  parseSessionLinkReturnEnvelope,
  summarizeSessionLinkReturnBody,
} from './sessionLinkReturn';

describe('sessionLinkReturn strict XML parser & formatter', () => {
  it('parses single and multi-block auto-return envelopes with zh/en suffixes and unescapes body tags', () => {
    const singleZh = `<session_link_return link_id="sl_1" from_session="ses-b" from_title="REQ &quot;34&quot;">\nFirst line &lt;session_link_return&gt;nested&lt;/session_link_return&gt;\n</session_link_return>\n\n${SESSION_LINK_RETURN_SUFFIX_ZH}`;
    const parsedSingle = parseSessionLinkReturnEnvelope(singleZh);
    expect(parsedSingle).toEqual({
      items: [
        {
          linkId: 'sl_1',
          fromSessionId: 'ses-b',
          fromTitle: 'REQ "34"',
          body: 'First line <session_link_return>nested</session_link_return>',
        },
      ],
      suffix: SESSION_LINK_RETURN_SUFFIX_ZH,
    });
    expect(isStrictSessionLinkReturnText(singleZh)).toBe(true);

    const multiEn = `<session_link_return link_id="sl_a" from_session="s2" from_title="Backend">\nDone API\n</session_link_return>\n\n<session_link_return link_id="sl_b" from_session="s3" from_title="Tests">\nAll green\n</session_link_return>\n\n${SESSION_LINK_RETURN_SUFFIX_EN}`;
    const parsedMulti = parseSessionLinkReturnEnvelope(multiEn);
    expect(parsedMulti?.items).toHaveLength(2);
    expect(parsedMulti?.items[1]?.fromTitle).toBe('Tests');
    expect(formatSessionLinkReturnPlainText(parsedMulti!, { prefix: 'Returned from' })).toBe(
      '[Returned from Backend]\nDone API\n\n[Returned from Tests]\nAll green',
    );
    expect(summarizeSessionLinkReturnBody(multiEn, 40)).toBe('Done API · All green');
  });

  it('rejects partial XML, arbitrary trailing user text, or missing attributes so normal questions are never swallowed', () => {
    expect(parseSessionLinkReturnEnvelope('Why did <session_link_return link_id="1" from_session="b" from_title="B"> appear?')).toBeNull();
    expect(
      parseSessionLinkReturnEnvelope(
        `<session_link_return link_id="sl_1" from_session="b" from_title="B">\nBody\n</session_link_return>\n\nUser trailing note`,
      ),
    ).toBeNull();
    expect(
      parseSessionLinkReturnEnvelope('<session_link_return from_session="b" from_title="B">\nMissing link_id\n</session_link_return>'),
    ).toBeNull();
    expect(
      parseSessionLinkReturnEnvelope('<session_link_return link_id="sl_1" from_session="b" from_title="B">\nUnclosed'),
    ).toBeNull();
    expect(isStrictSessionLinkReturnText('normal question')).toBe(false);
  });

  it('hardens attribute/unescape security checks and supports UI-only truncated XML fallback without swallowing user prose', () => {
    // 1) &quot; and &amp; inside escaped nested tags + dangling escaped open/close tags unescape properly; duplicate attrs and unescaped nested tags fail strict parsing
    const withEscapedQuotes = `<session_link_return link_id="sl_q" from_session="s2" from_title="Worker">\nQuote &lt;session_link_return link_id="x" from_title="A &amp; B &quot;C&quot;"&gt;\nDangling &lt;session_link_return link_id="cut and &lt;/session_link_return\n</session_link_return>`;
    const parsedQuotes = parseSessionLinkReturnEnvelope(withEscapedQuotes);
    expect(parsedQuotes?.items[0]?.body).toContain('A &amp; B &quot;C&quot;');
    expect(parsedQuotes?.items[0]?.body).toContain('Dangling <session_link_return link_id="cut and </session_link_return');

    expect(
      parseSessionLinkReturnEnvelope(
        '<session_link_return link_id="sl_1" link_id="sl_2" from_session="s2" from_title="B">\nDup\n</session_link_return>',
      ),
    ).toBeNull();
    expect(
      parseSessionLinkReturnEnvelope(
        '<session_link_return link_id="sl_1" from_session="s2" from_title="B">\nInjected <session_link_return link_id="x">\n</session_link_return>',
      ),
    ).toBeNull();

    // 2) Truncated unclosed <session_link_return link_id="..." from_session="..."> recovers ONLY via fallback UI extractor, never strict parser
    const truncated =
      '<session_link_return link_id="sl_trunc" from_session="s2" from_title="Worker B">\nPartial body cut mid-sentence';
    expect(parseSessionLinkReturnEnvelope(truncated)).toBeNull();
    expect(isStrictSessionLinkReturnText(truncated)).toBe(false);
    const recovered = extractFallbackSessionLinkReturn(truncated);
    expect(recovered?.items).toEqual([
      {
        linkId: 'sl_trunc',
        fromSessionId: 's2',
        fromTitle: 'Worker B',
        body: 'Partial body cut mid-sentence',
      },
    ]);

    // 3) Trailing non-suffix user comment still rejects both strict and fallback parsers
    expect(
      extractFallbackSessionLinkReturn(
        '<session_link_return link_id="sl_1" from_session="s2" from_title="B">\nOk\n</session_link_return>\n\nUser trailing note',
      ),
    ).toBeNull();
  });
});

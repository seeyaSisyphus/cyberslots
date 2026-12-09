import { describe, expect, it } from 'vitest';
import { resolveUserBubbleLayout } from './userBubbleLayout';
import type { AnnotationSelection, CodeSelection } from './types';

describe('userBubbleLayout 提问气泡排版与边距单一真源判据', () => {
  it('纯文本短提问：采用 px-3 py-2.5，无实体块，无下边距', () => {
    const layout = resolveUserBubbleLayout({ text: '你好，请帮我审查代码' });
    expect(layout.hasEntityBlock).toBe(false);
    expect(layout.hasImages).toBe(false);
    expect(layout.hasCards).toBe(false);
    expect(layout.hasFollowingText).toBe(false);
    expect(layout.bubblePaddingClass).toBe('px-3 py-2.5');
    expect(layout.entityMarginBottomClass).toBe('');
  });

  it('纯文本带非图片文件附件（渲染为行内 chip）：不计入实体大块，仍保持 px-3 py-2.5', () => {
    const layout = resolveUserBubbleLayout({
      text: '请看 main.ts(src/main.ts)',
      attachments: ['src/main.ts', 'package.json'],
    });
    expect(layout.hasEntityBlock).toBe(false);
    expect(layout.hasImages).toBe(false);
    expect(layout.bubblePaddingClass).toBe('px-3 py-2.5');
  });

  it('桌面端纯图片附件（无文字）：采用 p-2.5 四向等宽环带，下边距归零保持对称', () => {
    const layout = resolveUserBubbleLayout({
      text: '',
      attachments: ['C:/photos/cat.png', 'C:/photos/dog.jpg'],
    });
    expect(layout.hasEntityBlock).toBe(true);
    expect(layout.hasImages).toBe(true);
    expect(layout.hasDocuments).toBe(false);
    expect(layout.hasCards).toBe(false);
    expect(layout.hasFollowingText).toBe(false);
    expect(layout.hasContentAfterImages).toBe(false);
    expect(layout.isPureEntityBubble).toBe(true);
    expect(layout.bubblePaddingClass).toBe('p-2.5');
    expect(layout.entityMarginBottomClass).toBe('');
    expect(layout.imageMarginBottomClass).toBe('');
    expect(layout.documentMarginBottomClass).toBe('');
  });

  // 破坏性自检：去掉 resolveUserBubbleLayout 的 hasDocuments 分支，本组四条
  // 文档用例即红（实体块判据与 documentMarginBottomClass 同时失效）。
  it('手机上传文档（纯文档无正文）：按实体块采用 p-2.5，文档行末位不带 mb-2', () => {
    const layout = resolveUserBubbleLayout({
      text: '',
      documentNames: ['需求说明.pdf'],
    });
    expect(layout.hasEntityBlock).toBe(true);
    expect(layout.hasDocuments).toBe(true);
    expect(layout.hasImages).toBe(false);
    expect(layout.hasFollowingText).toBe(false);
    expect(layout.isPureEntityBubble).toBe(true);
    expect(layout.bubblePaddingClass).toBe('p-2.5');
    expect(layout.documentMarginBottomClass).toBe('');
  });

  it('手机上传文档 + 正文：文档行挂 mb-2 与正文留出呼吸间距', () => {
    const layout = resolveUserBubbleLayout({
      text: '请读这份文档',
      documentNames: ['需求说明.pdf'],
    });
    expect(layout.hasEntityBlock).toBe(true);
    expect(layout.hasDocuments).toBe(true);
    expect(layout.hasFollowingText).toBe(true);
    expect(layout.bubblePaddingClass).toBe('p-2.5');
    expect(layout.documentMarginBottomClass).toBe('mb-2');
  });

  it('图片 + 文档（无正文）：图片挂 mb-2，文档作为末位实体块不带 mb-2', () => {
    const layout = resolveUserBubbleLayout({
      text: '',
      previews: ['blob:http://localhost/mock-img'],
      documentNames: ['规格.docx'],
    });
    expect(layout.hasEntityBlock).toBe(true);
    expect(layout.hasImages).toBe(true);
    expect(layout.hasDocuments).toBe(true);
    expect(layout.hasContentAfterImages).toBe(true);
    expect(layout.imageMarginBottomClass).toBe('mb-2');
    expect(layout.documentMarginBottomClass).toBe('');
  });

  it('文档 + 批注卡（无正文）：文档行挂 mb-2，卡片作为末位不带 mb-2', () => {
    const annSel: AnnotationSelection = {
      kind: 'annotation',
      id: 'ann-doc-1',
      instruction: '按文档调整',
      url: 'http://localhost:3000',
    };
    const layout = resolveUserBubbleLayout({
      text: '',
      documentNames: ['方案.md'],
      selections: [annSel],
    });
    expect(layout.hasEntityBlock).toBe(true);
    expect(layout.hasDocuments).toBe(true);
    expect(layout.hasCards).toBe(true);
    expect(layout.documentMarginBottomClass).toBe('mb-2');
    expect(layout.entityMarginBottomClass).toBe('');
  });

  it('移动端纯预览图片（无文字）：采用 p-2.5，无下边距', () => {
    const layout = resolveUserBubbleLayout({
      text: '   ',
      previews: ['blob:http://localhost/1', 'blob:http://localhost/2'],
    });
    expect(layout.hasEntityBlock).toBe(true);
    expect(layout.hasImages).toBe(true);
    expect(layout.hasFollowingText).toBe(false);
    expect(layout.hasContentAfterImages).toBe(false);
    expect(layout.bubblePaddingClass).toBe('p-2.5');
    expect(layout.entityMarginBottomClass).toBe('');
    expect(layout.imageMarginBottomClass).toBe('');
  });

  it('移动端等高图片骨架（imageCount > 0，无文字）：采用 p-2.5，无下边距', () => {
    const layout = resolveUserBubbleLayout({
      text: '',
      imageCount: 2,
    });
    expect(layout.hasEntityBlock).toBe(true);
    expect(layout.hasImages).toBe(true);
    expect(layout.hasFollowingText).toBe(false);
    expect(layout.bubblePaddingClass).toBe('p-2.5');
    expect(layout.entityMarginBottomClass).toBe('');
    expect(layout.imageMarginBottomClass).toBe('');
  });

  it('图片 + 文字（桌面端 attachments 含图 + text）：采用 p-2.5，图片挂载 mb-2 呼吸间距', () => {
    const layout = resolveUserBubbleLayout({
      text: '桌面端引擎启动中选择模型时是有loading效果的，手机端没有',
      attachments: ['C:/photos/screenshot.png'],
    });
    expect(layout.hasEntityBlock).toBe(true);
    expect(layout.hasImages).toBe(true);
    expect(layout.hasFollowingText).toBe(true);
    expect(layout.hasContentAfterImages).toBe(true);
    expect(layout.bubblePaddingClass).toBe('p-2.5');
    expect(layout.entityMarginBottomClass).toBe('mb-2');
    expect(layout.imageMarginBottomClass).toBe('mb-2');
  });

  it('图片 + 文字（移动端 previews + text）：采用 p-2.5，图片挂载 mb-2 呼吸间距', () => {
    const layout = resolveUserBubbleLayout({
      text: '桌面端引擎启动中选择模型时是有loading效果的，手机端没有',
      previews: ['blob:http://localhost/mock-img'],
    });
    expect(layout.hasEntityBlock).toBe(true);
    expect(layout.hasImages).toBe(true);
    expect(layout.hasFollowingText).toBe(true);
    expect(layout.hasContentAfterImages).toBe(true);
    expect(layout.bubblePaddingClass).toBe('p-2.5');
    expect(layout.entityMarginBottomClass).toBe('mb-2');
    expect(layout.imageMarginBottomClass).toBe('mb-2');
  });

  it('桌面端纯 Web 调试数据大卡（webDebugCard，无追加正文）：采用 p-2.5', () => {
    const layout = resolveUserBubbleLayout({
      text: '',
      webDebugCard: { kind: 'console', n: 1 },
    });
    expect(layout.hasEntityBlock).toBe(true);
    expect(layout.hasCards).toBe(true);
    expect(layout.hasFollowingText).toBe(false);
    expect(layout.bubblePaddingClass).toBe('p-2.5');
    expect(layout.entityMarginBottomClass).toBe('');
  });

  it('桌面端纯批注卡（AnnotationSelectionCard，无文字）：采用 p-2.5', () => {
    const annSel: AnnotationSelection = {
      kind: 'annotation',
      id: 'ann-1',
      instruction: '修改按钮配色',
      url: 'http://localhost:3000',
    };
    const layout = resolveUserBubbleLayout({
      text: '',
      selections: [annSel],
    });
    expect(layout.hasEntityBlock).toBe(true);
    expect(layout.hasCards).toBe(true);
    expect(layout.hasFollowingText).toBe(false);
    expect(layout.bubblePaddingClass).toBe('p-2.5');
    expect(layout.entityMarginBottomClass).toBe('');
  });

  it('桌面端批注卡 + 文字：采用 p-2.5，卡片挂载 mb-2 呼吸留白', () => {
    const annSel: AnnotationSelection = {
      kind: 'annotation',
      id: 'ann-2',
      instruction: '修改按钮配色',
      url: 'http://localhost:3000',
    };
    const layout = resolveUserBubbleLayout({
      text: '请按此批注进行重构',
      selections: [annSel],
    });
    expect(layout.hasEntityBlock).toBe(true);
    expect(layout.hasCards).toBe(true);
    expect(layout.hasFollowingText).toBe(true);
    expect(layout.bubblePaddingClass).toBe('p-2.5');
    expect(layout.entityMarginBottomClass).toBe('mb-2');
  });

  it('非批注类选区（如代码选区 CodeSelection）：属于正文行内胶囊，不计入实体大卡', () => {
    const codeSel: CodeSelection = {
      id: 'sel-1',
      fileName: 'MessageItem.tsx',
      path: 'src/renderer/src/components/MessageItem.tsx',
      text: 'const x = 1;',
      startLine: 1,
      endLine: 1,
      ext: 'tsx',
    };
    const layout = resolveUserBubbleLayout({
      text: '请看这个选区 MessageItem.tsx#L1',
      selections: [codeSel],
    });
    expect(layout.hasEntityBlock).toBe(false);
    expect(layout.hasCards).toBe(false);
    expect(layout.bubblePaddingClass).toBe('px-3 py-2.5');
  });
  it('图片 + 批注卡混排：图片后判定有后续内容（hasContentAfterImages 为 true）', () => {
    const annSel: AnnotationSelection = {
      kind: 'annotation',
      id: 'ann-3',
      instruction: '批注指令',
      url: 'http://localhost:3000',
    };
    const layout = resolveUserBubbleLayout({
      text: '',
      attachments: ['test.png'],
      selections: [annSel],
    });
    expect(layout.hasEntityBlock).toBe(true);
    expect(layout.hasImages).toBe(true);
    expect(layout.hasCards).toBe(true);
    expect(layout.hasContentAfterImages).toBe(true);
    expect(layout.bubblePaddingClass).toBe('p-2.5');
    expect(layout.imageMarginBottomClass).toBe('mb-2');
  });

  it('图片/文档 + 独立 sessionLinks（空正文）：保留 mb-2 呼吸间隔，纯 links 不启用实体块', () => {
    const imgAndLinks = resolveUserBubbleLayout({
      text: '',
      previews: ['blob:http://localhost/img'],
      hasSessionLinks: true,
    });
    expect(imgAndLinks.hasContentAfterImages).toBe(true);
    expect(imgAndLinks.isPureEntityBubble).toBe(false);
    expect(imgAndLinks.imageMarginBottomClass).toBe('mb-2');

    const docAndLinks = resolveUserBubbleLayout({
      text: '',
      documentNames: ['spec.md'],
      hasSessionLinks: true,
    });
    expect(docAndLinks.documentMarginBottomClass).toBe('mb-2');

    const linksOnly = resolveUserBubbleLayout({
      text: '',
      hasSessionLinks: true,
    });
    expect(linksOnly.hasEntityBlock).toBe(false);
    expect(linksOnly.bubblePaddingClass).toBe('px-3 py-2.5');
  });
});

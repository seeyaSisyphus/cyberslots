/**
 * dialogDir 单测 — Electron 43 对话框目录记忆回退适配的行为契约。
 *
 * 覆盖点：
 *   ① 无记忆时回落到调用方给的 defaultPath（保持各调用点原有默认目录语义）；
 *   ② 选过一次后，下次自动回填「上次所在目录」，且**只取目录不含文件名**
 *      （defaultPath 传完整文件路径时 Electron 会把它当"起始文件名"，传目录才是
 *      "起始目录"，这正是要恢复的旧行为）；
 *   ③ 取消不覆盖旧记忆（与 Electron 43 之前 OS 的行为一致）；
 *   ④ 不同用途槽位互不串味（选过导出目录不该影响"选文件夹"的起点）。
 */

import { beforeEach, describe, expect, it } from 'vitest';

import {
  DialogDirKey,
  rememberDirFrom,
  rememberedDir,
  resetDialogDirMemory,
  withRememberedDir,
} from './dialogDir';

describe('dialogDir', () => {
  beforeEach(() => {
    resetDialogDirMemory();
  });

  it('无记忆时回落调用方 defaultPath', () => {
    expect(withRememberedDir(DialogDirKey.PickFolder, 'C:\\fallback')).toEqual({
      defaultPath: 'C:\\fallback',
    });
  });

  it('无记忆且无兜底时返回空对象（交回 Electron 默认行为）', () => {
    expect(withRememberedDir(DialogDirKey.PickFolder)).toEqual({});
  });

  it('选择目录后记住该目录，下次回填', () => {
    rememberDirFrom(DialogDirKey.PickFolder, { canceled: false, filePaths: ['D:\\work\\proj'] });
    expect(rememberedDir(DialogDirKey.PickFolder)).toBe('D:\\work');
    expect(withRememberedDir(DialogDirKey.PickFolder, 'C:\\fallback')).toEqual({
      defaultPath: 'D:\\work',
    });
  });

  it('盘根下的目录保留尾分隔符（D: 是「当前盘当前目录」，语义不同）', () => {
    rememberDirFrom(DialogDirKey.PickFolder, { canceled: false, filePaths: ['D:\\folders'] });
    expect(rememberedDir(DialogDirKey.PickFolder)).toBe('D:\\');
  });

  it('POSIX 根下的目录回落到 /', () => {
    rememberDirFrom(DialogDirKey.PickFolder, { canceled: false, filePaths: ['/proj'] });
    expect(rememberedDir(DialogDirKey.PickFolder)).toBe('/');
  });

  it('保存对话框取 filePath 的父目录（不含文件名）', () => {
    rememberDirFrom(DialogDirKey.ExportSessionMarkdown, {
      canceled: false,
      filePath: 'D:\\exports\\chat.md',
    });
    expect(rememberedDir(DialogDirKey.ExportSessionMarkdown)).toBe('D:\\exports');
  });

  it('取消不覆盖旧记忆', () => {
    rememberDirFrom(DialogDirKey.PickFolder, { canceled: false, filePaths: ['D:\\keep\\sub'] });
    rememberDirFrom(DialogDirKey.PickFolder, { canceled: true, filePaths: ['E:\\ignored'] });
    expect(rememberedDir(DialogDirKey.PickFolder)).toBe('D:\\keep');
  });

  it('未取消但无路径时不写记忆', () => {
    rememberDirFrom(DialogDirKey.PickFolder, { canceled: false, filePaths: [] });
    expect(rememberedDir(DialogDirKey.PickFolder)).toBeUndefined();
  });

  it('槽位互相独立，不串味', () => {
    rememberDirFrom(DialogDirKey.PickFolder, { canceled: false, filePaths: ['D:\\folders\\deep'] });
    rememberDirFrom(DialogDirKey.ExportSessionLogs, {
      canceled: false,
      filePath: 'E:\\logs\\out.json',
    });
    expect(rememberedDir(DialogDirKey.PickFolder)).toBe('D:\\folders');
    expect(rememberedDir(DialogDirKey.ExportSessionLogs)).toBe('E:\\logs');
    // 未用过的槽位仍是空
    expect(rememberedDir(DialogDirKey.ExportLanCert)).toBeUndefined();
  });

  it('纯文件名无从取目录时不记忆（不把文件名当目录）', () => {
    rememberDirFrom(DialogDirKey.ExportLanCert, { canceled: false, filePath: 'cert.pem' });
    expect(rememberedDir(DialogDirKey.ExportLanCert)).toBeUndefined();
  });

  it('POSIX 分隔符同样可取父目录', () => {
    rememberDirFrom(DialogDirKey.PickFolder, { canceled: false, filePaths: ['/home/u/proj'] });
    expect(rememberedDir(DialogDirKey.PickFolder)).toBe('/home/u');
  });

  it('withRememberedDir 的记忆值优先于兜底', () => {
    rememberDirFrom(DialogDirKey.ImportAccountFile, {
      canceled: false,
      filePaths: ['D:\\accts\\a.json'],
    });
    expect(withRememberedDir(DialogDirKey.ImportAccountFile, 'C:\\default\\b.json')).toEqual({
      defaultPath: 'D:\\accts',
    });
  });
});

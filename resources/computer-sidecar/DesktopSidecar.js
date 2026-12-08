#!/usr/bin/env osascript -l JavaScript
/**
 * DesktopSidecar.js —— CyberSlots computer use 的 macOS（JXA + ObjC Bridge）桌面侧车。
 *
 * 与 Windows（DesktopSidecar.cs）及 Linux（DesktopSidecar.py）讲同一套 stdio JSON Lines 协议：
 * 每行接收 {"id",method,params}，回写一行 {"id",result} 或 {"id",error}。
 *
 * 权限模型：
 *  - get_screen_size：无需特殊 TCC 权限（用于就绪探测）。
 *  - AX 控件树 / 键鼠 / 窗口激活 / type / hotkey：需要 macOS Accessibility（辅助功能）。
 *  - 窗口标题回退 / capture_screen / capture_window：建议 macOS Screen Recording（屏幕录制）。
 */

ObjC.import('Foundation');
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
ObjC.import('ApplicationServices');

// D3: JXA does not auto-bridge ApplicationServices / CoreGraphics / CoreFoundation C functions;
// bind each explicitly (per-entry try/catch so missing OS symbols degrade without crashing startup).
(function bindNativeApis() {
  var defs = [
    ['AXIsProcessTrusted', ['bool', []]],
    ['AXUIElementCreateApplication', ['id', ['int']]],
    ['AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id*']]],
    ['AXUIElementSetAttributeValue', ['int', ['id', 'id', 'id']]],
    ['AXUIElementPerformAction', ['int', ['id', 'id']]],
    ['AXUIElementCopyActionNames', ['int', ['id', 'id*']]],
    ['AXUIElementSetMessagingTimeout', ['int', ['id', 'float']]],
    ['AXValueGetValue', ['bool', ['id', 'uint32', 'void*']]],
    ['CFCopyDescription', ['id', ['id']]],
    ['CGMainDisplayID', ['uint32', []]],
    ['CGDisplayBounds', ['CGRect', ['uint32']]],
    ['CGWindowListCopyWindowInfo', ['id', ['uint32', 'uint32']]],
    ['CGPointMake', ['CGPoint', ['double', 'double']]],
    ['CGEventSourceCreate', ['id', ['int32']]],
    ['CGEventCreateMouseEvent', ['id', ['id', 'uint32', 'CGPoint', 'uint32']]],
    ['CGEventCreateKeyboardEvent', ['id', ['id', 'uint16', 'bool']]],
    ['CGEventCreateScrollWheelEvent2', ['id', ['id', 'uint32', 'uint32', 'int32', 'int32', 'int32']]],
    ['CGEventCreateScrollWheelEvent', ['id', ['id', 'uint32', 'uint32', 'int32']]],
    ['CGEventKeyboardSetUnicodeString', ['void', ['id', 'uint64', 'void*']]],
    ['CGEventSetFlags', ['void', ['id', 'uint64']]],
    ['CGEventSetIntegerValueField', ['void', ['id', 'uint32', 'int64']]],
    ['CGEventSetLocation', ['void', ['id', 'CGPoint']]],
    ['CGEventPost', ['void', ['uint32', 'id']]],
    ['CGEventPostToPid', ['void', ['int', 'id']]],
  ];
  for (var i = 0; i < defs.length; i++) {
    try {
      ObjC.bindFunction(defs[i][0], defs[i][1]);
    } catch {
      /* Missing symbol degrades cleanly at call site */
    }
  }
})();

var MAX_ELEMENTS = 600;
var TREE_TIME_BUDGET_SEC = 3.5;
var SHOT_MAX_DIM = 1568;
var SHOT_JPEG_QUALITY = 75;
// CoreGraphics ABI 常量（固定枚举值，避免 JXA 缺少命名常量返回 undefined）：
var CG_EVENT_SOURCE_PRIVATE = -1; // kCGEventSourceStatePrivate
var CG_FIELD_TARGET_UNIX_PID = 41; // kCGEventTargetUnixProcessID
var CG_FIELD_WINDOW_UNDER_MOUSE = 91; // kCGMouseEventWindowUnderMousePointer
var CG_FIELD_WINDOW_UNDER_MOUSE_HANDLER = 92; // kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent

function ToolError(message) {
  this.name = 'ToolError';
  this.message = String(message || 'unknown error');
}
ToolError.prototype = Object.create(Error.prototype);
ToolError.prototype.constructor = ToolError;

var ROLE_MAP = {
  AXButton: 'Button',
  AXPopUpButton: 'ComboBox',
  AXMenuButton: 'SplitButton',
  AXTextField: 'Edit',
  AXTextArea: 'Edit',
  AXSearchField: 'Edit',
  AXSecureTextField: 'Edit',
  AXComboBox: 'ComboBox',
  AXCheckBox: 'CheckBox',
  AXRadioButton: 'RadioButton',
  AXMenuItem: 'MenuItem',
  AXMenu: 'Menu',
  AXMenuBarItem: 'MenuItem',
  AXToolbar: 'ToolBar',
  AXTabGroup: 'TabItem',
  AXLink: 'Hyperlink',
  AXSlider: 'Slider',
  AXIncrementor: 'Spinner',
  AXWebArea: 'Document',
  AXRow: 'DataItem',
  AXCell: 'DataItem',
  AXOutlineRow: 'TreeItem',
  AXStaticText: 'Text',
  AXImage: 'Image',
  AXStatusBar: 'StatusBar',
};

var INTERACTIVE = {
  Button: true,
  Edit: true,
  ListItem: true,
  MenuItem: true,
  ComboBox: true,
  TabItem: true,
  CheckBox: true,
  RadioButton: true,
  Hyperlink: true,
  Slider: true,
  Document: true,
  Spinner: true,
  SplitButton: true,
  Menu: true,
  ToolBar: true,
  TreeItem: true,
  DataItem: true,
};

var INFORMATIVE = {
  Text: true,
  Image: true,
  StatusBar: true,
};

// macOS Virtual Keycodes (Carbon kVK_*), aligned with DesktopSidecar.py / DesktopSidecar.cs key names.
var MAC_VK = {
  a: 0x00, s: 0x01, d: 0x02, f: 0x03, h: 0x04, g: 0x05, z: 0x06, x: 0x07,
  c: 0x08, v: 0x09, b: 0x0b, q: 0x0c, w: 0x0d, e: 0x0e, r: 0x0f, y: 0x10,
  t: 0x11, '1': 0x12, '2': 0x13, '3': 0x14, '4': 0x15, '6': 0x16, '5': 0x17,
  '=': 0x18, equal: 0x18, equals: 0x18,
  '9': 0x19, '7': 0x1a,
  '-': 0x1b, minus: 0x1b, hyphen: 0x1b,
  '8': 0x1c, '0': 0x1d,
  ']': 0x1e, bracketright: 0x1e, rbracket: 0x1e,
  o: 0x1f, u: 0x20,
  '[': 0x21, bracketleft: 0x21, lbracket: 0x21,
  i: 0x22, p: 0x23,
  enter: 0x24, return: 0x24,
  l: 0x25, j: 0x26,
  "'": 0x27, quote: 0x27, apostrophe: 0x27,
  k: 0x28,
  ';': 0x29, semicolon: 0x29,
  '\\': 0x2a, backslash: 0x2a,
  ',': 0x2b, comma: 0x2b,
  '/': 0x2c, slash: 0x2c,
  n: 0x2d, m: 0x2e,
  '.': 0x2f, period: 0x2f, dot: 0x2f,
  tab: 0x30,
  space: 0x31, spacebar: 0x31,
  '`': 0x32, grave: 0x32, backquote: 0x32, backtick: 0x32,
  backspace: 0x33, bs: 0x33, bksp: 0x33,
  esc: 0x35, escape: 0x35,
  capslock: 0x39,
  decimal: 0x41, multiply: 0x43, add: 0x45, numlock: 0x47, divide: 0x4b, subtract: 0x4e,
  plus: 0x18, // handled with shift when parsed as plus unless keypad
  f17: 0x40, f18: 0x4f, f19: 0x50, f20: 0x5a,
  f5: 0x60, f6: 0x61, f7: 0x62, f3: 0x63, f8: 0x64, f9: 0x65,
  f11: 0x67, f13: 0x69, printscreen: 0x69, prtsc: 0x69,
  f16: 0x6a, f14: 0x6b, scrolllock: 0x6b,
  f10: 0x6d, f12: 0x6f, f15: 0x71, pause: 0x71, break: 0x71,
  insert: 0x72, ins: 0x72,
  home: 0x73,
  pageup: 0x74, pgup: 0x74,
  delete: 0x75, del: 0x75,
  f4: 0x76,
  end: 0x77,
  f2: 0x78,
  pagedown: 0x79, pgdn: 0x79,
  f1: 0x7a,
  left: 0x7b, arrowleft: 0x7b,
  right: 0x7c, arrowright: 0x7c,
  down: 0x7d, arrowdown: 0x7d,
  up: 0x7e, arrowup: 0x7e,
  apps: 0x6e, menu: 0x6e,
};

var MOD_FLAGS = {
  ctrl: 0x00040000, control: 0x00040000, '^': 0x00040000, // kCGEventFlagMaskControl
  alt: 0x00080000, option: 0x00080000, opt: 0x00080000, '%': 0x00080000, // kCGEventFlagMaskAlternate
  shift: 0x00020000, // kCGEventFlagMaskShift
  cmd: 0x00100000, command: 0x00100000, win: 0x00100000, meta: 0x00100000, super: 0x00100000, '#': 0x00100000, // kCGEventFlagMaskCommand
  fn: 0x00800000, // kCGEventFlagMaskSecondaryFn
};

var SHELL_BUNDLE_IDS = {
  'com.apple.dock': true,
  'com.apple.finder': true,
  'com.apple.systemuiserver': true,
  'com.apple.controlcenter': true,
  'com.apple.notificationcenterui': true,
};

var _idMap = {};
var _axAvailableCache = null;

function escCell(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\p')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '');
}

function nowSec() {
  return $.NSDate.date.timeIntervalSince1970;
}

function sleepSec(sec) {
  $.NSThread.sleepForTimeInterval(sec);
}

function requireAccessibility() {
  var trusted = false;
  try {
    trusted = Boolean($.AXIsProcessTrusted());
  } catch {
    trusted = false;
  }
  if (!trusted) {
    throw new ToolError(
      'macOS 未授予辅助功能（Accessibility）权限：请在「系统设置 → 隐私与安全性 → 辅助功能」勾选 CyberSlots 后重试。'
    );
  }
}

function setAxTimeout(element, seconds) {
  try {
    if (typeof $.AXUIElementSetMessagingTimeout === 'function') {
      $.AXUIElementSetMessagingTimeout(element, seconds);
    }
  } catch {
    /* ignore */
  }
}

function makeCmdTempFile(tag) {
  var uuid = ObjC.unwrap($.NSUUID.UUID.UUIDString);
  return ObjC.unwrap($.NSTemporaryDirectory()) + '/cyberslots-cmd-' + tag + '-' + uuid + '.tmp';
}

function safeCloseHandle(handle) {
  if (!handle) return;
  try {
    handle.closeFile;
  } catch {
    /* ignore */
  }
}

function safeRemovePath(fm, path) {
  try {
    fm.removeItemAtPathError($(path), $());
  } catch {
    /* ignore */
  }
}

function forceKillPid(pid) {
  if (!pid || pid <= 0) return;
  try {
    if (typeof $.kill !== 'function') {
      ObjC.bindFunction('kill', ['int', ['int', 'int']]);
    }
    if (typeof $.kill === 'function') {
      $.kill(pid, 9);
      return;
    }
  } catch {
    /* fallback to /bin/kill below */
  }
  try {
    var k = $.NSTask.alloc.init;
    k.launchPath = $('/bin/kill');
    k.arguments = $(['-9', String(pid)]);
    k.standardInput = $.NSFileHandle.fileHandleWithNullDevice;
    k.standardOutput = $.NSFileHandle.fileHandleWithNullDevice;
    k.standardError = $.NSFileHandle.fileHandleWithNullDevice;
    k.launch;
    k.waitUntilExit;
  } catch {
    /* ignore */
  }
}

function runCommand(launchPath, args, stdinStr, timeoutSec) {
  var task = $.NSTask.alloc.init;
  task.launchPath = $(launchPath);
  task.arguments = $(args || []);
  var fm = $.NSFileManager.defaultManager;
  var outPath = makeCmdTempFile('out');
  var errPath = makeCmdTempFile('err');
  fm.createFileAtPathContentsAttributes($(outPath), $.NSData.data, $());
  fm.createFileAtPathContentsAttributes($(errPath), $.NSData.data, $());
  var outHandle = $.NSFileHandle.fileHandleForWritingAtPath($(outPath));
  var errHandle = $.NSFileHandle.fileHandleForWritingAtPath($(errPath));
  if (!outHandle || !errHandle) {
    safeCloseHandle(outHandle);
    safeCloseHandle(errHandle);
    safeRemovePath(fm, outPath);
    safeRemovePath(fm, errPath);
    throw new ToolError('无法创建子进程输出缓冲区');
  }
  task.standardOutput = outHandle;
  task.standardError = errHandle;

  var inPipe = null;
  if (typeof stdinStr === 'string') {
    inPipe = $.NSPipe.pipe;
    task.standardInput = inPipe;
  } else {
    task.standardInput = $.NSFileHandle.fileHandleWithNullDevice;
  }

  try {
    task.launch;
    if (inPipe) {
      var inWriter = inPipe.fileHandleForWriting;
      try {
        var inData = $(stdinStr).dataUsingEncoding($.NSUTF8StringEncoding);
        inWriter.writeData(inData);
      } finally {
        safeCloseHandle(inWriter);
      }
    }
    var limit = typeof timeoutSec === 'number' && timeoutSec > 0 ? timeoutSec : 10;
    var deadline = nowSec() + limit;
    var timedOut = false;
    while (task.isRunning) {
      if (nowSec() >= deadline) {
        timedOut = true;
        try {
          task.terminate;
        } catch {
          /* ignore */
        }
        var termWaitDeadline = nowSec() + 0.5;
        while (task.isRunning && nowSec() < termWaitDeadline) {
          sleepSec(0.01);
        }
        if (task.isRunning) {
          forceKillPid(Number(task.processIdentifier));
          var killWaitDeadline = nowSec() + 0.5;
          while (task.isRunning && nowSec() < killWaitDeadline) {
            sleepSec(0.01);
          }
        }
        break;
      }
      sleepSec(0.015);
    }
    if (!task.isRunning) {
      task.waitUntilExit;
    }
    safeCloseHandle(outHandle);
    safeCloseHandle(errHandle);
    var outData = $.NSData.dataWithContentsOfFile($(outPath));
    var errData = $.NSData.dataWithContentsOfFile($(errPath));
    var stdout = outData ? ObjC.unwrap($.NSString.alloc.initWithDataEncoding(outData, $.NSUTF8StringEncoding)) || '' : '';
    var stderr = errData ? ObjC.unwrap($.NSString.alloc.initWithDataEncoding(errData, $.NSUTF8StringEncoding)) || '' : '';
    if (timedOut) {
      stderr = (stderr ? stderr + '\n' : '') + 'command timed out after ' + limit + 's';
    }
    return {
      status: timedOut ? -1 : Number(task.terminationStatus),
      stdout: stdout,
      stderr: stderr,
    };
  } finally {
    safeCloseHandle(outHandle);
    safeCloseHandle(errHandle);
    safeRemovePath(fm, outPath);
    safeRemovePath(fm, errPath);
  }
}

// ------------------------------------------------------------ AX Helpers

function axCopyAttr(element, attrName) {
  try {
    var out = Ref();
    var code = $.AXUIElementCopyAttributeValue(element, $(attrName), out);
    if (code !== 0) return null;
    return out[0];
  } catch {
    return null;
  }
}

function axCopyStr(element, attrName) {
  var val = axCopyAttr(element, attrName);
  if (val === null || val === undefined) return '';
  var unwrapped = ObjC.unwrap(val);
  return typeof unwrapped === 'string' || typeof unwrapped === 'number' ? String(unwrapped) : '';
}

function axCopyBool(element, attrName, fallback) {
  var val = axCopyAttr(element, attrName);
  if (val === null || val === undefined) return fallback;
  var unwrapped = ObjC.unwrap(val);
  return typeof unwrapped === 'boolean' ? unwrapped : Boolean(unwrapped);
}

function axCopyArray(element, attrName) {
  var val = axCopyAttr(element, attrName);
  if (!val) return [];
  try {
    var arr = ObjC.unwrap(val);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

var B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function decodeBase64Bytes(b64) {
  var clean = String(b64 || '').replace(/[^A-Za-z0-9+/]/g, '');
  var out = [];
  for (var i = 0; i + 3 < clean.length; i += 4) {
    var n =
      (B64_ALPHABET.indexOf(clean[i]) << 18) |
      (B64_ALPHABET.indexOf(clean[i + 1]) << 12) |
      (B64_ALPHABET.indexOf(clean[i + 2]) << 6) |
      B64_ALPHABET.indexOf(clean[i + 3]);
    out.push((n >> 16) & 255, (n >> 8) & 255, n & 255);
  }
  var rem = clean.length % 4;
  if (rem === 2) {
    var n2 = (B64_ALPHABET.indexOf(clean[clean.length - 2]) << 18) | (B64_ALPHABET.indexOf(clean[clean.length - 1]) << 12);
    out.push((n2 >> 16) & 255);
  } else if (rem === 3) {
    var n3 =
      (B64_ALPHABET.indexOf(clean[clean.length - 3]) << 18) |
      (B64_ALPHABET.indexOf(clean[clean.length - 2]) << 12) |
      (B64_ALPHABET.indexOf(clean[clean.length - 1]) << 6);
    out.push((n3 >> 16) & 255, (n3 >> 8) & 255);
  }
  return out;
}

function axUnpackPair(axVal, valueType, keyA, keyB) {
  try {
    var buf = $.NSMutableData.dataWithLength(16);
    if ($.AXValueGetValue(axVal, valueType, buf.mutableBytes)) {
      var b64 = ObjC.unwrap(buf.base64EncodedStringWithOptions(0));
      var bytes = decodeBase64Bytes(b64);
      if (bytes.length >= 16) {
        var ab = new ArrayBuffer(16);
        var u8 = new Uint8Array(ab);
        for (var i = 0; i < 16; i++) u8[i] = bytes[i];
        var dv = new DataView(ab);
        var a = dv.getFloat64(0, true);
        var b = dv.getFloat64(8, true);
        if (isFinite(a) && isFinite(b)) return [a, b];
      }
    }
  } catch {
    /* fallback below via CFCopyDescription */
  }
  try {
    var desc = ObjC.unwrap($.CFCopyDescription(axVal));
    if (typeof desc === 'string') {
      var mA = new RegExp(keyA + ':([-+]?\\d+(?:\\.\\d+)?)').exec(desc);
      var mB = new RegExp(keyB + ':([-+]?\\d+(?:\\.\\d+)?)').exec(desc);
      if (mA && mB) return [Number(mA[1]), Number(mB[1])];
    }
  } catch {
    /* ignore */
  }
  return null;
}

function axWindowBbox(element) {
  try {
    var posVal = axCopyAttr(element, 'AXPosition');
    var sizeVal = axCopyAttr(element, 'AXSize');
    if (!posVal || !sizeVal) return { x: 0, y: 0, w: 0, h: 0 };
    var pos = axUnpackPair(posVal, $.kAXValueCGPointType, 'x', 'y');
    var sz = axUnpackPair(sizeVal, $.kAXValueCGSizeType, 'w', 'h');
    if (!pos || !sz) return { x: 0, y: 0, w: 0, h: 0 };
    return {
      x: Math.round(pos[0]),
      y: Math.round(pos[1]),
      w: Math.round(sz[0]),
      h: Math.round(sz[1]),
    };
  } catch {
    return { x: 0, y: 0, w: 0, h: 0 };
  }
}

function axSetAttr(element, attrName, value) {
  try {
    var code = $.AXUIElementSetAttributeValue(element, $(attrName), value);
    return code === 0;
  } catch {
    return false;
  }
}

function axPerformAction(element, actionName) {
  try {
    var code = $.AXUIElementPerformAction(element, $(actionName));
    return code === 0;
  } catch {
    return false;
  }
}

function axActionNames(element) {
  try {
    var out = Ref();
    var code = $.AXUIElementCopyActionNames(element, out);
    if (code !== 0 || !out[0]) return [];
    var raw = ObjC.deepUnwrap(out[0]);
    if (!Array.isArray(raw)) return [];
    return raw.map(function (item) {
      return String(ObjC.unwrap(item) || item);
    });
  } catch {
    return [];
  }
}

function nsStringFromDict(dict, key) {
  if (!dict) return '';
  var val = dict.objectForKey($(key));
  if (!val) return '';
  var u = ObjC.unwrap(val);
  return u === undefined || u === null ? '' : String(u);
}

function nsNumberFromDict(dict, key) {
  if (!dict) return 0;
  var val = dict.objectForKey($(key));
  if (!val) return 0;
  return Number(ObjC.unwrap(val)) || 0;
}

// ------------------------------------------------------------ Screen & Windows

function getScreenSize() {
  var screen = $.NSScreen.mainScreen;
  if (screen) {
    var frame = screen.frame;
    var w = Math.round(frame.size.width);
    var h = Math.round(frame.size.height);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  var bounds = $.CGDisplayBounds($.CGMainDisplayID());
  return {
    width: Math.round(bounds.size.width),
    height: Math.round(bounds.size.height),
  };
}

function listWindows() {
  var windows = [];
  var trusted = false;
  try {
    trusted = Boolean($.AXIsProcessTrusted());
  } catch {
    trusted = false;
  }

  var infoList = $.CGWindowListCopyWindowInfo(
    $.kCGWindowListOptionAll | $.kCGWindowListExcludeDesktopElements,
    0
  );
  if (!infoList) return { windows: [] };

  var count = Number(infoList.count);
  var axTitlesByPid = {};
  for (var i = 0; i < count; i++) {
    var dict = infoList.objectAtIndex(i);
    var layer = nsNumberFromDict(dict, 'kCGWindowLayer');
    if (layer !== 0) continue;

    var handle = nsNumberFromDict(dict, 'kCGWindowNumber');
    var pid = nsNumberFromDict(dict, 'kCGWindowOwnerPID');
    if (!handle || !pid) continue;

    var boundsDict = dict.objectForKey($('kCGWindowBounds'));
    var x = Math.round(nsNumberFromDict(boundsDict, 'X'));
    var y = Math.round(nsNumberFromDict(boundsDict, 'Y'));
    var w = Math.round(nsNumberFromDict(boundsDict, 'Width'));
    var h = Math.round(nsNumberFromDict(boundsDict, 'Height'));
    if (w < 2 || h < 2) continue;

    var title = nsStringFromDict(dict, 'kCGWindowName');
    var owner = nsStringFromDict(dict, 'kCGWindowOwnerName');
    var onscreen = nsNumberFromDict(dict, 'kCGWindowIsOnscreen') !== 0;
    var minimized = false;

    if (trusted && (!title || !onscreen)) {
      if (!axTitlesByPid[pid]) {
        axTitlesByPid[pid] = [];
        try {
          var appEl = $.AXUIElementCreateApplication(pid);
          setAxTimeout(appEl, 0.8);
          var axWins = axCopyArray(appEl, 'AXWindows');
          for (var j = 0; j < axWins.length; j++) {
            axTitlesByPid[pid].push({
              title: axCopyStr(axWins[j], 'AXTitle'),
              box: axWindowBbox(axWins[j]),
              minimized: axCopyBool(axWins[j], 'AXMinimized', false),
            });
          }
        } catch {
          /* ignore */
        }
      }
      var cands = axTitlesByPid[pid];
      for (var k = 0; k < cands.length; k++) {
        var c = cands[k];
        if (Math.abs(c.box.w - w) <= 4 && Math.abs(c.box.h - h) <= 4) {
          if (c.title) title = c.title;
          minimized = c.minimized;
          break;
        }
      }
    }

    windows.push({
      handle: handle,
      pid: pid,
      title: title || owner || '',
      x: x,
      y: y,
      w: w,
      h: h,
      minimized: minimized,
    });
  }
  return { windows: windows };
}

function findWindow(params) {
  var windows = listWindows().windows;
  if (params.handle !== undefined && params.handle !== null) {
    var targetHandle = Number(params.handle);
    for (var i = 0; i < windows.length; i++) {
      if (windows[i].handle === targetHandle) return windows[i];
    }
    throw new ToolError('activate：无效窗口句柄 ' + targetHandle);
  }
  if (params.pid !== undefined && params.pid !== null) {
    var targetPid = Number(params.pid);
    for (var j = 0; j < windows.length; j++) {
      if (windows[j].pid === targetPid) return windows[j];
    }
    throw new ToolError('activate：找不到 pid=' + targetPid + ' 的可见顶层窗口');
  }
  if (typeof params.title === 'string' && params.title.trim()) {
    var needle = params.title.trim().toLowerCase();
    for (var k = 0; k < windows.length; k++) {
      if ((windows[k].title || '').toLowerCase().indexOf(needle) >= 0) {
        return windows[k];
      }
    }
    throw new ToolError('activate：没有标题包含 "' + params.title.trim() + '" 的可见顶层窗口');
  }
  throw new ToolError('activate 需要 handle / pid / title 参数之一');
}

function matchAxWindow(appEl, winInfo) {
  var axWins = axCopyArray(appEl, 'AXWindows');
  var bboxHits = [];
  for (var i = 0; i < axWins.length; i++) {
    var cand = axWins[i];
    var box = axWindowBbox(cand);
    if (
      Math.abs(box.x - winInfo.x) <= 4 &&
      Math.abs(box.y - winInfo.y) <= 4 &&
      Math.abs(box.w - winInfo.w) <= 4 &&
      Math.abs(box.h - winInfo.h) <= 4
    ) {
      bboxHits.push(cand);
    }
  }
  if (winInfo.title) {
    var titleHits = [];
    for (var j = 0; j < bboxHits.length; j++) {
      if (axCopyStr(bboxHits[j], 'AXTitle') === winInfo.title) titleHits.push(bboxHits[j]);
    }
    if (titleHits.length === 1) return titleHits[0];
    if (titleHits.length > 1) throw new ToolError('activate：目标窗口标题与几何位置存在多个匹配，拒绝猜测窗口');
    return null;
  }
  if (bboxHits.length === 1) {
    var hitTitle = axCopyStr(bboxHits[0], 'AXTitle');
    if (!hitTitle) return bboxHits[0];
  }
  if (bboxHits.length > 1) throw new ToolError('activate：目标窗口几何位置存在多个匹配，请重新枚举窗口句柄');
  return null;
}

function activate(params) {
  var winInfo = findWindow(params);
  var bg = params.bg === true;
  var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(winInfo.pid);

  if (bg) {
    var mode = 'no-activate';
    if (winInfo.minimized) {
      requireAccessibility();
      var appElBg = $.AXUIElementCreateApplication(winInfo.pid);
      setAxTimeout(appElBg, 1.5);
      var axWinBg = matchAxWindow(appElBg, winInfo);
      if (!axWinBg) {
        throw new ToolError('activate 后台恢复最小化窗口失败：未匹配到目标 AX 窗口');
      }
      if (!axSetAttr(axWinBg, 'AXMinimized', $.kCFBooleanFalse)) {
        throw new ToolError('activate 后台取消最小化失败（AXMinimized 拒绝写入）');
      }
      sleepSec(0.06);
      if (axCopyBool(axWinBg, 'AXMinimized', false)) {
        throw new ToolError('activate 后台恢复最小化窗口失败（AXMinimized 仍为 true）');
      }
      mode = 'restored';
    }
    return {
      ok: true,
      mode: mode,
      window: {
        handle: winInfo.handle,
        pid: winInfo.pid,
        title: winInfo.title,
        x: winInfo.x,
        y: winInfo.y,
        w: winInfo.w,
        h: winInfo.h,
        minimized: false,
      },
    };
  }

  requireAccessibility();
  var appEl = $.AXUIElementCreateApplication(winInfo.pid);
  setAxTimeout(appEl, 1.5);
  var axWin = matchAxWindow(appEl, winInfo);
  if (winInfo.minimized) {
    if (!axWin) {
      throw new ToolError('activate 恢复最小化窗口失败：未匹配到目标 AX 窗口');
    }
    if (!axSetAttr(axWin, 'AXMinimized', $.kCFBooleanFalse)) {
      throw new ToolError('activate 恢复最小化窗口失败（AXMinimized 拒绝写入）');
    }
    sleepSec(0.06);
    if (axCopyBool(axWin, 'AXMinimized', false)) {
      throw new ToolError('activate 恢复最小化窗口失败（AXMinimized 仍为 true）');
    }
  }
  var appActivated = app ? Boolean(app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps)) : false;
  var raised = false;
  var mainSet = false;
  if (axWin) {
    raised = axPerformAction(axWin, 'AXRaise');
    mainSet = axSetAttr(axWin, 'AXMain', $.kCFBooleanTrue);
  }
  if (!axWin && !appActivated) {
    throw new ToolError('activate 失败：未匹配到目标 AX 窗口且应用激活未生效');
  }
  if (axWin && !appActivated && !raised && !mainSet) {
    throw new ToolError('activate 失败：AXRaise / AXMain 与应用置前均未生效');
  }
  sleepSec(0.05);

  return {
    ok: true,
    window: {
      handle: winInfo.handle,
      pid: winInfo.pid,
      title: winInfo.title,
      x: winInfo.x,
      y: winInfo.y,
      w: winInfo.w,
      h: winInfo.h,
      minimized: axWin ? axCopyBool(axWin, 'AXMinimized', false) : false,
    },
  };
}

// ------------------------------------------------------------ AX Tree

function resolveEntry(eid) {
  var entry = _idMap[String(eid)];
  if (!entry) {
    throw new ToolError('元素 id=' + eid + ' 不存在（tree 结果已过期？请重新 tree）');
  }
  if (entry && typeof entry === 'object' && 'node' in entry) {
    return entry;
  }
  return { node: entry, pid: 0, windowHandle: 0, title: '' };
}

function collectWindowHandlesByPid() {
  var byPid = {};
  var infoList = $.CGWindowListCopyWindowInfo(
    $.kCGWindowListOptionAll | $.kCGWindowListExcludeDesktopElements,
    0
  );
  if (!infoList) return byPid;
  var count = Number(infoList.count);
  for (var i = 0; i < count; i++) {
    var dict = infoList.objectAtIndex(i);
    if (nsNumberFromDict(dict, 'kCGWindowLayer') !== 0) continue;
    var handle = nsNumberFromDict(dict, 'kCGWindowNumber');
    var pid = nsNumberFromDict(dict, 'kCGWindowOwnerPID');
    if (!handle || !pid) continue;
    var boundsDict = dict.objectForKey($('kCGWindowBounds'));
    var x = Math.round(nsNumberFromDict(boundsDict, 'X'));
    var y = Math.round(nsNumberFromDict(boundsDict, 'Y'));
    var w = Math.round(nsNumberFromDict(boundsDict, 'Width'));
    var h = Math.round(nsNumberFromDict(boundsDict, 'Height'));
    if (w < 2 || h < 2) continue;
    if (!byPid[pid]) byPid[pid] = [];
    byPid[pid].push({
      handle: handle,
      x: x,
      y: y,
      w: w,
      h: h,
      title: nsStringFromDict(dict, 'kCGWindowName'),
    });
  }
  return byPid;
}

function matchWindowHandle(cands, axWin, winTitle) {
  if (!cands || cands.length === 0) return 0;
  var box = axWindowBbox(axWin);
  var hits = [];
  for (var i = 0; i < cands.length; i++) {
    var c = cands[i];
    if (
      Math.abs(c.x - box.x) <= 4 &&
      Math.abs(c.y - box.y) <= 4 &&
      Math.abs(c.w - box.w) <= 4 &&
      Math.abs(c.h - box.h) <= 4
    ) {
      hits.push(c);
    }
  }
  if (hits.length === 1) return hits[0].handle;
  if (hits.length > 1 && winTitle) {
    for (var j = 0; j < hits.length; j++) {
      if (hits[j].title === winTitle) return hits[j].handle;
    }
  }
  return hits.length > 0 ? hits[0].handle : 0;
}

function buildTreeMeta(element, axRole, controlType) {
  var parts = [];
  if (axRole === 'AXSecureTextField') {
    parts.push('is_password=true');
  } else if (controlType === 'Edit') {
    var val = axCopyStr(element, 'AXValue');
    if (val) parts.push('value=' + escCell(val.slice(0, 80)));
  }
  if (axRole === 'AXCheckBox' || axRole === 'AXRadioButton') {
    var checked = axCopyAttr(element, 'AXValue');
    var num = checked ? Number(ObjC.unwrap(checked)) : 0;
    parts.push(num === 1 ? 'toggle_state=on' : 'toggle_state=off');
  }
  return parts.join(';');
}

function getTree(params) {
  requireAccessibility();
  _idMap = {};
  var includeShell = params && params.includeShell === true;
  var lines = [];
  var deadline = nowSec() + TREE_TIME_BUDGET_SEC;
  var truncated = false;
  var nextId = 1;

  var winHandlesByPid = collectWindowHandlesByPid();

  function visit(node, winTitle, appPid, winHandle, depth) {
    if (lines.length >= MAX_ELEMENTS || nowSec() > deadline) {
      truncated = true;
      return false;
    }

    var axRole = axCopyStr(node, 'AXRole');
    var subrole = axCopyStr(node, 'AXSubrole');
    var label = ROLE_MAP[axRole] || (subrole === 'AXTabButton' ? 'TabItem' : null);

    if (label && (INTERACTIVE[label] || INFORMATIVE[label])) {
      var box = axWindowBbox(node);
      if (box.w >= 1 && box.h >= 1) {
        var name =
          axCopyStr(node, 'AXTitle') ||
          axCopyStr(node, 'AXDescription') ||
          (label === 'Text' ? axCopyStr(node, 'AXValue') : '');
        var eid = nextId++;
        _idMap[String(eid)] = {
          node: node,
          pid: appPid,
          windowHandle: winHandle,
          title: winTitle,
        };
        lines.push(
          eid +
            '|' +
            escCell(winTitle) +
            '|' +
            label +
            '|' +
            escCell(name) +
            '|' +
            box.x + ',' + box.y + ',' + box.w + ',' + box.h +
            '|' +
            buildTreeMeta(node, axRole, label)
        );
        if (lines.length >= MAX_ELEMENTS) {
          truncated = true;
          return false;
        }
      }
    }

    if (depth < 40) {
      var children = axCopyArray(node, 'AXChildren');
      for (var i = 0; i < children.length; i++) {
        if (!visit(children[i], winTitle, appPid, winHandle, depth + 1)) return false;
      }
    }
    return true;
  }

  var ws = $.NSWorkspace.sharedWorkspace;
  var frontApp = ws.frontmostApplication;
  var frontPid = frontApp ? Number(frontApp.processIdentifier) : -1;
  var running = ws.runningApplications;
  var apps = [];
  for (var idx = 0; idx < running.count; idx++) {
    var runningApp = running.objectAtIndex(idx);
    var pid = Number(runningApp.processIdentifier);
    var bundleId = ObjC.unwrap(runningApp.bundleIdentifier) || '';
    var policy = Number(runningApp.activationPolicy);
    // NSApplicationActivationPolicyRegular = 0, Accessory = 1
    if (policy !== 0 && !includeShell) continue;
    if (!includeShell && SHELL_BUNDLE_IDS[String(bundleId).toLowerCase()]) continue;
    apps.push({
      pid: pid,
      order: pid === frontPid ? 0 : 1,
      name: ObjC.unwrap(runningApp.localizedName) || bundleId || '',
    });
  }
  apps.sort(function (a, b) {
    return a.order - b.order;
  });

  for (var a = 0; a < apps.length; a++) {
    if (nowSec() > deadline || lines.length >= MAX_ELEMENTS) {
      truncated = true;
      break;
    }
    var appEl = $.AXUIElementCreateApplication(apps[a].pid);
    setAxTimeout(appEl, 1.5);
    var wins = axCopyArray(appEl, 'AXWindows');
    if (wins.length === 0) continue;
    for (var w = 0; w < wins.length; w++) {
      if (axCopyBool(wins[w], 'AXMinimized', false)) continue;
      var wTitle = axCopyStr(wins[w], 'AXTitle') || apps[a].name;
      var wHandle = matchWindowHandle(winHandlesByPid[apps[a].pid], wins[w], wTitle);
      if (!visit(wins[w], wTitle, apps[a].pid, wHandle, 0)) break;
    }
  }

  var out = ['id|windowTitle|controlType|name|x,y,w,h|metadata'].concat(lines);
  if (truncated) {
    out.push('（结果截断：元素上限 ' + MAX_ELEMENTS + ' 或遍历时限 ' + TREE_TIME_BUDGET_SEC + 's）');
  }
  if (lines.length === 0) {
    out.push('（AX 未发现可枚举控件：目标应用可能未暴露无障碍树，改用 screenshot + 坐标操作）');
  }
  return out.join('\n');
}

// ------------------------------------------------------------ Mouse / Keyboard Injection

function createBgEventSource() {
  try {
    var priv = $.CGEventSourceCreate(CG_EVENT_SOURCE_PRIVATE);
    if (priv) return priv;
  } catch {
    /* fallback below */
  }
  return $.CGEventSourceCreate($.kCGEventSourceStateHIDSystemState);
}

function tagWindowTarget(evt, pid, windowHandle) {
  if (pid > 0) {
    $.CGEventSetIntegerValueField(evt, CG_FIELD_TARGET_UNIX_PID, pid);
  }
  if (windowHandle > 0) {
    $.CGEventSetIntegerValueField(evt, CG_FIELD_WINDOW_UNDER_MOUSE, windowHandle);
    $.CGEventSetIntegerValueField(evt, CG_FIELD_WINDOW_UNDER_MOUSE_HANDLER, windowHandle);
  }
}

function postEventToPid(pid, evt) {
  if (typeof $.CGEventPostToPid !== 'function') {
    throw new ToolError('后台模式：当前 macOS 运行环境缺少 CGEventPostToPid 绑定');
  }
  $.CGEventPostToPid(pid, evt);
}

function quoteWinTitle(title) {
  return title ? '「' + title + '」' : '(无标题)';
}

function resolveBgWindowPoint(params) {
  var win = findWindow({ handle: params.handle });
  if (win.minimized) {
    throw new ToolError('后台模式：窗口已最小化，请先 activate 恢复（后台模式只恢复不抢焦点）');
  }
  var wx = Number(params.wx);
  var wy = Number(params.wy);
  if (!isFinite(wx) || !isFinite(wy)) {
    throw new ToolError('后台模式：handle 动作需要有效的 wx/wy 坐标');
  }
  if (wx < 0 || wy < 0 || wx >= win.w || wy >= win.h) {
    throw new ToolError('坐标在窗口客户区外');
  }
  return {
    pid: win.pid,
    handle: win.handle,
    title: win.title,
    x: Math.round(win.x + wx),
    y: Math.round(win.y + wy),
  };
}

function postMouseEvent(type, pt, button, clickState) {
  var src = $.CGEventSourceCreate($.kCGEventSourceStateHIDSystemState);
  var evt = $.CGEventCreateMouseEvent(src, type, pt, button);
  if (!evt) throw new ToolError('创建 CGEvent 鼠标事件失败');
  if (clickState) {
    $.CGEventSetIntegerValueField(evt, $.kCGMouseEventClickState, clickState);
  }
  $.CGEventPost($.kCGHIDEventTap, evt);
}

function postMouseEventToPid(pid, windowHandle, type, pt, button, clickState) {
  var src = createBgEventSource();
  var evt = $.CGEventCreateMouseEvent(src, type, pt, button);
  if (!evt) throw new ToolError('创建 CGEvent 后台鼠标事件失败');
  tagWindowTarget(evt, pid, windowHandle);
  if (clickState) {
    $.CGEventSetIntegerValueField(evt, $.kCGMouseEventClickState, clickState);
  }
  postEventToPid(pid, evt);
}

function clickAt(x, y, count, right) {
  requireAccessibility();
  var pt = $.CGPointMake(Number(x), Number(y));
  postMouseEvent($.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft, 0);
  sleepSec(0.015);
  var downType = right ? $.kCGEventRightMouseDown : $.kCGEventLeftMouseDown;
  var upType = right ? $.kCGEventRightMouseUp : $.kCGEventLeftMouseUp;
  var button = right ? $.kCGMouseButtonRight : $.kCGMouseButtonLeft;
  for (var state = 1; state <= (count || 1); state++) {
    postMouseEvent(downType, pt, button, state);
    sleepSec(0.02);
    postMouseEvent(upType, pt, button, state);
    if (state < count) sleepSec(0.03);
  }
}

function clickAtPid(pid, windowHandle, x, y, count, right) {
  requireAccessibility();
  var pt = $.CGPointMake(Number(x), Number(y));
  var downType = right ? $.kCGEventRightMouseDown : $.kCGEventLeftMouseDown;
  var upType = right ? $.kCGEventRightMouseUp : $.kCGEventLeftMouseUp;
  var button = right ? $.kCGMouseButtonRight : $.kCGMouseButtonLeft;
  var clicks = count || 1;
  for (var state = 1; state <= clicks; state++) {
    postMouseEventToPid(pid, windowHandle, downType, pt, button, state);
    sleepSec(0.02);
    postMouseEventToPid(pid, windowHandle, upType, pt, button, state);
    if (state < clicks) sleepSec(0.03);
  }
}

function tryAxClickAction(element) {
  var names = axActionNames(element);
  var candidates = ['AXPress', 'AXConfirm', 'AXOpen'];
  for (var i = 0; i < candidates.length; i++) {
    var cand = candidates[i];
    if (names.indexOf(cand) >= 0 && axPerformAction(element, cand)) {
      return cand.replace(/^AX/, '').toLowerCase();
    }
  }
  return null;
}

function click(params, count, right) {
  var label = right ? 'right_click' : (count === 2 ? 'double_click' : 'click');
  var bg = params.bg === true;
  if (params.id !== undefined && params.id !== null) {
    requireAccessibility();
    var eid = parseInt(params.id, 10);
    var entry = resolveEntry(eid);
    var node = entry.node;
    if (!right && count === 1) {
      var acted = tryAxClickAction(node);
      if (acted) return (bg ? 'bg ' : '') + acted + ' id=' + eid;
    }
    var box = axWindowBbox(node);
    if (box.w < 1 || box.h < 1) {
      throw new ToolError('元素无可见区域（id=' + eid + '）');
    }
    var cx = box.x + Math.floor(box.w / 2);
    var cy = box.y + Math.floor(box.h / 2);
    if (bg) {
      if (!(entry.pid > 0)) {
        throw new ToolError('后台模式：元素 id=' + eid + ' 无所属进程，无法定向投递，请重新 tree 或用前台模式');
      }
      clickAtPid(entry.pid, entry.windowHandle || 0, cx, cy, count, right);
      return 'bg posted ' + label + ' id=' + eid + ' (' + cx + ',' + cy + ')';
    }
    clickAt(cx, cy, count, right);
    return label + ' id=' + eid + ' (' + cx + ',' + cy + ')';
  }
  if (bg) {
    if (params.handle === undefined || params.handle === null) {
      throw new ToolError('后台模式：click 需要 id 或 handle+wx,wy（先 tree 或 screenshot(handle) 取图）');
    }
    var target = resolveBgWindowPoint(params);
    clickAtPid(target.pid, target.handle, target.x, target.y, count, right);
    return 'bg posted ' + label + ' → ' + quoteWinTitle(target.title) + ' (' + target.x + ',' + target.y + ')';
  }
  var x = Math.round(Number(params.x || 0));
  var y = Math.round(Number(params.y || 0));
  clickAt(x, y, count, right);
  return label + ' (' + x + ',' + y + ')';
}

function postKeyCode(vk, flags) {
  var src = $.CGEventSourceCreate($.kCGEventSourceStateHIDSystemState);
  var down = $.CGEventCreateKeyboardEvent(src, vk, true);
  var up = $.CGEventCreateKeyboardEvent(src, vk, false);
  if (!down || !up) throw new ToolError('创建 CGEvent 键盘事件失败');
  if (flags) {
    $.CGEventSetFlags(down, flags);
    $.CGEventSetFlags(up, flags);
  }
  $.CGEventPost($.kCGHIDEventTap, down);
  sleepSec(0.015);
  $.CGEventPost($.kCGHIDEventTap, up);
}

function postKeyCodeToPid(pid, vk, flags) {
  var src = createBgEventSource();
  var down = $.CGEventCreateKeyboardEvent(src, vk, true);
  var up = $.CGEventCreateKeyboardEvent(src, vk, false);
  if (!down || !up) throw new ToolError('创建 CGEvent 后台键盘事件失败');
  tagWindowTarget(down, pid, 0);
  tagWindowTarget(up, pid, 0);
  if (flags) {
    $.CGEventSetFlags(down, flags);
    $.CGEventSetFlags(up, flags);
  }
  postEventToPid(pid, down);
  sleepSec(0.015);
  postEventToPid(pid, up);
}

function clonePasteboardItems(pb) {
  var out = [];
  try {
    var items = pb.pasteboardItems;
    if (!items) return { ok: true, items: out };
    var count = Number(items.count);
    for (var i = 0; i < count; i++) {
      var srcItem = items.objectAtIndex(i);
      var types = srcItem.types;
      if (!types) return { ok: false, items: out };
      var dstItem = $.NSPasteboardItem.alloc.init;
      var tCount = Number(types.count);
      var copied = false;
      for (var t = 0; t < tCount; t++) {
        var uti = types.objectAtIndex(t);
        var data = srcItem.dataForType(uti);
        if (data) {
          dstItem.setDataForType(data, uti);
          copied = true;
        }
      }
      if (tCount > 0 && !copied) return { ok: false, items: out };
      if (copied) out.push(dstItem);
    }
    return { ok: true, items: out };
  } catch {
    return { ok: false, items: out };
  }
}

function restorePasteboard(pb, savedItems, prevStr) {
  try {
    pb.clearContents;
    if (savedItems.length > 0) {
      pb.writeObjects($(savedItems));
      return;
    }
    if (prevStr !== undefined && prevStr !== null) {
      pb.setStringForType(prevStr, $.NSPasteboardTypeString);
    }
  } catch {
    /* ignore */
  }
}

function postUnicodeText(text) {
  return postUnicodeTextInternal(text, 0);
}

function postUnicodeTextToPid(pid, text) {
  return postUnicodeTextInternal(text, pid);
}

function postUnicodeTextInternal(text, targetPid) {
  try {
    var toPid = targetPid > 0;
    var src = toPid ? createBgEventSource() : $.CGEventSourceCreate($.kCGEventSourceStateHIDSystemState);
    var tokens = text.split(/(\r\n|\r|\n|\t)/);
    for (var t = 0; t < tokens.length; t++) {
      var seg = tokens[t];
      if (!seg) continue;
      if (seg === '\r\n' || seg === '\r' || seg === '\n') {
        if (toPid) postKeyCodeToPid(targetPid, MAC_VK.enter, 0);
        else postKeyCode(MAC_VK.enter, 0);
        continue;
      }
      if (seg === '\t') {
        if (toPid) postKeyCodeToPid(targetPid, MAC_VK.tab, 0);
        else postKeyCode(MAC_VK.tab, 0);
        continue;
      }
      var offset = 0;
      while (offset < seg.length) {
        var end = Math.min(seg.length, offset + 20);
        if (end < seg.length) {
          var lastCode = seg.charCodeAt(end - 1);
          if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
            end -= 1;
          }
        }
        if (end <= offset) end = Math.min(seg.length, offset + 2);
        var slice = seg.slice(offset, end);
        offset = end;
        var evt = $.CGEventCreateKeyboardEvent(src, 0, true);
        var up = $.CGEventCreateKeyboardEvent(src, 0, false);
        if (!evt || !up) return false;
        var utf16 = $(slice).dataUsingEncoding($.NSUTF16LittleEndianStringEncoding);
        if (!utf16) return false;
        $.CGEventKeyboardSetUnicodeString(evt, slice.length, utf16.bytes);
        $.CGEventKeyboardSetUnicodeString(up, slice.length, utf16.bytes);
        if (toPid) {
          tagWindowTarget(evt, targetPid, 0);
          tagWindowTarget(up, targetPid, 0);
          postEventToPid(targetPid, evt);
          postEventToPid(targetPid, up);
        } else {
          $.CGEventPost($.kCGHIDEventTap, evt);
          $.CGEventPost($.kCGHIDEventTap, up);
        }
        sleepSec(0.01);
      }
    }
    return true;
  } catch {
    return false;
  }
}

function pasteText(text) {
  if (text.length <= 400 && postUnicodeText(text)) {
    return 'Unicode 键入';
  }
  var pb = $.NSPasteboard.generalPasteboard;
  var prevStr = pb.stringForType($.NSPasteboardTypeString);
  var cloned = clonePasteboardItems(pb);
  if (!cloned.ok) {
    if (!postUnicodeText(text)) {
      throw new ToolError('剪贴板备份不完整且创建 CGEvent Unicode 键盘事件失败');
    }
    return 'Unicode 键入（剪贴板备份保护）';
  }
  var savedItems = cloned.items;
  pb.clearContents;
  var okSet = pb.setStringForType($(text), $.NSPasteboardTypeString);
  var afterWriteCount = pb.changeCount;
  if (okSet) {
    try {
      postKeyCode(MAC_VK.v, MOD_FLAGS.cmd);
      sleepSec(0.25);
    } finally {
      if (Number(pb.changeCount) === Number(afterWriteCount)) {
        restorePasteboard(pb, savedItems, prevStr);
      }
    }
    return '剪贴板粘贴';
  }
  restorePasteboard(pb, savedItems, prevStr);
  if (!postUnicodeText(text)) {
    throw new ToolError('创建 CGEvent Unicode 键盘事件失败');
  }
  return 'Unicode 键入（剪贴板回退）';
}

function typeText(params) {
  if (typeof params.text !== 'string') {
    throw new ToolError('type 需要 text 参数');
  }
  requireAccessibility();
  var text = params.text;
  var n = text.length;
  var bg = params.bg === true;

  if (params.id !== undefined && params.id !== null) {
    var eid = parseInt(params.id, 10);
    var entry = resolveEntry(eid);
    var node = entry.node;
    if (axSetAttr(node, 'AXSelectedText', $(text))) {
      return (bg ? 'bg ' : '') + 'text inserted id=' + eid + '（' + n + ' 字符）';
    }
    if (bg) {
      if (!(entry.pid > 0)) {
        throw new ToolError('后台模式：元素不支持 AXSelectedText 插入且无所属进程，请用前台模式');
      }
      var bgBox = axWindowBbox(node);
      if (bgBox.w >= 1 && bgBox.h >= 1) {
        clickAtPid(entry.pid, entry.windowHandle || 0, bgBox.x + Math.floor(bgBox.w / 2), bgBox.y + Math.floor(bgBox.h / 2), 1, false);
        sleepSec(0.04);
      }
      if (!postUnicodeTextToPid(entry.pid, text)) {
        throw new ToolError('后台模式：向目标进程投递文本事件失败');
      }
      return 'bg posted ' + n + ' chars id=' + eid;
    }
    if (!axSetAttr(node, 'AXFocused', $.kCFBooleanTrue)) {
      var box = axWindowBbox(node);
      if (box.w >= 1 && box.h >= 1) {
        clickAt(box.x + Math.floor(box.w / 2), box.y + Math.floor(box.h / 2), 1, false);
      }
    }
    sleepSec(0.06);
    var via = pasteText(text);
    return 'typed id=' + eid + '（' + n + ' 字符，' + via + '）';
  }

  if (bg) {
    if (params.handle === undefined || params.handle === null) {
      throw new ToolError('后台模式：type 需要 id 或 handle+wx,wy（先 tree 或 screenshot(handle) 取图）');
    }
    var target = resolveBgWindowPoint(params);
    clickAtPid(target.pid, target.handle, target.x, target.y, 1, false);
    sleepSec(0.04);
    if (!postUnicodeTextToPid(target.pid, text)) {
      throw new ToolError('后台模式：向目标进程投递文本事件失败');
    }
    return 'bg posted ' + n + ' chars → ' + quoteWinTitle(target.title);
  }
  if (params.focused === true) {
    var viaFocused = pasteText(text);
    return 'typed → 当前焦点（' + n + ' 字符，' + viaFocused + '）';
  }

  var x = Math.round(Number(params.x || 0));
  var y = Math.round(Number(params.y || 0));
  clickAt(x, y, 1, false);
  sleepSec(0.06);
  var viaCoord = pasteText(text);
  return 'typed (' + x + ',' + y + ')（' + n + ' 字符，' + viaCoord + '）';
}

function scroll(params) {
  requireAccessibility();
  var delta = Math.round(Number(params.delta || 0));
  if (params.bg === true) {
    if (delta === 0) {
      return 'bg scroll delta=0 (no-op)';
    }
    var pid = 0;
    var winHandle = 0;
    var gx = 0;
    var gy = 0;
    var targetLabel = '';
    if (params.id !== undefined && params.id !== null) {
      var eid = parseInt(params.id, 10);
      var entry = resolveEntry(eid);
      if (!(entry.pid > 0)) {
        throw new ToolError('后台模式：元素 id=' + eid + ' 无所属进程，无法投递滚轮');
      }
      var box = axWindowBbox(entry.node);
      if (box.w < 1 || box.h < 1) {
        throw new ToolError('元素无可见区域（id=' + eid + '）');
      }
      pid = entry.pid;
      winHandle = entry.windowHandle || 0;
      gx = box.x + Math.floor(box.w / 2);
      gy = box.y + Math.floor(box.h / 2);
      targetLabel = 'id=' + eid;
    } else if (params.handle !== undefined && params.handle !== null) {
      var target = resolveBgWindowPoint(params);
      pid = target.pid;
      winHandle = target.handle;
      gx = target.x;
      gy = target.y;
      targetLabel = quoteWinTitle(target.title);
    } else {
      throw new ToolError('后台模式：scroll 需要 id 或 handle+wx,wy（screenshot(handle) 先取图）');
    }
    var bgNotches = Math.max(1, Math.round(Math.abs(delta) / 120));
    var bgDir = delta >= 0 ? 1 : -1;
    var bgSrc = createBgEventSource();
    var bgPt = $.CGPointMake(gx, gy);
    for (var s = 0; s < bgNotches; s++) {
      var bgEvt =
        typeof $.CGEventCreateScrollWheelEvent2 === 'function'
          ? $.CGEventCreateScrollWheelEvent2(bgSrc, $.kCGScrollEventUnitLine, 1, bgDir, 0, 0)
          : $.CGEventCreateScrollWheelEvent(bgSrc, $.kCGScrollEventUnitLine, 1, bgDir);
      if (!bgEvt) throw new ToolError('创建 CGEvent 后台滚轮事件失败');
      if (typeof $.CGEventSetLocation === 'function') {
        $.CGEventSetLocation(bgEvt, bgPt);
      }
      tagWindowTarget(bgEvt, pid, winHandle);
      postEventToPid(pid, bgEvt);
      if (s + 1 < bgNotches) sleepSec(0.02);
    }
    return 'bg posted wheel delta=' + delta + ' → ' + targetLabel;
  }
  var x = Math.round(Number(params.x || 0));
  var y = Math.round(Number(params.y || 0));
  if (delta === 0) {
    return 'scroll (' + x + ',' + y + ') delta=0 (no-op)';
  }
  postMouseEvent($.kCGEventMouseMoved, $.CGPointMake(x, y), $.kCGMouseButtonLeft, 0);
  sleepSec(0.02);

  var notches = Math.max(1, Math.round(Math.abs(delta) / 120));
  var dir = delta >= 0 ? 1 : -1;
  var src = $.CGEventSourceCreate($.kCGEventSourceStateHIDSystemState);
  for (var i = 0; i < notches; i++) {
    var evt =
      typeof $.CGEventCreateScrollWheelEvent2 === 'function'
        ? $.CGEventCreateScrollWheelEvent2(src, $.kCGScrollEventUnitLine, 1, dir, 0, 0)
        : $.CGEventCreateScrollWheelEvent(src, $.kCGScrollEventUnitLine, 1, dir);
    if (!evt) throw new ToolError('创建 CGEvent 滚轮事件失败');
    $.CGEventPost($.kCGHIDEventTap, evt);
    if (i + 1 < notches) sleepSec(0.02);
  }
  return 'scroll (' + x + ',' + y + ') delta=' + delta;
}

// ------------------------------------------------------------ Hotkey Parser

function lookupMacKey(name) {
  var k = String(name || '').trim().toLowerCase();
  if (k.length > 1) k = k.replace(/_/g, '');
  if (k === 'plus') return { vk: MAC_VK['='], needsShift: true };
  if (k in MAC_VK) return { vk: MAC_VK[k], needsShift: false };
  return null;
}

function splitFriendlyTokens(text) {
  var tokens = text.split('+');
  if (tokens.length >= 3 && tokens[0].trim() !== '' && tokens[tokens.length - 1].trim() === '' && tokens[tokens.length - 2].trim() === '') {
    return tokens.slice(0, -2).concat(['plus']);
  }
  return tokens;
}

function parseFriendlyCombo(tokens) {
  var flags = 0;
  for (var i = 0; i < tokens.length - 1; i++) {
    var raw = tokens[i].trim().toLowerCase();
    if (raw === '') {
      flags |= MOD_FLAGS.shift;
      continue;
    }
    if (!(raw in MOD_FLAGS)) {
      throw new ToolError('hotkey 非法修饰键：' + tokens[i]);
    }
    flags |= MOD_FLAGS[raw];
  }
  var lastTok = tokens[tokens.length - 1];
  var mapped = lookupMacKey(lastTok);
  if (!mapped) {
    throw new ToolError('hotkey 非法键名：' + (lastTok.trim() || '（空）'));
  }
  if (mapped.needsShift) flags |= MOD_FLAGS.shift;
  return { vk: mapped.vk, flags: flags };
}

function parseLegacyCombo(text) {
  var flags = 0;
  var mapped = null;
  for (var i = 0; i < text.length; i++) {
    var c = text[i];
    if (c === '^') flags |= MOD_FLAGS.ctrl;
    else if (c === '%') flags |= MOD_FLAGS.alt;
    else if (c === '+') flags |= MOD_FLAGS.shift;
    else if (c === '~') mapped = { vk: MAC_VK.enter, needsShift: false };
    else if (c === '{') {
      var end = text.indexOf('}', i);
      if (end < 0) throw new ToolError('hotkey 语法错误（未闭合 {）：' + text);
      var inner = text.slice(i + 1, end).trim();
      var lower = inner.toLowerCase();
      if (lower === 'win' || lower === 'cmd' || lower === 'command') {
        flags |= MOD_FLAGS.cmd;
      } else {
        mapped = lookupMacKey(inner);
        if (!mapped) throw new ToolError('hotkey 无法识别的键名：{' + inner + '}');
      }
      i = end;
    } else if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) {
      mapped = lookupMacKey(c);
    } else {
      throw new ToolError('hotkey 无法识别的记号：' + c);
    }
  }
  if (!mapped) throw new ToolError('hotkey 语法错误（无按键）：' + text);
  if (mapped.needsShift) flags |= MOD_FLAGS.shift;
  return { vk: mapped.vk, flags: flags };
}

function hotkey(params) {
  var keys = params.keys;
  if (typeof keys !== 'string' || !keys.trim()) {
    throw new ToolError('hotkey 需要 keys 参数（如 "cmd+space"、"ctrl+shift+esc"、"^c"）');
  }
  requireAccessibility();

  var text = keys.trim();
  var combo = null;
  if (text.indexOf('{') < 0) {
    var tokens = splitFriendlyTokens(text);
    var first = tokens[0].trim().toLowerCase();
    var isFriendly = tokens.length === 1 ? Boolean(lookupMacKey(first)) : (first in MOD_FLAGS);
    if (isFriendly) combo = parseFriendlyCombo(tokens);
  }
  if (!combo && /[\^%+~{}()[\]]/.test(text)) {
    combo = parseLegacyCombo(text);
  }
  if (!combo) {
    throw new ToolError(
      'hotkey 无法识别的键名：' +
        keys +
        '（单键用友好键名 enter/esc/tab/delete/backspace/home/end/pageup/pagedown/方向键/f1..f20，组合用 cmd+a / ctrl+a 友好语法）'
    );
  }
  if (params.bg === true) {
    var targetPid = 0;
    var targetLabel = '';
    if (params.handle !== undefined && params.handle !== null) {
      var win = findWindow({ handle: params.handle });
      targetPid = win.pid;
      targetLabel = quoteWinTitle(win.title);
    } else if (params.id !== undefined && params.id !== null) {
      var eid = parseInt(params.id, 10);
      var entry = resolveEntry(eid);
      targetPid = entry.pid;
      targetLabel = entry.title ? quoteWinTitle(entry.title) : 'id=' + eid;
    } else {
      throw new ToolError('后台模式：hotkey 需要目标窗口（handle 或元素 id）');
    }
    if (!(targetPid > 0)) {
      throw new ToolError('后台模式：无法确定目标窗口进程，无法投递快捷键');
    }
    postKeyCodeToPid(targetPid, combo.vk, combo.flags);
    return 'bg posted hotkey ' + keys + ' → ' + targetLabel;
  }
  postKeyCode(combo.vk, combo.flags);
  return 'hotkey ' + keys;
}

// ------------------------------------------------------------ Capture & Launch

function readJpegMetaAndBlank(nsData) {
  var rep = $.NSBitmapImageRep.imageRepWithData(nsData);
  if (!rep) return { imgW: 0, imgH: 0, blank: false };
  var imgW = Number(rep.pixelsWide);
  var imgH = Number(rep.pixelsHigh);
  // Sample luminance across coarse grid to detect solid/blank Screen-Recording blocked frames.
  var cols = Math.min(16, imgW);
  var rows = Math.min(16, imgH);
  if (cols <= 0 || rows <= 0) return { imgW: imgW, imgH: imgH, blank: false };
  var sum = 0;
  var sumSq = 0;
  var n = 0;
  for (var ry = 0; ry < rows; ry++) {
    var py = Math.floor((ry * imgH) / rows);
    for (var rx = 0; rx < cols; rx++) {
      var px = Math.floor((rx * imgW) / cols);
      var color = rep.colorAtXY(px, py);
      if (!color) continue;
      var srgb = color.colorUsingColorSpace($.NSColorSpace.sRGBColorSpace) || color;
      var luma =
        0.2126 * Number(srgb.redComponent) +
        0.7152 * Number(srgb.greenComponent) +
        0.0722 * Number(srgb.blueComponent);
      sum += luma;
      sumSq += luma * luma;
      n += 1;
    }
  }
  var blank = false;
  if (n > 1) {
    var mean = sum / n;
    var variance = Math.max(0, sumSq / n - mean * mean);
    blank = Math.sqrt(variance) < 0.01;
  }
  return { imgW: imgW, imgH: imgH, blank: blank };
}

function resizeJpegIfNeeded(tmpPath, maxDim) {
  var res = runCommand('/usr/bin/sips', [
    '-Z',
    String(maxDim),
    '-s',
    'format',
    'jpeg',
    '-s',
    'formatOptions',
    String(SHOT_JPEG_QUALITY),
    tmpPath,
  ]);
  return res.status === 0;
}

function finalizeCapturedJpeg(tmpPath, maxDim, errLabel) {
  var data = $.NSData.dataWithContentsOfFile($(tmpPath));
  if (!data || Number(data.length) === 0) {
    throw new ToolError(errLabel + '为空（请检查系统屏幕录制权限）');
  }
  var meta = readJpegMetaAndBlank(data);
  if (Math.max(meta.imgW, meta.imgH) > maxDim) {
    if (resizeJpegIfNeeded(tmpPath, maxDim)) {
      var resized = $.NSData.dataWithContentsOfFile($(tmpPath));
      if (resized && Number(resized.length) > 0) {
        data = resized;
        meta = readJpegMetaAndBlank(data);
      }
    }
  }
  return {
    b64: ObjC.unwrap(data.base64EncodedStringWithOptions(0)),
    meta: meta,
  };
}

function captureTempFile() {
  var uuid = ObjC.unwrap($.NSUUID.UUID.UUIDString);
  return ObjC.unwrap($.NSTemporaryDirectory()) + '/cyberslots-cap-' + uuid + '.jpg';
}

function captureWindow(params) {
  if (params.handle === undefined || params.handle === null) {
    throw new ToolError('capture_window 需要 handle 参数');
  }
  var wid = parseInt(params.handle, 10);
  var windows = listWindows().windows;
  var win = null;
  for (var i = 0; i < windows.length; i++) {
    if (windows[i].handle === wid) {
      win = windows[i];
      break;
    }
  }
  if (!win) {
    throw new ToolError('窗口截图失败（handle 无效或窗口已关闭）');
  }
  if (win.minimized) {
    throw new ToolError('窗口已最小化，无法截取（先 activate 恢复）');
  }

  var tmp = captureTempFile();
  try {
    var sc = runCommand('/usr/sbin/screencapture', ['-l', String(wid), '-o', '-x', '-t', 'jpg', tmp]);
    if (sc.status !== 0) {
      throw new ToolError('窗口截图失败（screencapture status=' + sc.status + '，请检查屏幕录制权限）');
    }
    var finalized = finalizeCapturedJpeg(tmp, SHOT_MAX_DIM, '窗口截图');
    var meta = finalized.meta;
    var out = {
      image: finalized.b64,
      handle: wid,
      w: win.w,
      h: win.h,
      imgW: meta.imgW || win.w,
      imgH: meta.imgH || win.h,
    };
    if (meta.blank) out.blank = true;
    return out;
  } finally {
    $.NSFileManager.defaultManager.removeItemAtPathError($(tmp), $());
  }
}

function captureScreen(params) {
  var rawMax = params.maxDim;
  var maxDim = typeof rawMax === 'number' && isFinite(rawMax) ? Math.round(rawMax) : SHOT_MAX_DIM;
  maxDim = Math.max(64, Math.min(4096, maxDim));

  var screenSz = getScreenSize();
  var rx = typeof params.x === 'number' ? Math.round(params.x) : 0;
  var ry = typeof params.y === 'number' ? Math.round(params.y) : 0;
  var rw = typeof params.w === 'number' && params.w > 0 ? Math.round(params.w) : screenSz.width;
  var rh = typeof params.h === 'number' && params.h > 0 ? Math.round(params.h) : screenSz.height;

  var tmp = captureTempFile();
  try {
    var scArgs = ['-x', '-t', 'jpg', '-R', rx + ',' + ry + ',' + rw + ',' + rh, tmp];
    var sc = runCommand('/usr/sbin/screencapture', scArgs);
    if (sc.status !== 0) {
      throw new ToolError('主屏截图失败（请检查系统设置 → 隐私与安全性 → 屏幕录制权限）');
    }
    var finalized = finalizeCapturedJpeg(tmp, maxDim, '主屏截图');
    var meta = finalized.meta;
    var out = {
      image: finalized.b64,
      w: rw,
      h: rh,
      imgW: meta.imgW || Math.min(rw, maxDim),
      imgH: meta.imgH || Math.min(rh, maxDim),
    };
    if (meta.blank) out.blank = true;
    return out;
  } finally {
    $.NSFileManager.defaultManager.removeItemAtPathError($(tmp), $());
  }
}

var APP_ALIASES = {
  chrome: 'google chrome',
  edge: 'microsoft edge',
  msedge: 'microsoft edge',
  brave: 'brave browser',
  vscode: 'visual studio code',
  code: 'visual studio code',
  iterm: 'iterm',
  iterm2: 'iterm',
  notepad: 'textedit',
};

function findBundleByName(name) {
  var fm = $.NSFileManager.defaultManager;
  var rawNeedle = name.toLowerCase().replace(/\.app$/i, '').trim();
  var needle = APP_ALIASES[rawNeedle] || rawNeedle;
  var compactNeedle = needle.replace(/[\s_-]+/g, '');
  var home = ObjC.unwrap($.NSHomeDirectory());
  var bases = ['/Applications', home + '/Applications', '/System/Applications', '/System/Applications/Utilities'];
  var fuzzyMatch = null;
  for (var i = 0; i < bases.length; i++) {
    var entries = ObjC.unwrap(fm.contentsOfDirectoryAtPathError($(bases[i]), $())) || [];
    for (var j = 0; j < entries.length; j++) {
      var entry = String(ObjC.unwrap(entries[j]));
      if (!/\.app$/i.test(entry)) continue;
      var stem = entry.slice(0, -4).toLowerCase();
      if (stem === needle || stem === rawNeedle) {
        return bases[i] + '/' + entry;
      }
      if (!fuzzyMatch && compactNeedle && stem.replace(/[\s_-]+/g, '') === compactNeedle) {
        fuzzyMatch = bases[i] + '/' + entry;
      }
    }
  }
  return fuzzyMatch;
}

function spawnDetachedTask(execPath, args) {
  var task = $.NSTask.alloc.init;
  task.launchPath = $('/bin/sh');
  task.arguments = $(['-c', '/usr/bin/nohup "$@" >/dev/null 2>&1 </dev/null &', 'cyberslots-launch', execPath].concat(args || []));
  task.standardInput = $.NSFileHandle.fileHandleWithNullDevice;
  task.standardOutput = $.NSFileHandle.fileHandleWithNullDevice;
  task.standardError = $.NSFileHandle.fileHandleWithNullDevice;
  task.launch;
  task.waitUntilExit;
  if (Number(task.terminationStatus) !== 0) {
    throw new ToolError('launch 独立进程启动失败：/bin/sh exited ' + Number(task.terminationStatus));
  }
  return undefined;
}

function launch(params) {
  var path = typeof params.path === 'string' && params.path.trim() ? params.path.trim() : null;
  var name = typeof params.name === 'string' && params.name.trim() ? params.name.trim() : null;
  var args = Array.isArray(params.args) ? params.args.filter(function (a) { return typeof a === 'string'; }) : [];
  var fm = $.NSFileManager.defaultManager;

  var target = path;
  if (!target) {
    if (!name) throw new ToolError('launch 需要 name / path 参数之一');
    target = findBundleByName(name);
    if (!target) {
      var which = runCommand('/usr/bin/which', [name]);
      if (which.status === 0 && which.stdout.trim()) {
        target = which.stdout.trim().split('\n')[0];
      }
    }
    if (!target) {
      throw new ToolError('launch：按名称找不到应用 "' + name + '"（已尝试 /Applications、~/Applications、/System/Applications 与 PATH）');
    }
  } else if (!fm.fileExistsAtPath($(target))) {
    throw new ToolError('launch：找不到目标文件或应用包 ' + target);
  }

  if (/\.app\/?$/i.test(target)) {
    var cleanBundle = target.replace(/\/+$/, '');
    var openArgs = (params.bg === true ? ['-g'] : []).concat(
      args.length > 0 ? ['-n', '-a', cleanBundle, '--args'].concat(args) : ['-a', cleanBundle]
    );
    var openRes = runCommand('/usr/bin/open', openArgs);
    if (openRes.status !== 0) {
      throw new ToolError('launch 启动失败：' + (openRes.stderr.trim() || 'open exited ' + openRes.status));
    }
    return { ok: true, resolvedPath: cleanBundle };
  }

  var pid = spawnDetachedTask(target, args);
  return { ok: true, resolvedPath: target, ...(typeof pid === 'number' ? { pid: pid } : {}) };
}

// ------------------------------------------------------------ Protocol Loop

function dispatch(method, params) {
  if (method === 'capture_screen') return captureScreen(params);
  if (method === 'capture_window') return captureWindow(params);
  if (method === 'get_tree' || method === 'tree') return getTree(params);
  if (method === 'click') return click(params, 1, false);
  if (method === 'double_click') return click(params, 2, false);
  if (method === 'right_click') return click(params, 1, true);
  if (method === 'type') return typeText(params);
  if (method === 'scroll') return scroll(params);
  if (method === 'hotkey') return hotkey(params);
  if (method === 'list_windows') return listWindows();
  if (method === 'activate') return activate(params);
  if (method === 'launch') return launch(params);
  if (method === 'get_screen_size') return getScreenSize();
  throw new ToolError('unknown method: ' + method);
}

function writeJsonLine(obj) {
  var line = JSON.stringify(obj) + '\n';
  var data = $(line).dataUsingEncoding($.NSUTF8StringEncoding);
  $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
}

function main() {
  var stdin = $.NSFileHandle.fileHandleWithStandardInput;
  var buf = $.NSMutableData.data;

  while (true) {
    var chunk = stdin.availableData;
    var len = Number(chunk.length);
    if (len === 0) break;
    buf.appendData(chunk);

    var nlSep = $('\n').dataUsingEncoding($.NSUTF8StringEncoding);
    while (true) {
      var bufLen = Number(buf.length);
      if (bufLen === 0) break;
      var nlRange = buf.rangeOfDataOptionsRange(
        nlSep,
        0,
        $.NSMakeRange(0, bufLen)
      );
      var nlLoc = Number(nlRange.location);
      var nlLen = Number(nlRange.length);
      if (!(nlLoc >= 0) || nlLen <= 0 || nlLoc >= bufLen) break;

      var lineData = buf.subdataWithRange($.NSMakeRange(0, nlLoc));
      var tailOffset = nlLoc + nlLen;
      var tailData = buf.subdataWithRange($.NSMakeRange(tailOffset, bufLen - tailOffset));
      buf.setData(tailData);

      var line = (ObjC.unwrap($.NSString.alloc.initWithDataEncoding(lineData, $.NSUTF8StringEncoding)) || '').trim();
      if (!line) continue;

      var reqId = null;
      try {
        var msg = JSON.parse(line);
        reqId = msg.id !== undefined ? msg.id : null;
        var method = msg.method;
        var params = msg.params || {};
        var result = dispatch(method, params);
        writeJsonLine({ id: reqId, result: result });
      } catch (err) {
        var errMsg = err && err.message ? String(err.message) : String(err);
        writeJsonLine({ id: reqId, error: errMsg });
      }
    }
  }
}

main();

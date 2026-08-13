// ToastRegistrar - CyberSlots Windows toast activation helper.
//
// Compiled by the main process with the .NET Framework 4.x csc.exe (no NuGet
// dependencies) into userData/notify-sidecar/toast-registrar.exe and run once
// per app launch. Windows only routes toast click activations back into the
// app that owns the toast's AppUserModelID; that route is resolved through a
// Start Menu shortcut whose AUMID matches. Previously there was no Start Menu
// shortcut at all in dev mode, so clicking a toast did nothing - this helper
// guarantees the shortcut always exists and is up to date.
//
// Usage:
//   toast-registrar.exe <lnkPath> <targetPath> <targetArgs> <iconPath> <aumid>
//
// stdout: one JSON line {"ok","skipped","shortcut","error"}; exit 0/1.
// Idempotent: when the existing shortcut already targets the same
// executable/args and carries the same AUMID, it is left untouched.

using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

namespace CyberSlots
{
    internal static class ToastRegistrar
    {
        private static readonly Guid APP_USER_MODEL_ID_KEY =
            new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
        private const uint PROPID_APP_USER_MODEL_ID = 5;
        private const ushort VT_LPWSTR = 31;

        [ComImport]
        [Guid("00021401-0000-0000-C000-000000000046")]
        internal class ShellLink { }

        [ComImport]
        [Guid("000214F9-0000-0000-C000-000000000046")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        internal interface IShellLinkW
        {
            void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszFile, int cch, IntPtr pfd, uint fFlags);
            void GetIDList(out IntPtr ppidl);
            void SetIDList(IntPtr pidl);
            void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszName, int cch);
            void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
            void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszDir, int cch);
            void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
            void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszArgs, int cch);
            void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
            void GetHotkey(out ushort pwHotkey);
            void SetHotkey(ushort wHotkey);
            void GetShowCmd(out int piShowCmd);
            void SetShowCmd(int iShowCmd);
            void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszIconPath, int cch, out int piIcon);
            void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
            void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, uint dwReserved);
            void Resolve(IntPtr hwnd, uint fFlags);
            void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
        }

        [ComImport]
        [Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        internal interface IPropertyStore
        {
            void GetCount(out uint cProps);
            void GetAt(uint iProp, out PropertyKey pkey);
            void GetValue(ref PropertyKey pkey, out PropVariant pv);
            void SetValue(ref PropertyKey pkey, ref PropVariant pv);
            void Commit();
        }

        [StructLayout(LayoutKind.Sequential, Pack = 4)]
        internal struct PropertyKey
        {
            public Guid fmtid;
            public uint pid;
        }

        [StructLayout(LayoutKind.Explicit)]
        internal struct PropVariant
        {
            [FieldOffset(0)]
            public ushort vt;
            [FieldOffset(8)]
            public IntPtr ptr;
        }

        [STAThread]
        internal static int Main(string[] args)
        {
            if (args.Length < 5)
            {
                WriteResult("", false, false, "usage: <lnkPath> <targetPath> <targetArgs> <iconPath> <aumid>");
                return 1;
            }
            string lnk = args[0];
            string target = args[1];
            string lnkArgs = args[2];
            string icon = args[3];
            string aumid = args[4];
            try
            {
            if (ShortcutValid(lnk, target, lnkArgs, icon, aumid))
                {
                    WriteResult(lnk, true, true, "");
                    return 0;
                }
                string error;
                if (!WriteShortcut(lnk, target, lnkArgs, icon, aumid, out error))
                {
                    WriteResult(lnk, false, false, error);
                    return 1;
                }
                WriteResult(lnk, true, false, "");
                return 0;
            }
            catch (Exception ex)
            {
                WriteResult("", false, false, ex.Message);
                return 1;
            }
        }

        private static bool ShortcutValid(string lnk, string target, string lnkArgs,
            string icon, string aumid)
        {
            if (!File.Exists(lnk)) return false;
            string curTarget;
            string curArgs;
            bool readOk = ReadViaWsh(lnk, out curTarget, out curArgs);
            if (!readOk) return false;
            string curAumid = ReadAumid(lnk);
            string curIcon;
            int curIconIndex;
            ReadIconViaCom(lnk, out curIcon, out curIconIndex);
            return String.Equals(curTarget, target, StringComparison.OrdinalIgnoreCase)
                && String.Equals(curArgs == null ? "" : curArgs,
                                 lnkArgs == null ? "" : lnkArgs, StringComparison.Ordinal)
                && String.Equals(curAumid, aumid, StringComparison.OrdinalIgnoreCase)
                && String.Equals(curIcon == null ? "" : curIcon,
                                 icon == null ? "" : icon, StringComparison.OrdinalIgnoreCase)
                && curIconIndex == 0;
        }

        private static void ReadIconViaCom(string lnk, out string icon, out int iconIndex)
        {
            // 通过 IShellLinkW 读取 IconLocation；失败时按「图标不一致」处理（重写）。
            icon = "";
            iconIndex = -1;
            try
            {
                ShellLink link = new ShellLink();
                IShellLinkW sl = (IShellLinkW)link;
                StringBuilder sb = new StringBuilder(1024);
                sl.GetIconLocation(sb, sb.Capacity, out iconIndex);
                icon = sb.ToString();
            }
            catch
            {
                icon = "";
                iconIndex = -1;
            }
        }

        private static bool ReadViaWsh(string lnk, out string target, out string args)
        {
            target = "";
            args = "";
            try
            {
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) return false;
                object shell = Activator.CreateInstance(shellType);
                object sc = shellType.InvokeMember("CreateShortcut",
                    BindingFlags.InvokeMethod, null, shell, new object[] { lnk });
                Type scType = sc.GetType();
                target = (string)scType.InvokeMember("TargetPath",
                    BindingFlags.GetProperty, null, sc, null);
                args = (string)scType.InvokeMember("Arguments",
                    BindingFlags.GetProperty, null, sc, null);
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static string ReadAumid(string lnk)
        {
            // 通过 Shell.Application 的 ExtendedProperty 读取 .lnk 的 AppUserModelID。
            // 注意不可用 SHGetPropertyStoreFromParsingName 渠道：它对 .lnk 返回的
            // property store 不含 IShellLink 写入的扩展属性（实测恒为空白）。
            try
            {
                Type shellType = Type.GetTypeFromProgID("Shell.Application");
                if (shellType == null) return "";
                object shell = Activator.CreateInstance(shellType);
                object folder = null;
                object file = null;
                try
                {
                    folder = shellType.InvokeMember("Namespace",
                        BindingFlags.InvokeMethod, null, shell,
                        new object[] { Path.GetDirectoryName(lnk) });
                    Type folderType = folder.GetType();
                    file = folderType.InvokeMember("ParseName",
                        BindingFlags.InvokeMethod, null, folder,
                        new object[] { Path.GetFileName(lnk) });
                    Type fileType = file.GetType();
                    object val = fileType.InvokeMember("ExtendedProperty",
                        BindingFlags.InvokeMethod, null, file,
                        new object[] { "System.AppUserModel.ID" });
                    return val == null ? "" : (string)val;
                }
                finally
                {
                    if (file != null) Marshal.FinalReleaseComObject(file);
                    if (folder != null) Marshal.FinalReleaseComObject(folder);
                    if (shell != null) Marshal.FinalReleaseComObject(shell);
                }
            }
            catch
            {
                return "";
            }
        }

        private static bool WriteShortcut(string lnk, string target, string lnkArgs,
            string icon, string aumid, out string error)
        {
            error = "";
            try
            {
                string dir = Path.GetDirectoryName(lnk);
                if (!String.IsNullOrEmpty(dir) && !Directory.Exists(dir))
                    Directory.CreateDirectory(dir);

                ShellLink link = new ShellLink();
                IShellLinkW sl = (IShellLinkW)link;
                sl.SetPath(target);
                if (!String.IsNullOrEmpty(lnkArgs)) sl.SetArguments(lnkArgs);
                if (!String.IsNullOrEmpty(icon)) sl.SetIconLocation(icon, 0);
                sl.SetDescription("CyberSlots");

                IPropertyStore store = (IPropertyStore)link;
                PropertyKey key;
                key.fmtid = APP_USER_MODEL_ID_KEY;
                key.pid = PROPID_APP_USER_MODEL_ID;
                PropVariant pv;
                pv.vt = VT_LPWSTR;
                pv.ptr = Marshal.StringToCoTaskMemUni(aumid);
                try
                {
                    store.SetValue(ref key, ref pv);
                    store.Commit();
                }
                finally
                {
                    Marshal.FreeCoTaskMem(pv.ptr);
                }

                IntPtr unknown = Marshal.GetIUnknownForObject(link);
                try
                {
                    Guid iid = typeof(IPersistFile).GUID;
                    IntPtr pfPtr;
                    int hr = Marshal.QueryInterface(unknown, ref iid, out pfPtr);
                    if (hr != 0)
                    {
                        error = "QueryInterface(IPersistFile) failed: " + hr;
                        return false;
                    }
                    try
                    {
                        IPersistFile pf = (IPersistFile)Marshal.GetObjectForIUnknown(pfPtr);
                        pf.Save(lnk, true);
                    }
                    finally
                    {
                        Marshal.Release(pfPtr);
                    }
                }
                finally
                {
                    Marshal.Release(unknown);
                }
                return true;
            }
            catch (Exception ex)
            {
                error = ex.Message;
                return false;
            }
        }

        private static void WriteResult(string shortcut, bool ok, bool skipped, string error)
        {
            Console.WriteLine("{\"ok\":" + (ok ? "true" : "false") +
                ",\"skipped\":" + (skipped ? "true" : "false") +
                ",\"shortcut\":" + JsonEscape(shortcut) +
                ",\"error\":" + JsonEscape(error) + "}");
        }

        private static string JsonEscape(string s)
        {
            if (s == null) return "null";
            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            foreach (char c in s)
            {
                if (c == '"') sb.Append("\\\"");
                else if (c == '\\') sb.Append("\\\\");
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\r') sb.Append("\\r");
                else if (c == '\t') sb.Append("\\t");
                else sb.Append(c);
            }
            sb.Append('"');
            return sb.ToString();
        }
    }
}

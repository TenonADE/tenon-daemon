// 只核对作为标准输入继承的那条连接。验证前不向管道写入任何内容。
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;

internal static class PipeOwner {
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int handle);
    [DllImport("kernel32.dll")] static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static int Main() {
        uint pid;
        if (!GetNamedPipeServerProcessId(GetStdHandle(-10), out pid)) return 1;
        const uint QueryLimitedInformation = 0x1000, TokenQuery = 8;
        IntPtr process = OpenProcess(QueryLimitedInformation, false, pid);
        if (process == IntPtr.Zero) return 1;
        try {
            IntPtr token;
            if (!OpenProcessToken(process, TokenQuery, out token)) return 1;
            try {
                using (var server = new WindowsIdentity(token))
                using (var client = WindowsIdentity.GetCurrent())
                    return client.User.Equals(server.User) ? 0 : 1;
            } finally { CloseHandle(token); }
        } finally { CloseHandle(process); }
    }
}

import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { join } from "node:path";

// Windows PowerShell 5.1 随 Windows 提供。路径只通过环境变量传入，不能进入脚本字符串。
function protect(target: string, script: string) {
  execFileSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", `
      $ErrorActionPreference = 'Stop'
      $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
      $path = $env:TENON_ACL_TARGET
      ${script}`],
    { env: { ...process.env, TENON_ACL_TARGET: target }, windowsHide: true, timeout: 10000 });
}

/** 只处理 Tenon 自建的私有目录。禁止来自共享父目录的继承授权。 */
export function protectDirectory(path: string) {
  protect(path, `
    $dir = Get-Item -Force -LiteralPath $path
    if (!$dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe directory' }
    $acl = $dir.GetAccessControl()
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
    if (!$owner.Equals($sid) -and !$owner.IsWellKnown([Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid)) {
      throw 'Unexpected owner'
    }
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in $acl.Access) { $acl.RemoveAccessRuleSpecific($rule) }
    $acl.SetOwner($sid)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    $dir.SetAccessControl($acl)
  `);
}

/** 设置完成之前不处理任何请求。禁止来自网络的用户，包括同名登录。 */
export function protectPipe(path: string) {
  protect(path.slice(path.lastIndexOf("\\") + 1), `
    $rights = [IO.Pipes.PipeAccessRights]'ReadWrite, ReadPermissions, ChangePermissions'
    $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $path, $rights, 'None', 'Identification', 'None')
    try {
      $pipe.Connect(3000)
      $acl = [IO.Pipes.PipeSecurity]::new()
      $acl.SetAccessRuleProtection($true, $false)
      $network = [Security.Principal.SecurityIdentifier]::new('S-1-5-2')
      $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($network, 'FullControl', 'Deny'))
      $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($sid, 'FullControl', 'Allow'))
      $pipe.SetAccessControl($acl)
    } finally { $pipe.Dispose() }
  `);
}

/** 桌面和 CLI 共用。复制当前连接的句柄供系统查询服务端 SID，绝不另连同名管道代验。 */
export async function connectWindowsPipe(path: string) {
  const socket = connect(path);
  await once(socket, "connect");
  const disconnected = () => socket.destroy();
  socket.once("error", disconnected);
  try {
    const check = spawn(join(import.meta.dirname, "pipe-owner.exe"), [], {
      stdio: [socket, "ignore", "ignore"], windowsHide: true, timeout: 5000,
    });
    const [code] = await once(check, "exit");
    if (code !== 0 || socket.destroyed) throw new Error("Untrusted local daemon");
    // Node 把流作为子进程标准输入传递时会暂停读取。
    return socket.resume();
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    socket.off("error", disconnected);
  }
}

import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { plistString } from "../cli/service.js";
import { nodeEnv } from "../node.js";

const exec = promisify(execFile);
const mac = process.platform === "darwin";
const domain = `gui/${process.getuid?.()}`;
// macOS 上与桌面端更换 App 的任务同名，桌面端清理残留目录时据此跳过正在进行的更新。
const label = (job: string) => mac ? `ade.tenon.desktop.update.${job}` : `tenon-update-${job}`;

/** 更新会停掉 daemon，所以交给系统的一次性任务，不作为 daemon 的子进程运行。 */
export async function launch(job: string, dir: string, home: string) {
  const env = Object.entries({ ...(home === join(homedir(), ".tenon") ? {} : { TENON_HOME: home }), ...nodeEnv });
  const command = [process.execPath, fileURLToPath(new URL("../cli.js", import.meta.url)), "update-worker"];
  if (!mac) {
    // 没装系统服务时，新 daemon 由这个任务启动，任务结束后要留下它。
    await exec("systemd-run", ["--user", "--collect", "--quiet", `--unit=${label(job)}`, "--property=KillMode=process",
      ...env.map(([key, value]) => `--setenv=${key}=${value}`), ...command]);
    return;
  }
  const plist = join(dir, "job.plist");
  // 后台任务的定时器会被系统拉长，Interactive 不受影响。AbandonProcessGroup 的用意同 KillMode。
  writeFileSync(plist, `<plist version="1.0"><dict>
  <key>Label</key>${plistString(label(job))}
  <key>ProgramArguments</key><array>${command.map(plistString).join("")}</array>
  <key>EnvironmentVariables</key><dict>${env.map(([key, value]) => `<key>${key}</key>${plistString(value)}`).join("")}</dict>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>AbandonProcessGroup</key><true/>
</dict></plist>
`);
  await exec("/bin/launchctl", ["bootstrap", domain, plist]);
}

export async function alive(job: string) {
  const [command, ...args] = mac ? ["/bin/launchctl", "print", `${domain}/${label(job)}`]
    : ["systemctl", "--user", "is-active", label(job)];
  try {
    const { stdout } = await exec(command!, args);
    return !/\bstate = not running\b/.test(stdout);
  } catch (err) {
    // 只认“没有这个任务”，查询本身出错时不能当成更新已中断。
    if ([113, 3, 4].includes((err as { code?: number }).code!)) return false;
    throw err;
  }
}

/** 注销会结束任务自己的进程，只能最后调用。systemd 的任务退出后自动注销。 */
export async function unregister(job: string) {
  if (mac) await exec("/bin/launchctl", ["bootout", `${domain}/${label(job)}`]).catch(() => {});
}

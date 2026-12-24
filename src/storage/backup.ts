import { constants, copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * 打开数据库前调用。换了 daemon 版本时先备份，文件名带上原来的版本。
 * 新版没能用起来、又换回原来的版本时，由原来的版本在启动时还原。
 * 返回的函数在新版确认可用后调用，删除全部备份。
 */
export function guardDatabase(path: string, version: string) {
  const marker = path + ".version";
  const backup = (name: string) => `${path}.backup-${name}`;
  const clean = () => {
    for (const name of readdirSync(dirname(path))) {
      if (name.startsWith(basename(backup("")))) rmSync(join(dirname(path), name));
    }
  };
  const last = existsSync(marker) ? readFileSync(marker, "utf8") : "unknown";
  if (existsSync(backup(version))) {
    rmSync(path + "-wal", { force: true });
    rmSync(path + "-shm", { force: true });
    renameSync(backup(version), path);
    // 其余备份属于没用起来的版本，留着会在下次换到那个版本时被误还原。
    clean();
  } else if (last !== version && existsSync(path) && !existsSync(backup(last))) {
    // 只有取得监听权的 daemon 会打开数据库。先把 WAL 并入主文件并关闭，再复制，得到的是完整的库。
    const db = new DatabaseSync(path);
    try {
      if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy) throw new Error("Database is in use");
    } finally {
      db.close();
    }
    const temporary = `${path}.backup.tmp`;
    copyFileSync(path, temporary, constants.COPYFILE_FICLONE);
    renameSync(temporary, backup(last));
  }
  if (last !== version) writeFileSync(marker, version, { mode: 0o600 });
  return clean;
}

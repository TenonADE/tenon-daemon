import { basename, dirname, join } from "node:path";

type Files = Record<string, string>;

/** 列举和执行按同一顺序加载，重名时靠前的技能优先。 */
export async function projectSkills(cwd: string, project: (rules: string[], dirs: string[]) => Promise<{ files: Files }>, context: string[] = []) {
  const dirs = [cwd];
  while (dirname(dirs[0]!) !== dirs[0]) dirs.unshift(dirname(dirs[0]!));
  const { files } = await project(dirs.flatMap(dir => [...context, ".git", ".git/HEAD"].map(name => join(dir, name))), []);
  const repo = dirs.findLast(dir => join(dir, ".git") in files || join(dir, ".git/HEAD") in files);
  // 不在仓库里只看项目目录，免得把 A 用户主目录的技能当成项目的。
  const skillDirs = [join(cwd, ".pi/skills"), ...dirs.slice(repo ? dirs.indexOf(repo) : -1).reverse().map(dir => join(dir, ".agents/skills"))];
  const skills = await project([join(cwd, ".pi/skills/*.md"), ...skillDirs.map(dir => join(dir, "**/SKILL.md"))], skillDirs);
  const paths = Object.keys(skills.files);
  const roots = paths.filter(path => basename(path) === "SKILL.md").map(path => dirname(path) + "/");
  // 技能目录里的 SKILL.md 是附件。
  const entries = skillDirs.flatMap(dir => paths.filter(path => path.startsWith(dir + "/") &&
    !roots.some(root => dirname(path).startsWith(root))).sort().map(path => ({ path, text: skills.files[path]! })));
  return { entries, files, dirs, repo };
}

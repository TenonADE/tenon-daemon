import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { PhotonImage } from "@silvia-odwyer/photon-node";
import { expect, it, vi } from "vitest";
import { ProjectIcons } from "../src/core/project-icons.js";
import { thumbnail } from "../src/core/thumbnail.js";
import { clientFeatures, peerFeatures, requireFeatures } from "../src/peers/features.js";
import { tempHome } from "./helpers.js";
import { launch } from "./socket.js";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

const failure = (code: string) => ({ detail: { code } });
const picture = (color: string) => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><rect width="1024" height="1024" fill="' + color + '"/></svg>';

it("只在现有父目录下建一层，目录不自动登记，重名不覆盖", async () => {
  const { client, home } = await launch();
  const create = (name: string) => client.request({ type: "CreateDirectory", parent: home, name });
  const folder = await create("我的 App");
  expect(folder).toMatchObject({ path: join(home, "我的 App"), parent: home, directories: [] });
  for (const name of ["  ", ".", "..", "../outside", "child/next", "child\\next"]) {
    await expect(create(name)).rejects.toMatchObject(failure("InvalidArguments"));
  }
  writeFileSync(join(folder.path, "keep"), "ok");
  await expect(create("我的 App")).rejects.toMatchObject(failure("AlreadyExists"));
  expect(readFileSync(join(folder.path, "keep"), "utf8")).toBe("ok");
  expect(existsSync(join(home, "child"))).toBe(false);
  expect((await client.request({ type: "ListProjects" })).projects).toHaveLength(1);
});

it("新建目录的响应丢失时换连接重放结果，新请求仍拒绝重名", async () => {
  const { client, connect, home } = await launch();
  const command = { type: "CreateDirectory", parent: home, name: "new" } as const;
  const result = await client.request(command, "mkdir-1");
  const other = await connect();
  expect(await other.request(command, "mkdir-1")).toEqual(result);
  await expect(other.request({ ...command, name: "another" }, "mkdir-1")).rejects.toMatchObject(failure("RequestConflict"));
  await expect(other.request(command, "mkdir-2")).rejects.toMatchObject(failure("AlreadyExists"));
  expect(existsSync(join(home, "another"))).toBe(false);
});

it("预览不落盘，根目录仍是项目路径，子应用图标排在技术栈前。选定来源只跟随这一份文件", async () => {
  const { client, files } = await launch();
  const path = tempHome();
  const web = join(path, "apps", "web"), admin = join(path, "apps", "admin");
  mkdirSync(web, { recursive: true });
  mkdirSync(admin);
  writeFileSync(join(admin, "package.json"), '{"dependencies":{"vue":"3"}}');
  writeFileSync(join(web, "package.json"), '{"dependencies":{"next":"1","react":"2","typescript":"3"}}');
  writeFileSync(join(admin, "logo.svg"), picture("green"));
  writeFileSync(join(web, "logo.svg"), picture("red"));
  const { candidates, existing } = await client.request({ type: "PreviewProject", path });
  expect(existing).toBe(false);
  expect(readFileSync(files.config, "utf8")).not.toContain(path);
  expect(candidates.map(c => c.source)).toEqual(["apps/admin/logo.svg", "apps/web/logo.svg", "stack-vuejs",
    "stack-nextjs", "stack-react", "stack-nodejs", "stack-javascript", "stack-typescript"]);
  const chosen = candidates[1]!;
  const project = await client.request({ type: "AddProject", path, settings: { name: "Store", avatarSource: chosen.source } });
  expect(project).toMatchObject({ name: "Store", path, avatarSource: chosen.source, avatar: { type: "image", id: chosen.image!.id } });
  const projectId = project.id;
  const read = () => client.request({ type: "ReadProjectAvatar", projectId });
  const first = await read();
  expect(first).toEqual(chosen.image);
  const png = PhotonImage.new_from_byteslice(Buffer.from(first.data, "base64"));
  expect(png.get_width()).toBe(png.get_height());
  png.free();
  expect((await client.request({ type: "PreviewProject", path })).existing).toBe(true);
  expect((await client.request({ type: "AddProject", path, settings: { name: "Bad", avatarSource: "initials" } })).name).toBe("Store");
  writeFileSync(join(web, "favicon.svg"), picture("purple"));
  writeFileSync(join(web, "logo.svg"), picture("blue"));
  expect((await client.request({ type: "PreviewProject", path })).candidates.map(c => c.source)).toContain(chosen.source);
  await client.request({ type: "ListProjects", subscribe: true });
  await vi.waitFor(async () => expect((await read()).id).not.toBe(first.id), { timeout: 4000 });
  await client.request({ type: "UpdateProject", projectId, avatarSource: "initials" });
  await expect(read()).rejects.toMatchObject(failure("NotFound"));
  expect(await client.request({ type: "UpdateProject", projectId, name: "Renamed" })).toMatchObject({ name: "Renamed", avatarSource: "initials" });
  expect(await client.request({ type: "UpdateProject", projectId, avatarSource: "auto" })).toMatchObject({
    avatar: { type: "image", id: candidates[0]!.image!.id }, avatarSource: "auto" });
  const emoji = { type: "emoji", emoji: "🏠" } as const;
  await client.request({ type: "UpdateProject", projectId, icon: emoji });
  const old = await client.request({ type: "UpdateProject", projectId, name: "Shop" });
  expect(old.icon).toEqual(emoji);
  expect(old.avatarSource).toBeUndefined();
});

it("拒绝链接逃逸、外部清单、损坏图片和伪造来源，仍能识别技术栈和后加的图标", async () => {
  const { client, files } = await launch();
  const path = tempHome(), other = tempHome();
  writeFileSync(join(other, "logo.svg"), picture("red"));
  symlinkSync(join(other, "logo.svg"), join(path, "logo.svg"));
  symlinkSync(other, join(path, "public"));
  writeFileSync(join(path, "manifest.json"), JSON.stringify({ icons: [{ src: "../" + other.split("/").at(-1) + "/logo.svg" }, { src: "https://example.org/remote.png" }] }));
  writeFileSync(join(path, "logo.png"), "bad");
  writeFileSync(join(path, "go.mod"), "module sample");
  const inspect = () => client.request({ type: "PreviewProject", path });
  expect((await inspect()).candidates.map(c => c.source)).toEqual(["stack-go"]);
  for (const settings of [{ avatarSource: "../logo.svg" }, { avatar: { type: "text" as const, text: "过长名称" } }]) {
    await expect(client.request({ type: "AddProject", path, settings })).rejects.toMatchObject(failure("InvalidArguments"));
  }
  expect(readFileSync(files.config, "utf8")).not.toContain(path);
  const project = await client.request({ type: "AddProject", path, settings: { name: "Go API" } });
  expect(project.icon).toEqual({ type: "builtin", name: "stack-go" });
  writeFileSync(join(path, "icon.svg"), picture("blue"));
  const listed = async () => (await client.request({ type: "ListProjects" })).projects.find(p => p.id === project.id);
  await vi.waitFor(async () => expect((await listed())?.avatar?.type).toBe("image"), { timeout: 4000 });
  await client.request({ type: "RemoveProject", projectId: project.id });
  await expect(client.request({ type: "ReadProjectAvatar", projectId: project.id })).rejects.toMatchObject(failure("NotFound"));
});

it("校验之后、打开之前把资源目录换成软链时不读取外部图片", async () => {
  const path = tempHome(), outside = tempHome();
  const dir = join(path, "public");
  mkdirSync(dir);
  writeFileSync(join(dir, "icon.svg"), picture("green"));
  writeFileSync(join(outside, "icon.svg"), picture("red"));
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(open).mockImplementationOnce(async (file, flags, mode) => {
    renameSync(dir, dir + "-old");
    symlinkSync(outside, dir, "dir");
    return actual.open(file, flags, mode);
  });
  const candidates = await new ProjectIcons().candidates(path, new AbortController().signal);
  expect(existsSync(dir + "-old")).toBe(true);
  expect(candidates).toEqual([]);
});

it("读取 Web 清单、Flutter 图标和手动上传的图片，图片元数据不会覆盖手动设置", async () => {
  const path = tempHome();
  const image = new PhotonImage(new Uint8Array(32 * 32 * 4).fill(255), 32, 32);
  const png = Buffer.from(image.get_bytes());
  image.free();
  mkdirSync(join(path, "web/icons"), { recursive: true });
  writeFileSync(join(path, "pubspec.yaml"), "dependencies:\n  flutter:\n    sdk: flutter");
  writeFileSync(join(path, "web/manifest.json"), '{"icons":[{"src":"icons/brand.png"}]}');
  writeFileSync(join(path, "web/icons/brand.png"), png);
  const candidates = await new ProjectIcons().candidates(path, new AbortController().signal);
  expect(candidates.map(c => c.source)).toEqual(["web/icons/brand.png", "stack-flutter", "stack-dart"]);
  const { client } = await launch();
  const avatar = { type: "image", data: png.toString("base64") } as const;
  const added = await client.request({ type: "AddProject", path, settings: { avatar } });
  expect(added.avatarSource).toBeUndefined();
  expect(await client.request({ type: "ReadProjectAvatar", projectId: added.id })).toMatchObject({ data: avatar.data });
});

it("产品图去掉透明外边后等比居中，跳过全透明候选，保留对话原图的构图", async () => {
  const path = tempHome(), { signal } = new AbortController();
  const pixels = new Uint8Array(40 * 40 * 4);
  const png = () => {
    const image = new PhotonImage(pixels, 40, 40);
    const data = Buffer.from(image.get_bytes());
    image.free();
    return data;
  };
  writeFileSync(join(path, "favicon.png"), png());
  // 透明画布上偏右的 20×10 矩形，左上角有半透明像素。
  for (let y = 8; y < 18; y++) pixels.fill(255, (40 * y + 15) * 4, (40 * y + 35) * 4);
  pixels[(40 * 8 + 15) * 4 + 3] = 128;
  const logo = png();
  writeFileSync(join(path, "logo.png"), logo);
  const [candidate] = await new ProjectIcons().candidates(path, signal);
  expect(candidate?.source).toBe("logo.png");
  const icon = PhotonImage.new_from_byteslice(Buffer.from(candidate!.image!.data, "base64"));
  expect([icon.get_width(), icon.get_height()]).toEqual([20, 20]);
  const raw = icon.get_raw_pixels();
  expect([4, 5, 14, 15].map(y => raw[y * 20 * 4 + 3])).toEqual([0, 128, 255, 0]);
  icon.free();
  const session = PhotonImage.new_from_byteslice(await thumbnail(logo, signal));
  expect(session.get_width()).toBe(40);
  expect(session.get_raw_pixels()).toEqual(pixels);
  session.free();
});

it("候选超过上限时仍保留用户固定的技术栈", async () => {
  const path = tempHome();
  const icons = new ProjectIcons();
  const { signal } = new AbortController();
  writeFileSync(join(path, "Dockerfile"), "FROM scratch");
  expect((await icons.candidates(path, signal))[0]?.source).toBe("stack-docker");
  const deps = ["electron", "@tauri-apps/api", "expo", "react-native", "next", "nuxt", "astro", "@angular/core",
    "@nestjs/core", "vue", "svelte", "react", "vite", "typescript"];
  writeFileSync(join(path, "package.json"), JSON.stringify({ dependencies: Object.fromEntries(deps.map(id => [id, "1"])) }));
  writeFileSync(join(path, "pubspec.yaml"), "dependencies:\n  flutter:\n    sdk: flutter");
  const options = await icons.candidates(path, signal, "stack-docker");
  expect(options).toHaveLength(16);
  expect(options[0]?.source).toBe("stack-electron");
  expect(options.map(item => item.source)).toContain("stack-docker");
});

it("目录创建、候选和初始设置仅限协商过的用户，不能绕过插件授权", () => {
  for (const cmd of [{ type: "PreviewProject", path: "/" }, { type: "CreateDirectory", parent: "/", name: "app" },
    { type: "AddProject", path: "/", settings: { name: "app" } },
    { type: "UpdateProject", projectId: "p", avatarSource: "auto" },
    { type: "UpdateProject", projectId: "p", expectedAvatarId: "b".repeat(64) },
    { type: "UpdateProject", projectId: "p", avatarShape: "octagon" },
    { type: "UpdateProject", projectId: "p", letterColor: null },
    { type: "UpdateProject", projectId: "p", imageBackground: "dark" }] as const) {
    for (const features of [peerFeatures, { ...clientFeatures, projectSetup: false }, { ...clientFeatures, projectDirectories: false }]) {
      expect(() => requireFeatures(cmd, features)).toThrow();
    }
    expect(() => requireFeatures(cmd, clientFeatures)).not.toThrow();
  }
  expect(() => requireFeatures({ type: "AddProject", path: "/", settings: { pluginIds: ["memory"] } },
    { ...clientFeatures, projectPlugins: false })).toThrow();
});

it("首次登记的首字母和文字共用渐变，切到图标或跟随推荐不清除，恢复自动配色不碰旧颜色", async () => {
  const { client, connect } = await launch();
  const path = tempHome();
  const { id: projectId } = await client.request({ type: "AddProject", path, settings: { avatarSource: "initials", letterColor: "violet" } });
  const other = await connect();
  const update = { type: "UpdateProject", projectId } as const;
  expect((await other.request({ type: "PreviewProject", path })).project).toMatchObject({ avatarSource: "initials", letterColor: "violet" });
  for (const look of [{ icon: { type: "builtin", name: "stack-react" } }, { avatarSource: "auto" }, { avatar: { type: "text", text: "榫卯" } }] as const) {
    expect((await client.request({ ...update, ...look })).letterColor).toBe("violet");
  }
  const project = await other.request({ ...update, letterColor: null, color: "pink" });
  expect(project.letterColor).toBeUndefined();
  expect(project.color).toBe("pink");
});

it("背景形状按项目保存，单独换形状不固定推荐，切换头像仍保留", async () => {
  const { client, connect } = await launch();
  const path = tempHome();
  writeFileSync(join(path, "pyproject.toml"), "");
  const project = await client.request({ type: "AddProject", path, settings: { avatarShape: "octagon" } });
  const look = { avatarSource: "auto", icon: { type: "builtin", name: "stack-python" } };
  expect(project).toMatchObject({ ...look, avatarShape: "octagon" });
  const other = await connect();
  const update = { type: "UpdateProject", projectId: project.id } as const;
  expect(await other.request({ ...update, avatarShape: "roundedSquare" })).toMatchObject({ ...look, avatarShape: "roundedSquare" });
  await client.request({ ...update, icon: { type: "builtin", name: "folder" } });
  const saved = (await other.request({ type: "PreviewProject", path })).project;
  expect(saved).toMatchObject({ avatarShape: "roundedSquare", icon: { type: "builtin", name: "folder" } });
  const bare = await other.request({ ...update, avatarNoBackground: true });
  expect(bare).toMatchObject({ avatarShape: "roundedSquare", avatarNoBackground: true, icon: saved.icon });
  const restored = await other.request({ ...update, avatarShape: "circle", avatarNoBackground: false });
  expect(restored).toMatchObject({ avatarShape: "circle", icon: saved.icon });
  expect(restored.avatarNoBackground).toBeUndefined();
});

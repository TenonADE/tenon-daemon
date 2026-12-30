import { relative } from "node:path";
import { randomUUID } from "node:crypto";
import type { Delegate, Delegation, DelegationItem, PeerGroups, Session } from "@tenonade/protocol";
import type { PeerManager } from "../peers/manager.js";
import { untilAbort } from "../runtime/stdio.js";
import { projectList } from "../workspaces/metadata.js";
import type { Runs } from "./runs.js";

export type Grouping = Pick<Delegation, "group" | "ungroupedReason">;
type Project = { peerId?: string; projectId: string };
type Member = { project: string; group: { id: string; name: string; updatedAt?: number } };

// 同一台电脑上的“无项目”会话算一个项目。
const keyOf = ({ peerId, projectId }: Project) =>
  JSON.stringify([peerId, projectId.startsWith("scratch:") ? "scratch:" : projectId]);
const pick = ({ group, ungroupedReason }: Delegation): Grouping =>
  ({ ...(group && { group }), ...(ungroupedReason && { ungroupedReason }) });
const refuse = (reason: string): Grouping => ({ ungroupedReason: "Not grouped: " + reason });

// 各电脑改名的时间可能不同，以最新的为准。
const nameOf = (members: Member[]) =>
  members.reduce((a, b) => (b.group.updatedAt ?? 0) > (a.group.updatedAt ?? 0) ? b : a).group.name;

/** 这台电脑上的分组。归档的会话和已移除的项目在侧栏里看不到，不算。 */
export function localGroups(runs: Runs): PeerGroups {
  const projects = projectList(runs.projects());
  const ids = new Set(projects.map(project => project.id));
  const sessions = new Map(runs.store.listSessions().flatMap(({ projectId, group }) =>
    group && ids.has(projectId) ? [[JSON.stringify([projectId, group.id]), { projectId, group }]] : []));
  const repositories = Map.groupBy(projects.filter(p => p.kind !== "scratch" && p.repository),
    p => JSON.stringify([p.repository!.id, relative(p.repository!.root, p.path)]));
  return { type: "PeerGroups", projects: projects.flatMap(({ id, group }) => group ? [{ projectId: id, group }] : []),
    sessions: [...sessions.values()],
    repositories: [...repositories.values()].filter(list => list.length > 1).map(list => ({ projectIds: list.map(p => p.id) })) };
}

/** 派任务时按名字选定对话分组。成员须在同一个项目，或都在同一个项目分组里，同一仓库的几个工作树算一个项目。 */
export class TaskGroups {
  private last: Promise<unknown> = Promise.resolve();
  // 已选定分组、子会话还没创建的任务。
  private readonly starting = new Map<string, Member>();

  constructor(private readonly runs: Runs, private readonly peers?: PeerManager) {}

  /** 逐个选定，同时派出的几个任务才能进同一个新分组。等过授权的沿用当时的结果。派出结束后须 release。 */
  async assign({ sessionId, delegationId, group: name }: Delegate, parent: Session, target: Project, prior?: DelegationItem): Promise<Grouping> {
    if (prior) return pick(prior.delegation);
    if (name === undefined) return {};
    const choice = this.last.then(async () => {
      const result = await this.find(parent, name.trim(), target);
      if (result.group) this.starting.set(JSON.stringify([sessionId, delegationId]), { project: keyOf(target), group: result.group });
      return result;
    });
    this.last = choice.catch(() => {});
    return choice;
  }

  release(key: string) {
    this.starting.delete(key);
  }

  private async find(parent: Session, name: string, target: Project): Promise<Grouping> {
    const { peers, runs } = this;
    if (target.peerId && !peers?.client(target.peerId)?.features.delegationGroups) {
      return refuse("update Tenon on the other computer");
    }
    const mine = runs.store.work.children(parent.id).flatMap(({ group, targetPeerId, projectId, state }) =>
      group ? [{ group, peerId: targetPeerId, projectId, state }] : []);
    const members: Member[] = [...this.starting.values(),
      ...mine.filter(task => task.state === "queued").map(task => ({ project: keyOf(task), group: task.group }))];
    const computers = new Map<string | undefined, PeerGroups>([[undefined, localGroups(runs)]]);
    const deadline = AbortSignal.timeout(5000);
    await Promise.all((peers?.list() ?? []).map(async ({ peerId }) => {
      if (!peers!.client(peerId)?.features.delegationGroups) return;
      try {
        computers.set(peerId, await untilAbort(peers!.request(peerId, { type: "ListPeerGroups" }), deadline));
      } catch { /* 查不到的电脑按连不上处理 */ }
    }));
    if (!computers.has(target.peerId)) return refuse("could not read the other computer's groups");

    // 同仓库不同工作树的同一相对目录 → 其中第一个。
    const folders = new Map<string, string>();
    const folderOf = (project: string) => folders.get(project) ?? project;
    const scopes = new Map<string, string>();
    for (const [peerId, { projects, sessions, repositories = [] }] of computers) {
      for (const { projectIds } of repositories) {
        for (const projectId of projectIds) folders.set(keyOf({ peerId, projectId }), keyOf({ peerId, projectId: projectIds[0]! }));
      }
      for (const { projectId, group } of projects) {
        const folder = folderOf(keyOf({ peerId, projectId }));
        if (!scopes.has(folder)) scopes.set(folder, group.id);
      }
      for (const { projectId, group } of sessions) members.push({ project: keyOf({ peerId, projectId }), group });
    }
    const scopeOf = (folder: string) => scopes.get(folder) ?? folder;
    const folder = folderOf(keyOf(target));
    const groups = Map.groupBy(members, member => member.group.id);
    const fitting = [...groups].filter(([, list]) => nameOf(list) === name &&
      list.every(member => scopeOf(folderOf(member.project)) === scopeOf(folder)));
    const [id] = fitting.find(([, list]) => list.some(member => folderOf(member.project) === folder)) ?? fitting[0] ?? [];
    if (id) return { group: { id, name } };
    // 发起方想进的是它自己所在的，或先前用过的分组，另建一个同名的会让人误以为在一起。
    for (const { group, peerId } of [...(parent.group ? [{ group: parent.group, peerId: undefined }] : []), ...mine]) {
      const list = groups.get(group.id);
      if (list && nameOf(list) === name) return refuse("this group has sessions outside the task's project and project group");
      if (!list && group.name === name && !computers.has(peerId)) return refuse("could not reach the computer that has this group");
    }
    return { group: { id: randomUUID(), name } };
  }
}

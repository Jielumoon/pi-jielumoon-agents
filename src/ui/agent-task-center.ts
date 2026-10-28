import type { Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ThreadService, ThreadView } from "../types.ts";
import type { LoaderStyle } from "../prefs/settings.ts";
import { dialogHeight, dialogText, frameDialog, type DialogHost } from "./dialog.ts";
import { labelColor, threadMark, threadState } from "./jl/renderers.ts";
import { agentProgressIcon, agentTypeLabel } from "./ui.ts";
import { threadActivity } from "./thread-tree.ts";

const FILTERS = ["全部", "工作中", "等你处理", "已完成"] as const;
export interface TaskCenterState {
  selectedPath: string;
  filter?: number;
  details?: boolean;
}

function category(thread: ThreadView): number {
  if (thread.takeover || thread.state === "paused" || thread.state === "failed") return 2;
  return thread.state === "starting" || thread.state === "running" ? 1 : 3;
}

function name(path: string): string {
  return dialogText(path.split("/").filter(Boolean).at(-1) ?? path);
}

function fit(value: string, width: number): string {
  const text = truncateToWidth(value, Math.max(0, width), "…", true);
  return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

function updated(thread: ThreadView): string {
  const minutes = Math.floor(Math.max(0, Date.now() - thread.updatedAt) / 60000);
  return minutes === 0 ? "刚刚" : minutes < 60 ? `${minutes}分钟前` : `${Math.floor(minutes / 60)}小时前`;
}

/** 当前会话的任务中心；分组来自注册表，不扫描别的工作目录。 */
export class AgentTaskCenter {
  private pageSize = 1;
  private width = 96;

  constructor(
    private host: DialogHost,
    private theme: Theme,
    private service: ThreadService,
    private state: TaskCenterState,
    private done: (path: string | undefined) => void,
    private actions: (path: string) => void,
    private stopAll: () => void,
    private fullscreen = false,
    private nerdFontIcons = false,
    private loaderStyle: LoaderStyle = "circle",
  ) {}

  invalidate(): void {}

  private all(): ThreadView[] {
    return this.service.list().filter((thread) => thread.path !== "/root");
  }

  private tasks(): ThreadView[] {
    const filter = this.state.filter ?? 0;
    const groups = new Map<string, ThreadView[]>();
    for (const thread of this.all().filter((thread) => filter === 0 || category(thread) === filter)) {
      const parent = thread.parent ?? thread.owner;
      const group = groups.get(parent) ?? [];
      group.push(thread);
      groups.set(parent, group);
    }
    return [...groups.values()].flat();
  }

  private selected(tasks: ThreadView[]): number {
    const index = tasks.findIndex((thread) => thread.path === this.state.selectedPath);
    if (index >= 0) return index;
    if (tasks[0]) this.state.selectedPath = tasks[0].path;
    return 0;
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.ctrl("c"))) { this.stopAll(); return; }
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.left) || matchesKey(data, Key.ctrl("q"))) {
      this.done(undefined);
      return;
    }
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.shift("tab"))) {
      const step = matchesKey(data, Key.shift("tab")) ? -1 : 1;
      this.state.filter = ((this.state.filter ?? 0) + step + FILTERS.length) % FILTERS.length;
      this.selected(this.tasks());
    } else {
      const tasks = this.tasks();
      const index = this.selected(tasks);
      const selected = tasks[index];
      if ((matchesKey(data, Key.enter) || matchesKey(data, Key.right) || data === "a") && selected) {
        this.done(selected.path);
        return;
      }
      if (data === "i" && selected) { this.actions(selected.path); return; }
      if (data === "d") this.state.details = !(this.state.details ?? this.width >= 96);
      const step = matchesKey(data, Key.up) ? -1 : matchesKey(data, Key.down) ? 1
        : matchesKey(data, Key.pageUp) ? -this.pageSize : matchesKey(data, Key.pageDown) ? this.pageSize : 0;
      const next = tasks[matchesKey(data, Key.home) ? 0 : matchesKey(data, Key.end) ? tasks.length - 1
        : Math.max(0, Math.min(tasks.length - 1, index + step))];
      if (next) this.state.selectedPath = next.path;
    }
    this.host.requestRender();
  }

  render(width: number): string[] {
    this.width = width;
    const all = this.all();
    const tasks = this.tasks();
    const index = this.selected(tasks);
    const selected = tasks[index];
    const height = this.fullscreen ? Math.max(1, this.host.terminal?.rows ?? 24) : dialogHeight(this.host);
    const inner = Math.max(1, width - 4);
    const showDetails = this.state.details ?? width >= 96;
    const sideBySide = showDetails && width >= 96;
    const leftWidth = sideBySide ? Math.floor(inner * 0.6) : inner;
    const detailWidth = sideBySide ? inner - leftWidth - 3 : inner;
    const statusWidth = Math.min(10, Math.floor(leftWidth / 3));
    const timeWidth = Math.min(10, Math.floor(leftWidth / 4));
    const taskWidth = Math.max(1, leftWidth - statusWidth - timeWidth - 2);
    // 详情栏按列宽换行：任务提示和最近状态完整显示，不做省略截断。
    const detail = (!selected ? ["没有匹配的任务"] : [
      this.theme.fg("accent", `任务详情 · ${agentTypeLabel(selected.type, selected.icon, this.nerdFontIcons,
        agentProgressIcon(selected, this.nerdFontIcons, Date.now(), true, this.loaderStyle))}`),
      `路径 ${dialogText(selected.path)}`,
      `模型 ${dialogText(selected.model ?? "默认")} ${selected.thinkingLevel ?? ""}`,
      `最近状态 ${dialogText(selected.error ?? threadActivity(selected, selected.status ?? "暂无状态"))}`,
      "任务提示", ...dialogText(selected.task).split("\n"),
    ]).flatMap((line) => line ? wrapTextWithAnsi(line, Math.max(1, detailWidth)) : [""]);
    const counts = [all.length, ...[1, 2, 3].map((filter) => all.filter((thread) => category(thread) === filter).length)];
    const tabs = FILTERS.map((label, filter) => this.theme.fg(
      filter === (this.state.filter ?? 0) ? "accent" : "muted", `${filter === (this.state.filter ?? 0) ? "[" : " "}${label} ${counts[filter]}${filter === (this.state.filter ?? 0) ? "]" : " "}`,
    )).join(" ");
    const heading = this.theme.fg("muted", `${fit("任务", taskWidth)} ${fit("状态", statusWidth)} ${fit("更新时间", timeWidth)}`);
    const rows: { line: string; path?: string }[] = [];
    const groups = new Map<string, ThreadView[]>();
    for (const task of tasks) {
      const parent = task.parent ?? task.owner;
      const group = groups.get(parent) ?? [];
      group.push(task);
      groups.set(parent, group);
    }
    for (const [parent, members] of groups) {
      rows.push({ line: this.theme.fg("muted", parent === "/root" ? "主线程" : name(parent)) });
      for (const [i, task] of members.entries()) {
        const active = task.path === this.state.selectedPath;
        const status = threadState(task);
        const mark = threadMark(task);
        const taskName = name(task.path);
        const label = [
          this.theme.fg("accent", active ? "›" : " "),
          this.theme.fg("borderMuted", i === members.length - 1 ? "└─" : "├─"),
          this.theme.fg(labelColor(taskName), taskName),
          ...(task.takeover ? [this.theme.fg("warning", "接管")] : []),
        ].join(" ");
        const state = `${this.theme.fg(mark.color, mark.symbol)} ${this.theme.fg(status.color, status.text)}`;
        rows.push({ path: task.path, line: `${fit(label, taskWidth)} ${fit(state, statusWidth)} ${this.theme.fg("dim", fit(updated(task), timeWidth))}` });
      }
    }
    if (!tasks.length) rows.push({ line: this.theme.fg("muted", "没有匹配的任务") });
    // 窄屏叠放时详情最多占一半高度，按实际换行数取，不再固定 7 行。
    const stackedDetails = showDetails && !sideBySide
      ? Math.min(detail.length, Math.max(1, Math.floor(height / 2))) : 0;
    this.pageSize = Math.max(1, height - 6 - stackedDetails);
    const selectedRow = rows.findIndex((row) => row.path === this.state.selectedPath);
    const start = Math.max(0, Math.min(selectedRow - this.pageSize + 1, rows.length - this.pageSize));
    const body = [heading, ...rows.slice(start, start + this.pageSize).map((row) => row.line)];
    if (sideBySide) {
      for (let i = 0; i <= this.pageSize; i++) body[i] = `${fit(body[i] ?? "", leftWidth)} ${this.theme.fg("borderMuted", "│")} ${fit(detail[i] ?? "", detailWidth)}`;
    } else if (stackedDetails) body.push(...detail.slice(0, stackedDetails).map((line) => fit(line, inner)));
    return frameDialog(this.theme, width, height, "子代理任务中心", [tabs, ...body],
      "↑↓选择 · Tab筛选 · Enter/→预览 · i操作 · d详情 · Esc返回");
  }
}

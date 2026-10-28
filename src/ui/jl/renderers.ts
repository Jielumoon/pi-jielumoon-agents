import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { HStack, TruncatedText, truncateToWidth, visibleWidth, VStack, type Component } from "@earendil-works/pi-tui";
import type { ThinkingLevel, ThreadView } from "../../types.ts";
import { dialogText as sanitizeForTerminal } from "../dialog.ts";
import { threadActivity } from "../thread-tree.ts";

/**
 * jielumoon 风格的实时子代理 widget。版式、符号和配色对齐 pi-jielumoon-subagents 的
 * renderRunningWidget：只展示含活跃线程的分组，全部结束后由调用方清空。
 */

/** bold 可选：部分宿主和测试主题只提供 fg。 */
type WidgetTheme = Pick<Theme, "fg"> & Partial<Pick<Theme, "bold">>;

const WIDGET_GROUP_LIMIT = 4;
const WIDGET_TASK_LIMIT = 8;
const GROUP_GRID_GAP = 2;
const MIN_GROUP_WIDTH = 48;
/** 标签列上限，与原仓库 LABEL_COLUMN_MAX 一致。 */
const LABEL_COLUMN_MAX = 24;

function paint(theme: WidgetTheme | undefined, color: ThemeColor, text: string): string {
  return theme === undefined ? text : theme.fg(color, text);
}

function bold(theme: WidgetTheme | undefined, text: string): string {
  return theme?.bold === undefined ? text : theme.bold(text);
}

function padToWidth(text: string, width: number): string {
  const current = visibleWidth(text);
  return current >= width ? text : `${text}${" ".repeat(width - current)}`;
}

/** 名字颜色只用于区分线程，状态由行首符号承载；与原仓库 labelColor 同一算法。 */
const LABEL_COLORS: readonly ThemeColor[] = [
  "syntaxFunction",
  "syntaxType",
  "syntaxString",
  "syntaxKeyword",
  "syntaxVariable",
  "syntaxNumber",
];

export function labelColor(label: string): ThemeColor {
  let hash = 0;
  for (const char of label) hash = (hash + (char.codePointAt(0) ?? 0)) % 4096;
  return LABEL_COLORS[hash % LABEL_COLORS.length] ?? "text";
}

/** 思考档位用 Pi 主题自带的 thinking* 语义色；新增档位时 switch 会报缺分支。 */
export function thinkingColor(level: ThinkingLevel): ThemeColor {
  switch (level) {
    case "max": return "thinkingMax";
    case "xhigh": return "thinkingXhigh";
    case "high": return "thinkingHigh";
    case "medium": return "thinkingMedium";
    case "low": return "thinkingLow";
    case "minimal": return "thinkingMinimal";
    case "off": return "thinkingOff";
  }
}

interface Mark {
  symbol: string;
  color: ThemeColor;
}

/** widget 行首符号：静态字符，不需要动画定时器。 */
export function threadMark(thread: Readonly<Pick<ThreadView, "state">>): Mark {
  switch (thread.state) {
    case "starting": return { symbol: "○", color: "dim" };
    case "running": return { symbol: "●", color: "accent" };
    case "paused": return { symbol: "Ⅱ", color: "warning" };
    case "completed": return { symbol: "✓", color: "success" };
    case "failed": return { symbol: "✗", color: "error" };
    case "stopped": return { symbol: "⊘", color: "muted" };
  }
}

/** 面板（线程树、实时查看、操作菜单）用的状态文字。 */
export function threadState(thread: Readonly<Pick<ThreadView, "state">>): { text: string; color: ThemeColor } {
  switch (thread.state) {
    case "starting": return { text: "待启动", color: "dim" };
    case "running": return { text: "运行中", color: "accent" };
    case "paused": return { text: "已暂停", color: "warning" };
    case "completed": return { text: "已完成", color: "success" };
    case "failed": return { text: "失败", color: "error" };
    case "stopped": return { text: "已停止", color: "muted" };
  }
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** widget 尾部状态与详情：对齐原仓库 liveTaskState。详情只在运行中和失败时出现。 */
export function liveThreadState(thread: Readonly<ThreadView>): { text: string; color: ThemeColor; detail?: string } {
  switch (thread.state) {
    case "starting": {
      const summary = sanitizeForTerminal(threadActivity(thread, "")).trim();
      return { text: "排队", color: "dim", ...(summary ? { detail: summary } : {}) };
    }
    case "running": {
      const activity = sanitizeForTerminal(threadActivity(thread, thread.status ?? "")).trim();
      return { text: "运行中", color: "accent", ...(activity ? { detail: activity } : {}) };
    }
    case "paused": return { text: "已暂停", color: "warning" };
    case "completed":
      return {
        text: typeof thread.elapsedMs === "number" && Number.isFinite(thread.elapsedMs)
          ? formatSeconds(Math.max(0, thread.elapsedMs)) : "已完成",
        color: "success",
      };
    case "failed": {
      const error = sanitizeForTerminal(thread.error ?? "").trim();
      return { text: "失败", color: "error", ...(error ? { detail: error } : {}) };
    }
    case "stopped": return { text: "已停止", color: "muted" };
  }
}

/** 用户需要看见的线程：正在跑、排队，以及用户接管或暂停的。 */
export function isActiveThread(thread: Readonly<ThreadView>): boolean {
  return thread.path !== "/root" && (thread.state === "starting" || thread.state === "running" ||
    thread.state === "paused" || thread.takeover === true);
}

function lastSegment(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.at(-1) ?? path;
}

function parentLabel(parent: string): string {
  return parent === "/root" ? "主线程" : lastSegment(parent);
}

export interface ThreadGroup {
  parent: string;
  threads: readonly ThreadView[];
}

interface WidgetOptions {
  nerdFontIcons?: boolean;
}

export class FlexibleTaskLine implements Component {
  constructor(
    private readonly prefix: string,
    private readonly label: string,
    private readonly paintLabel: (text: string) => string,
    private readonly requiredTail: string,
    private readonly optionalTail: string | undefined,
    private readonly labelWidth: number,
    private readonly paddingX: number,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const inner = Math.max(1, width - this.paddingX * 2);
    const tailWidth = visibleWidth(this.requiredTail);

    // requiredTail（档位 + 状态）是最后才能被牺牲的东西，所以先给它留位置。
    // 以前只把 label 排到它后面，但整行最终还要过 TruncatedText，而那个从尾部吃：
    // 20 列时实测还是会把「运行中」整个吃掉，剩下一行看不出任务是在跑还是已经挂了。
    // 宁可截 prefix 里的分支符号，也不能截状态。
    const prefixBudget = Math.max(0, inner - tailWidth - (tailWidth > 0 ? 1 : 0));
    const prefix = truncateToWidth(this.prefix, prefixBudget, "…");
    const prefixWidth = visibleWidth(prefix);

    // 分隔空格只在两侧都有内容时存在，不能无条件预留。
    const requiredWidth =
      prefixWidth + tailWidth + (prefixWidth > 0 && tailWidth > 0 ? 1 : 0);
    const availableLabel = Math.max(
      0,
      Math.min(this.labelWidth, inner - requiredWidth - 1),
    );
    const label =
      availableLabel === 0
        ? ""
        : padToWidth(
            truncateToWidth(sanitizeForTerminal(this.label), availableLabel, "…"),
            availableLabel,
          );
    const required = [
      prefix,
      label === "" ? undefined : this.paintLabel(label),
      this.requiredTail,
    ]
      .filter((part): part is string => part !== undefined && part !== "")
      .join(" ");
    const remaining = inner - visibleWidth(required) - 1;
    const optional =
      this.optionalTail === undefined || this.optionalTail === "" || remaining <= 0
        ? undefined
        : truncateToWidth(this.optionalTail, remaining, "…");
    const full = optional === undefined ? required : `${required} ${optional}`;
    return new TruncatedText(full, this.paddingX).render(width);
  }
}

/** HStack 定宽列描述：group 并排与单批次任务双列共用，避免两处版式漂移。 */
function fixedColumn(component: Component, width: number) {
  return {
    component,
    basis: width,
    grow: 0,
    shrink: 0,
    minSize: width,
    maxSize: width,
  };
}

export class ResponsiveGroupGrid implements Component {
  constructor(private readonly groups: readonly Component[]) {}

  invalidate(): void {
    for (const group of this.groups) {
      group.invalidate();
    }
  }

  render(width: number): string[] {
    if (this.groups.length === 0) {
      return [];
    }
    const safeWidth = Math.max(1, width);
    const columns =
      this.groups.length > 1 && safeWidth >= MIN_GROUP_WIDTH * 2 + GROUP_GRID_GAP ? 2 : 1;
    if (columns === 1) {
      return new VStack([...this.groups]).render(safeWidth);
    }

    const columnWidth = Math.floor((safeWidth - GROUP_GRID_GAP) / columns);
    const rows: Component[] = [];
    for (let index = 0; index < this.groups.length; index += columns) {
      const row = this.groups.slice(index, index + columns);
      // 奇数个 group 时，最后一个也要按列宽排。直接整行 push 会得到
      // 「半 半 / 整」的版式，看上去像渲染坏了。
      rows.push(
        new HStack(
          row.map((component) => fixedColumn(component, columnWidth)),
          { gap: GROUP_GRID_GAP, align: "start" },
        ),
      );
    }
    return new VStack(rows).render(safeWidth);
  }
}

function order(thread: ThreadView): number {
  if (thread.state === "running") return 0;
  if (thread.state === "starting") return 1;
  return isActiveThread(thread) ? 2 : 3;
}

/** 组内模型一致时才放进标题；不一致时各行尾部自己带模型。 */
function sharedModel(threads: readonly ThreadView[]): string | undefined {
  const models = new Set(threads.map((thread) => thread.model).filter((model): model is string => !!model));
  return models.size === 1 ? [...models][0] : undefined;
}

class LiveThreadGroup implements Component {
  constructor(
    private readonly group: Readonly<ThreadGroup>,
    private readonly theme: WidgetTheme | undefined,
    private readonly soleGroup: boolean,
    private readonly options: WidgetOptions,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const { group, theme } = this;
    const safeWidth = Math.max(1, width);
    const columns = this.soleGroup && group.threads.length > WIDGET_TASK_LIMIT &&
      safeWidth >= MIN_GROUP_WIDTH * 2 + GROUP_GRID_GAP ? 2 : 1;
    const taskWidth = columns === 1 ? safeWidth : Math.floor((safeWidth - GROUP_GRID_GAP) / 2);
    const visible = group.threads.map((task, originalIndex) => ({ task, originalIndex }))
      .sort((a, b) => order(a.task) - order(b.task) || a.originalIndex - b.originalIndex)
      .slice(0, WIDGET_TASK_LIMIT * columns);
    const hidden = group.threads.length - visible.length;
    const labelWidth = Math.min(LABEL_COLUMN_MAX,
      visible.reduce((max, entry) => Math.max(max, visibleWidth(sanitizeForTerminal(lastSegment(entry.task.path)))), 0));
    const indexWidth = `${group.threads.length}.`.length;
    const taskLine = (entry: { task: ThreadView; originalIndex: number }, isLast: boolean): Component => {
      const { task, originalIndex } = entry;
      const mark = threadMark(task);
      const state = liveThreadState(task);
      const label = lastSegment(task.path);
      // 标记始终保留；Nerd Font 开启且角色有图标时追加在其后，而不是替换它。
      const icon = this.options.nerdFontIcons && task.icon ? sanitizeForTerminal(task.icon) : undefined;
      const prefix = [paint(theme, "borderMuted", isLast ? "└─" : "├─"),
        paint(theme, mark.color, mark.symbol),
        ...(icon ? [paint(theme, mark.color, icon)] : []),
        paint(theme, "dim", padToWidth(`${originalIndex + 1}.`, indexWidth))].join(" ");
      // 顺序与原仓库一致：模型在前（谁在干活），档位在后，状态收尾；接管徽标放最前。
      const held = task.takeover ? paint(theme, "warning", "接管") : undefined;
      const thinking = task.thinkingLevel ? paint(theme, thinkingColor(task.thinkingLevel), task.thinkingLevel) : undefined;
      const status = paint(theme, state.color, state.text);
      const required = [held, thinking, status].filter(Boolean).join(" ");
      // 模型只占前缀、标签和必要状态之外的剩余宽度，不能把状态尾巴挤掉。
      const modelWidth = Math.max(0, taskWidth - visibleWidth(prefix) - labelWidth - visibleWidth(required) - 3);
      const model = task.model && modelWidth > 0
        ? paint(theme, "muted", truncateToWidth(sanitizeForTerminal(task.model), modelWidth, "…")) : undefined;
      const tail = [
        held, model, thinking, status,
      ].filter(Boolean).join(" ");
      return new FlexibleTaskLine(prefix, label, (text) => paint(theme, labelColor(label), text),
        tail, state.detail === undefined ? undefined : paint(theme, state.color, state.detail), labelWidth, 0);
    };
    const model = sharedModel(group.threads);
    const header = `${bold(theme, paint(theme, "toolTitle", "子代理"))} ${paint(theme, "dim",
      sanitizeForTerminal(parentLabel(group.parent)) + (model ? ` · ${sanitizeForTerminal(model)}` : ""))}`;
    const lines: Component[] = [new TruncatedText(header, 0)];

    if (columns === 1) {
      for (const [displayIndex, entry] of visible.entries()) {
        lines.push(taskLine(entry, displayIndex === visible.length - 1 && hidden === 0));
      }
    } else {
      // 列优先：排序后的前半段在左列，扫视顺序与单列一致（先上下、后左右），
      // running 的任务仍然聚在左上角。
      const rowCount = Math.ceil(visible.length / 2);
      const left = visible.slice(0, rowCount);
      const right = visible.slice(rowCount);
      const columnWidth = Math.floor((safeWidth - GROUP_GRID_GAP) / 2);
      for (let row = 0; row < rowCount; row += 1) {
        const cells: Component[] = [];
        const leftEntry = left[row];
        if (leftEntry !== undefined) {
          // 「未显示」行渲染在网格正下方、与左列同起点，所以有隐藏任务时
          // 左列末尾保持 ├─，让树延续到那一行；右列总在自己末行收 └─。
          cells.push(taskLine(leftEntry, row === left.length - 1 && hidden === 0));
        }
        const rightEntry = right[row];
        if (rightEntry !== undefined) {
          cells.push(taskLine(rightEntry, row === right.length - 1));
        }
        lines.push(
          new HStack(
            cells.map((cell) => fixedColumn(cell, columnWidth)),
            { gap: GROUP_GRID_GAP, align: "start" },
          ),
        );
      }
    }

    if (hidden > 0) {
      lines.push(
        new TruncatedText(
          `${paint(theme, "borderMuted", "└─")} ${paint(theme, "dim", `… ${hidden} 个线程未显示`)}`,
          0,
        ),
      );
    }
    return new VStack(lines).render(safeWidth);
  }
}

/**
 * 独立状态行：纯文本不上色，只统计运行中／排队／暂停／接管。
 * 常驻 `← agents` 入口；没有活跃线程时只剩入口（统计部分对齐原仓库 formatRunningStatus）。
 */
export function formatThreadStatus(threads: readonly ThreadView[]): string {
  const entry = "← agents";
  const active = threads.filter(isActiveThread);
  if (active.length === 0) return entry;
  const count = (match: (thread: ThreadView) => boolean) => active.filter(match).length;
  const running = count((thread) => thread.state === "running");
  const queued = count((thread) => thread.state === "starting");
  const paused = count((thread) => thread.state === "paused");
  const takeover = count((thread) => thread.takeover === true);
  const parts: string[] = [];
  if (running > 0) parts.push(`${running} 运行中`);
  if (queued > 0) parts.push(`${queued} 排队`);
  if (paused > 0) parts.push(`${paused} 暂停`);
  if (takeover > 0) parts.push(`${takeover} 接管`);
  const model = sharedModel(active);
  if (model) parts.push(sanitizeForTerminal(model));
  return `子代理 ${[...parts, entry].join(" · ")}`;
}

/** 只渲染至少含一个活跃线程的分组；同组已结束的兄弟照常显示。 */
export function renderThreadWidget(
  threads: readonly ThreadView[], width: number, theme?: WidgetTheme, options: WidgetOptions = {},
): string[] {
  const groups = new Map<string, ThreadView[]>();
  for (const thread of threads) {
    if (thread.path === "/root") continue;
    // 独立根没有 parent，由 owner 标明派出线程。
    const parent = thread.parent ?? thread.owner;
    const group = groups.get(parent) ?? [];
    group.push(thread);
    groups.set(parent, group);
  }
  const active = [...groups].filter(([, members]) => members.some(isActiveThread));
  if (active.length === 0) return [];
  const visible = active
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => Math.min(...a.entry[1].map(order)) - Math.min(...b.entry[1].map(order)) || a.index - b.index)
    .slice(0, WIDGET_GROUP_LIMIT)
    .map(({ entry }) => entry);
  const components: Component[] = visible.map(([parent, members]) =>
    new LiveThreadGroup({ parent, threads: members }, theme, visible.length === 1, options));
  const hidden = active.length - visible.length;
  if (hidden > 0) components.push(new TruncatedText(paint(theme, "dim", `… ${hidden} 个分组未显示`), 0));
  return new ResponsiveGroupGrid(components).render(width);
}

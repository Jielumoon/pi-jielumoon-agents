import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { HStack, TruncatedText, truncateToWidth, visibleWidth, VStack, type Component } from "@earendil-works/pi-tui";
import type { ThreadView } from "../../types.ts";
import { dialogText as sanitizeForTerminal } from "../dialog.ts";
import type { LoaderStyle } from "../../prefs/settings.ts";
import { agentProgressIcon } from "../agent-loader.ts";

type WidgetTheme = Pick<Theme, "fg">;

const WIDGET_GROUP_LIMIT = 4;
const WIDGET_TASK_LIMIT = 8;
const GROUP_GRID_GAP = 2;
const MIN_GROUP_WIDTH = 48;

function paint(theme: WidgetTheme | undefined, color: ThemeColor, text: string): string {
  return theme === undefined ? text : theme.fg(color, text);
}

function padToWidth(text: string, width: number): string {
  const current = visibleWidth(text);
  return current >= width ? text : `${text}${" ".repeat(width - current)}`;
}

interface Mark {
  symbol: string;
  color: ThemeColor;
}

export function threadMark(thread: Readonly<ThreadView>, animate = true, style: LoaderStyle = "braille"): Mark {
  switch (thread.state) {
    case "starting": return { symbol: "◌", color: "dim" };
    case "running": return { symbol: agentProgressIcon(thread, true, Date.now(), animate, style)!, color: "accent" };
    case "paused": return { symbol: "Ⅱ", color: "warning" };
    case "completed": return { symbol: "✓", color: "success" };
    case "failed": return { symbol: "✗", color: "error" };
    case "stopped": return { symbol: "⊘", color: "muted" };
  }
}

export function threadState(thread: Readonly<ThreadView>): { text: string; color: ThemeColor } {
  switch (thread.state) {
    case "starting": return { text: "待启动", color: "dim" };
    case "running": return { text: "运行中", color: "accent" };
    case "paused": return { text: "已暂停", color: "warning" };
    case "completed": return { text: "已完成", color: "success" };
    case "failed": return { text: "失败", color: "error" };
    case "stopped": return { text: "已停止", color: "muted" };
  }
}

export interface ThreadGroup {
  parent: string;
  threads: readonly ThreadView[];
}

interface WidgetOptions {
  minimal?: boolean;
  nerdFontIcons?: boolean;
  loaderStyle?: LoaderStyle;
  animate?: boolean;
  showBrowserHint?: boolean;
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
  return thread.state === "running" ? 0 : thread.state === "starting" ? 1 : 2;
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
    const visible = group.threads.map((task, originalIndex) => ({ task, originalIndex }))
      .sort((a, b) => order(a.task) - order(b.task) || a.originalIndex - b.originalIndex)
      .slice(0, WIDGET_TASK_LIMIT * columns);
    const hidden = group.threads.length - visible.length;
    const labelWidth = Math.min(32,
      visible.reduce((max, entry) => Math.max(max, visibleWidth(sanitizeForTerminal(entry.task.path))), 0));
    const indexWidth = String(group.threads.length).length + 1;
    const taskLine = (entry: { task: ThreadView; originalIndex: number }, isLast: boolean): Component => {
      const { task, originalIndex } = entry;
      const mark = threadMark(task, this.options.animate,
        this.options.nerdFontIcons ? this.options.loaderStyle : "braille");
      const state = threadState(task);
      // 进度/状态标记始终保留；Nerd Font 开启且角色有图标时追加在其后，而不是替换它。
      const icon = this.options.nerdFontIcons && task.icon ? sanitizeForTerminal(task.icon) : undefined;
      const prefix = [paint(theme, "borderMuted", isLast ? "└─" : "├─"),
        paint(theme, mark.color, mark.symbol),
        ...(icon ? [paint(theme, mark.color, icon)] : []),
        paint(theme, "dim", padToWidth(String(originalIndex + 1) + ".", indexWidth))].join(" ");
      const tail = [task.takeover ? paint(theme, "warning", "接管") : undefined,
        task.thinkingLevel, paint(theme, state.color, state.text)]
        .filter(Boolean).join(" ");
      const detail = sanitizeForTerminal(task.error || task.status || task.task);
      return new FlexibleTaskLine(prefix, task.path, (label) => paint(theme, "accent", label),
        tail, detail ? paint(theme, "dim", detail) : undefined, labelWidth, 0);
    };
    const lines: Component[] = [new TruncatedText(paint(theme, "accent", sanitizeForTerminal(group.parent)), 0)];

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

export function formatThreadStatus(threads: readonly ThreadView[], theme?: WidgetTheme): string | undefined {
  const children = threads.filter((thread) => thread.path !== "/root");
  if (children.length === 0) return undefined;
  const states = ["running", "starting", "paused", "completed", "failed", "stopped"] as const;
  const counts = states.flatMap((state) => {
    const matching = children.filter((thread) => thread.state === state);
    return matching.length ? [paint(theme, threadState(matching[0]!).color,
      matching.length + " " + threadState(matching[0]!).text)] : [];
  });
  return "子代理 " + counts.join(" · ");
}

export function renderThreadWidget(
  threads: readonly ThreadView[], width: number, theme?: WidgetTheme, options: WidgetOptions = {},
): string[] {
  const children = threads.filter((thread) => thread.path !== "/root");
  if (children.length === 0) return [];
  if (options.minimal) return new TruncatedText(formatThreadStatus(children, theme)!, 0).render(width);
  const groups = new Map<string, ThreadView[]>();
  for (const thread of children) {
    const parent = thread.parent ?? thread.path;
    const group = groups.get(parent) ?? [];
    group.push(thread);
    groups.set(parent, group);
  }
  const visible = [...groups].sort((a, b) =>
    Math.min(...a[1].map(order)) - Math.min(...b[1].map(order))).slice(0, WIDGET_GROUP_LIMIT);
  const components: Component[] = visible.map(([parent, threads]) =>
    new LiveThreadGroup({ parent, threads }, theme, visible.length === 1, options));
  const hidden = groups.size - visible.length;
  if (hidden > 0) components.push(new TruncatedText(paint(theme, "dim", "… " + hidden + " 个分组未显示"), 0));
  const lines = new ResponsiveGroupGrid(components).render(width);
  if (options.showBrowserHint) lines.push(...new TruncatedText(paint(theme, "dim", "ctrl+alt+a 查看线程"), 0).render(width));
  return lines;
}


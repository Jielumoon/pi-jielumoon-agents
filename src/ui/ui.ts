import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseShell } from "shell-quote";
import {
  type ExtensionCommandContext,
  type ExtensionContext,
  getSelectListTheme,
  type Theme,
  type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  SelectList,
  Text,
  colorToRgb,
  rgbColor,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { AGENT_COLORS, ConfigStore, parseAgentType, serializeAgentType } from "../prefs/config.ts";
import { editModelPreferences, MODEL_EDITOR_CANCEL } from "./model-picker.ts";
import { editToolSelection, TOOL_EDITOR_CANCEL, type ToolEditorOptions } from "./tool-picker.ts";
import {
  canOpenDialog,
  dialogEditor,
  dialogMenu,
  dialogHeight,
  frameDialog,
  DIALOG_OPTIONS,
  withDialogSession,
} from "./dialog.ts";
import { getModelPreferences } from "../prefs/models.ts";
import type { LoaderStyle, WidgetMode, WidgetStyle } from "../prefs/settings.ts";
import { formatThreadStatus, isActiveThread, renderThreadWidget, threadState } from "./jl/renderers.ts";
import { pagedSelect } from "./jl/paged-select.ts";
import { agentProgressIcon, isAgentLoaderGlyph, loaderInterval } from "./agent-loader.ts";
export { AGENT_PROGRESS_INTERVAL, agentProgressIcon, loaderInterval } from "./agent-loader.ts";
import { buildStatusTree, lastStarted, threadActivity, type StatusRow } from "./thread-tree.ts";
import {
  THINKING_LEVELS,
  type AgentType,
  type ResolvedAgentSettings,
  type ThreadService,
  type ThreadView,
} from "../types.ts";
import { isDescendant } from "../orch/paths.ts";

export type ThreadController = Pick<
  ThreadService,
  "list" | "get" | "output" | "transcript" | "observeTranscript" | "steer" | "stop" |
  "requestPause" | "interrupt" | "acquireTakeover" | "releaseTakeover"
>;

/** Plain terminal-safe text: never pass agent-supplied terminal commands through. */
export function sanitizeText(text: string): string {
  return stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

type AgentBadgeTheme = Pick<Theme, "fg" | "colors" | "style">;

/** Selected type token, or accent when unset or unknown. Shared by the pill and path. */
function agentColorToken(color: string | undefined): ThemeColor {
  return AGENT_COLORS.includes(color as (typeof AGENT_COLORS)[number])
    ? (color as ThemeColor)
    : "accent";
}

/** Background pill with bold contrasting text and padding. Label is sanitized. */
function contrastPill(label: string, color: string | undefined, theme: AgentBadgeTheme): string {
  const background = theme.colors[agentColorToken(color)];
  const { r, g, b } = colorToRgb(background);
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  // Pick whichever of black/white has the higher WCAG contrast ratio.
  const foreground = luminance > Math.sqrt(0.0525) - 0.05 ? 0 : 255;
  return theme.style(` ${sanitizeText(label)} `, {
    bg: background,
    fg: rgbColor(foreground, foreground, foreground),
    bold: true,
  });
}

/** Invalid/untrusted saved icons never reach the terminal. Names remain readable. */
export function agentTypeLabel(
  type: string,
  icon?: string,
  nerdFontIcons = false,
  loaderIcon?: string,
): string {
  const role =
    nerdFontIcons && typeof icon === "string" && /^\p{Co}$/u.test(icon) ? `${icon} ` : "";
  const progress =
    loaderIcon && isAgentLoaderGlyph(loaderIcon, nerdFontIcons) ? `${loaderIcon} ` : "";
  return `${progress}${role}${sanitizeText(type)}`;
}

/** Startup resource list: role colors are foregrounds rather than status pills. */
export function agentStartupList(
  agents: AgentType[],
  theme: Pick<Theme, "fg">,
  nerdFontIcons: boolean,
): string {
  const names = agents.map((agent) =>
    theme.fg(agentColorToken(agent.color), agentTypeLabel(agent.name, agent.icon, nerdFontIcons)),
  );
  return `${theme.fg("warning", "[Agents]")}\n  ${names.length ? names.join(", ") : "(none)"}`;
}

export function agentTypeBadge(
  type: string,
  color: string | undefined,
  theme: AgentBadgeTheme,
  icon?: string,
  nerdFontIcons = false,
  loaderIcon?: string,
): string {
  return contrastPill(agentTypeLabel(type, icon, nerdFontIcons, loaderIcon), color, theme);
}

function agentPath(path: string, color: string | undefined, theme: AgentBadgeTheme): string {
  return theme.fg(agentColorToken(color), sanitizeText(path));
}

function metricCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/** Settled active time plus the current live run, only while starting or running. */
function elapsedTotal(thread: ThreadView, now = Date.now()): number {
  const live =
    typeof thread.startedAt === "number" &&
    Number.isFinite(thread.startedAt) &&
    (thread.state === "starting" || thread.state === "running")
      ? now - thread.startedAt
      : 0;
  const total = metricCount(thread.elapsedMs) + live;
  return Number.isFinite(total) ? total : 0;
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600) % 24;
  const days = Math.floor(total / 86400);
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${minutes}m`;
  if (minutes > 0) return `${minutes}m${seconds}s`;
  return `${seconds}s`;
}

const compactCount = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});

function formatCount(value: number | undefined): string {
  // Intl emits uppercase units (`1.2K`); the widget uses lowercase.
  return compactCount.format(metricCount(value)).toLowerCase();
}

export function threadMetrics(thread: ThreadView, now = Date.now()): string {
  const cost = thread.costUsd === undefined ? "" : ` $${thread.costUsd.toFixed(4)}`;
  return `${formatDuration(elapsedTotal(thread, now))} ↑${formatCount(thread.inputTokens)} ↓${formatCount(thread.outputTokens)}${cost}`;
}

/** Keep the right-hand counters intact; truncate the left side to the remaining columns. */
function fitLine(left: string, right: string, width: number): string {
  if (width <= 0) return "";
  const rightWidth = visibleWidth(right);
  if (rightWidth >= width) return truncateToWidth(right, width, "");
  const fitted = truncateToWidth(left, width - rightWidth - 1);
  const pad = width - visibleWidth(fitted) - rightWidth;
  return fitted + " ".repeat(Math.max(0, pad)) + right;
}

function isLive(thread: ThreadView): boolean {
  return thread.path !== "/root" && (thread.state === "starting" || thread.state === "running");
}

export function renderThreads(
  threads: ThreadView[],
  width: number,
  theme: AgentBadgeTheme,
  nerdFontIcons = false,
  loaderStyle: LoaderStyle = "circle",
): string[] {
  const priority = (thread: ThreadView) =>
    thread.state === "starting" || thread.state === "running"
      ? 0
      : thread.state === "paused"
        ? 1
        : 2;
  const visible = threads
    .filter((thread) => thread.path !== "/root")
    .sort(
      (a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt || b.createdAt - a.createdAt,
    );
  const limit = visible.length > 8 ? 7 : 8;
  const lines = visible.slice(0, limit).map((thread) => {
    const stateColor =
      thread.state === "failed" ? "error" : thread.state === "paused" ? "warning" : "accent";
    const badge = agentTypeBadge(
      thread.type,
      thread.color,
      theme,
      thread.icon,
      nerdFontIcons,
      agentProgressIcon(thread, nerdFontIcons, Date.now(), true, loaderStyle),
    );
    const path = agentPath(thread.path, thread.color, theme);
    const state = theme.fg(stateColor, `[${sanitizeText(thread.state)}]`);
    const left = `${badge} ${path} ${state} ${sanitizeText(threadActivity(thread))}`;
    return fitLine(left, theme.fg("muted", threadMetrics(thread)), Math.max(0, width));
  });
  if (visible.length > limit) {
    lines.push(
      truncateToWidth(
        theme.fg("muted", `+${visible.length - limit} more threads · /agents tree`),
        Math.max(0, width),
      ),
    );
  }
  return lines;
}

const WIDGET_ROOT = "/root";
const MAX_WIDGET_LINES = 12;
const AGENT_WIDGET_PLACEMENT = { placement: "aboveEditor" as const };
const AGENT_BROWSER_HINT = "Press ← to open subagent browser";

interface AgentWidgetRenderOptions {
  /** RPC widgets cannot open a terminal browser. */
  showBrowserHint?: boolean;
  nerdFontIcons?: boolean;
  loaderStyle?: LoaderStyle;
  /** RPC snapshots use a static running frame and never start an animation. */
  animate?: boolean;
  /** Minimal line is a session collapse of full: Left steps back to full, not the browser. */
  expandHint?: boolean;
}

function agentWidgetStatus(
  running: number,
  omitted: number,
  width: number,
  theme: Pick<Theme, "fg">,
  showBrowserHint: boolean,
): string {
  const details = [
    omitted > 0 ? `+${omitted} more agents` : "",
    showBrowserHint ? AGENT_BROWSER_HINT : "",
    showBrowserHint ? "→ collapse" : "",
  ].filter(Boolean);
  return truncateToWidth(
    theme.fg("accent", `${running} running`) +
      (details.length ? theme.fg("muted", ` · ${details.join(" · ")}`) : ""),
    width,
    "",
  );
}

function statePriority(state: ThreadView["state"] | undefined): number {
  if (state === "starting" || state === "running") return 0;
  if (state === "paused") return 1;
  return 2;
}

function agentStateColor(state: ThreadView["state"]): "error" | "warning" | "accent" {
  return state === "failed" ? "error" : state === "paused" ? "warning" : "accent";
}

function agentLine(
  row: StatusRow,
  width: number,
  theme: AgentBadgeTheme,
  nerdFontIcons: boolean,
  animate: boolean,
  loaderStyle: LoaderStyle,
): string {
  const thread = row.thread!;
  const badge = agentTypeBadge(
    thread.type,
    thread.color,
    theme,
    thread.icon,
    nerdFontIcons,
    agentProgressIcon(thread, nerdFontIcons, Date.now(), animate, loaderStyle),
  );
  const left = `${row.prefix}${badge} ${agentPath(thread.path, thread.color, theme)} ${theme.fg(agentStateColor(thread.state), `[${sanitizeText(thread.state)}]`)} ${sanitizeText(threadActivity(thread, thread.task))}`;
  return fitLine(left, theme.fg("muted", threadMetrics(thread)), width);
}

function placeholderLine(row: StatusRow, width: number, theme: AgentBadgeTheme): string {
  return truncateToWidth(
    `${row.prefix}${theme.fg("muted", `${sanitizeText(row.path)}  missing parent`)}`,
    width,
    "",
  );
}

function takeWidgetRows(rows: StatusRow[], budget: number): StatusRow[] {
  const parents = new Map<number, number[]>();
  const stack: number[] = [];
  for (const [index, row] of rows.entries()) {
    while (stack.length && rows[stack[stack.length - 1]!]!.prefix.length >= row.prefix.length)
      stack.pop();
    parents.set(index, [...stack]);
    stack.push(index);
  }
  const rowCost = (row: StatusRow) => (row.path === WIDGET_ROOT ? 0 : 1);
  const candidates = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => row.thread && row.path !== WIDGET_ROOT)
    .sort(
      (a, b) =>
        statePriority(a.row.thread!.state) - statePriority(b.row.thread!.state) ||
        lastStarted(b.row.thread) - lastStarted(a.row.thread) ||
        a.index - b.index,
    );
  const chosen = new Set<number>();
  let used = 0;
  for (const { index } of candidates) {
    const needed = [...parents.get(index)!, index].filter((ancestor) => !chosen.has(ancestor));
    const cost = needed.reduce((total, ancestor) => total + rowCost(rows[ancestor]!), 0);
    if (used + cost > budget) continue;
    for (const ancestor of needed) chosen.add(ancestor);
    used += cost;
  }
  // If a missing-parent chain cannot fit its agent, retain a useful tree prefix.
  if (!chosen.size) {
    for (const [index, row] of rows.entries()) {
      const cost = rowCost(row);
      if (used + cost > budget) break;
      chosen.add(index);
      used += cost;
    }
  }
  return rows.filter((row, index) => row.path !== WIDGET_ROOT && chosen.has(index));
}

/** Themed agent tree above the editor. Synthetic /root is the main conversation and is omitted. */
export function renderAgentTree(
  threads: ThreadView[],
  width: number,
  theme: AgentBadgeTheme,
  {
    showBrowserHint = true,
    nerdFontIcons = false,
    animate = true,
    loaderStyle = "circle",
  }: AgentWidgetRenderOptions = {},
): string[] {
  const columns = Math.max(0, width);
  const rows = buildStatusTree(threads, new Set());
  const agents = rows.filter((row) => row.thread && row.path !== WIDGET_ROOT);
  if (!agents.length) return [];
  const live = agents.filter(
    (row) => row.thread!.state === "starting" || row.thread!.state === "running",
  ).length;
  const paused = agents.filter((row) => row.thread!.state === "paused").length;
  const heading = fitLine(
    theme.fg("accent", "Agents"),
    theme.fg("muted", `${live} live · ${paused} paused`),
    columns,
  );
  // Reserve the last line for status and browser entry, even with no omissions.
  const visible = takeWidgetRows(rows, MAX_WIDGET_LINES - 2);
  const omitted = agents.length - visible.filter((row) => row.thread).length;
  const lines = [heading];
  for (const row of visible) {
    if (!row.thread) {
      lines.push(placeholderLine(row, columns, theme));
      continue;
    }
    lines.push(agentLine(row, columns, theme, nerdFontIcons, animate, loaderStyle));
  }
  lines.push(agentWidgetStatus(live, omitted, columns, theme, showBrowserHint));
  return lines;
}

/** One-line counts for real agents; starting agents count as running, including tokens. */
export function renderAgentSummary(
  threads: ThreadView[],
  width: number,
  theme: Pick<Theme, "fg">,
  {
    showBrowserHint = true,
    nerdFontIcons = false,
    animate = true,
    loaderStyle = "circle",
    expandHint = false,
  }: AgentWidgetRenderOptions = {},
): string[] {
  const agents = new Map<string, ThreadView>();
  for (const thread of threads) {
    if (thread?.path && thread.path !== WIDGET_ROOT && !agents.has(thread.path))
      agents.set(thread.path, thread);
  }
  if (!agents.size) return [];

  const counts: Record<Exclude<ThreadView["state"], "starting">, number> = {
    running: 0,
    stopped: 0,
    failed: 0,
    paused: 0,
    completed: 0,
  };
  let input = 0;
  let output = 0;
  for (const thread of agents.values()) {
    counts[thread.state === "starting" ? "running" : thread.state] += 1;
    if (isLive(thread)) {
      input += metricCount(thread.inputTokens);
      output += metricCount(thread.outputTokens);
    }
  }
  const statuses: [keyof typeof counts, ThemeColor][] = [
    ["running", "accent"],
    ["stopped", "muted"],
    ["failed", "error"],
    ["paused", "warning"],
    ["completed", "success"],
  ];
  const left =
    statuses
      .filter(([state]) => state === "running" || counts[state] > 0)
      .map(([state, color]) => {
        const progress =
          counts[state] > 0
            ? agentProgressIcon({ state }, nerdFontIcons, Date.now(), animate, loaderStyle)
            : undefined;
        return theme.fg(color, `${progress ? `${progress} ` : ""}${counts[state]} ${state}`);
      })
      .join(theme.fg("muted", ", ")) +
    (showBrowserHint ? theme.fg("muted", expandHint ? " · ← expand" : " · ← browser") : "");
  const right = theme.fg("muted", `↑${formatCount(input)} ↓${formatCount(output)}`);
  return [fitLine(left, right, Math.max(0, width))];
}

export interface WidgetLimits {
  widgetStyle: WidgetStyle;
}

export const THREAD_STATUS_KEY = "jielumoon-agents";

// UI 上下文发布过独立状态行才需要清理：default 风格不发任何 setStatus，保持与上游一致。
const publishedThreadStatus = new WeakSet<object>();

/** 发布/清理 jielumoon 状态行；value 为 undefined 时只清理本扩展发布过的上下文。 */
export function publishThreadStatus(ctx: ExtensionContext, value: string | undefined): void {
  if (!ctx.hasUI) return;
  const ui = ctx.ui as object;
  if (value === undefined && !publishedThreadStatus.has(ui)) return;
  ctx.ui.setStatus(THREAD_STATUS_KEY, value);
  if (value === undefined) publishedThreadStatus.delete(ui);
  else publishedThreadStatus.add(ui);
}

export function updateWidget(
  ctx: ExtensionContext,
  threads: ThreadView[],
  mode: WidgetMode = "full",
  nerdFontIcons = false,
  rootTurnEnded = false,
  loaderStyle: LoaderStyle = "circle",
  limits: WidgetLimits = { widgetStyle: "jielumoon" },
  /** True while a configured-full widget is session-collapsed to the minimal line. */
  sessionCollapsed = false,
): void {
  if (!ctx.hasUI) return;
  if (limits.widgetStyle === "jielumoon") {
    updateJielumoonWidget(ctx, threads, mode, nerdFontIcons);
    return;
  }
  publishThreadStatus(ctx, undefined);
  if (!threads.some((thread) => thread.path !== "/root")) {
    ctx.ui.setWidget("pi-subagent", undefined, AGENT_WIDGET_PLACEMENT);
    return;
  }
  // Retain the tree while either the main turn or any subagent is still active.
  const settled = rootTurnEnded && !threads.some(isLive);
  const render = mode === "minimal" || settled ? renderAgentSummary : renderAgentTree;
  // RPC hosts accept string widgets only; a component factory is ignored.
  if (ctx.mode === "rpc") {
    ctx.ui.setWidget(
      "pi-subagent",
      render(threads, 80, ctx.ui.theme, {
        showBrowserHint: false,
        nerdFontIcons,
        loaderStyle,
        animate: false,
      }),
      AGENT_WIDGET_PLACEMENT,
    );
    return;
  }
  const snapshot = threads.map((thread) => ({ ...thread }));
  ctx.ui.setWidget(
    "pi-subagent",
    (tui) => {
      let timer: ReturnType<typeof setInterval> | undefined;
      if (snapshot.some(isLive)) {
        timer = setInterval(() => tui.requestRender(), loaderInterval(loaderStyle, nerdFontIcons));
        timer.unref();
      }
      return {
        render: (width) =>
          render(snapshot, width, ctx.ui.theme, {
            showBrowserHint: !settled,
            nerdFontIcons,
            loaderStyle,
            expandHint: sessionCollapsed,
          }),
        invalidate: () => {},
        dispose: () => {
          if (timer) clearInterval(timer);
          timer = undefined;
        },
      };
    },
    AGENT_WIDGET_PLACEMENT,
  );
}

/**
 * jielumoon 风格（对齐 pi-jielumoon-subagents）：只有活跃线程时才有 widget，全部结束即清空；
 * 状态行常驻，至少带 `← agents` 入口；收起（minimal）时只保留状态行。静态符号，不跑动画定时器，
 * 每次线程事件由调用方重新发布快照。
 */
function updateJielumoonWidget(
  ctx: ExtensionContext,
  threads: ThreadView[],
  mode: WidgetMode,
  nerdFontIcons: boolean,
): void {
  publishThreadStatus(ctx, formatThreadStatus(threads));
  if (mode === "minimal" || !threads.some(isActiveThread)) {
    ctx.ui.setWidget("pi-subagent", undefined, AGENT_WIDGET_PLACEMENT);
    return;
  }
  if (ctx.mode === "rpc") {
    // RPC 只接受字符串 widget，且不带颜色。
    ctx.ui.setWidget("pi-subagent", renderThreadWidget(threads, 80, undefined, { nerdFontIcons }),
      AGENT_WIDGET_PLACEMENT);
    return;
  }
  const snapshot = threads.map((thread) => ({ ...thread }));
  ctx.ui.setWidget(
    "pi-subagent",
    () => ({
      render: (width: number) => renderThreadWidget(snapshot, width, ctx.ui.theme, { nerdFontIcons }),
      invalidate: () => {},
    }),
    AGENT_WIDGET_PLACEMENT,
  );
}

export async function showThreads(
  ctx: ExtensionContext,
  controller: ThreadController,
  path?: string,
): Promise<string | undefined> {
  if (!ctx.hasUI) return;
  let selectedPath = path;
  while (true) {
    try {
      if (!selectedPath) {
        const threads = controller.list().filter((thread) => thread.path !== "/root");
        if (!threads.length) {
          ctx.ui.notify("暂无子代理线程。", "info");
          return;
        }
        const labels = threads.map(
          (thread) =>
            `${sanitizeText(thread.path)} [${threadState(thread).text}] ${sanitizeText(thread.status)}`,
        );
        const selected = await pagedSelect(ctx.ui, ctx.mode, "子代理线程", labels);
        if (selected === undefined) return;
        selectedPath = threads[labels.indexOf(selected)]?.path;
        if (!selectedPath) return;
      }
      if (selectedPath === "/root")
        throw new Error("/root 是当前 Pi 主线程。");
      const thread = controller.get(selectedPath);
      const children = controller.list().filter((child) => child.parent === selectedPath);
      const title = `${sanitizeText(thread.path)} [${threadState(thread).text}] ${sanitizeText(thread.status)}`;
      const action = await ctx.ui.select(title, [
        "查看输出",
        "查看会话记录",
        "发送输入／恢复",
        ...(thread.state === "starting" || thread.state === "running" ? ["暂停", "中断", "停止"] : []),
        "接管",
        ...(children.length ? ["子线程"] : []),
        "返回",
      ]);
      if (!action || action === "返回") {
        if (path) return;
        selectedPath = undefined;
        continue;
      }
      if (action === "查看输出" || action === "查看会话记录") {
        const text =
          action === "查看输出"
            ? controller.output(selectedPath)
            : await controller.transcript(selectedPath);
        // Built-in editor is a portable viewer; edits are explicitly discarded.
        await ctx.ui.editor(
          `${sanitizeText(selectedPath)} — 只读（修改不保存）`,
          text.split("\n").map(sanitizeText).join("\n"),
        );
      } else if (action === "发送输入／恢复") {
        const message = await ctx.ui.editor("发送输入／恢复保留会话", "");
        if (message?.trim()) await controller.steer(selectedPath, message);
      } else if (action === "暂停") {
        controller.requestPause(selectedPath);
      } else if (action === "中断") {
        await controller.interrupt(selectedPath);
      } else if (action === "接管") {
        return selectedPath;
      } else if (action === "停止") {
        const state = controller.get(selectedPath).state;
        if (state !== "starting" && state !== "running") {
          ctx.ui.notify("仅可停止运行中的线程", "info");
          continue;
        }
        const held = controller.list().some(
          (child) => child.takeover && isDescendant(child.path, selectedPath!),
        );
        if (
          await ctx.ui.confirm(
            "停止线程",
            `停止 ${sanitizeText(selectedPath)} 及其后代？` +
              (held ? "\n后代中的接管线程将无法恢复，直到恢复本线程。" : ""),
          )
        ) {
          const current = controller.get(selectedPath).state;
          if (current === "starting" || current === "running") await controller.stop(selectedPath);
          else ctx.ui.notify("线程已结束，已取消停止", "info");
        }
      } else if (action === "子线程") {
        const labels = children.map(
          (child) =>
            `${sanitizeText(child.path)} [${threadState(child).text}] ${sanitizeText(child.status)}`,
        );
        const selected = await pagedSelect(ctx.ui, ctx.mode, "子线程", labels);
        if (selected !== undefined)
          selectedPath = children[labels.indexOf(selected)]?.path ?? selectedPath;
      }
    } catch (error) {
      ctx.ui.notify(sanitizeText(error instanceof Error ? error.message : String(error)), "error");
      return;
    }
  }
}

/** Parse editor argv, rejecting shell operators instead of evaluating a shell command. */
export function editorArguments(command: string): string[] {
  const args = parseShell(command, process.env);
  if (!args.length || args.some((arg) => typeof arg !== "string") || !args[0]) {
    throw new Error(
      "VISUAL/EDITOR 必须是可执行文件及其参数，不能包含 shell 运算符或通配符。",
    );
  }
  return args as string[];
}

async function externalEdit(ctx: ExtensionCommandContext, text: string): Promise<string> {
  if (ctx.mode !== "tui") throw new Error("外部编辑需要交互式终端界面。");
  const [command, ...args] = editorArguments(process.env.VISUAL || process.env.EDITOR || "vi");
  const directory = await mkdtemp(join(tmpdir(), "pi-subagent-"));
  const file = join(directory, "agent.md");
  try {
    await writeFile(file, text, "utf8");
    await ctx.ui.custom<void>((tui, _theme, _keys, done) => {
      tui.stop();
      try {
        const result = spawnSync(command!, [...args, file], {
          stdio: "inherit",
          env: process.env,
        });
        if (result.error) throw result.error;
        if (result.status !== 0)
          throw new Error(`编辑器已退出，状态：${result.status ?? result.signal}。`);
      } finally {
        tui.start();
        tui.requestRender(true);
      }
      done();
      return { render: () => [], invalidate: () => {} };
    });
    return await readFile(file, "utf8");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function editToolList(
  ctx: ExtensionCommandContext,
  type: AgentType,
  field: "allow" | "block",
  options: ToolEditorOptions,
): Promise<void> {
  const value = await editToolSelection(ctx, field, type.tools?.[field], options);
  if (value === TOOL_EDITOR_CANCEL) return;
  if (value === undefined) {
    if (type.tools) delete type.tools[field];
  } else {
    type.tools ??= {};
    type.tools[field] = [...value];
  }
  if (type.tools && !Object.keys(type.tools).length) delete type.tools;
}

const AGENT_COLOR_DEFAULT = "__default__";
const AGENT_COLOR_CANCEL = Symbol("agent-color-cancel");

class AgentColorPickerComponent extends Container {
  private readonly items: {
    value: string;
    label: string;
    description?: string;
  }[];
  private readonly preview: Text;
  private readonly theme: Theme;
  readonly selectList: SelectList;

  constructor(
    private readonly tui: {
      requestRender(force?: boolean): void;
      terminal?: { rows: number };
    },
    theme: Theme,
    currentColor: AgentType["color"] | undefined,
    private readonly agentName: string,
    onSelect: (color: AgentType["color"] | undefined) => void,
    onCancel: () => void,
  ) {
    super();
    this.theme = theme;
    this.items = [
      {
        value: AGENT_COLOR_DEFAULT,
        label: "默认（继承）",
        description: "代理类型标签使用默认强调色背景",
      },
      ...AGENT_COLORS.map((color) => ({
        value: color,
        label: contrastPill(color, color, theme),
        description: `类型标签背景色：${color}`,
      })),
    ];
    this.preview = new Text();
    this.selectList = new SelectList(this.items, 10, getSelectListTheme(), {
      minPrimaryColumnWidth: 18,
      maxPrimaryColumnWidth: 28,
    });
    const selectedIndex = this.items.findIndex(
      (item) => item.value === (currentColor ?? AGENT_COLOR_DEFAULT),
    );
    this.selectList.setSelectedIndex(selectedIndex >= 0 ? selectedIndex : 0);
    this.selectList.onSelectionChange = (item) => {
      this.updatePreview(tui, item.value);
    };
    this.selectList.onSelect = (item) => {
      onSelect(item.value === AGENT_COLOR_DEFAULT ? undefined : (item.value as AgentType["color"]));
    };
    this.selectList.onCancel = onCancel;
    this.updatePreview(tui, this.items[selectedIndex >= 0 ? selectedIndex : 0]!.value);
  }

  getItems(): readonly {
    value: string;
    label: string;
    description?: string;
  }[] {
    return this.items;
  }

  render(width: number): string[] {
    const height = dialogHeight(this.tui);
    const budget = Math.max(1, height - 7);
    const selected = this.items.findIndex(
      (item) => item.value === this.selectList.getSelectedItem()?.value,
    );
    const start = Math.max(0, Math.min(selected - budget + 1, this.items.length - budget));
    const body = [
      ` ${truncateToWidth(
        this.preview
          .render(1000)
          .map((line) => line.trim())
          .filter(Boolean)
          .join(" "),
        Math.max(1, width - 4),
        "",
      )}`,
      "",
      ...this.items
        .slice(start, start + budget)
        .map(
          (item, i) =>
            `${start + i === selected ? "›" : " "} ${item.label}  ${this.theme.fg("muted", item.description ?? "")}`,
        ),
    ];
    return frameDialog(
      this.theme,
      width,
      height,
      "代理颜色",
      body,
      "↑↓ 预览 · Enter 应用 · Esc 取消",
    );
  }

  getPreview(): Text {
    return this.preview;
  }

  getSelectList(): SelectList {
    return this.selectList;
  }

  handleInput(keyData: string): void {
    this.selectList.handleInput(keyData);
  }

  private updatePreview(tui: { requestRender(force?: boolean): void }, value: string): void {
    const color = value === AGENT_COLOR_DEFAULT ? undefined : value;
    const badge = agentTypeBadge(this.agentName, color, this.theme);
    const path = agentPath("/root/example-task", color, this.theme);
    this.preview.setText(
      `预览：${badge} ${path} ${this.theme.fg("accent", "[运行中]")} 正在工作`,
    );
    tui.requestRender();
  }
}

async function selectAgentColor(
  ctx: ExtensionCommandContext,
  currentColor: AgentType["color"] | undefined,
  agentName: string,
): Promise<AgentType["color"] | undefined | typeof AGENT_COLOR_CANCEL> {
  return ctx.ui.custom((tui, theme, _keys, done) => {
    return new AgentColorPickerComponent(
      tui,
      theme,
      currentColor,
      agentName,
      (value) => done(value),
      () => done(AGENT_COLOR_CANCEL),
    );
  }, DIALOG_OPTIONS);
}

async function editDocument(
  ctx: ExtensionCommandContext,
  type: AgentType,
  external: boolean,
): Promise<AgentType | undefined> {
  const original = serializeAgentType(type);
  let text = original;
  while (true) {
    try {
      if (external) {
        text = await externalEdit(ctx, text);
      } else {
        const end = text.indexOf("\n---", 4);
        const yaml = await dialogEditor(
          ctx,
          "代理元数据 YAML（保留 Markdown 正文）",
          text.slice(4, end),
        );
        if (yaml === undefined) return;
        text = `---\n${yaml.replace(/\n?$/, "\n")}---\n${type.systemPrompt}`;
      }
      return {
        ...parseAgentType(text),
        filePath: type.filePath,
        source: type.source,
      };
    } catch (error) {
      const diagnostic = sanitizeText(error instanceof Error ? error.message : String(error));
      ctx.ui.notify(`编辑无效：${diagnostic}。原定义未改动。`, "error");
      const action = await dialogMenu(ctx, "编辑无效，是否重试？", [
        {
          id: "Retry",
          label: "重试",
          value: "继续编辑",
          help: diagnostic,
        },
        {
          id: "Cancel",
          label: "取消",
          value: "恢复之前的定义",
          help: diagnostic,
        },
      ]);
      if (action !== "Retry") return;
    }
  }
}

/** Avoid treating a renamed definition as permission to overwrite another file. */
function assertSaveDestination(
  store: ConfigStore,
  type: AgentType,
  original: AgentType | undefined,
  scope: "user" | "project",
  kind: AgentEditMode = "fork",
): void {
  if (kind === "override" && original && type.name !== original.name) {
    throw new Error("设置覆盖不能重命名代理；请先创建完整副本。");
  }
  const entries = store.list();
  const sameName = entries.find((entry) => entry.name === type.name);
  if (sameName && (!original || type.name !== original.name)) {
    throw new Error(`代理类型 ${type.name} 已存在；请选择其他名称。`);
  }
  const destination = store.destination(type.name, scope, original, kind);
  if (
    existsSync(destination) &&
    (!original?.filePath || resolve(original.filePath) !== destination)
  ) {
    throw new Error(
      `不能覆盖已有定义 ${destination}。请直接编辑该定义。`,
    );
  }
  // A scope cannot hold both a fork and an override for one name (fail-closed).
  const otherKind: AgentEditMode = kind === "fork" ? "override" : "fork";
  const otherDestination = store.destination(type.name, scope, undefined, otherKind);
  if (
    otherDestination !== destination &&
    existsSync(otherDestination) &&
    (!original?.filePath || resolve(original.filePath) !== otherDestination)
  ) {
    const kept = kind === "fork" ? ".md（完整副本）" : ".yml（设置覆盖）";
    throw new Error(
      `代理类型 ${type.name} 在此范围已有${otherKind === "fork" ? ".md 完整副本" : ".yml 设置覆盖"}（${otherDestination}）。请先移除，再保存为 ${kept}。`,
    );
  }
}

const EDIT_MENU_ACTIONS = [
  "Customization",
  "name",
  "description",
  "models",
  "modelSuggestions",
  "thinkingLevel",
  "tools.allow",
  "tools.block",
  "color",
  "icon",
  "systemPrompt",
  "Save scope",
  "Source",
  "Edit frontmatter YAML",
  "External editor (entire Markdown)",
  "Save",
  "Reset to bundled",
  "Cancel",
] as const;

type AgentEditMode = "fork" | "override";

type EditMenuAction = (typeof EDIT_MENU_ACTIONS)[number];

const EDIT_FIELD_LABELS: Record<EditMenuAction, string> = {
  Customization: "定制方式",
  name: "名称",
  description: "简介",
  models: "模型",
  modelSuggestions: "模型建议",
  thinkingLevel: "思考级别",
  "tools.allow": "允许的工具",
  "tools.block": "禁用的工具",
  color: "颜色",
  icon: "[实验] 图标",
  systemPrompt: "系统提示",
  "Save scope": "保存范围",
  Source: "来源（只读）",
  "Edit frontmatter YAML": "元数据 YAML",
  "External editor (entire Markdown)": "外部编辑器",
  Save: "保存",
  "Reset to bundled": "恢复基础定义",
  Cancel: "取消",
};

const EDIT_FIELD_HELP: Record<EditMenuAction, string> = {
  Customization:
    "通过 <name>.yml 覆盖内置设置，可继续接收系统提示更新。创建完整副本会将全部内容复制到 <name>.md，之后由你维护系统提示。",
  name: "唯一的代理类型标识。重命名会保留原文件。",
  description: "浏览和启动代理时显示的简介。",
  models:
    "按顺序尝试的首选模型。运行时跳过不可用模型；模型建议中的名称不会绑定实际模型。",
  modelSuggestions:
    "辅助选模型的显示名称，不绑定提供商或模型，也不要求必须使用。每行一个名称，留空可清除。",
  thinkingLevel: "模型的推理强度。默认跟随父会话。",
  "tools.allow":
    "勾选当前会话的工具。在「仅允许清单内工具（排除禁用项）」策略下，未设置或空的允许列表表示不允许任何工具。",
  "tools.block":
    "勾选要禁用的会话工具。采用禁用列表的策略会优先排除这些工具。",
  color: "线程组件的颜色，可实时预览。",
  icon: "从 nerdfonts.com/cheat-sheet 粘贴一个 Nerd Font 字符（不是名称或码点）。\n留空可移除。显示图标需在设置中开启「[实验] Nerd Font 图标」，终端也需使用 Nerd Font 字体。",
  systemPrompt: "在多行编辑框中修改 Markdown 系统提示正文。",
  "Save scope": "项目定义会覆盖全局同名定义。",
  Source: "只读的来源信息。内置定义只能复制，不会被覆盖。",
  "Edit frontmatter YAML": "以 YAML 编辑元数据，保留系统提示正文。",
  "External editor (entire Markdown)": "使用 $VISUAL / $EDITOR 编辑完整定义。",
  Save: "校验并保存。已有会话继续使用原配置。",
  "Reset to bundled":
    "删除当前完整副本或设置覆盖文件，恢复上层来源的同名定义。未保存的修改会丢弃。",
  Cancel: "关闭并丢弃未保存的修改。",
};

const THINKING_LABELS: Record<string, string> = {
  off: "关闭", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "最高",
};

const SOURCE_LABELS: Record<string, string> = { bundled: "内置", user: "全局", project: "当前项目" };

async function chooseSaveScope(
  ctx: ExtensionCommandContext,
  store: ConfigStore,
  current: "user" | "project",
): Promise<"user" | "project" | undefined> {
  const choices = ["Global", ...(store.canSaveProject() ? ["Trusted project"] : [])];
  const value = await dialogMenu(
    ctx,
    "保存范围",
    choices.map((id) => ({ id, label: id === "Global" ? "全局" : "已信任项目" })),
    { selectedId: current === "user" ? "Global" : "Trusted project" },
  );
  return value ? (value === "Global" ? "user" : "project") : undefined;
}

/** Omitted tool lists use the default policy; [] is an explicit empty list, not inheritance. */
function toolListMenuValue(names: string[] | undefined): string {
  if (names === undefined) return "未设置（使用默认策略）";
  if (names.length === 0) return "空列表";
  return names.join(", ");
}

function modelSuggestionLabel(suggestions: string[] | undefined): string {
  if (suggestions === undefined || suggestions.length === 0) return "无";
  return suggestions.join(", ");
}

function modelSuggestionPrefill(suggestions: string[] | undefined): string {
  return (suggestions ?? []).map((name) => sanitizeText(name)).join("\n");
}

function customizationMenuValue(editMode: AgentEditMode | undefined, isNew: boolean): string {
  if (isNew) return "新建完整定义（.md）";
  if (editMode === "override") return "设置覆盖（.yml）";
  if (editMode === "fork") return "完整副本（.md）";
  return "选择后解锁编辑";
}

/** Bundled definitions are read-only until the user picks fork or override. */
function isPureBundled(original: AgentType | undefined): boolean {
  return !!original && !original.customization && original.source === "bundled";
}

async function chooseCustomizationMode(
  ctx: ExtensionCommandContext,
  agentName: string,
  current?: AgentEditMode,
): Promise<AgentEditMode | undefined> {
  const value = await dialogMenu(
    ctx,
    `定制 ${sanitizeText(agentName)}`,
    [
      {
        id: "override",
        label: "调整设置",
        value: `${agentName}.yml`,
        help: "从空的设置覆盖文件开始，只保存修改的字段。系统提示继续使用内置版本并接收更新；系统提示和名称保持锁定。",
      },
      {
        id: "fork",
        label: "创建完整副本",
        value: `${agentName}.md`,
        help: "复制包含系统提示的完整定义。之后由你维护，不再接收内置更新；所有字段均可编辑。",
      },
    ],
    { selectedId: current },
  );
  return value === "override" || value === "fork" ? value : undefined;
}

function editMenuLabel(action: EditMenuAction, draft: AgentType): string {
  switch (action) {
    case "name":
      return `名称：${sanitizeText(draft.name)}`;
    case "description":
      return `简介：${sanitizeText(draft.description)}`;
    case "models": {
      const models = getModelPreferences(draft);
      return `模型：${sanitizeText(models?.join(", ") ?? "默认（继承）")}`;
    }
    case "modelSuggestions":
      return `模型建议：${sanitizeText(modelSuggestionLabel(draft.modelSuggestions))}`;
    case "thinkingLevel":
      return `思考级别：${sanitizeText(THINKING_LABELS[draft.thinkingLevel ?? ""] ?? "默认（继承）")}`;
    case "tools.allow":
      return `允许的工具：${sanitizeText(toolListMenuValue(draft.tools?.allow))}`;
    case "tools.block":
      return `禁用的工具：${sanitizeText(toolListMenuValue(draft.tools?.block))}`;
    case "color":
      return `颜色：${sanitizeText(draft.color ?? "默认（继承）")}`;
    case "icon":
      return `图标：${draft.icon ? "已设置" : "无"}`;
    case "systemPrompt":
      return `系统提示：${draft.systemPrompt.split("\n").length} 行 · ${draft.systemPrompt.length} 个字符`;
    default:
      return EDIT_FIELD_LABELS[action];
  }
}

export interface AgentEditorOptions extends ToolEditorOptions {
  /** The runtime resolver used by agent_types, for children of this session's root. */
  resolveAgentSettings?: (type: AgentType) => ResolvedAgentSettings;
}

function effectiveModelLine(type: AgentType, options: AgentEditorOptions): string {
  try {
    const settings = options.resolveAgentSettings?.(type);
    return settings
      ? `模型：${settings.model} · 思考：${THINKING_LABELS[settings.thinkingLevel] ?? settings.thinkingLevel}`
      : "模型：不可用";
  } catch {
    return "模型：不可用";
  }
}

export async function editAgentTypes(
  ctx: ExtensionCommandContext,
  store: ConfigStore,
  nerdFontIcons = false,
  toolEditor: AgentEditorOptions = { getAllTools: () => [], toolFiltering: "allowed" },
): Promise<void> {
  if (!canOpenDialog(ctx)) return;
  await withDialogSession(ctx, (scoped) =>
    editAgentTypesDialog(scoped, store, nerdFontIcons, toolEditor),
  );
}

function agentSourceHelp(store: ConfigStore, name: string): string {
  const layers = store.getLayers(name);
  const paths = layers
    .map((layer) => `${SOURCE_LABELS[layer.source ?? "user"] ?? layer.source} · ${layer.filePath ?? ""}`)
    .join("\n");
  return layers.length > 1 ? `${layers.map((layer) => SOURCE_LABELS[layer.source ?? "user"] ?? layer.source).join(" → ")}\n${paths}` : paths;
}

function agentSettingsIndicators(
  store: ConfigStore,
  name: string,
  action: EditMenuAction,
): (theme: Theme) => string {
  const hasKey = (scope: "user" | "project") => {
    const settings = store.getSettingsOverride(name, scope);
    if (!settings) return false;
    if (action === "tools.allow" || action === "tools.block") {
      return (
        Object.hasOwn(settings, "tools") &&
        (settings.tools === null || Object.hasOwn(settings.tools ?? {}, action.split(".")[1]!))
      );
    }
    return Object.hasOwn(settings, action);
  };
  const global = hasKey("user");
  const project = hasKey("project");
  return (theme) =>
    (global ? theme.fg("accent", "●") : " ") + " " + (project ? theme.fg("warning", "●") : " ");
}

function agentSettingsLegend(theme: Theme): string {
  const global = theme.fg("accent", "●");
  const project = theme.fg("warning", "●");
  return (
    theme.fg("muted", "已保存：") +
    `${global} 全局 · ${project} 当前项目 · ${global} ${project} 两者`
  );
}

async function editAgentTypesDialog(
  ctx: ExtensionCommandContext,
  store: ConfigStore,
  nerdFontIcons: boolean,
  toolEditor: AgentEditorOptions,
): Promise<void> {
  while (true) {
    const types = store.list();
    const selection = await dialogMenu(ctx, "代理定义", [
      {
        id: "Create new type",
        label: "新建代理类型",
        value: "新建定义",
        help: "保存前不会写入任何内容。",
      },
      ...types.map((type) => ({
        id: type.name,
        label: type.name,
        renderLabel: (label: string, theme: Theme) =>
          agentTypeBadge(label, type.color, theme, type.icon, nerdFontIcons),
        value: type.description,
        valueDetail: effectiveModelLine(type, toolEditor),
        help: agentSourceHelp(store, type.name),
      })),
    ]);
    if (selection === undefined) return;
    const original = selection === "Create new type" ? undefined : store.get(selection);
    const isNew = !original;
    let draft: AgentType = original
      ? structuredClone(original)
      : { name: "new-agent", description: "新代理", systemPrompt: "" };
    const originalContent = serializeAgentType(draft);
    let selectedId: string | undefined;
    let saveScope: "user" | "project" =
      original?.source === "project" && store.canSaveProject() ? "project" : "user";
    // Bundled definitions stay read-only until the user picks how to own them.
    let editMode: AgentEditMode | undefined = isNew
      ? "fork"
      : (original?.customization?.kind ?? undefined);
    if (!isNew && isPureBundled(original)) {
      const mode = await chooseCustomizationMode(ctx, original.name);
      if (!mode) continue;
      editMode = mode;
    }
    while (true) {
      const dirty = !original || serializeAgentType(draft) !== originalContent;
      const field = await dialogMenu(
        ctx,
        `编辑 ${sanitizeText(draft.name)}（未保存）`,
        EDIT_MENU_ACTIONS.filter(
          (action) =>
            action !== "Reset to bundled" ||
            (!isNew && !!original?.customization && !!original.baseSource),
        ).map((action) => {
          const decorated = editMenuLabel(action, draft);
          const separator = decorated.indexOf("：");
          return {
            id: action,
            label: EDIT_FIELD_LABELS[action],
            renderIndicators:
              editMode === "override" && original
                ? agentSettingsIndicators(store, original.name, action)
                : undefined,
            valueColor: action === "Save" && dirty ? ("warning" as const) : undefined,
            value:
              action === "Customization"
                ? customizationMenuValue(editMode, isNew)
                : action === "Save" && dirty
                  ? "（有修改）"
                  : action === "Source"
                    ? original
                      ? store
                          .getLayers(original.name)
                          .map((layer) => SOURCE_LABELS[layer.source ?? "user"] ?? layer.source)
                          .join(" → ")
                      : "新草稿"
                    : action === "Save scope"
                      ? saveScope === "user"
                        ? "全局"
                        : "已信任项目"
                      : action === "icon" && nerdFontIcons && draft.icon
                        ? draft.icon
                        : separator >= 0
                          ? decorated.slice(separator + 1)
                          : "",
            help:
              action === "Source"
                ? original
                  ? agentSourceHelp(store, original.name)
                  : "尚未保存。内置定义只能复制，不会被覆盖。"
                : EDIT_FIELD_HELP[action],
          };
        }),
        {
          selectedId,
          saveId: "Save",
          footer: "↑↓/Tab 切换选项 · Enter 编辑 · Ctrl+S 保存 · Esc 取消",
          renderLegend: editMode === "override" ? agentSettingsLegend : undefined,
        },
      );
      selectedId = field;
      if (!field || field === "Cancel") break;
      try {
        if (field === "Customization") {
          if (isNew) {
            ctx.ui.notify("新代理类型始终保存为完整定义（.md）。", "info");
            continue;
          }
          const mode = await chooseCustomizationMode(ctx, draft.name, editMode);
          if (!mode) continue;
          if (mode !== editMode && mode === "override" && original) {
            // Overrides carry no prompt body; drop any prompt edits.
            const base = store.getBase(original.name) ?? original;
            draft.systemPrompt = base.systemPrompt;
            ctx.ui.notify(
              "已切换为设置覆盖：系统提示的修改已丢弃，将使用内置提示。",
              "info",
            );
          }
          editMode = mode;
          continue;
        }
        if (!isNew && !editMode) {
          ctx.ui.notify(
            "请先选择定制方式：调整设置（.yml）或创建完整副本（.md）。",
            "error",
          );
          continue;
        }
        if (
          editMode === "override" &&
          (field === "name" ||
            field === "systemPrompt" ||
            field === "Edit frontmatter YAML" ||
            field === "External editor (entire Markdown)")
        ) {
          ctx.ui.notify(
            field === "name"
              ? "设置覆盖不能重命名代理；请先创建完整副本。"
              : "系统提示属于内置定义；请先创建完整副本再编辑。",
            "error",
          );
          continue;
        }
        if (field === "Save") {
          if (!editMode) continue;
          // Round-trip before saving: no partial or invalid configuration is accepted.
          const validated = parseAgentType(serializeAgentType(draft));
          const scope = await chooseSaveScope(ctx, store, saveScope);
          if (!scope) continue;
          assertSaveDestination(store, validated, original, scope, editMode);
          if (editMode === "override") {
            if (
              original?.customization?.kind === "fork" &&
              original.customization.scope === scope
            ) {
              store.removeCustomization(original.name, scope);
            }
            const saved = store.saveOverride(draft.name, validated, scope, original);
            ctx.ui.notify(
              `已保存设置覆盖 ${sanitizeText(saved.filePath ?? saved.name)}。系统提示和未设置字段继续跟随基础定义。`,
              "info",
            );
            break;
          }
          if (
            original?.customization?.kind === "override" &&
            original.customization.scope === scope
          ) {
            store.removeCustomization(original.name, scope);
          }
          const saved = store.save(validated, scope, original);
          ctx.ui.notify(
            `已保存 ${sanitizeText(saved.filePath ?? saved.name)}${original && original.name !== saved.name ? "（原文件已保留）" : ""}。`,
            "info",
          );
          break;
        }
        if (field === "Reset to bundled") {
          if (!original?.customization || !original.baseSource) continue;
          const { scope, filePath } = original.customization;
          const confirmed = await dialogMenu(
            ctx,
            `恢复 ${sanitizeText(original.name)} 的基础定义？`,
            [
              {
                id: "reset",
                label: "恢复",
                help: `删除 ${filePath}，恢复${SOURCE_LABELS[original.baseSource ?? "bundled"] ?? original.baseSource}定义。`,
              },
              { id: "keep", label: "保留" },
            ],
            { selectedId: "keep" },
          );
          if (confirmed !== "reset") continue;
          store.removeCustomization(original.name, scope);
          ctx.ui.notify(
            `已恢复 ${sanitizeText(original.name)}：已删除 ${sanitizeText(filePath)}；使用${SOURCE_LABELS[original.baseSource ?? "bundled"] ?? original.baseSource}定义。`,
            "info",
          );
          break;
        }
        if (field === "Save scope") {
          const scope = await chooseSaveScope(ctx, store, saveScope);
          if (scope) saveScope = scope;
          continue;
        }
        if (field === "Source") {
          ctx.ui.notify(original?.filePath ?? "此定义尚未保存。", "info");
          continue;
        }
        if (field === "External editor (entire Markdown)" || field === "Edit frontmatter YAML") {
          const edited = await editDocument(
            ctx,
            draft,
            field === "External editor (entire Markdown)",
          );
          if (edited) draft = edited;
          continue;
        }
        const candidate = structuredClone(draft);
        if (field === "name" || field === "description" || field === "systemPrompt") {
          const originalValue = candidate[field] ?? "";
          // Editor prefill must not carry terminal controls. An unmodified or
          // SDK-trimmed submit keeps the original, including whitespace and CRLF.
          const prefill = originalValue
            .replace(/\r\n/g, "\n")
            .replace(/\r/g, "\n")
            .split("\n")
            .map(sanitizeText)
            .join("\n");
          const value = await dialogEditor(ctx, `代理${EDIT_FIELD_LABELS[field]}`, prefill);
          if (value === undefined) continue;
          candidate[field] = value === prefill || value === prefill.trim() ? originalValue : value;
        } else if (field === "icon") {
          const value = await dialogEditor(
            ctx,
            "代理图标（Nerd Font 字符；留空移除）",
            candidate.icon ?? "",
          );
          if (value === undefined) continue;
          const icon = value.trim();
          if (!icon) delete candidate.icon;
          else candidate.icon = icon;
        } else if (field === "models") {
          const value = await editModelPreferences(
            ctx,
            getModelPreferences(candidate),
            candidate.modelSuggestions,
          );
          if (value === MODEL_EDITOR_CANCEL) continue;
          if (value.length === 0) {
            delete candidate.models;
            delete candidate.model;
          } else {
            candidate.models = [...value];
            delete candidate.model;
          }
        } else if (field === "modelSuggestions") {
          const prefill = modelSuggestionPrefill(candidate.modelSuggestions);
          const value = await dialogEditor(
            ctx,
            "代理模型建议（每行一个显示名称）",
            prefill,
          );
          if (value === undefined) continue;
          if (value === prefill || value === prefill.trim()) continue;
          const names = value
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
          if (names.length === 0) delete candidate.modelSuggestions;
          else candidate.modelSuggestions = [...names];
        } else if (field === "thinkingLevel") {
          const value = await dialogMenu(
            ctx,
            "思考级别",
            ["Default (inherit)", ...THINKING_LEVELS].map((id) => ({
              id,
              label: THINKING_LABELS[id] ?? "默认（继承）",
            })),
            { selectedId: candidate.thinkingLevel ?? "Default (inherit)" },
          );
          if (!value) continue;
          if (value === "Default (inherit)") delete candidate.thinkingLevel;
          else candidate.thinkingLevel = value as AgentType["thinkingLevel"];
        } else if (field === "color") {
          const value = await selectAgentColor(ctx, candidate.color, candidate.name);
          if (value === AGENT_COLOR_CANCEL) continue;
          if (value === undefined) delete candidate.color;
          else candidate.color = value;
        } else if (field === "tools.allow" || field === "tools.block") {
          await editToolList(
            ctx,
            candidate,
            field === "tools.allow" ? "allow" : "block",
            toolEditor,
          );
        }
        parseAgentType(serializeAgentType(candidate));
        draft = candidate;
      } catch (error) {
        ctx.ui.notify(
          sanitizeText(error instanceof Error ? error.message : String(error)),
          "error",
        );
      }
    }
  }
}

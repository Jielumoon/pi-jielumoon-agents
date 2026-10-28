import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  AssistantMessageComponent, UserMessageComponent, CustomMessageComponent, ToolExecutionComponent,
  CompactionSummaryMessageComponent, BranchSummaryMessageComponent, BashExecutionComponent,
  createReadToolDefinition, createBashToolDefinition, createPowerShellToolDefinition,
  createEditToolDefinition, createWriteToolDefinition, createGrepToolDefinition,
  createFindToolDefinition, createLsToolDefinition, getMarkdownTheme,
  type MessageRenderer, type Theme, type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Text, stripTerminalSequences, truncateToWidth, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { TranscriptSnapshot, TranscriptToolState } from "../types.ts";
import { toolSummary } from "../tool-summary.ts";
import type { LoaderStyle } from "../prefs/settings.ts";
import { dialogText } from "./dialog.ts";
import { toolSpinnerFrame } from "./agent-loader.ts";

type ToolResultMessage = Extract<AgentMessage, { role: "toolResult" }>;
type Place = (key: string, component: Component) => void;
type PlaceCall = (id: string, key: string, component: Component) => void;
type Push = (component: Component) => void;

const cleanText = (value: string): string =>
  stripTerminalSequences(value).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

/** 隐藏 thinking 时的一行提示，与紧凑模式配套。 */
const HIDDEN_THINKING_LABEL = "Thinking (collapsed)";

const foldCustomMessage: MessageRenderer = (message, { expanded, outputPad }, theme) => {
  // 展开态返回 undefined，继续使用 SDK 的完整通用展示。
  if (expanded) return undefined;
  const box = new Box(outputPad, 1, (line) => theme.bg("customMessageBg", line));
  box.addChild(new Text(theme.fg("customMessageLabel", theme.bold(`[${message.customType}]`)), 0, 0));
  return box;
};

/** 与 bash 渲染器的 `Took 1.2s` 同一格式，紧凑标题与 SDK 展示保持一致。 */
function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const totalSeconds = Math.floor(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m ${totalSeconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${totalSeconds % 60}s`;
}

/** 已绑定组件的历史消息；快照里同一对象再次出现时整条跳过，不再触碰 SDK 组件。 */
interface MessageRecord {
  component: Component;
  expanded: boolean;
  toolKeys: string[];
}
/** 工具组件及已应用过的输入身份；同一对象再次出现时不再触发 SDK 的 updateDisplay。 */
interface ToolRecord {
  component: ToolExecutionComponent;
  id: string;
  name: string;
  args?: unknown;
  expanded: boolean;
  started: boolean;
  argsComplete: boolean;
  /** 结果是否已定稿，以及失败标记与耗时；紧凑标题据此选图标与颜色。 */
  done: boolean;
  isError: boolean;
  durationMs?: number;
  appliedMessage?: AgentMessage;
  appliedState?: TranscriptToolState;
}
/** 正在流式的助手消息固定用一个组件；每个 token 只更新内容，不重建组件。 */
interface StreamingRecord {
  component: AssistantMessageComponent;
  applied?: AgentMessage;
  expanded: boolean;
  toolKeys: string[];
}

/** 仅展示保留的快照；工具定义用于 SDK 原生渲染，绝不调用 execute。 */
export class NativeTranscript extends Container {
  private messages = new WeakMap<object, MessageRecord>();
  private tools = new Map<string, ToolRecord>();
  private resultKeys = new WeakMap<object, string>();
  private nextToolKey = 0;
  private byComponent = new WeakMap<ToolExecutionComponent, ToolRecord>();
  private streaming: StreamingRecord | undefined;
  private cleaned = new WeakMap<object, unknown>();
  private generation = -1;
  private snapshot: TranscriptSnapshot | undefined;
  private showInherited = false;
  private expanded = false;
  private disposed = false;
  private renderUI: TUI;
  private definitions: Record<string, ConstructorParameters<typeof ToolExecutionComponent>[4]>;
  private depths = new Map<Component, number>();
  private rendered: { component: Component; y: number; height: number; indent: number; width: number }[] = [];
  private renderedWidth = 0;

  constructor(
    ui: TUI,
    private cwd: string,
    private theme: Pick<Theme, "fg">,
    private nerdFontIcons = false,
    private loaderStyle: LoaderStyle = "circle",
  ) {
    super();
    this.renderUI = Object.create(ui, { requestRender: { value: () => { if (!this.disposed) ui.requestRender(); } } });
    this.definitions = {
      read: createReadToolDefinition(cwd), bash: createBashToolDefinition(cwd),
      powershell: createPowerShellToolDefinition(cwd), edit: createEditToolDefinition(cwd),
      write: createWriteToolDefinition(cwd), grep: createGrepToolDefinition(cwd),
      find: createFindToolDefinition(cwd), ls: createLsToolDefinition(cwd),
    };
    // 观察器只展示已记录的 diff，不能根据现在的工作目录重新计算编辑预览。
    const edit = this.definitions.edit!;
    const renderCall = edit.renderCall!;
    edit.renderCall = (args, theme, context) => renderCall(args, theme, { ...context, argsComplete: false });
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
    this.clear();
  }

  /** 每个快照只重建身份变化的部分：历史按对象身份复用，流式消息单实例，工具按状态对象身份跳过。 */
  update(snapshot: TranscriptSnapshot, showInherited: boolean, expanded: boolean): void {
    if (this.snapshot === snapshot && this.showInherited === showInherited && this.expanded === expanded) return;
    this.snapshot = snapshot;
    this.showInherited = showInherited;
    this.expanded = expanded;
    this.rendered = [];
    if (this.generation !== snapshot.generation) {
      this.reset();
      this.generation = snapshot.generation;
    }
    if (!snapshot.assistant) this.retireStreaming(snapshot, expanded);
    const next: Component[] = [];
    const placed = new Set<string>();
    const pending = new Map<string, string[]>();
    const latest = new Map<string, string>();
    const push: Push = (component) => next.push(component);
    const place: Place = (key, component) => {
      if (placed.has(key)) return;
      placed.add(key);
      next.push(component);
    };
    // ID 只在一次调用及其结果之间配对，组件身份属于消息中的调用位置。
    const placeCall: PlaceCall = (id, key, component) => {
      const calls = pending.get(id) ?? [];
      calls.push(key);
      pending.set(id, calls);
      latest.set(id, key);
      place(key, component);
    };
    for (const entry of snapshot.messages.slice(showInherited ? 0 : snapshot.inheritedCount)) {
      if (entry.role === "toolResult") {
        let key = pending.get(entry.toolCallId)?.shift() ?? this.resultKeys.get(entry);
        if (!key) {
          key = this.newToolKey();
          // 无助手消息的实时工具也能把组件交给刚落盘的结果，保留参数和耗时。
          const liveKey = `live:${entry.toolCallId}`;
          const live = this.tools.get(liveKey);
          if (live) {
            this.tools.delete(liveKey);
            this.tools.set(key, live);
          }
        }
        this.resultKeys.set(entry, key);
        latest.set(entry.toolCallId, key);
        this.applyToolResult(entry, key, expanded, place);
      } else this.applyMessage(entry, expanded, push, placeCall);
    }
    if (snapshot.assistant) this.applyStreaming(snapshot.assistant, expanded, push, placeCall);
    const stateKeys = new Map<string, string>();
    for (const state of snapshot.tools) {
      const key = pending.get(state.toolCallId)?.at(-1) ??
        (state.state === "completed" && !state.parentToolCallId ? latest.get(state.toolCallId) : undefined) ??
        `live:${state.toolCallId}`;
      stateKeys.set(state.toolCallId, key);
      this.applyToolState(state, key, expanded, place);
    }
    for (const [id, record] of this.tools) if (!placed.has(id)) {
      // 最终结果更新会停掉 shell 预览的刷新定时器，再丢弃组件。
      record.component.updateResult({ content: [], isError: false }, false);
      this.tools.delete(id);
    }
    // 先按本轮组件身份关联，再重排；重复历史调用 ID 不参与当前父链配对。
    const nested = new Map<Component, Component[]>();
    const nestedComponents = new Set<Component>();
    const orphans = new Set<Component>();
    for (const state of snapshot.tools) {
      if (!state.parentToolCallId) continue;
      const child = this.tools.get(stateKeys.get(state.toolCallId)!)!.component;
      const recordedKey = latest.get(state.parentToolCallId);
      const recorded = recordedKey ? this.tools.get(recordedKey)?.appliedMessage : undefined;
      const recordedParent = recorded?.role === "toolResult" &&
        recorded.nestedCalls?.calls.some((call) => call.id === state.toolCallId);
      const parentKey = stateKeys.get(state.parentToolCallId) ?? pending.get(state.parentToolCallId)?.at(-1) ??
        (recordedParent ? recordedKey : undefined);
      const parent = parentKey ? this.tools.get(parentKey)?.component : undefined;
      if (!parent) { orphans.add(child); continue; }
      const members = nested.get(parent) ?? [];
      members.push(child);
      nested.set(parent, members);
      nestedComponents.add(child);
    }
    const ordered: Component[] = [];
    const visited = new Set<Component>();
    this.depths.clear();
    const append = (component: Component, depth: number) => {
      const stack = [{ component, depth }];
      while (stack.length) {
        const item = stack.pop()!;
        if (visited.has(item.component)) continue;
        visited.add(item.component);
        ordered.push(item.component);
        if (item.depth) this.depths.set(item.component, item.depth);
        const members = nested.get(item.component) ?? [];
        for (let index = members.length - 1; index >= 0; index--)
          stack.push({ component: members[index]!, depth: item.depth + 1 });
      }
    };
    for (const component of next) if (!nestedComponents.has(component)) append(component, orphans.has(component) ? 1 : 0);
    // 损坏或循环的父链仍显示每个工具一次，遍历不依赖递归深度。
    for (const component of next) if (!visited.has(component)) append(component, 1);
    this.children = ordered;
  }

  render(width: number): string[] {
    const output: string[] = [];
    this.rendered = [];
    this.renderedWidth = width;
    for (const child of this.children) {
      const depth = this.depths.get(child) ?? 0;
      const indent = depth ? Math.min(depth * 2 + 2, Math.max(0, width - 1)) : 0;
      const inner = Math.max(1, width - indent);
      let lines: string[];
      // 紧凑模式不渲染工具组件本体，只输出一行标题；大段输出不必逐帧重建。
      if (!this.expanded && child instanceof ToolExecutionComponent) {
        lines = [truncateToWidth(this.toolLine(this.byComponent.get(child)!), inner, "…")];
        if (depth) lines[0] = lines[0]!.trimStart();
      } else lines = child.render(inner);
      this.rendered.push({ component: child, y: output.length, height: lines.length, indent, width: inner });
      let marked = false;
      for (const line of lines) {
        const showMark = depth && !marked && stripTerminalSequences(line).trim();
        const prefix = showMark && indent >= 2 ? this.theme.fg("dim", `${" ".repeat(indent - 2)}↳ `) : " ".repeat(indent);
        if (showMark) marked = true;
        output.push(prefix + line);
      }
    }
    return output;
  }

  /** 使用本次实际绘制的行高与缩进转发点击，紧凑标题没有可展开的 SDK 正文。 */
  handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
    if (this.disposed || !this.expanded || event.width !== this.renderedWidth || event.y < 0 || event.y >= event.height)
      return undefined;
    const target = this.rendered.find((item) => event.y >= item.y && event.y < item.y + item.height);
    if (!target || event.x < target.indent || event.x >= target.indent + target.width) return undefined;
    const result = target.component.handleMouse?.({ ...event, x: event.x - target.indent, y: event.y - target.y,
      width: target.width, height: target.height });
    if (!result?.handled && !result?.capture && !result?.focus) return undefined;
    const dispatched = result as Partial<NonNullable<ReturnType<Container["handleMouse"]>>>;
    return { ...result, handled: true, target: dispatched.target ?? {
      component: target.component, originX: event.screenX - event.x + target.indent,
      originY: event.screenY - event.y + target.y, width: target.width, height: target.height,
    } };
  }

  /** 紧凑模式的一行工具标题：状态图标 + 名称 + 参数摘要 + 耗时；运行中转圈，失败红色。 */
  private toolLine(record: ToolRecord): string {
    const mark: { symbol: string; color: ThemeColor } = record.isError ? { symbol: "✗", color: "error" }
      : record.done ? { symbol: "✓", color: "success" }
        : record.started
          ? { symbol: toolSpinnerFrame(this.nerdFontIcons, Date.now(), this.loaderStyle), color: "accent" }
          : { symbol: "○", color: "dim" };
    const summary = toolSummary(record.name, record.args);
    // 与消息正文一样缩进一列，避免工具标题贴着左边框。
    return " " + [
      this.theme.fg(mark.color, mark.symbol),
      this.theme.fg("toolTitle", cleanText(record.name)),
      ...(summary ? [this.theme.fg("muted", summary)] : []),
      ...(record.done && record.durationMs !== undefined
        ? [this.theme.fg("dim", `· ${formatDuration(record.durationMs)}`)] : []),
    ].join(" ");
  }

  private reset(): void {
    for (const record of this.tools.values()) record.component.updateResult({ content: [], isError: false }, false);
    this.tools.clear();
    this.messages = new WeakMap();
    this.resultKeys = new WeakMap();
    this.nextToolKey = 0;
    this.byComponent = new WeakMap();
    this.cleaned = new WeakMap();
    this.streaming = undefined;
    this.depths.clear();
    this.rendered = [];
  }

  private newToolKey(): string {
    return `message:${++this.nextToolKey}`;
  }

  /** 清理终端控制字符。快照对象是冻结的，按身份缓存，同一对象只深拷贝一次。 */
  private clean<T>(value: T, seen = new WeakSet<object>(), depth = 0): T {
    if (typeof value === "string") return cleanText(value) as T;
    if (typeof value === "bigint") return String(value) as T;
    if (!value || typeof value !== "object") return value;
    if (seen.has(value)) return "[Circular]" as T;
    if (depth > 64) return "[Nested data omitted]" as T;
    const cached = this.cleaned.get(value);
    if (cached !== undefined) return cached as T;
    seen.add(value);
    const result = (Array.isArray(value)
      ? value.map((item) => this.clean(item, seen, depth + 1))
      : Object.fromEntries(Object.entries(value).map(([key, item]) => [cleanText(key), this.clean(item, seen, depth + 1)]))) as T;
    seen.delete(value);
    this.cleaned.set(value, result);
    return result;
  }

  private applyMessage(entry: AgentMessage, expanded: boolean, push: Push, place: PlaceCall): void {
    let record = this.messages.get(entry);
    if (!record) {
      record = { component: this.createMessage(entry, expanded), expanded, toolKeys: [] };
      this.messages.set(entry, record);
    } else if (record.expanded !== expanded) {
      record.expanded = expanded;
      if (record.component instanceof AssistantMessageComponent) record.component.setHideThinkingBlock(!expanded);
      else if (record.component instanceof CustomMessageComponent || record.component instanceof CompactionSummaryMessageComponent ||
        record.component instanceof BranchSummaryMessageComponent || record.component instanceof BashExecutionComponent)
        record.component.setExpanded(expanded);
    }
    push(record.component);
    this.applyToolCalls(entry, record.toolKeys, false, expanded, place);
  }

  private createMessage(entry: AgentMessage, expanded: boolean): Component {
    if (entry.role === "assistant") {
      const component = new AssistantMessageComponent(undefined, !expanded, getMarkdownTheme(), HIDDEN_THINKING_LABEL);
      component.updateContent(this.clean(entry), false);
      return component;
    }
    if (entry.role === "compactionSummary" || entry.role === "branchSummary") {
      const component = entry.role === "compactionSummary"
        ? new CompactionSummaryMessageComponent(this.clean(entry), getMarkdownTheme())
        : new BranchSummaryMessageComponent(this.clean(entry), getMarkdownTheme());
      if (expanded) component.setExpanded(true);
      return component;
    }
    if (entry.role === "bashExecution") {
      const message = this.clean(entry);
      const component = new BashExecutionComponent(message.command, this.renderUI, message.excludeFromContext);
      component.appendOutput(message.output);
      // 与 SDK 的历史回放一致：持久消息只保留了截断标记，没有完整截断统计。
      component.setComplete(message.exitCode, message.cancelled,
        message.truncated ? { truncated: true } as Parameters<BashExecutionComponent["setComplete"]>[2] : undefined,
        message.fullOutputPath);
      if (expanded) component.setExpanded(true);
      return component;
    }
    const content = "content" in entry ? entry.content : "";
    const text = typeof content === "string" ? content : Array.isArray(content)
      ? content.map((part) => part.type === "text" ? part.text : "[图片]").join("\n") : "";
    if (entry.role === "user") return new UserMessageComponent(this.clean(text), getMarkdownTheme());
    if (entry.role === "custom") {
      const component = new CustomMessageComponent(this.clean(entry), foldCustomMessage, getMarkdownTheme());
      component.setExpanded(expanded);
      return component;
    }
    return new Text(dialogText(text), 1, 1);
  }

  private applyStreaming(entry: AgentMessage, expanded: boolean, push: Push, place: PlaceCall): void {
    let record = this.streaming;
    if (!record) {
      record = { component: new AssistantMessageComponent(undefined, !expanded, getMarkdownTheme(), HIDDEN_THINKING_LABEL), expanded, toolKeys: [] };
      this.streaming = record;
    }
    if (record.expanded !== expanded) {
      record.expanded = expanded;
      record.component.setHideThinkingBlock(!expanded);
    }
    if (record.applied !== entry) {
      record.applied = entry;
      if (entry.role === "assistant") record.component.updateContent(this.clean(entry), true);
    }
    push(record.component);
    this.applyToolCalls(entry, record.toolKeys, true, expanded, place);
  }

  /** 流式结束：把流式组件让给刚定稿的那条助手消息，避免整条重新解析。 */
  private retireStreaming(snapshot: TranscriptSnapshot, expanded: boolean): void {
    const record = this.streaming;
    if (!record) return;
    this.streaming = undefined;
    if (!record.applied) return;
    for (let index = snapshot.messages.length - 1; index >= 0; index--) {
      const entry = snapshot.messages[index]!;
      if (entry.role !== "assistant") continue;
      if (this.messages.has(entry)) return;
      if (record.expanded !== expanded) record.component.setHideThinkingBlock(!expanded);
      record.component.updateContent(this.clean(entry), false);
      this.messages.set(entry, { component: record.component, expanded, toolKeys: record.toolKeys });
      return;
    }
  }

  private applyToolCalls(entry: AgentMessage, keys: string[], streaming: boolean, expanded: boolean, place: PlaceCall): void {
    if (entry.role !== "assistant") return;
    let index = 0;
    for (const call of entry.content) {
      if (call.type !== "toolCall") continue;
      const key = keys[index++] ??= this.newToolKey();
      const record = this.tool(key, call.id, call.name, call.arguments, expanded);
      if (!streaming && !record.argsComplete) {
        record.argsComplete = true;
        record.component.setArgsComplete();
      }
      place(call.id, key, record.component);
    }
  }

  private applyToolResult(entry: ToolResultMessage, key: string, expanded: boolean, place: Place): void {
    const record = this.tool(key, entry.toolCallId, entry.toolName, undefined, expanded);
    if (record.appliedMessage !== entry) {
      record.appliedMessage = entry;
      record.done = true;
      record.isError = entry.isError;
      if (entry.durationMs !== undefined) record.durationMs = entry.durationMs;
      this.start(record);
      record.component.updateResult(
        this.clean({ content: entry.content, details: entry.details, isError: entry.isError, durationMs: record.durationMs }),
        false,
      );
    }
    place(key, record.component);
  }

  private applyToolState(state: TranscriptToolState, key: string, expanded: boolean, place: Place): void {
    const record = this.tool(key, state.toolCallId, state.toolName, state.args, expanded);
    if (record.appliedState !== state) {
      record.appliedState = state;
      record.done = state.state === "completed";
      record.isError = state.isError ?? false;
      if (state.durationMs !== undefined) record.durationMs = state.durationMs;
      this.start(record);
      const result = state.result as { content?: { type: string; text?: string; data?: string; mimeType?: string }[]; details?: unknown } | undefined;
      if (result) record.component.updateResult(this.clean({
        content: result.content ?? [], details: result.details, isError: state.isError ?? false, durationMs: record.durationMs,
      }), state.state === "running");
    }
    place(key, record.component);
  }

  private start(record: ToolRecord): void {
    if (!record.started) {
      record.started = true;
      record.component.markExecutionStarted();
    }
    if (!record.argsComplete) {
      record.argsComplete = true;
      record.component.setArgsComplete();
    }
  }

  private tool(key: string, id: string, name: string, args: unknown, expanded: boolean): ToolRecord {
    let record = this.tools.get(key);
    if (!record || record.id !== id || record.name !== name) {
      record?.component.updateResult({ content: [], isError: false }, false);
      const component = new ToolExecutionComponent(
        name, id, args === undefined ? undefined : this.clean(args), {}, this.definitions[name], this.renderUI, this.cwd,
      );
      record = { component, id, name, args, expanded: false, started: false, argsComplete: false, done: false, isError: false };
      this.tools.set(key, record);
      this.byComponent.set(component, record);
    } else if (args !== undefined && record.args !== args) {
      record.args = args;
      record.component.updateArgs(this.clean(args));
    }
    if (record.expanded !== expanded) {
      record.expanded = expanded;
      record.component.setExpanded(expanded);
    }
    return record;
  }
}

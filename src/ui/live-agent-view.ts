import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  Input,
  Key,
  matchesKey,
  ScrollView,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { SteeringMode, ThreadService, ThreadView, TranscriptSnapshot } from "../types.ts";
import { isDescendant } from "../orch/paths.ts";
import { dialogText, type DialogHost } from "./dialog.ts";
import { agentProgressIcon, agentTypeLabel, loaderInterval } from "./ui.ts";
import type { LoaderStyle } from "../prefs/settings.ts";
import { threadState } from "./jl/renderers.ts";
import { NativeTranscript } from "./native-transcript.ts";

/** Transcript detail level toggled by the t key: compact (default) ⇄ full. */
export type TranscriptDetail = "compact" | "full";
const DETAIL_CYCLE: TranscriptDetail[] = ["compact", "full"];

export interface AgentViewportState {
  scrollTop: number;
  follow: boolean;
  showInherited?: boolean;
  detail?: TranscriptDetail;
}

/** Fully cover main, including at very small sizes; only trusted renderers emit terminal sequences. */
export function fillViewport(lines: string[], width: number, height: number): string[] {
  width = Math.max(0, Math.floor(width));
  height = Math.max(1, Math.floor(height));
  const result = lines.slice(0, height).map((line) => {
    const clipped = truncateToWidth(line, width, "", true);
    return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
  });
  while (result.length < height) result.push(" ".repeat(width));
  return result;
}

function text(value: string): string {
  return stripTerminalSequences(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** 原生实时预览；观察只读，用户接管后的控制沿用同一个 manager。 */
export class LiveAgentView {
  private native: NativeTranscript;
  private width = 0;
  private bodyHeight = 0;
  private contentHeight = 0;
  private dragging = false;
  private dragOffset = 0;
  private snapshot: TranscriptSnapshot | undefined;
  private error: string | undefined;
  private disposed = false;
  private attachment = 0;
  private unsubscribe: (() => void) | undefined;
  private renderTimer: ReturnType<typeof setTimeout> | undefined;
  private progressTimer: ReturnType<typeof setInterval> | undefined;
  private scroll: ScrollView;
  private restoreViewport = true;
  private input = new Input({ prompt: "" });
  private editing = false;
  private takeover = false;
  private deliveryMode: SteeringMode = "steer";
  private stopConfirmation: string | undefined;
  private focusedState = true;
  private pasting = false;
  private pasteTail = "";
  private sending = false;
  private pendingControl: { kind: "pause" | "interrupt" | "stop" } | undefined;
  private steerStatus: string | undefined;
  private steerFailed = false;

  constructor(
    private host: DialogHost,
    private theme: Theme,
    private service: ThreadService,
    readonly path: string,
    private viewport: AgentViewportState,
    private done: (result: "back" | "main") => void,
    private nerdFontIcons = false,
    private loaderStyle: LoaderStyle = "circle",
    takeControl = false,
    cwd = process.cwd(),
  ) {
    this.native = new NativeTranscript(host as TUI, cwd, theme, nerdFontIcons, loaderStyle);
    // ScrollView 只用来算滚动位置；render() 自己裁切正文，这个子组件只给外部调用兜底。
    this.scroll = new ScrollView(
      { render: (width) => this.transcriptLines(width), invalidate: () => this.native.invalidate() },
      { follow: "end", primary: true, overscroll: "contain", scrollbar: "always" },
    );
    const layout = this.scroll.updateLayout.bind(this.scroll);
    this.scroll.updateLayout = (content, height, requestRender) => {
      layout(content, height, requestRender);
      if (this.restoreViewport) {
        if (this.viewport.follow) this.scroll.scrollToEnd();
        else this.scroll.scrollTo(this.viewport.scrollTop, { disableFollow: true });
        this.restoreViewport = false;
      }
      this.saveViewport();
    };
    this.input.focused = false;
    this.input.onSubmit = (value) => void this.steer(value);
    void this.attach();
    if (takeControl) void Promise.resolve().then(() => {
      this.toggleTakeover();
      this.editing = this.takeover;
      this.input.focused = this.focused && this.editing;
    });
  }

  get focused(): boolean {
    return this.focusedState;
  }

  set focused(value: boolean) {
    this.focusedState = value;
    this.input.focused = value && this.editing && !this.stopConfirmation;
  }

  private async steer(value: string): Promise<void> {
    const message = dialogText(value);
    if (this.disposed || this.sending || this.pendingControl || !this.takeover || !message.trim()) return;
    this.sending = true;
    this.steerFailed = false;
    const mode = this.deliveryMode;
    const label = mode === "followUp" ? "追加消息" : "引导消息";
    this.steerStatus = `正在发送${label}…`;
    this.host.requestRender();
    try {
      // Same root-scoped service as the Actions menu: queues a running turn or resumes a settled one.
      await this.service.steer(this.path, message, undefined, mode);
      if (this.disposed) return;
      if (this.input.getValue() === message) this.input.setValue("");
      this.steerStatus = `${label}已发送`;
    } catch (error) {
      if (this.disposed) return;
      this.steerFailed = true;
      this.steerStatus = `${label}发送失败： ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      this.sending = false;
      if (!this.disposed) this.host.requestRender();
    }
  }

  private controlFailure(error: unknown): void {
    this.steerFailed = true;
    this.steerStatus = `操作失败：${error instanceof Error ? error.message : String(error)}`;
    this.host.requestRender();
  }

  private async control(
    kind: "pause" | "interrupt" | "stop",
    action: () => ThreadView | Promise<ThreadView>,
    status: string,
  ): Promise<void> {
    if (this.disposed || this.sending ||
      (this.pendingControl && !(kind === "stop" && this.pendingControl.kind === "interrupt"))) return;
    const pending = { kind };
    this.pendingControl = pending;
    this.steerFailed = false;
    this.steerStatus = kind === "interrupt" ? "正在中断…" : kind === "stop" ? "正在停止…" : "正在请求边界暂停…";
    this.host.requestRender();
    try {
      await action();
      if (!this.disposed && this.pendingControl === pending) this.steerStatus = status;
    } catch (error) {
      if (!this.disposed && this.pendingControl === pending) this.controlFailure(error);
    } finally {
      if (this.pendingControl === pending) {
        this.pendingControl = undefined;
        if (!this.disposed) this.host.requestRender();
      }
    }
  }

  private releaseTakeover(notify: boolean): void {
    if (!this.takeover) return;
    this.service.releaseTakeover(this.path, { notify });
    this.takeover = false;
  }

  private toggleTakeover(): void {
    if (this.disposed || this.sending || this.pendingControl) return;
    try {
      if (this.takeover) this.releaseTakeover(true);
      else {
        this.service.acquireTakeover(this.path);
        this.takeover = true;
      }
      if (!this.takeover) this.editing = false;
      this.input.focused = this.focused && this.editing;
      this.steerFailed = false;
      this.steerStatus = this.takeover ? "已进入接管" : "已退出接管";
      this.host.requestRender();
    } catch (error) {
      this.controlFailure(error);
    }
  }

  private leave(result: "back" | "main"): void {
    try {
      this.releaseTakeover(true);
      this.done(result);
    } catch (error) {
      this.controlFailure(error);
    }
  }

  private requestStop(): void {
    if (this.sending || (this.pendingControl && this.pendingControl.kind !== "interrupt")) return;
    try {
      const state = this.service.get(this.path).state;
      if (state !== "starting" && state !== "running") {
        this.steerStatus = "仅可停止运行中的线程";
        this.steerFailed = false;
      } else {
        const held = this.service.list().some(
          (thread) => thread.takeover && isDescendant(thread.path, this.path),
        );
        this.stopConfirmation = "停止当前线程及运行中的后代？会话会保留。" +
          (held ? "\n后代中的接管线程将无法恢复，直到恢复本线程。" : "");
        this.input.focused = false;
        this.steerFailed = false;
        this.steerStatus = "确认停止";
      }
      this.host.requestRender();
    } catch (error) {
      this.controlFailure(error);
    }
  }

  private cancelStop(): void {
    this.stopConfirmation = undefined;
    this.input.focused = this.focused && this.editing;
    this.steerFailed = false;
    this.steerStatus = "已取消停止";
    this.host.requestRender();
  }

  private confirmStop(): void {
    this.cancelStop();
    try {
      const state = this.service.get(this.path).state;
      if (state !== "starting" && state !== "running") {
        this.steerStatus = "线程已结束，已取消停止";
        this.host.requestRender();
        return;
      }
      void this.control("stop", () => this.service.stop(this.path), "线程已停止，会话保留");
    } catch (error) {
      this.controlFailure(error);
    }
  }

  private editInput(data: string): void {
    // Keep paste chunks (including embedded Esc, Tab and Enter) out of navigation shortcuts.
    const pasteData = this.pasteTail + data;
    if (pasteData.includes("\x1b[200~")) this.pasting = true;
    if (pasteData.includes("\x1b[201~")) this.pasting = false;
    this.pasteTail = this.pasting ? pasteData.slice(-5) : "";
    const before = this.input.getValue();
    this.input.handleInput(data);
    const safe = dialogText(this.input.getValue());
    if (safe !== this.input.getValue()) this.input.setValue(safe);
    if (safe !== before && !this.sending && !this.pendingControl) this.steerStatus = undefined;
    this.host.requestRender();
  }

  private async attach(): Promise<void> {
    const attachment = ++this.attachment;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.error = undefined;
    this.scheduleRender();
    try {
      if (!this.service.observeTranscript)
        throw new Error("此服务不支持实时查看。");
      let latest: TranscriptSnapshot | undefined;
      const observation = await this.service.observeTranscript(this.path, (snapshot) => {
        latest = snapshot;
        if (this.disposed || attachment !== this.attachment) return;
        this.accept(snapshot);
      });
      if (this.disposed || attachment !== this.attachment) {
        observation.unsubscribe();
        return;
      }
      this.unsubscribe = observation.unsubscribe;
      this.accept(latest ?? observation.snapshot);
    } catch (error) {
      if (this.disposed || attachment !== this.attachment) return;
      this.error = error instanceof Error ? error.message : String(error);
      this.syncProgress();
      this.scheduleRender();
    }
  }

  private accept(snapshot: TranscriptSnapshot): void {
    if (
      this.snapshot &&
      (snapshot.generation < this.snapshot.generation ||
        (snapshot.generation === this.snapshot.generation &&
          snapshot.revision < this.snapshot.revision))
    )
      return;
    this.snapshot = snapshot;
    this.error = snapshot.error;
    this.syncProgress();
    this.scheduleRender();
  }

  private syncProgress(): void {
    const state = this.snapshot?.thread?.state;
    // 字体关闭时也使用 ASCII loader，头部与工具都需要按节奏重绘。
    const header = state === "starting" || state === "running";
    const tools = this.snapshot?.tools.some((tool) => tool.state === "running") ?? false;
    const active = !this.disposed && !this.error && (header || tools);
    if (!active) {
      if (this.progressTimer !== undefined) clearInterval(this.progressTimer);
      this.progressTimer = undefined;
    } else if (this.progressTimer === undefined) {
      this.progressTimer = setInterval(
        () => this.scheduleRender(),
        loaderInterval(this.loaderStyle, this.nerdFontIcons),
      );
      this.progressTimer.unref?.();
    }
  }

  private scheduleRender(): void {
    if (this.disposed || this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      if (!this.disposed) this.host.requestRender();
    }, 16);
    this.renderTimer.unref?.();
  }

  invalidate(): void {
    this.native.invalidate();
    this.input.invalidate();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.native.dispose();
    this.scroll.setScrollbar("hidden");
    try {
      this.releaseTakeover(false);
    } catch {
      // 线程可能已被 reap，销毁不能阻断导航收尾。
    }
    ++this.attachment;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.renderTimer) clearTimeout(this.renderTimer);
    this.renderTimer = undefined;
    this.syncProgress();
  }

  handleInput(data: string): void {
    if (this.disposed) return;
    if (this.pasting || (this.editing && data.includes("\x1b[200~"))) {
      this.editInput(data);
      return;
    }
    if (this.stopConfirmation) {
      if (matchesKey(data, Key.enter) || data === "\n" || data === "y") this.confirmStop();
      else if (
        matchesKey(data, Key.escape) || data === "n" ||
        matchesKey(data, Key.ctrl("q")) || matchesKey(data, Key.ctrl("c"))
      ) this.cancelStop();
      return;
    }
    if (matchesKey(data, Key.escape)) return this.leave("back");
    if (!this.editing && matchesKey(data, Key.left)) return this.leave("back");
    if (matchesKey(data, Key.ctrl("q")) || matchesKey(data, Key.ctrl("c")))
      return this.leave("main");
    if (
      matchesKey(data, Key.alt("enter")) ||
      (this.editing && matchesKey(data, Key.ctrl("t"))) ||
      (!this.editing && data === "f")
    ) {
      this.deliveryMode = this.deliveryMode === "steer" ? "followUp" : "steer";
      this.host.requestRender();
      return;
    }
    if (matchesKey(data, Key.tab)) {
      if (!this.takeover) return;
      this.editing = !this.editing;
      this.input.focused = this.focused && this.editing;
      this.host.requestRender();
      return;
    }
    if (this.error && (matchesKey(data, Key.ctrl("r")) || (!this.editing && data === "r"))) {
      void this.attach();
      return;
    }
    if (matchesKey(data, Key.ctrl("o")) || (!this.editing && data === "t")) {
      this.viewport.detail =
        DETAIL_CYCLE[(DETAIL_CYCLE.indexOf(this.detail) + 1) % DETAIL_CYCLE.length];
      this.invalidate();
      this.saveViewport();
      this.host.requestRender();
      return;
    }
    // Transcript scrolling remains available while composing; Home/End edit the input.
    if (matchesKey(data, Key.up)) this.scroll.scrollBy(-1);
    else if (matchesKey(data, Key.down)) this.scroll.scrollBy(1);
    else if (matchesKey(data, Key.pageUp))
      this.scroll.scrollBy(-Math.max(1, this.scroll.viewportHeight));
    else if (matchesKey(data, Key.pageDown))
      this.scroll.scrollBy(Math.max(1, this.scroll.viewportHeight));
    else if (this.editing) {
      this.editInput(data);
      return;
    } else if (data === "T") {
      this.toggleTakeover();
      return;
    } else if (data === "p") {
      void this.control("pause", () => this.service.requestPause(this.path), "已请求边界暂停");
      return;
    } else if (data === "x" || matchesKey(data, Key.ctrl("x"))) {
      void this.control("interrupt", () => this.service.interrupt(this.path), "已中断并暂停");
      return;
    } else if (data === "s") {
      this.requestStop();
      return;
    } else if (data === "c") {
      this.viewport.showInherited = !this.viewport.showInherited;
      this.invalidate();
    } else if (matchesKey(data, Key.home)) this.scroll.scrollTo(0, { disableFollow: true });
    else if (matchesKey(data, Key.end) || data === "l") this.scroll.scrollToEnd();
    else return;
    this.saveViewport();
    this.host.requestRender();
  }

  private thumb(): { size: number; start: number } {
    const size = Math.max(1, Math.min(this.bodyHeight, Math.floor(this.bodyHeight ** 2 / Math.max(1, this.contentHeight))));
    const max = Math.max(0, this.contentHeight - this.bodyHeight);
    return { size, start: max ? Math.round(this.scroll.scrollTop / max * (this.bodyHeight - size)) : 0 };
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.disposed || this.stopConfirmation) return { handled: true };
    if (event.type === "release") { this.dragging = false; return { handled: true }; }
    const inBody = event.y >= 2 && event.y < this.bodyHeight + 2;
    if (event.type === "wheel") {
      const delta = Math.trunc(event.wheelDelta ?? 0);
      if (!Number.isFinite(delta) || delta === 0) return { handled: true };
      if (inBody) this.scroll.scrollBy(delta);
      this.saveViewport();
      return { handled: true, render: inBody };
    }
    if ((event.x === this.width - 1 && inBody && event.button === "left") || this.dragging) {
      const { size, start } = this.thumb();
      if (event.type === "press" || event.type === "click") {
        this.dragging = event.type === "press";
        this.dragOffset = event.y - 2 >= start && event.y - 2 < start + size ? event.y - 2 - start : Math.floor(size / 2);
      }
      const position = Math.max(0, Math.min(this.bodyHeight - size, event.y - 2 - this.dragOffset));
      this.scroll.scrollTo(position / Math.max(1, this.bodyHeight - size) * Math.max(0, this.contentHeight - this.bodyHeight));
      this.saveViewport();
      return { handled: true, capture: this.dragging, render: true };
    }
    if (inBody) {
      const result = this.native.handleMouse({ ...event, y: event.y - 2 + this.scroll.scrollTop, width: Math.max(1, this.width - 1), height: this.contentHeight });
      if (result) return { handled: true, render: true };
    }
    if (this.takeover && event.y === (this.host.terminal?.rows ?? 24) - 1 && event.type === "click") {
      this.editing = true;
      this.input.focused = this.focused;
      return { handled: true, render: true, focus: true };
    }
    return undefined;
  }

  private saveViewport(): void {
    this.viewport.scrollTop = this.scroll.scrollTop;
    this.viewport.follow = this.scroll.isFollowingEnd;
  }

  private get detail(): TranscriptDetail {
    return this.viewport.detail ?? "compact";
  }


  private transcriptLines(width: number): string[] {
    if (this.stopConfirmation) return wrapTextWithAnsi(text(this.stopConfirmation), Math.max(1, width))
      .map((line) => this.theme.fg("warning", line));
    if (this.error) return [this.theme.fg("error", dialogText(`连接失败： ${this.error}`)), "Ctrl+R 重试"];
    if (!this.snapshot) return ["正在连接保留的实时会话…"];
    this.native.update(this.snapshot, this.viewport.showInherited ?? false, this.detail === "full");
    const lines = this.native.render(width);
    return lines.length ? lines : ["暂无保留消息。"];
  }

  private chrome(width: number): string[] {
    const thread = this.snapshot?.thread;
    const label = agentTypeLabel(thread?.type ?? "子代理", thread?.icon, this.nerdFontIcons,
      thread ? agentProgressIcon(thread, this.nerdFontIcons, Date.now(), true, this.loaderStyle) : undefined);
    const header = `${this.path} · ${label} · ${thread ? threadState(thread).text : "正在连接"} · ${this.takeover ? "接管中" : "观察中"}`;
    const inherited = this.snapshot?.inheritedCount ? `${this.snapshot.inheritedCount} 条继承消息${this.viewport.showInherited ? "已显示" : "已折叠"} · ` : "";
    const status = this.steerStatus ?? `${inherited}${thread ? `${thread.task} · ${thread.status}` : "实时记录"}${this.snapshot?.assistant ? " · 助手正在输出…" : ""}`;
    const footer = this.stopConfirmation ? "Enter/y 确认 · Esc/n 取消 · Ctrl+C/Ctrl+Q 先取消"
      : `${this.editing ? `Enter ${this.deliveryMode === "followUp" ? "追加" : "引导"} · Alt+Enter/Ctrl+T 切换 · Tab 浏览`
    : `T ${this.takeover ? "退出接管" : "接管"} · p 暂停 · x/Ctrl+X 中断 · s 停止 · f ${this.deliveryMode === "followUp" ? "追加" : "引导"} · t/Ctrl+O 视图:${this.detail === "full" ? "完整" : "紧凑"} · c 上下文 · l 跟随${this.takeover ? " · Tab 输入" : ""}`}
        · ←/Esc 任务列表 · Ctrl+Q 主对话 · PgUp/PgDn 滚动 · ${this.scroll.isFollowingEnd ? "跟随中" : "已滚动"}`;
    return [this.theme.fg("accent", dialogText(header)), this.theme.fg(this.steerFailed ? "error" : "muted", dialogText(status)),
      this.theme.fg("dim", dialogText(footer))].map((line) => truncateToWidth(line.replace(/\n/g, " "), Math.max(0, width), "", true));
  }

  private prompt(width: number): string {
    if (this.stopConfirmation) return "停止确认中，输入草稿已保留";
    const prompt = this.deliveryMode === "followUp" ? " 追加 > " : " 引导 > ";
    return prompt + this.input.render(Math.max(0, width - visibleWidth(prompt)))[0];
  }

  render(width: number): string[] {
    const height = Math.max(1, this.host.terminal?.rows ?? 24);
    const chrome = this.chrome(width);
    const bodyHeight = Math.max(0, height - (this.takeover ? 4 : 3));
    // 正文每帧只算一次；ScrollView 只维护滚动位置，不再让它把整段正文重新渲染一遍。
    const body = this.transcriptLines(this.scroll.getContentWidth(width));
    this.width = width;
    this.bodyHeight = bodyHeight;
    this.contentHeight = body.length;
    this.scroll.updateLayout(body.length, bodyHeight, () => this.scheduleRender());
    const visible = body.slice(this.scroll.scrollTop, this.scroll.scrollTop + bodyHeight);
    while (visible.length < bodyHeight) visible.push("");
    const thumb = this.thumb();
    if (width > 1) for (let i = 0; i < visible.length; i++) {
      const line = truncateToWidth(visible[i]!, width - 1, "", true);
      visible[i] = line + " ".repeat(Math.max(0, width - 1 - visibleWidth(line)))
        + this.theme.fg(i >= thumb.start && i < thumb.start + thumb.size ? "accent" : "dim", i >= thumb.start && i < thumb.start + thumb.size ? "┃" : "│");
    }
    this.saveViewport();
    return fillViewport([chrome[0]!, chrome[1]!, ...visible, chrome[2]!, ...(this.takeover ? [this.prompt(width)] : [])], width, height);
  }

}

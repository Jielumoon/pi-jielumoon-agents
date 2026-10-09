import assert from "node:assert/strict";
import test from "node:test";
import type { ThreadView } from "../src/types.ts";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { THREAD_STATUS_KEY, updateWidget } from "../src/ui/ui.ts";
import { createPagedSelect, pagedSelect } from "../src/ui/jl/paged-select.ts";
import {
  FlexibleTaskLine,
  formatThreadStatus,
  renderThreadWidget,
  threadMark,
  threadState,
} from "../src/ui/jl/renderers.ts";

function thread(index: number, overrides: Partial<ThreadView> = {}): ThreadView {
  return {
    path: `/root/任务-${index}`,
    parent: "/root",
    owner: "/root",
    type: "worker",
    state: "running",
    task: "检查代码",
    status: "正在读取源码",
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

test("jielumoon 状态覆盖六种线程状态", () => {
  const expected = {
    starting: "待启动", running: "运行中", paused: "已暂停",
    completed: "已完成", failed: "失败", stopped: "已停止",
  };
  for (const [state, label] of Object.entries(expected)) {
    const view = thread(1, { state: state as ThreadView["state"] });
    assert.equal(threadState(view).text, label);
    assert.ok(threadMark(view).symbol);
  }
});

test("窄屏优先保留状态尾巴，丢弃详情并截断标签", () => {
  const line = new FlexibleTaskLine("├─ ●", "很长的线程任务名称", (label) => label,
    "运行中", "正在读取非常长的文件", 24, 0);
  const rendered = line.render(18)[0]!;
  assert.ok(rendered.endsWith("运行中"));
  assert.ok(!rendered.includes("文件"));
  assert.ok(visibleWidth(rendered) <= 18);
  const takeover = renderThreadWidget([thread(1, { takeover: true })], 24).join("\n");
  assert.match(takeover, /接管.*运行中/);
});

test("单组宽屏列优先排列，窄屏限八项并提示隐藏线程", () => {
  const threads = Array.from({ length: 18 }, (_, index) => thread(index));
  const narrow = renderThreadWidget(threads, 70);
  const wide = renderThreadWidget(threads, 120);
  assert.match(narrow.join("\n"), /10 个线程未显示/);
  assert.match(wide.join("\n"), /2 个线程未显示/);
  assert.ok(wide[1]!.includes("任务-0") && wide[1]!.includes("任务-8"));
  assert.ok(narrow.every((line) => visibleWidth(line) <= 70));
  assert.ok(wide.every((line) => visibleWidth(line) <= 120));
});

test("多个父线程分组自适应两列，隐藏根线程并清理终端控制符", () => {
  const threads = [thread(0, { path: "/root", parent: null }),
    thread(1, { parent: "/root/a" }),
    thread(2, { parent: "/root/b", status: "恶意\x1b[2J详情\n换行" })];
  const narrow = renderThreadWidget(threads, 70);
  const wide = renderThreadWidget(threads, 120);
  assert.ok(wide.length < narrow.length);
  assert.match(wide[0]!, /\/root\/a.*\/root\/b/);
  assert.ok(!wide.join("\n").includes("\x1b[2J"));
  assert.equal(renderThreadWidget([threads[0]!], 70).length, 0);
  assert.equal(formatThreadStatus([threads[0]!]), undefined);
  assert.match(formatThreadStatus(threads)!, /2.*运行/);
});

test("默认使用 jielumoon，切换风格和清空线程清理独立状态，RPC 使用字符串组件", () => {
  const statuses = new Map<string, string | undefined>();
  let widget: unknown;
  const ctx = { hasUI: true, mode: "rpc", ui: {
    theme: { fg: (_color: string, text: string) => text },
    setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
    setWidget: (_key: string, content: unknown) => { widget = content; },
  } } as unknown as ExtensionContext;
  statuses.set("pi-cost", "保留费用状态");
  updateWidget(ctx, [thread(1)]);
  assert.match(statuses.get(THREAD_STATUS_KEY)!, /运行中/);
  assert.ok(Array.isArray(widget));
  assert.match(widget.join("\n"), /运行中/);
  assert.doesNotMatch(widget.join("\n"), /ctrl\+alt\+a/);
  updateWidget(ctx, [thread(1)], "minimal", false, false, "circle", { widgetStyle: "default" });
  assert.equal(statuses.get(THREAD_STATUS_KEY), undefined);
  assert.match((widget as string[]).join("\n"), /1 running/);
  updateWidget(ctx, [thread(1)], "minimal");
  assert.equal((widget as string[]).length, 1);
  updateWidget(ctx, []);
  assert.equal(widget, undefined);
  assert.equal(statuses.get(THREAD_STATUS_KEY), undefined);
  assert.equal(statuses.get("pi-cost"), "保留费用状态");
});

test("分页选择按十项翻页并夹紧到末项，RPC 使用内置选择协议", async () => {
  const options = Array.from({ length: 25 }, (_, index) => `线程 ${index}`);
  let selected: string | undefined;
  const component = createPagedSelect("选择线程", options,
    { fg: (_color, text) => text, bold: (text) => text },
    new KeybindingsManager(TUI_KEYBINDINGS), (value) => { selected = value; });
  component.handleInput!("\x1b[6~");
  component.handleInput!("\x1b[6~");
  component.handleInput!("\x1b[6~");
  component.handleInput!("\r");
  assert.equal(selected, "线程 24");
  component.handleInput!("\x1b[5~");
  component.handleInput!("\r");
  assert.equal(selected, "线程 14");
  component.handleInput!("\x1b");
  assert.equal(selected, undefined);
  const ui = { select: async (title: string, values: string[]) => {
    assert.equal(title, "选择线程");
    assert.equal(values, options);
    return values[3];
  }, custom: () => { throw new Error("RPC 不应打开自定义面板"); } } as unknown as ExtensionContext["ui"];
  assert.equal(await pagedSelect(ui, "rpc", "选择线程", options), "线程 3");
});

test("default 风格从不调用 setStatus；主题未初始化时状态行退回纯文本而不抛错", () => {
  const plainCtx = { hasUI: true, mode: "tui", ui: {
    theme: { fg: (_color: string, text: string) => text },
    setWidget() {},
  } } as unknown as ExtensionContext;
  // 没有 setStatus 的宿主也能跑 default 风格：与上游一致，不发布任何独立状态。
  updateWidget(plainCtx, [thread(1)], "full", false, false, "circle", { widgetStyle: "default" });
  updateWidget(plainCtx, [], "full", false, false, "circle", { widgetStyle: "default" });

  const statuses = new Map<string, string | undefined>();
  const uninitialized = new Proxy({}, { get() { throw new Error("Theme not initialized"); } });
  const ctx = { hasUI: true, mode: "tui", ui: {
    get theme() { return uninitialized; },
    setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
    setWidget() {},
  } } as unknown as ExtensionContext;
  assert.doesNotThrow(() => updateWidget(ctx, [thread(1), thread(2, { state: "completed" })]));
  assert.equal(statuses.get(THREAD_STATUS_KEY), "子代理 1 运行中 · 1 已完成");

  // RPC 即使有彩色主题，状态行也只发纯文本。
  const rpc = { hasUI: true, mode: "rpc", ui: {
    theme: { fg: (_color: string, text: string) => `\x1b[31m${text}\x1b[39m` },
    setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
    setWidget() {},
  } } as unknown as ExtensionContext;
  updateWidget(rpc, [thread(1)]);
  assert.equal(statuses.get(THREAD_STATUS_KEY), "子代理 1 运行中");
});

test("Nerd Font 角色图标追加在进度标记之后，不替换状态标记", () => {
  const icon = "\uf121";
  const done = thread(1, { state: "completed", icon });
  const withIcons = renderThreadWidget([done], 80, undefined, { nerdFontIcons: true, loaderStyle: "braille" }).join("\n");
  assert.ok(withIcons.includes(`✓ ${icon} 1.`), withIcons);
  const without = renderThreadWidget([done], 80, undefined, { nerdFontIcons: false }).join("\n");
  assert.ok(!without.includes(icon));
  assert.ok(without.includes("✓ 1."));
});

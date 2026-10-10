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
  isActiveThread,
  labelColor,
  liveThreadState,
  renderThreadWidget,
  thinkingColor,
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
  // widget 符号与尾部对齐原 pi-jielumoon-subagents：静态 ●，排队 ○，完成显示耗时。
  assert.deepEqual(threadMark(thread(1)), { symbol: "●", color: "accent" });
  assert.deepEqual(threadMark(thread(1, { state: "starting" })), { symbol: "○", color: "dim" });
  assert.deepEqual(liveThreadState(thread(1, { state: "starting" })), { text: "排队", color: "dim" });
  assert.deepEqual(liveThreadState(thread(1)), { text: "运行中", color: "accent", detail: "正在读取源码" });
  assert.deepEqual(liveThreadState(thread(1, { state: "completed", elapsedMs: 12_345 })),
    { text: "12.3s", color: "success" });
  assert.deepEqual(liveThreadState(thread(1, { state: "completed" })), { text: "已完成", color: "success" });
  assert.deepEqual(liveThreadState(thread(1, { state: "failed", error: "模型超时" })),
    { text: "失败", color: "error", detail: "模型超时" });
  assert.deepEqual(liveThreadState(thread(1, { state: "paused" })), { text: "已暂停", color: "warning" });
  assert.deepEqual(liveThreadState(thread(1, { state: "stopped" })), { text: "已停止", color: "muted" });
  assert.equal(thinkingColor("high"), "thinkingHigh");
  assert.equal(thinkingColor("off"), "thinkingOff");
  assert.equal(labelColor("任务-1"), labelColor("任务-1"), "同名同色");
  assert.equal(isActiveThread(thread(1, { state: "completed" })), false);
  assert.equal(isActiveThread(thread(1, { state: "completed", takeover: true })), true);
  assert.equal(isActiveThread(thread(1, { state: "paused" })), true);
  assert.equal(isActiveThread(thread(1, { path: "/root", parent: null })), false);
});

test("渲染对齐原仓库：标题、末段标签配色、模型→档位→状态、详情只给运行中和失败", () => {
  const tagged = { fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    bold: (text: string) => `<b>${text}</b>` };
  const threads = [
    thread(1, { path: "/root/team/扫描", model: "gpt-x", thinkingLevel: "high" }),
    thread(2, { path: "/root/team/汇总", model: "gpt-x", thinkingLevel: "high", state: "completed", elapsedMs: 4_200 }),
    thread(3, { path: "/root/team/翻车", model: "gpt-x", state: "failed", error: "上游 500" }),
  ];
  // 标签主题的标记会被算作可见宽度，给足宽度避免截断。
  const lines = renderThreadWidget(threads, 400, tagged);
  assert.equal(lines[0]!.trimEnd(), "<b><toolTitle>子代理</toolTitle></b> <dim>主线程 · gpt-x</dim>");
  const running = lines.find((line) => line.includes("扫描"))!;
  assert.ok(running.includes(`<${labelColor("扫描")}>扫描`), "标签取路径最后一段并按名字配色");
  assert.ok(!running.includes("/root/team"));
  assert.match(running, /<accent>●<\/accent>.*<muted>gpt-x<\/muted> <thinkingHigh>high<\/thinkingHigh> <accent>运行中<\/accent> <accent>正在读取源码<\/accent>/);
  const done = lines.find((line) => line.includes("汇总"))!;
  assert.match(done, /<success>✓<\/success>.*<success>4\.2s<\/success>\s*$/);
  assert.ok(!done.includes("正在读取源码"), "已完成不显示详情");
  const failed = lines.find((line) => line.includes("翻车"))!;
  assert.match(failed, /<error>失败<\/error> <error>上游 500<\/error>/);
  assert.doesNotMatch(lines.join("\n"), /ctrl\+alt\+a/);
  // 标签列上限 24，超长名字截断。
  const long = "非常长的任务名称用来验证标签列上限是二十四列";
  const wide = renderThreadWidget([thread(1, { path: `/root/${long}` })], 200).join("\n");
  assert.ok(!wide.includes(long) && wide.includes("…"), wide);
  // 组内模型不一致时标题不带模型。
  const mixed = renderThreadWidget([thread(1, { model: "a" }), thread(2, { model: "b" })], 120);
  assert.equal(mixed[0]!.trimEnd(), "子代理 主线程");
});

test("独立根兄弟按派出线程分组，主线程标题和树前缀不拆散", () => {
  const lines = renderThreadWidget([
    thread(1, { path: "/long-a", parent: null, owner: "/root" }),
    thread(2, { path: "/long-b", parent: null, owner: "/root" }),
  ], 80);
  assert.deepEqual(lines.filter((line) => line.startsWith("子代理")).map((line) => line.trimEnd()),
    ["子代理 主线程"]);
  assert.match(lines[1]!, /├─.*long-a/);
  assert.match(lines[2]!, /└─.*long-b/);
});

test("嵌套子线程优先 parent，独立子根按 owner 归到实际派出线程", () => {
  const lines = renderThreadWidget([
    thread(1, { path: "/long-a/leaf", parent: "/long-a", owner: "/root" }),
    thread(2, { path: "/independent-leaf", parent: null, owner: "/long-a" }),
  ], 80);
  assert.deepEqual(lines.filter((line) => line.startsWith("子代理")).map((line) => line.trimEnd()),
    ["子代理 long-a"]);
  assert.match(lines[1]!, /├─.*leaf/);
  assert.match(lines[2]!, /└─.*independent-leaf/);
});

test("只显示含活跃线程的分组；接管和暂停算活跃，同组已结束兄弟照常显示", () => {
  const threads = [
    thread(1, { path: "/root/a/跑", parent: "/root/a" }),
    thread(2, { path: "/root/a/完", parent: "/root/a", state: "completed", elapsedMs: 1_000 }),
    thread(3, { path: "/root/b/旧", parent: "/root/b", state: "completed" }),
    thread(4, { path: "/root/c/停", parent: "/root/c", state: "paused" }),
    thread(5, { path: "/root/d/管", parent: "/root/d", state: "completed", takeover: true }),
  ];
  const text = renderThreadWidget(threads, 70).join("\n");
  for (const shown of ["子代理 a", "跑", "完", "1.0s", "子代理 c", "停", "子代理 d", "管"])
    assert.ok(text.includes(shown), `${shown}
${text}`);
  assert.ok(!text.includes("子代理 b") && !text.includes("旧"), "全部结束的分组不显示");
  assert.deepEqual(renderThreadWidget([threads[2]!], 70), []);
  assert.equal(formatThreadStatus([threads[1]!, threads[2]!]), "← agents", "只剩已结束线程时状态行只留入口");
  assert.equal(
    formatThreadStatus([
      thread(1, { model: "gpt-x" }), thread(2, { state: "starting", model: "gpt-x" }),
      thread(3, { state: "paused", model: "gpt-x", takeover: true }), thread(4, { state: "completed", model: "other" }),
    ]),
    "子代理 1 运行中 · 1 排队 · 1 暂停 · 1 接管 · gpt-x · ← agents",
  );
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

test("长模型标识在窄屏及双列中让出空间，完整状态与接管徽标始终保留", () => {
  const model = "anthropic/claude-sonnet-4-20250514-with-long-provider-suffix";
  const tasks = [thread(1, { path: "/root/worker", model, thinkingLevel: "high", takeover: true })];
  for (const width of [18, 24, 40]) {
    const lines = renderThreadWidget(tasks, width);
    assert.match(lines.slice(1).join("\n"), /接管.*运行中/);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
  }
  const grouped = [tasks[0]!, thread(2, { path: "/root/other/worker", parent: "/root/other", model, thinkingLevel: "xhigh", takeover: true })];
  const lines = renderThreadWidget(grouped, 98);
  assert.equal(lines.join("\n").match(/运行中/g)?.length, 2);
  assert.equal(lines.join("\n").match(/接管/g)?.length, 2);
  assert.ok(lines.every((line) => visibleWidth(line) <= 98));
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
  assert.match(wide[0]!, /子代理 a.*子代理 b/);
  assert.ok(!wide.join("\n").includes("\x1b[2J"));
  assert.equal(renderThreadWidget([threads[0]!], 70).length, 0);
  assert.equal(formatThreadStatus([threads[0]!]), "← agents");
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
  // jielumoon 收起（minimal）：不显示 widget，只保留状态行。
  updateWidget(ctx, [thread(1)], "minimal");
  assert.equal(widget, undefined);
  assert.equal(statuses.get(THREAD_STATUS_KEY), "子代理 1 运行中 · ← agents");
  // 只剩已结束线程：widget 清空，状态行只留入口。
  updateWidget(ctx, [thread(1, { state: "completed" })]);
  assert.equal(widget, undefined);
  assert.equal(statuses.get(THREAD_STATUS_KEY), "← agents");
  updateWidget(ctx, [thread(1)]);
  assert.ok(Array.isArray(widget));
  updateWidget(ctx, []);
  assert.equal(widget, undefined);
  assert.equal(statuses.get(THREAD_STATUS_KEY), "← agents");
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
  // 状态行只统计活跃线程，已完成不计入。
  assert.equal(statuses.get(THREAD_STATUS_KEY), "子代理 1 运行中 · ← agents");

  // RPC 即使有彩色主题，状态行也只发纯文本。
  const rpc = { hasUI: true, mode: "rpc", ui: {
    theme: { fg: (_color: string, text: string) => `\x1b[31m${text}\x1b[39m` },
    setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
    setWidget() {},
  } } as unknown as ExtensionContext;
  updateWidget(rpc, [thread(1)]);
  assert.equal(statuses.get(THREAD_STATUS_KEY), "子代理 1 运行中 · ← agents");
});

test("Nerd Font 角色图标追加在进度标记之后，不替换状态标记", () => {
  const icon = "\uf121";
  const running = thread(1, { icon });
  const done = thread(2, { state: "completed", icon });
  const withIcons = renderThreadWidget([running, done], 80, undefined, { nerdFontIcons: true }).join("\n");
  assert.ok(withIcons.includes(`● ${icon} 1.`), withIcons);
  assert.ok(withIcons.includes(`✓ ${icon} 2.`), withIcons);
  const without = renderThreadWidget([running, done], 80, undefined, { nerdFontIcons: false }).join("\n");
  assert.ok(!without.includes(icon));
  assert.ok(without.includes("● 1.") && without.includes("✓ 2."));
});

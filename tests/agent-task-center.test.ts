import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { AgentTaskCenter, type TaskCenterState } from "../src/ui/agent-task-center.ts";
import { labelColor, renderThreadWidget } from "../src/ui/jl/renderers.ts";
import type { ThreadService, ThreadView } from "../src/types.ts";

const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
function thread(path: string, patch: Partial<ThreadView> = {}): ThreadView {
  return { path, parent: null, owner: "/root", type: "worker", state: "running", task: `提示 ${path}`,
    status: "最近状态", model: "demo/model", thinkingLevel: "high", createdAt: 0, updatedAt: Date.now(), ...patch };
}
function launch(threads: ThreadView[], width = 120, state: TaskCenterState = { selectedPath: threads[0]?.path ?? "/root" }, viewTheme = theme) {
  const entered: (string | undefined)[] = [];
  const view = new AgentTaskCenter({ requestRender() {}, terminal: { rows: 24 } }, viewTheme,
    { list: () => threads } as ThreadService, state, (path) => entered.push(path), () => {}, () => {}, true);
  const renderRaw = () => view.render(width);
  const render = () => renderRaw().map(stripTerminalSequences);
  return { view, state, entered, render, renderRaw };
}

const colors = ["accent", "text", "dim", "muted", "border", "borderMuted", "warning", "success", "error",
  "syntaxFunction", "syntaxType", "syntaxString", "syntaxKeyword", "syntaxVariable", "syntaxNumber"];
const coloredTheme = { fg: (color: string, text: string) =>
  `\x1b[38;5;${16 + colors.indexOf(color)}m${text}\x1b[39m` } as unknown as Theme;

test("任务中心与 widget 同名同色，六种状态保留相同图标及语义色，选中不覆盖线程色", () => {
  const cases = [
    { name: "wait", state: "starting", symbol: "○", text: "待启动", color: "dim" },
    { name: "run", state: "running", symbol: "●", text: "运行中", color: "accent" },
    { name: "pause", state: "paused", symbol: "Ⅱ", text: "已暂停", color: "warning" },
    { name: "done", state: "completed", symbol: "✓", text: "已完成", color: "success" },
    { name: "error", state: "failed", symbol: "✗", text: "失败", color: "error" },
    { name: "stop", state: "stopped", symbol: "⊘", text: "已停止", color: "muted" },
  ] as const;
  const tasks = cases.map(({ name, state }) => thread(`/root/${name}`, { parent: "/root", state }));
  const widget = renderThreadWidget(tasks, 240, coloredTheme).join("\n");
  for (const width of [48, 120]) {
    const live = launch(tasks, width, { selectedPath: tasks[0]!.path }, coloredTheme);
    for (let selection = 0; selection < 2; selection++) {
      const lines = live.renderRaw();
      for (const { name, symbol, text, color } of cases) {
        const row = lines.find((line) => stripTerminalSequences(line).includes(`─ ${name}`))!;
        const paintedName = coloredTheme.fg(labelColor(name), name);
        assert.ok(row.includes(paintedName), `${width} 列 ${name} 保留名字色`);
        // widget 会在名字色块内补齐标签列，比较前景色及文字即可。
        assert.ok(widget.includes(paintedName.replace(/\x1b\[39m$/, "")), `${name} 与 widget 同色`);
        assert.ok(row.includes(coloredTheme.fg(color, symbol)), `${name} 状态图标着色`);
        assert.ok(row.includes(coloredTheme.fg(color, text)), `${name} 状态文字着色`);
        assert.ok(widget.includes(coloredTheme.fg(color, symbol)));
      }
      assert.ok(lines.every((line) => visibleWidth(line) === width), "ANSI 配色不改变列宽");
      assert.ok(lines.some((line) => line.includes(coloredTheme.fg("accent", "›"))), "选中由独立光标标记");
      live.view.handleInput("\x1b[B");
    }
  }
});

test("生成的工作摘要同时显示在 jielumoon widget 和任务中心，暂停后不残留", () => {
  const active = thread("/root/work", { status: "read 原始参数", summary: "正在核对扩展配置" });
  assert.match(renderThreadWidget([active], 160).join("\n"), /正在核对扩展配置/);
  assert.match(launch([active]).render().join("\n"), /正在核对扩展配置/);

  const paused = { ...active, state: "paused" as const };
  assert.doesNotMatch(renderThreadWidget([paused], 160).join("\n"), /正在核对扩展配置/);
  assert.doesNotMatch(launch([paused]).render().join("\n"), /正在核对扩展配置/);
});

test("接管徽标使用 warning 色并保留实际运行或完成状态", () => {
  const tasks = [thread("/run", { takeover: true }), thread("/done", { state: "completed", takeover: true })];
  for (const width of [40, 48, 120]) {
    const live = launch(tasks, width, { selectedPath: "/run" }, coloredTheme);
    const lines = live.renderRaw();
    const running = lines.find((line) => stripTerminalSequences(line).includes("─ run"))!;
    const done = lines.find((line) => stripTerminalSequences(line).includes("─ done"))!;
    assert.ok(running.includes(coloredTheme.fg("warning", "接管")));
    assert.ok(done.includes(coloredTheme.fg("warning", "接管")));
    assert.ok(running.includes(coloredTheme.fg("accent", "●")));
    assert.ok(running.includes(coloredTheme.fg("accent", "运行中")));
    assert.ok(done.includes(coloredTheme.fg("success", "✓")));
    assert.ok(done.includes(coloredTheme.fg("success", "已完成")));
    assert.ok(lines.every((line) => visibleWidth(line) === width));
  }
});

test("任务中心按真实父线程分组，三列及详情不跨会话列表", () => {
  const live = launch([thread("/long-a"), thread("/long-a/inner", { parent: "/long-a", owner: "/long-a" }), thread("/long-b")]);
  const lines = live.render();
  const text = lines.join("\n");
  assert.match(text, /任务\s+状态\s+更新时间/);
  assert.equal(lines.filter((line) => /^│\s*主线程/.test(line)).length, 1);
  assert.match(text, /├─ long-a/);
  assert.match(text, /└─ long-b/);
  assert.match(text, /└─ inner/);
  assert.match(text, /路径 \/long-a/);
  assert.match(text, /模型 demo\/model high/);
  assert.match(text, /任务提示/);
  assert.match(text, /最近状态/);
  live.view.handleInput("\x1b[B");
  live.view.handleInput("\x1b[C");
  assert.deepEqual(live.entered, ["/long-b"]); // 选择顺序与分组后的显示顺序一致。
});

test("筛选计数互斥，Tab/Shift+Tab 往返保留选择并处理空态", () => {
  const tasks = [thread("/run"), thread("/pause", { state: "paused" }), thread("/done", { state: "completed" }),
    thread("/take", { takeover: true }), thread("/failed", { state: "failed" })];
  const live = launch(tasks);
  assert.match(live.render().join("\n"), /全部 5.*工作中 1.*等你处理 3.*已完成 1/);
  live.view.handleInput("\t");
  assert.equal(live.state.filter, 1);
  live.view.handleInput("\t");
  live.view.handleInput("\x1b[B");
  assert.equal(live.state.selectedPath, "/take");
  assert.match(live.render().join("\n"), /等你处理 3/);
  live.view.handleInput("\x1b[Z");
  assert.equal(live.state.filter, 1);
  live.view.handleInput("\x1b[C");
  assert.deepEqual(live.entered, ["/run"]);
  tasks.length = 0;
  assert.match(live.render().join("\n"), /没有匹配的任务/);
});

test("窄屏详情默认折叠且可展开，中英文每行不溢出", () => {
  const live = launch([thread("/中英任务-long-name")], 48);
  assert.doesNotMatch(live.render().join("\n"), /任务详情/);
  live.view.handleInput("d");
  assert.match(live.render().join("\n"), /任务详情/);
  for (const line of live.render()) assert.equal(visibleWidth(line), 48);
  live.view.handleInput("d");
  assert.doesNotMatch(live.render().join("\n"), /任务详情/);
  live.view.handleInput("\x1b[D");
  assert.deepEqual(live.entered, [undefined]);
});

test("详情栏按列宽换行，长任务提示与最近状态完整显示不省略", () => {
  const status = `状态${"细节".repeat(12)}状态结尾`;
  const task = `第一步：检查配置\n\n${"提示".repeat(14)}提示结尾`;
  const wide = launch([thread("/w", { status, task })], 120);
  let text = wide.render().join("\n");
  assert.match(text, /第一步：检查配置/);
  assert.match(text, /状态结尾/);
  assert.match(text, /提示结尾/);
  assert.doesNotMatch(text, /…/);
  for (const line of wide.render()) assert.equal(visibleWidth(line), 120);
  const narrow = launch([thread("/n", { status, task })], 48);
  narrow.render(); // 先渲染一次，让 d 按 48 列判断详情默认折叠。
  narrow.view.handleInput("d");
  text = narrow.render().join("\n");
  assert.match(text, /状态结尾/);
  assert.match(text, /提示结尾/);
  assert.doesNotMatch(text, /…/);
  for (const line of narrow.render()) assert.equal(visibleWidth(line), 48);
});

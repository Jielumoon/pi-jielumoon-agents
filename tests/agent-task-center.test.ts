import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { AgentTaskCenter, type TaskCenterState } from "../src/ui/agent-task-center.ts";
import type { ThreadService, ThreadView } from "../src/types.ts";

const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
function thread(path: string, patch: Partial<ThreadView> = {}): ThreadView {
  return { path, parent: null, owner: "/root", type: "worker", state: "running", task: `提示 ${path}`,
    status: "最近状态", model: "demo/model", thinkingLevel: "high", createdAt: 0, updatedAt: Date.now(), ...patch };
}
function launch(threads: ThreadView[], width = 120, state: TaskCenterState = { selectedPath: threads[0]?.path ?? "/root" }) {
  const entered: (string | undefined)[] = [];
  const view = new AgentTaskCenter({ requestRender() {}, terminal: { rows: 24 } }, theme,
    { list: () => threads } as ThreadService, state, (path) => entered.push(path), () => {}, () => {}, true);
  const render = () => view.render(width).map(stripTerminalSequences);
  return { view, state, entered, render };
}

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

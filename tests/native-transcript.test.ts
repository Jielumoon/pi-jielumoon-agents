import assert from "node:assert/strict";
import test from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { initTheme, UserMessageComponent, AssistantMessageComponent, ToolExecutionComponent,
  CompactionSummaryMessageComponent, BranchSummaryMessageComponent, BashExecutionComponent, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { NativeTranscript } from "../src/ui/native-transcript.ts";
import { AGENT_LOADERS, AGENT_PROGRESS_INTERVAL } from "../src/ui/agent-loader.ts";
import type { TranscriptSnapshot, TranscriptToolState } from "../src/types.ts";

initTheme("dark");
/** 视图主题只需 fg；返回原文本，颜色断言用记录 token 的版本。 */
const plainTheme = { fg: (_token: ThemeColor, text: string) => text };
const snapshot = (patch: Partial<TranscriptSnapshot> = {}): TranscriptSnapshot => ({
  generation: 1, revision: 1, inheritedCount: 0, messages: [], assistant: null, tools: [], ...patch,
});
const assistant = (text: string): Extract<AgentMessage, { role: "assistant" }> => ({
  role: "assistant", api: "openai-completions", provider: "test", model: "test", stopReason: "toolUse", timestamp: 0,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  content: [
  { type: "text", text }, { type: "toolCall", id: "call-1", name: "read", arguments: { path: "docs/demo.ts", offset: 2, limit: 3 } },
] });

test("原生用户/助手/工具组件按 callId 合并，历史参数与结果保留", () => {
  const view = new NativeTranscript({ requestRender() {} } as TUI, process.cwd(), plainTheme);
  view.update(snapshot({ messages: [
    { role: "user", content: "用户提示", timestamp: 0 }, assistant("助手回答"),
    { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "const demo = 1;" }],
      isError: false, timestamp: 0 },
  ] }), false, true);
  assert.ok(view.children.some((child) => child instanceof UserMessageComponent));
  assert.ok(view.children.some((child) => child instanceof AssistantMessageComponent));
  assert.equal(view.children.filter((child) => child instanceof ToolExecutionComponent).length, 1);
  const text = stripTerminalSequences(view.render(100).join("\n"));
  assert.match(text, /用户提示/);
  assert.match(text, /助手回答/);
  assert.match(text, /docs\/demo.ts:2-4/);
  assert.match(text, /const demo = 1/);
  view.dispose();
});

test("不同轮次重复 callId 的工具分别保留参数、结果和顺序，继承显示切换不串用", () => {
  const view = new NativeTranscript({ requestRender() {} } as TUI, process.cwd(), plainTheme);
  const first = assistant("第一轮");
  const second = { role: "assistant", content: [{ type: "text", text: "第二轮" },
    { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo SECOND_RESULT" } }],
  } as AgentMessage;
  const data = snapshot({ inheritedCount: 2, messages: [first,
    { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "FIRST_RESULT" }], isError: false, timestamp: 1 },
    second,
    { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "SECOND_RESULT" }], isError: false, timestamp: 2 },
  ] });
  try {
    for (const inherited of [true, false, true]) {
      view.update(data, inherited, true);
      const rendered = stripTerminalSequences(view.render(100).join("\n"));
      assert.equal(view.children.filter((child) => child instanceof ToolExecutionComponent).length, inherited ? 2 : 1);
      assert.match(rendered, /SECOND_RESULT/);
      if (inherited) {
        assert.match(rendered, /docs\/demo.ts:2-4[\s\S]*FIRST_RESULT[\s\S]*第二轮[\s\S]*SECOND_RESULT/);
      } else assert.doesNotMatch(rendered, /FIRST_RESULT/);
    }
  } finally { view.dispose(); }
});

test("流式工具与历史工具同 ID 时互不覆盖，定稿仍复用本轮组件", () => {
  const view = new NativeTranscript({ requestRender() {} } as TUI, process.cwd(), plainTheme);
  const messages: AgentMessage[] = [assistant("历史回答"),
    { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "HISTORY_RESULT" }], isError: false, timestamp: 1 }];
  const current: AgentMessage = { ...assistant(""), content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "current.ts" } }] };
  try {
    view.update(snapshot({ messages, assistant: current, tools: [{ toolCallId: "call-1", toolName: "read", args: { path: "current.ts" },
      state: "running", result: { content: [{ type: "text", text: "CURRENT_PARTIAL" }] } }] }), false, true);
    const tools = view.children.filter((child) => child instanceof ToolExecutionComponent);
    assert.equal(tools.length, 2);
    assert.notEqual(tools[0], tools[1]);
    assert.match(stripTerminalSequences(view.render(100).join("\n")), /HISTORY_RESULT[\s\S]*CURRENT_PARTIAL/);
    view.update(snapshot({ revision: 2, messages: [...messages, current,
      { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "CURRENT_FINAL" }], isError: false, timestamp: 2 }],
    }), false, true);
    assert.deepEqual(view.children.filter((child) => child instanceof ToolExecutionComponent), tools);
    assert.match(stripTerminalSequences(view.render(100).join("\n")), /HISTORY_RESULT[\s\S]*CURRENT_FINAL/);
  } finally { view.dispose(); }
});

test("真实压缩、分支摘要和 shell 历史使用原生组件，完整模式保留正文并清理控制符", () => {
  const view = new NativeTranscript({ requestRender() {} } as TUI, process.cwd(), plainTheme);
  const data = snapshot({ messages: [
    { role: "compactionSummary", summary: "压缩摘要\n\nCOMPACTION_END\x1b[2J", tokensBefore: 1234, timestamp: 0 },
    { role: "branchSummary", summary: "分支摘要\n\nBRANCH_END", fromId: "branch", timestamp: 1 },
    { role: "bashExecution", command: "echo shell", output: "shell\nSHELL_END", exitCode: 0, cancelled: false, truncated: false, timestamp: 2 },
  ] });
  try {
    view.update(data, false, false);
    assert.ok(view.children[0] instanceof CompactionSummaryMessageComponent);
    assert.ok(view.children[1] instanceof BranchSummaryMessageComponent);
    assert.ok(view.children[2] instanceof BashExecutionComponent);
    const components = [...view.children];
    assert.match(stripTerminalSequences(view.render(100).join("\n")), /\[compaction\][\s\S]*\[branch\][\s\S]*echo shell/);
    view.update(data, false, true);
    const rendered = view.render(100).join("\n");
    assert.match(stripTerminalSequences(rendered), /COMPACTION_END[\s\S]*BRANCH_END[\s\S]*SHELL_END/);
    assert.ok(!rendered.includes("\x1b[2J"));
    assert.deepEqual(view.children, components);
    view.update(data, false, false);
    assert.doesNotMatch(stripTerminalSequences(view.render(100).join("\n")), /COMPACTION_END|BRANCH_END/);
  } finally { view.dispose(); }
});

test("仅有已落盘 toolResult 时保留真实耗时，重新打开和详情切换不显示伪造的零耗时", () => {
  const data = snapshot({ messages: [
    { ...assistant(""), content: [{ type: "toolCall", id: "timed", name: "bash", arguments: { command: "npm test" } }] },
    { role: "toolResult", toolCallId: "timed", toolName: "bash", content: [{ type: "text", text: "done" }], durationMs: 1234, isError: false, timestamp: 1 },
  ] });
  for (let opening = 0; opening < 2; opening++) {
    const view = new NativeTranscript({ requestRender() {} } as TUI, process.cwd(), plainTheme);
    try {
      view.update(data, false, false);
      assert.match(stripTerminalSequences(view.render(100).join("\n")), /✓ bash npm test · 1\.2s/);
      view.update(data, false, true);
      assert.match(stripTerminalSequences(view.render(100).join("\n")), /Took 1\.2s/);
      view.update({ ...data, revision: 2, tools: [{ toolCallId: "timed", toolName: "bash", args: { command: "npm test" },
        state: "completed", result: { content: [{ type: "text", text: "done" }] } }] }, false, true);
      assert.match(stripTerminalSequences(view.render(100).join("\n")), /Took 1\.2s/, "缺少耗时的瞬时状态不能覆盖已落盘耗时");
    } finally { view.dispose(); }
  }
});

test("工具流式更新复用组件，换 driver 代次后清掉旧工具", () => {
  const view = new NativeTranscript({ requestRender() {} } as TUI, process.cwd(), plainTheme);
  const initial = snapshot({ assistant: assistant("流式回答"), tools: [{ toolCallId: "call-1", toolName: "read",
    args: { path: "docs/demo.ts" }, result: { content: [{ type: "text", text: "partial" }] }, state: "running" }] });
  view.update(initial, false, true);
  const component = view.children.find((child) => child instanceof ToolExecutionComponent);
  view.update({ ...initial, revision: 2, tools: [{ ...initial.tools[0]!, state: "completed",
    result: { content: [{ type: "text", text: "final only" }] } }] }, false, true);
  assert.equal(view.children.find((child) => child instanceof ToolExecutionComponent), component);
  assert.equal(view.children.filter((child) => child instanceof ToolExecutionComponent).length, 1);
  assert.match(stripTerminalSequences(view.render(100).join("\n")), /final only/);
  view.update(snapshot({ generation: 2 }), false, true);
  assert.equal(view.children.length, 0);
  view.dispose();
});

test("关闭原生 shell 预览后刷新定时器不再唤醒视图", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  let renders = 0;
  const view = new NativeTranscript({ requestRender() { renders++; } } as TUI, process.cwd(), plainTheme);
  view.update(snapshot({ tools: [{ toolCallId: "bash-1", toolName: "bash", args: { command: "echo demo" },
    result: { content: [{ type: "text", text: "demo" }] }, state: "running" }] }), false, false);
  view.render(80);
  t.mock.timers.tick(1100);
  view.dispose();
  const before = renders;
  t.mock.timers.tick(2000);
  assert.equal(renders, before);
});

test("原生 shell 定时器在最终结果、代次切换和销毁时实际清零", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const active = new Set<unknown>();
  const originalSet = globalThis.setInterval;
  const originalClear = globalThis.clearInterval;
  t.mock.method(globalThis, "setInterval", (...args: Parameters<typeof setInterval>) => {
    const timer = originalSet(...args);
    active.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", (timer: Parameters<typeof clearInterval>[0]) => {
    active.delete(timer);
    originalClear(timer);
  });
  const view = new NativeTranscript({ requestRender() {} } as TUI, process.cwd(), plainTheme);
  const running = (id: string, generation: number, revision: number) => snapshot({ generation, revision, tools: [{
    toolCallId: id, toolName: "bash", args: { command: "test" }, state: "running", result: { content: [{ type: "text", text: "partial" }] },
  }] });
  try {
    view.update(running("first", 1, 1), false, true);
    assert.equal(active.size, 1);
    view.update(snapshot({ revision: 2, messages: [{ role: "toolResult", toolCallId: "first", toolName: "bash",
      content: [{ type: "text", text: "done" }], isError: false, timestamp: 1 }] }), false, true);
    assert.equal(active.size, 0);
    view.update(running("second", 1, 3), false, true);
    assert.equal(active.size, 1);
    view.update(snapshot({ generation: 2 }), false, true);
    assert.equal(active.size, 0);
    view.update(running("third", 2, 2), false, true);
    assert.equal(active.size, 1);
    view.dispose();
    assert.equal(active.size, 0);
  } finally { view.dispose(); }
});

const plain = (text: string): AgentMessage => ({ role: "assistant", content: [{ type: "text", text }] } as AgentMessage);
/** groups 组历史：用户 + 含代码块与 toolCall 的助手消息 + 工具结果。 */
function history(groups: number): AgentMessage[] {
  const out: AgentMessage[] = [];
  for (let i = 0; i < groups; i++) {
    out.push({ role: "user", content: `提问 ${i}`, timestamp: i });
    out.push({ role: "assistant", content: [
      { type: "text", text: `# 步骤 ${i}\n\n正文 **${i}**\n\n\`\`\`js\nconst v${i} = ${i};\n\`\`\`` },
      { type: "toolCall", id: `call-${i}`, name: "read", arguments: { path: `src/f${i}.ts` } },
    ] } as AgentMessage);
    out.push({ role: "toolResult", toolCallId: `call-${i}`, toolName: "read",
      content: [{ type: "text", text: `内容 ${i}` }], isError: false, timestamp: i });
  }
  return out;
}
const sameChildren = (view: NativeTranscript, expected: unknown[]) =>
  view.children.length === expected.length && view.children.every((child, index) => child === expected[index]);

test("历史组件按快照身份复用，流式助手固定单实例并在定稿时沿用", () => {
  const view = new NativeTranscript({ requestRender() {} } as TUI, process.cwd(), plainTheme);
  const messages = history(1);
  view.update(snapshot({ messages }), false, false);
  const [userComponent, answeredComponent, toolComponent] = view.children;
  assert.ok(userComponent instanceof UserMessageComponent);
  assert.ok(answeredComponent instanceof AssistantMessageComponent);
  assert.ok(toolComponent instanceof ToolExecutionComponent);
  // 只有状态变化：新快照对象、同样的消息对象，全部组件原样复用。
  view.update(snapshot({ revision: 2, messages }), false, false);
  assert.ok(sameChildren(view, [userComponent, answeredComponent, toolComponent]));
  // 流式：每个 token 都是新的 assistant 对象，组件固定一个。
  view.update(snapshot({ revision: 3, messages, assistant: plain("流式 A") }), false, false);
  const streaming = view.children.at(-1);
  assert.ok(streaming instanceof AssistantMessageComponent && streaming !== answeredComponent);
  view.update(snapshot({ revision: 4, messages, assistant: plain("流式 AB") }), false, false);
  assert.ok(sameChildren(view, [userComponent, answeredComponent, toolComponent, streaming]));
  assert.match(stripTerminalSequences(view.render(100).join("\n")), /流式 AB/);
  // 定稿：assistant 清空、历史追加新的定稿对象，沿用流式组件而不是重建。
  view.update(snapshot({ revision: 5, messages: [...messages, plain("定稿 ABC")] }), false, false);
  assert.ok(sameChildren(view, [userComponent, answeredComponent, toolComponent, streaming]));
  const text = stripTerminalSequences(view.render(100).join("\n"));
  assert.match(text, /定稿 ABC/);
  assert.doesNotMatch(text, /流式 AB/);
  // 详情切换仍作用于复用的组件：完整模式展示 thinking。
  const thinking = { role: "assistant", content: [{ type: "thinking", thinking: "私有推理" }, { type: "text", text: "答" }] } as AgentMessage;
  view.update(snapshot({ revision: 6, messages: [...messages, thinking] }), false, false);
  assert.doesNotMatch(stripTerminalSequences(view.render(100).join("\n")), /私有推理/);
  view.update(snapshot({ revision: 6, messages: [...messages, thinking] }), false, true);
  assert.match(stripTerminalSequences(view.render(100).join("\n")), /私有推理/);
  view.dispose();
});

test("流式每帧只重建流式那一条和变化的工具，历史规模不影响单帧重建次数", () => {
  const counts = { updateContent: 0, updateResult: 0, updateArgs: 0 };
  const assistantProto = AssistantMessageComponent.prototype;
  const toolProto = ToolExecutionComponent.prototype;
  const original = { updateContent: assistantProto.updateContent, updateResult: toolProto.updateResult, updateArgs: toolProto.updateArgs };
  assistantProto.updateContent = function (this: AssistantMessageComponent, ...args: Parameters<AssistantMessageComponent["updateContent"]>) {
    counts.updateContent++;
    return original.updateContent.apply(this, args);
  };
  toolProto.updateResult = function (this: ToolExecutionComponent, ...args: Parameters<ToolExecutionComponent["updateResult"]>) {
    counts.updateResult++;
    return original.updateResult.apply(this, args);
  };
  toolProto.updateArgs = function (this: ToolExecutionComponent, ...args: Parameters<ToolExecutionComponent["updateArgs"]>) {
    counts.updateArgs++;
    return original.updateArgs.apply(this, args);
  };
  try {
    const measure = (groups: number) => {
      const view = new NativeTranscript({ requestRender() {} } as TUI, process.cwd(), plainTheme);
      const messages = history(groups);
      const args = { command: "npm test" };
      view.update(snapshot({ messages }), false, false);
      view.render(100);
      const before = { ...counts };
      let text = "";
      for (let tick = 1; tick <= 5; tick++) {
        text += `流式第 ${tick} 行\n`;
        view.update(snapshot({ revision: tick, messages, assistant: plain(text), tools: [{ toolCallId: "bash-live",
          toolName: "bash", args, state: "running", result: { content: [{ type: "text", text: "输出\n".repeat(tick) }] } }] }), false, false);
        view.render(100);
      }
      const perRun = { updateContent: counts.updateContent - before.updateContent,
        updateResult: counts.updateResult - before.updateResult, updateArgs: counts.updateArgs - before.updateArgs };
      view.dispose();
      return perRun;
    };
    const small = measure(3);
    const large = measure(40);
    assert.deepEqual(large, small, "单帧重建次数与历史条数无关");
    assert.deepEqual(small, { updateContent: 5, updateResult: 5, updateArgs: 0 });
  } finally {
    assistantProto.updateContent = original.updateContent;
    toolProto.updateResult = original.updateResult;
    toolProto.updateArgs = original.updateArgs;
  }
});

test("紧凑模式把工具压成一行标题：状态图标、参数摘要与耗时，失败红色", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const spinner = AGENT_LOADERS.braille.frames[0]!;
  const calls: Array<[string, string]> = [];
  const theme = { fg: (token: ThemeColor, text: string) => { calls.push([token, text]); return text; } };
  const view = new NativeTranscript({ requestRender() {} } as TUI, process.cwd(), theme);
  view.update(snapshot({
    messages: [
      { role: "assistant", content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src/app.ts" } }] } as unknown as AgentMessage,
      { role: "toolResult", toolCallId: "read-1", toolName: "read", content: [{ type: "text", text: "历史输出不应出现" }],
        isError: false, timestamp: 0 } as AgentMessage,
    ],
    assistant: { role: "assistant", content: [
      { type: "toolCall", id: "pending-1", name: "edit", arguments: { path: "src/b.ts" } },
    ] } as unknown as AgentMessage,
    tools: [
      { toolCallId: "ok", toolName: "bash", args: { command: "npm test" }, state: "completed", durationMs: 1234,
        result: { content: [{ type: "text", text: "全部通过" }] } },
      { toolCallId: "bad", toolName: "bash", args: { command: "npm run lint" }, state: "completed", durationMs: 64000,
        isError: true, result: { content: [{ type: "text", text: "lint 失败" }] } },
      { toolCallId: "live", toolName: "grep", args: { pattern: "useState", path: "src" }, state: "running",
        result: { content: [{ type: "text", text: "src/a.ts:1" }] } },
    ],
  }), false, false);
  const lines = view.render(200).map((line) => stripTerminalSequences(line).trim());
  assert.ok(lines.includes("✓ read src/app.ts"), "历史工具按参数摘要压成一行，无耗时不显示");
  assert.ok(lines.includes("○ edit src/b.ts"), "参数仍在流式的工具用等待标记");
  assert.ok(lines.includes("✓ bash npm test · 1.2s"));
  assert.ok(lines.includes("✗ bash npm run lint · 1m 4s"));
  assert.ok(lines.includes(`${spinner} grep useState`), "运行中工具用转圈帧");
  assert.doesNotMatch(lines.join("\n"), /全部通过|lint 失败|src\/a\.ts|历史输出/);
  assert.deepEqual(
    calls.filter(([, symbol]) => /^[✓✗○]$/.test(symbol) || symbol === spinner),
    [["success", "✓"], ["dim", "○"], ["success", "✓"], ["error", "✗"], ["accent", spinner]],
  );
  view.dispose();
});

test("运行中的工具标题随 loader 节奏换帧，Nerd Font 跟随所选家族，完成后换成 ✓ 与耗时", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const tool = (patch: Partial<TranscriptToolState> = {}): TranscriptToolState => ({ toolCallId: "job", toolName: "bash",
    args: { command: "npm test" }, state: "running", result: { content: [{ type: "text", text: "输出" }] }, ...patch });
  const view = new NativeTranscript({ requestRender() {} } as TUI, process.cwd(), plainTheme);
  const nerd = new NativeTranscript({ requestRender() {} } as TUI, process.cwd(), plainTheme, true, "hourglass");
  const mark = (target: NativeTranscript) => stripTerminalSequences(target.render(100)[0]!).trim().split(" ")[0];
  view.update(snapshot({ tools: [tool()] }), false, false);
  nerd.update(snapshot({ tools: [tool()] }), false, false);
  const braille = AGENT_LOADERS.braille.frames;
  const hourglass = AGENT_LOADERS.hourglass.frames;
  assert.equal(mark(view), braille[0]);
  assert.equal(mark(nerd), hourglass[0]);
  t.mock.timers.tick(AGENT_PROGRESS_INTERVAL);
  assert.equal(mark(view), braille[1], "同一快照不重建组件也会换帧");
  assert.equal(mark(nerd), hourglass[1]);
  t.mock.timers.tick(AGENT_PROGRESS_INTERVAL * (braille.length - 1));
  assert.equal(mark(view), braille[0], "帧序列循环");
  view.update(snapshot({ revision: 2, tools: [tool({ state: "completed", durationMs: 1234 })] }), false, false);
  assert.equal(stripTerminalSequences(view.render(100)[0]!).trim(), "✓ bash npm test · 1.2s");
  view.dispose();
  nerd.dispose();
});

test("紧凑模式不渲染工具组件本体，完整模式仍交给 SDK 展开", () => {
  const original = ToolExecutionComponent.prototype.render;
  let renders = 0;
  ToolExecutionComponent.prototype.render = function (this: ToolExecutionComponent, ...args: Parameters<typeof original>) {
    renders++;
    return original.apply(this, args);
  };
  try {
    const view = new NativeTranscript({ requestRender() {} } as TUI, process.cwd(), plainTheme);
    const tools = [{ toolCallId: "big", toolName: "bash", args: { command: "npm test" }, state: "completed" as const,
      result: { content: [{ type: "text", text: "输出\n".repeat(500) }] } }];
    view.update(snapshot({ tools }), false, false);
    assert.equal(view.render(100).length, 1, "紧凑模式每个工具只输出一行");
    assert.equal(renders, 0, "紧凑模式不渲染工具组件本体");
    view.update(snapshot({ revision: 2, tools }), false, true);
    assert.ok(view.render(100).length > 1, "完整模式展开工具输出");
    assert.equal(renders, 1, "完整模式把工具交给 SDK 渲染");
    view.dispose();
  } finally {
    ToolExecutionComponent.prototype.render = original;
  }
});

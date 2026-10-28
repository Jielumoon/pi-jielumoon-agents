import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { AssistantMessageComponent, UserMessageComponent, getMarkdownTheme, initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  visibleWidth,
  stripTerminalSequences,
} from "@earendil-works/pi-tui";
import { LiveAgentView, type AgentViewportState } from "../src/ui/live-agent-view.ts";
import { NativeTranscript } from "../src/ui/native-transcript.ts";
import { TranscriptChannel } from "../src/orch/transcript.ts";
import { AGENT_LOADERS, AGENT_PROGRESS_INTERVAL } from "../src/ui/agent-loader.ts";
import type {
  ThreadService,
  SteeringMode,
  TranscriptListener,
  TranscriptObservation,
  TranscriptSnapshot,
} from "../src/types.ts";

// The live UI uses pi's active Markdown theme, just like the main transcript.
initTheme("dark");
const theme = {
  fg: (_token: string, text: string) => text,
  bg: (_token: string, text: string) => text,
} as unknown as Theme;
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));
const viewers = new Set<LiveAgentView>();
afterEach(() => { for (const view of viewers) view.dispose(); viewers.clear(); });
const message = (content: string): AgentMessage => ({ role: "user", content, timestamp: 0 });
function snapshot(patch: Partial<TranscriptSnapshot> = {}): TranscriptSnapshot {
  return {
    revision: 0,
    generation: 1,
    messages: [],
    assistant: null,
    tools: [],
    inheritedCount: 0,
    thread: {
      path: "/root/a",
      parent: "/root",
      owner: "/root",
      type: "worker",
      state: "running",
      task: "Investigate",
      status: "Working",
      createdAt: 0,
      updatedAt: 0,
    },
    ...patch,
  };
}
function launch(
  initial: TranscriptSnapshot = snapshot(),
  rows = 10,
  viewport: AgentViewportState = { scrollTop: 0, follow: true },
  options: { path?: string; steer?: ThreadService["steer"]; theme?: Theme; service?: Partial<ThreadService> } = {},
) {
  let current = initial;
  let listener: TranscriptListener = () => {};
  let unsubscribed = 0;
  let renders = 0;
  const done: string[] = [];
  const steers: Array<{ path: string; message: string }> = [];
  const modes: SteeringMode[] = [];
  const controls: Array<{ action: string; path: string; notify?: boolean }> = [];
  const service = {
    get: () => current.thread!,
    list: () => current.thread ? [current.thread] : [],
    async observeTranscript(_path: string, receive: TranscriptListener) {
      listener = receive;
      return {
        snapshot: current,
        unsubscribe() {
          unsubscribed++;
        },
      };
    },
    async steer(path: string, message: string, timeoutMs?: number, mode: SteeringMode = "steer") {
      steers.push({ path, message });
      modes.push(mode);
      return options.steer ? options.steer(path, message, timeoutMs, mode) : current.thread;
    },
    requestPause(path: string) {
      controls.push({ action: "pause", path });
      return current.thread;
    },
    async interrupt(path: string) {
      controls.push({ action: "interrupt", path });
      return current.thread;
    },
    acquireTakeover(path: string) {
      controls.push({ action: "acquire", path });
      current = { ...current, thread: { ...current.thread!, takeover: true } };
      return current.thread;
    },
    releaseTakeover(path: string, { notify = true } = {}) {
      controls.push({ action: "release", path, notify });
      current = { ...current, thread: { ...current.thread!, takeover: false } };
      return current.thread;
    },
    async stop(path: string) {
      controls.push({ action: "stop", path });
      return current.thread;
    },
    spawn() {
      throw new Error("watch must not spawn");
    },
    ...options.service,
  } as unknown as ThreadService;
  const view = new LiveAgentView(
    {
      requestRender() {
        renders++;
      },
      terminal: { rows },
    },
    options.theme ?? theme,
    service,
    options.path ?? "/root/a",
    viewport,
    (value) => done.push(value),
  );
  viewers.add(view);
  return {
    view,
    viewport,
    done,
    steers,
    modes,
    controls,
    service,
    emit: (next: TranscriptSnapshot) => { current = next; listener(next); },
    get renders() {
      return renders;
    },
    get unsubscribed() {
      return unsubscribed;
    },
  };
}

test("live viewer shows assistant/tool streams and browsing never sends input", async () => {
  const live = launch(
    snapshot({ messages: [message("parent context"), message("child task")], inheritedCount: 1 }),
    24,
  );
  await tick();
  let content = live.view.render(120).join("\n");
  assert.match(content, /观察中/);
  assert.match(content, /条继承消息已折叠/);
  assert.match(content, /child task/);
  assert.doesNotMatch(content, /parent context/);
  live.emit(
    snapshot({
      revision: 1,
      messages: [message("child task")],
      assistant: {
        role: "assistant",
        content: [
          { type: "text", text: "partial assistant" },
          {
            type: "thinking",
            thinking:
              "- private thinking 0\n- private thinking 1\n- private thinking 2\n- private thinking 3",
          },
        ],
      } as AgentMessage,
      tools: [
        {
          toolCallId: "t1",
          toolName: "bash",
          args: { command: "build" },
          state: "running",
          result: { content: [{ type: "text", text: "partial tool output" }] },
        },
      ],
    }),
  );
  content = live.view.render(120).join("\n");
  assert.match(content, /partial assistant/);
  assert.match(content, /build/);
  assert.doesNotMatch(content, /partial tool output/); // 紧凑默认：工具输出折叠
  assert.doesNotMatch(content, /private thinking/);
  assert.match(content, /Thinking \(collapsed\)/); // thinking 折叠成一行暗色提示
  live.view.handleInput("\t"); // Focus transcript controls.
  live.view.handleInput("t"); // Full detail expands tool output and thinking.
  content = live.view.render(120).join("\n");
  assert.match(content, /partial tool output/);
  assert.match(content, /private thinking 3/);
  live.view.handleInput("t"); // Back to compact.
  content = live.view.render(120).join("\n");
  assert.doesNotMatch(content, /partial tool output/);
  assert.doesNotMatch(content, /private thinking/);
  live.view.handleInput("some text");
  live.view.handleInput("\r");
  assert.deepEqual(live.done, []);
  assert.deepEqual(live.steers, []);
  live.view.handleInput("\x1b");
  assert.deepEqual(live.done, ["back"]);
  live.view.dispose();
  live.view.dispose();
  assert.equal(live.unsubscribed, 1);
});

test("bottom input sends Enter to the inspected descendant through the steering service", async () => {
  for (const state of ["running", "paused", "completed", "stopped", "failed"] as const) {
    const path = "/root/team/worker";
    const initial = snapshot();
    initial.thread = { ...initial.thread!, path, parent: "/root/team", state };
    const live = launch(initial, 10, undefined, { path });
    await tick();
    live.view.handleInput("T");
    live.view.handleInput("\t");
    try {
      live.view.handleInput("\r");
      live.view.handleInput("   ");
      live.view.handleInput("\r");
      assert.deepEqual(live.steers, [], "empty and whitespace-only input do not steer");
      live.view.handleInput("\x15"); // Ctrl+U clears whitespace.
      for (const key of ["c", "t", "l", "r"]) live.view.handleInput(key);
      live.view.handleInput(" focus on tests 界🙂");
      const bottom = stripTerminalSequences(live.view.render(100).at(-1)!).trimEnd();
      assert.equal(
        bottom,
        " 引导 > ctlr focus on tests 界🙂",
        "input keeps one column of left padding",
      );
      assert.equal(live.viewport.showInherited, undefined);
      assert.equal(live.viewport.detail, undefined);
      assert.equal(live.viewport.follow, true);
      assert.deepEqual(live.steers, [], "typing alone does not send");
      live.view.handleInput("\r");
      await tick();
      assert.deepEqual(live.steers, [{ path, message: "ctlr focus on tests 界🙂" }]);
      assert.equal(stripTerminalSequences(live.view.render(100).at(-1)!).trimEnd(), " 引导 >");
      assert.match(live.view.render(100).join("\n"), /引导消息已发送/);
      assert.deepEqual(live.done, [], "sending leaves the viewer open");
      live.view.handleInput("unsent draft");
      live.view.handleInput("\x1b");
      assert.deepEqual(live.done, ["back"]);
      assert.equal(live.steers.length, 1, "leaving does not send the draft");
    } finally {
      live.view.dispose();
    }
  }
});

test("input cursor editing and Tab browsing preserve the draft and forward focus", async () => {
  const live = launch(snapshot({ messages: [message("parent context")], inheritedCount: 1 }));
  await tick();
  live.view.handleInput("T");
  live.view.handleInput("\t");
  try {
    live.view.handleInput("cart");
    live.view.handleInput("\x1b[D");
    live.view.handleInput("\x7f"); // Delete r.
    live.view.handleInput("\x1b[H");
    live.view.handleInput("a ");
    live.view.handleInput("\x1b[F");
    live.view.handleInput("!");
    assert.equal(live.viewport.follow, true, "Home/End edit instead of scrolling");
    live.view.focused = false;
    assert.ok(!live.view.render(100).at(-1)!.includes(CURSOR_MARKER));
    live.view.focused = true;
    assert.ok(live.view.render(100).at(-1)!.includes(CURSOR_MARKER));
    live.view.handleInput("\t");
    assert.ok(!live.view.render(100).at(-1)!.includes(CURSOR_MARKER));
    live.view.handleInput("c");
    live.view.handleInput("t");
    live.view.handleInput("\r");
    assert.equal(live.viewport.showInherited, true);
    assert.equal(live.viewport.detail, "full");
    assert.deepEqual(live.steers, []);
    live.view.handleInput("\t");
    assert.ok(live.view.render(100).at(-1)!.includes(CURSOR_MARKER));
    live.view.handleInput("\r");
    await tick();
    assert.deepEqual(live.steers, [{ path: "/root/a", message: "a cat!" }]);
  } finally {
    live.view.dispose();
  }
});

test("pending steering blocks duplicate submissions and preserves edits made while sending", async () => {
  let finish!: (value: NonNullable<TranscriptSnapshot["thread"]>) => void;
  const live = launch(undefined, 10, undefined, {
    steer: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  await tick();
  live.view.handleInput("T");
  live.view.handleInput("\t");
  try {
    live.view.handleInput("first");
    live.view.handleInput("\r");
    live.view.handleInput("\r");
    assert.equal(live.steers.length, 1);
    assert.match(live.view.render(100).join("\n"), /正在发送引导消息/);
    live.view.handleInput("\x15");
    live.view.handleInput("next draft");
    finish(snapshot().thread!);
    await tick();
    assert.match(stripTerminalSequences(live.view.render(100).at(-1)!), /next draft/);
  } finally {
    live.view.dispose();
  }
});

test("failed steering keeps the draft for retry and sanitizes error feedback", async () => {
  let attempts = 0;
  const live = launch(undefined, 10, undefined, {
    async steer() {
      if (++attempts === 1) throw new Error("capacity \x1b[31mfull\x00");
      return snapshot().thread!;
    },
  });
  await tick();
  live.view.handleInput("T");
  live.view.handleInput("\t");
  try {
    live.view.handleInput("try again");
    live.view.handleInput("\r");
    await tick();
    const lines = live.view.render(100);
    assert.match(lines.join("\n"), /引导消息发送失败： capacity full/);
    assert.doesNotMatch(lines[1]!, /\x1b\[31m|\x00/);
    assert.match(stripTerminalSequences(lines.at(-1)!), /try again/);
    live.view.handleInput("\r");
    await tick();
    assert.equal(live.steers.length, 2);
    assert.match(live.view.render(100).join("\n"), /引导消息已发送/);
    assert.equal(stripTerminalSequences(live.view.render(100).at(-1)!).trimEnd(), " 引导 >");
  } finally {
    live.view.dispose();
  }
});

test("bracketed paste cannot submit, navigate, or inject terminal controls", async () => {
  const live = launch();
  await tick();
  live.view.handleInput("T");
  live.view.handleInput("\t");
  try {
    live.view.handleInput("\x1b[200~");
    live.view.handleInput("c");
    live.view.handleInput("\t");
    live.view.handleInput("t");
    live.view.handleInput("\r");
    live.view.handleInput("\x1b");
    live.view.handleInput("[31mred\x00\n界🙂");
    live.view.handleInput("\x1b[20");
    live.view.handleInput("1~");
    assert.deepEqual(live.done, []);
    assert.deepEqual(live.steers, []);
    assert.equal(live.viewport.showInherited, undefined);
    assert.equal(live.viewport.detail, undefined);
    const bottom = live.view.render(100).at(-1)!;
    assert.match(stripTerminalSequences(bottom), /c    tred 界🙂/);
    assert.doesNotMatch(bottom, /\x1b\[31m|\x00/);
    live.view.handleInput("\r");
    await tick();
    assert.deepEqual(live.steers, [{ path: "/root/a", message: "c    tred 界🙂" }]);
  } finally {
    live.view.dispose();
  }
});

test("late steering settlement never repaints a disposed viewer", async () => {
  for (const fail of [false, true]) {
    let settle!: () => void;
    const live = launch(undefined, 10, undefined, {
      steer: () =>
        new Promise((resolve, reject) => {
          settle = () => (fail ? reject(new Error("late failure")) : resolve(snapshot().thread!));
        }),
    });
    await tick();
  live.view.handleInput("T");
  live.view.handleInput("\t");
    live.view.handleInput("follow up");
    live.view.handleInput("\r");
    live.view.dispose();
    const renders = live.renders;
    settle();
    await tick();
    assert.equal(live.renders, renders);
    live.view.handleInput("\r");
    assert.equal(live.steers.length, 1);
  }
});

test("message Markdown matches pi's renderer, including syntax highlighting and resize", async () => {
  const source = [
    "# Heading",
    "",
    "**bold** and *italic* with `inline code` and [a link](https://example.com)",
    "",
    "- first item",
    "- second item",
    "",
    "> quoted text",
    "",
    "| Name | Value |",
    "| --- | --- |",
    "| answer | 42 |",
    "",
    "```typescript",
    "const answer = 42;",
    "```",
  ].join("\n");
  const live = launch(
    snapshot({
      messages: [{ role: "assistant", content: [{ type: "text", text: source }] } as AgentMessage],
    }),
    100,
  );
  await tick();
  try {
    const markdownTheme = getMarkdownTheme();
    for (const width of [90, 38]) {
      const lines = live.view.render(width);
      const rendered = lines.map((line) => stripTerminalSequences(line).replace(/[┃│]$/, "").trimEnd()).join("\n");
      const expected = new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text: source }] } as ConstructorParameters<typeof AssistantMessageComponent>[0])
        .render(width - 1)
        .map((line) => stripTerminalSequences(line).trimEnd())
        .join("\n");
      assert.ok(rendered.includes(expected), `same Markdown layout at width ${width}`);
      assert.ok(lines.join("\n").includes(markdownTheme.bold("bold")));
      const highlighted = markdownTheme.highlightCode!("const answer = 42;", "typescript")[0]!;
      assert.notEqual(highlighted, "const answer = 42;", "code receives syntax colors");
      assert.ok(lines.join("\n").includes(highlighted), "uses pi's syntax highlighting");
      for (const line of lines) assert.equal(visibleWidth(line), width);
    }
  } finally {
    live.view.dispose();
  }
});

test("streaming, inherited, custom and visible thinking text use Markdown too", async () => {
  const live = launch(
    snapshot({
      inheritedCount: 1,
      messages: [
        message("**inherited bold**"),
        {
          role: "custom",
          customType: "subagent-update",
          content: "**update bold**",
          display: true,
          timestamp: 0,
        } as AgentMessage,
      ],
      assistant: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "**thinking bold**" },
          { type: "text", text: "**stream bold**\n\n```typescript\nconst partial =" },
        ],
      } as AgentMessage,
    }),
    50,
  );
  await tick();
  try {
    let content = live.view.render(100).join("\n");
    assert.ok(content.includes(getMarkdownTheme().bold("stream bold")));
    assert.doesNotMatch(stripTerminalSequences(content), /update bold/);
    assert.doesNotMatch(content, /inherited bold|\*\*/);
    assert.doesNotMatch(stripTerminalSequences(content), /thinking bold/);
    assert.doesNotMatch(content, /\*\*/);
    // Pi deliberately retains styled fence borders, even while a fence is incomplete.
    assert.ok(
      content.includes(getMarkdownTheme().highlightCode!("const partial =", "typescript")[0]!),
    );
    live.view.handleInput("\t");
    live.view.handleInput("c");
    live.view.handleInput("t"); // Full detail: inherited shown, thinking visible.
    content = live.view.render(100).join("\n");
    assert.ok(content.includes(getMarkdownTheme().bold("inherited bold")));
    assert.ok(content.includes(getMarkdownTheme().bold("update bold")));
    assert.match(stripTerminalSequences(content), /thinking bold/);
    live.view.handleInput("t"); // Back to compact: thinking folds to one hint line.
    content = live.view.render(100).join("\n");
    assert.ok(content.includes(getMarkdownTheme().bold("inherited bold")));
    assert.doesNotMatch(stripTerminalSequences(content), /thinking bold/);
    assert.match(content, /Thinking \(collapsed\)/);
    assert.doesNotMatch(content, /\*\*/);

    live.emit(
      snapshot({
        revision: 1,
        assistant: {
          role: "assistant",
          content: [
            { type: "text", text: "**finished bold**\n\n```typescript\nconst partial = 1;\n```" },
          ],
        } as AgentMessage,
      }),
    );
    content = live.view.render(100).join("\n");
    assert.ok(content.includes(getMarkdownTheme().bold("finished bold")));
    assert.doesNotMatch(content, /stream bold|\*\*/);
    live.view.invalidate();
    assert.equal(live.view.render(100).join("\n"), content);
  } finally {
    live.view.dispose();
  }
});

test("原生工具调用和结果合并一行，完整视图保留全部结果", async () => {
  const text = Array.from({ length: 10 }, (_, i) => "工具结果 " + i).join("\n");
  const live = launch(snapshot({ messages: [
    { role: "assistant", content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "file.ts" } }] } as unknown as AgentMessage,
    { role: "toolResult", toolCallId: "read-1", toolName: "read", content: [{ type: "text", text }], isError: false } as AgentMessage,
  ] }), 40);
  await tick();
  const compact = stripTerminalSequences(live.view.render(100).join("\n"));
  assert.match(compact, /✓ read file\.ts/, "紧凑模式保留一行标题与参数摘要");
  assert.doesNotMatch(compact, /工具结果 9/);
  live.view.handleInput("t"); // 完整视图
  const expanded = stripTerminalSequences(live.view.render(100).join("\n"));
  assert.equal((expanded.match(/工具结果 9/g) ?? []).length, 1);
});

test("原生消息保留 SDK 背景样式和侧边距，记录为全屏等宽行", async () => {
  const text = "原生消息 中文 **粗体**";
  const live = launch(snapshot({ messages: [message(text)] }), 12);
  await tick();
  for (const width of [100, 38]) {
    const lines = live.view.render(width);
    const expected = new UserMessageComponent(text, getMarkdownTheme()).render(width - 1);
    const actual = lines.map((line) => stripTerminalSequences(line).trimEnd()).join("\n");
    for (const line of expected) if (stripTerminalSequences(line).trim())
      assert.ok(actual.includes(stripTerminalSequences(line).trimEnd()));
    for (const line of lines) assert.equal(visibleWidth(line), width);
  }
});

test("默认紧凑视图折叠 thinking，t 在紧凑与完整间切换", async () => {
  const live = launch(snapshot({ messages: [
    { role: "assistant", content: [{ type: "thinking", thinking: "私有推理末尾" }, { type: "text", text: "最终回答" }] } as AgentMessage,
  ] }), 20);
  await tick();
  let content = stripTerminalSequences(live.view.render(120).join("\n"));
  assert.match(content, /视图:紧凑/);
  assert.match(content, /Thinking \(collapsed\)/);
  assert.doesNotMatch(content, /私有推理末尾/);
  live.view.handleInput("t");
  content = stripTerminalSequences(live.view.render(120).join("\n"));
  assert.match(content, /视图:完整/);
  assert.match(content, /私有推理末尾/);
  live.view.handleInput("t");
  content = stripTerminalSequences(live.view.render(120).join("\n"));
  assert.match(content, /视图:紧凑/);
  assert.doesNotMatch(content, /私有推理末尾/);
});

test("预览默认紧凑：失败工具一行红标，t 切完整展开再切回", async () => {
  const calls: Array<[string, string]> = [];
  const recording = {
    fg: (token: string, text: string) => { calls.push([token, text]); return text; },
    bg: (_token: string, text: string) => text,
  } as unknown as Theme;
  const live = launch(snapshot({ tools: [{ toolCallId: "bad", toolName: "bash", args: { command: "npm run deploy" },
    state: "completed", isError: true, durationMs: 800,
    result: { content: [{ type: "text", text: "部署失败细节" }] } }] }), 24, undefined, { theme: recording });
  await tick();
  let text = stripTerminalSequences(live.view.render(120).join("\n"));
  assert.match(text, /✗ bash npm run deploy · 0\.8s/);
  assert.doesNotMatch(text, /部署失败细节/);
  assert.ok(calls.some(([token, symbol]) => token === "error" && symbol === "✗"), "失败图标走 error 色");
  assert.match(text, /视图:紧凑/);
  live.view.handleInput("t");
  text = stripTerminalSequences(live.view.render(120).join("\n"));
  assert.match(text, /部署失败细节/);
  assert.match(text, /视图:完整/);
  live.view.handleInput("t");
  text = stripTerminalSequences(live.view.render(120).join("\n"));
  assert.doesNotMatch(text, /部署失败细节/);
});

test("工具结果紧凑折叠成一行、完整展开，渲染前清除终端控制字符", async () => {
  const live = launch(snapshot({ tools: [{ toolCallId: "safe", toolName: "read", args: { path: "安全.ts" }, state: "completed",
    result: { content: [{ type: "text", text: "短结果\x1b[31m红色\x00\n结果末尾" }] } }] }), 20);
  await tick();
  let text = stripTerminalSequences(live.view.render(100).join("\n"));
  assert.match(text, /✓ read 安全\.ts/);
  assert.doesNotMatch(text, /短结果红色|结果末尾/);
  assert.doesNotMatch(text, /[\x00\x1b]/);
  live.view.handleInput("t");
  text = stripTerminalSequences(live.view.render(100).join("\n"));
  assert.match(text, /短结果红色/);
  assert.match(text, /结果末尾/);
  assert.doesNotMatch(text, /[\x00\x1b]/);
});

test("long steer and agent messages are not subject to the old tool output size cap", async () => {
  for (const role of ["user", "assistant", "custom"] as const) {
    const content = "a".repeat(40000) + "\ncomplete message tail";
    const live = launch(
      snapshot({
        messages: [
          (role === "assistant"
            ? { role, content: [{ type: "text", text: content }] }
            : {
                role,
                content,
                customType: "subagent-update",
                display: true,
                timestamp: 0,
              }) as AgentMessage,
        ],
      }),
    );
    await tick();
    live.view.handleInput("T");
    if (role === "custom") live.view.handleInput("\x0f");
    live.view.handleInput("\t");
    const rendered = live.view.render(120).join("\n");
    assert.match(rendered, /complete message tail/);
    assert.doesNotMatch(rendered, /Viewer truncated/);
    live.view.dispose();
  }
});

test("自定义消息首次完整展示，Ctrl+O 双向折叠且保留接管输入草稿", async () => {
  for (const content of ["自定义正文末尾", [{ type: "text", text: "自定义正文末尾" }]]) {
    const state: AgentViewportState = { scrollTop: 0, follow: true, detail: "full" };
    const live = launch(snapshot({ messages: [{ role: "custom", customType: "测试扩展", content,
      display: true, timestamp: 0 } as AgentMessage] }), 16, state);
    await tick();
    assert.match(live.view.render(100).join("\n"), /自定义正文末尾/);
    live.view.handleInput("\x0f");
    let text = live.view.render(100).join("\n");
    assert.match(text, /测试扩展/);
    assert.doesNotMatch(text, /自定义正文末尾/);
    live.view.handleInput("T");
    live.view.handleInput("\t");
    live.view.handleInput("保留草稿");
    live.view.handleInput("\x0f");
    text = live.view.render(100).join("\n");
    assert.match(text, /自定义正文末尾/);
    assert.match(text, /保留草稿/);
    live.view.handleInput("\x0f");
    text = live.view.render(100).join("\n");
    assert.doesNotMatch(text, /自定义正文末尾/);
    assert.match(text, /保留草稿/);
    live.view.dispose();
  }
});

test("tail following pauses on scroll and per-agent state restores across remount", async () => {
  const messages = Array.from({ length: 40 }, (_, index) => message(`line ${index}`));
  const state = { scrollTop: 0, follow: true };
  const live = launch(snapshot({ messages }), 8, state);
  await tick();
  assert.match(live.view.render(60).join("\n"), /line 39/);
  live.view.handleInput("\x1b[A");
  assert.equal(state.follow, false);
  const savedTop = state.scrollTop;
  live.emit(snapshot({ revision: 1, messages: [...messages, message("new tail")] }));
  assert.doesNotMatch(live.view.render(60).join("\n"), /new tail/);
  assert.equal(state.scrollTop, savedTop);
  live.view.dispose();
  const restored = launch(snapshot({ messages: [...messages, message("new tail")] }), 8, state);
  await tick();
  restored.view.render(60);
  assert.equal(state.scrollTop, savedTop);
  assert.equal(state.follow, false);
  restored.view.handleInput("\t");
  restored.view.handleInput("\x1b[F");
  assert.match(restored.view.render(60).join("\n"), /new tail/);
  assert.equal(state.follow, true);
  restored.view.dispose();
});

test("viewer fits and covers tiny/large terminals and sanitizes all untrusted text", async () => {
  for (const rows of [1, 2, 3, 10, 30]) {
    const live = launch(
      snapshot({ messages: [message("wide 界🙂\x1b[31mred\x00\n".repeat(100))] }),
      rows,
    );
    await tick();
    for (const width of [0, 1, 3, 10, 100]) {
      const lines = live.view.render(width);
      assert.equal(lines.length, rows);
      for (const line of lines) {
        assert.equal(visibleWidth(line), width, `${width}x${rows}: ${line}`);
        assert.equal(/[\x00\x1b]/.test(stripTerminalSequences(line)), false);
        assert.equal(
          line.includes("\x1b[31m"),
          false,
          "untrusted styling is stripped; generated clipping resets are allowed",
        );
      }
    }
    live.view.dispose();
  }
});

test("输入模式保留普通控制字母，投递切换先于 Input 且不提交", async () => {
  const live = launch();
  await tick();
  live.view.handleInput("T");
  live.view.handleInput("\t");
  try {
    live.view.handleInput("Tpxsf 草稿");
    assert.deepEqual(live.controls, [{ action: "acquire", path: "/root/a" }]);
    live.view.handleInput("\x14");
    assert.match(live.view.render(120).at(-1)!, /追加 > Tpxsf 草稿/);
    live.view.handleInput("\x1b\r");
    assert.match(live.view.render(120).at(-1)!, /引导 > Tpxsf 草稿/);
    live.view.handleInput("\x1b[116;5u");
    assert.deepEqual(live.steers, []);
    live.view.handleInput("\r");
    await tick();
    assert.deepEqual(live.modes, ["followUp"]);
    assert.deepEqual(live.steers, [{ path: "/root/a", message: "Tpxsf 草稿" }]);
    live.view.handleInput("\t");
    live.view.handleInput("f");
    live.view.handleInput("\x14");
    assert.match(live.view.render(120).at(-1)!, /引导 >/);
    live.view.handleInput("\x1b\r");
    assert.match(live.view.render(120).at(-1)!, /追加 >/);
    assert.equal(live.steers.length, 1);
  } finally { live.view.dispose(); }
});

test("浏览按键调用暂停和中断，T 接管切换与退出通知幂等", async () => {
  const live = launch();
  await tick();
  live.view.handleInput("\t");
  live.view.handleInput("T");
  assert.match(live.view.render(120).join("\n"), /接管中/);
  for (const key of ["p", "x", "\x18", "\x1b[120;5u"]) {
    live.view.handleInput(key);
    await tick();
  }
  assert.deepEqual(live.controls.map((call) => call.action),
    ["acquire", "pause", "interrupt", "interrupt", "interrupt"]);
  live.view.handleInput("T");
  assert.match(live.view.render(120).join("\n"), /观察中/);
  live.view.handleInput("T");
  live.view.handleInput("\x11");
  live.view.dispose();
  live.view.dispose();
  assert.deepEqual(live.done, ["main"]);
  assert.deepEqual(live.controls.filter((call) => call.action === "release"), [
    { action: "release", path: "/root/a", notify: true },
    { action: "release", path: "/root/a", notify: true },
  ]);
});

test("中断未完成时仍可确认停止，迟到的中断结果不覆盖停止状态", async () => {
  let finishInterrupt!: () => void;
  let finishStop!: () => void;
  const interrupted = new Promise<void>((resolve) => { finishInterrupt = resolve; });
  const stopped = new Promise<void>((resolve) => { finishStop = resolve; });
  const initial = snapshot();
  let interrupts = 0;
  let stops = 0;
  const live = launch(initial, 18, undefined, { service: {
    interrupt: async () => { interrupts++; await interrupted; return initial.thread!; },
    stop: async () => { stops++; await stopped; return initial.thread!; },
  } });
  try {
    await tick();
    live.view.handleInput("T");
    live.view.handleInput("x");
    live.view.handleInput("x");
    assert.equal(interrupts, 1);
    live.view.handleInput("s");
    assert.match(live.view.render(120).join("\n"), /确认停止/);
    live.view.handleInput("n");
    live.view.handleInput("s");
    live.view.handleInput("y");
    live.view.handleInput("s");
    live.view.handleInput("y");
    assert.equal(stops, 1);
    finishStop();
    await tick();
    assert.match(live.view.render(120).join("\n"), /线程已停止/);
    finishInterrupt();
    await tick();
    assert.match(live.view.render(120).join("\n"), /线程已停止/);
    assert.equal(live.service.get("/root/a").takeover, true);
  } finally {
    finishInterrupt();
    finishStop();
  }
});

test("视图内停止确认可取消，确认只停一次并保留接管和草稿", async () => {
  const initial = snapshot();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  let stops = 0;
  const live = launch(initial, 18, undefined, { service: {
    list: () => [initial.thread!, { ...initial.thread!, path: "/root/a/held", parent: "/root/a", state: "paused", takeover: true }],
    stop: async () => { stops++; await pending; return initial.thread!; },
  } });
  await tick();
  try {
    live.view.handleInput("T");
    live.view.handleInput("\t");
    live.view.handleInput("待发草稿");
    live.view.handleInput("\t");
    for (const cancel of ["\x1b", "n", "\x03", "\x11"]) {
      live.view.handleInput("s");
      assert.match(live.view.render(100).join("\n"), /后代中的接管线程将无法恢复/);
      live.view.handleInput(cancel);
      assert.deepEqual(live.done, []);
      assert.equal(live.service.get("/root/a").takeover, true);
      assert.equal(stops, 0);
    }
    live.view.handleInput("s");
    live.view.handleInput("\r");
    live.view.handleInput("s");
    live.view.handleInput("y");
    assert.equal(stops, 1);
    finish();
    await tick();
    assert.deepEqual(live.done, []);
    assert.equal(live.service.get("/root/a").takeover, true);
    assert.match(live.view.render(100).at(-1)!, /待发草稿/);
    live.view.handleInput("\x1b");
    assert.deepEqual(live.done, ["back"]);
    assert.equal(live.controls.at(-1)!.notify, true);
  } finally { live.view.dispose(); }
});

test("确认期间完成取消停止，已完成线程不能重新打开停止确认", async () => {
  const initial = snapshot();
  const live = launch(initial, 14);
  await tick();
  try {
    live.view.handleInput("\t");
    live.view.handleInput("T");
    live.view.handleInput("s");
    live.emit(snapshot({ revision: 1, thread: { ...initial.thread!, state: "completed", output: "已完成结果", takeover: true } }));
    live.view.handleInput("y");
    assert.match(live.view.render(100).join("\n"), /线程已结束，已取消停止/);
    assert.equal(live.service.get("/root/a").output, "已完成结果");
    assert.equal(live.controls.some((call) => call.action === "stop"), false);
    assert.deepEqual(live.done, []);
    live.view.handleInput("s");
    assert.match(live.view.render(100).join("\n"), /仅可停止运行中的线程/);
    assert.match(live.view.render(100).join("\n"), /接管中/);
  } finally { live.view.dispose(); }
});

test("主动离开通知释放，dispose 兜底只静默释放一次", async () => {
  for (const key of ["\x1b", "\x03", "\x11", undefined]) {
    const live = launch();
    await tick();
    live.view.handleInput("\t");
    live.view.handleInput("T");
    if (key) live.view.handleInput(key);
    live.view.dispose();
    live.view.dispose();
    assert.deepEqual(live.controls.filter((call) => call.action === "release"),
      [{ action: "release", path: "/root/a", notify: key !== undefined }]);
    assert.equal(live.unsubscribed, 1);
  }
});

test("祖先 stopped 或容量满时恢复提示原因，保留视图、草稿和接管", async () => {
  for (const error of ["Cannot continue under stopped ancestor /root; resume it first", "Concurrent thread limit reached; wait for a thread to settle"]) {
    const initial = snapshot();
    const live = launch(snapshot({ thread: { ...initial.thread!, state: "paused" } }), 14, undefined,
      { steer: async () => { throw new Error(error); } });
    await tick();
    try {
      live.view.handleInput("\t");
      live.view.handleInput("T");
      live.view.handleInput("\t");
      live.view.handleInput("继续任务");
      live.view.handleInput("\r");
      await tick();
      assert.match(live.view.render(120).join("\n"), new RegExp(error));
      assert.match(live.view.render(120).at(-1)!, /继续任务/);
      assert.equal(live.service.get("/root/a").takeover, true);
      assert.deepEqual(live.done, []);
    } finally { live.view.dispose(); }
  }
});

test("控制失败在 status 行显示原因，不退出接管视图", async () => {
  const live = launch(snapshot(), 14, undefined, { service: {
    requestPause: () => { throw new Error("暂停失败"); },
    interrupt: async () => { throw new Error("中断失败"); },
    stop: async () => { throw new Error("停止失败"); },
  } });
  await tick();
  try {
    live.view.handleInput("\t");
    live.view.handleInput("T");
    for (const [key, error] of [["p", "暂停失败"], ["x", "中断失败"], ["s", "停止失败"]]) {
      live.view.handleInput(key!);
      if (key === "s") live.view.handleInput("y");
      await tick();
      assert.match(live.view.render(100).join("\n"), new RegExp(error!));
      assert.equal(live.service.get("/root/a").takeover, true);
      assert.deepEqual(live.done, []);
    }
  } finally { live.view.dispose(); }
});

test("中文接管、followUp 和确认提示在窄屏内保持完整行宽", async () => {
  const live = launch(snapshot({ messages: [message("中文任务🙂 English")] }), 12);
  await tick();
  try {
    live.view.handleInput("继续🙂");
    live.view.handleInput("\x14");
    live.view.handleInput("\t");
    live.view.handleInput("T");
    for (const confirm of [false, true]) {
      if (confirm) live.view.handleInput("s");
      for (const width of [1, 20, 40, 100]) {
        const frame = live.view.render(width);
        assert.equal(frame.length, 12);
        for (const line of frame) assert.equal(visibleWidth(line), width);
      }
    }
  } finally { live.view.dispose(); }
});

test("burst updates coalesce renders and disposed/older subscriptions cannot repaint", async () => {
  const live = launch();
  await tick();
  const before = live.renders;
  for (let revision = 1; revision <= 100; revision++)
    live.emit(snapshot({ revision, messages: [message(`revision ${revision}`)] }));
  await tick();
  assert.equal(live.renders, before + 1);
  live.emit(snapshot({ revision: 99, messages: [message("old state")] }));
  assert.match(live.view.render(60).join("\n"), /revision 100/);
  live.view.dispose();
  const stopped = live.renders;
  live.emit(snapshot({ revision: 101 }));
  await tick();
  assert.equal(live.renders, stopped);
});

test("retry ignores old callbacks and close cleans up late async attachment", async () => {
  const callbacks: TranscriptListener[] = [];
  const pending: Array<{
    resolve(value: TranscriptObservation): void;
    reject(error: Error): void;
  }> = [];
  let unsubscribed = 0;
  const service = {
    observeTranscript(_path: string, callback: TranscriptListener) {
      callbacks.push(callback);
      return new Promise<TranscriptObservation>((resolve, reject) =>
        pending.push({ resolve, reject }),
      );
    },
  } as unknown as ThreadService;
  const view = new LiveAgentView(
    { requestRender() {}, terminal: { rows: 10 } },
    theme,
    service,
    "/root/a",
    { scrollTop: 0, follow: true },
    () => {},
  );
  pending[0]!.reject(new Error("attachment failed"));
  await tick();
  assert.match(view.render(100).join("\n"), /连接失败： attachment failed/);
  view.handleInput("\x12"); // Ctrl+R retries without leaving the input.
  pending[1]!.resolve({
    snapshot: snapshot({ messages: [message("retried current")] }),
    unsubscribe() {
      unsubscribed++;
    },
  });
  await tick();
  callbacks[0]!(snapshot({ revision: 100, messages: [message("stale old stream")] }));
  assert.match(view.render(100).join("\n"), /retried current/);
  assert.doesNotMatch(view.render(100).join("\n"), /stale old stream/);
  callbacks[1]!(snapshot({ revision: 1, error: "retry again" }));
  view.handleInput("\t");
  view.handleInput("r");
  assert.equal(unsubscribed, 1);
  view.dispose();
  pending[2]!.resolve({
    snapshot: snapshot(),
    unsubscribe() {
      unsubscribed++;
    },
  });
  await tick();
  assert.equal(unsubscribed, 2);
});

test("观察只读且隐藏输入，滚轮与滚动条保留偏移，接管常驻输入，左键返回列表释放", async () => {
  const live = launch(snapshot({ messages: [message(Array.from({ length: 100 }, (_, i) => `记录 ${i}`).join("\n"))] }), 16);
  await tick();
  let lines = live.view.render(100);
  assert.equal(lines.length, 16);
  assert.doesNotMatch(lines.join("\n"), /引导 >|追加 >/);
  live.view.handleInput("unrequested draft");
  live.view.handleInput("\r");
  assert.equal(live.steers.length, 0);
  const wheel = { type: "wheel", button: "none", wheelDelta: -3, x: 5, y: 5, screenX: 5, screenY: 5,
    width: 100, height: 16, shift: false, alt: false, ctrl: false } as const;
  assert.equal(live.view.handleMouse(wheel)?.handled, true);
  assert.equal(live.viewport.follow, false);
  const top = live.viewport.scrollTop;
  for (const wheelDelta of [NaN, Infinity, 0]) {
    assert.equal(live.view.handleMouse({ ...wheel, wheelDelta })?.handled, true);
    assert.equal(live.viewport.scrollTop, top);
  }
  live.emit(snapshot({ revision: 2, messages: [message(Array.from({ length: 110 }, (_, i) => `记录 ${i}`).join("\n"))] }));
  lines = live.view.render(100);
  assert.equal(live.viewport.scrollTop, top);
  assert.ok(lines.some((line) => /[┃│]/.test(line)));
  live.view.handleMouse({ ...wheel, type: "press", button: "left", x: 99, y: 2 });
  assert.equal(live.viewport.scrollTop, 0);
  live.view.handleMouse({ ...wheel, type: "drag", button: "left", x: 99, y: 14 });
  live.view.handleMouse({ ...wheel, type: "release", button: "left", x: 99, y: 14 });
  assert.equal(live.viewport.follow, true);
  live.view.handleInput("T");
  assert.match(live.view.render(100).join("\n"), /引导 >/);
  live.view.handleInput("\x1b[D");
  assert.deepEqual(live.done, ["back"]);
  assert.deepEqual(live.controls.at(-1), { action: "release", path: "/root/a", notify: true });
  live.view.dispose();
});

test("工具结束和消息落盘在同一帧合并后，紧凑与完整预览仍保留耗时", async () => {
  const messages: AgentMessage[] = [
    { role: "assistant", api: "openai-completions", provider: "test", model: "test", stopReason: "toolUse", timestamp: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "toolCall", id: "timed", name: "bash", arguments: { command: "npm test" } }] },
  ];
  const channel = new TranscriptChannel(() => messages, 0);
  const initial = snapshot({ messages });
  const live = launch(initial, 20);
  const observation = channel.observe((value) => live.emit({ ...value, generation: 1, thread: initial.thread }));
  try {
    await tick();
    channel.accept({ type: "tool_execution_start", toolCallId: "timed", toolName: "bash", args: { command: "npm test" } });
    live.view.render(120);
    channel.accept({ type: "tool_execution_end", toolCallId: "timed", toolName: "bash", durationMs: 1234, isError: false,
      result: { content: [{ type: "text", text: "done" }] } });
    const result: AgentMessage = { role: "toolResult", toolCallId: "timed", toolName: "bash", durationMs: 1234,
      isError: false, content: [{ type: "text", text: "done" }], timestamp: 1 };
    messages.push(result);
    channel.accept({ type: "message_end", message: result });
    channel.accept({ type: "agent_settled", aborted: false });
    assert.equal(channel.observe(() => {}).snapshot.tools.length, 0);
    await tick();
    assert.match(stripTerminalSequences(live.view.render(120).join("\n")), /✓ bash npm test · 1\.2s/);
    live.view.handleInput("t");
    assert.match(stripTerminalSequences(live.view.render(120).join("\n")), /Took 1\.2s/);
  } finally {
    observation.unsubscribe();
    channel.dispose();
  }
});

test("每帧只渲染一次原生正文，ScrollView 不再把整段正文重复渲染", async () => {
  const live = launch(snapshot({ messages: [message("一行正文")] }), 12);
  await tick();
  const original = NativeTranscript.prototype.render;
  let renders = 0;
  NativeTranscript.prototype.render = function (this: NativeTranscript, width: number) {
    renders++;
    return original.call(this, width);
  };
  try {
    live.view.render(80);
    assert.equal(renders, 1);
    live.emit(snapshot({ revision: 1, messages: [message("一行正文"), message("第二行")] }));
    assert.match(live.view.render(80).join("\n"), /第二行/);
    assert.equal(renders, 2);
  } finally {
    NativeTranscript.prototype.render = original;
  }
});

test("紧凑模式工具运行中按 loader 节奏转圈，不依赖 Nerd Font；完成后停表并换成 ✓ 与耗时", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 0 });
  const intervals = t.mock.method(globalThis, "setInterval", globalThis.setInterval);
  const job = (patch: Partial<TranscriptSnapshot["tools"][number]> = {}) => ({ toolCallId: "job", toolName: "bash",
    args: { command: "npm test" }, state: "running" as const, result: { content: [{ type: "text", text: "跑着" }] }, ...patch });
  const live = launch(snapshot({ tools: [job()] }), 12);
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(16);
  const frames = AGENT_LOADERS.ascii.frames;
  const mark = () => stripTerminalSequences(live.view.render(100).join("\n")).match(/(\S) bash npm test/)?.[1];
  assert.equal(mark(), frames[0]);
  assert.ok(intervals.mock.calls.some((call) => call.arguments[1] === AGENT_PROGRESS_INTERVAL), "有工具在跑就起动画定时器");
  const before = live.renders;
  t.mock.timers.tick(AGENT_PROGRESS_INTERVAL);
  t.mock.timers.tick(16);
  assert.ok(live.renders > before, "定时器驱动重绘");
  assert.equal(mark(), frames[1]);
  live.emit(snapshot({ revision: 1, tools: [job({ state: "completed", durationMs: 1234,
    result: { content: [{ type: "text", text: "跑完" }] } })] }));
  t.mock.timers.tick(16);
  assert.match(stripTerminalSequences(live.view.render(100).join("\n")), /✓ bash npm test · 1\.2s/);
  const settled = live.renders;
  t.mock.timers.tick(AGENT_PROGRESS_INTERVAL * 4);
  assert.equal(live.renders, settled, "完成后不再有动画重绘");
});

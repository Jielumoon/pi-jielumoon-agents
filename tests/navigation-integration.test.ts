import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { CustomEditor, SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { setKeybindings, TuiMainScreen, type Terminal } from "@earendil-works/pi-tui";
import piSubagent from "../src/index.ts";
import { markImportOffered } from "../src/prefs/agent-import.ts";
import { DEFAULT_MANAGER_SETTINGS, loadManagerSettings, saveManagerSettings, LOADER_STYLES, type LoaderStyle } from "../src/prefs/settings.ts";
import { AGENT_LOADERS } from "../src/ui/agent-loader.ts";
import { ThreadManager } from "../src/orch/manager.ts";
import type { ThreadOrigin, ThreadView } from "../src/types.ts";
import { AgentNavigationEditor, DECORATED_EDITOR_FACTORY } from "../src/ui/agent-navigation-editor.ts";
import { StatusDialog } from "../src/ui/status-ui.ts";
import { LiveAgentView } from "../src/ui/live-agent-view.ts";
import { DialogMenu } from "../src/ui/dialog.ts";
import { createDialogDriver } from "./helpers/dialogDriver.ts";

class FakeTerminal implements Terminal {
  columns = 80;
  rows = 24;
  kittyProtocolActive = false;
  start() {}
  stop() {}
  async drainInput() {}
  write() {}
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const thread = (state: ThreadView["state"], path = "/root/worker"): ThreadView => ({
  path, parent: "/root", owner: "/root", type: "worker", state,
  task: "Work", status: state, createdAt: 1, updatedAt: 1,
});

async function fixture(
  run: (state: {
    editor(): AgentNavigationEditor | undefined;
    installations(): number;
    widget(): string[];
    command: any;
    ctx: ExtensionContext;
    hooks: Map<string, Function>;
    driver: ReturnType<typeof createDialogDriver>;
    manager(): ThreadManager;
    scopes: ThreadOrigin[];
    status(): string | undefined;
  }) => Promise<void>,
  options: {
    mode?: "tui" | "rpc"; hasUI?: boolean; draft?: string;
    competingEditor?: boolean | Function; reason?: "startup" | "resume";
    threads?: ThreadView[];
    widgetMode?: "full" | "minimal";
    nerdFontIcons?: boolean;
    loaderStyle?: LoaderStyle;
    widgetStyle?: "default" | "jielumoon";
  } = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-agent-navigation-"));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  markImportOffered(cwd);
  saveManagerSettings({
    cwd, agentDir: cwd, includeProject: false, scope: "user",
    settings: {
      ...DEFAULT_MANAGER_SETTINGS,
      widgetStyle: options.widgetStyle ?? "default",
      widgetMode: options.widgetMode ?? DEFAULT_MANAGER_SETTINGS.widgetMode,
      nerdFontIcons: options.nerdFontIcons ?? DEFAULT_MANAGER_SETTINGS.nerdFontIcons,
      loaderStyle: options.loaderStyle ?? DEFAULT_MANAGER_SETTINGS.loaderStyle,
    },
  });
  const list = mock.method(ThreadManager.prototype, "list", () => options.threads ?? []);
  let current: ThreadManager | undefined;
  const scopes: ThreadOrigin[] = [];
  const originalScope = ThreadManager.prototype.scope;
  const scope = mock.method(ThreadManager.prototype, "scope", function (
    this: ThreadManager, caller: string, options?: { origin?: ThreadOrigin },
  ) {
    current = this;
    scopes.push(options?.origin ?? "model");
    return originalScope.call(this, caller, options);
  });
  const hooks = new Map<string, Function>();
  const sessionManager = SessionManager.inMemory(cwd);
  sessionManager.appendMessage({ role: "user", content: "old prompt", timestamp: 1 });
  const keys = new KeybindingsManager();
  setKeybindings(keys);
  const host = new TuiMainScreen(new FakeTerminal());
  const theme = {
    fg: (_color: string, text: string) => text,
    style: (text: string) => text,
    colors: { accent: { kind: "rgb", r: 94, g: 172, b: 211 } },
  };
  const driver = createDialogDriver({ theme: theme as any, rows: 24 });
  driver.onChild = (component) => {
    assert.ok(component instanceof StatusDialog);
    component.handleInput("\x1b");
    return true;
  };
  let editor: AgentNavigationEditor | undefined;
  let installations = 0;
  // Simulates Pi's single editor slot; `true` is an editor without the CustomEditor surface.
  let currentFactory: Function | undefined = typeof options.competingEditor === "function"
    ? options.competingEditor
    : options.competingEditor ? () => ({ focused: false, render: () => ["plain editor"] }) : undefined;
  let widget: { render(width: number): string[]; dispose?(): void } | undefined;
  const statuses = new Map<string, string | undefined>();
  let command: any;
  const pi = {
    getCommands: () => [],
    events: { emit() {}, on() { return () => {}; } },
    on: (event: string, handler: Function) => hooks.set(event, handler),
    registerTool() {},
    registerEntryRenderer() {},
    registerCommand: (_name: string, definition: any) => {
      command = definition;
    },
    appendEntry: (type: string, data: unknown) => sessionManager.appendCustomEntry(type, data),
    sendMessage() {},
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd, sessionManager,
    hasUI: options.hasUI ?? true,
    mode: options.mode ?? "tui",
    isProjectTrusted: () => false,
    ui: {
      theme,
      setStatus: (key: string, value: string | undefined) => statuses.set(key, value),
      setWidget(_key: string, factory: Function | undefined) {
        widget?.dispose?.();
        widget = factory?.(host, theme);
      },
      notify() {}, custom: driver.custom,
      getEditorText: () => options.draft ?? "",
      getEditorComponent: () => currentFactory,
      setEditorComponent(factory: Function) {
        installations++;
        currentFactory = factory;
        editor = factory(host, {
          borderColor: (text: string) => text,
          selectList: {
            selectedPrefix: (text: string) => text,
            selectedText: (text: string) => text,
            description: (text: string) => text,
            scrollInfo: (text: string) => text,
            noMatch: (text: string) => text,
          },
        }, keys);
        editor!.focused = true;
        editor!.render(80);
      },
    },
  } as unknown as ExtensionContext;
  try {
    piSubagent(pi);
    await hooks.get("session_start")!({ reason: options.reason ?? "resume" }, ctx);
    await run({ editor: () => editor, installations: () => installations,
      widget: () => widget?.render(120) ?? [], command, ctx, hooks, driver,
      manager: () => { assert.ok(current); return current; }, scopes,
      status: () => statuses.get("jielumoon-agents") });
  } finally {
    await hooks.get("session_shutdown")?.({}, ctx);
    widget?.dispose?.();
    list.mock.restore();
    scope.mock.restore();
    host.stop();
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldDir;
    rmSync(cwd, { recursive: true, force: true });
  }
}

function retainForView(manager: ThreadManager, threads: ThreadView[]) {
  manager.restore(threads.map((view) => ({
    view, definition: { name: "worker", description: "测试", systemPrompt: "测试线程" }, inherited: [],
  })));
  // 只替换 transcript 附着，接管锁和释放事件仍走真实 manager。
  return mock.method(manager, "observeTranscript", async (_caller: string, path: string) => ({
    snapshot: { revision: 0, generation: 1, messages: [], assistant: null, tools: [], inheritedCount: 0, thread: manager.get(path) },
    unsubscribe() {},
  }));
}

test("attach 补全并直接观察，UI 输入带 user 来源且 Esc 回树", async () => {
  const rows = [thread("paused")];
  await fixture(async ({ command, ctx, driver, manager, scopes }) => {
    assert.ok(command.getArgumentCompletions("att").some((item: any) => item.value === "attach"));
    assert.deepEqual(command.getArgumentCompletions("attach work"),
      [{ value: "attach /root/worker", label: "/root/worker" }]);
    await command.handler("tree", ctx);
    const current = manager();
    const observation = retainForView(current, rows);
    const steering = mock.method(current, "steer", async () => current.get(rows[0]!.path));
    const sessionId = ctx.sessionManager.getSessionId();
    const mounted: string[] = [];
    driver.onChild = async (component) => {
      if (component instanceof LiveAgentView) {
        mounted.push("view");
        component.handleInput("T");
        component.handleInput("\t");
        component.handleInput("继续任务");
        component.handleInput("\x14");
        component.handleInput("\r");
        await new Promise<void>((resolve) => setImmediate(resolve));
        component.handleInput("\t");
        assert.equal(current.get(rows[0]!.path).takeover, true);
        component.handleInput("\x1b");
      } else {
        assert.ok(component instanceof StatusDialog);
        mounted.push("tree");
        component.handleInput("\x1b");
      }
      return true;
    };
    try {
      await command.handler("attach /root/worker", ctx);
      assert.deepEqual(mounted, ["view", "tree"]);
      assert.equal(scopes.at(-1), "user");
      assert.deepEqual(steering.mock.calls[0]!.arguments,
        ["/root", "/root/worker", "继续任务", undefined, "followUp", "user"]);
      assert.equal(current.get(rows[0]!.path).takeover, undefined);
      assert.equal(ctx.sessionManager.getSessionId(), sessionId);
      assert.equal(ctx.sessionManager.getEntries().filter((entry) =>
        entry.type === "custom" && JSON.stringify(entry.data).includes("用户已退出接管")).length, 1);
    } finally { steering.mock.restore(); observation.mock.restore(); }
  }, { threads: rows });
});

test("无路径 attach 使用分页菜单选线程，取消和无效路径不挂载视图", async () => {
  const rows = [thread("paused"), ...Array.from({ length: 11 }, (_, i) => thread("paused", `/root/worker-${i}`))];
  await fixture(async ({ command, ctx, driver, manager }) => {
    await command.handler("tree", ctx);
    const observation = retainForView(manager(), rows);
    const messages: string[] = [];
    const notices = mock.method(ctx.ui, "notify", (message: string) => { messages.push(message); });
    const mounted: string[] = [];
    let cancel = false;
    driver.onChild = (component) => {
      if (component instanceof DialogMenu) {
        mounted.push("picker");
        assert.equal(component.rows.length, 12);
        if (cancel) component.handleInput("\x1b");
        else {
          component.render(80);
          component.handleInput("\x1b[6~");
          component.handleInput("\x1b[H");
          component.handleInput("\r");
        }
      } else {
        assert.ok(component instanceof LiveAgentView);
        mounted.push("view");
        component.handleInput("\x11");
      }
      return true;
    };
    try {
      await command.handler("attach", ctx);
      assert.deepEqual(mounted, ["picker", "view"]);
      cancel = true;
      await command.handler("attach", ctx);
      assert.deepEqual(mounted, ["picker", "view", "picker"]);
      await command.handler("attach /root", ctx);
      await command.handler("attach /missing", ctx);
      assert.equal(mounted.length, 3);
      assert.match(messages.join("\n"), /not a subagent/);
      assert.match(messages.join("\n"), /Unknown thread/);
    } finally { notices.mock.restore(); observation.mock.restore(); }
  }, { threads: rows });
});

test("shutdown 和 switch/tree/fork 外部关闭静默清锁，不通知父线程", async () => {
  for (const event of ["session_before_switch", "session_before_tree", "session_before_fork", "session_shutdown"]) {
    const rows = [thread("paused")];
    await fixture(async ({ command, ctx, driver, manager, hooks }) => {
      await command.handler("tree", ctx);
      const current = manager();
      const observation = retainForView(current, rows);
      const release = mock.method(current, "releaseTakeover", current.releaseTakeover);
      driver.onChild = async (component) => {
        assert.ok(component instanceof LiveAgentView);
        component.handleInput("\t");
        component.handleInput("T");
        assert.equal(current.get(rows[0]!.path).takeover, true);
        await hooks.get(event)!({}, ctx);
        return true;
      };
      try {
        await command.handler("attach /root/worker", ctx);
        assert.equal(current.get(rows[0]!.path).takeover, undefined);
        assert.equal(release.mock.calls.length, 1);
        assert.deepEqual(release.mock.calls[0]!.arguments, ["/root", "/root/worker", { notify: false }]);
        assert.equal(ctx.sessionManager.getEntries().some((entry) =>
          entry.type === "custom" && JSON.stringify(entry.data).includes("用户已退出接管")), false);
      } finally { release.mock.restore(); observation.mock.restore(); }
    }, { threads: rows });
  }
});

test("root passes the persisted loader family to widgets, tree command and browser gesture", async () => {
  const icon = "\uf121";
  for (const loaderStyle of LOADER_STYLES) {
    await fixture(async ({ widget, command, ctx, driver, editor }) => {
      // The test clock may advance between surfaces; accept any frame from this family.
      const hasLabel = (text: string) => AGENT_LOADERS[loaderStyle].frames.some((glyph) => text.includes(`${glyph} ${icon} worker`));
      assert.ok(hasLabel(widget().join("\n")), `widget family ${loaderStyle}`);
      driver.onChild = (component) => {
        assert.ok(component instanceof StatusDialog);
        assert.ok(hasLabel(component.render(120).join("\n")), `browser family ${loaderStyle}`);
        component.handleInput("\x1b");
        return true;
      };
      await command.handler("tree", ctx);
      const main = editor()!;
      main.setText("");
      main.handleInput("\x1b[H");
      main.handleInput("\x1b[D");
      await settle();
      assert.equal(driver.stats.outerOpens, 2);
    }, { threads: [{ ...thread("running"), icon }], loaderStyle, nerdFontIcons: true });
  }
});

test("root installs the public editor and command/gesture use the same tree without changing draft", async () => {
  await fixture(async ({ editor, command, ctx, driver }) => {
    const main = editor()!;
    main.setText("unfinished\ndraft");
    main.handleInput("\x1b[A");
    main.handleInput("\x1b[H");
    const cursor = main.getCursor();
    main.handleInput("\x1b[D");
    await settle();
    assert.equal(driver.stats.outerOpens, 1);
    assert.equal(driver.stats.outerCompletions, 1);
    assert.equal(main.getText(), "unfinished\ndraft");
    assert.deepEqual(main.getCursor(), cursor);
    await command.handler("tree", ctx);
    assert.equal(driver.stats.outerOpens, 2);
    main.setText("");
    main.handleInput("\x1b[A");
    assert.equal(main.getText(), "old prompt", "resumed session history is hydrated");
  }, { threads: [thread("running")] });
});

test("startup lets the host hydrate prompt history exactly once", async () => {
  await fixture(async ({ editor }) => {
    const main = editor()!;
    main.handleInput("\x1b[A");
    assert.equal(main.getText(), "");
    main.addToHistory("old prompt"); // renderInitialMessages runs after session_start.
    main.handleInput("\x1b[A");
    assert.equal(main.getText(), "old prompt");
  }, { reason: "startup" });
});

test("session tree does not reinstall the editor and root shutdown cancels queued navigation", async () => {
  await fixture(async ({ editor, installations, hooks, ctx, driver }) => {
    const main = editor()!;
    main.setText("preserved draft");
    await hooks.get("session_tree")!({}, ctx);
    assert.equal(installations(), 1);
    assert.equal(editor(), main);
    assert.equal(main.getText(), "preserved draft");
    main.handleInput("\x1b[H");
    main.handleInput("\x1b[D");
    await hooks.get("session_shutdown")!({}, ctx);
    await settle();
    assert.equal(driver.stats.outerOpens, 0);
  }, { threads: [thread("running")] });
});

test("Left always opens the panel, even with no agents or only settled ones; the tree command stays available", async () => {
  const threads: ThreadView[] = [];
  await fixture(async ({ editor, command, ctx, driver }) => {
    const main = editor()!;
    for (const text of ["", "unfinished draft"]) {
      main.setText(text);
      main.handleInput("\x1b[H");
      const cursor = main.getCursor();
      const cases = [
        [], [thread("running", "/root")],
        ...(["paused", "completed", "failed", "stopped", "starting", "running"] as const).map((state) => [thread(state)]),
        [thread("completed"), thread("running", "/independent")],
      ];
      for (const listed of cases) {
        threads.splice(0, threads.length, ...listed);
        const opens = driver.stats.outerOpens;
        main.handleInput("\x1b[D");
        await settle();
        assert.equal(driver.stats.outerOpens, opens + 1, JSON.stringify(listed));
        assert.equal(main.getText(), text);
        assert.deepEqual(main.getCursor(), cursor);
        await command.handler("tree", ctx);
        assert.equal(driver.stats.outerOpens, opens + 2, "explicit command still opens");
      }
    }
    // A child settling between dispatch and the deferred open no longer cancels it.
    threads.splice(0, threads.length, thread("running"));
    const opens = driver.stats.outerOpens;
    main.handleInput("\x1b[D");
    threads[0]!.state = "completed";
    await settle();
    assert.equal(driver.stats.outerOpens, opens + 1);
  }, { threads });
});

test("空列表左键往返保留草稿，返回主编辑器后 tree 命令独立挂载", async () => {
  await fixture(async ({ editor, command, ctx, driver }) => {
    let panel: StatusDialog | undefined;
    driver.onChild = (component) => {
      assert.ok(component instanceof StatusDialog);
      panel = component;
      assert.match(component.render(100).join("\n"), /任务中心[\s\S]*没有匹配的任务/);
      return true;
    };
    const main = editor()!;
    main.setText("未提交草稿");
    main.handleInput("\x1b[H");
    const cursor = main.getCursor();
    main.handleInput("\x1b[D");
    await settle();
    assert.equal(driver.stats.outerOpens, 1);
    assert.equal(driver.stats.outerCompletions, 0);
    panel!.handleInput("\x1b");
    await settle();
    assert.equal(driver.stats.outerCompletions, 1);
    assert.equal(main.getText(), "未提交草稿");
    assert.deepEqual(main.getCursor(), cursor);
    main.handleInput("前缀");
    assert.equal(main.getText(), "前缀未提交草稿");
    const opened = command.handler("tree", ctx);
    await settle();
    assert.equal(driver.stats.outerOpens, 2);
    panel!.handleInput("\x1b");
    await opened;
    assert.equal(driver.stats.outerCompletions, 2);
    assert.equal(main.getText(), "前缀未提交草稿");
  }, { threads: [] });
});

for (const widgetMode of ["full", "minimal"] as const) {
  test(`${widgetMode} widget keeps old settled agents hidden until explicitly resumed`, async () => {
    const threads = [
      thread("completed", "/root/old"),
      thread("failed", "/root/failed"),
      thread("stopped", "/root/stopped"),
      thread("paused", "/root/paused"),
      thread("running", "/root/live"),
      thread("starting", "/root/starting"),
    ];
    await fixture(async ({ widget, hooks, ctx, command }) => {
      await hooks.get("agent_start")!({}, ctx);
      assert.doesNotMatch(widget().join("\n"), /completed|failed|stopped|1 paused|\/root\/old/);
      if (widgetMode === "full") {
        assert.match(widget().join("\n"), /\/root\/live/);
        assert.match(widget().join("\n"), /\/root\/starting/);
      } else assert.match(widget()[0]!, /2 running/);

      // Repeated model turns and settings refreshes must not expose historical agents.
      await command.handler("reload", ctx);
      await hooks.get("agent_end")!({}, ctx);
      await hooks.get("agent_start")!({}, ctx);
      assert.doesNotMatch(widget().join("\n"), /completed|failed|stopped|1 paused|\/root\/old/);

      // Simulate the starting-state change emitted when agent_steer resumes /root/old.
      threads[0]!.state = "starting";
      await command.handler("reload", ctx);
      if (widgetMode === "full") assert.match(widget().join("\n"), /\/root\/old/);
      else assert.match(widget()[0]!, /3 running/);
      threads[0]!.state = "completed";
      threads[4]!.state = "completed";
      threads[5]!.state = "completed";
      await hooks.get("agent_end")!({}, ctx);
      assert.match(widget()[0]!, /0 running, \+ 3 completed/);
      assert.doesNotMatch(widget()[0]!, /failed|stopped|paused/);

      // All settled: even the minimal status line disappears on the next task.
      await hooks.get("agent_start")!({}, ctx);
      assert.deepEqual(widget(), []);
      await command.handler("tree", ctx);
      assert.deepEqual(widget(), []);
      threads.push(thread("running", "/root/new"));
      await command.handler("reload", ctx);
      if (widgetMode === "full") assert.match(widget().join("\n"), /\/root\/new/);
      else assert.match(widget()[0]!, /1 running/);
      assert.doesNotMatch(widget().join("\n"), /completed|failed|stopped|1 paused|\/root\/old/);
    }, { threads, widgetMode });
  });
}

test("Right collapses for this session only, preserves Left entry and never saves preferences", async () => {
  const threads = [thread("running"), thread("paused", "/root/paused")];
  await fixture(async ({ editor, widget, hooks, ctx }) => {
    const settingsFile = join(ctx.cwd, "subagent-manager", "settings.json");
    const configuredMode = () => loadManagerSettings({
      cwd: ctx.cwd, agentDir: ctx.cwd, includeProject: false,
    }).settings.widgetMode;
    // fixture 已写入显式 widgetStyle=default；“不保存偏好”即文件内容保持不变。
    const savedSettings = readFileSync(settingsFile, "utf8");
    const main = editor()!;
    assert.ok(widget().length > 1);
    main.handleInput("\x1b[C");
    await settle();
    assert.equal(widget().length, 1);
    assert.match(widget()[0]!, /1 running.*1 paused/);
    assert.equal(configuredMode(), "full");
    assert.equal(readFileSync(settingsFile, "utf8"), savedSettings);

    await hooks.get("agent_start")!({}, ctx);
    await hooks.get("session_tree")!({}, ctx);
    assert.equal(widget().length, 1, "refresh, new turns and tree rebuilds preserve collapse");
    assert.doesNotMatch(widget()[0]!, /paused/, "old paused agents stay hidden");

    threads[0]!.state = "completed";
    await hooks.get("agent_end")!({}, ctx);
    assert.equal(widget().length, 1);
    threads[0]!.state = "running";
    await hooks.get("agent_start")!({}, ctx);
    assert.equal(widget().length, 1, "resuming an agent keeps the override");

    await hooks.get("session_start")!({ reason: "resume" }, ctx);
    assert.ok(widget().length > 1, "replacing the session restores the configured full mode");
    assert.equal(configuredMode(), "full");
    assert.equal(readFileSync(settingsFile, "utf8"), savedSettings);
  }, { threads });
});

const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";

test("full setting walks tree ← full ← minimal with Left/Right, one step at a time", async () => {
  const threads = [thread("running"), thread("paused", "/root/paused")];
  await fixture(async ({ editor, widget, driver }) => {
    const main = editor()!;
    // 任务中心 Right 进入预览，Esc 才返回主对话。
    driver.onChild = (component) => {
      component.handleInput("\x1b");
      return true;
    };
    const full = widget().length;
    assert.ok(full > 1);

    main.handleInput(RIGHT); // full → minimal
    await settle();
    assert.equal(widget().length, 1);
    assert.match(widget()[0]!, /← expand/, "collapsed line advertises the next Left step");
    assert.equal(driver.stats.outerOpens, 0);

    main.handleInput(RIGHT); // minimal is the right boundary
    await settle();
    assert.equal(widget().length, 1);

    main.handleInput(LEFT); // minimal → full, not straight to the tree
    await settle();
    assert.equal(widget().length, full);
    assert.equal(driver.stats.outerOpens, 0);

    main.handleInput(LEFT); // full → tree
    await settle();
    assert.equal(driver.stats.outerOpens, 1);
    assert.equal(widget().length, full, "tree → full returns to the full widget");

    main.handleInput(RIGHT);
    await settle();
    main.handleInput(LEFT);
    await settle();
    assert.equal(widget().length, full);
    main.handleInput(LEFT);
    await settle();
    assert.equal(driver.stats.outerOpens, 2, "the full cycle repeats");
  }, { threads });
});

test("直接打开任务中心不会改变既有 widget 收起状态", async () => {
  const threads = [thread("running")];
  await fixture(async ({ editor, widget, command, ctx, driver }) => {
    driver.onChild = (component) => {
      component.handleInput("\x1b");
      return true;
    };
    editor()!.handleInput(RIGHT);
    await settle();
    assert.equal(widget().length, 1);
    await command.handler("tree", ctx);
    assert.equal(driver.stats.outerOpens, 1);
    assert.equal(widget().length, 1);
  }, { threads });
});

test("minimal setting walks tree ← minimal directly and never expands", async () => {
  const threads = [thread("running")];
  await fixture(async ({ editor, widget, driver }) => {
    const main = editor()!;
    driver.onChild = (component) => {
      component.handleInput("\x1b");
      return true;
    };
    const before = widget();
    assert.equal(before.length, 1);
    assert.match(before[0]!, /← browser/);
    main.handleInput(RIGHT); // already at the right boundary
    await settle();
    assert.deepEqual(widget(), before);
    assert.equal(driver.stats.outerOpens, 0);
    main.handleInput(LEFT); // minimal → tree
    await settle();
    assert.equal(driver.stats.outerOpens, 1);
    assert.deepEqual(widget(), before, "tree → minimal");
    main.handleInput(LEFT);
    await settle();
    assert.equal(driver.stats.outerOpens, 2);
  }, { threads, widgetMode: "minimal" });
});

test("Right can collapse settled previews, but is harmless with no agents or minimal settings", async () => {
  await fixture(async ({ editor, widget }) => {
    assert.ok(widget().length > 1);
    editor()!.handleInput("\x1b[C");
    await settle();
    assert.equal(widget().length, 1);
  }, { threads: [thread("completed")] });
  for (const options of [
    { threads: [] },
    { threads: [thread("running")], widgetMode: "minimal" as const },
  ]) {
    await fixture(async ({ editor, widget, hooks, ctx }) => {
      const before = widget();
      editor()!.handleInput("\x1b[C");
      await settle();
      assert.deepEqual(widget(), before);
      await hooks.get("session_start")!({ reason: "resume" }, ctx);
      assert.deepEqual(widget(), before);
    }, options);
  }
});

test("jielumoon 风格：→ 在收起和展开之间切换，收起时只留状态行", async () => {
  const threads = [thread("running"), thread("paused", "/root/held")];
  await fixture(async ({ editor, widget, hooks, ctx, status }) => {
    const main = editor()!;
    const expanded = widget();
    assert.match(expanded[0]!, /子代理 主线程/);
    assert.ok(expanded.length > 1);
    assert.equal(status(), "子代理 1 运行中 · 1 暂停 · ← agents");

    main.handleInput("\x1b[C");
    await settle();
    assert.deepEqual(widget(), [], "收起即移除 widget");
    assert.equal(status(), "子代理 1 运行中 · 1 暂停 · ← agents", "状态行保留");
    await hooks.get("session_tree")!({}, ctx);
    assert.deepEqual(widget(), [], "刷新保持收起");

    main.handleInput("\x1b[C");
    await settle();
    assert.deepEqual(widget(), expanded, "再按 → 展开");

    // 新一轮不隐藏暂停线程；全部结束后 widget 清空，状态行只留入口。
    await hooks.get("agent_start")!({}, ctx);
    assert.match(widget().join("\n"), /held/);
    threads[0]!.state = "completed";
    threads[1]!.state = "stopped";
    await hooks.get("agent_end")!({}, ctx);
    assert.deepEqual(widget(), []);
    assert.equal(status(), "← agents");
  }, { threads, widgetStyle: "jielumoon" });
});

test("jielumoon 风格：没有活跃线程时 → 不切换，交还编辑器", async () => {
  const threads = [thread("completed")];
  await fixture(async ({ editor, widget, status, hooks, ctx }) => {
    assert.deepEqual(widget(), []);
    assert.equal(status(), "← agents");
    editor()!.handleInput("\x1b[C");
    await settle();
    assert.deepEqual(widget(), []);
    // 没有被误切到收起：线程重新运行时 widget 直接出现。
    threads[0]!.state = "running";
    await hooks.get("agent_start")!({}, ctx);
    assert.ok(widget().length > 1, widget().join("\n"));
  }, { threads, widgetStyle: "jielumoon" });
});

test("root shutdown cancels queued collapse", async () => {
  await fixture(async ({ editor, widget, hooks, ctx }) => {
    editor()!.handleInput("\x1b[C");
    await hooks.get("session_shutdown")!({}, ctx);
    await settle();
    assert.deepEqual(widget(), []);
  }, { threads: [thread("running")] });
});

test("non-TUI contexts and drafts leave the editor slot untouched; non-CustomEditor editors are kept as is", async () => {
  for (const options of [
    { mode: "rpc" as const }, { hasUI: false },
    { draft: "existing draft" }, { competingEditor: true },
  ]) {
    await fixture(async ({ installations, command, ctx, driver, editor }) => {
      if (options.competingEditor) {
        // Re-installed through our factory, but the plain editor is returned untouched.
        assert.equal(installations(), 1);
        const plain = editor() as unknown as Record<string, unknown>;
        assert.deepEqual(Object.keys(plain).sort(), ["focused", "render"]);
        assert.deepEqual((plain.render as () => string[])(), ["plain editor"]);
      } else assert.equal(installations(), 0);
      if (options.mode === undefined && options.hasUI !== false) {
        await command.handler("tree", ctx);
        assert.equal(driver.stats.outerOpens, 1, "existing editors retain command navigation");
      }
    }, options);
  }
});

/** Mirrors pi-jielumoon's SakuraEditor: a CustomEditor subclass that only reframes render(). */
class FramedEditor extends CustomEditor {
  static built = 0;
  dispatched: string[] = [];
  constructor(tui: any, theme: any, keys: any) {
    super(tui, theme, keys, { paddingX: 0 });
    FramedEditor.built++;
  }
  override render(width: number): string[] {
    return ["╭框╮", ...super.render(Math.max(1, width - 2)).map((line) => `│${line}`)];
  }
}
// Counts stock dispatches without overriding handleInput on the subclass itself.
const stockHandleInput = CustomEditor.prototype.handleInput;

test("已有 CustomEditor（类 Sakura 外框）时装饰而非替换：保留渲染与输入，边界左右键生效", async () => {
  FramedEditor.built = 0;
  const original = (tui: any, theme: any, keys: any) => new FramedEditor(tui, theme, keys);
  const spy = mock.method(CustomEditor.prototype, "handleInput", function (this: FramedEditor, data: string) {
    this.dispatched?.push(data);
    return stockHandleInput.call(this, data);
  });
  try {
    await fixture(async ({ editor, driver, widget, installations, ctx, hooks }) => {
      assert.equal(installations(), 1);
      const main = editor() as unknown as FramedEditor;
      assert.ok(main instanceof FramedEditor, "the other extension's editor instance is kept");
      assert.equal(main.render(40)[0], "╭框╮", "its rendering is untouched");
      assert.ok(Object.hasOwn(main, "handleInput"), "only this instance's handleInput is wrapped");
      const installed = ctx.ui.getEditorComponent() as any;
      assert.equal(installed[DECORATED_EDITOR_FACTORY], original, "wrapper exposes the decorated factory");

      main.handleInput("\x1b[D");
      await settle();
      assert.equal(driver.stats.outerOpens, 1, "Left at the draft start opens the tree");
      assert.deepEqual(main.dispatched, ["\x1b[D"], "exactly one stock dispatch per key");

      main.handleInput("ab");
      assert.equal(main.getText(), "ab", "typing still reaches the decorated editor");
      main.handleInput("\x1b[D");
      await settle();
      assert.equal(driver.stats.outerOpens, 1, "Left inside the draft only moves the cursor");
      assert.deepEqual(main.getCursor(), { line: 0, col: 1 });
      const full = widget().length;
      assert.ok(full > 1);
      main.handleInput("\x1b[C");
      await settle();
      assert.equal(widget().length, full, "Right that moves the cursor does not collapse");
      main.handleInput("\x1b[C");
      await settle();
      assert.equal(widget().length, 1, "Right at the draft end collapses the widget");

      // Bracketed paste never triggers navigation, even when it leaves the cursor at a boundary.
      main.setText("");
      main.handleInput("\x1b[200~\x1b[D\x1b[201~");
      await settle();
      assert.equal(driver.stats.outerOpens, 1, "paste is excluded");

      await hooks.get("session_shutdown")!({}, ctx);
      assert.equal(Object.hasOwn(main, "handleInput"), false, "shutdown unwraps the instance");
    }, { competingEditor: original, threads: [thread("running")] });
  } finally {
    spy.mock.restore();
  }
});

test("会话重新安装时包装原始工厂而非自己的包装，不会叠加两层导航", async () => {
  FramedEditor.built = 0;
  const original = (tui: any, theme: any, keys: any) => new FramedEditor(tui, theme, keys);
  await fixture(async ({ editor, driver, installations, ctx, hooks }) => {
    const first = editor() as unknown as FramedEditor;
    const wrapper = ctx.ui.getEditorComponent();
    // Same extension instance, slot still holds our wrapper (e.g. a replacement session_start).
    await hooks.get("session_start")!({ reason: "resume" }, ctx);
    assert.equal(installations(), 2);
    assert.equal(FramedEditor.built, 2, "the original factory builds each editor exactly once");
    const second = editor() as unknown as FramedEditor;
    assert.notEqual(second, first);
    assert.notEqual(ctx.ui.getEditorComponent(), wrapper);
    assert.equal((ctx.ui.getEditorComponent() as any)[DECORATED_EDITOR_FACTORY], original);
    second.handleInput("\x1b[D");
    await settle();
    assert.equal(driver.stats.outerOpens, 1, "one navigation layer, one tree");
    first.handleInput("\x1b[D");
    await settle();
    assert.equal(driver.stats.outerOpens, 1, "the replaced instance no longer navigates");
  }, { competingEditor: original, threads: [thread("running")] });
});

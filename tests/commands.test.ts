import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, rgbColor } from "@earendil-works/pi-tui";
import { AGENT_COLORS } from "../src/prefs/config.ts";
import { createEventBus, type EventBus } from "@earendil-works/pi-coding-agent";
import piSubagent from "../src/index.ts";
import { DEFAULT_MANAGER_SETTINGS, loadManagerSettings } from "../src/prefs/settings.ts";
import { subagentPrompt } from "../src/orch/prompt.ts";
import {
  IMPORT_REQUEST_PREFIX,
  importWasOffered,
  markImportOffered,
} from "../src/prefs/agent-import.ts";
import { createDialogDriver } from "./helpers/dialogDriver.ts";
import { THREAD_STATUS_KEY } from "../src/ui/ui.ts";

async function withCommands(
  body: (fixture: {
    command: any;
    ctx: ExtensionCommandContext;
    hooks: Map<string, Function>;
    renders: string[][];
    replies: (string | undefined)[];
    cwd: string;
    notifications: string[];
    tools: Map<string, any>;
    widgets: unknown[];
    events: EventBus;
    entryRenderers: Map<string, Function>;
  }) => Promise<void>,
  options: { initialMode?: "off" | "orchestration"; widgetStyle?: "default" | "jielumoon" } = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-agents-command-"));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  if (options.initialMode || options.widgetStyle) {
    mkdirSync(join(cwd, "subagent-manager"), { recursive: true });
    writeFileSync(join(cwd, "subagent-manager", "settings.json"), JSON.stringify({
      ...(options.initialMode ? { subagentMode: options.initialMode } : {}),
      ...(options.widgetStyle ? { widgetStyle: options.widgetStyle } : {}),
    }));
  }
  if (!options.initialMode) markImportOffered(cwd); // Enabled command tests do not scan external agent directories.
  const sessionManager = SessionManager.inMemory(cwd);
  const hooks = new Map<string, Function>();
  const renders: string[][] = [];
  const replies: (string | undefined)[] = [];
  const notifications: string[] = [];
  const widgets: unknown[] = [];
  const driver = createDialogDriver({
    theme: {
      fg: (_token: string, text: string) => text,
      colors: Object.fromEntries(AGENT_COLORS.map((color) => [color, rgbColor(238, 238, 238)])),
      style: (text: string) => text,
    } as unknown as Theme,
    width: 100,
    choices: replies,
    unified: true,
    onOpen(options) {
      assert.equal((options as { overlay?: boolean } | undefined)?.overlay, true);
    },
    onFrame(_component, lines) {
      renders.push(lines);
    },
  });
  let command: any;
  const tools = new Map<string, any>();
  const events = createEventBus();
  const entryRenderers = new Map<string, Function>();
  const pi = {
    getCommands: () => [],
    registerEntryRenderer: (type: string, renderer: Function) => entryRenderers.set(type, renderer),
    events,
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand: (name: string, definition: any) => {
      assert.equal(name, "agents");
      command = definition;
    },
    on: (name: string, handler: Function) => hooks.set(name, handler),
    appendEntry: (type: string, data: unknown) => sessionManager.appendCustomEntry(type, data),
    sendMessage() {},
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd,
    sessionManager,
    hasUI: true,
    mode: "tui",
    isProjectTrusted: () => false,
    ui: {
      theme: driver.theme,
      setStatus() {},
      setWidget(_key: string, widget: unknown) {
        widgets.push(widget);
      },
      notify: (text: string) => notifications.push(text),
      custom: driver.custom,
    },
  } as unknown as ExtensionCommandContext;
  try {
    piSubagent(pi);
    await hooks.get("session_start")!({}, ctx);
    await body({
      command,
      ctx,
      hooks,
      renders,
      replies,
      cwd,
      notifications,
      tools,
      widgets,
      events,
      entryRenderers,
    });
  } finally {
    await hooks.get("session_shutdown")?.({}, ctx);
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldDir;
    rmSync(cwd, { recursive: true, force: true });
  }
}

const SUBCOMMANDS = ["tree", "attach", "settings", "types", "import", "reload", "reap"].map((value) => ({
  value,
  label: value,
}));

function seedThreads(ctx: ExtensionCommandContext, paths: string[], states: Record<string, string> = {}, sessionFiles: Record<string, string> = {}) {
  (ctx.sessionManager as SessionManager).appendCustomEntry("pi-subagent:registry:v1", {
    version: 1,
    rootSessionId: ctx.sessionManager.getSessionId(),
    threads: paths.map((path) => ({
      view: {
        path,
        parent: path.slice(0, path.lastIndexOf("/")) || null,
        owner: path.slice(0, path.lastIndexOf("/")) || "/root",
        type: "worker",
        state: states[path] ?? "completed",
        task: "task",
        status: "done",
        createdAt: 1,
        ...(sessionFiles[path] ? { sessionFile: sessionFiles[path] } : {}),
      },
      definition: { name: "worker", description: "test", systemPrompt: "child prompt" },
      inherited: [],
    })),
  });
}

test("agents command defaults to settings and saved settings persist and reach the system prompt", async () => {
  await withCommands(async ({ command, ctx, hooks, renders, replies, cwd }) => {
    replies.push("maxLevels", "5", "modelSelection", "pick-first-available", "save");
    await command.handler("", ctx);
    assert.match(renders[0]!.join("\n"), /Agents settings/);
    const { settings } = loadManagerSettings({ cwd, agentDir: cwd, includeProject: false });
    assert.equal(settings.maxLevels, 5);
    assert.equal(settings.modelSelection, "pick-first-available");
    const result = await hooks.get("before_agent_start")!(
      { prompt: "User request", systemPrompt: "Main" },
      ctx,
    );
    assert.equal(result.systemPrompt, `Main\n\n${subagentPrompt(settings)}`);
  });
});

test("自定义消息启动没有 prompt，仍注入提示且不误确认导入", async () => {
  await withCommands(async ({ hooks, ctx, cwd }) => {
    rmSync(join(cwd, "subagent-manager", ".import-offered"));
    const result = await hooks.get("before_agent_start")!({
      type: "before_agent_start",
      messageType: "custom",
      message: {
        role: "custom", customType: "subagent-summary", display: false,
        content: `${IMPORT_REQUEST_PREFIX}子线程完成通知`, timestamp: 0,
      },
      systemPrompt: "Main",
    }, ctx);
    assert.equal(result.systemPrompt, `Main\n\n${subagentPrompt(DEFAULT_MANAGER_SETTINGS)}`);
    assert.equal(importWasOffered(cwd), false);
  });
});

test("root turn lifecycle collapses the settled preview without losing the agent tree", async () => {
  await withCommands(async ({ command, ctx, hooks, widgets, renders }) => {
    await hooks.get("agent_start")!({}, ctx);
    seedThreads(ctx, ["/root/done"]);
    await hooks.get("session_tree")!({}, ctx);
    const preview = () => {
      if (widgets.at(-1) === undefined) return [];
      const component = (widgets.at(-1) as Function)({ requestRender() {} });
      const lines = component.render(100) as string[];
      component.dispose();
      return lines;
    };
    assert.match(preview().join("\n"), /Agents[\s\S]*\/root\/done/);
    await hooks.get("agent_end")!({}, ctx);
    assert.equal(preview().length, 1);
    assert.match(preview()[0]!, /0 running, \+ 1 completed/);

    await command.handler("tree", ctx);
    assert.ok(renders.some((lines) => lines.join("\n").includes("/root/done")));
    assert.equal(preview().length, 1);

    await hooks.get("agent_start")!({}, ctx);
    assert.deepEqual(preview(), [], "new tasks do not display retained completions");
    await command.handler("tree", ctx);
    assert.ok(renders.at(-1)!.join("\n").includes("/root/done"));
    assert.deepEqual(preview(), [], "manual inspection does not revive agents");
    await hooks.get("agent_end")!({}, ctx);
    assert.deepEqual(preview(), []);
    await hooks.get("session_tree")!({}, ctx);
    assert.deepEqual(preview(), [], "tree rebuilds do not revive hidden agents");
    // A replacement session must not inherit the previous root turn's UI state.
    await hooks.get("session_start")!({ reason: "resume" }, ctx);
    assert.match(preview().join("\n"), /Agents/);
  }, { widgetStyle: "default" }); // 上游默认风格的回归；jielumoon 版见下一条。
});

test("未配置时默认 jielumoon：只剩已完成线程时不显示 widget、状态行只留入口，有暂停线程时连同兄弟显示，关闭时清理", async () => {
  await withCommands(async ({ ctx, hooks, widgets }) => {
    const statuses = new Map<string, string>();
    (ctx.ui as { setStatus(key: string, value: string | undefined): void }).setStatus = (key, value) => {
      if (value === undefined) statuses.delete(key);
      else statuses.set(key, value);
    };
    await hooks.get("agent_start")!({}, ctx);
    seedThreads(ctx, ["/root/done"]);
    await hooks.get("session_tree")!({}, ctx);
    const preview = () => {
      if (widgets.at(-1) === undefined) return [];
      const component = (widgets.at(-1) as Function)({ requestRender() {} });
      return component.render(100) as string[];
    };
    assert.deepEqual(preview(), [], "没有活跃线程时不挡视线");
    assert.equal(statuses.get(THREAD_STATUS_KEY), "← agents", "没有活跃线程时状态行只留入口");

    // 恢复出一个暂停线程：它所在分组显示，同组已完成的兄弟照常列出。
    seedThreads(ctx, ["/root/done", "/root/held"], { "/root/held": "paused" });
    await hooks.get("session_tree")!({}, ctx);
    const full = preview().join("\n");
    assert.match(full, /^子代理 主线程/);
    assert.match(full, /Ⅱ \d\. held\s+已暂停/);
    assert.match(full, /✓ \d\. done\s+\d+\.\ds/, "已完成显示耗时");
    assert.doesNotMatch(full, /Agents/);
    assert.equal(statuses.get(THREAD_STATUS_KEY), "子代理 1 暂停 · ← agents");
    // 根轮次结束不影响 jielumoon：只看有没有活跃线程。
    await hooks.get("agent_end")!({}, ctx);
    assert.equal(preview().join("\n"), full);
    // 新一轮不会把用户暂停的线程藏起来。
    await hooks.get("agent_start")!({}, ctx);
    assert.match(preview().join("\n"), /held/);
    await hooks.get("session_shutdown")!({}, ctx);
    assert.equal(statuses.has(THREAD_STATUS_KEY), false, "关闭会话不留下过期状态行");
  });
});

test("off startup is silent: no onboarding, visible widget, or tool exposure", async () => {
  await withCommands(
    async ({ hooks, ctx, tools, renders, notifications, widgets, cwd }) => {
      assert.equal(importWasOffered(cwd), false);
      assert.deepEqual(renders, []);
      assert.deepEqual(notifications, []);
      assert.ok(widgets.every((widget) => widget === undefined));
      assert.ok([...tools.values()].every((tool) => tool.exposure === "hidden"));
      assert.equal(
        await hooks.get("before_agent_start")!({ systemPrompt: "Main", prompt: "Task" }, ctx),
        undefined,
      );
    },
    { initialMode: "off" },
  );
});

test("orchestration skips first-run import and explains the mode required for manual import", async () => {
  await withCommands(
    async ({ command, ctx, renders, notifications, cwd }) => {
      assert.equal(importWasOffered(cwd), false);
      assert.deepEqual(renders, []);
      await command.handler("import", ctx);
      assert.deepEqual(renders, []);
      assert.match(notifications.at(-1)!, /Agent import requires Opportunistic mode/);
    },
    { initialMode: "orchestration" },
  );
});

test("saving mode changes updates tools and prompt immediately", async () => {
  await withCommands(async ({ command, ctx, hooks, replies, tools, cwd }) => {
    for (const mode of ["off", "orchestration", "opportunistic"] as const) {
      replies.push("subagentMode", mode, "save");
      await command.handler("settings", ctx);
      for (const tool of tools.values())
        assert.equal(tool.exposure, mode === "off" ? "hidden" : "direct");
      const event = await hooks.get("before_agent_start")!(
        { systemPrompt: "Main", prompt: "Work" },
        ctx,
      );
      if (mode === "off") assert.equal(event, undefined);
      else
        assert.equal(
          event.systemPrompt,
          `Main\n\n${subagentPrompt({ ...DEFAULT_MANAGER_SETTINGS, subagentMode: mode })}`,
        );
      assert.equal(
        loadManagerSettings({ cwd, agentDir: cwd, includeProject: false }).settings.subagentMode,
        mode,
      );
    }
  });
});

test("off does not acknowledge migration or inject guidance", async () => {
  await withCommands(async ({ command, ctx, hooks, replies, cwd }) => {
    replies.push("subagentMode", "off", "save");
    await command.handler("settings", ctx);
    rmSync(join(cwd, "subagent-manager", ".import-offered"));
    assert.equal(
      await hooks.get("before_agent_start")!(
        { systemPrompt: "Main", prompt: `${IMPORT_REQUEST_PREFIX}manual request` },
        ctx,
      ),
      undefined,
    );
    assert.equal(importWasOffered(cwd), false);
  });
});

test("dialog subcommands decline RPC mode without opening a dialog", async () => {
  await withCommands(async ({ command, ctx, renders, notifications }) => {
    (ctx as { mode: string }).mode = "rpc";
    for (const args of ["", "settings", "tree"]) await command.handler(args, ctx);
    assert.equal(notifications.filter((text) => text.includes("TUI mode")).length, 3);
    await command.handler("import", ctx);
    assert.match(notifications.at(-1)!, /Agent import requires TUI mode/);
    assert.equal(renders.length, 0);
  });
});

test("only an accepted migration turn acknowledges first-run onboarding", async () => {
  await withCommands(async ({ hooks, ctx, cwd }) => {
    rmSync(join(cwd, "subagent-manager", ".import-offered"));
    const start = (prompt: string) =>
      hooks.get("before_agent_start")!({ prompt, systemPrompt: "Main" }, ctx);
    await start("Ordinary request");
    assert.equal(importWasOffered(cwd), false);
    await start(`${IMPORT_REQUEST_PREFIX}\nMigration data`);
    assert.equal(importWasOffered(cwd), true);
  });
});

test("subcommand completions are fuzzy and unknown subcommands report usage", async () => {
  await withCommands(async ({ command, ctx, notifications }) => {
    const complete = (prefix: string) => command.getArgumentCompletions(prefix);
    assert.deepEqual(complete(""), SUBCOMMANDS);
    assert.deepEqual(complete("   "), SUBCOMMANDS);
    assert.equal(complete("sta"), null);
    assert.deepEqual(complete("TyPeS"), [{ value: "types", label: "types" }]);
    assert.deepEqual(complete("   tpe"), [{ value: "types", label: "types" }]);
    for (const prefix of ["thread", "status ", "types foo", "settings 5", "tree /missing"])
      assert.equal(complete(prefix), null, prefix);
    await command.handler("nope", ctx);
    assert.match(notifications.at(-1)!, /tree/);
    assert.doesNotMatch(notifications.at(-1)!, /status/);
    assert.doesNotMatch(notifications.at(-1)!, /thread/);
    await command.handler("thread /root/alpha", ctx);
    assert.match(notifications.at(-1)!, /Usage:.*tree/);
  });
});

test("fork:/fresh: complete every agent type", async () => {
  await withCommands(async ({ command }) => {
    const values = (prefix: string) =>
      (command.getArgumentCompletions(prefix) as { value: string }[] | null)?.map((c) => c.value);
    assert.deepEqual(values("f"), ["fork:", "fresh:"]);
    const forks = values("fo")!;
    assert.ok(forks.length > 1 && forks.every((v) => v.startsWith("fork:")));
    const names = forks.map((v) => v.slice(5));
    assert.deepEqual(
      values("fr"),
      names.map((n) => `fresh:${n}`),
    );
    assert.deepEqual(values("fork:"), forks);
    assert.deepEqual(
      values("fresh:"),
      names.map((n) => `fresh:${n}`),
    );
    assert.deepEqual(values(`fresh:${names[0]}`)?.includes(`fresh:${names[0]}`), true);
    assert.equal(command.getArgumentCompletions(`fork:${names[0]} do`), null);
  });
});

test("tree opens overlays and status is rejected, and tree completes thread paths", async () => {
  await withCommands(async ({ command, ctx, hooks, renders, notifications }) => {
    seedThreads(ctx, ["/root/alpha", "/root/zeta"]);
    await hooks.get("session_tree")!({}, ctx);
    const alpha = [{ value: "tree /root/alpha", label: "/root/alpha" }];
    assert.deepEqual(command.getArgumentCompletions("tree "), [
      ...alpha,
      { value: "tree /root/zeta", label: "/root/zeta" },
    ]);
    assert.deepEqual(command.getArgumentCompletions("  TREE /root/al"), alpha);
    assert.deepEqual(command.getArgumentCompletions("tree alpha"), alpha);
    assert.deepEqual(command.getArgumentCompletions("tree"), [{ value: "tree", label: "tree" }]);

    await command.handler("status", ctx);
    assert.match(notifications.at(-1)!, /Usage:/);
    assert.equal(renders.length, 0);
    notifications.length = 0;
    await command.handler("tree", ctx);
    assert.match(renders.at(-1)!.join("\n"), /子代理任务中心/);
    await command.handler("tree /root/zeta", ctx);
    assert.ok(renders.at(-1)!.some((line) => /›.*\bzeta\b/.test(line)));
    assert.ok(renders.at(-1)!.some((line) => /路径 \/root\/zeta/.test(line)));
    assert.doesNotMatch(notifications.at(-1) ?? "", /Usage:/);
  });
});

test("CombinedAutocompleteProvider completes /agents then its subcommands", async () => {
  await withCommands(async ({ command, ctx, hooks, cwd }) => {
    seedThreads(ctx, ["/root/alpha"]);
    await hooks.get("session_tree")!({}, ctx);
    const provider = new CombinedAutocompleteProvider(
      [
        {
          name: "agents",
          description: command.description,
          getArgumentCompletions: (prefix: string) => command.getArgumentCompletions(prefix),
        },
      ],
      cwd,
      null,
    );
    const signal = new AbortController().signal;
    const apply = async (line: string, value: string) => {
      const suggestions = await provider.getSuggestions([line], 0, line.length, { signal });
      const item = suggestions?.items.find((entry) => entry.value === value);
      assert.ok(item, `missing completion ${value} for ${JSON.stringify(line)}`);
      return provider.applyCompletion([line], 0, line.length, item, suggestions!.prefix).lines[0];
    };

    assert.equal(await apply("/ag", "agents"), "/agents ");
    const subcommands = await provider.getSuggestions(["/agents "], 0, 8, { signal });
    assert.deepEqual(
      subcommands?.items.map((item) => item.value),
      SUBCOMMANDS.map((item) => item.value),
    );
    assert.equal(await apply("/agents  tr", "tree"), "/agents tree");
    assert.equal(
      await apply("/agents  tree /root/al", "tree /root/alpha"),
      "/agents tree /root/alpha",
    );
    assert.equal(await apply("/agents at", "attach"), "/agents attach");
    assert.equal(await apply("/agents attach /root/al", "attach /root/alpha"), "/agents attach /root/alpha");
  });
});

test("saving widget mode refreshes immediately and reload reads the persisted choice", async () => {
  await withCommands(async ({ command, ctx, hooks, replies, cwd, widgets }) => {
    seedThreads(ctx, ["/root/alpha", "/root/zeta"]);
    await hooks.get("session_tree")!({}, ctx);
    const renderWidget = () => {
      const factory = widgets.at(-1) as (tui: { requestRender(): void }) => {
        render(width: number): string[];
        dispose(): void;
      };
      assert.equal(typeof factory, "function");
      const widget = factory({ requestRender() {} });
      try {
        return widget.render(100);
      } finally {
        widget.dispose();
      }
    };
    assert.ok(renderWidget().length > 1, "Full is the default");
    for (const mode of ["minimal", "full"] as const) {
      const before = widgets.length;
      replies.push("widgetMode", mode, "save");
      await command.handler("settings", ctx);
      assert.ok(widgets.length > before, "Save and apply refreshes the widget");
      const lines = renderWidget();
      if (mode === "minimal") {
        assert.equal(lines.length, 1);
        assert.match(lines[0]!, /0 running.*2 completed.*↑0.*↓0/);
        assert.doesNotMatch(lines.join("\n"), /Press ←/);
      } else assert.ok(lines.length > 1);
      assert.equal(
        loadManagerSettings({ cwd, agentDir: cwd, includeProject: false }).settings.widgetMode,
        mode,
      );
    }
    const { settings } = loadManagerSettings({ cwd, agentDir: cwd, includeProject: false });
    writeFileSync(
      join(cwd, "subagent-manager", "settings.json"),
      JSON.stringify({ ...settings, widgetMode: "minimal" }),
    );
    await command.handler("reload", ctx);
    assert.equal(renderWidget().length, 1, "Reload applies a choice changed on disk");
    await hooks.get("session_tree")!({}, ctx);
    assert.equal(renderWidget().length, 1, "Session attachment reloads the choice");
  }, { widgetStyle: "default" });
});

test("agents reap persists removals, refreshes the widget, and completes by name", async () => {
  await withCommands(async ({ command, ctx, hooks, notifications, widgets, replies, renders }) => {
    seedThreads(ctx, ["/root/old", "/root/old/child"]);
    await hooks.get("session_tree")!({}, ctx);
    assert.deepEqual(command.getArgumentCompletions("reap"), [{ value: "reap", label: "reap" }]);
    const before = widgets.length;
    replies.push("confirm");
    await command.handler("reap", ctx);
    assert.match(notifications.at(-1)!, /已回收 2 个子代理/);
    assert.match(renders.flat().join("\n"), /将回收 2 个已结束的子代理/);
    assert.match(renders.flat().join("\n"), /回收后不能再恢复/);
    assert.ok(widgets.length > before);
    assert.equal(command.getArgumentCompletions("tree /root/old"), null);
    await hooks.get("session_tree")!({}, ctx);
    await command.handler("reap", ctx);
    assert.match(notifications.at(-1)!, /No completed agents eligible/);
  });
});

test("agents reap cancel and dismiss preserve completed sessions", async () => {
  await withCommands(async ({ command, ctx, hooks, replies, renders, notifications }) => {
    seedThreads(ctx, ["/root/old"]);
    await hooks.get("session_tree")!({}, ctx);
    for (const reply of ["cancel", undefined]) {
      replies.push(reply);
      await command.handler("reap", ctx);
      assert.match(renders.flat().join("\n"), /将回收 1 个已结束的子代理/);
      assert.deepEqual(command.getArgumentCompletions("tree /root/old"), [
        { value: "tree /root/old", label: "/root/old" },
      ]);
      assert.equal(notifications.some((message) => message.startsWith("已回收")), false);
      await hooks.get("session_tree")!({}, ctx);
    }
  });
});

test("agents reap without completed agents opens no confirmation", async () => {
  await withCommands(async ({ command, ctx, notifications, renders }) => {
    await command.handler("reap", ctx);
    assert.match(notifications.at(-1)!, /No completed agents eligible/);
    assert.equal(renders.length, 0);
  });
});

test("回收删除当前会话拥有的子 JSONL，确认框给出文件数量", async (t) => {
  await withCommands(async ({ command, ctx, hooks, cwd, renders, replies }) => {
    const directory = join(cwd, "sessions");
    mkdirSync(directory);
    const rootFile = join(directory, "root.jsonl");
    writeFileSync(rootFile, JSON.stringify({ type: "session", id: ctx.sessionManager.getSessionId() }) + "\n");
    t.mock.method(ctx.sessionManager, "getSessionDir", () => directory);
    t.mock.method(ctx.sessionManager, "getSessionFile", () => rootFile);
    const childFile = join(directory, "child.jsonl");
    writeFileSync(childFile, [
      { type: "session", id: "child", parentSession: rootFile },
      { type: "custom", customType: "pi-subagent:thread:v1", data: {
        rootId: ctx.sessionManager.getSessionId(), threadPath: "/root/old",
      } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    seedThreads(ctx, ["/root/old"], {}, { "/root/old": childFile });
    await hooks.get("session_tree")!({}, ctx);
    replies.push("confirm");
    await command.handler("reap", ctx);
    assert.equal(existsSync(childFile), false);
    assert.equal(existsSync(rootFile), true);
    assert.match(renders.flat().join("\n"), /会删除 1 个会话文件/);
    assert.equal(command.getArgumentCompletions("tree /root/old"), null);
  });
});

for (const base of ["/root/parent", "/independent"]) {
  for (const parentState of ["completed", "paused"]) {
    test(`嵌套回收校验 ${base} 的完整父链，${parentState} 父线程按子先父后处理`, async (t) => {
      await withCommands(async ({ command, ctx, hooks, cwd, renders, replies }) => {
        const directory = join(cwd, "sessions");
        mkdirSync(directory);
        const rootFile = join(directory, "root.jsonl");
        writeFileSync(rootFile, JSON.stringify({ type: "session", id: ctx.sessionManager.getSessionId() }) + "\n");
        t.mock.method(ctx.sessionManager, "getSessionDir", () => directory);
        t.mock.method(ctx.sessionManager, "getSessionFile", () => rootFile);
        const paths = [base, `${base}/child`, `${base}/child/grandchild`];
        const files = Object.fromEntries(paths.map((path, i) => [path, join(directory, `${i}.jsonl`)]));
        paths.forEach((path, i) => writeFileSync(files[path]!, [
          { type: "session", id: `session-${i}`, parentSession: i ? files[paths[i - 1]!] : rootFile },
          { type: "custom", customType: "pi-subagent:thread:v1", data: { rootId: ctx.sessionManager.getSessionId(), threadPath: path } },
        ].map((entry) => JSON.stringify(entry)).join("\n") + "\n"));
        const deleted: string[] = [];
        const unlink = fs.unlink;
        t.mock.method(fs, "unlink", async (file: string) => { deleted.push(file); return unlink(file); });
        seedThreads(ctx, paths, { [base]: parentState }, files);
        await hooks.get("session_tree")!({}, ctx);
        replies.push("confirm");
        await command.handler("reap", ctx);
        const reaped = parentState === "paused" ? paths.slice(1) : paths;
        assert.deepEqual(deleted, [...reaped].reverse().map((path) => files[path]));
        assert.ok(reaped.every((path) => !existsSync(files[path]!)));
        assert.equal(existsSync(files[base]!), parentState === "paused");
        assert.equal(existsSync(rootFile), true);
        assert.match(renders.flat().join("\n"), new RegExp(`会删除 ${reaped.length} 个会话文件`));
      });
    });
  }
}

for (const invalid of ["foreign-root", "wrong-thread", "wrong-parent", "outside", "symlink", "cycle"]) {
  test(`嵌套回收拒绝不可信父链：${invalid}`, async (t) => {
    await withCommands(async ({ command, ctx, hooks, cwd, replies, renders }) => {
      const directory = join(cwd, "sessions");
      mkdirSync(directory);
      const rootFile = join(directory, "root.jsonl");
      writeFileSync(rootFile, JSON.stringify({ type: "session", id: ctx.sessionManager.getSessionId() }) + "\n");
      t.mock.method(ctx.sessionManager, "getSessionDir", () => directory);
      t.mock.method(ctx.sessionManager, "getSessionFile", () => rootFile);
      const parentPath = "/root/parent";
      const childPath = `${parentPath}/child`;
      const childFile = join(directory, "child.jsonl");
      const parentFile = join(invalid === "outside" || invalid === "symlink" ? cwd : directory, "parent.jsonl");
      const parentLink = invalid === "symlink" ? join(directory, "parent-link.jsonl") : parentFile;
      writeFileSync(parentFile, [
        { type: "session", id: "parent", parentSession: invalid === "cycle" ? childFile : rootFile },
        { type: "custom", customType: "pi-subagent:thread:v1", data: {
          rootId: invalid === "foreign-root" ? "another-root" : ctx.sessionManager.getSessionId(),
          threadPath: invalid === "wrong-thread" ? "/root/unrelated" : parentPath,
        } },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      if (invalid === "symlink") symlinkSync(parentFile, parentLink);
      writeFileSync(childFile, [
        { type: "session", id: "child", parentSession: invalid === "wrong-parent" ? rootFile : parentLink },
        { type: "custom", customType: "pi-subagent:thread:v1", data: { rootId: ctx.sessionManager.getSessionId(), threadPath: childPath } },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      seedThreads(ctx, [parentPath, childPath], { [parentPath]: "paused" }, { [parentPath]: parentLink, [childPath]: childFile });
      await hooks.get("session_tree")!({}, ctx);
      replies.push("confirm");
      await command.handler("reap", ctx);
      assert.ok([rootFile, parentFile, parentLink, childFile].every(existsSync));
      assert.match(renders.flat().join("\n"), /会删除 0 个会话文件/);
    });
  });
}

test("确认之后父会话 ownership 改变，嵌套子文件复验失败而保留", async (t) => {
  await withCommands(async ({ command, ctx, hooks, cwd, replies, renders }) => {
    const directory = join(cwd, "sessions");
    mkdirSync(directory);
    const rootFile = join(directory, "root.jsonl");
    const parentFile = join(directory, "parent.jsonl");
    const childFile = join(directory, "child.jsonl");
    writeFileSync(rootFile, JSON.stringify({ type: "session", id: ctx.sessionManager.getSessionId() }) + "\n");
    t.mock.method(ctx.sessionManager, "getSessionDir", () => directory);
    t.mock.method(ctx.sessionManager, "getSessionFile", () => rootFile);
    const writeParent = (rootId: string) => writeFileSync(parentFile, [
      { type: "session", id: "parent", parentSession: rootFile },
      { type: "custom", customType: "pi-subagent:thread:v1", data: { rootId, threadPath: "/root/parent" } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    writeParent(ctx.sessionManager.getSessionId());
    writeFileSync(childFile, [
      { type: "session", id: "child", parentSession: parentFile },
      { type: "custom", customType: "pi-subagent:thread:v1", data: { rootId: ctx.sessionManager.getSessionId(), threadPath: "/root/parent/child" } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    seedThreads(ctx, ["/root/parent", "/root/parent/child"], { "/root/parent": "paused" },
      { "/root/parent": parentFile, "/root/parent/child": childFile });
    await hooks.get("session_tree")!({}, ctx);
    const custom = ctx.ui.custom;
    t.mock.method(ctx.ui, "custom", async (...args: Parameters<typeof custom>) => {
      const choice = await custom(...args);
      writeParent("another-root");
      return choice;
    });
    replies.push("confirm");
    await command.handler("reap", ctx);
    assert.match(renders.flat().join("\n"), /会删除 1 个会话文件/);
    assert.ok([rootFile, parentFile, childFile].every(existsSync));
    assert.equal(command.getArgumentCompletions("tree /root/parent/child"), null);
  });
});

test("确认期间 ownership 改动后保留文件，注册记录仍正常回收", async (t) => {
  await withCommands(async ({ command, ctx, hooks, cwd, replies, renders }) => {
    const directory = join(cwd, "sessions");
    mkdirSync(directory);
    const rootFile = join(directory, "root.jsonl");
    writeFileSync(rootFile, "{}\n");
    t.mock.method(ctx.sessionManager, "getSessionDir", () => directory);
    t.mock.method(ctx.sessionManager, "getSessionFile", () => rootFile);
    const childFile = join(directory, "child.jsonl");
    const writeChild = (rootId: string) => writeFileSync(childFile, [
      { type: "session", id: "child", parentSession: rootFile },
      { type: "custom", customType: "pi-subagent:thread:v1", data: { rootId, threadPath: "/root/old" } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    writeChild(ctx.sessionManager.getSessionId());
    seedThreads(ctx, ["/root/old"], {}, { "/root/old": childFile });
    await hooks.get("session_tree")!({}, ctx);
    const custom = ctx.ui.custom;
    t.mock.method(ctx.ui, "custom", async (...args: Parameters<typeof custom>) => {
      const choice = await custom(...args);
      writeChild("other-root");
      return choice;
    });
    replies.push("confirm");
    await command.handler("reap", ctx);
    assert.match(renders.flat().join("\n"), /会删除 1 个会话文件/);
    assert.equal(existsSync(childFile), true);
    assert.equal(command.getArgumentCompletions("tree /root/old"), null);
  });
});

test("回收保留目录外、外指符号链接及 ownership 或 parentSession 不属于当前会话的文件", async (t) => {
  await withCommands(async ({ command, ctx, hooks, cwd, replies, renders }) => {
    const directory = join(cwd, "sessions");
    mkdirSync(directory);
    const rootFile = join(directory, "root.jsonl");
    writeFileSync(rootFile, JSON.stringify({ type: "session", id: ctx.sessionManager.getSessionId() }) + "\n");
    t.mock.method(ctx.sessionManager, "getSessionDir", () => directory);
    t.mock.method(ctx.sessionManager, "getSessionFile", () => rootFile);
    const otherRoot = join(directory, "other-root.jsonl");
    writeFileSync(otherRoot, "{}\n");
    const files: Record<string, string> = {};
    for (const [name, rootId, markerPath, parent, marked] of [
      ["foreign-root", "other-root", "/root/foreign-root", rootFile, true],
      ["foreign-thread", ctx.sessionManager.getSessionId(), "/root/other", rootFile, true],
      ["unmarked", ctx.sessionManager.getSessionId(), "/root/unmarked", rootFile, false],
      ["other-parent", ctx.sessionManager.getSessionId(), "/root/other-parent", otherRoot, true],
      ["outside", ctx.sessionManager.getSessionId(), "/root/outside", rootFile, true],
    ] as const) {
      const file = join(name === "outside" ? cwd : directory, `${name}.jsonl`);
      writeFileSync(file, [
        { type: "session", id: name, parentSession: parent },
        ...(marked ? [{ type: "custom", customType: "pi-subagent:thread:v1", data: { rootId, threadPath: markerPath } }] : []),
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      files[`/root/${name}`] = file;
    }
    const linked = join(directory, "linked.jsonl");
    symlinkSync(files["/root/outside"]!, linked);
    files["/root/linked"] = linked;
    seedThreads(ctx, Object.keys(files), {}, files);
    await hooks.get("session_tree")!({}, ctx);
    replies.push("confirm");
    await command.handler("reap", ctx);
    assert.ok(Object.values(files).every(existsSync));
    assert.ok(existsSync(rootFile) && existsSync(otherRoot));
    assert.equal(command.getArgumentCompletions("tree /root/outside"), null);
    assert.match(renders.flat().join("\n"), /会删除 0 个会话文件/);
  });
});

test("删除失败仍回收注册记录、继续删除其它文件并给出警告", async (t) => {
  await withCommands(async ({ command, ctx, hooks, cwd, replies, notifications }) => {
    const directory = join(cwd, "sessions");
    mkdirSync(directory);
    const rootFile = join(directory, "root.jsonl");
    writeFileSync(rootFile, JSON.stringify({ type: "session", id: ctx.sessionManager.getSessionId() }) + "\n");
    t.mock.method(ctx.sessionManager, "getSessionDir", () => directory);
    t.mock.method(ctx.sessionManager, "getSessionFile", () => rootFile);
    const files: Record<string, string> = {};
    for (const name of ["blocked", "ok"]) {
      const path = `/root/${name}`;
      files[path] = join(directory, `${name}.jsonl`);
      writeFileSync(files[path]!, [
        { type: "session", id: name, parentSession: rootFile },
        { type: "custom", customType: "pi-subagent:thread:v1", data: {
          rootId: ctx.sessionManager.getSessionId(), threadPath: path,
        } },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    }
    const unlink = fs.unlink;
    t.mock.method(fs, "unlink", async (file: string) => {
      if (file === files["/root/blocked"]) throw Object.assign(new Error("模拟无权限"), { code: "EACCES" });
      return unlink(file);
    });
    seedThreads(ctx, Object.keys(files), {}, files);
    await hooks.get("session_tree")!({}, ctx);
    replies.push("confirm");
    await command.handler("reap", ctx);
    assert.equal(command.getArgumentCompletions("tree /root/blocked"), null);
    assert.equal(existsSync(files["/root/blocked"]!), true);
    assert.equal(existsSync(files["/root/ok"]!), false);
    assert.ok(notifications.some((text) => /删除.*失败/.test(text) && text.includes("模拟无权限")));
  });
});

test("agents reap refuses to bypass confirmation outside the TUI", async () => {
  await withCommands(async ({ command, ctx, hooks, renders }) => {
    seedThreads(ctx, ["/root/old"]);
    await hooks.get("session_tree")!({}, ctx);
    ctx.mode = "rpc";
    await command.handler("reap", ctx);
    assert.equal(renders.length, 0);
    assert.ok(command.getArgumentCompletions("tree /root/old"));
  });
});

test("parent public capability probe reports version/protocol only while manager enabled and alive", async () => {
  for (const initialMode of ["off", "orchestration"] as const) {
    await withCommands(
      async ({ events, hooks, ctx }) => {
        let reply: any;
        const probe = () =>
          events.emit("pi-subagent-manager:capabilities:probe", {
            respond(value: unknown) {
              reply = value;
            },
          });
        probe();
        if (initialMode === "off") assert.equal(reply, undefined);
        else {
          assert.equal(reply.protocol, 1);
          assert.match(reply.version, /^\d+\.\d+\.\d+$/);
        }
        await hooks.get("session_shutdown")!({}, ctx);
        reply = undefined;
        probe();
        assert.equal(reply, undefined);
      },
      { initialMode },
    );
  }
});

test("startup agent entry survives notifications and hides stale sessions", async () => {
  await withCommands(async ({ hooks, ctx, cwd, notifications, entryRenderers }) => {
    const settings = join(cwd, "subagent-manager", "settings.json");
    const entries = () =>
      ctx.sessionManager
        .getEntries()
        .filter(
          (entry) =>
            entry.type === "custom" && entry.customType === "pi-subagent:startup-agents:v1",
        );
    const render = entryRenderers.get("pi-subagent:startup-agents:v1")!;
    mkdirSync(join(cwd, "subagent-manager"), { recursive: true });
    for (const mode of ["opportunistic", "orchestration", "off"]) {
      writeFileSync(settings, JSON.stringify({ subagentMode: mode }));
      const count = entries().length;
      await hooks.get("session_start")!({ reason: "startup" }, ctx);
      assert.equal(entries().length, count + (mode === "off" ? 0 : 1), mode);
      if (mode !== "off") {
        const current = entries().at(-1)!;
        ctx.ui.notify("another startup status", "info");
        assert.match(
          render(current, {}, ctx.ui.theme).render(120).join("\n"),
          /\[Agents\].*\n.*\bcoder\b/,
        );
        assert.ok(notifications.includes("another startup status"));
      }
      await hooks.get("session_start")!({ reason: "resume" }, ctx);
      assert.equal(entries().length, count + (mode === "off" ? 0 : 1));
      for (const entry of entries()) assert.equal(render(entry, {}, ctx.ui.theme), undefined);
    }
  });
});

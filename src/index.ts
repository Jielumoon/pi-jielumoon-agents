import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { buildSessionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter } from "@earendil-works/pi-tui";
import { ConfigStore } from "./prefs/config.ts";
import {
  IMPORT_REQUEST_PREFIX,
  markImportOffered,
  offerAgentImport,
} from "./prefs/agent-import.ts";
import { ThreadManager } from "./orch/manager.ts";
import { loadManagerSettings } from "./prefs/settings.ts";
import { configureAgents } from "./ui/settings-ui.ts";
import { AgentNavigationController } from "./ui/status-ui.ts";
import {
  AgentNavigationEditor,
  attachAgentNavigation,
  DECORATED_EDITOR_FACTORY,
  type AgentNavigationEditorOptions,
  type AgentNavigationHandle,
} from "./ui/agent-navigation-editor.ts";
import { createDriverFactory, resolveReapSessionFile } from "./orch/runtime.ts";
import { createInheritedToolSource } from "./orch/inherited-tools.ts";
import { subagentPrompt } from "./orch/prompt.ts";
import { agentTools } from "./orch/tools.ts";
import { editAgentTypes, publishThreadStatus, updateWidget } from "./ui/ui.ts";
import { isActiveThread } from "./ui/jl/renderers.ts";
import { canOpenDialog, dialogMenu, dialogText } from "./ui/dialog.ts";
import type { SavedThread, ThreadEvent, ThreadView } from "./types.ts";
import { COST_ENTRY, CostLedger } from "./orch/cost-ledger.ts";
import { CostFooterController } from "./ui/cost-footer.ts";

const REGISTRY_ENTRY = "pi-subagent:registry:v1";
const ROOT_MAILBOX_ENTRY = "pi-subagent:root-mailbox:v1";
const ROOT_SUMMARY_MESSAGE = "pi-subagent:final-recap";
const ROOT_WAKE_MESSAGE = "pi-subagent:wake";
type RootNotification = {
  rootSessionId: string;
  content: string;
  finalRecap?: boolean;
  /** Start a main-agent turn so it reacts to this event (async completion, spawn timeout). */
  trigger?: boolean;
  details: { mailboxId: string; path: string; state: string };
};

export default function piSubagent(pi: ExtensionAPI): void {
  let context: ExtensionContext | undefined;
  const inheritedTools = createInheritedToolSource(pi);
  let store = new ConfigStore({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    includeProject: false,
  });
  let manager: ThreadManager | undefined;
  let costLedger = new CostLedger();
  const costFooter = new CostFooterController(
    pi,
    () => costLedger.totalUsd,
    () => limits.nerdFontIcons,
    () => limits.costDisplay,
  );
  const refreshCostFooter = (ctx: ExtensionContext) => costFooter.refresh(ctx);
  const rollupCost = (thread: ThreadView) => {
    costLedger.settle(thread, (record) => pi.appendEntry(COST_ENTRY, record));
    if (context) refreshCostFooter(context);
  };
  let limits = loadManagerSettings({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    includeProject: false,
  }).settings;
  const loadLimits = (ctx: ExtensionContext) => {
    const loaded = loadManagerSettings({
      cwd: ctx.cwd,
      agentDir: getAgentDir(),
      includeProject: ctx.isProjectTrusted(),
    });
    limits = loaded.settings;
    refreshCostFooter(ctx);
    return loaded.diagnostics;
  };
  let generation = 0;
  let rootTurnEnded = false;
  const hiddenWidgetThreads = new Set<string>();
  let widgetCollapsed = false;
  let summaryRunning = false;
  let suspendingSummaries = false;
  let summaryTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeRequested = false;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  const cancelWake = () => {
    if (wakeTimer !== undefined) clearTimeout(wakeTimer);
    wakeTimer = undefined;
    wakeRequested = false;
  };
  const cancelSummary = () => {
    cancelWake();
    if (summaryTimer !== undefined) clearTimeout(summaryTimer);
    summaryTimer = undefined;
    summaryRunning = false;
  };
  let navigation = new AgentNavigationController();
  type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;
  let navigationEditor: AgentNavigationHandle | undefined;
  let navigationEditorFactory: EditorFactory | undefined;
  // Another extension's factory that ours decorates, when it owned the slot first.
  let decoratedFactory: EditorFactory | undefined;
  let navigationGeneration = 0;
  const closeNavigation = (disposeEditor = false) => {
    navigationGeneration++;
    navigation.close();
    if (disposeEditor) {
      navigationEditor?.dispose();
      navigationEditor = undefined;
    }
  };
  const installNavigationEditor = (ctx: ExtensionContext, seedHistory: boolean) => {
    if (!ctx.hasUI || ctx.mode !== "tui" || !ctx.ui.setEditorComponent) return;
    // Pi has one custom-editor slot. If another integration owns it (e.g. a framed
    // editor), decorate that editor instead of replacing it. Reinstalling over our
    // own wrapper must wrap the original factory again, never our wrapper.
    const existingFactory = ctx.ui.getEditorComponent?.();
    const baseFactory =
      existingFactory && existingFactory === navigationEditorFactory
        ? decoratedFactory
        : existingFactory;
    // The host only transfers raw text, not cursor/undo/expanded-paste state.
    if (ctx.ui.getEditorText?.()) return;
    const history = buildSessionContext(ctx.sessionManager.getBranch()).messages.flatMap(
      (message) => {
        if (message.role !== "user") return [];
        const content = message.content;
        return [
          typeof content === "string"
            ? content
            : content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join(""),
        ];
      },
    );
    const factory: EditorFactory = (tui, theme, keys) => {
      const options: AgentNavigationEditorOptions = {
        // Initial startup hydrates after session_start; replacement editors do not.
        initialHistory: seedHistory ? history : undefined,
        generation: () => navigationGeneration,
        // 子代理面板始终可进：空列表也能打开，不再要求有活跃线程。
        canOpen: () =>
          manager !== undefined &&
          context?.mode === "tui" &&
          limits.subagentMode !== "off" &&
          !navigation.isOpen,
        openTree: () =>
          manager && context
            ? navigation.open(
                context,
                manager.scope("/root", { origin: "user" }),
                undefined,
                limits.nerdFontIcons,
                limits.loaderStyle,
              )
            : undefined,
        canCollapse: () =>
          manager !== undefined &&
          context?.mode === "tui" &&
          limits.subagentMode !== "off" &&
          !navigation.isOpen &&
          limits.widgetMode === "full" &&
          (limits.widgetStyle === "jielumoon"
            // jielumoon：→ 在收起／展开之间切换；展开时只有活跃线程才有 widget 可收。
            ? widgetCollapsed || widgetThreads().some(isActiveThread)
            // 上游：只能收起，重新开始会话才恢复。
            : !widgetCollapsed && widgetThreads().some((thread) => thread.path !== "/root")),
        collapseWidget: () => {
          widgetCollapsed = limits.widgetStyle === "jielumoon" ? !widgetCollapsed : true;
          if (context) refreshWidget(context);
        },
        onError: (error) =>
          context?.ui.notify(error instanceof Error ? error.message : String(error), "error"),
      };
      // A rebuilt editor replaces the previous instance; drop its queued work.
      navigationEditor?.dispose();
      if (!baseFactory) {
        const editor = new AgentNavigationEditor(tui, theme, keys, options);
        navigationEditor = editor;
        return editor;
      }
      // Keep the other extension's editor (rendering, input, autocomplete);
      // add arrows only when it exposes the public CustomEditor surface.
      const editor = baseFactory(tui, theme, keys);
      navigationEditor = attachAgentNavigation(editor, keys, options);
      return editor;
    };
    if (baseFactory)
      Object.defineProperty(factory, DECORATED_EDITOR_FACTORY, { value: baseFactory });
    navigationEditorFactory = factory;
    decoratedFactory = baseFactory;
    ctx.ui.setEditorComponent(factory);
  };
  let persistenceSignature = "";
  let migrationRequested = false;
  let importInProgress = false;
  const importAgents = async (ctx: ExtensionContext, firstRun: boolean) => {
    // Migration requires the root's file tools and must not delegate source prompts.
    if (limits.subagentMode === "orchestration") {
      if (!firstRun)
        ctx.ui.notify(
          "Agent import requires Opportunistic mode. Change Subagent Mode in /agents settings.",
          "info",
        );
      return;
    }
    if (importInProgress) return;
    importInProgress = true;
    try {
      migrationRequested =
        (await offerAgentImport(pi, ctx, {
          agentDir: getAgentDir(),
          store,
          firstRun,
        })) || migrationRequested;
    } finally {
      importInProgress = false;
    }
  };
  const requireManager = () => {
    if (!manager) throw new Error("Subagent threads are not initialized; start a Pi session first");
    return manager;
  };
  const widgetThreads = () =>
    requireManager()
      .list()
      .filter((thread) => {
        // Resuming a retained session makes it visible for this task, even after it settles again.
        if (thread.state === "starting" || thread.state === "running")
          hiddenWidgetThreads.delete(thread.path);
        return !hiddenWidgetThreads.has(thread.path);
      });
  const requireContext = () => {
    if (!context) throw new Error("No active Pi session");
    return context;
  };
  const persist = () => {
    if (!manager) return;
    const threads = manager.saved();
    const signature = JSON.stringify(threads);
    if (signature !== persistenceSignature) {
      pi.appendEntry(REGISTRY_ENTRY, {
        version: 1,
        rootSessionId: requireContext().sessionManager.getSessionId(),
        threads,
      });
      persistenceSignature = signature;
    }
  };
  const warnDelivery = (error: unknown) => {
    if (limits.subagentMode === "off") return;
    const message = error instanceof Error ? error.message : String(error);
    context?.ui.notify(`Subagent delivery failed: ${message}`, "warning");
  };
  const sendRootNotification = (notification: RootNotification) => {
    if (limits.subagentMode === "off" || context?.isIdle?.() === false) return;
    // Never submit to Pi's streaming queue: off must also suppress pending delivery.
    pi.sendMessage(
      {
        customType: "pi-subagent:update",
        content: notification.content,
        // Keep asynchronous child updates in model context, not the main chat.
        // Idle/settlement delivery can follow the root's final answer; rendering it
        // would leave a child's output as the last visible message. The widget and
        // agent browser provide status/output without displacing the root response.
        display: false,
        details: notification.details,
      },
      { triggerTurn: false },
    );
    if (notification.trigger === true) wakeRequested = true;
  };
  /** Wake an idle main agent once for all pending async events (coalesced, after the settle boundary). */
  const scheduleWake = (ctx: ExtensionContext) => {
    if (!wakeRequested || wakeTimer !== undefined || limits.subagentMode === "off") return;
    const currentGeneration = generation;
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined;
      if (
        currentGeneration !== generation ||
        context?.sessionManager !== ctx.sessionManager ||
        limits.subagentMode === "off" ||
        suspendingSummaries ||
        !wakeRequested
      )
        return;
      if (ctx.isIdle() === false) return; // agent_settled reschedules
      wakeRequested = false;
      try {
        pi.sendMessage(
          {
            customType: ROOT_WAKE_MESSAGE,
            content:
              "Asynchronous subagent event(s) arrived (see the preceding subagent notifications). " +
              "React: collect results with agent_output, and for a timeout event decide to wait, steer, stop or re-arm with agent_steer using path and timeoutMs only (omit message; resets the reporting timer from now without interrupting the running agent).",
            display: false,
            details: {},
          },
          { triggerTurn: true },
        );
      } catch (error) {
        warnDelivery(error);
      }
    }, 0);
  };
  const pendingSummaries = (ctx: ExtensionContext) => {
    const entries = ctx.sessionManager.getBranch();
    const summarized = new Set(
      entries.flatMap((entry) => {
        if (entry.type !== "custom_message" || entry.customType !== ROOT_SUMMARY_MESSAGE) return [];
        const ids = (entry.details as { mailboxIds?: unknown } | undefined)?.mailboxIds;
        return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
      }),
    );
    return entries.flatMap((entry) => {
      if (entry.type !== "custom" || entry.customType !== ROOT_MAILBOX_ENTRY) return [];
      const notification = entry.data as RootNotification | undefined;
      return notification?.rootSessionId === ctx.sessionManager.getSessionId() &&
        notification.finalRecap === true &&
        typeof notification.content === "string" &&
        typeof notification.details?.mailboxId === "string" &&
        !summarized.has(notification.details.mailboxId)
        ? [notification]
        : [];
    });
  };
  const scheduleSummary = (ctx: ExtensionContext) => {
    if (
      !limits.finalRecap ||
      limits.subagentMode === "off" ||
      summaryRunning ||
      suspendingSummaries ||
      summaryTimer !== undefined ||
      ctx.isIdle() === false ||
      (manager?.outstandingAsync() ?? 0) > 0 ||
      !pendingSummaries(ctx).length
    )
      return;
    const currentGeneration = generation;
    // Coalesce siblings finishing together and leave the settlement boundary before
    // starting a new turn. Recheck settings/session/idle state after the deferral.
    summaryTimer = setTimeout(() => {
      summaryTimer = undefined;
      if (
        currentGeneration !== generation ||
        context?.sessionManager !== ctx.sessionManager ||
        !limits.finalRecap ||
        limits.subagentMode === "off" ||
        suspendingSummaries ||
        ctx.isIdle() === false ||
        (manager?.outstandingAsync() ?? 0) > 0
      )
        return;
      const notifications = pendingSummaries(ctx);
      if (!notifications.length) return;
      summaryRunning = true;
      try {
        pi.sendMessage(
          {
            customType: ROOT_SUMMARY_MESSAGE,
            content:
              "Summarize the newly finished asynchronous subagent results for the user. " +
              "Their results are in the preceding subagent notifications; use agent_output if more detail is needed. " +
              "Give a concise main-thread answer covering results and any failures. " +
              "Do not spawn or resume agents solely to summarize.\nAgents: " +
              [...new Set(notifications.map((notification) => notification.details.path))].join(
                ", ",
              ),
            display: false,
            details: {
              mailboxIds: notifications.map((notification) => notification.details.mailboxId),
            },
          },
          { triggerTurn: true },
        );
      } catch (error) {
        summaryRunning = false;
        warnDelivery(error);
      }
    }, 0);
  };
  const restoreRootMailbox = (ctx: ExtensionContext) => {
    if (limits.subagentMode === "off" || ctx.isIdle?.() === false) return;
    const entries = ctx.sessionManager.getBranch();
    const delivered = new Set(
      entries.flatMap((entry) => {
        if (entry.type !== "custom_message" || entry.customType !== "pi-subagent:update") return [];
        const id = (entry.details as { mailboxId?: unknown } | undefined)?.mailboxId;
        return typeof id === "string" ? [id] : [];
      }),
    );
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== ROOT_MAILBOX_ENTRY) continue;
      const notification = entry.data as RootNotification | undefined;
      if (
        notification?.rootSessionId === ctx.sessionManager.getSessionId() &&
        typeof notification.content === "string" &&
        typeof notification.details?.mailboxId === "string" &&
        !delivered.has(notification.details.mailboxId)
      ) {
        sendRootNotification(notification);
        delivered.add(notification.details.mailboxId);
      }
    }
    scheduleWake(ctx);
    scheduleSummary(ctx);
  };
  pi.on("agent_settled", async (_event, ctx) => {
    if (context?.sessionManager === ctx.sessionManager) {
      summaryRunning = false;
      restoreRootMailbox(ctx);
    }
  });
  const delivery = (event: ThreadEvent) => {
    if (event.kind === "change" || event.kind === "metrics") return;
    const thread = event.thread;
    const fmtMs = (ms: number) => `${Math.round(ms / 1000)}s`;
    const elapsed =
      (thread.elapsedMs ?? 0) + (thread.startedAt ? Date.now() - thread.startedAt : 0);
    const message =
      event.kind === "update"
        ? `Progress from ${thread.path}: ${event.message}`
        : event.kind === "timeout"
          ? `Agent ${thread.path} hit its ${fmtMs(event.timeoutMs)} spawn timeout and is STILL RUNNING (not stopped). ` +
            `State: ${thread.state}; status: ${thread.status}; elapsed: ${fmtMs(elapsed)}; ` +
            `tokens: ${thread.inputTokens ?? 0} in / ${thread.outputTokens ?? 0} out.\n` +
            `Recent output:\n${event.recentOutput || "(none yet)"}\n` +
            "Decide: agent_steer with timeoutMs only (no message) to be notified again later without disturbing it, agent_wait for it, agent_steer to redirect, agent_stop to cancel, or let it continue."
          : thread.state === "completed"
            ? `Agent ${thread.path} completed. Final answer:\n${thread.output?.slice(0, 16000) ?? "(no text)"}${(thread.output?.length ?? 0) > 16000 ? "\n[Output truncated; use agent_output for more.]" : ""}`
            : `Agent ${thread.path} is ${thread.state}: ${thread.status}. ${thread.state === "paused" ? "No answer handback; send input to resume the same session." : "Session retained for further input."}`;
    try {
      if (event.recipient === "/root") {
        const silent =
          (event.kind === "settled" || event.kind === "timeout") &&
          (thread.takeover === true || event.origin === "user");
        const recap =
          limits.finalRecap &&
          !suspendingSummaries &&
          !silent &&
          event.kind === "settled" &&
          event.async &&
          ["completed", "failed", "stopped"].includes(thread.state);
        const notification: RootNotification = {
          rootSessionId: requireContext().sessionManager.getSessionId(),
          content: message,
          // Foreground results already handled by a busy main thread do not need
          // another turn. Completions during a summary do need a follow-up summary.
          finalRecap: recap,
          // Recap mode defers the turn until every outstanding async agent has reported.
          trigger:
            !suspendingSummaries &&
            !silent &&
            (event.kind === "timeout" || (event.kind === "settled" && event.async && !recap)),
          details: {
            mailboxId: randomUUID(),
            path: thread.path,
            state: thread.state,
          },
        };
        // Persist first; defer delivery until the root is idle and the plugin is enabled.
        // The eventual transcript message carries its ID for branch-local recovery.
        pi.appendEntry(ROOT_MAILBOX_ENTRY, notification);
        restoreRootMailbox(requireContext());
      } else void requireManager().deliver(event.recipient, message).catch(warnDelivery);
    } catch (error) {
      warnDelivery(error);
    }
  };

  const makeDriverFactory = () =>
    createDriverFactory(
      requireContext,
      () => limits.modelSelection,
      () => limits.toolFiltering,
      () => inheritedTools.snapshot(),
    );
  let driverFactory = makeDriverFactory();
  const toolsFor = (path: string) =>
    agentTools(
      requireManager,
      path,
      () => store.list(),
      (type) => driverFactory.resolveAgentSettings(type, path),
    );
  const rootTools = toolsFor("/root");
  let toolsEnabled: boolean | undefined;
  const syncTools = () => {
    const enabled = limits.subagentMode !== "off";
    if (toolsEnabled === enabled) return;
    toolsEnabled = enabled;
    for (const tool of rootTools) {
      pi.registerTool({
        ...tool,
        // Hidden tools are neither model-visible nor discoverable/callable via codemode.
        exposure: enabled ? "direct" : "hidden",
        prepareLoadout: inheritedTools.captureLoadout,
        execute: (...args) => {
          if (limits.subagentMode === "off") throw new Error("Subagent Mode is off");
          inheritedTools.captureContext(args[4]);
          return tool.execute(...args);
        },
      });
    }
  };
  const refreshWidget = (ctx: ExtensionContext) => {
    if (limits.subagentMode === "off") {
      if (ctx.hasUI) {
        ctx.ui.setWidget("pi-subagent", undefined);
        publishThreadStatus(ctx, undefined);
      }
    } else
      updateWidget(
        ctx,
        widgetThreads(),
        widgetCollapsed ? "minimal" : limits.widgetMode,
        limits.nerdFontIcons,
        rootTurnEnded,
        limits.loaderStyle,
        limits,
      );
  };
  pi.on("agent_start", async (_event, ctx) => {
    // A new task must not resurrect the previous task's settled agents. Automatic
    // final-recap turns still belong to that task and keep its results visible.
    if (manager && !summaryRunning) {
      for (const thread of manager.list()) {
        if (thread.state === "starting" || thread.state === "running") continue;
        // jielumoon：用户接管或暂停的线程要一直看得见。
        if (limits.widgetStyle === "jielumoon" && (thread.state === "paused" || thread.takeover))
          continue;
        hiddenWidgetThreads.add(thread.path);
      }
    }
    rootTurnEnded = false;
    if (manager) refreshWidget(ctx);
  });
  pi.on("agent_end", async (_event, ctx) => {
    rootTurnEnded = true;
    if (manager) refreshWidget(ctx);
    refreshCostFooter(ctx);
    // A migration can span clarification turns. Reload after each root turn, without converting files.
    if (limits.subagentMode === "off" || !migrationRequested) return;
    store.reload();
    if (store.diagnostics.length) context?.ui.notify(store.diagnostics.join("\n"), "warning");
  });
  syncTools();
  pi.on("before_agent_start", async (event, ctx) => {
    const prompt = subagentPrompt(limits);
    if (!prompt) return;
    if (limits.subagentMode === "opportunistic" && event.prompt.startsWith(IMPORT_REQUEST_PREFIX)) {
      try {
        markImportOffered(getAgentDir());
      } catch (error) {
        ctx.ui.notify(`Could not save import onboarding state: ${String(error)}`, "warning");
      }
    }
    return {
      systemPrompt: `${event.systemPrompt}\n\n${prompt}`,
    };
  });

  const attachSession = async (
    ctx: ExtensionContext,
    installEditor = false,
    seedHistory = true,
  ) => {
    cancelSummary();
    const token = ++generation;
    closeNavigation(installEditor);
    navigation = new AgentNavigationController();
    // session_start already belongs to the replacement session: never append the old registry here.
    if (manager) await manager.shutdown();
    inheritedTools.reset();
    context = ctx;
    costLedger = new CostLedger();
    costLedger.restore(ctx.sessionManager.getEntries());
    costFooter.reset(ctx);
    rootTurnEnded = false;
    if (installEditor) {
      widgetCollapsed = false;
      hiddenWidgetThreads.clear();
    }
    store = new ConfigStore({
      cwd: ctx.cwd,
      agentDir: getAgentDir(),
      includeProject: ctx.isProjectTrusted(),
    });
    persistenceSignature = "";
    const settingsDiagnostics = loadLimits(ctx);
    syncTools();
    driverFactory = makeDriverFactory();
    const instance = new ThreadManager({
      ...limits,
      createDriver: driverFactory,
      rootSnapshot: () => buildSessionContext(requireContext().sessionManager.getBranch()).messages,
      getType: (name) => store.get(name),
      toolsFor,
      onEventError: (error, event) => {
        const message = error instanceof Error ? error.message : String(error);
        context?.ui.notify(`Subagent ${event.kind} notification failed: ${message}`, "warning");
      },
      onEvent: (event) => {
        if (token !== generation) return;
        refreshWidget(requireContext());
        if (event.kind !== "metrics") persist();
        if (event.kind === "settled") rollupCost(event.thread);
        else refreshCostFooter(requireContext());
        delivery(event);
      },
    });
    manager = instance;
    if (installEditor) installNavigationEditor(ctx, seedHistory);
    const entries = ctx.sessionManager.getBranch();
    const entry = [...entries]
      .reverse()
      .find((item) => item.type === "custom" && item.customType === REGISTRY_ENTRY);
    if (entry?.type === "custom") {
      try {
        const data = entry.data as {
          version: number;
          rootSessionId: string;
          threads: SavedThread[];
        };
        if (data.version !== 1 || !Array.isArray(data.threads))
          throw new Error("Invalid registry format");
        // Forked parents own a new registry; they must not share writable child transcripts.
        if (data.rootSessionId === ctx.sessionManager.getSessionId())
          instance.restore(data.threads);
        else persist();
      } catch (error) {
        if (limits.subagentMode !== "off")
          ctx.ui.notify(`Could not restore subagent registry: ${String(error)}`, "error");
      }
    }
    // Recover a persisted settlement whose ledger append was interrupted, including runs paused on reload.
    for (const saved of instance.saved()) rollupCost({ ...saved.view, updatedAt: Date.now() });
    restoreRootMailbox(ctx);
    refreshWidget(ctx);
    const diagnostics = [...store.diagnostics, ...settingsDiagnostics];
    if (limits.subagentMode !== "off" && diagnostics.length)
      ctx.ui.notify(diagnostics.join("\n"), "warning");
  };
  pi.on("session_start", async (event, ctx) => {
    await attachSession(ctx, true, event.reason !== "startup");
    if (limits.subagentMode !== "off") await importAgents(ctx, true);
  });
  pi.on("session_tree", async (_event, ctx) => attachSession(ctx));
  const stopWorkingThreads = async () => {
    cancelSummary();
    closeNavigation();
    suspendingSummaries = true;
    try {
      if (!manager) return;
      for (const thread of manager.list()) {
        const state = manager.get(thread.path).state;
        if (state === "starting" || state === "running") await manager.stop("/root", thread.path);
      }
    } finally {
      cancelSummary();
      suspendingSummaries = false;
    }
  };
  // Finish old-thread cancellation while appendEntry still points to the old branch/session.
  pi.on("session_before_tree", stopWorkingThreads);
  pi.on("session_before_switch", stopWorkingThreads);
  pi.on("session_before_fork", stopWorkingThreads);
  pi.on("session_shutdown", async () => {
    cancelSummary();
    generation++;
    closeNavigation(true);
    await manager?.shutdown();
    costFooter.clear();
    persist();
    if (context?.hasUI) {
      context.ui.setWidget("pi-subagent", undefined);
      publishThreadStatus(context, undefined);
    }
    manager = undefined;
    context = undefined;
  });
  const agentSubcommands = ["tree", "attach", "settings", "types", "import", "reload", "reap"] as const;
  pi.registerCommand("agents", {
    description: "Configure agent settings, import/edit definitions, or show the live tree",
    getArgumentCompletions: (argumentText) => {
      const text = argumentText.trimStart();
      const completed = text.match(/^(\S+)(\s+)([\s\S]*)$/);
      if (completed) {
        const command = completed[1]!.toLowerCase();
        if (command === "tree" || command === "attach") {
          const paths = (manager?.list() ?? [])
            .map((thread) => thread.path)
            .filter((path) => path !== "/root");
          const matched = fuzzyFilter(paths, completed[3]!.trimStart(), (path) => path);
          if (matched.length === 0) return null;
          return matched.map((path) => ({ value: `${command} ${path}`, label: path }));
        }
        if ((agentSubcommands as readonly string[]).includes(command)) return null;
      }
      const matched = fuzzyFilter([...agentSubcommands], text, (name) => name);
      if (matched.length === 0) return null;
      return matched.map((value) => ({ value, label: value }));
    },
    handler: async (args, ctx) => {
      const [command, ...rest] = args.trim().split(/\s+/);
      if (command === "import") {
        await importAgents(ctx, false);
      } else if (command === "types") {
        await editAgentTypes(ctx, store, limits.nerdFontIcons, {
          getAllTools: () => pi.getAllTools(),
          toolFiltering: limits.toolFiltering,
        });
        store.reload();
      } else if (command === "reload") {
        store.reload();
        const diagnostics = [...store.diagnostics, ...loadLimits(ctx)];
        requireManager().setLimits(limits);
        syncTools();
        refreshWidget(ctx);
        restoreRootMailbox(ctx);
        ctx.ui.notify(
          diagnostics.length
            ? diagnostics.join("\n")
            : `Loaded ${store.list().length} agent types; maximum ${limits.maxLevels} levels`,
          diagnostics.length ? "warning" : "info",
        );
      } else if (!command || command === "settings") {
        await configureAgents(ctx, {
          store,
          settings: limits,
          agentDir: getAgentDir(),
          getAllTools: () => pi.getAllTools(),
          apply: () => {
            const diagnostics = loadLimits(ctx);
            requireManager().setLimits(limits);
            syncTools();
            refreshWidget(ctx);
            restoreRootMailbox(ctx);
            if (diagnostics.length) ctx.ui.notify(diagnostics.join("\n"), "warning");
          },
        });
      } else if (command === "reap") {
        const current = requireManager();
        const candidates = current.reapCandidates();
        if (!candidates.length) {
          ctx.ui.notify("No completed agents eligible for reaping.", "info");
          return;
        }
        if (!canOpenDialog(ctx)) return;
        closeNavigation();
        // 父线程可能仍暂停保留；复验所需的注册表快照必须包含它们。
        const snapshots = new Map(current.list().map((thread) => [thread.path, thread]));
        const files = new Map<string, string>();
        const failures = new Map<string, string>();
        for (const path of candidates) {
          const thread = snapshots.get(path);
          if (!thread) continue;
          try {
            const file = await resolveReapSessionFile(ctx, thread, snapshots);
            if (file) files.set(path, file);
          } catch (error) {
            failures.set(path, dialogText(error instanceof Error ? error.message : String(error)));
          }
        }
        if (manager !== current) return;
        const warning = `将回收 ${candidates.length} 个已结束的子代理。\n会删除 ${files.size} 个会话文件。\n回收后不能再恢复这些子代理。`;
        const choice = await dialogMenu(
          ctx,
          "Reap completed agents?",
          [
            { id: "confirm", label: "Confirm", help: warning },
            { id: "cancel", label: "Cancel", help: warning },
          ],
          { selectedId: "cancel" },
        );
        if (choice !== "confirm" || manager !== current) return;
        const reaped = current.reap(candidates);
        persist();
        refreshWidget(ctx);
        let deleted = 0;
        // 每次删除前仍需读取完整父链，因此先删最深子会话，最后删父会话。
        const deepestFirst = [...reaped].sort((a, b) => b.split("/").length - a.split("/").length);
        for (const path of deepestFirst) {
          const thread = snapshots.get(path);
          const planned = files.get(path);
          if (!thread || !planned || manager !== current) continue;
          try {
            const file = await resolveReapSessionFile(ctx, thread, snapshots);
            if (file !== planned || manager !== current) continue;
            await fs.unlink(file);
            deleted++;
          } catch (error) {
            failures.set(path, dialogText(error instanceof Error ? error.message : String(error)));
          }
        }
        ctx.ui.notify(
          reaped.length
            ? `已回收 ${reaped.length} 个子代理，删除 ${deleted} 个会话文件；这些子代理不能再恢复。`
            : "No completed agents eligible for reaping.",
          "info",
        );
        const failed = reaped.filter((path) => failures.has(path));
        if (failed.length) ctx.ui.notify(
          `会话文件删除失败，注册记录已回收：\n${failed.map((path) => `${path}: ${failures.get(path)}`).join("\n")}`,
          "warning",
        );
      } else if (command === "attach") {
        if (!canOpenDialog(ctx)) return;
        const service = requireManager().scope("/root", { origin: "user" });
        let path = rest.join(" ");
        if (!path) {
          const threads = service.list();
          if (!threads.length) {
            ctx.ui.notify("No subagent threads.", "info");
            return;
          }
          path = (await dialogMenu(ctx, "选择实时线程", threads.map((thread) => ({
            id: thread.path, label: thread.path, value: thread.state, help: thread.task,
          })))) ?? "";
          if (!path) return;
        }
        try {
          const thread = service.get(path);
          if (thread.path === "/root") throw new Error("/root is the current Pi thread, not a subagent.");
          await navigation.open(ctx, service, thread.path, limits.nerdFontIcons, limits.loaderStyle, { direct: "watch" });
        } catch (error) {
          ctx.ui.notify(dialogText(error instanceof Error ? error.message : String(error)), "error");
        }
      } else if (command === "tree") {
        await navigation.open(
          ctx,
          requireManager().scope("/root", { origin: "user" }),
          rest.join(" ") || undefined,
          limits.nerdFontIcons,
          limits.loaderStyle,
        );
      } else
        ctx.ui.notify(
          "Usage: /agents [tree [path] | attach [path] | settings | types | import | reload | reap]",
          "warning",
        );
    },
  });
}

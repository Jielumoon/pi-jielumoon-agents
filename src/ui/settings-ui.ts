import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { discoverSubagentExtensions, extensionDisplayName } from "../orch/extensions.ts";
import type { ConfigStore } from "../prefs/config.ts";
import {
  canOpenDialog,
  dialogInput,
  dialogMenu,
  withDialogSession,
  type DialogRow,
} from "./dialog.ts";
import {
  DEFAULT_MANAGER_SETTINGS,
  settingsValueEqual,
  type CostDisplayMode,
  COST_ICONS,
  type CostIcon,
  type CostValue,
  LOADER_STYLES,
  type LoaderStyle,
  deleteManagerSettings,
  loadManagerSettingsLayers,
  managerSettingsPath,
  saveManagerOverrides,
  setManagerProjectSettings,
  type ManagerSettings,
  type ModelSelectionMode,
  type SubagentMode,
  type ToolFilteringMode,
  type WidgetMode,
  type WidgetStyle,
} from "../prefs/settings.ts";
import { editAgentTypes, type AgentEditorOptions } from "./ui.ts";
import { HOUSEKEEPING_PICKER_CANCEL, pickHousekeepingModel } from "./model-picker.ts";
import type { ToolEditorOptions } from "./tool-picker.ts";
import { AGENT_LOADERS, availableLoaderStyles, effectiveLoaderStyle } from "./agent-loader.ts";
import { costIconGlyph } from "./cost-footer.ts";
import { CHECKLIST_REQUIREMENTS, type ChecklistStatus } from "../orch/checklist-integration.ts";

const LOADER_OPTIONS = LOADER_STYLES.map((id) => {
  const loader = AGENT_LOADERS[id];
  return {
    id,
    label: loader.label,
    value: `${loader.frames.join(" ")} · ${Object.values(loader.states).join(" ")}`,
    help: `每行依次为：启动／运行动画帧，以及完成、暂停、失败、停止的图标。\n启动／运行： ${loader.frames.join(" ")}\n已完成： ${loader.states.completed} · 已暂停： ${loader.states.paused}\n失败： ${loader.states.failed} · 已停止： ${loader.states.stopped}\n${loader.requiresNerdFont ? "需要开启「[实验] Nerd Font 图标」。" : id === "braille" ? "标准 Unicode 盲文字符，无需 Nerd Font。" : "仅使用 ASCII 字符，无需特殊字体。"} 启用后，加载动画显示在角色图标前。`,
  };
});

const WIDGET_STYLE_OPTIONS = [
  { id: "jielumoon", label: "Jielumoon", help: "中文状态、响应式分组及分页选择。" },
  { id: "default", label: "默认", help: "上游原始线程树样式。" },
] as const;

const FIELDS = [
  {
    id: "maxLevels",
    label: "最大委派层级",
    help: "允许子代理向下委派的深度。\n主对话为第 1 层；设为 3 时，允许子代理再创建下一层子代理。\n请输入 1～32 的整数。",
  },
  {
    id: "maxConcurrent",
    label: "并发子代理数",
    help: "所有层级同时活动的子代理数量上限。\n正在等待子任务的父线程也占用并发名额。\n请输入正整数，且不能超出安全整数范围。",
  },
  {
    id: "maxThreads",
    label: "保留线程数",
    help: "可保留供后续继续使用的子代理会话总数，包括已完成和已暂停的线程。\n达到上限后，无法再创建新子代理。\n请输入正整数，且不能超出安全整数范围。",
  },
] as const;

const MODE_OPTIONS = [
  {
    id: "off",
    label: "关闭",
    value: "不提供子代理工具或委派提示",
    help: "关闭：隐藏子代理工具，不向系统提示注入委派说明。\n现有任务和保留的会话不会被删除。",
  },
  {
    id: "opportunistic",
    label: "按需委派",
    value: "仅委派可并行或规模很大的任务",
    help: "按需委派：提供子代理工具。\n仅在任务可并行或规模很大时委派，其余情况由当前线程直接处理。",
  },
  {
    id: "orchestration",
    label: "编排",
    value: "/root 负责协调，子代理负责执行",
    help: "编排：/root 将任务执行交给子代理，只负责协调和汇总结果。\n此规则不会传给工作子代理。",
  },
] as const;

const MODE_HELP =
  "关闭：不提供子代理工具或委派提示。\n按需委派：仅委派可并行或规模很大的任务。\n编排：/root 委派所有执行工作，只负责协调和汇总。";

const TOOL_FILTERING_OPTIONS = [
  {
    id: "allowed",
    label: "仅允许清单（排除禁用项）",
    value: "允许清单减去禁用清单",
    help: "仅开放子代理 YAML 中 allow 清单里的工具，并排除 block 清单中的工具。\n禁用清单优先；allow 未设置或为空时，不开放任何工具。",
  },
  {
    id: "all-except-blocked",
    label: "全部（排除禁用项）",
    value: "忽略允许清单",
    help: "开放所有可用工具，但排除子代理 YAML 中 block 清单里的工具。\n完全忽略 allow 清单。",
  },
  {
    id: "all",
    label: "全部",
    value: "忽略允许和禁用清单",
    help: "开放所有可用工具。\n完全忽略子代理 YAML 中的 allow 和 block 清单。",
  },
] as const;

const TOOL_FILTERING_HELP =
  "仅允许清单（排除禁用项）: 只开放允许清单中的工具，并排除禁用项；允许清单未设置或为空时，不开放任何工具。\n全部（排除禁用项）: 忽略允许清单；禁用清单仍然有效。\n全部：忽略允许和禁用清单。\n保存并应用后，在子代理会话启动时生效。";

const WIDGET_MODE_OPTIONS = [
  {
    id: "full",
    label: "详细",
    value: "显示每个子代理的详细状态",
    help: "详细：在输入框上方显示状态组件，包含每个子代理的详细信息。",
  },
  {
    id: "minimal",
    label: "精简",
    value: "单行显示状态计数和活动线程用量",
    help: "精简：在输入框上方用一行显示各状态的线程数量。\n启动中的线程计入运行状态；Token 总数只统计启动中和运行中的线程。",
  },
] as const;

const WIDGET_MODE_HELP =
  "详细：在输入框上方显示每个子代理的状态。\n精简：单行显示状态计数，以及活动线程（启动中／运行中）的累计输入和输出 Token。\n保存并应用后立即更新组件。";

const COST_DISPLAY_OPTIONS = [
  {
    id: "pi-status",
    label: "Pi 状态栏",
    help: "在 Pi 状态区显示所选费用，不替换整个底栏；第三方底栏也可以读取此状态。",
  },
  {
    id: "pi-footer-status",
    label: "pi-footer 状态组件",
    value: "subagent_cost",
    help: "状态键：subagent_cost\n在 pi-footer 的 Extension Status 组件中选择 subagent_cost，不替换现有底栏。",
  },
  {
    id: "pi-footer-event",
    label: "pi-footer 事件",
    value: "subagent_cost",
    help: "事件：pi-footer:update-widget\n组件 ID：subagent_cost\n添加 Pi Event Value 组件并启用 Raw value only；没有外部 /footer 时保留默认费用显示。",
  },
] as const;

const COST_VALUE_OPTIONS = [
  {
    id: "subagents",
    label: "仅子代理费用",
    help: "所有子代理已结算的美元费用，不包含主会话。",
  },
  {
    id: "total",
    label: "总费用",
    help: "主会话美元费用，加上所有子代理已结算的费用。",
  },
] as const;

const COST_ICON_LABELS = { money: "纸币", coins: "硬币", wallet: "钱包" } as const;

type SettingsLayers = ReturnType<typeof loadManagerSettingsLayers>;

/** Persisted changes, not unsaved draft values; theme styling is computed on render. */
function withProvenance(
  row: DialogRow,
  keys: (keyof ManagerSettings)[],
  layers: SettingsLayers,
): DialogRow {
  const globalChanged = keys.some(
    (key) =>
      layers.global[key] !== undefined &&
      !settingsValueEqual(layers.global[key], DEFAULT_MANAGER_SETTINGS[key]),
  );
  const projectChanged = keys.some(
    (key) =>
      layers.project[key] !== undefined &&
      !settingsValueEqual(layers.project[key], layers.global[key] ?? DEFAULT_MANAGER_SETTINGS[key]),
  );
  return {
    ...row,
    renderIndicators: (theme) =>
      (globalChanged ? theme.fg("accent", "●") : " ") +
      " " +
      (projectChanged ? theme.fg("warning", "●") : " "),
    help: `${row.label}\n${row.help ?? ""}`,
  };
}

function provenanceLegend(theme: Theme): string {
  const global = theme.fg("accent", "●");
  const project = theme.fg("warning", "●");
  return (
    theme.fg("muted", "已保存：") +
    `${global} 全局 · ${project} 当前项目 · ${global} ${project} 两者`
  );
}

/** Selection edits stay in the outer draft until 保存并应用. */
async function configureSubagentExtensions(
  ctx: ExtensionCommandContext,
  draft: ManagerSettings,
  agentDir: string,
): Promise<void> {
  const discovered = await discoverSubagentExtensions({
    cwd: ctx.cwd,
    agentDir,
    projectTrusted: ctx.isProjectTrusted(),
  });
  const available = new Set(discovered.map(({ id }) => id));
  const idsByPath = new Map(discovered.map(({ path, id }) => [path, id]));
  const selected = new Set(
    draft.subagentExtensions === true
      ? available
      : (draft.subagentExtensions || []).map((file) => idsByPath.get(file) ?? file),
  );
  // Keep stale selections visible and removable; runtime still intersects with discovery.
  const files = [...new Set([...available, ...selected])].sort();
  let selectedId: string | undefined;
  while (true) {
    const action = await dialogMenu(
      ctx,
      "[实验] 子代理扩展",
      [
        ...files.map((file) => ({
          id: file,
          label: `${selected.has(file) ? "[x]" : "[ ]"} ${extensionDisplayName(file)}`,
          value: available.has(file) ? (selected.has(file) ? "开启" : "关闭") : "不可用",
          help: `${file}\n${available.has(file) ? "在新打开的子代理会话中加载此扩展。" : "当前无法发现或不受信任，不会加载；切换为关闭可移除已保存的选择。"}\n空格／Enter 切换；回到主设置并「保存并应用」后才会保存。`,
        })),
        {
          id: "back",
          label: "返回",
          help: files.length
            ? "返回设置；当前选择尚未保存。"
            : "没有可用的已配置或自动发现扩展；不包含仅 CLI、内联、内置扩展和本管理器。",
        },
      ],
      { selectedId, spaceSelect: true, footer: "↑↓/Tab 移动 · 空格/Enter 切换 · Esc 返回" },
    );
    if (!action || action === "back") {
      draft.subagentExtensions = [...selected].sort();
      return;
    }
    selectedId = action;
    if (selected.has(action)) selected.delete(action);
    else selected.add(action);
  }
}

/** Edits the shared draft; only the outer settings screen saves or applies it. */
async function configureFooterDisplay(
  ctx: ExtensionCommandContext,
  draft: ManagerSettings,
  layers: SettingsLayers,
): Promise<void> {
  let selectedId: string | undefined;
  while (true) {
    const action = await dialogMenu(
      ctx,
      "底栏费用显示",
      (
        [
          {
            id: "location",
            label: "显示位置",
            value: COST_DISPLAY_OPTIONS.find((option) => option.id === draft.costDisplay)!.label,
            help: "选择 Pi 状态栏、pi-footer 状态组件或事件；具体集成 ID 见位置选项说明。",
          },
          {
            id: "value",
            label: "费用范围",
            value: COST_VALUE_OPTIONS.find((option) => option.id === draft.costValue)!.label,
            help: "选择仅显示子代理已结算费用，或主会话与子代理的总费用；对所有显示位置生效。",
          },
          {
            id: "icon",
            label: "图标",
            value: `${costIconGlyph(draft.costIcon, draft.nerdFontIcons)} ${COST_ICON_LABELS[draft.costIcon]}`,
            help: `选择费用相关的 ${draft.nerdFontIcons ? "Nerd Font" : "表情符号"} 图标；图标类型跟随「[实验] Nerd Font 图标」设置。`,
          },
          {
            id: "back",
            label: "返回",
            help: "返回主设置；点击「保存并应用」后，这些更改才会生效。",
          },
        ] as DialogRow[]
      ).map((row) => {
        const key = (
          { location: "costDisplay", value: "costValue", icon: "costIcon" } as Record<
            string,
            keyof ManagerSettings
          >
        )[row.id];
        return key ? withProvenance(row, [key], layers) : row;
      }),
      {
        selectedId,
        renderLegend: provenanceLegend,
        footer: "↑↓/Tab 移动 · Enter 编辑 · Esc 返回",
      },
    );
    if (!action || action === "back") return;
    selectedId = action;
    if (action === "location") {
      const mode = await dialogMenu(ctx, "底栏显示位置", [...COST_DISPLAY_OPTIONS], {
        selectedId: draft.costDisplay,
      });
      if (COST_DISPLAY_OPTIONS.some((option) => option.id === mode))
        draft.costDisplay = mode as CostDisplayMode;
    } else if (action === "value") {
      const value = await dialogMenu(ctx, "底栏费用范围", [...COST_VALUE_OPTIONS], {
        selectedId: draft.costValue,
      });
      if (COST_VALUE_OPTIONS.some((option) => option.id === value))
        draft.costValue = value as CostValue;
    } else if (action === "icon") {
      const icon = await dialogMenu(
        ctx,
        `底栏费用图标 · ${draft.nerdFontIcons ? "Nerd Font" : "表情符号"}`,
        COST_ICONS.map((id) => ({
          id,
          label: COST_ICON_LABELS[id],
          value: costIconGlyph(id, draft.nerdFontIcons),
          help: `${costIconGlyph(id, draft.nerdFontIcons)} ${COST_ICON_LABELS[id]} · ${draft.nerdFontIcons ? "需要终端配置 Nerd Font。" : "表情符号图标。"}`,
        })),
        { selectedId: draft.costIcon },
      );
      if (COST_ICONS.includes(icon as CostIcon)) draft.costIcon = icon as CostIcon;
    }
  }
}

function housekeepingValue(draft: ManagerSettings): string {
  if (!draft.housekeepingEnabled) return "关闭";
  return draft.housekeepingModel ? `已开启 · ${draft.housekeepingModel}` : "已开启 · 尚未选择模型";
}

const HOUSEKEEPING_HELP =
  "实验功能：使用所选模型为运行中的子代理生成一行工作摘要，在任务树和组件中替代原始工具调用状态。\n会将任务及近期工具名称、参数和文本发送给所选模型，额外消耗 Token，费用不计入子代理总额。\n默认关闭；任何失败都会保留原始状态，可从可用模型中选择。";

/** Edits the shared draft; only the outer settings screen saves or applies it. */
async function configureHousekeeping(
  ctx: ExtensionCommandContext,
  draft: ManagerSettings,
  layers: SettingsLayers,
): Promise<void> {
  let selectedId: string | undefined;
  while (true) {
    const action = await dialogMenu(
      ctx,
      "[实验] 辅助整理模型",
      (
        [
          {
            id: "enabled",
            label: "状态摘要",
            value: draft.housekeepingEnabled ? "开启" : "关闭",
            help: "使用辅助模型为每个运行中的子代理生成一行工作摘要，替代任务树和组件中的原始工具调用状态。\n未选模型时不生效，默认关闭。",
          },
          {
            id: "model",
            label: "模型",
            value: draft.housekeepingModel || "未选择",
            valueColor: draft.housekeepingModel ? undefined : ("muted" as const),
            help: "可选择任意可用模型；当前范围内的模型优先列出，通常使用小型、快速、便宜的模型即可。\n模型因凭证缺失或移除而不可用时，停用摘要并显示原始状态。",
          },
          {
            id: "back",
            label: "返回",
            help: "返回主设置；点击「保存并应用」后，这些更改才会生效。",
          },
        ] as DialogRow[]
      ).map((row) => {
        const key = (
          { enabled: "housekeepingEnabled", model: "housekeepingModel" } as Record<
            string,
            keyof ManagerSettings
          >
        )[row.id];
        return key ? withProvenance(row, [key], layers) : row;
      }),
      {
        selectedId,
        renderLegend: provenanceLegend,
        footer: "↑↓/Tab 移动 · Enter 编辑 · Esc 返回",
      },
    );
    if (!action || action === "back") return;
    selectedId = action;
    if (action === "enabled") draft.housekeepingEnabled = !draft.housekeepingEnabled;
    else if (action === "model") {
      const picked = await pickHousekeepingModel(ctx, draft.housekeepingModel);
      if (picked !== HOUSEKEEPING_PICKER_CANCEL) draft.housekeepingModel = picked;
    }
  }
}

const MODEL_SELECTION_OPTIONS = [
  {
    id: "pick-first-available",
    label: "优先首个可用模型",
    value: "采用子代理偏好列表中首个可用模型",
    help: "优先首个可用模型:\n按子代理 models 列表顺序，选择首个已启用且服务商已认证的模型。\n模型缺失或服务商未认证时，继续尝试下一个偏好。",
  },
  {
    id: "pick-first-scoped",
    label: "优先首个范围内模型",
    value: "采用会话模型范围内首个可用偏好",
    help: "优先首个范围内模型:\n按子代理 models 列表顺序，选择首个同时位于当前会话 /scoped-models 中的可用模型；范围为空时允许所有可用模型。\n跳过不可用模型和未认证的服务商。",
  },
  {
    id: "use-current",
    label: "使用当前模型",
    value: "使用主会话当前模型",
    help: "使用当前模型:\n忽略子代理 models 列表，使用主会话当前模型。\n保留各子代理自己设置的思考级别，不继承主会话的思考级别。",
  },
] as const;

const MODEL_SELECTION_HELP =
  "优先首个可用模型: 选择首个服务商已启用且已认证的偏好模型。\n优先首个范围内模型: 规则同上，但 /scoped-models 非空时仅在该范围内选择。\n使用当前模型: 忽略 models，使用主会话当前模型，同时保留子代理思考级别。\n只有 models 列表影响运行时选模；modelSuggestions 仅用于搜索提示。\n保存并应用后，在子代理会话启动时生效。";

export async function configureAgents(
  ctx: ExtensionCommandContext,
  options: {
    store: ConfigStore;
    settings: ManagerSettings;
    agentDir: string;
    getAllTools?: ToolEditorOptions["getAllTools"];
    resolveAgentSettings?: AgentEditorOptions["resolveAgentSettings"];
    /** Live pi-checklist eligibility; absent means unavailable (fail closed). */
    checklistStatus?: () => ChecklistStatus;
    apply(): void;
  },
): Promise<void> {
  if (!canOpenDialog(ctx)) return;
  await withDialogSession(ctx, (scoped) => configureAgentsDialog(scoped, options));
}

/** Always shown; "disabled" (muted, guarded) unless pi-checklist prerequisites currently hold. */
function checklistRow(enabled: boolean, status: ChecklistStatus): DialogRow {
  const requirements = `${CHECKLIST_REQUIREMENTS}\n启用且满足条件时，在提示中指导代理通过 meta.agent 标注清单任务负责人；编排模式下要求 /root 使用任务清单。默认关闭。`;
  if (status.eligible)
    return {
      id: "checklistIntegration",
      label: "[实验] 任务清单集成",
      value: enabled ? "开启" : "关闭",
      help: `实验功能：与 pi-checklist 集成。\n${requirements}\n当前可用：已加载 pi-checklist ≥3.0.0，并已开启任务元数据。`,
    };
  return {
    id: "checklistIntegration",
    label: "[实验] 任务清单集成",
    value: enabled ? "已开启 · 未生效（不可用）" : "已关闭 · 不可用",
    valueColor: "muted",
    help: `实验功能：与 pi-checklist 集成。\n不可用: ${status.reason ?? "未满足使用条件"}.\n${requirements}\n${enabled ? "已保存为开启，但满足条件前不会生效；Enter 可关闭。" : "满足条件后才能开启。"}`,
  };
}

async function configureAgentsDialog(
  ctx: ExtensionCommandContext,
  options: {
    store: ConfigStore;
    settings: ManagerSettings;
    agentDir: string;
    getAllTools?: ToolEditorOptions["getAllTools"];
    resolveAgentSettings?: AgentEditorOptions["resolveAgentSettings"];
    /** Live pi-checklist eligibility; absent means unavailable (fail closed). */
    checklistStatus?: () => ChecklistStatus;
    apply(): void;
  },
): Promise<void> {
  const checklistStatus = (): ChecklistStatus => {
    try {
      return (
        options.checklistStatus?.() ?? {
          eligible: false,
          reason: "无法获取 pi-checklist 状态",
        }
      );
    } catch (error) {
      return {
        eligible: false,
        reason: `无法验证 pi-checklist： ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };
  const readLayers = () =>
    loadManagerSettingsLayers({
      cwd: ctx.cwd,
      agentDir: options.agentDir,
      includeProject: ctx.isProjectTrusted(),
    });
  let layers = readLayers();
  const reportDiagnostics = () => {
    for (const diagnostic of layers.diagnostics) ctx.ui.notify(diagnostic, "warning");
  };
  reportDiagnostics();
  let baseline = { ...layers.settings };
  let draft = { ...baseline };
  let scope = layers.scope;
  let selectedId: string | undefined;
  while (true) {
    const dirty = JSON.stringify(draft) !== JSON.stringify(baseline);
    const action = await dialogMenu(
      ctx,
      `子代理设置${dirty ? " · 未保存" : ""}`,
      (
        [
          {
            id: "subagentMode",
            label: "子代理工作模式",
            value: MODE_OPTIONS.find((mode) => mode.id === draft.subagentMode)!.label,
            help: MODE_HELP,
          },
          {
            id: "toolFiltering",
            label: "工具开放策略",
            value: TOOL_FILTERING_OPTIONS.find((mode) => mode.id === draft.toolFiltering)!.label,
            help: TOOL_FILTERING_HELP,
          },
          ...FIELDS.map((field) => ({
            ...field,
            value: String(draft[field.id]),
          })),
          {
            id: "modelSelection",
            label: "模型选择策略",
            value: MODEL_SELECTION_OPTIONS.find((mode) => mode.id === draft.modelSelection)!.label,
            help: MODEL_SELECTION_HELP,
          },
          {
            id: "widgetMode",
            label: "状态组件",
            value: WIDGET_MODE_OPTIONS.find((mode) => mode.id === draft.widgetMode)!.label,
            help: WIDGET_MODE_HELP,
          },
        {
          id: "widgetStyle",
          label: "组件风格",
          value: WIDGET_STYLE_OPTIONS.find((style) => style.id === draft.widgetStyle)!.label,
          help: "Jielumoon：中文响应式分组。默认：上游线程树。",
        },
          {
            id: "costDisplay",
            label: "底栏费用显示",
            value: COST_DISPLAY_OPTIONS.find((mode) => mode.id === draft.costDisplay)!.label,
            help: "在子菜单中设置费用显示位置、范围和图标；保存并应用后立即生效。",
          },
          {
            id: "loaderStyle",
            label: "加载动画",
            value:
              AGENT_LOADERS[effectiveLoaderStyle(draft.loaderStyle, draft.nerdFontIcons)].label,
            help: "预览全部动画帧和结束状态图标。\n关闭 Nerd Font 时可选盲文（标准 Unicode）、ASCII 旋转、星形和脉冲；开启后还可选圆环、沙漏。\n已保存的专用字体样式在 Nerd Font 关闭时回退为 ASCII；保存并应用后立即更新。",
          },
          {
            id: "housekeeping",
            label: "[实验] 辅助整理模型",
            value: housekeepingValue(draft),
            valueColor:
              draft.housekeepingEnabled && !draft.housekeepingModel
                ? ("warning" as const)
                : undefined,
            help: HOUSEKEEPING_HELP,
          },
          {
            id: "forkHistorySummaries",
            label: "[实验] 派发历史摘要",
            value: draft.forkHistorySummaries ? "开启" : "关闭",
            help: "实验功能：继承模式仅传递有限条采样活动摘要，不传递父线程完整记录；全新模式不受影响。摘要可能不完整，缺失时不会回退到原始记录。\n复用状态摘要所用的整理结果，即使关闭实时摘要显示也会采样；会为主线程增加后台整理请求。派发时只读取缓存，不等待摘要生成。需要先选择辅助整理模型，默认关闭。",
          },
          {
            id: "nerdFontIcons",
            label: "[实验] Nerd Font 图标",
            value: draft.nerdFontIcons ? "开启" : "关闭",
            help: "实验功能：显示代理类型的 Nerd Font 图标，并解锁对应加载动画。\n终端需要配置 Nerd Font，否则图标可能显示为方框。\n默认关闭；关闭时仍可使用盲文和 ASCII 动画，保存并应用后立即更新。",
          },
          {
            id: "subagentExtensions",
            label: "[实验] 子代理扩展",
            value: Array.isArray(draft.subagentExtensions)
              ? `已选 ${draft.subagentExtensions.length} 项`
              : draft.subagentExtensions
                ? "全部（旧格式）"
                : "无",
            help: "实验功能：在独立子代理会话中加载选中的用户或受信任项目扩展钩子，包括自动发现的 .ts/.js 文件和子目录入口，不含仅 CLI 和内联扩展。若钩子依赖主会话状态，可能出现错误或意外行为。\n限制说明： https://github.com/championswimmer/pi-subagent-manager/blob/main/docs/subagent-extension-limitations.md\n请在子菜单中选择扩展，默认不加载；保存并应用只影响新打开的会话，不影响已打开的子代理。",
          },
          checklistRow(draft.checklistIntegration, checklistStatus()),
          {
            id: "scope",
            label: "保存范围",
            value: scope === "user" ? "全局" : "当前项目",
            help: "全局：对所有项目保存相对内置默认值的覆盖项。\n当前项目：为这个受信任项目保存相对全局设置的覆盖项。\n切换需要确认：启用项目设置会创建文件；改回全局会删除项目文件并丢弃未保存编辑。确认后立即生效，之后取消面板也无法撤销。",
          },
          {
            id: "types",
            label: "代理定义",
            value: `${options.store.list().length} 种`,
            help: "创建或编辑代理定义。\n为每种代理配置模型偏好和工具策略；代理定义由独立编辑器保存。",
          },
          {
            id: "defaults",
            label: "恢复默认设置",
            help: "选择全局或项目，删除对应 settings.json 后恢复其默认值。\n此操作会删除文件，而非重写；未保存的编辑会丢弃，且无法撤销。",
          },
          {
            id: "save",
            label: "保存并应用",
            value: dirty ? "（有更改）" : undefined,
            valueColor: dirty ? ("warning" as const) : undefined,
            help: "只将覆盖项保存到所选范围，并立即重新加载设置。\n未修改的值继续继承下层配置。\n正在运行的代理和已保留的会话不会被删除。",
          },
          {
            id: "cancel",
            label: "取消",
            help: "关闭面板，不保存管理器设置。",
          },
        ] as DialogRow[]
      ).map((row) => {
        const keys =
          row.id === "costDisplay"
            ? (["costDisplay", "costValue", "costIcon"] as (keyof ManagerSettings)[])
            : row.id === "housekeeping"
              ? (["housekeepingEnabled", "housekeepingModel"] as (keyof ManagerSettings)[])
              : row.id in DEFAULT_MANAGER_SETTINGS
                ? [row.id as keyof ManagerSettings]
                : [];
        return keys.length ? withProvenance(row, keys, layers) : row;
      }),
      {
        selectedId,
        saveId: "save",
        renderLegend: provenanceLegend,
        footer: "↑↓/Tab 移动 · Enter 编辑 · Ctrl+S 保存 · Esc 取消",
      },
    );
    if (!action || action === "cancel") return;
    selectedId = action;
    try {
      const field = FIELDS.find((field) => field.id === action);
      if (field) {
        const value = await dialogInput(ctx, field.label, String(draft[field.id]), field.help);
        if (value === undefined) continue;
        const number = Number(value.trim());
        if (
          !/^\d+$/.test(value.trim()) ||
          !Number.isSafeInteger(number) ||
          number < 1 ||
          (field.id === "maxLevels" && number > 32)
        )
          throw new Error(field.help);
        draft[field.id] = number;
      } else if (action === "subagentMode") {
        const mode = await dialogMenu(ctx, "子代理工作模式", [...MODE_OPTIONS], {
          selectedId: draft.subagentMode,
        });
        if (MODE_OPTIONS.some((option) => option.id === mode))
          draft.subagentMode = mode as SubagentMode;
      } else if (action === "toolFiltering") {
        const mode = await dialogMenu(ctx, "工具开放策略", [...TOOL_FILTERING_OPTIONS], {
          selectedId: draft.toolFiltering,
        });
        if (TOOL_FILTERING_OPTIONS.some((option) => option.id === mode))
          draft.toolFiltering = mode as ToolFilteringMode;
      } else if (action === "modelSelection") {
        const mode = await dialogMenu(ctx, "模型选择策略", [...MODEL_SELECTION_OPTIONS], {
          selectedId: draft.modelSelection,
        });
        if (MODEL_SELECTION_OPTIONS.some((option) => option.id === mode))
          draft.modelSelection = mode as ModelSelectionMode;
      } else if (action === "widgetStyle") {
        const style = await dialogMenu(ctx, "组件风格", [...WIDGET_STYLE_OPTIONS], {
          selectedId: draft.widgetStyle,
        });
        if (style !== undefined) draft.widgetStyle = style as WidgetStyle;
      } else if (action === "widgetMode") {
        const mode = await dialogMenu(ctx, "状态组件", [...WIDGET_MODE_OPTIONS], {
          selectedId: draft.widgetMode,
        });
        if (WIDGET_MODE_OPTIONS.some((option) => option.id === mode))
          draft.widgetMode = mode as WidgetMode;
      } else if (action === "costDisplay") {
        await configureFooterDisplay(ctx, draft, layers);
      } else if (action === "housekeeping") {
        await configureHousekeeping(ctx, draft, layers);
      } else if (action === "forkHistorySummaries") {
        draft.forkHistorySummaries = !draft.forkHistorySummaries;
      } else if (action === "nerdFontIcons") {
        draft.nerdFontIcons = !draft.nerdFontIcons;
      } else if (action === "loaderStyle") {
        const styles = availableLoaderStyles(draft.nerdFontIcons);
        const style = await dialogMenu(
          ctx,
          "加载动画",
          LOADER_OPTIONS.filter((option) => styles.includes(option.id)),
          { selectedId: effectiveLoaderStyle(draft.loaderStyle, draft.nerdFontIcons) },
        );
        if (styles.includes(style as LoaderStyle)) draft.loaderStyle = style as LoaderStyle;
      } else if (action === "subagentExtensions") {
        await configureSubagentExtensions(ctx, draft, options.agentDir);
      } else if (action === "checklistIntegration") {
        const status = checklistStatus();
        // Turning Off is always allowed; turning On requires current eligibility.
        if (!draft.checklistIntegration && !status.eligible)
          ctx.ui.notify(
            `无法启用任务清单集成： ${status.reason ?? "未满足使用条件"}. ${CHECKLIST_REQUIREMENTS}`,
            "warning",
          );
        else draft.checklistIntegration = !draft.checklistIntegration;
      } else if (action === "scope") {
        if (!ctx.isProjectTrusted())
          ctx.ui.notify("项目设置需要受信任的项目；当前只能保存到全局。", "warning");
        else {
          const nextScope = scope === "user" ? "project" : "user";
          const message =
            nextScope === "project"
              ? "立即创建项目设置文件；主面板的取消操作无法撤销。\n将创建当前项目的 settings.json，后续更改保存到该文件；未保存的编辑会保留，直到「保存并应用」。"
              : "立即删除项目设置文件并丢弃编辑；无法撤销。\n未保存的编辑会丢弃，主面板取消无法撤销；将重新加载全局设置，后续更改保存到全局。";
          const confirmation = await dialogMenu(
            ctx,
            nextScope === "project"
              ? "启用项目设置？"
              : "清除项目设置，改用全局？",
            [
              { id: "confirm", label: "确认", help: message },
              {
                id: "cancel",
                label: "取消",
                help: message + "\n取消后文件、保存范围和未保存的编辑均保持不变。",
              },
            ],
            { selectedId: "cancel", footer: "↑↓/Tab 移动 · Enter 确认 · Esc 取消" },
          );
          if (confirmation !== "confirm") continue;
          setManagerProjectSettings({
            cwd: ctx.cwd,
            agentDir: options.agentDir,
            includeProject: ctx.isProjectTrusted(),
            enabled: nextScope === "project",
            expectedLayers: layers,
          });
          layers = readLayers();
          reportDiagnostics();
          scope = nextScope;
          if (scope === "user") {
            baseline = { ...layers.settings };
            draft = { ...baseline };
            options.apply();
          }
        }
      } else if (action === "defaults") {
        const target = {
          cwd: ctx.cwd,
          agentDir: options.agentDir,
          includeProject: ctx.isProjectTrusted(),
        };
        const globalPath = managerSettingsPath(target, "user");
        const projectPath = target.includeProject
          ? managerSettingsPath(target, "project")
          : undefined;
        const explain = (path: string) =>
          `立即删除以下文件（不会写入新文件）：\n${path}\n文件不存在时不操作；未保存的编辑会丢弃，无法撤销。`;
        const rows: DialogRow[] = [
          {
            id: "user",
            label: "全局",
            value: "恢复全局默认值",
            help: explain(globalPath),
          },
          ...(projectPath
            ? [
                {
                  id: "project",
                  label: "项目",
                  value: "恢复项目默认值",
                  help: explain(projectPath),
                },
              ]
            : []),
          { id: "cancel", label: "取消", help: "不删除任何文件。" },
        ];
        const choice = await dialogMenu(
          ctx,
          "恢复默认设置: delete which settings file?",
          rows,
          {
            selectedId: "cancel",
            footer: "↑↓/Tab 移动 · Enter 删除文件 · Esc 取消",
          },
        );
        if (choice === "user" || choice === "project") {
          const { filePath, deleted } = deleteManagerSettings({ ...target, scope: choice });
          layers = readLayers();
          reportDiagnostics();
          baseline = { ...layers.settings };
          draft = { ...baseline };
          scope = layers.scope;
          options.apply();
          ctx.ui.notify(
            deleted
              ? `已删除 ${filePath}，默认设置已恢复。`
              : `${filePath} 不存在设置文件，无需删除。`,
            "info",
          );
        }
      } else if (action === "types") {
        await editAgentTypes(ctx, options.store, draft.nerdFontIcons, {
          getAllTools: options.getAllTools ?? (() => []),
          toolFiltering: draft.toolFiltering,
          resolveAgentSettings: options.resolveAgentSettings,
        });
        options.store.reload();
      } else if (action === "save") {
        if (draft.checklistIntegration && !baseline.checklistIntegration) {
          const status = checklistStatus();
          if (!status.eligible)
            throw new Error(
              `无法启用任务清单集成： ${status.reason ?? "未满足使用条件"}. 请关闭此功能，或满足以下条件： ${CHECKLIST_REQUIREMENTS}`,
            );
        }
        const file = saveManagerOverrides({
          cwd: ctx.cwd,
          agentDir: options.agentDir,
          includeProject: ctx.isProjectTrusted(),
          scope,
          settings: draft,
          expectedLayers: layers,
        });
        options.apply();
        ctx.ui.notify(
          `已保存 ${file} 并重新加载设置；未修改的值继续继承下层配置。`,
          "info",
        );
        return;
      }
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    }
  }
}

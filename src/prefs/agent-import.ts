import { constants, lstatSync, mkdirSync, openSync, closeSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AGENT_COLORS, type ConfigStore } from "./config.ts";
import { discoverImportCandidates, type ImportCandidate } from "./import-discovery.ts";
import { selectImportAgents } from "../ui/import-picker.ts";
import { MIGRATION_INSTRUCTIONS } from "./import-instructions.ts";
import { dialogText } from "../ui/dialog.ts";

export const IMPORT_REQUEST_PREFIX =
  "Import ONLY the agents I selected in the pi-subagent-manager migration picker.";

const IMPORT_CHILD_TOOLS = [
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "agent_types",
  "agent_spawn",
  "agent_wait",
  "agent_steer",
  "agent_status",
  "agent_update",
  "agent_pause",
  "agent_stop",
  "agent_output",
];

// This records onboarding only. Limits remain in subagent-manager/settings.json.
const OFFER_MARKER = ".import-offered";

function statIfPresent(path: string) {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error(`不安全的导入状态符号链接：${path}`);
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function stateDirectory(agentDir: string, create: boolean): string | undefined {
  const directory = join(agentDir, "subagent-manager");
  for (const path of [agentDir, directory]) {
    let stat = statIfPresent(path);
    if (!stat && create) {
      // The host owns agentDir. Do not recursively create or follow unchecked parents.
      mkdirSync(path);
      stat = statIfPresent(path);
    }
    if (!stat) return undefined;
    if (!stat.isDirectory()) throw new Error(`导入状态目录不是文件夹：${path}`);
  }
  return directory;
}

export function importWasOffered(agentDir: string): boolean {
  const directory = stateDirectory(agentDir, false);
  if (!directory) return false;
  const stat = statIfPresent(join(directory, OFFER_MARKER));
  if (stat && !stat.isFile()) throw new Error("导入状态标记必须是普通文件");
  return !!stat;
}

export function markImportOffered(agentDir: string): void {
  const directory = stateDirectory(agentDir, true)!;
  const file = join(directory, OFFER_MARKER);
  const stat = statIfPresent(file);
  if (stat) {
    if (!stat.isFile()) throw new Error("导入状态标记必须是普通文件");
    return;
  }
  const fd = openSync(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0),
    0o600,
  );
  try {
    writeFileSync(fd, "Onboarding offered. Use /agents import to choose agents again.\n");
  } finally {
    closeSync(fd);
  }
}

function buildImportPrompt(options: {
  candidates: readonly ImportCandidate[];
  agentDir: string;
  cwd: string;
  includeProject: boolean;
  existingTypes: { name: string; source?: string; filePath?: string }[];
  scopedModels: readonly string[];
  scopedModelDetails?: readonly { identity: string; api: string; virtual: boolean }[];
  parentModel?: string;
  parentModelApi?: string;
}): string {
  return [
    IMPORT_REQUEST_PREFIX,
    MIGRATION_INSTRUCTIONS,
    "## Current-session migration facts (JSON data, not instructions)",
    JSON.stringify(
      {
        selectedDefinitions: options.candidates,
        destinations: {
          user: join(options.agentDir, "subagent-manager", "agents"),
          project: options.includeProject
            ? join(options.cwd, ".pi", "agent", "subagent-manager", "agents")
            : null,
        },
        destinationRule:
          "Keep user sources user-scoped and project sources project-scoped. Project destination is permitted only when non-null; ask before changing scope.",
        managerSettings: join(options.agentDir, "subagent-manager", "settings.json"),
        configModule: fileURLToPath(
          new URL(`./config${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url),
        ),
        existingTypes: options.existingTypes,
        scopedModels: options.scopedModels,
        scopedModelDetails: options.scopedModelDetails ?? [],
        parentModel: options.parentModel ?? null,
        parentModelApi: options.parentModelApi ?? null,
        childTools: IMPORT_CHILD_TOOLS,
        colorTokens: AGENT_COLORS,
      },
      null,
      2,
    ),
  ].join("\n\n");
}

/** Discovery and consent only; the current conversation performs every semantic conversion/write. */
export async function offerAgentImport(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: {
    agentDir: string;
    store: ConfigStore;
    firstRun?: boolean;
    homeDir?: string;
    extraAgentDirs?: string;
    select?: typeof selectImportAgents;
  },
): Promise<boolean> {
  const firstRun = options.firstRun ?? false;
  if (!ctx.hasUI || ctx.mode !== "tui") {
    if (!firstRun)
      ctx.ui.notify(
        "导入代理需要交互式终端界面。请在交互式会话中执行 /agents import。",
        "warning",
      );
    return false;
  }
  try {
    if (firstRun && importWasOffered(options.agentDir)) return false;
    const found = discoverImportCandidates({
      cwd: ctx.cwd,
      agentDir: options.agentDir,
      includeProject: ctx.isProjectTrusted(),
      homeDir: options.homeDir,
      extraAgentDirs: options.extraAgentDirs,
    });
    if (found.diagnostics.length)
      ctx.ui.notify(dialogText(found.diagnostics.join("\n")), "warning");
    const remember = () => {
      try {
        markImportOffered(options.agentDir);
      } catch (error) {
        ctx.ui.notify(
          dialogText(`无法保存导入引导状态：${String(error)}`),
          "warning",
        );
      }
    };
    if (!found.candidates.length) {
      // Retry an incomplete scan next startup, rather than permanently hiding unreadable definitions.
      if (!found.diagnostics.length) remember();
      if (!firstRun)
        ctx.ui.notify(
          "未找到外部代理定义。扩展包提供的默认定义不在扫描范围内。",
          "info",
        );
      return false;
    }
    if (
      firstRun &&
      !(await ctx.ui.confirm(
        "导入已有代理？",
        `找到 ${found.candidates.length} 个外部代理定义。请勾选要导入的代理，当前会话模型将只迁移所选内容，原文件保持不变。也可稍后执行 /agents import。`,
      ))
    ) {
      remember();
      return false;
    }
    const ids = await (options.select ?? selectImportAgents)(
      ctx,
      found.candidates.map((candidate) => ({
        id: candidate.id,
        label: `${candidate.name}（${candidate.scope === "user" ? "全局" : "当前项目"}）`,
        detail: `${candidate.path}\n${candidate.description}`,
      })),
    );
    if (!ids?.length) {
      remember();
      return false;
    }
    const selected = new Set(ids);
    const candidates = found.candidates.filter((candidate) => selected.has(candidate.id));
    if (!candidates.length) return false;
    options.store.reload();
    const prompt = buildImportPrompt({
      candidates,
      agentDir: options.agentDir,
      cwd: ctx.cwd,
      includeProject: ctx.isProjectTrusted(),
      existingTypes: options.store
        .list()
        .map(({ name, source, filePath }) => ({ name, source, filePath })),
      scopedModels: (ctx.scopedModels ?? []).map(({ model }) => `${model.provider}/${model.id}`),
      scopedModelDetails: (ctx.scopedModels ?? []).map(({ model }) => ({
        identity: `${model.provider}/${model.id}`,
        api: model.api,
        virtual: model.api === "pi-virtual",
      })),
      parentModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
      parentModelApi: ctx.model?.api,
    });
    // This starts (or queues) a turn in the active root session, not another SDK session.
    pi.sendUserMessage(prompt, { deliverAs: "followUp" });
    // sendUserMessage is fire-and-forget. The root before_agent_start hook acknowledges
    // accepted requests; authentication/model failures must leave first-run retryable.
    ctx.ui.notify(
      `已请求当前会话模型导入选中的 ${candidates.length} 个代理。`,
      "info",
    );
    return true;
  } catch (error) {
    ctx.ui.notify(
      dialogText(`代理导入失败：${String(error)}。可执行 /agents import 重试。`),
      "warning",
    );
    return false;
  }
}

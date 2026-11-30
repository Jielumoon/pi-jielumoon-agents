import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { isMap, isScalar, parseDocument, stringify } from "yaml";
import { getModelPreferences } from "./models.js";
import { THINKING_LEVELS, type AgentType } from "../types.js";
import type { ToolFilteringMode } from "./settings.ts";

// Pi semantic color tokens, resolved as concrete colors for agent name backgrounds.
export const AGENT_COLORS = [
  "accent",
  "border",
  "borderAccent",
  "borderMuted",
  "success",
  "error",
  "warning",
  "muted",
  "dim",
  "text",
  "thinkingText",
  "scrollbarTrack",
  "scrollbarThumb",
  "searchMatchText",
  "userMessageText",
  "customMessageText",
  "customMessageLabel",
  "toolTitle",
  "toolOutput",
  "mdHeading",
  "mdLink",
  "mdLinkUrl",
  "mdCode",
  "mdCodeBlock",
  "mdCodeBlockBorder",
  "mdQuote",
  "mdQuoteBorder",
  "mdHr",
  "mdListBullet",
  "toolDiffAdded",
  "toolDiffRemoved",
  "toolDiffContext",
  "syntaxComment",
  "syntaxKeyword",
  "syntaxFunction",
  "syntaxVariable",
  "syntaxString",
  "syntaxNumber",
  "syntaxType",
  "syntaxOperator",
  "syntaxPunctuation",
  "thinkingOff",
  "thinkingMinimal",
  "thinkingLow",
  "thinkingMedium",
  "thinkingHigh",
  "thinkingXhigh",
  "thinkingMax",
  "bashMode",
] as const;

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const TOOL = /^[a-zA-Z0-9_-]+$/;
const FIELDS = new Set([
  "name",
  "description",
  "models",
  "model",
  "modelSuggestions",
  "thinkingLevel",
  "color",
  "icon",
  "tools",
]);
const SUBAGENT_MANAGER_DIR = "subagent-manager";
const AGENTS_DIR = "agents";

type AgentScope = "user" | "project";
type SaveOrigin = Pick<AgentType, "name" | "source" | "filePath">;

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function lstatIfPresent(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

function assertNotSymlinkPath(path: string): ReturnType<typeof lstatSync> | undefined {
  const stat = lstatIfPresent(path);
  if (stat?.isSymbolicLink()) throw new Error(`不安全的符号链接路径： ${path}`);
  return stat;
}

function validatePreservedDestination(
  filePath: string,
  directory: string,
  extensions: readonly string[] = [".md"],
): string {
  const resolved = resolve(filePath);
  if (
    dirname(resolved) !== directory ||
    !extensions.some((extension) => resolved.endsWith(extension))
  )
    throw new Error(`不安全的代理保存位置： ${resolved}`);
  const stat = lstatIfPresent(resolved);
  if (!stat?.isFile()) throw new Error(`不安全的代理保存位置： ${resolved}`);
  return resolved;
}

function frontmatter(content: string): { yaml: string; body: string } {
  const match = /^(?:\uFEFF)?---\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(content);
  if (!match || match.index !== 0)
    throw new Error("YAML 元数据必须用 --- 行包围");
  return { yaml: match[1], body: content.slice(match[0].length) };
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${label} 必须是键值映射`);
  return value as Record<string, unknown>;
}

/** Advisory display names only. Empty means no suggestions; never a model pin. */
function modelSuggestionNames(value: unknown): string[] {
  if (!Array.isArray(value))
    throw new Error("modelSuggestions 必须是由非空显示名称组成的数组");
  const suggestions = value.map((entry, index) => {
    if (typeof entry !== "string")
      throw new Error(`modelSuggestions[${index}] 必须是非空的显示名称`);
    const name = entry.trim();
    if (!name) throw new Error(`modelSuggestions[${index}] 必须是非空的显示名称`);
    return name;
  });
  if (new Set(suggestions).size !== suggestions.length)
    throw new Error("modelSuggestions 包含重复的显示名称");
  return [...suggestions];
}

function toolNames(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((name) => typeof name !== "string" || !TOOL.test(name))) {
    throw new Error(`${label} 必须是完整工具名数组（不支持通配符或模式）`);
  }
  if (new Set(value).size !== value.length)
    throw new Error(`${label} 包含重复的工具名`);
  return [...value];
}

function toolPolicy(value: unknown): NonNullable<AgentType["tools"]> {
  const mapping = record(value, "tools");
  for (const key of Object.keys(mapping))
    if (key !== "allow" && key !== "block") throw new Error(`未知的 tools 字段： ${key}`);
  const result: NonNullable<AgentType["tools"]> = {};
  if (Object.hasOwn(mapping, "allow")) result.allow = toolNames(mapping.allow, "tools.allow");
  if (Object.hasOwn(mapping, "block")) result.block = toolNames(mapping.block, "tools.block");
  return result;
}

function overrideToolPolicy(value: unknown): NonNullable<AgentSettingsOverride["tools"]> {
  const mapping = record(value, "tools");
  const result: NonNullable<AgentSettingsOverride["tools"]> = {};
  for (const key of Object.keys(mapping)) {
    if (key !== "allow" && key !== "block") throw new Error(`未知的 tools 字段： ${key}`);
    result[key] = mapping[key] === null ? null : toolNames(mapping[key], `tools.${key}`);
  }
  return result;
}

export function parseAgentType(content: string, filePath?: string): AgentType {
  try {
    const { yaml, body } = frontmatter(content);
    const doc = parseDocument(yaml, { uniqueKeys: true });
    if (doc.errors.length) throw new Error(doc.errors.map((error) => error.message).join("; "));
    const data = record(doc.toJS({ maxAliasCount: 0 }), "元数据");
    for (const key of Object.keys(data))
      if (!FIELDS.has(key)) throw new Error(`未知的元数据字段： ${key}`);
    if (typeof data.name !== "string" || !NAME.test(data.name))
      throw new Error(
        "name 只能包含字母、数字、下划线或连字符",
      );
    if (typeof data.description !== "string" || !data.description.trim())
      throw new Error("description 必须是非空字符串");
    const result: AgentType = {
      name: data.name,
      description: data.description,
      systemPrompt: body,
    };
    const models = getModelPreferences({
      models: data.models,
      model: data.model,
    });
    if (models !== undefined) result.models = models;
    if (Object.hasOwn(data, "modelSuggestions"))
      result.modelSuggestions = modelSuggestionNames(data.modelSuggestions);
    if (Object.hasOwn(data, "thinkingLevel")) {
      if (!THINKING_LEVELS.includes(data.thinkingLevel as AgentType["thinkingLevel"] & string))
        throw new Error(`thinkingLevel 必须是以下值之一： ${THINKING_LEVELS.join(", ")}`);
      result.thinkingLevel = data.thinkingLevel as AgentType["thinkingLevel"];
    }
    if (Object.hasOwn(data, "color")) {
      if (!AGENT_COLORS.includes(data.color as (typeof AGENT_COLORS)[number]))
        throw new Error(`color 必须是 Pi 前景色标识： ${AGENT_COLORS.join(", ")}`);
      result.color = data.color as string;
    }
    if (Object.hasOwn(data, "icon")) {
      if (typeof data.icon !== "string" || !/^\p{Co}$/u.test(data.icon))
        throw new Error(
          "icon 必须是单个 Nerd Font 字符（Unicode 私用区字符）",
        );
      result.icon = data.icon;
    }
    if (Object.hasOwn(data, "tools")) result.tools = toolPolicy(data.tools);
    if (filePath !== undefined) result.filePath = filePath;
    return result;
  } catch (error) {
    throw new Error(
      `${filePath ?? "代理定义"}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function serializeAgentType(type: AgentType): string {
  if (typeof type.systemPrompt !== "string") throw new Error("systemPrompt 必须是字符串");
  const data: Record<string, unknown> = {
    name: type.name,
    description: type.description,
  };
  const models = getModelPreferences(type);
  if (models !== undefined) data.models = models;
  if (type.modelSuggestions !== undefined)
    data.modelSuggestions = modelSuggestionNames(type.modelSuggestions);
  for (const key of ["thinkingLevel", "color", "icon", "tools"] as const)
    if (type[key] !== undefined) data[key] = type[key];
  const content = `---\n${stringify(data)}---\n${type.systemPrompt}`;
  parseAgentType(content);
  return content;
}

type AgentSettingsScope = "user" | "project";
type AgentCustomizationKind = "fork" | "override";

/**
 * Sparse settings parsed from a `<name>.yml` override file. Plain YAML mapping,
 * no frontmatter, no Markdown body. Omitted fields follow the base definition;
 * explicit `null` clears an optional field (rather than inheriting it).
 */
interface AgentSettingsOverride {
  name?: string;
  description?: string;
  models?: string[] | null;
  /** @deprecated Single-model alias; normalized to models. */
  model?: string | null;
  modelSuggestions?: string[] | null;
  thinkingLevel?: AgentType["thinkingLevel"] | null;
  color?: string | null;
  icon?: string | null;
  tools?: { allow?: string[] | null; block?: string[] | null } | null;
}

const AGENT_OVERRIDE_EXTENSIONS = [".yml", ".yaml"] as const;

function overrideBaseName(file: string): string | undefined {
  for (const extension of AGENT_OVERRIDE_EXTENSIONS)
    if (file.endsWith(extension)) return file.slice(0, -extension.length);
  return undefined;
}

function isAgentOverrideFile(file: string): boolean {
  return overrideBaseName(file) !== undefined;
}

function nullableField<T>(value: unknown, validate: (value: unknown) => T): T | null {
  if (value === null) return null;
  return validate(value);
}

/**
 * Parse a settings-only `<name>.yml` override. Rejects prompt bodies and
 * unknown fields; validates shared fields with the same rules as full
 * definitions. `expectedName` (the file basename) must match `name` when set.
 */
export function parseAgentSettings(
  content: string,
  filePath?: string,
  expectedName?: string,
): AgentSettingsOverride {
  const label = filePath ?? "代理设置覆盖";
  try {
    if (/^\uFEFF?---[ \t]*\r?\n/m.test(content) || content.includes("\n---"))
      throw new Error("设置覆盖必须是纯 YAML，不能包含元数据分隔行或 Markdown 正文");
    const doc = parseDocument(content, { uniqueKeys: true });
    if (doc.errors.length) throw new Error(doc.errors.map((error) => error.message).join("; "));
    const data = record(doc.toJS({ maxAliasCount: 0 }) ?? {}, "设置覆盖");
    for (const key of Object.keys(data)) {
      if (key === "systemPrompt" || key === "prompt" || key === "body")
        throw new Error(
          `设置覆盖不能包含提示正文；"${key}" 应写入 <name>.md 完整副本`,
        );
      if (!FIELDS.has(key)) throw new Error(`未知的设置字段： ${key}`);
    }
    const result: AgentSettingsOverride = {};
    if (Object.hasOwn(data, "name")) {
      if (typeof data.name !== "string" || !NAME.test(data.name))
        throw new Error(
          "name 只能包含字母、数字、下划线或连字符",
        );
      if (expectedName !== undefined && data.name !== expectedName)
        throw new Error(
          `name ${JSON.stringify(data.name)} 与覆盖文件名 ${JSON.stringify(expectedName)} 不一致`,
        );
      result.name = data.name;
    }
    if (Object.hasOwn(data, "description")) {
      if (typeof data.description !== "string" || !data.description.trim())
        throw new Error("description 必须是非空字符串");
      result.description = data.description;
    }
    const hasModels = Object.hasOwn(data, "models");
    const hasModel = Object.hasOwn(data, "model");
    if (hasModels && hasModel) throw new Error("models 和 model 只能设置其中一个");
    if (hasModels)
      result.models = nullableField(data.models, (value) =>
        getModelPreferences({ models: value }),
      ) as string[] | null | undefined;
    if (hasModel) {
      if (data.model === null) result.model = null;
      else result.models = getModelPreferences({ model: data.model }) as string[];
    }
    if (Object.hasOwn(data, "modelSuggestions"))
      result.modelSuggestions = nullableField(data.modelSuggestions, (value) =>
        modelSuggestionNames(value),
      );
    if (Object.hasOwn(data, "thinkingLevel"))
      result.thinkingLevel = nullableField(data.thinkingLevel, (value) => {
        if (!THINKING_LEVELS.includes(value as AgentType["thinkingLevel"] & string))
          throw new Error(`thinkingLevel 必须是以下值之一： ${THINKING_LEVELS.join(", ")}`);
        return value as AgentType["thinkingLevel"];
      });
    if (Object.hasOwn(data, "color"))
      result.color = nullableField(data.color, (value) => {
        if (!AGENT_COLORS.includes(value as (typeof AGENT_COLORS)[number]))
          throw new Error(`color 必须是 Pi 前景色标识： ${AGENT_COLORS.join(", ")}`);
        return value as string;
      });
    if (Object.hasOwn(data, "icon"))
      result.icon = nullableField(data.icon, (value) => {
        if (typeof value !== "string" || !/^\p{Co}$/u.test(value))
          throw new Error(
            "icon 必须是单个 Nerd Font 字符（Unicode 私用区字符）",
          );
        return value;
      });
    if (Object.hasOwn(data, "tools"))
      result.tools = data.tools === null ? null : overrideToolPolicy(data.tools);
    return result;
  } catch (error) {
    throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function serializeAgentSettings(override: AgentSettingsOverride): string {
  const data: Record<string, unknown> = {};
  if (override.name !== undefined) data.name = override.name;
  if (override.description !== undefined) data.description = override.description;
  const models = getModelPreferences({
    models: override.models ?? undefined,
    model: override.model ?? undefined,
  } as { models?: unknown; model?: unknown });
  if (override.models === null || override.model === null) data.models = null;
  else if (models !== undefined) data.models = models;
  if (override.modelSuggestions !== undefined)
    data.modelSuggestions =
      override.modelSuggestions === null ? null : modelSuggestionNames(override.modelSuggestions);
  for (const key of ["thinkingLevel", "color", "icon", "tools"] as const)
    if (override[key] !== undefined) data[key] = override[key];
  const content = `${stringify(data)}`;
  parseAgentSettings(content);
  return content;
}

/**
 * Merge a sparse settings override on top of a base definition. Unset fields
 * follow the base; explicit null clears the field. The prompt body always
 * comes from the base.
 */
export function mergeAgentSettings(base: AgentType, override: AgentSettingsOverride): AgentType {
  const merged: AgentType = structuredClone(base);
  if (override.description !== undefined) merged.description = override.description;
  const models = getModelPreferences({
    models: override.models ?? undefined,
    model: override.model ?? undefined,
  } as { models?: unknown; model?: unknown });
  if (override.models === null || override.model === null) {
    delete merged.models;
    delete merged.model;
  } else if (models !== undefined) {
    merged.models = [...models];
    delete merged.model;
  }
  for (const key of ["modelSuggestions", "thinkingLevel", "color", "icon"] as const) {
    const value = override[key];
    if (value === undefined) continue;
    if (value === null) delete merged[key];
    else (merged[key] as unknown) = structuredClone(value);
  }
  if (override.tools === null) delete merged.tools;
  else if (override.tools !== undefined) {
    merged.tools ??= {};
    for (const key of ["allow", "block"] as const) {
      const value = override.tools[key];
      if (value === null) delete merged.tools[key];
      else if (value !== undefined) merged.tools[key] = [...value];
    }
    if (!Object.keys(merged.tools).length) delete merged.tools;
  }
  merged.systemPrompt = base.systemPrompt;
  return merged;
}

/**
 * Diff a draft against its base: only changed settings land in the override
 * file, so untouched fields keep tracking bundled updates. The filename
 * identifies the agent; an unchanged draft produces an empty mapping.
 */
export function diffAgentSettings(base: AgentType, draft: AgentType): AgentSettingsOverride {
  const override: AgentSettingsOverride = {};
  if (draft.description !== base.description) override.description = draft.description;
  const baseModels = getModelPreferences(base);
  const draftModels = getModelPreferences(draft);
  const sameModels =
    (baseModels === undefined && draftModels === undefined) ||
    (baseModels !== undefined &&
      draftModels !== undefined &&
      baseModels.length === draftModels.length &&
      baseModels.every((model, index) => model === draftModels[index]));
  if (!sameModels) {
    if (draftModels === undefined) override.models = null;
    else override.models = [...draftModels];
  }
  for (const key of ["modelSuggestions", "thinkingLevel", "color", "icon"] as const) {
    const before = base[key];
    const after = draft[key];
    if (sameSetting(before, after)) continue;
    if (after === undefined) override[key] = null as never;
    else (override[key] as unknown) = structuredClone(after);
  }
  for (const key of ["allow", "block"] as const) {
    if (sameSetting(base.tools?.[key], draft.tools?.[key])) continue;
    override.tools ??= {};
    override.tools[key] = draft.tools?.[key] === undefined ? null : [...draft.tools[key]!];
  }
  return override;
}

function sameSetting(before: unknown, after: unknown): boolean {
  return JSON.stringify(before ?? null) === JSON.stringify(after ?? null);
}

/** Retain existing explicit pins; update only settings actually edited in this draft. */
function updateAgentSettings(
  base: AgentType,
  before: AgentType,
  draft: AgentType,
  existing: AgentSettingsOverride,
): AgentSettingsOverride {
  const result = structuredClone(existing);
  const edits = diffAgentSettings(before, draft);
  const desired = diffAgentSettings(base, draft);
  for (const key of [
    "description",
    "models",
    "modelSuggestions",
    "thinkingLevel",
    "color",
    "icon",
  ] as const) {
    if (!Object.hasOwn(edits, key)) continue;
    if (desired[key] === undefined) delete result[key];
    else (result[key] as unknown) = desired[key];
    if (key === "models") delete result.model;
  }
  if (edits.tools) {
    // Whole-policy clears must keep clearing the untouched sibling, too.
    if (result.tools === null) result.tools = { allow: null, block: null };
    const tools = result.tools ?? {};
    for (const key of ["allow", "block"] as const) {
      if (!Object.hasOwn(edits.tools, key)) continue;
      const value = desired.tools?.[key];
      if (value === undefined) delete tools[key];
      else tools[key] = value;
    }
    if (Object.keys(tools).length) result.tools = tools;
    else delete result.tools;
  }
  return result;
}

export function selectTools(
  policy: AgentType["tools"],
  available: string[],
  mode: ToolFilteringMode = "allowed",
): string[] {
  const names = new Set(available);
  if (mode === "all") return [...names];
  // Ignored lists do not participate in validation or tool selection.
  const relevantPolicy =
    mode === "all-except-blocked"
      ? policy?.block === undefined
        ? {}
        : { block: policy.block }
      : policy;
  const validated = relevantPolicy === undefined ? {} : toolPolicy(relevantPolicy);
  for (const name of [...(validated.allow ?? []), ...(validated.block ?? [])]) {
    if (!names.has(name)) throw new Error(`不可用的工具名： ${name}`);
  }
  const allow = mode === "all-except-blocked" ? names : new Set(validated.allow ?? []);
  const block = new Set(validated.block ?? []);
  return [...names].filter((name) => allow.has(name) && !block.has(name));
}

interface ConfigStoreOptions {
  cwd: string;
  agentDir: string;
  includeProject: boolean;
  bundledDir?: string;
}

export class ConfigStore {
  diagnostics: string[] = [];
  private types = new Map<string, AgentType>();
  private bases = new Map<string, AgentType>();
  private scopeBases = new Map<AgentScope, Map<string, AgentType>>();
  private scopeOverrides = new Map<AgentScope, Map<string, AgentSettingsOverride>>();
  private readonly options: ConfigStoreOptions;

  constructor(options: ConfigStoreOptions) {
    this.options = { ...options };
    this.reload();
  }

  reload(): void {
    this.types.clear();
    this.bases.clear();
    this.scopeBases.clear();
    this.scopeOverrides.clear();
    this.diagnostics = [];
    const layers: [string, NonNullable<AgentType["source"]>][] = [
      [
        this.options.bundledDir ?? fileURLToPath(new URL("../../agents/", import.meta.url)),
        "bundled",
      ],
      ...this.scopeDirectories("user").map(
        (directory): [string, NonNullable<AgentType["source"]>] => [directory, "user"],
      ),
    ];
    if (this.options.includeProject)
      layers.push(
        ...this.scopeDirectories("project").map(
          (directory): [string, NonNullable<AgentType["source"]>] => [directory, "project"],
        ),
      );
    for (const [directory, source] of layers) {
      if (source !== "bundled") {
        this.scopeBases.set(source, structuredClone(this.types));
        this.scopeOverrides.set(source, new Map());
      }
      let files: string[];
      try {
        const stat = assertNotSymlinkPath(directory);
        if (!stat) continue;
        if (!stat.isDirectory())
          throw new Error(`代理目录必须是文件夹： ${directory}`);
        files = readdirSync(directory)
          .filter((file) => file.endsWith(".md") || isAgentOverrideFile(file))
          .sort();
      } catch (error) {
        this.diagnostics.push(`${directory}: ${String(error)}`);
        // An unreadable override layer cannot safely expose lower-precedence policies.
        this.types.clear();
        this.bases.clear();
        continue;
      }
      if (source === "bundled") {
        this.loadBundledLayer(directory, files);
        continue;
      }
      this.applyScopeLayer(directory, source, files);
    }
  }

  /** Bundled layer: full `<name>.md` definitions only; overrides are rejected. */
  private loadBundledLayer(directory: string, files: string[]): void {
    const blocked = new Set<string>();
    const seenNames = new Set<string>();
    for (const file of files) {
      const filePath = join(directory, file);
      if (isAgentOverrideFile(file)) {
        blocked.add(overrideBaseName(file)!);
        this.diagnostics.push(
          `${filePath}: 内置层不允许设置覆盖（<name>.yml）`,
        );
        continue;
      }
      let content = "";
      try {
        if (!lstatSync(filePath).isFile())
          throw new Error("代理定义必须是普通文件，不能是符号链接");
        content = readFileSync(filePath, "utf8");
        const type = parseAgentType(content, filePath);
        if (seenNames.has(type.name)) {
          blocked.add(type.name);
          this.diagnostics.push(`${filePath}: 内置层存在重复的代理名称： ${type.name}`);
          continue;
        }
        seenNames.add(type.name);
        this.types.set(type.name, { ...type, source: "bundled" });
      } catch (error) {
        blocked.add(file.slice(0, -3));
        // Extract declared names even if another field or duplicate key is malformed.
        try {
          const doc = parseDocument(frontmatter(content).yaml);
          if (isMap(doc.contents))
            for (const pair of doc.contents.items) {
              if (
                isScalar(pair.key) &&
                pair.key.value === "name" &&
                isScalar(pair.value) &&
                typeof pair.value.value === "string"
              )
                blocked.add(pair.value.value);
            }
        } catch {
          /* Filename still provides a fail-closed tombstone. */
        }
        this.diagnostics.push(`${filePath}: ${String(error)}`);
      }
    }
    for (const name of blocked) {
      this.types.delete(name);
      this.bases.delete(name);
    }
  }

  /**
   * User/project layer: `<name>.md` is a full fork (replaces the base),
   * `<name>.yml` is a settings-only override merged on top of the base.
   * Having both for one name, duplicate declarations, malformed files, or an
   * override without a base fails closed for that agent name.
   */
  private applyScopeLayer(directory: string, scope: AgentSettingsScope, files: string[]): void {
    const blocked = new Set<string>();
    const forks = new Map<string, { type: AgentType; file: string }>();
    const overrides = new Map<string, { override: AgentSettingsOverride; file: string }>();
    const forkNames = new Set<string>();
    const declareBlocked = (name: string) => {
      blocked.add(name);
    };
    for (const file of files) {
      const filePath = join(directory, file);
      const overrideName = overrideBaseName(file);
      if (overrideName !== undefined) {
        if (!NAME.test(overrideName)) {
          declareBlocked(overrideName);
          this.diagnostics.push(`${filePath}: 覆盖文件名中的代理名称无效`);
          continue;
        }
        let content = "";
        try {
          if (!lstatSync(filePath).isFile())
            throw new Error("代理设置覆盖必须是普通文件，不能是符号链接");
          content = readFileSync(filePath, "utf8");
          const override = parseAgentSettings(content, filePath, overrideName);
          const key = override.name ?? overrideName;
          if (forkNames.has(key)) {
            declareBlocked(key);
            this.diagnostics.push(
              `${filePath}: ${key}.md（完整副本）和 ${key}.yml（设置覆盖）只能保留一个`,
            );
            continue;
          }
          if (overrides.has(key)) {
            declareBlocked(key);
            this.diagnostics.push(
              `${filePath}: ${scope} 层存在重复的代理设置覆盖： ${key}`,
            );
            continue;
          }
          overrides.set(key, { override, file });
        } catch (error) {
          declareBlocked(overrideName);
          try {
            const doc = parseDocument(content);
            if (isMap(doc.contents))
              for (const pair of doc.contents.items) {
                if (
                  isScalar(pair.key) &&
                  pair.key.value === "name" &&
                  isScalar(pair.value) &&
                  typeof pair.value.value === "string"
                )
                  declareBlocked(pair.value.value);
              }
          } catch {
            /* Filename still provides a fail-closed tombstone. */
          }
          this.diagnostics.push(`${filePath}: ${String(error)}`);
        }
        continue;
      }
      let content = "";
      try {
        if (!lstatSync(filePath).isFile())
          throw new Error("代理定义必须是普通文件，不能是符号链接");
        content = readFileSync(filePath, "utf8");
        const type = parseAgentType(content, filePath);
        if (overrides.has(type.name)) {
          declareBlocked(type.name);
          this.diagnostics.push(
            `${filePath}: ${type.name}.md（完整副本）和 ${type.name}.yml（设置覆盖）只能保留一个`,
          );
          continue;
        }
        if (forkNames.has(type.name)) {
          declareBlocked(type.name);
          this.diagnostics.push(
            `${filePath}: ${scope} 层存在重复的代理名称： ${type.name}`,
          );
          continue;
        }
        forkNames.add(type.name);
        forks.set(type.name, { type, file });
      } catch (error) {
        declareBlocked(file.slice(0, -3));
        try {
          const doc = parseDocument(frontmatter(content).yaml);
          if (isMap(doc.contents))
            for (const pair of doc.contents.items) {
              if (
                isScalar(pair.key) &&
                pair.key.value === "name" &&
                isScalar(pair.value) &&
                typeof pair.value.value === "string"
              )
                declareBlocked(pair.value.value);
            }
        } catch {
          /* Filename still provides a fail-closed tombstone. */
        }
        this.diagnostics.push(`${filePath}: ${String(error)}`);
      }
    }
    for (const name of [...forks.keys()].filter((name) => overrides.has(name))) {
      declareBlocked(name);
      this.diagnostics.push(
        `${join(directory, forks.get(name)!.file)} and ${join(directory, overrides.get(name)!.file)}: ` +
          `${name}.md（完整副本）和 ${name}.yml（设置覆盖）只能保留一个`,
      );
    }
    for (const [name, { type, file }] of forks) {
      if (blocked.has(name)) continue;
      const filePath = join(directory, file);
      const base = this.types.get(name);
      const fork: AgentType = {
        ...type,
        source: scope,
        filePath,
        customization: { kind: "fork", scope, filePath },
        baseSource: base?.source,
        baseFilePath: base?.filePath,
      };
      this.bases.set(name, base ? structuredClone(base) : structuredClone(fork));
      this.types.set(name, fork);
    }
    for (const [name, { override, file }] of overrides) {
      if (blocked.has(name)) continue;
      const filePath = join(directory, file);
      const base = this.types.get(name);
      if (!base) {
        declareBlocked(name);
        this.diagnostics.push(
          `${filePath}: 设置覆盖找不到名为 ${JSON.stringify(name)} 的基础代理；` +
            `请先创建 ${name}.md 或移除此覆盖`,
        );
        continue;
      }
      try {
        const merged = mergeAgentSettings(base, { ...override, name });
        this.bases.set(name, structuredClone(base));
        this.scopeOverrides.get(scope)!.set(name, structuredClone(override));
        this.types.set(name, {
          ...merged,
          name,
          source: scope,
          filePath,
          customization: { kind: "override", scope, filePath },
          baseSource: base.source,
          baseFilePath: base.filePath,
        });
      } catch (error) {
        declareBlocked(name);
        this.diagnostics.push(`${filePath}: ${String(error)}`);
      }
    }
    for (const name of blocked) {
      this.types.delete(name);
      this.bases.delete(name);
    }
  }

  list(): AgentType[] {
    return structuredClone([...this.types.values()].sort((a, b) => a.name.localeCompare(b.name)));
  }

  get(name: string): AgentType {
    const type = this.types.get(name);
    if (!type) throw new Error(`未知或无效的代理类型： ${name}`);
    return structuredClone(type);
  }

  canSaveProject(): boolean {
    return this.options.includeProject;
  }

  private preferredScopeDirectory(scope: AgentScope): string {
    if (scope !== "user" && scope !== "project") throw new Error("代理保存范围无效");
    if (scope === "project" && !this.options.includeProject)
      throw new Error("项目代理未启用或项目未受信任");
    return scope === "user"
      ? resolve(this.options.agentDir, SUBAGENT_MANAGER_DIR, AGENTS_DIR)
      : resolve(this.options.cwd, ".pi", "agent", SUBAGENT_MANAGER_DIR, AGENTS_DIR);
  }

  // Manager-owned storage only. Do not scan legacy Pi agent packages.
  private scopeDirectories(scope: AgentScope): string[] {
    return [this.preferredScopeDirectory(scope)];
  }

  private destinationBasePaths(scope: AgentScope, directory: string): string[] {
    if (scope === "user") {
      const base = resolve(this.options.agentDir);
      return [base, join(base, SUBAGENT_MANAGER_DIR), directory];
    }
    const base = resolve(this.options.cwd);
    const projectPi = join(base, ".pi");
    const projectAgent = join(projectPi, "agent");
    return [base, projectPi, projectAgent, join(projectAgent, SUBAGENT_MANAGER_DIR), directory];
  }

  /** Base definition under the top customization, for diffing and read-only display. */
  getBase(name: string): AgentType | undefined {
    const base = this.bases.get(name);
    return base ? structuredClone(base) : undefined;
  }

  /** Loaded definitions in cascade order, including lower-precedence scopes. */
  getLayers(name: string): AgentType[] {
    const current = this.get(name); // Never expose layers of an invalid/blocked agent.
    const layers = new Map<AgentType["source"], AgentType>();
    for (const type of [
      this.scopeBases.get("user")?.get(name),
      this.scopeBases.get("project")?.get(name),
      current,
    ]) {
      if (type) layers.set(type.source, type);
    }
    return structuredClone([...layers.values()]);
  }

  /** Saved sparse keys, including explicit clears and pins equal to the base. */
  getSettingsOverride(name: string, scope: AgentScope): AgentSettingsOverride | undefined {
    const layer = this.getLayers(name).find((type) => type.source === scope);
    if (layer?.customization?.kind !== "override") return undefined;
    const override = this.scopeOverrides.get(scope)?.get(name);
    return override ? structuredClone(override) : undefined;
  }

  /** Definition below a specific save scope; never includes that scope or higher ones. */
  private getScopeBase(name: string, scope: AgentScope): AgentType | undefined {
    const base = this.scopeBases.get(scope)?.get(name);
    return base ? structuredClone(base) : undefined;
  }

  private canPreserveDestination(
    name: string,
    scope: AgentScope,
    original: SaveOrigin | undefined,
    kind: AgentCustomizationKind,
  ): boolean {
    if (
      original?.name !== name ||
      original.source !== scope ||
      typeof original.filePath !== "string" ||
      dirname(resolve(original.filePath)) !== this.preferredScopeDirectory(scope)
    )
      return false;
    const preserved = resolve(original.filePath);
    if (kind === "fork") return preserved.endsWith(".md");
    return AGENT_OVERRIDE_EXTENSIONS.some((extension) => preserved.endsWith(extension));
  }

  destination(
    name: string,
    scope: AgentScope,
    original?: SaveOrigin,
    kind: AgentCustomizationKind = "fork",
  ): string {
    if (!NAME.test(name)) throw new Error("代理名称不安全");
    const directory = this.preferredScopeDirectory(scope);
    if (
      this.canPreserveDestination(name, scope, original, kind) &&
      typeof original?.filePath === "string"
    ) {
      return validatePreservedDestination(
        original.filePath,
        directory,
        kind === "fork" ? [".md"] : [...AGENT_OVERRIDE_EXTENSIONS],
      );
    }
    return resolve(directory, `${name}${kind === "fork" ? ".md" : ".yml"}`);
  }

  private writeContent(filePath: string, name: string, content: string): void {
    const directory = dirname(filePath);
    mkdirSync(directory, { recursive: true });
    const temporary = join(dirname(filePath), `.${name}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
      renameSync(temporary, filePath);
    } finally {
      if (lstatIfPresent(temporary)) unlinkSync(temporary);
    }
  }

  private assertWritableDestination(filePath: string, scope: AgentScope): void {
    const directory = dirname(filePath);
    // Reject redirected destination directories and files before writing.
    for (const path of [...this.destinationBasePaths(scope, directory), filePath]) {
      const stat = assertNotSymlinkPath(path);
      if (path === filePath && stat && !stat.isFile())
        throw new Error(`不安全的代理保存位置： ${filePath}`);
    }
  }

  /** Save a full `<name>.md` fork. Replaces the base definition entirely. */
  save(type: AgentType, scope: AgentScope, original?: SaveOrigin): AgentType {
    const content = serializeAgentType(type);
    const validated = parseAgentType(content);
    const filePath = this.destination(validated.name, scope, original, "fork");
    this.assertWritableDestination(filePath, scope);
    this.writeContent(filePath, validated.name, content);
    this.reload();
    return this.get(validated.name);
  }

  /**
   * Save a settings-only `<name>.yml` override merged on top of the base.
   * The prompt body always comes from the base; only changed settings are
   * written so untouched fields keep tracking bundled updates. Existing pins
   * are retained; `original` is the pre-edit snapshot (also used to avoid
   * copying inherited settings into another scope or from a stale draft).
   */
  saveOverride(name: string, draft: AgentType, scope: AgentScope, original?: AgentType): AgentType {
    if (!NAME.test(name)) throw new Error("代理名称不安全");
    if (draft.name !== name)
      throw new Error("设置覆盖不能重命名代理；请先创建完整副本");
    const base = this.getScopeBase(name, scope);
    if (!base) throw new Error(`设置覆盖找不到名为 ${JSON.stringify(name)} 的基础代理`);
    const before = original ?? this.get(name);
    const existing = this.scopeOverrides.get(scope)?.get(name) ?? {};
    const override =
      before.customization?.kind === "fork"
        ? diffAgentSettings(base, draft)
        : updateAgentSettings(base, before, draft, existing);
    const content = serializeAgentSettings(override);
    parseAgentSettings(content, undefined, name);
    const filePath = this.destination(name, scope, original, "override");
    this.assertWritableDestination(filePath, scope);
    this.writeContent(filePath, name, content);
    this.reload();
    return this.get(name);
  }

  /** Remove a user/project customization so the base definition shows through. */
  removeCustomization(name: string, scope: AgentScope): void {
    const current = this.types.get(name);
    const customization = current?.customization;
    if (!customization || customization.scope !== scope)
      throw new Error(`${JSON.stringify(name)} 在 ${scope} 范围没有定制文件`);
    const resolved = resolve(customization.filePath);
    if (
      dirname(resolved) !== this.preferredScopeDirectory(scope) ||
      (!resolved.endsWith(".md") &&
        !AGENT_OVERRIDE_EXTENSIONS.some((extension) => resolved.endsWith(extension)))
    )
      throw new Error(`不安全的代理保存位置： ${resolved}`);
    const stat = lstatIfPresent(resolved);
    if (!stat?.isFile()) throw new Error(`不安全的代理保存位置： ${resolved}`);
    unlinkSync(resolved);
    this.reload();
  }
}

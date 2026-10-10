import { stripTerminalSequences } from "@earendil-works/pi-tui";

const SUMMARY_CHARS = 120;

/** 活动与紧凑工具标题共用参数摘要，只取有辨识度的字段，不展示输出或大段正文。 */
export function toolSummary(name: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const fields = args as Record<string, unknown>;
  const first = (keys: readonly string[]): string => {
    for (const key of keys) {
      const value = fields[key];
      if (typeof value === "string" && value) return value;
    }
    return "";
  };
  const raw = name === "bash" || name === "powershell" ? first(["command"])
    : name === "grep" || name === "find" ? first(["pattern", "path"])
      : first(["path", "file_path", "pattern", "command", "query", "message", "task", "name"]);
  const oneLine = stripTerminalSequences(raw).replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").replace(/\s+/g, " ").trim();
  return oneLine.length > SUMMARY_CHARS ? `${oneLine.slice(0, SUMMARY_CHARS - 1)}…` : oneLine;
}

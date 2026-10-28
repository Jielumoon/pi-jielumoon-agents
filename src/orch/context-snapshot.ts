import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { buildSessionContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";

/** 模型请求的投影与随后新增的原始尾部；绝不恢复被上下文扩展隐藏的旧消息。 */
export class ModelContextSnapshot {
  private value?: {
    sessionId: string;
    leafId: string | null;
    messages: AgentMessage[];
  };

  capture(messages: AgentMessage[], manager: ExtensionContext["sessionManager"]): void {
    this.value = {
      sessionId: manager.getSessionId(),
      leafId: manager.getLeafId(),
      messages: structuredClone(messages),
    };
  }

  read(manager: ExtensionContext["sessionManager"]): AgentMessage[] {
    const branch = manager.getBranch();
    const value = this.value;
    if (!value && buildSessionContext(branch).messages.length === 0) {
      this.capture([], manager);
      return [];
    }
    const boundary = value?.leafId === null ? -1 : branch.findIndex(entry => entry.id === value?.leafId);
    const tail = branch.slice(boundary + 1);
    if (
      !value || value.sessionId !== manager.getSessionId() ||
      (value.leafId !== null && boundary === -1) ||
      tail.some(entry => entry.type === "compaction" || entry.type === "branch_summary")
    ) {
      throw new Error("尚无当前父线程的模型上下文快照。请先让父线程运行一轮，或使用独立根路径（/agents fresh:）启动。");
    }
    return structuredClone([...value.messages, ...buildSessionContext(tail).messages]);
  }
}

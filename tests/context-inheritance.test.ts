import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { ModelContextSnapshot } from "../src/orch/context-snapshot.ts";
import { ThreadManager } from "../src/orch/manager.ts";
import type { DriverOptions } from "../src/types.ts";
import { withOfflineHarness } from "./helpers/integrationHarness.ts";

const answer = (text: string): AssistantMessage => ({
  role: "assistant", content: [{ type: "text", text }],
  provider: "integration-test", model: "offline", api: "openai-completions",
  stopReason: "stop", timestamp: Date.now(),
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});
const call = (name: string, args: JsonObject): AssistantMessage => ({
  ...answer(""), stopReason: "toolUse",
  content: [{ type: "toolCall", id: `call-${name}`, name, arguments: args }],
});

// 与 Magic Context 一样只改请求消息，不改 JSONL；嵌套线程不再替调用方补做压缩。
const projectionExtension = `export default function (pi) {
  pi.on("context", (event, ctx) => {
    const path = ctx.sessionManager.getBranch().find(e => e.type === "custom" && e.data?.threadPath)?.data.threadPath;
    if (path?.endsWith("/nested")) return;
    return { messages: event.messages.map(message => {
      const text = typeof message.content === "string" ? message.content :
        (message.content ?? []).filter(block => block.type === "text").map(block => block.text).join(" ");
      if (!text.includes("RAW_HISTORY")) return message;
      return { ...message, content: typeof message.content === "string" ? "PROJECTED_CONTEXT" :
        [{ type: "text", text: "PROJECTED_CONTEXT" }] };
    }) };
  });
  pi.registerTool({ name: "large_history", label: "历史", description: "产生需要压缩的历史",
    parameters: { type: "object", properties: {} },
    async execute() { return { content: [{ type: "text", text: "RAW_HISTORY " + "旧历史 ".repeat(60000) }], details: {} }; }
  });
}`;

test("快照保留请求后新增消息，拒绝未处理历史及失效分支", () => {
  const manager = SessionManager.inMemory();
  const emptySnapshot = new ModelContextSnapshot();
  assert.deepEqual(emptySnapshot.read(manager), []);
  manager.appendMessage({ role: "user", content: "原始历史", timestamp: 1 });
  assert.equal(emptySnapshot.read(manager).length, 1, "已知空会话保留之后新增的消息");
  const snapshot = new ModelContextSnapshot();
  assert.throws(() => snapshot.read(manager), /尚无.*模型上下文快照/);
  snapshot.capture([{ role: "user", content: "压缩后的历史", timestamp: 1 }], manager);
  const latest = answer("最新回答");
  manager.appendMessage(latest);
  const inherited = snapshot.read(manager);
  assert.equal(inherited.length, 2);
  assert.deepEqual(inherited, [{ role: "user", content: "压缩后的历史", timestamp: 1 }, latest]);
  inherited.length = 0;
  assert.equal(snapshot.read(manager).length, 2, "读取不暴露缓存引用");

  manager.resetLeaf();
  manager.appendMessage({ role: "user", content: "另一分支", timestamp: 2 });
  assert.throws(() => snapshot.read(manager), /尚无.*模型上下文快照/);
  snapshot.capture(manager.buildSessionContext().messages, manager);
  manager.newSession();
  assert.throws(() => snapshot.read(manager), /尚无.*模型上下文快照/);
});

test("快照之后发生原生压缩，须重新处理上下文才能继续继承", () => {
  const manager = SessionManager.inMemory();
  manager.appendMessage({ role: "user", content: "旧历史", timestamp: 1 });
  const snapshot = new ModelContextSnapshot();
  snapshot.capture(manager.buildSessionContext().messages, manager);
  manager.appendCompaction("原生压缩摘要", manager.getLeafId()!, 1000);
  assert.throws(() => snapshot.read(manager), /尚无.*模型上下文快照/);
  snapshot.capture(manager.buildSessionContext().messages, manager);
  assert.ok(snapshot.read(manager).length > 0);
});

for (const nested of [false, true]) {
  test(`${nested ? "嵌套" : "主线程"}继承请求投影，不重新展开被 context 扩展压缩的历史`, { timeout: 15000 }, async () => {
    let extensionFile = "";
    await withOfflineHarness({
      agentFiles: { worker: "---\nname: worker\ndescription: 执行任务\ntools:\n  allow: [large_history, agent_spawn]\n---\n执行任务。\n" },
      managerSettings: { subagentExtensions: nested },
      extensionFactories: [async (pi) => {
        const extension = await import(pathToFileURL(extensionFile).href);
        extension.default(pi);
      }],
      onRequest(request) {
        if (!request.path) return request.pathCall === 1
          ? call("agent_spawn", { path: "parent", type: "worker", task: "继承上下文", wait: true })
          : answer("主线程结束");
        if (nested && request.path === "/root/parent") {
          if (request.pathCall === 1) return call("large_history", {});
          if (request.pathCall === 2) return call("agent_spawn", {
            path: "nested", type: "worker", task: "检查压缩后的历史", wait: true,
          });
        }
        return answer("子线程结束");
      },
    }, async ({ cwd, directory: agentDir, open, requests, errors }) => {
      await mkdir(join(agentDir, "extensions"), { recursive: true });
      await writeFile(join(agentDir, "package.json"), '{"type":"module"}');
      extensionFile = join(agentDir, "extensions", "projection.ts");
      await writeFile(extensionFile, projectionExtension);
      const manager = SessionManager.create(cwd);
      manager.appendMessage({ role: "user", content: "RAW_HISTORY " + "旧历史 ".repeat(60000), timestamp: 1 });
      const session = await open(manager);
      await session.prompt("请委派并携带当前上下文");
      const inherited = requests.find(request => request.path === (nested ? "/root/parent/nested" : "/root/parent"));
      assert.ok(inherited, "实际发起子线程模型请求");
      assert.equal(inherited.messagesText.includes("PROJECTED_CONTEXT"), true, "携带处理后的模型上下文");
      assert.equal(inherited.messagesText.includes("RAW_HISTORY"), false, "不能继承被隐藏的原始历史");
      // 系统声明含工具 schema，不属于继承历史的大小。
      const history = JSON.parse(inherited.messagesText).filter((message: { role: string }) => message.role !== "system");
      assert.ok(JSON.stringify(history).length < 10000, "请求不会复活数十万字的原始历史");
      assert.deepEqual(errors, []);
    });
  });
}

test("嵌套父线程即时和延迟打开时都读取投影，不回退原始历史", async () => {
  for (const reopen of [false, true]) {
    const created: DriverOptions[] = [];
    const createManager = () => new ThreadManager({
      rootSnapshot: () => [],
      getType: () => ({ name: "worker", description: "测试", systemPrompt: "测试" }),
      toolsFor: () => [],
      createDriver: async (options) => {
        created.push(options);
        return {
          sessionFile: `/tmp/context-${options.path.replaceAll("/", "-")}.jsonl`,
          prompt: async () => {}, steer: async () => {}, followUp: async () => {},
          snapshot: () => [{ role: "user", content: "RAW_HISTORY", timestamp: 1 }],
          contextSnapshot: () => [{ role: "user", content: "PROJECTED_CONTEXT", timestamp: 1 }],
          output: () => "结果", abort: async () => {}, dispose() {}, sendUpdate() {},
        };
      },
    });
    let manager = createManager();
    try {
      await manager.spawn("/root", { path: "parent", type: "worker", task: "父任务" });
      if (reopen) {
        const saved = manager.saved();
        await manager.shutdown();
        manager = createManager();
        manager.restore(saved);
      }
      await manager.spawn("/root", { path: "/root/parent/nested", type: "worker", task: "嵌套任务" });
      const child = created.find((options) => options.path === "/root/parent/nested")!;
      assert.ok(child);
      assert.match(JSON.stringify(child.inherited), /PROJECTED_CONTEXT/);
      assert.doesNotMatch(JSON.stringify(child.inherited), /RAW_HISTORY/);
    } finally {
      await manager.shutdown();
    }
  }
});

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ThreadManager } from "../src/orch/manager.ts";
import { DurableMailbox, buildQueuedUserMessage, MAILBOX_FIELD } from "../src/orch/mailbox.ts";
import type { AgentDriver, DriverOptions, ThreadEvent, ThreadOrigin, ThreadView } from "../src/types.ts";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const task = { path: "/root/worker", type: "worker", task: "初始任务", wait: false };

function fixture(t: TestContext, gate?: Promise<void>, onEvent?: (event: ThreadEvent) => void) {
  const drivers = new Map<string, {
    options: DriverOptions;
    prompts: string[];
    inputs: { mode: string; message: string; origin?: ThreadOrigin }[];
    aborts: number;
    disposed: boolean;
    rejectFollowUp: boolean;
    finish(): void;
  }>();
  const events: ThreadEvent[] = [];
  const manager = new ThreadManager({
    rootSnapshot: () => [],
    getType: () => ({ name: "worker", description: "测试", systemPrompt: "测试线程" }),
    toolsFor: () => [],
    onEvent: (event) => { events.push(event); onEvent?.(event); },
    createDriver: async (options) => {
      await gate;
      let finish = () => {};
      let fail = (_error: Error) => {};
      const data = {
        options,
        prompts: [] as string[],
        inputs: [] as { mode: string; message: string; origin?: ThreadOrigin }[],
        aborts: 0,
        disposed: false,
        rejectFollowUp: false,
        finish: () => finish(),
      };
      drivers.set(options.path, data);
      const driver: AgentDriver = {
        sessionFile: `/tmp/takeover-${options.path.replaceAll("/", "-")}.jsonl`,
        prompt: (message) => {
          data.prompts.push(message);
          return new Promise<void>((resolve, reject) => {
            finish = resolve;
            fail = reject;
          });
        },
        steer: async (message, origin) => { data.inputs.push({ mode: "steer", message, origin }); },
        followUp: async (message, origin) => {
          if (data.rejectFollowUp) return false;
          data.inputs.push({ mode: "followUp", message, origin });
          return true;
        },
        snapshot: () => [],
        output: () => "保留的结果",
        abort: async () => { data.aborts++; fail(new Error("Subagent run aborted")); },
        dispose: () => { data.disposed = true; },
        sendUpdate: () => {},
      };
      return driver;
    },
  });
  t.after(() => manager.shutdown());
  return { manager, drivers, events, model: manager.scope("/root"), user: manager.scope("/root", { origin: "user" }) };
}

test("首次 spawn 保留作用域来源，模型入口仍默认 model", async (t) => {
  const f = fixture(t);
  for (const origin of ["user", "model"] as const) {
    const path = `/root/${origin}`;
    await f[origin].spawn({ ...task, path });
    await tick();
    f.drivers.get(path)!.finish();
    await f.model.wait(path);
    const settled = f.events.find((event) => event.kind === "settled" && event.thread.path === path);
    assert.equal(settled?.kind === "settled" && settled.origin, origin);
  }
});

test("接管只上锁；模型控制被拒绝，用户输入不改写模型运行来源", async (t) => {
  const f = fixture(t);
  await f.model.spawn(task);
  await tick();
  const driver = f.drivers.get(task.path)!;
  assert.equal(f.user.acquireTakeover(task.path).takeover, true);
  f.user.acquireTakeover(task.path);
  assert.equal(driver.aborts, 0);
  await assert.rejects(f.model.steer(task.path, "模型插话"), /under user takeover/);
  await assert.rejects(f.model.steer(task.path, undefined, 30_000), /under user takeover/);
  await assert.rejects(f.model.stop(task.path), /under user takeover/);
  await f.user.steer(task.path, "用户插话");
  await f.user.steer(task.path, "稍后处理", undefined, "followUp");
  assert.deepEqual(driver.inputs, [
    { mode: "steer", message: "用户插话", origin: "user" },
    { mode: "followUp", message: "稍后处理", origin: "user" },
  ]);
  const child = f.manager.scope(task.path);
  child.update("接管期间仍可报告进度");
  child.pause("接管期间仍可自行暂停");
  driver.finish();
  assert.equal((await f.model.wait(task.path)).state, "paused");
  const settled = f.events.find((event) => event.kind === "settled")!;
  assert.equal(settled.kind === "settled" && settled.origin, "model");
  assert.equal(settled.thread.takeover, true);
  f.user.releaseTakeover(task.path);
  f.user.releaseTakeover(task.path);
  const notices = f.events.filter((event) => event.kind === "update" && event.message.includes("退出接管"));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].kind === "update" && notices[0].recipient, "/root");
  assert.equal(notices[0].thread.takeover, undefined);
});

test("追加消息遇到收尾拒收时，等待落定并在同一会话恢复，不丢用户来源", async (t) => {
  const f = fixture(t);
  await f.model.spawn(task);
  await tick();
  const driver = f.drivers.get(task.path)!;
  driver.rejectFollowUp = true;
  let sent = false;
  const sending = f.user.steer(task.path, "收尾期间的追加消息", undefined, "followUp")
    .then(() => { sent = true; });
  await tick();
  assert.equal(sent, false);
  assert.deepEqual(driver.inputs, []);
  driver.finish();
  await sending;
  await tick();
  assert.equal(f.drivers.get(task.path), driver);
  assert.deepEqual(driver.prompts, [task.task, "收尾期间的追加消息"]);
  driver.finish();
  await f.model.wait(task.path);
  const settled = f.events.filter((event) => event.kind === "settled");
  assert.deepEqual(settled.map((event) => event.origin), ["model", "user"]);
});

test("模型停止祖先须原子检查全部接管后代，用户停止保持原 targets", async (t) => {
  for (const paused of [false, true]) {
    await t.test(paused ? "已暂停的接管后代" : "运行中的接管后代", async (t) => {
      const f = fixture(t);
      const parent = "/root/parent";
      const held = `${parent}/held`;
      const sibling = `${parent}/sibling`;
      await f.model.spawn({ ...task, path: parent });
      await tick();
      await f.model.spawn({ ...task, path: held });
      await f.model.spawn({ ...task, path: sibling });
      await tick();
      if (paused) {
        f.user.requestPause(held);
        f.drivers.get(held)!.finish();
        await f.model.wait(held);
      }
      f.user.acquireTakeover(held);
      const before = f.model.list();
      await assert.rejects(f.model.stop(parent), /under user takeover/);
      assert.deepEqual(f.model.list(), before);
      for (const driver of f.drivers.values()) {
        assert.equal(driver.aborts, 0);
        assert.equal(driver.options.signal.aborted, false);
      }
      await f.user.stop(parent);
      assert.equal(f.model.get(parent).state, "stopped");
      assert.equal(f.model.get(sibling).state, "stopped");
      assert.equal(f.model.get(held).state, paused ? "paused" : "stopped");
      await assert.rejects(f.user.steer(held, "恢复后代"), /Cannot continue under stopped ancestor/);
    });
  }
});

test("后代控制遵守原有访问范围，未接管线程仍可由模型停止", async (t) => {
  const f = fixture(t);
  await f.model.spawn(task);
  await tick();
  const sibling = f.manager.scope("/other", { origin: "user" });
  for (const act of [
    () => sibling.requestPause(task.path),
    () => sibling.interrupt(task.path),
    () => sibling.acquireTakeover(task.path),
    () => sibling.releaseTakeover(task.path),
  ]) await assert.rejects(async () => act(), /access|descendant/i);
  assert.equal((await f.model.stop(task.path)).state, "stopped");
});

test("边界暂停不 abort、不交回答案，用户随后复用同一 session 恢复", async (t) => {
  const f = fixture(t);
  await f.model.spawn(task);
  await tick();
  const driver = f.drivers.get(task.path)!;
  assert.equal(f.user.requestPause(task.path, "等待确认").state, "running");
  assert.equal(driver.options.shouldPause(), true);
  assert.equal(driver.aborts, 0);
  driver.finish();
  assert.equal((await f.model.wait(task.path)).state, "paused");
  assert.equal(f.model.output(task.path), "");
  await f.user.steer(task.path, "继续完成", undefined, "followUp");
  await tick();
  assert.equal(f.drivers.get(task.path), driver);
  assert.equal(driver.options.shouldPause(), false);
  assert.deepEqual(driver.prompts, [task.task, "继续完成"]);
  driver.finish();
  assert.equal((await f.model.wait(task.path)).state, "completed");
  const origins = f.events.filter((event) => event.kind === "settled").map((event) => event.origin);
  assert.deepEqual(origins, ["model", "user"]);
});

test("立即中断记为 paused，保留 session，释放后用户这一轮仍是 user 来源", async (t) => {
  const f = fixture(t);
  await f.model.spawn(task);
  await tick();
  const driver = f.drivers.get(task.path)!;
  const sessionFile = f.model.get(task.path).sessionFile;
  f.user.acquireTakeover(task.path);
  const interrupted = await f.user.interrupt(task.path);
  assert.equal(interrupted.state, "paused");
  assert.equal(interrupted.error, undefined);
  assert.equal(interrupted.status, "Interrupted by user");
  assert.equal(interrupted.sessionFile, sessionFile);
  assert.equal(driver.aborts, 1);
  await f.user.steer(task.path, "用户恢复");
  f.user.releaseTakeover(task.path);
  await tick();
  driver.finish();
  await f.model.wait(task.path);
  const settled = f.events.filter((event) => event.kind === "settled").at(-1)!;
  assert.equal(settled.origin, "user");
  assert.equal(settled.thread.takeover, undefined);
});

test("starting 中断取消未完成的驱动初始化，不发送首次请求", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const f = fixture(t, gate);
  await f.model.spawn(task);
  await tick();
  assert.equal(f.model.get(task.path).state, "starting");
  assert.equal((await f.user.interrupt(task.path)).state, "paused");
  release();
  await tick();
  const driver = f.drivers.get(task.path)!;
  assert.deepEqual(driver.prompts, []);
  assert.equal(driver.disposed, true);
  assert.equal(f.model.get(task.path).error, undefined);
});

test("等待启动期间被用户接管，模型 steer 重新检查锁且不入队", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const f = fixture(t, gate);
  await f.model.spawn(task);
  const steering = assert.rejects(f.model.steer(task.path, "不应入队"), /under user takeover/);
  f.user.acquireTakeover(task.path);
  release();
  await steering;
  assert.deepEqual(f.drivers.get(task.path)!.inputs, []);
});

for (const action of ["interrupt", "stop"] as const) {
  for (const mode of ["steer", "followUp"] as const) {
    test(`starting ${action} 取消先前等待的 ${mode}，之后明确恢复仍可运行`, async (t) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const f = fixture(t, gate);
      try {
        await f.model.spawn(task);
        await tick();
        const pending = assert.rejects(
          f.model.steer(task.path, "取消前已排队的消息", undefined, mode),
          /cancelled while waiting/i,
        );
        const cancelled = f.user[action](task.path);
        release();
        const [, result] = await Promise.all([pending, cancelled]);
        await tick();
        const state = action === "stop" ? "stopped" : "paused";
        assert.equal(result.state, state);
        assert.equal(f.model.get(task.path).state, state);
        assert.deepEqual(f.drivers.get(task.path)?.prompts ?? [], []);
        await f.user.steer(task.path, "取消之后明确恢复");
        await tick();
        const driver = f.drivers.get(task.path)!;
        assert.deepEqual(driver.prompts, ["取消之后明确恢复"]);
        driver.finish();
        assert.equal((await f.user.wait(task.path)).state, "completed");
      } finally {
        release();
        for (const driver of f.drivers.values()) driver.finish();
      }
    });
  }
}

test("停止的收尾不等待或覆盖 settled 回调中明确启动的新运行", async (t) => {
  let resumed: Promise<ThreadView> | undefined;
  const f = fixture(t, undefined, (event) => {
    if (event.kind === "settled" && event.thread.state === "stopped" && !resumed)
      resumed = f.user.steer(task.path, "停止之后的新任务");
  });
  await f.model.spawn(task);
  await tick();
  const stopping = f.user.stop(task.path);
  await tick();
  assert.ok(resumed);
  await resumed;
  assert.equal(f.user.get(task.path).state, "running");
  f.drivers.get(task.path)!.finish();
  await stopping;
  assert.equal((await f.user.wait(task.path)).state, "completed");
});

test("复用缓存驱动的 starting 中断也不会在 abort 后启动请求", async (t) => {
  const f = fixture(t);
  await f.model.spawn(task);
  await tick();
  const driver = f.drivers.get(task.path)!;
  driver.finish();
  await f.model.wait(task.path);
  const resumed = f.user.steer(task.path, "不应启动");
  const interrupted = f.user.interrupt(task.path);
  await resumed;
  assert.equal((await interrupted).state, "paused");
  assert.deepEqual(driver.prompts, [task.task]);
});

test("静默清锁不发事件，saved 不持久化接管，restore 和 shutdown 清锁", async (t) => {
  const f = fixture(t);
  await f.model.spawn(task);
  await tick();
  f.user.acquireTakeover(task.path);
  const count = f.events.length;
  f.user.releaseTakeover(task.path, { notify: false });
  assert.equal(f.events.length, count);
  assert.equal(f.model.get(task.path).takeover, undefined);
  f.user.acquireTakeover(task.path);
  const saved = f.manager.saved();
  assert.equal("takeover" in saved[0].view, false);
  assert.equal("runOrigin" in saved[0].view, false);
  Object.assign(saved[0].view, { takeover: true });
  const restored = fixture(t);
  restored.manager.restore(saved);
  assert.equal(restored.model.get(task.path).state, "paused");
  assert.equal(restored.model.get(task.path).takeover, undefined);
  assert.equal(restored.events.length, 0);
  const beforeShutdown = f.events.length;
  await f.manager.shutdown();
  assert.equal(f.model.get(task.path).takeover, undefined);
  assert.equal(f.events.length, beforeShutdown);
  assert.doesNotThrow(() => f.user.releaseTakeover(task.path, { notify: false }));
});

test("settled 回调同步恢复时不清掉新运行来源，超时携带 user 来源", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let resumed: Promise<ThreadView> | undefined;
  const f = fixture(t, undefined, (event) => {
    if (event.kind === "settled" && event.origin === "model")
      resumed = f.user.steer(task.path, "回调中恢复", 30_000);
  });
  await f.model.spawn(task);
  await tick();
  f.drivers.get(task.path)!.finish();
  await f.model.wait(task.path);
  assert.ok(resumed);
  await resumed;
  await tick();
  t.mock.timers.tick(30_000);
  const timeout = f.events.find((event) => event.kind === "timeout")!;
  assert.equal(timeout.origin, "user");
  assert.equal(timeout.thread.state, "running");
  f.drivers.get(task.path)!.finish();
  await f.model.wait(task.path);
});

test("mailbox origin 可选且解析宽容，旧条目和未知来源按 model 处理", () => {
  const session = SessionManager.inMemory();
  for (const [id, origin] of [["old", undefined], ["future", "future-source"], ["user", "user"]])
    session.appendCustomEntry("pi-subagent:mailbox:accepted:v2", {
      id, kind: "followUp", content: id, timestamp: 1, ...(origin ? { origin } : {}), extra: "未知字段",
    });
  const mailbox = new DurableMailbox(session);
  assert.deepEqual(mailbox.pending().map((entry) => buildQueuedUserMessage(entry)[MAILBOX_FIELD].origin),
    ["model", "model", "user"]);
  const accepted = mailbox.accept("steer", "新输入", 2, "user");
  assert.equal(accepted.origin, "user");
  assert.equal(new DurableMailbox(session).pending().at(-1)!.origin, "user");
});

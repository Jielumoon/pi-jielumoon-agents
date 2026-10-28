# Tools and UI

Use [commands](#commands) to manage agents yourself, or let the main agent use the [tools](#model-facing-tools) below. For context inheritance, saved sessions, and resuming work, see [Threads and lifecycle](threads.md).

## Tool picker

The allow/block tool picker lists session tools flat, except MCP tools named `mcp__<mcp>__<tool>`: those are grouped under one `mcp__<mcp>` row, collapsed by default. The row shows `[x]`, `[ ]` or `[-]` (mixed) and Enter toggles every tool in the group. Right expands the group, Left collapses it (Left on a child also collapses and selects the group). While searching, matching groups are expanded automatically.

## Model-facing tools

| Tool           | Purpose                                              |
| -------------- | ---------------------------------------------------- |
| `agent_types`  | Names, descriptions, resolved models and thinking    |
| `agent_spawn`  | Start `{path, type, task, wait?, timeoutMs?}`. Waits by default. |
| `agent_wait`   | Wait for settlement; optional `timeoutMs`            |
| `agent_steer`  | Send `{path, message?, timeoutMs?}`; queues/resumes and/or re-arms timeout|
| `agent_status` | Inspect one path or list visible threads             |
| `agent_update` | Child: report progress                               |
| `agent_pause`  | Child: pause without an answer                       |
| `agent_stop`   | Cancel a descendant and its subtree                  |
| `agent_output` | Page through long final answers by character offset  |

`agent_types` returns one compact line per type, with the model and effective thinking level
that a new child of the caller would use under current settings. Unresolvable types are
marked unavailable with a reason. Preference lists, advisory model suggestions and UI metadata
are omitted. Spawning under another parent path can change inherited settings.

```json
{
  "path": "controller-security-research",
  "type": "architect",
  "task": "Investigate controller security and plan the change",
  "wait": false
}
```

Then `agent_wait` or `agent_status` on `/root/controller-security-research`.

Child progress and completion notifications are retained in the main agent's context without adding visible chat messages. When a detached (`wait: false`) agent completes, fails or is stopped, the main agent receives a message event that starts a new turn if it is idle (or right after its current turn settles), so it never has to poll. Progress updates and foreground results do not start a turn. The opt-in **[labs] Final Recap** setting changes this: completion messages for async agents are recorded without waking the main agent, and once **all outstanding async agents have reported**, one recap turn summarizes them. Enabling it uses more tokens and context. Use the Agents widget, `/agents tree`, or `agent_output` to inspect child status and answers. With the opt-in **[labs] Housekeeping model**, `/agents tree` shows a model-written one-line summary of each running agent's current work in place of its raw tool-call line (see [settings](settings.md#labs-housekeeping-model-housekeepingenabled-housekeepingmodel)).

用户手动启动／恢复的轮次，以及接管中的线程，其结果和超时只进入主上下文，不主动唤醒主线程或生成 Final Recap。模型不能控制接管中的线程，也不能通过停止祖先间接停止它。运行中插入用户消息不会改变原轮次来源。

`agent_spawn` accepts an optional `timeoutMs` (30000–300000, i.e. 30s–5min; out-of-range values are rejected; no timeout when omitted). If the child is still running when it elapses, the parent receives an event (always waking an idle main agent, even in recap mode) with the child's state, status, elapsed time, tokens and recent output. The child is **not** stopped; the parent decides to wait, steer or stop it. The timer is cleared when the child completes, fails, stops or is cancelled, and on session shutdown. It is not re-armed when a child is later resumed with `agent_steer`. `agent_steer` also accepts `timeoutMs` (same 30s–5min range) and `message` is then optional: `timeoutMs` alone only re-arms a running child's timer from now (no steering or resume; error if the child is not running), e.g. after a timeout event shows it is still progressing; with both, the child is steered/resumed and the timer re-armed. At least one of the two is required.

## Parallel and nested work

- Launch **all independent siblings with `wait: false`, then wait**. Spawning one foreground child and waiting before the next is sequential.
- Nesting works the same way: `/root` launches `team-a` and `team-b`; each launches its own workers.
- Only `architect` delegates among bundled types. A custom coordinator needs `agent_spawn` and `agent_wait` in `tools.allow`.
- Limits are shared across the tree — see [settings](settings.md#max-levels-maxlevels).

## Commands

| Command                       | Does                                                                                                                                                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/agents`, `/agents settings` | [Settings](settings.md) dialog. **Agent definitions** jumps to the type editor.                                                                                                                                                                   |
| `/agents types`               | Type browser and editor — see [custom agents](custom-agents.md#editing-in-the-tui)                                                                                                                                                                |
| `/agents tree [path]`         | 任务中心；可预选线程，筛选、查看详情和进入原生预览。 |
| `/agents attach [path]`       | 直接进入指定线程并接管。 |
| `/agents fork:<agent> <task>` | 用户启动任务，继承主会话上下文。 |
| `/agents fresh:<agent> <task>` | 用户启动独立根任务，不继承上下文。 |
| `/agents import`              | [Import picker](importing-agents.md)                                                                                                                                                                                                              |
| `/agents reload`              | Reload definitions and settings; show diagnostics                                                                                                                                                                                                 |
| `/agents reap`                | 确认后回收已完成线程并清理属于当前主会话的子会话文件。等待关闭钩子后复验目录、所有权和父会话；关闭失败则保留文件。主会话、其它 owner／目录外文件不会删除。 |

### `/agents tree` keys

| Key         | Action                                            |
| ----------- | ------------------------------------------------- |
| ↑↓          | Select                                            |
| ← / Esc     | 返回主对话                                        |
| PgUp / PgDn | Scroll                                            |
| Enter / → / a | 查看选中线程                                    |
| i           | Existing actions: steer, stop, output, transcript |
| / / t       | 筛选／切换详情                                    |
| Ctrl+Q      | Return directly to Main                           |

Refreshes every second and keeps your selection, collapse state and scroll position.

### Live agent navigation

全屏预览复用 SDK 原生消息和工具组件，支持 Markdown、嵌套工具、耗时及主题配色；未知扩展工具使用通用展示。**Ctrl+O** 在浏览和输入时切换两档：默认 **compact** 只显示工具摘要和自定义消息标题，**full** 展示完整工具输出、自定义正文及思考内容。用户和助手正文保持完整；浏览时 **t** 也可切换详情。继承上下文默认隐藏，**c** 切换。单纯观察不会启动线程或切换会话；不运行外部扩展 renderer，终端控制字符会被清理，图片沿用 SDK 原生显示设置。

- 默认进入只读观察，**T** 切换接管，接管后 **Tab** 切到输入。**Enter** 向选中线程发送消息：运行中排队，暂停／完成／停止线程恢复保留会话。空输入不发送；失败保留草稿。**p** 暂停、**x/Ctrl+X** 中断、**s** 在当前视图内确认停止，退出或销毁视图释放接管。
- **Tab** switches between steering input and transcript controls. While typing, **c/t/l/r** are ordinary text and **Home/End** move the input cursor. Pasting never submits by itself.
- **Up/Down、PageUp/PageDown** 滚动并暂停跟随。在宿主全屏模式中，鼠标位于正文时滚轮同样生效；行数与 Alt 倍率由宿主管理。右侧滚动条可点击定位和拖动，正文工具点击按实际滚动坐标转发。浏览时 **Home** 到开头，**End/l** 恢复尾部跟随；每个线程保存自己的位置。
- **Ctrl+R** (or **r** with transcript controls focused) retries an unavailable observation without starting a turn. Starting threads are watchable; stopped/completed threads remain readable.
- Frames are sanitized, viewport-bounded and coalesced during bursts. Exit, root replacement and shutdown release observers/timers. Streaming deltas never enter persisted thread events.

#### Arrow-key shortcuts

存在活跃线程（包括暂停或接管中的线程）时，在主输入开头或空输入按 **Left (←)** 打开任务中心。其它位置保留光标行为，自动补全、跳转、粘贴和自定义快捷键优先；导航保留草稿和光标，不要求主线程空闲。`/agents tree` 不受活跃状态限制。

在主输入末尾或空输入按 **Right (→)**：`jielumoon` 风格切换收起／展开，Left 仍直接进入任务中心；`default` 风格收起为状态摘要，Left 先展开、再进入任务中心。这些操作不保存配置；新会话、切换或重载恢复配置模式。任务中心的 Right 进入预览，Esc 返回主对话，不改已有收起状态。配置为 Minimal 时直接打开任务中心，不额外展开 widget。

已有其它扩展的编辑器时，导航装饰现有实例，保留输入、历史、光标和其渲染；无法安全装饰时保留原编辑器。编辑器工厂的装饰标记继续用于所有权识别。初始启动沿用宿主历史恢复，重装只补一次历史；会话树重建保留现有编辑器。

While navigation is open, the host fullscreen search shortcut is temporarily disabled through public keybindings to avoid stacking a second host overlay. The prior binding owner is restored only if no other extension replaced it. **Known host limitation:** if an unrelated extension stacks another overlay above navigation, Pi's custom-UI completion can close the newer overlay instead. Avoid concurrent extension-owned overlays; a host identity-targeted completion API is needed to remove this limitation. No private host access or unsupported overlay-lifecycle workaround is used.

Run `python3 scripts/live-agent-navigation-smoke.py` after `npm install` for credential-free, offline POSIX PTY checks in regular/fullscreen mode (idle Left gating, explicit command entry, root return, resize and host-search suppression). No model prompts are submitted. Broader manual acceptance covers concurrent live turns, autocomplete/paste/undo interactions, remapped shortcuts and rich custom content.

## Agents widget

默认 `widgetStyle: "jielumoon"` 按父线程分组，保留自己的布局和暂停／接管状态。下面两种树／摘要布局适用于 `widgetStyle: "default"`，显示模式仍由 **Status Widget** 选择：

- **Full** (default): the existing compact tree, at most twelve lines.
- **Minimal**: a summary line such as `3 running, 2 stopped, 1 failed, 1 paused    ↑12k ↓3k`, with semantic theme colors. Starting agents count as running; completed agents are counted when present. Token totals include only currently starting/running agents, not the main conversation or settled threads. Use `/agents tree` for details.

主轮次结束且没有运行中的子线程时，default 布局收起为状态摘要，仍保留浏览提示。`/agents tree` 随时可查看保留线程；自动 Final Recap 保留当前批次结果。Right 的临时收起状态不会改写持久设置。

In full mode:

- One row per agent: colored type pill, path, state, task, active time, input `↑` / output `↓` tokens. With **[labs] Housekeeping model** enabled, a nonblank summary replaces the task while the agent is starting/running; otherwise the task remains.
- Activity and lifecycle messages (such as `Completed; session retained`) are omitted to save space; detailed status remains available in `/agents tree` and `agent_status`.
- Agents are ordered newest-started first (spawn or resume); a branch ranks by its most recently started agent. The most recently started agents are preferred when previews overflow. Overflow is counted, not listed.
- Time freezes while paused and resumes on continue.
- A small status strip below the previews shows the running count (including starting agents) and **Press ← to open subagent browser**, including when agents overflow. The full footer also shows **→ collapse**. Minimal mode keeps **← browser** inline so it stays one line (**← expand** when it is a session collapse of full). 保留线程的状态摘要仍显示浏览提示；RPC 输出不显示快捷键。
- With **[labs] Nerd Font icons** enabled, the selected Circle, Braille, or Hourglass loader appears before the preserved role icon in the widget and fullscreen tree/live-view headers. Each family provides completed, paused, failed, and stopped state icons. The minimal summary uses the same indicators for its status counts. Preview all families and states under **[labs] Loader style**. Animation timers stop on settlement or disposal; RPC output stays static.

### Interrupts and stopping agents

With the main input focused (default keybindings):

- **Esc** aborts the main turn (including a pending `agent_wait` or foreground spawn wait), **not the subagents**. Already-started subagents keep running.
- **Ctrl+C** clears the input; it does not stop the main turn or subagents.
- **Ctrl+C twice quickly** (within 500 ms) exits Pi. Session shutdown cooperatively stops all agents, retaining their sessions.

Inside the tree/watcher, **Esc** returns to the previous view without stopping an agent. To stop one subtree without exiting Pi, open **`/agents tree`**, select an agent, press **i**, and choose **Stop**. This stops that agent and its working descendants; other branches continue. Cancellation is cooperative, not a guarantee of killing external processes.

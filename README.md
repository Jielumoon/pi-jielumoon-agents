# pi-jielumoon-agents

为 [Pi](https://pi.dev) 打造的**可分层、可实时预览、可随时接管**的并行子代理编排扩展。

本仓库基于上游 [`championswimmer/pi-subagent-manager`](https://github.com/championswimmer/pi-subagent-manager) **v1.16.0** 定制维护，在保留完整上游能力的同时，内置 **jielumoon 风格状态组件、任务中心、原生会话预览、用户接管控制、处理后上下文继承、子会话文件回收与全中文交互界面**。

- **运行要求**：Pi `>= 1.1.0` · Node.js `>= 22.19.0`
- **许可证**：[MIT](LICENSE)
- **变更记录**：[CHANGELOG.md](CHANGELOG.md)

---

## 核心特性

- **并行与分层委派**：支持主代理自动派发或手动启动多个子代理并行工作，支持多级嵌套委派（默认最多 3 层、16 并发、64 线程）。
- **两种上下文模式**：
  - `fork:` — 继承父线程**经 `context` 事件处理后的上下文快照**，避免原始长历史引发子线程上下文膨胀。
  - `fresh:` — 以独立干净上下文启动，适合无需历史对话的检索、独立评审等任务。
- **jielumoon 风格组件与任务中心**：
  - 默认启用紧凑清晰的 `jielumoon` 状态组件（可在设置中切换回 `default`）。
  - 主输入区为空时按 `←` 直接打开**任务中心**，按「全部 / 工作中 / 等你处理 / 已完成」分组查看子代理状态、耗时、模型与任务详情；按 `→` 快速收起/展开组件。
- **原生实时预览与接管控制（Takeover）**：
  - 支持全屏原生渲染子代理实时输出、思考过程与嵌套工具调用（支持鼠标滚轮与右侧滚动条拖拽）。
  - 预览默认只读；按 `T` 可**接管上锁**（锁定期间阻止主模型并发修改该线程），支持在 **引导（`steer`）** 与 **追加（`followUp`）** 两种投递模式间切换，并可随时边界暂停、立即中断或停止线程。
- **可控的生命周期与磁盘回收**：
  - 子代理完成后自动保留会话，可随时通过引导消息在同一会话中继续追问；
  - 使用 `/agents reap` 可按完整父链安全校验并回收已结束的子代理记录及底层 `.jsonl` 会话文件。
- **完善的定制能力（继承上游 1.16.0）**：
  - 全中文交互式设置面板（`/agents`）、角色管理（`/agents types`）、模型/工具选择器与第三方子代理包导入（`/agents import`）。
  - 底栏实时费用汇总、可选 `pi-checklist` 联动，以及 `[labs]` 子代理扩展白名单、Housekeeping 实时工作摘要与 Fork 历史摘要。

---

## 安装与快速开始

无需手动编译，直接通过本地目录安装即可：

```sh
pi install /absolute/path/to/pi-jielumoon-agents
```

或在不安装的情况下临时加载试用：

```sh
pi -e ./src/index.ts
```

### 开始使用

1. **直接用自然语言让主代理并行委派**：

   > 让 reviewer 检查我刚才的提交，同时让 researcher 查一下这个仓库是怎么处理重试和超时的。

2. **通过命令手动启动子代理**：

   ```text
   /agents fork:coder 修复失败的认证测试
   /agents fresh:researcher 调研本项目中的上下文裁剪逻辑
   ```

3. **观察与接管**：
   - 输入框上方会显示当前运行中的子代理状态；
   - 输入框为空时按 `←`（或执行 `/agents tree`）打开任务中心，选中线程按 `Enter` 进入原生预览；
   - 也可以直接执行 `/agents attach` 选中任意子线程实时查看，在预览中按 `T` 接管控制。

---

## 内置角色

内置 6 个开箱即用的代理角色（定义位于 [`agents/`](agents/)），未单独配置模型前默认继承当前会话模型：

| 角色         | 默认思考级别 | 适用场景                                                           |
| :----------- | :----------: | :----------------------------------------------------------------- |
| `architect`  |    `high`    | 架构设计、权衡取舍、将模糊需求拆解为可验证计划与协调专家代理       |
| `coder`      |    `high`    | 复杂或耗时的实现、重构、调试与前端开发，交付经过验证的补丁         |
| `researcher` |   `medium`   | 基于证据调研本地/远程代码库与网络资料，给出带来源的结论            |
| `reviewer`   |    `high`    | 只读代码审查，定位可证实的正确性与安全缺陷并给出最小修复建议       |
| `tasker`     |    `low`     | 边界清晰的小任务：小范围修改、脚本、查询、Git 整理、诊断与定向检索 |
| `writer`     |   `medium`   | 面向指定读者撰写或润色原创文档与长文（不改源码）                   |

运行 `/agents types` 可在线修改各角色的模型优先级、工具权限、思考深度与提示词，也可参考 [自定义代理文档](docs/custom-agents.md) 添加自己的角色。

---

## 命令一览

| 命令                            | 说明                                                         |
| :------------------------------ | :----------------------------------------------------------- |
| `/agents` 或 `/agents settings` | 打开交互式中文设置面板（`Ctrl+S` 保存生效）                  |
| `/agents tree [path]`           | 打开任务中心（可带线程路径模糊补全）                         |
| `/agents attach [path]`         | 直接进入指定子线程的原生实时预览（省略路径则弹出选择列表）   |
| `/agents fork:<agent> <task>`   | 以继承父会话上下文的方式后台启动指定角色                     |
| `/agents fresh:<agent> <task>`  | 以空白上下文方式后台启动指定角色                             |
| `/agents types`                 | 查看与编辑内置/自定义代理角色（模型、工具、提示词等）        |
| `/agents import`                | 从其他子代理扩展/目录导入代理定义（需 `opportunistic` 模式） |
| `/agents reload`                | 重新加载代理定义与配置，并刷新工具与状态栏                   |
| `/agents reap`                  | 回收已结束的子代理记录，并安全删除对应的子会话 `.jsonl` 文件 |

---

## 快捷键与交互

### 主界面快捷导航（输入框为空时）

- `←`：打开任务中心（兼容已有自定义编辑器，采用装饰而非覆盖）
- `→`：`jielumoon` 风格下在收起 / 展开状态组件之间切换（`default` 风格下为收起组件）

### 任务中心（`/agents tree`）

| 按键                                         | 功能                                              |
| :------------------------------------------- | :------------------------------------------------ |
| `Tab` / `Shift+Tab`                          | 切换筛选分组（全部 / 工作中 / 等你处理 / 已完成） |
| `↑` / `↓` / `PgUp` / `PgDn` / `Home` / `End` | 移动选中任务                                      |
| `Enter` / `→` / `a`                          | 进入选中线程的原生实时预览                        |
| `i`                                          | 打开该线程的快捷操作菜单                          |
| `d`                                          | 显示 / 隐藏任务详情栏                             |
| `Ctrl+C`                                     | 停止全部运行中的子代理                            |
| `Esc` / `←` / `Ctrl+Q`                       | 返回主界面                                        |

### 原生实时预览与接管视图（`/agents attach`）

| 分类     | 按键                                               | 功能                                                                   |
| :------- | :------------------------------------------------- | :--------------------------------------------------------------------- |
| **浏览** | `↑` / `↓` / `PgUp` / `PgDn` / `Home` / `End` / `l` | 滚动查看对话记录（支持鼠标滚轮与右侧滚动条拖拽，`l` 跳至最新）         |
| **浏览** | `t` 或 `Ctrl+O`                                    | 在紧凑（`compact`）与完整（`full`）工具详情模式之间切换                |
| **浏览** | `c`                                                | 显示 / 隐藏继承自父线程的历史上下文                                    |
| **接管** | `T`                                                | 开启 / 释放**用户接管锁**（接管后主模型无法并发操控该线程）            |
| **接管** | `Tab`                                              | 在接管状态下切换输入焦点进入/退出输入框                                |
| **接管** | `f` / `Alt+Enter` / `Ctrl+T`                       | 切换消息投递方式：`steer`（立即引导） / `followUp`（当前轮结束后追加） |
| **控制** | `p`                                                | 请求在当前轮次边界暂停（保留会话，不回传最终答案）                     |
| **控制** | `x` 或 `Ctrl+X`                                    | 立即中断当前生成并暂停                                                 |
| **控制** | `s`                                                | 停止该线程及其子线程（二次确认，保留会话以便后续恢复）                 |
| **退出** | `Esc` / `←`（非编辑态）                            | 返回任务中心                                                           |
| **退出** | `Ctrl+Q` / `Ctrl+C`                                | 直接返回主会话                                                         |

---

## 模型可用工具

启用子代理模式后，扩展会向模型注册以下编排工具（调用者身份由闭包绑定，子线程仅可操作自己的后代）：

| 工具名         | 作用                                                                         |
| :------------- | :--------------------------------------------------------------------------- |
| `agent_types`  | 列出当前可用角色及其解析后的模型与思考级别                                   |
| `agent_spawn`  | 创建并启动子线程（支持 `wait: false` 后台并行与 `timeoutMs` 汇报定时器）     |
| `agent_wait`   | 等待指定子线程完成、失败、停止或暂停                                         |
| `agent_steer`  | 向运行中线程发送引导、恢复已结束/暂停线程，或仅重置后台汇报定时器            |
| `agent_status` | 查看单个线程状态或列出可见子线程树                                           |
| `agent_update` | （仅子线程）向父线程上报阶段性进度，不中断父线程                             |
| `agent_pause`  | （仅子线程）在轮次边界主动暂停并保留会话，可选 `wakeParent: true` 唤醒父线程 |
| `agent_stop`   | 协作式停止目标线程及其运行中后代（保留历史，可恢复）                         |
| `agent_output` | 按字符分页读取已完成线程的输出文本                                           |

---

## 关键配置与安全说明

在 `/agents` 设置面板中可调整以下主要选项（按 `Ctrl+S` 保存）：

- **委派模式（`subagentMode`）**：`off` / `opportunistic`（默认）/ `orchestration`（主代理专注编排）
- **组件外观（`widgetStyle` / `widgetMode`）**：默认 `jielumoon` + `full`，可选 `default`、`minimal`、Nerd Font 图标与 6 种加载动画样式
- **规模上限**：默认 `maxLevels = 3`、`maxConcurrent = 16`、`maxThreads = 64`
- **模型与工具策略**：`modelSelection`（默认 `pick-first-scoped`）、`toolFiltering`（默认 `all-except-blocked`）
- **费用显示**：`costDisplay`（底栏状态/事件）、`costValue`（仅子代理或合计）、`costIcon`
- **实验功能 `[labs]`**：
  - **子代理扩展（`subagentExtensions`）**：按项勾选传递给子代理的 `.ts`/`.js` 扩展（详见 [限制说明](docs/subagent-extension-limitations.md)）。
  - **Housekeeping 摘要（`housekeepingEnabled` / `forkHistorySummaries`）**：使用指定轻量模型生成实时单行活动摘要，或用采样摘要替代 `fork:` 的完整父级转录（默认关闭）。
  - **清单联动（`checklistIntegration`）**：与 `pi-checklist`（`>= 3.0.0`）联动追踪任务元数据。

> **安全与冲突提示**
>
> - 所有子代理共享你的当前工作目录和操作系统权限：**工具过滤策略不是安全沙箱**。
> - 请勿同时启用多个子代理管理扩展，否则会在 `/agents` 命令与编辑器插槽上产生冲突。

---

## 开发与测试

```sh
npm run check          # TypeScript 类型检查
npm run build          # 构建 dist/ 输出
npm test               # 运行单元测试与集成测试
npm run format:check   # 检查 Prettier 格式
npm run test:ttyd      # 运行 ttyd 交互式端到端冒烟与生命周期测试
```

---

## 详细文档

- [命令、工具与界面](docs/tools-and-ui.md) — 工具协议、导航与 TUI 行为细节
- [设置参考](docs/settings.md) — 完整配置键、模型选择与实验选项说明
- [线程与上下文模型](docs/threads.md) · [异步生命周期](docs/async-lifecycle.md)
- [默认角色说明](docs/default-agents.md) · [自定义代理](docs/custom-agents.md) · [导入已有代理](docs/importing-agents.md)
- [子代理扩展限制](docs/subagent-extension-limitations.md) · [Pi 底栏集成](docs/pi-footer.md)
- [开发指南](docs/development.md) · [更新日志](CHANGELOG.md)

---

## 致谢与许可

基于 [Arnav Gupta](https://github.com/championswimmer) 的 [`pi-subagent-manager`](https://github.com/championswimmer/pi-subagent-manager) 开发，采用 [MIT License](LICENSE) 开源许可。

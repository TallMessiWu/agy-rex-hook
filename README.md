# agy-rex-hook

一个用于 **Antigravity CLI (`agy`)** 的原生零依赖插件，将 [pi-rex-hook](https://github.com/TallMessiWu/pi-rex-hook) 的 Rex 终端上下文接入与**两层对称（Session + Tab）智能自动命名 + 手动锁保护**完整移植到 Antigravity。

## 核心特性

- **原生接通 Rex 上下文（非 Rex 环境零开销）**：
  - 仅在检测到 `REX_BLOCK` 时激活；在 Ghostty / 系统终端等非 Rex 环境中 MCP 返回空工具列表、Hook 直接静默返回 `{}`，不占用任何上下文 token。
  - `SessionStart` 注入 Rex 环境上下文与一次性命名策略；完成命名后（标记 `namingDone`）后续轮次不再探测其他 Pane、不再注入命名提示，100% 保持 Prompt Cache 命中（仅当用户口头要求改名时通过 `rex_rename` 执行）。
- **直接设置 agy 会话中文标题（兼作 Pane 标题）**：
  - 内置 `src/rename-conversation.mjs` 脚本，在一次性命名回合里通过官方 `ConversationService/UpdateConversation` 接口直接修改当前会话的 `annotations.title`（不产生额外小文件，`/resume` 与 `title.sh` 自动同步显示中文标题，并保留状态转圈与 `✦` logo）。
- **内置 MCP 工具（自然语言改名 / 查状态 / 锁与解锁）**：
  - `rex_rename`：支持单次同时设置 `sessionLabel` 与 `windowLabel`，带代码级锁拦截；当你用自然语言明确要求改名（如“把当前 tab 改名为 XXX”）时，模型会传入 `userRequested: true` 完成改名并自动上锁，防止后续被覆盖。
  - `rex_status`：查看当前 Rex Session / Tab 名称、锁定状态及 Tab/分屏数。
  - `rex_lock`：用自然语言锁定或解锁 Session / Tab 命名保护（如“解锁 session 命名，恢复自动管理”）。
  - 走本地 stdio MCP 直接在宿主机调用 `rex`，无需通过 `run_command` 反复弹沙箱审批。
- **两层对称独立锁定与向上泛化**：
  - Session（侧边栏）与 Tab / Window（标签页）独立追踪；任一层只要你在 Rex UI、CLI 或自然语言要求下手动改过名，就会独立上锁，另一层仍可正常自动管理。
  - 多 Tab / 多 Split 处理同类子任务时，子层保持细粒度（如 `PR44363检视`），外层自动向上泛化为共同主题（如 `PR检视`）。
  - 跟随对话语言（简洁优先、按需可长：中文简短标签 / 英文小写短横线标签，避免无意义的“批量/并行/调度”等修饰词）。
- **Session → Tab → Pane 全局布局感知**：
  - 命名提示里会列出当前 Session 下每个 Tab 及其所有 Pane（Rex block）的终端标题（如 pi 的会话标题），没有标题时退化为前台进程与目录（如 `idle shell (zsh, in Codes)`）；当前 Pane 不探测，只标注为 `this conversation (you)`。
  - 仅在多 Pane 分屏时综合其下所有 Pane 命名 Tab；单 Pane Tab 不自动改 Tab 名（直接让 Rex 显示该 Pane 自身的终端标题）。Session 名综合其下所有 Tab（默认名的 Tab 则看其 Pane 标题）命名；单 Tab 有实际工作时 Session 名跟随该 Tab 主题。
  - 仅在一次性命名完成前，布局（含 Pane 标题）变化时才会增量重新注入；完成后零探测、零注入。
- **防绕过硬拦截 + 自动追踪 + 与 `pi-rex-hook` 共享状态**：
  - `PreToolUse` 会拦截绕过 MCP 直接通过 `run_command` 覆盖已锁定名称的 `rex session/window rename` 命令；`PostToolUse` / `Stop` 做兜底对账。
  - 通过 `run_command` 执行 `rex new` / `rex session new` / `rex window new` 创建新 Session 或 Tab 时，`PostToolUse` 会自动把新建 ID 及其初始名称登记为 `auto-managed`（不覆盖已有或已锁定记录），避免被误判为手动命名。
  - 当本机存在 `~/.pi/agent` 目录时，自动与 `pi-rex-hook` 共用 `~/.pi/agent/rex-session-labels.json`（可通过 `REX_LABEL_STORE_PATH` 覆盖），同一 Rex Session 下混开 Pi 与 `agy` 也能共享锁状态。

## 安装

直接从 GitHub 仓库安装（推荐）：

```bash
agy plugin install https://github.com/TallMessiWu/agy-rex-hook
```

或从本地克隆目录校验并安装：

```bash
agy plugin validate --strict .
agy plugin install .
```

安装完成后重开一个 `agy` 会话即可生效。

## 开发与测试

```bash
npm test
```

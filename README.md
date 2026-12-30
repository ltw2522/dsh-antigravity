# 反重力桥接 · dsh-antigravity

把本机已登录的 **Antigravity** 接入 DeepSeek Harness（DSH），让 DSH 能把问题或任务交给它，并取回真实回复。

## 安装

```bash
dsh plugin add @ltw2522/dsh-antigravity@1.0.0
```

支持 DSH `0.4.x`（`engines.dsh: >=0.4.0-0 <0.5.0-0`）。

## 能做什么

- **新开会话**：DSH 调用 `antigravity_ask`，只给 `prompt` 即可。
- **同一会话续聊**：再调用 `antigravity_ask`，传入上次返回的 `conversationId`。
- **等待长任务**：若调用返回 `status: running`，用 `antigravity_wait` 传入 `conversationId` 与返回的 `checkpoint` 继续等，不会重复发送消息。
- **模型档位**：新建会话可选 `flash_lite`、`flash` 或 `pro`；续聊沿用原会话模型。

## 前提与边界

- 需要本机已安装并登录 Antigravity，且插件能找到它的 `language_server.exe`。默认路径为 `%LOCALAPPDATA%\Programs\antigravity\resources\bin\language_server.exe`；也可在插件配置里写 `executable`。
- 桥接只新建独立的 **CLI 会话**，不会把当前 DSH 对话历史带给它。请在 `prompt` 里写清问题或所需背景。
- **工作区限制（已实测）**：通过 `agentapi` 新建的会话默认位于 `~/.gemini/antigravity/brain/<会话ID>/scratch`，处于 scratch 沙箱。它可回答问题、在权限允许范围内使用自己的工具，但**不能直接读取 `D:\dsh_workspace` 等 DSH 工作区文件**；在提示词里写绝对路径或要求绕过沙箱也不会解锁权限。
- 因此当前适用于问答、分析、头脑风暴、文本处理及 scratch 内允许的操作。若需要它处理 DSH 项目文件，应先在 Antigravity 桌面端正确打开项目并按其界面流程操作；本插件尚未打通“在指定已有项目/工作区新建 CLI 会话”的绑定。
- 任务消耗 Antigravity 自身账号的额度，不走 DSH 模型余额；每次新建会话都会新建一条 Antigravity 会话。
- 超时只结束等待，不取消反重力侧任务。若反重力调用弹出权限审批，等待可能停在 `running`，需在其桌面端处理。

## 工具

| 工具 | 作用 | 常用参数 |
| --- | --- | --- |
| `antigravity_ask` | 新建或续聊并等待回复 | `prompt`（必填）、`conversationId`、`model`、`title`、`waitSeconds`（1–600） |
| `antigravity_wait` | 仅继续等待已有会话 | `conversationId`、`sinceStep`（传上次 `checkpoint`）、`waitSeconds` |

返回字段：`status`、`conversationId`、`model`、`reply`、`steps`、`checkpoint`、`timedOut`、`activities`。

## 配置

在 DSH 插件配置中可改以下字段（通常留空/默认即可）：

```yaml
executable: ""          # 语言服务器可执行文件；空为自动发现
home: ""                # Antigravity 数据目录；空为 ~/.gemini/antigravity
defaultModel: "flash"   # flash_lite / flash / pro
defaultWaitSeconds: 120 # 单次等待秒数
cliTimeoutMs: 30000     # agentapi 控制命令超时
```

## 自检

离线测试（不新建会话、不消耗额度）：

```powershell
node .\test-bridge.mjs
```

`--live` 会真实新建一次 `flash_lite` 会话，用于验证与反重力的连通性。

## 卸载

在 DSH 插件管理中卸载 `@ltw2522/dsh-antigravity`，或停用该 bundle。插件不会启动、接管或关闭 Antigravity 进程。

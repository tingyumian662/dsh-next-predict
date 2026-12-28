# dsh-next-predict

**Codex 式「输入框预测」插件，给 DeepSeek Harness (dsh) 用。**
每轮回复结束后，预测你下一句最可能说什么，以灰字显示在**空输入框**里；按 **Tab** 采纳为可编辑文本（**不自动发送**）；打字或 Esc 即消失；没有有依据的下一步就弃权。

> Codex-style composer prediction for DeepSeek Harness (dsh): after each completed reply, predicts your next message as ghost text in the empty composer. Tab accepts it as an editable draft — never auto-sends.

## 功能

- 灰字出现在空输入框（挂在官方 `conversation.input.placeholder` 插槽上），有建议时替换内置占位提示，没有则原样显示
- **Tab 采纳**：写成草稿、不发送；**Esc** 或开始打字即消失
- 只在**正常结束**（`completed`）的回合后预测；中断 / 出错 / 需要长考 / 助手在等后台任务时弃权
- 模型输出清洗：助手口吻（"我来…"）、markdown、超长、与用户刚说过的话撞车、语言对不上等都丢掉
- 每日上限（默认 300 次）、超时、上下文轮数 / 建议字数上限均可配
- **设置卡 + 调试/状态区**：插件 → dsh-next-predict → 设置（今日已用/上限、当前模型、最近一次事件：成功+耗时 / 被过滤原因 / 出错信息）
- 流水记录在 `~/.dsh/next-predict/events.jsonl`

## 环境要求

- DeepSeek Harness **≥ 0.4.0-rc.1**（需要 `conversation.input.placeholder` 插槽、`plugins.bundle.config` 与 `configForms`）
- Node ≥ 20
- 一个可用的 LLM 路由（默认 `zai-coding-cn / glm-5.3-flash`，见下）

## 安装

在 dsh 插件市场（发现页）搜 **dsh-next-predict** 点安装，或终端：

```bash
dsh plugin --profile desktop add dsh-next-predict
```

（桌面端 CLI 在安装目录的 `resources/runtime/cli/bin/dsh.cmd`。）装完**重启 dsh**。

## 模型配置

默认 `provider: zai-coding-cn`、`model: glm-5.3-flash`、`reasoningEffort: high`。

**GLM-5.3 系列的思考档位**：`low / high / max`（不传默认 `max`）。dsh 的 `llm-pi-ai` 目录里模型没声明 `reasoningEfforts` 时会拒收 `reasoningEffort`，所以需要在你的 profile 补一段声明——`~/.dsh/profiles/desktop/cordis.patch.yml` 的 `llm-pi-ai` → `zai-coding-cn` → `glm-5.3-flash` 条目加上：

```yaml
            reasoningEfforts:
              low: low
              high: high
              max: max
```

也可以直接换成别的路由（设置卡里改 provider / model）：例如 `deepseek-account` / `deepseek-flash`。

额度打满（429）时插件只记一条 `error` 流水，灰字留空，不会降级到其他模型花额度。

## 设置

dsh → 插件 → **dsh-next-predict** → **设置**：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| 开启 | true | 关掉后不再请求预测 |
| provider / model | `zai-coding-cn` / `glm-5.3-flash` | 预测用模型路由 |
| 思考深度 | `high` | `low` / `high` / `max` |
| 每日上限 | 300 | 超过后当天留空 |
| 上下文轮数 | 6 | 送给模型最近几轮 |
| 建议字数上限 | 80 | 超过的候选丢弃 |
| 请求超时 | 60000ms | 超时按失败，留空（`high` 思考实测要 ~33s，别设太小） |
| 输出 token 上限 | 4096 | 含思考的 reasoning token；`high` 思考时要留够，太小会被思考吃光导致内容为空 |

配置写在 `~/.dsh/profiles/desktop/cordis.patch.yml` 的 `- id: next-predict` 行，改完即时生效。

## 工作原理

- **宿主半** `lib/index.js`（`inject = ['webServer','sessionQuery','llm']`）
  `POST /next-predict/api/suggest` → `ctx.sessionQuery.readSurface()` 取会话表面（只留人话）→ `core/prompt.js` 拼提示词 → `ctx.llm.stream()` 一次**不写回会话**的补全（即 Codex 的"临时分支"）→ `core/filter.js` 清洗 → 返回 `{ text | null }`。另有 `/status` 供设置卡的调试区。
- **客户端半** `src/client.js`（由 `build-client.mjs` 包成 `lib/client.js`，跑在渲染层）
  跟随前台会话 `remote.session.follow`，收到 `turn/end` 且 `reason.kind === 'completed'` 时请求 `/suggest`；接管 `conversation.input.placeholder` 插槽显示灰字；在 document 捕获阶段拦 **Tab** → `conversation.input.for(scope).setDraft()`（写成草稿）；并向 `plugins.bundle.config` 注册设置卡（key = 包名）。
- **核心** `core/`：`turns.js`（轮次折叠、风格样本、人话判定）、`prompt.js`（系统提示词）、`filter.js`（解析与过滤）、`policy.js`（门槛、每日上限、代次闸、TTL）、`telemetry.js`（流水）。

提示词与过滤规则参考了 Codex Composer Predictions 的逆向资料与 [delete-cloud/next-prompt](https://github.com/delete-cloud/next-prompt)（均为公开资料）。

## 数据

`~/.dsh/next-predict/`：`daily.json`（每日计数）、`events.jsonl`（预测 / 过滤 / 采纳流水）。可用环境变量 `NEXT_PREDICT_STATE_DIR` 覆盖。

## 开发

```bash
npm test               # core 单测（15 项）
npm run smoke          # 宿主半离线冒烟（假 ctx / 假模型流）
npm run build:client   # 改 src/client.js 后重建 lib/client.js
```

## 已知局限

- 依赖 dsh 0.4.0-rc.1 的运行时面（插槽名、会话事件、`configForms`），dsh 大改版可能失效；缺失时静默降级为无灰字
- 每轮多一次模型调用，花的是你自己的额度（Codex 官方版由 OpenAI 免单）
- 只在 `completed` 回合后预测；失败/中断的回合不出建议

## License

MIT

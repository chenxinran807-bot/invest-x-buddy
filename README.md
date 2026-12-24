# 投资 X Buddy — 面向投资研究者的个人 Agent 工作台

> **核心产品原则**：帮助投资者节省注意力、提高注意力使用效率、降低决策数量、提高决策质量。

- **在线公网体验地址（24h 云端托管）**：`https://invest-x-buddy-production.up.railway.app`（部署于 Railway 云端容器，已通过外网 `GET /api/health` 与实时金融取数实测，不依赖本地电脑）
- **源代码仓库**：`https://github.com/chenxinran807-bot/invest-x-buddy`
- **本地启动地址**：运行 `npm start` 启动于 `http://127.0.0.1:3000`

---

## 1. 产品选择与架构设计（前后台分层）

1. **投资者主视野（克制、高信噪比）**：
   - 支持输入**任意 A 股名称或代码**，由后端真实 LLM 自主规划并调用金融工具完成消歧、行情、前复权 K 线、估值倍数、定期报告财务指标与公告/资讯交叉核验；
   - 研究产物严格区分 **`事实 FACT` / `推断 INFERENCE` / `不确定性 UNCERTAINTY`**，并列呈现**正面支撑与反方风险双视角证据**；点击任意 KPI 或 `[E#]` 引用直接定位原始 JSON 字段、来源、时点、单位与统计口径；
   - 走势图采用结论式标题与底部双行「数据来源 + 统计口径」脚注；
   - 触及高配额深度检索（`ifind_search_notice`）或本地导出写入（`WRITE_EXPORT`）时暂停，通过 **Human-in-the-Loop 审批卡片**交由用户决策（批准执行 / 拒绝并降级跳过 / 终止任务）。

2. **折叠式 `Harness Inspector`（工程底盘透视）**：
   - **运行追踪与停止规则**：实时记录真实 LLM Prompt/Completion Tokens、工具步数、估算成本与累计时延，支持配置最大步数 / Token / 成本上限与手动停止；
   - **两级上下文治理**：完整原始载荷保存在服务端证据台账，不永久堆积在 LLM 窗口；**L1 Tool Result Clearing** 自动将上一轮已消费的原始工具载荷清理为轻量证据指针（绝不清理当前轮未消费结果），**L2 Compaction** 在窗口占用超阈值或手动触发时折叠历史推理轮次；
   - **服务端检查点与恢复**：每轮自动保存不可变服务端快照（`.data/store.json`），支持一键回滚并恢复；
   - **故障注入与显式降级**：支持实时切换「工具失败超时 / 财报关键字段缺失 / 估值过期与口径冲突」，验证自动重试、熔断器与**绝不静默输出正常结论**的强制降级机制。

3. **Proactive 单一打穿闭环：`Thesis Watch（假设守望）`**
   - 围绕「主动必须带着已完成的行动与可验证结论，不抢夺用户注意力」原则设计；
   - 用户完成研究后可将 2–3 条核心前提与基线快照钉选进长期记忆；后台先跑完真实扶摇只读交叉核验（行情 + 估值 + 公告）：**未触碰前提与静默阈值时全程静默**，触碰实质变化才端出带 `[W#]` 原始字段溯源的 `Thesis Delta` 成品卡；支持「有帮助 / 太频繁（自动调高静默阈值）」反馈闭环。

---

## 2. 启动方式与环境变量

### 本地启动（零外部 npm 依赖，需 Node.js >= 20）

```bash
cd invest-x-buddy
npm start
# 访问 http://localhost:3000
```

### 运行测试

```bash
# 1. 自动化单元与集成测试（无需外部网络凭证）
npm test

# 2. 真实端到端联调（需已配置下方环境变量）
node tests/live-smoke.mjs
```

### 环境变量说明（严禁将真实 Key 提交至仓库）

服务端按优先级读取进程环境变量 → `.env.local` → `~/.config/invest-x-buddy.env`：

| 环境变量 | 说明 |
| --- | --- |
| `PORT` | HTTP 服务端口（默认 `3000`） |
| `LLM_BASE_URL` | OpenAI-compatible 模型接口基地址（如 `https://api.kimi.com/coding/v1`） |
| `LLM_API_KEY` | 模型 API Key（仅服务端持有，前端零暴露） |
| `LLM_MODEL` | 支持 Function Calling 的模型名 |
| `FUYAO_API_BASE` | 扶摇金融数据 API 基地址（默认 `https://fuyao.aicubes.cn`） |
| `FUYAO_API_KEY` | 扶摇 API Key（`X-api-key` 请求头） |
| `IFIND_MCP_URL` | 同花顺 iFinD MCP Streamable HTTP 端点 |
| `IFIND_MCP_AUTH` | iFinD MCP Authorization 凭证 |

---

## 3. 数据来源与合规红线

- **真实数据接入**：
  - **扶摇金融数据 REST API**：标的检索（`/api/meta/tickers/search`）、行情快照（`/api/a-share/prices/snapshot`）、前复权历史 K 线（`/api/a-share/prices/historical`）、估值快照（`/api/a-share/valuations/snapshot`）、五类财务指标（`/api/a-share/financials/indicators`）、个股公告列表（`/api/news/notice/list`）；完整处理统一 `ApiResponse` 信封、`code` 错误码与 429 限流。
  - **同花顺 iFinD MCP**：通过标准 MCP Streamable HTTP 协议完成 `initialize` 会话握手与 `tools/call`，接入 `search_news`（财经资讯）与 `search_notice`（深度公告语义检索，设为高成本需审批）。
- **合规边界**：
  - 前置确定性规则拦截确定性涨跌预测、收益承诺与直接买卖建议，自动改写为客观投研框架；
  - 交易下单权限（`trade_place_order`）在注册表中硬性禁用；
  - 报告合成后由确定性审计器校验：无违规措辞、事实必带有效证据编号、异常/缺失/过期/冲突证据必须显式标红降级。

---

## 4. AI 的角色、已知边界与未做事项

- **AI 的角色**：驱动研究计划拆解、工具动态选择与参数生成、正反双视角证据综合与可跟踪假设提炼；所有金融数值严格来自工具原始字段，合规拦截与降级门控由确定性代码兜底。
- **已知边界与刻意未做事项（24 小时聚焦减法）**：
  - 当前使用服务端 JSON 文件持久化（`.data/store.json`），适合个人单机工作台；多人多租户鉴权与分布式数据库未做；
  - 刻意砍掉了多阶段定时提醒全家桶、交易下单执行、复杂多线程分叉对比与估值滑块沙盒，集中精力打穿「任意 A 股真 LLM + 真扶摇/iFinD 取数 + 实时异步轮询与手动停止 + 真上下文治理 + 审批与检查点回滚续跑 + 线程内追问 + 单一 Thesis Watch 闭环」；
  - 公网服务默认启用单 IP 每小时频控保护（并支持在右侧 `Harness Inspector` 中填入自有模型 API Key 覆盖）。

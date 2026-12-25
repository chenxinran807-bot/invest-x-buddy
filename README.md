# 投资 X Buddy（Invest X Buddy）

> 面向真实 A 股个人投资者的买方投研 Agent 工作台：以 **高性价比推理模型 `k3.2-flash` + 确定性买方 Harness** 实现媲美前沿大模型的深度排雷能力，结合 **真实金融双源数据（扶摇 API + 同花顺 iFinD MCP）**、**交互式估值与反向 Price-in 沙盘**、**正/反 T 交易行为复盘** 与 **语音输入**，打通「投前排雷 → 投中跟踪 → 投后复盘」完整闭环。

## 在线体验（永久公网地址）

- **Web 产品 URL**：https://invest-x-buddy-production.up.railway.app
- **源代码仓库**：https://github.com/chenxinran807-bot/invest-x-buddy
- **推荐体验路径（零预置假数据，全实时运行）**：
  1. **深度排雷（点击输入框左侧切换为 `深研`）**：输入 `分析昭衍新药(603127.SH)扣非主业与生物资产剪刀差、当前市值已计价预期与资金走势`（约 30 秒，穿透机构调研原文与 ROE 剪刀差，揭示表观 PE 失真）。
  2. **双股平权对比（默认 `快研`）**：输入 `对比贵州茅台和五粮液的估值、盈利质量、现金流与主力资金结构`（约 25 秒，并发拉取两家同口径估值与财务质量）。
  3. **交互式估值沙盘 + 划词追问**：展开「估值沙盘与未来 1–3 年情景推演」，拖动 3 个滑块实时观察三档远期 PE 与反向 Price-in 增速变化，或划选简报任意文字自动引用追问；支持点击麦克风语音转文字提问。
  4. **投后正/反 T 交易复盘**：切至「自选 → 交易复盘」，直接粘贴自然语言成交记录（如 `12-02 寒武纪 买 1095 100股`）或点「填入示例」，对照近 1 年（250 日）真实前复权 K 线核算追涨杀跌与正/反 T 净盈亏。
  5. **Agent Harness 机制验证**：桌面端点击右上角「透视」（移动端点击简报页脚「查看原始数据台账与运行透视」或任意 `[E1]` 角标），可实时查看证据原始 JSON、L1/L2 上下文治理、检查点回滚续跑、故障注入（接口失败/字段缺失/过期冲突）与高成本审批门。

---

## 一、核心架构：用确定性 Harness 把 `k3.2-flash` 推至前沿买方水准

为避免单线程长循环带来的算术幻觉、上下文爆炸与高延迟（前沿单模型 63 轮深度研究常耗时 ~19 分钟、成本 $5+），本工作台在 `k3.2-flash` 外层构建了六层买方研究 Harness，单次深度研究仅需 **25–35 秒、成本约 ¥0.06–¥0.10**：

1. **Phase 0 · 商业模式路由（`server/engine/archetypeRouter.mjs`）**：自动识别 6 类 A 股商业模式（医药研发/生物资产周期、AI 硬科技高弹性、金融科技高 Beta、品牌消费现金牛、周期资源 PB-ROE、通用成长制造），注入对应核心定价因子、会计陷阱清单与合理估值中枢。
2. **Phase 1–2 · 四路并行研究黑板 + 异常驱动深挖（`server/engine/researchBoard.mjs`）**：
   - 并发采集扶摇行情/250日结构/估值/近4期中文报告期财报/公告 + iFinD 总市值/扣非净利/近5日主力资金/热点催化；
   - 支持 **2–3 只股票自由对比**（自动补拉副标的盈利质量）与 **纯行业问句自动分流**；
   - **异常探测器（`scanAnomalies`）** 自动识别 7 类隐藏雷区（加权 ROE vs 扣非 ROE 剪刀差、净利现金含量低/PCF 为负、营收与利润增速剪刀差、毛利率拐点、估值极端、52 周高位过热、量价与主力资金背离），在深研模式下自动定向深挖 **上市公司机构调研纪要** 与 **同业估值矩阵**。
3. **确定性量化与反向 Price-in 引擎（`server/engine/quantEngine.mjs`）**：
   - 全部数学运算下沉至纯 JS 确定性代码，严格按 `亿/万/元` 单位归一化（`toNumInYi`）；
   - 区分正常盈利、**亏损股（扭亏营收测算）**、**高表观净利率失真（剥离公允价值噪音）** 与 **周期股（PB 警示）**；
   - 前后端 100% 同口径镜像，支持前端拖动滑块 0 延迟实时重算。
4. **独立 Agent Loop + 权限审批 + 上下文治理 + 检查点（`harness.mjs` / `context.mjs` / `store.mjs`）**：
   - 4 级权限模型：`READ_STANDARD`（自动）、`READ_HIGH_COST`（如 `ifind_search_notice` 深度公告检索，挂起等待人工审批）、`WRITE_EXPORT`（导出）、`TRADE_EXECUTION`（合规硬禁止）；
   - **L1 Tool Result Clearing + L2 轮次安全 Compaction + Sub-Agent 独立窗口隔离**：严格按完整 `tool_calls`/`tool` 轮次边界压缩并固定保留黑板上下文；
   - **世代号并发锁 + 原子持久化检查点**：支持任意节点回滚与续跑，追问失败绝不覆盖已有主研报。
5. **Phase 4 · 独立审校层与全树合规门禁（`server/engine/critic.mjs` / `compliance.mjs`）**：
   - 递归审校报告全部可见字段（跳过用户原始 `question`），对违规买卖/点位/目标价/收益承诺措辞执行软化与硬阻断兜底；
   - 逐一校验所有 `[E1]` 证据编号合法性，数据异常/缺失/过期时严禁静默输出正常结论。
6. **生产级账户认证、多租户隔离与 Web 安全加固（`server.mjs` / `server/engine/auth.mjs` / `Dockerfile`）**：
   - **强门禁登录页 + 多租户物理隔离**：支持用户名/密码注册登录（Node 原生 `crypto.scrypt` 加盐哈希 + `timingSafeEqual` + HMAC-SHA256 `HttpOnly; SameSite=Lax; Secure` 签名会话 Cookie）及一键「免注册游客体验」；除健康检查与认证接口外，全部 `/api/*` 强制校验会话（未登录一律 401），每个账号与游客拥有独立隔离数据文件（`.data/tenants/<id>.json`），他人不可见；
   - **自定义模型设置 + 全局 ¥10 托管预算封顶**：右上角 `⚙` 设置支持切换默认托管模型或任意 OpenAI 兼容 HTTPS 模型/Base URL/API Key（带严格 SSRF 防护），全站跨账号/游客共享 ¥10 累计托管预算封顶（填入自有 Key 不受限）；
   - 5 项 HTTP 安全响应头（CSP / nosniff / X-Frame-Options: DENY / Referrer-Policy / Permissions-Policy）、全量 XSS 转义、静态文件 `path.relative` + `fs.realpath` 目录防穿越、同源 Origin CSRF 防护、反代右侧 IP 频控与容器非 root（`USER node`）运行。

---

## 二、产品设计选择（极简移动优先 + Intelligence UI）

- **L1 首屏 30 秒决策 + L2 带摘要预览手风琴**：首屏直出「结论大标题 + 主导权判定 + 股价已计价预期 + 核心 KPI + 驱动/风险 + 容易被忽略的深度发现 + 近 1 年 K 线与主力资金」；估值沙盘、多期财报/同业对比、分歧与公告时间线折叠进带实时数字预览的 L2 抽屉。
- **全站大白话 & 严守 A 股视觉习惯**：彻底屏蔽后端英文工具名与原始报告期编码（`2026-3` 自动译为 `2026三季报`）；全站统一 A 股「红涨绿跌」语义；移动端底部精简为 `研究 / 自选` 2 Tab，将工程师透视隐藏为按需入口。
- **高效交互细节**：支持浏览器原生中文语音转文字输入、划词选中自动引用进输入框、输入框上方预测追问胶囊、快研/深研单键切换、智能新股分流（不误杀短追问）、增量追问 Q&A 历史沉淀、一键刷新最新数据与合规完整版 Markdown 导出（含免责声明、信息分级标签与证据溯源附录）。

---

## 三、本地启动与环境变量

### 环境要求
- Node.js `>= 20.0.0`（零外部 npm 依赖，纯原生 ESM + Fetch + `node:test`）

### 环境变量配置
在系统环境或本地 `.env.local`（已被 `.gitignore` 忽略，**严禁提交至仓库**）中配置：

```bash
PORT=3000
FUYAO_API_BASE=https://fuyao.aicubes.cn
FUYAO_API_KEY=your_fuyao_api_key
IFIND_MCP_URL=https://mcp.51ifind.com/mcp-server
IFIND_MCP_AUTH="Bearer your_ifind_token"
LLM_BASE_URL=https://api.kimi.com/coding/v1
LLM_API_KEY=your_llm_api_key
LLM_MODEL=k3.2-flash
HOSTED_TOTAL_MAX_COST_CNY=10 # 云端默认体验累计总预算封顶（元），跨账号共享；用户自带 Key 不受限
SESSION_SECRET=optional_32_byte_random_secret # 可选，未设置时自动在 .data/ 生成持久化随机密钥
TRUST_PROXY=false # 部署于 Railway/Nginx 反代后可设 true（Railway 环境自动识别）
```

### 运行与测试

```bash
# 运行全部 17 项核心单测（主链路/审批/故障注入/停止规则/合规硬阻断/正反T复盘/量化引擎/多股提取/L2压缩/原子存储/Steer/动态规划/选股时效/SSRF/托管预算/账户认证与多租户隔离）
npm test

# 启动服务
npm start
# 访问 http://localhost:3000
```

---

## 四、数据来源、已知边界与未做事项

- **数据来源**：
  - 扶摇金融数据 API：A 股代码检索、实时行情快照、近 1 年前复权日线 K 线、估值快照（PE/PB/PS/PCF）、多期财务指标、交易所公告列表。
  - 同花顺 iFinD MCP：总市值与核心财务指标、近 5 日主力资金流向/换手率/融资余额、上市公司机构调研纪要、热点资讯、宏观行业 EDB、深度公告语义检索（需人工审批）。
- **已知边界与未做事项**：
  - 本版本面向公开演示，研究线程与自选记忆为轻量化本地 JSON 存储（用户私人交易复盘记录已做零落盘隔离）；面向大规模多用户生产环境时，可进一步升级为 `HttpOnly` 会话级租户隔离 + SQLite/PostgreSQL。
  - 语音输入基于浏览器原生 Web Speech API（桌面 Chrome/Edge/Safari 及支持该标准的移动端浏览器原生可用；微信等封闭 WebView 中自动隐藏麦克风按钮以免误触）。
  - 当前聚焦 A 股市场（沪深京），暂未开放港美股实时行情、盘口逐笔 Level-2 与实盘交易下单（合规红线永久禁止自动下单）。

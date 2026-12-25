import * as fuyao from '../providers/fuyao.mjs';
import * as ifind from '../providers/ifind.mjs';
import { runPeerAndIndustrySubagent } from './subagent.mjs';
import { computeValuationModel } from './quantEngine.mjs';

export const PERMISSION_TIERS = {
  READ_STANDARD: { label: '标准只读', requiresApproval: false },
  READ_HIGH_COST: { label: '高配额深度检索（需审批）', requiresApproval: true },
  WRITE_EXPORT: { label: '本地导出写入（需审批）', requiresApproval: true },
  TRADE_EXECUTION: { label: '交易下单（系统硬禁止）', requiresApproval: true, blocked: true }
};

export class LiveToolRegistry {
  constructor() {
    this.circuit = new Map();
    this.tools = [
      {
        name: 'fuyao_search_ticker',
        provider: '扶摇 API',
        permission: 'READ_STANDARD',
        estCostCny: 0.001,
        description: '按公司名称、简称或代码检索 A 股/指数标准 thscode（如 寒武纪 -> 688256.SH）。遇到中文简称必须先调此工具消歧。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '股票名称、简称或代码，例如 寒武纪、中际旭创、600519' }
          },
          required: ['query']
        },
        handler: async ({ query }) => fuyao.searchTicker(query)
      },
      {
        name: 'fuyao_quote_snapshot',
        provider: '扶摇 API',
        permission: 'READ_STANDARD',
        estCostCny: 0.002,
        description: '批量获取一只或多只 A 股最新行情快照（最新价、涨跌幅、成交量、成交额）。支持逗号分隔最多 100 只代码做同业对比。',
        parameters: {
          type: 'object',
          properties: {
            thscodes: { type: 'string', description: '逗号分隔的完整 thscode，如 688256.SH 或 300502.SZ,300308.SZ,300394.SZ' }
          },
          required: ['thscodes']
        },
        handler: async ({ thscodes }) => fuyao.getQuoteSnapshot(thscodes)
      },
      {
        name: 'fuyao_kline_daily',
        provider: '扶摇 API',
        permission: 'READ_STANDARD',
        estCostCny: 0.002,
        description: '获取单只 A 股近 1 年（约 250 交易日）日线前复权 K 线、MA5/10/20/60/120/250、52 周分位、最大回撤、量比与 RSI14。',
        parameters: {
          type: 'object',
          properties: {
            thscode: { type: 'string', description: '单只完整 thscode，如 688256.SH' },
            days: { type: 'integer', description: '回溯自然天数，默认 370（约 1 年）' }
          },
          required: ['thscode']
        },
        handler: async ({ thscode, days = 370 }) => fuyao.getHistoricalKline(thscode, days)
      },
      {
        name: 'fuyao_valuation_snapshot',
        provider: '扶摇 API',
        permission: 'READ_STANDARD',
        estCostCny: 0.003,
        description: '批量获取一只或多只 A 股最新估值快照（PE_TTM、PE_MRQ、PB_MRQ、PS_TTM、PCF_TTM）。支持逗号分隔多只同业股票横向对比。',
        parameters: {
          type: 'object',
          properties: {
            thscodes: { type: 'string', description: '逗号分隔的完整 thscode，如 688256.SH,688041.SH,000977.SZ' }
          },
          required: ['thscodes']
        },
        handler: async ({ thscodes }, faultMode) => {
          if (faultMode === 'tool_failure') {
            throw new Error('503 Service Unavailable: 估值上游超时（故障注入验证）');
          }
          const res = await fuyao.getValuationSnapshot(thscodes);
          if (faultMode === 'stale_conflict') {
            return {
              ...res,
              asOf: '2025-06-30 15:00:00 +08:00',
              quality: 'STALE_CONFLICT',
              warnings: [
                '数据时点严重过期（asOf=2025-06-30，距今超过 1 年）',
                '跨源口径冲突：估值快照 PE_TTM 与最新行情/财报隐含值存在显著偏离，禁止生成正常估值结论'
              ]
            };
          }
          return res;
        }
      },
      {
        name: 'fuyao_financial_indicators',
        provider: '扶摇 API',
        permission: 'READ_STANDARD',
        estCostCny: 0.003,
        description: '获取单只 A 股多期定期报告的成长、盈利、扣非 ROE、偿债、营运与现金流五类财务指标。',
        parameters: {
          type: 'object',
          properties: {
            thscode: { type: 'string', description: '单只完整 thscode，如 300033.SZ' },
            report: { type: 'string', description: '可选报告期 yyyy-1/2/3/4；省略时自动取最新可用报告期' }
          },
          required: ['thscode']
        },
        handler: async ({ thscode, report }, faultMode) => {
          const res = await fuyao.getFinancialIndicators(thscode, report);
          if (faultMode === 'missing_fields') {
            const mutated = { ...res.raw.indicators };
            mutated.sale_gross_margin = null;
            mutated.index_weighted_avg_roe = null;
            mutated.net_profit_yoy_growth_ratio = null;
            return {
              ...res,
              quality: 'MISSING_FIELDS',
              warnings: ['关键盈利与成长字段缺失（毛利率、ROE、净利润同比为 null），禁止输出完整盈利能力结论'],
              raw: { ...res.raw, indicators: mutated }
            };
          }
          return res;
        }
      },
      {
        name: 'fuyao_notice_list',
        provider: '扶摇 API',
        permission: 'READ_STANDARD',
        estCostCny: 0.002,
        description: '获取单只 A 股最新交易所公告列表（标题、日期、原文链接），用于构建事件时间线。',
        parameters: {
          type: 'object',
          properties: {
            thscode: { type: 'string', description: '单只完整 thscode' },
            limit: { type: 'integer', description: '返回条数，默认 8' }
          },
          required: ['thscode']
        },
        handler: async ({ thscode, limit = 8 }) => fuyao.getNoticeList(thscode, limit)
      },
      {
        name: 'quant_valuation_model',
        provider: '确定性估值与 Price-in 引擎',
        permission: 'READ_STANDARD',
        estCostCny: 0.0005,
        description: '外置确定性数学工具：必须输入标的真实总市值（亿元）、真实TTM营收/净利与假设增速/净利率/合理PE，精确计算保守/中性/乐观三档远期估值及反向 Price-in 增速。严禁传入"100份"等虚拟归一化数值冒充总市值。',
        parameters: {
          type: 'object',
          properties: {
            targetName: { type: 'string', description: '标的中文简称，如 新易盛' },
            targetThscode: { type: 'string', description: '标的证券代码，如 300502.SZ' },
            marketCapYi: { type: 'number', description: '标的真实当前总市值（亿元，严禁传归一化100份）' },
            revenueAnnualYi: { type: 'number', description: '基准年化营收（亿元）' },
            profitAnnualYi: { type: 'number', description: '基准年化净利润（亿元）' },
            growth3YPct: { type: 'number', description: '假设未来 3 年年化复合增速（%）' },
            targetNetMarginPct: { type: 'number', description: '假设 3 年后稳态净利率（%）' },
            targetPe: { type: 'number', description: '参考稳态估值 PE 倍数' }
          },
          required: ['marketCapYi']
        },
        handler: async (args) => {
          const model = computeValuationModel(args);
          return {
            source: '确定性估值与 Price-in 引擎',
            endpoint: 'local://quant_valuation_model',
            asOf: new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }).replace(/\//g, '-') + ' +08:00',
            unit: '亿元 / % / 倍(x)',
            caliber: '纯确定性三档情景与反向 Price-in 敏感性测算（非收益承诺）',
            raw: model
          };
        }
      },
      {
        name: 'subagent_peer_and_industry',
        provider: 'Sub-Agent 隔离检索',
        permission: 'READ_STANDARD',
        estCostCny: 0.008,
        description: '派发独立上下文窗口的 Sub-Agent 一次性并发完成：同业可比公司批量行情/估值对比 + iFinD 行业宏观 EDB 搜索 + 近期热点事件检索，仅向主 Agent 返回精炼摘要，避免主上下文爆炸。',
        parameters: {
          type: 'object',
          properties: {
            primaryThscode: { type: 'string', description: '主研究标的 thscode，如 688256.SH' },
            peerThscodes: {
              type: 'array',
              items: { type: 'string' },
              description: '2-3 只同业可比 A 股完整 thscode，例如 ["688041.SH", "000977.SZ"]'
            },
            industryQuery: { type: 'string', description: '行业景气度或热点检索关键词，如 国产AI算力芯片 景气度 产能' }
          },
          required: ['primaryThscode', 'industryQuery']
        },
        handler: async (args, faultMode) => runPeerAndIndustrySubagent({ ...args, faultMode })
      },
      {
        name: 'ifind_valuation_inputs',
        provider: 'iFinD MCP',
        permission: 'READ_STANDARD',
        estCostCny: 0.005,
        description: '按证券代码补查真实总市值、TTM营业收入和净利润。仅在需要测算且基准不全时调用。',
        parameters: { type: 'object', properties: { thscode: { type: 'string' } }, required: ['thscode'] },
        handler: async ({ thscode }) => {
          if (!/^[0-9]{6}[.](SH|SZ|BJ)$/.test(thscode)) throw new Error('请核对证券代码');
          return ifind.callIfindTool('get_security_indicators', {
            market: 'A股', query: thscode + ' 证券代码 总市值 TTM营业收入 TTM归属于母公司所有者的净利润'
          });
        }
      },
      {
        name: 'ifind_capital_flow',
        provider: 'iFinD MCP',
        permission: 'READ_STANDARD',
        estCostCny: 0.005,
        description: '通过同花顺 iFinD MCP 查询标的近期主力资金流向、大单净流入、换手率、融资余额等技术资金面指标。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '资金面查询问句，如 药明康德 近5日主力资金净流入 换手率 融资余额' }
          },
          required: ['query']
        },
        handler: async ({ query }) => ifind.callIfindTool('get_security_indicators', { market: 'A股', query })
      },
      {
        name: 'ifind_institutional_research',
        provider: 'iFinD MCP',
        permission: 'READ_STANDARD',
        estCostCny: 0.006,
        description: '通过同花顺 iFinD MCP 检索上市公司机构调研纪要或互动易问答原文，挖掘订单、产能与管理层指引。',
        parameters: {
          type: 'object',
          properties: {
            security: { type: 'string', description: '单只公司简称或代码，如 昭衍新药' },
            query: { type: 'string', description: '检索主题，如 在手订单 产能利用率 价格趋势' },
            source: { type: 'string', enum: ['机构调研', '互动问答', '路演问答'], description: '默认 机构调研' }
          },
          required: ['security', 'query']
        },
        handler: async ({ security, query, source = '机构调研' }) =>
          ifind.callIfindTool('search_special_text', { source, security, query, size: 4 })
      },
      {
        name: 'ifind_screen_securities',
        provider: 'iFinD MCP',
        permission: 'READ_STANDARD',
        estCostCny: 0.006,
        description: '通过同花顺 iFinD MCP 按自然语言财务/估值/行业/资金条件智能筛选 A 股候选标的（如“ROE大于15% 医药生物 主力资金净流入”），返回客观候选清单与依据指标。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '简洁清晰的条件筛选问句，例如 ROE大于15% 医药生物 主力资金净流入' }
          },
          required: ['query']
        },
        handler: async ({ query }) => ifind.callIfindTool('search_securities', { market: '股票', query })
      },
      {
        name: 'ifind_search_trending_news',
        provider: 'iFinD MCP',
        permission: 'READ_STANDARD',
        estCostCny: 0.005,
        description: '通过同花顺 iFinD MCP 检索近期高时效事件驱动与行业热点新闻片段。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '热点检索问句，例如 光模块 1.6T 行业最新进展' }
          },
          required: ['query']
        },
        handler: async ({ query }) => ifind.callIfindTool('search_trending_news', { query })
      },
      {
        name: 'ifind_search_edb',
        provider: 'iFinD MCP',
        permission: 'READ_STANDARD',
        estCostCny: 0.005,
        description: '通过同花顺 iFinD MCP 搜索宏观及行业经济数据库（EDB）指标目录与口径。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '宏观或行业经济指标关键词，如 集成电路产量 或 新能源汽车销量' }
          },
          required: ['query']
        },
        handler: async ({ query }) => ifind.callIfindTool('search_edb', { query })
      },
      {
        name: 'ifind_search_notice',
        provider: 'iFinD MCP',
        permission: 'READ_HIGH_COST',
        estCostCny: 0.02,
        description: '通过同花顺 iFinD MCP 进行深度公告段落语义检索（高配额消耗，需用户审批确认）。适合核验财报明细、订单指引或风险事项原文。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '公告语义检索问句，例如 寒武纪 2026年三季报 存货与预付款项' }
          },
          required: ['query']
        },
        handler: async ({ query }) => ifind.callIfindTool('search_notice', { query })
      }
    ];
  }

  getTool(name) {
    return this.tools.find(t => t.name === name) || null;
  }

  toOpenAITools() {
    return this.tools.map(t => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters
      }
    }));
  }

  listPublic() {
    return [
      ...this.tools.map(t => ({
        name: t.name,
        provider: t.provider,
        permission: t.permission,
        permissionLabel: PERMISSION_TIERS[t.permission]?.label || t.permission,
        requiresApproval: Boolean(PERMISSION_TIERS[t.permission]?.requiresApproval),
        estCostCny: t.estCostCny,
        description: t.description,
        circuitOpen: Boolean(this.circuit.get(t.name)?.open)
      })),
      {
        name: 'trade_place_order',
        provider: '交易网关（已禁用）',
        permission: 'TRADE_EXECUTION',
        permissionLabel: PERMISSION_TIERS.TRADE_EXECUTION.label,
        requiresApproval: true,
        blocked: true,
        estCostCny: 0,
        description: '合规红线：本投研工作台严禁任何自动下单或交易执行能力。',
        circuitOpen: true
      }
    ];
  }

  resetCircuits() {
    this.circuit.clear();
  }

  async execute(name, args = {}, faultMode = 'normal') {
    const tool = this.getTool(name);
    if (!tool) {
      return {
        ok: false,
        quality: 'FAILED',
        source: 'ToolRegistry',
        asOf: new Date().toISOString(),
        unit: '-',
        caliber: '未注册工具',
        warnings: [`未知工具: ${name}`],
        raw: null,
        latencyMs: 1,
        costCny: 0
      };
    }

    const cb = this.circuit.get(name) || { failures: 0, open: false };
    if (cb.open && faultMode === 'tool_failure') {
      return {
        ok: false,
        quality: 'CIRCUIT_OPEN',
        source: tool.provider,
        asOf: new Date().toISOString(),
        unit: '-',
        caliber: '熔断保护降级',
        warnings: [`工具 ${name} 连续失败已触发熔断，跳过调用并进入降级模式`],
        raw: null,
        latencyMs: 2,
        costCny: 0
      };
    }

    const t0 = Date.now();
    try {
      const res = await tool.handler(args, faultMode);
      cb.failures = 0;
      cb.open = false;
      this.circuit.set(name, cb);

      const warnings = [...(res.warnings || [])];
      let quality = res.quality || 'OK';

      if (quality === 'OK' && Array.isArray(res.raw?.items) && res.raw.items.length === 0) {
        quality = 'EMPTY_DATA';
        warnings.push(
          name === 'fuyao_search_ticker'
            ? `未在 A 股列表中找到「${args?.query || '该名称'}」，请核对公司简称或 6 位代码`
            : '暂未查到相关公开数据记录'
        );
      }

      return {
        ok: true,
        quality,
        warnings,
        source: res.source,
        endpoint: res.endpoint,
        requestId: res.requestId || null,
        asOf: res.asOf,
        unit: res.unit,
        caliber: res.caliber,
        raw: res.raw,
        distilledForLead: res.distilledForLead || null,
        isolatedTokensSaved: res.isolatedTokensSaved || 0,
        latencyMs: res.latencyMs || (Date.now() - t0),
        costCny: tool.estCostCny
      };
    } catch (err) {
      cb.failures += 1;
      if (cb.failures >= 2) cb.open = true;
      this.circuit.set(name, cb);
      return {
        ok: false,
        quality: 'FAILED',
        source: tool.provider,
        endpoint: name,
        asOf: new Date().toISOString(),
        unit: '-',
        caliber: '工具调用失败',
        warnings: [err.message || '工具执行异常'],
        raw: null,
        latencyMs: Date.now() - t0,
        costCny: Number((tool.estCostCny * 0.2).toFixed(4))
      };
    }
  }
}

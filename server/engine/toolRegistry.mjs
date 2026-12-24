import * as fuyao from '../providers/fuyao.mjs';
import * as ifind from '../providers/ifind.mjs';

export const PERMISSION_TIERS = {
  READ_STANDARD: { label: '标准只读', requiresApproval: false },
  READ_HIGH_COST: { label: '高成本深度检索（需审批）', requiresApproval: true },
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
            query: { type: 'string', description: '股票名称、简称或代码，例如 寒武纪、同花顺、600519' }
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
        description: '获取一只或多只 A 股最新行情快照（最新价、涨跌幅、成交量、成交额、最高/最低/昨收）。thscodes 需为逗号分隔的完整代码，如 688256.SH。',
        parameters: {
          type: 'object',
          properties: {
            thscodes: { type: 'string', description: '完整 thscode，如 688256.SH 或 600519.SH,300750.SZ' }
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
        description: '获取单只 A 股近期日线前复权历史 K 线及 5 日均线，用于走势判断与前端走势图渲染。',
        parameters: {
          type: 'object',
          properties: {
            thscode: { type: 'string', description: '单只完整 thscode，如 688256.SH' },
            days: { type: 'integer', description: '回溯自然天数，默认 45' }
          },
          required: ['thscode']
        },
        handler: async ({ thscode, days = 45 }) => fuyao.getHistoricalKline(thscode, days)
      },
      {
        name: 'fuyao_valuation_snapshot',
        provider: '扶摇 API',
        permission: 'READ_STANDARD',
        estCostCny: 0.003,
        description: '获取 A 股最新估值快照（PE_TTM、PE_MRQ、PB_MRQ、PS_TTM、PCF_TTM）。',
        parameters: {
          type: 'object',
          properties: {
            thscodes: { type: 'string', description: '完整 thscode，如 688256.SH' }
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
        description: '获取单只 A 股最新定期报告的成长、盈利、偿债、营运、现金流五类财务指标。',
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
        description: '获取单只 A 股最新交易所公告列表（标题、日期、原文链接）。',
        parameters: {
          type: 'object',
          properties: {
            thscode: { type: 'string', description: '单只完整 thscode' },
            limit: { type: 'integer', description: '返回条数，默认 6' }
          },
          required: ['thscode']
        },
        handler: async ({ thscode, limit = 6 }) => fuyao.getNoticeList(thscode, limit)
      },
      {
        name: 'ifind_search_news',
        provider: 'iFinD MCP',
        permission: 'READ_STANDARD',
        estCostCny: 0.005,
        description: '通过同花顺 iFinD MCP 检索最新财经新闻资讯与行业动态片段。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索问句，例如 寒武纪 最新芯片业务进展与风险' }
          },
          required: ['query']
        },
        handler: async ({ query }) => ifind.callIfindTool('search_news', { query })
      },
      {
        name: 'ifind_search_notice',
        provider: 'iFinD MCP',
        permission: 'READ_HIGH_COST',
        estCostCny: 0.02,
        description: '通过同花顺 iFinD MCP 进行深度公告段落语义检索（高配额消耗，需用户审批确认）。适合做财报深度核验、风险事项或管理层指引查证。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '公告语义检索问句，例如 寒武纪 2026年三季报 营收与研发费用' }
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

      // Real data integrity guard: detect empty result sets
      if (quality === 'OK' && Array.isArray(res.raw?.items) && res.raw.items.length === 0) {
        quality = 'EMPTY_DATA';
        warnings.push('上游返回空数据集（items=[]），请确认标的或报告期是否存在数据');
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
        latencyMs: Date.now() - t0,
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

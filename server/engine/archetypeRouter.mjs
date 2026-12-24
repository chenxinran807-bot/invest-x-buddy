/**
 * Phase 0: Business Model Archetype Playbook Router
 * Classifies an A-share target into one of 6 institutional buy-side archetypes
 * so k3.2-flash immediately knows which 2-4 valuation drivers matter, which accounting
 * distortions to strip out, what sensible valuation bands apply, and which peers to benchmark.
 */

export const ARCHETYPES = {
  BIO_CRO_ASSET: {
    id: 'BIO_CRO_ASSET',
    label: '医药研发 / 生物资产周期型',
    shortTag: '医药CRO·周期资产',
    valuationMethod: '主业扣非 PE + 景气周期 PB + 生物资产/公允价值剥离',
    defaultTargetPe: 28,
    defaultGrowth3Y: 18,
    coreFactors: [
      '扣非净利润与归母净利润剪刀差（剥离实验猴/生物资产公允价值变动或投资收益噪音）',
      '新签订单与在手订单趋势、AI 制药/湿实验外包需求催化',
      '毛利率与人效拐点、海外/创新药投融资景气度'
    ],
    accountingTraps: [
      '实验动物/生物资产公允价值重估会导致表观净利润与主业经营剧烈背离',
      '表观 PE 在周期低点往往虚高、在公允价值收益暴增时又会虚低，必须看扣非利润与 PB 分位'
    ],
    peerHints: {
      '603127.SH': ['603259.SH', '300759.SZ', '300347.SZ'],
      '603259.SH': ['300759.SZ', '603127.SH', '002821.SZ'],
      '300759.SZ': ['603259.SH', '603127.SH', '300347.SZ'],
      '300347.SZ': ['603259.SH', '300759.SZ', '603127.SH'],
      default: ['603259.SH', '300759.SZ', '603127.SH']
    },
    keywords: /(药明|昭衍|康龙|泰格|凯莱英|美迪西|博腾|九洲药业|CRO|CDMO|CXO|湿实验|AI制药|实验猴|安评|医药研发|创新药|生物医药|恒瑞|百济|迈瑞|联影)/i
  },
  AI_HARD_TECH: {
    id: 'AI_HARD_TECH',
    label: '硬科技 / AI 算力高弹性型',
    shortTag: 'AI硬科技·高弹性',
    valuationMethod: '远期 2-3 年稳态 PE + PS_TTM + 存货/预付款领先验证',
    defaultTargetPe: 35,
    defaultGrowth3Y: 32,
    coreFactors: [
      '核心产品代际升级（如国产 AI 芯片放量、800G/1.6T 光模块渗透、大客户 Capex）',
      '存货与预付款项环比扩张（验证在手备货与下游真实交付）',
      '营收增速与经营现金流/毛利率能否支撑高估值倍数消化'
    ],
    accountingTraps: [
      '研发费用资本化率变化与政府补助会抬高当期表观利润',
      '高 PS/PE 阶段对短线主力资金、20 日均线与成交量极为敏感，估值回调风险高'
    ],
    peerHints: {
      '688256.SH': ['688041.SH', '000977.SZ', '603019.SH'],
      '688041.SH': ['688256.SH', '000977.SZ', '688981.SH'],
      '300502.SZ': ['300308.SZ', '300394.SZ', '002281.SZ'],
      '300308.SZ': ['300502.SZ', '300394.SZ', '002281.SZ'],
      '300394.SZ': ['300502.SZ', '300308.SZ', '002281.SZ'],
      '002371.SZ': ['688012.SH', '688981.SH', '688072.SH'],
      default: ['688041.SH', '300308.SZ', '000977.SZ']
    },
    keywords: /(寒武纪|海光|中科曙光|浪潮|中际旭创|新易盛|天孚|光迅|中芯|北方华创|中微|工业富联|沪电|胜宏|算力|芯片|半导体|光模块|PCB|服务器|液冷|AI硬件|机器人|宇树|拓普|三花)/i
  },
  FINTECH_BROKER: {
    id: 'FINTECH_BROKER',
    label: '券商 / 金融科技高 Beta 型',
    shortTag: '金融科技·高Beta',
    valuationMethod: '市场成交额 Beta + 合同负债/预收款 + PB/PE 周期弹性',
    defaultTargetPe: 30,
    defaultGrowth3Y: 20,
    coreFactors: [
      'A 股日均成交额与市场活跃度对业绩的非线性杠杆',
      '预收款项/合同负债与付费用户转化（领先营收 1-2 个季度）',
      'AI 投研/投顾产品溢价与高毛利轻资产费用杠杆'
    ],
    accountingTraps: [
      '业绩与市场成交量高度顺周期，牛市高点低 PE 往往反而是阶段高点',
      '交易情绪退潮时技术面与融资余额缩水会迅速放大回撤'
    ],
    peerHints: {
      '300033.SZ': ['300059.SZ', '601519.SH', '002657.SZ'],
      '300059.SZ': ['300033.SZ', '600030.SH', '601688.SH'],
      default: ['300033.SZ', '300059.SZ', '600030.SH']
    },
    keywords: /(同花顺|东方财富|指南针|大智慧|财富趋势|中信证券|华泰|国泰|招商证券|券商|金融科技|互金|保险|银行)/i
  },
  CONSUMER_MOAT: {
    id: 'CONSUMER_MOAT',
    label: '品牌消费 / 高 ROE 现金牛型',
    shortTag: '消费现金牛·护城河',
    valuationMethod: 'PE_TTM 历史分位 + ROE/自由现金流折现 + 股息安全垫',
    defaultTargetPe: 20,
    defaultGrowth3Y: 9,
    coreFactors: [
      '渠道动销、批价走势与经销商库存周期',
      '毛利率稳定性、ROE 持续性与净利润现金含量（真金白银回款）',
      '分红回购率提供的股息底部安全垫'
    ],
    accountingTraps: [
      '关注合同负债（预收款）与应收票据变化，识别是否向渠道压货换短期增速',
      '增速换挡期需防范「戴维斯双杀」（增速降 + 估值中枢下移）'
    ],
    peerHints: {
      '600519.SH': ['000858.SZ', '000568.SZ', '600809.SH'],
      '000858.SZ': ['600519.SH', '000568.SZ', '002304.SZ'],
      '000333.SZ': ['000651.SZ', '600690.SH'],
      default: ['600519.SH', '000858.SZ', '000333.SZ']
    },
    keywords: /(茅台|五粮液|泸州老窖|汾酒|洋河|伊利|海天|美的|格力|海尔|片仔癀|云南白药|东阿阿胶|农夫|白酒|家电|食品饮料|消费|免税|中免)/i
  },
  CYCLICAL_RESOURCE: {
    id: 'CYCLICAL_RESOURCE',
    label: '周期资源 / 供给约束重资产型',
    shortTag: '周期资源·PB-ROE',
    valuationMethod: 'PB-ROE 周期定位 + 商品价格弹性 + 资本开支与现金流',
    defaultTargetPe: 14,
    defaultGrowth3Y: 10,
    coreFactors: [
      '核心商品/运价/产能利用率处于周期底部还是景气高位',
      '单位成本曲线位置与新增供给投放节奏',
      '高资本开支下的资产负债率与自由现金流分红能力'
    ],
    accountingTraps: [
      '经典周期陷阱：景气最高点时 PE 最低，景气最差时 PE 最高甚至亏损，切忌单看静态 PE',
      '资产减值与在建工程转固折旧会在下行期放大盈利波动'
    ],
    peerHints: {
      '601899.SH': ['603993.SH', '600547.SH', '002460.SZ'],
      '601088.SH': ['601225.SH', '600188.SH', '601898.SH'],
      '300750.SZ': ['002594.SZ', '300014.SZ', '002074.SZ'],
      default: ['601899.SH', '601088.SH', '600309.SH']
    },
    keywords: /(紫金|洛阳钼业|神华|陕西煤业|万华|海油|石油|石化|宁德|比亚迪|锂电|光伏|隆基|通威|铜|金|铝|煤炭|化工|航运|中远海控|钢铁|有色|稀土|养猪|牧原)/i
  },
  GENERAL_GROWTH: {
    id: 'GENERAL_GROWTH',
    label: '高端制造 / 通用成长型',
    shortTag: '成长制造·均衡型',
    valuationMethod: 'PEG（远期 PE vs 3年复合增速）+ 毛利率与现金流印证',
    defaultTargetPe: 24,
    defaultGrowth3Y: 16,
    coreFactors: [
      '决定未来 1-3 年收入与利润的核心增长单因子（新产品/出海/国产替代）',
      '盈利质量（毛利率趋势、扣非 ROE 与经营现金流匹配度）',
      '同业估值坐标与当前资金/均线趋势是否共振'
    ],
    accountingTraps: [
      '警惕高应收账款或存货积压带来的账面利润虚高',
      '关注大股东减持、定增摊薄与商誉减值风险'
    ],
    peerHints: {
      default: []
    },
    keywords: /.*/
  }
};

export function routeArchetype({ goal = '', targetName = '', targetThscode = '', financials = null } = {}) {
  const haystack = `${goal} ${targetName} ${targetThscode}`;
  const order = ['BIO_CRO_ASSET', 'AI_HARD_TECH', 'FINTECH_BROKER', 'CONSUMER_MOAT', 'CYCLICAL_RESOURCE'];
  for (const key of order) {
    const a = ARCHETYPES[key];
    if (a.keywords.test(haystack)) {
      return buildPlaybook(a, targetThscode);
    }
  }
  // Heuristic fallback from financial ratios if name didn't match
  if (financials) {
    const gm = Number(financials.sale_gross_margin);
    const roe = Number(financials.index_weighted_avg_roe);
    const debt = Number(financials.assets_debt_ratio);
    if (Number.isFinite(gm) && gm >= 55 && Number.isFinite(roe) && roe >= 14 && (!Number.isFinite(debt) || debt < 45)) {
      return buildPlaybook(ARCHETYPES.CONSUMER_MOAT, targetThscode);
    }
  }
  return buildPlaybook(ARCHETYPES.GENERAL_GROWTH, targetThscode);
}

function buildPlaybook(arch, thscode) {
  const peerList = (thscode && arch.peerHints?.[thscode]) || arch.peerHints?.default || [];
  const filteredPeers = peerList.filter(c => c && c !== thscode).slice(0, 3);
  return {
    id: arch.id,
    label: arch.label,
    shortTag: arch.shortTag,
    valuationMethod: arch.valuationMethod,
    defaultTargetPe: arch.defaultTargetPe,
    defaultGrowth3Y: arch.defaultGrowth3Y,
    coreFactors: arch.coreFactors,
    accountingTraps: arch.accountingTraps,
    suggestedPeers: filteredPeers
  };
}

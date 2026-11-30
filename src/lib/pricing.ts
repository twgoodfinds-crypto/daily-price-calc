import rawProducts from '../data/products.json';

export type Category =
  | '生活日用'
  | '母嬰用品'
  | '零食團購'
  | '韓系美妝護髮'
  | '保健與小家電';

export const CATEGORIES: readonly Category[] = [
  '生活日用',
  '母嬰用品',
  '零食團購',
  '韓系美妝護髮',
  '保健與小家電',
];

export interface Product {
  slug: string;
  category: Category;
  brand: string;
  name: string;
  unit_name: string;
  pack_count: number;
  units_per_pack: number;
  total_units: number;
  regular_price: number;
  coupang_price: number;
  god_tier_unit_price: number;
  coupang_affiliate_url: string;
  features: string[];
  best_for: string;
  editor_note?: string;
  image_url?: string;
  previous_price?: number;
  promo_tag?: string;
  promo_until?: string;
  updated_at: string;
}

export interface ProductWithMetrics extends Product {
  unitPrice: number;
  regularUnitPrice: number;
  savingsAmount: number;
  savingsPercent: number;
  isGodTier: boolean;
  godTierDiff: number;
  hasActivePromo: boolean;
  priceDropAmount: number;
}

function getTaipeiTodayIso(): string {
  const taipeiNow = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return taipeiNow.toISOString().slice(0, 10);
}

export function computeProductMetrics(product: Product): ProductWithMetrics {
  const unitPrice = product.coupang_price / product.total_units;
  const regularUnitPrice = product.regular_price / product.total_units;
  const savingsAmount = Math.max(0, product.regular_price - product.coupang_price);
  const savingsPercent =
    product.regular_price > 0
      ? ((product.regular_price - product.coupang_price) / product.regular_price) * 100
      : 0;
  const isGodTier = unitPrice <= product.god_tier_unit_price;
  const godTierDiff = unitPrice - product.god_tier_unit_price;
  const todayIso = getTaipeiTodayIso();
  const hasActivePromo = Boolean(
    product.promo_tag && (!product.promo_until || product.promo_until >= todayIso),
  );
  const priceDropAmount =
    hasActivePromo && product.previous_price && product.previous_price > product.coupang_price
      ? product.previous_price - product.coupang_price
      : 0;

  return {
    ...product,
    unitPrice,
    regularUnitPrice,
    savingsAmount,
    savingsPercent,
    isGodTier,
    godTierDiff,
    hasActivePromo,
    priceDropAmount,
  };
}

export function getAllProductsWithMetrics(): ProductWithMetrics[] {
  return (rawProducts as Product[]).map(computeProductMetrics);
}

/**
 * 依據單價級距自動選擇適合閱讀的小數位數（如毫升／克等極小單價顯示 4 位、衛生紙／濕紙巾顯示 3 位、洗衣膠囊／紙尿褲顯示 2 位）。
 */
export function formatUnitPrice(price: number): string {
  if (!Number.isFinite(price)) return '0.00';
  if (price > 0 && price < 0.1) return price.toFixed(4);
  return price < 1 ? price.toFixed(3) : price.toFixed(2);
}

export function formatCurrency(amount: number): string {
  if (!Number.isFinite(amount)) return '0';
  return Math.round(amount).toLocaleString('zh-TW');
}

export function formatPercent(percent: number): string {
  if (!Number.isFinite(percent)) return '0.0';
  return percent.toFixed(1);
}

/**
 * 安全序列化 JSON-LD，避免字串內角括號提早關閉 <script> 標籤。
 */
export function sanitizeJsonLd(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

export interface ProductFaqItem {
  question: string;
  answer: string;
}

/**
 * 依商品分類與實算單價產生貼近台灣買家疑問的 FAQ（避免全站千篇一律的 AI 模板句型）。
 */
export function buildProductFaqs(product: ProductWithMetrics): ProductFaqItem[] {
  const unitPriceText = formatUnitPrice(product.unitPrice);
  const regularUnitPriceText = formatUnitPrice(product.regularUnitPrice);
  const godTierText = formatUnitPrice(product.god_tier_unit_price);
  const savingsPercentText = formatPercent(product.savingsPercent);
  const savingsAmountText = formatCurrency(product.savingsAmount);
  const totalUnitsText = formatCurrency(product.total_units);
  const coupangPriceText = formatCurrency(product.coupang_price);
  const regularPriceText = formatCurrency(product.regular_price);

  const packSummaryLine =
    product.pack_count > 1
      ? `這組拆開來是 ${product.pack_count} 組 × ${product.units_per_pack} ${product.unit_name}，總共 ${totalUnitsText} ${product.unit_name}。`
      : `這組單件規格是 ${totalUnitsText} ${product.unit_name}。`;

  const q1 = {
    question: `${product.brand} ${product.name} 平均一${product.unit_name}多少錢？現在買有省到嗎？`,
    answer:
      packSummaryLine +
      `以目前酷澎 NT$${coupangPriceText} 來算，平均每${product.unit_name}是 NT$${unitPriceText}；` +
      `對比一般賣場常見售價約 NT$${regularPriceText}（每${product.unit_name}約 NT$${regularUnitPriceText}），整組買下來大概少花 NT$${savingsAmountText}（約 ${savingsPercentText}%）。`,
  };

  const verdictLine = product.isGodTier
    ? `現在每${product.unit_name} NT$${unitPriceText} 已經踩進這個門檻裡，家裡剛好要補貨或放得下整箱的話，算是不必再等檔期的好價錢。`
    : `目前離門檻還差約 NT$${formatUnitPrice(product.godTierDiff)}/${product.unit_name}，如果不急著用，可以等賣場發券或先用上方計算機跟別家通路比看看。`;

  const q2 = {
    question: `${product.brand} 這款通常多少錢才算「神價」？現在適合囤整箱嗎？`,
    answer:
      `以台灣省錢版跟日常囤貨習慣來看，這款通常抓每${product.unit_name} NT$${godTierText} 以下算漂亮價位。` +
      verdictLine,
  };

  let q3: ProductFaqItem;
  if (product.category === '母嬰用品') {
    q3 = {
      question: `這款母嬰用品平均單價 ${unitPriceText} 元，一次囤整箱會不會過期或買錯規格？`,
      answer:
        `如果是紙尿褲且寶寶正值換尺寸邊緣（接近體重上限），建議先帶一箱就好；若是濕巾或寶寶米餅，記得確認保存期限與單箱入數。` +
        `${product.editor_note ? product.editor_note : `日常使用上適合「${product.best_for}」。`}`,
    };
  } else if (product.category === '零食團購') {
    q3 = {
      question: `這款零食箱購／分享包除下來一${product.unit_name} ${unitPriceText} 元，跟超商超市買差多少？`,
      answer:
        `整箱或量販分享包往往比單包門市零買省一截，很適合分放辦公室茶水間或追劇慢慢吃。` +
        `${product.editor_note ? product.editor_note : `整體適合「${product.best_for}」。`}`,
    };
  } else if (product.category === '韓系美妝護髮') {
    q3 = {
      question: `在酷澎買韓系美妝護髮品比找代購划算嗎？效期與使用細節要注意什麼？`,
      answer:
        `多數韓系熱銷精華、棉片與護髮品直接壓低了台灣代理或門市價差，平均每${product.unit_name}約 NT$${unitPriceText} 且到貨快；` +
        `${product.editor_note ? product.editor_note : `適合「${product.best_for}」。`}`,
    };
  } else if (product.category === '保健與小家電') {
    q3 = {
      question:
        product.unit_name === '台' || (product.unit_name === '個' && product.total_units === 1)
          ? `這組千元內實用小家電實際省多少？租屋處或辦公室好用嗎？`
          : `這組保健食品除下來一天／每${product.unit_name} ${unitPriceText} 元，值得固定補貨嗎？`,
      answer:
        product.unit_name === '台' || product.total_units === 1
          ? `${product.editor_note ? product.editor_note + ' ' : ''}相較一般通路原價省約 ${savingsPercentText}%（少花 NT$${savingsAmountText}），整體合拍「${product.best_for}」。`
          : `長期補充看單顆／單包成本最準，算下來每${product.unit_name}約 NT$${unitPriceText}；${product.editor_note ? product.editor_note : `整體適合「${product.best_for}」。`}`,
    };
  } else {
    q3 = {
      question: `這款生活日用品一次箱購划算嗎？存放跟補充要注意什麼？`,
      answer:
        `${product.editor_note ? product.editor_note + ' ' : ''}` +
        `整箱／大容量雖然能把每${product.unit_name}壓到 NT$${unitPriceText}，購買前建議確認家裡收納空間與實際入數；整體適合「${product.best_for}」。`,
    };
  }

  return [q1, q2, q3];
}

/**
 * 同分類橫向比較時細分商品屬性，避免例如「衛生紙(抽)」跟「濕紙巾(抽)」、或「洗衣膠囊(顆)」跟「濾芯(顆)」混在一起排序。
 */
export function getPeerSubGroup(product: Product): string {
  const text = `${product.brand} ${product.name}`.toLowerCase();
  if (product.category === '生活日用') {
    if (text.includes('濕巾') || text.includes('濕紙巾') || text.includes('柔濕巾')) return 'wipes';
    if (text.includes('廚房紙巾') || text.includes('廚紙')) return 'kitchen_towel';
    if (text.includes('衛生紙')) return 'tissue';
    if (text.includes('洗衣球') || text.includes('洗衣膠囊') || text.includes('凝珠')) return 'laundry_pods';
    if (text.includes('香香豆') || text.includes('香氛豆') || text.includes('芳香豆')) return 'scent_beads';
    if (text.includes('濾芯') || text.includes('濾心')) return 'filter';
    if (text.includes('洗衣精') || text.includes('洗碗') || text.includes('清潔') || text.includes('除霉')) return 'cleaner';
    if (text.includes('洗手') || text.includes('沐浴') || text.includes('洗髮') || text.includes('洗潔')) return 'bath_wash';
    if (text.includes('菜瓜布') || text.includes('海綿') || text.includes('抹布')) return 'scrub_cloth';
    if (text.includes('保鮮膜') || text.includes('保鮮袋') || text.includes('密實袋') || text.includes('耐熱袋')) return 'food_wrap';
    if (text.includes('垃圾袋') || text.includes('濾水網')) return 'trash_strainer';
    return 'daily_other';
  }
  if (product.category === '母嬰用品') {
    if (text.includes('尿布') || text.includes('拉拉褲') || text.includes('好動褲')) return 'diaper';
    if (text.includes('濕巾') || text.includes('濕紙巾')) return 'baby_wipes';
    if (text.includes('米餅') || text.includes('餅乾')) return 'baby_snack';
    return 'baby_other';
  }
  if (product.category === '零食團購') {
    if (text.includes('飲料') || text.includes('咖啡') || text.includes('茶') || text.includes('飲')) return 'drink';
    return 'snack';
  }
  if (product.category === '韓系美妝護髮') {
    if (text.includes('護髮') || text.includes('髮膜') || text.includes('洗髮') || text.includes('潤髮')) return 'hair_care';
    if (text.includes('棉片')) return 'toner_pad';
    if (text.includes('洗面') || text.includes('潔面') || text.includes('洗卸') || text.includes('洗顏')) return 'cleanser';
    return 'skincare';
  }
  if (product.category === '保健與小家電') {
    if (text.includes('壺') || text.includes('鍋') || text.includes('機') || text.includes('扇') || product.unit_name === '台') return 'appliance';
    if (text.includes('魚油')) return 'fish_oil';
    if (text.includes('益生菌')) return 'probiotics';
    if (text.includes('葉黃素')) return 'lutein';
    return 'supplement';
  }
  return product.unit_name;
}

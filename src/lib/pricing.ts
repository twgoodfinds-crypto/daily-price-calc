import fs from 'node:fs';
import path from 'node:path';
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

export interface ProductSeoFaqItem {
  q: string;
  a: string;
}

export interface ProductSeo {
  title: string;
  description: string;
  analysis: string;
  faqs: ProductSeoFaqItem[];
}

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
  seo?: ProductSeo;
  image_url?: string;
  previous_price?: number;
  promo_tag?: string;
  promo_until?: string;
  updated_at: string;
}

export interface ParsedUnitPrice {
  unitLabel: string;
  unitPrice: number;
  displayText: string;
  /** 用於「單價最低」排序之數值 */
  sortUnitPrice: number;
}

export interface ProductWithMetrics extends Product {
  unitPrice: number;
  regularUnitPrice: number;
  resolvedRegularPrice: number | null;
  savingsAmount: number;
  savingsPercent: number;
  isGodTier: boolean;
  godTierDiff: number;
  hasActivePromo: boolean;
  priceDropAmount: number;
  parsedUnit: ParsedUnitPrice | null;
  /** YYYY-MM-DD 標準化日期字串 */
  updatedDateIso: string;
  /** 用於排序的時間數值 YYYYMMDDHHMM */
  updatedTimestampNum: number;
  /** 原始陣列索引（穩定排序用） */
  sourceIndex: number;
}

export interface LatestDataInfo {
  latestDateIso: string;
  updatedAtDisplay: string;
  totalCount: number;
  todayNewCount: number;
}

function getTaipeiTodayIso(): string {
  const taipeiNow = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return taipeiNow.toISOString().slice(0, 10);
}

/**
 * 取得台灣時區（UTC+8）最新價格同步快照時間（格式：YYYY/MM/DD HH:mm）。
 */
export function getTaipeiSnapshotTimestamp(date: Date = new Date()): string {
  const taipei = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const yyyy = taipei.getUTCFullYear();
  const mm = String(taipei.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(taipei.getUTCDate()).padStart(2, '0');
  const hh = String(taipei.getUTCHours()).padStart(2, '0');
  const min = String(taipei.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}/${mm}/${dd} ${hh}:${min}`;
}

/**
 * 將商品 updated_at 或全站同步時間統一格式化為 YYYY/MM/DD HH:mm。
 */
export function formatProductSnapshotTime(
  updatedAt: string | undefined,
  latestSyncSnapshot: string = getTaipeiSnapshotTimestamp(),
): string {
  if (!updatedAt) return latestSyncSnapshot;
  const trimmed = updatedAt.trim();
  const fullMatch = trimmed.match(/^(\d{4})[-/](\d{2})[-/](\d{2})[T\s](\d{2}):(\d{2})/);
  if (fullMatch) {
    return `${fullMatch[1]}/${fullMatch[2]}/${fullMatch[3]} ${fullMatch[4]}:${fullMatch[5]}`;
  }
  return latestSyncSnapshot;
}

const BRAND_DEDUP_ALIASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/xiaomi/gi, '小米'],
  [/philips/gi, '飛利浦'],
  [/kleenex/gi, '舒潔'],
  [/pampers/gi, '幫寶適'],
  [/huggies/gi, '好奇'],
  [/mayflower/gi, '五月花'],
  [/merries/gi, '妙而舒'],
  [/guxon/gi, '古尚'],
  [/salimbeni/gi, '薩林貝尼'],
  [/cocodor/gi, '珂珂朵爾'],
  [/polywell/gi, '寶利威爾'],
  [/panasonic/gi, '國際牌'],
  [/ziploc/gi, '密保諾'],
  [/andante/gi, '春風'],
  [/livi/gi, '優活'],
  [/kumano/gi, '熊野油脂'],
  [/farcent/gi, '花仙子'],
  [/lenor/gi, '蘭諾'],
  [/simba/gi, '小獅王辛巴'],
  [/naruko/gi, '牛爾'],
  [/dr\.?\s*morita/gi, '森田藥粧'],
  [/trygoodz/gi, '翠菓子'],
  [/orion/gi, '好麗友'],
  [/goo\.?n/gi, '大王'],
  [/magic\s*amah/gi, '妙管家'],
  [/orange\s*house/gi, '橘子工坊'],
  [/scotch[\s-]*brite/gi, '百利'],
  [/yankee\s*candle/gi, 'yankeecandle'],
];

const NON_CONSUMABLE_UNIT_RE =
  /保溫杯|隨行杯|馬克杯|珍奶杯|水杯|咖啡杯|養生壺|快煮壺|美食鍋|電煮|料理鍋|融蠟燈|投影燈|行動電源|快充|充電器|充電線|刮鬍刀|電鬍刀|筋膜槍|電暖器|暖風機|暖暖毯|法蘭絨毯|擺件|擴香花禮|禮盒組$/;

export function normalizeProductDedupKey(product: Pick<Product, 'brand' | 'name'>): string {
  let raw = `${product.brand || ''} ${product.name || ''}`
    .normalize('NFKC')
    .toLowerCase();

  for (const [re, canonical] of BRAND_DEDUP_ALIASES) {
    raw = raw.replace(re, canonical);
  }

  raw = raw
    .replace(/[（(]\s*(?:單台|單入|單條裝?|1入|1條|1個|1台|1組|台灣公司貨|原廠公司貨)\s*[）)]/g, '')
    .replace(/原廠保固|原廠公司貨|台灣公司貨|官方直營/g, '')
    .replace(/不含萬國轉接頭|附轉接頭\s*(?:[（(]\s*\d+\s*個\s*[）)])?/g, '')
    .replace(/萬用(?=十合一行動電源)/g, '')
    .replace(/([\u4e00-\u9fff])\s*[x×+＋]\s*([\u4e00-\u9fff])/g, '$1$2')
    .replace(/[\s()（）【】\[\]\/\\\-_,，。、·・+＋:：!！?？'"「」『』]/g, '');

  for (const [, canonical] of BRAND_DEDUP_ALIASES) {
    const escaped = canonical.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    raw = raw.replace(new RegExp(`(${escaped})\\1+`, 'g'), '$1');
  }

  return raw;
}

export function extractDateIso(updatedAt: string | undefined): string {
  if (!updatedAt) return '';
  const match = updatedAt.trim().match(/^(\d{4})[-/](\d{2})[-/](\d{2})/);
  if (!match) return '';
  return `${match[1]}-${match[2]}-${match[3]}`;
}

export function extractTimestampNum(updatedAt: string | undefined): number {
  if (!updatedAt) return 0;
  const match = updatedAt
    .trim()
    .match(/^(\d{4})[-/](\d{2})[-/](\d{2})(?:[T\s](\d{2}):(\d{2}))?/);
  if (!match) return 0;
  return Number(`${match[1]}${match[2]}${match[3]}${match[4] || '00'}${match[5] || '00'}`);
}

/**
 * 手機卡片精簡單價格式：
 * - < 0.01：3 位小數（避免變 0.00）
 * - < 1：2 位小數（如 0.07、0.29）
 * - 1 ~ 19.99：1 位小數，整數去 .0（如 3.5、6）
 * - >= 20：四捨五入整數（如 32）
 */
export function formatSmartUnitPrice(price: number): string {
  if (!Number.isFinite(price) || price <= 0) return '0';
  if (price < 0.01) return price.toFixed(3);
  if (price < 1) return price.toFixed(2);
  if (price < 20) {
    const fixed = price.toFixed(1);
    return fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed;
  }
  return Math.round(price).toLocaleString('zh-TW');
}

/**
 * 自動從現有欄位或品名解析數量並計算卡片單價試算行；
 * 無法合理拆算的單件商品（如單台家電、單入禮盒）回傳 null，前端自動隱藏該行。
 */
export function parseCardUnitPrice(product: Product): ParsedUnitPrice | null {
  const price = Number(product.coupang_price);
  if (!Number.isFinite(price) || price <= 0) return null;

  const unitRaw = (product.unit_name || '').trim();
  const totalUnits = Number(product.total_units);

  // 1) 優先使用結構化欄位（total_units > 1）
  if (Number.isFinite(totalUnits) && totalUnits > 1 && unitRaw) {
    // 排除明顯為單品誤標數量的單件小家電（例如「十合一行動電源 (3個轉接頭)」）
    if (unitRaw === '台' && /行動電源|轉接頭|快充|吹風機|筋膜槍/.test(product.name)) {
      return null;
    }

    const lowerUnit = unitRaw.toLowerCase();
    if (lowerUnit === '毫升' || lowerUnit === 'ml' || lowerUnit === '克/毫升') {
      const isPer100 = totalUnits >= 50;
      const unitPrice = isPer100 ? (price / totalUnits) * 100 : price / totalUnits;
      const label = isPer100 ? '100ml' : 'ml';
      return {
        unitLabel: label,
        unitPrice,
        displayText: `每${label} $${formatSmartUnitPrice(unitPrice)}`,
        sortUnitPrice: price / totalUnits,
      };
    }

    if (lowerUnit === '克' || lowerUnit === '公克' || lowerUnit === 'g') {
      const isPer100 = totalUnits >= 50;
      const unitPrice = isPer100 ? (price / totalUnits) * 100 : price / totalUnits;
      const label = isPer100 ? '100g' : 'g';
      return {
        unitLabel: label,
        unitPrice,
        displayText: `每${label} $${formatSmartUnitPrice(unitPrice)}`,
        sortUnitPrice: price / totalUnits,
      };
    }

    const unitPrice = price / totalUnits;
    return {
      unitLabel: unitRaw,
      unitPrice,
      displayText: `每${unitRaw} $${formatSmartUnitPrice(unitPrice)}`,
      sortUnitPrice: unitPrice,
    };
  }

  // 2) 若欄位為 1 或缺失，嘗試從品名解析明確數量（排除單件家電／水杯／燈具）
  const normalizedName = (product.name || '').normalize('NFKC');
  if (NON_CONSUMABLE_UNIT_RE.test(normalizedName)) {
    return null;
  }

  // 雙重規格：例如 150抽×72包、80張×8包、22顆×6盒
  const multiMatch = normalizedName.match(
    /(\d+)\s*(抽|張|顆|片|條|包|個|枚|支|雙)\s*[×xX*]\s*(\d+)\s*(包|捲|盒|袋|組|入|瓶)?/,
  );
  if (multiMatch) {
    const a = Number(multiMatch[1]);
    const unit = multiMatch[2];
    const b = Number(multiMatch[3]);
    const total = a * b;
    if (total > 1) {
      const unitPrice = price / total;
      return {
        unitLabel: unit,
        unitPrice,
        displayText: `每${unit} $${formatSmartUnitPrice(unitPrice)}`,
        sortUnitPrice: unitPrice,
      };
    }
  }

  // 單一明確數量：例如 73顆、208片、6包、50條（排除「附2顆燈泡」之類贈品）
  const singleMatch = normalizedName.match(
    /(?<![附贈送])\b(\d+)\s*(抽|顆|片|包|條|張|枚|雙|罐|盒|袋)(?!裝?\s*\+)/,
  );
  if (singleMatch) {
    const count = Number(singleMatch[1]);
    const unit = singleMatch[2];
    if (count >= 2) {
      const unitPrice = price / count;
      return {
        unitLabel: unit,
        unitPrice,
        displayText: `每${unit} $${formatSmartUnitPrice(unitPrice)}`,
        sortUnitPrice: unitPrice,
      };
    }
  }

  return null;
}

export function resolveRegularPrice(product: Product): number | null {
  if (
    Number.isFinite(product.regular_price) &&
    product.regular_price > product.coupang_price
  ) {
    return product.regular_price;
  }
  if (
    product.previous_price &&
    Number.isFinite(product.previous_price) &&
    product.previous_price > product.coupang_price
  ) {
    return product.previous_price;
  }
  return null;
}

export function computeProductMetrics(product: Product, sourceIndex = 0): ProductWithMetrics {
  const safeTotalUnits = product.total_units > 0 ? product.total_units : 1;
  const resolvedRegularPrice = resolveRegularPrice(product);
  const effectiveRegular = resolvedRegularPrice ?? product.coupang_price;
  const unitPrice = product.coupang_price / safeTotalUnits;
  const regularUnitPrice = effectiveRegular / safeTotalUnits;
  const savingsAmount =
    resolvedRegularPrice !== null
      ? Math.max(0, resolvedRegularPrice - product.coupang_price)
      : 0;
  const savingsPercent =
    resolvedRegularPrice !== null && resolvedRegularPrice > 0
      ? ((resolvedRegularPrice - product.coupang_price) / resolvedRegularPrice) * 100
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
    resolvedRegularPrice,
    savingsAmount,
    savingsPercent,
    isGodTier,
    godTierDiff,
    hasActivePromo,
    priceDropAmount,
    parsedUnit: parseCardUnitPrice(product),
    updatedDateIso: extractDateIso(product.updated_at),
    updatedTimestampNum: extractTimestampNum(product.updated_at),
    sourceIndex,
  };
}

/**
 * 依商品名稱／規格正規化（與同分潤網址）自動去重：
 * 保留最新更新日期；同日則保留酷澎最低價，再優先有圖與較新寫入之項目。
 */
export function deduplicateProducts(products: ProductWithMetrics[]): ProductWithMetrics[] {
  const bestByKey = new Map<string, ProductWithMetrics>();
  const urlToKey = new Map<string, string>();

  const isBetterCandidate = (
    incoming: ProductWithMetrics,
    existing: ProductWithMetrics,
  ): boolean => {
    if (incoming.updatedTimestampNum !== existing.updatedTimestampNum) {
      return incoming.updatedTimestampNum > existing.updatedTimestampNum;
    }
    if (incoming.coupang_price !== existing.coupang_price) {
      return incoming.coupang_price < existing.coupang_price;
    }
    const incomingHasImg = incoming.image_url?.trim() ? 1 : 0;
    const existingHasImg = existing.image_url?.trim() ? 1 : 0;
    if (incomingHasImg !== existingHasImg) {
      return incomingHasImg > existingHasImg;
    }
    if (incoming.savingsPercent !== existing.savingsPercent) {
      return incoming.savingsPercent > existing.savingsPercent;
    }
    return incoming.sourceIndex > existing.sourceIndex;
  };

  for (const item of products) {
    const normKey = normalizeProductDedupKey(item) || item.slug;
    const url = (item.coupang_affiliate_url || '').trim();
    const mappedKey = url && urlToKey.has(url) ? urlToKey.get(url)! : normKey;
    const existing = bestByKey.get(mappedKey);

    if (!existing) {
      bestByKey.set(mappedKey, item);
      if (url) urlToKey.set(url, mappedKey);
    } else if (isBetterCandidate(item, existing)) {
      bestByKey.set(mappedKey, item);
      if (url) urlToKey.set(url, mappedKey);
    }
  }

  return Array.from(bestByKey.values()).sort((a, b) => a.sourceIndex - b.sourceIndex);
}

/**
 * 取得原始全部商品（供詳細頁靜態路徑生成，避免舊連結 404）。
 */
export function getRawProductsWithMetrics(): ProductWithMetrics[] {
  return (rawProducts as Product[]).map((p, idx) => computeProductMetrics(p, idx));
}

/**
 * 取得自動去重後的全部商品與試算指標（首頁、總數、推薦清單均以此為準）。
 */
export function getAllProductsWithMetrics(): ProductWithMetrics[] {
  return deduplicateProducts(getRawProductsWithMetrics());
}

/**
 * 自動取得最新資料更新日期時間（YYYY-MM-DD HH:MM）與去重後總款數。
 */
export function getLatestDataInfo(products: ProductWithMetrics[]): LatestDataInfo {
  let latestDateIso = '';
  let latestFullTime = '';

  for (const item of products) {
    const dateIso = item.updatedDateIso;
    if (dateIso && dateIso > latestDateIso) {
      latestDateIso = dateIso;
    }
    const fullMatch = (item.updated_at || '')
      .trim()
      .match(/^(\d{4})[-/](\d{2})[-/](\d{2})[T\s](\d{2}):(\d{2})/);
    if (fullMatch) {
      const candidate = `${fullMatch[1]}-${fullMatch[2]}-${fullMatch[3]} ${fullMatch[4]}:${fullMatch[5]}`;
      if (candidate > latestFullTime) {
        latestFullTime = candidate;
      }
    }
  }

  let updatedAtDisplay = latestFullTime;
  if (!updatedAtDisplay && latestDateIso) {
    try {
      const jsonPath = path.resolve(process.cwd(), 'src/data/products.json');
      const stat = fs.statSync(jsonPath);
      const taipei = new Date(stat.mtime.getTime() + 8 * 60 * 60 * 1000);
      const yyyy = taipei.getUTCFullYear();
      const mm = String(taipei.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(taipei.getUTCDate()).padStart(2, '0');
      const hh = String(taipei.getUTCHours()).padStart(2, '0');
      const min = String(taipei.getUTCMinutes()).padStart(2, '0');
      const mtimeDate = `${yyyy}-${mm}-${dd}`;
      if (mtimeDate === latestDateIso) {
        updatedAtDisplay = `${mtimeDate} ${hh}:${min}`;
      }
    } catch {
      // Fallback to scheduled daily sync time if file stat is unavailable
    }
    if (!updatedAtDisplay) {
      updatedAtDisplay = `${latestDateIso} 12:00`;
    }
  }

  if (!updatedAtDisplay) {
    const taipei = new Date(Date.now() + 8 * 60 * 60 * 1000);
    updatedAtDisplay = `${taipei.getUTCFullYear()}-${String(taipei.getUTCMonth() + 1).padStart(2, '0')}-${String(taipei.getUTCDate()).padStart(2, '0')} ${String(taipei.getUTCHours()).padStart(2, '0')}:${String(taipei.getUTCMinutes()).padStart(2, '0')}`;
    latestDateIso = updatedAtDisplay.slice(0, 10);
  }

  const todayNewCount = products.filter((item) => item.updatedDateIso === latestDateIso).length;

  return {
    latestDateIso,
    updatedAtDisplay,
    totalCount: products.length,
    todayNewCount,
  };
}

/**
 * 挑出首屏置頂「今日必買 Top 5／最新上架」：
 * 優先取最新上架日期（今日新增）中現省金額最高的前 5 款；不足 5 款則由全站現省金額最高者補齊。
 */
export function getTopHighlightProducts(
  products: ProductWithMetrics[],
  latestDateIso: string,
  limit = 5,
): ProductWithMetrics[] {
  const bySavingsDesc = (a: ProductWithMetrics, b: ProductWithMetrics) =>
    b.savingsAmount - a.savingsAmount ||
    b.savingsPercent - a.savingsPercent ||
    b.updatedTimestampNum - a.updatedTimestampNum ||
    b.sourceIndex - a.sourceIndex;

  const latestItems = products
    .filter((item) => item.updatedDateIso === latestDateIso)
    .sort(bySavingsDesc);

  if (latestItems.length >= limit) {
    return latestItems.slice(0, limit);
  }

  const pickedSlugs = new Set(latestItems.map((item) => item.slug));
  const fallbackItems = products
    .filter((item) => !pickedSlugs.has(item.slug))
    .sort(bySavingsDesc);

  return [...latestItems, ...fallbackItems].slice(0, limit);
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
  if (product.seo?.faqs && product.seo.faqs.length > 0) {
    const customFaqs = product.seo.faqs
      .filter((item) => item?.q?.trim() && item?.a?.trim())
      .map((item) => ({
        question: item.q.trim(),
        answer: item.a.trim(),
      }));
    if (customFaqs.length > 0) {
      return customFaqs;
    }
  }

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

export type CategoryDisplayMode = 'unit_calculator' | 'supplement' | 'value_gap';

/**
 * 依據 5 大分類自適應前端呈現模式：
 * - unit_calculator：生活日用、母嬰用品、零食團購（完整單價拆算＋神價線＋別網試算）
 * - supplement：保健食品（每顆／每條／每日參考成本＋好價基準）
 * - value_gap：韓系美妝護髮、平價小家電（隱藏箱購單價拆算，主打較市價省 %、核心痛點標籤與通路價差試算）
 */
export function getCategoryDisplayMode(product: Product): CategoryDisplayMode {
  if (product.category === '韓系美妝護髮') return 'value_gap';
  if (product.category === '保健與小家電') {
    if (product.unit_name === '台' || product.total_units === 1) return 'value_gap';
    return 'supplement';
  }
  return 'unit_calculator';
}

export type PriceTierKey = 'god' | 'fair' | 'high';

export interface PriceTierVerdict {
  key: PriceTierKey;
  emoji: string;
  icon: string;
  label: string;
  shortLabel: string;
  badgeClass: string;
}

export function getPriceTierVerdict(unitPrice: number, threshold: number): PriceTierVerdict {
  const safeThreshold = threshold > 0 ? threshold : unitPrice;
  const ratio = unitPrice / safeThreshold;
  if (ratio <= 1.0001) {
    return {
      key: 'god',
      emoji: '🟢',
      icon: '✓',
      label: '🟢 閉眼囤貨價 · ✓ 達神價門檻',
      shortLabel: '🟢 閉眼囤貨價',
      badgeClass: 'badge-tier-god',
    };
  }
  if (ratio <= 1.25) {
    return {
      key: 'fair',
      emoji: '🟡',
      icon: '▲',
      label: '🟡 日常合理價（急用再買）',
      shortLabel: '🟡 日常合理價',
      badgeClass: 'badge-tier-fair',
    };
  }
  return {
    key: 'high',
    emoji: '🔴',
    icon: '!',
    label: '🔴 偏貴先跳過',
    shortLabel: '🔴 偏貴先跳過',
    badgeClass: 'badge-tier-high',
  };
}

/**
 * 為每張卡片產生一句精簡俐落的「省錢理由／划算亮點」（不誇大、無廣告腔）。
 */
export function getSavingsHighlight(product: ProductWithMetrics): string {
  const mode = getCategoryDisplayMode(product);
  if (product.priceDropAmount > 0) {
    return `較前次追蹤再降 NT$${formatCurrency(product.priceDropAmount)}`;
  }
  if (mode === 'value_gap') {
    if (product.unit_name === '台') {
      return `免破千實用價，比一般通路省 NT$${formatCurrency(product.savingsAmount)}`;
    }
    return `比一般／代購價省 ${Math.round(product.savingsPercent)}%（少花 NT$${formatCurrency(product.savingsAmount)}）`;
  }
  if (mode === 'supplement') {
    const dailyCost = formatUnitPrice(product.unitPrice);
    if (product.isGodTier) {
      return `✓ 已達好價線 · 日常每次約 NT$${dailyCost}`;
    }
    return `每次補充約 NT$${dailyCost}，比原價省 ${Math.round(product.savingsPercent)}%`;
  }
  if (product.isGodTier && product.savingsPercent >= 30) {
    return `✓ 達囤貨神價，較市價省約 ${Math.round(product.savingsPercent)}%`;
  }
  if (product.isGodTier) {
    const unitSaved = Math.max(0, product.regularUnitPrice - product.unitPrice);
    return `✓ 踩進神價線，每${product.unit_name}少花 NT$${formatUnitPrice(unitSaved)}`;
  }
  if (product.savingsPercent >= 25) {
    return `較市價省 NT$${formatCurrency(product.savingsAmount)}（-${Math.round(product.savingsPercent)}%）`;
  }
  return `現省 NT$${formatCurrency(product.savingsAmount)}，宅配送到家免手扛`;
}

/**
 * 韓系美妝護髮與平價小家電用的簡短痛點／價值標籤（不含醫療誇大宣稱）。
 */
export function getValueGapTags(product: ProductWithMetrics): string[] {
  const sub = getPeerSubGroup(product);
  const text = `${product.brand} ${product.name}`.toLowerCase();
  const tags: string[] = [];

  if (sub === 'appliance') {
    tags.push(product.coupang_price <= 600 ? '五百內小資入坑' : '千元內租屋家電');
    tags.push(text.includes('壺') ? '桌邊溫煮茶飲不費力' : '無明火套房一鍋搞定');
  } else if (sub === 'toner_pad') {
    tags.push('懶人擦拭二次清潔');
    tags.push('罐裝夾取衛生好保存');
  } else if (sub === 'cleanser') {
    tags.push('洗後清爽少黏膩感');
    tags.push('日常控油潔顏補貨價');
  } else if (sub === 'hair_care') {
    tags.push(product.total_units >= 800 ? '1000ml 家庭號耐用' : '沙龍級質感在家護理');
    tags.push('免扛重瓶直接宅配');
  } else if (product.category === '韓系美妝護髮') {
    tags.push('比找代購更快速到貨');
    tags.push(text.includes('1+1') || product.pack_count > 1 ? '雙入組合攤低門檻' : '韓國熱銷直供安心選');
  }

  return tags.slice(0, 2);
}

export interface CalcPreset {
  label: string;
  packs: number;
  perPack: number;
  total: number;
}

/**
 * 依商品細分類產生手機端「常見規格一鍵帶入」快捷按鈕。
 */
export function getCalcPresets(product: ProductWithMetrics): CalcPreset[] {
  const mode = getCategoryDisplayMode(product);
  if (mode === 'value_gap') return [];

  const sub = getPeerSubGroup(product);
  const candidates: CalcPreset[] = [
    {
      label:
        product.pack_count > 1
          ? `同本款 ${product.pack_count}×${product.units_per_pack}`
          : `同本款 ${formatCurrency(product.total_units)}${product.unit_name}`,
      packs: product.pack_count,
      perPack: product.units_per_pack,
      total: product.total_units,
    },
  ];

  const extrasBySub: Record<string, CalcPreset[]> = {
    tissue: [
      { label: '100抽×72包', packs: 72, perPack: 100, total: 7200 },
      { label: '110抽×60包', packs: 60, perPack: 110, total: 6600 },
      { label: '150抽×56包', packs: 56, perPack: 150, total: 8400 },
      { label: '100抽×24包', packs: 24, perPack: 100, total: 2400 },
    ],
    laundry_pods: [
      { label: '洗衣球 30顆', packs: 1, perPack: 30, total: 30 },
      { label: '洗衣球 50顆', packs: 1, perPack: 50, total: 50 },
      { label: '大袋 73顆', packs: 1, perPack: 73, total: 73 },
      { label: '箱購 90×2顆', packs: 2, perPack: 90, total: 180 },
    ],
    wipes: [
      { label: '80抽×12包', packs: 12, perPack: 80, total: 960 },
      { label: '80抽×18包', packs: 18, perPack: 80, total: 1440 },
      { label: '100抽×20包', packs: 20, perPack: 100, total: 2000 },
    ],
    baby_wipes: [
      { label: '80抽×12包', packs: 12, perPack: 80, total: 960 },
      { label: '80抽×18包', packs: 18, perPack: 80, total: 1440 },
      { label: '100抽×20包', packs: 20, perPack: 100, total: 2000 },
    ],
    diaper: [
      { label: '單包 44片', packs: 1, perPack: 44, total: 44 },
      { label: '3包組 138片', packs: 3, perPack: 46, total: 138 },
      { label: '整箱 168片', packs: 4, perPack: 42, total: 168 },
      { label: '大箱 208片', packs: 4, perPack: 52, total: 208 },
    ],
    kitchen_towel: [
      { label: '120張×12包', packs: 12, perPack: 120, total: 1440 },
      { label: '112張×24包', packs: 24, perPack: 112, total: 2688 },
      { label: '70抽×24捲', packs: 24, perPack: 70, total: 1680 },
    ],
    snack: [
      { label: '單包零買 (1包)', packs: 1, perPack: 1, total: 1 },
      { label: '3入量販', packs: 3, perPack: 1, total: 3 },
      { label: '6包分享', packs: 6, perPack: 1, total: 6 },
      { label: '10包整箱', packs: 10, perPack: 1, total: 10 },
    ],
    baby_snack: [
      { label: '單包試吃', packs: 1, perPack: 1, total: 1 },
      { label: '2包優惠組', packs: 2, perPack: 1, total: 2 },
      { label: '4包囤貨組', packs: 4, perPack: 1, total: 4 },
    ],
    fish_oil: [
      { label: '60顆小瓶', packs: 1, perPack: 60, total: 60 },
      { label: '120顆標準裝', packs: 1, perPack: 120, total: 120 },
      { label: '180顆大罐', packs: 1, perPack: 180, total: 180 },
    ],
    lutein: [
      { label: '30顆月裝', packs: 1, perPack: 30, total: 30 },
      { label: '60顆盒裝', packs: 1, perPack: 60, total: 60 },
      { label: '120顆囤貨瓶', packs: 1, perPack: 120, total: 120 },
    ],
    probiotics: [
      { label: `30${product.unit_name}月裝`, packs: 1, perPack: 30, total: 30 },
      { label: `50${product.unit_name}袋裝`, packs: 1, perPack: 50, total: 50 },
      { label: `60${product.unit_name}大盒`, packs: 1, perPack: 60, total: 60 },
    ],
  };

  const fallbackExtras: CalcPreset[] =
    product.unit_name === '毫升' || product.unit_name === '克'
      ? [
          { label: `500${product.unit_name}`, packs: 1, perPack: 500, total: 500 },
          { label: `1000${product.unit_name}`, packs: 1, perPack: 1000, total: 1000 },
          { label: `1500×2`, packs: 2, perPack: 1500, total: 3000 },
        ]
      : [
          { label: `2組`, packs: 2, perPack: product.units_per_pack, total: 2 * product.units_per_pack },
          { label: `4組`, packs: 4, perPack: product.units_per_pack, total: 4 * product.units_per_pack },
        ];

  const pool = extrasBySub[sub] ?? fallbackExtras;
  for (const preset of pool) {
    if (candidates.length >= 4) break;
    if (!candidates.some((c) => c.total === preset.total)) {
      candidates.push(preset);
    }
  }
  return candidates;
}

/**
 * 計算機結果底下的「無縫導購推薦」：優先挑選同品類中已達神價門檻或折扣最甜的品項。
 */
export function getRecommendedAlternatives(
  product: ProductWithMetrics,
  allProducts: ProductWithMetrics[],
  limit = 2,
): ProductWithMetrics[] {
  const currentSub = getPeerSubGroup(product);
  const currentMode = getCategoryDisplayMode(product);

  const sameGroup = allProducts.filter(
    (item) => item.slug !== product.slug && item.category === product.category,
  );

  const scored = sameGroup.sort((a, b) => {
    const aSameSub = getPeerSubGroup(a) === currentSub ? 0 : 1;
    const bSameSub = getPeerSubGroup(b) === currentSub ? 0 : 1;
    if (aSameSub !== bSameSub) return aSameSub - bSameSub;

    const aGod = a.isGodTier ? 0 : 1;
    const bGod = b.isGodTier ? 0 : 1;
    if (aGod !== bGod) return aGod - bGod;

    if (currentMode === 'value_gap') {
      return b.savingsPercent - a.savingsPercent;
    }
    if (a.unit_name === product.unit_name && b.unit_name === product.unit_name) {
      return a.unitPrice - b.unitPrice;
    }
    return b.savingsPercent - a.savingsPercent;
  });

  return scored.slice(0, limit);
}

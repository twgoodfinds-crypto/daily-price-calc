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

export type OtherSourcePlatform = 'momo' | '蝦皮' | '';

export interface Product {
  slug: string;
  category: Category;
  brand: string;
  name: string;
  spec?: string;
  unit_name: string;
  pack_count: number;
  units_per_pack: number;
  total_units: number;
  regular_price: number;
  coupang_price: number;
  god_tier_unit_price: number;
  coupang_affiliate_url: string;
  coupang_product_id?: string;
  features: string[];
  best_for: string;
  editor_note?: string;
  seo?: ProductSeo;
  image_url?: string;
  previous_price?: number;
  promo_tag?: string;
  promo_until?: string;
  updated_at: string;
  checked_at?: string;
  other_source_platform?: OtherSourcePlatform;
  other_source_seller?: string;
  other_checked_at?: string;
}

export interface ParsedUnitPrice {
  unitLabel: string;
  unitPrice: number;
  /** 單價摘要，如「每抽 $0.12」 */
  shortText: string;
  /** 計算公式，如「$845 ÷ 7,200抽」或「$199 ÷ 1,000ml × 100」 */
  formulaText: string;
  /** 完整顯示文字，如「每抽 $0.12（$845 ÷ 7,200抽）」 */
  displayText: string;
  /** 用於「單價最低」排序之數值 */
  sortUnitPrice: number;
}

export interface CardTitleSpec {
  displayTitle: string;
  titleMain: string;
  specText: string;
}

export interface OtherSourcePriceDisplay {
  priceText: string;
  sourceNote: string;
  fullText: string;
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

const EXCLUDED_UNIT_PRICE_RE =
  /禮盒|茶禮|花禮|禮物|倒數日曆|聖誕派對|對杯|杯碟|器具套[組组]|能量寶盒|聖誕襪|聖誕中筒襪|潔膚\d+件組|5種\+手提袋組|12種套組|玩具|軌道車|積木|樂高|模型|拼圖|捏捏|公仔|玩偶|娃娃|吉祥物|水豚泡湯|保溫杯|保溫瓶|隨行杯|馬克杯|珍奶杯|水杯|咖啡杯|養生壺|快煮壺|美食鍋|電煮|蒸煮鍋|料理鍋|融蠟燈|薰香燈|投影燈|小夜燈|行動電源|移動電源|快充|充電器|充電頭|充電線|轉接頭|刮鬍刀|電鬍刀|吹風機|筋膜槍|按摩器|按摩儀|電暖器|暖風機|暖手寶|暖暖蛋|暖暖毯|法蘭絨毯|毯被|擺件|掛繩|香氛蠟燭|月光蠟燭|香氛膏/;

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
 * 卡片單價格式（統一規範）：
 * - 小於 $1：固定顯示兩位小數（如 0.12、0.07）
 * - $1 以上：固定顯示一位小數（如 7.8、3.6、19.9、79.3）
 */
export function formatCardUnitPrice(price: number): string {
  if (!Number.isFinite(price) || price <= 0) return '0.00';
  if (price < 1) {
    return (Math.round(price * 100) / 100).toFixed(2);
  }
  const rounded = Math.round(price * 10) / 10;
  const fixed = rounded.toFixed(1);
  const [intPart, decPart] = fixed.split('.');
  return `${Number(intPart).toLocaleString('zh-TW')}.${decPart}`;
}

export function formatSmartUnitPrice(price: number): string {
  return formatCardUnitPrice(price);
}

function formatFormulaQuantity(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (Math.abs(value - Math.round(value)) < 1e-6) {
    return Math.round(value).toLocaleString('zh-TW');
  }
  return (Math.round(value * 10) / 10).toLocaleString('zh-TW', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
}

function buildPerUnitResult(
  price: number,
  total: number,
  unitLabel: string,
): ParsedUnitPrice {
  const unitPrice = price / total;
  const shortText = `每${unitLabel} $${formatCardUnitPrice(unitPrice)}`;
  const formulaText = `$${formatCurrency(price)} ÷ ${formatFormulaQuantity(total)}${unitLabel}`;
  return {
    unitLabel,
    unitPrice,
    shortText,
    formulaText,
    displayText: `${shortText}（${formulaText}）`,
    sortUnitPrice: unitPrice,
  };
}

function buildPer100Result(
  price: number,
  totalAmount: number,
  baseUnit: 'ml' | 'g',
): ParsedUnitPrice {
  const unitPrice = (price / totalAmount) * 100;
  const unitLabel = `100${baseUnit}`;
  const shortText = `每${unitLabel} $${formatCardUnitPrice(unitPrice)}`;
  const formulaText = `$${formatCurrency(price)} ÷ ${formatFormulaQuantity(totalAmount)}${baseUnit} × 100`;
  return {
    unitLabel,
    unitPrice,
    shortText,
    formulaText,
    displayText: `${shortText}（${formulaText}）`,
    sortUnitPrice: unitPrice,
  };
}

function extractExplicitTotalMeasure(text: string, target: 'ml' | 'g'): number | null {
  const normalized = text.normalize('NFKC').replace(/[×X*]/g, 'x');
  if (target === 'ml') {
    const multi = normalized.match(
      /(\d+(?:\.\d+)?)\s*ml\s*(?:x\s*(\d+)|[（(]\s*(\d+)\s*(?:入|瓶|包|罐|盒|袋))/i,
    );
    if (multi) {
      const vol = Number(multi[1]);
      const cnt = Number(multi[2] || multi[3]);
      if (vol > 0 && cnt > 0) return vol * cnt;
    }
    const literMulti = normalized.match(
      /(\d+(?:\.\d+)?)\s*L\s*(?:x\s*(\d+)|[（(]\s*(\d+)\s*(?:入|瓶|桶|包|罐))?/i,
    );
    if (literMulti && /\bL\b/i.test(literMulti[0])) {
      const vol = Number(literMulti[1]);
      const cnt = Number(literMulti[2] || literMulti[3] || 1);
      if (vol > 0 && cnt > 0) return vol * 1000 * cnt;
    }
    const single = normalized.match(/(\d+(?:\.\d+)?)\s*ml\b/i);
    if (single) {
      const vol = Number(single[1]);
      if (vol > 0) return vol;
    }
    return null;
  }

  const multiG = normalized.match(
    /(\d+(?:\.\d+)?)\s*(?:g|克|公克)\s*(?:x\s*(\d+)|[（(]\s*(\d+)\s*(?:入|包|盒|袋|條|瓶|罐))/i,
  );
  if (multiG) {
    const weight = Number(multiG[1]);
    const cnt = Number(multiG[2] || multiG[3]);
    if (weight > 0 && cnt > 0) return weight * cnt;
  }
  const singleG = normalized.match(/(\d+(?:\.\d+)?)\s*(?:g|克|公克)\b/i);
  if (singleG) {
    const weight = Number(singleG[1]);
    if (weight > 0) return weight;
  }
  return null;
}

/**
 * 統一各類別單價單位並附帶計算公式：
 * - 衛生紙、濕紙巾：每抽
 * - 尿布：每片
 * - 洗衣膠囊、洗衣球、保健膠囊：每顆
 * - 液體（洗髮精、沐浴乳、洗衣精、精華、飲品等）：每100ml（若原包裝以克標示則誠實算每100g）
 * - 食物、粉末、堅果、咖啡豆：每100g（拆不出克數就不顯示，不猜重量）
 * - 玩具、禮盒、電器、零件數、無明確數量者：回傳 null（不顯示單價）
 */
export function parseCardUnitPrice(product: Product): ParsedUnitPrice | null {
  const price = Number(product.coupang_price);
  if (!Number.isFinite(price) || price <= 0) return null;

  const name = (product.name || '').normalize('NFKC');
  const spec = (product.spec || '').normalize('NFKC');
  const text = `${(product.brand || '').normalize('NFKC')} ${name} ${spec}`;
  const unitRaw = (product.unit_name || '').trim();
  const lowerUnit = unitRaw.toLowerCase();
  const totalUnits = Number(product.total_units);

  // 排除玩具、禮盒、電器、零件數與非消耗品單件
  if (EXCLUDED_UNIT_PRICE_RE.test(text)) {
    return null;
  }

  // 0) 密實袋／保鮮袋／耐熱袋／垃圾袋（置於尿布判斷前，避免「尿布除臭垃圾袋」誤判為尿布）
  if (/密實袋|保鮮袋|耐熱袋|垃圾袋/.test(text)) {
    if ((unitRaw === '個' || unitRaw === '入') && Number.isFinite(totalUnits) && totalUnits > 1) {
      return buildPerUnitResult(price, totalUnits, '個');
    }
    return null;
  }

  // 1) 衛生紙、濕紙巾 -> 每抽
  if (/衛生紙|濕紙巾|濕巾|柔濕巾/.test(text)) {
    if ((unitRaw === '抽' || unitRaw === '張') && Number.isFinite(totalUnits) && totalUnits > 1) {
      return buildPerUnitResult(price, totalUnits, '抽');
    }
    return null;
  }

  // 2) 廚房紙巾 -> 每張
  if (/廚房紙巾|廚紙/.test(text)) {
    if ((unitRaw === '張' || unitRaw === '抽') && Number.isFinite(totalUnits) && totalUnits > 1) {
      return buildPerUnitResult(price, totalUnits, '張');
    }
    return null;
  }

  // 3) 尿布 -> 每片
  if (/尿布|紙尿褲|拉拉褲|好動褲|一級幫|黏貼型/.test(text)) {
    if (unitRaw === '片' && Number.isFinite(totalUnits) && totalUnits > 1) {
      return buildPerUnitResult(price, totalUnits, '片');
    }
    return null;
  }

  // 4) 洗衣膠囊、洗衣球 -> 每顆（若僅有克數拆不出顆數，不猜數量）
  if (/洗衣膠囊|洗衣球|凝珠/.test(text)) {
    if ((unitRaw === '顆' || unitRaw === '粒') && Number.isFinite(totalUnits) && totalUnits > 1) {
      return buildPerUnitResult(price, totalUnits, '顆');
    }
    return null;
  }

  // 5) 保健與小家電（非護膚液膏類）：膠囊每顆；粉末若無明確克數不顯示
  if (product.category === '保健與小家電' && !/護手霜|乳液|洗髮|沐浴|精華/.test(text)) {
    if (
      (unitRaw === '顆' || unitRaw === '粒') &&
      Number.isFinite(totalUnits) &&
      totalUnits > 1 &&
      /膠囊|魚油|葉黃素|益生菌|錠/.test(text)
    ) {
      return buildPerUnitResult(price, totalUnits, '顆');
    }
    if ((lowerUnit === '克' || lowerUnit === '公克' || lowerUnit === 'g') && totalUnits > 0) {
      return buildPer100Result(price, totalUnits, 'g');
    }
    return null;
  }

  // 6) 液體飲品（氣泡水、奶茶等，不含茶包／濾掛） -> 每100ml
  if (/氣泡水|奶茶|紅茶|綠茶|飲料|果汁/.test(text) && !/茶葉|茶包|濾掛/.test(text)) {
    const ml =
      (lowerUnit === '毫升' || lowerUnit === 'ml') && Number.isFinite(totalUnits) && totalUnits > 0
        ? totalUnits
        : extractExplicitTotalMeasure(`${name} ${spec}`, 'ml');
    if (ml && ml > 0) {
      return buildPer100Result(price, ml, 'ml');
    }
    return null;
  }

  // 7) 食物、粉末、堅果、咖啡豆 -> 每100g（沒有明確克數就不顯示，不猜重量）
  if (
    product.category === '零食團購' ||
    /米餅|餅乾|洋芋片|泡芙|堅果|咖啡豆|巧克力|糖果|棒棒糖/.test(text)
  ) {
    const grams =
      (lowerUnit === '克' || lowerUnit === '公克' || lowerUnit === 'g') &&
      Number.isFinite(totalUnits) &&
      totalUnits > 0
        ? totalUnits
        : extractExplicitTotalMeasure(`${name} ${spec}`, 'g');
    if (grams && grams > 0) {
      return buildPer100Result(price, grams, 'g');
    }
    return null;
  }

  // 8) 暖暖包 -> 統一每片
  if (/暖暖包/.test(text)) {
    if ((unitRaw === '片' || unitRaw === '包') && Number.isFinite(totalUnits) && totalUnits > 1) {
      return buildPerUnitResult(price, totalUnits, '片');
    }
    return null;
  }

  // 9) 面膜、唇膜片、棉片、蒸氣眼罩、菜瓜布 -> 每片（若是罐裝克數唇膜則走下方克數規則）
  if (/面膜|唇膜|棉片|蒸氣眼罩|菜瓜布/.test(text) && unitRaw === '片') {
    if (Number.isFinite(totalUnits) && totalUnits > 1) {
      return buildPerUnitResult(price, totalUnits, '片');
    }
    return null;
  }

  // 10) 液體與日用／美妝洗護保養：ml 統一每100ml、g 統一每100g
  if ((lowerUnit === '毫升' || lowerUnit === 'ml') && Number.isFinite(totalUnits) && totalUnits > 0) {
    return buildPer100Result(price, totalUnits, 'ml');
  }
  if (
    (lowerUnit === '克' || lowerUnit === '公克' || lowerUnit === 'g') &&
    Number.isFinite(totalUnits) &&
    totalUnits > 0
  ) {
    return buildPer100Result(price, totalUnits, 'g');
  }

  // 11) 其他明確可拆算之日用耗材
  if (/濾芯|濾心/.test(text) && unitRaw === '顆' && Number.isFinite(totalUnits) && totalUnits > 1) {
    return buildPerUnitResult(price, totalUnits, '顆');
  }
  if (/保鮮膜/.test(text) && unitRaw === '公尺' && Number.isFinite(totalUnits) && totalUnits > 1) {
    return buildPerUnitResult(price, totalUnits, '公尺');
  }
  if (/濾水網/.test(text) && (unitRaw === '枚' || unitRaw === '個') && Number.isFinite(totalUnits) && totalUnits > 1) {
    return buildPerUnitResult(price, totalUnits, '枚');
  }
  if (/抹布/.test(text) && unitRaw === '條' && Number.isFinite(totalUnits) && totalUnits > 1) {
    return buildPerUnitResult(price, totalUnits, '條');
  }

  return null;
}

/**
 * 拆分卡片主品名與獨立規格／口味行：
 * - 品名最多兩行且不重複已拆進 spec 的尾端規格／口味文字
 * - 規格完整顯示不以省略號截斷
 */
export function splitCardTitleAndSpec(
  product: Pick<Product, 'brand' | 'name' | 'spec'>,
): CardTitleSpec {
  const brandTrim = (product.brand || '').trim();
  const nameTrim = (product.name || '').trim();
  const skipBrandPrefix =
    !brandTrim ||
    brandTrim === '未標示' ||
    brandTrim === '無名' ||
    brandTrim === '無品牌' ||
    brandTrim === '綜合品牌' ||
    nameTrim.toLowerCase().startsWith(brandTrim.toLowerCase()) ||
    (brandTrim.toLowerCase() === 'philips' && nameTrim.startsWith('飛利浦')) ||
    (brandTrim.toLowerCase() === 'polywell' && nameTrim.startsWith('寶利威爾'));

  const displayTitle = skipBrandPrefix ? nameTrim : `${brandTrim} ${nameTrim}`;
  const explicitSpec = (product.spec || '').trim();

  const parenMatch = displayTitle.match(/\s*[（(]([^()（）]+)[）)]\s*$/);
  const specText = explicitSpec || (parenMatch ? parenMatch[1].trim() : '');

  let titleMain = displayTitle;
  if (specText) {
    if (parenMatch) {
      const stripped = displayTitle.slice(0, parenMatch.index).trim();
      if (stripped.length >= 2) {
        titleMain = stripped;
      }
    }

    const normSpecCompact = specText
      .normalize('NFKC')
      .replace(/[xX*]/g, '×')
      .replace(/\s+/g, '')
      .toLowerCase();

    // 1) 若品名尾端連續詞組正好就是 spec 開頭內容（如「L號 9-14kg」「室內晾衣型」「585ml」），一併從主品名移出避免重複
    const titleTokens = titleMain.split(/\s+/);
    let cutIdx = titleTokens.length;
    for (let i = 1; i < titleTokens.length; i += 1) {
      const prefixCandidate = titleTokens.slice(0, i).join(' ').trim();
      if (prefixCandidate.length < 3) continue;
      const suffixCompact = titleTokens
        .slice(i)
        .join('')
        .normalize('NFKC')
        .replace(/[xX*]/g, '×')
        .replace(/\s+/g, '')
        .toLowerCase();
      if (suffixCompact.length >= 1 && normSpecCompact.startsWith(suffixCompact)) {
        cutIdx = i;
        break;
      }
    }
    if (cutIdx < titleTokens.length) {
      titleMain = titleTokens.slice(0, cutIdx).join(' ').trim();
    }

    // 2) 再處理尾端重複的箱購數量詞（如「80抽×20包箱購」「30包入盒裝」「110抽箱購」）
    const afterTokens = titleMain.split(/\s+/);
    while (afterTokens.length >= 2) {
      const lastTok = afterTokens[afterTokens.length - 1];
      const normTok = lastTok
        .normalize('NFKC')
        .replace(/[xX*]/g, '×')
        .replace(/(?:箱購|入盒裝|裝)$/, '')
        .toLowerCase();
      if (
        /\d/.test(normTok) &&
        normTok.length >= 3 &&
        normSpecCompact.includes(normTok) &&
        afterTokens.slice(0, -1).join(' ').length >= 3
      ) {
        afterTokens.pop();
      } else {
        break;
      }
    }
    titleMain = afterTokens.join(' ').trim() || displayTitle;
  }

  return {
    displayTitle,
    titleMain,
    specText,
  };
}

/**
 * 將 Asia/Taipei 時間字串（YYYY-MM-DD HH:mm）格式化為卡片精簡查價時間（MM/DD HH:mm）。
 * 若商品本身無查價時間，改用本站最後更新時間，絕不自行編造時間。
 */
export function formatCardCheckedAt(
  checkedAt: string | undefined,
  siteLastUpdated: string,
): string {
  const tryFormat = (raw: string | undefined): string => {
    if (!raw) return '';
    const match = raw
      .trim()
      .match(/^(\d{4})[-/](\d{2})[-/](\d{2})[T\s](\d{2}):(\d{2})/);
    if (!match) return '';
    return `${match[2]}/${match[3]} ${match[4]}:${match[5]}`;
  };
  return tryFormat(checkedAt) || tryFormat(siteLastUpdated) || '';
}

/**
 * 格式化他網查價日期為 MM/DD（如 12/12）；未知則回傳空字串。
 */
export function formatShortMonthDay(raw: string | undefined): string {
  if (!raw) return '';
  const match = raw.trim().match(/^(\d{4})[-/](\d{2})[-/](\d{2})/);
  if (!match) return '';
  return `${match[2]}/${match[3]}`;
}

/**
 * 組合他網約價與來源說明：
 * - 已知平台（momo / 蝦皮）：「momo約 $1,560（momo官方旗艦，12/12查）」
 * - 賣家或查價日未知時不顯示該欄、不補空括號
 * - 平台未知時維持「他網約 $1,560」，絕不猜測 momo 或 蝦皮
 */
export function formatOtherSourcePrice(
  product: Pick<
    ProductWithMetrics,
    'resolvedRegularPrice' | 'other_source_platform' | 'other_source_seller' | 'other_checked_at'
  >,
): OtherSourcePriceDisplay | null {
  if (product.resolvedRegularPrice === null) return null;

  const rawPlatform = (product.other_source_platform || '').trim();
  const platform = rawPlatform === 'momo' || rawPlatform === '蝦皮' ? rawPlatform : '';
  const seller = (product.other_source_seller || '').trim();
  const checkedDate = formatShortMonthDay(product.other_checked_at);

  const regularText = formatCurrency(product.resolvedRegularPrice);
  const priceText = `${platform || '他網'}約 $${regularText}`;

  const noteParts: string[] = [];
  if (seller) noteParts.push(seller);
  if (checkedDate) noteParts.push(`${checkedDate}查`);
  const sourceNote = noteParts.length > 0 ? `（${noteParts.join('，')}）` : '';

  return {
    priceText,
    sourceNote,
    fullText: `${priceText}${sourceNote}`,
  };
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
    updatedDateIso: extractDateIso(product.updated_at || product.checked_at),
    updatedTimestampNum: extractTimestampNum(product.checked_at || product.updated_at),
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
    const candidateRaw = (item.checked_at || item.updated_at || '').trim();
    const fullMatch = candidateRaw.match(/^(\d{4})[-/](\d{2})[-/](\d{2})[T\s](\d{2}):(\d{2})/);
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

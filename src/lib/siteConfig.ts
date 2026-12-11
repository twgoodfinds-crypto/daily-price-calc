/**
 * 站台可自訂設定（IG 帳號等）
 */
export const SITE_CONFIG = {
  /**
   * 請填入您的 Instagram 帳號（不含 @），例如 'daily_price_calc'
   * 留空時頁尾僅顯示純文字導流；填入後會自動變成可點擊的 IG 連結
   */
  instagramHandle: '',
  /** 每日固定更新時間說明 */
  dailyUpdateSchedule: '每天 12:00 更新',
} as const;

export function getInstagramProfileUrl(): string | null {
  const handle = SITE_CONFIG.instagramHandle.trim().replace(/^@+/, '');
  if (!handle) return null;
  return `https://www.instagram.com/${encodeURIComponent(handle)}/`;
}

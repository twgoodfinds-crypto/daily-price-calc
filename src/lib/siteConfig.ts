export const SITE_CONFIG = {
  instagramHandle: 'twgoodfinds',
  dailyUpdateSchedule: '每日 4 次自動核價（大促加開 21:00）',
} as const;

export function getInstagramProfileUrl(): string | null {
  const handle = SITE_CONFIG.instagramHandle.trim().replace(/^@+/, '');
  if (!handle) return null;
  return `https://www.instagram.com/${encodeURIComponent(handle)}/`;
}
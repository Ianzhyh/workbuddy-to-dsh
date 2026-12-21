import type { PoolPriorityEntry, PoolSummary } from '../types/api';

export interface PoolSegmentColor {
  hex: string;
  soft: string;
  border: string;
  text: string;
}

export const POOL_SEGMENT_PALETTE: PoolSegmentColor[] = [
  { hex: '#3b82f6', soft: 'rgba(59, 130, 246, 0.13)', border: 'rgba(59, 130, 246, 0.34)', text: 'var(--primary-text)' },
  { hex: '#10b981', soft: 'rgba(16, 185, 129, 0.13)', border: 'rgba(16, 185, 129, 0.34)', text: 'var(--ok)' },
  { hex: '#8b5cf6', soft: 'rgba(139, 92, 246, 0.13)', border: 'rgba(139, 92, 246, 0.34)', text: '#8b5cf6' },
  { hex: '#06b6d4', soft: 'rgba(6, 182, 212, 0.13)', border: 'rgba(6, 182, 212, 0.34)', text: '#0891b2' },
  { hex: '#f43f5e', soft: 'rgba(244, 63, 94, 0.13)', border: 'rgba(244, 63, 94, 0.34)', text: 'var(--fail)' },
  { hex: '#f59e0b', soft: 'rgba(245, 158, 11, 0.14)', border: 'rgba(245, 158, 11, 0.36)', text: 'var(--warn)' },
];

export function buildUidColorMap(pool?: PoolSummary | null): Map<string, PoolSegmentColor> {
  const map = new Map<string, PoolSegmentColor>();
  const q = Array.isArray(pool?.queuePreview) ? pool.queuePreview : [];
  q.forEach((item, idx) => {
    const uid = String(item?.uid || '').trim();
    if (uid && !map.has(uid)) {
      map.set(uid, POOL_SEGMENT_PALETTE[idx % POOL_SEGMENT_PALETTE.length]);
    }
  });
  const byUid = pool?.priorityByUid || {};
  let nextIdx = map.size;
  for (const uid of Object.keys(byUid)) {
    if (uid && !map.has(uid)) {
      map.set(uid, POOL_SEGMENT_PALETTE[nextIdx % POOL_SEGMENT_PALETTE.length]);
      nextIdx += 1;
    }
  }
  return map;
}

export function getPoolColor(uid: string, colorMap: Map<string, PoolSegmentColor>): PoolSegmentColor {
  if (uid && colorMap.has(uid)) return colorMap.get(uid)!;
  let hash = 0;
  for (let i = 0; i < uid.length; i += 1) {
    hash = ((hash << 5) - hash + uid.charCodeAt(i)) | 0;
  }
  return POOL_SEGMENT_PALETTE[Math.abs(hash) % POOL_SEGMENT_PALETTE.length];
}

export interface PoolVisualSegment {
  uid: string;
  label: string;
  rank: number | null;
  color: PoolSegmentColor;
  widthPct: number;
  capPct: number;
  sharePct: number;
  remain: number;
  allocatable: number;
  capacity: number;
  tier: string;
  weight: number;
  reserve: number;
  expiringRemain: number;
  daysLeft: number | null;
  reason: string;
  entry: PoolPriorityEntry;
}

export function computePoolVisualSegments(
  pool: PoolSummary | null | undefined,
  view: 'capacity' | 'share',
  colorMap: Map<string, PoolSegmentColor>,
): PoolVisualSegment[] {
  const queue = Array.isArray(pool?.queuePreview) ? pool.queuePreview : [];
  if (!queue.length) return [];

  if (view === 'share') {
    const weighted = queue.filter((e) => (e.sharePct || 0) > 0);
    const list = weighted.length > 0 ? weighted : queue;
    const totalW = list.reduce((s, e) => s + Math.max(1, Number(e.sharePct) || Number(e.weight) || 1), 0);
    return list.map((e, i) => {
      const uid = String(e.uid || `idx-${i}`);
      const raw = totalW > 0 ? (Math.max(1, Number(e.sharePct) || Number(e.weight) || 1) / totalW) * 100 : 100 / list.length;
      return {
        uid,
        label: e.label || uid.slice(0, 8),
        rank: e.rank ?? i + 1,
        color: getPoolColor(uid, colorMap),
        widthPct: Math.max(2, Math.round(raw * 10) / 10),
        capPct: Number(e.capPct) || 0,
        sharePct: Number(e.sharePct) || Math.round(raw),
        remain: Number(e.remain) || 0,
        allocatable: Number(e.allocatable) || 0,
        capacity: Number(e.capacity) || 0,
        tier: String(e.tier || 'auto'),
        weight: Number(e.weight) || 1,
        reserve: Number(e.reserve) || 0,
        expiringRemain: Number(e.expiringRemain) || 0,
        daysLeft: e.daysLeft ?? null,
        reason: String(e.reason || ''),
        entry: e,
      };
    });
  }

  const unlimited = Boolean(pool?.unlimited);
  const allocPctTotal = unlimited
    ? 100
    : Math.max(0, Math.min(100, Number(pool?.allocatablePct ?? pool?.pooledPct ?? 0)));
  const allocSum = queue.reduce((s, e) => s + Math.max(0, Number(e.allocatable) || 0), 0);

  return queue
    .map((e, i) => {
      const uid = String(e.uid || `idx-${i}`);
      const alloc = Math.max(0, Number(e.allocatable) || 0);
      const frac = unlimited
        ? 1 / queue.length
        : (allocSum > 0 ? alloc / allocSum : 1 / queue.length);
      const wPct = Math.round(frac * allocPctTotal * 10) / 10;
      return {
        uid,
        label: e.label || uid.slice(0, 8),
        rank: e.rank ?? i + 1,
        color: getPoolColor(uid, colorMap),
        widthPct: wPct > 0 ? Math.max(1.5, wPct) : 0,
        capPct: Number(e.capPct) || Math.round(frac * 100),
        sharePct: Number(e.sharePct) || 0,
        remain: Number(e.remain) || 0,
        allocatable: alloc,
        capacity: Number(e.capacity) || 0,
        tier: String(e.tier || 'auto'),
        weight: Number(e.weight) || 1,
        reserve: Number(e.reserve) || 0,
        expiringRemain: Number(e.expiringRemain) || 0,
        daysLeft: e.daysLeft ?? null,
        reason: String(e.reason || ''),
        entry: e,
      };
    })
    .filter((s) => s.widthPct > 0);
}

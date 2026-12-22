export type Point = { date: string; limit: string; available: string; held: string; receivable: string };
export type Series = 'available' | 'held' | 'receivable';

/** Fixed order and color; the dash tells them apart without color. */
export const SERIES: { key: Series; label: string; color: string; dash?: string }[] = [
  { key: 'available', label: 'Available', color: '#257de0' },
  { key: 'held', label: 'Held', color: '#f47230', dash: '6 4' },
  { key: 'receivable', label: 'Owed', color: '#00b894', dash: '2 3' },
];

/** The top of the scale: the largest limit. Micro strings become numbers only to place pixels. */
export const scaleTop = (points: Point[]): number => Math.max(0, ...points.map((point) => Number(point.limit)));

const tenth = (value: number) => Math.round(value * 10) / 10;

export function chartLines(points: Point[], width: number, height: number): { key: Series; path: string }[] {
  if (!points.length) return [];
  const top = scaleTop(points) || 1;
  const x = (i: number) => tenth(points.length === 1 ? width : (i * width) / (points.length - 1));
  const y = (micros: string) => tenth(height - (Number(micros) / top) * height);
  return SERIES.map(({ key }) => ({
    key,
    path: points.map((point, i) => `${i ? 'L' : 'M'}${x(i)} ${y(point[key])}`).join(''),
  }));
}

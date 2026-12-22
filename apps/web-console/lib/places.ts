export type Placed<T> = { item: T; gone: boolean };

/**
 * A row that leaves the list keeps its place, marked gone, and new ones go last: nothing may slide under
 * a pointer that is about to approve.
 */
export function keepPlaces<T extends { clearanceId: string }>(shown: Placed<T>[], latest: T[]): Placed<T>[] {
  const still = new Map(latest.map((item) => [item.clearanceId, item]));
  const kept = shown.map(({ item }) => {
    const now = still.get(item.clearanceId);
    still.delete(item.clearanceId);
    return { item: now ?? item, gone: !now };
  });
  return [...kept, ...[...still.values()].map((item) => ({ item, gone: false }))];
}

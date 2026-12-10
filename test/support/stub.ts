/** Replaces static methods for one test; `restoreAll()` in afterEach puts the originals back. */
const restores: (() => void)[] = [];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function stub<T extends object>(target: T, name: keyof T & string, impl: (...args: any[]) => unknown): { calls: unknown[][] } {
  const original = target[name];
  const record = { calls: [] as unknown[][] };
  (target as Record<string, unknown>)[name] = (...args: unknown[]) => {
    record.calls.push(args);
    return impl(...args);
  };
  restores.push(() => {
    (target as Record<string, unknown>)[name] = original;
  });
  return record;
}

export function restoreAll(): void {
  while (restores.length) restores.pop()!();
}

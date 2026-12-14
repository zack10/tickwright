/** Keeps the answer for a key for `ms`, so asking again does not compute it again. In memory: a restart empties it. */
export const keeper = <T>(ms: number) => {
  const kept = new Map<string, { until: number; value: Promise<T> }>();
  return {
    get(key: string, compute: () => Promise<T>, now = Date.now()) {
      for (const [old, entry] of kept) if (entry.until <= now) kept.delete(old);
      const found = kept.get(key);
      if (found) return found.value;
      // The promise is kept, so two requests at once share one computation; a failed one is not kept.
      const value = compute();
      kept.set(key, { until: now + ms, value });
      value.catch(() => kept.delete(key));
      return value;
    },
    clear: () => kept.clear(),
  };
};

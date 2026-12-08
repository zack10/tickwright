import { useEffect, useState } from "react";

// The API's per-minute limit is shared with evals and other callers on this machine, so the page yields first.
const LEAVE_FOR_OTHERS = 40;

const get = async <T>(path: string) => {
  const response = await fetch(path);
  const remaining = response.headers.get("ratelimit-remaining");
  const busy = response.status === 429 || (remaining !== null && Number(remaining) < LEAVE_FOR_OTHERS);
  const body = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(body?.error?.message ?? `The API answered ${response.status}`), { busy });
  return { data: body as T, busy };
};

/**
 * Reads a path, and again every `every` ms while it is set and the tab is shown.
 * `version` forces a new read when something else shows the data changed.
 */
export const useRead = <T>(path: string | null, every: number | null, version: string | number = 0) => {
  const [state, setState] = useState<{ path: string | null; data?: T; error?: string }>({ path });

  useEffect(() => {
    if (!path) return;
    let stopped = false;
    let timer: number | undefined;
    const again = (ms: number) => {
      timer = window.setTimeout(read, ms);
    };
    const read = async () => {
      if (document.hidden && every) return again(every);
      try {
        const { data, busy } = await get<T>(path);
        if (stopped) return;
        setState({ path, data });
        if (every) again(busy ? 60_000 : every);
      } catch (error) {
        if (stopped) return;
        setState((current) => ({ path, data: current.path === path ? current.data : undefined, error: (error as Error).message }));
        again((error as { busy?: boolean }).busy ? 60_000 : 10_000);
      }
    };
    read();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [path, every, version]);

  return state.path === path ? state : { path };
};

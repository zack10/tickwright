import { useEffect, useRef, useState } from "react";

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

export interface Decision {
  approved: boolean;
  snapshotHash: string;
  comment?: string;
  revise?: boolean;
  /** One per question of the plan: an option's number, or the person's own words. */
  answers?: Array<number | string | null>;
  /** What changed in the models chosen for this run; null is the project's. */
  models?: RunModels;
}

/** The models chosen for one run, by step. */
export type RunModels = Partial<Record<"plan" | "code" | "review", { provider: string; model: string } | null>>;

/** One of the few changes the relay passes on. */
export const send = async <T = unknown>(path: string, change: object) => {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(change) });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error?.message ?? `The API answered ${response.status}`);
  return body as T;
};

/** Decides an approval. The hash is the one the page read, so a plan or diff that changed since is refused. */
export const decide = async (executionId: string, type: "plan" | "publish", decision: Decision) => {
  await send(`/api/executions/${executionId}/approvals/${type}`, decision);
};

/** Plans a ticket again after its run failed or was blocked; answers the new run. */
export const retryRun = (executionId: string, models: RunModels) => send<{ id: string }>(`/api/executions/${executionId}/retry`, { models });

/**
 * The last answer for `key`, kept while the next one is read: turning a page must not blank the screen.
 * A new key (another repository, another period) starts from nothing.
 */
export const useKept = <T>(data: T | undefined, key: string) => {
  const kept = useRef<{ key: string; data: T }>(undefined);
  if (data !== undefined) kept.current = { key, data };
  return kept.current?.key === key ? kept.current.data : undefined;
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
    // A page opened in a background tab has nothing to show yet: only the reads after the first wait for it to be looked at.
    let first = true;
    const again = (ms: number) => {
      timer = window.setTimeout(read, ms);
    };
    const read = async () => {
      if (document.hidden && every && !first) return again(every);
      first = false;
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

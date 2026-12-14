// The pages of the lists the web page shows: cut on the server, so the browser gets one page however long the history is.

/** One page of a list. A page past the end (the list got shorter, or a filter changed) falls back to the last one, so a table is never empty while the list is not. */
export const pageOf = <T>(items: T[], page: number, size: number) => {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const current = Math.min(Math.max(1, page), pages);
  const start = (current - 1) * size;
  return { rows: items.slice(start, start + size), page: current, pages, from: items.length ? start + 1 : 0, to: Math.min(start + size, items.length), total: items.length };
};

export const TICKET_GROUPS = ["running", "waiting", "blocked", "done", "canceled"] as const;
export type TicketGroup = (typeof TICKET_GROUPS)[number];

// The same grouping as `statusInfo` in web/src/runs/model.ts; a status it does not know counts as running there too.
const GROUP_OF: Record<string, TicketGroup> = {
  AWAITING_PLAN_APPROVAL: "waiting",
  AWAITING_PUBLISH_APPROVAL: "waiting",
  BLOCKED: "blocked",
  FAILED: "blocked",
  COMPLETED: "done",
  CANCELED: "canceled",
};

export interface TicketRun {
  workItemId: string;
  status: string;
  createdAt: Date;
}

/**
 * Which tickets are on a page, newest activity first, and how many there are of each kind. A ticket counts as
 * waiting when one of its runs waits for a person, else running when one still goes, else what its newest run is.
 */
export const ticketPage = (runs: TicketRun[], { group, page, size }: { group?: TicketGroup; page: number; size: number }) => {
  const tickets = new Map<string, TicketGroup[]>();
  for (const run of [...runs].sort((a, b) => +b.createdAt - +a.createdAt)) {
    const groups = tickets.get(run.workItemId) ?? [];
    groups.push(GROUP_OF[run.status] ?? "running");
    tickets.set(run.workItemId, groups);
  }
  const all = [...tickets].map(([workItemId, groups]) => ({
    workItemId,
    group: groups.includes("waiting") ? ("waiting" as const) : groups.includes("running") ? ("running" as const) : groups[0],
  }));
  const counts = { all: all.length, running: 0, waiting: 0, blocked: 0, done: 0, canceled: 0 };
  for (const ticket of all) counts[ticket.group] += 1;
  const { rows, ...view } = pageOf(group ? all.filter((ticket) => ticket.group === group) : all, page, size);
  return { ...view, counts, workItemIds: rows.map((ticket) => ticket.workItemId) };
};

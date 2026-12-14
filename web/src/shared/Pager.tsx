import { useState } from "react";
export const PAGE_SIZES = [10, 20, 50, 100];

/** Which page the server sent, and of how many. */
export interface PageView {
  page: number;
  pages: number;
  from: number;
  to: number;
  total: number;
}

/** Rows per page, kept across visits: a person who wants 50 rows wants them every time. */
export const usePageSize = (key: string) => {
  const [size, setSize] = useState(() => {
    const stored = Number(localStorage.getItem(key));
    return PAGE_SIZES.includes(stored) ? stored : PAGE_SIZES[0];
  });
  const keep = (next: number) => {
    localStorage.setItem(key, String(next));
    setSize(next);
  };
  return [size, keep] as const;
};

interface Props {
  view: PageView;
  size: number;
  label: string;
  onSize: (size: number) => void;
  onPage: (page: number) => void;
}

export const Pager = ({ view, size, label, onSize, onPage }: Props) => (
  <nav className="pager" aria-label={label}>
    <label>
      Rows per page{" "}
      <select value={size} onChange={(event) => onSize(Number(event.target.value))}>
        {PAGE_SIZES.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    </label>
    <span aria-live="polite">
      {view.from.toLocaleString("en-US")}–{view.to.toLocaleString("en-US")} of {view.total.toLocaleString("en-US")}
    </span>
    <button type="button" disabled={view.page <= 1} onClick={() => onPage(view.page - 1)}>
      ‹ Previous
    </button>
    <span>
      Page {view.page.toLocaleString("en-US")} of {view.pages.toLocaleString("en-US")}
    </span>
    <button type="button" disabled={view.page >= view.pages} onClick={() => onPage(view.page + 1)}>
      Next ›
    </button>
  </nav>
);

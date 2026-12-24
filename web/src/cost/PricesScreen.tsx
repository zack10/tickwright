import { useRead } from "../shared/api";
import { compact, StoredPrice, summaryPath, unpricedModels, UsageSummary } from "./cost";

const rate = (value: number | null) => (value === null ? "–" : `$${value}`);

export const PricesScreen = () => {
  const { data: prices, error } = useRead<{ prices: StoredPrice[] }>("/api/llm/prices", null);
  const { data: summary } = useRead<UsageSummary>(summaryPath({ days: 30 }), null);
  const missing = summary ? unpricedModels(summary.perModel) : [];
  return (
    <main className="narrow">
      <p className="sub">
        <a href="#/cost">‹ Cost</a>
      </p>
      <h1>Prices</h1>
      <p className="muted">
        Dollars per 1M tokens. A call is priced with the newest price here that started on or before its date, else the price in its provider profile.
      </p>
      {error && <p role="alert" className="notice danger">{error}</p>}
      {missing.length > 0 && (
        <p className="notice">
          No price for {missing.map((m) => `${m.model} (${compact(m.tokens)} tokens)`).join(", ")} in the last 30 days, so those tokens add no dollars to the totals.
        </p>
      )}
      {prices ? (
        <div className="card runs">
          <div className="tablewrap">
            <table className="cards">
              <thead>
                <tr>
                  <th>Model</th>
                  <th className="n">Input</th>
                  <th className="n">Cached input</th>
                  <th className="n">Output</th>
                  <th>From</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                {prices.prices.map((p) => (
                  <tr key={p.id}>
                    <td>
                      {p.model}
                      <div className="sub muted">{p.provider}</div>
                    </td>
                    <td className="n" data-label="Input">{rate(p.inputPer1M)}</td>
                    <td className="n" data-label="Cached input">{rate(p.cachedPer1M)}</td>
                    <td className="n" data-label="Output">{rate(p.outputPer1M)}</td>
                    <td data-label="From">{p.validFrom.slice(0, 10)}</td>
                    <td className="wide" data-label="Source">{p.source ?? "–"}</td>
                  </tr>
                ))}
                {prices.prices.length === 0 && (
                  <tr>
                    <td colSpan={6} className="muted">
                      No price is stored yet. Prices in a provider profile still apply.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        !error && <p className="muted">Reading…</p>
      )}
    </main>
  );
};

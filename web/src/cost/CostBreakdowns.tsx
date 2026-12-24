import { compact, dollars, percent, tokenText, UsageSummary } from "./cost";

const Stat = ({ label, value, note }: { label: string; value: string; note: string }) => (
  <div className="card stat">
    <div className="k">{label}</div>
    <div className={`v${value === "–" ? " quiet" : ""}`}>{value}</div>
    <div className="k">{note}</div>
  </div>
);

const rate = (value: number | null | undefined) => (value === null || value === undefined ? "–" : `$${value}`);
const times = (value: number | null) => (value === null ? "–" : `${+value.toFixed(1)}`);

export const CostBreakdowns = ({ summary }: { summary: UsageSummary }) => {
  const { efficiency: e, perModel, perPurpose, perRepository, perSource, totals } = summary;
  return (
    <>
      <h2 id="cost-efficiency">How the tokens were used</h2>
      <div className="stats even">
        <Stat label="Attempts per run" value={times(e.attemptsPerRun)} note="of runs that built a change" />
        <Stat label="Cache hit rate" value={percent(e.cacheHitRate)} note="of input tokens came from the cache" />
        <Stat label="Reasoning share" value={percent(e.reasoningShare)} note="of output tokens were reasoning" />
        <Stat label="Planning share" value={percent(e.planningShare)} note="of run tokens went to plans" />
        <Stat label="Rounds against the first change" value={percent(e.roundsVsFirstChange)} note="extra tokens in runs that had follow-up rounds" />
        <Stat label="Per change merged, any way" value={e.tokensPerMerged === null ? "–" : tokenText(Math.round(e.tokensPerMerged))} note="tokens of a run that was merged" />
      </div>

      <h2 id="cost-models">By model</h2>
      <div className="card runs">
        <div className="tablewrap">
          <table className="cards">
            <thead>
              <tr>
                <th>Model</th>
                <th className="n">Calls</th>
                <th className="n">Input</th>
                <th className="n">Cached</th>
                <th className="n">Output</th>
                <th className="n">Reasoning</th>
                <th className="n">Per call</th>
                <th className="n">Share</th>
                <th className="n">Price in / out</th>
                <th className="n">Cost</th>
              </tr>
            </thead>
            <tbody>
              {perModel.map((m) => (
                <tr key={`${m.provider}/${m.model}`}>
                  <td>
                    {m.model}
                    <span className="sub">{m.provider}</span>
                  </td>
                  <td className="n" data-label="Calls">{tokenText(m.calls)}</td>
                  <td className="n" data-label="Input">{compact(m.inputTokens)}</td>
                  <td className="n" data-label="Cached">{compact(m.cachedInputTokens)}</td>
                  <td className="n" data-label="Output">{compact(m.outputTokens)}</td>
                  <td className="n" data-label="Reasoning">{compact(m.reasoningTokens)}</td>
                  <td className="n" data-label="Per call">{tokenText(Math.round(m.avgTokensPerCall))}</td>
                  <td className="n" data-label="Share">{percent(m.share)}</td>
                  <td className="n" data-label="Price in / out">{m.price ? `${rate(m.price.inputPer1M)} / ${rate(m.price.outputPer1M)}` : "no price"}</td>
                  <td className="n" data-label="Cost">{dollars(m.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="sub pad">Prices are dollars per 1M tokens, today's. <a href="#/cost/prices">All prices</a></p>
      </div>

      <h2 id="cost-purposes">By purpose</h2>
      <div className="card runs">
        <div className="tablewrap">
          <table className="cards">
            <thead>
              <tr>
                <th>Prompt</th>
                <th>Counts as</th>
                <th className="n">Calls</th>
                <th className="n">Tokens</th>
                <th className="n">Share</th>
                <th className="n">Cost</th>
              </tr>
            </thead>
            <tbody>
              {perPurpose.map((p) => (
                <tr key={p.purpose}>
                  <td>{p.purpose}</td>
                  <td data-label="Counts as">{p.group}</td>
                  <td className="n" data-label="Calls">{tokenText(p.calls)}</td>
                  <td className="n" data-label="Tokens">{tokenText(p.tokens)}</td>
                  <td className="n" data-label="Share">{percent(p.share)}</td>
                  <td className="n" data-label="Cost">{dollars(p.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <h2 id="cost-sources">By ticket source</h2>
      <div className="card runs">
        <div className="tablewrap">
          <table className="cards">
            <thead>
              <tr>
                <th>Source</th>
                <th className="n">Runs</th>
                <th className="n">Merged as written</th>
                <th className="n">Merged after changes</th>
                <th className="n">Pull request open</th>
                <th className="n">Still running</th>
                <th className="n">No merged change</th>
                <th className="n">Tokens</th>
                <th className="n">Cost</th>
              </tr>
            </thead>
            <tbody>
              {perSource.map((s) => (
                <tr key={`${s.source}/${s.repositoryId}`}>
                  <td>
                    {s.source}
                    <span className="sub">{s.repository}</span>
                  </td>
                  <td className="n" data-label="Runs">{tokenText(s.runs)}</td>
                  <td className="n" data-label="Merged as written">{s.mergedAsWritten}</td>
                  <td className="n" data-label="Merged after changes">{s.mergedChanged}</td>
                  <td className="n" data-label="Pull request open">{s.open}</td>
                  <td className="n" data-label="Still running">{s.inProgress}</td>
                  <td className="n" data-label="No merged change">{tokenText(s.noMergedChange)}</td>
                  <td className="n" data-label="Tokens">{tokenText(s.tokens)}</td>
                  <td className="n" data-label="Cost">{dollars(s.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="sub pad">A repository's sources of the same tracker are counted together.</p>
      </div>

      {/* Tall enough that the last section can reach the top, so the bar can mark it. */}
      <div className="lastsection">
      <h2 id="cost-repositories">By repository</h2>
      <div className="card runs">
        <div className="tablewrap">
          <table className="cards">
            <thead>
              <tr>
                <th>Repository</th>
                <th className="n">Runs</th>
                <th className="n">Merged as written</th>
                <th className="n">Merged after changes</th>
                <th className="n">No merged change</th>
                <th className="n">Tokens</th>
                <th className="n">Per merged change</th>
              </tr>
            </thead>
            <tbody>
              {perRepository.map((r) => (
                <tr key={r.repositoryId}>
                  <td>{r.repository}</td>
                  <td className="n" data-label="Runs">{tokenText(r.runs)}</td>
                  <td className="n" data-label="Merged as written">{r.mergedAsWritten}</td>
                  <td className="n" data-label="Merged after changes">{r.mergedChanged}</td>
                  <td className="n" data-label="No merged change">{r.noMergedChange}</td>
                  <td className="n" data-label="Tokens">{tokenText(r.tokens)}</td>
                  <td className="n" data-label="Per merged change">{r.tokensPerMergedChange === null ? "–" : tokenText(Math.round(r.tokensPerMergedChange))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {totals.unattributedTokens > 0 && <p className="sub pad">{tokenText(totals.unattributedTokens)} tokens belong to no run (calls made outside a run), so they are in no repository.</p>}
      </div>
      </div>
    </>
  );
};

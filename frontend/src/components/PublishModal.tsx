export interface Article {
  run_id: string;
  headline: string;
  body: string;
  sources: string[];
  tokens?: { prompt: number; completion: number; total: number };
  crew_tokens?: { prompt: number; completion: number; total: number };
  status: string;
}

export interface ClaimVerdict {
  claim: string;
  verdict: "verified" | "uncertain" | "disputed";
  evidence: string;
}

export interface ValidationReport {
  run_id: string;
  verdicts: ClaimVerdict[];
  overall: "passes" | "has_issues" | "disputed" | "uncertain";
  tokens?: { prompt: number; completion: number; total: number };
}

interface Props {
  article: Article | null;
  validation?: ValidationReport | null;
  onPublish: (runId: string) => void;
  onReject: (runId: string) => void;
}

const VERDICT_ICON: Record<string, string> = {
  verified: "✓",
  uncertain: "?",
  disputed: "✗",
};

const OVERALL_LABEL: Record<string, string> = {
  passes: "All checks passed",
  has_issues: "Some claims disputed",
  disputed: "Major disputes found",
  uncertain: "Could not verify",
};

export function PublishModal({ article, validation, onPublish, onReject }: Props) {
  if (!article) return null;

  return (
    <div className="modal-overlay">
      <div className="modal modal-wide">
        <h2 className="modal-title">Article Ready — Publish?</h2>
        <h3 className="article-headline">{article.headline}</h3>

        {(article.tokens || article.crew_tokens) && (
          <p className="modal-tokens">
            {article.tokens && (
              <span>Writer: {article.tokens.prompt}p / {article.tokens.completion}c</span>
            )}
            {article.crew_tokens && (
              <span> · Crew total: {article.crew_tokens.total.toLocaleString()} tokens</span>
            )}
          </p>
        )}

        <div className="modal-columns">
          <div className="modal-col">
            <div className="modal-section">
              <h4>Article</h4>
              <div className="article-body">
                {article.body.split("\n").map((line, i) => (
                  <p key={i} className={line.startsWith("#") ? "article-heading" : "article-para"}>
                    {line}
                  </p>
                ))}
              </div>
            </div>

            {article.sources.length > 0 && (
              <div className="modal-section">
                <h4>Sources</h4>
                <ol>
                  {article.sources.map((s, i) => <li key={i}>{s}</li>)}
                </ol>
              </div>
            )}
          </div>

          {validation && (
            <div className="modal-col">
              <div className="modal-section">
                <h4>
                  Fact-Check
                  <span className={`overall-badge overall-${validation.overall}`}>
                    {OVERALL_LABEL[validation.overall] ?? validation.overall}
                  </span>
                </h4>
                {validation.verdicts.length === 0 ? (
                  <p className="modal-tokens">No structured verdicts returned.</p>
                ) : (
                  <ul className="verdict-list">
                    {validation.verdicts.map((v, i) => (
                      <li key={i} className={`verdict-item verdict-${v.verdict}`}>
                        <span className="verdict-icon">{VERDICT_ICON[v.verdict] ?? "?"}</span>
                        <div className="verdict-body">
                          <p className="verdict-claim">{v.claim}</p>
                          {v.evidence && <p className="verdict-evidence">{v.evidence}</p>}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {validation.tokens && (
                  <p className="modal-tokens" style={{ marginTop: 8 }}>
                    Checker: {validation.tokens.prompt}p / {validation.tokens.completion}c
                  </p>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="modal-actions">
          <button className="btn btn-approve" onClick={() => onPublish(article.run_id)}>
            Publish
          </button>
          <button className="btn btn-reject" onClick={() => onReject(article.run_id)}>
            Reject
          </button>
        </div>
      </div>
    </div>
  );
}

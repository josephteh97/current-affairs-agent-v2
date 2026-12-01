export interface Article {
  run_id: string;
  headline: string;
  body: string;
  sources: string[];
  tokens?: { prompt: number; completion: number; total: number };
  crew_tokens?: { prompt: number; completion: number; total: number };
  status: string;
}

interface Props {
  article: Article | null;
  onPublish: (runId: string) => void;
  onReject: (runId: string) => void;
}

export function PublishModal({ article, onPublish, onReject }: Props) {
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

        <div className="article-body">
          {article.body.split("\n").map((line, i) => (
            <p key={i} className={line.startsWith("#") ? "article-heading" : "article-para"}>
              {line}
            </p>
          ))}
        </div>

        {article.sources.length > 0 && (
          <div className="modal-section">
            <h4>Sources</h4>
            <ol>
              {article.sources.map((s, i) => <li key={i}>{s}</li>)}
            </ol>
          </div>
        )}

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

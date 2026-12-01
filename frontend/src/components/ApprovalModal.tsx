export interface ResearchReport {
  run_id: string;
  topic: string;
  claims: string[];
  sources: Array<{ title: string; url: string; quality?: string }>;
  images: string[];
  tokens?: { prompt: number; completion: number; total: number };
  status: string;
}

interface Props {
  report: ResearchReport | null;
  onApprove: (runId: string) => void;
  onReject: (runId: string) => void;
}

export function ApprovalModal({ report, onApprove, onReject }: Props) {
  if (!report) return null;

  return (
    <div className="modal-overlay">
      <div className="modal">
        <h2 className="modal-title">Research Report — Approval Required</h2>
        <p className="modal-topic"><strong>Topic:</strong> {report.topic}</p>

        {report.tokens && (
          <p className="modal-tokens">
            Tokens: {report.tokens.prompt}p / {report.tokens.completion}c
          </p>
        )}

        {report.claims.length > 0 && (
          <div className="modal-section">
            <h4>Claims ({report.claims.length})</h4>
            <ul>
              {report.claims.map((c, i) => <li key={i}>{c}</li>)}
            </ul>
          </div>
        )}

        {report.sources.length > 0 && (
          <div className="modal-section">
            <h4>Sources</h4>
            <ul>
              {report.sources.map((s, i) => (
                <li key={i}>
                  {s.url ? (
                    <a href={s.url} target="_blank" rel="noopener noreferrer">{s.title}</a>
                  ) : s.title}
                  {s.quality && <span className="source-quality"> [{s.quality}]</span>}
                </li>
              ))}
            </ul>
          </div>
        )}

        {report.images.length > 0 && (
          <div className="modal-section">
            <h4>Images ({report.images.length})</h4>
            <div className="modal-images">
              {report.images.slice(0, 4).map((url, i) => (
                <img key={i} src={url} alt="" className="modal-thumb"
                     onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }} />
              ))}
            </div>
          </div>
        )}

        <div className="modal-actions">
          <button className="btn btn-approve" onClick={() => onApprove(report.run_id)}>
            Approve — Send to Writer
          </button>
          <button className="btn btn-reject" onClick={() => onReject(report.run_id)}>
            Reject
          </button>
        </div>
      </div>
    </div>
  );
}

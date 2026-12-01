import type { TokenState } from "../hooks/useAgentWS";

interface Props {
  tokens: TokenState;
}

export function TokenCounter({ tokens }: Props) {
  const { prompt, completion, sessionTotal } = tokens;
  if (sessionTotal === 0) return null;
  return (
    <div className="token-counter">
      <span className="token-label">Tokens</span>
      <span className="token-item">
        <span className="token-dim">prompt</span> {prompt.toLocaleString()}
      </span>
      <span className="token-sep">·</span>
      <span className="token-item">
        <span className="token-dim">completion</span> {completion.toLocaleString()}
      </span>
      <span className="token-sep">·</span>
      <span className="token-item token-total">
        <span className="token-dim">session</span> {sessionTotal.toLocaleString()}
      </span>
    </div>
  );
}

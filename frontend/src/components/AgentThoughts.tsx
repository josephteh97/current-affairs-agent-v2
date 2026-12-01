import { useEffect, useRef } from "react";
import type { AgentMsg } from "../hooks/useAgentWS";

interface Step {
  id: number;
  msg: AgentMsg;
}

interface Props {
  steps: Step[];
}

function StepIcon({ type }: { type: string }) {
  const icons: Record<string, string> = {
    thought: "💭",
    tool_call: "🔧",
    tool_result: "📋",
    answer: "✅",
    crew_step: "🤖",
    factchecker: "🔍",
    error: "❌",
  };
  return <span className="step-icon">{icons[type] ?? "⚙️"}</span>;
}

export function AgentThoughts({ steps }: Props) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [steps]);

  if (steps.length === 0) return null;

  return (
    <div className="thoughts-panel">
      <h3 className="thoughts-title">Agent Reasoning</h3>
      <div className="thoughts-list">
        {steps.map((step) => (
          <div key={step.id} className={`thought-step thought-${step.msg.type}`}>
            <StepIcon type={step.msg.type} />
            <div className="thought-body">
              {step.msg.type === "thought" && (
                <p className="thought-text">{step.msg.text}</p>
              )}
              {step.msg.type === "tool_call" && (
                <p className="thought-text">
                  <strong>{step.msg.name}</strong>
                  {step.msg.args && (
                    <span className="tool-args">
                      {" "}({Object.entries(step.msg.args).map(([k, v]) => `${k}="${v}"`).join(", ")})
                    </span>
                  )}
                  {step.msg.agent && <span className="agent-badge">{step.msg.agent}</span>}
                </p>
              )}
              {step.msg.type === "tool_result" && (
                <p className="thought-text">
                  <strong>{step.msg.name}</strong>: {step.msg.summary?.slice(0, 120)}…
                </p>
              )}
              {step.msg.type === "crew_step" && (
                <p className="thought-text">
                  <span className="agent-badge">{step.msg.agent}</span>
                  {" "}{step.msg.status}
                  {step.msg.tokens && (
                    <span className="agent-tokens">
                      {" "}· {step.msg.tokens.prompt}p / {step.msg.tokens.completion}c tokens
                    </span>
                  )}
                </p>
              )}
              {step.msg.type === "error" && (
                <p className="thought-text error-text">{step.msg.text}</p>
              )}
            </div>
          </div>
        ))}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}

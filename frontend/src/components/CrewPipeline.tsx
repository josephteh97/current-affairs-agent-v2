import { useMemo } from "react";
import type { AgentMsg } from "../hooks/useAgentWS";

interface Step { id: number; msg: AgentMsg; }

type StationId = "researcher" | "writer" | "factchecker" | "review";
type StationStatus = "idle" | "running" | "done" | "error" | "pending";

interface Station {
  id: StationId;
  label: string;
  icon: string;
  status: StationStatus;
  tokens?: { prompt: number; completion: number; total: number };
  toolCount: number;
  latest: string;
}

const INITIAL: Station[] = [
  { id: "researcher",  label: "Researcher",   icon: "🔬", status: "idle", toolCount: 0, latest: "" },
  { id: "writer",      label: "Writer",        icon: "✍️",  status: "idle", toolCount: 0, latest: "" },
  { id: "factchecker", label: "Fact-Checker",  icon: "🔍", status: "idle", toolCount: 0, latest: "" },
  { id: "review",      label: "Human Review",  icon: "👤", status: "idle", toolCount: 0, latest: "" },
];

function statusLabel(s: StationStatus) {
  return s === "idle" ? "Waiting" : s === "running" ? "Running…" :
         s === "done" ? "Done" : s === "pending" ? "Approve?" : "Error";
}

export function CrewPipeline({ steps }: { steps: Step[] }) {
  const stations = useMemo<Station[]>(() => {
    const s = INITIAL.map(st => ({ ...st }));
    const byId = Object.fromEntries(s.map(st => [st.id, st]));

    for (const { msg } of steps) {
      const agent = (msg as Record<string, unknown>).agent as string | undefined;

      if (msg.type === "crew_step") {
        const m = msg as Record<string, unknown>;
        const st = agent && byId[agent];
        const status = m.status as string;

        if (st) {
          if (status === "running")                        st.status = "running";
          if (status === "done")  { st.status = "done"; if (m.tokens) st.tokens = m.tokens as Station["tokens"]; }
          if (status === "needs_approval") {
            st.status = "done";
            if (m.tokens) st.tokens = m.tokens as Station["tokens"];
            byId.review.status = "pending";
          }
          if (status === "approved") byId.review.status = "done";
          if (status === "rejected") byId.review.status = "error";
          if (status === "error")   st.status = "error";
        }
      }

      if (msg.type === "tool_call" && agent && byId[agent]) {
        byId[agent].toolCount++;
        const m = msg as Record<string, unknown>;
        const args = m.args as Record<string, string> | undefined;
        const argStr = args ? Object.values(args).join(", ").slice(0, 36) : "";
        byId[agent].latest = `${m.name}(${argStr})`;
      }
    }

    return s;
  }, [steps]);

  if (steps.length === 0) return null;

  return (
    <div className="pipeline">
      {stations.map((st, i) => (
        <div key={st.id} className="pipeline-entry">
          <div className={`pipeline-card pipeline-${st.status}`}>
            <div className="pipeline-icon">{st.icon}</div>
            <div className="pipeline-name">{st.label}</div>
            <div className={`pipeline-status badge-${st.status}`}>
              {st.status === "running" && <span className="badge-pulse" />}
              {statusLabel(st.status)}
            </div>
            {st.tokens && (
              <div className="pipeline-tokens">
                {st.tokens.total.toLocaleString()} tok
              </div>
            )}
            {st.toolCount > 0 && (
              <div className="pipeline-tools">{st.toolCount} tool call{st.toolCount !== 1 ? "s" : ""}</div>
            )}
            {st.latest && st.status === "running" && (
              <div className="pipeline-latest">{st.latest}</div>
            )}
          </div>
          {i < stations.length - 1 && (
            <div className={`pipeline-arrow ${st.status === "done" ? "arrow-lit" : ""}`}>▶</div>
          )}
        </div>
      ))}
    </div>
  );
}

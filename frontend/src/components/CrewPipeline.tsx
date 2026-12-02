import { useEffect, useReducer, useRef } from "react";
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
  modelLabel?: string;   // e.g. "LLaVA 7B 👁"
  imageCount?: number;   // images passed via typed handoff
}

type Action = { kind: "step"; step: Step } | { kind: "reset" };

function makeInitial(): Station[] {
  return [
    { id: "researcher",  label: "Researcher",   icon: "🔬", status: "idle", toolCount: 0, latest: "" },
    { id: "writer",      label: "Writer",        icon: "✍️",  status: "idle", toolCount: 0, latest: "" },
    { id: "factchecker", label: "Fact-Checker",  icon: "🔍", status: "idle", toolCount: 0, latest: "" },
    { id: "review",      label: "Human Review",  icon: "👤", status: "idle", toolCount: 0, latest: "" },
  ];
}

function applyStep(stations: Station[], { msg }: Step): Station[] {
  const agent = (msg as Record<string, unknown>).agent as string | undefined;
  const idx = stations.findIndex(s => s.id === agent);
  const reviewIdx = stations.findIndex(s => s.id === "review");

  if (msg.type === "crew_step") {
    const m = msg as Record<string, unknown>;
    const status = m.status as string;
    if (idx === -1 && status !== "approved" && status !== "rejected") return stations;

    const next = stations.map(s => ({ ...s }));
    const st = idx >= 0 ? next[idx] : null;

    if (st) {
      // Capture model label and image count whenever they appear
      if (m.model_label) st.modelLabel = m.model_label as string;
      if (typeof m.image_count === "number") st.imageCount = m.image_count as number;

      if (status === "running") st.status = "running";
      if (status === "done") { st.status = "done"; if (m.tokens) st.tokens = m.tokens as Station["tokens"]; }
      if (status === "needs_approval") {
        st.status = "done";
        if (m.tokens) st.tokens = m.tokens as Station["tokens"];
        next[reviewIdx].status = "pending";
      }
      if (status === "error") st.status = "error";
    }
    if (status === "approved") next[reviewIdx].status = "done";
    if (status === "rejected") next[reviewIdx].status = "error";
    return next;
  }

  if (msg.type === "tool_call" && idx >= 0) {
    const m = msg as Record<string, unknown>;
    const args = m.args as Record<string, string> | undefined;
    const argStr = args ? Object.values(args).join(", ").slice(0, 36) : "";
    const next = stations.map(s => ({ ...s }));
    next[idx] = { ...next[idx], toolCount: next[idx].toolCount + 1, latest: `${m.name}(${argStr})` };
    return next;
  }

  return stations;
}

function stationsReducer(stations: Station[], action: Action): Station[] {
  if (action.kind === "reset") return makeInitial();
  return applyStep(stations, action.step);
}

function statusLabel(s: StationStatus) {
  return s === "idle" ? "Waiting" : s === "running" ? "Running…" :
         s === "done" ? "Done" : s === "pending" ? "Approve?" : "Error";
}

export function CrewPipeline({ steps }: { steps: Step[] }) {
  const [stations, dispatch] = useReducer(stationsReducer, undefined, makeInitial);
  const processedRef = useRef(0);

  useEffect(() => {
    // When steps is cleared (new run), reset station state
    if (steps.length === 0 && processedRef.current > 0) {
      processedRef.current = 0;
      dispatch({ kind: "reset" });
      return;
    }
    // Process only new steps — O(1) amortised per step
    const newSteps = steps.slice(processedRef.current);
    for (const step of newSteps) {
      dispatch({ kind: "step", step });
    }
    processedRef.current = steps.length;
  }, [steps]);

  if (stations.every(s => s.status === "idle")) return null;

  return (
    <div className="pipeline">
      {stations.map((st, i) => (
        <div key={st.id} className="pipeline-entry">
          <div className={`pipeline-card pipeline-${st.status}`}>
            <div className="pipeline-icon">{st.icon}</div>
            <div className="pipeline-name">{st.label}</div>
            {st.modelLabel && (
              <div className="pipeline-model">{st.modelLabel}</div>
            )}
            <div className={`pipeline-status badge-${st.status}`}>
              {st.status === "running" && <span className="badge-pulse" />}
              {statusLabel(st.status)}
            </div>
            {st.imageCount !== undefined && st.imageCount > 0 && (
              <div className="pipeline-images">🖼 {st.imageCount} img</div>
            )}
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

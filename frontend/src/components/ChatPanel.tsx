import { useCallback, useEffect, useRef, useState } from "react";
import { useAgentWS } from "../hooks/useAgentWS";
import type { AgentMsg } from "../hooks/useAgentWS";
import { AgentThoughts } from "./AgentThoughts";
import { ImageGallery } from "./ImageGallery";
import { TokenCounter } from "./TokenCounter";
import { ApprovalModal } from "./ApprovalModal";
import type { ResearchReport } from "./ApprovalModal";
import { PublishModal } from "./PublishModal";
import type { Article, ValidationReport } from "./PublishModal";

const API = "http://localhost:8000";

interface ChatMessage {
  role: "user" | "assistant";
  text: string;
}

interface Step {
  id: number;
  msg: AgentMsg;
}

let _stepId = 0;

export function ChatPanel() {
  const { connected, tokens, send, subscribe } = useAgentWS();
  const [input, setInput] = useState("");
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [steps, setSteps] = useState<Step[]>([]);
  const [images, setImages] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<"chat" | "crew">("chat");
  const [crewTopic, setCrewTopic] = useState("");
  const [pendingReport, setPendingReport] = useState<ResearchReport | null>(null);
  const [pendingArticle, setPendingArticle] = useState<Article | null>(null);
  const [pendingValidation, setPendingValidation] = useState<ValidationReport | null>(null);
  const chatBottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chat]);

  useEffect(() => {
    const unsub = subscribe((msg) => {
      setSteps((prev) => [...prev, { id: _stepId++, msg }]);

      if (msg.type === "tool_result" && msg.images?.length) {
        setImages((prev) => {
          const all = [...prev, ...msg.images];
          return [...new Set(all)].slice(0, 20);
        });
      }

      if (msg.type === "answer" || msg.type === "done") {
        const text = msg.type === "answer" ? msg.text : msg.answer;
        setChat((prev) => [...prev, { role: "assistant", text }]);
        setBusy(false);
      }

      if (msg.type === "crew_step") {
        if (msg.status === "needs_approval" && "report" in msg) {
          setPendingReport(msg.report as ResearchReport);
        }
        if (msg.status === "needs_approval" && "article" in msg) {
          setPendingArticle(msg.article as Article);
        }
        if (msg.status === "approved" || msg.status === "rejected") {
          setBusy(false);
        }
      }

      if (msg.type === "error") {
        setChat((prev) => [...prev, { role: "assistant", text: `Error: ${msg.text}` }]);
        setBusy(false);
      }
    });
    return unsub;
  }, [subscribe]);

  const submitChat = useCallback(() => {
    const q = input.trim();
    if (!q || busy) return;
    setChat((prev) => [...prev, { role: "user", text: q }]);
    setSteps([]);
    setImages([]);
    setBusy(true);
    setInput("");
    send({ query: q });
  }, [input, busy, send]);

  const startCrew = useCallback(async () => {
    const topic = crewTopic.trim();
    if (!topic || busy) return;
    setSteps([]);
    setImages([]);
    setPendingReport(null);
    setPendingArticle(null);
    setPendingValidation(null);
    setBusy(true);
    // For crew we use the crew WebSocket — but simplest is to POST and watch the shared WS
    // We repurpose the main WS by opening a dedicated crew WS connection
    const crewWS = new WebSocket("ws://localhost:8000/crew/ws");
    crewWS.onopen = () => crewWS.send(JSON.stringify({ topic }));
    crewWS.onmessage = (ev) => {
      try {
        const msg: AgentMsg = JSON.parse(ev.data);
        setSteps((prev) => [...prev, { id: _stepId++, msg }]);
        if (msg.type === "crew_step" && msg.status === "needs_approval" && "report" in msg) {
          setPendingReport(msg.report as ResearchReport);
        }
        if (msg.type === "crew_step" && msg.status === "needs_approval" && "article" in msg) {
          setPendingArticle(msg.article as Article);
          if ("validation" in msg) setPendingValidation(msg.validation as ValidationReport);
        }
        if (msg.type === "crew_step" &&
            (msg.status === "approved" || msg.status === "rejected" || msg.status === "error")) {
          setBusy(false);
          crewWS.close();
        }
        if (msg.type === "tool_result" && msg.images?.length) {
          setImages((prev) => [...new Set([...prev, ...msg.images])].slice(0, 20));
        }
      } catch {}
    };
    crewWS.onerror = () => setBusy(false);
  }, [crewTopic, busy]);

  const approveResearch = useCallback(async (runId: string) => {
    await fetch(`${API}/crew/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: runId, approved: true }),
    });
    setPendingReport(null);
  }, []);

  const rejectResearch = useCallback(async (runId: string) => {
    await fetch(`${API}/crew/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: runId, approved: false }),
    });
    setPendingReport(null);
    setBusy(false);
  }, []);

  const publishArticle = useCallback(async (runId: string) => {
    await fetch(`${API}/crew/publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: runId, approved: true }),
    });
    setPendingArticle(null);
    setPendingValidation(null);
  }, []);

  const rejectArticle = useCallback(async (runId: string) => {
    await fetch(`${API}/crew/publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: runId, approved: false }),
    });
    setPendingArticle(null);
    setPendingValidation(null);
    setBusy(false);
  }, []);

  return (
    <div className="app">
      <header className="app-header">
        <div className="header-title">
          <span className="aria-logo">ARIA</span>
          <span className="aria-subtitle">Agentic Reasoning Intelligence Assistant</span>
        </div>
        <div className="header-right">
          <span className={`conn-dot ${connected ? "conn-on" : "conn-off"}`} />
          <TokenCounter tokens={tokens} />
        </div>
      </header>

      <div className="main-layout">
        <div className="left-pane">
          <div className="mode-tabs">
            <button className={`tab ${mode === "chat" ? "tab-active" : ""}`}
                    onClick={() => setMode("chat")}>Chat</button>
            <button className={`tab ${mode === "crew" ? "tab-active" : ""}`}
                    onClick={() => setMode("crew")}>Research Crew</button>
          </div>

          {mode === "chat" && (
            <>
              <div className="chat-history">
                {chat.map((m, i) => (
                  <div key={i} className={`chat-msg chat-${m.role}`}>
                    <span className="chat-role">{m.role === "user" ? "You" : "ARIA"}</span>
                    <p className="chat-text">{m.text}</p>
                  </div>
                ))}
                {busy && <div className="chat-msg chat-assistant"><p className="thinking-dots">●●●</p></div>}
                <div ref={chatBottomRef} />
              </div>
              <div className="input-row">
                <input
                  className="chat-input"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && !e.shiftKey && submitChat()}
                  placeholder="Ask about current affairs…"
                  disabled={busy || !connected}
                />
                <button className="send-btn" onClick={submitChat} disabled={busy || !connected}>
                  {busy ? "…" : "Send"}
                </button>
              </div>
            </>
          )}

          {mode === "crew" && (
            <>
              <div className="crew-panel">
                <p className="crew-desc">
                  Run a 3-agent research crew: <strong>Researcher</strong> gathers facts,
                  <strong> Writer</strong> drafts the article, then <strong>Fact-Checker</strong> counter-checks
                  key claims before you approve publication.
                </p>
                <div className="input-row">
                  <input
                    className="chat-input"
                    value={crewTopic}
                    onChange={(e) => setCrewTopic(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && startCrew()}
                    placeholder="Research topic…"
                    disabled={busy}
                  />
                  <button className="send-btn" onClick={startCrew} disabled={busy || !crewTopic.trim()}>
                    {busy ? "Running…" : "Run Crew"}
                  </button>
                </div>
              </div>
              <AgentThoughts steps={steps} />
            </>
          )}
        </div>

        <div className="right-pane">
          {mode === "chat" && <AgentThoughts steps={steps} />}
          <ImageGallery images={images} />
        </div>
      </div>

      {pendingReport && (
        <ApprovalModal
          report={pendingReport}
          onApprove={approveResearch}
          onReject={rejectResearch}
        />
      )}
      {pendingArticle && (
        <PublishModal
          article={pendingArticle}
          validation={pendingValidation}
          onPublish={publishArticle}
          onReject={rejectArticle}
        />
      )}
    </div>
  );
}

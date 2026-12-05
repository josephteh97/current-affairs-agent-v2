import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { useAgentWS } from "../hooks/useAgentWS";
import type { AgentMsg } from "../hooks/useAgentWS";
import { AgentThoughts } from "./AgentThoughts";
import { ImageGallery } from "./ImageGallery";
import { TokenCounter } from "./TokenCounter";
import { PublishModal } from "./PublishModal";
import type { Article, ValidationReport } from "./PublishModal";
import { CrewPipeline } from "./CrewPipeline";

const API = "http://localhost:8000";

interface ChatMessage {
  role: "user" | "assistant";
  text: string;
  images?: string[];
  tokens?: { prompt: number; completion: number };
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
  const [pendingArticle, setPendingArticle] = useState<Article | null>(null);
  const [pendingValidation, setPendingValidation] = useState<ValidationReport | null>(null);
  // Stores full data-URIs (e.g. "data:image/png;base64,...") to preserve MIME type for previews
  const [pastedImages, setPastedImages] = useState<string[]>([]);
  const chatBottomRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const crewWSRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chat]);

  // Close any open crew WebSocket when switching modes or on unmount
  useEffect(() => {
    return () => {
      crewWSRef.current?.close();
      crewWSRef.current = null;
    };
  }, [mode]);

  // Clear thought steps whenever mode changes (tabs or programmatic)
  useEffect(() => {
    setSteps([]);
  }, [mode]);

  // Chat WebSocket handler — crew messages arrive on crewWSRef, not here
  useEffect(() => {
    const unsub = subscribe((msg) => {
      setSteps((prev) => [...prev, { id: _stepId++, msg }]);

      if (msg.type === "tool_result" && msg.images?.length) {
        setImages((prev) => {
          const all = [...prev, ...msg.images];
          return [...new Set(all)].slice(0, 20);
        });
      }

      if (msg.type === "done") {
        setChat((prev) => [...prev, { role: "assistant", text: msg.answer, tokens: msg.tokens }]);
        setBusy(false);
      }

      if (msg.type === "error") {
        setChat((prev) => [...prev, { role: "assistant", text: `Error: ${msg.text}` }]);
        setBusy(false);
      }
    });
    return unsub;
  }, [subscribe]);

  // ── Image paste / file pick ───────────────────────────────────────────────

  const handleImageFile = useCallback((file: File) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      // Store the full data-URI so the thumbnail can render with correct MIME type
      const dataUri = e.target?.result as string;
      if (dataUri) setPastedImages((prev) => [...prev.slice(-2), dataUri]);
    };
    reader.readAsDataURL(file);
  }, []);

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.type.startsWith("image/")) {
        e.preventDefault();
        const file = item.getAsFile();
        if (file) handleImageFile(file);
      }
    }
  }, [handleImageFile]);

  const handleFilePick = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) handleImageFile(file);
    e.target.value = "";
  }, [handleImageFile]);

  // ── Chat submit ───────────────────────────────────────────────────────────

  const submitChat = useCallback(() => {
    const q = input.trim();
    if (!q || busy || !connected) return;
    setChat((prev) => [...prev, { role: "user", text: q, images: pastedImages.length ? pastedImages : undefined }]);
    setSteps([]);
    setImages([]);
    setBusy(true);
    setInput("");
    const payload: Record<string, unknown> = { query: q };
    // Backend expects raw base64 — strip the "data:<mime>;base64," prefix
    if (pastedImages.length) payload.images = pastedImages.map(uri => uri.split(",")[1]);
    send(payload);
    setPastedImages([]);
  }, [input, busy, send, pastedImages]);

  // ── Crew mode ─────────────────────────────────────────────────────────────

  const startCrew = useCallback(async () => {
    const topic = crewTopic.trim();
    if (!topic || busy) return;
    setSteps([]);
    setImages([]);
    setPendingArticle(null);
    setPendingValidation(null);
    setBusy(true);

    // Close any previous crew socket before opening a new one
    crewWSRef.current?.close();
    const ws = new WebSocket("ws://localhost:8000/crew/ws");
    crewWSRef.current = ws;

    ws.onopen = () => ws.send(JSON.stringify({ topic }));
    ws.onclose = () => {
      if (crewWSRef.current === ws) {
        crewWSRef.current = null;
        setBusy(false);
      }
    };
    ws.onmessage = (ev) => {
      try {
        const msg: AgentMsg = JSON.parse(ev.data);
        setSteps((prev) => [...prev, { id: _stepId++, msg }]);

        if (msg.type === "crew_step" && msg.status === "needs_approval" && "article" in msg) {
          setPendingArticle(msg.article as Article);
          if ("validation" in msg) setPendingValidation(msg.validation as ValidationReport);
        }
        if (msg.type === "crew_step" &&
            (msg.status === "approved" || msg.status === "rejected" || msg.status === "error")) {
          setBusy(false);
          ws.close();
          crewWSRef.current = null;
        }
        if (msg.type === "tool_result" && msg.images?.length) {
          setImages((prev) => [...new Set([...prev, ...msg.images])].slice(0, 20));
        }
        if (msg.type === "error") {
          setBusy(false);
          ws.close();
          crewWSRef.current = null;
        }
      } catch {}
    };
    ws.onerror = () => {
      setBusy(false);
      crewWSRef.current = null;
    };
  }, [crewTopic, busy]);

  // ── Publish handlers ──────────────────────────────────────────────────────

  const publishArticle = useCallback(async (runId: string) => {
    await fetch(`${API}/crew/publish`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: runId, approved: true }),
    });
    setPendingArticle(null);
    setPendingValidation(null);
    setBusy(false);
  }, []);

  const rejectArticle = useCallback(async (runId: string) => {
    await fetch(`${API}/crew/publish`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: runId, approved: false }),
    });
    setPendingArticle(null);
    setPendingValidation(null);
    setBusy(false);
  }, []);

  return (
    <div className="app">
      {/* ── Header ────────────────────────────────────────────────────── */}
      <header className="app-header">
        <div className="header-title">
          <span className="aria-logo">ARIA</span>
          <span className="aria-subtitle">Agentic Reasoning Intelligence Assistant</span>
        </div>
        <div className="header-right">
          <span className={`conn-dot ${connected ? "conn-on" : "conn-off"}`} title={connected ? "Connected" : "Disconnected"} />
          <TokenCounter tokens={tokens} />
        </div>
      </header>

      {/* ── Mode tabs ─────────────────────────────────────────────────── */}
      <div className="mode-tabs">
        <button className={`tab ${mode === "chat" ? "tab-active" : ""}`} onClick={() => setMode("chat")}>
          💬 Chat
        </button>
        <button className={`tab ${mode === "crew" ? "tab-active" : ""}`} onClick={() => setMode("crew")}>
          🤖 Research Crew
        </button>
      </div>

      {/* ── Main layout ───────────────────────────────────────────────── */}
      <div className="main-layout">

        {/* ── Left pane ─────────────────────────────────────────────── */}
        <div className="left-pane">
          {mode === "chat" && (
            <>
              <div className="chat-history">
                {chat.map((m, i) => (
                  <div key={i} className={`chat-msg chat-${m.role}`}>
                    <div className="chat-msg-header">
                      <span className="chat-role">{m.role === "user" ? "You" : "ARIA"}</span>
                      {m.role === "assistant" && m.tokens && (
                        <span className="chat-tokens">
                          {m.tokens.prompt.toLocaleString()}p&nbsp;prompt · {m.tokens.completion.toLocaleString()}c&nbsp;completion
                        </span>
                      )}
                    </div>
                    {m.images?.length && (
                      <div className="chat-imgs">
                        {m.images.map((_, j) => (
                          <span key={j} className="chat-img-badge">📷 image</span>
                        ))}
                      </div>
                    )}
                    {m.role === "assistant" ? (
                      <div className="chat-text chat-md">
                        <ReactMarkdown>{m.text}</ReactMarkdown>
                      </div>
                    ) : (
                      <p className="chat-text">{m.text}</p>
                    )}
                  </div>
                ))}
                {busy && (
                  <div className="chat-msg chat-assistant">
                    <span className="chat-role">ARIA</span>
                    <p className="thinking-dots">●●●</p>
                  </div>
                )}
                <div ref={chatBottomRef} />
              </div>

              {/* Image paste preview — uses full data-URI for correct MIME rendering */}
              {pastedImages.length > 0 && (
                <div className="paste-preview">
                  {pastedImages.map((dataUri, i) => (
                    <div key={i} className="paste-thumb">
                      <img src={dataUri} alt="pasted" />
                      <button className="paste-remove" onClick={() => setPastedImages(p => p.filter((_, j) => j !== i))}>✕</button>
                    </div>
                  ))}
                </div>
              )}

              <div className="input-row">
                <button className="img-btn" title="Attach image" onClick={() => fileInputRef.current?.click()}>📎</button>
                <input ref={fileInputRef} type="file" accept="image/*" style={{ display: "none" }} onChange={handleFilePick} />
                <input
                  className="chat-input"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && !e.shiftKey && submitChat()}
                  onPaste={handlePaste}
                  placeholder={pastedImages.length ? "Ask about the image…" : "Ask about current affairs…"}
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
              <div className="crew-header">
                <p className="crew-desc">
                  3-agent pipeline: <strong>Researcher</strong> gathers facts → <strong>Writer</strong> drafts the article
                  → <strong>Fact-Checker</strong> counter-checks claims → <strong>you approve</strong> publication.
                  Runs fully automatic until the publish gate.
                </p>
                <div className="input-row">
                  <input
                    className="chat-input"
                    value={crewTopic}
                    onChange={(e) => setCrewTopic(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && startCrew()}
                    placeholder="Enter a research topic…"
                    disabled={busy}
                  />
                  <button className="send-btn send-crew" onClick={startCrew} disabled={busy || !crewTopic.trim()}>
                    {busy ? "Running…" : "▶ Run Crew"}
                  </button>
                </div>
              </div>

              {/* Pipeline visualizer */}
              <CrewPipeline steps={steps} />

              {/* Detailed thought stream */}
              <div className="crew-thoughts">
                <AgentThoughts steps={steps} />
              </div>
            </>
          )}
        </div>

        {/* ── Right pane ────────────────────────────────────────────── */}
        <div className="right-pane">
          {mode === "chat" && <AgentThoughts steps={steps} />}
          <ImageGallery images={images} />
        </div>
      </div>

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

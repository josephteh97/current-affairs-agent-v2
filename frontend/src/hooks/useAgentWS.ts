import { useCallback, useEffect, useRef, useState } from "react";

export type AgentMsg =
  | { type: "thought"; text: string }
  | { type: "tool_call"; name: string; args: Record<string, string>; agent?: string }
  | { type: "tool_result"; name: string; summary: string; images: string[]; agent?: string }
  | { type: "tokens"; prompt: number; completion: number; session_total: number }
  | { type: "answer"; text: string }
  | { type: "done"; answer: string; tools: string[]; tokens?: { prompt: number; completion: number } }
  | { type: "crew_step"; agent: "researcher" | "writer" | "factchecker"; status: string; run_id?: string; report?: unknown; article?: unknown; validation?: unknown; tokens?: { prompt: number; completion: number; total: number }; model_label?: string; image_count?: number }
  | { type: "error"; text: string; run_id?: string };

export type TokenState = { prompt: number; completion: number; sessionTotal: number };

const WS_URL = "ws://localhost:8000/ws";

export function useAgentWS() {
  const ws = useRef<WebSocket | null>(null);
  const [connected, setConnected] = useState(false);
  const [messages, setMessages] = useState<AgentMsg[]>([]);
  const [tokens, setTokens] = useState<TokenState>({ prompt: 0, completion: 0, sessionTotal: 0 });
  const listeners = useRef<Array<(msg: AgentMsg) => void>>([]);

  const connect = useCallback(() => {
    if (ws.current?.readyState === WebSocket.OPEN) return;
    const socket = new WebSocket(WS_URL);
    socket.onopen = () => setConnected(true);
    socket.onclose = () => {
      setConnected(false);
      setTimeout(connect, 2000); // auto-reconnect
    };
    socket.onerror = () => socket.close();
    socket.onmessage = (ev) => {
      try {
        const msg: AgentMsg = JSON.parse(ev.data);
        setMessages((prev) => [...prev, msg]);
        if (msg.type === "tokens") {
          setTokens({
            prompt: msg.prompt,
            completion: msg.completion,
            sessionTotal: msg.session_total,
          });
        }
        listeners.current.forEach((fn) => fn(msg));
      } catch {}
    };
    ws.current = socket;
  }, []);

  useEffect(() => {
    connect();
    return () => ws.current?.close();
  }, [connect]);

  const send = useCallback((data: Record<string, unknown>) => {
    if (ws.current?.readyState === WebSocket.OPEN) {
      ws.current.send(JSON.stringify(data));
    }
  }, []);

  const subscribe = useCallback((fn: (msg: AgentMsg) => void) => {
    listeners.current.push(fn);
    return () => {
      listeners.current = listeners.current.filter((f) => f !== fn);
    };
  }, []);

  const clearMessages = useCallback(() => setMessages([]), []);

  return { connected, messages, tokens, send, subscribe, clearMessages };
}

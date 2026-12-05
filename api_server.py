"""
api_server.py — ARIA FastAPI + WebSocket server

Endpoints:
  POST  /chat          — single-turn agent query
  WS    /ws            — streaming: query in, agent steps out
  GET   /status        — token stats + memory stats
  POST  /crew/run      — start a 2-agent research crew run
  POST  /crew/approve  — approve/reject the ResearchReport
  POST  /crew/publish  — approve/reject the final Article
  GET   /crew/{run_id} — current crew run state

Run with:
  uvicorn api_server:app --reload --port 8000
"""

from __future__ import annotations

import asyncio
import json
import queue
import uuid
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from agent import (
    run_agent_turn,
    build_system_prompt,
    load_memory,
    get_token_stats,
    _session_tokens,
    DEFAULT_MODEL,
)
from tool_gate import ToolGate, AuditLog, ask_in_terminal
from tools import AUDIT_LOG, get_best_sources
from crew import ResearchCrew

# ── App setup ─────────────────────────────────────────────────────────────────

_crew = ResearchCrew()


@asynccontextmanager
async def lifespan(app: FastAPI):
    yield


app = FastAPI(title="ARIA API", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],   # restrict in production
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ── Request/response models ───────────────────────────────────────────────────

class ChatRequest(BaseModel):
    query: str
    model: str = DEFAULT_MODEL


class CrewRunRequest(BaseModel):
    topic: str
    model: str = DEFAULT_MODEL


class CrewApproveRequest(BaseModel):
    run_id: str
    approved: bool


# ── Helper: run synchronous agent in thread, stream callbacks via queue ───────

async def _run_agent_streaming(query: str, model: str, ws: WebSocket,
                               images: list | None = None) -> None:
    q: queue.SimpleQueue[dict] = queue.SimpleQueue()
    done_event = asyncio.Event()

    def step_cb(msg: dict) -> None:
        q.put(msg)

    mem = load_memory()
    system_prompt = build_system_prompt(mem)
    conversation = [{"role": "system", "content": system_prompt}]

    gate = ToolGate(
        confirm=None,   # auto-deny write tools in API context (no terminal)
        audit=AuditLog(AUDIT_LOG, host="api"),
    )

    loop = asyncio.get_running_loop()

    async def run_in_thread():
        try:
            answer, tools_used, turn_tokens = await loop.run_in_executor(
                None, run_agent_turn, query, conversation, model, gate, False, step_cb, None, images,
            )
            # Final token summary (also sent by step_cb, but ensure it's sent)
            session = get_token_stats()
            q.put({"type": "done", "answer": answer, "tools": tools_used,
                   "tokens": turn_tokens,
                   "session_total": session["prompt"] + session["completion"]})
        except Exception as e:
            q.put({"type": "error", "text": str(e)})
        finally:
            done_event.set()

    task = asyncio.create_task(run_in_thread())
    try:
        while not done_event.is_set() or not q.empty():
            while not q.empty():
                await ws.send_json(q.get_nowait())
            await asyncio.sleep(0.05)
        # Final drain: messages may have landed during the last sleep
        while not q.empty():
            await ws.send_json(q.get_nowait())
        await task  # propagate exceptions on clean exit
    except Exception:
        task.cancel()


# ── Endpoints ─────────────────────────────────────────────────────────────────

@app.post("/chat")
async def chat(req: ChatRequest) -> dict:
    mem = load_memory()
    system_prompt = build_system_prompt(mem)
    conversation = [{"role": "system", "content": system_prompt}]
    gate = ToolGate(confirm=None, audit=AuditLog(AUDIT_LOG, host="api"))

    loop = asyncio.get_running_loop()
    answer, tools_used, turn_tokens = await loop.run_in_executor(
        None, run_agent_turn, req.query, conversation, req.model, gate,
    )
    session = get_token_stats()
    return {
        "answer": answer,
        "tools_used": tools_used,
        "tokens": turn_tokens,
        "session_total": session["prompt"] + session["completion"],
    }


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket) -> None:
    await ws.accept()
    try:
        while True:
            try:
                data = await ws.receive_json()
            except WebSocketDisconnect:
                break
            query = data.get("query", "").strip()
            model = data.get("model", DEFAULT_MODEL)
            images = data.get("images") or None
            if not query:
                continue
            await _run_agent_streaming(query, model, ws, images)
    except WebSocketDisconnect:
        pass


@app.get("/status")
async def status() -> dict:
    mem = load_memory()
    stats = mem.get("stats", {})
    session = get_token_stats()
    sources = get_best_sources(topic_tag="general", limit=5)
    return {
        "tokens": {**session, "total": session["prompt"] + session["completion"]},
        "memory": {
            "turns": stats.get("turns", 0),
            "searches_done": stats.get("searches_done", 0),
            "learned_rules": len(mem.get("learned_rules", [])),
        },
        "top_sources": sources,
    }


@app.post("/crew/run")
async def crew_run(req: CrewRunRequest) -> dict:
    run_id = str(uuid.uuid4())[:8]
    asyncio.create_task(_crew.run(topic=req.topic, model=req.model, run_id=run_id))
    return {"status": "started", "topic": req.topic, "run_id": run_id}


@app.websocket("/crew/ws")
async def crew_ws(ws: WebSocket) -> None:
    """
    Connect here before POST /crew/run to receive real-time crew step messages.
    """
    await ws.accept()

    async def ws_send(msg: dict) -> None:
        try:
            await ws.send_json(msg)
        except Exception:
            pass

    try:
        data = await ws.receive_json()
        topic = data.get("topic", "").strip()
        model = data.get("model", DEFAULT_MODEL)
        if not topic:
            await ws.send_json({"type": "error", "text": "topic required"})
            return
        task = asyncio.create_task(_crew.run(topic=topic, model=model, ws_send=ws_send))

        async def _watch_disconnect() -> None:
            try:
                await ws.receive()
            except WebSocketDisconnect:
                pass

        watcher = asyncio.create_task(_watch_disconnect())
        done, pending = await asyncio.wait(
            {task, watcher}, return_when=asyncio.FIRST_COMPLETED
        )
        for t in pending:
            t.cancel()
    except WebSocketDisconnect:
        pass


@app.post("/crew/approve")
async def crew_approve(req: CrewApproveRequest) -> JSONResponse:
    # Research gate was removed — crew auto-advances after the researcher finishes.
    return JSONResponse(
        {"error": "Research approval gate removed; crew proceeds automatically after research."},
        status_code=410,
    )


@app.post("/crew/publish")
async def crew_publish(req: CrewApproveRequest) -> dict:
    ok = _crew.approve(req.run_id, "publish", req.approved)
    return {"ok": ok, "run_id": req.run_id, "approved": req.approved}


@app.get("/crew/{run_id}")
async def crew_state(run_id: str) -> dict:
    state = _crew.get_run(run_id)
    if state is None:
        return JSONResponse({"error": "not found"}, status_code=404)
    return state

"""
crew.py — ARIA Two-Agent Research Crew

Researcher agent (web_search, web_fetch, rate_source, get_best_sources)
  → typed ResearchReport handoff → human approval
Writer+Editor agent (write_essay, recall_writing_feedback, log_writing_feedback)
  → Article → human approval before publish

Each agent gets a fresh ToolGate restricted to its own tool subset.
"""

from __future__ import annotations

import asyncio
import re
import uuid
from dataclasses import dataclass, asdict, field
from typing import Callable, Awaitable

import tools as _tools
from tool_gate import SPECS, AuditLog, Spec, ToolGate
from tools import AUDIT_LOG, DATA_DIR
from agent import run_agent_turn, DEFAULT_MODEL, _extract_image_urls_from_observation

# ── Typed handoff objects ─────────────────────────────────────────────────────

@dataclass
class TokenUsage:
    prompt: int = 0
    completion: int = 0

    @property
    def total(self) -> int:
        return self.prompt + self.completion

    def __str__(self) -> str:
        return f"prompt {self.prompt} | completion {self.completion} | total {self.total}"

    def add(self, raw: dict) -> None:
        self.prompt += raw.get("prompt", 0)
        self.completion += raw.get("completion", 0)

    def as_dict(self) -> dict:
        return {"prompt": self.prompt, "completion": self.completion, "total": self.total}


@dataclass
class ResearchReport:
    run_id: str
    topic: str
    claims: list[str]
    sources: list[dict]   # [{title, url}]
    images: list[str]     # image URLs harvested from web_fetch results
    raw_summary: str
    tokens: TokenUsage
    status: str = "pending_approval"


@dataclass
class Article:
    run_id: str
    headline: str
    body: str
    sources: list[str]
    tokens: TokenUsage
    crew_tokens: TokenUsage
    status: str = "pending_approval"


# ── Per-agent tool subsets ────────────────────────────────────────────────────

_RESEARCHER_TOOLS = {"web_search", "web_fetch", "rate_source", "get_best_sources"}
_WRITER_TOOLS     = {"write_essay", "recall_writing_feedback", "log_writing_feedback"}

_RESEARCHER_SPECS = {k: v for k, v in SPECS.items() if k in _RESEARCHER_TOOLS}
_WRITER_SPECS     = {k: v for k, v in SPECS.items() if k in _WRITER_TOOLS}


def _make_gate(specs: dict, audit_host: str) -> ToolGate:
    return ToolGate(
        confirm=None,   # crew agents don't prompt; web writes are researcher-only and all denied
        specs=specs,
        audit=AuditLog(AUDIT_LOG, host=audit_host),
    )


# ── System prompts ────────────────────────────────────────────────────────────

_TODAY = __import__("datetime").date.today().isoformat()

_RESEARCHER_SYSTEM = f"""You are a Research Scout for ARIA, an agentic news intelligence system.
Today is {_TODAY}.

Your sole job: research a given topic thoroughly and produce a structured report.

TOOLS available to you:
- web_search(query, num_results, mode): search DuckDuckGo for news and articles
- web_fetch(url): read the full text of an article
- get_best_sources(topic_tag): retrieve the highest-rated sources from memory
- rate_source(source_name, quality, reason, topic_tag): rate a source after reading it

REACT FORMAT — always use this exact format:
THOUGHT: <your reasoning>
ACTION: <tool_name>
ACTION_INPUT: {{"key": "value"}}
OBSERVATION: (filled by system)

...repeat as needed...

FINAL_ANSWER: <your structured research report>

Your FINAL_ANSWER MUST follow this exact structure:
## Claims
- <claim 1> (source: <URL>)
- <claim 2> (source: <URL>)
...

## Sources
- <source name> | <URL> | quality: <1-5>
...

## Summary
<2-3 paragraph summary of findings>

Cite every claim. If you cannot find reliable sources, say so honestly."""


_WRITER_SYSTEM = f"""You are a Writer and Editor for ARIA, an agentic news intelligence system.
Today is {_TODAY}.

You will receive a structured Research Report. Your job: write a polished, well-sourced article.

TOOLS available to you:
- write_essay(topic, thesis, key_arguments, evidence, counterargument, style): generate essay scaffold
- recall_writing_feedback(component): retrieve past feedback from memory
- log_writing_feedback(component, feedback, sentiment, content_snippet, topic_tag): save feedback

REACT FORMAT — always use this exact format:
THOUGHT: <your reasoning>
ACTION: <tool_name>
ACTION_INPUT: {{"key": "value"}}
OBSERVATION: (filled by system)

...repeat as needed...

FINAL_ANSWER: <your complete article>

Your FINAL_ANSWER must include:
1. A compelling headline
2. The full article body (use the write_essay scaffold as a base, then expand it)
3. A sources section

Write for a general educated audience. Be accurate, cite sources, avoid speculation."""


# ── Report parsing helpers ────────────────────────────────────────────────────

def _parse_research_report(text: str, topic: str, run_id: str, tokens: TokenUsage,
                            images: list[str]) -> ResearchReport:
    claims, sources = [], []

    claims_m = re.search(r"##\s*Claims\s*\n(.*?)(?=##|\Z)", text, re.DOTALL | re.IGNORECASE)
    if claims_m:
        for line in claims_m.group(1).strip().splitlines():
            line = line.strip().lstrip("- •*").strip()
            if line:
                claims.append(line)

    sources_m = re.search(r"##\s*Sources\s*\n(.*?)(?=##|\Z)", text, re.DOTALL | re.IGNORECASE)
    if sources_m:
        for line in sources_m.group(1).strip().splitlines():
            line = line.strip().lstrip("- •*").strip()
            if not line:
                continue
            parts = [p.strip() for p in line.split("|")]
            sources.append({
                "title": parts[0] if parts else line,
                "url": parts[1] if len(parts) > 1 else "",
                "quality": parts[2] if len(parts) > 2 else "",
            })

    return ResearchReport(
        run_id=run_id, topic=topic, claims=claims, sources=sources,
        images=images, raw_summary=text, tokens=tokens,
    )


def _parse_article(text: str, run_id: str, tokens: TokenUsage,
                   crew_tokens: TokenUsage) -> Article:
    headline_m = re.search(r"^#\s+(.+)", text, re.MULTILINE)
    headline = headline_m.group(1).strip() if headline_m else text.splitlines()[0][:120]

    sources_m = re.search(r"(?:##\s*Sources?|##\s*References?)\s*\n(.*?)(?=##|\Z)", text,
                          re.DOTALL | re.IGNORECASE)
    sources = []
    if sources_m:
        for line in sources_m.group(1).strip().splitlines():
            line = line.strip().lstrip("- •*0123456789.").strip()
            if line:
                sources.append(line)

    return Article(
        run_id=run_id, headline=headline, body=text,
        sources=sources, tokens=tokens, crew_tokens=crew_tokens,
    )


# ── Crew orchestrator ─────────────────────────────────────────────────────────

class ResearchCrew:
    """
    Runs the two-agent crew. Use one instance per server process.
    Call `approve(run_id, stage, approved)` from HTTP handlers to unblock
    the waiting agent.
    """

    def __init__(self):
        self._runs: dict[str, dict] = {}                  # run_id → state
        self._events: dict[str, asyncio.Event] = {}       # run_id:stage → event
        self._decisions: dict[str, bool] = {}             # run_id:stage → approved

    # ── Public API ────────────────────────────────────────────────────────────

    def get_run(self, run_id: str) -> dict | None:
        return self._runs.get(run_id)

    def approve(self, run_id: str, stage: str, approved: bool) -> bool:
        key = f"{run_id}:{stage}"
        self._decisions[key] = approved
        event = self._events.get(key)
        if event:
            event.set()
            return True
        return False

    async def run(
        self,
        topic: str,
        model: str = DEFAULT_MODEL,
        ws_send: Callable[[dict], Awaitable[None]] | None = None,
    ) -> Article | None:
        run_id = str(uuid.uuid4())[:8]
        self._runs[run_id] = {"status": "starting", "topic": topic}

        async def send(msg: dict) -> None:
            msg["run_id"] = run_id
            if ws_send:
                await ws_send(msg)

        try:
            # ── Phase 1: Researcher ───────────────────────────────────────────
            self._runs[run_id]["status"] = "researching"
            await send({"type": "crew_step", "agent": "researcher", "status": "running",
                        "topic": topic})

            report = await self._run_researcher(run_id, topic, model, send)
            self._runs[run_id]["report"] = {**asdict(report), "tokens": report.tokens.as_dict()}

            await send({
                "type": "crew_step", "agent": "researcher", "status": "needs_approval",
                "report": {**asdict(report), "tokens": report.tokens.as_dict()},
            })

            # Wait for human approval of research
            approved = await self._wait_for_approval(run_id, "research")
            if not approved:
                self._runs[run_id]["status"] = "rejected"
                await send({"type": "crew_step", "agent": "researcher", "status": "rejected"})
                return None

            # ── Phase 2: Writer+Editor ────────────────────────────────────────
            self._runs[run_id]["status"] = "writing"
            await send({"type": "crew_step", "agent": "writer", "status": "running"})

            article = await self._run_writer(run_id, report, model, send)
            self._runs[run_id]["article"] = {
                **asdict(article),
                "tokens": article.tokens.as_dict(),
                "crew_tokens": article.crew_tokens.as_dict(),
            }

            await send({
                "type": "crew_step", "agent": "writer", "status": "needs_approval",
                "article": {**asdict(article),
                            "tokens": article.tokens.as_dict(),
                            "crew_tokens": article.crew_tokens.as_dict()},
            })

            # Wait for human publish approval
            approved = await self._wait_for_approval(run_id, "publish")
            status = "approved" if approved else "rejected"
            article.status = status
            self._runs[run_id]["status"] = status
            await send({"type": "crew_step", "agent": "writer", "status": status})
            return article

        except Exception as e:
            self._runs[run_id]["status"] = "error"
            await send({"type": "error", "text": str(e)})
            return None

    # ── Internal ──────────────────────────────────────────────────────────────

    async def _wait_for_approval(self, run_id: str, stage: str, timeout: float = 300.0) -> bool:
        key = f"{run_id}:{stage}"
        # Approval may have arrived before we registered the event (early-POST race)
        if key in self._decisions:
            return self._decisions.pop(key)
        event = asyncio.Event()
        self._events[key] = event
        try:
            await asyncio.wait_for(event.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            return False
        finally:
            self._events.pop(key, None)
        return self._decisions.pop(key, False)

    async def _run_researcher(self, run_id: str, topic: str, model: str,
                               send: Callable) -> ResearchReport:
        gate = _make_gate(_RESEARCHER_SPECS, f"crew-researcher-{run_id}")
        conversation = [{"role": "system", "content": _RESEARCHER_SYSTEM}]
        images_seen: list[str] = []
        loop = asyncio.get_event_loop()

        def step_cb(msg: dict) -> None:
            msg["agent"] = "researcher"
            loop.call_soon_threadsafe(
                lambda m=msg: asyncio.ensure_future(_send_nowait(send, m))
            )
            if msg.get("type") == "tool_result":
                images_seen.extend(msg.get("images", []))

        _, _, raw_tokens = await loop.run_in_executor(
            None, run_agent_turn,
            f"Research this topic thoroughly and produce a structured report:\n\n{topic}",
            conversation, model, gate, False, step_cb, _RESEARCHER_SYSTEM,
        )

        tokens = TokenUsage()
        tokens.add(raw_tokens)
        raw_summary = conversation[-1]["content"] if len(conversation) > 1 else ""
        return _parse_research_report(raw_summary, topic, run_id, tokens, list(dict.fromkeys(images_seen))[:12])

    async def _run_writer(self, run_id: str, report: ResearchReport, model: str,
                           send: Callable) -> Article:
        gate = _make_gate(_WRITER_SPECS, f"crew-writer-{run_id}")
        conversation = [{"role": "system", "content": _WRITER_SYSTEM}]
        loop = asyncio.get_event_loop()

        def step_cb(msg: dict) -> None:
            msg["agent"] = "writer"
            loop.call_soon_threadsafe(
                lambda m=msg: asyncio.ensure_future(_send_nowait(send, m))
            )

        research_input = (
            f"Write a polished article based on the following research report:\n\n"
            f"TOPIC: {report.topic}\n\n"
            f"CLAIMS:\n" + "\n".join(f"- {c}" for c in report.claims) + "\n\n"
            f"SOURCES:\n" + "\n".join(
                f"- {s['title']} | {s['url']}" for s in report.sources
            ) + "\n\n"
            f"FULL RESEARCH:\n{report.raw_summary}"
        )

        _, _, raw_tokens = await loop.run_in_executor(
            None, run_agent_turn,
            research_input, conversation, model, gate, False, step_cb, _WRITER_SYSTEM,
        )

        tokens = TokenUsage()
        tokens.add(raw_tokens)
        crew_tokens = TokenUsage(
            prompt=report.tokens.prompt + tokens.prompt,
            completion=report.tokens.completion + tokens.completion,
        )
        body = conversation[-1]["content"] if len(conversation) > 1 else ""
        return _parse_article(body, run_id, tokens, crew_tokens)


async def _send_nowait(send, msg):
    try:
        await send(msg)
    except Exception:
        pass

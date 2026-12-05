"""
crew.py — ARIA Three-Agent Research Crew with VLM Visual Handoff

Researcher  (text-only, web tools)
  → ResearchReport — typed handoff carrying text claims AND harvested image URLs
Writer      (VLM — sees the images, drafts the article)
  → Article — another typed handoff
FactChecker (VLM — re-sees the same images, counter-checks claims)
  → ValidationReport → human publish gate

Visual handoff path:
  web_fetch scrapes image URLs  →  ResearchReport.images  →
  _fetch_images_as_b64() downloads them  →  passed as base64 to Writer / FactChecker
  via run_agent_turn(images=…)  →  ollama_chat injects them into the last user message.

Each agent runs a different Ollama model (see RESEARCHER_MODEL / WRITER_MODEL /
CHECKER_MODEL) and gets a fresh ToolGate restricted to its own tool subset.
"""

from __future__ import annotations

import asyncio
import base64
import datetime
import re
import urllib.request
import uuid
from dataclasses import dataclass, asdict, field
from typing import Callable, Awaitable

import tools as _tools
from tool_gate import SPECS, AuditLog, Spec, ToolGate
from tools import AUDIT_LOG, DATA_DIR
from agent import run_agent_turn, DEFAULT_MODEL, _extract_image_urls_from_observation

# ── Per-agent model assignment ────────────────────────────────────────────────
# Swap these once you have the models pulled (`./run.sh pull-vlm`).
# Researcher is text-only; Writer + FactChecker are VLMs that visually process
# the images harvested during research (the typed visual handoff).
RESEARCHER_MODEL: str = DEFAULT_MODEL    # text-only ReAct agent
WRITER_MODEL:     str = "llava:7b"       # VLM: sees harvested images when drafting
CHECKER_MODEL:    str = "moondream"      # VLM: visually verifies claims

# Short human-readable labels shown in the frontend pipeline cards
_MODEL_LABELS: dict[str, str] = {
    DEFAULT_MODEL:               "SEA-LION 2B",
    "llava:7b":                  "LLaVA 7B 👁",
    "llava:13b":                 "LLaVA 13B 👁",
    "llava-llama3":              "LLaVA-Llama3 👁",
    "moondream":                 "Moondream 👁",
    "minicpm-v":                 "MiniCPM-V 👁",
    "deepseek-vl2:1b":           "DeepSeek-VL2 1B 👁",
    "deepseek-vl2:3b":           "DeepSeek-VL2 3B 👁",
    "glm4v:9b":                  "GLM-4V 9B 👁",
}

def _model_label(model: str) -> str:
    if model in _MODEL_LABELS:
        return _MODEL_LABELS[model]
    # Derive a readable name from the model string as fallback
    base = model.split("/")[-1]            # strip namespace
    name, _, tag = base.partition(":")
    return f"{name} {tag}" if tag else name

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


@dataclass
class ValidationReport:
    run_id: str
    verdicts: list[dict]  # [{claim, verdict, evidence}]  verdict = verified|uncertain|disputed
    overall: str          # "passes" | "has_issues" | "disputed"
    tokens: TokenUsage
    status: str = "done"


# ── Per-agent tool subsets ────────────────────────────────────────────────────

_RESEARCHER_TOOLS = {"web_search", "web_fetch", "rate_source", "get_best_sources"}
_WRITER_TOOLS     = {"write_essay", "recall_writing_feedback", "log_writing_feedback"}
_CHECKER_TOOLS    = {"web_search", "web_fetch"}

_RESEARCHER_SPECS = {k: v for k, v in SPECS.items() if k in _RESEARCHER_TOOLS}
_WRITER_SPECS     = {k: v for k, v in SPECS.items() if k in _WRITER_TOOLS}
_CHECKER_SPECS    = {k: v for k, v in SPECS.items() if k in _CHECKER_TOOLS}


def _fetch_images_as_b64(urls: list[str], max_images: int = 4) -> list[str]:
    """Download up to max_images image URLs and return raw base64 strings for Ollama VLM.

    Uses tools._SAFE_OPENER so SSRF IP-blocking and egress-proxy routing apply.
    Note: not routed through ToolGate, so no audit log entry is written.
    """
    result: list[str] = []
    for url in urls[:max_images]:
        try:
            _tools._check_scheme_and_port(url)  # match web_fetch defence-in-depth
            req = urllib.request.Request(url, headers={"User-Agent": "ARIA-VLM/1.0"})
            with _tools._SAFE_OPENER.open(req, timeout=5) as resp:
                result.append(base64.b64encode(resp.read(_tools._MAX_BYTES)).decode())
        except Exception:
            continue
    return result


def _make_gate(specs: dict, audit_host: str) -> ToolGate:
    return ToolGate(
        confirm=None,   # crew agents don't prompt; web writes are researcher-only and all denied
        specs=specs,
        audit=AuditLog(AUDIT_LOG, host=audit_host),
    )


# ── System prompts ────────────────────────────────────────────────────────────
# Functions so the date is fresh on every crew run, not frozen at import time.

def _today() -> str:
    return datetime.date.today().isoformat()


def _researcher_system() -> str:
    return f"""You are a Research Scout for ARIA, an agentic news intelligence system.
Today is {_today()}.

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


def _checker_system() -> str:
    return f"""You are a Fact-Checker for ARIA, an agentic news intelligence system.
Today is {_today()}.

You will receive a draft article. Your job: counter-check 3–5 key factual claims by doing fresh web searches.

TOOLS available to you:
- web_search(query, num_results, mode): search DuckDuckGo for information
- web_fetch(url): read a source article to verify specific details

REACT FORMAT — always use this exact format:
THOUGHT: <your reasoning>
ACTION: <tool_name>
ACTION_INPUT: {{"key": "value"}}
OBSERVATION: (filled by system)

...repeat for each claim to check...

FINAL_ANSWER: <structured validation report>

Your FINAL_ANSWER MUST follow this exact structure:
## Verdicts
- CLAIM: <exact claim from article>
  VERDICT: verified
  EVIDENCE: <1-2 sentences of supporting evidence with source URL>
- CLAIM: <next claim>
  VERDICT: uncertain
  EVIDENCE: <why you couldn't confirm>
- CLAIM: <another claim>
  VERDICT: disputed
  EVIDENCE: <1-2 sentences of contradicting evidence with source URL>

## Overall
passes

(Replace "passes" with "has_issues" if 1-2 claims are disputed, or "disputed" if most claims are disputed.)

Only check factual, verifiable claims — skip opinions and predictions."""


def _writer_system() -> str:
    return f"""You are a Writer and Editor for ARIA, an agentic news intelligence system.
Today is {_today()}.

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

def _parse_section(text: str, heading: str) -> str:
    """Return the body of a ## Heading section, or '' if not found."""
    m = re.search(
        rf"##\s*{re.escape(heading)}\s*\n(.*?)(?=##|\Z)",
        text, re.DOTALL | re.IGNORECASE,
    )
    return m.group(1).strip() if m else ""


def _parse_research_report(text: str, topic: str, run_id: str, tokens: TokenUsage,
                            images: list[str]) -> ResearchReport:
    claims, sources = [], []

    for line in _parse_section(text, "Claims").splitlines():
        line = line.strip().lstrip("- •*").strip()
        if line:
            claims.append(line)

    for line in _parse_section(text, "Sources").splitlines():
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
    headline = headline_m.group(1).strip() if headline_m else (text.splitlines()[0][:120] if text.strip() else "Untitled")

    raw_sources = (_parse_section(text, "Sources") or _parse_section(text, "Source")
                   or _parse_section(text, "References"))
    sources = []
    for line in raw_sources.splitlines():
        line = line.strip().lstrip("- •*0123456789.").strip()
        if line:
            sources.append(line)

    return Article(
        run_id=run_id, headline=headline, body=text,
        sources=sources, tokens=tokens, crew_tokens=crew_tokens,
    )


def _parse_validation_report(text: str, run_id: str, tokens: TokenUsage) -> ValidationReport:
    verdicts = []

    verdicts_raw = _parse_section(text, "Verdicts")
    if verdicts_raw:
        for block in re.split(r"(?=[-*•]\s*CLAIM:)", verdicts_raw, flags=re.IGNORECASE):
            block = block.strip()
            if not block:
                continue
            claim_m   = re.search(r"CLAIM:\s*(.+?)(?=VERDICT:|$)", block, re.DOTALL | re.IGNORECASE)
            verdict_m = re.search(r"VERDICT:\s*(verified|uncertain|disputed)", block, re.IGNORECASE)
            evid_m    = re.search(r"EVIDENCE:\s*(.+?)(?=[-*•]\s*CLAIM:|$)", block, re.DOTALL | re.IGNORECASE)
            if claim_m:
                verdicts.append({
                    "claim":    claim_m.group(1).strip(),
                    "verdict":  verdict_m.group(1).lower() if verdict_m else "uncertain",
                    "evidence": evid_m.group(1).strip() if evid_m else "",
                })

    overall = "passes"
    overall_raw = _parse_section(text, "Overall").lower()
    if overall_raw:
        if "disputed" in overall_raw:
            overall = "disputed"
        elif "has_issues" in overall_raw or "has issues" in overall_raw:
            overall = "has_issues"

    if not verdicts:
        overall = "uncertain"

    return ValidationReport(run_id=run_id, verdicts=verdicts, overall=overall, tokens=tokens)


# ── Crew orchestrator ─────────────────────────────────────────────────────────

class ResearchCrew:
    """
    Three-agent research crew with typed VLM visual handoffs.

    Model assignment:
      Researcher  — RESEARCHER_MODEL (text-only)
      Writer      — WRITER_MODEL     (VLM: receives harvested images)
      FactChecker — CHECKER_MODEL    (VLM: receives same images for visual verification)

    Override models per-instance for A/B testing or when swapping VLMs.
    """

    def __init__(
        self,
        researcher_model: str = RESEARCHER_MODEL,
        writer_model:     str = WRITER_MODEL,
        checker_model:    str = CHECKER_MODEL,
    ):
        self._researcher_model = researcher_model
        self._writer_model     = writer_model
        self._checker_model    = checker_model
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
        model: str = DEFAULT_MODEL,   # overrides researcher model; use constructor for VLMs
        run_id: str = "",             # caller may supply so POST /crew/run can return it
        ws_send: Callable[[dict], Awaitable[None]] | None = None,
    ) -> Article | None:
        if not run_id:
            run_id = str(uuid.uuid4())[:8]
        # Caller's model= selects the researcher's LLM; fall back to per-instance default.
        researcher_model = model if model != DEFAULT_MODEL else self._researcher_model
        self._runs[run_id] = {"status": "starting", "topic": topic}

        async def send(msg: dict) -> None:
            msg["run_id"] = run_id
            if ws_send:
                await ws_send(msg)

        try:
            # ── Phase 1: Researcher (text-only) ──────────────────────────────
            self._runs[run_id]["status"] = "researching"
            await send({
                "type": "crew_step", "agent": "researcher", "status": "running",
                "topic": topic, "model_label": _model_label(researcher_model),
            })

            report = await self._run_researcher(run_id, topic, send, researcher_model)
            self._runs[run_id]["report"] = {**asdict(report), "tokens": report.tokens.as_dict()}

            await send({
                "type": "crew_step", "agent": "researcher", "status": "done",
                "model_label": _model_label(researcher_model),
                "report": {**asdict(report), "tokens": report.tokens.as_dict()},
                "tokens": report.tokens.as_dict(),
            })

            # ── Phase 2: Writer (VLM — receives typed visual handoff) ─────────
            # Download the image URLs the researcher harvested; pass as b64 to the VLM.
            img_b64 = await asyncio.get_running_loop().run_in_executor(
                None, _fetch_images_as_b64, report.images
            )
            self._runs[run_id]["status"] = "writing"
            await send({
                "type": "crew_step", "agent": "writer", "status": "running",
                "model_label": _model_label(self._writer_model),
                "image_count": len(img_b64),
            })

            article = await self._run_writer(run_id, report, img_b64, send)
            # _runs["article"] written below after full_crew is computed (Fix 6: TOCTOU)

            # ── Phase 3: FactChecker (VLM — same visual context) ─────────────
            self._runs[run_id]["status"] = "checking"
            await send({
                "type": "crew_step", "agent": "factchecker", "status": "running",
                "model_label": _model_label(self._checker_model),
                "image_count": len(img_b64),
            })

            validation = await self._run_checker(run_id, article, img_b64, send)
            self._runs[run_id]["validation"] = {
                **asdict(validation), "tokens": validation.tokens.as_dict()
            }
            await send({
                "type": "crew_step", "agent": "factchecker", "status": "done",
                "model_label": _model_label(self._checker_model),
                "tokens": validation.tokens.as_dict(),
            })

            full_crew = TokenUsage(
                prompt=report.tokens.prompt + article.tokens.prompt + validation.tokens.prompt,
                completion=report.tokens.completion + article.tokens.completion + validation.tokens.completion,
            )
            # Write article into _runs once, with the complete 3-agent total (no TOCTOU window)
            article.crew_tokens = full_crew
            self._runs[run_id]["article"] = {
                **asdict(article),
                "tokens": article.tokens.as_dict(),
                "crew_tokens": full_crew.as_dict(),
            }

            await send({
                "type": "crew_step", "agent": "writer", "status": "needs_approval",
                "model_label": _model_label(self._writer_model),
                "article": {**asdict(article),
                            "tokens": article.tokens.as_dict(),
                            "crew_tokens": full_crew.as_dict()},
                "validation": {**asdict(validation), "tokens": validation.tokens.as_dict()},
                "tokens": article.tokens.as_dict(),
            })

            approved = await self._wait_for_approval(run_id, "publish")
            status = "approved" if approved else "rejected"
            article.status = status
            self._runs[run_id]["status"] = status
            await send({"type": "crew_step", "agent": "writer", "status": status})
            asyncio.get_running_loop().call_later(600, lambda: (
                self._runs.pop(run_id, None),
                self._decisions.pop(f"{run_id}:publish", None),
            ))
            return article

        except BaseException as e:
            self._runs[run_id]["status"] = "error"
            await send({"type": "error", "text": str(e)})
            asyncio.get_running_loop().call_later(600, lambda: (
                self._runs.pop(run_id, None),
                self._decisions.pop(f"{run_id}:publish", None),
            ))
            if isinstance(e, asyncio.CancelledError):
                raise
            return None

    # ── Internal ──────────────────────────────────────────────────────────────

    async def _wait_for_approval(self, run_id: str, stage: str, timeout: float = 300.0) -> bool:
        key = f"{run_id}:{stage}"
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

    async def _run_researcher(self, run_id: str, topic: str, send: Callable,
                               model: str | None = None) -> ResearchReport:
        gate = _make_gate(_RESEARCHER_SPECS, f"crew-researcher-{run_id}")
        system = _researcher_system()
        conversation = [{"role": "system", "content": system}]
        images_seen: list[str] = []
        loop = asyncio.get_running_loop()
        researcher_model = model or self._researcher_model

        def step_cb(msg: dict) -> None:
            msg["agent"] = "researcher"
            loop.call_soon_threadsafe(
                lambda m=msg: asyncio.ensure_future(_send_nowait(send, m))
            )
            if msg.get("type") == "tool_result":
                images_seen.extend(msg.get("images", []))

        # Researcher is text-only — no images= argument
        _, _, raw_tokens = await loop.run_in_executor(
            None, run_agent_turn,
            f"Research this topic thoroughly and produce a structured report:\n\n{topic}",
            conversation, researcher_model, gate, False, step_cb, system,
        )

        tokens = TokenUsage()
        tokens.add(raw_tokens)
        raw_summary = conversation[-1]["content"] if len(conversation) > 1 else ""
        return _parse_research_report(
            raw_summary, topic, run_id, tokens,
            list(dict.fromkeys(images_seen))[:12],
        )

    async def _run_writer(self, run_id: str, report: ResearchReport,
                          img_b64: list[str], send: Callable) -> Article:
        """VLM writer — receives the researcher's typed handoff including visual context."""
        gate = _make_gate(_WRITER_SPECS, f"crew-writer-{run_id}")
        system = _writer_system()
        conversation = [{"role": "system", "content": system}]
        loop = asyncio.get_running_loop()

        def step_cb(msg: dict) -> None:
            msg["agent"] = "writer"
            loop.call_soon_threadsafe(
                lambda m=msg: asyncio.ensure_future(_send_nowait(send, m))
            )

        visual_note = (
            f"\n\nVISUAL CONTEXT: {len(img_b64)} image(s) from the research pages are "
            f"attached. Use them to add visual accuracy and vivid detail to the article."
            if img_b64 else ""
        )

        research_input = (
            f"Write a polished article based on the following research report:{visual_note}\n\n"
            f"TOPIC: {report.topic}\n\n"
            f"CLAIMS:\n" + "\n".join(f"- {c}" for c in report.claims) + "\n\n"
            f"SOURCES:\n" + "\n".join(
                f"- {s['title']} | {s['url']}" for s in report.sources
            ) + "\n\n"
            f"FULL RESEARCH:\n{report.raw_summary}"
        )

        # Pass base64 images — the VLM will see them on the first LLM call
        _, _, raw_tokens = await loop.run_in_executor(
            None, run_agent_turn,
            research_input, conversation, self._writer_model,
            gate, False, step_cb, system, img_b64 or None,
        )

        tokens = TokenUsage()
        tokens.add(raw_tokens)
        crew_tokens = TokenUsage(
            prompt=report.tokens.prompt + tokens.prompt,
            completion=report.tokens.completion + tokens.completion,
        )
        body = conversation[-1]["content"] if len(conversation) > 1 else ""
        return _parse_article(body, run_id, tokens, crew_tokens)

    async def _run_checker(self, run_id: str, article: Article,
                           img_b64: list[str], send: Callable) -> ValidationReport:
        """VLM fact-checker — receives the same visual context as the writer for cross-verification."""
        gate = _make_gate(_CHECKER_SPECS, f"crew-checker-{run_id}")
        system = _checker_system()
        conversation = [{"role": "system", "content": system}]
        loop = asyncio.get_running_loop()

        def step_cb(msg: dict) -> None:
            msg["agent"] = "factchecker"
            loop.call_soon_threadsafe(
                lambda m=msg: asyncio.ensure_future(_send_nowait(send, m))
            )

        visual_note = (
            f"\n\nVISUAL CONTEXT: {len(img_b64)} image(s) from the research pages are attached."
            f" Use them to visually verify any claims about images, charts, or screenshots."
            if img_b64 else ""
        )

        checker_input = (
            f"Fact-check the following article. Verify 3–5 key factual claims.{visual_note}\n\n"
            f"HEADLINE: {article.headline}\n\n"
            f"ARTICLE:\n{article.body[:3000]}\n\n"
            f"SOURCES CITED:\n" + "\n".join(f"- {s}" for s in article.sources[:5])
        )

        _, _, raw_tokens = await loop.run_in_executor(
            None, run_agent_turn,
            checker_input, conversation, self._checker_model,
            gate, False, step_cb, system, img_b64 or None,
        )

        tokens = TokenUsage()
        tokens.add(raw_tokens)
        result = conversation[-1]["content"] if len(conversation) > 1 else ""
        return _parse_validation_report(result, run_id, tokens)


async def _send_nowait(send, msg):
    try:
        await send(msg)
    except Exception:
        pass

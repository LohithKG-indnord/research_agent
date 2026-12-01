"""Web app: serves the page in public/ and the agent's API on http://localhost:PORT (default 3000)."""
import agent.env  # noqa: F401 - loads .env before anything reads the environment

import asyncio
import json
import os
import re
import traceback
from contextlib import asynccontextmanager
from pathlib import Path

import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import Response, StreamingResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from agent.capacity import buying_capacity
from agent.chat import chat, chat_companies
from agent.db import sync_db
from agent.discover import find_companies
from agent.llm import ready as llm_ready
from agent.export import xlsx
from agent.profile import company_profile, profile_docx
from agent.people import _lock as lead_lock
from agent.people import MAX_PEOPLE, apply_notes, case_study, forget, hide_company, growth_plan, enrich_company, mark_outreach, people_providers, review_company, rewrite_message, save_lead
from agent.pipeline import LEADS_DIR, run_agent
from agent.privacy import retention_days, sweep
from agent.roles import buying_roles
from agent.util import to_json
from agent.web import engine_of, use_engine

PORT = int(os.environ.get("PORT") or 3000)
PUBLIC = Path(__file__).resolve().parent / "public"
ASSETS = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"), "/styles.css": ("styles.css", "text/css")}
# Host names this server answers to. Inside the platform, set ALLOWED_HOSTS to its internal host name(s), comma-separated.
HOSTS = {"localhost", "127.0.0.1", *(h.strip().lower() for h in os.environ.get("ALLOWED_HOSTS", "").split(",") if h.strip())}
# Who may show this page in a frame: nobody by default; FRAME_ANCESTORS lists the platform's origin(s) when it is embedded.
FRAME_ANCESTORS = os.environ.get("FRAME_ANCESTORS", "").strip() or "'none'"
# The PDF report's one inline script (window.print on load) is allowed by its hash; nothing else inline runs.
CSP = ("default-src 'self'; script-src 'self' 'sha256-W1wZHabYxelUn4otPMd8xQZM9849Adys575EL+fD6Vw='; "
       "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; "
       f"connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors {FRAME_ANCESTORS}")
HEADERS = {"Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
           **({"X-Frame-Options": "DENY"} if FRAME_ANCESTORS == "'none'" else {})}


def reply(status, body):
    return Response(to_json(body), status_code=status, media_type="application/json", headers={"Cache-Control": "no-store"})


@asynccontextmanager
async def lifespan(_app):
    synced = await asyncio.to_thread(sync_db, LEADS_DIR)
    print(f"Database leads/leads.db: {synced} runs in sync")
    print(f"Account Fit Agent running at http://localhost:{PORT}", flush=True)
    cleaner = asyncio.create_task(retention_loop())
    yield
    cleaner.cancel()


async def retention_loop():
    """GDPR storage limitation: delete leads past RETENTION_DAYS now and once a day while the server runs."""
    while True:
        try:
            async with lead_lock():  # never at the same time as a click that edits the same files
                removed = await asyncio.to_thread(sweep, LEADS_DIR)
            if removed:
                print(f"Retention: deleted {removed} lead(s) older than {retention_days()} days", flush=True)
        except Exception as e:  # noqa: BLE001 - a failed sweep is retried tomorrow; it must not stop the server
            print(f"Retention sweep failed: {e}", flush=True)
        await asyncio.sleep(86_400)


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def local_only(request: Request, call_next):
    # Results hold people's contact details and runs cost money, so other websites must not reach this server through the browser.
    host = re.sub(r":\d+$", "", request.headers.get("host", "").lower())
    response = reply(403, {"error": "Forbidden"}) if host not in HOSTS else await call_next(request)
    response.headers.update(HEADERS)
    return response


@app.exception_handler(StarletteHTTPException)
async def not_found(_request, _exc):
    return reply(404, {"error": "Not found"})


def asset(path):
    file, kind = ASSETS[path]
    # no-cache: the browser re-checks every load, so it never runs an old app.js after an update
    return Response((PUBLIC / file).read_bytes(), media_type=f"{kind}; charset=utf-8", headers={"Cache-Control": "no-cache"})


@app.get("/")
async def index():
    return asset("/")


@app.get("/app.js")
async def app_js():
    return asset("/app.js")


@app.get("/styles.css")
async def styles():
    return asset("/styles.css")


@app.get("/api/health")
async def health():
    return reply(200, {"ok": True})


@app.get("/api/config")
async def config():
    return reply(200, {"product": os.environ.get("PRODUCT_DESCRIPTION", ""), "criteria": os.environ.get("IDEAL_CUSTOMER", ""),
                       "ready": llm_ready(), "people": people_providers(), "max_people": MAX_PEOPLE,
                       "engines": {"normal": bool(os.environ.get("EXA_API_KEY")), "deep": bool(os.environ.get("PARALLEL_API_KEY"))}})


@app.get("/api/latest")
async def latest():
    try:
        result = json.loads((LEADS_DIR / "leads.json").read_text(encoding="utf-8"))
        for company in (result or {}).get("companies") or []:  # older results predate the estimate
            company.setdefault("buying_capacity", buying_capacity(company.get("financials"), company.get("willingness_to_buy")))
        return reply(200, result)
    except (OSError, ValueError):
        return reply(200, None)


async def read_json(request, limit=50_000):
    """The request's JSON object, or an error response."""
    if not re.match(r"^application/json\b", request.headers.get("content-type", "")):
        return None, reply(415, {"error": "Send JSON."})
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > limit * 4:  # refused before reading: a UTF-8 character is at most 4 bytes
        return None, reply(413, {"error": "Too large."})
    raw = await request.body()
    if len(raw.decode("utf-8", "replace")) > limit:
        return None, reply(413, {"error": "Too large."})
    try:
        body = json.loads(raw)
    except ValueError:
        return None, reply(400, {"error": "Invalid JSON"})
    return (body if isinstance(body, dict) else {}), None


SEARCHES = {"/api/case-study", "/api/discover", "/api/chat"}  # actions that search the web
ACTIONS = {"/api/review": review_company, "/api/people": enrich_company, "/api/save-lead": save_lead, "/api/message": rewrite_message, "/api/outreach": mark_outreach, "/api/notes": apply_notes, "/api/case-study": case_study, "/api/growth": growth_plan, "/api/discover": find_companies, "/api/chat": chat, "/api/chat/companies": chat_companies, "/api/forget": forget, "/api/hide": hide_company, "/api/buying-roles": buying_roles}


@app.post("/api/review")
@app.post("/api/people")
@app.post("/api/save-lead")
@app.post("/api/message")
@app.post("/api/outreach")
@app.post("/api/notes")
@app.post("/api/case-study")
@app.post("/api/growth")
@app.post("/api/discover")
@app.post("/api/chat")
@app.post("/api/chat/companies")
@app.post("/api/forget")
@app.post("/api/hide")
@app.post("/api/buying-roles")
async def action(request: Request):
    body, error = await read_json(request)
    if error:
        return error
    try:
        if request.url.path in SEARCHES and (request.url.path != "/api/chat" or body.get("web")):
            use_engine(engine_of(body))  # every web search in this request goes to the engine picked in the page
        return reply(200, await ACTIONS[request.url.path](body))
    except Exception as e:  # noqa: BLE001 - any problem goes back to the page as a message
        return reply(400, {"error": str(e)})


@app.post("/api/export.xlsx")
async def export_xlsx(request: Request):
    body, error = await read_json(request, 5_000_000)
    if error:
        return error
    try:
        data = xlsx(body.get("sheets"))
    except ValueError as e:
        return reply(400, {"error": str(e)})
    return Response(data, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", headers={"Cache-Control": "no-store"})


@app.post("/api/profile.docx")
async def profile_file(request: Request):
    body, error = await read_json(request, 42_000_000)  # room for 3 documents of 10 MB each, sent as base64
    if error:
        return error
    try:
        data = profile_docx(await company_profile(body))
    except ValueError as e:
        return reply(400, {"error": str(e)})
    return Response(data, media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document", headers={"Cache-Control": "no-store"})


@app.post("/api/run")
async def run(request: Request):
    body, error = await read_json(request, 42_000_000)  # room for 3 decks of 10 MB each, sent as base64
    if error:
        return error
    # NDJSON stream: one event per line so the browser can show progress live.
    queue = asyncio.Queue()

    async def work():
        try:
            result = await run_agent(body, queue.put_nowait)
            queue.put_nowait({"type": "result", "result": result})
        except Exception as e:  # noqa: BLE001 - reported to the page
            traceback.print_exc()
            queue.put_nowait({"type": "error", "message": str(e) or "Run failed."})
        queue.put_nowait(None)

    # The run keeps going and saves its result even if the browser disconnects.
    task = asyncio.create_task(work())

    async def stream():
        while (event := await queue.get()) is not None:
            yield to_json(event) + "\n"
        await task

    return StreamingResponse(stream(), media_type="application/x-ndjson", headers={"Cache-Control": "no-cache"})


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")

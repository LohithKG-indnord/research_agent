"""One model call that must return JSON matching a schema (structured outputs). The model gets no tools: it only decides
from the text it is given. LLM_PROVIDER picks the provider for every call in the project: "anthropic" (default) or "openai".
Inside the Flow platform, Flow's AGENT_CONFIG_JSON (harness, harness_options) picks the provider and model instead, and Flow
injects the key (ANTHROPIC_API_KEY / OPENAI_API_KEY / AZURE_OPENAI_API_KEY), the same way it configures its own agents.
There is no fallback between providers: a failed call fails, whichever provider is set."""
import json
import os
import re
from functools import lru_cache

import anthropic

from . import web
from .db import recorded

_client = None
# $ per million tokens [input, output, cache read (default: a tenth of input)].
# shortcut: OpenAI prices are as published when added; check them when changing OpenAI models.
PRICES = {"claude-sonnet-5-5": (2, 10, 0.1), "claude-haiku-5-5": (0.1, 0.5), "claude-opus-5-5": (4, 20),
          "gpt-5": (1.25, 10), "gpt-5-mini": (0.25, 2.0), "gpt-5-nano": (0.05, 0.4), "gpt-4.1-mini": (0.4, 1.6)}
KEYS = {"anthropic": ("ANTHROPIC_API_KEY", "CLAUDE_API_KEY"), "openai": ("OPENAI_API_KEY",), "azure": ("AZURE_OPENAI_API_KEY",)}


@lru_cache(maxsize=4)
def _flow_config(raw):
    try:
        config = json.loads(raw)
    except ValueError:
        raise RuntimeError("AGENT_CONFIG_JSON from Flow isn't valid JSON.") from None
    options = dict(config.get("harness_options") or {})
    # flow-v1 is Flow's Claude harness: always Anthropic; its model sits in harness_options or the config itself.
    if config.get("harness", "flow-v1") == "flow-v1":
        options["provider"] = "anthropic"
    options.setdefault("model", config.get("model"))
    return options


def flow():
    """Flow's runtime selection (provider, model, endpoint, prices) when running inside Flow, else {}."""
    raw = os.environ.get("AGENT_CONFIG_JSON")
    return _flow_config(raw) if raw else {}


def provider():
    name = (flow().get("provider") or os.environ.get("LLM_PROVIDER") or "anthropic").strip().lower()
    if name not in KEYS:
        # shortcut: Flow's "bedrock" provider isn't supported here; add a Bedrock client if an org selects it.
        raise RuntimeError(f'AI provider "{name}" is not supported: use anthropic, openai or azure.')
    return name


def _price(name):
    """Listed price, else the per-million prices Flow's admin set for its model."""
    f = flow()
    if name in PRICES or "input_cost_per_million" not in f:
        return PRICES.get(name)
    return (f["input_cost_per_million"], f["output_cost_per_million"])


def api_key():
    return next((os.environ[k] for k in KEYS[provider()] if os.environ.get(k)), None)


def ready():
    """The chosen provider has its key (False for an unknown provider)."""
    try:
        return bool(api_key())
    except RuntimeError:
        return False


def _need_key(what):
    key = api_key()
    if not key:
        raise RuntimeError(f"Set {' or '.join(KEYS[provider()])} in .env to {what}.")
    return key


def model():
    """The model for research judgements, from the chosen provider (Flow's model inside Flow)."""
    if flow().get("model"):
        return flow()["model"]
    if provider() != "anthropic":
        return os.environ.get("OPENAI_MODEL") or "gpt-5"
    return os.environ.get("CLAUDE_MODEL") or "claude-sonnet-5-5"


def _usage(u, name=None):
    price = _price(name or model())
    written, read = u.get("cache_creation_input_tokens") or 0, u.get("cache_read_input_tokens") or 0
    input_tokens = u["input_tokens"] + written + read
    if not price:
        return {"input_tokens": input_tokens, "output_tokens": u["output_tokens"], "usd": None}
    # Cached instructions: writing them costs 1.25x the input price; reading them back has its own price.
    read_price = price[2] if len(price) > 2 else price[0] * 0.1
    usd = ((u["input_tokens"] + written * 1.25) * price[0] + read * read_price + u["output_tokens"] * price[1]) / 1e6
    return {"input_tokens": input_tokens, "output_tokens": u["output_tokens"], "usd": usd}


async def ask_json(system, prompt, schema, effort="medium", max_tokens=16000, model_name=None):
    """Returns {"data", "usage"}; usage["usd"] is None for a model without a listed price. model_name overrides model()."""
    name = model_name or model()
    key = _need_key("run the agent")
    if provider() != "anthropic":
        return await _openai_json(key, name, system, prompt, schema, effort, max_tokens)
    global _client
    _client = _client or anthropic.AsyncAnthropic(api_key=key, max_retries=4)

    def call(strict):
        async def go():
            fmt = {"format": {"type": "json_schema", "schema": schema}} if strict else {}
            text_system = system if strict else f"{system}\n\nReply with only one JSON object that matches this JSON schema, no other text:\n{json.dumps(schema)}"
            # The instructions are the same for every company: cached, later calls in the next few minutes read them at a tenth of the price.
            cached = [{"type": "text", "text": text_system, "cache_control": {"type": "ephemeral"}}]
            async with _client.messages.stream(model=name, max_tokens=max_tokens, system=cached, messages=[{"role": "user", "content": prompt}],
                                               output_config={"effort": effort, **fmt}) as stream:
                return (await stream.get_final_message()).model_dump(mode="json")
        return go

    def meta(raw):
        u = _usage(raw["usage"], name)
        return {"input_tokens": u["input_tokens"], "output_tokens": u["output_tokens"], "cost": u["usd"]}

    request = {"model": name, "system": system, "prompt": prompt}
    key_ = json.dumps(schema, sort_keys=True)
    msg = None
    if key_ not in _too_large:
        try:
            msg = await recorded("anthropic", "decide", request, call(True), meta)
        except anthropic.BadRequestError as error:
            # The API can refuse a schema as too complex to enforce ("compiled grammar is too large"). Rather than fail the
            # company, ask with the schema written into the instructions and fill out the reply to the schema below.
            # Remembered, so later calls with this schema skip the refused request.
            if not re.search(r"grammar|schema", str(error), re.I):
                raise
            _too_large.add(key_)
    usage = None
    for attempt in (1, 2):
        if msg is None:
            msg = await recorded("anthropic", "decide", {**request, "strict": False}, call(False), meta)
            usage = _add(usage, msg["usage"])
        if msg.get("stop_reason") == "refusal":
            raise RuntimeError("The model declined this request.")
        if msg.get("stop_reason") == "max_tokens":
            raise RuntimeError("The answer was cut off before it finished. Try again.")
        text = "".join(b.get("text", "") for b in msg["content"] if b.get("type") == "text")
        try:
            data = _json_in(text)
            break
        except (ValueError, RuntimeError):
            if attempt == 2 or key_ not in _too_large:
                raise RuntimeError("The model's reply wasn't valid JSON.") from None
            msg = None  # without strict mode a reply can rarely be malformed: ask once more
    return {"data": conform(data, schema), "usage": _usage(usage or msg["usage"], name)}


_too_large = set()  # schemas the API refused to enforce in this process


def _add(total, u):
    """Token usage summed over a retry, so the cost shown includes both calls."""
    if total is None:
        return dict(u)
    return {k: (total.get(k) or 0) + (u.get(k) or 0) for k in ("input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")}


def _json_in(text):
    """The JSON object in a reply, even if wrapped in a ``` fence or a sentence."""
    try:
        return json.loads(text)
    except ValueError:
        start, end = text.find("{"), text.rfind("}")
        if start == -1 or end < start:
            raise RuntimeError("The model's reply wasn't JSON.") from None
        return json.loads(text[start:end + 1])


def conform(value, schema):
    """Shape a value to the schema: missing fields get empty defaults and wrong types are replaced, so the code reading it never breaks."""
    kind = schema.get("type")
    if kind == "object":
        value = value if isinstance(value, dict) else {}
        return {k: conform(value.get(k), sub) for k, sub in schema.get("properties", {}).items()}
    if kind == "array":
        return [conform(v, schema.get("items", {})) for v in value] if isinstance(value, list) else []
    if kind == "string":
        value = "" if value is None or isinstance(value, (dict, list)) else str(value)
        return value if not schema.get("enum") or value in schema["enum"] else schema["enum"][-1]
    if kind == "integer":
        return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else 0
    if kind == "boolean":
        return value if isinstance(value, bool) else False
    return value


def chat_model():
    """The chat assistant answers from research it is handed, so the small, cheap model does it well (about 20x cheaper)."""
    if flow().get("model"):
        return flow()["model"]  # Flow pins one model (an Azure deployment name has no cheap sibling to guess)
    if provider() != "anthropic":
        return os.environ.get("OPENAI_CHAT_MODEL") or "gpt-5-mini"
    return os.environ.get("CHAT_MODEL") or "claude-haiku-5-5"


async def ask_text(system, context, messages, max_tokens=900):
    """A plain-text answer for the chat. `context` (the company's research) is cached, so follow-ups re-read it at a tenth of the price."""
    key = _need_key("use the chat")
    name = chat_model()
    if provider() != "anthropic":
        msg = await _openai_call(key, "chat", {"model": name, "max_completion_tokens": max_tokens, "messages": [{"role": "system", "content": f"{system}\n\n{context}"}, *messages]})
        text = ((msg["choices"][0].get("message") or {}).get("content") or "").strip()
        return {"text": text or "I couldn't produce an answer to that. Try rephrasing it.", "usage": _openai_usage(msg, name)}
    global _client
    _client = _client or anthropic.AsyncAnthropic(api_key=key, max_retries=4)
    blocks = [{"type": "text", "text": system}, {"type": "text", "text": context, "cache_control": {"type": "ephemeral"}}]

    async def go():
        return (await _client.messages.create(model=name, max_tokens=max_tokens, system=blocks, messages=messages)).model_dump(mode="json")

    def meta(raw):
        u = _usage(raw["usage"], name)
        return {"input_tokens": u["input_tokens"], "output_tokens": u["output_tokens"], "cost": u["usd"]}
    msg = await recorded("anthropic", "chat", {"model": name, "messages": len(messages)}, go, meta)
    text = "".join(b.get("text", "") for b in msg["content"] if b.get("type") == "text").strip()
    return {"text": text or "I couldn't produce an answer to that. Try rephrasing it.", "usage": _usage(msg["usage"], name)}


# ---------- OpenAI / Azure OpenAI (LLM_PROVIDER=openai, or Flow's openai / azure provider) ----------
OPENAI_EFFORT = {"low": "low", "medium": "medium", "high": "high", "xhigh": "high", "max": "high"}


def _openai_usage(raw, name):
    """Cached prompt tokens cost a tenth of the input price."""
    u, price = raw.get("usage") or {}, _price(name)
    prompt, out = u.get("prompt_tokens") or 0, u.get("completion_tokens") or 0
    cached = (u.get("prompt_tokens_details") or {}).get("cached_tokens") or 0
    usd = ((prompt - cached) * price[0] + cached * price[0] * 0.1 + out * price[1]) / 1e6 if price else None
    return {"input_tokens": prompt, "output_tokens": out, "usd": usd}


async def _openai_call(key, stage, body):
    name, url, auth = "openai", "https://api.openai.com/v1/chat/completions", {"Authorization": f"Bearer {key}"}
    if provider() == "azure":
        # Flow's Azure endpoint is the resource (optionally ending /openai/v1); the model is the deployment name.
        endpoint = re.sub(r"/openai/v1/?$", "", (flow().get("endpoint") or os.environ.get("AZURE_OPENAI_ENDPOINT") or "").rstrip("/"))
        if not endpoint.startswith("https://"):
            raise RuntimeError("Azure OpenAI needs an HTTPS endpoint (Flow's harness endpoint or AZURE_OPENAI_ENDPOINT).")
        name, url, auth = "azure", f"{endpoint}/openai/v1/chat/completions", {"api-key": key}

    async def go():
        res = await web.http("POST", url, timeout=180, json_body=body, headers={"Content-Type": "application/json", **auth})
        if not res.is_success:
            raise RuntimeError(f"{'Azure OpenAI' if name == 'azure' else 'OpenAI'} returned {res.status_code}: {res.text[:300]}")
        return res.json()

    def meta(raw):
        u = _openai_usage(raw, body["model"])
        return {"input_tokens": u["input_tokens"], "output_tokens": u["output_tokens"], "cost": u["usd"]}
    # Only the model and size are logged: prompts repeat page text already kept as evidence.
    return await recorded(name, stage, {"model": body["model"], "messages": len(body["messages"])}, go, meta)


async def _openai_json(key, name, system, prompt, schema, effort, max_tokens):
    key_ = "openai:" + json.dumps(schema, sort_keys=True)
    strict = key_ not in _too_large

    def body(strict):
        text_system = system if strict else f"{system}\n\nReply with only one JSON object that matches this JSON schema, no other text:\n{json.dumps(schema)}"
        b = {"model": name, "max_completion_tokens": max_tokens, "messages": [{"role": "system", "content": text_system}, {"role": "user", "content": prompt}],
             "response_format": {"type": "json_schema", "json_schema": {"name": "reply", "strict": True, "schema": schema}} if strict else {"type": "json_object"}}
        if name.startswith(("gpt-5", "o")):
            b["reasoning_effort"] = OPENAI_EFFORT.get(effort, "medium")
        return b
    try:
        raw = await _openai_call(key, "decide", body(strict))
    except RuntimeError as error:
        # Strict mode refuses schemas it can't enforce; ask with the schema in the instructions instead (remembered).
        if not strict or not re.search(r"OpenAI returned 400.*schema", str(error), re.I | re.S):
            raise
        _too_large.add(key_)
        raw = await _openai_call(key, "decide", body(False))
    choice = (raw.get("choices") or [{}])[0]
    message = choice.get("message") or {}
    if message.get("refusal"):
        raise RuntimeError("The model declined this request.")
    if choice.get("finish_reason") == "length":
        raise RuntimeError("The answer was cut off before it finished. Try again.")
    try:
        data = _json_in(message.get("content") or "")
    except (ValueError, RuntimeError):
        raise RuntimeError("The model's reply wasn't valid JSON.") from None
    return {"data": conform(data, schema), "usage": _openai_usage(raw, name)}

"""Web access: search (Exa's official API) and polite page reading (honest name, robots.txt obeyed, paced per site)."""
import asyncio
import html as html_lib
import contextvars
import ipaddress
import os
import re
import sys
import time
from urllib.parse import urljoin, urlsplit, urlunsplit
from urllib.robotparser import RobotFileParser

import httpx

from .db import recorded

BOT = "AccountFitAgent"
# An honest name, never a browser disguise, so site owners can see who reads them and can block us in robots.txt.
UA = f"{BOT}/1.0 (+{os.environ.get('CRAWLER_CONTACT') or 'company research; obeys robots.txt'})"
MIN_GAP = 1.0        # seconds between two requests to the same site
MAX_DELAY = 10       # a robots.txt Crawl-delay above this: the site is skipped rather than read slowly
ROBOTS_TTL = 86_400  # RFC 9309: a cached robots.txt is used for at most 24 hours
_robots = {}         # origin -> (time read, RobotFileParser, or None meaning "read nothing here")
_next = {}           # host -> earliest time of the next request to it


def warn(message):
    print(message, file=sys.stderr)


async def http(method, url, *, headers=None, json_body=None, content=None, timeout=20, max_bytes=None, pin=None):
    """Every outside HTTP call goes through here (tests replace it). Redirects are never followed automatically.
    pin: connect to this already-checked IP; the name still goes in Host and TLS (SNI and certificate check), so DNS
    can't point somewhere else between the check and the connection (DNS rebinding).
    max_bytes: stop reading the (decompressed) body there, so a huge or endless page can't fill memory."""
    extensions = {}
    if pin:
        parts = urlsplit(url)
        headers = {**(headers or {}), "Host": parts.netloc.rsplit("@", 1)[-1]}
        if parts.scheme == "https":
            extensions["sni_hostname"] = parts.hostname
        host = f"[{pin}]" if ":" in pin else pin
        url = urlunsplit((parts.scheme, host + (f":{parts.port}" if parts.port else ""), parts.path, parts.query, ""))
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
        if max_bytes is None:
            return await client.request(method, url, headers=headers, json=json_body, content=content, extensions=extensions)
        async with client.stream(method, url, headers=headers, json=json_body, content=content, extensions=extensions) as res:
            body = bytearray()
            async for chunk in res.aiter_bytes():
                body += chunk
                if len(body) >= max_bytes:
                    break
            kept = [(k, v) for k, v in res.headers.multi_items() if k.lower() not in ("content-encoding", "content-length", "transfer-encoding")]
            return httpx.Response(res.status_code, headers=kept, content=bytes(body[:max_bytes]), request=res.request)


def _host(url):
    """Lower-case host of an http(s) URL, or None. IPv6 literals keep their brackets, as browsers write them."""
    try:
        parts = urlsplit(url)
        host = parts.hostname
    except ValueError:
        return None
    if not host or re.search(r"\s", host):
        return None
    return f"[{host}]" if ":" in host else host.lower()


def domain_of(value):
    value = str(value or "")
    host = _host(value if re.match(r"^https?://", value, re.I) else f"https://{value}")
    return re.sub(r"^www\.", "", host) if host else ""


# Never fetch private/internal hosts or social networks (design doc section 10).
BLOCKED_HOST = re.compile(r"^(localhost|.*\.local|.*\.internal|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[)|(^|\.)linkedin\.com$|(^|\.)facebook\.com$|(^|\.)instagram\.com$|(^|\.)x\.com$|(^|\.)twitter\.com$", re.I)


def fetchable(url):
    try:
        scheme = urlsplit(str(url)).scheme.lower()
    except ValueError:
        return False
    host = _host(str(url))
    return scheme in ("http", "https") and bool(host) and not BLOCKED_HOST.search(host)


PRIVATE_NETS = [ipaddress.ip_network(n) for n in ("0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16",
                                                   "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4", "::/127", "fc00::/7", "fe80::/10", "ff00::/8", "64:ff9b::/96", "2002::/16")]


def is_private(ip):
    addr = ipaddress.ip_address(ip.split("%")[0])
    if addr.version == 6 and addr.ipv4_mapped:
        addr = addr.ipv4_mapped
    return any(addr in net for net in PRIVATE_NETS if net.version == addr.version)


async def _load_robots(origin):
    """RFC 9309: a 4xx (including no robots.txt) means no rules; a 5xx, 429 or unreachable server means read nothing."""
    try:
        hit = await safe_fetch(f"{origin}/robots.txt", headers={"User-Agent": UA}, timeout=10)
    except Exception:  # noqa: BLE001 - unreachable
        return None
    rules = RobotFileParser()
    if hit and (hit[0].status_code == 429 or hit[0].status_code >= 500):
        return None
    rules.parse(hit[0].content.decode("utf-8", "replace")[:500_000].splitlines() if hit and hit[0].is_success else [])
    return rules


async def robots_for(url):
    p = urlsplit(url)
    origin = f"{p.scheme}://{p.netloc}".lower()
    cached = _robots.get(origin)
    if not cached or time.monotonic() - cached[0] > ROBOTS_TTL:
        cached = _robots[origin] = (time.monotonic(), await _load_robots(origin))
    return cached[1]


async def pace(host, delay):
    """Wait until this site's next free slot, so requests to one site are at least `delay` seconds apart."""
    now = time.monotonic()
    at = max(now, _next.get(host, 0))
    _next[host] = at + max(MIN_GAP, delay)
    if at > now:
        await asyncio.sleep(at - now)


async def safe_fetch(url, headers=None, timeout=20, polite=False):
    """Follow redirects by hand so every hop passes the host rules, not only the first URL.
    polite: every hop must also be allowed by its site's robots.txt, and is paced per site (page reads use this)."""
    for _ in range(6):
        if not fetchable(url):
            return None
        infos = await asyncio.get_running_loop().getaddrinfo(urlsplit(url).hostname, None)
        if not infos or any(is_private(info[4][0]) for info in infos):
            return None
        if polite:
            rules = await robots_for(url)
            delay = float((rules.crawl_delay(BOT) or 0) if rules else 0)
            if not rules or not rules.can_fetch(BOT, url) or delay > MAX_DELAY:
                return None
            await pace(_host(url), delay)
        res = await http("GET", url, headers=headers, timeout=timeout, max_bytes=MAX_PAGE_BYTES, pin=infos[0][4][0])
        location = res.headers.get("location") if 300 <= res.status_code < 400 else None
        if not location:
            return res, url
        url = urljoin(url, location)
    return None


def same_site(host, domain):
    """True when `host` is `domain` or one of its subdomains."""
    return bool(domain) and (host == domain or host.endswith(f".{domain}"))


async def exa_search(query, max_results, category=None):
    async def go():
        res = await http("POST", "https://api.exa.ai/search", headers={"Content-Type": "application/json", "x-api-key": os.environ.get("EXA_API_KEY", "")},
                         json_body={"query": query, "type": "auto", "numResults": max_results, "contents": {"highlights": {"maxCharacters": 1200}},
                                    **({"category": category} if category else {})}, timeout=20)
        if not res.is_success:
            raise RuntimeError(f"Exa returned {res.status_code}")
        return res.json()
    data = await recorded("exa", "search", {"query": query, "max": max_results, "category": category}, go, lambda raw: {"cost": (raw.get("costDollars") or {}).get("total")})
    return {
        "rows": [{"title": r.get("title") or "", "url": r.get("url"), "snippet": " ".join(r.get("highlights") or []), "date": r.get("publishedDate") or ""} for r in data.get("results") or []],
        "cost": (data.get("costDollars") or {}).get("total"),
    }


PARALLEL_MODE = "advanced"  # deep search: Parallel's more thorough mode, $5 per 1,000 searches (main endpoint; its EU endpoint has only "basic")
PARALLEL_PRICE = {"turbo": 0.001, "fast": 0.001, "basic": 0.005, "advanced": 0.005}


async def parallel_search(query, max_results, mode=None):
    """Parallel's official Search API (POST /v1/search), mapped to the same rows as exa_search."""
    mode = mode or PARALLEL_MODE

    async def go():
        res = await http("POST", "https://api.parallel.ai/v1/search", headers={"Content-Type": "application/json", "x-api-key": os.environ.get("PARALLEL_API_KEY", "")},
                         json_body={"search_queries": [query], "mode": mode, "max_chars_total": 1200 * max_results,
                                    "advanced_settings": {"max_results": max_results}}, timeout=60)
        if not res.is_success:
            raise RuntimeError(f"Parallel returned {res.status_code}")
        return res.json()
    cost = lambda raw: PARALLEL_PRICE[mode] * sum(u.get("count") or 0 for u in raw.get("usage") or [] if u.get("name") == "sku_search")
    data = await recorded("parallel", "search", {"query": query, "max": max_results, "mode": mode}, go, lambda raw: {"cost": cost(raw)})
    return {
        "rows": [{"title": r.get("title") or "", "url": r.get("url"), "snippet": " ".join(r.get("excerpts") or []), "date": r.get("publish_date") or ""} for r in data.get("results") or []],
        "cost": cost(data),
    }


def _plain(s):
    return re.sub(r"[^a-z0-9]+", " ", str(s or "").lower()).strip()


ENGINES = {"exa": "EXA_API_KEY", "parallel": "PARALLEL_API_KEY"}
# The search engine the user picked in the page's dropdown, set per request by the server: every search in that request
# (research, ICP, case study, chat) goes to it. Tasks started inside the request inherit it.
_engine = contextvars.ContextVar("search_engine", default="exa")


def engine_of(body):
    """"exa" (the page's "Normal search") or "parallel" ("Deep search") from a request body; the older "deep" flag means parallel."""
    choice = str((body or {}).get("search") or "").strip().lower()
    return "parallel" if choice in ("deep", "parallel") or (not choice and (body or {}).get("deep")) else "exa"


def use_engine(name):
    """Make `name` the search engine for the rest of this request. Picking Parallel without its key is a clear error; Exa
    without a key keeps the old behaviour (no search rows, a company is researched from the website the user gives)."""
    if name == "parallel" and not os.environ.get(ENGINES[name]):
        warn(f"Deep search needs {ENGINES[name]} in .env.")  # the key name goes to the server console, not the page
        raise ValueError("Deep search isn't set up yet (its key is missing in .env). Pick Normal search, or add the key and restart the server.")
    _engine.set(name)


def current_engine():
    return _engine.get()


async def search(query, max_results=8, about="", deep=None):
    """Web search through official, keyed APIs (no search engine is scraped): Exa for normal search, Parallel in its
    "advanced" mode for deep research. deep=None follows the engine picked for this request. Results that mention `about`
    (the company) come first. No key or a provider error -> no rows; callers handle that."""
    deep = current_engine() == "parallel" if deep is None else deep
    engine, key, provider = (parallel_search, "PARALLEL_API_KEY", "parallel") if deep else (exa_search, "EXA_API_KEY", "exa")
    if not os.environ.get(key):
        warn(f"Web search is off: set {key} in .env")
        return {"rows": [], "provider": "none", "cost": 0}
    try:
        got = await engine(query, max_results)
    except Exception as error:  # noqa: BLE001 - one failed search must not stop the run
        warn(f"{provider} search failed: {str(error)[:200]}")
        return {"rows": [], "provider": "none", "cost": 0}
    name = re.sub(r" (inc|llc|ltd|corp|corporation|company|pvt|private|limited)$", "", _plain(about))
    rows = [r for r in got["rows"] if fetchable(r["url"])]
    rows = sorted(rows, key=lambda r: bool(name) and name not in _plain(f"{r['title']} {r['snippet']} {r['url']}"))[:max_results]
    return {"rows": rows, "provider": provider if rows else "none", "cost": got["cost"]}


PAGE_DEADLINE = 25  # seconds for one page, retries included: one stalled site must not hold up a whole run
MAX_PAGE_BYTES = 2_000_000  # a page is read up to this size; the rest is never downloaded
MAX_PARSE_CHARS = 1_000_000
SKIP_TAGS = {"script", "style", "noscript", "svg", "template", "iframe"}
MAX_TAG_CHARS = 4000  # attributes are read only from tags up to this long
# Only the attributes the reader uses, each starting right after a space: one pass over the tag.
ATTR = re.compile(r"""(?:^|(?<=\s))(href|name|property|content)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))""", re.I)
TAG_NAME = re.compile(r"/?([a-zA-Z][-\w:]*)")


def _attrs(tag_text):
    if len(tag_text) > MAX_TAG_CHARS:
        return {}
    return {m.group(1).lower(): html_lib.unescape(next(g for g in m.groups()[1:] if g is not None)) for m in ATTR.finditer(tag_text)}


def _squash(s):
    return " ".join(s.split())


def parse_page(html, final_url, max_chars):
    """Readable text, title, description and same-site links of a page. Each step moves forward through the page, so the
    time grows with its length and nothing is read twice. Runs in a worker thread, so other requests are never held up."""
    html = html[:MAX_PARSE_CHARS]
    lower = html.lower()
    text, hrefs, meta, title = [], [], {}, ""
    i, n = 0, len(html)
    while i < n:
        j = html.find("<", i)
        if j == -1:
            text.append(html[i:])
            break
        text.append(html[i:j])
        if html.startswith("<!--", j):
            k = html.find("-->", j + 4)
            i = n if k == -1 else k + 3
            continue
        k = html.find(">", j + 1)
        if k == -1:
            text.append(html[j:])  # a lone "<" is text
            break
        tag_text = html[j + 1:k]
        m = TAG_NAME.match(tag_text)
        i = k + 1
        if not m:
            text.append(html[j:i])  # "<3", "< b": text, not a tag
            continue
        name, closing = m.group(1).lower(), tag_text.startswith("/")
        text.append(" ")
        if closing:
            continue
        if name in SKIP_TAGS and not tag_text.rstrip().endswith("/"):
            end = lower.find(f"</{name}", i)
            i = n if end == -1 else lower.find(">", end) + 1 or n
        elif name == "title" and not title:
            end = lower.find("</title", i)
            title = html_lib.unescape(html[i:end if end != -1 else n])
            text.append(title)
            i = n if end == -1 else lower.find(">", end) + 1 or n
        elif name == "meta":
            a = _attrs(tag_text)
            key = (a.get("name") or a.get("property") or "").lower()
            if key in ("description", "og:description") and a.get("content"):
                meta.setdefault(key, a["content"])
        elif name == "a":
            href = _attrs(tag_text).get("href")
            if href:
                hrefs.append(href)
    links = []
    for href in hrefs:
        href = href.split("#")[0].strip()
        if not href:
            continue
        try:
            link = _href(urljoin(final_url, href))
        except ValueError:
            continue
        if link and domain_of(link) == domain_of(final_url) and link not in links:
            links.append(link)
    body = html_lib.unescape("".join(text))
    return {"url": final_url, "title": _squash(title), "description": _squash(meta.get("description") or meta.get("og:description") or ""),
            "text": _squash(body)[:max_chars], "links": links}


async def fetch_page(url, max_chars=6000):
    """Fetch a page and reduce it to readable text plus title, description and same-site links."""
    if not fetchable(url):
        return None

    async def attempts():
        for attempt in (1, 2, 3):
            page = await fetch_once(url, max_chars)
            if page != "retry":
                return page
            if attempt < 3:
                await asyncio.sleep(1.5 * attempt)
        warn(f"fetch failed after retries: {url}")
        return None
    try:
        return await asyncio.wait_for(attempts(), PAGE_DEADLINE)
    except TimeoutError:
        warn(f"fetch gave up after {PAGE_DEADLINE}s: {url}")
        return None


def _href(url):
    """A URL written the way browsers normalise it (lower-case host, "/" for an empty path), so duplicates match."""
    p = urlsplit(url)
    return urlunsplit((p.scheme.lower(), p.netloc.lower(), p.path or "/", p.query, p.fragment))


async def fetch_once(url, max_chars):
    """Returns a page, None (permanent: robots.txt says no, 4xx, 429 "slow down", not HTML) or "retry" (timeout, network error, 5xx)."""
    try:
        hit = await safe_fetch(url, headers={"User-Agent": UA, "Accept": "text/html,application/xhtml+xml", "Accept-Language": "en-US,en;q=0.9"}, timeout=20, polite=True)
        if not hit:
            return None
        res, final_url = hit
        if res.status_code >= 500:
            return "retry"
        if not res.is_success or not re.search(r"text/html|xhtml", res.headers.get("content-type", ""), re.I):
            return None
        return await asyncio.to_thread(parse_page, res.content.decode("utf-8", "replace"), final_url, max_chars)
    except Exception:  # noqa: BLE001 - any network problem is worth another try
        return "retry"


async def map_limit(items, limit, fn):
    """Run `fn` over `items` with at most `limit` in flight. Keeps input order."""
    gate = asyncio.Semaphore(limit)

    async def one(item):
        async with gate:
            return await fn(item)
    return list(await asyncio.gather(*(one(item) for item in items)))

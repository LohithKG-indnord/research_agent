const $ = s => document.querySelector(s);
// Every server call turns the busy indicator on until it ends, so it is always clear whether something is still loading.
let busy = 0;
const setBusy = d => { busy = Math.max(0, busy + d); $('#busy').hidden = !busy; };
const nativeFetch = window.fetch.bind(window);
// Chat calls are the exception: they show their own typing dots inside the chat panel, not on the whole page.
window.fetch = (...args) => {
  if (String(args[0]).startsWith('/api/chat')) return nativeFetch(...args);
  setBusy(1); return nativeFetch(...args).finally(() => setBusy(-1));
};
const form = $('#run-form'), status = $('#status'), log = $('#log');
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = v => { try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? u.href : '#'; } catch { return '#'; } };
const host = v => { try { return new URL(v).hostname.replace(/^www\./, ''); } catch { return 'source'; } };
const LABELS = { problem_fit: 'Has the problem', profile_fit: 'ICP fit', timing: 'Buying signals', role_clarity: 'Buyer visible', evidence_quality: 'Evidence quality' };
// The model cites its numbered sources ("[S4]", "(S3, S6)"); those numbers mean nothing on screen.
const clean = t => String(t ?? '').replace(/\s*[[(]\s*S\d+(?:\s*[-–,;]\s*S?\d+)*\s*[\])]/g, '').replace(/[,;]\s*S\d+(?:\s*[-–,;]\s*S?\d+)*(?=\))/g, '');
const list = items => items?.length ? `<ul>${items.map(x => `<li>${esc(clean(x))}</li>`).join('')}</ul>` : '<p class="mini">None found.</p>';
const FINANCIALS = { revenue: 'Revenue', growth: 'Revenue growth', profit: 'Profit / loss', funding: 'Funding', employees: 'Employees' };
const figure = f => f ? one(f) + (f.others.length ? `<div class="mini differs">Other figures found: ${f.others.map(one).join('; ')}</div>` : '') : '<span class="mini">Unknown</span>';
const one = f => `<b>${esc(f.value)}</b> <span class="mini">${esc(f.period === 'Unknown' ? 'year unknown' : f.period)}${f.basis === 'reported' ? '' : ` · ${esc(f.basis)}`} · ${esc(f.entity)} · <a href="${safeUrl(f.url)}" title="${esc(f.quote)}" target="_blank" rel="noreferrer">${esc(host(f.url))}</a></span>`;
// ---------- Search engine: one choice for every web search (research, Find companies, case study, chat) ----------
// The page only says "Normal search" or "Deep search"; the server maps them to its search providers.
const engineSelect = $('#search-engine');
const searchEngine = () => engineSelect.value;
function setEngines(ready) {
  const deep = engineSelect.querySelector('option[value=deep]');
  deep.disabled = !!ready && !ready.deep;
  deep.textContent = `Deep: full research with richer evidence and figures${deep.disabled ? ' (not available)' : ' (recommended)'}`;
  if (deep.disabled && searchEngine() === 'deep') engineSelect.value = 'normal';
}
try { const saved = localStorage.getItem('search-engine'); if (saved === 'normal' || saved === 'deep') engineSelect.value = saved; } catch {}
engineSelect.addEventListener('change', () => { try { localStorage.setItem('search-engine', searchEngine()); } catch {} });

let lastResult = null;
const live = [];
let view = 'research', dlBefore = null;
const shownCompanies = () => (lastResult ? lastResult.companies : live).filter(c => !c.hidden);
function showView(v) {
  view = v;
  document.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-selected', b.dataset.view === v));
  document.querySelectorAll('[data-view-panel]').forEach(p => { p.hidden = p.dataset.viewPanel !== v; });
  document.querySelectorAll('[data-tools]').forEach(x => { x.hidden = !x.dataset.tools.split(' ').includes(v); });
  // Outreach downloads only the accepted leads; Results offers both.
  $('#dl-what-wrap').hidden = $('#dl-what-label').hidden = v === 'outreach';
  if (v === 'outreach') { dlBefore ??= $('#dl-what').value; $('#dl-what').value = 'leads'; }
  else if (dlBefore) { $('#dl-what').value = dlBefore; dlBefore = null; } // back to what Results had
  $('#dl-go-label').textContent = v === 'outreach' ? 'Download accepted leads' : 'Download';
  if (v === 'outreach') renderOutreach();
  updateHeader();
}
function updateHeader() {
  const companies = shownCompanies(), leads = lastResult ? accepted(lastResult) : [];
  $('#n-results').textContent = companies.length;
  $('#n-outreach').textContent = leads.length;
  const product = lastResult?.campaign?.icp?.product || '';
  $('#hd-meta').textContent = view === 'results' && companies.length
    ? `${companies.length} compan${companies.length === 1 ? 'y' : 'ies'} researched${product ? ` · Product: ${product.length > 70 ? product.slice(0, 70) + '…' : product}` : ''}`
    : view === 'outreach' ? `${leads.length} accepted lead${leads.length === 1 ? '' : 's'} at ${new Set(leads.map(x => x.c.id)).size} compan${new Set(leads.map(x => x.c.id)).size === 1 ? 'y' : 'ies'} · Director level and above only`
    : 'Researches companies, scores fit, finds Director+ contacts and drafts outreach';
}
document.querySelectorAll('[data-view]').forEach(b => { b.onclick = () => showView(b.dataset.view); });
let config = { people: [], max_people: 5 };

fetch('/api/config').then(r => r.json()).then(async c => {
  config = c;
  // Bring back the last result after a reload so it can still be reviewed.
  const latest = await fetch('/api/latest').then(r => r.json());
  if (/^named-v([3-9]|\d{2,})$/.test(latest?.run?.prompt_version || '') &&!live.length && !lastResult && !form.querySelector('button:not([type=button])').disabled) { lastResult = latest; renderResult(latest); }
  if (c.product) $('#product').value = c.product;
  profileReady();
  if (c.criteria) $('#criteria').value = c.criteria;
  setEngines(c.engines);
  if (!c.ready) status.textContent = 'Research is not available yet: the server is not fully set up. Ask your administrator.';
}).catch(() => {});

// Up to 3 decks / documents. Choosing adds to the list (the same file twice is ignored); each one has its own Remove.
const MAX_FILES = 3;
const fileInput = $('#product-file'), fileAdd = $('#product-file-add'), fileNote = $('#file-note'), fileList = $('#file-list');
let chosenFiles = [];
const fileSize = n => n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;
function showFiles(note) {
  fileList.innerHTML = chosenFiles.map((f, i) => `<li><span class="file-name" title="${esc(f.name)}">${esc(f.name)}</span> <span class="mini">${fileSize(f.size)}${f.size > 10e6 ? ' · over 10 MB' : ''}</span>
    <button type="button" class="alt-button" data-remove="${i}" aria-label="Remove ${esc(f.name)}">Remove</button></li>`).join('');
  fileAdd.disabled = chosenFiles.length >= MAX_FILES;
  fileAdd.textContent = chosenFiles.length ? 'Add more files' : 'Choose files';
  fileNote.textContent = note || (chosenFiles.length ? `${chosenFiles.length} of ${MAX_FILES} files` : 'No files chosen');
  profileReady();
}
fileAdd.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const fresh = [...fileInput.files].filter(f => !chosenFiles.some(c => c.name === f.name && c.size === f.size && c.lastModified === f.lastModified));
  const room = MAX_FILES - chosenFiles.length;
  chosenFiles = chosenFiles.concat(fresh.slice(0, room));
  fileInput.value = '';  // so the same file can be chosen again after it is removed
  showFiles(fresh.length > room ? `Only ${MAX_FILES} files can be added; ${fresh.length - room} left out.` : '');
});
fileList.addEventListener('click', e => {
  const button = e.target.closest('[data-remove]');
  if (!button) return;
  chosenFiles.splice(Number(button.dataset.remove), 1);
  showFiles();
  (fileList.querySelector('[data-remove]') || fileAdd).focus();
});

const readFile = file => new Promise((ok, fail) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => fail(r.error); r.readAsDataURL(file); });

// The form's fields, with the uploaded product files (if any) as base64.
async function formBody() {
  const body = { ...Object.fromEntries(new FormData(form)), search: searchEngine() };
  const big = chosenFiles.find(f => f.size > 10e6);
  if (big) throw new Error(`${big.name} is over 10 MB. Remove it or upload a smaller copy.`);
  if (chosenFiles.length) {
    body.product_files = await Promise.all(chosenFiles.map(async f => { const url = await readFile(f); return { name: f.name, data: url.slice(url.indexOf(',') + 1) }; }));
  }
  return body;
}

// The profile reads the three product inputs above it, so it is offered only once one of them is filled.
const PROFILE_HINT = 'Check how your company is understood before you research: a Word summary of what you sell, who buys it and your proof points.';
function profileReady(note) {
  const ready = !!($('#product').value.trim() || $('#product-url').value.trim() || chosenFiles.length);
  $('#profile-go').disabled = !ready;
  $('#profile-status').textContent = note || (ready ? PROFILE_HINT : 'Fill in at least one of the three above to preview your company profile.');
}
['#product', '#product-url'].forEach(s => $(s).addEventListener('input', () => profileReady()));
// Download what the agent understood about the user's own company, as a Word file.
$('#profile-go').onclick = async () => {
  const say = $('#profile-status'), button = $('#profile-go');
  button.disabled = true; say.textContent = 'Reading your product material…';
  try {
    const res = await fetch('/api/profile.docx', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(await formBody()) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not make the profile.');
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(await res.blob()), download: 'company-profile.docx' });
    a.click(); URL.revokeObjectURL(a.href);
    say.textContent = 'Profile downloaded.';
  } catch (err) { say.textContent = err.message; }
  profileReady(say.textContent);
};

form.addEventListener('submit', async e => {
  e.preventDefault();
  const button = form.querySelector('button:not([type=button])');
  button.disabled = true; live.length = 0; lastResult = null; progress.clear();
  log.replaceChildren(); $('#results').hidden = true;
  status.textContent = 'Starting…'; status.className = 'running';
  setBusy(1); // fetch() returns when the stream starts; the run is busy until the stream ends
  try {
    const body = await formBody();
    const res = await fetch('/api/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok || !res.body) throw new Error(`Server returned ${res.status}`);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split('\n'); buffer = lines.pop();
      for (const line of lines) if (line.trim()) handle(JSON.parse(line));
    }
  } catch (err) {
    status.textContent = err.message;
  } finally {
    button.disabled = false; setBusy(-1); progress.finish();
    status.className = lastResult ? 'done' : 'failed';
    $('.results-head')?.classList.remove('running');
  }
});

const progressBar = () => setTimeout(() => progress.bar());
// One row per company in the run: researching (spinner), done (tick) or failed (cross), from the run's own events.
const progress = (() => {
  const ul = $('#progress'), rows = new Map();
  const row = name => {
    if (!rows.has(name)) {
      const li = document.createElement('li');
      li.innerHTML = '<span class="mark" aria-hidden="true"></span><b></b> <span class="state"></span>';
      li.querySelector('b').textContent = name;
      ul.append(li); ul.hidden = false; rows.set(name, li);
      set(name, 'running', 'researching…');
    }
    return rows.get(name);
  };
  const set = (name, cls, text) => { const li = row(name); li.className = cls; li.querySelector('.state').textContent = text; progressBar(); };
  return {
    clear() { rows.clear(); ul.replaceChildren(); ul.hidden = true; progressBar(); },
    log(message) {
      const m = /^\[(.+?)\] (.*)$/.exec(message);
      if (!m) return;
      if (m[2].startsWith('⚠ failed')) set(m[1], 'failed', 'failed');
      else if (!rows.get(m[1])?.matches('.done,.failed')) set(m[1], 'running', `researching… ${m[2]}`);
    },
    done(name) { set(name, 'done', 'done'); },
    // The stream ended: anything still marked as running was cut off.
    finish() { rows.forEach((li, name) => { if (li.matches('.running')) set(name, 'failed', 'stopped before it finished'); }); },
    counts() { const all = [...rows.values()]; return { total: all.length, left: all.filter(li => li.matches('.running')).length }; },
    bar() {
      const { total, left } = this.counts();
      $('#run-pbar').hidden = $('#run-count').hidden = !total;
      $('#run-count').textContent = `${total - left} of ${total}`;
      $('#run-bar').style.width = `${total ? Math.round(100 * (total - left) / total) : 0}%`;
      $('#run-title').textContent = left ? 'Researching' : total ? 'Research finished' : 'Research status';
    },
  };
})();

function handle(ev) {
  if (ev.type === 'stage') { status.textContent = ev.message; addLog(ev.message, 'stage'); }
  else if (ev.type === 'log') { addLog(ev.message); progress.log(ev.message); }
  else if (ev.type === 'company') {
    live.push(ev.company); progress.done(ev.company.input_name);
    renderCards([...live].sort((a, b) => b.fit_score - a.fit_score));
    const { total, left } = progress.counts();
    $('.results-head').classList.add('running');
    $('#results-title').textContent = `Research in progress: ${live.length} of ${total} done`;
    $('#results-meta').textContent = left ? `Still researching ${left} compan${left === 1 ? 'y' : 'ies'}; their cards appear here when ready.` : 'Finishing up…';
  }
  else if (ev.type === 'result') { lastResult = ev.result; renderResult(ev.result); showView('results'); }
  else if (ev.type === 'error') { status.textContent = `Error: ${ev.message}`; addLog(ev.message, 'error'); }
}

function addLog(text, cls = '') {
  const li = document.createElement('li'); li.textContent = text; li.className = cls;
  log.append(li); log.scrollTop = log.scrollHeight;
}

function renderResult(r) {
  $('.results-head').classList.remove('running');
  $('#results-title').textContent = `Research complete: ${r.counts.researched} compan${r.counts.researched === 1 ? 'y' : 'ies'} assessed`;
  $('#results-meta').textContent = r.failed.length ? `Failed: ${r.failed.map(f => `${f.input_name} (${f.error})`).join(', ')}` : '';
  renderCards(r.companies);
}

const showAll = {}; // company id -> false when the user picked "New leads" (all leads show by default)

// The message is editable; Copy and the email links always use the current text.
// The profile when a provider found one; otherwise a LinkedIn people search the user opens and checks themself.
const profileUrl = p => safeUrl(/^https?:/i.test(p.profile_url) ? p.profile_url : `https://${p.profile_url}`);
const linkedinSearch = (p, c) => `https://www.linkedin.com/search/results/people/?${new URLSearchParams({ keywords: `${p.name} ${c.name.replace(/\(.*?\)/g, '').trim()}` })}`;

function outreach(p, c) {
  if (!p.message) return p.message_error ? `<p class="mini warn">Message not written: ${esc(p.message_error)} Click Accept again to retry.</p>` : '';
  const m = p.message;
  return `<div class="outreach">
    <label>Subject<input class="msg-subject" value="${esc(m.subject)}"/></label>
    <label>Email<textarea class="msg-email" rows="8">${esc(m.email)}</textarea></label>
    <div><button type="button" data-copy="email">Copy email</button>${p.email ? ` <button type="button" data-send="gmail">Open in Gmail</button> <button type="button" data-send="mailto">Open in email app</button>` : ''}</div>
    <label>LinkedIn note <span>under 300 characters</span><textarea class="msg-li" rows="3">${esc(m.linkedin_note)}</textarea></label>
    <div><button type="button" data-copy="li">Copy LinkedIn note</button> ${p.profile_url ? `<a class="button" href="${profileUrl(p)}" target="_blank" rel="noreferrer">Open LinkedIn profile</a>` : `<a class="button" href="${linkedinSearch(p, c)}" target="_blank" rel="noreferrer">Find on LinkedIn</a> <span class="mini">no profile link found; check the result is the right person</span>`}</div>
    ${m.followup ? `<label>LinkedIn follow-up <span>send after they accept</span><textarea class="msg-follow" rows="5">${esc(m.followup)}</textarea></label>
    <div><button type="button" data-copy="follow">Copy follow-up</button></div>` : ''}
    <label>Change something? <span>e.g. "shorter", "mention their hiring"; rewrites the messages</span><input class="msg-feedback"/></label>
    <div><button type="button" data-rewrite>Rewrite</button> <button type="button" data-outreach="sent" aria-pressed="${p.outreach?.status === 'sent'}">Mark sent</button> <button type="button" data-outreach="skipped" aria-pressed="${p.outreach?.status === 'skipped'}">Skip</button></div>
  </div>`;
}

// One block per accepted lead: their email, LinkedIn note and follow-up, kept out of the leads list.
function messagesPanel(c) {
  const saved = c.people.filter(p => p.saved);
  return `<div class="review"><ul class="messages">${saved.map(p => `<li data-lead-id="${esc(p.id)}"><b>${esc(p.name)}</b> ${esc(p.title)}${p.outreach ? ` <span class="pill">${p.outreach.status === 'sent' ? 'sent' : 'skipped'} ${esc(p.outreach.at.slice(0, 10))}</span>` : ''}${outreach(p, c)}</li>`).join('')}</ul></div>`;
}

async function messageTool(tool) {
  const box = tool.closest('.outreach'), li = tool.closest('li');
  const person = lastResult.companies.flatMap(c => c.people).find(p => p.id === li.dataset.leadId);
  const subject = box.querySelector('.msg-subject').value, body = box.querySelector('.msg-email').value;
  if (tool.dataset.copy) {
    const field = box.querySelector({ li: '.msg-li', follow: '.msg-follow' }[tool.dataset.copy] || '.msg-email');
    let done = 'Copied ✓';
    // If the browser blocks the clipboard, select the text so Ctrl+C still works.
    try { await navigator.clipboard.writeText(tool.dataset.copy === 'email' ? `Subject: ${subject}\n\n${body}` : field.value); }
    catch { field.focus(); field.select(); done = 'Selected: press Ctrl+C'; }
    const label = tool.textContent; tool.textContent = done; setTimeout(() => { tool.textContent = label; }, 2500);
    return;
  }
  const q = new URLSearchParams({ to: person.email, su: subject, body });
  window.open(tool.dataset.send === 'gmail' ? `https://mail.google.com/mail/?view=cm&fs=1&${q}` : `mailto:${encodeURIComponent(person.email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`, '_blank', 'noopener');
}

const tabs = {}; // company id -> open tab ("overview", "growth", "financials", "evidence", "leads", "messages")

// Accept / Reject for the company, above the tabs.
// "what to do -> the growth it brings" lines, with the result in bold
const arrows = items => items?.length ? `<ul class="levers">${items.map(g => { const [act, gain] = clean(g).split(/\s*(?:->|→)\s*/); return `<li>${esc(act)}${gain ? ` <b>→ ${esc(gain)}</b>` : ''}</li>`; }).join('')}</ul>` : '<p class="mini">None found.</p>';

// What they could spend on a new offering: a rule of thumb from verified revenue, with the arithmetic shown.
const capacity = b => !b ? '' : `<div class="capacity"><h4>Buying capacity <span class="pill aff-${esc(b.affinity)}">${esc(b.affinity)} affinity to buy</span></h4>
  ${b.tech_budget ? `<dl class="financials"><div><dt>Technology budget</dt><dd>${esc(b.tech_budget)}</dd></div><div><dt>For new offerings</dt><dd><b>${esc(b.new_offering_budget)}</b></dd></div></dl><p class="mini">Estimate. ${esc(b.basis)}</p>` : '<p class="mini">No verified revenue, so no budget estimate.</p>'}
  <p class="mini">Affinity is based on: ${b.reasons.map(esc).join(' · ')}</p></div>`;

const caseStudy = cs => `<div class="case">
  <p><b>${esc(cs.name)}</b>${cs.what_they_do ? ` <span class="mini">· ${esc(cs.what_they_do)}</span>` : ''}</p>
  <p class="gain">${cs.growth_metric && !/revenue/i.test(cs.growth_metric) ? `${esc(cs.growth_metric)} growth (no revenue figures published): ` : ''}${esc(cs.growth)}</p>
  <p>${esc(clean(cs.what_they_did))}</p>
  ${cs.implemented?.length ? `<p><b>What they implemented to grow:</b></p>${list(cs.implemented)}` : ''}
  ${cs.how_product_helps?.length ? `<p><b>How our product gets this company there:</b></p><ul class="levers">${cs.how_product_helps.map(h => { const [did, can] = clean(h).split(/\s*(?:->|→)\s*/); return `<li>${esc(did)}${can ? ` <b>→ ${esc(can)}</b>` : ''}</li>`; }).join('')}</ul>` : ''}
  <p class="mini">“${esc(cs.quote)}” <a href="${safeUrl(cs.url)}" target="_blank" rel="noreferrer">${esc(host(cs.url))} ↗</a></p>
</div>`;

// The company's group and related companies, minus the company itself (its registered name is added for the case-study filter).
const plainName = s => String(s || '').toLowerCase().replace(/\(.*?\)/g, ' ').replace(/\b(private|pvt|limited|ltd|inc|llc|llp|corp|corporation|company|co)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
const groupOf = c => [...new Set(c.related_companies || [])].filter(n => plainName(n) && ![c.name, c.legal_entity?.legal_name].some(x => plainName(x) === plainName(n)) /* legal_entity: older runs only */);

// A decision shows as a badge; the one button left switches it.
const decided = (decision, what) => `<span class="badge ${decision}">${decision === 'accepted' ? '✓' : '✕'} ${what} ${decision}</span>`;

function decisionBar(c) {
  const decision = c.review?.decision;
  const hint = config.people.length ? `Accepting finds up to ${config.max_people} decision makers (Director level and above)` : 'Accept the company to find its decision makers';
  return `<div class="review">
    ${decision ? `${decided(decision, 'Company')}<button type="button" class="switch" data-decision="${decision === 'accepted' ? 'rejected' : 'accepted'}">${decision === 'accepted' ? 'Reject instead' : 'Accept instead'}</button>`
    : `<button type="button" data-decision="accepted">Accept</button><button type="button" data-decision="rejected">Reject</button>`}
    <span class="mini" role="status">${decision ? '' : hint}</span>
  </div>`;
}

const leadsView = {}; // company id -> "list" or "roles"

function leadsPanel(c) {
  const decision = c.review?.decision;
  if (decision !== 'accepted') return `<p class="mini">Accept the company to look up leads.</p>`;
  const view = c.people.length ? leadsView[c.id] || 'list' : 'list';
  const views = c.people.length ? `<div class="subtabs" role="tablist">${[['list', `Leads (${c.people.length})`], ['roles', 'Buying roles']].map(([v, label]) => `<button type="button" role="tab" data-leads-view="${v}" aria-selected="${view === v}">${label}</button>`).join('')}</div>` : '';
  if (view === 'roles') return `<div class="review">${views}${rolesPanel(c)}</div>`;
  return views + leadsList(c);
}

function leadsList(c) {
  const decision = c.review?.decision;
  const latest = Math.max(0, ...c.people.map(p => p.batch ?? 1), ...(c.people_lookups || []).map(l => l.batch ?? 1));
  const isNew = p => (p.batch ?? 1) === latest;
  const all = showAll[c.id] ?? true;
  const shown = all ? c.people : c.people.filter(isNew);
  const people = shown.map(p => `<li data-lead-id="${esc(p.id)}" class="${p.saved === false ? 'dropped' : ''}">${typeof p.saved === 'boolean'
      ? `${decided(p.saved ? 'accepted' : 'rejected', '')} <button type="button" class="lead switch" data-person="${esc(p.id)}" data-lead="${p.saved ? 'reject' : 'accept'}">${p.saved ? 'Reject' : 'Accept'}</button>`
      : `<button type="button" class="lead" data-person="${esc(p.id)}" data-lead="accept">Accept</button> <button type="button" class="lead" data-person="${esc(p.id)}" data-lead="reject">Reject</button>`} <b>${esc(p.name)}</b> ${esc(p.title)} ${p.email ? `<a href="mailto:${encodeURIComponent(p.email)}">${esc(p.email)}</a>` : '<span class="mini">no email</span>'} <span class="pill ${p.status === 'verified' ? 'verified' : 'inferred'}">${esc(p.status)}</span>${p.profile_url ? ` <a href="${profileUrl(p)}" target="_blank" rel="noreferrer">${/linkedin\.com/i.test(p.profile_url) ? 'LinkedIn' : 'profile'}</a>` : ` <a href="${linkedinSearch(p, c)}" target="_blank" rel="noreferrer">find on LinkedIn</a>`} <span class="mini">${esc(p.source)}${p.from_run ? ' · from an earlier run' : isNew(p) ? '' : ' · earlier lookup'}</span>${p.saved ? ' <span class="mini">· messages in Outreach</span>' : ''} <button type="button" class="link-button" data-forget="${esc(p.id)}" title="Erase this person from every run and the database, and never look them up again">Delete &amp; don't contact</button></li>`).join('');
  return `<div class="review">
    ${c.people_error ? `<p class="mini warn">Lead lookup failed: ${esc(c.people_error)}</p>` : ''}
    ${decision === 'accepted' ? `<label>Job titles <span>Optional. Separate titles with commas, or leave empty to use the suggested buyers. Only Director level and above is kept.</span><input class="titles" placeholder="${esc((c.buyer_titles || []).join(', ') || 'e.g. Chief Operating Officer, CTO, VP Operations')}"/></label>
      <div>${config.people.length ? `<button type="button" class="primary" data-find-leads>${c.people.length ? `Find ${config.max_people} more leads` : `Find ${config.max_people} leads`}</button>` : '<p class="mini">No contact data provider is connected yet. Ask your administrator to connect one to find leads.</p>'}</div>
      ${c.people.length ? `<h4>Leads (${c.people.length}, ${c.people.filter(p => p.saved).length} accepted)</h4>
        <label class="inline">Show <select class="show"><option value="all">All leads, including earlier ones (${c.people.length})</option><option value="new"${all ? '' : ' selected'}>New leads from the last lookup (${c.people.filter(isNew).length})</option></select></label>
        <p class="mini">Each search returns only people you haven't seen yet. Accepted leads are saved and included in the export.${c.people_lookups?.at(-1)?.not_senior ? ` The last lookup skipped ${c.people_lookups.at(-1).not_senior} people below Director level.` : ''}</p>
        ${people ? `<ul>${people}</ul>` : '<p class="mini">The last lookup found no new people. Try other job titles, or show all leads.</p>'}` : c.people_lookups?.length ? '<p class="mini">No leads found yet. Try other job titles.</p>' : ''}` : ''}
  </div>`;
}

$('#cards').addEventListener('change', e => {
  if (!e.target.matches('select.show')) return;
  showAll[e.target.closest('.card').dataset.id] = e.target.value === 'all';
  renderCards(lastResult.companies);
});

// One click handler for both the company detail (Results) and the lead messages (Outreach).
async function onCardClick(e) {
  const tool = e.target.closest('[data-copy], [data-send]');
  if (tool) return messageTool(tool);
  const go = e.target.closest('[data-goto]');
  if (go) return showView(go.dataset.goto);
  const seg = e.target.closest('[data-seg]');
  if (seg) { // Email / LinkedIn note / Follow-up: one shown at a time, all kept in the page so Copy and Rewrite see them
    const li = seg.closest('li'); segOf[li.dataset.leadId] = seg.dataset.seg;
    li.querySelectorAll('[data-seg]').forEach(b => { const on = b === seg; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); });
    li.querySelectorAll('[data-pane]').forEach(x => { x.hidden = x.dataset.pane !== seg.dataset.seg; });
    return;
  }
  const pick = e.target.closest('[data-lead-pick]');
  if (pick) { leadSel = pick.dataset.leadPick; return renderOutreach(); }
  const tab = e.target.closest('[data-tab]');
  if (tab) { // switch tabs in place, so the page doesn't jump
    const card = tab.closest('.card');
    tabs[card.dataset.id] = tab.dataset.tab;
    card.querySelectorAll('[data-tab]').forEach(t => t.setAttribute('aria-selected', t === tab));
    card.querySelectorAll('[data-panel]').forEach(p => { p.hidden = p.dataset.panel !== tab.dataset.tab; });
    tab.scrollIntoView({ block: 'nearest', inline: 'nearest' }); // keep the open tab in view when the row scrolls sideways
    return; // opening a tab never calls Claude: paid steps start from their own button
  }
  const view = e.target.closest('[data-leads-view]');
  if (view) { // Leads list or Buying roles, inside the Leads tab
    leadsView[view.closest('.card').dataset.id] = view.dataset.leadsView;
    renderCards(lastResult.companies);
    return;
  }
  const start = e.target.closest('[data-growth-start]');
  if (start) return writeGrowth(start.closest('.card').dataset.id);
  const reclassify = e.target.closest('[data-classify]');
  if (reclassify) return classifyRoles(reclassify.closest('.card').dataset.id, true);
  const again = e.target.closest('[data-growth]');
  if (again) return writeGrowth(again.closest('.card').dataset.id, true);
  const alt = e.target.closest('[data-alt]');
  if (alt) { // research the company the user meant instead
    $('#run-form [name=companies]').value = alt.dataset.alt;
    if ('fresh' in alt.dataset) $('#run-form [name=fresh]').checked = true;
    showView('research');
    $('#research').scrollIntoView({ behavior: 'smooth' });
    return;
  }
  const erase = e.target.closest('[data-forget]');
  if (erase) return forgetLead(erase);
  const hide = e.target.closest('[data-hide], [data-restore]');
  if (hide) return setHidden(hide);
  const button = e.target.closest('[data-decision], [data-find-leads], [data-person], [data-rewrite], [data-outreach], [data-notes], [data-case]');
  if (!button) return;
  const box = button.closest('.card'), say = box.querySelector('[role=status]'), run = lastResult;
  const { decision, person, outreach } = button.dataset, findLeads = 'findLeads' in button.dataset, rewrite = 'rewrite' in button.dataset, notes = 'notes' in button.dataset, caseRun = 'case' in button.dataset;
  const li = button.closest('li'), personId = person || li?.dataset.leadId;
  // A button pressed again clears the status.
  const status = outreach && button.getAttribute('aria-pressed') !== 'true' ? outreach : null;
  box.querySelectorAll('button').forEach(b => { b.disabled = true; });
  say.textContent = caseRun ? 'Searching for a case study…' : notes ? 'Updating the results with your notes…' : rewrite ? 'Rewriting the message…' : person ? (button.dataset.lead === 'accept' ? 'Saving and writing a message…' : 'Saving…') : decision === 'accepted' && config.people.length ? 'Looking up leads…' : findLeads ? 'Looking up leads…' : 'Saving…';
  try {
    const url = caseRun ? '/api/case-study' : notes ? '/api/notes' : rewrite ? '/api/message' : outreach ? '/api/outreach' : person ? '/api/save-lead' : findLeads ? '/api/people' : '/api/review';
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ search: searchEngine(), run_id: run.run.run_id, company_id: box.dataset.id, decision, person_id: personId, saved: person ? button.dataset.lead === 'accept' : undefined, titles: box.querySelector('.titles')?.value, feedback: li?.querySelector('.msg-feedback')?.value, status, notes: notes ? box.querySelector('.notes').value : undefined }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    if (findLeads || decision === 'accepted') tabs[data.id] = 'leads';
    run.companies[run.companies.findIndex(c => c.id === data.id)] = data;
    if (lastResult === run) renderCards(run.companies);
  } catch (err) {
    say.textContent = err.message;
    box.querySelectorAll('button').forEach(b => { b.disabled = false; });
  }
}
$('#cards').addEventListener('click', onCardClick);
$('#view-outreach').addEventListener('click', onCardClick);

// GDPR erasure + objection: the first click asks, the second deletes the person everywhere and blocks future lookups.
// × on a card removes the company from the results (saved, so it stays removed after a reload); Undo / Restore all brings them back.
async function setHidden(button) {
  const run = lastResult, restore = 'restore' in button.dataset;
  const ids = restore ? run.companies.filter(c => c.hidden).map(c => c.id) : [button.closest('.card').dataset.id];
  button.disabled = true;
  try {
    for (const id of ids) {
      const data = await postJson('/api/hide', { run_id: run.run.run_id, company_id: id, hidden: !restore });
      run.companies[run.companies.findIndex(c => c.id === id)] = data;
    }
  } catch (err) { $('#results-meta').textContent = err.message; button.disabled = false; }
  if (lastResult === run) renderCards(run.companies);
}

async function forgetLead(button) {
  if (!button.dataset.armed) {
    button.dataset.armed = '1';
    button.textContent = 'Click again to delete permanently';
    button.classList.add('danger');
    setTimeout(() => { if (button.isConnected) { delete button.dataset.armed; button.textContent = "Delete & don't contact"; button.classList.remove('danger'); } }, 6000);
    return;
  }
  const run = lastResult, box = button.closest('.card'), say = box.querySelector('[role=status]');
  button.disabled = true; button.textContent = 'Deleting…';
  try {
    const data = await postJson('/api/forget', { run_id: run.run.run_id, company_id: box.dataset.id, person_id: button.dataset.forget });
    run.companies[run.companies.findIndex(c => c.id === data.id)] = data;
    tabs[data.id] = 'leads';
    if (lastResult === run) renderCards(run.companies);
  } catch (err) {
    say.textContent = err.message;
    button.disabled = false;
  }
}

// A paid step waiting for the user: what it gives, a clear button, and what it costs.
const cta = (title, what, label, attr, cost) => `<div class="cta"><div><b>${esc(title)}</b><p>${esc(what)}</p></div><button type="button" ${attr}>${esc(label)}</button>${cost ? `<p class="mini">${esc(cost)}</p>` : ''}</div>`;

// ---------- Buying roles: role-based inference of each lead's place in the buying committee ----------
const ROLE_ORDER = ['Initiator', 'Influencer', 'Champion', 'Decision Maker', 'Economic Buyer', 'Buyer / Procurement', 'Gatekeeper', 'End User'];
// Who usually plays each role, by buying motion: shown for roles no lead fills yet.
const ROLE_TITLES = {
  'IT Software': ['Business user, IT Head, Functional Head', 'Enterprise Architect, IT Security, Functional Expert', 'Department Head, Product Owner, IT Director', 'CIO, CTO, CDO, Functional Head', 'CIO, CFO, Business Head', 'IT Procurement, Software Procurement', 'IT Governance, Security, Vendor Management', 'Employees, Functional Teams, IT Users'],
  'IT Services': ['Engineering Head, CIO, Business Unit Head', 'CTO, Architects, Engineering Directors, Delivery Heads', 'GCC Head, VP Engineering, Transformation Head', 'CIO, CTO, GCC Head, VP Engineering', 'CIO, CTO, Business Unit Head, CFO', 'IT Procurement, Strategic Sourcing, Vendor Management', 'Procurement, Vendor Management, PMO', 'Engineering Teams, Operations Teams, Business Teams'],
};
const engagement = p => p.saved === false ? 'Rejected' : p.outreach?.status === 'sent' ? 'Contacted' : p.outreach?.status === 'skipped' ? 'Skipped' : 'Not contacted';
const pendingRoles = new Map(); // company id -> when classifying started

function rolesPanel(c) {
  const bc = c.buying_committee, people = c.people || [];
  if (pendingRoles.has(c.id)) return `<div class="loading" role="status"><span class="spinner" aria-hidden="true"></span><div><b>Classifying buying roles…</b><p class="mini">Usually 15–40 seconds · <span data-elapsed="${pendingRoles.get(c.id)}">0s</span></p></div></div>`;
  if (c.roles_error) return `<p class="mini warn">Couldn't classify: ${esc(c.roles_error)}</p><p><button type="button" class="alt-button" data-classify>Try again</button></p>`;
  if (!bc) return cta('Buying roles', `Classify ${people.length === 1 ? 'this lead' : `these ${people.length} leads`} by their likely role in the buying decision (Initiator, Champion, Decision Maker, Economic Buyer…) and map the buying committee.`, 'Classify buying roles', 'data-classify', '');
  const roleOf = p => bc.people[p.id];
  const unclassified = people.filter(p => !roleOf(p)).length;
  const titles = ROLE_TITLES[bc.buying_motion] || ROLE_TITLES['IT Services'];
  const map = ROLE_ORDER.map((role, i) => {
    const primary = people.filter(p => roleOf(p)?.primary_role === role), secondary = people.filter(p => roleOf(p)?.secondary_role === role);
    const who = [...primary.map(p => `<b>${esc(p.name)}</b>`), ...secondary.map(p => `${esc(p.name)} <span class="mini">(secondary)</span>`)].join(', ');
    return `<tr><th>${role}</th><td>${who || `<span class="mini">Not found yet · look for: ${esc(titles[i])}</span>`}</td></tr>`;
  }).join('');
  // One row per person; the reason shows when hovering the name.
  const row = p => {
    const r = roleOf(p);
    if (!r) return '';
    return `<tr><th title="${esc(r.why)}">${esc(p.name)}<span class="mini">${esc(p.title || '')}</span>${r.entry_point ? '<span class="pill entry">entry point</span>' : ''}</th>
      <td>${esc(r.primary_role)}${r.secondary_role ? `<span class="mini">${esc(r.secondary_role)}</span>` : ''}</td>
      <td><span class="pill conf-${esc(r.confidence)}">${esc(r.confidence)}</span></td>
      <td>${esc(r.decision_authority)}</td><td>${esc(r.technical_influence)}</td><td>${esc(r.budget_ownership)}</td><td>${esc(r.business_interest)}</td><td>${engagement(p)}</td></tr>`;
  };
  return `<div class="roles">
    <p><b>Buying motion:</b> ${esc(bc.buying_motion)}${bc.category ? ` · ${esc(bc.category)}` : ''} <span class="mini">${esc(bc.why_motion)}</span></p>
    <p class="mini">Starting hypotheses from each lead's title and public company information, not confirmed buying roles: confirm them in conversation. High confidence needs public mentions of the person; only Director-level and above leads are looked up, so roles like architects, procurement and end users often show as not found.</p>
    <h4>Buying committee map</h4><table class="committee">${map}</table>
    <h4>People</h4><div class="table-scroll"><table class="people-roles"><thead><tr><th>Person</th><th>Role <span class="mini">primary / secondary</span></th><th>Confidence</th><th>Decision authority</th><th>Technical influence</th><th>Budget ownership</th><th>Business interest</th><th>Engagement</th></tr></thead>
      <tbody>${[...people].sort((a, b) => (roleOf(b)?.score ?? -1) - (roleOf(a)?.score ?? -1)).map(row).join('')}</tbody></table></div>
    <p class="mini">${unclassified ? `${unclassified} lead${unclassified === 1 ? '' : 's'} not classified yet. ` : ''}<button type="button" class="alt-button" data-classify>${unclassified ? 'Classify new leads' : 'Classify again'}</button> · classified ${esc(new Date(bc.classified_at).toLocaleDateString())}</p>
  </div>`;
}

async function classifyRoles(id, again = false) {
  const run = lastResult, i = run?.companies.findIndex(x => x.id === id), c = run?.companies[i];
  if (!c?.people?.length || pendingRoles.has(id)) return;
  const unclassified = c.people.some(p => !c.buying_committee?.people?.[p.id]);
  if (!again && ((c.buying_committee && !unclassified) || c.roles_error)) return;
  pendingRoles.set(id, Date.now()); delete c.roles_error; renderCards(run.companies);
  try {
    const data = await postJson('/api/buying-roles', { run_id: run.run.run_id, company_id: id, again });
    run.companies[run.companies.findIndex(x => x.id === id)] = data;
  } catch (err) { c.roles_error = err.message; }
  pendingRoles.delete(id);
  if (lastResult === run) renderCards(run.companies);
}

// The growth plan and recommendation are written on demand (one Claude call, about $0.02), so companies nobody pursues never pay for them.
const pendingGrowth = new Map(); // company id -> when writing started
// While a plan is being written, its loader counts the seconds so the user can see it's still working.
setInterval(() => document.querySelectorAll('[data-elapsed]').forEach(s => { s.textContent = `${Math.round((Date.now() - Number(s.dataset.elapsed)) / 1000)}s`; }), 1000);
async function writeGrowth(id, again = false) {
  const run = lastResult, i = run?.companies.findIndex(x => x.id === id), c = run?.companies[i];
  if (!c || pendingGrowth.has(id) || (!again && (c.growth_written || c.growth_play || c.growth_business?.length || c.growth_error))) return;
  pendingGrowth.set(id, Date.now()); delete c.growth_error; renderCards(run.companies);
  try {
    const res = await fetch('/api/growth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ run_id: run.run.run_id, company_id: id, again }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    run.companies[i] = data;
  } catch (err) { c.growth_error = err.message; }
  pendingGrowth.delete(id);
  if (lastResult === run) renderCards(run.companies);
}

// ---------- Results: company list on the left, the chosen company on the right ----------
let selected = null, coFilter = 'all';
const statusOf = c => c.review?.decision === 'accepted' ? 'accepted' : c.review?.decision === 'rejected' ? 'rejected' : 'review';
const STATUS = { accepted: ['ok', 'Accepted'], rejected: ['bad', 'Rejected'], review: ['', 'To review'] };
const scoreClass = s => s >= 60 ? 'g' : s >= 40 ? 'w' : 'a';
// What each tier means, so the tag under the tier name adds to it instead of repeating it.
const TIER_TAG = { Priority: ['ok', 'Strong fit · 75+'], Qualified: ['ok', 'Good fit · 60–74'], Nurture: ['warn', 'Possible fit · 40–59'], Disqualify: ['bad', 'Weak fit · below 40'] };
const icon = { check: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#16a36a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
  warn: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#b07a1e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg>',
  tick: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>' };
const bullets = (items, ordered) => items?.length ? `<${ordered ? 'ol' : 'ul'} class="b">${items.map(x => `<li>${esc(clean(x))}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>` : '<p class="hint">None found.</p>';

function renderList() {
  const companies = shownCompanies(), q = $('#co-q').value.trim().toLowerCase();
  const count = s => companies.filter(c => s === 'all' || statusOf(c) === s).length;
  $('#co-chips').innerHTML = [['all', 'All'], ['review', 'To review'], ['accepted', 'Accepted'], ['rejected', 'Rejected']]
    .map(([k, label]) => `<button type="button" class="chip${coFilter === k ? ' on' : ''}" data-co-filter="${k}" aria-pressed="${coFilter === k}">${label} ${count(k)}</button>`).join('');
  const rows = companies.filter(c => (coFilter === 'all' || statusOf(c) === coFilter) && (!q || `${c.name} ${c.domain || ''}`.toLowerCase().includes(q)));
  $('#co-rows').innerHTML = rows.length ? rows.map(c => { const [cls, label] = STATUS[statusOf(c)];
    return `<button type="button" class="co${c.id === selected ? ' on' : ''}" data-pick="${esc(c.id)}" aria-pressed="${c.id === selected}"><span class="sc ${scoreClass(c.fit_score)}">${c.fit_score}</span><span class="co-name"><b>${esc(c.name)}</b><small>${esc(c.tier)}</small></span><span class="ctag ${cls}">${label}</span></button>`; }).join('')
    : `<p class="hint empty">${companies.length ? 'No company matches this filter.' : 'No companies researched yet. Start in the Research tab.'}</p>`;
}
$('#co-q').addEventListener('input', renderList);
$('#co-chips').addEventListener('click', e => { const b = e.target.closest('[data-co-filter]'); if (b) { coFilter = b.dataset.coFilter; renderList(); } });
$('#co-rows').addEventListener('click', e => { const b = e.target.closest('[data-pick]'); if (b) { selected = b.dataset.pick; renderCards(lastResult ? lastResult.companies : live); } });

function renderCards(companies) {
  $('#results').hidden = false;
  const visible = companies.filter(c => !c.hidden), removed = companies.filter(c => c.hidden);
  if (!visible.some(c => c.id === selected)) selected = visible[0]?.id ?? null;
  renderList();
  const researched = lastResult?.campaign?.generated_at;
  $('#cards').innerHTML = (removed.length ? `<p class="removed-bar" role="status">Removed from these results: ${removed.map(c => esc(c.name)).join(', ')}. <button type="button" class="alt" data-restore>${removed.length === 1 ? 'Undo' : 'Restore all'}</button></p>` : '')
    + (visible.length ? '' : '<section class="cc empty-detail"><h3>No company selected</h3><p class="hint">Research companies in the Research tab; each one appears here when it is done.</p></section>')
    + visible.map(c => {
    const verified = c.evidence.filter(e => e.status === 'verified').length;
    const inferred = c.evidence.length - verified;
    const hasGrowth = c.growth_play || c.growth_business?.length || c.path_to_win?.length;
    const growth = lastResult || hasGrowth; // during a run there's nothing to write it from yet
    const growthWait = c.growth_error ? `<p class="hint warn">Couldn't write the growth plan: ${esc(c.growth_error)}</p><p><button type="button" class="btn" data-growth>Try again</button></p>`
      : pendingGrowth.has(c.id) ? `<div class="loading" role="status"><span class="spinner" aria-hidden="true"></span><div><b>Writing the growth plan and recommendation…</b><p class="mini">Usually 20–60 seconds · <span data-elapsed="${pendingGrowth.get(c.id)}">0s</span></p></div></div>`
      : cta('Growth plan & recommendation', 'Business and technical ways this company could grow, and how your product helps it get there.', 'Write growth plan', 'data-growth-start', 'Writes both tabs');
    const shown = ['overview', 'financials', ...(growth ? ['growth', 'recommend'] : []), ...(lastResult ? ['notes', 'leads'] : []), 'evidence']; // no leads tab while a run is in progress
    const tab = shown.includes(tabs[c.id]) ? tabs[c.id] : 'overview';
    const tabButton = (id, label) => `<button type="button" class="itab" role="tab" data-tab="${id}" aria-selected="${tab === id}">${label}</button>`;
    const panel = (id, html) => `<div class="panel-stack" data-panel="${id}" ${tab === id ? '' : 'hidden'}>${html}</div>`;
    const decision = c.review?.decision, savedLeads = c.people.filter(p => p.saved).length;
    const [tierCls, tierText] = TIER_TAG[c.tier] || ['', c.tier];
    const date = c.reused_from?.at || researched;
    return `<article class="card" data-id="${esc(c.id)}" ${c.id === selected ? '' : 'hidden'}>
      <section class="cc head" aria-label="${esc(c.name)}">
        <div class="dh">
          <div class="dh-main">
            <h2>${esc(c.name)}</h2>
            <div class="meta"><a class="dom" href="${safeUrl(c.website)}" target="_blank" rel="noreferrer">${esc(c.domain || 'no website found')}</a>${date ? `<span aria-hidden="true">·</span><span>Researched ${esc(new Date(date).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }))}</span>` : ''}${c.reused_from ? '<span class="ctag info">From earlier research</span>' : ''}${c.user_notes ? '<span class="ctag">Updated with your notes</span>' : ''}</div>
            ${c.identity_confidence !== 'high' ? `<p class="hint warn">${esc(c.identity_confidence)} confidence this is “${esc(c.input_name)}”</p>` : ''}
            ${c.alternatives?.length ? `<p class="hint">Not the company you meant? Research instead: ${c.alternatives.map(a => `<button type="button" class="alt" data-alt="${esc(`${a.name}, ${a.domain}`)}">${esc(a.name)} (${esc(a.domain)})</button>`).join(' ')}</p>` : ''}
            ${c.reused_from ? `<p class="hint">Reused research from ${esc(new Date(c.reused_from.at).toLocaleDateString())} · <button type="button" class="alt" data-alt="${esc(c.domain ? `${c.input_name}, ${c.domain}` : c.input_name)}" data-fresh>Research again</button></p>` : ''}
          </div>
          ${lastResult ? `<div class="act">
            <button type="button" class="btn" data-decision="rejected" aria-pressed="${decision === 'rejected'}">${decision === 'rejected' ? 'Rejected' : 'Reject'}</button>
            <button type="button" class="btn p" data-decision="accepted" aria-pressed="${decision === 'accepted'}">${icon.tick}${decision === 'accepted' ? 'Accepted' : 'Accept'}</button>
            <button type="button" class="btn icon-btn" data-hide aria-label="Remove ${esc(c.name)} from the results" title="Remove from results">×</button>
          </div>` : ''}
        </div>
        <p class="hint say" role="status">${lastResult && !decision ? (config.people.length ? `Accepting finds up to ${config.max_people} decision makers (Director level and above).` : 'Accept the company to find its decision makers.') : ''}</p>
        <div class="stats">
          <div class="stat"><span>Fit score</span><b>${c.fit_score} <small>/ 100</small></b><div class="meter"><i class="${scoreClass(c.fit_score)}" style="width:${Math.max(2, c.fit_score)}%"></i></div></div>
          <div class="stat"><span>Tier</span><b>${esc(c.tier)}</b><span class="ctag ${tierCls}">${esc(tierText)}</span></div>
          <div class="stat"><span>Willing to buy</span><b class="cap">${esc(c.willingness_to_buy)}</b><span class="hint">from buying signals</span></div>
          <div class="stat"><span>Leads</span><b>${savedLeads} <small>of ${c.people.length} accepted</small></b>${savedLeads ? '<button type="button" class="alt" data-goto="outreach">Go to Outreach</button>' : `<span class="hint">${decision === 'accepted' ? 'Find them in the Leads tab' : 'Accept to find leads'}</span>`}</div>
        </div>
        <nav class="itabs" role="tablist" aria-label="Company sections">
          ${tabButton('overview', 'Fit &amp; signals')}${tabButton('financials', 'Financials')}${growth ? tabButton('growth', 'Growth plan') + tabButton('recommend', 'Recommendation') : ''}${lastResult ? tabButton('notes', c.user_notes ? 'Your notes ✓' : 'Your notes') : ''}${lastResult ? tabButton('leads', `Leads${c.people.length ? ` <span class="atn">${c.people.length}</span>` : ''}`) : ''}
          ${tabButton('evidence', `Evidence <span class="atn">${verified}</span>`)}
        </nav>
      </section>

      ${panel('overview', `
        <section class="cc"><h3>Assessment</h3><p class="body">${esc(c.summary)}</p>
          <div class="verdict wtb-${esc(c.willingness_to_buy)}"><b>Willingness to buy: ${esc(c.willingness_to_buy)}</b><p>${esc(clean(c.verdict))}</p></div>
          ${[c.industry, c.location, c.size_band].some(v => v && v !== 'Unknown') ? `<div class="chips flat">${[c.industry, c.location, c.size_band].filter(v => v && v !== 'Unknown').map(t => `<span class="ctag">${esc(t)}</span>`).join('')}</div>` : ''}
        </section>
        <div class="two">
          <section class="cc"><h3>Score breakdown</h3>${Object.entries(c.score_breakdown).map(([k, v]) => `<div class="bar"><span>${LABELS[k] || k}</span><i><b style="width:${v}%"></b></i><em>${v}</em></div>`).join('')}
            <p class="hint">Fit score out of 100: Priority 75+, Qualified 60+, Nurture 40+, below that Disqualify. Read ${c.pages_read} pages · ${c.meets_min_evidence ? 'meets minimum evidence' : 'below minimum evidence — verify before outreach'}.</p></section>
          <section class="cc"><h3>Pitch angle</h3>${c.pitch_angle ? `<div class="pitch">${esc(clean(c.pitch_angle))}</div>` : '<p class="hint">None written.</p>'}</section>
        </div>
        <div class="two">
          <section class="cc"><div class="shd">${icon.check}<h3>Why it fits</h3></div>${bullets(c.fit_reasons)}</section>
          <section class="cc"><div class="shd">${icon.warn}<h3>Likely objections</h3></div>${bullets(c.objections)}</section>
        </div>
        <section class="cc"><h3>Buying signals</h3>${c.buying_signals.length ? `<ul class="b signals">${c.buying_signals.map(b => `<li>${esc(clean(b.signal))}${b.date && !/unknown/i.test(b.date) ? ` <span class="hint">(${esc(b.date)})</span>` : ''}${b.url ? ` <a href="${safeUrl(b.url)}" target="_blank" rel="noreferrer">${esc(host(b.url))}</a>` : ''}</li>`).join('')}</ul>` : '<p class="hint">None found.</p>'}</section>
        <div class="two">
          <section class="cc"><h3>${c.next_steps?.length ? 'Recommended next steps' : 'Who to approach'}</h3>${bullets(c.next_steps?.length ? c.next_steps : c.buyer_titles?.length ? c.buyer_titles : c.buying_functions, !!c.next_steps?.length)}</section>
          <section class="cc"><h3>Group &amp; related companies</h3>${groupOf(c).length ? `${bullets(groupOf(c))}<p class="hint">Owners, parents, subsidiaries, sister companies and investors with a stake, as the sources name them. Never used as the case study.</p>` : '<p class="hint">None named in the sources.</p>'}</section>
        </div>`)}
      ${growth ? panel('growth', `<section class="cc"><h3>Ways this company could grow</h3>${c.growth_business?.length || c.growth_technical?.length ? `<div class="cols">
          <div><h4>Business growth</h4>${arrows(c.growth_business)}</div>
          <div><h4>Technical growth</h4>${arrows(c.growth_technical)}</div>
        </div>` : hasGrowth ? '<p class="hint">Run this company again to see its business and technical growth ways.</p>' : growthWait}</section>
        <section class="cc"><h3>Case study: a similar company that grew</h3>
        ${c.case_study ? caseStudy(c.case_study)
          : c.peers?.length ? `<div class="peers">${c.peers.map(p => `<div><b>${esc(p.name)}</b>${p.what_they_do ? `<p class="mini">${esc(p.what_they_do)}</p>` : ''}<p>${esc(p.what_they_did || p.edge)}</p>${p.growth ? `<p class="gain">${esc(p.growth)}</p>` : ''}<a href="${safeUrl(p.url)}" target="_blank" rel="noreferrer" title="${esc(p.quote)}">${esc(host(p.url))} ↗</a></div>`).join('')}</div>`
          : c.case_study_search ? '<p class="hint">No company doing the same work was found with proof of its growth, so none is shown.</p>'
          : `<p class="hint">Find one company that does the same work as ${esc(c.name)} and grew its revenue, and how our product gets ${esc(c.name)} the same result.</p>`}
        ${lastResult ? `<div class="act"><button type="button" class="btn" data-case>${c.case_study ? 'Find a different case study' : c.case_study_search ? 'Search again' : 'Find a case study'}</button></div>` : ''}</section>`) : ''}
      ${growth ? panel('recommend', !hasGrowth ? `<section class="cc">${growthWait}</section>` : `<section class="cc">${c.growth_play ? `<div class="win"><h4>How our product helps them grow</h4><p>${esc(clean(c.growth_play))}</p></div>` : ''}
        ${c.product_solutions?.length ? `<h4>How our platform solves their growth points</h4><table class="solve">${c.product_solutions.map(x => `<tr><td>${esc(clean(x.growth_point))}</td><td>→ ${esc(clean(x.how_product_helps))}</td></tr>`).join('')}</table>`
          : c.growth_levers?.length ? `<h4>How our platform helps</h4>${arrows(c.growth_levers)}` : ''}
        ${c.product_extras?.length ? `<h4>More ways our product can drive growth</h4>${list(c.product_extras)}` : ''}</section>
        <div class="two">
          <section class="cc"><h3>How to win them</h3>${bullets(c.path_to_win)}</section>
          <section class="cc"><h3>${c.next_steps?.length ? 'Recommended next steps' : 'Research next'}</h3>${c.next_steps?.length ? bullets(c.next_steps, true) : ''}
            ${c.similar_companies?.length ? `<p class="hint">${c.similar_companies.map(esc).join(' · ')}</p><div class="act"><button type="button" class="btn sm" data-alt="${esc(c.similar_companies.join('\n'))}">Put these in the research form</button></div>` : c.next_steps?.length ? '' : '<p class="hint">No similar companies suggested.</p>'}</section>
        </div>`) : ''}
      ${panel('financials', `<section class="cc"><h3>Financials</h3><dl class="financials">${Object.entries(FINANCIALS).map(([k, label]) => `<div><dt>${label}</dt><dd>${figure(c.financials[k])}</dd></div>`).join('')}</dl>${capacity(c.buying_capacity)}</section>`)}
      ${lastResult ? panel('notes', `<section class="cc">
        <div class="shd"><h3 class="grow">Your notes</h3><span class="hint">Facts the web couldn't verify</span></div>
        <textarea class="notes ta" rows="3" maxlength="3000" aria-label="Your notes about ${esc(c.name)}" placeholder="e.g. We met their COO at a conference; they are reviewing vendors in Q1.">${esc(c.user_notes?.text || '')}</textarea>
        <div class="act"><span class="hint grow">${c.user_notes ? `Last updated ${esc(new Date(c.user_notes.updated_at).toLocaleString())} · score before your notes: ${c.user_notes.score_before} → now ${c.fit_score}` : 'The company is re-scored and its plan rewritten with your notes, counted as first-hand facts.'}</span><button type="button" class="btn" data-notes>${c.user_notes ? 'Save and re-score again' : 'Save and re-score'}</button></div>
      </section>`) : ''}
      ${lastResult ? panel('leads', `<section class="cc leads-cc">${leadsPanel(c)}</section>`) : ''}
      ${panel('evidence', `<section class="cc"><h3>Evidence</h3>
        <span class="hint">The quotes behind every score and claim, found word for word on the pages read${inferred ? `; ${inferred} not found are faded` : ''}.</span>
        <div>${c.evidence.map((e, i) => `<div class="q ${e.status}"><span class="cite">${i + 1}</span><blockquote>${esc(e.quote)}<span class="q-claim">${esc(LABELS[e.supports] || e.supports)} · ${esc(e.claim)}</span></blockquote>${e.url ? `<a href="${safeUrl(e.url)}" target="_blank" rel="noreferrer">${esc(host(e.url))}</a>` : ''}</div>`).join('') || '<p class="hint">No quotes found.</p>'}</div>
        ${c.unknowns.length ? `<h4>Couldn't verify</h4>${bullets(c.unknowns)}` : ''}</section>`)}


    </article>`;
  }).join('');
  document.querySelector('#cards article.card:not([hidden]) .itab[aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  updateHeader();
  if (view === 'outreach') renderOutreach();
}

// ---------- Outreach: accepted leads and their drafted messages ----------
let leadSel = null, leadFilter = 'all';
const segOf = {}; // person id -> "email" | "li" | "follow"
const initials = n => String(n || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('');
const AVATAR = ['#15803d', '#2563eb', '#c2410c', '#9333ea', '#0f766e', '#b45309', '#be185d'];
const avatarColor = n => AVATAR[[...String(n)].reduce((s, ch) => s + ch.charCodeAt(0), 0) % AVATAR.length];

function outreachEditor(p, c) {
  const m = p.message, seg = segOf[p.id] || 'email';
  const segBtn = (k, label) => `<button type="button" role="tab" data-seg="${k}" aria-selected="${seg === k}" class="${seg === k ? 'on' : ''}">${label}</button>`;
  return `<div class="outreach">
    <div class="seg" role="tablist" aria-label="Message type">${segBtn('email', 'Email')}${segBtn('li', 'LinkedIn note')}${m.followup ? segBtn('follow', 'Follow-up') : ''}</div>
    <div class="seg-pane" data-pane="email" ${seg === 'email' ? '' : 'hidden'}>
      <div class="fld"><label class="lab">Subject<input class="msg-subject ta-inp" value="${esc(m.subject)}"/></label></div>
      <div class="fld"><label class="lab">Message<textarea class="msg-email ta" rows="10">${esc(m.email)}</textarea></label></div>
      <div class="act"><button type="button" class="btn" data-copy="email">Copy</button>${p.email ? `<button type="button" class="btn" data-send="mailto">Open in email app</button><button type="button" class="btn p" data-send="gmail">Open in Gmail</button>` : '<span class="hint">No email address found for this person.</span>'}</div>
    </div>
    <div class="seg-pane" data-pane="li" ${seg === 'li' ? '' : 'hidden'}>
      <div class="fld"><label class="lab">LinkedIn note <span class="opt">(under 300 characters)</span><textarea class="msg-li ta" rows="4">${esc(m.linkedin_note)}</textarea></label></div>
      <div class="act"><button type="button" class="btn" data-copy="li">Copy</button></div>
    </div>
    ${m.followup ? `<div class="seg-pane" data-pane="follow" ${seg === 'follow' ? '' : 'hidden'}>
      <div class="fld"><label class="lab">LinkedIn follow-up <span class="opt">(send after they accept)</span><textarea class="msg-follow ta" rows="6">${esc(m.followup)}</textarea></label></div>
      <div class="act"><button type="button" class="btn" data-copy="follow">Copy</button></div>
    </div>` : ''}
    <div class="fld"><label class="lab light">Change something? <input class="msg-feedback ta-inp" placeholder="e.g. shorter, or mention their hiring"/></label></div>
    <div class="foot"><button type="button" class="btn" data-rewrite>Rewrite</button><span class="grow"></span>
      <button type="button" class="btn" data-outreach="sent" aria-pressed="${p.outreach?.status === 'sent'}">Mark sent</button><button type="button" class="btn" data-outreach="skipped" aria-pressed="${p.outreach?.status === 'skipped'}">Skip</button></div>
  </div>`;
}

function renderOutreach() {
  const all = lastResult ? accepted(lastResult) : [], q = $('#lead-q').value.trim().toLowerCase();
  const drafted = x => !!x.p.message;
  const count = k => all.filter(x => k === 'all' || (k === 'drafted') === drafted(x)).length;
  $('#lead-chips').innerHTML = [['all', 'All'], ['drafted', 'Drafted'], ['not', 'Not drafted']]
    .map(([k, label]) => `<button type="button" class="chip${leadFilter === k ? ' on' : ''}" data-lead-filter="${k}" aria-pressed="${leadFilter === k}">${label} ${count(k)}</button>`).join('');
  const rows = all.filter(x => (leadFilter === 'all' || (leadFilter === 'drafted') === drafted(x)) && (!q || `${x.p.name} ${x.p.title} ${x.c.name}`.toLowerCase().includes(q)));
  if (!all.some(x => x.p.id === leadSel)) leadSel = all[0]?.p.id ?? null;
  $('#lead-table').innerHTML = rows.length ? `<table class="leads-t"><thead><tr><th>Lead</th><th>Company</th><th>Messages</th></tr></thead><tbody>${rows.map(({ p, c }) => `
    <tr class="card${p.id === leadSel ? ' on' : ''}" data-id="${esc(c.id)}" data-lead-id="${esc(p.id)}">
      <td><button type="button" class="pn" data-lead-pick="${esc(p.id)}"><span class="pa" style="background:${avatarColor(p.name)}">${esc(initials(p.name))}</span><span><b>${esc(p.name)}</b>${esc(p.title || '')}</span></button></td>
      <td>${esc(c.name)}</td>
      <td>${p.message ? `<span class="ctag ${p.outreach?.status === 'skipped' ? '' : 'ok'}">${p.outreach?.status === 'sent' ? 'Sent' : p.outreach?.status === 'skipped' ? 'Skipped' : 'Drafted'}</span>` : `<button type="button" class="btn sm" data-person="${esc(p.id)}" data-lead="accept">Draft messages</button>`}<span class="sr" role="status"></span></td>
    </tr>`).join('')}</tbody></table>`
    : `<p class="hint empty">${all.length ? 'No lead matches this filter.' : 'No accepted leads yet. Accept a company in Results, then accept the leads you want to contact.'}</p>`;
  const sel = all.find(x => x.p.id === leadSel);
  $('#lead-detail').innerHTML = !sel ? '<h3>No lead selected</h3><p class="hint">Accepted leads and their drafted messages appear here.</p>' : (({ p, c }) => `
    <div class="card lead-card" data-id="${esc(c.id)}"><ul class="messages"><li data-lead-id="${esc(p.id)}">
      <div class="lh"><span class="pa big" style="background:${avatarColor(p.name)}">${esc(initials(p.name))}</span>
        <div class="grow"><h2>${esc(p.name)}</h2><div class="hint">${esc(p.title || '')} · ${esc(c.name)}</div></div>
        ${p.profile_url ? `<a class="btn sm" href="${profileUrl(p)}" target="_blank" rel="noreferrer">LinkedIn profile</a>` : `<a class="btn sm" href="${linkedinSearch(p, c)}" target="_blank" rel="noreferrer">Find on LinkedIn</a>`}</div>
      ${p.reason ? `<div class="why"><b>Why this person:</b> ${esc(clean(p.reason))}</div>` : ''}
      <p class="hint say" role="status">${p.outreach ? `Marked ${esc(p.outreach.status)} on ${esc(new Date(p.outreach.at).toLocaleDateString())}.` : ''}</p>
      ${p.message ? outreachEditor(p, c) : `${p.message_error ? `<p class="hint warn">Messages not written: ${esc(p.message_error)}</p>` : '<p class="hint">No messages drafted yet.</p>'}<div class="act"><button type="button" class="btn p" data-person="${esc(p.id)}" data-lead="accept">Draft messages</button></div>`}
      <span class="hint">Nothing is sent automatically. Open in Gmail creates a draft you send yourself.</span>
    </li></ul></div>`)(sel);
  updateHeader();
}
$('#lead-q').addEventListener('input', renderOutreach);
$('#lead-chips').addEventListener('click', e => { const b = e.target.closest('[data-lead-filter]'); if (b) { leadFilter = b.dataset.leadFilter; renderOutreach(); } });

function download(name, text, type) {
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  a.click(); URL.revokeObjectURL(a.href);
}
// A leading quote stops spreadsheets from running text from the web as a formula.
const cell = v => `"${String(v ?? '').replace(/^(?=[=+@\t\r]|-(?!\d))/, "'").replace(/"/g, '""')}"`;
const accepted = r => r.companies.filter(c => !c.hidden && c.review?.decision === 'accepted').flatMap(c => c.people.filter(p => p.saved).map(p => ({ c, p })));

// The same rows feed CSV and Excel: [header, ...rows].
function table(what) {
  if (what === 'leads') {
    const keys = ['name', 'title', 'band', 'function', 'email', 'email_status', 'status', 'confidence', 'profile_url', 'source', 'reason', 'checked_at'];
    return [['company', 'domain', 'fit_score', ...keys, 'message_subject', 'message_email', 'linkedin_note', 'linkedin_followup', 'outreach_status', 'outreach_at'],
      ...accepted(lastResult).map(({ c, p }) => [c.name, c.domain, c.fit_score, ...keys.map(k => p[k]), p.message?.subject, p.message?.email, p.message?.linkedin_note, p.message?.followup, p.outreach?.status, p.outreach?.at])];
  }
  const keys = Object.keys(LABELS);
  const head = ['rank', 'name', 'domain', 'fit_score', 'tier', 'willingness_to_buy', ...keys, 'industry', 'location', 'size_band', ...Object.keys(FINANCIALS).flatMap(k => [k, `${k}_period`, `${k}_basis`, `${k}_entity`, `${k}_source`, `${k}_other_figures`]), 'buying_affinity', 'tech_budget_estimate', 'new_offering_budget_estimate', 'verdict', 'pitch_angle', 'growth_business', 'growth_technical', 'growth_play', 'product_solutions', 'product_extras', 'growth_levers', 'case_study', 'path_to_win', 'similar_companies', 'buying_signals', 'buying_functions', 'top_evidence'];
  return [head, ...lastResult.companies.filter(c => !c.hidden).map(c => [c.rank_position, c.name, c.domain, c.fit_score, c.tier, c.willingness_to_buy, ...keys.map(k => c.score_breakdown[k]), c.industry, c.location, c.size_band, ...Object.keys(FINANCIALS).flatMap(k => { const f = c.financials[k]; return f ? [f.value, f.period, f.basis, f.entity, f.url, f.others.map(o => `${o.value} ${o.period} (${o.url})`).join(' | ')] : ['Unknown', '', '', '', '', '']; }), c.buying_capacity?.affinity || '', c.buying_capacity?.tech_budget || '', c.buying_capacity?.new_offering_budget || '', clean(c.verdict), clean(c.pitch_angle), (c.growth_business || []).map(clean).join(' | '), (c.growth_technical || []).map(clean).join(' | '), clean(c.growth_play || ''), (c.product_solutions || []).map(x => `${x.growth_point} -> ${x.how_product_helps}`).join(' | '), (c.product_extras || []).join(' | '), (c.growth_levers || []).map(clean).join(' | '), c.case_study ? `${c.case_study.name}: ${c.case_study.growth}. ${c.case_study.what_they_did} Implemented: ${(c.case_study.implemented || []).join('; ')} (${c.case_study.url})` : (c.peers || []).map(p => `${p.name}: ${p.what_they_did || p.edge} ${p.growth || ''} (${p.url})`).join(' | '), (c.path_to_win || []).map(clean).join(' | '), (c.similar_companies || []).join(' | '), c.buying_signals.map(b => clean(b.signal)).join(' | '), c.buying_functions.join(' | '), c.evidence.filter(e => e.status === 'verified').map(e => `"${e.quote}" (${e.url})`).join(' | ')])];
}

// A readable report to print or save as PDF: one section per company, then its accepted leads and their messages.
function report(r) {
  const li = items => items?.length ? `<ul>${items.map(x => `<li>${esc(clean(x))}</li>`).join('')}</ul>` : '<p class="muted">None found.</p>';
  const companies = r.companies.filter(c => !c.hidden).map(c => {
    const leads = c.people.filter(p => p.saved);
    return `<section>
      <h2>${c.rank_position}. ${esc(c.name)} <span class="score">${c.fit_score} · ${esc(c.tier)}</span></h2>
      <p class="muted">${esc(c.domain || '')} · ${[c.industry, c.location, c.size_band].filter(v => v && v !== 'Unknown').map(esc).join(' · ')}</p>
      <p>${esc(c.summary)}</p>
      <p><b>Willingness to buy: ${esc(c.willingness_to_buy)}.</b> ${esc(clean(c.verdict))}</p>
      ${c.pitch_angle ? `<p><b>Pitch angle:</b> ${esc(clean(c.pitch_angle))}</p>` : ''}
      <h3>Financials</h3><table>${Object.entries(FINANCIALS).map(([k, label]) => `<tr><td>${label}</td><td>${c.financials[k] ? `${esc(c.financials[k].value)} <span class="muted">${esc(c.financials[k].period)} · ${esc(host(c.financials[k].url))}</span>` : '<span class="muted">Unknown</span>'}</td></tr>`).join('')}${c.buying_capacity ? `<tr><td>Affinity to buy</td><td>${esc(c.buying_capacity.affinity)}</td></tr>${c.buying_capacity.new_offering_budget ? `<tr><td>Budget for new offerings</td><td>${esc(c.buying_capacity.new_offering_budget)} <span class="muted">estimate</span></td></tr>` : ''}` : ''}</table>
      ${c.growth_business?.length ? `<div class="two"><div><h3>Business growth</h3>${li(c.growth_business)}</div><div><h3>Technical growth</h3>${li(c.growth_technical)}</div></div>` : ''}
      ${c.growth_play ? `<h3>Recommendation: how our product helps them grow</h3><p>${esc(clean(c.growth_play))}</p>${li((c.product_solutions || []).map(x => `${x.growth_point} → ${x.how_product_helps}`).concat(c.product_extras || []).concat(c.growth_levers || []))}` : ''}
      ${c.case_study ? `<h3>Case study: ${esc(c.case_study.name)}</h3><p><b>${esc(c.case_study.growth)}</b></p><p>${esc(clean(c.case_study.what_they_did))}</p>${c.case_study.implemented?.length ? `<p><b>What they implemented:</b></p>${li(c.case_study.implemented)}` : ''}<p><b>How our product gets this company there:</b></p>${li(c.case_study.how_product_helps)}<p class="muted">“${esc(c.case_study.quote)}” · ${esc(c.case_study.url)}</p>` : ''}
      ${groupOf(c).length ? `<p><b>Group &amp; related companies:</b> ${groupOf(c).map(esc).join(' · ')}</p>` : ''}
      <div class="two"><div><h3>Why they'd buy</h3>${li(c.fit_reasons)}</div><div><h3>Why they might not</h3>${li(c.objections)}</div></div>
      ${c.path_to_win?.length ? `<h3>How to win them</h3>${li(c.path_to_win)}` : ''}
      ${leads.length ? `<h3>Accepted leads</h3>${leads.map(p => `<div class="lead"><b>${esc(p.name)}</b>, ${esc(p.title || '')}${p.email ? ` · ${esc(p.email)}` : ''}${p.profile_url ? ` · ${esc(p.profile_url)}` : ''}
        ${p.message ? `<p><b>Subject:</b> ${esc(p.message.subject)}</p><p class="pre">${esc(p.message.email)}</p><p><b>LinkedIn note:</b> ${esc(p.message.linkedin_note)}</p>` : ''}</div>`).join('')}` : ''}
    </section>`;
  }).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Account research report</title><style>
    body{font:14px/1.55 'Plus Jakarta Sans',Arial,sans-serif;color:#252A34;max-width:820px;margin:32px auto;padding:0 16px}
    h1{font-size:24px;margin:0}h2{font-size:19px;margin:0 0 4px}h3{font-size:13px;font-weight:600;color:#B83B39;margin:16px 0 6px}
    .muted{color:#64748B;font-size:12px}.score{font-size:13px;background:#F1F0EF;border-radius:12px;padding:2px 10px;margin-left:6px}
    section{border-top:2px solid #E15451;padding-top:14px;margin-top:26px;break-inside:auto}table{border-collapse:collapse}td{padding:3px 14px 3px 0;vertical-align:top}
    ul{margin:4px 0;padding-left:20px}.two{display:grid;grid-template-columns:1fr 1fr;gap:20px}.lead{border:1px solid #EEECEB;border-radius:12px;padding:8px 12px;margin:8px 0}.pre{white-space:pre-wrap}
    @media print{body{margin:0}section{break-before:page}section:first-of-type{break-before:auto}}
  </style></head><body><h1>Account research report</h1>
  <p class="muted">${esc(r.campaign?.title || '')} · ${esc(new Date(r.campaign?.generated_at || Date.now()).toLocaleString())} · ${r.companies.length} compan${r.companies.length === 1 ? 'y' : 'ies'}</p>
  <p><b>Product:</b> ${esc(r.campaign?.icp?.product || 'not specified')}</p>${companies}
  <script>addEventListener('load', () => print())</script></body></html>`;
}

$('#dl-go').onclick = async () => {
  if (!lastResult) return;
  const what = $('#dl-what').value, format = $('#dl-format').value, name = what === 'leads' ? 'accepted-leads' : 'company-research';
  if (format === 'json') return download('leads.json', JSON.stringify(lastResult, null, 2), 'application/json');
  if (format === 'pdf') {
    const url = URL.createObjectURL(new Blob([report(lastResult)], { type: 'text/html' }));
    if (!window.open(url)) download('report.html', report(lastResult), 'text/html'); // pop-up blocked: save the report instead
    return;
  }
  const rows = table(what);
  if (rows.length < 2) return alert(what === 'leads' ? 'Accept some leads first.' : 'No companies to export.');
  if (format === 'csv') return download(`${name}.csv`, rows.map(r => r.map(cell).join(',')).join('\n'), 'text/csv');
  const sheets = [{ name: what === 'leads' ? 'Accepted leads' : 'Companies', rows }];
  const res = await fetch('/api/export.xlsx', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sheets }) });
  if (!res.ok) return alert((await res.json().catch(() => ({}))).error || 'Export failed.');
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(await res.blob()), download: `${name}.xlsx` });
  a.click(); URL.revokeObjectURL(a.href);
};
// JSON and the PDF report always cover everything, so "What" only matters for the tables.
$('#dl-format').onchange = () => { $('#dl-what').disabled = ['json', 'pdf'].includes($('#dl-format').value); };

// ---------- Find companies from an ideal customer profile ----------
let found = [], foundFor = '';
const foundLine = c => c.domain ? `${c.name}, ${c.domain}` : c.name;
const picked = () => [...document.querySelectorAll('#found-list input:checked')].map(i => found[+i.value]);
const sendLabel = () => { const n = picked().length; $('#found-research').textContent = n ? `Send ${n} to research below` : 'Send to research below'; };
$('#found-list').addEventListener('change', sendLabel);
function showFound() {
  $('#found').hidden = !found.length;
  $('#found-list').innerHTML = found.map((c, i) => `<li class="sug"><input type="checkbox" value="${i}" checked aria-label="Select ${esc(c.name)}">
    <div><b>${esc(c.name)}${c.domain ? ` <a href="${safeUrl('https://' + c.domain)}" target="_blank" rel="noreferrer">${esc(c.domain)}</a>` : ' <span class="hint">website not confirmed</span>'}</b>
    <span>${esc(c.why)}</span><span class="hint">Found on <a href="${safeUrl(c.source)}" target="_blank" rel="noreferrer">${esc(host(c.source))}</a></span></div></li>`).join('');
  $('#find-go').textContent = found.length ? 'Suggest 5 more' : 'Suggest 5 companies';
  sendLabel();
  askClear(false); // a changed list closes any open "clear?" question
}
$('#find-go').onclick = async () => {
  const icp = $('#icp').value.trim(), say = $('#find-status'), button = $('#find-go');
  if (icp !== foundFor) { found = []; foundFor = icp; showFound(); } // a new description starts a new list
  button.disabled = true; say.textContent = found.length ? 'Looking for 5 more…' : 'Searching the web for matching companies…';
  try {
    const res = await fetch('/api/discover', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ search: searchEngine(), icp, exclude: found.map(c => c.name), product: $('#product').value }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    found.push(...data.companies); showFound();
    say.textContent = data.companies.length ? `Found ${data.companies.length}. Untick any you don't want, then research them.` : 'No more companies clearly match. Try a broader description.';
  } catch (err) { say.textContent = err.message; }
  button.disabled = false;
};
$('#found-copy').onclick = async () => {
  const text = picked().map(foundLine).join('\n');
  try { await navigator.clipboard.writeText(text); $('#find-status').textContent = 'Copied. Paste into Companies to research.'; }
  catch { $('#find-status').textContent = text; } // clipboard blocked: show the text so it can be copied by hand
};
// Asked on the page itself: some browsers (like the Claude app's pane) block confirm() pop-ups.
const askClear = show => { $('#clear-confirm').hidden = !show; $('#found-clear').hidden = show; };
$('#found-clear').onclick = () => {
  $('#clear-question').textContent = `Clear all ${found.length} suggestion${found.length === 1 ? '' : 's'}? Getting them back needs a new search.`;
  askClear(true);
};
$('#clear-no').onclick = () => askClear(false);
$('#clear-yes').onclick = () => {
  askClear(false);
  found = []; foundFor = ''; showFound(); $('#find-status').textContent = ''; // the next search starts a fresh list
};
$('#found-research').onclick = () => {
  const lines = picked().map(foundLine);
  if (!lines.length) { $('#find-status').textContent = 'Tick at least one company.'; return; }
  $('#run-form [name=companies]').value = lines.join('\n');
  $('#research').scrollIntoView({ behavior: 'smooth' }); $('#run-form [name=companies]').focus();
};

// ---------- Chat assistant: pick a researched company, then ask about it ----------
let chatWith = null; // the company being discussed: {run_id, company_id, name, ...}
const chatLog = $('#chat-log');
const postJson = async (url, body) => {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ search: searchEngine(), ...body }) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Something went wrong.');
  return data;
};
function openChat(open) {
  $('#chat').hidden = !open; $('#chat-open').setAttribute('aria-expanded', open);
  if (open && !chatWith) pickCompany();
  if (open && chatWith) $('#chat-q').focus();
}
$('#chat-open').onclick = () => openChat(true);
$('#chat-close').onclick = () => openChat(false);
$('#chat-change').onclick = () => pickCompany();

// Answers are plain text: escaped first, then **bold**, "- " bullets and links.
function formatAnswer(text) {
  const inline = s => s.split(/(https?:\/\/[^\s)\]]+)/).map((p, i) => i % 2
    ? `<a href="${safeUrl(p.replace(/[.,;:]+$/, ''))}" target="_blank" rel="noreferrer">${esc(host(p))}</a>`
    : esc(p).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')).join('');
  let html = '', inList = false;
  for (const line of String(text).split('\n')) {
    const item = line.match(/^\s*[-*•]\s+(.*)/);
    if (item) { if (!inList) { html += '<ul>'; inList = true; } html += `<li>${inline(item[1])}</li>`; continue; }
    if (inList) { html += '</ul>'; inList = false; }
    if (line.trim()) html += `<p>${inline(line)}</p>`;
  }
  return html + (inList ? '</ul>' : '');
}
function addMsg(who, html) {
  const div = document.createElement('div');
  div.className = `msg ${who}`; div.innerHTML = html;
  chatLog.append(div); chatLog.scrollTop = chatLog.scrollHeight;
  return div;
}
function chips(items) {
  const box = document.createElement('div'); box.className = 'chips';
  for (const [label, act] of items) {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: label });
    b.onclick = () => { box.remove(); act(); };
    box.append(b);
  }
  chatLog.append(box); chatLog.scrollTop = chatLog.scrollHeight;
}
const answerHtml = m => formatAnswer(m.text) + (m.sources?.length
  ? `<span class="mini">Web: ${m.sources.map(u => `<a href="${safeUrl(u)}" target="_blank" rel="noreferrer">${esc(host(u))}</a>`).join(' · ')}</span>` : '');

const typing = label => `<span class="typing" role="status" aria-label="${esc(label)}"><i></i><i></i><i></i></span>`;
async function pickCompany() {
  chatWith = null; $('#chat-form').hidden = true; $('#chat-change').hidden = true; chatLog.innerHTML = '';
  $('#chat-name').textContent = 'Research assistant'; $('#chat-sub').textContent = 'Answers from your research';
  const wait = addMsg('bot', typing('Loading your researched companies'));
  try {
    const { companies } = await postJson('/api/chat/companies', {});
    wait.remove();
    if (!companies.length) return addMsg('bot', '<p>No researched companies yet. Research one first, then ask about it here.</p>');
    companySearch(companies);
  } catch (err) { wait.innerHTML = `<p>${esc(err.message)}</p>`; }
}

// Every researched company, newest first: the ones already asked about on top, a filter box and two chips to narrow it.
function companySearch(companies) {
  const box = document.createElement('div'); box.className = 'company-search';
  let only = 'all';
  box.innerHTML = '<input type="search" placeholder="Search a researched company…" aria-label="Search a researched company"><div class="chips flat pick-chips"></div><div class="pick-groups"></div><span class="mini">Every company you have researched, newest first. Pick one to continue its chat.</span>';
  const input = box.querySelector('input'), chipBox = box.querySelector('.pick-chips'), groups = box.querySelector('.pick-groups');
  const asked = c => c.messages > 0;
  const row = c => `<button type="button" class="pick-row" data-i="${companies.indexOf(c)}"><span class="sc ${scoreClass(c.fit_score)}">${esc(c.fit_score ?? '–')}</span><span class="pick-name"><b>${esc(c.name)}</b><small>${esc(c.tier || '')}${c.at ? ` · researched ${esc(new Date(c.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }))}` : ''}</small></span>${asked(c) ? `<span class="pick-n">${c.messages} messages</span>` : ''}</button>`;
  const show = () => {
    const q = input.value.trim().toLowerCase();
    const hits = companies.filter(c => (only === 'all' || asked(c)) && (!q || `${c.name} ${c.domain || ''}`.toLowerCase().includes(q)));
    chipBox.innerHTML = [['all', `All ${companies.length}`], ['asked', `Asked before ${companies.filter(asked).length}`]].map(([k, label]) => `<button type="button" class="chip${only === k ? ' on' : ''}" data-only="${k}">${label}</button>`).join('');
    const before = hits.filter(asked), other = hits.filter(c => !asked(c));
    groups.innerHTML = !hits.length ? '<p class="mini">No researched company matches. Research it first, then ask here.</p>'
      : (before.length ? `<div class="pick-h">Asked before</div>${before.map(row).join('')}` : '') + (other.length ? `<div class="pick-h">Other researched companies</div>${other.map(row).join('')}` : '');
  };
  chipBox.onclick = e => { const b = e.target.closest('[data-only]'); if (b) { only = b.dataset.only; show(); } };
  groups.onclick = e => { const b = e.target.closest('.pick-row'); if (b) { box.remove(); chooseCompany(companies[+b.dataset.i]); } };
  input.oninput = show;
  input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); groups.querySelector('.pick-row')?.click(); } }; // Enter takes the first match
  show(); chatLog.append(box); input.focus();
}

async function chooseCompany(c) {
  chatWith = c; chatLog.innerHTML = '';
  $('#chat-change').hidden = false;
  const wait = addMsg('bot', typing('Loading the conversation'));
  try {
    const data = await postJson('/api/chat', { run_id: c.run_id, company_id: c.company_id });
    wait.remove();
    $('#chat-name').textContent = data.name;
    $('#chat-sub').textContent = `Fit ${data.fit_score} · ${data.tier} · answers from your research`;
    // Earlier messages grouped by day, the way the design shows them.
    const today = new Date().toDateString(); let lastDay = '';
    for (const m of data.chat) {
      const d = m.at ? new Date(m.at) : null, day = d ? d.toDateString() : '';
      if (day && day !== lastDay) { lastDay = day; chatLog.append(Object.assign(document.createElement('span'), { className: 'day', textContent: day === today ? 'Today' : `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} · earlier chat` })); }
      addMsg(m.role === 'user' ? 'me' : 'bot', m.role === 'user' ? `<p>${esc(m.text)}</p>` : answerHtml(m));
    }
    if (!data.chat.length) addMsg('bot', `<p>Ask anything about <b>${esc(data.name)}</b>: answers come from its saved research (${esc(data.willingness_to_buy)} willingness to buy).</p>`);
    const fit = (data.fit_score ?? 0) >= 40;
    chips(['How can they grow their revenue?', 'Can our product do this for them?', fit ? 'Who should I contact first, and with what?' : 'What would change their mind about buying?',
      'What is their biggest objection, and how do I answer it?', 'Draft a 3-line opener for their decision maker.'].map(q => [q, () => sendQuestion(q)]));
    $('#chat-form').hidden = false; $('#chat-q').focus();
  } catch (err) { wait.innerHTML = `<p>${esc(err.message)}</p>`; chatWith = null; }
}

async function sendQuestion(question) {
  question = question.trim();
  if (!question || !chatWith) return;
  const go = $('#chat-go'), web = $('#chat-web').checked;
  chatLog.querySelectorAll('.chips').forEach(x => x.remove());
  addMsg('me', `<p>${esc(question)}</p>`);
  const wait = addMsg('bot', typing(web ? 'Searching the web and thinking' : 'Thinking') + (web ? ' <span class="mini">searching the web…</span>' : ''));
  go.disabled = true; $('#chat-q').value = ''; growInput();
  try {
    const data = await postJson('/api/chat', { run_id: chatWith.run_id, company_id: chatWith.company_id, question, web });
    wait.innerHTML = answerHtml(data.chat.at(-1));
  } catch (err) { wait.innerHTML = `<p>${esc(err.message)}</p>`; }
  go.disabled = false; chatLog.scrollTop = chatLog.scrollHeight; $('#chat-q').focus();
}
$('#chat-form').onsubmit = e => { e.preventDefault(); sendQuestion($('#chat-q').value); };
// The question box grows with what you type, up to about five lines.
const growInput = () => { const q = $('#chat-q'); q.style.height = 'auto'; q.style.height = `${Math.min(q.scrollHeight, 120)}px`; };
$('#chat-q').oninput = growInput;
$('#chat-q').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendQuestion($('#chat-q').value); } }; // Shift+Enter = new line

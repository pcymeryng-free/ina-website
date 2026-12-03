/**
 * INA Platform — /api/extract-project-data
 * Vercel serverless function (Node.js runtime, no external dependencies for
 * the request/response path itself — pdf-parse is lazily require()'d, same
 * pattern as every other extraction endpoint, see their headers for why.
 * Pinned to pdf-parse 1.1.4, pure JS, no native @napi-rs/canvas dependency).
 *
 * Pablo (sep 2026): "En forma similar [a Success Cases], cuando se carga un
 * proyecto nuevo se debe tener la opción de hacerlo desde uno o varios PDF
 * y que un agente lea los documentos y obtenga todos los atributos
 * posibles. Luego, permitir la edición de los datos como hasta ahora."
 *
 * Reads ONE OR SEVERAL documents (technical folders, terms of reference,
 * project briefs, feasibility studies, etc.) that the client has ALREADY
 * uploaded to Supabase Storage (project-documents bucket, under
 * `${userId}/tmp-extractions/{timestamp}_{filename}` per file — see
 * assets/platform.js's uploadTempExtractionFile()) — the request body only
 * carries `files: [{storagePath, fileName}, ...]`, never the files' bytes.
 * This replaced an earlier design that sent every PDF directly as base64 in
 * the POST body, which broke in real production with a "413 Content Too
 * Large" on Vercel: Vercel's Node.js serverless functions enforce a hard
 * ~4.5MB request body ceiling that no app-level config can raise, and
 * several small PDFs together crossed it easily. Each file is downloaded
 * server-side via the service-role key (same pattern as
 * api/extract-template-data.js's downloadStorageFile()) and their text is
 * concatenated (same multi-document concatenation approach
 * api/extract-template-data.js already uses for documents already attached
 * to an EXISTING project). There's no project row yet to attach documents
 * to — every storagePath is a TEMPORARY one, deleted by the client right
 * after extraction via deleteTempExtractionFile(), best-effort. Because the
 * service-role key bypasses Storage RLS entirely, this handler manually
 * re-verifies that EACH storagePath's first two segments are
 * `${user.id}/tmp-extractions/` before ever downloading it. Proposes values for
 * every extractable field on app/new-project.html's creation wizard step 1
 * (identity/attributes) and step 3 (budget) — see that file's comment
 * block above its own document-upload zones (step 2) for why FSU/program/
 * other-financing fields are NOT part of this list: those were moved out
 * of project creation entirely and now live on app/project-financing.html,
 * reachable only once the project already exists, so there is nothing here
 * for this endpoint to target for them.
 *
 * Unlike api/extract-template-data.js (a generic engine driven by a
 * caller-supplied field list, since guided templates vary per program),
 * this endpoint's field list is FIXED — new-project.html's creation wizard
 * is the same shape for every project — so the spec lives here as a
 * constant rather than being sent by the client on every call.
 *
 * This is deliberately a PROPOSAL, not a write: it never touches Supabase,
 * every field it returns lands in ordinary editable wizard inputs
 * (assets/platform.js's extractProjectData(), app/new-project.html's
 * "Cargar desde uno o varios PDF" box) for the user to review/correct —
 * "permitir la edición de los datos como hasta ahora" — before Step 1's
 * usual "Continue" button actually calls createProject().
 *
 * NOT gated to advisor/admin (unlike extract-success-case.js/
 * extract-business-card.js) — creating a project has never required a
 * special role (see app/new-project.html's init(), just requireAuth()), so
 * this endpoint only verifies the caller has a valid session.
 *
 * Text-only extraction (pdf-parse), no vision call — same LLM_PROVIDER
 * switch/credentials as AI Analysis/Autocomplete (anthropic/groq/bedrock/
 * bedrock-mock/local — see api/analyze-project.js's file header for what
 * each env var does).
 *
 * Required environment variables: same LLM_PROVIDER switch + per-provider
 * credentials as api/analyze-project.js, plus SUPABASE_URL/
 * SUPABASE_SERVICE_ROLE_KEY/SUPABASE_ANON_KEY (used only to verify the
 * caller's session — never to write anything).
 */

const GROQ_MODEL_DEFAULT = 'openai/gpt-oss-120b'; // see api/analyze-project.js's header — Groq deprecated the previous default 08/16/26
const BEDROCK_MODEL_DEFAULT = 'meta.llama3-3-70b-instruct-v1:0';
const BEDROCK_REGION_DEFAULT = 'us-east-1';
const LOCAL_LLM_BASE_URL_DEFAULT = 'http://localhost:11434/v1';

const MAX_FILES = 5;
// Raised from 8000/30000 (sep 2026) — budget figures and other financial
// detail are frequently in a table/annex well into a technical folder
// (pliego, carpeta técnica), past where the old 8000-char-per-doc cutoff
// landed, so budgetAmount/budgetAmountUsd/exchangeRate/
// financingRequiredPercentage came back null even when the document
// stated them clearly. The configured models all comfortably handle
// 60000 chars (~15-20k tokens) of input well within their context
// windows, so there's no real cost to extending the cutoff rather than
// truncating.
const MAX_CHARS_PER_DOC = 20000;
const MAX_TOTAL_CHARS = 60000;

// Groq's free "on_demand" tier caps a single request at its tokens-per-
// minute limit (8000 for openai/gpt-oss-120b), counting the prompt PLUS
// max_tokens. With the ~2.5k-token system prompt and a 6000 max_tokens,
// even a few pages of document overflowed it (oct 2026, "Presupuesto
// preliminar Data Center CALF.pdf": "413 Request too large … Limit 8000,
// Requested 14939"). So on Groq: a smaller output reservation, low
// reasoning effort, and only the passages of each document most likely to
// hold project data (selectProjectPassages() below), sized to what's left.
// GROQ_TPM_LIMIT overrides the 8000 after upgrading the Groq tier.
const GROQ_MAX_TOKENS = 2800;
const CHARS_PER_TOKEN = 3; // conservative for Spanish PDF text
function groqDocCharBudget(systemPrompt, tpmLimit) {
  const promptTokens = Math.ceil(systemPrompt.length / CHARS_PER_TOKEN);
  const left = tpmLimit - GROQ_MAX_TOKENS - promptTokens - 300;
  return Math.max(3000, left * CHARS_PER_TOKEN);
}

const PROJECT_KEYWORDS = /presupuest|budget|inversi[oó]n|investment|capex|opex|monto|importe|costo|cost\b|total|u\$s|us\$|usd|ars|\$\s?\d|tipo de cambio|exchange rate|cotizaci|financ|duraci[oó]n|duration|plazo|cronograma|schedule|mes(es)?\b|months?\b|d[ií]as\b|days\b|fase|etapa|phase|beneficiari|usuarios|habitantes|poblaci[oó]n|comitente|cooperativa|municipalidad|municipio|empresa|entidad|organismo|objeto|alcance|scope|prioridad|criticidad|complejidad/i;
// Table-of-contents lines ("1.2 Ubicación · · · · · · 4") and bare page
// numbers match plenty of keywords / eat budget but carry no data.
const TOC_LINE = /([·.]\s?){6,}|^\s*[·.\s]*\s*\d*\s*$/;

// Line windows around keyword hits, densest first, put back in document
// order — same approach as api/suggest-risks.js's selectRiskPassages().
// Always keeps the opening (title, issuing entity, project name).
function selectProjectPassages(text, budget) {
  // Running page headers/footers repeat on every page — keep one copy.
  const counts = new Map();
  text.split('\n').forEach((line) => counts.set(line.trim(), (counts.get(line.trim()) || 0) + 1));
  const seen = new Set();
  const lines = text.split('\n').filter((line) => {
    if (TOC_LINE.test(line)) return false;
    const key = line.trim();
    if (counts.get(key) < 3) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const clean = lines.join('\n');
  if (clean.length <= budget) return clean;
  const head = clean.slice(0, Math.min(1500, Math.floor(budget / 4)));
  const rest = clean.slice(head.length).split('\n');
  const windows = [];
  rest.forEach((line, i) => {
    if (!PROJECT_KEYWORDS.test(line)) return;
    const start = Math.max(0, i - 1);
    const end = Math.min(rest.length, i + 6);
    const last = windows[windows.length - 1];
    if (last && start <= last.end) { last.end = end; last.hits += 1; } else windows.push({ start, end, hits: 1 });
  });
  let used = head.length;
  const picked = [];
  [...windows].sort((a, b) => b.hits - a.hits).forEach((w) => {
    const chunk = rest.slice(w.start, w.end).join('\n').trim();
    if (used + chunk.length + 6 > budget) return;
    used += chunk.length + 6;
    picked.push({ start: w.start, chunk });
  });
  return head + picked.sort((a, b) => a.start - b.start).map((p) => `\n[…]\n${p.chunk}`).join('');
}

function json(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

// Groq's "on_demand" free tier caps at a low tokens-per-minute budget
// SHARED across every AI feature on this same account — a 429 with code
// "rate_limit_exceeded" is routine under normal use (more so now that
// max_tokens was raised above — see that comment), not a real failure,
// and Groq's own error body names exactly how long to wait ("Please try
// again in 17.9s"). One automatic retry after that wait turns a transient
// cross-feature collision into a few extra seconds instead of a hard
// error shown to the user. Bounded at 25s so a single retry can't blow
// past this function's maxDuration once the actual model call time is
// added back in. Same helper duplicated across every api/*.js that calls
// Groq (no shared module bundling on Vercel here).
async function fetchGroqWithRetry(body, headers) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  if (res.status !== 429) return res;
  const errBody = await res.clone().json().catch(() => null);
  if ((errBody && errBody.error && errBody.error.code) !== 'rate_limit_exceeded') return res;
  const match = /try again in ([\d.]+)s/i.exec((errBody.error && errBody.error.message) || '');
  const waitMs = Math.min(match ? Math.ceil(parseFloat(match[1]) * 1000) + 500 : 5000, 25000);
  console.warn(`[extract-project-data] Groq rate-limited, retrying once in ${waitMs}ms`);
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  return fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST', headers, body: JSON.stringify(body),
  });
}

/* Same allowlist/CORS approach as api/analyze-project.js — see that file's
   comment for why this stays a small explicit list rather than '*'. */
const ALLOWED_ORIGINS = [
  'https://international-network-advisors.com',
  'https://www.international-network-advisors.com',
];
function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  try {
    return new URL(origin).hostname.endsWith('.vercel.app');
  } catch (e) {
    return false;
  }
}

async function verifyUser(accessToken, { supabaseUrl, anonKey }) {
  const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { apikey: anonKey, Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;
  return res.json();
}

// Same pattern as api/extract-template-data.js's downloadStorageFile() —
// server-side read of the project-documents bucket via the service-role
// key, so the request body never has to carry any file's bytes.
async function downloadStorageFile(storagePath, { supabaseUrl, serviceKey }) {
  const res = await fetch(
    `${supabaseUrl}/storage/v1/object/project-documents/${storagePath}`,
    { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
  );
  if (!res.ok) return null;
  const arrayBuffer = await res.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

/* Fixed field spec for app/new-project.html's wizard — step 1 (identity/
   attributes) + step 3 (budget). Kept in the exact same {key,label,type,
   options} shape api/extract-template-data.js uses, and select
   allowed_values copied verbatim from assets/platform.js's PROJECT_TYPES/
   ENTITY_TYPES/COUNTRIES_AMERICAS/PRIORITY_LABELS/CRITICALITY_LABELS/
   COMPLEXITY_LABELS/DURATION_UNIT_LABELS constants — duplicated here
   (rather than imported) since this file runs standalone on Vercel with no
   shared module bundling, same reasoning as extract-success-case.js's
   ALLOWED_SECTORS. Keep this list in sync if those taxonomies ever change,
   and if new-project.html ever grows new step-1/3 fields. */
const PROJECT_TYPE_VALUES = [
  'submarine_cable', 'fiber_backbone_last_mile', 'fixed_wireless_access',
  'wholesale_neutral_network', 'ai_datacenter', 'satellite_constellation',
  'early_warning_system', 'passive_infrastructure', 'private_network', 'other',
];
// assets/platform.js's VERTICALS — projects.verticals (migration_v86).
const VERTICAL_VALUES = ['mining', 'oil_gas', 'agro'];
const ENTITY_TYPE_VALUES = [
  'regulator', 'national_gov', 'provincial_gov', 'municipal_gov',
  'isp', 'manufacturer', 'integrator', 'other',
];
const COUNTRY_VALUES = [
  'Antigua and Barbuda', 'Argentina', 'Bahamas', 'Barbados', 'Belize', 'Bolivia', 'Brazil',
  'Canada', 'Chile', 'Colombia', 'Costa Rica', 'Cuba', 'Dominica', 'Dominican Republic',
  'Ecuador', 'El Salvador', 'Grenada', 'Guatemala', 'Guyana', 'Haiti', 'Honduras', 'Jamaica',
  'Mexico', 'Nicaragua', 'Panama', 'Paraguay', 'Peru', 'Saint Kitts and Nevis', 'Saint Lucia',
  'Saint Vincent and the Grenadines', 'Suriname', 'Trinidad and Tobago', 'United States',
  'Uruguay', 'Venezuela',
];
const TIER_VALUES = ['low', 'medium', 'high'];
const DURATION_UNIT_VALUES = ['days', 'months'];

const FIELDS = [
  { key: 'name', label: 'Project name', type: 'text' },
  { key: 'projectType', label: 'Project type', type: 'select', options: PROJECT_TYPE_VALUES.map((v) => ({ value: v })) },
  { key: 'verticals', label: 'Industry vertical(s) the digital infrastructure is built for: mining (mines, mining camps/corridors, critical minerals), oil_gas (oilfields, wells, pipelines, gas plants), agro (farms, agricultural producers, rural agribusiness). Only when the documents say so; general connectivity for households/communities has no vertical', type: 'multiselect', options: VERTICAL_VALUES.map((v) => ({ value: v })) },
  { key: 'generatingEntityName', label: 'Name of the entity/organization behind the project', type: 'text' },
  { key: 'generatingEntityType', label: 'Type of that entity', type: 'select', options: ENTITY_TYPE_VALUES.map((v) => ({ value: v })) },
  { key: 'description', label: 'Project description', type: 'textarea' },
  { key: 'country', label: 'Country', type: 'select', options: COUNTRY_VALUES.map((v) => ({ value: v })) },
  { key: 'beneficiaryCount', label: 'Number of beneficiaries (people/institutions reached)', type: 'text' },
  { key: 'durationValue', label: 'Project duration — the number only (e.g. "18")', type: 'text' },
  { key: 'durationUnit', label: 'Unit for the duration number — days or months', type: 'select', options: DURATION_UNIT_VALUES.map((v) => ({ value: v })) },
  { key: 'priority', label: 'Management priority/urgency of the project', type: 'select', options: TIER_VALUES.map((v) => ({ value: v })) },
  { key: 'technicalCriticality', label: 'Technical criticality (impact if this project fails or is delayed)', type: 'select', options: TIER_VALUES.map((v) => ({ value: v })) },
  { key: 'complexity', label: 'Intrinsic complexity of the project (moving parts, interdependencies, unproven technology)', type: 'select', options: TIER_VALUES.map((v) => ({ value: v })) },
  { key: 'budgetAmount', label: 'Total project budget, in Argentine pesos (ARS) — the number only', type: 'text' },
  { key: 'budgetAmountUsd', label: 'Total project budget, in US dollars (USD) — the number only', type: 'text' },
  { key: 'exchangeRate', label: 'ARS/USD exchange rate used for the budget, if stated', type: 'text' },
  { key: 'financingRequiredPercentage', label: 'Percentage (0-100) of the total budget that still needs external financing', type: 'text' },
];

// English labels for assets/platform.js's DOCUMENT_TYPES values (same 7
// categories app/new-project.html's Step 3 upload zones use) — duplicated
// here for the same reason as every other taxonomy above (this file runs
// standalone on Vercel). Each file in the "Cargar desde uno o varios PDF"
// box now carries the type the person picked for it (oct 2026, previously
// not collected at all); shown to the model as a hint about where to look
// for what (budget more likely in a "financial" doc, team/scope in a
// "technical" one, etc.) — never trusted blindly, just context.
const CATEGORY_LABELS = {
  technical: 'Technical description',
  economic: 'Economic documentation',
  financial: 'Financial documentation',
  bylaws: 'Bylaws / corporate charter',
  administrative: 'Administrative documentation',
  licenses: 'Licenses',
  other: 'Other attachments',
};

function buildFieldsSpec() {
  return FIELDS.map((f) => {
    const spec = { key: f.key, label: f.label, type: f.type };
    if (f.type === 'select' || f.type === 'multiselect') spec.allowed_values = f.options.map((o) => o.value);
    return spec;
  });
}

// Per-agent hint (see migration_v71_agent_hints.sql / app/ai-hints.html) —
// a row of free text an admin can edit live from the platform, fetched
// fresh on every request and appended to buildSystemPrompt()'s output by
// the handler below. Replaces the old api/extract-project-data.hints.js
// static file (oct 2026) — see api/analyze-project.js's matching comment
// for why.
async function getAgentHint(agentKey, { supabaseUrl, serviceKey }) {
  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/agent_hints?agent_key=eq.${agentKey}&select=hint_text`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
    );
    if (!res.ok) return '';
    const rows = await res.json();
    return (rows[0] && rows[0].hint_text) || '';
  } catch (e) { return ''; }
}
function hintsSuffix(text) {
  return text && text.trim() ? `\n\nADDITIONAL GUIDANCE FROM INA:\n${text.trim()}` : '';
}

// Admin-only debug mode (migration_v74_debug_mode.sql / app/debug-log.html)
// — Pablo: "guarda en un log [...] los prompts que se envían a los
// agentes de IA, cuál es la versión de dichos agentes, el tiempo de
// ejecución, los tokens [...] y cualquier información que provea el
// modelo." Checked once per request so every agent file only pays for
// this when it's actually on. AGENT_VERSION is a hook to bump by hand
// whenever this file's prompt changes meaningfully — every agent starts
// at the same value, there's no other versioning scheme today.
const AGENT_VERSION = '1.0';
async function isDebugModeOn({ supabaseUrl, anonKey }) {
  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/app_settings?select=debug_mode&limit=1`, { headers: { apikey: anonKey } });
    if (!res.ok) return false;
    const rows = await res.json();
    return !!(rows[0] && rows[0].debug_mode);
  } catch (e) { return false; }
}
// Service-role (bypasses RLS — a server-side write, no calling user's own
// session to scope it to). Awaited by the handler so the row is actually
// written before the function's execution context can be frozen post-
// response, but never lets a logging failure break the real agent
// response — same discipline as getAgentHint() above.
async function logDebugAgentCall({ supabaseUrl, serviceKey, userId, agentKey, provider, model, durationMs, usage, systemPrompt, userContent, rawResponse }) {
  try {
    await fetch(`${supabaseUrl}/rest/v1/debug_log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
      body: JSON.stringify({
        log_type: 'ai_agent',
        user_id: userId,
        agent_key: agentKey,
        agent_version: AGENT_VERSION,
        provider,
        model,
        duration_ms: durationMs,
        prompt_tokens: (usage && (usage.prompt_tokens ?? usage.input_tokens ?? usage.inputTokens)) ?? null,
        completion_tokens: (usage && (usage.completion_tokens ?? usage.output_tokens ?? usage.outputTokens)) ?? null,
        total_tokens: (usage && (usage.total_tokens ?? usage.totalTokens ?? (((usage.input_tokens ?? usage.inputTokens) || 0) + ((usage.output_tokens ?? usage.outputTokens) || 0)))) ?? null,
        details: { systemPrompt, userContent, usage, rawResponse },
      }),
    });
  } catch (e) { /* swallow — see comment above */ }
}

function buildSystemPrompt(fieldsSpec) {
  return `You are a form-filling assistant for INA (International Network Advisors)'s project intake platform. You will be given the text of one or more documents describing a proposed digital-infrastructure/connectivity project (a technical folder, terms of reference, project brief, feasibility study, etc.) and a list of form fields that need values to help create a new project record. Your goal is to extract as much real, stated information as the documents actually contain — leave nothing on the table, but never invent anything that isn't there.

Be THOROUGH for every field, not just the obvious ones: read the ENTIRE text of EVERY document provided, start to finish, before concluding a value isn't stated anywhere — relevant detail for any field (budget, duration, beneficiary counts, entity names, etc.) routinely shows up in an annex, a table, or a section well past the introduction, not just the opening paragraphs. Check every document for every field; don't assume a field's answer can only be in one specific document just because of its declared type (see the per-file type note below).

For EACH field in the list, look for a clearly stated or directly inferable value in the documents. If you find one:
- For a "select" field, respond with EXACTLY one of that field's allowed_values — never invent a value outside that list. If nothing in the documents clearly matches one of the allowed values, respond null rather than guessing the closest one.
- For a "multiselect" field, respond with a JSON array of one or more of that field's allowed_values (e.g. ["mining", "oil_gas"]), or null when none clearly applies.
- "private_network" (projectType) is a private LTE/5G network deployed inside a company's own operational perimeter (mine, oilfield, plant, port, farm) — e.g. under Argentina's SPIBA regime (ENACOM Res. 1111/2025). Prefer it over fixed_wireless_access when the network serves the operator's own operations rather than retail subscribers.
- For a "text" field that is actually a plain number (duration, budget, exchange rate, percentage, beneficiary count), respond with just the number, no currency symbols, no thousands separators, no unit text. If the source states a RANGE instead of one figure (e.g. "90-120 days"), report the midpoint (105) rather than leaving it null — same rule used for budget ranges below.
- Budget figures (budgetAmount in ARS, budgetAmountUsd in USD) are often stated in a dedicated budget table, financial annex, or "presupuesto"/"costos" section. If no single total is stated but the budget is broken down by line item and/or by phase, ADD UP every line item/phase figure you find in that currency and report that sum as the total — do this independently for ARS and for USD (a document might state one currency's total directly while only breaking the other down by phase, or vice versa). Report this same computed total in budgetAmount/budgetAmountUsd regardless of whether you also report the individual phases in the "phases" array below — the two are meant to agree.
- Any monetary figure — budgetAmount/budgetAmountUsd at the top level AND each phase's own budgetAmount/budgetAmountUsd below — MUST end up as a single plain number, so resolve these two extremely common formats BEFORE reporting them, never leaving a figure null just because it wasn't already a bare number: (1) a RANGE ("USD 200-350M", "between USD 0.75M and 1.0M", "USD 500M-1.5B+") — take the midpoint of the low and high ends (for an open-ended "X+", treat X itself as both ends); (2) an ABBREVIATED/scaled figure ("USD 200M", "USD 1.5B", "ARS 50MM", "$3.2 mil millones", "US$1.2bn") — expand K/thousand/mil to ×1,000, M/MM/million/millón(es) to ×1,000,000, and B/billion/bn/mil millones to ×1,000,000,000 before writing the final number. Combine both rules when a figure is a scaled range (e.g. "USD 200-350M" → midpoint 275, then ×1,000,000 → 275000000). Only report null when truly no figure (not even a range) is stated anywhere for that budget.
- Each document below is headed "--- FILE: <name> (declared type: <type>) ---" whenever the person uploading it set a type (Technical/Economic/Financial/Bylaws/Administrative/Licenses/Other) — a useful hint for where to look (a budget is more likely in a "Financial documentation" file, team/scope detail in a "Technical description" one), but treat it only as a hint: read every document regardless of its declared type, since a real document doesn't always match the category it was filed under.
- For "description", write a factual 3-6 sentence summary IN SPANISH (even when the documents are in English — this is the Spanish source field; the platform translates it to English itself), covering what the project is and its main objective — do not just copy a long passage verbatim.
- For "name", propose a short, specific project name/title (a few words) — not a full sentence.

If a field's value is not stated anywhere in the documents, or you are not reasonably confident, respond with null for that field — never guess or fabricate a plausible-sounding answer.

PROJECT PHASES — separately from the fields above, also look for the project being broken down into distinct phases/stages/etapas (e.g. "Fase 1: Permisos y diseño", "Etapa de construcción", "Fase de prueba y puesta en marcha"), each with its own scope and/or budget and/or duration described in the documents. Only report a phase if the documents clearly name or describe it as a distinct stage — do NOT invent a breakdown for a project that's described as a single undifferentiated whole just to have something to report; in that case return an empty phases array. For each real phase found, report:
{"name": "<short phase name/title, in Spanish>", "scope": "<1-3 sentence description in Spanish of what this phase covers, or null if not described>", "budgetAmount": <this phase's own budget in ARS, number only, or null>, "budgetAmountUsd": <this phase's own budget in USD, number only, or null>, "durationValue": <this phase's own duration, number only, or null>, "durationUnit": <"days" or "months", or null>}
A phase needs at least a name to be worth reporting — leave any of the other fields null if that particular detail isn't stated for that phase.

Fields to fill (JSON):
${JSON.stringify(fieldsSpec)}

Respond with ONLY a single valid JSON object — no markdown code fences, no commentary. It must have every field's "key" above as a top-level key, each mapped to either a value (a string — or an array of strings for a "multiselect" field) or null (include every field key exactly once), PLUS one more top-level key, "phases", mapped to an array of phase objects in the shape described above (use an empty array [] if the documents don't clearly describe distinct phases).`;
}

function normalizeExtractedValue(field, raw) {
  if (raw === null || raw === undefined) return null;
  let value = String(raw).trim();
  if (!value || value.toLowerCase() === 'null' || value.toLowerCase() === 'n/a') return null;
  if (field.type === 'multiselect') {
    const allowed = (field.options || []).map((o) => o.value);
    const items = Array.isArray(raw) ? raw : String(raw).split(',');
    const picked = [...new Set(items.map((x) => String(x).trim()).filter((x) => allowed.includes(x)))];
    return picked.length ? picked : null;
  }
  if (field.type === 'select') {
    const allowed = (field.options || []).map((o) => o.value);
    return allowed.includes(value) ? value : null;
  }
  const cap = field.type === 'textarea' ? 3000 : 300;
  return value.slice(0, cap);
}

// Same {key,label,type} shape as the flat FIELDS above would normally
// expect, but phases are a model-proposed ARRAY (count unknown ahead of
// time, unlike every other field here) — validated by hand rather than
// through normalizeExtractedValue(), which assumes one field = one
// top-level key. Caps the array length as cheap insurance against a
// pathological/hallucinated response, same spirit as MAX_FILES above.
const MAX_PHASES = 12;
function normalizePhase(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 200) : '';
  if (!name) return null; // a phase needs at least a name to be worth keeping
  const num = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  return {
    name,
    scope: typeof raw.scope === 'string' && raw.scope.trim() ? raw.scope.trim().slice(0, 1000) : null,
    budgetAmount: num(raw.budgetAmount),
    budgetAmountUsd: num(raw.budgetAmountUsd),
    durationValue: num(raw.durationValue),
    durationUnit: raw.durationUnit === 'days' || raw.durationUnit === 'months' ? raw.durationUnit : null,
  };
}
function normalizePhases(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizePhase).filter(Boolean).slice(0, MAX_PHASES);
}

function guessMediaType(fileName) {
  const ext = ((fileName || '').split('.').pop() || '').toLowerCase();
  return ext === 'pdf' ? 'application/pdf' : null;
}

function parseModelJson(rawText) {
  // Strip a leading <think>...</think> block — same reasoning-model guard
  // as every other extraction endpoint here.
  const withoutThink = (rawText || '').replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, '');
  let cleaned = withoutThink.trim().replace(/^```json\s*/i, '').replace(/```$/, '').trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }
  return JSON.parse(cleaned);
}

/* ---------- Version-diff mode ("Subir versión actualizada") ----------
   Pablo, nov 2026: the same PDF uploaded as a "new version" produced
   proposed changes, because the old flow re-extracted the NEW document
   and compared that against the project — any rewording by the model (or
   any manual edit on the project) showed up as a "change". With
   `previousFiles` in the body this endpoint instead reads both versions'
   text, returns { identical: true } with no model call when the text is
   the same, and otherwise sends the model ONLY the sentences that were
   added/removed between versions (plus a short excerpt of the new version
   for context) and asks which fields — project fields, the caller's
   technical-template fields, and phases — those changes actually alter. */
async function readPdfText(file, { supabaseUrl, serviceKey }) {
  const fileName = (file && file.fileName) || 'document.pdf';
  if (!file || !file.storagePath) return { fileName, skipped: `${fileName} (no storagePath)` };
  if (guessMediaType(fileName) !== 'application/pdf') return { fileName, skipped: `${fileName} (not a PDF)` };
  const pdfBuffer = await downloadStorageFile(file.storagePath, { supabaseUrl, serviceKey });
  if (!pdfBuffer) return { fileName, skipped: `${fileName} (couldn't download)` };
  if (pdfBuffer.length > 40 * 1024 * 1024) return { fileName, skipped: `${fileName} (too large)` };
  let pdfParseFn;
  try { pdfParseFn = require('pdf-parse'); } catch (e) { return { fileName, skipped: `${fileName} (PDF text extraction unavailable in this environment)` }; }
  try {
    const extracted = await pdfParseFn(pdfBuffer);
    const text = (extracted.text || '').trim();
    if (!text) return { fileName, skipped: `${fileName} (no extractable text — likely scanned/image-only)` };
    return { fileName, text };
  } catch (e) {
    return { fileName, skipped: `${fileName} (couldn't parse PDF)` };
  }
}

// Sentences rather than lines: a re-exported PDF often wraps lines at
// different places, which would make every line look "changed".
const BULLETS = /[•▪●◦■□►▶✓✔]/g;
function documentSentences(text) {
  const flat = String(text || '')
    .replace(/-\n(?=\p{Ll})/gu, '') // word hyphenated across a line break
    .replace(/\s+/g, ' ')
    .replace(/([·.]\s?){4,}\s*\d*/g, ' ') // table-of-contents leaders
    .replace(BULLETS, '\n')
    .trim();
  return flat.split(/\n|(?<=[.!?;:])\s+(?=[A-ZÁÉÍÓÚÑ0-9–-])/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 4 && !/^[\d\s.,·–-]+$/.test(x));
}
function sentenceKey(x) {
  return x.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function diffDocuments(oldText, newText) {
  const oldS = documentSentences(oldText);
  const newS = documentSentences(newText);
  const oldKeys = new Set(oldS.map(sentenceKey));
  const newKeys = new Set(newS.map(sentenceKey));
  const uniq = (arr) => { const seen = new Set(); return arr.filter((x) => { const k = sentenceKey(x); if (seen.has(k)) return false; seen.add(k); return true; }); };
  return {
    removed: uniq(oldS.filter((x) => !newKeys.has(sentenceKey(x)))),
    added: uniq(newS.filter((x) => !oldKeys.has(sentenceKey(x)))),
  };
}
function formatDiff({ removed, added }, budget) {
  let out = '';
  let truncated = false;
  const push = (line) => {
    if (out.length + line.length + 1 > budget) { truncated = true; return false; }
    out += line + '\n';
    return true;
  };
  push('REMOVED (present in the previous version, absent from the new one):');
  for (const x of removed) { if (!push(`- ${x}`)) break; }
  if (!removed.length) push('(nothing)');
  push('\nADDED (present in the new version, absent from the previous one):');
  for (const x of added) { if (!push(`+ ${x}`)) break; }
  if (!added.length) push('(nothing)');
  return { text: out, truncated };
}

const MAX_TECH_FIELDS = 150;
function sanitizeTemplateFields(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_TECH_FIELDS).map((f) => {
    if (!f || typeof f.key !== 'string' || !/^[a-zA-Z0-9_]{1,80}$/.test(f.key)) return null;
    const type = ['select', 'textarea', 'text'].includes(f.type) ? f.type : 'text';
    const spec = { key: f.key, label: String(f.label || f.key).slice(0, 60), type };
    if (type === 'select') {
      spec.allowed_values = (Array.isArray(f.options) ? f.options : [])
        .map((o) => (o && typeof o === 'object' ? o.value : o))
        .filter((v) => typeof v === 'string').slice(0, 40);
    }
    return spec;
  }).filter(Boolean);
}
function normalizeTechnicalValue(spec, raw) {
  if (raw === null || raw === undefined) return null;
  const value = String(raw).trim();
  if (!value || value.toLowerCase() === 'null' || value.toLowerCase() === 'n/a') return null;
  if (spec.type === 'select') return (spec.allowed_values || []).includes(value) ? value : null;
  return value.slice(0, spec.type === 'textarea' ? 2000 : 300);
}

function buildVersionDiffPrompt(fieldsSpec, techSpec) {
  return `You compare two versions of a document describing a digital-infrastructure project, for INA (International Network Advisors)'s project platform. You are NOT given the whole documents: you get the sentences that were REMOVED from the previous version and the sentences ADDED in the new version, plus an excerpt of the new version for context only.

Your job: decide which project data the changes between versions actually alter, and give the new value for exactly those.
- Report a field ONLY when the removed/added sentences change its value: a different figure, date, duration, capacity, location, entity, scope, phase, etc. Rewording, reordering, formatting, typo fixes or a sentence split differently are NOT changes — ignore them.
- Never report a field just because the excerpt mentions it: the excerpt is context, not a change.
- When nothing relevant changed, return empty objects. An empty answer is a correct and common answer.
- Write every free-text value in Spanish, even if the document is in English (proper nouns and technical codes stay as they are).
- "select" fields: exactly one of allowed_values, never anything else. "multiselect" fields: a JSON array of allowed_values. Number fields (budget, duration, exchange rate, percentage, beneficiaries): a single plain number — expand K/M/MM/B ("USD 200M" → 200000000) and take the midpoint of a range.
- "description": only if the changes alter what the project is or its main scope; then write a factual 3-6 sentence summary in Spanish of the NEW version.
- Phases: set "phasesChanged" to true only if the changes add or remove a phase, or change a phase's name, scope, budget or duration. Then "phases" is the COMPLETE list of phases in the new version (not just the changed ones), each {"name", "scope", "budgetAmount", "budgetAmountUsd", "durationValue", "durationUnit" ("days"|"months"|null)}, in Spanish. Otherwise "phasesChanged": false and "phases": [].

Project fields (top-level "fields" object):
${JSON.stringify(fieldsSpec)}

Technical-data fields (the "technical" object):
${JSON.stringify(techSpec)}

Respond with ONLY one valid JSON object, no code fences, no commentary, with ONLY the changed keys inside "fields" and "technical" (omit every unchanged key):
{"summary": "<1-2 sentences in Spanish on what changed in the document, or an empty string if nothing relevant changed>", "fields": {}, "technical": {}, "phasesChanged": false, "phases": []}`;
}

async function handleVersionDiff(req, res, { body, files, user, provider, debugOn, extraHints }) {
  const env = process.env;
  const supabaseUrl = env.SUPABASE_URL;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  const prevFiles = body.previousFiles.slice(0, MAX_FILES);
  const [newDoc, oldDoc] = await Promise.all([
    readPdfText(files[0], { supabaseUrl, serviceKey }),
    readPdfText(prevFiles[0], { supabaseUrl, serviceKey }),
  ]);
  const skipped = [newDoc.skipped, oldDoc.skipped].filter(Boolean);
  const empty = { ok: true, mode: 'version_diff', fields: {}, technical: {}, phasesChanged: false, phases: [], summary: '' };
  if (!newDoc.text) return json(res, 200, { ...empty, documentsUsed: [], skipped });
  if (!oldDoc.text) {
    // Can't compare: tell the client so it falls back to the old flow.
    return json(res, 200, { ...empty, comparable: false, documentsUsed: [newDoc.fileName], skipped });
  }
  const sameText = newDoc.text.replace(/\s+/g, ' ').trim() === oldDoc.text.replace(/\s+/g, ' ').trim();
  const diff = diffDocuments(oldDoc.text, newDoc.text);
  if (sameText || (!diff.added.length && !diff.removed.length)) {
    return json(res, 200, { ...empty, comparable: true, identical: true, documentsUsed: [newDoc.fileName], skipped });
  }
  if (provider === 'bedrock-mock') {
    return json(res, 200, { ...empty, comparable: true, identical: false, documentsUsed: [newDoc.fileName], skipped });
  }

  const techSpec = sanitizeTemplateFields(body.templateFields);
  const systemPrompt = buildVersionDiffPrompt(buildFieldsSpec(), techSpec) + hintsSuffix(extraHints);
  const groqTpm = parseInt(env.GROQ_TPM_LIMIT, 10) || 8000;
  const groqOut = 2000;
  const budget = provider === 'groq'
    ? Math.max(3000, (groqTpm - groqOut - Math.ceil(systemPrompt.length / CHARS_PER_TOKEN) - 300) * CHARS_PER_TOKEN)
    : MAX_CHARS_PER_DOC * 2;
  const diffBlock = formatDiff(diff, Math.floor(budget * 0.75));
  const excerptBudget = budget - diffBlock.text.length;
  const excerpt = excerptBudget > 500 ? selectProjectPassages(newDoc.text, excerptBudget) : '';
  const userContent = `CHANGES BETWEEN VERSIONS (${oldDoc.fileName} → ${newDoc.fileName}):\n${diffBlock.text}${diffBlock.truncated ? '\n(list truncated)\n' : ''}\n\nNEW VERSION — EXCERPT FOR CONTEXT ONLY:\n${excerpt || '(omitted)'}`;

  const started = Date.now();
  let result;
  try {
    result = await callModel({ provider, env, systemPrompt, userContent, groqMaxTokens: groqOut });
  } catch (e) {
    if (e && e.status) return json(res, e.status, e.payload);
    throw e;
  }
  if (debugOn) {
    await logDebugAgentCall({
      supabaseUrl, serviceKey, userId: user.id, agentKey: 'extract-project-data', provider, model: result.model,
      durationMs: Date.now() - started, usage: result.usage, systemPrompt, userContent, rawResponse: result.rawText,
    });
  }
  let parsed;
  try {
    parsed = parseModelJson(result.rawText);
  } catch (e) {
    console.error('[extract-project-data] version diff: unparseable output:', (result.rawText || '').slice(0, 2000));
    return json(res, 502, { error: 'Could not parse extraction output', raw: (result.rawText || '').slice(0, 2000) });
  }
  const fields = {};
  const rawFields = (parsed && typeof parsed.fields === 'object' && parsed.fields) || {};
  FIELDS.forEach((f) => {
    const v = normalizeExtractedValue(f, rawFields[f.key]);
    if (v !== null) fields[f.key] = v;
  });
  const technical = {};
  const rawTech = (parsed && typeof parsed.technical === 'object' && parsed.technical) || {};
  techSpec.forEach((spec) => {
    const v = normalizeTechnicalValue(spec, rawTech[spec.key]);
    if (v !== null) technical[spec.key] = v;
  });
  const phases = parsed && parsed.phasesChanged === true ? normalizePhases(parsed.phases) : [];
  return json(res, 200, {
    ok: true,
    mode: 'version_diff',
    comparable: true,
    identical: false,
    summary: typeof parsed.summary === 'string' ? parsed.summary.slice(0, 600) : '',
    fields,
    technical,
    phasesChanged: phases.length > 0,
    phases,
    diffStats: { added: diff.added.length, removed: diff.removed.length, truncated: diffBlock.truncated },
    documentsUsed: [newDoc.fileName],
    skipped,
  });
}

// One model call on whichever LLM_PROVIDER is configured. Returns
// { rawText, model, usage }; a provider failure throws an Error carrying
// { status, payload } for the handler to send back as-is. Shared by the
// normal extraction and the version-diff mode below.
async function callModel({ provider, env, systemPrompt, userContent, groqMaxTokens }) {
  const {
    ANTHROPIC_API_KEY, CLAUDE_MODEL, GROQ_API_KEY, GROQ_MODEL, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY,
    AWS_REGION, BEDROCK_MODEL_ID, LOCAL_LLM_BASE_URL, LOCAL_LLM_MODEL, LOCAL_LLM_API_KEY,
  } = env;
  let rawText;
  let _debugModel = null;
  let _debugUsage = null;
  if (provider === 'groq') {
    const groqRes = await fetchGroqWithRetry({
      model: GROQ_MODEL || GROQ_MODEL_DEFAULT,
      max_tokens: groqMaxTokens || GROQ_MAX_TOKENS,
      reasoning_effort: 'low',
      temperature: 0,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
    }, { 'Content-Type': 'application/json', Authorization: `Bearer ${GROQ_API_KEY}` });
    if (!groqRes.ok) {
      const errText = await groqRes.text().catch(() => '');
      console.error(`[extract-project-data] Groq request failed (status ${groqRes.status}):`, errText);
      throw Object.assign(new Error('model request failed'), { status: 502, payload: { error: 'Extraction model request failed', detail: errText } });
    }
    const groqData = await groqRes.json();
    rawText = (groqData.choices && groqData.choices[0] && groqData.choices[0].message && groqData.choices[0].message.content) || '';
    _debugModel = GROQ_MODEL || GROQ_MODEL_DEFAULT;
    _debugUsage = groqData.usage;
  } else if (provider === 'local') {
    const localRes = await fetch(`${(LOCAL_LLM_BASE_URL || LOCAL_LLM_BASE_URL_DEFAULT).replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(LOCAL_LLM_API_KEY ? { Authorization: `Bearer ${LOCAL_LLM_API_KEY}` } : {}),
      },
      body: JSON.stringify({
        model: LOCAL_LLM_MODEL,
        max_tokens: 6000,
        temperature: 0,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
      }),
    });
    if (!localRes.ok) {
      const errText = await localRes.text().catch(() => '');
      console.error(`[extract-project-data] local model request failed (status ${localRes.status}):`, errText);
      throw Object.assign(new Error('model request failed'), { status: 502, payload: { error: 'Extraction model request failed (local model)', detail: errText } });
    }
    const localData = await localRes.json();
    rawText = (localData.choices && localData.choices[0] && localData.choices[0].message && localData.choices[0].message.content) || '';
    _debugModel = LOCAL_LLM_MODEL;
    _debugUsage = localData.usage;
  } else if (provider === 'bedrock') {
    try {
      const { BedrockRuntimeClient, ConverseCommand } = require('@aws-sdk/client-bedrock-runtime');
      const bedrockClient = new BedrockRuntimeClient({
        region: AWS_REGION || BEDROCK_REGION_DEFAULT,
        credentials: { accessKeyId: AWS_ACCESS_KEY_ID, secretAccessKey: AWS_SECRET_ACCESS_KEY },
      });
      const bedrockRes = await bedrockClient.send(new ConverseCommand({
        modelId: BEDROCK_MODEL_ID || BEDROCK_MODEL_DEFAULT,
        system: [{ text: systemPrompt }],
        messages: [{ role: 'user', content: [{ text: userContent }] }],
        inferenceConfig: { maxTokens: 6000, temperature: 0 },
      }));
      const outputContent = (bedrockRes.output && bedrockRes.output.message && bedrockRes.output.message.content) || [];
      rawText = outputContent.map((b) => b.text || '').join('');
      _debugModel = BEDROCK_MODEL_ID || BEDROCK_MODEL_DEFAULT;
      _debugUsage = bedrockRes.usage;
    } catch (bedrockErr) {
      console.error('[extract-project-data] Bedrock request failed:', bedrockErr);
      throw Object.assign(new Error('model request failed'), { status: 502, payload: {
        error: 'Extraction model request failed',
        detail: String((bedrockErr && bedrockErr.message) || bedrockErr),
      } });
    }
  } else {
    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL || 'claude-sonnet-5',
        max_tokens: 6000,
        temperature: 0,
        system: systemPrompt,
        messages: [{ role: 'user', content: userContent }],
      }),
    });
    if (!anthropicRes.ok) {
      const errText = await anthropicRes.text().catch(() => '');
      console.error(`[extract-project-data] Anthropic request failed (status ${anthropicRes.status}):`, errText);
      throw Object.assign(new Error('model request failed'), { status: 502, payload: { error: 'Extraction model request failed', detail: errText } });
    }
    const anthropicData = await anthropicRes.json();
    rawText = (anthropicData.content || []).map((b) => (b.type === 'text' ? b.text : '')).join('');
    _debugModel = CLAUDE_MODEL || 'claude-sonnet-5';
    _debugUsage = anthropicData.usage;
  }
  return { rawText, model: _debugModel, usage: _debugUsage };
}

async function handler(req, res) {
  const origin = req.headers.origin;
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    return json(res, 405, { error: 'Method not allowed' });
  }

  const {
    ANTHROPIC_API_KEY,
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY,
    SUPABASE_ANON_KEY,
    CLAUDE_MODEL,
    LLM_PROVIDER,
    GROQ_API_KEY,
    GROQ_MODEL,
    GROQ_TPM_LIMIT,
    AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY,
    AWS_REGION,
    BEDROCK_MODEL_ID,
    LOCAL_LLM_BASE_URL,
    LOCAL_LLM_MODEL,
    LOCAL_LLM_API_KEY,
  } = process.env;

  const provider = (LLM_PROVIDER || 'anthropic').toLowerCase();
  const providerKeyMissing = provider === 'groq'
    ? !GROQ_API_KEY
    : provider === 'bedrock'
      ? (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY)
      : provider === 'bedrock-mock'
        ? false
        : provider === 'local'
          ? !LOCAL_LLM_MODEL
          : !ANTHROPIC_API_KEY;
  if (providerKeyMissing || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) {
    return json(res, 500, {
      error: `Server misconfigured: missing required environment variables (provider: ${provider}).`,
    });
  }

  let body;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  } catch (e) {
    return json(res, 400, { error: 'Invalid JSON body' });
  }
  const files = Array.isArray(body && body.files) ? body.files.slice(0, MAX_FILES) : [];
  if (!files.length) return json(res, 400, { error: 'files (array of {storagePath, fileName}) is required' });

  const authHeader = req.headers.authorization || '';
  const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!accessToken) return json(res, 401, { error: 'Missing Authorization header' });

  try {
    const extraHints = await getAgentHint('extract-project-data', { supabaseUrl: SUPABASE_URL, serviceKey: SUPABASE_SERVICE_ROLE_KEY });
    const user = await verifyUser(accessToken, { supabaseUrl: SUPABASE_URL, anonKey: SUPABASE_ANON_KEY });
    if (!user || !user.id) return json(res, 401, { error: 'Invalid session' });
    const debugOn = await isDebugModeOn({ supabaseUrl: SUPABASE_URL, anonKey: SUPABASE_ANON_KEY });

    // Security-critical: SUPABASE_SERVICE_ROLE_KEY bypasses Storage RLS
    // entirely, so this check is the ONLY thing standing between an
    // authenticated user and someone else's file. uploadTempExtractionFile()
    // in assets/platform.js always writes under `${userId}/tmp-
    // extractions/...`, so refuse any storagePath that doesn't match the
    // CALLING user's own id in that first segment.
    const ownPrefix = `${user.id}/tmp-extractions/`;
    const invalidPath = files.find((f) => !(f && typeof f.storagePath === 'string' && f.storagePath.startsWith(ownPrefix)));
    if (invalidPath) return json(res, 403, { error: 'Invalid storagePath.' });

    // "Subir versión actualizada": compare against the previous version
    // instead of extracting from scratch — see handleVersionDiff().
    if (Array.isArray(body.previousFiles) && body.previousFiles.length) {
      const invalidPrev = body.previousFiles.find((f) => !(f && typeof f.storagePath === 'string' && f.storagePath.startsWith(ownPrefix)));
      if (invalidPrev) return json(res, 403, { error: 'Invalid storagePath.' });
      return handleVersionDiff(req, res, { body, files, user, provider, debugOn, extraHints });
    }

    const fieldsSpec = buildFieldsSpec();

    if (provider === 'bedrock-mock') {
      // No model call, no fabricated values for a data-entry feature (see
      // file header) — every field simply comes back null/not found.
      return json(res, 200, {
        ok: true,
        fields: Object.fromEntries(FIELDS.map((f) => [f.key, null])),
        phases: [],
        documentsUsed: [],
        skipped: files.map((f) => (f && f.fileName) || 'file'),
      });
    }

    const documentsUsed = [];
    const skipped = [];
    let combinedText = '';
    const systemPrompt = buildSystemPrompt(fieldsSpec) + hintsSuffix(extraHints);
    // Per-document text cap: generous everywhere except Groq's free tier
    // (see GROQ_MAX_TOKENS above), where the whole request must fit.
    const pdfCount = files.filter((f) => f && guessMediaType(f.fileName || '') === 'application/pdf').length || 1;
    const groqTpm = parseInt(GROQ_TPM_LIMIT, 10) || 8000;
    const perDocBudget = provider === 'groq'
      ? Math.floor(groqDocCharBudget(systemPrompt, groqTpm) / pdfCount)
      : MAX_CHARS_PER_DOC;

    for (const file of files) {
      const fileName = (file && file.fileName) || 'document.pdf';
      if (!file || !file.storagePath) { skipped.push(`${fileName} (no storagePath)`); continue; }
      if (combinedText.length >= MAX_TOTAL_CHARS) {
        skipped.push(`${fileName} (budget reached)`);
        continue;
      }
      if (guessMediaType(fileName) !== 'application/pdf') {
        skipped.push(`${fileName} (not a PDF)`);
        continue;
      }
      const pdfBuffer = await downloadStorageFile(file.storagePath, {
        supabaseUrl: SUPABASE_URL,
        serviceKey: SUPABASE_SERVICE_ROLE_KEY,
      });
      if (!pdfBuffer) { skipped.push(`${fileName} (couldn't download)`); continue; }
      // Raised from 25MB to 40MB per file (sep 2026, same round as the
      // storagePath rewrite above) — see extract-success-case.js's matching
      // comment: this cap no longer needs to sit under Vercel's request-body
      // ceiling now that files arrive via Storage download, not the body.
      if (pdfBuffer.length > 40 * 1024 * 1024) {
        skipped.push(`${fileName} (too large)`);
        continue;
      }
      // require('pdf-parse') deliberately lazy — see file header and
      // api/analyze-project.js's matching comment (pinned to 1.1.4, the
      // pure-JS line with no @napi-rs/canvas native dependency).
      let pdfParseFn = null;
      try {
        pdfParseFn = require('pdf-parse');
      } catch (loadErr) {
        skipped.push(`${fileName} (PDF text extraction unavailable in this environment)`);
        continue;
      }
      try {
        const extracted = await pdfParseFn(pdfBuffer);
        const text = (extracted.text || '').trim();
        if (text) {
          const categoryLabel = CATEGORY_LABELS[file.category] || null;
          const header = categoryLabel ? `${fileName} (declared type: ${categoryLabel})` : fileName;
          const body = provider === 'groq' ? selectProjectPassages(text, perDocBudget) : text.slice(0, perDocBudget);
          combinedText += `\n\n--- FILE: ${header} ---\n${body}`;
          documentsUsed.push(fileName);
        } else {
          skipped.push(`${fileName} (no extractable text — likely scanned/image-only)`);
        }
      } catch (e) {
        skipped.push(`${fileName} (couldn't parse PDF)`);
      }
    }

    if (!documentsUsed.length) {
      return json(res, 200, {
        ok: true,
        fields: Object.fromEntries(FIELDS.map((f) => [f.key, null])),
        phases: [],
        documentsUsed: [],
        skipped,
      });
    }

    const userContent = `PROJECT DOCUMENTS:\n${combinedText}`;

    // max_tokens below (every provider branch) raised from 3000 to 6000
    // (oct 2026) when the "phases" array was added to the output — up to
    // MAX_PHASES (12) phase objects plus the existing 16 flat fields could
    // otherwise get cut off mid-JSON for a rich/detailed document, same
    // failure mode fixed in api/analyze-project.js's own max_tokens bump.
    const _debugStart = Date.now();
    let rawText; let _debugModel; let _debugUsage;
    try {
      ({ rawText, model: _debugModel, usage: _debugUsage } = await callModel({ provider, env: process.env, systemPrompt, userContent }));
    } catch (e) {
      if (e && e.status) return json(res, e.status, e.payload);
      throw e;
    }

    if (debugOn) {
      await logDebugAgentCall({
        supabaseUrl: SUPABASE_URL, serviceKey: SUPABASE_SERVICE_ROLE_KEY, userId: user.id,
        agentKey: 'extract-project-data', provider, model: _debugModel,
        durationMs: Date.now() - _debugStart, usage: _debugUsage,
        systemPrompt, userContent, rawResponse: rawText,
      });
    }

    let parsed;
    try {
      parsed = parseModelJson(rawText);
    } catch (e) {
      console.error('[extract-project-data] could not parse model output as JSON:', e, '\nraw output (first 2000 chars):', rawText.slice(0, 2000));
      return json(res, 502, { error: 'Could not parse extraction output', raw: rawText.slice(0, 2000) });
    }

    const fields = {};
    FIELDS.forEach((f) => {
      fields[f.key] = normalizeExtractedValue(f, parsed[f.key]);
    });
    const phases = normalizePhases(parsed.phases);

    return json(res, 200, { ok: true, fields, phases, documentsUsed, skipped });
  } catch (err) {
    console.error('[extract-project-data] unhandled error:', err);
    return json(res, 500, { error: 'Extraction failed', detail: String((err && err.message) || err) });
  }
}

module.exports = handler;
module.exports.config = { maxDuration: 60 };

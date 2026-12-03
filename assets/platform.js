/* ============================================================================
   INA Platform — Supabase client + auth/data helpers
   Shared by register.html, login.html, dashboard.html, new-project.html
   and project.html. Vanilla JS, no build step, loaded via <script> tag
   after the Supabase CDN script.
   ============================================================================ */

/* ---------- Configuration ----------
   Fill these in with your own Supabase project's values (Dashboard →
   Project Settings → API). The anon/public key is safe to expose in
   client-side code — Row Level Security policies (see supabase/schema.sql)
   are what actually protect the data, not secrecy of this key. */
const INA_PLATFORM_CONFIG = {
  SUPABASE_URL: 'https://lyyuxoltyyckfppfjbyn.supabase.co',
  SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imx5eXV4b2x0eXlja2ZwcGZqYnluIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODM1MDYyNzIsImV4cCI6MjA5OTA4MjI3Mn0.2Ggj03wA2GILf-26PhDT4ZQx2g9ePI8u1WBLwMN774s',
};

// .trim() guards against accidental stray whitespace/newlines inside the
// quotes above (an easy paste mistake with long keys) breaking the client.
const SUPABASE_URL_CLEAN = (INA_PLATFORM_CONFIG.SUPABASE_URL || '').trim();
const SUPABASE_ANON_KEY_CLEAN = (INA_PLATFORM_CONFIG.SUPABASE_ANON_KEY || '').trim();

// storage: sessionStorage (not the Supabase default of localStorage) —
// Pablo: closing the platform without explicitly signing out should never
// let you back in silently; it should always go through login again. A
// sessionStorage-backed session survives page navigation and reloads
// within the same browser tab (so normal use isn't interrupted), but is
// cleared the moment that tab/window closes, forcing a fresh sign-in next
// time — and since sessionStorage is never shared across tabs/devices to
// begin with, each access point (a second PC, a second tab, a phone) is
// independent of the others by construction, nothing else to change there.
// global.fetch below intercepts every request this client makes — the
// single choke point used to capture DB writes for the admin-only debug
// mode (migration_v74_debug_mode.sql, app/debug-log.html). See
// maybeLogDebugWrite()'s own comment for why this, rather than
// hand-instrumenting every create/update/delete helper in this file.
const supabaseClient = (SUPABASE_URL_CLEAN !== 'YOUR_SUPABASE_URL' && SUPABASE_URL_CLEAN && window.supabase)
  ? window.supabase.createClient(SUPABASE_URL_CLEAN, SUPABASE_ANON_KEY_CLEAN, {
      auth: { storage: window.sessionStorage },
      global: {
        fetch: async (url, options) => {
          const res = await fetch(url, options);
          maybeLogDebugWrite(url, options, res);
          return res;
        },
      },
    })
  : null;

/* ---------- Admin-only debug mode (migration_v74_debug_mode.sql) ----------
   Pablo: "agregar un modo debug que solo lo puede setear el admin y que
   cuando está seteado guarda en un log información de detalle como los
   sql que se aplican a la base de datos [...]". There's no raw SQL
   anywhere in this client — it's 100% PostgREST via supabase-js — and
   hand-instrumenting every create/update/delete helper in this file would
   be a huge, easy-to-miss surface. Instead this wraps the single fetch
   choke point every request already goes through (global.fetch above),
   which catches every write automatically, present and future, with zero
   changes needed at any individual call site. */

// Cached per page load (same style as getCachedNetworkInfo() below) —
// checking app_settings on every single write would double its latency
// for no reason; one flag read per page is enough for a toggle meant to
// be flipped between debugging sessions, not mid-action.
let _debugModeCache = null;
function isDebugModeOn() {
  if (!_debugModeCache) {
    _debugModeCache = (!SUPABASE_URL_CLEAN ? Promise.resolve(false) : fetch(
      `${SUPABASE_URL_CLEAN}/rest/v1/app_settings?select=debug_mode&limit=1`,
      { headers: { apikey: SUPABASE_ANON_KEY_CLEAN } }
    )
      .then((res) => (res.ok ? res.json() : []))
      .then((rows) => !!(rows[0] && rows[0].debug_mode))
      .catch(() => false));
  }
  return _debugModeCache;
}

// Plain fetch() POST, deliberately NOT through supabaseClient.from() —
// going through the wrapped client here would recursively trigger
// maybeLogDebugWrite() on the log write itself. Reads the session
// directly off the raw auth client rather than via INAPlatform.getSession()
// since this is a module-level helper, not an INAPlatform method (no
// `this`). Swallows every error — a failed debug log write must never
// break the real action it's recording, same discipline as logActivity().
async function writeDebugLog(fields) {
  try {
    const { data } = await supabaseClient.auth.getSession();
    const session = data && data.session;
    if (!session) return;
    await fetch(`${SUPABASE_URL_CLEAN}/rest/v1/debug_log`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY_CLEAN,
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ user_id: session.user.id, ...fields }),
    });
  } catch (e) { /* swallow — see comment above */ }
}

// Only acts on an actual write (POST/PATCH/DELETE) to a /rest/v1/<table>
// path — never GET/select (out of scope per Pablo's own call: reads are
// far higher-volume and lower diagnostic value), and never /auth/v1/...
// (not a DB write). Skips debug_log/app_settings themselves so the
// logger never logs itself. res.clone() lets this read the response body
// for logging without disturbing the real caller's own (separate) read of
// the original `res` — Response bodies can only be consumed once.
function maybeLogDebugWrite(url, options, res) {
  try {
    const method = ((options && options.method) || 'GET').toUpperCase();
    if (method !== 'POST' && method !== 'PATCH' && method !== 'DELETE') return;
    const urlStr = String(url);
    const match = urlStr.match(/\/rest\/v1\/([^?]+)/);
    if (!match) return;
    const table = match[1];
    if (table === 'debug_log' || table === 'app_settings') return;
    isDebugModeOn().then((on) => {
      if (!on) return;
      let payload = null;
      try { payload = options && options.body ? JSON.parse(options.body) : null; } catch (e) { /* non-JSON body */ }
      const prefer = (options && options.headers && (options.headers.Prefer || options.headers.prefer)) || '';
      const operation = method === 'DELETE' ? 'delete'
        : method === 'PATCH' ? 'update'
          : /resolution=/.test(prefer) ? 'upsert' : 'insert';
      res.clone().text().then((bodyText) => {
        let response = null;
        try { response = bodyText ? JSON.parse(bodyText) : null; } catch (e) { response = bodyText; }
        writeDebugLog({
          log_type: 'db_write',
          table_name: table,
          operation,
          details: { payload, status: res.status, response },
        });
      }).catch(() => {});
    }).catch(() => {});
  } catch (e) { /* swallow — see writeDebugLog()'s comment */ }
}

/* ---------- Network info for the activity log (see whoami.php) ----------
   Fetched at most once per page load (cached in this module-level
   variable) and reused by every INAPlatform.logActivity() call on that
   page — no point re-hitting whoami.php per action. Same-origin only:
   whoami.php lives at the site root on Bluehost, so this silently
   resolves to {ip:null,country:null} on Vercel/localhost, where the file
   doesn't exist — logActivity() still works there, just without IP/country. */
let _networkInfoPromise = null;
function getCachedNetworkInfo() {
  if (!_networkInfoPromise) {
    _networkInfoPromise = fetch('/whoami.php', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : { ip: null, country: null }))
      .catch(() => ({ ip: null, country: null }));
  }
  return _networkInfoPromise;
}

/* ---------- AI analysis endpoint (Bluehost migration) ----------
   /api/analyze-project.js is a Vercel serverless function; Bluehost has
   no Node.js support, so it stays on Vercel permanently even once the
   site itself is served from Bluehost in production (see
   MIGRACION_BLUEHOST.md Parte 3/4). On the production domain the site and
   the function are no longer same-origin, so this needs an absolute URL
   to the api.* subdomain (CNAME'd to Vercel) instead of the plain
   relative path. Everywhere else — the Vercel dev/test copy, localhost —
   the site and function still share an origin, so the relative path
   keeps working exactly as before. */
const PRODUCTION_HOSTNAMES = ['international-network-advisors.com', 'www.international-network-advisors.com'];
const PRODUCTION_API_ORIGIN = 'https://api.international-network-advisors.com';
function analyzeProjectUrl() {
  if (typeof location !== 'undefined' && PRODUCTION_HOSTNAMES.includes(location.hostname)) {
    return `${PRODUCTION_API_ORIGIN}/analyze-project`;
  }
  return '/api/analyze-project';
}

/* Same reasoning/hosting split as analyzeProjectUrl() above — see
   api/extract-template-data.js, the "Autocomplete from documents" endpoint
   behind app/project-template.html's autofill button. */
function extractTemplateDataUrl() {
  if (typeof location !== 'undefined' && PRODUCTION_HOSTNAMES.includes(location.hostname)) {
    return `${PRODUCTION_API_ORIGIN}/extract-template-data`;
  }
  return '/api/extract-template-data';
}

/* Same reasoning/hosting split as analyzeProjectUrl() above — see
   api/extract-business-card.js, the "Upload from business card" endpoint
   behind app/master-data.html's Contacts tab. */
function extractBusinessCardUrl() {
  if (typeof location !== 'undefined' && PRODUCTION_HOSTNAMES.includes(location.hostname)) {
    return `${PRODUCTION_API_ORIGIN}/extract-business-card`;
  }
  return '/api/extract-business-card';
}

/* Same reasoning/hosting split as analyzeProjectUrl() above — see
   api/extract-success-case.js, the "Cargar desde PDF" button behind
   app/new-success-case.html's create form (Pablo, sep 2026: "El alta de
   un nuevo Success case se debería poder cargar a partir de un documento
   pdf subido a la plataforma. Luego completar los datos restantes, si
   fuera necesario, a mano."). */
function extractSuccessCaseUrl() {
  if (typeof location !== 'undefined' && PRODUCTION_HOSTNAMES.includes(location.hostname)) {
    return `${PRODUCTION_API_ORIGIN}/extract-success-case`;
  }
  return '/api/extract-success-case';
}

/* Same reasoning/hosting split as analyzeProjectUrl() above — see
   api/extract-project-data.js, the "Cargar desde uno o varios PDF" box
   behind app/new-project.html's creation wizard (Pablo, sep 2026: "cuando
   se carga un proyecto nuevo se debe tener la opción de hacerlo desde uno
   o varios PDF y que un agente lea los documentos y obtenga todos los
   atributos posibles"). */
function extractProjectDataUrl() {
  if (typeof location !== 'undefined' && PRODUCTION_HOSTNAMES.includes(location.hostname)) {
    return `${PRODUCTION_API_ORIGIN}/extract-project-data`;
  }
  return '/api/extract-project-data';
}

/* Same reasoning/hosting split as analyzeProjectUrl() above — see
   api/generate-proposal.js, the "Generar borrador con IA" button behind
   app/project.html's Investment Proposal editor section. */
function generateProposalUrl() {
  if (typeof location !== 'undefined' && PRODUCTION_HOSTNAMES.includes(location.hostname)) {
    return `${PRODUCTION_API_ORIGIN}/generate-proposal`;
  }
  return '/api/generate-proposal';
}

/* Same reasoning/hosting split as analyzeProjectUrl() above — see
   api/recommend-financing.js, the "AI financing combination" feature
   (see requestFinancingRecommendation() below). */
function recommendFinancingUrl() {
  if (typeof location !== 'undefined' && PRODUCTION_HOSTNAMES.includes(location.hostname)) {
    return `${PRODUCTION_API_ORIGIN}/recommend-financing`;
  }
  return '/api/recommend-financing';
}

/* Same reasoning/hosting split as analyzeProjectUrl() above — see
   api/promotion-agent.js, the "Agente de Promoción IA" feature (Pablo, sep
   2026: quiere un agente que dictamine si un proyecto está en condiciones
   de ser promovido al siguiente readiness_stage, combinando reglas
   determinísticas — ver promotion_requirements — con juicio cualitativo de
   un LLM). See runPromotionAgent() below. */
function promotionAgentUrl() {
  if (typeof location !== 'undefined' && PRODUCTION_HOSTNAMES.includes(location.hostname)) {
    return `${PRODUCTION_API_ORIGIN}/promotion-agent`;
  }
  return '/api/promotion-agent';
}

/* Same reasoning/hosting split as analyzeProjectUrl() above — see
   api/suggest-risks.js, the "Sugerir riesgos desde documentos" button on
   app/risk-matrix.html (Pablo, oct 2026: the risks analyzed inside a
   project's uploaded PDF weren't showing up in its Risk Matrix). See
   requestRiskSuggestions() below. */
function suggestRisksUrl() {
  if (typeof location !== 'undefined' && PRODUCTION_HOSTNAMES.includes(location.hostname)) {
    return `${PRODUCTION_API_ORIGIN}/suggest-risks`;
  }
  return '/api/suggest-risks';
}

/* Same reasoning/hosting split as analyzeProjectUrl() above — see
   api/translate-project-text.js, ensureEnglishTranslations() below (Pablo,
   oct 2026: "necesito que se traduzcan todos los textos ingresados
   manualmente al idioma seleccionado"). */
function translateProjectTextUrl() {
  if (typeof location !== 'undefined' && PRODUCTION_HOSTNAMES.includes(location.hostname)) {
    return `${PRODUCTION_API_ORIGIN}/translate-project-text`;
  }
  return '/api/translate-project-text';
}

/* Same reasoning/hosting split as analyzeProjectUrl() above — see
   api/manage-user.js, adminCreateUser()/setUserDisabled()/adminDeleteUser()
   below. One endpoint for all three admin user-management actions
   (dispatched by `action` in the POST body) — they used to be three
   separate files (api/create-user.js, api/set-user-disabled.js,
   api/delete-user.js) until the Vercel Hobby plan's 12-Serverless-
   Function-per-deployment cap forced a merge (Pablo, oct 2026 — adding
   api/update-news.js as a 13th function broke every deploy). */
function manageUserUrl() {
  if (typeof location !== 'undefined' && PRODUCTION_HOSTNAMES.includes(location.hostname)) {
    return `${PRODUCTION_API_ORIGIN}/manage-user`;
  }
  return '/api/manage-user';
}

/* Same reasoning/hosting split as analyzeProjectUrl() above — see
   api/_assistant.js, the platform chat assistant (Pablo, nov 2026: "un
   asistente del tipo BOT que responda en lenguaje natural a consultas
   sobre funcionalidades y datos de la plataforma"). See askAssistant() and
   mountAssistant() below. */
function assistantUrl() {
  if (typeof location !== 'undefined' && PRODUCTION_HOSTNAMES.includes(location.hostname)) {
    return `${PRODUCTION_API_ORIGIN}/assistant`;
  }
  return '/api/assistant';
}

/* ---------- Reference data (bilingual) ---------- */

const ROLE_TYPES = [
  { value: 'government_regulator', en: 'Government / Regulator', es: 'Gobierno / Regulador' },
  { value: 'development_finance_institution', en: 'Development Finance Institution', es: 'Institución de Financiamiento para el Desarrollo' },
  { value: 'investor_infrastructure_fund', en: 'Investor / Infrastructure Fund', es: 'Inversor / Fondo de Infraestructura' },
  { value: 'technology_company', en: 'Technology Company', es: 'Empresa Tecnológica' },
  { value: 'other', en: 'Other', es: 'Otro' },
];

const PROJECT_TYPES = [
  { value: 'submarine_cable', en: 'Submarine Cable System', es: 'Sistema de Cable Submarino' },
  { value: 'fiber_backbone_last_mile', en: 'Fiber Backbone / Last Mile', es: 'Backbone de Fibra / Última Milla' },
  { value: 'fixed_wireless_access', en: 'Fixed Wireless Access (FWA)', es: 'Acceso Inalámbrico Fijo (FWA)' },
  { value: 'wholesale_neutral_network', en: 'Neutral Wholesale Network (5G/FWA)', es: 'Red Mayorista Neutral (5G/FWA)' },
  { value: 'ai_datacenter', en: 'Datacenter for AI Workloads', es: 'Datacenter para Cargas de IA' },
  { value: 'satellite_constellation', en: 'Satellite Communications', es: 'Comunicaciones Satelitales' },
  { value: 'early_warning_system', en: 'Early Warning System', es: 'Sistema de Alerta Temprana' },
  { value: 'passive_infrastructure', en: 'Passive Infrastructure (poles, ducts, dark fiber)', es: 'Infraestructura Pasiva (postes, ductos, fibra oscura)' },
  { value: 'private_network', en: 'Private LTE/5G Network', es: 'Red Privada LTE/5G' },
  { value: 'other', en: 'Other', es: 'Otro' },
];

/* ---------- Verticals (projects.verticals / programs.verticals) ----------
   Every INA project is digital infrastructure. PROJECT_TYPES above says
   WHAT technology is deployed; a vertical says WHICH SECTOR it serves — a
   private LTE network in a mine is project_type 'private_network' +
   vertical 'mining'. A project can serve zero, one or several verticals
   (empty = general connectivity, no specific vertical). Programs use the
   same list to declare which verticals they target (empty = any). See
   supabase/migration_v86_verticals_private_network.sql — the CHECK
   constraints there must list exactly these values. */
const VERTICALS = [
  { value: 'mining', en: 'Mining', es: 'Minería' },
  { value: 'oil_gas', en: 'Oil & Gas', es: 'Oil & Gas' },
  { value: 'agro', en: 'Agriculture', es: 'Agro' },
];

/* Relevance of each project type for each vertical (3 = high, 2 = medium,
   1 = low; types not listed = not applicable). Source: INA's survey
   "Infraestructura digital por vertical" (INA_Verticales_Tipos_de_Proyecto.pdf,
   nov 2026) — `inferred: true` marks ratings with no documented case in
   that survey (INA's own judgement, to be validated). Used by
   new-project.html to suggest types once verticals are picked, and passed
   to the AI agents as context (api/_verticals.js keeps its own copy of
   this matrix, since api/ can't import this browser file — keep both in
   sync). */
const VERTICAL_TYPE_RELEVANCE = {
  mining: {
    private_network: { level: 3 },
    satellite_constellation: { level: 3 },
    fiber_backbone_last_mile: { level: 2 },
    ai_datacenter: { level: 2 },
    passive_infrastructure: { level: 2, inferred: true },
    fixed_wireless_access: { level: 1, inferred: true },
    wholesale_neutral_network: { level: 1, inferred: true },
  },
  oil_gas: {
    private_network: { level: 3 },
    satellite_constellation: { level: 3 },
    fiber_backbone_last_mile: { level: 3 },
    ai_datacenter: { level: 2 },
    passive_infrastructure: { level: 2 },
    fixed_wireless_access: { level: 1, inferred: true },
    wholesale_neutral_network: { level: 1, inferred: true },
    submarine_cable: { level: 1, inferred: true },
  },
  agro: {
    satellite_constellation: { level: 3 },
    fiber_backbone_last_mile: { level: 3 },
    fixed_wireless_access: { level: 3, inferred: true },
    wholesale_neutral_network: { level: 3, inferred: true },
    private_network: { level: 2 },
    passive_infrastructure: { level: 2, inferred: true },
    ai_datacenter: { level: 1, inferred: true },
  },
};

const RELEVANCE_LEVEL_LABELS = {
  3: { en: 'High', es: 'Alta' },
  2: { en: 'Medium', es: 'Media' },
  1: { en: 'Low', es: 'Baja' },
};

/* True when a write failed only because the database doesn't have the
   verticals column yet (migration_v86 not run) — callers then retry the
   same write without it, so a deploy that lands before the migration keeps
   saving projects/programs (just without verticals). */
function isMissingVerticalsColumn(error) {
  const text = `${error && error.message} ${error && error.details}`;
  return !!error && /verticals/.test(text) && (error.code === 'PGRST204' || error.code === '42703' || /column/i.test(text));
}

/* Highest relevance of `projectType` across the given verticals, or null
   if it isn't relevant to any of them (or no verticals were given). */
function verticalRelevance(verticals, projectType) {
  let best = null;
  (verticals || []).forEach((v) => {
    const entry = VERTICAL_TYPE_RELEVANCE[v] && VERTICAL_TYPE_RELEVANCE[v][projectType];
    if (entry && (!best || entry.level > best.level)) best = entry;
  });
  return best;
}

/* Project types ranked by relevance for the given verticals, most
   relevant first: [{ value, level, inferred }]. Only types with
   level >= minLevel are returned. */
function relevantTypesForVerticals(verticals, minLevel = 1) {
  return PROJECT_TYPES
    .map((t) => ({ value: t.value, rel: verticalRelevance(verticals, t.value) }))
    .filter((t) => t.rel && t.rel.level >= minLevel)
    // Most relevant first; documented ratings before inferred ones.
    .sort((a, b) => (b.rel.level - a.rel.level) || (Number(!!a.rel.inferred) - Number(!!b.rel.inferred)))
    .map((t) => ({ value: t.value, level: t.rel.level, inferred: !!t.rel.inferred }));
}

/* The 7 project_documents.document_type categories (see
   supabase/migration_v15_document_categories.sql and
   supabase/migration_v24_document_categories_expand.sql). None are required
   at upload time — new-project.html offers seven optional drop zones so
   submitters can organize as they go, the AI document-scanning agent has
   clearly labeled source material, and evaluators can find things faster
   later. */
const DOCUMENT_TYPES = [
  { value: 'technical', en: 'Technical description', es: 'Descripción técnica' },
  { value: 'economic', en: 'Economic documentation', es: 'Documentación económica' },
  { value: 'financial', en: 'Financial documentation', es: 'Documentación financiera' },
  { value: 'bylaws', en: 'Bylaws / corporate charter', es: 'Estatuto' },
  { value: 'administrative', en: 'Administrative documentation', es: 'Documentación administrativa' },
  { value: 'licenses', en: 'Licenses', es: 'Licencias' },
  { value: 'other', en: 'Other attachments', es: 'Otros' },
];

/* Categorías de DOCUMENT_TYPES consideradas "obligatorias" cuando una
   promotion_requirements row tiene require_mandatory_documents=true (ver
   migration_v65_promotion_requirements.sql y evaluatePromotionRequirements()
   más abajo). No existe un flag "obligatorio" en el catálogo de tipos de
   documento en sí — es una decisión de negocio separada, por eso vive acá
   como constante y no como columna de DOCUMENT_TYPES. Técnica + financiera
   son las que un evaluador necesita como mínimo para juzgar viabilidad;
   bylaws/administrative/licenses/other quedan fuera del mínimo (pueden no
   aplicar a todo tipo de proyecto en etapas tempranas).*/
const MANDATORY_DOCUMENT_TYPES = ['technical', 'financial'];

/* ---------- Contracts & Agreements (see migration_v67_contracts.sql) ----------
   A contract links to exactly one of a Project (NDA/SOW/Service Contract
   with whoever submitted it) or a Program (Financing Agreement with a
   financing entity — see app/master-data.html's Financing Programs tab).
   Advisor/admin-only, unlike project_documents/program_documents. */
const CONTRACT_TYPES = [
  { value: 'nda', en: 'NDA (Non-Disclosure Agreement)', es: 'NDA (Acuerdo de Confidencialidad)' },
  { value: 'sow', en: 'SOW (Statement of Work)', es: 'SOW (Alcance de Trabajo)' },
  { value: 'service_contract', en: 'Service Contract', es: 'Contrato de Servicio' },
  { value: 'financing_agreement', en: 'Financing Agreement', es: 'Acuerdo de Financiamiento' },
  { value: 'other', en: 'Other', es: 'Otro' },
];

const CONTRACT_STATUS = [
  { value: 'draft', en: 'Draft', es: 'Borrador' },
  { value: 'sent', en: 'Sent', es: 'Enviado' },
  { value: 'signed', en: 'Signed', es: 'Firmado' },
  { value: 'expired', en: 'Expired', es: 'Vencido' },
  { value: 'terminated', en: 'Terminated', es: 'Rescindido' },
];

/* Which CONTRACT_TYPES values have a template in CONTRACT_TEMPLATES below
   — drives whether app/contracts.html shows the "Generate draft PDF"
   button at all (financing_agreement/other don't have one: financing
   agreements vary too much by financing entity to templatize generically,
   and "other" is a catch-all by definition). */
const CONTRACT_TEMPLATE_TYPES = ['nda', 'sow', 'service_contract'];

/* The order a project engagement is signed in — each stage expects the
   previous one signed first (app/contracts.html warns, doesn't block:
   real life sometimes signs two documents the same day). */
const PROJECT_CONTRACT_SEQUENCE = ['nda', 'sow', 'service_contract'];

/* Starter legal-document text, NOT reviewed by counsel — every one of
   these is a plain-language placeholder meant to get a first draft on
   paper, not a ready-to-sign contract. app/contracts.html shows a
   permanent disclaimer next to the "Generate draft PDF" button; this
   comment is the same warning for whoever next touches this code.
   {{token}} placeholders are substituted by fillContractTemplate() below
   with real data from the linked project or program — INA's own
   name/address and governing law are deliberately left as blanks for
   someone to fill in by hand, since this file has no reliable source for
   them.

   Pablo (oct 2026): INA's engagement with a project always goes NDA ->
   SOW -> Service Contract, and the scope of INA's services is: improve
   the project's presentation (format and content) up to "Investment
   Ready" in INA's workflow, build the best financing proposal, produce
   the documentation financing entities require, and present the project
   to them until financing is obtained. The SOW and the Service Contract
   below spell that scope out, with a typical fee structure (monthly
   retainer + "Investment Ready" milestone fee + success fee on the
   financing obtained) whose amounts are left as [____] blanks. */
const CONTRACT_TEMPLATES = {
  nda: {
    title: { en: 'Mutual Non-Disclosure Agreement', es: 'Acuerdo Mutuo de Confidencialidad' },
    body: {
      en: `This Mutual Non-Disclosure Agreement ("Agreement") is entered into as of {{effective_date}} by and between International Network Advisors ("INA") and {{counterparty_name}} ("Counterparty"), together the "Parties", in connection with {{subject_reference}} (the "Project").

1. PURPOSE. The Counterparty wishes INA to evaluate the Project and to explore the provision of INA's advisory services for its structuring and financing (the "Purpose"). In that context each Party may disclose to the other technical, economic, financial, legal and commercial information about the Project and about its own business.

2. CONFIDENTIAL INFORMATION. "Confidential Information" means any non-public information disclosed by either Party, orally, in writing, through INA's digital platform or in any other form, that is designated as confidential or that reasonably should be understood to be confidential given its nature and the circumstances of disclosure, including the Project's documents, models, budgets and analyses.

3. OBLIGATIONS. The receiving Party shall (a) hold the Confidential Information in strict confidence, (b) not disclose it to any third party without the prior written consent of the disclosing Party, (c) use it solely for the Purpose, and (d) protect it with at least the same degree of care it uses for its own confidential information, and never less than reasonable care.

4. AUTHORIZED DISCLOSURE. INA may share Confidential Information with its directors, employees, Advisory Board members and professional advisors who need to know it for the Purpose and are bound by equivalent confidentiality obligations. Disclosure to financing entities, investors or other third parties shall require the Counterparty's prior written authorization, which may be granted later under a Statement of Work or Service Contract.

5. EXCLUSIONS. Confidential Information does not include information that: (a) is or becomes publicly available through no fault of the receiving Party; (b) was rightfully known by the receiving Party before disclosure; (c) is rightfully received from a third party without breach of any confidentiality obligation; (d) is independently developed without use of the Confidential Information; or (e) must be disclosed by law or court order, in which case the receiving Party shall give prompt notice to the disclosing Party where legally permitted.

6. RETURN OR DESTRUCTION. Upon written request, or at the end of the Purpose, the receiving Party shall return or destroy the Confidential Information, except for copies it is required to keep by law or under its regular backup procedures, which remain subject to this Agreement.

7. TERM. This Agreement shall remain in effect for {{term_years}} year(s) from the effective date. The confidentiality obligations shall survive for two (2) years after its expiration or termination.

8. NO OBLIGATION. This Agreement does not oblige either Party to enter into any further agreement. Any engagement of INA's services shall be governed by a Statement of Work and a Service Contract signed by the Parties.

9. NO LICENSE. Nothing in this Agreement grants any right under any patent, copyright, trademark or other intellectual property right of either Party.

10. GOVERNING LAW AND JURISDICTION. This Agreement shall be governed by the laws of {{governing_law}}. Any dispute shall be submitted to the competent courts of __________.

IN WITNESS WHEREOF, the Parties have executed this Agreement as of the date first written above.`,
      es: `El presente Acuerdo Mutuo de Confidencialidad ("Acuerdo") se celebra con fecha {{effective_date}} entre International Network Advisors ("INA") y {{counterparty_name}} ("Contraparte"), en conjunto las "Partes", en relación con {{subject_reference}} (el "Proyecto").

1. OBJETO. La Contraparte desea que INA evalúe el Proyecto y explorar la prestación de los servicios de asesoría de INA para su estructuración y financiamiento (el "Objeto"). En ese marco, cada Parte podrá revelar a la otra información técnica, económica, financiera, legal y comercial sobre el Proyecto y sobre su propia actividad.

2. INFORMACIÓN CONFIDENCIAL. Se entiende por "Información Confidencial" toda información no pública revelada por cualquiera de las Partes, en forma oral, escrita, a través de la plataforma digital de INA o por cualquier otro medio, que sea designada como confidencial o que razonablemente deba considerarse tal según su naturaleza y las circunstancias de su revelación, incluyendo documentos, modelos, presupuestos y análisis del Proyecto.

3. OBLIGACIONES. La Parte receptora deberá (a) mantener la Información Confidencial en estricta reserva, (b) no divulgarla a terceros sin el consentimiento previo y por escrito de la Parte reveladora, (c) utilizarla exclusivamente para el Objeto, y (d) protegerla con al menos el mismo cuidado que aplica a su propia información confidencial, y nunca menos que un cuidado razonable.

4. DIVULGACIÓN AUTORIZADA. INA podrá compartir la Información Confidencial con sus directores, empleados, miembros de su Advisory Board y asesores profesionales que necesiten conocerla para el Objeto y estén sujetos a obligaciones de confidencialidad equivalentes. La divulgación a entidades de financiamiento, inversores u otros terceros requerirá la autorización previa y por escrito de la Contraparte, que podrá otorgarse posteriormente en un Alcance de Trabajo (SOW) o Contrato de Servicios.

5. EXCLUSIONES. No se considera Información Confidencial aquella que: (a) sea o se torne pública sin culpa de la Parte receptora; (b) fuera legítimamente conocida por la Parte receptora antes de su revelación; (c) sea recibida legítimamente de un tercero sin violación de obligación de confidencialidad alguna; (d) sea desarrollada de forma independiente sin utilizar la Información Confidencial; o (e) deba revelarse por disposición legal u orden judicial, en cuyo caso la Parte receptora notificará de inmediato a la Parte reveladora cuando la ley lo permita.

6. DEVOLUCIÓN O DESTRUCCIÓN. A solicitud escrita, o al finalizar el Objeto, la Parte receptora devolverá o destruirá la Información Confidencial, salvo las copias que deba conservar por ley o por sus procedimientos habituales de respaldo, que seguirán sujetas a este Acuerdo.

7. PLAZO. Este Acuerdo permanecerá vigente por {{term_years}} año(s) desde la fecha de entrada en vigencia. Las obligaciones de confidencialidad subsistirán durante dos (2) años posteriores a su vencimiento o terminación.

8. SIN OBLIGACIÓN DE CONTRATAR. Este Acuerdo no obliga a ninguna de las Partes a celebrar otros acuerdos. Toda contratación de los servicios de INA se regirá por un Alcance de Trabajo (SOW) y un Contrato de Servicios suscriptos por las Partes.

9. SIN LICENCIA. Nada de lo aquí dispuesto otorga derecho alguno sobre patentes, derechos de autor, marcas u otra propiedad intelectual de cualquiera de las Partes.

10. LEY APLICABLE Y JURISDICCIÓN. Este Acuerdo se rige por las leyes de {{governing_law}}. Toda controversia se someterá a los tribunales competentes de __________.

EN FE DE LO CUAL, las Partes suscriben el presente Acuerdo en la fecha arriba indicada.`,
    },
  },
  sow: {
    title: { en: 'Statement of Work — Project Structuring and Financing Advisory', es: 'Alcance de Trabajo (SOW) — Asesoría para la Estructuración y Financiamiento del Proyecto' },
    body: {
      en: `This Statement of Work ("SOW") is entered into as of {{effective_date}} by and between International Network Advisors ("INA") and {{counterparty_name}} ("Client"), in connection with {{subject_reference}} (the "Project"). It defines the scope, deliverables, timeline and fees of the services INA will provide, and will be incorporated as Annex I to the Service Contract the Parties sign. The confidentiality of the information exchanged is governed by the Non-Disclosure Agreement already signed by the Parties.

PROJECT: {{project_name}}
Type: {{project_type}} · Country: {{project_country}} · Estimated investment: {{project_budget}}

1. OBJECTIVE. To take the Project to the "Investment Ready" stage of INA's project workflow and to obtain its financing, by preparing the best possible financing proposal and managing it with financing entities until financing is secured.

2. SCOPE OF SERVICES. INA shall provide the following services:

2.1 Project presentation and readiness (up to "Investment Ready"). Review the Project's documentation and diagnose its gaps using INA's Investment Readiness methodology and digital platform; improve the Project's presentation in both format and content (technical, economic-financial, legal, regulatory and ESG); build or refine the risk matrix and the financial model; and prepare the Project's executive presentation and investment memorandum, until the Project reaches the "Investment Ready" stage of INA's workflow.

2.2 Financing proposal. Identify and evaluate the most suitable sources of financing (multilateral and development banks, development finance institutions, export credit agencies, commercial banks, investment funds, universal service funds and other public programs), and design the best financing structure for the Project (debt, equity, blended finance, guarantees and/or non-reimbursable contributions), reflected in INA's Investment Proposal.

2.3 Documentation required by financing entities. Prepare the documentation each selected financing entity requires: project profiles, concept notes, application forms, financial and technical annexes, environmental and social safeguards, due diligence support and an organized data room.

2.4 Presentations and management until financing. Present the Project to the selected financing entities, coordinate meetings, answer their requests for information, support the negotiation of terms (term sheet) and accompany the Client until the financing agreement is signed.

3. DELIVERABLES AND MILESTONES.
Milestone 1 — Diagnosis and gap-closure plan: [__] weeks from the effective date.
Milestone 2 — Project "Investment Ready" (improved documentation, risk matrix, financial model, executive presentation): [__] months.
Milestone 3 — Investment Proposal and financing structure: [__] months.
Milestone 4 — Application packages submitted to the selected financing entities: [__] months.
Milestone 5 — Financing agreement signed (success event).

4. TIMELINE. The services are estimated to be performed over [__] months from the effective date, subject to the timing of the financing entities.

5. FEES. The Client shall pay INA:
(a) Monthly fee (retainer): USD [______] per month, from the effective date until the success event or the termination of the engagement, invoiced monthly in advance.
(b) Milestone fee: USD [______] when the Project reaches the "Investment Ready" stage (Milestone 2).
(c) Success fee: [__]% of the amount of financing effectively obtained for the Project from entities introduced or managed by INA, payable upon signing of each financing agreement. [__]% of the monthly fees paid shall be credited against the success fee.
(d) Expenses: travel and third-party expenses (translations, certifications, specialized studies) shall be reimbursed at cost, provided they were approved in advance and in writing by the Client.
(e) Fees are stated in US dollars and exclude VAT and other applicable taxes. Invoices shall be paid within thirty (30) days; payments in Argentine pesos shall be made at the Banco de la Nación Argentina selling exchange rate on the day before payment.

6. CLIENT RESPONSIBILITIES. The Client shall provide timely access to the Project's information, documentation and personnel; designate a counterpart with decision-making authority; validate deliverables within ten (10) business days; and authorize INA in writing to share the Project's information with the selected financing entities.

7. EXCLUSIONS. The services do not include legal opinions, accounting audits, detailed engineering, environmental impact studies or regulatory filings in the Client's name, which may be provided by third parties at the Client's expense. INA's obligation is one of means and not of result: INA does not guarantee that financing will be obtained, nor its amount or conditions, which depend on the decisions of the financing entities.

8. ACCEPTANCE. The Parties approve this SOW as the basis of the Service Contract to be signed.

IN WITNESS WHEREOF, the Parties have executed this Statement of Work as of the date first written above.`,
      es: `El presente Alcance de Trabajo ("SOW") se celebra con fecha {{effective_date}} entre International Network Advisors ("INA") y {{counterparty_name}} ("Cliente"), en relación con {{subject_reference}} (el "Proyecto"). Define el alcance, los entregables, los plazos y los honorarios de los servicios que prestará INA, y será incorporado como Anexo I al Contrato de Servicios que suscriban las Partes. La confidencialidad de la información intercambiada se rige por el Acuerdo de Confidencialidad ya suscripto entre las Partes.

PROYECTO: {{project_name}}
Tipo: {{project_type}} · País: {{project_country}} · Inversión estimada: {{project_budget}}

1. OBJETIVO. Llevar el Proyecto a la etapa "Listo para Inversión" del workflow de proyectos de INA y obtener su financiamiento, preparando la mejor propuesta de financiamiento posible y gestionándola ante las entidades de financiamiento hasta conseguirlo.

2. ALCANCE DE LOS SERVICIOS. INA prestará los siguientes servicios:

2.1 Presentación y preparación del Proyecto (hasta "Listo para Inversión"). Revisar la documentación del Proyecto y diagnosticar sus brechas con la metodología de Investment Readiness y la plataforma digital de INA; mejorar la presentación del Proyecto tanto en formato como en contenido (técnico, económico-financiero, legal, regulatorio y ESG); construir o ajustar la matriz de riesgos y el modelo financiero; y preparar la presentación ejecutiva y el memorando de inversión del Proyecto, hasta que alcance la etapa "Listo para Inversión" del workflow de INA.

2.2 Propuesta de financiamiento. Identificar y evaluar las fuentes de financiamiento más adecuadas (bancos multilaterales y de desarrollo, instituciones de financiamiento al desarrollo, agencias de crédito a la exportación, bancos comerciales, fondos de inversión, fondos de servicio universal y otros programas públicos), y diseñar la mejor estructura de financiamiento para el Proyecto (deuda, capital, financiamiento combinado, garantías y/o aportes no reembolsables), plasmada en la Propuesta de Inversión de INA.

2.3 Documentación requerida por las entidades de financiamiento. Preparar la documentación que exija cada entidad de financiamiento seleccionada: perfiles de proyecto, notas conceptuales, formularios de solicitud, anexos financieros y técnicos, salvaguardas ambientales y sociales, soporte para la due diligence y un data room organizado.

2.4 Presentaciones y gestión hasta conseguir el financiamiento. Presentar el Proyecto ante las entidades de financiamiento seleccionadas, coordinar reuniones, responder sus requerimientos de información, apoyar la negociación de condiciones (term sheet) y acompañar al Cliente hasta la firma del acuerdo de financiamiento.

3. ENTREGABLES E HITOS.
Hito 1 — Diagnóstico y plan de cierre de brechas: [__] semanas desde la fecha de entrada en vigencia.
Hito 2 — Proyecto "Listo para Inversión" (documentación mejorada, matriz de riesgos, modelo financiero, presentación ejecutiva): [__] meses.
Hito 3 — Propuesta de Inversión y estructura de financiamiento: [__] meses.
Hito 4 — Carpetas de solicitud presentadas ante las entidades de financiamiento seleccionadas: [__] meses.
Hito 5 — Firma del acuerdo de financiamiento (evento de éxito).

4. PLAZO. Se estima que los servicios se prestarán durante [__] meses desde la fecha de entrada en vigencia, sujeto a los tiempos de las entidades de financiamiento.

5. HONORARIOS. El Cliente abonará a INA:
(a) Honorario mensual (retainer): USD [______] por mes, desde la fecha de entrada en vigencia hasta el evento de éxito o la terminación del encargo, facturado por mes adelantado.
(b) Honorario por hito: USD [______] al alcanzar el Proyecto la etapa "Listo para Inversión" (Hito 2).
(c) Honorario de éxito (success fee): [__]% del monto de financiamiento efectivamente obtenido para el Proyecto de entidades presentadas o gestionadas por INA, pagadero a la firma de cada acuerdo de financiamiento. El [__]% de los honorarios mensuales abonados se descontará del honorario de éxito.
(d) Gastos: los gastos de viaje y de terceros (traducciones, certificaciones, estudios especializados) se reintegrarán al costo, siempre que hayan sido aprobados previamente y por escrito por el Cliente.
(e) Los honorarios se expresan en dólares estadounidenses y no incluyen IVA ni otros impuestos aplicables. Las facturas se abonarán dentro de los treinta (30) días; los pagos en pesos argentinos se realizarán al tipo de cambio vendedor del Banco de la Nación Argentina del día anterior al pago.

6. RESPONSABILIDADES DEL CLIENTE. El Cliente deberá brindar acceso oportuno a la información, documentación y personal del Proyecto; designar un interlocutor con capacidad de decisión; validar los entregables dentro de los diez (10) días hábiles; y autorizar por escrito a INA a compartir la información del Proyecto con las entidades de financiamiento seleccionadas.

7. EXCLUSIONES. Los servicios no incluyen dictámenes legales, auditorías contables, ingeniería de detalle, estudios de impacto ambiental ni trámites regulatorios a nombre del Cliente, que podrán ser provistos por terceros a cargo del Cliente. La obligación de INA es de medios y no de resultado: INA no garantiza la obtención del financiamiento, ni su monto ni sus condiciones, que dependen de las decisiones de las entidades de financiamiento.

8. CONFORMIDAD. Las Partes aprueban este SOW como base del Contrato de Servicios a suscribir.

EN FE DE LO CUAL, las Partes suscriben el presente Alcance de Trabajo en la fecha arriba indicada.`,
    },
  },
  service_contract: {
    title: { en: 'Advisory Services Contract', es: 'Contrato de Servicios de Asesoría' },
    body: {
      en: `This Advisory Services Contract ("Contract") is entered into as of {{effective_date}} by and between International Network Advisors ("INA") and {{counterparty_name}} ("Client"), together the "Parties", in connection with {{subject_reference}} (the "Project").

1. PURPOSE. The Client engages INA to provide advisory services for the structuring and financing of the Project, and INA accepts, under the terms of this Contract and of the Statement of Work signed by the Parties, which is incorporated as Annex I (the "SOW").

2. SERVICES. INA shall: (a) improve the presentation of the Project in format and content until it reaches the "Investment Ready" stage of INA's workflow; (b) prepare the best financing proposal for the Project; (c) generate the documentation required by the financing entities; and (d) present the Project to the financing entities and manage the process until financing is obtained. The detailed scope, deliverables and milestones are those set out in the SOW. Any additional service shall require a new SOW or an amendment signed by both Parties.

3. TERM. This Contract shall commence on {{effective_date}} and continue for {{term_years}} year(s) or until the signing of the financing agreement for the Project, whichever occurs first, unless terminated earlier under Section 12. It may be extended by written agreement of the Parties.

4. INA TEAM AND METHODOLOGY. The services shall be performed by INA's team led by [name of the engagement lead], with the support of INA's Advisory Board members as needed. INA shall work with its Project Structuring Framework methodology and digital platform, and shall report progress to the Client [monthly], through coordination meetings and the status of the Project on INA's platform.

5. FEES AND PAYMENT. The Client shall pay INA the fees set out in the SOW: (a) a monthly fee (retainer); (b) a milestone fee upon the Project reaching "Investment Ready"; and (c) a success fee calculated as a percentage of the financing effectively obtained, payable upon signing of each financing agreement. Invoices shall be paid within thirty (30) days of receipt; late payments shall accrue interest at [__]% per year. Fees exclude VAT and other applicable taxes.

6. EXPENSES. Travel and third-party expenses previously approved in writing by the Client shall be reimbursed at cost against supporting documentation.

7. TAIL PERIOD. The success fee shall also be due on any financing for the Project obtained within twelve (12) months after the termination or expiration of this Contract from financing entities introduced or managed by INA during its term.

8. EXCLUSIVITY. During the term of this Contract, the Client shall not engage other advisors for the same services regarding the Project without INA's prior written consent. [Delete this clause if the engagement is non-exclusive.]

9. CLIENT OBLIGATIONS. The Client shall provide complete, accurate and timely information; designate a counterpart with decision-making authority; validate deliverables within ten (10) business days; and authorize INA to share the Project's information with the financing entities. The Client remains responsible for the accuracy of the information it provides and for its own decisions about the Project and its financing.

10. CONFIDENTIALITY. The Parties' confidentiality obligations are governed by the Non-Disclosure Agreement signed between them, incorporated herein by reference, which shall remain in force during the term of this Contract.

11. INTELLECTUAL PROPERTY. The deliverables prepared specifically for the Project shall belong to the Client once the corresponding fees have been paid. INA retains ownership of its methodologies, tools, templates, platform and prior know-how, and may use the Project as a reference case only with the Client's prior written consent.

12. TERMINATION. Either Party may terminate this Contract without cause with thirty (30) days' prior written notice. Either Party may terminate it immediately upon material breach by the other Party not cured within fifteen (15) days of notice. Upon termination, the Client shall pay the fees accrued up to the termination date, and Section 7 shall apply.

13. LIMITATION OF LIABILITY. INA's obligation is one of means and not of result: INA does not guarantee that financing will be obtained, nor its amount or conditions. INA's total liability under this Contract shall not exceed the fees effectively received in the [twelve (12)] months preceding the claim, and neither Party shall be liable for indirect damages or lost profits.

14. INDEPENDENT CONTRACTOR. INA acts as an independent contractor. Nothing in this Contract creates a partnership, joint venture, agency or employment relationship between the Parties.

15. ASSIGNMENT. Neither Party may assign this Contract without the prior written consent of the other.

16. NOTICES. Notices shall be sent in writing to the addresses and emails stated by the Parties below.

17. GOVERNING LAW AND JURISDICTION. This Contract shall be governed by the laws of {{governing_law}}. Any dispute shall be submitted to the competent courts of __________.

ANNEX I: Statement of Work (SOW) signed by the Parties.

IN WITNESS WHEREOF, the Parties have executed this Contract as of the date first written above.`,
      es: `El presente Contrato de Servicios de Asesoría ("Contrato") se celebra con fecha {{effective_date}} entre International Network Advisors ("INA") y {{counterparty_name}} ("Cliente"), en conjunto las "Partes", en relación con {{subject_reference}} (el "Proyecto").

1. OBJETO. El Cliente contrata a INA para la prestación de servicios de asesoría para la estructuración y el financiamiento del Proyecto, e INA acepta, en los términos de este Contrato y del Alcance de Trabajo suscripto por las Partes, que se incorpora como Anexo I (el "SOW").

2. SERVICIOS. INA deberá: (a) mejorar la presentación del Proyecto en formato y contenido hasta que alcance la etapa "Listo para Inversión" del workflow de INA; (b) armar la mejor propuesta de financiamiento para el Proyecto; (c) generar la documentación requerida por las entidades de financiamiento; y (d) presentar el Proyecto ante las entidades de financiamiento y gestionar el proceso hasta conseguir el financiamiento. El alcance detallado, los entregables y los hitos son los establecidos en el SOW. Todo servicio adicional requerirá un nuevo SOW o una adenda firmada por ambas Partes.

3. PLAZO. Este Contrato entrará en vigencia el {{effective_date}} y se extenderá por {{term_years}} año(s) o hasta la firma del acuerdo de financiamiento del Proyecto, lo que ocurra primero, salvo terminación anticipada conforme a la Cláusula 12. Podrá prorrogarse por acuerdo escrito de las Partes.

4. EQUIPO Y METODOLOGÍA DE INA. Los servicios serán prestados por el equipo de INA liderado por [nombre del responsable del encargo], con el apoyo de miembros del Advisory Board de INA cuando sea necesario. INA trabajará con su metodología Project Structuring Framework y su plataforma digital, e informará el avance al Cliente [mensualmente], mediante reuniones de coordinación y el estado del Proyecto en la plataforma de INA.

5. HONORARIOS Y FORMA DE PAGO. El Cliente abonará a INA los honorarios establecidos en el SOW: (a) un honorario mensual (retainer); (b) un honorario por hito cuando el Proyecto alcance la etapa "Listo para Inversión"; y (c) un honorario de éxito calculado como porcentaje del financiamiento efectivamente obtenido, pagadero a la firma de cada acuerdo de financiamiento. Las facturas se abonarán dentro de los treinta (30) días de recibidas; los pagos en mora devengarán un interés del [__]% anual. Los honorarios no incluyen IVA ni otros impuestos aplicables.

6. GASTOS. Los gastos de viaje y de terceros aprobados previamente y por escrito por el Cliente se reintegrarán al costo, contra presentación de comprobantes.

7. PERÍODO DE COLA (TAIL). El honorario de éxito también se devengará sobre todo financiamiento del Proyecto obtenido dentro de los doce (12) meses posteriores a la terminación o vencimiento de este Contrato de entidades de financiamiento presentadas o gestionadas por INA durante su vigencia.

8. EXCLUSIVIDAD. Durante la vigencia de este Contrato, el Cliente no contratará a otros asesores para los mismos servicios respecto del Proyecto sin el consentimiento previo y por escrito de INA. [Eliminar esta cláusula si el encargo no es exclusivo.]

9. OBLIGACIONES DEL CLIENTE. El Cliente deberá brindar información completa, veraz y oportuna; designar un interlocutor con capacidad de decisión; validar los entregables dentro de los diez (10) días hábiles; y autorizar a INA a compartir la información del Proyecto con las entidades de financiamiento. El Cliente es responsable de la veracidad de la información que provee y de sus propias decisiones sobre el Proyecto y su financiamiento.

10. CONFIDENCIALIDAD. Las obligaciones de confidencialidad de las Partes se rigen por el Acuerdo de Confidencialidad suscripto entre ellas, incorporado aquí por referencia, que se mantendrá vigente durante la vigencia de este Contrato.

11. PROPIEDAD INTELECTUAL. Los entregables elaborados específicamente para el Proyecto serán propiedad del Cliente una vez abonados los honorarios correspondientes. INA conserva la propiedad de sus metodologías, herramientas, templates, plataforma y conocimiento previo, y solo podrá utilizar el Proyecto como caso de referencia con el consentimiento previo y por escrito del Cliente.

12. RESCISIÓN. Cualquiera de las Partes podrá rescindir este Contrato sin causa con un preaviso escrito de treinta (30) días. Cualquiera de las Partes podrá rescindirlo de inmediato ante un incumplimiento grave de la otra que no sea subsanado dentro de los quince (15) días de notificado. En caso de rescisión, el Cliente abonará los honorarios devengados hasta la fecha de terminación, y será de aplicación la Cláusula 7.

13. LIMITACIÓN DE RESPONSABILIDAD. La obligación de INA es de medios y no de resultado: INA no garantiza la obtención del financiamiento, ni su monto ni sus condiciones. La responsabilidad total de INA bajo este Contrato no excederá los honorarios efectivamente percibidos en los [doce (12)] meses anteriores al reclamo, y ninguna de las Partes responderá por daños indirectos o lucro cesante.

14. CONTRATISTA INDEPENDIENTE. INA actúa como contratista independiente. Nada en este Contrato crea una sociedad, joint venture, mandato o relación laboral entre las Partes.

15. CESIÓN. Ninguna de las Partes podrá ceder este Contrato sin el consentimiento previo y por escrito de la otra.

16. NOTIFICACIONES. Las notificaciones se cursarán por escrito a los domicilios y correos electrónicos que las Partes indican al pie.

17. LEY APLICABLE Y JURISDICCIÓN. Este Contrato se rige por las leyes de {{governing_law}}. Toda controversia se someterá a los tribunales competentes de __________.

ANEXO I: Alcance de Trabajo (SOW) suscripto por las Partes.

EN FE DE LO CUAL, las Partes suscriben el presente Contrato en la fecha arriba indicada.`,
    },
  },
};

/* ---------- Roadmaps (regulatory/administrative checklist) ----------
   See supabase/migration_v26_gestion_templates.sql for the full schema.
   roadmap_templates.entity_type / project_roadmaps.entity_type share this
   same 3-value catalog; project_roadmaps.status is separate. */
const ROADMAP_ENTITY_TYPES = [
  { value: 'public', en: 'Public', es: 'Pública' },
  { value: 'private', en: 'Private', es: 'Privada' },
  { value: 'mixed', en: 'Mixed (public + private)', es: 'Mixta (pública y privada)' },
];

const ROADMAP_STATUS = [
  { value: 'pending', en: 'Pending', es: 'Pendiente' },
  { value: 'in_progress', en: 'In progress', es: 'En curso' },
  { value: 'completed', en: 'Completed', es: 'Completada' },
  { value: 'blocked', en: 'Blocked', es: 'Bloqueada' },
];

/* ---------- Entity taxonomy (who generates a project / who performs a
   Roadmap) ----------
   See migration_v27_gestion_instances.sql. Used in three places: (1)
   projects.generating_entity_type — who submitted the project, (2)
   roadmap_templates.allowed_entity_type — an optional restriction on which
   kind of entity may run the whole checklist (e.g. Early Warning System's
   "Alerta Temprana" template is regulator-only), (3)
   roadmap_instances.performing_entity_type — the entity actually running a
   given instance. Deliberately a different, more specific catalog than
   ROADMAP_ENTITY_TYPES above (public/private/mixed), which just tags a
   template step's own general nature. */
const ENTITY_TYPES = [
  { value: 'regulator', en: 'Regulatory body', es: 'Ente regulador' },
  { value: 'national_gov', en: 'National government', es: 'Gobierno nacional' },
  { value: 'provincial_gov', en: 'Provincial government', es: 'Gobierno provincial' },
  { value: 'municipal_gov', en: 'Municipal government', es: 'Gobierno municipal' },
  { value: 'isp', en: 'ISP', es: 'ISP' },
  { value: 'manufacturer', en: 'Manufacturer', es: 'Fabricante' },
  { value: 'integrator', en: 'Integrator', es: 'Integrador' },
  { value: 'other', en: 'Other', es: 'Otro' },
];

/* Sequential status for one step inside a roadmap_instance (see
   ROADMAP_INSTANCE_STATUS below for the instance-level status). Distinct
   from ROADMAP_STATUS (used by the retired project_roadmaps free-form
   checklist) — adds 'skipped' since a sequential workflow lets the user
   decide NOT to complete an optional step and still move on. */
const ROADMAP_INSTANCE_STEP_STATUS = [
  { value: 'pending', en: 'Pending', es: 'Pendiente' },
  { value: 'in_progress', en: 'In progress', es: 'En curso' },
  { value: 'completed', en: 'Completed', es: 'Completado' },
  { value: 'skipped', en: 'Skipped', es: 'Omitido' },
  { value: 'blocked', en: 'Blocked', es: 'Bloqueado' },
];

const ROADMAP_INSTANCE_STATUS = [
  { value: 'in_progress', en: 'In progress', es: 'En curso' },
  { value: 'completed', en: 'Completed', es: 'Completada' },
  { value: 'abandoned', en: 'Abandoned', es: 'Abandonada' },
];

/* ---------- Risk Matrix (app/risk-matrix.html) ----------
   See supabase/migration_v41_project_risks.sql. Item 1 of the "Mediano
   plazo (3–9 meses)" horizon in INA_Project_Structuring_Framework_y_
   Plataforma.pdf (section 9.3) — a structured risk register per project,
   distinct from the freeform text already inside
   framework_analysis.dimensions.risk_mitigation.rationale. Only advisor/
   admin can write (enforced by RLS); the project owner has read-only
   visibility on their own project's risks. */
const RISK_CATEGORIES = [
  { value: 'legal_regulatory', en: 'Legal & Regulatory', es: 'Legal y Regulatorio' },
  { value: 'technical', en: 'Technical', es: 'Técnico' },
  { value: 'financial', en: 'Financial', es: 'Financiero' },
  { value: 'market_demand', en: 'Market & Demand', es: 'Mercado y Demanda' },
  { value: 'environmental_social', en: 'Environmental & Social', es: 'Ambiental y Social' },
  { value: 'governance', en: 'Governance', es: 'Gobernanza' },
  { value: 'operational', en: 'Operational / Execution', es: 'Operativo / Ejecución' },
  { value: 'political', en: 'Political / Country', es: 'Político / País' },
  { value: 'other', en: 'Other', es: 'Otro' },
];

const RISK_STATUS = [
  { value: 'open', en: 'Open', es: 'Abierto' },
  { value: 'mitigating', en: 'Mitigating', es: 'En mitigación' },
  { value: 'monitoring', en: 'Monitoring', es: 'En seguimiento' },
  { value: 'closed', en: 'Closed', es: 'Cerrado' },
];

/* probability * impact, each 1-5, so risk_score ranges 1-25. Bands follow
   the common 5x5 risk-matrix convention (roughly quartered, with the top
   band narrower since it's meant to flag genuinely severe combinations —
   e.g. 5x5, 4x4, 5x3 — rather than just "impact 5" alone). */
const RISK_SCORE_BANDS = [
  { value: 'low', max: 4, en: 'Low', es: 'Bajo' },
  { value: 'medium', max: 9, en: 'Medium', es: 'Medio' },
  { value: 'high', max: 15, en: 'High', es: 'Alto' },
  { value: 'critical', max: 25, en: 'Critical', es: 'Crítico' },
];

function riskScoreBand(score) {
  const band = RISK_SCORE_BANDS.find((b) => score <= b.max) || RISK_SCORE_BANDS[RISK_SCORE_BANDS.length - 1];
  return band.value;
}

function riskScoreBandLabel(score, lang) {
  const band = RISK_SCORE_BANDS.find((b) => score <= b.max) || RISK_SCORE_BANDS[RISK_SCORE_BANDS.length - 1];
  return band[lang];
}

/* ---------- Casos de Éxito (Success Cases) — app/success-cases.html ----------
   See supabase/migration_v59_success_cases.sql. Pablo (sep 2026): "quiero
   que agregues otra dimensión a la plataforma que es Casos de éxito ...
   para que un proyecto nuevo se pueda basar en un caso de éxito, o bien, lo
   tome como referencia." Seeded from Starlink LATAM case studies (see
   supabase/data_success_cases_starlink.sql), but the taxonomy/model is
   generic — 'other' and 'financial_inclusion' exist as forward-looking
   buckets for future non-Starlink entries. Deliberately NOT wired into the
   RBAC_ENTITIES/entityPermission() custom-roles system below (unlike
   master_data/roadmaps/risks) — Pablo's spec was the flat "advisor or
   admin" bar, same shape Financing Programs originally had before
   migration_v46; canManageSuccessCases() reads isAdvisor()/isAdmin()
   directly to match the simpler RLS in migration_v59. */
const SUCCESS_CASE_SECTORS = [
  { value: 'education', en: 'Education', es: 'Educación' },
  { value: 'health', en: 'Health', es: 'Salud' },
  { value: 'emergency_response', en: 'Emergency Response', es: 'Respuesta a Emergencias' },
  { value: 'agriculture', en: 'Agriculture', es: 'Agricultura' },
  { value: 'government', en: 'Government Initiatives', es: 'Iniciativas Gubernamentales' },
  { value: 'financial_inclusion', en: 'Financial Inclusion', es: 'Inclusión Financiera' },
  { value: 'other', en: 'Other', es: 'Otro' },
];

function successCaseSectorLabel(value, lang) {
  const entry = SUCCESS_CASE_SECTORS.find((s) => s.value === value);
  return entry ? entry[lang] : value;
}

/* ---------- Master Data (app/master-data.html) ----------
   See supabase/migration_v44_master_data.sql. A standalone internal
   directory of Contacts, Companies, Products and Public Agencies —
   advisor/admin only, same access pattern as Roadmap Templates. Not yet
   wired into programs.financing_entity / projects.organization /
   profiles.organization, which stay free text for now. */
// Deprecated as of migration_v52 — this was the original multi-tag
// checkbox list (business-role + a first batch of sector tags, migration_v51).
// The Companies form no longer writes to companies.types (superseded by the
// single-select companies.industry / COMPANY_INDUSTRIES below), but the
// column and this list are kept so companyTypeLabel()/companyTypesLabel()
// can still render whatever legacy data existing rows carry.
const COMPANY_TYPES = [
  { value: 'manufacturer', en: 'Manufacturer', es: 'Fabricante' },
  { value: 'service_provider', en: 'Service Provider', es: 'Proveedor de Servicios' },
  { value: 'financial_entity', en: 'Financial Entity', es: 'Entidad Financiera' },
  { value: 'technology', en: 'Technology', es: 'Tecnología' },
  { value: 'telecommunications', en: 'Telecommunications', es: 'Telecomunicaciones' },
  { value: 'consulting', en: 'Consulting', es: 'Consultoría' },
  { value: 'infrastructure_construction', en: 'Infrastructure / Construction', es: 'Infraestructura / Construcción' },
  { value: 'energy', en: 'Energy', es: 'Energía' },
  { value: 'investor_fund', en: 'Investor / Fund', es: 'Inversor / Fondo' },
];

// companies.industry (migration_v52) — a single-select dropdown replacing
// the COMPANY_TYPES checkbox grid above. Pablo asked to merge the original
// 9 COMPANY_TYPES values with a ~22-item industry list he supplied (a
// standard sector classification, the kind used for KYC/sanctions-style
// screening), pick exactly one per company, and enter it via a dropdown
// instead of chips. "Telecommunications" appeared identically in both
// source lists and was de-duplicated to the single 'telecommunications'
// entry below; every other near-overlap (e.g. 'manufacturer' vs
// 'manufacturing', 'infrastructure_construction' vs
// 'construction_engineering') was kept as Pablo asked for a straight
// merge, not a dedup pass. 'other' is a catch-all, consistent with
// DOCUMENT_TYPES and similar closed lists elsewhere in the platform — kept
// pinned last rather than sorted in, same convention as those other lists.
// Alphabetized by English label (same convention as COUNTRIES_AMERICAS) per
// Pablo's request; 'government_non_military' ("Sector público") was
// removed per the same request — see migration_v53_remove_government_industry.sql
// for the matching CHECK-constraint update and reclassification of any
// company that had it set.
const COMPANY_INDUSTRIES = [
  { value: 'aerospace', en: 'Aerospace', es: 'Sector aeroespacial' },
  { value: 'banking_finance_insurance', en: 'Banking, Finance and Insurance', es: 'Banca, finanzas y seguros' },
  { value: 'broadcasting_entertainment', en: 'Broadcasting and Entertainment', es: 'Teledifusión y entretenimiento' },
  { value: 'chemicals_petrochemicals', en: 'Chemicals / Petrochemicals', es: 'Química / petroquímica' },
  { value: 'colocation_hosting_cloud', en: 'Colocation / Hosting / Cloud', es: 'Coubicación / hosting / nube' },
  { value: 'construction_engineering', en: 'Construction and Engineering', es: 'Construcción e ingeniería' },
  { value: 'consulting', en: 'Consulting', es: 'Consultoría' },
  { value: 'education', en: 'Education', es: 'Educación' },
  { value: 'energy', en: 'Energy', es: 'Energía' },
  { value: 'financial_entity', en: 'Financial Entity', es: 'Entidad Financiera' },
  { value: 'fire_alarms_security', en: 'Fire / Alarms / Security', es: 'Incendios / alarmas / seguridad' },
  { value: 'healthcare_non_pharma', en: 'Healthcare (except pharmaceutical)', es: 'Atención sanitaria (excepto sector farmacéutico)' },
  { value: 'infrastructure_construction', en: 'Infrastructure / Construction', es: 'Infraestructura / Construcción' },
  { value: 'investor_fund', en: 'Investor / Fund', es: 'Inversor / Fondo' },
  { value: 'manufacturer', en: 'Manufacturer', es: 'Fabricante' },
  { value: 'manufacturing', en: 'Manufacturing', es: 'Manufactura' },
  { value: 'maritime', en: 'Maritime', es: 'Naval' },
  { value: 'military_defense', en: 'Military / Defense', es: 'Militar / defensa' },
  { value: 'mining_metals', en: 'Mining / Metals', es: 'Minería / metales' },
  { value: 'nuclear_energy', en: 'Nuclear Energy', es: 'Energía nuclear' },
  { value: 'oil_gas_non_petrochemical', en: 'Oil and Gas (except petrochemical)', es: 'Petróleo y gas (excepto petroquímica)' },
  { value: 'power_gas_transmission_distribution', en: 'Power and Gas Transmission and Distribution', es: 'Transmisión y distribución de energía / gas' },
  { value: 'power_generation_non_nuclear', en: 'Power Generation (except nuclear)', es: 'Generación de energía (excepto nuclear)' },
  { value: 'professional_services', en: 'Professional Services', es: 'Servicios profesionales' },
  { value: 'retail_wholesale', en: 'Retail and Wholesale', es: 'Sector minorista y mayorista' },
  { value: 'service_provider', en: 'Service Provider', es: 'Proveedor de Servicios' },
  { value: 'technology', en: 'Technology', es: 'Tecnología' },
  { value: 'telecommunications', en: 'Telecommunications', es: 'Telecomunicaciones' },
  { value: 'transportation', en: 'Transportation', es: 'Transporte' },
  { value: 'other', en: 'Other', es: 'Otro' },
];

const PUBLIC_AGENCY_JURISDICTIONS = [
  { value: 'national', en: 'National', es: 'Nacional' },
  { value: 'provincial', en: 'Provincial', es: 'Provincial' },
  { value: 'municipal', en: 'Municipal', es: 'Municipal' },
  { value: 'international', en: 'International', es: 'Internacional' },
];

/* ---------- RACI (roadmap steps) ----------
   See supabase/migration_v42_roadmap_raci.sql. Item 2 of the same
   "Mediano plazo" horizon — replaces the single "responsible entity" +
   free-form "involved entities" fields on each roadmap step
   (roadmap_template_steps/roadmap_instance_steps) with an explicit
   Responsible/Accountable/Consulted/Informed role per entity. entity_name/
   entity_type/involved_entities are kept on those tables for backward
   compatibility (older reads that don't know about RACI still see
   something sensible) and are derived automatically from the RACI rows on
   save — see replaceRoadmapTemplateSteps() below. */
const RACI_ROLES = [
  { value: 'responsible', letter: 'R', en: 'Responsible', es: 'Responsable' },
  { value: 'accountable', letter: 'A', en: 'Accountable', es: 'Aprobador' },
  { value: 'consulted', letter: 'C', en: 'Consulted', es: 'Consultado' },
  { value: 'informed', letter: 'I', en: 'Informed', es: 'Informado' },
];

function raciRoleLabel(value, lang) {
  return labelFor(RACI_ROLES, value, lang);
}

function raciRoleLetter(value) {
  const entry = RACI_ROLES.find((r) => r.value === value);
  return entry ? entry.letter : '?';
}

/* ---------- Project submission templates (app/project-template.html) ----------
   A structured, guided alternative to typing a project's description from
   scratch — for project types where INA/ENACOM maintains a standard
   attribute template (currently just Datacenter, based on ENACOM's July
   2026 "Template de Presentación de Propuestas — Proyectos de Construcción
   / Instalación de Datacenters"). new-project.html shows a "Fill using
   template" link only for project types with an entry here; the template
   page compiles whatever the submitter fills in into one structured text
   block that gets dropped into the project's free-text `description`
   field (there's no separate DB table for this — the template is purely a
   guided way to write a better description, not a new data model).
   PROJECT_TEMPLATES is keyed by the same project_type values as
   PROJECT_TYPES above; add more entries here (submarine_cable,
   fiber_backbone_last_mile, etc.) the same way to extend this to other
   project types later. */

const DATACENTER_TEMPLATE = {
  title: { en: 'Datacenter project template', es: 'Template de proyecto de Datacenter' },
  intro: {
    en: 'Based on ENACOM’s standard Datacenter proposal template (v3, July 2026) — covers traditional, edge/SME, hybrid and AI (inference/training) datacenters, for presentation to ENACOM and/or to multilateral lenders (CAF, IDB and similar). Fill in whatever you know; anything left blank is simply omitted from the generated description.',
    es: 'Basado en el template estándar de propuestas de Datacenter de ENACOM (v3, julio 2026) — cubre datacenters tradicionales, edge/PyME, híbridos y de IA (inferencia/entrenamiento), para presentación ante ENACOM y/o ante organismos multilaterales de crédito (CAF, BID y similares). Completá lo que sepas; lo que dejes en blanco simplemente no aparece en la descripción generada.',
  },
  sections: [
    {
      key: 'general',
      title: { en: '0. Applicant, project & institutional roles', es: '0. Datos generales del proponente y roles institucionales' },
      fields: [
        {
          key: 'destinatario_presentacion', type: 'select',
          label: { en: 'Presentation addressed to', es: 'Destinatario de la presentación' },
          options: [
            { value: 'enacom', en: 'ENACOM', es: 'ENACOM' },
            { value: 'organismo_multilateral', en: 'Multilateral organization (CAF, IDB, other — specify)', es: 'Organismo multilateral (CAF, BID u otro — especificar)' },
            { value: 'ambos', en: 'Both', es: 'Ambos' },
          ],
        },
        {
          key: 'organismo_ejecutor', type: 'text',
          label: { en: 'Executing agency / counterpart', es: 'Organismo ejecutor / contraparte' },
          placeholder: { en: 'Entity responsible for execution and accountability', es: 'Entidad responsable de la ejecución y rendición de cuentas' },
        },
        {
          key: 'monto_total_solicitado', type: 'text',
          label: { en: 'Total amount requested & currency', es: 'Monto total solicitado y moneda' },
        },
        {
          key: 'roles_institucionales', type: 'textarea',
          label: { en: 'Institutional roles & responsibilities', es: 'Roles y responsabilidades institucionales' },
          placeholder: { en: 'When more than one institutional actor is involved: public/regulatory body, proposing consortium/executor, financing institution, other actors (municipalities, universities, associated ISPs) and their proposed roles', es: 'Cuando el proyecto involucre más de un actor institucional: organismo público/regulador, proponente/consorcio ejecutor, organismo financiador, otros actores (municipios, universidades, ISPs asociados) y el rol propuesto de cada uno' },
        },
      ],
    },
    {
      key: 'classification',
      title: { en: '1. Classification', es: '1. Clasificación' },
      fields: [
        {
          key: 'tipo_datacenter', type: 'select',
          label: { en: 'Datacenter type', es: 'Tipo de datacenter' },
          options: [
            { value: 'edge_micro', en: 'Edge / Micro (distributed SME)', es: 'Edge / Micro (PyME distribuido)' },
            { value: 'tradicional', en: 'Traditional / Enterprise', es: 'Tradicional / Enterprise' },
            { value: 'colocation', en: 'Colocation', es: 'Colocation' },
            { value: 'hibrido', en: 'Hybrid (traditional + AI layer)', es: 'Híbrido (tradicional + capa IA)' },
            { value: 'ia_inferencia', en: 'AI — Inference', es: 'IA — Inferencia' },
            { value: 'ia_entrenamiento', en: 'AI — Training / Hyperscale', es: 'IA — Entrenamiento / Hyperscale' },
          ],
        },
        {
          key: 'escala_potencia', type: 'select',
          required: true,
          label: { en: 'Project scale (total power)', es: 'Escala del proyecto (potencia total)' },
          options: [
            { value: 'lt_1mw', en: '< 1 MW (Edge/Micro)', es: '< 1 MW (Edge/Micro)' },
            { value: '1_50mw', en: '1–50 MW (Traditional/Enterprise)', es: '1–50 MW (Tradicional/Enterprise)' },
            { value: '50_100mw', en: '50–100 MW (mid-size AI)', es: '50–100 MW (IA mediano)' },
            { value: '100mw_1gw', en: '100 MW – 1+ GW (AI Hyperscale)', es: '100 MW – 1+ GW (IA Hyperscale)' },
          ],
        },
        {
          key: 'topologia', type: 'select',
          label: { en: 'Topology', es: 'Topología' },
          options: [
            { value: 'sitio_unico', en: 'Single site', es: 'Sitio único' },
            { value: 'red_distribuida', en: 'Distributed network of N nodes', es: 'Red distribuida de N nodos' },
          ],
        },
        {
          key: 'topologia_detalle', type: 'text',
          label: { en: 'Topology detail (if distributed)', es: 'Detalle de topología (si es red distribuida)' },
          placeholder: { en: 'e.g. 6 nodes, 200–500 kW each', es: 'ej. 6 nodos, 200–500 kW cada uno' },
        },
        {
          key: 'uso_servicio', type: 'select',
          label: { en: 'Intended use / service model', es: 'Uso previsto / modelo de servicio' },
          options: [
            { value: 'hosting_propio', en: 'Own hosting / internal use', es: 'Hosting propio / uso interno' },
            { value: 'colocation', en: 'Colocation', es: 'Colocation' },
            { value: 'cloud_publico', en: 'General public cloud', es: 'Cloud público general' },
            { value: 'gpu_as_a_service', en: 'GPU-as-a-Service', es: 'GPU-as-a-Service' },
            { value: 'reserved_capacity', en: 'Reserved Capacity', es: 'Reserved Capacity' },
            { value: 'sovereign_ai_cloud', en: 'Sovereign AI Cloud', es: 'Sovereign AI Cloud' },
            { value: 'inference_endpoints', en: 'Inference Endpoints (API)', es: 'Inference Endpoints (API)' },
            { value: 'otro', en: 'Other', es: 'Otro' },
          ],
        },
        {
          key: 'horizonte_despliegue', type: 'select',
          label: { en: 'Deployment horizon', es: 'Horizonte de despliegue' },
          options: [
            { value: 'greenfield', en: 'New (greenfield)', es: 'Nuevo (greenfield)' },
            { value: 'reconversion', en: 'Retrofit of existing site/infrastructure', es: 'Reconversión de sitio/infraestructura existente' },
          ],
        },
        {
          key: 'segmento_servicio', type: 'select',
          label: { en: 'Service segment / target audience', es: 'Segmentos de servicio / público objetivo' },
          options: [
            { value: 'municipios_comunas', en: 'Municipalities and local governments', es: 'Municipios y comunas' },
            { value: 'empresas_comercios', en: 'Businesses and commerce', es: 'Empresas y comercios' },
            { value: 'sector_agropecuario', en: 'Agricultural sector', es: 'Sector agropecuario' },
            { value: 'educacion', en: 'Education', es: 'Educación' },
            { value: 'salud', en: 'Health', es: 'Salud' },
            { value: 'organismos_publicos', en: 'Public agencies', es: 'Organismos públicos' },
            { value: 'consumidor_final', en: 'End consumer', es: 'Consumidor final' },
            { value: 'otro', en: 'Other', es: 'Otro' },
          ],
        },
      ],
    },
    {
      key: 'site',
      title: { en: '2. Site & land', es: '2. Sitio y terreno' },
      fields: [
        {
          key: 'modalidad_sitio', type: 'select',
          label: { en: 'Site type', es: 'Modalidad del sitio' },
          options: [
            { value: 'terreno_propio', en: 'Own land, new build', es: 'Terreno propio, obra nueva' },
            { value: 'edificio_reconvertido', en: 'Retrofitted existing building', es: 'Edificio existente reconvertido' },
            { value: 'infra_isp', en: 'Reused ISP infrastructure (shelter / FTTH headend)', es: 'Infraestructura de ISP reutilizada (shelter / cabecera FTTH)' },
            { value: 'contenedor_modular', en: 'Prefabricated modular container', es: 'Contenedor modular prefabricado' },
          ],
        },
        {
          key: 'superficie_sitio', type: 'text',
          label: { en: 'Site area', es: 'Superficie del sitio' },
          placeholder: { en: 'e.g. 8 m² (edge/micro shelter) or per rack/aisle layout (traditional/AI)', es: 'ej. 8 m² (shelter edge/micro) o según layout de racks y pasillos (tradicional/IA)' },
        },
        {
          key: 'tenencia', type: 'select',
          required: true,
          label: { en: 'Land tenure', es: 'Tenencia' },
          options: [
            { value: 'propiedad', en: 'Owned', es: 'Propiedad' },
            { value: 'alquiler', en: 'Long-term lease/loan (specify years)', es: 'Alquiler / comodato a largo plazo (indicar años)' },
          ],
        },
        {
          key: 'uso_largo_plazo', type: 'select',
          label: { en: 'Long-term use secured', es: 'Uso a largo plazo asegurado' },
          options: [
            { value: 'si_documentado', en: 'Yes, documented', es: 'Sí, con documentación' },
            { value: 'parcial', en: 'Partial / in progress', es: 'Parcial / en trámite' },
            { value: 'no_definido', en: 'Not defined', es: 'No definido' },
          ],
        },
      ],
    },
    {
      key: 'energy',
      title: { en: '3. Power', es: '3. Energía' },
      fields: [
        {
          key: 'potencia_total', type: 'text',
          required: true,
          label: { en: 'Planned total power', es: 'Potencia total planificada' },
          placeholder: { en: 'e.g. 40 MW', es: 'ej. 40 MW' },
        },
        {
          key: 'densidad_rack', type: 'text',
          required: true,
          label: { en: 'Power density per rack', es: 'Densidad de energía por rack' },
          placeholder: { en: 'e.g. 80 kW/rack', es: 'ej. 80 kW/rack' },
        },
        {
          key: 'redundancia_energetica', type: 'select',
          required: true,
          label: { en: 'Power redundancy', es: 'Redundancia energética' },
          options: [
            { value: 'n', en: 'N (no redundancy)', es: 'N (sin redundancia)' },
            { value: 'n_plus_1', en: 'N+1', es: 'N+1' },
            { value: '2n', en: '2N', es: '2N' },
            { value: '2n_plus_1', en: '2N+1', es: '2N+1' },
          ],
        },
        {
          key: 'fuente_suministro', type: 'select',
          label: { en: 'Power source', es: 'Fuente de suministro' },
          options: [
            { value: 'red_distribuidora', en: 'Local utility grid', es: 'Red de distribuidora local' },
            { value: 'generacion_propia', en: 'Own generation', es: 'Generación propia' },
            { value: 'ppa_renovable', en: 'Renewable PPA', es: 'PPA renovable' },
            { value: 'mix', en: 'Mix', es: 'Mix' },
          ],
        },
        {
          key: 'respaldo_ups', type: 'text',
          label: { en: 'UPS backup (type & autonomy)', es: 'Respaldo (UPS): tipo y autonomía' },
        },
        {
          key: 'respaldo_generador', type: 'text',
          label: { en: 'Generator backup (fuel & autonomy)', es: 'Respaldo (generador): combustible y autonomía' },
        },
        {
          key: 'factibilidad_distribuidora', type: 'select',
          label: { en: 'Feasibility with local utility', es: 'Factibilidad con distribuidora local' },
          options: [
            { value: 'confirmada', en: 'Confirmed / documented', es: 'Confirmada / con documentación' },
            { value: 'en_tramite', en: 'In progress', es: 'En trámite' },
            { value: 'no_verificada', en: 'Not verified', es: 'No verificada' },
          ],
        },
      ],
    },
    {
      key: 'cooling',
      title: { en: '4. Cooling', es: '4. Refrigeración' },
      fields: [
        {
          key: 'tipo_refrigeracion', type: 'select',
          required: true,
          label: { en: 'Cooling type', es: 'Tipo de refrigeración' },
          options: [
            { value: 'aire_forzado', en: 'Forced air (CRAC/CRAH)', es: 'Aire forzado (CRAC/CRAH)' },
            { value: 'dlc', en: 'Direct Liquid Cooling (back-plate or cold plate)', es: 'Direct Liquid Cooling (back-plate o cold plate)' },
            { value: 'inmersion', en: 'Dielectric immersion (single/two-phase)', es: 'Inmersión en dieléctrico (single/two-phase)' },
          ],
        },
        {
          key: 'pue_objetivo', type: 'text',
          required: true,
          label: { en: 'Target PUE', es: 'PUE objetivo declarado' },
          placeholder: { en: 'e.g. 1.25 (industry reference: traditional 1.4–2.0, new-build AI 1.1–1.3)', es: 'ej. 1.25 (referencia: tradicional 1.4–2.0, IA nueva instalación 1.1–1.3)' },
        },
      ],
    },
    {
      key: 'compute',
      title: { en: '5. Compute', es: '5. Cómputo' },
      fields: [
        {
          key: 'tipo_computo', type: 'select',
          label: { en: 'Primary compute type', es: 'Tipo principal de cómputo' },
          options: [
            { value: 'cpu_x86', en: 'General-purpose x86 CPU (Xeon, EPYC)', es: 'CPU x86 de propósito general (Xeon, EPYC)' },
            { value: 'gpu', en: 'GPU (NVIDIA H100/H200/B200, AMD MI300X)', es: 'GPU (NVIDIA H100/H200/B200, AMD MI300X)' },
            { value: 'tpu', en: 'TPU', es: 'TPU' },
            { value: 'npu_asic', en: 'NPU / ASIC (Trainium, Maia, MTIA)', es: 'NPU / ASIC (Trainium, Maia, MTIA)' },
            { value: 'mixto', en: 'Mixed', es: 'Mixto' },
          ],
        },
        {
          key: 'carga_trabajo', type: 'select',
          label: { en: 'Target workload', es: 'Carga de trabajo objetivo' },
          options: [
            { value: 'transaccional', en: 'Transactional / web / databases', es: 'Transaccional / web / bases de datos' },
            { value: 'inferencia', en: 'Inference (AI assistants/services)', es: 'Inferencia (asistentes, IA como servicio)' },
            { value: 'entrenamiento', en: 'Model training (LLMs)', es: 'Entrenamiento de modelos (LLMs)' },
          ],
        },
        {
          key: 'memoria_ancho_banda', type: 'text',
          label: { en: 'Memory / bandwidth', es: 'Memoria / ancho de banda' },
          placeholder: { en: 'e.g. HBM co-packaged, up to 3 TB/s', es: 'ej. HBM co-packaged, hasta 3 TB/s' },
        },
        {
          key: 'especificaciones_servidores', type: 'textarea',
          label: { en: 'Server specifications (compute & AI)', es: 'Especificaciones de servidores (cómputo e IA)' },
          placeholder: { en: 'Compute/virtualization servers: unit count, cores, RAM, local storage. AI servers: unit count, GPU/accelerator model, RAM, local NVMe/SSD storage', es: 'Servidor de cómputo/virtualización: cantidad de unidades, núcleos, RAM, almacenamiento local. Servidor de IA: cantidad de unidades, modelo de GPU/acelerador, RAM, almacenamiento local NVMe/SSD' },
        },
      ],
    },
    {
      key: 'network',
      title: { en: '6. Network & connectivity', es: '6. Red y conectividad' },
      fields: [
        {
          key: 'red_interna', type: 'select',
          label: { en: 'Internal network (within site)', es: 'Red interna (dentro del sitio)' },
          options: [
            { value: 'ethernet_10_25_100', en: 'Ethernet 10/25/100 GbE', es: 'Ethernet 10/25/100 GbE' },
            { value: 'infiniband_ndr', en: 'InfiniBand NDR 400 Gb/s', es: 'InfiniBand NDR 400 Gb/s' },
            { value: 'ethernet_400', en: 'Ethernet 400 GbE', es: 'Ethernet 400 GbE' },
          ],
        },
        {
          key: 'ancho_banda_externo', type: 'text',
          label: { en: 'Contracted external bandwidth', es: 'Ancho de banda externo contratado' },
          placeholder: { en: 'initial / recommended / max scalable (Gbps)', es: 'inicial / recomendado / máximo escalable (Gbps)' },
        },
        {
          key: 'redundancia_transito', type: 'select',
          label: { en: 'Transit redundancy', es: 'Redundancia de tránsito' },
          options: [
            { value: 'un_proveedor', en: 'Single provider', es: '1 proveedor único' },
            { value: 'dos_o_mas', en: '≥ 2 independent providers, route diversity', es: '≥ 2 proveedores independientes con diversidad de rutas' },
          ],
        },
      ],
    },
    {
      key: 'storage',
      title: { en: '7. Storage', es: '7. Almacenamiento' },
      fields: [
        {
          key: 'tipo_almacenamiento', type: 'select',
          label: { en: 'Storage type', es: 'Tipo de almacenamiento' },
          options: [
            { value: 'hdd_ssd_mixto', en: 'Mixed HDD/SSD (SAN/NAS)', es: 'HDD / SSD mixto (SAN/NAS)' },
            { value: 'nvme_all_flash', en: 'NVMe all-flash', es: 'NVMe all-flash' },
            { value: 'hbm_copackaged', en: 'HBM co-packaged (AI accelerators)', es: 'HBM co-packaged (asociado a aceleradores IA)' },
          ],
        },
        {
          key: 'capacidad_inicial_almacenamiento', type: 'text',
          label: { en: 'Initial capacity', es: 'Capacidad inicial' },
          placeholder: { en: 'e.g. 20–50 TB (edge/micro) or TB/PB per design (traditional/AI)', es: 'ej. 20–50 TB (edge/micro) o según diseño en TB/PB (tradicional/IA)' },
        },
        {
          key: 'escalabilidad_almacenamiento', type: 'text',
          label: { en: 'Storage scalability', es: 'Escalabilidad de almacenamiento' },
          placeholder: { en: 'e.g. up to 100 TB or more (edge/micro) or growth roadmap (traditional/AI)', es: 'ej. hasta 100 TB o más (edge/micro) o roadmap de crecimiento (tradicional/IA)' },
        },
      ],
    },
    {
      key: 'security',
      title: { en: '8. Physical security & Tier level', es: '8. Seguridad física y nivel Tier' },
      fields: [
        {
          key: 'nivel_tier', type: 'select',
          required: true,
          label: { en: 'Tier level (Uptime Institute)', es: 'Nivel Tier (Uptime Institute)' },
          options: [
            { value: 'tier_1', en: 'Tier I', es: 'Tier I' },
            { value: 'tier_2', en: 'Tier II', es: 'Tier II' },
            { value: 'tier_3', en: 'Tier III', es: 'Tier III' },
            { value: 'tier_4', en: 'Tier IV', es: 'Tier IV' },
            { value: 'no_aplica', en: 'Not applicable at this scale (explain in notes)', es: 'No aplica a esta escala (justificar en notas)' },
          ],
        },
        {
          key: 'controles_minimos', type: 'text',
          label: { en: 'Minimum controls', es: 'Controles mínimos' },
          placeholder: { en: 'e.g. access control, 24/7 CCTV, fire detection', es: 'ej. control de acceso, CCTV 24/7, detección de incendio' },
        },
      ],
    },
    {
      key: 'regulatory',
      title: { en: '9. Regulatory & fiscal framework', es: '9. Marco regulatorio y fiscal' },
      fields: [
        {
          key: 'licencia_tic', type: 'select',
          required: true,
          label: { en: 'TIC license (Law 27,078)', es: 'Licencia TIC (Ley 27.078)' },
          options: [
            { value: 'vigente', en: 'In force', es: 'Vigente' },
            { value: 'en_tramite', en: 'In progress', es: 'En trámite' },
            { value: 'no_aplica', en: 'Not applicable (internal use only)', es: 'No aplica (uso interno, sin servicio a terceros)' },
            { value: 'no_contemplado', en: 'Not contemplated in this proposal', es: 'No contemplado en la propuesta' },
          ],
        },
        {
          key: 'habilitaciones', type: 'select',
          label: { en: 'Municipal / environmental permits', es: 'Habilitaciones municipales / ambientales' },
          options: [
            { value: 'vigentes', en: 'In force', es: 'Vigentes' },
            { value: 'en_tramite', en: 'In progress', es: 'En trámite' },
            { value: 'no_iniciadas', en: 'Not started', es: 'No iniciadas' },
          ],
        },
        {
          key: 'uso_suelo', type: 'select',
          label: { en: 'Land-use conformity', es: 'Conformidad de uso de suelo' },
          options: [
            { value: 'si', en: 'Yes', es: 'Sí' },
            { value: 'no', en: 'No', es: 'No' },
            { value: 'en_verificacion', en: 'Being verified', es: 'En verificación' },
          ],
        },
      ],
    },
    {
      key: 'sustainability',
      title: { en: '10. Sustainability', es: '10. Sustentabilidad' },
      fields: [
        {
          key: 'fuente_energia_sustentable', type: 'select',
          label: { en: 'Energy source', es: 'Fuente de energía' },
          options: [
            { value: 'renovable', en: 'Renewable (10–20yr PPA)', es: 'Renovable (PPA 10–20 años)' },
            { value: 'red_convencional', en: 'Conventional grid', es: 'Red convencional' },
            { value: 'mixta', en: 'Mixed', es: 'Mixta' },
            { value: 'nuclear_smr', en: 'Nuclear / SMR (large-scale projects)', es: 'Nuclear / SMR (proyectos de gran escala)' },
          ],
        },
        {
          key: 'consumo_agua', type: 'text',
          label: { en: 'Estimated water consumption', es: 'Consumo de agua estimado' },
          placeholder: { en: 'liters/day, or "N/A — no significant water use"', es: 'litros/día, o "No aplica — sin consumo hídrico relevante"' },
        },
        {
          key: 'reuso_calor', type: 'select',
          label: { en: 'Waste heat reuse', es: 'Reuso de calor residual' },
          options: [
            { value: 'implementado', en: 'Yes, implemented', es: 'Sí, implementado' },
            { value: 'planificado', en: 'Planned', es: 'Planificado' },
            { value: 'no_contemplado', en: 'Not contemplated', es: 'No contemplado' },
          ],
        },
      ],
    },
    {
      key: 'financials',
      title: { en: '11. Business model & financials', es: '11. Modelo de negocio y financiero' },
      fields: [
        {
          key: 'etapa_propuesta', type: 'select',
          required: true,
          label: { en: 'Proposal stage', es: 'Etapa de la propuesta' },
          options: [
            { value: 'piloto', en: 'Pilot', es: 'Piloto' },
            { value: 'etapa_unica', en: 'Single stage', es: 'Etapa única' },
            { value: 'expansion', en: 'Expansion (specify stage #)', es: 'Expansión (indicar Nº de etapa)' },
          ],
        },
        {
          key: 'fuente_financiamiento_buscada', type: 'select',
          required: true,
          label: { en: 'Financing sought', es: 'Fuente de financiamiento buscada' },
          options: [
            { value: 'capital_propio', en: 'Own capital', es: 'Capital propio' },
            { value: 'prestamo_multilateral', en: 'Multilateral loan', es: 'Préstamo de organismo multilateral' },
            { value: 'donacion', en: 'Grant / technical cooperation', es: 'Donación / cooperación técnica' },
            { value: 'blended', en: 'Blended finance', es: 'Financiamiento mixto (blended finance)' },
            { value: 'bancario_local', en: 'Local bank financing', es: 'Financiamiento bancario local' },
            { value: 'otro', en: 'Other', es: 'Otro' },
          ],
        },
        {
          key: 'capex_total', type: 'text',
          required: true,
          label: { en: 'Total CAPEX (and per MW/node, if known)', es: 'CAPEX total (y por MW/nodo, si se conoce)' },
          placeholder: { en: 'Reference: traditional USD 5–10M/MW, AI USD 15–30M/MW', es: 'Referencia: tradicional USD 5–10M/MW, IA USD 15–30M/MW' },
        },
        {
          key: 'opex_anual', type: 'text',
          label: { en: 'Estimated annual OPEX', es: 'OPEX anual estimado' },
        },
        {
          key: 'modelo_pricing', type: 'select',
          label: { en: 'Service pricing model', es: 'Modelo de pricing de servicios' },
          options: [
            { value: 'gpu_as_a_service', en: 'GPU-as-a-Service (USD/hr per GPU)', es: 'GPU-as-a-Service (USD/hora por GPU)' },
            { value: 'reserved_capacity', en: 'Reserved Capacity (take-or-pay)', es: 'Reserved Capacity (take-or-pay)' },
            { value: 'sovereign_ai_cloud', en: 'Sovereign AI Cloud (dedicated capacity)', es: 'Sovereign AI Cloud (capacidad dedicada)' },
            { value: 'inference_endpoints', en: 'Inference Endpoints (USD per 1K tokens)', es: 'Inference Endpoints (USD por 1K tokens)' },
            { value: 'colocation_hosting', en: 'Colocation / traditional hosting (per rack/kW)', es: 'Colocation / hosting tradicional (por rack/kW)' },
            { value: 'otro', en: 'Other', es: 'Otro' },
          ],
        },
        {
          key: 'indicadores_rentabilidad', type: 'text',
          label: { en: 'Financial return indicators', es: 'Indicadores de rentabilidad financiera' },
          placeholder: { en: 'NPV, IRR, payback', es: 'VAN, TIR, payback' },
        },
        {
          key: 'tasa_retorno_economico', type: 'textarea',
          label: { en: 'Economic rate of return (ERR)', es: 'Tasa de retorno económico (ERR)' },
          placeholder: { en: 'Usually required by CAF/IDB to justify the use of public or concessional funds; include assumptions behind the quantified economic and social benefits', es: 'Requerido habitualmente por CAF/BID para justificar uso de fondos públicos o concesionales; incluir supuestos de beneficios económicos y sociales cuantificados' },
        },
        {
          key: 'analisis_sensibilidad', type: 'textarea',
          label: { en: 'Sensitivity analysis', es: 'Análisis de sensibilidad' },
          placeholder: { en: 'Critical variables assessed (exchange rate, energy price, service demand) and the range of variation considered', es: 'Variables críticas evaluadas (tipo de cambio, precio de energía, demanda de servicios) y rango de variación considerado' },
        },
        {
          key: 'moneda_cobertura_cambiaria', type: 'text',
          label: { en: 'Loan/investment currency & FX hedging', es: 'Moneda del préstamo/inversión y cobertura de riesgo cambiario' },
          placeholder: { en: 'Hedging mechanism, if applicable', es: 'Mecanismo de cobertura (hedging), si aplica' },
        },
        {
          key: 'cronograma_desembolsos', type: 'text',
          label: { en: 'Disbursement schedule', es: 'Cronograma de desembolsos' },
          placeholder: { en: 'By project stage/milestone', es: 'Por etapa/hito del proyecto' },
        },
        {
          key: 'estructura_financiamiento', type: 'select',
          label: { en: 'Proposed financing structure', es: 'Estructura de financiamiento propuesta' },
          options: [
            { value: 'deuda_concesional', en: 'Concessional debt / multilateral loan', es: 'Deuda concesional / préstamo de organismo multilateral' },
            { value: 'donacion', en: 'Non-reimbursable grant / technical cooperation', es: 'Donación / cooperación técnica no reembolsable' },
            { value: 'contrapartida_local', en: 'Local counterpart funds (ENACOM/Treasury/provinces)', es: 'Contrapartida local (ENACOM / Tesoro / provincias)' },
            { value: 'capital_privado', en: 'Private capital', es: 'Capital privado' },
            { value: 'blended', en: 'Blended finance', es: 'Financiamiento mixto (blended finance)' },
          ],
        },
      ],
    },
    {
      key: 'sizing',
      title: { en: '12. Sizing & estimated operating capacity', es: '12. Dimensionamiento y capacidad operativa estimada' },
      fields: [
        {
          key: 'servidores_virtuales_nodo', type: 'text',
          label: { en: 'Virtual servers supported (per node)', es: 'Servidores virtuales soportados (por nodo)' },
          placeholder: { en: 'Reference: 20–30 VPS with 2 Gbps initially', es: 'Referencia: 20–30 VPS con 2 Gbps iniciales' },
        },
        {
          key: 'dispositivos_iot_soportados', type: 'text',
          label: { en: 'IoT devices / IP cameras supported', es: 'Dispositivos IoT / cámaras IP soportadas' },
          placeholder: { en: 'Reference: 200–500 IP cameras', es: 'Referencia: 200–500 cámaras IP' },
        },
        {
          key: 'clientes_institucionales_estimados', type: 'text',
          label: { en: 'Estimated institutional clients (municipalities)', es: 'Clientes institucionales estimados (municipios)' },
          placeholder: { en: 'Reference: 5–10 small municipalities per node', es: 'Referencia: 5–10 municipios pequeños por nodo' },
        },
        {
          key: 'clientes_empresariales_estimados', type: 'text',
          label: { en: 'Estimated business clients', es: 'Clientes empresariales estimados' },
          placeholder: { en: 'Reference: 100+ businesses per node', es: 'Referencia: 100+ empresas por nodo' },
        },
        {
          key: 'volumen_consultas_ia_estimado', type: 'text',
          label: { en: 'Estimated AI query volume', es: 'Volumen de consultas de IA estimado' },
          placeholder: { en: 'e.g. thousands of monthly queries per node', es: 'ej. miles de consultas mensuales por nodo' },
        },
        {
          key: 'supuestos_dimensionamiento', type: 'textarea',
          label: { en: 'Sizing assumptions', es: 'Supuestos de dimensionamiento' },
          placeholder: { en: 'Relationship between contracted bandwidth, equipment and declared service capacity', es: 'Relación entre ancho de banda contratado, equipamiento y capacidad de servicio declarada' },
        },
      ],
    },
  ],
  // A free-text catch-all for anything not covered above by structured
  // fields — this is the release valve for anyone who wants to paste in
  // more from the source ENACOM template (v3, July 2026):
  //  - Section 4, Environmental & social safeguards — required whenever the
  //    proposal seeks multilateral financing (CAF/IDB): environmental &
  //    social categorization (A/B/C), EIAS/PGAS status, stakeholder
  //    consultation, indigenous peoples, involuntary resettlement, labor
  //    standards, e-waste management, grievance mechanism.
  //  - Section 5, Results framework / logframe — objectives, indicators,
  //    baselines and targets.
  //  - Section 6, Risk matrix — 7 categories: technical/execution,
  //    energy, financial, environmental & social, regulatory,
  //    market/demand, institutional/governance.
  //  - Section 7, Staged deployment plan — pilot/expansion/consolidation
  //    stages, quantitative pilot success KPIs (not just "validate the
  //    model" without metrics).
  //  - Section 8, Supporting documentation checklist.
  notesField: {
    key: 'notas_adicionales',
    label: { en: 'Additional notes (environmental & social safeguards, results framework/logframe, 7-category risk matrix, staged deployment plan & pilot KPIs, supporting documentation checklist, etc.)', es: 'Notas adicionales (salvaguardas ambientales y sociales, marco de resultados/marco lógico, matriz de riesgos de 7 categorías, plan de despliegue por etapas y KPIs del piloto, checklist de documentación de respaldo, etc.)' },
  },
};

/* Based on ENACOM Advisory IT's "Template de Carga de Proyecto — Cable
   Submarino" (Julio 2026, v1.0) — its Bloques A–H map to the sections
   below. Bloque F (10-category risk matrix) and Bloque H (submission
   checklist) aren't modeled as individual fields — they're narrative/
   checklist content better suited to the free-text notesField than to
   dozens more inputs; the notes label points people there explicitly. */
/* Based on ENACOM's standard submarine cable project template, enriched with
   fields grounded in the recommendations of the International Advisory Body
   on Submarine Cable Resilience (IAB), "International Advisory Body on
   Submarine Cable Resilience" report, July 2026 — specifically: route
   diversity from existing chokepoints (Rec. 10), branching units for future
   connectivity (Rec. 7), multi-hazard vulnerability assessments (Rec. 12),
   CLS/OSP physical security and real-time DAS fronthaul monitoring (Rec.
   13), satellite/microwave failover protocols (Rec. 14), a designated SPOC
   for permitting (Recs. 1f/2), anchor-tenancy commitments (Recs. 3/8) and
   insurance mechanisms including parametric/cat-bond options (Rec. 4). */
const SUBMARINE_CABLE_TEMPLATE = {
  title: { en: 'Submarine cable project template', es: 'Template de proyecto de Cable Submarino' },
  intro: {
    en: 'Based on ENACOM’s standard submarine cable project template, enriched with international resilience and bankability best practices (IAB, 2026) — covers new cable systems, capacity expansions and new/upgraded landing stations. Fill in whatever you know; anything left blank is simply omitted from the generated description.',
    es: 'Basado en el template estándar de proyectos de cable submarino de ENACOM, enriquecido con mejores prácticas internacionales de resiliencia y bancabilidad (IAB, 2026) — cubre sistemas de cable nuevos, ampliaciones de capacidad y estaciones de aterrizaje nuevas o mejoradas. Completá lo que sepas; lo que dejes en blanco simplemente no aparece en la descripción generada.',
  },
  sections: [
    {
      key: 'diagnosis',
      title: { en: 'A. Identification & strategic diagnosis', es: 'A. Identificación y diagnóstico estratégico' },
      fields: [
        {
          key: 'sponsor_tipo', type: 'select',
          label: { en: 'Sponsor / promoting entity', es: 'Sponsor / entidad promotora' },
          options: [
            { value: 'operador_privado', en: 'Private operator', es: 'Operador privado' },
            { value: 'consorcio', en: 'Consortium', es: 'Consorcio' },
            { value: 'agencia_publica', en: 'Public agency', es: 'Agencia pública' },
            { value: 'vehiculo_mixto', en: 'Mixed vehicle (public-private)', es: 'Vehículo mixto (público-privado)' },
          ],
        },
        {
          key: 'tipo_iniciativa', type: 'select',
          required: true,
          label: { en: 'Type of initiative', es: 'Tipo de iniciativa' },
          options: [
            { value: 'nuevo_cable', en: 'New submarine cable', es: 'Nuevo cable submarino' },
            { value: 'ampliacion_capacidad', en: 'Capacity expansion', es: 'Ampliación de capacidad' },
            { value: 'nueva_landing', en: 'New landing station', es: 'Nueva estación de aterrizaje (landing station)' },
            { value: 'interconexion_landing', en: 'Interconnection with existing landing', es: 'Interconexión con landing existente' },
          ],
        },
        {
          key: 'sponsor_ejecutivo', type: 'text',
          label: { en: 'Designated executive sponsor', es: 'Sponsor ejecutivo designado' },
          placeholder: { en: 'Name and title', es: 'Nombre y cargo' },
        },
        {
          key: 'problema_necesidad', type: 'textarea',
          label: { en: 'Problem / need being addressed', es: 'Problema / necesidad a resolver' },
          placeholder: { en: 'e.g. lack of international redundancy, single point of failure, capacity saturation', es: 'ej. falta de redundancia internacional, punto único de falla, saturación de capacidad' },
        },
        {
          key: 'alineacion_estrategica', type: 'textarea',
          label: { en: 'Strategic alignment', es: 'Alineación estratégica' },
          placeholder: { en: 'Link to the National Connectivity Plan / ENACOM objectives', es: 'Vínculo con Plan Nacional de Conectividad / objetivos de ENACOM' },
        },
        {
          key: 'nivel_madurez', type: 'select',
          required: true,
          label: { en: 'Current maturity level', es: 'Nivel de madurez actual' },
          options: [
            { value: 'idea', en: 'Idea', es: 'Idea' },
            { value: 'prefactibilidad', en: 'Pre-feasibility', es: 'Prefactibilidad' },
            { value: 'factibilidad', en: 'Feasibility', es: 'Factibilidad' },
            { value: 'estructuracion', en: 'Structuring', es: 'Estructuración' },
            { value: 'listo_inversion', en: 'Investment ready', es: 'Listo para inversión' },
          ],
        },
      ],
    },
    {
      key: 'system',
      title: { en: 'B.1 Cable system — general data', es: 'B.1 Ficha técnica — datos generales del sistema' },
      fields: [
        {
          key: 'nombre_sistema', type: 'text',
          label: { en: 'Cable system name', es: 'Nombre del sistema de cable' },
        },
        {
          key: 'tipo_segmento', type: 'select',
          label: { en: 'Segment type', es: 'Tipo de segmento' },
          options: [
            { value: 'troncal_internacional', en: 'International trunk', es: 'Troncal internacional' },
            { value: 'regional', en: 'Regional', es: 'Regional' },
            { value: 'feston_nacional', en: 'National festoon', es: 'Festón nacional' },
          ],
        },
        {
          key: 'landing_argentina', type: 'text',
          label: { en: 'Landing point(s) in Argentina', es: 'Punto(s) de aterrizaje en Argentina' },
          placeholder: { en: 'Locality, province (e.g. Las Toninas, Buenos Aires)', es: 'Localidad, provincia (ej. Las Toninas, Buenos Aires)' },
        },
        {
          key: 'landing_exterior', type: 'text',
          label: { en: 'Landing point(s) abroad', es: 'Punto(s) de aterrizaje en el exterior' },
        },
        {
          key: 'longitud_km', type: 'text',
          required: true,
          label: { en: 'Estimated total length (km)', es: 'Longitud total estimada (km)' },
        },
        {
          key: 'profundidad_maxima', type: 'text',
          label: { en: 'Maximum lay depth', es: 'Profundidad máxima de tendido' },
        },
        {
          key: 'pares_fibra', type: 'text',
          label: { en: 'Number of fiber pairs', es: 'Número de pares de fibra' },
        },
        {
          key: 'capacidad_diseno', type: 'text',
          required: true,
          label: { en: 'Design capacity (Tbps)', es: 'Capacidad de diseño (Tbps)' },
        },
        {
          key: 'tecnologia_transmision', type: 'text',
          label: { en: 'Transmission technology', es: 'Tecnología de transmisión' },
          placeholder: { en: 'e.g. coherent 400G/800G, system vendor', es: 'ej. coherente 400G/800G, fabricante de sistema' },
        },
        {
          key: 'vida_util_estimada', type: 'text',
          label: { en: 'Estimated service life', es: 'Vida útil estimada' },
          placeholder: { en: 'Typically 20–25 years', es: 'Típico 20–25 años' },
        },
        {
          key: 'etapa_proyecto', type: 'select',
          required: true,
          label: { en: 'Project stage', es: 'Etapa del proyecto' },
          options: [
            { value: 'estudio_ruta', en: 'Route survey', es: 'Estudio de ruta' },
            { value: 'permisos', en: 'Permitting', es: 'Permisos' },
            { value: 'financiamiento', en: 'Financing', es: 'Financiamiento' },
            { value: 'construccion', en: 'Construction', es: 'Construcción' },
            { value: 'operacion', en: 'Operation', es: 'Operación' },
          ],
        },
        {
          key: 'diversidad_ruta_internacional', type: 'select',
          label: { en: 'International route diversity from existing chokepoints/corridors', es: 'Diversidad de ruta internacional respecto a corredores/cuellos de botella existentes' },
          options: [
            { value: 'diversidad_alta', en: 'High — avoids existing chokepoints/corridors', es: 'Alta — evita cuellos de botella/corredores existentes' },
            { value: 'diversidad_parcial', en: 'Partial — shares part of the route with existing systems', es: 'Parcial — comparte parte de la ruta con sistemas existentes' },
            { value: 'punto_unico_falla', en: 'Concentrated on an existing single point of failure', es: 'Concentrada sobre un punto único de falla existente' },
          ],
        },
        {
          key: 'unidades_ramificacion', type: 'select',
          label: { en: 'Branching units planned for future connectivity to underserved areas', es: 'Unidades de ramificación (branching units) previstas para futura conectividad a zonas desatendidas' },
          options: [
            { value: 'si_diseño', en: 'Yes, included in the initial design', es: 'Sí, incluidas en el diseño inicial' },
            { value: 'en_evaluacion', en: 'Under evaluation', es: 'En evaluación' },
            { value: 'no', en: 'Not planned', es: 'No previstas' },
          ],
        },
      ],
    },
    {
      key: 'landing_station',
      title: { en: 'B.2 Landing station', es: 'B.2 Estación de aterrizaje (landing station)' },
      fields: [
        {
          key: 'ubicacion_estacion', type: 'text',
          label: { en: 'Station location', es: 'Ubicación de la estación' },
        },
        {
          key: 'estacion_existente_nueva', type: 'select',
          label: { en: 'Existing or new station', es: 'Estación existente o nueva' },
          options: [
            { value: 'existente', en: 'Existing', es: 'Existente' },
            { value: 'nueva', en: 'New', es: 'Nueva' },
          ],
        },
        {
          key: 'propietario_operador_estacion', type: 'text',
          label: { en: 'Station owner / operator', es: 'Propietario / operador de la estación' },
        },
        {
          key: 'redundancia_bmh', type: 'select',
          label: { en: 'Beach manhole (BMH) redundancy', es: 'Redundancia del punto de anclaje en tierra (BMH)' },
          options: [
            { value: 'si', en: 'Yes', es: 'Sí' },
            { value: 'parcial', en: 'Partial', es: 'Parcial' },
            { value: 'no', en: 'No', es: 'No' },
          ],
        },
        {
          key: 'backhaul_terrestre', type: 'text',
          label: { en: 'Available terrestrial backhaul', es: 'Backhaul terrestre disponible' },
          placeholder: { en: 'Terrestrial fiber routes connecting the landing station to the rest of the national network', es: 'Rutas de fibra terrestre que conectan la landing station con el resto de la red nacional' },
        },
        {
          key: 'diversidad_ruta_terrestre', type: 'select',
          label: { en: 'Terrestrial route diversity', es: 'Diversidad de ruta terrestre' },
          options: [
            { value: 'diversidad_asegurada', en: 'Route diversity secured', es: 'Diversidad de ruta asegurada' },
            { value: 'punto_unico_falla', en: 'Single point of failure between beach and data center/POP', es: 'Punto único de falla entre la playa y el data center/POP' },
          ],
        },
        {
          key: 'seguridad_cls', type: 'select',
          label: { en: 'CLS physical security / critical infrastructure status', es: 'Seguridad física de la CLS / estatus de infraestructura crítica' },
          options: [
            { value: 'infraestructura_critica_designada', en: 'Designated critical infrastructure (guarded access, controlled entry)', es: 'Designada infraestructura crítica (acceso custodiado, entrada controlada)' },
            { value: 'medidas_reforzadas', en: 'Reinforced measures, not formally designated', es: 'Medidas reforzadas, sin designación formal' },
            { value: 'basico', en: 'Basic perimeter security only', es: 'Seguridad perimetral básica únicamente' },
            { value: 'no_definido', en: 'Not yet defined', es: 'Aún no definido' },
          ],
        },
        {
          key: 'monitoreo_das', type: 'select',
          label: { en: 'Real-time fronthaul monitoring (DAS/DFOS fiber sensing)', es: 'Monitoreo en tiempo real del fronthaul (sensado de fibra DAS/DFOS)' },
          options: [
            { value: 'implementado', en: 'Implemented', es: 'Implementado' },
            { value: 'planificado', en: 'Planned', es: 'Planificado' },
            { value: 'no_previsto', en: 'Not planned', es: 'No previsto' },
          ],
        },
      ],
    },
    {
      key: 'maintenance',
      title: { en: 'B.3 Maintenance & repair', es: 'B.3 Mantenimiento y reparación' },
      fields: [
        {
          key: 'acuerdo_mantenimiento', type: 'text',
          label: { en: 'Maintenance Zone Agreement', es: 'Acuerdo de mantenimiento (Maintenance Zone Agreement)' },
          placeholder: { en: 'e.g. South Atlantic maintenance zone / applicable repair consortium', es: 'ej. Zona de mantenimiento del Atlántico Sur / consorcio de reparación aplicable' },
        },
        {
          key: 'buque_reparacion', type: 'text',
          label: { en: 'Assigned repair vessel', es: 'Buque de reparación asignado' },
        },
        {
          key: 'mttr_estimado', type: 'text',
          label: { en: 'Estimated repair time (MTTR)', es: 'Tiempo estimado de reparación (MTTR)' },
        },
        {
          key: 'deposito_cable_repuesto', type: 'select',
          label: { en: 'Spare cable depot in Argentina', es: 'Depósito de cable de repuesto en Argentina' },
          options: [
            { value: 'si', en: 'Yes', es: 'Sí' },
            { value: 'no', en: 'No', es: 'No' },
            { value: 'en_gestion', en: 'Being arranged', es: 'En gestión' },
          ],
        },
        {
          key: 'respaldo_satelital_microondas', type: 'select',
          label: { en: 'Failover protocol to satellite/microwave during extended outages', es: 'Protocolo de respaldo satelital/microondas ante cortes prolongados' },
          options: [
            { value: 'si', en: 'Defined and agreed with operators', es: 'Definido y acordado con operadores' },
            { value: 'en_desarrollo', en: 'Under development', es: 'En desarrollo' },
            { value: 'no', en: 'Not defined', es: 'No definido' },
          ],
        },
      ],
    },
    {
      key: 'readiness_dimensions',
      title: { en: 'C. Investment Readiness Index™ — evidence by dimension', es: 'C. Investment Readiness Index™ — evidencia por dimensión' },
      fields: [
        {
          key: 'irr_regulatorio', type: 'textarea',
          required: true,
          label: { en: '1. Legal & regulatory clarity', es: '1. Claridad legal y regulatoria' },
          placeholder: { en: 'ENACOM license status, landing/cabotage authorization, applicable Universal Service framework, known regulatory restrictions', es: 'Estado de la licencia de ENACOM, autorización de landing/cabotaje, marco de servicio universal aplicable, restricciones regulatorias identificadas' },
        },
        {
          key: 'irr_diseno_tecnico', type: 'textarea',
          required: true,
          label: { en: '2. Technical design maturity', es: '2. Madurez del diseño técnico' },
          placeholder: { en: 'Marine route survey, seabed environmental study, detailed engineering, preselected system vendor, multi-hazard route assessment (climate, seismic, geopolitical, human activity)', es: 'Estudio de ruta marina, estudio ambiental de fondo marino, ingeniería de detalle disponible, proveedor de sistema submarino preseleccionado, evaluación multiamenaza de la ruta (clima, sísmica, geopolítica, actividad humana)' },
        },
        {
          key: 'irr_modelo_financiero', type: 'textarea',
          required: true,
          label: { en: '3. Financial model robustness', es: '3. Robustez del modelo financiero' },
          placeholder: { en: 'CAPEX/OPEX, revenue model (IRU, colocation, dark fiber leasing), payback horizon / estimated IRR', es: 'CAPEX/OPEX, modelo de ingresos (IRU, colocation, leasing de fibra oscura), horizonte de repago / TIR estimada' },
        },
        {
          key: 'irr_capacidad_sponsor', type: 'textarea',
          required: true,
          label: { en: '4. Sponsor capacity', es: '4. Capacidad del sponsor' },
          placeholder: { en: 'Prior sponsor experience, in-house technical execution capacity, sponsor financial strength', es: 'Experiencia previa del sponsor, capacidad de ejecución técnica propia, solidez financiera del sponsor' },
        },
        {
          key: 'irr_demanda_mercado', type: 'textarea',
          required: true,
          label: { en: '5. Market demand evidence', es: '5. Evidencia de demanda de mercado' },
          placeholder: { en: 'Operators/ISPs with confirmed interest, signed or negotiating IRU contracts, 5–10 year capacity demand projection', es: 'Operadores/ISPs con interés confirmado, contratos IRU firmados o en negociación, proyección de demanda de capacidad (5–10 años)' },
        },
        {
          key: 'irr_ambiental_social', type: 'textarea',
          required: true,
          label: { en: '6. Environmental & social readiness', es: '6. Preparación ambiental y social' },
          placeholder: { en: 'Environmental impact assessment status, consultation with coastal/fishing communities, facility environmental management plan, climate/seismic/tsunami hazard vulnerability assessment for the route and landing site', es: 'Estado de la evaluación de impacto ambiental, consulta con comunidades costeras/pesca, plan de gestión ambiental de la instalación, evaluación de vulnerabilidad ante riesgos climáticos/sísmicos/tsunami de la ruta y del punto de aterrizaje' },
        },
        {
          key: 'irr_riesgos', type: 'textarea',
          required: true,
          label: { en: '7. Risk mitigation coverage', es: '7. Cobertura de mitigación de riesgos' },
          placeholder: { en: 'Critical risks identified and mitigation plan per risk (see the 10-category risk matrix in the notes below)', es: 'Riesgos críticos identificados y plan de mitigación por riesgo (ver matriz de riesgos de 10 categorías en las notas más abajo)' },
        },
        {
          key: 'irr_gobernanza', type: 'textarea',
          required: true,
          label: { en: '8. Governance & reporting', es: '8. Gobernanza y reporting' },
          placeholder: { en: 'Steering committee constituted, designated PMO, reporting mechanism to ENACOM/stakeholders', es: 'Comité directivo/steering committee constituido, PMO designada, mecanismo de reporte a ENACOM/stakeholders' },
        },
      ],
    },
    {
      key: 'regulatory',
      title: { en: 'D. Regulatory framework & permits (Argentina)', es: 'D. Marco regulatorio y permisos (Argentina)' },
      fields: [
        {
          key: 'licencia_enacom', type: 'select',
          required: true,
          label: { en: 'ENACOM Telecommunications Services license', es: 'Licencia de Servicios de Telecomunicaciones (ENACOM)' },
          options: [
            { value: 'vigente', en: 'In force', es: 'Vigente' },
            { value: 'en_tramite', en: 'In progress', es: 'En trámite' },
            { value: 'no_iniciada', en: 'Not started', es: 'No iniciada' },
          ],
        },
        {
          key: 'autorizacion_espectro', type: 'select',
          label: { en: 'Spectrum / associated resource authorization', es: 'Autorización de uso de espectro / recursos asociados' },
          options: [
            { value: 'si', en: 'Applicable, secured', es: 'Aplica, asegurada' },
            { value: 'en_tramite', en: 'Applicable, in progress', es: 'Aplica, en trámite' },
            { value: 'no_aplica', en: 'Not applicable', es: 'No aplica' },
          ],
        },
        {
          key: 'permiso_cruce_maritimo', type: 'select',
          label: { en: 'Maritime crossing / cabotage permit (Prefectura Naval, Armada)', es: 'Permiso de cruce de espacios marítimos / cabotaje (Prefectura Naval, Armada)' },
          options: [
            { value: 'vigente', en: 'In force', es: 'Vigente' },
            { value: 'en_tramite', en: 'In progress', es: 'En trámite' },
            { value: 'no_iniciado', en: 'Not started', es: 'No iniciado' },
          ],
        },
        {
          key: 'intervencion_cancilleria', type: 'select',
          label: { en: 'Foreign Ministry (Cancillería) involvement', es: 'Intervención de Cancillería' },
          options: [
            { value: 'requerida_en_gestion', en: 'Required, in progress', es: 'Requerida, en gestión' },
            { value: 'requerida_completa', en: 'Required, completed', es: 'Requerida, completa' },
            { value: 'no_requerida', en: 'Not required (no international boundary/EEZ crossing)', es: 'No requerida (no cruza límites internacionales ni ZEE)' },
          ],
        },
        {
          key: 'permisos_ambientales_provinciales', type: 'text',
          label: { en: 'Provincial/municipal environmental permits', es: 'Permisos ambientales provinciales/municipales' },
          placeholder: { en: 'Province and municipality of the landing point', es: 'Provincia y municipio del punto de aterrizaje' },
        },
        {
          key: 'servidumbres_paso_terrestre', type: 'select',
          label: { en: 'Terrestrial easements / rights of way (beach to POP/data center)', es: 'Servidumbres y permisos de paso terrestres (playa al POP/datacenter)' },
          options: [
            { value: 'aseguradas', en: 'Secured', es: 'Aseguradas' },
            { value: 'en_tramite', en: 'In progress', es: 'En trámite' },
            { value: 'no_iniciadas', en: 'Not started', es: 'No iniciadas' },
          ],
        },
        {
          key: 'otras_autorizaciones', type: 'text',
          label: { en: 'Other sectoral authorizations', es: 'Otras autorizaciones sectoriales' },
          placeholder: { en: 'Defense, Ports, Customs (cable/submarine equipment import)', es: 'Defensa, Puertos, Aduana (importación de cable y equipos submarinos)' },
        },
        {
          key: 'punto_focal_unico', type: 'text',
          label: { en: 'Single point of contact (SPOC) for this project', es: 'Punto focal único (SPOC) para este proyecto' },
          placeholder: { en: 'Designated agency/coordinator centralizing permitting across ENACOM, provinces, Prefectura, Cancillería, etc.', es: 'Agencia/coordinador designado que centraliza los permisos entre ENACOM, provincias, Prefectura, Cancillería, etc.' },
        },
      ],
    },
    {
      key: 'financing',
      title: { en: 'E. Financial structuring & financing', es: 'E. Estructuración financiera y financiamiento' },
      fields: [
        {
          key: 'capex_total', type: 'text',
          required: true,
          label: { en: 'Total CAPEX (USD)', es: 'CAPEX total (USD)' },
        },
        {
          key: 'moneda_ingresos', type: 'text',
          label: { en: 'Currency of projected revenue', es: 'Moneda de los ingresos proyectados' },
        },
        {
          key: 'fuente_financiamiento_buscada', type: 'select',
          required: true,
          label: { en: 'Financing sources under evaluation', es: 'Fuentes de financiamiento en evaluación' },
          options: [
            { value: 'multilateral', en: 'Multilateral (IDB, CAF, World Bank, FONPLATA)', es: 'Multilateral (BID, CAF, Banco Mundial, FONPLATA)' },
            { value: 'infra_privado', en: 'Private infrastructure funds / project finance', es: 'Fondos de infraestructura privados / project finance' },
            { value: 'eca_vendor', en: 'ECA / vendor financing', es: 'ECA / vendor financing' },
            { value: 'ustda_dfc', en: 'USTDA / DFC', es: 'USTDA / DFC' },
            { value: 'blended_ppp', en: 'Blended finance / PPP', es: 'Financiamiento mixto (blended finance) / PPP' },
            { value: 'capital_propio', en: 'Own capital', es: 'Capital propio' },
            { value: 'otro', en: 'Other', es: 'Otro' },
          ],
        },
        {
          key: 'garantia_soberana', type: 'select',
          label: { en: 'Sovereign guarantee available', es: 'Garantía soberana disponible' },
          options: [
            { value: 'si', en: 'Yes', es: 'Sí' },
            { value: 'no', en: 'No', es: 'No' },
          ],
        },
        {
          key: 'compromiso_arrendatario_ancla', type: 'select',
          label: { en: 'Anchor-tenancy commitment (government/public-institution minimum capacity purchase)', es: 'Compromiso de arrendatario ancla (compra de capacidad mínima por el Estado/entidad pública)' },
          options: [
            { value: 'comprometido', en: 'Committed', es: 'Comprometido' },
            { value: 'en_negociacion', en: 'Under negotiation', es: 'En negociación' },
            { value: 'no_aplica', en: 'Not applicable / not pursued', es: 'No aplica / no se busca' },
          ],
        },
        {
          key: 'cobertura_seguro', type: 'select',
          label: { en: 'Insurance mechanism', es: 'Mecanismo de seguro' },
          options: [
            { value: 'tradicional', en: 'Traditional indemnity insurance', es: 'Seguro tradicional de indemnización' },
            { value: 'parametrico', en: 'Parametric insurance / catastrophe bond', es: 'Seguro paramétrico / bono catastrófico' },
            { value: 'en_evaluacion', en: 'Under evaluation', es: 'En evaluación' },
            { value: 'sin_cobertura', en: 'No coverage identified yet', es: 'Sin cobertura identificada aún' },
          ],
        },
        {
          key: 'contratos_ingresos_firmados', type: 'text',
          label: { en: 'Signed revenue contracts (IRU/colocation)', es: 'Contratos de ingresos ya firmados (IRU/colocation)' },
          placeholder: { en: 'As cash-flow backing for project finance', es: 'Como respaldo de flujo de caja para project finance' },
        },
        {
          key: 'estado_due_diligence', type: 'select',
          label: { en: 'Technical due diligence status', es: 'Estado de la due diligence técnica' },
          options: [
            { value: 'no_iniciada', en: 'Not started', es: 'No iniciada' },
            { value: 'en_curso', en: 'In progress', es: 'En curso' },
            { value: 'completa', en: 'Completed', es: 'Completa' },
          ],
        },
      ],
    },
    {
      key: 'governance',
      title: { en: 'G. Governance & contacts', es: 'G. Gobernanza y contactos' },
      fields: [
        {
          key: 'comite_directivo', type: 'text',
          label: { en: 'Steering committee', es: 'Comité directivo (Steering Committee)' },
        },
        {
          key: 'pmo_responsable', type: 'text',
          label: { en: 'Project Management Office (PMO) — lead', es: 'Project Management Office (PMO) — responsable' },
        },
        {
          key: 'comite_tecnico_responsable', type: 'text',
          label: { en: 'Technical committee — lead', es: 'Comité técnico — responsable' },
        },
        {
          key: 'contacto_enacom', type: 'text',
          label: { en: 'ENACOM follow-up contact', es: 'Contacto ENACOM de seguimiento' },
        },
        {
          key: 'contacto_tecnico_sponsor', type: 'text',
          label: { en: 'Sponsor technical contact', es: 'Contacto técnico del sponsor' },
        },
        {
          key: 'contacto_legal_regulatorio', type: 'text',
          label: { en: 'Legal / regulatory contact', es: 'Contacto legal / regulatorio' },
        },
      ],
    },
  ],
  // Covers Bloque F (10-category risk matrix: strategic, regulatory,
  // technical, financial, market, counterparty/vendor, operational,
  // environmental & social, governance, climate), Bloque H's supporting
  // documentation checklist, and — where applicable (capacity expansions,
  // interconnections with an existing landing) — decommissioning/redundancy
  // notes for any legacy cable being replaced (IAB Rec. 12: notice period,
  // regional impact assessment, potential repurposing as backup
  // infrastructure) — narrative/checklist content, better suited here than
  // as dozens more structured inputs.
  notesField: {
    key: 'notas_adicionales',
    label: { en: 'Additional notes (10-category risk matrix, supporting documentation checklist, decommissioning/redundancy notes for any legacy cable being replaced, etc.)', es: 'Notas adicionales (matriz de riesgos de 10 categorías, checklist de documentación de respaldo, notas de desmantelamiento/redundancia de cables legados que se reemplacen, etc.)' },
  },
};

/* Based on ENACOM's "RED MAYORISTA NEUTRAL" Program — Resolución
   RESOL-2025-951-APN-ENACOM#JGM (4 de julio de 2025) and its Anexo I
   (IF-2025-71421520-APN-DNFYD#ENACOM) — financed by the FONDO DEL SERVICIO
   UNIVERSAL (up to ARS 60,000,000,000) within the PLAN NACIONAL DE
   INFRAESTRUCTURA CRÍTICA DE COMUNICACIONES (Res. 359/25). Sections map to
   the program's own structure: eligible recipients (Sec. III — SCM/STeFI/
   SVA-SVA-INT licensees with ≥2 years of service), scope (Sec. IV — neutral
   wholesale network and/or 5G access in underserved areas; retail-only
   networks are explicitly excluded), the 6 eligible funding destinations
   (Sec. V.1-6), technical design and open-access/interconnection —
   explicitly the two most heavily weighted evaluation criteria (Sec. VII.3
   and VII.4: topology/dimensioning/scalability, and open multi-operator
   access with REFEFO interconnection and RAN sharing) — eligible expense
   categories (Sec. VI.1.4 a-f) and resource-allocation modalities (Sec.
   VI.2), and the audit/monitoring obligations every financing line must
   carry (Sec. IX-X). */
const WHOLESALE_NEUTRAL_NETWORK_TEMPLATE = {
  title: { en: 'Neutral Wholesale Network project template', es: 'Template de proyecto de Red Mayorista Neutral' },
  intro: {
    en: 'Based on ENACOM’s “Red Mayorista Neutral” Program (Resolution 951/2025 and its Annex I) — for projects deploying open-access wholesale network infrastructure and/or 5G access in underserved or infrastructure-limited areas, financed by the Universal Service Fund. Fill in whatever you know; anything left blank is simply omitted from the generated description.',
    es: 'Basado en el Programa “Red Mayorista Neutral” de ENACOM (Resolución 951/2025 y su Anexo I) — para proyectos de despliegue de infraestructura de red mayorista de acceso abierto y/o acceso 5G en zonas desatendidas o con infraestructura limitada, financiados por el Fondo del Servicio Universal. Completá lo que sepas; lo que dejes en blanco simplemente no aparece en la descripción generada.',
  },
  sections: [
    {
      key: 'general',
      title: { en: '0. Applicant & eligibility', es: '0. Datos generales del proponente y elegibilidad' },
      fields: [
        {
          key: 'licenciatario_razon_social', type: 'text',
          label: { en: 'Licensee name / corporate name', es: 'Nombre del licenciatario / razón social' },
        },
        {
          key: 'registro_tic', type: 'select',
          required: true,
          label: { en: 'Enabling TIC registration', es: 'Registro TIC habilitante' },
          options: [
            { value: 'scm', en: 'Mobile Communications Services (SCM)', es: 'Servicios de Comunicaciones Móviles (SCM)' },
            { value: 'stefi', en: 'Reliable & Intelligent Telecommunications Services (STeFI)', es: 'Servicio de Telecomunicaciones Fiables e Inteligentes (STeFI)' },
            { value: 'sva_sva_int', en: 'Value-Added Internet Access Service (SVA/SVA-INT)', es: 'Servicio de Valor Agregado de acceso a Internet (SVA/SVA-INT)' },
            { value: 'combinacion', en: 'Combination of the above', es: 'Combinación de los anteriores' },
          ],
        },
        {
          key: 'antiguedad_prestacion_servicio', type: 'select',
          required: true,
          label: { en: 'Track record providing the service', es: 'Antigüedad de prestación efectiva del servicio' },
          options: [
            { value: 'dos_anios_o_mas', en: '2 years or more (eligibility requirement)', es: '2 años o más (requisito de elegibilidad)' },
            { value: 'menos_dos_anios', en: 'Less than 2 years', es: 'Menos de 2 años' },
          ],
        },
        {
          key: 'tipo_operador', type: 'select',
          label: { en: 'Operator type', es: 'Tipo de operador' },
          options: [
            { value: 'operador_grande', en: 'Large operator', es: 'Operador grande' },
            { value: 'pyme_regional', en: 'Regional SME operator', es: 'Operador PyME regional' },
            { value: 'cooperativa', en: 'Cooperative', es: 'Cooperativa' },
            { value: 'mixto', en: 'Mixed / consortium', es: 'Mixto / consorcio' },
          ],
        },
        {
          key: 'monto_total_solicitado', type: 'text',
          label: { en: 'Total amount requested & currency', es: 'Monto total solicitado y moneda' },
        },
      ],
    },
    {
      key: 'scope',
      title: { en: '1. Scope & implementation modality', es: '1. Alcance y modalidad de implementación' },
      fields: [
        {
          key: 'rubro_financiamiento', type: 'select',
          required: true,
          label: { en: 'Funding destination (Program Sec. V)', es: 'Destino del financiamiento (Programa, Sec. V)' },
          options: [
            { value: 'refefo_transporte_mayorista', en: 'ReFeFO / other wholesale transport network deployment or expansion', es: 'Despliegue/extensión/ampliación de la ReFeFO u otras redes de transporte mayorista' },
            { value: 'nodos_core_red', en: 'Network node & core equipment installation/modernization', es: 'Instalación/modernización de nodos de red y equipamiento de core' },
            { value: 'equipamiento_ran_sharing', en: 'Active/passive equipment for 5G traffic distribution (RAN sharing)', es: 'Equipamiento activo/pasivo para distribución de tráfico 5G (RAN sharing)' },
            { value: 'acceso_fijo_5g_cpe', en: 'Fixed access via 5G — core, CPE, receiving antennas', es: 'Acceso fijo mediante 5G — core, CPE, antenas receptoras' },
            { value: 'distribucion_ultima_milla', en: 'Distribution boxes & network termination points for last mile (NID, CTO, splitters)', es: 'Cajas de distribución y puntos de terminación de red para última milla (NID, CTO, splitters)' },
            { value: 'interconexion_pymes_cooperativas', en: 'Interconnection of SME/cooperative networks to wholesale trunk networks', es: 'Interconexión de redes de PyMEs/cooperativas a redes mayoristas troncales' },
          ],
        },
        {
          key: 'modalidad_implementacion', type: 'select',
          label: { en: 'Implementation modality', es: 'Modalidad de implementación' },
          options: [
            { value: 'convocatoria_publica', en: 'Public competitive call', es: 'Convocatoria pública y competitiva' },
            { value: 'proyecto_especifico_enacom', en: 'ENACOM-designed specific project (strategic/urgent need)', es: 'Proyecto específico diseñado por ENACOM (necesidad estratégica/urgente)' },
          ],
        },
        {
          key: 'linea_financiamiento', type: 'text',
          label: { en: 'Specific financing line (if known)', es: 'Línea de financiamiento específica (si se conoce)' },
        },
        {
          key: 'tecnologia_objetivo', type: 'select',
          label: { en: 'Target technology', es: 'Tecnología objetivo' },
          options: [
            { value: '5g_movil', en: '5G mobile', es: '5G móvil' },
            { value: 'fwa_acceso_fijo', en: 'Fixed Wireless Access (FWA)', es: 'Acceso Inalámbrico Fijo (FWA)' },
            { value: 'fibra_ultima_milla', en: 'Last-mile fiber', es: 'Fibra de última milla' },
            { value: 'mixto', en: 'Mixed', es: 'Mixto' },
          ],
        },
      ],
    },
    {
      key: 'deployment_zone',
      title: { en: '2. Deployment zone', es: '2. Zona de despliegue' },
      fields: [
        {
          key: 'provincias_localidades', type: 'text',
          label: { en: 'Province(s) / locality(ies)', es: 'Provincia(s) / localidad(es)' },
        },
        {
          key: 'tipo_zona', type: 'select',
          required: true,
          label: { en: 'Zone type', es: 'Tipo de zona' },
          options: [
            { value: 'desatendida_sin_cobertura', en: 'Underserved, no coverage', es: 'Desatendida, sin cobertura' },
            { value: 'infraestructura_limitada', en: 'Limited infrastructure', es: 'Infraestructura limitada' },
            { value: 'baja_densidad', en: 'Low population density', es: 'Baja densidad poblacional' },
            { value: 'saturacion_red_existente', en: 'Existing network saturation', es: 'Saturación de red existente' },
          ],
        },
        {
          key: 'situacion_cobertura_actual', type: 'textarea',
          label: { en: 'Current coverage situation', es: 'Situación de cobertura actual' },
        },
        {
          key: 'poblacion_beneficiada_estimada', type: 'text',
          label: { en: 'Estimated population benefited', es: 'Población beneficiada estimada' },
        },
      ],
    },
    {
      key: 'technical_design',
      title: { en: '3. Technical network design', es: '3. Diseño técnico de red' },
      fields: [
        {
          key: 'topologia_dimensionamiento', type: 'textarea',
          required: true,
          label: { en: 'Topology, dimensioning & scalability', es: 'Topología, dimensionamiento y escalabilidad' },
          placeholder: { en: 'Explicitly weighed under evaluation criterion VII.3 (technical viability & operational sustainability)', es: 'Ponderado explícitamente en el criterio de evaluación VII.3 (viabilidad técnica y sostenibilidad operativa)' },
        },
        {
          key: 'tecnologia_acceso_detalle', type: 'text',
          label: { en: 'Access technology detail', es: 'Detalle de tecnología de acceso' },
          placeholder: { en: 'e.g. 5G NR bands, FWA standard', es: 'ej. bandas 5G NR, estándar FWA' },
        },
        {
          key: 'interconexion_refefo', type: 'select',
          required: true,
          label: { en: 'Interconnection with REFEFO', es: 'Interconexión con la REFEFO' },
          options: [
            { value: 'conectado', en: 'Connected / secured', es: 'Conectado / asegurada' },
            { value: 'en_tramite', en: 'In progress', es: 'En trámite' },
            { value: 'no_aplica', en: 'Not applicable', es: 'No aplica' },
          ],
        },
        {
          key: 'esquema_comparticion', type: 'select',
          label: { en: 'Network sharing scheme', es: 'Esquema de compartición de red' },
          options: [
            { value: 'ran_sharing_activo', en: 'Active RAN sharing', es: 'RAN sharing activo' },
            { value: 'ran_sharing_pasivo', en: 'Passive RAN sharing', es: 'RAN sharing pasivo' },
            { value: 'sin_comparticion', en: 'No sharing scheme', es: 'Sin esquema de compartición' },
          ],
        },
        {
          key: 'equipamiento_core', type: 'textarea',
          label: { en: 'Core network equipment', es: 'Equipamiento de core de red' },
          placeholder: { en: 'Aggregation switches, edge routers, servers, virtualization software, network controllers', es: 'Switches de agregación, routers de borde, servidores, software de virtualización, controladores de red' },
        },
        {
          key: 'equipamiento_acceso_5g', type: 'textarea',
          label: { en: '5G access equipment', es: 'Equipamiento de acceso 5G' },
          placeholder: { en: 'Antennas, radios, baseband units, power', es: 'Antenas, radios, unidades de banda base, energía' },
        },
        {
          key: 'equipamiento_distribucion_ultima_milla', type: 'textarea',
          label: { en: 'Last-mile distribution equipment', es: 'Equipamiento de distribución de última milla' },
          placeholder: { en: 'NID, CTO, optical splitters, CPE terminals', es: 'NID, CTO, splitters ópticos, terminales CPE' },
        },
      ],
    },
    {
      key: 'open_access',
      title: { en: '4. Neutrality & open access', es: '4. Neutralidad y acceso abierto' },
      fields: [
        {
          key: 'modelo_neutralidad', type: 'select',
          required: true,
          label: { en: 'Neutrality model', es: 'Modelo de neutralidad' },
          options: [
            { value: 'acceso_abierto_multioperador', en: 'Open, multi-operator access (priority criterion)', es: 'Acceso abierto multioperador (criterio prioritario)' },
            { value: 'acceso_restringido_justificar', en: 'Restricted access (justify)', es: 'Acceso restringido (justificar)' },
          ],
        },
        {
          key: 'operadores_interesados_interconexion', type: 'textarea',
          label: { en: 'Operators/cooperatives/SMEs interested in interconnecting', es: 'Operadores/cooperativas/PyMEs interesados en interconectarse' },
        },
        {
          key: 'mecanismo_asignacion_capacidad', type: 'textarea',
          label: { en: 'Non-discriminatory capacity allocation mechanism', es: 'Mecanismo de asignación de capacidad no discriminatorio' },
        },
      ],
    },
    {
      key: 'beneficiaries',
      title: { en: '5. Beneficiaries', es: '5. Beneficiarios' },
      fields: [
        {
          key: 'cantidad_operadores_beneficiados', type: 'text',
          label: { en: 'Number of operators benefited', es: 'Cantidad de operadores beneficiados' },
        },
        {
          key: 'cantidad_usuarios_finales_beneficiados', type: 'text',
          label: { en: 'Number of end users benefited', es: 'Cantidad de usuarios finales beneficiados' },
        },
        {
          key: 'sectores_beneficiados', type: 'select',
          label: { en: 'Beneficiary sectors', es: 'Sectores beneficiados' },
          options: [
            { value: 'hogares', en: 'Households', es: 'Hogares' },
            { value: 'educacion', en: 'Education', es: 'Educación' },
            { value: 'salud', en: 'Health', es: 'Salud' },
            { value: 'seguridad_publica', en: 'Public safety', es: 'Seguridad pública' },
            { value: 'actividad_productiva', en: 'Productive activity', es: 'Actividad productiva' },
            { value: 'organismos_publicos', en: 'Public agencies', es: 'Organismos públicos' },
            { value: 'otro', en: 'Other', es: 'Otro' },
          ],
        },
      ],
    },
    {
      key: 'financing',
      title: { en: '6. Eligible expenses & financing', es: '6. Gastos elegibles y financiamiento' },
      fields: [
        {
          key: 'rubros_elegibles', type: 'textarea',
          label: { en: 'Eligible expense items', es: 'Rubros elegibles' },
          placeholder: { en: 'Network equipment; distribution materials/CTOs/splitters; CPE/FWA devices; transport interconnection equipment (incl. REFEFO); minor civil works; engineering/design/supervision/testing', es: 'Equipamiento de red; materiales/CTOs/splitters de distribución; equipos CPE/FWA; equipamiento de interconexión a transporte (incl. REFEFO); obras civiles menores; ingeniería/diseño/supervisión/pruebas' },
        },
        {
          key: 'porcentaje_financiamiento_solicitado', type: 'text',
          required: true,
          label: { en: 'Financing percentage requested', es: 'Porcentaje de financiamiento solicitado' },
        },
        {
          key: 'modalidad_asignacion_recursos', type: 'select',
          label: { en: 'Resource allocation modality', es: 'Modalidad de asignación de recursos' },
          options: [
            { value: 'financiamiento_total_parcial', en: 'Total/partial financing of eligible expenses', es: 'Financiamiento total/parcial de gastos elegibles' },
            { value: 'provision_directa_equipamiento', en: 'Direct equipment/software provision by ENACOM', es: 'Provisión directa de equipamiento/software por ENACOM' },
            { value: 'credito_tasa_subsidiada', en: 'Subsidized-rate credit', es: 'Crédito a tasa subsidiada' },
            { value: 'combinacion', en: 'Combination', es: 'Combinación' },
          ],
        },
        {
          key: 'plazos_ejecucion', type: 'text',
          label: { en: 'Execution timeline', es: 'Plazos de ejecución' },
        },
        {
          key: 'cronograma_desembolsos', type: 'text',
          label: { en: 'Disbursement schedule', es: 'Cronograma de desembolsos' },
        },
      ],
    },
    {
      key: 'operation',
      title: { en: '7. Operation & sustainability', es: '7. Operación y sostenibilidad' },
      fields: [
        {
          key: 'plan_operacion_mantenimiento', type: 'textarea',
          label: { en: 'Operation & maintenance plan', es: 'Plan de operación y mantenimiento' },
        },
        {
          key: 'experiencia_tecnica_destinatario', type: 'textarea',
          label: { en: 'Technical experience of recipient / associated vendors', es: 'Experiencia y capacidad técnica del destinatario y/o proveedores asociados' },
        },
        {
          key: 'complementariedad_otros_programas', type: 'text',
          label: { en: 'Complementarity with other Plan Nacional programs', es: 'Complementariedad con otros programas del Plan Nacional' },
        },
      ],
    },
    {
      key: 'regulatory',
      title: { en: '8. Regulatory framework', es: '8. Marco regulatorio' },
      fields: [
        {
          key: 'licencia_tic_vigente', type: 'select',
          required: true,
          label: { en: 'TIC license status', es: 'Licencia TIC' },
          options: [
            { value: 'vigente', en: 'In force', es: 'Vigente' },
            { value: 'en_tramite', en: 'In progress', es: 'En trámite' },
            { value: 'no_aplica', en: 'Not applicable', es: 'No aplica' },
          ],
        },
        {
          key: 'registro_scm_stefi_sva_vigente', type: 'select',
          label: { en: 'SCM/STeFI/SVA registration status', es: 'Registro SCM/STeFI/SVA' },
          options: [
            { value: 'vigente', en: 'In force', es: 'Vigente' },
            { value: 'en_tramite', en: 'In progress', es: 'En trámite' },
          ],
        },
        {
          key: 'autorizacion_espectro', type: 'select',
          label: { en: 'Spectrum authorization', es: 'Autorización de espectro' },
          options: [
            { value: 'aplica_asegurada', en: 'Applicable, secured', es: 'Aplica, asegurada' },
            { value: 'aplica_en_tramite', en: 'Applicable, in progress', es: 'Aplica, en trámite' },
            { value: 'no_aplica', en: 'Not applicable', es: 'No aplica' },
          ],
        },
      ],
    },
    {
      key: 'monitoring',
      title: { en: '9. Monitoring & audit', es: '9. Seguimiento, control y auditoría' },
      fields: [
        {
          key: 'indicadores_seguimiento_propuestos', type: 'textarea',
          label: { en: 'Proposed monitoring indicators', es: 'Indicadores de seguimiento propuestos' },
        },
        {
          key: 'mecanismos_auditoria_previstos', type: 'textarea',
          label: { en: 'Planned audit mechanisms', es: 'Mecanismos de auditoría previstos' },
          placeholder: { en: 'Documentary verification, independent certifications, etc. (Program Sec. X)', es: 'Verificación documental, certificaciones independientes, etc. (Programa, Sec. X)' },
        },
      ],
    },
  ],
  notesField: {
    key: 'notas_adicionales',
    label: { en: 'Additional notes (scoring methodology specifics, additional eligibility conditions, complementary equipment/software requested from ENACOM, etc.)', es: 'Notas adicionales (particularidades de la metodología de scoring, condiciones de elegibilidad adicionales, equipamiento/software complementario solicitado a ENACOM, etc.)' },
  },
};

const EARLY_WARNING_TEMPLATE = {
  title: { en: 'Early Warning System project template', es: 'Template de proyecto de Sistema de Alerta Temprana' },
  intro: {
    en: 'For public-interest projects that develop and/or deploy a broadcast-based early warning solution — alerting the population to risk events (earthquake, severe storm, hurricane/cyclone, tsunami, flood, and similar) via Cell Broadcast, radio/TV interruption, sirens or app notifications. Fill in whatever you know; anything left blank is simply omitted from the generated description. The step-by-step administrative/regulatory procedures this kind of project needs (coordinating with the meteorological/seismological service, mobile operators, civil defense, broadcasters, etc.) are tracked separately, in the project\'s "Roadmaps" section, once the project exists.',
    es: 'Para proyectos de interés público que desarrollan y/o implementan una solución de alerta temprana vía broadcast — que avisa a la población ante situaciones de riesgo (sismo, tormenta severa, huracán/ciclón, tsunami, inundación y similares) mediante Cell Broadcast, interrupción de radio/TV, sirenas o notificaciones de app. Completá lo que sepas; lo que dejes en blanco simplemente no aparece en la descripción generada. Las hojas de ruta administrativas/regulatorias paso a paso que este tipo de proyecto requiere (coordinar con el servicio meteorológico/sismológico, operadores móviles, defensa civil, radiodifusores, etc.) se trackean por separado, en la sección "Hojas de ruta" del proyecto, una vez que el proyecto existe.',
  },
  sections: [
    {
      key: 'general',
      title: { en: '0. Applicant, project & institutional roles', es: '0. Datos generales del proponente y roles institucionales' },
      fields: [
        {
          key: 'destinatario_presentacion', type: 'select',
          label: { en: 'Presentation addressed to', es: 'Destinatario de la presentación' },
          options: [
            { value: 'enacom', en: 'ENACOM', es: 'ENACOM' },
            { value: 'organismo_multilateral', en: 'Multilateral organization (CAF, IDB, other — specify)', es: 'Organismo multilateral (CAF, BID u otro — especificar)' },
            { value: 'ambos', en: 'Both', es: 'Ambos' },
          ],
        },
        {
          key: 'organismo_ejecutor', type: 'text',
          label: { en: 'Executing agency / counterpart', es: 'Organismo ejecutor / contraparte' },
        },
        {
          key: 'monto_total_solicitado', type: 'text',
          label: { en: 'Total amount requested & currency', es: 'Monto total solicitado y moneda' },
        },
        {
          key: 'roles_institucionales', type: 'textarea',
          label: { en: 'Institutional roles & responsibilities', es: 'Roles y responsabilidades institucionales' },
          placeholder: { en: 'Public/private entities expected to be involved: regulator, meteorological/seismological service, civil defense, mobile operators, broadcasters, and each one\'s proposed role', es: 'Entidades públicas/privadas que se prevé que participen: regulador, servicio meteorológico/sismológico, defensa civil, operadores móviles, radiodifusores, y el rol propuesto de cada una' },
        },
      ],
    },
    {
      key: 'hazard_scope',
      title: { en: '1. Hazard scope & coverage', es: '1. Alcance de riesgos y cobertura' },
      fields: [
        {
          key: 'riesgos_cubiertos', type: 'textarea',
          required: true,
          label: { en: 'Hazard types covered', es: 'Tipos de riesgo cubiertos' },
          placeholder: { en: 'e.g. earthquake, tsunami, severe storm, hurricane/cyclone, flood, volcanic eruption, wildfire, other', es: 'p. ej. sismo, tsunami, tormenta severa, huracán/ciclón, inundación, erupción volcánica, incendio forestal, otros' },
        },
        {
          key: 'zona_geografica_cobertura', type: 'text',
          required: true,
          label: { en: 'Geographic coverage area', es: 'Zona geográfica de cobertura' },
        },
        {
          key: 'poblacion_beneficiada_estimada', type: 'text',
          label: { en: 'Estimated population benefited', es: 'Población beneficiada estimada' },
        },
        {
          key: 'fuente_deteccion_alerta', type: 'select',
          label: { en: 'Hazard detection / trigger source', es: 'Fuente de detección/disparo de la alerta' },
          options: [
            { value: 'servicio_meteorologico', en: 'National meteorological service', es: 'Servicio meteorológico nacional' },
            { value: 'servicio_sismologico', en: 'National seismological institute', es: 'Instituto sismológico nacional' },
            { value: 'defensa_civil', en: 'Civil defense / emergency management', es: 'Defensa civil / gestión de emergencias' },
            { value: 'autoridad_maritima', en: 'Maritime/naval authority (tsunami)', es: 'Autoridad marítima/naval (tsunami)' },
            { value: 'combinacion', en: 'Combination of several sources', es: 'Combinación de varias fuentes' },
            { value: 'otro', en: 'Other', es: 'Otro' },
          ],
        },
      ],
    },
    {
      key: 'dissemination',
      title: { en: '2. Alert dissemination technology & channels', es: '2. Tecnología y canales de difusión de la alerta' },
      fields: [
        {
          key: 'canal_difusion_principal', type: 'select',
          required: true,
          label: { en: 'Primary dissemination channel', es: 'Canal de difusión principal' },
          options: [
            { value: 'cell_broadcast', en: 'Cell Broadcast (SMS-CB / WEA-style)', es: 'Cell Broadcast (SMS-CB / estilo WEA)' },
            { value: 'interrupcion_radio_tv', en: 'Radio/TV interruption (EAS-style)', es: 'Interrupción de radio/TV (estilo EAS)' },
            { value: 'sirenas_altavoces', en: 'Sirens / loudspeakers', es: 'Sirenas / altavoces' },
            { value: 'app_notificaciones', en: 'App / push notifications', es: 'App / notificaciones push' },
            { value: 'combinacion', en: 'Combination of channels', es: 'Combinación de canales' },
          ],
        },
        {
          key: 'estandar_tecnico', type: 'select',
          label: { en: 'Technical standard', es: 'Estándar técnico' },
          options: [
            { value: 'cbs_3gpp', en: '3GPP Cell Broadcast Service (CBS)', es: 'Cell Broadcast Service (CBS) 3GPP' },
            { value: 'cap', en: 'Common Alerting Protocol (CAP)', es: 'Common Alerting Protocol (CAP)' },
            { value: 'propietario_otro', en: 'Proprietary / other', es: 'Propietario / otro' },
          ],
        },
        {
          key: 'operadores_moviles_involucrados', type: 'textarea',
          required: true,
          label: { en: 'Mobile operators expected to participate', es: 'Operadores móviles que se prevé que participen' },
        },
        {
          key: 'cobertura_dispositivos', type: 'select',
          label: { en: 'Device coverage', es: 'Cobertura de dispositivos' },
          options: [
            { value: 'universal', en: 'Universal — all compatible devices, no app needed', es: 'Universal — todos los dispositivos compatibles, sin necesidad de app' },
            { value: 'requiere_app', en: 'Requires app installation', es: 'Requiere instalación de app' },
            { value: 'mixto', en: 'Mixed', es: 'Mixto' },
          ],
        },
        {
          key: 'idiomas_soportados', type: 'text',
          label: { en: 'Languages supported', es: 'Idiomas soportados' },
        },
      ],
    },
    {
      key: 'architecture',
      title: { en: '3. Technical architecture & integration', es: '3. Arquitectura técnica e integración' },
      fields: [
        {
          key: 'arquitectura_propuesta', type: 'textarea',
          required: true,
          label: { en: 'Proposed system architecture', es: 'Arquitectura de sistema propuesta' },
          placeholder: { en: 'Alert origination gateway, Cell Broadcast Center (CBC), integration with each operator\'s Cell Broadcast Entity (CBE), etc.', es: 'Gateway de origen de la alerta, Cell Broadcast Center (CBC), integración con la Cell Broadcast Entity (CBE) de cada operador, etc.' },
        },
        {
          key: 'integracion_sistemas_existentes', type: 'textarea',
          label: { en: 'Integration with existing national alert systems, if any', es: 'Integración con sistemas nacionales de alerta existentes, si los hay' },
        },
        {
          key: 'tiempo_objetivo_difusion', type: 'text',
          label: { en: 'Target dissemination time (trigger to broadcast)', es: 'Tiempo objetivo de difusión (disparo a broadcast)' },
        },
        {
          key: 'redundancia_resiliencia', type: 'textarea',
          label: { en: 'Redundancy & resilience plan', es: 'Plan de redundancia y resiliencia' },
          placeholder: { en: 'Backup power, multiple dissemination paths, failover between origination points', es: 'Energía de respaldo, múltiples vías de difusión, failover entre puntos de origen' },
        },
      ],
    },
    {
      key: 'regulatory',
      title: { en: '4. Regulatory & institutional framework', es: '4. Marco regulatorio e institucional' },
      fields: [
        {
          key: 'marco_normativo_aplicable', type: 'textarea',
          label: { en: 'Applicable regulatory framework', es: 'Marco normativo aplicable' },
          placeholder: { en: 'Spectrum allocation, mandatory operator participation, data protection, etc.', es: 'Asignación de espectro, participación obligatoria de operadores, protección de datos, etc.' },
        },
        {
          key: 'autorizacion_espectro', type: 'select',
          required: true,
          label: { en: 'Spectrum authorization', es: 'Autorización de espectro' },
          options: [
            { value: 'aplica_asegurada', en: 'Applicable, secured', es: 'Aplica, asegurada' },
            { value: 'aplica_en_tramite', en: 'Applicable, in progress', es: 'Aplica, en trámite' },
            { value: 'no_aplica', en: 'Not applicable', es: 'No aplica' },
          ],
        },
        {
          key: 'acuerdos_institucionales_necesarios', type: 'textarea',
          label: { en: 'Institutional agreements needed', es: 'Convenios institucionales necesarios' },
          placeholder: { en: 'Summary here; the step-by-step tracking of each agreement/procedure lives in the project\'s "Roadmaps" section', es: 'Resumen acá; el seguimiento paso a paso de cada convenio/trámite vive en la sección "Hojas de ruta" del proyecto' },
        },
        {
          key: 'responsable_operacion_sistema', type: 'text',
          required: true,
          label: { en: 'Entity responsible for ongoing operation/maintenance', es: 'Entidad responsable de la operación/mantenimiento continuo' },
        },
      ],
    },
    {
      key: 'sustainability',
      title: { en: '5. Testing, public awareness & sustainability', es: '5. Pruebas, concientización pública y sostenibilidad' },
      fields: [
        {
          key: 'plan_pruebas_periodicas', type: 'textarea',
          label: { en: 'Periodic testing plan', es: 'Plan de pruebas periódicas' },
        },
        {
          key: 'campana_concientizacion_publica', type: 'textarea',
          label: { en: 'Public awareness campaign', es: 'Campaña de concientización pública' },
        },
        {
          key: 'modelo_sostenibilidad', type: 'textarea',
          required: true,
          label: { en: 'Financial/operational sustainability model post-implementation', es: 'Modelo de sostenibilidad financiera/operativa post-implementación' },
        },
      ],
    },
  ],
  notesField: {
    key: 'notas_adicionales',
    label: { en: 'Additional notes', es: 'Notas adicionales' },
  },
};

const PROJECT_TEMPLATES = {
  ai_datacenter: DATACENTER_TEMPLATE,
  submarine_cable: SUBMARINE_CABLE_TEMPLATE,
  wholesale_neutral_network: WHOLESALE_NEUTRAL_NETWORK_TEMPLATE,
  early_warning_system: EARLY_WARNING_TEMPLATE,
};

/* ---------- Program-level templates (app/project-template.html?ptpl=) ----------
   PROJECT_TEMPLATES above is keyed by project_type — it only makes sense
   for guided forms tied to a single infrastructure category. Not every
   standardized submission works that way: ENACOM's "Participación en
   Instrumentos de Deuda en el Mercado de Capitales" financing line (Res.
   ENACOM 1191/2025 and its Annex, under the Programa "FINANCIAMIENTO Y
   APOYO A PROVEEDORES DE SERVICIOS DE TIC", Res. 950/25) isn't itself an
   infrastructure type — it's a financing mechanism (FSU co-investment in
   Obligaciones Negociables) that can fund last-mile, wholesale-
   interconnection or TIC-applied-AI projects alike (see PROYECTOS
   ELEGIBLES, Sec. V of the Annex). So this template is attached to a
   *Program* instead (app/financing-programs.html / app/new-program.html), via the
   optional programs.template_key column — see
   supabase/migration_v18_program_template_key.sql. A submitter who selects
   a Program with a registered template gets a second "Fill using
   [program]'s template" entry point on new-project.html, alongside (not
   instead of) any project-type template. */
const CAPITAL_MARKETS_TEMPLATE = {
  title: { en: 'Capital Markets Debt Financing — application template', es: 'Template de aplicación — Línea de Financiamiento Mercado de Capitales' },
  intro: {
    en: 'Based on ENACOM Resolución 1191/2025 and its Annex — the “Participación en Instrumentos de Deuda en el Mercado de Capitales” financing line under the Programa FATIC (Res. 950/25): the Fondo del Servicio Universal co-invests in Obligaciones Negociables issued by TIC licensees (excluding providers currently rendering SCM) to fund last-mile, wholesale-interconnection, coverage-expansion or TIC-applied-AI investment projects. Fill in whatever you know; anything left blank is simply omitted from the generated description.',
    es: 'Basado en la Resolución ENACOM 1191/2025 y su Anexo — la línea de financiamiento “Participación en Instrumentos de Deuda en el Mercado de Capitales” en el marco del Programa FATIC (Res. 950/25): el Fondo del Servicio Universal coinvierte en Obligaciones Negociables emitidas por licenciatarias TIC (excluidas las que presten efectivamente SCM) para financiar proyectos de última milla, interconexión mayorista, expansión de cobertura o inversión en IA aplicada a Servicios de TIC. Completá lo que sepas; lo que dejes en blanco simplemente no aparece en la descripción generada.',
  },
  sections: [
    {
      key: 'general',
      title: { en: '0. Applicant data & eligibility (Carpeta Administrativa)', es: '0. Datos del solicitante y elegibilidad (Carpeta Administrativa)' },
      fields: [
        {
          key: 'licenciatario_razon_social', type: 'text',
          label: { en: 'Licensee name / corporate name', es: 'Nombre del licenciatario / razón social' },
        },
        {
          key: 'licenciatario_cuit', type: 'text',
          label: { en: 'CUIT', es: 'CUIT' },
        },
        {
          key: 'licencia_tic_resolucion', type: 'text',
          label: { en: 'TIC license / registration Resolution number', es: 'Número de Resolución de Licencia TIC y/o registros' },
        },
        {
          key: 'antiguedad_prestacion_servicio', type: 'select',
          label: { en: 'Track record providing the service', es: 'Antigüedad de prestación efectiva del servicio' },
          options: [
            { value: 'dos_anios_o_mas', en: '2 years or more (eligibility requirement)', es: '2 años o más (requisito de elegibilidad)' },
            { value: 'menos_dos_anios', en: 'Less than 2 years', es: 'Menos de 2 años' },
          ],
        },
        {
          key: 'presta_scm', type: 'select',
          label: { en: 'Currently rendering Mobile Communications Services (SCM)', es: 'Presta efectivamente Servicio de Comunicaciones Móviles (SCM)' },
          options: [
            { value: 'no', en: 'No (eligible)', es: 'No (elegible)' },
            { value: 'si', en: 'Yes (excluded from this line)', es: 'Sí (excluido de esta Línea)' },
          ],
        },
        {
          key: 'sin_deudas_enacom_estado', type: 'select',
          label: { en: 'No outstanding debts with ENACOM or the National State', es: 'Sin deudas exigibles con ENACOM ni con el Estado Nacional' },
          options: [
            { value: 'si', en: 'Confirmed', es: 'Confirmado' },
            { value: 'no', en: 'Has outstanding debts', es: 'Tiene deudas exigibles' },
          ],
        },
      ],
    },
    {
      key: 'scope',
      title: { en: '1. Eligible project category (Annex Sec. V)', es: '1. Categoría de proyecto elegible (Anexo, Sec. V)' },
      fields: [
        {
          key: 'categoria_proyecto_elegible', type: 'select',
          label: { en: 'Eligible project category', es: 'Categoría de proyecto elegible' },
          options: [
            { value: 'ultima_milla_renovacion', en: 'Last-mile network renewal & expansion', es: 'Renovación y ampliación de redes de última milla' },
            { value: 'interconexion_mayorista', en: 'Interconnection to wholesale networks', es: 'Interconexión a redes de servicio mayorista' },
            { value: 'despliegue_conectividad_calidad', en: 'Connectivity infrastructure deployment (accessibility/quality improvement)', es: 'Despliegue de infraestructura de conectividad (mejora de accesibilidad y calidad)' },
            { value: 'nuevos_despliegues_sin_cobertura', en: 'New deployments to uncovered areas', es: 'Nuevos despliegues hacia zonas sin cobertura' },
            { value: 'inversion_ia_servicios_tic', en: 'Investment in AI applied to TIC service delivery', es: 'Inversión en desarrollos de Inteligencia Artificial aplicada a Servicios de TIC' },
          ],
        },
        {
          key: 'descripcion_objetivo', type: 'textarea',
          label: { en: 'Objective & description', es: 'Objetivo y descripción' },
        },
      ],
    },
    {
      key: 'technical',
      title: { en: '2. Technical folder (Carpeta Técnica)', es: '2. Carpeta Técnica' },
      fields: [
        {
          key: 'estado_red_actual', type: 'textarea',
          label: { en: 'Current network status', es: 'Estado de la red actual' },
        },
        {
          key: 'caracteristicas_red_proyectada', type: 'textarea',
          label: { en: 'Projected network characteristics', es: 'Características de la red proyectada' },
        },
        {
          key: 'etapas_proyecto', type: 'textarea',
          label: { en: 'Project stages', es: 'Etapas del proyecto' },
        },
        {
          key: 'equipamiento_adquirir', type: 'textarea',
          label: { en: 'Equipment to be acquired', es: 'Equipamiento a adquirir' },
        },
        {
          key: 'tipo_proyecto_mayorista_minorista', type: 'select',
          label: { en: 'Wholesale or retail project', es: 'Proyecto mayorista o minorista' },
          options: [
            { value: 'mayorista', en: 'Wholesale (deployment map required)', es: 'Mayorista (requiere mapa de despliegue)' },
            { value: 'minorista', en: 'Retail (coverage map required)', es: 'Minorista (requiere mapa de cobertura)' },
          ],
        },
        {
          key: 'hogares_comercios_establecimientos_beneficiados', type: 'text',
          label: { en: 'Households, businesses & public establishments potentially benefited', es: 'Cantidad de hogares, comercios y establecimientos públicos potencialmente beneficiados' },
        },
        {
          key: 'monto_total_requerido', type: 'text',
          label: { en: 'Total amount required for execution', es: 'Monto total requerido para la ejecución' },
        },
        {
          key: 'composicion_financiacion', type: 'textarea',
          label: { en: 'Financing composition', es: 'Composición de la financiación' },
          placeholder: { en: 'How the total will be funded — ENACOM can never finance more than 80% of the project', es: 'Cómo se compondrá la financiación total — ENACOM nunca podrá financiar más del 80% del proyecto' },
        },
      ],
    },
    {
      key: 'debt_instrument',
      title: { en: '3. Debt instrument (Annex Sec. IV)', es: '3. Instrumento de deuda (Anexo, Sec. IV)' },
      fields: [
        {
          key: 'tipo_emision', type: 'select',
          label: { en: 'Type of issuance', es: 'Tipo de emisión' },
          options: [
            { value: 'ley_23576_social_verde', en: 'Ley 23.576 / Decreto 1087/93, meeting CNV social/green/sustainable guidelines (Res. CNV 896/21) — ENACOM up to 80%', es: 'Ley 23.576 / Decreto 1087/93, cumple lineamientos sociales/verdes/sustentables CNV (Res. CNV 896/21) — ENACOM hasta 80%' },
            { value: 'ley_23576_decreto_1087', en: 'Ley 23.576 / Decreto 1087/93 (no social/green label) — ENACOM up to 70%', es: 'Ley 23.576 / Decreto 1087/93 (sin etiquetado social/verde) — ENACOM hasta 70%' },
            { value: 'ley_23576_simple', en: 'Ley 23.576 only — ENACOM up to 70%', es: 'Solo Ley 23.576 — ENACOM hasta 70%' },
          ],
        },
        {
          key: 'monto_emision', type: 'text',
          label: { en: 'Issuance amount', es: 'Monto de la emisión' },
        },
        {
          key: 'moneda_integracion_repago', type: 'text',
          label: { en: 'Settlement & repayment currency', es: 'Moneda de integración y de repago' },
        },
        {
          key: 'plazos_vencimientos_tasa', type: 'textarea',
          label: { en: 'Payment periods, maturities & interest rate', es: 'Períodos de pago, vencimientos y tasa de interés' },
        },
        {
          key: 'metodo_colocacion', type: 'text',
          label: { en: 'Placement method', es: 'Método de colocación' },
          placeholder: { en: 'e.g. primary public bidding', es: 'ej. licitación pública primaria' },
        },
        {
          key: 'calificacion_riesgo', type: 'select',
          label: { en: 'Risk rating', es: 'Calificación de riesgo' },
          options: [
            { value: 'investment_grade_obtenida', en: 'Investment grade obtained', es: 'Investment grade obtenida' },
            { value: 'en_proceso', en: 'In process', es: 'En proceso' },
          ],
        },
        {
          key: 'etiquetado_social_cnv', type: 'select',
          label: { en: 'CNV social/green/sustainable label (Res. 896/21)', es: 'Etiquetado social/verde/sustentable CNV (Res. 896/21)' },
          options: [
            { value: 'si', en: 'Yes — qualifies for 80% financing & guarantee exemption', es: 'Sí — habilita financiamiento del 80% y exención de garantía' },
            { value: 'no', en: 'No', es: 'No' },
          ],
        },
      ],
    },
    {
      key: 'economic',
      title: { en: '4. Economic folder (Carpeta Económica)', es: '4. Carpeta Económica' },
      fields: [
        {
          key: 'prospecto_suscripcion_preliminar', type: 'textarea',
          label: { en: 'Preliminary subscription prospectus', es: 'Prospecto de suscripción preliminar' },
          placeholder: { en: 'Issuance amount, currency, payment periods, maturities, rate, placement method, parties involved, subscription classes, default terms, jurisdiction', es: 'Monto de la emisión, moneda, períodos de pago, vencimientos, tasa, método de colocación, actores intervinientes, clases de suscripción, condiciones por mora, jurisdicción' },
        },
        {
          key: 'informe_calificadora_riesgo', type: 'text',
          label: { en: 'Risk-rating agency report', es: 'Informe emitido por calificadora de riesgo' },
        },
        {
          key: 'balance_estados_contables', type: 'text',
          label: { en: 'Latest balance sheet & financial statements', es: 'Balance y Estados Contables del último ejercicio' },
        },
      ],
    },
    {
      key: 'guarantee',
      title: { en: '5. Performance guarantee (Annex Sec. X)', es: '5. Garantía de cumplimiento (Anexo, Sec. X)' },
      fields: [
        {
          key: 'garantia_requerida', type: 'select',
          label: { en: 'Guarantee form', es: 'Forma de la garantía' },
          options: [
            { value: 'fianza_bancaria', en: 'Bank guarantee (fianza bancaria)', es: 'Fianza bancaria' },
            { value: 'seguro_caucion', en: 'Surety bond (seguro de caución)', es: 'Seguro de caución' },
            { value: 'exenta_etiquetado_social', en: 'Exempt (CNV social/green/sustainable-labeled issuance)', es: 'Exenta (emisión con etiquetado social/verde/sustentable CNV)' },
          ],
        },
        {
          key: 'monto_garantia', type: 'text',
          label: { en: 'Guarantee amount', es: 'Monto de la garantía' },
          placeholder: { en: '10% of the approved project budget, unless exempt', es: '10% del monto presupuestado del proyecto aprobado, salvo exención' },
        },
      ],
    },
    {
      key: 'governance',
      title: { en: '6. Follow-up & audit', es: '6. Seguimiento y auditoría' },
      fields: [
        {
          key: 'contacto_enacom_seguimiento', type: 'text',
          label: { en: 'ENACOM follow-up contact', es: 'Contacto ENACOM de seguimiento' },
        },
        {
          key: 'mecanismos_auditoria_previstos', type: 'textarea',
          label: { en: 'Planned audit mechanisms', es: 'Mecanismos de auditoría previstos' },
        },
      ],
    },
  ],
  // Covers the rest of the Carpeta Administrativa's supporting
  // documentation (Annex Sec. VIII.1.1 — minutes of the last authorities
  // appointment, corporate bylaws and amendments, technical representative's
  // professional endorsement, power of attorney, latest CNC/ENACOM
  // informative filing, CUIT/ARCA registration) and any other detail of the
  // future ACUERDO DE SUSCRIPCIÓN DE INSTRUMENTOS DE DEUDA — narrative/
  // checklist content, better suited here than as dozens more inputs.
  notesField: {
    key: 'notas_adicionales',
    label: { en: 'Additional notes (remaining Carpeta Administrativa documentation, debt subscription agreement details, etc.)', es: 'Notas adicionales (resto de la documentación de la Carpeta Administrativa, detalles del acuerdo de suscripción de instrumentos de deuda, etc.)' },
  },
};

/* ENACOM's Resolución RESOL-2025-951-APN-ENACOM#JGM (4 July 2025) and its
   Anexo I approve a full "PROGRAMA RED MAYORISTA NEUTRAL" — unlike the
   Mercado de Capitales financing *line* above, this really is a Program in
   its own right (it has its own budget, its own recipients, its own
   evaluation criteria) and it maps almost entirely onto the single
   `wholesale_neutral_network` project type, whose template
   (WHOLESALE_NEUTRAL_NETWORK_TEMPLATE, defined earlier) already covers the
   technical design, deployment zone, open-access/interconnection,
   beneficiaries, eligible-expense and regulatory content from the Anexo in
   depth. Rather than re-ask all of that a second time, this Program-level
   template is deliberately narrow and complementary: postulante identity
   and the specific línea/convocatoria, explicit narrative alignment with
   each of the Anexo's 4 evaluation criteria (Sec. VII — nothing else asks
   for this directly), budget/co-financing (the Resolución's "modelo
   híbrido público-privado"), and compliance/audit. A submitter applying
   under this Program would typically fill in *both* this template and the
   wholesale_neutral_network project-type one — the "Fill using template"
   button for each shows independently on new-project.html. */
const WHOLESALE_NEUTRAL_NETWORK_PROGRAM_TEMPLATE = {
  title: { en: 'Red Mayorista Neutral — Program application template', es: 'Template de postulación — Programa Red Mayorista Neutral' },
  intro: {
    en: 'Based on ENACOM Resolución 951/2025 and its Annex — the “Red Mayorista Neutral” Program, financed by the Fondo del Servicio Universal. Complements (doesn’t replace) the technical “Neutral Wholesale Network” project-type template — use both. Fill in whatever you know; anything left blank is simply omitted from the generated description.',
    es: 'Basado en la Resolución ENACOM 951/2025 y su Anexo — el Programa “Red Mayorista Neutral”, financiado por el Fondo del Servicio Universal. Complementa (no reemplaza) el template técnico de proyecto tipo “Red Mayorista Neutral” — usá los dos. Completá lo que sepas; lo que dejes en blanco simplemente no aparece en la descripción generada.',
  },
  sections: [
    {
      key: 'general',
      title: { en: '0. Applicant & financing line', es: '0. Postulante y línea de financiamiento' },
      fields: [
        {
          key: 'postulante_razon_social_cuit', type: 'text',
          label: { en: 'Applicant name / corporate name & CUIT', es: 'Nombre del postulante / razón social y CUIT' },
        },
        {
          key: 'linea_o_convocatoria', type: 'text',
          label: { en: 'Specific financing line / call for proposals', es: 'Línea de financiamiento / convocatoria específica' },
          placeholder: { en: 'Name or number of the published línea, if known', es: 'Nombre o número de la línea publicada, si se conoce' },
        },
        {
          key: 'modalidad_postulacion', type: 'select',
          label: { en: 'Application modality', es: 'Modalidad de postulación' },
          options: [
            { value: 'convocatoria_publica', en: 'Public competitive call', es: 'Convocatoria pública y competitiva' },
            { value: 'proyecto_especifico_enacom', en: 'ENACOM-designed specific project', es: 'Proyecto específico diseñado por ENACOM' },
          ],
        },
      ],
    },
    {
      key: 'evaluation_criteria',
      title: { en: '1. Alignment with evaluation criteria (Annex Sec. VII)', es: '1. Alineación con los criterios de evaluación (Anexo, Sec. VII)' },
      fields: [
        {
          key: 'criterio_impacto_social_economico', type: 'textarea',
          label: { en: '1. Social & economic impact', es: '1. Impacto social y económico del proyecto' },
          placeholder: { en: 'Improvement in connectivity for underserved areas, contribution to productive/educational/health/safety activity, articulation with local/provincial policy', es: 'Mejora en conectividad de zonas desatendidas, contribución a actividad productiva/educativa/sanitaria/de seguridad, articulación con políticas locales/provinciales' },
        },
        {
          key: 'criterio_cantidad_usuarios_beneficiados', type: 'textarea',
          label: { en: '2. Number of users benefited', es: '2. Cantidad de usuarios beneficiados' },
          placeholder: { en: 'Volume and diversity of population reached, third-party service provision potential over the financed infrastructure, impact on end users/cooperatives/other operators', es: 'Volumen y diversidad de población alcanzada, potencial de prestación de servicios a terceros sobre la infraestructura financiada, impacto en usuarios finales/cooperativas/otros operadores' },
        },
        {
          key: 'criterio_viabilidad_tecnica_sostenibilidad', type: 'textarea',
          label: { en: '3. Technical viability & operational sustainability', es: '3. Viabilidad técnica y sostenibilidad operativa' },
          placeholder: { en: 'Network design quality, equipment fit for 5G/neutral-network objectives, O&M plan, technical experience of the applicant and/or associated vendors', es: 'Calidad del diseño de red, adecuación del equipamiento a los objetivos 5G/red neutral, plan de operación y mantenimiento, experiencia técnica del postulante y/o proveedores asociados' },
        },
        {
          key: 'criterio_neutralidad_interconexion', type: 'textarea',
          label: { en: '4. Neutrality & interconnection level', es: '4. Nivel de neutralidad e interconexión' },
          placeholder: { en: 'Open, multi-operator wholesale infrastructure, interconnection with REFEFO or other public/private networks, active/passive sharing schemes (RAN sharing), non-discriminatory access conditions', es: 'Infraestructura mayorista de uso abierto multioperador, interconexión con la REFEFO u otras redes públicas/privadas, esquemas de compartición activa/pasiva (RAN sharing), condiciones de acceso no discriminatorias' },
        },
      ],
    },
    {
      key: 'budget',
      title: { en: '2. Budget & co-financing', es: '2. Presupuesto y cofinanciamiento' },
      fields: [
        {
          key: 'monto_total_solicitado_fsu', type: 'text',
          label: { en: 'Total amount requested from the FSU', es: 'Monto total solicitado al FSU' },
        },
        {
          key: 'contraparte_cofinanciamiento_privado', type: 'text',
          label: { en: 'Private/operator co-financing (hybrid public-private model)', es: 'Cofinanciamiento privado / del operador (modelo híbrido público-privado)' },
        },
        {
          key: 'rubros_elegibles_priorizados', type: 'textarea',
          label: { en: 'Prioritized eligible expense items', es: 'Rubros elegibles priorizados' },
          placeholder: { en: 'Network equipment, distribution materials, CPE/FWA devices, transport interconnection equipment (incl. REFEFO)', es: 'Equipamiento de red, materiales de distribución, dispositivos CPE/FWA, equipamiento de interconexión a transporte (incl. REFEFO)' },
        },
      ],
    },
    {
      key: 'compliance',
      title: { en: '3. Compliance & follow-up', es: '3. Cumplimiento y seguimiento' },
      fields: [
        {
          key: 'mecanismos_auditoria_aceptados', type: 'textarea',
          label: { en: 'Accepted audit mechanisms', es: 'Mecanismos de auditoría aceptados' },
          placeholder: { en: 'Documentary verification, independent certifications, technical inspections (Annex Sec. X)', es: 'Verificación documental, certificaciones independientes, inspecciones técnicas (Anexo, Sec. X)' },
        },
        {
          key: 'contacto_enacom_seguimiento', type: 'text',
          label: { en: 'ENACOM follow-up contact', es: 'Contacto ENACOM de seguimiento' },
        },
      ],
    },
  ],
  // The Program's 36-month term (from publication in the Boletín Oficial or
  // until the budget is exhausted, whichever comes first — Anexo Sec. VIII)
  // is informational, not applicant data, so it isn't modeled as a field;
  // this is the place to note it or anything else from the Resolución/Anexo
  // not covered above.
  notesField: {
    key: 'notas_adicionales',
    label: { en: 'Additional notes (Program term, other Resolución/Anexo details, etc.)', es: 'Notas adicionales (vigencia del Programa, otros detalles de la Resolución/Anexo, etc.)' },
  },
};

/* ENACOM Resolución 1385/2025 and its Annex approve the "CRÉDITOS A TASA
   SUBSIDIADA" (TASU) financing line, under the same Programa
   "FINANCIAMIENTO Y APOYO A PROVEEDORES DE SERVICIOS DE TIC" (FATIC, Res.
   950/25) as CAPITAL_MARKETS_TEMPLATE above — structurally the same kind of
   thing: a financing *line* (not an infrastructure category), so it belongs
   here as a Program-level template rather than a new project_type. Under
   TASU, ENACOM subsidizes up to 15 points of the interest rate on credits
   that BCRA-authorized financial entities grant to TIC licensees, funded
   from the Fondo del Servicio Universal (FSU), to finance the operation,
   upgrade and/or expansion of TIC infrastructure networks (Annex Secs. I,
   IV, XI). Mirrors the same Carpeta Administrativa / Carpeta Técnica /
   Carpeta Económica structure required by Art. 20 of the RGSU, plus the
   credit-specific terms (adherent financial entity, subsidized points,
   term up to 6 years) and the 1%-of-project performance guarantee (Sec.
   XIV) — unlike Mercado de Capitales, TASU has no guarantee-exemption
   case. */
const TASU_TEMPLATE = {
  title: { en: 'Subsidized Rate Credit (TASU) — application template', es: 'Template de aplicación — Línea de Financiamiento Créditos a Tasa Subsidiada (TASU)' },
  intro: {
    en: 'Based on ENACOM Resolución 1385/2025 and its Annex — the “Créditos a Tasa Subsidiada” financing line under the Programa FATIC (Res. 950/25): the Fondo del Servicio Universal subsidizes up to 15 points of the interest rate on credits granted by BCRA-authorized financial entities to TIC licensees, to fund the operation, upgrade and/or expansion of TIC infrastructure networks. Fill in whatever you know; anything left blank is simply omitted from the generated description.',
    es: 'Basado en la Resolución ENACOM 1385/2025 y su Anexo — la línea de financiamiento “Créditos a Tasa Subsidiada” en el marco del Programa FATIC (Res. 950/25): el Fondo del Servicio Universal subsidia hasta 15 puntos de la tasa de interés de créditos otorgados por entidades financieras autorizadas por el BCRA a licenciatarios TIC, para financiar la operación, actualización y/o expansión de redes de infraestructura TIC. Completá lo que sepas; lo que dejes en blanco simplemente no aparece en la descripción generada.',
  },
  sections: [
    {
      key: 'general',
      title: { en: '0. Applicant data & eligibility (Carpeta Administrativa)', es: '0. Datos del solicitante y elegibilidad (Carpeta Administrativa)' },
      fields: [
        {
          key: 'licenciatario_razon_social', type: 'text',
          label: { en: 'Licensee name / corporate name', es: 'Nombre del licenciatario / razón social' },
        },
        {
          key: 'licenciatario_cuit', type: 'text',
          label: { en: 'CUIT', es: 'CUIT' },
        },
        {
          key: 'licencia_tic_resolucion', type: 'text',
          label: { en: 'TIC license / registration Resolution number', es: 'Número de Resolución de Licencia TIC y/o registros' },
        },
        {
          key: 'antiguedad_prestacion_servicio', type: 'select',
          label: { en: 'Track record providing the service', es: 'Antigüedad de prestación efectiva del servicio' },
          options: [
            { value: 'dos_anios_o_mas', en: '2 years or more (eligibility requirement)', es: '2 años o más (requisito de elegibilidad)' },
            { value: 'menos_dos_anios', en: 'Less than 2 years', es: 'Menos de 2 años' },
          ],
        },
        {
          key: 'sector_actividad_excluido', type: 'select',
          label: { en: 'Belongs to an excluded activity sector', es: 'Pertenece a un sector de actividad excluido' },
          options: [
            { value: 'no', en: 'No (eligible)', es: 'No (elegible)' },
            { value: 'si', en: 'Yes — financial intermediation, insurance, or legal/accounting/real-estate professional services (excluded)', es: 'Sí — intermediación financiera, seguros, o servicios profesionales jurídicos/contables/inmobiliarios (excluido)' },
          ],
        },
        {
          key: 'situacion_concurso_inhabilitacion_bcra', type: 'select',
          label: { en: 'Inhibited, disqualified, bankrupt, or BCRA-disqualified status', es: 'Situación de inhibición, inhabilitación, quiebra o inhabilitación BCRA' },
          options: [
            { value: 'sin_impedimentos', en: 'No impediments (eligible)', es: 'Sin impedimentos (elegible)' },
            { value: 'con_impedimentos', en: 'Has one or more of these impediments (excluded)', es: 'Registra alguno de estos impedimentos (excluido)' },
          ],
        },
        {
          key: 'sin_deudas_enacom_arca', type: 'select',
          label: { en: 'No outstanding debts with ENACOM or ARCA', es: 'Sin deudas exigibles con ENACOM ni con ARCA' },
          options: [
            { value: 'si', en: 'Confirmed', es: 'Confirmado' },
            { value: 'no', en: 'Has outstanding debts', es: 'Tiene deudas exigibles' },
          ],
        },
      ],
    },
    {
      key: 'scope',
      title: { en: '1. Eligible project (Annex Sec. V)', es: '1. Proyecto elegible (Anexo, Sec. V)' },
      fields: [
        {
          key: 'orientacion_proyecto', type: 'select',
          label: { en: 'Project orientation', es: 'Orientación del proyecto' },
          options: [
            { value: 'operacion', en: 'Network operation', es: 'Operación de red' },
            { value: 'actualizacion', en: 'Network upgrade', es: 'Actualización de red' },
            { value: 'expansion', en: 'Network expansion', es: 'Expansión de red' },
            { value: 'combinacion', en: 'Combination of the above', es: 'Combinación de las anteriores' },
          ],
        },
        {
          key: 'items_excluidos_verificados', type: 'select',
          label: { en: 'Confirms no excluded items are financed (staff/professional-service fees, existing financial-contract obligations)', es: 'Confirma que no se financian ítems excluidos (retribución de personal/servicios profesionales, obligaciones de contratos financieros vigentes)' },
          options: [
            { value: 'si', en: 'Confirmed', es: 'Confirmado' },
            { value: 'no', en: 'Not yet confirmed', es: 'Aún no confirmado' },
          ],
        },
        {
          key: 'descripcion_objetivo', type: 'textarea',
          label: { en: 'Objective & description', es: 'Objetivo y descripción' },
        },
      ],
    },
    {
      key: 'technical',
      title: { en: '2. Technical folder (Carpeta Técnica)', es: '2. Carpeta Técnica' },
      fields: [
        {
          key: 'etapas_proyecto', type: 'textarea',
          label: { en: 'Project stages', es: 'Etapas del proyecto' },
        },
        {
          key: 'estado_red_actual', type: 'textarea',
          label: { en: 'Current network status', es: 'Estado de la red actual' },
        },
        {
          key: 'caracteristicas_zona', type: 'textarea',
          label: { en: 'Zone characteristics', es: 'Características de la zona' },
          placeholder: { en: 'Geographic, socioeconomic or infrastructure peculiarities that may influence the deployment', es: 'Peculiaridades geográficas, socioeconómicas o de infraestructura que puedan influir en el despliegue' },
        },
        {
          key: 'caracteristicas_red_proyectada', type: 'textarea',
          label: { en: 'Projected network characteristics & technical quality', es: 'Características de la red proyectada y calidad técnica de la propuesta' },
        },
        {
          key: 'calidad_servicio_proyectada', type: 'text',
          label: { en: 'Projected service quality', es: 'Calidad de servicio proyectada' },
        },
        {
          key: 'equipamiento_adquirir', type: 'textarea',
          label: { en: 'Equipment to be acquired (with technical spec sheets)', es: 'Equipamiento a adquirir (con hojas de especificaciones técnicas)' },
        },
        {
          key: 'mapas_diagramas_despliegue', type: 'text',
          label: { en: 'Deployment/coverage maps & block diagrams', es: 'Mapas de despliegue/cobertura y diagramas en bloques' },
          placeholder: { en: 'Attach separately — deployment map for wholesale projects, coverage map for retail', es: 'Adjuntar por separado — mapa de despliegue para proyectos mayoristas, de cobertura para minoristas' },
        },
        {
          key: 'hogares_comercios_establecimientos_beneficiados', type: 'text',
          label: { en: 'Households, businesses & public establishments potentially benefited', es: 'Cantidad de hogares, comercios y establecimientos públicos potencialmente beneficiados' },
        },
        {
          key: 'monto_total_requerido', type: 'text',
          label: { en: 'Total amount required for execution', es: 'Monto total requerido para la ejecución' },
        },
        {
          key: 'composicion_financiacion', type: 'textarea',
          label: { en: 'Financing composition', es: 'Composición de la financiación total' },
        },
      ],
    },
    {
      key: 'economic',
      title: { en: '3. Economic folder (Carpeta Económica)', es: '3. Carpeta Económica' },
      fields: [
        {
          key: 'balance_estados_contables', type: 'text',
          label: { en: 'Latest balance sheet & financial statements (with external auditor report)', es: 'Balance y Estados Contables del último ejercicio (con informe de auditor externo)' },
        },
      ],
    },
    {
      key: 'credit_terms',
      title: { en: '4. Credit line terms (Annex Secs. IV, X, XI)', es: '4. Condiciones de la Línea de Crédito (Anexo, Secs. IV, X, XI)' },
      fields: [
        {
          key: 'entidad_financiera_adherente', type: 'text',
          label: { en: 'Adherent financial entity (BCRA-authorized)', es: 'Entidad financiera adherente (autorizada por el BCRA)' },
        },
        {
          key: 'monto_credito_solicitado', type: 'text',
          label: { en: 'Requested credit amount', es: 'Monto de crédito solicitado' },
        },
        {
          key: 'moneda_credito', type: 'text',
          label: { en: 'Credit currency', es: 'Moneda del crédito' },
        },
        {
          key: 'plazo_credito', type: 'select',
          label: { en: 'Credit term', es: 'Plazo del crédito' },
          options: [
            { value: 'hasta_2_anios', en: 'Up to 2 years', es: 'Hasta 2 años' },
            { value: '3_a_4_anios', en: '3 to 4 years', es: '3 a 4 años' },
            { value: '5_a_6_anios', en: '5 to 6 years (maximum)', es: '5 a 6 años (máximo)' },
          ],
        },
        {
          key: 'puntos_subsidio_tasa_solicitados', type: 'text',
          label: { en: 'Interest-rate subsidy points requested', es: 'Puntos de subsidio de tasa solicitados' },
          placeholder: { en: 'Up to 15 percentage points, subsidized by ENACOM with FSU funds', es: 'Hasta 15 puntos porcentuales, subsidiados por ENACOM con fondos del FSU' },
        },
        {
          key: 'tasa_interes_referencia_entidad', type: 'text',
          label: { en: 'Reference interest rate offered by the entity (pre-subsidy)', es: 'Tasa de interés de referencia ofrecida por la entidad (antes del subsidio)' },
        },
      ],
    },
    {
      key: 'guarantee',
      title: { en: '5. Performance guarantee (Annex Sec. XIV)', es: '5. Garantía de cumplimiento (Anexo, Sec. XIV)' },
      fields: [
        {
          key: 'forma_garantia', type: 'select',
          label: { en: 'Guarantee form', es: 'Forma de la garantía' },
          options: [
            { value: 'fianza_bancaria', en: 'Bank guarantee (fianza bancaria)', es: 'Fianza bancaria' },
            { value: 'seguro_caucion', en: 'Surety bond (seguro de caución)', es: 'Seguro de caución' },
          ],
        },
        {
          key: 'monto_garantia', type: 'text',
          label: { en: 'Guarantee amount', es: 'Monto de la garantía' },
          placeholder: { en: '1% of the total budgeted amount of the approved project', es: '1% del monto total presupuestado para el proyecto aprobado' },
        },
      ],
    },
    {
      key: 'governance',
      title: { en: '6. Follow-up & audit (Annex Secs. XV, XVI)', es: '6. Seguimiento y auditoría (Anexo, Secs. XV, XVI)' },
      fields: [
        {
          key: 'contacto_enacom_seguimiento', type: 'text',
          label: { en: 'ENACOM follow-up contact', es: 'Contacto ENACOM de seguimiento' },
        },
        {
          key: 'mecanismos_auditoria_previstos', type: 'textarea',
          label: { en: 'Planned audit mechanisms', es: 'Mecanismos de auditoría previstos' },
        },
      ],
    },
  ],
  // Covers the remaining Carpeta Administrativa supporting documentation
  // (Annex Sec. VII.1.1 — minutes of the last authorities appointment,
  // corporate bylaws and amendments, technical representative's
  // professional endorsement, power of attorney, latest CNC/ENACOM
  // informative filing, CUIT/ARCA registration), the single-active-credit
  // rule (a Destinatario may only hold one TASU credit at a time, though
  // this doesn't bar postulating under other Líneas/Programas), and the
  // mora/cese-de-subsidio conditions (Sec. XII) that aren't modeled as
  // fields since they describe post-award servicing, not the application.
  notesField: {
    key: 'notas_adicionales',
    label: { en: 'Additional notes (remaining Carpeta Administrativa documentation, mora/subsidy-suspension conditions acknowledged, etc.)', es: 'Notas adicionales (resto de la documentación de la Carpeta Administrativa, condiciones de mora/cese de subsidio reconocidas, etc.)' },
  },
};

/* ENACOM Resolución 950/2025 and its Anexo approve the base Programa
   "FINANCIAMIENTO Y APOYO A PROVEEDORES DE SERVICIOS DE TIC" (FATIC) —
   the same parent Program as CAPITAL_MARKETS_TEMPLATE and TASU_TEMPLATE
   above, both of which correspond to specific approved Líneas de
   Financiamiento (Mercado de Capitales, Créditos a Tasa Subsidiada). This
   template instead covers the Program at its general level: the Carpeta
   Administrativa eligibility shared by every línea (Sec. V/VI of the
   Anexo — MiPyME/Cooperativa status, 2-year track record, no debts), plus
   the third línea the Anexo describes but that hasn't been formalized by
   its own dedicated Resolución yet — "Provisión Directa o Indirecta de
   Equipamiento Tecnológico" (Anexo Sec. IV.1.3) — and the scoring factors
   (Sec. VI.1) ENACOM uses to weigh any of the three líneas. A submitter
   who already knows they're applying under Mercado de Capitales or TASU
   should use those dedicated templates instead/in addition; this one is
   for the Equipment línea or for a general FATIC application before a
   specific línea is chosen. */
const FATIC_GENERAL_TEMPLATE = {
  title: { en: 'FATIC Program — general application & Equipment Provision', es: 'Programa FATIC — postulación general y Provisión de Equipamiento' },
  intro: {
    en: 'Based on ENACOM Resolución 950/2025 and its Annex — the base Programa “Financiamiento y Apoyo a Proveedores de Servicios de TIC” (FATIC), which funds Créditos a Tasa Subsidiada, Participación en Instrumentos de Deuda del Mercado de Capitales, and Provisión Directa o Indirecta de Equipamiento Tecnológico. Use this template for the Equipment línea, or as a general FATIC application before a specific línea is defined — use the dedicated Mercado de Capitales / TASU templates instead if you already know which of those two applies. Fill in whatever you know; anything left blank is simply omitted from the generated description.',
    es: 'Basado en la Resolución ENACOM 950/2025 y su Anexo — el Programa base “Financiamiento y Apoyo a Proveedores de Servicios de TIC” (FATIC), que financia Créditos a Tasa Subsidiada, Participación en Instrumentos de Deuda del Mercado de Capitales, y Provisión Directa o Indirecta de Equipamiento Tecnológico. Usá este template para la línea de Equipamiento, o como postulación general al FATIC antes de definir la línea específica — si ya sabés que aplicás a Mercado de Capitales o TASU, usá esos templates dedicados. Completá lo que sepas; lo que dejes en blanco simplemente no aparece en la descripción generada.',
  },
  sections: [
    {
      key: 'general',
      title: { en: '0. Applicant data & eligibility (Carpeta Administrativa)', es: '0. Datos del solicitante y elegibilidad (Carpeta Administrativa)' },
      fields: [
        {
          key: 'destinatario_razon_social', type: 'text',
          label: { en: 'Applicant name / corporate name', es: 'Nombre del destinatario / razón social' },
        },
        {
          key: 'destinatario_cuit', type: 'text',
          label: { en: 'CUIT', es: 'CUIT' },
        },
        {
          key: 'tipo_destinatario', type: 'select',
          label: { en: 'Applicant type', es: 'Tipo de destinatario' },
          options: [
            { value: 'mipyme', en: 'Micro, Small or Medium Enterprise (MiPyME)', es: 'Micro, Pequeña o Mediana Empresa (MiPyME)' },
            { value: 'cooperativa', en: 'Cooperative', es: 'Cooperativa' },
          ],
        },
        {
          key: 'licencia_registro_resolucion', type: 'text',
          label: { en: 'TIC license / registration Resolution number', es: 'Número de Resolución de Licencia TIC y/o registros' },
        },
        {
          key: 'antiguedad_prestacion_servicio', type: 'select',
          label: { en: 'Track record providing the service', es: 'Antigüedad de prestación efectiva del servicio' },
          options: [
            { value: 'dos_anios_o_mas', en: '2 years or more (eligibility requirement)', es: '2 años o más (requisito de elegibilidad)' },
            { value: 'menos_dos_anios', en: 'Less than 2 years', es: 'Menos de 2 años' },
          ],
        },
        {
          key: 'sin_deudas_enacom_estado', type: 'select',
          label: { en: 'No outstanding debts with ENACOM or the National State', es: 'Sin deudas exigibles con ENACOM ni con el Estado Nacional' },
          options: [
            { value: 'si', en: 'Confirmed', es: 'Confirmado' },
            { value: 'no', en: 'Has outstanding debts', es: 'Tiene deudas exigibles' },
          ],
        },
      ],
    },
    {
      key: 'scope',
      title: { en: '1. Financing línea', es: '1. Línea de financiamiento' },
      fields: [
        {
          key: 'linea_financiamiento_seleccionada', type: 'select',
          label: { en: 'Selected financing línea', es: 'Línea de financiamiento seleccionada' },
          options: [
            { value: 'equipamiento_tecnologico', en: 'Direct/indirect Equipment Provision (this template)', es: 'Provisión Directa o Indirecta de Equipamiento Tecnológico (este template)' },
            { value: 'tasa_subsidiada', en: 'Subsidized Rate Credit — TASU (use dedicated template)', es: 'Créditos a Tasa Subsidiada — TASU (usar template dedicado)' },
            { value: 'mercado_capitales', en: 'Capital Markets Debt Instruments (use dedicated template)', es: 'Instrumentos de Deuda del Mercado de Capitales (usar template dedicado)' },
            { value: 'a_definir_convocatoria', en: 'Not yet defined — general FATIC application', es: 'Aún no definida — postulación general al FATIC' },
          ],
        },
        {
          key: 'descripcion_objetivo_general', type: 'textarea',
          label: { en: 'Objective & description', es: 'Objetivo y descripción' },
        },
      ],
    },
    {
      key: 'equipment',
      title: { en: '2. Equipment Provision línea (Annex Sec. IV.1.3)', es: '2. Línea de Provisión de Equipamiento Tecnológico (Anexo, Sec. IV.1.3)' },
      fields: [
        {
          key: 'tipo_equipamiento_solicitado', type: 'textarea',
          label: { en: 'Type of equipment requested', es: 'Tipo de equipamiento solicitado' },
        },
        {
          key: 'cantidad_estimada_unidades', type: 'text',
          label: { en: 'Estimated quantity of units', es: 'Cantidad estimada de unidades' },
        },
        {
          key: 'zona_instalacion_destino', type: 'text',
          label: { en: 'Installation zone / destination', es: 'Zona de instalación / destino' },
        },
        {
          key: 'objetivo_modernizacion_extension', type: 'select',
          label: { en: 'Equipment objective', es: 'Objetivo del equipamiento' },
          options: [
            { value: 'modernizar_infraestructura', en: 'Modernize already-deployed infrastructure', es: 'Modernizar infraestructura ya desplegada' },
            { value: 'extender_zona_sin_cobertura', en: 'Extend service to uncovered areas', es: 'Extender servicios a zonas sin cobertura' },
            { value: 'instalacion_nuevos_accesos', en: 'Enable installation of new user accesses', es: 'Facilitar la instalación de accesos de nuevos usuarios' },
          ],
        },
        {
          key: 'contraprestaciones_propuestas', type: 'textarea',
          label: { en: 'Proposed counter-performance', es: 'Contraprestaciones propuestas' },
          placeholder: { en: 'Deployment commitments with deadlines, affordable plans/pricing for end users, service provision in specific zones, sharing, etc.', es: 'Compromisos de despliegue en plazos determinados, planes y precios accesibles para usuarios finales, prestación de servicios en zonas específicas, compartición, etc.' },
        },
      ],
    },
    {
      key: 'scoring',
      title: { en: '3. Scoring factors (Annex Sec. VI.1)', es: '3. Factores de scoring (Anexo, Sec. VI.1)' },
      fields: [
        {
          key: 'cantidad_usuarios_potenciales_beneficiados', type: 'text',
          label: { en: 'Potential users to be benefited', es: 'Cantidad de usuarios potenciales a beneficiar' },
        },
        {
          key: 'tipo_tecnologia_red', type: 'text',
          label: { en: 'Network type & technology to deploy or upgrade', es: 'Tipo y tecnología de red a desplegar o mejorar' },
        },
        {
          key: 'caracteristicas_zona_geografica', type: 'textarea',
          label: { en: 'Project-specific & geographic-zone characteristics', es: 'Características específicas del proyecto y su ubicación geográfica' },
          placeholder: { en: 'Zones with lower coverage are prioritized', es: 'Se priorizan zonas con menor cobertura' },
        },
        {
          key: 'garantias_ofrecidas', type: 'text',
          label: { en: 'Guarantees offered', es: 'Garantías ofrecidas' },
        },
      ],
    },
    {
      key: 'governance',
      title: { en: '4. Follow-up & audit', es: '4. Seguimiento y auditoría' },
      fields: [
        {
          key: 'contacto_enacom_seguimiento', type: 'text',
          label: { en: 'ENACOM follow-up contact', es: 'Contacto ENACOM de seguimiento' },
        },
        {
          key: 'mecanismos_auditoria_previstos', type: 'textarea',
          label: { en: 'Planned audit mechanisms', es: 'Mecanismos de auditoría previstos' },
        },
      ],
    },
  ],
  // The Program's 36-month term (from Boletín Oficial publication or until
  // the $40.000.000.000 budget is exhausted, whichever comes first — Sec.
  // VII) and the possibility of new líneas being created in the future
  // (Sec. IV.2) are informational rather than applicant data.
  notesField: {
    key: 'notas_adicionales',
    label: { en: 'Additional notes (Program term, future líneas, other Resolución/Anexo details, etc.)', es: 'Notas adicionales (vigencia del Programa, futuras líneas, otros detalles de la Resolución/Anexo, etc.)' },
  },
};

/* ENACOM Resolución 449/2021 approved the Programa "ASISTENCIA A
   PRESTADORES DE SERVICIOS TIC ANTE EMERGENCIAS Y CATÁSTROFES", most
   recently updated/extended by Resolución 323/2025 (new Anexo IF-2025-
   16522367-APN-DNFYD#ENACOM, $2.500.000.000 budget, up to $150.000.000
   ANR per project). Fully independent of the FATIC Program above — its
   own budget, destinatarios, and mechanics — so, like Red Mayorista
   Neutral and TASU, it's modeled as a Program-level template. Field
   labels for the Carpeta Administrativa and Carpeta Técnica sections are
   taken directly from ENACOM's own fillable forms for this Program
   (carpeta-administrativa.pdf / carpeta-tecnica.pdf), so the guided form
   here mirrors exactly what TAD will ask for; the Plan de Inversiones
   (Sec. 10.2.3) is summarized rather than itemized — it's an Excel
   workbook (plan-de-inversiones--pi-.xlsx) meant to be filled and
   attached separately, listing every budgeted item with its type
   (Financiable/No financiable) and currency (ARS/USD). */
const EMERGENCIAS_CATASTROFES_TEMPLATE = {
  title: { en: 'Assistance to TIC Providers facing Emergencies & Disasters — application template', es: 'Template de aplicación — Asistencia a Prestadores de Servicios TIC ante Emergencias y Catástrofes' },
  intro: {
    en: 'Based on ENACOM Resolución 449/2021 (updated by Resolución 323/2025) — the Programa “Asistencia a Prestadores de Servicios TIC ante Emergencias y Catástrofes”: up to 100% of financiable investments as a non-reimbursable contribution (ANR), up to $150,000,000 per project, to replace TIC network infrastructure damaged by a declared emergency or disaster. Field labels mirror ENACOM’s own Carpeta Administrativa / Carpeta Técnica forms for this Program. Remember to attach the Plan de Inversiones (PI) spreadsheet separately, itemizing every budgeted quote. Fill in whatever you know; anything left blank is simply omitted from the generated description.',
    es: 'Basado en la Resolución ENACOM 449/2021 (actualizada por la Resolución 323/2025) — el Programa “Asistencia a Prestadores de Servicios TIC ante Emergencias y Catástrofes”: hasta el 100% de las inversiones financiables como Aporte No Reembolsable (ANR), hasta $150.000.000 por proyecto, para reponer infraestructura de red TIC afectada por una emergencia o catástrofe declarada. Las etiquetas de los campos siguen los propios formularios de Carpeta Administrativa / Carpeta Técnica de ENACOM para este Programa. Recordá adjuntar por separado la planilla de Plan de Inversiones (PI), detallando cada presupuesto ítem por ítem. Completá lo que sepas; lo que dejes en blanco simplemente no aparece en la descripción generada.',
  },
  sections: [
    {
      key: 'general',
      title: { en: '0. General licensee/applicant data (Carpeta Administrativa)', es: '0. Datos generales del licenciatario/destinatario (Carpeta Administrativa)' },
      fields: [
        {
          key: 'nombre_destinatario', type: 'text',
          label: { en: 'Name', es: 'Nombre' },
        },
        {
          key: 'cuit', type: 'text',
          label: { en: 'CUIT', es: 'CUIT' },
        },
        {
          key: 'numero_resolucion_licencia', type: 'text',
          label: { en: 'Resolution number (TIC service license and/or registrations)', es: 'N° de Resolución (de su Licencia de Servicios de TIC y/o registros)' },
        },
        {
          key: 'telefono_fijo', type: 'text',
          label: { en: 'Landline phone', es: 'Teléfono fijo' },
        },
        {
          key: 'telefono_celular', type: 'text',
          label: { en: 'Cell phone', es: 'Teléfono celular' },
        },
        {
          key: 'correo_electronico_1', type: 'text',
          label: { en: 'Email address 1', es: 'Correo electrónico 1' },
        },
        {
          key: 'correo_electronico_2', type: 'text',
          label: { en: 'Email address 2', es: 'Correo electrónico 2' },
        },
        {
          key: 'tipo_solicitante', type: 'select',
          label: { en: 'Applicant type', es: 'Tipo de solicitante' },
          options: [
            { value: 'persona_humana', en: 'Individual (not registered under Monotributo/ARCA)', es: 'Persona humana (no inscripta en Monotributo/ARCA)' },
            { value: 'persona_juridica_2_anios_o_mas', en: 'Legal entity, 2+ years old', es: 'Persona jurídica, 2 años o más de antigüedad' },
            { value: 'persona_juridica_menos_2_anios', en: 'Legal entity, less than 2 years old', es: 'Persona jurídica, menos de 2 años de antigüedad' },
          ],
        },
        {
          key: 'declaracion_emergencia_catastrofe', type: 'text',
          label: { en: 'Emergency/disaster declaration (issuing authority & reference)', es: 'Declaración de Emergencia o Catástrofe (autoridad emisora y referencia)' },
          placeholder: { en: 'National, provincial or municipal authority that declared the emergency/disaster', es: 'Autoridad Nacional, Provincial o Municipal que declaró la emergencia/catástrofe' },
        },
      ],
    },
    {
      key: 'technical',
      title: { en: '1. Project descriptive memo (Carpeta Técnica)', es: '1. Memoria Descriptiva del Proyecto (Carpeta Técnica)' },
      fields: [
        {
          key: 'objetivo', type: 'textarea',
          label: { en: 'Objective', es: 'Objetivo' },
        },
        {
          key: 'descripcion_proyecto', type: 'textarea',
          label: { en: 'Project description', es: 'Descripción del Proyecto' },
        },
        {
          key: 'infraestructura_red_existente', type: 'textarea',
          label: { en: 'Existing network infrastructure at the time of the events that caused the disaster', es: 'Infraestructura de red existente al momento de los eventos que originaron la catástrofe' },
        },
        {
          key: 'descripcion_infraestructura_afectada', type: 'textarea',
          label: { en: 'Description of affected infrastructure', es: 'Descripción de la infraestructura afectada' },
          placeholder: { en: 'Detail of all affected elements and the reason replacement is needed', es: 'Detalle de todos los elementos afectados y la razón de la necesidad de reemplazo' },
        },
        {
          key: 'mapa_area_geografica_afectada', type: 'text',
          label: { en: 'Map of the affected geographic area', es: 'Mapa del área geográfica afectada' },
          placeholder: { en: 'Attach separately in TAD as “Presentación a Agregar”', es: 'Adjuntar por separado en TAD como “Presentación a Agregar”' },
        },
        {
          key: 'cantidad_usuarios_servicio_afectados', type: 'text',
          label: { en: 'Number of affected service users', es: 'Cantidad de usuarios del servicio afectados' },
        },
        {
          key: 'cronograma_trabajos', type: 'textarea',
          label: { en: 'Work schedule, incl. when the network will be operational again', es: 'Cronograma de trabajos, incluido el plazo en el que la red se encontrará operativa' },
        },
        {
          key: 'equipamiento_adquirir', type: 'textarea',
          label: { en: 'Equipment to be acquired (with manufacturer part numbers / vendor product codes)', es: 'Equipamiento a adquirir (con número de parte del fabricante / código de producto del proveedor)' },
        },
      ],
    },
    {
      key: 'economic',
      title: { en: '2. Economic folder & Plan de Inversiones (Sec. 10.2.3)', es: '2. Carpeta Económica y Plan de Inversiones (Sec. 10.2.3)' },
      fields: [
        {
          key: 'total_presupuestado_ars', type: 'text',
          label: { en: 'Total budgeted amount, ARS (excl. VAT)', es: 'Total presupuestado en pesos (sin IVA)' },
        },
        {
          key: 'total_presupuestado_usd', type: 'text',
          label: { en: 'Total budgeted amount, USD (excl. VAT)', es: 'Total presupuestado en dólares (sin IVA)' },
        },
        {
          key: 'total_gastos_no_financiables', type: 'text',
          label: { en: 'Total non-financiable expenses (ARS/USD)', es: 'Total de gastos no financiables presupuestados (pesos/dólares)' },
        },
        {
          key: 'estados_contables_certificacion_ingresos', type: 'text',
          label: { en: 'Financial statements (legal entities) or income certification, last 24 months (individuals)', es: 'Estados contables (personas jurídicas) o certificación de ingresos de los últimos 24 meses (personas humanas)' },
        },
        {
          key: 'patrimonio_neto_limite_2x', type: 'select',
          label: { en: 'Total investment within 2x net worth limit (individuals & entities <2 yrs old)', es: 'Inversión total dentro del límite de 2x el Patrimonio Neto (personas humanas y sociedades <2 años)' },
          options: [
            { value: 'no_aplica', en: 'Not applicable (entity 2+ years old)', es: 'No aplica (persona jurídica con 2 años o más)' },
            { value: 'si_cumple', en: 'Confirmed within limit', es: 'Confirmado, dentro del límite' },
          ],
        },
      ],
    },
    {
      key: 'financing',
      title: { en: '3. Requested ANR financing (Sec. 6)', es: '3. Financiamiento ANR solicitado (Sec. 6)' },
      fields: [
        {
          key: 'monto_anr_solicitado', type: 'text',
          label: { en: 'Requested ANR amount', es: 'Monto de ANR solicitado' },
          placeholder: { en: 'Up to 100% of financiable investments, capped at $150,000,000 per project', es: 'Hasta el 100% de las inversiones financiables, con un tope de $150.000.000 por proyecto' },
        },
        {
          key: 'esquema_anticipo_desembolso', type: 'select',
          label: { en: 'Disbursement scheme', es: 'Esquema de desembolso' },
          options: [
            { value: 'anticipo_30_mas_final', en: '30% advance + final disbursement after advance is accounted for', es: '30% de anticipo + desembolso final tras la rendición del anticipo' },
          ],
        },
      ],
    },
    {
      key: 'guarantee',
      title: { en: '4. Performance guarantee (Sec. 7)', es: '4. Garantía de cumplimiento (Sec. 7)' },
      fields: [
        {
          key: 'forma_garantia', type: 'select',
          label: { en: 'Guarantee form', es: 'Forma de la garantía' },
          options: [
            { value: 'fianza_bancaria', en: 'Bank guarantee (fianza bancaria)', es: 'Fianza bancaria' },
            { value: 'seguro_caucion', en: 'Surety bond (seguro de caución)', es: 'Seguro de caución' },
          ],
        },
        {
          key: 'monto_garantia', type: 'text',
          label: { en: 'Guarantee amount', es: 'Monto de la garantía' },
          placeholder: { en: '30% of the approved ANR amount', es: '30% del monto de ANR aprobado' },
        },
      ],
    },
    {
      key: 'governance',
      title: { en: '5. Follow-up, audit & closing (Secs. 17-20)', es: '5. Seguimiento, auditoría y cierre (Secs. 17-20)' },
      fields: [
        {
          key: 'contacto_enacom_seguimiento', type: 'text',
          label: { en: 'ENACOM follow-up contact', es: 'Contacto ENACOM de seguimiento' },
        },
        {
          key: 'mecanismos_auditoria_previstos', type: 'textarea',
          label: { en: 'Planned audit mechanisms', es: 'Mecanismos de auditoría previstos' },
        },
      ],
    },
  ],
  // Covers remaining Carpeta Administrativa items from Sec. 10.2.1 not
  // captured above (proof of damage, sworn statement of no insurance
  // coverage for this kind of event, technical representative's
  // professional endorsement, ENACOM debt-free certificate, latest CNC
  // 2220/12 filing, and — depending on applicant type — DNI/criminal
  // record certificate for individuals or bylaws/latest authorities
  // appointment minutes for legal entities), plus the exclusions (Sec.
  // 5.2 — no staff retribution, professional-service fees, or
  // vehicles/machinery financed).
  notesField: {
    key: 'notas_adicionales',
    label: { en: 'Additional notes (remaining Carpeta Administrativa documentation, exclusions acknowledged, etc.)', es: 'Notas adicionales (resto de la documentación de la Carpeta Administrativa, exclusiones reconocidas, etc.)' },
  },
};

/* ENACOM Resolución 1072/2024 approved the Programa "CONECTIVIDAD DE
   INTERÉS PÚBLICO" (C.I.P.) — funded by the Fondo Fiduciario del Servicio
   Universal, distinct from and not a substitute/complement for any other
   ENACOM program. Unlike the financing-line templates above, its
   destinatarios are government bodies (national/provincial/municipal) or
   ENACOM itself, applying on behalf of a sectoral plan/project/program
   (education, health, safety, etc.) that needs TIC services as an input —
   not TIC licensees seeking to fund their own network. Modeled as a
   Program-level template since it isn't tied to a single infrastructure
   project_type (it can fund Conectividad, Pisos Tecnológicos, or
   Material/Equipamiento TIC alike — Anexo Sec. IV). */
const CIP_TEMPLATE = {
  title: { en: 'Public Interest Connectivity (C.I.P.) — application template', es: 'Template de aplicación — Programa Conectividad de Interés Público (C.I.P.)' },
  intro: {
    en: 'Based on ENACOM Resolución 1072/2024 — the Programa “Conectividad de Interés Público” (C.I.P.): enables TIC services (connectivity, network “pisos tecnológicos”, or equipment) as an input to education, health, safety or other sectoral plans/projects run by national, provincial or municipal government bodies, or by ENACOM itself. Fill in whatever you know; anything left blank is simply omitted from the generated description.',
    es: 'Basado en la Resolución ENACOM 1072/2024 — el Programa “Conectividad de Interés Público” (C.I.P.): posibilita el uso de Servicios de TIC (conectividad, “pisos tecnológicos” de red, o equipamiento) como insumo de planes/proyectos sectoriales de educación, salud, seguridad u otros, llevados adelante por organismos de gobierno nacional, provincial o municipal, o por el propio ENACOM. Completá lo que sepas; lo que dejes en blanco simplemente no aparece en la descripción generada.',
  },
  sections: [
    {
      key: 'general',
      title: { en: '0. Applicant & sectoral plan (Annex Sec. III)', es: '0. Solicitante y plan sectorial (Anexo, Sec. III)' },
      fields: [
        {
          key: 'organismo_solicitante', type: 'text',
          label: { en: 'Requesting government body / organization', es: 'Organismo / entidad solicitante' },
        },
        {
          key: 'nivel_gobierno', type: 'select',
          label: { en: 'Government level', es: 'Nivel de gobierno' },
          options: [
            { value: 'nacional', en: 'National', es: 'Nacional' },
            { value: 'provincial', en: 'Provincial', es: 'Provincial' },
            { value: 'municipal', en: 'Municipal', es: 'Municipal' },
            { value: 'iniciativa_enacom', en: 'ENACOM-driven initiative', es: 'Iniciativa del propio ENACOM' },
          ],
        },
        {
          key: 'ambito_sectorial', type: 'select',
          label: { en: 'Sectoral scope', es: 'Ámbito sectorial' },
          options: [
            { value: 'educacion', en: 'Education', es: 'Educación' },
            { value: 'salud', en: 'Health', es: 'Salud' },
            { value: 'seguridad', en: 'Safety/security', es: 'Seguridad' },
            { value: 'otro', en: 'Other', es: 'Otro' },
          ],
        },
        {
          key: 'plan_proyecto_sectorial_asociado', type: 'text',
          label: { en: 'Associated sectoral plan/project/program', es: 'Plan, proyecto o programa sectorial asociado' },
          placeholder: { en: 'e.g. Plan Nacional de Alfabetización', es: 'ej. Plan Nacional de Alfabetización' },
        },
      ],
    },
    {
      key: 'scope',
      title: { en: '1. Type of request (Annex Sec. IV)', es: '1. Tipo de solicitud (Anexo, Sec. IV)' },
      fields: [
        {
          key: 'tipo_solicitud', type: 'select',
          label: { en: 'Request type', es: 'Tipo de solicitud' },
          options: [
            { value: 'conectividad', en: 'Connectivity (wired/wireless internet access)', es: 'Conectividad (acceso a internet alámbrico/inalámbrico)' },
            { value: 'pisos_tecnologicos', en: 'Technological floors (internal data/power network infrastructure)', es: 'Pisos tecnológicos (infraestructura de red de datos/eléctrica interna)' },
            { value: 'material_equipamiento_tic', en: 'TIC material & equipment', es: 'Material y equipamiento TIC' },
            { value: 'combinacion', en: 'Combination of the above', es: 'Combinación de las anteriores' },
          ],
        },
        {
          key: 'descripcion_necesidad', type: 'textarea',
          label: { en: 'Description of the need', es: 'Descripción de la necesidad' },
        },
        {
          key: 'instituciones_publicas_destino', type: 'textarea',
          label: { en: 'Target public institutions / sites', es: 'Instituciones públicas / sedes destino' },
        },
      ],
    },
    {
      key: 'allocation',
      title: { en: '2. Allocation mechanism (Annex Sec. V)', es: '2. Mecanismo de adjudicación (Anexo, Sec. V)' },
      fields: [
        {
          key: 'origen_proyecto', type: 'select',
          label: { en: 'Project origin', es: 'Origen del proyecto' },
          options: [
            { value: 'presentado_por_destinatario', en: 'Submitted directly by the government body', es: 'Presentado directamente por el organismo destinatario' },
            { value: 'iniciativa_enacom_convocatoria', en: 'ENACOM-driven — via public call for proposals', es: 'Por iniciativa de ENACOM — mediante convocatoria pública' },
          ],
        },
        {
          key: 'prestador_proveedor_propuesto', type: 'text',
          label: { en: 'Proposed service provider / equipment vendor, if any', es: 'Prestador de servicio / proveedor de equipamiento propuesto, si corresponde' },
          placeholder: { en: 'Selection must still ensure publicity, equal treatment and free competition among offerors', es: 'La selección debe igualmente asegurar publicidad, igualdad de oferentes y libre concurrencia' },
        },
      ],
    },
    {
      key: 'sizing',
      title: { en: '3. Sizing & justification', es: '3. Dimensionamiento y justificación' },
      fields: [
        {
          key: 'cantidad_beneficiarios_estimados', type: 'text',
          label: { en: 'Estimated number of beneficiaries', es: 'Cantidad estimada de beneficiarios' },
        },
        {
          key: 'justificacion_razonabilidad_costos', type: 'textarea',
          label: { en: 'Cost reasonableness justification', es: 'Justificación de razonabilidad de costos' },
        },
      ],
    },
    {
      key: 'governance',
      title: { en: '4. Follow-up & audit', es: '4. Seguimiento y auditoría' },
      fields: [
        {
          key: 'contacto_enacom_seguimiento', type: 'text',
          label: { en: 'ENACOM follow-up contact', es: 'Contacto ENACOM de seguimiento' },
        },
        {
          key: 'mecanismos_auditoria_previstos', type: 'textarea',
          label: { en: 'Planned audit mechanisms', es: 'Mecanismos de auditoría previstos' },
        },
      ],
    },
  ],
  // The Program's 24-month term and the fact that it's neither a
  // substitute for nor complementary to any other ENACOM program/project/
  // call (Sec. I) are informational rather than applicant data.
  notesField: {
    key: 'notas_adicionales',
    label: { en: 'Additional notes (Program term, Convenio details, etc.)', es: 'Notas adicionales (vigencia del Programa, detalles del Convenio, etc.)' },
  },
};

/* STANDARD / PLACEHOLDER template — not based on an actual USTDA program
   document yet. Modeled on USTDA's publicly known Feasibility Study /
   Definitional Mission grant criteria (project sponsor eligibility, U.S.
   nexus requirement, scope of the requested study, follow-on financing)
   rather than a specific USTDA resolution or solicitation, the way every
   other Program-level template here is. Pablo is expected to share a real
   USTDA reference document later — when that happens, replace this
   constant's `sections`/fields with the actual requirements (see
   PLATFORM_SETUP.md's "Program-level templates" section) without needing
   to touch anything else (PROGRAM_TEMPLATES/PROGRAM_TEMPLATE_OPTIONS below
   just reference this constant by name). This is the 'preparation'-stage
   counterpart to the 'financing'-stage templates above — see
   PROGRAM_FUNDING_STAGE_LABELS and
   supabase/migration_v21_program_funding_stage_and_applications.sql: USTDA
   funds ELABORATING a project (a feasibility study or definitional
   mission), not its implementation. */
const USTDA_PREPARATION_TEMPLATE = {
  title: { en: 'USTDA Project Preparation Funding — application template (standard, pending final version)', es: 'Template de aplicación — Financiamiento USTDA para Elaboración de Proyecto (estándar, pendiente versión definitiva)' },
  intro: {
    en: 'Standard placeholder based on the U.S. Trade and Development Agency’s general Feasibility Study / Definitional Mission grant criteria — NOT yet based on a specific USTDA solicitation or program document. USTDA funds elaborating/structuring a project (the study itself), before it has a finished design — a different stage than every other financing line in this list, which fund the project’s actual implementation. Fill in whatever you know; anything left blank is simply omitted from the generated description. This template will be replaced once a definitive USTDA reference document is available.',
    es: 'Placeholder estándar basado en los criterios generales de USTDA (U.S. Trade and Development Agency) para grants de Estudio de Factibilidad / Misión Definicional — TODAVÍA NO está basado en una solicitud o documento de programa específico de USTDA. USTDA financia la elaboración/estructuración de un proyecto (el estudio en sí), antes de que tenga un diseño terminado — una etapa distinta de todas las demás líneas de financiamiento de esta lista, que financian la implementación del proyecto. Completá lo que sepas; lo que dejes en blanco simplemente no aparece en la descripción generada. Este template se va a reemplazar cuando esté disponible el documento de referencia definitivo de USTDA.',
  },
  sections: [
    {
      key: 'general',
      title: { en: '0. Requesting entity & sponsor eligibility', es: '0. Entidad solicitante y elegibilidad del sponsor' },
      fields: [
        {
          key: 'entidad_solicitante', type: 'text',
          label: { en: 'Requesting entity / project sponsor', es: 'Entidad solicitante / sponsor del proyecto' },
        },
        {
          key: 'naturaleza_entidad', type: 'select',
          label: { en: 'Nature of the requesting entity', es: 'Naturaleza de la entidad solicitante' },
          options: [
            { value: 'gobierno_nacional', en: 'National government body', es: 'Organismo de gobierno nacional' },
            { value: 'gobierno_provincial', en: 'Provincial government body', es: 'Organismo de gobierno provincial' },
            { value: 'gobierno_municipal', en: 'Municipal government body', es: 'Organismo de gobierno municipal' },
            { value: 'empresa_estatal', en: 'State-owned enterprise', es: 'Empresa de propiedad estatal' },
            { value: 'otro', en: 'Other public-sector entity', es: 'Otra entidad del sector público' },
          ],
        },
        {
          key: 'carta_apoyo_gobierno', type: 'select',
          label: { en: 'Letter of support/interest from the host government available', es: 'Carta de apoyo/interés del gobierno anfitrión disponible' },
          options: [
            { value: 'si', en: 'Yes', es: 'Sí' },
            { value: 'en_gestion', en: 'In progress', es: 'En gestión' },
            { value: 'no', en: 'Not yet', es: 'Todavía no' },
          ],
        },
      ],
    },
    {
      key: 'nexus',
      title: { en: '1. Project description & U.S. nexus', es: '1. Descripción del proyecto y nexo con EE.UU.' },
      fields: [
        {
          key: 'objetivo_proyecto', type: 'textarea',
          label: { en: 'Project objective and expected development impact', es: 'Objetivo del proyecto e impacto de desarrollo esperado' },
        },
        {
          key: 'sector_infraestructura', type: 'select',
          label: { en: 'Infrastructure sector', es: 'Sector de infraestructura' },
          options: [
            { value: 'submarine_cable', en: 'Submarine cable', es: 'Cable submarino' },
            { value: 'fiber_backbone_last_mile', en: 'Fiber backbone / last-mile', es: 'Backbone de fibra / última milla' },
            { value: 'fixed_wireless_access', en: 'Fixed wireless access', es: 'Acceso inalámbrico fijo' },
            { value: 'wholesale_neutral_network', en: 'Wholesale neutral network', es: 'Red mayorista neutral' },
            { value: 'ai_datacenter', en: 'AI / data center', es: 'Datacenter / IA' },
            { value: 'satellite_constellation', en: 'Satellite communications', es: 'Comunicaciones satelitales' },
            { value: 'passive_infrastructure', en: 'Passive infrastructure (poles/ducts sharing)', es: 'Infraestructura pasiva (compartición de postes/ductos)' },
            { value: 'private_network', en: 'Private LTE/5G network', es: 'Red privada LTE/5G' },
            { value: 'otro', en: 'Other', es: 'Otro' },
          ],
        },
        {
          key: 'oportunidad_bienes_servicios_eeuu', type: 'textarea',
          label: { en: 'Opportunities for U.S. goods, services, or technology in the resulting project (USTDA’s core eligibility requirement)', es: 'Oportunidades para bienes, servicios o tecnología de EE.UU. en el proyecto resultante (requisito central de elegibilidad de USTDA)' },
        },
        {
          key: 'proponente_integrador_eeuu', type: 'text',
          label: { en: 'U.S. project proponent / systems integrator, if already identified', es: 'Proponente / integrador de sistemas de EE.UU., si ya está identificado' },
        },
      ],
    },
    {
      key: 'scope',
      title: { en: '2. Scope of the requested study or mission', es: '2. Alcance del estudio o misión solicitado' },
      fields: [
        {
          key: 'tipo_asistencia_solicitada', type: 'select',
          label: { en: 'Type of assistance requested', es: 'Tipo de asistencia solicitada' },
          options: [
            { value: 'feasibility_study', en: 'Feasibility study', es: 'Estudio de factibilidad' },
            { value: 'definitional_mission', en: 'Definitional mission', es: 'Misión definicional' },
            { value: 'technical_assistance', en: 'Technical assistance', es: 'Asistencia técnica' },
            { value: 'pilot_project', en: 'Pilot project', es: 'Proyecto piloto' },
            { value: 'reverse_trade_mission', en: 'Reverse trade mission', es: 'Misión comercial inversa' },
          ],
        },
        {
          key: 'alcance_tecnico', type: 'textarea',
          label: { en: 'Technical scope requested (engineering design review, technology options, siting, etc.)', es: 'Alcance técnico solicitado (revisión de diseño de ingeniería, opciones tecnológicas, localización, etc.)' },
        },
        {
          key: 'alcance_economico_financiero', type: 'textarea',
          label: { en: 'Economic & financial scope requested (cost-benefit analysis, tariff/revenue modeling, financing structure options)', es: 'Alcance económico y financiero solicitado (análisis costo-beneficio, modelado de tarifas/ingresos, opciones de estructura de financiamiento)' },
        },
        {
          key: 'alcance_ambiental_social', type: 'textarea',
          label: { en: 'Environmental & social scope requested (safeguards screening, community engagement)', es: 'Alcance ambiental y social solicitado (evaluación de salvaguardas, participación comunitaria)' },
        },
      ],
    },
    {
      key: 'costs',
      title: { en: '3. Estimated costs & counterpart', es: '3. Costos estimados y contraparte' },
      fields: [
        {
          key: 'costo_total_estimado_proyecto', type: 'text',
          label: { en: 'Estimated total project cost (implementation phase)', es: 'Costo total estimado del proyecto (etapa de implementación)' },
        },
        {
          key: 'monto_grant_ustda_solicitado', type: 'text',
          label: { en: 'USTDA grant amount requested (for the study/mission itself)', es: 'Monto de grant solicitado a USTDA (para el estudio/misión en sí)' },
        },
        {
          key: 'tipo_contraparte_local', type: 'select',
          label: { en: 'Local counterpart contribution available', es: 'Contraparte local disponible' },
          options: [
            { value: 'efectivo', en: 'Cash', es: 'Efectivo' },
            { value: 'especie', en: 'In-kind', es: 'En especie' },
            { value: 'ambas', en: 'Both', es: 'Ambas' },
            { value: 'ninguna_aun', en: 'None yet', es: 'Ninguna todavía' },
          ],
        },
        {
          key: 'descripcion_contraparte', type: 'textarea',
          label: { en: 'Description of the local counterpart contribution', es: 'Descripción de la contraparte local' },
        },
      ],
    },
    {
      key: 'followon',
      title: { en: '4. Anticipated follow-on financing', es: '4. Financiamiento de seguimiento previsto' },
      fields: [
        {
          key: 'fuentes_financiamiento_previstas', type: 'textarea',
          label: { en: 'Anticipated sources of financing for implementation (e.g. DFC, EXIM Bank, multilateral development banks, capital markets, private investment)', es: 'Fuentes de financiamiento previstas para la implementación (ej. DFC, EXIM Bank, bancos multilaterales de desarrollo, mercado de capitales, inversión privada)' },
        },
        {
          key: 'cronograma_estimado', type: 'text',
          label: { en: 'Estimated timeline (study + implementation)', es: 'Cronograma estimado (estudio + implementación)' },
        },
      ],
    },
    {
      key: 'governance',
      title: { en: '5. Contacts & follow-up', es: '5. Contactos y seguimiento' },
      fields: [
        {
          key: 'punto_contacto_entidad', type: 'text',
          label: { en: 'Point of contact at the requesting entity', es: 'Punto de contacto en la entidad solicitante' },
        },
        {
          key: 'punto_contacto_ustda', type: 'text',
          label: { en: 'USTDA regional office / point of contact, if known', es: 'Oficina regional / punto de contacto de USTDA, si se conoce' },
        },
        {
          key: 'mecanismos_seguimiento', type: 'textarea',
          label: { en: 'Planned monitoring/reporting mechanisms', es: 'Mecanismos de seguimiento/reporte previstos' },
        },
      ],
    },
  ],
  notesField: {
    key: 'notas_adicionales',
    label: { en: 'Additional notes (related USTDA activities in the region, specific eligibility conditions, etc.)', es: 'Notas adicionales (actividades de USTDA relacionadas en la región, condiciones de elegibilidad específicas, etc.)' },
  },
};

const PROGRAM_TEMPLATES = {
  capital_markets_debt_financing: CAPITAL_MARKETS_TEMPLATE,
  wholesale_neutral_network_program: WHOLESALE_NEUTRAL_NETWORK_PROGRAM_TEMPLATE,
  tasu_subsidized_rate_credit: TASU_TEMPLATE,
  fatic_general_equipment_provision: FATIC_GENERAL_TEMPLATE,
  emergencias_catastrofes: EMERGENCIAS_CATASTROFES_TEMPLATE,
  conectividad_interes_publico: CIP_TEMPLATE,
  ustda_project_preparation: USTDA_PREPARATION_TEMPLATE,
};

/* Bilingual catalog for the "Program template" dropdown on
   app/new-program.html — a Program owner can optionally tag their Program
   with one of these to make the matching guided form available to whoever
   submits a project under it. Kept as a short curated list (rather than
   letting anyone type a free-text key) so it only ever points at a
   template that actually exists in PROGRAM_TEMPLATES above. */
/* Every ENACOM financing line below (all except USTDA prep funding and the
   Emergencias/Catástrofes umbrella Initiative — see the note further down)
   is ultimately funded out of the Fondo de Servicio Universal, so Pablo
   asked for their labels here to carry an explicit "FSU —" prefix — it
   wasn't obvious at a glance that e.g. "Red Mayorista Neutral" is FSU money
   rather than some other ENACOM budget line. This is a label-only change
   (this array only feeds the "Program template" dropdown text, via
   programTemplateLabel() below); it doesn't touch the `value` keys, which
   stay unprefixed since they're internal lookups into PROGRAM_TEMPLATES
   above and into programs.template_key. The *actual* Program rows a user
   creates by picking one of these (their free-text `name` field, typed on
   new-program.html) are a separate thing — see
   supabase/data_fix_fsu_program_names_prefix.sql for prefixing those. */
const PROGRAM_TEMPLATE_OPTIONS = [
  { value: 'capital_markets_debt_financing', en: 'FSU — Capital Markets Debt Financing (ENACOM FATIC — Res. 1191/25)', es: 'FSU — Financiamiento por Mercado de Capitales (ENACOM FATIC — Res. 1191/25)' },
  { value: 'wholesale_neutral_network_program', en: 'FSU — Red Mayorista Neutral (ENACOM — Res. 951/25)', es: 'FSU — Red Mayorista Neutral (ENACOM — Res. 951/25)' },
  { value: 'tasu_subsidized_rate_credit', en: 'FSU — Subsidized Rate Credit — TASU (ENACOM FATIC — Res. 1385/25)', es: 'FSU — Créditos a Tasa Subsidiada — TASU (ENACOM FATIC — Res. 1385/25)' },
  { value: 'fatic_general_equipment_provision', en: 'FSU — FATIC — General / Equipment Provision (ENACOM — Res. 950/25)', es: 'FSU — FATIC — General / Provisión de Equipamiento (ENACOM — Res. 950/25)' },
  // Emergencias/Catástrofes is NOT prefixed — it's an umbrella Initiative
  // (program_role='umbrella', see migration_v43_program_role.sql and the
  // Sept 2026 CIP/Emergencias role fix), not a financing line, so an "FSU"
  // funding prefix would misrepresent it: it funds nothing itself.
  { value: 'emergencias_catastrofes', en: 'Assistance for Emergencies & Disasters (ENACOM — Res. 449/21, updated Res. 323/25)', es: 'Asistencia ante Emergencias y Catástrofes (ENACOM — Res. 449/21, act. Res. 323/25)' },
  { value: 'conectividad_interes_publico', en: 'FSU — Public Interest Connectivity — C.I.P. (ENACOM — Res. 1072/24)', es: 'FSU — Conectividad de Interés Público — C.I.P. (ENACOM — Res. 1072/24)' },
  // USTDA is a separate US federal agency, not ENACOM/FSU money — no prefix.
  { value: 'ustda_project_preparation', en: 'USTDA Project Preparation Funding (standard, pending final version)', es: 'Financiamiento USTDA para Elaboración de Proyecto (estándar, pendiente versión definitiva)' },
];

/* The 35 sovereign states of the Americas — used by new-project.html's
   Country field (a <select>, not free text). `value` is always the
   canonical English name regardless of UI language, so projects.country
   stays consistent no matter which language a project was submitted in;
   countryLabel() below translates it back for display. */
const COUNTRIES_AMERICAS = [
  { value: 'Antigua and Barbuda', en: 'Antigua and Barbuda', es: 'Antigua y Barbuda' },
  { value: 'Argentina', en: 'Argentina', es: 'Argentina' },
  { value: 'Bahamas', en: 'Bahamas', es: 'Bahamas' },
  { value: 'Barbados', en: 'Barbados', es: 'Barbados' },
  { value: 'Belize', en: 'Belize', es: 'Belice' },
  { value: 'Bolivia', en: 'Bolivia', es: 'Bolivia' },
  { value: 'Brazil', en: 'Brazil', es: 'Brasil' },
  { value: 'Canada', en: 'Canada', es: 'Canadá' },
  { value: 'Chile', en: 'Chile', es: 'Chile' },
  { value: 'Colombia', en: 'Colombia', es: 'Colombia' },
  { value: 'Costa Rica', en: 'Costa Rica', es: 'Costa Rica' },
  { value: 'Cuba', en: 'Cuba', es: 'Cuba' },
  { value: 'Dominica', en: 'Dominica', es: 'Dominica' },
  { value: 'Dominican Republic', en: 'Dominican Republic', es: 'República Dominicana' },
  { value: 'Ecuador', en: 'Ecuador', es: 'Ecuador' },
  { value: 'El Salvador', en: 'El Salvador', es: 'El Salvador' },
  { value: 'Grenada', en: 'Grenada', es: 'Granada' },
  { value: 'Guatemala', en: 'Guatemala', es: 'Guatemala' },
  { value: 'Guyana', en: 'Guyana', es: 'Guyana' },
  { value: 'Haiti', en: 'Haiti', es: 'Haití' },
  { value: 'Honduras', en: 'Honduras', es: 'Honduras' },
  { value: 'Jamaica', en: 'Jamaica', es: 'Jamaica' },
  { value: 'Mexico', en: 'Mexico', es: 'México' },
  { value: 'Nicaragua', en: 'Nicaragua', es: 'Nicaragua' },
  { value: 'Panama', en: 'Panama', es: 'Panamá' },
  { value: 'Paraguay', en: 'Paraguay', es: 'Paraguay' },
  { value: 'Peru', en: 'Peru', es: 'Perú' },
  { value: 'Saint Kitts and Nevis', en: 'Saint Kitts and Nevis', es: 'San Cristóbal y Nieves' },
  { value: 'Saint Lucia', en: 'Saint Lucia', es: 'Santa Lucía' },
  { value: 'Saint Vincent and the Grenadines', en: 'Saint Vincent and the Grenadines', es: 'San Vicente y las Granadinas' },
  { value: 'Suriname', en: 'Suriname', es: 'Surinam' },
  { value: 'Trinidad and Tobago', en: 'Trinidad and Tobago', es: 'Trinidad y Tobago' },
  { value: 'United States', en: 'United States', es: 'Estados Unidos' },
  { value: 'Uruguay', en: 'Uruguay', es: 'Uruguay' },
  { value: 'Venezuela', en: 'Venezuela', es: 'Venezuela' },
];

const PROJECT_STATUS_LABELS = {
  submitted: { en: 'Submitted', es: 'Enviado' },
  analyzing: { en: 'Analyzing', es: 'Analizando' },
  completed: { en: 'Completed', es: 'Completado' },
  error: { en: 'Error', es: 'Error' },
};

/* A Program's "organization_type" — the public or private entity
   presenting it (e.g. a provincial government vs. a private operator or
   cooperative). See app/new-program.html. */
const PROGRAM_ORG_TYPE_LABELS = {
  public: { en: 'Public', es: 'Público' },
  private: { en: 'Private', es: 'Privado' },
};

/* A Program's funding_stage — see the comment on public.programs.funding_stage
   in supabase/schema.sql. 'preparation' Programs (e.g. USTDA) fund
   elaborating/structuring the project itself; 'financing' Programs (FSU,
   BID, capital markets debt, TASU, etc. — the default) fund the project's
   actual implementation. Used to group the "Apply to Program" picker on
   project.html into two buckets. */
const PROGRAM_FUNDING_STAGE_LABELS = {
  preparation: {
    en: 'Project preparation funding',
    es: 'Financiamiento para la elaboración del proyecto',
  },
  financing: {
    en: 'Project financing',
    es: 'Financiamiento del proyecto',
  },
};

/* A Program's "role" — see the comment on public.programs.program_role in
   supabase/schema.sql / supabase/migration_v43_program_role.sql.
   'financing' (default) is what every pre-existing Program already meant:
   an actual funding source (FSU, BID, CAF, USTDA...), selectable in the
   "Project preparation/financing" pickers (funding_stage above decides
   which bucket). 'umbrella' is a different, non-financing role: a Program
   that just groups several separately-financed projects under one
   sponsoring initiative — e.g. EPECH's "Atlántico-Pacífico", which bundles
   independent fiber backbone, submarine cable, datacenter and passive-
   infrastructure projects. An umbrella Program is never itself a funding
   source, so it's excluded from the financing/preparation pickers and is
   the only kind offered in new-project.html's Initiative field — see
   PROGRAM_ROLE_LABELS' callers for the actual filtering.

   NOTE — user-facing rename (Sept 2026): 'umbrella' programs are called
   "Initiative"/"Iniciativa" everywhere in the UI (app/initiatives.html,
   the pprogram field in new-project.html and new-program.html) even though
   this DB value, this constant's key, and every function/variable name
   that touches it are deliberately left as "program"/"umbrella" — this is
   purely a display-text rename, not a schema or identifier rename. See
   app/initiatives.html's top-of-file comment and PLATFORM_SETUP.md. */
const PROGRAM_ROLE_LABELS = {
  financing: {
    en: 'Financing program',
    es: 'Programa de financiación',
  },
  umbrella: {
    en: 'Initiative',
    es: 'Iniciativa',
  },
};

const PLATFORM_ROLE_LABELS = {
  user: { en: 'User', es: 'Usuario' },
  advisor: { en: 'Advisor', es: 'Asesor' },
  admin: { en: 'Admin', es: 'Admin' },
};

/* Configurable-roles system (see supabase/migration_v46_role_permissions.sql).
   Entity keys must match exactly the `entity` CHECK constraint on
   public.role_permissions — this list drives the permission matrix UI in
   app/roles.html and is also the single source of truth every
   entityPermission()/canManage*() call below reads from. */
const RBAC_ENTITIES = [
  'initiatives', 'projects', 'financing', 'roadmaps',
  'master_data', 'risks', 'user_management',
];
const RBAC_ENTITY_LABELS = {
  initiatives: { en: 'Initiatives', es: 'Iniciativas' },
  projects: { en: 'Projects', es: 'Proyectos' },
  financing: { en: 'Financing', es: 'Financiación' },
  roadmaps: { en: 'Roadmaps', es: 'Roadmaps' },
  master_data: { en: 'Master Data', es: 'Master Data' },
  risks: { en: 'Risk Matrix', es: 'Matriz de Riesgos' },
  user_management: { en: 'User & Role Management', es: 'Gestión de Usuarios y Roles' },
};

/* Client-side mirror of public.has_entity_access() in
   migration_v46_role_permissions.sql — used ONLY to decide what the UI
   shows (nav links, buttons, "create" gates). The database RLS policies
   are what actually enforce access; this can never grant anything the
   database wouldn't also allow, it can only under-hide things (a stale
   client cache would just cause a permission error on submit, same
   fallback pattern already used by canManagePrograms() etc. throughout
   this file).

   Reads profile.custom_role.role_permissions, a nested embed produced by
   getProfile() below (only present for profile.role === 'user' — admin and
   advisor never have a custom_role_id). Returns { can_view, can_edit, scope }
   — scope is 'all' | 'own', see role_permissions.scope. */
function entityPermission(profile, entity) {
  if (!profile) return { can_view: false, can_edit: false, scope: 'own' };
  if (profile.role === 'admin') return { can_view: true, can_edit: true, scope: 'all' };
  if (profile.role === 'advisor') {
    const allowed = entity !== 'user_management';
    return { can_view: allowed, can_edit: allowed, scope: 'all' };
  }
  const rows = (profile.custom_role && profile.custom_role.role_permissions) || [];
  const row = rows.find((r) => r.entity === entity);
  if (!row) return { can_view: false, can_edit: false, scope: 'own' };
  return { can_view: !!row.can_view, can_edit: !!row.can_edit, scope: row.scope || 'own' };
}

const READINESS_STAGE_LABELS = {
  // 'Not Analyzed' isn't a projects.readiness_stage value (that column is
  // simply null for it) — this entry exists so stageLabel() can translate
  // project_workflow_events.to_stage rows logged by
  // return_project_to_not_analyzed() (migration_v20), which does use the
  // literal string 'Not Analyzed' there.
  'Not Analyzed': { en: 'Not Analyzed', es: 'No Analizado' },
  'Concept Stage': { en: 'Concept Stage', es: 'Etapa de Concepto' },
  'Early Structuring': { en: 'Early Structuring', es: 'Estructuración Temprana' },
  'Advanced Structuring': { en: 'Advanced Structuring', es: 'Estructuración Avanzada' },
  'Investment Ready': { en: 'Investment Ready', es: 'Listo para Inversión' },
};

/* Project workflow (app/project.html "workflow stepper") — the ordered
   list of the same 4 stages above, walked one step at a time by an
   advisor via advanceProjectWorkflow() below. See
   supabase/migration_v12_workflow.sql for the full rationale. */
const STAGE_ORDER = ['Concept Stage', 'Early Structuring', 'Advanced Structuring', 'Investment Ready'];

/* Advisor specialization — unused/unenforced today (every advisor is
   general-purpose: "por el momento el advisor puede hacer todo"), but the
   profiles.specialization column and this label map already exist so that
   wiring in the technical/financial/administrative advisor roles later is
   a small follow-up, not a new migration. */
const SPECIALIZATION_LABELS = {
  technical: { en: 'Technical', es: 'Técnico' },
  financial: { en: 'Financial', es: 'Financiero' },
  administrative: { en: 'Administrative', es: 'Administrativo' },
};

/* Investment Readiness Index™ (F2) — the 8 scoring dimensions, matching
   framework.html #f2 exactly, keyed to match the AI analysis JSON output. */
const DIMENSION_LABELS = {
  legal_regulatory: { en: 'Legal & Regulatory Clarity', es: 'Claridad Legal y Regulatoria' },
  technical_maturity: { en: 'Technical Design Maturity', es: 'Madurez del Diseño Técnico' },
  financial_robustness: { en: 'Financial Model Robustness', es: 'Robustez del Modelo Financiero' },
  sponsor_capacity: { en: 'Sponsor Capacity', es: 'Capacidad del Patrocinador' },
  market_demand: { en: 'Market Demand Evidence', es: 'Evidencia de Demanda de Mercado' },
  environmental_social: { en: 'Environmental & Social Readiness', es: 'Preparación Ambiental y Social' },
  risk_mitigation: { en: 'Risk Mitigation Coverage', es: 'Cobertura de Mitigación de Riesgos' },
  governance_reporting: { en: 'Governance & Reporting', es: 'Gobernanza y Reportes' },
};
const DIMENSION_ORDER = Object.keys(DIMENSION_LABELS);

const PRIORITY_LABELS = {
  high: { en: 'High Priority', es: 'Prioridad Alta' },
  medium: { en: 'Medium Priority', es: 'Prioridad Media' },
  low: { en: 'Low Priority', es: 'Prioridad Baja' },
};

/* Technical criticality — same 3-tier low/medium/high scale as
   PRIORITY_LABELS above (see migration_v33_project_attributes.sql), but a
   distinct axis: priority is about management urgency, criticality is about
   the impact of a technical failure or delay. Kept as its own dictionary
   (rather than reusing PRIORITY_LABELS's text) so the two read distinctly
   wherever both appear on the same screen (e.g. project.html's meta line). */
const CRITICALITY_LABELS = {
  high: { en: 'High Technical Criticality', es: 'Criticidad Técnica Alta' },
  medium: { en: 'Medium Technical Criticality', es: 'Criticidad Técnica Media' },
  low: { en: 'Low Technical Criticality', es: 'Criticidad Técnica Baja' },
};

// Duration unit for projects.duration_value — see migration_v33_project_attributes.sql.
const DURATION_UNIT_LABELS = {
  days: { en: 'days', es: 'días' },
  months: { en: 'months', es: 'meses' },
};

/* Project complexity — same low/medium/high scale as PRIORITY_LABELS/
   CRITICALITY_LABELS (see migration_v34_project_budget_complexity.sql), but
   a third distinct axis: intrinsic difficulty/entanglement of the project
   itself (moving parts, interdependencies, unproven technology), not
   management urgency (priority) or the impact of a technical failure
   (technical_criticality). Own label dictionary so it reads distinctly
   wherever shown alongside those two. */
const COMPLEXITY_LABELS = {
  high: { en: 'High Complexity', es: 'Complejidad Alta' },
  medium: { en: 'Medium Complexity', es: 'Complejidad Media' },
  low: { en: 'Low Complexity', es: 'Complejidad Baja' },
};

/* The 9 Multilateral Finance Navigator™ mechanism names — both
   /api/analyze-project.js's FINANCING_MECHANISMS list (AI path) and this
   file's STAGE_FINANCING_SUGGESTION/USF_SUGGESTION (manual-assessment
   path) always write one of these exact English strings into
   framework_analysis.financing_recommendations[].mechanism, regardless of
   UI language — it's used as a stable key, not display text. Translated
   here at render time instead (project.html calls financeMechanismLabel()
   rather than printing item.mechanism directly), reusing the same Spanish
   wording as the public finance.html page. */
const MECHANISM_LABELS = {
  'Multilateral Development Banks': { en: 'Multilateral Development Banks', es: 'Bancos Multilaterales de Desarrollo' },
  'Development Finance Institutions': { en: 'Development Finance Institutions', es: 'Instituciones de Financiamiento para el Desarrollo' },
  'Project Finance': { en: 'Project Finance', es: 'Project Finance' },
  'Public-Private Partnerships': { en: 'Public-Private Partnerships', es: 'Asociaciones Público-Privadas' },
  'Blended Finance': { en: 'Blended Finance', es: 'Finanzas Mixtas' },
  'Guarantees & Credit Enhancement': { en: 'Guarantees & Credit Enhancement', es: 'Garantías y Mejora Crediticia' },
  'Export Credit Agencies': { en: 'Export Credit Agencies', es: 'Agencias de Crédito a la Exportación' },
  'Commercial & Institutional Capital': { en: 'Commercial & Institutional Capital', es: 'Capital Comercial e Institucional' },
  'Universal Service Funds': { en: 'Universal Service Funds', es: 'Fondos de Servicio Universal' },
  'Capital Markets Debt Instruments': { en: 'Capital Markets Debt Instruments', es: 'Instrumentos de Deuda en el Mercado de Capitales' },
  'Subsidized Rate Credit': { en: 'Subsidized Rate Credit', es: 'Créditos a Tasa Subsidiada' },
};

/* ---------- Manual 9-dimension self-assessment (app/assessment.html) ----------
   The questionnaire covers the 8 generic Investment Readiness Index™
   dimensions above, PLUS one 9th dimension specific to the project's type
   (e.g. "Route & Landing Feasibility" for a submarine cable). Today the
   user answers 3 Likert (1–5) statements per dimension by hand; the
   answers/scoring shape intentionally mirrors what /api/analyze-project.js
   (Claude) produces so both sources render identically on project.html —
   the plan is for an AI agent to eventually fill these same 27 answers in
   automatically from the project's uploaded documents. */

// project_type value -> the key used for that type's 9th dimension.
const TYPE_DIMENSION_KEY = {
  submarine_cable: 'route_feasibility',
  fiber_backbone_last_mile: 'rollout_readiness',
  fixed_wireless_access: 'spectrum_site_readiness',
  wholesale_neutral_network: 'neutrality_interconnection_readiness',
  ai_datacenter: 'power_cooling_readiness',
  satellite_constellation: 'orbital_spectrum_coordination',
  early_warning_system: 'alert_dissemination_readiness',
  passive_infrastructure: 'shared_access_readiness',
  private_network: 'private_network_readiness',
  other: 'type_specific_readiness',
};

// Bilingual labels for each type-specific 9th dimension. Kept separate
// from DIMENSION_LABELS (which stays exactly the 8 canonical F2 keys, in
// order — used elsewhere as the fixed AI dimension-grid order) so nothing
// that depends on DIMENSION_ORDER having length 8 breaks.
const TYPE_DIMENSION_LABELS = {
  route_feasibility: { en: 'Route & Landing Feasibility', es: 'Viabilidad de Ruta y Estaciones de Aterrizaje' },
  rollout_readiness: { en: 'Network Rollout Readiness', es: 'Preparación para el Despliegue de Red' },
  spectrum_site_readiness: { en: 'Spectrum & Site Readiness', es: 'Preparación de Espectro y Sitios' },
  neutrality_interconnection_readiness: { en: 'Neutrality & Interconnection Readiness', es: 'Preparación de Neutralidad e Interconexión' },
  power_cooling_readiness: { en: 'Power & Cooling Readiness', es: 'Preparación de Energía y Refrigeración' },
  orbital_spectrum_coordination: { en: 'Orbital & Spectrum Coordination', es: 'Coordinación Orbital y de Espectro' },
  alert_dissemination_readiness: { en: 'Alert Dissemination Readiness', es: 'Preparación de Difusión de Alertas' },
  shared_access_readiness: { en: 'Shared Access & Interoperability Readiness', es: 'Preparación de Acceso Compartido e Interoperabilidad' },
  private_network_readiness: { en: 'Private Network Spectrum & Operational Integration Readiness', es: 'Preparación de Espectro e Integración Operativa de la Red Privada' },
  type_specific_readiness: { en: 'Project-Specific Technical Readiness', es: 'Preparación Técnica Específica del Proyecto' },
};

function dimLabelLookup(key, lang) {
  const entry = DIMENSION_LABELS[key] || TYPE_DIMENSION_LABELS[key];
  return entry ? entry[lang] : key;
}

// 3 Likert statements (1 = strongly disagree, 5 = strongly agree) per
// generic dimension.
const ASSESSMENT_QUESTIONS = {
  legal_regulatory: [
    { en: 'The project has the necessary regulatory permits and licenses, or a clear path to obtain them.', es: 'El proyecto cuenta con los permisos y licencias regulatorias necesarias, o un camino claro para obtenerlos.' },
    { en: 'Land access, rights-of-way, and any spectrum or frequency rights are secured or well understood.', es: 'El acceso a terrenos, los derechos de paso y los derechos de espectro o frecuencia (si aplica) están asegurados o bien comprendidos.' },
    { en: 'There are no unresolved legal disputes or regulatory uncertainties that could block the project.', es: 'No existen disputas legales sin resolver ni incertidumbres regulatorias que puedan bloquear el proyecto.' },
  ],
  technical_maturity: [
    { en: 'The technical design (architecture, route/site selection, capacity planning) is complete or well advanced.', es: 'El diseño técnico (arquitectura, selección de ruta/sitio, planificación de capacidad) está completo o muy avanzado.' },
    { en: 'Technology and equipment vendors have been identified and technically vetted.', es: 'Se identificaron y evaluaron técnicamente los proveedores de tecnología y equipamiento.' },
    { en: 'A technical and feasibility study has been conducted for this project.', es: 'Se realizó un estudio técnico y de factibilidad para este proyecto.' },
  ],
  financial_robustness: [
    { en: 'A detailed financial model (CAPEX, OPEX, revenue projections) exists and has been stress-tested.', es: 'Existe un modelo financiero detallado (CAPEX, OPEX, proyecciones de ingresos) y fue sometido a pruebas de estrés.' },
    { en: 'Revenue assumptions are grounded in market data or signed offtake/anchor agreements.', es: 'Los supuestos de ingresos se basan en datos de mercado o en acuerdos firmados de compra/ancla.' },
    { en: 'The project has a clear capital structure (debt/equity mix) and funding plan.', es: 'El proyecto tiene una estructura de capital clara (mezcla de deuda/capital) y un plan de financiamiento.' },
  ],
  sponsor_capacity: [
    { en: "The sponsor/promoter has a track record of executing similar infrastructure projects.", es: 'El sponsor/promotor tiene experiencia comprobada ejecutando proyectos de infraestructura similares.' },
    { en: 'The sponsor has adequate financial and technical capacity to complete the project.', es: 'El sponsor cuenta con capacidad financiera y técnica adecuada para completar el proyecto.' },
    { en: 'Key management and project team roles are staffed with qualified personnel.', es: 'Los roles clave de gestión y del equipo del proyecto están cubiertos con personal calificado.' },
  ],
  market_demand: [
    { en: "There is documented market research or demand studies supporting the project's viability.", es: 'Existe investigación de mercado o estudios de demanda documentados que respaldan la viabilidad del proyecto.' },
    { en: 'Anchor customers, off-takers, or letters of intent exist for this project.', es: 'Existen clientes ancla, compradores o cartas de intención para este proyecto.' },
    { en: 'The competitive landscape and pricing strategy are well understood.', es: 'El panorama competitivo y la estrategia de precios están bien comprendidos.' },
  ],
  environmental_social: [
    { en: 'An environmental and social impact assessment (ESIA) has been completed or is underway.', es: 'Se completó o está en curso una evaluación de impacto ambiental y social (ESIA).' },
    { en: 'Community and stakeholder consultation has taken place.', es: 'Se llevó a cabo consulta con la comunidad y las partes interesadas.' },
    { en: 'Mitigation plans for environmental and social risks are documented.', es: 'Los planes de mitigación de riesgos ambientales y sociales están documentados.' },
  ],
  risk_mitigation: [
    { en: 'Key project risks (technical, financial, political, currency) have been identified and assessed.', es: 'Se identificaron y evaluaron los riesgos clave del proyecto (técnicos, financieros, políticos, cambiarios).' },
    { en: 'Mitigation measures or insurance/guarantee mechanisms are in place for major risks.', es: 'Existen medidas de mitigación o mecanismos de seguro/garantía para los riesgos principales.' },
    { en: 'A risk monitoring and governance process exists for the project.', es: 'Existe un proceso de monitoreo y gobernanza de riesgos para el proyecto.' },
  ],
  governance_reporting: [
    { en: 'The project has clear governance structures (board, steering committee, decision rights).', es: 'El proyecto cuenta con estructuras de gobernanza claras (directorio, comité directivo, derechos de decisión).' },
    { en: 'Reporting and monitoring mechanisms (KPIs, dashboards) are defined.', es: 'Están definidos los mecanismos de reporte y monitoreo (KPIs, tableros).' },
    { en: 'Compliance and audit processes are in place or planned.', es: 'Los procesos de cumplimiento y auditoría están implementados o planificados.' },
  ],
};

// 3 Likert statements per project type's 9th (type-specific) dimension.
const TYPE_DIMENSION_QUESTIONS = {
  submarine_cable: [
    { en: 'A marine route survey (bathymetric/geotechnical) has been completed or is scheduled.', es: 'Se completó o está programado un estudio de ruta marina (batimétrico/geotécnico).' },
    { en: 'Cable landing station sites and the required permits are secured.', es: 'Los sitios de las estaciones de aterrizaje del cable y los permisos requeridos están asegurados.' },
    { en: 'Redundancy and capacity plans account for competing or complementary regional cable systems.', es: 'Los planes de redundancia y capacidad consideran los sistemas de cable regionales competidores o complementarios.' },
  ],
  fiber_backbone_last_mile: [
    { en: 'Right-of-way agreements and duct/pole access have been secured along the planned route.', es: 'Los acuerdos de derecho de paso y el acceso a ductos/postes están asegurados a lo largo de la ruta planificada.' },
    { en: 'The last-mile distribution and customer connection strategy is defined.', es: 'La estrategia de distribución de última milla y conexión de clientes está definida.' },
    { en: 'Network redundancy and interconnection points are planned.', es: 'Están planificados los puntos de redundancia e interconexión de la red.' },
  ],
  fixed_wireless_access: [
    { en: 'Spectrum licenses or frequency allocation are secured or in process.', es: 'Las licencias de espectro o la asignación de frecuencia están aseguradas o en trámite.' },
    { en: 'Tower/site locations and line-of-sight studies are complete.', es: 'Las ubicaciones de torres/sitios y los estudios de línea de vista están completos.' },
    { en: 'Customer premises equipment (CPE) sourcing and deployment plan exist.', es: 'Existe un plan de abastecimiento y despliegue de equipos de cliente (CPE).' },
  ],
  wholesale_neutral_network: [
    { en: 'The network topology, dimensioning and scalability plan have been technically designed and documented.', es: 'La topología, el dimensionamiento y el plan de escalabilidad de la red están diseñados y documentados técnicamente.' },
    { en: 'The network is designed for open, non-discriminatory multi-operator access, with interconnection to REFEFO or other wholesale networks planned or secured.', es: 'La red está diseñada para acceso abierto y no discriminatorio multioperador, con interconexión a la REFEFO u otras redes mayoristas planificada o asegurada.' },
    { en: 'An active or passive network sharing scheme (e.g. RAN sharing) and a post-deployment operation & maintenance plan are defined.', es: 'Está definido un esquema de compartición de red activa o pasiva (ej. RAN sharing) y un plan de operación y mantenimiento posterior al despliegue.' },
  ],
  ai_datacenter: [
    { en: 'Power supply capacity (grid connection or on-site generation) is secured or contracted.', es: 'La capacidad de suministro eléctrico (conexión a la red o generación en sitio) está asegurada o contratada.' },
    { en: 'The cooling system design accounts for projected compute density and local climate.', es: 'El diseño del sistema de refrigeración considera la densidad de cómputo proyectada y el clima local.' },
    { en: 'Redundancy (N+1/2N) and uptime SLAs are defined for critical infrastructure.', es: 'La redundancia (N+1/2N) y los SLA de disponibilidad están definidos para la infraestructura crítica.' },
  ],
  satellite_constellation: [
    { en: 'Orbital slot / frequency coordination filings (ITU or national) have been submitted or secured.', es: 'Las presentaciones de coordinación orbital/frecuencia (UIT o nacional) fueron enviadas o aseguradas.' },
    { en: 'The launch provider and manufacturing timeline are contracted or well defined.', es: 'El proveedor de lanzamiento y el cronograma de fabricación están contratados o bien definidos.' },
    { en: 'The ground station network and gateway infrastructure plan is in place.', es: 'El plan de red de estaciones terrestres e infraestructura de gateway está definido.' },
  ],
  early_warning_system: [
    { en: 'The dissemination technology and standard (Cell Broadcast/CAP, EAS-style interruption, etc.) are defined and the target dissemination time is documented.', es: 'La tecnología y el estándar de difusión (Cell Broadcast/CAP, interrupción estilo EAS, etc.) están definidos y el tiempo objetivo de difusión está documentado.' },
    { en: 'Coordination with hazard-detection sources (meteorological/seismological service, civil defense) and dissemination partners (mobile operators, broadcasters) is secured or well advanced.', es: 'La coordinación con las fuentes de detección de riesgo (servicio meteorológico/sismológico, defensa civil) y los socios de difusión (operadores móviles, radiodifusores) está asegurada o muy avanzada.' },
    { en: 'A redundancy/resilience plan and a periodic testing & public awareness plan exist for the system.', es: 'Existe un plan de redundancia/resiliencia y un plan de pruebas periódicas y concientización pública para el sistema.' },
  ],
  passive_infrastructure: [
    { en: 'The passive assets to be shared (poles, ducts, chambers, towers, dark fiber, etc.) are inventoried, with owner, location, capacity and technical condition documented.', es: 'Los activos pasivos a compartir (postes, ductos, cámaras, torres, fibra oscura, etc.) están inventariados, con propietario, ubicación, capacidad y estado técnico documentados.' },
    { en: 'Access/sharing agreements or a clear regulatory path with the infrastructure owner(s) are in place, under non-discriminatory and technically viable conditions.', es: 'Existen acuerdos de acceso/comparticion o un camino regulatorio claro con el/los propietario/s de la infraestructura, en condiciones no discriminatorias y técnicamente viables.' },
    { en: 'A cost-based tariff or remuneration methodology for using the shared infrastructure is defined or referenced.', es: 'Está definida o referenciada una metodología de tarifa o remuneración basada en costos para el uso de la infraestructura compartida.' },
  ],
  private_network: [
    { en: 'The spectrum for the private network is secured or in process (e.g. a SPIBA authorization in the 2.3–2.4 GHz band under ENACOM Res. 1111/2025, or an equivalent regime), with the license holder being the operating company itself.', es: 'El espectro para la red privada está asegurado o en trámite (por ejemplo, una autorización SPIBA en la banda de 2,3–2,4 GHz según la Res. ENACOM 1111/2025, o un régimen equivalente), con la empresa operadora como titular.' },
    { en: 'Radio coverage and capacity across the operational perimeter (mine, oilfield, plant, port or farm) are designed, including sites, backhaul (fiber/microwave) and satellite backup for isolated areas.', es: 'La cobertura y la capacidad radio en todo el perímetro operativo (mina, yacimiento, planta, puerto o campo) están diseñadas, incluyendo sitios, backhaul (fibra/microondas) y respaldo satelital para zonas aisladas.' },
    { en: 'Integration with operational systems (SCADA, telemetry/IoT, autonomous fleet, safety systems), edge processing needs, cybersecurity and the operation & maintenance model are defined.', es: 'Están definidos la integración con los sistemas operativos (SCADA, telemetría/IoT, flota autónoma, sistemas de seguridad), las necesidades de procesamiento edge, la ciberseguridad y el modelo de operación y mantenimiento.' },
  ],
  other: [
    { en: 'Technical specifications and requirements specific to this project type are documented.', es: 'Las especificaciones técnicas y requisitos específicos de este tipo de proyecto están documentados.' },
    { en: 'Specialized permits or certifications required for this project type are identified.', es: 'Se identificaron los permisos o certificaciones especializadas que requiere este tipo de proyecto.' },
    { en: 'Key technology or vendor dependencies specific to this project are understood.', es: 'Se comprenden las dependencias clave de tecnología o proveedores específicas de este proyecto.' },
  ],
};

// One bilingual improvement tip per dimension (8 generic + 6 type-specific
// keys) — used as the gap roadmap "action" text for any dimension that
// scores low enough to be flagged.
const RECOMMENDATION_TIPS = {
  legal_regulatory: { en: 'Prioritize closing regulatory and permitting gaps — this is often the single biggest blocker to progressing past Concept Stage.', es: 'Priorizá cerrar las brechas regulatorias y de permisos — suele ser el mayor bloqueo para avanzar más allá de la Etapa de Concepto.' },
  technical_maturity: { en: 'Advance the technical design and vet equipment vendors to reduce execution risk.', es: 'Avanzá el diseño técnico y evaluá proveedores de equipamiento para reducir el riesgo de ejecución.' },
  financial_robustness: { en: 'Build or refine a stress-tested financial model backed by real market data.', es: 'Construí o refiná un modelo financiero sometido a pruebas de estrés y respaldado por datos reales de mercado.' },
  sponsor_capacity: { en: "Strengthen the sponsor's track record documentation or bring in an experienced co-sponsor/EPC partner.", es: 'Reforzá la documentación de experiencia del sponsor o sumá un co-sponsor/socio EPC con trayectoria.' },
  market_demand: { en: 'Commission demand studies or secure anchor customer commitments to de-risk the revenue case.', es: 'Encargá estudios de demanda o asegurá compromisos de clientes ancla para reducir el riesgo del caso de ingresos.' },
  environmental_social: { en: 'Complete the environmental and social impact assessment and document stakeholder consultation.', es: 'Completá la evaluación de impacto ambiental y social y documentá la consulta con las partes interesadas.' },
  risk_mitigation: { en: 'Formalize a risk register with mitigation measures and, where relevant, insurance or guarantee mechanisms.', es: 'Formalizá un registro de riesgos con medidas de mitigación y, cuando corresponda, mecanismos de seguro o garantía.' },
  governance_reporting: { en: 'Establish clear governance structures and reporting/monitoring mechanisms before seeking investment.', es: 'Establecé estructuras de gobernanza claras y mecanismos de reporte/monitoreo antes de buscar inversión.' },
  route_feasibility: { en: 'Complete the marine route survey and secure landing station permits early — these have long lead times.', es: 'Completá el estudio de ruta marina y asegurá los permisos de las estaciones de aterrizaje temprano — tienen plazos largos.' },
  rollout_readiness: { en: 'Lock down right-of-way and duct/pole access agreements before finalizing the rollout schedule.', es: 'Asegurá los acuerdos de derecho de paso y acceso a ductos/postes antes de finalizar el cronograma de despliegue.' },
  spectrum_site_readiness: { en: 'Secure spectrum allocation and complete line-of-sight studies before committing to a deployment timeline.', es: 'Asegurá la asignación de espectro y completá los estudios de línea de vista antes de comprometer un cronograma de despliegue.' },
  neutrality_interconnection_readiness: { en: 'Finalize the network topology/dimensioning design and secure REFEFO interconnection and a network-sharing (RAN sharing) scheme — these are the criteria ENACOM weighs most heavily for Red Mayorista Neutral eligibility.', es: 'Finalizá el diseño de topología/dimensionamiento de la red y asegurá la interconexión con la REFEFO y un esquema de compartición de red (RAN sharing) — son los criterios que ENACOM pondera con más peso para la elegibilidad de la Red Mayorista Neutral.' },
  power_cooling_readiness: { en: 'Contract power capacity and finalize the cooling design early — these typically drive the critical path.', es: 'Contratá la capacidad eléctrica y finalizá el diseño de refrigeración temprano — suelen definir el camino crítico.' },
  orbital_spectrum_coordination: { en: 'Advance orbital/frequency coordination filings and lock in launch provider terms — both have long regulatory lead times.', es: 'Avanzá las presentaciones de coordinación orbital/frecuencia y cerrá los términos con el proveedor de lanzamiento — ambos tienen plazos regulatorios largos.' },
  alert_dissemination_readiness: { en: 'Lock down the dissemination technology/standard and formalize coordination agreements with hazard-detection sources and mobile operators/broadcasters early — track each one in the project\'s Roadmaps checklist.', es: 'Definí la tecnología/estándar de difusión y formalizá temprano los convenios de coordinación con las fuentes de detección de riesgo y los operadores móviles/radiodifusores — trackealos en el checklist de Hojas de ruta del proyecto.' },
  shared_access_readiness: { en: 'Complete the asset inventory and formalize access/sharing agreements (or the regulatory path to them) with each infrastructure owner before committing to a deployment timeline.', es: 'Completá el inventario de activos y formalizá los acuerdos de acceso/comparticion (o el camino regulatorio hacia ellos) con cada propietario de infraestructura antes de comprometer un cronograma de despliegue.' },
  private_network_readiness: { en: 'Secure the private-network spectrum authorization in the operating company\'s name, and close the coverage design and the integration plan with the operational systems (SCADA, IoT, fleet) before committing to deployment.', es: 'Asegurá la autorización de espectro de la red privada a nombre de la empresa operadora, y cerrá el diseño de cobertura y el plan de integración con los sistemas operativos (SCADA, IoT, flota) antes de comprometer el despliegue.' },
  type_specific_readiness: { en: 'Document the project-specific technical requirements and specialized permits this project type requires.', es: 'Documentá los requisitos técnicos específicos y los permisos especializados que requiere este tipo de proyecto.' },
};

const BAND_RATIONALE = {
  strong: { en: 'Strong self-assessed readiness in this dimension.', es: 'Alta preparación autoevaluada en esta dimensión.' },
  moderate: { en: 'Reasonable readiness, with some room to strengthen.', es: 'Preparación razonable, con margen de mejora.' },
  early: { en: 'Early-stage readiness — meaningful gaps remain.', es: 'Preparación incipiente — quedan brechas importantes.' },
  limited: { en: 'Limited readiness — this dimension needs significant work.', es: 'Preparación limitada — esta dimensión necesita trabajo significativo.' },
};

function bandRationale(score, lang) {
  const band = score >= 80 ? 'strong' : score >= 60 ? 'moderate' : score >= 40 ? 'early' : 'limited';
  return BAND_RATIONALE[band][lang];
}

// One deterministic financing suggestion per readiness stage — a light
// rule-based stand-in for the AI-only Multilateral Finance Navigator™,
// reusing the same mechanism names api/analyze-project.js draws from.
const STAGE_FINANCING_SUGGESTION = {
  'Concept Stage': {
    mechanism: 'Development Finance Institutions',
    rationale: { en: 'Concept-stage projects typically need advisory support and early-stage grant or concessional funding before commercial capital becomes available.', es: 'Los proyectos en etapa de concepto suelen necesitar apoyo de asesoría y financiamiento concesional o de subvención en etapa temprana antes de que el capital comercial esté disponible.' },
  },
  'Early Structuring': {
    mechanism: 'Blended Finance',
    rationale: { en: 'Blended finance can de-risk early-structuring projects enough to attract larger commercial co-investors.', es: 'El financiamiento combinado puede reducir el riesgo de proyectos en estructuración temprana lo suficiente como para atraer coinversores comerciales de mayor escala.' },
  },
  'Advanced Structuring': {
    mechanism: 'Public-Private Partnerships',
    rationale: { en: 'Advanced-structuring projects are often well positioned for a PPP structure once remaining gaps are closed.', es: 'Los proyectos en estructuración avanzada suelen estar bien posicionados para una estructura de APP una vez cerradas las brechas restantes.' },
  },
  'Investment Ready': {
    mechanism: 'Project Finance',
    rationale: { en: 'Investment-ready projects are typically well suited to standard non-recourse project finance structures.', es: 'Los proyectos listos para inversión suelen ser aptos para estructuras estándar de financiamiento de proyectos sin recurso.' },
  },
};

// Suggested whenever a last-mile project reports a beneficiary_count —
// regulator-administered Universal Service Funds (e.g. ENACOM's Fondo de
// Servicio Universal in Argentina) specifically fund underserved-area
// buildout measured by exactly this metric, and are a much more likely
// fit than the generic stage-based suggestion below for that profile.
const USF_SUGGESTION = {
  mechanism: 'Universal Service Funds',
  rationale: {
    en: 'This project reports a concrete number of beneficiaries reached in an underserved area — a strong fit for a national Universal Service Fund’s subsidized-rate credit or grant line (e.g. ENACOM’s Fondo de Servicio Universal in Argentina).',
    es: 'Este proyecto reporta una cantidad concreta de beneficiarios alcanzados en una zona desatendida — un buen candidato para una línea de crédito a tasa subsidiada o subsidio de un Fondo de Servicio Universal nacional (por ejemplo, el Fondo de Servicio Universal de ENACOM en Argentina).',
  },
};
const USF_ELIGIBLE_TYPES = ['fiber_backbone_last_mile', 'fixed_wireless_access', 'wholesale_neutral_network'];

function stageForScore(score) {
  if (score <= 25) return 'Concept Stage';
  if (score <= 50) return 'Early Structuring';
  if (score <= 75) return 'Advanced Structuring';
  return 'Investment Ready';
}

/* Picks the right-language text out of a framework_analysis row — see
   migration_v40_bilingual_analysis.sql. dimensions/gap_roadmap/
   financing_recommendations/summary (unsuffixed) are always Spanish; the
   _en columns are the English translation, written by
   /api/analyze-project.js for any analysis run after that migration, and
   otherwise null (not translated yet). Falls back to the Spanish field
   whenever the English one is missing/empty for a given item, so English
   viewers of an untranslated (or partially translated) analysis still see
   real text instead of a blank — never mixed with the manual-assessment
   recompute path in app/project.html, which already produces text in the
   current language directly and has no _en columns to look at (their
   absence just means every fallback below resolves to the value already
   computed in the right language, a no-op).
   `a` can be null/undefined (nothing analyzed yet) — passed straight
   through. */
function localizeAnalysis(a, lang) {
  if (!a) return a;
  if (lang !== 'en') return a;

  const dims = a.dimensions || {};
  const dimsEn = a.dimensions_en || {};
  const dimensions = {};
  Object.keys(dims).forEach((key) => {
    const es = dims[key] || {};
    const en = dimsEn[key] || {};
    dimensions[key] = {
      score: es.score,
      rationale: en.rationale || es.rationale,
    };
  });

  const gapEn = Array.isArray(a.gap_roadmap_en) ? a.gap_roadmap_en : [];
  const gapRoadmap = (a.gap_roadmap || []).map((item, i) => ({
    priority: item.priority,
    action: (gapEn[i] && gapEn[i].action) || item.action,
  }));

  const finEn = Array.isArray(a.financing_recommendations_en) ? a.financing_recommendations_en : [];
  const financingRecommendations = (a.financing_recommendations || []).map((item, i) => ({
    mechanism: item.mechanism,
    rationale: (finEn[i] && finEn[i].rationale) || item.rationale,
  }));

  return Object.assign({}, a, {
    dimensions,
    gap_roadmap: gapRoadmap,
    financing_recommendations: financingRecommendations,
    summary: a.summary_en || a.summary,
  });
}

/* Maps a raw 0-100 Investment Readiness Index™ score straight to the same
   'stage-concept'/'stage-early'/'stage-advanced'/'stage-ready' CSS suffix
   effectiveStatusClass() derives from a project's workflow readiness_stage
   (see .status-pill.stage-* in assets/style.css) — single source of truth
   for the score->color bands (<=25 / <=50 / <=75 / >75) so any UI that
   wants to color-code a raw score (e.g. dashboard.html's per-row Self-
   Assessment/AI Analysis badges) reuses stageForScore()'s exact thresholds
   instead of re-deriving them. Returns '' for a null/non-numeric score. */
function scoreBandClass(score) {
  const n = Number(score);
  if (score == null || Number.isNaN(n)) return '';
  const byStage = {
    'Concept Stage': 'stage-concept',
    'Early Structuring': 'stage-early',
    'Advanced Structuring': 'stage-advanced',
    'Investment Ready': 'stage-ready',
  };
  return byStage[stageForScore(n)] || '';
}

/* Ordered list of the 9 dimensions (8 generic + 1 type-specific) for a
   given project_type, each with its 3 bilingual Likert questions. This is
   what app/assessment.html renders as the questionnaire. */
function assessmentQuestionSet(projectType) {
  const typeKey = TYPE_DIMENSION_KEY[projectType] || TYPE_DIMENSION_KEY.other;
  const typeQuestions = TYPE_DIMENSION_QUESTIONS[projectType] || TYPE_DIMENSION_QUESTIONS.other;
  const generic = DIMENSION_ORDER.map((key) => ({ key, questions: ASSESSMENT_QUESTIONS[key] }));
  return [...generic, { key: typeKey, questions: typeQuestions }];
}

/* Scores a completed questionnaire. `answers` is { [dimensionKey]: [1-5, 1-5, 1-5] }
   for all 9 dimensions returned by assessmentQuestionSet(). Returns the
   same shape framework_analysis rows use (overall_score/stage/dimensions/
   gap_roadmap/financing_recommendations/summary), so project.html renders
   a manual result exactly like an AI one. */
function computeManualAssessment(projectType, answers, { beneficiaryCount } = {}) {
  const lang = currentLang();
  const set = assessmentQuestionSet(projectType);

  const dimensions = {};
  let sum = 0;
  set.forEach(({ key }) => {
    const vals = (answers[key] || []).map(Number).filter((n) => n >= 1 && n <= 5);
    const score = vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / (vals.length * 5)) * 100) : 0;
    dimensions[key] = { score, rationale: bandRationale(score, lang) };
    sum += score;
  });
  const overallScore = Math.round(sum / set.length);
  const stage = stageForScore(overallScore);

  const gapRoadmap = set
    .map(({ key }) => ({ key, score: dimensions[key].score }))
    .filter((d) => d.score < 70)
    .sort((a, b) => a.score - b.score)
    .slice(0, 6)
    .map((d) => ({
      priority: d.score < 40 ? 'high' : d.score < 60 ? 'medium' : 'low',
      action: (RECOMMENDATION_TIPS[d.key] && RECOMMENDATION_TIPS[d.key][lang]) || '',
    }));

  const financingRecommendations = [];
  if (Number(beneficiaryCount) > 0 && USF_ELIGIBLE_TYPES.includes(projectType)) {
    financingRecommendations.push({ mechanism: USF_SUGGESTION.mechanism, rationale: USF_SUGGESTION.rationale[lang] });
  }
  const financeSuggestion = STAGE_FINANCING_SUGGESTION[stage];
  if (financeSuggestion) {
    financingRecommendations.push({ mechanism: financeSuggestion.mechanism, rationale: financeSuggestion.rationale[lang] });
  }

  const lowest = set
    .map(({ key }) => ({ key, score: dimensions[key].score }))
    .sort((a, b) => a.score - b.score)[0];
  const lowestLabel = lowest ? dimLabelLookup(lowest.key, lang) : '';
  const stageLabel = READINESS_STAGE_LABELS[stage] ? READINESS_STAGE_LABELS[stage][lang] : stage;
  const summary = lang === 'es'
    ? `Puntaje de preparación autoevaluado de ${overallScore}/100 (${stageLabel}), según tus respuestas al cuestionario de 9 dimensiones. Foco prioritario: ${lowestLabel}.`
    : `Self-assessed readiness score of ${overallScore}/100 (${stageLabel}), based on your answers to the 9-dimension questionnaire. Priority focus: ${lowestLabel}.`;

  return { overall_score: overallScore, stage, dimensions, gap_roadmap: gapRoadmap, financing_recommendations: financingRecommendations, summary };
}

/* ---------- FSU Scoring (ENACOM Resolución 359/2025) ----------
   A separate, deterministic, ENACOM-specific 100-point selection-scoring
   matrix — distinct from the Investment Readiness Index™ above — published
   in ENACOM's "Manual Estratégico de Elaboración de Proyectos: Obtención
   del Certificado de Elegibilidad ENACOM" for MiPyME/Cooperativa projects
   applying to the Fondo de Servicio Universal (FSU). Originally offered
   only for fiber-to-the-home / last-mile projects (the criteria — GPON/
   XGS-PON, splitter ratios, fiber-penetration math — only make sense for
   FTTx), it's now also offered to any project applying under the Programa
   "Financiamiento y Apoyo a Proveedores de Servicios de TIC" (FATIC, Res.
   ENACOM 950/25) umbrella — Mercado de Capitales, TASU or the general/
   equipment línea — since all three are FSU-funded financing lines that
   span whatever infrastructure category the applicant is pursuing (see
   PLATFORM_SETUP.md's "Program-level templates" section). See the
   fsu_scoring table comment in supabase/schema.sql for the full citation
   and rationale. */

const FSU_SCORING_ELIGIBLE_TYPE = 'fiber_backbone_last_mile';

/* Program-level template_keys — see PROGRAM_TEMPLATES above — whose
   underlying financing line is FSU-funded, regardless of the applicant's
   own project_type: the three FATIC (Financiamiento y Apoyo a Proveedores
   de Servicios de TIC) lines, plus the "Red Mayorista Neutral" Program
   (ENACOM Resolución 951/2025, WHOLESALE_NEUTRAL_NETWORK_PROGRAM_TEMPLATE
   above — added to this list belatedly; it predates the FATIC lines but
   was originally left out of this array, which meant a project applying
   to it never unlocked FSU Scoring even though it's just as FSU-funded).
   A project applying under a Program tagged with any of these also unlocks
   FSU Scoring, whatever infrastructure category it's actually pursuing. */
const FSU_SCORING_ELIGIBLE_PROGRAM_TEMPLATES = [
  'capital_markets_debt_financing',
  'tasu_subsidized_rate_credit',
  'fatic_general_equipment_provision',
  'wholesale_neutral_network_program',
];

/* Single source of truth for "does this project get the FSU Scoring tab?" —
   used by app/project.html (to show/hide the link), app/fsu-scoring.html
   (to guard the page itself), app/investment-proposal.html and
   app/dashboard.html. `project` is a row from getProject()/listProjects(),
   which embeds `programs(name, name_en, template_key)` — that's the project's
   primary/preparation Program (projects.program_id).

   `appliedPrograms` is optional: the array a caller gets from
   listProjectPrograms(projectId)/listProjectProgramsForProjects(), i.e. the
   Programs the project has actually *applied to* as financing lines
   (project_programs — see migration_v21). A project can be FSU-funded via
   either path independently — e.g. it applied to "FSU — Red Mayorista
   Neutral" through "Aplicar a Programa" without ever setting that Program
   as its primary one — so both are checked. Callers that haven't fetched
   project_programs yet (or can't, e.g. an older cached call site) can omit
   the second argument; this then only checks project_type/primary program,
   same as before this was added. */
function isFsuScoringEligible(project, appliedPrograms) {
  if (!project) return false;
  if (project.project_type === FSU_SCORING_ELIGIBLE_TYPE) return true;
  const templateKey = project.programs && project.programs.template_key;
  if (FSU_SCORING_ELIGIBLE_PROGRAM_TEMPLATES.includes(templateKey)) return true;
  if (Array.isArray(appliedPrograms)) {
    return appliedPrograms.some((row) => {
      const appliedKey = row && row.programs && row.programs.template_key;
      return FSU_SCORING_ELIGIBLE_PROGRAM_TEMPLATES.includes(appliedKey);
    });
  }
  return false;
}

const FSU_MODELO_NEGOCIO_OPTIONS = [
  { value: 'mayorista_neutral', en: 'Wholesale Open Access (fine even if it also sells retail)', es: 'Mayorista Neutral / Open Access (puede además vender minorista)' },
  { value: 'minorista_exclusiva', en: 'Retail-exclusive network', es: 'Red Minorista Exclusiva' },
];

const FSU_TECNOLOGIA_OPTIONS = [
  { value: 'xgs_pon', en: 'XGS-PON (10G symmetric)', es: 'XGS-PON (10G Simétrico)' },
  { value: 'gpon', en: 'Standard GPON', es: 'GPON estándar' },
];

const FSU_SALTO_TECNOLOGICO_OPTIONS = [
  { value: 'area_blanca', en: 'White area (no prior fixed-line network)', es: 'Área Blanca (sin red fija previa)' },
  { value: 'migracion_cobre_wireless', en: 'Migration from copper/wireless to fiber', es: 'Migración de Cobre/Wireless a Fibra' },
];

const FSU_CAPACIDAD_TECNICA_OPTIONS = [
  { value: 'mas_5', en: '5+ years operating in TIC', es: '+5 años en TIC' },
  { value: 'entre_2_y_5', en: '2 to 5 years operating in TIC', es: '+2 años y menos de 5 años en TIC' },
  { value: 'menos_2', en: 'Less than 2 years operating in TIC', es: 'Menos de 2 años en TIC' },
];

// Bilingual per-criterion label + point cap, in the manual's table order —
// used to render the live breakdown in app/fsu-scoring.html.
const FSU_CRITERIA_META = [
  { key: 'score_penetracion', max: 20, en: 'Low Fiber Penetration', es: 'Baja Penetración de Fibra' },
  { key: 'score_modelo_negocio', max: 20, en: 'Business Model', es: 'Modelo de Negocio' },
  { key: 'score_tecnologia', max: 15, en: 'Technology Edge', es: 'Vanguardia Tecnológica' },
  { key: 'score_velocidad', max: 15, en: 'Average Speed Uplift', es: 'Mejora de Velocidad Media' },
  { key: 'score_salto_tecnologico', max: 10, en: 'Technology Leap', es: 'Salto Tecnológico' },
  { key: 'score_densidad', max: 10, en: 'Population Density', es: 'Densidad Poblacional' },
  { key: 'score_capacidad_tecnica', max: 10, en: 'Technical Track Record', es: 'Capacidad Técnica' },
];

/* Pure function — replicates the manual's published point table exactly.
   `inputs` uses the same camelCase field names app/fsu-scoring.html's form
   collects; returns the snake_case shape the fsu_scoring table stores
   (score_* columns + score_total + the two computed percentages), so the
   caller can spread the result straight into an upsert() payload. */
function computeFsuScore(inputs) {
  const {
    totalHogares, accesosFibra,
    modeloNegocio,
    tecnologia,
    velocidadActualMbps, velocidadPropuestaMbps,
    saltoTecnologico,
    poblacionLocalidad,
    anosCapacidadTecnica,
  } = inputs || {};

  // 1. Baja Penetración de Fibra (max 20) — < 15%: 20, 15%–38%: 15, > 38%: 0
  let penetracionPct = null;
  let scorePenetracion = 0;
  const hogares = Number(totalHogares);
  const accesos = Number(accesosFibra);
  if (hogares > 0 && accesos >= 0) {
    penetracionPct = (accesos / hogares) * 100;
    if (penetracionPct < 15) scorePenetracion = 20;
    else if (penetracionPct <= 38) scorePenetracion = 15;
    else scorePenetracion = 0;
  }

  // 2. Modelo de Negocio (max 20) — Mayorista Neutral: 20, Minorista Exclusiva: 5
  const scoreModeloNegocio = modeloNegocio === 'mayorista_neutral' ? 20 : modeloNegocio === 'minorista_exclusiva' ? 5 : 0;

  // 3. Vanguardia Tecnológica (max 15) — XGS-PON: 15, GPON: 5
  const scoreTecnologia = tecnologia === 'xgs_pon' ? 15 : tecnologia === 'gpon' ? 5 : 0;

  // 4. Mejora de Velocidad Media (max 15) — manual defines a single tier:
  // elevación > 300% => 15 pts (no partial credit specified below that).
  let mejoraVelocidadPct = null;
  let scoreVelocidad = 0;
  const v1 = Number(velocidadActualMbps);
  const v2 = Number(velocidadPropuestaMbps);
  if (v1 > 0 && v2 >= 0) {
    mejoraVelocidadPct = ((v2 - v1) / v1) * 100;
    scoreVelocidad = mejoraVelocidadPct > 300 ? 15 : 0;
  }

  // 5. Salto Tecnológico (max 10) — Área Blanca: 10, Migración Cobre/Wireless: 5
  const scoreSaltoTecnologico = saltoTecnologico === 'area_blanca' ? 10 : saltoTecnologico === 'migracion_cobre_wireless' ? 5 : 0;

  // 6. Densidad Poblacional (max 10) — <= 50.000 hab: 10, 50.001–100.000: 5, > 100.000: 0
  let scoreDensidad = 0;
  const poblacion = Number(poblacionLocalidad);
  if (poblacion > 0) {
    if (poblacion <= 50000) scoreDensidad = 10;
    else if (poblacion <= 100000) scoreDensidad = 5;
    else scoreDensidad = 0;
  }

  // 7. Capacidad Técnica (max 10) — +5 años: 10, 2–5 años: 5, < 2 años: 0
  const scoreCapacidadTecnica = anosCapacidadTecnica === 'mas_5' ? 10 : anosCapacidadTecnica === 'entre_2_y_5' ? 5 : 0;

  const scoreTotal = scorePenetracion + scoreModeloNegocio + scoreTecnologia + scoreVelocidad
    + scoreSaltoTecnologico + scoreDensidad + scoreCapacidadTecnica;

  return {
    penetracion_pct: penetracionPct != null ? Math.round(penetracionPct * 10) / 10 : null,
    mejora_velocidad_pct: mejoraVelocidadPct != null ? Math.round(mejoraVelocidadPct * 10) / 10 : null,
    score_penetracion: scorePenetracion,
    score_modelo_negocio: scoreModeloNegocio,
    score_tecnologia: scoreTecnologia,
    score_velocidad: scoreVelocidad,
    score_salto_tecnologico: scoreSaltoTecnologico,
    score_densidad: scoreDensidad,
    score_capacidad_tecnica: scoreCapacidadTecnica,
    score_total: scoreTotal,
  };
}

// Purely a UX aid for coloring/labeling the total score badge — NOT an
// official ENACOM eligibility cutoff (the manual publishes the point table
// but no pass/fail threshold for the Certificado de Elegibilidad itself).
function fsuScoreBand(score) {
  if (score >= 80) return 'strong';
  if (score >= 60) return 'moderate';
  if (score >= 40) return 'early';
  return 'limited';
}

function currentLang() {
  return document.documentElement.getAttribute('lang') === 'es' ? 'es' : 'en';
}

function labelFor(list, value, lang) {
  const item = list.find((i) => i.value === value);
  if (!item) return value;
  return item[lang] || item.en;
}

/* Turns a filled-in project-template answer set (see PROJECT_TEMPLATES)
   into a structured plain-text block, ready to drop into (or prepend to)
   the free-text projects.description field. Skips any section/field left
   blank entirely, so a partially-filled template still compiles cleanly.
   `answers` is a flat { fieldKey: value } object (select fields store the
   option value; compiled here to the option's localized label). */
function compileTemplateAnswers(template, answers, lang) {
  if (!template || !answers) return '';
  const L = lang === 'es' ? 'es' : 'en';
  const heading = template.title[L] || template.title.en;
  const lines = [`${heading.toUpperCase()}`];
  template.sections.forEach((section) => {
    const fieldLines = [];
    section.fields.forEach((field) => {
      const raw = answers[field.key];
      if (raw === undefined || raw === null || String(raw).trim() === '') return;
      const label = (field.label[L] || field.label.en);
      let value = raw;
      if (field.type === 'select') {
        const opt = (field.options || []).find((o) => o.value === raw);
        value = opt ? (opt[L] || opt.en) : raw;
      }
      fieldLines.push(`- ${label}: ${value}`);
    });
    if (fieldLines.length) {
      const secTitle = section.title[L] || section.title.en;
      lines.push('', secTitle, ...fieldLines);
    }
  });
  if (template.notesField) {
    const notes = answers[template.notesField.key];
    if (notes && String(notes).trim()) {
      const notesLabel = template.notesField.label[L] || template.notesField.label.en;
      lines.push('', notesLabel, notes.trim());
    }
  }
  return lines.join('\n');
}

/* Flattens a template's {sections:[{fields:[...]}]} shape into one array of
   {key, label, type, options} — used both to build a "which fields does
   this template have" list for the shared-answer pool (see
   mergeSharedFieldAnswers()/autofillTemplateAnswers() below) and to send
   to /api/extract-template-data.js. `label`/`options` are resolved to the
   current UI language (a plain string / array of {value,label}) since
   that's all the extraction endpoint and the pool need — the template
   registry's bilingual {en,es} shape is purely a UI concern otherwise.
   Deliberately excludes notesField — it's a free-form catch-all, not a
   discrete fact worth extracting or caching in the pool. */
/* ---------- Comparing document values with project values ----------
   Pablo, nov 2026 (HUB Digital Chubut): the document-review modal kept
   proposing "changes" that were the same fact written differently —
   "IAA - Ingenieros Argentinos Asociados" vs "Ingenieros Argentinos
   Asociados", "200 Tbps" vs "200", or a description the AI simply worded
   differently. These decide what counts as the same value. */
function normalizeForCompare(v) {
  return String(v == null ? '' : v)
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
// Short values: equal after normalizing, or one contains the other
// ("200" ⊂ "200 tbps", "ingenieros argentinos asociados" ⊂ "iaa ingenieros
// argentinos asociados"). Never for values under 3 characters.
function sameShortValue(a, b) {
  const x = normalizeForCompare(a);
  const y = normalizeForCompare(b);
  if (x === y) return true;
  if (!x || !y) return false;
  const [shorter, longer] = x.length <= y.length ? [x, y] : [y, x];
  if (shorter.length < 3) return false;
  return (` ${longer} `).includes(` ${shorter} `);
}
// The facts in a free text: its numbers and its capitalized words (not
// the first word of a sentence). Two texts with the same facts are the
// same text reworded.
function textFacts(text) {
  const raw = String(text || '');
  const nums = new Set((raw.match(/\d+(?:[.,]\d+)*/g) || []).map((n) => n.replace(/[.,]/g, '')));
  const nouns = new Set();
  raw.split(/(?<=[.!?:;])\s+|\n+/).forEach((sentence) => {
    sentence.split(/[\s,()"“”]+/).filter(Boolean).forEach((w, i) => {
      if (i === 0) return;
      const clean = w.replace(/[^\p{L}\p{N}‑-]/gu, '');
      if (clean.length > 1 && /^\p{Lu}/u.test(clean)) {
        nouns.add(normalizeForCompare(clean).replace(/ /g, ''));
        // "Uruguay‑Rawson" also counts as mentioning Uruguay and Rawson.
        clean.split(/[‑-]/).filter((part) => part.length > 1).forEach((part) => nouns.add(normalizeForCompare(part)));
      }
    });
  });
  return { nums, nouns };
}
// True when `proposed` brings no number or proper noun that `current`
// doesn't already have — i.e. it's a rewording (possibly shorter), not new
// information. Used for long texts in the "Detectar datos" flow, where
// there's no previous version to compare against.
function textAddsNoFacts(current, proposed) {
  if (!String(current || '').trim()) return false;
  const c = textFacts(current);
  const p = textFacts(proposed);
  return [...p.nums].every((n) => c.nums.has(n)) && [...p.nouns].every((n) => c.nouns.has(n));
}
function phaseSignature(ph) {
  const num = (v) => (v === null || v === undefined || v === '' ? '' : String(Math.round(Number(v))));
  return [
    normalizeForCompare(ph.name),
    num(ph.budgetAmount ?? ph.budget_amount),
    num(ph.budgetAmountUsd ?? ph.budget_amount_usd),
    num(ph.durationValue ?? ph.duration_value),
    (ph.durationUnit ?? ph.duration_unit) || '',
  ].join('|');
}
function samePhaseList(a, b) {
  if ((a || []).length !== (b || []).length) return false;
  return (a || []).every((ph, i) => {
    const other = b[i];
    if (!sameShortValue(ph.name, other.name)) return false;
    const [, ...restA] = phaseSignature(ph).split('|');
    const [, ...restB] = phaseSignature(other).split('|');
    return restA.join('|') === restB.join('|');
  });
}

function flattenTemplateFields(template, lang) {
  if (!template) return [];
  const L = lang === 'es' ? 'es' : 'en';
  const out = [];
  template.sections.forEach((section) => {
    section.fields.forEach((field) => {
      out.push({
        key: field.key,
        label: field.label[L] || field.label.en,
        type: field.type,
        required: !!field.required,
        section: section.title[L] || section.title.en,
        options: field.type === 'select'
          ? (field.options || []).map((o) => ({ value: o.value, label: o[L] || o.en }))
          : undefined,
      });
    });
  });
  return out;
}

/* Which of a template's `required: true` fields (see PROJECT_TEMPLATES —
   right now only a hand-picked subset per template: the fields that most
   directly drive investment readiness/eligibility for that project type,
   e.g. PUE/Tier/CAPEX for a datacenter or the Investment Readiness Index™
   evidence-by-dimension block for a submarine cable) are still unanswered
   in `answers` (same flat {fieldKey: value} shape flattenTemplateFields()
   and compileTemplateAnswers() use). Same "empty" definition
   renderTechDataView() (app/project.html) already uses for a filled
   answer: null/undefined or a blank/whitespace-only string. Returns
   flattened field objects (key/label/section), in template order, so a
   caller can list them grouped by section without re-deriving anything. */
function missingRequiredTemplateFields(template, answers, lang) {
  if (!template) return [];
  const a = answers || {};
  return flattenTemplateFields(template, lang).filter((f) =>
    f.required && (a[f.key] == null || String(a[f.key]).trim() === '')
  );
}

/* ---------- Framework-derived status (dashboard grid + filters) ----------
   While a project is still in the analysis pipeline, the "status" shown is
   the pipeline state (Submitted / Analyzing / Error). Once the analysis
   completes, the grid shows the actual Investment Readiness Index™ stage
   (Concept Stage / Early Structuring / Advanced Structuring / Investment
   Ready) instead of a generic "Completed" label — that's what makes the
   dashboard's status column and filter "framework-based." */

function effectiveStatusValue(project) {
  if (project.status === 'completed') {
    return project.readiness_stage || 'completed';
  }
  return project.status;
}

function effectiveStatusLabel(project) {
  const value = effectiveStatusValue(project);
  if (READINESS_STAGE_LABELS[value]) return READINESS_STAGE_LABELS[value][currentLang()];
  if (PROJECT_STATUS_LABELS[value]) return PROJECT_STATUS_LABELS[value][currentLang()];
  return value;
}

function effectiveStatusClass(project) {
  if (project.status !== 'completed') return project.status;
  const stage = project.readiness_stage;
  if (stage === 'Investment Ready') return 'stage-ready';
  if (stage === 'Advanced Structuring') return 'stage-advanced';
  if (stage === 'Early Structuring') return 'stage-early';
  if (stage === 'Concept Stage') return 'stage-concept';
  return 'completed';
}

/* Full set of values the status filter dropdown offers — pipeline states
   plus the four framework stages, in the order they should be listed. */
const STATUS_FILTER_VALUES = [
  'submitted', 'analyzing',
  'Concept Stage', 'Early Structuring', 'Advanced Structuring', 'Investment Ready',
  'error',
];

function statusFilterLabel(value) {
  if (READINESS_STAGE_LABELS[value]) return READINESS_STAGE_LABELS[value][currentLang()];
  if (PROJECT_STATUS_LABELS[value]) return PROJECT_STATUS_LABELS[value][currentLang()];
  return value;
}

/* ---------- Auth helpers ---------- */

const INAPlatform = {
  ROLE_TYPES,
  PROJECT_TYPES,
  VERTICALS,
  VERTICAL_TYPE_RELEVANCE,
  RELEVANCE_LEVEL_LABELS,
  COUNTRIES_AMERICAS,
  PROJECT_STATUS_LABELS,
  PROGRAM_ORG_TYPE_LABELS,
  READINESS_STAGE_LABELS,
  DIMENSION_LABELS,
  DIMENSION_ORDER,
  TYPE_DIMENSION_LABELS,
  TYPE_DIMENSION_KEY,
  PRIORITY_LABELS,
  CRITICALITY_LABELS,
  DURATION_UNIT_LABELS,
  COMPLEXITY_LABELS,
  MECHANISM_LABELS,
  STATUS_FILTER_VALUES,
  PLATFORM_ROLE_LABELS,
  currentLang,

  dimensionLabel(key) {
    return dimLabelLookup(key, currentLang());
  },
  /* Financing mechanism names are stored as a stable English key in
     framework_analysis.financing_recommendations[].mechanism (both the AI
     and manual-assessment paths — see the comment above
     MECHANISM_LABELS). Always render through this rather than printing
     the raw value, so it follows the UI language like everything else. */
  financeMechanismLabel(value) {
    const entry = MECHANISM_LABELS[value];
    return entry ? entry[currentLang()] : value;
  },
  assessmentQuestionSet,
  computeManualAssessment,
  priorityLabel(value) {
    const entry = PRIORITY_LABELS[(value || '').toLowerCase()];
    return entry ? entry[currentLang()] : value;
  },
  technicalCriticalityLabel(value) {
    const entry = CRITICALITY_LABELS[(value || '').toLowerCase()];
    return entry ? entry[currentLang()] : value;
  },
  durationUnitLabel(value) {
    const entry = DURATION_UNIT_LABELS[(value || '').toLowerCase()];
    return entry ? entry[currentLang()] : value;
  },
  // "18 months" / "18 meses" — null if no value is set (duration is
  // entirely optional). Ignores duration_unit if duration_value is set but
  // duration_unit isn't (falls back to just the number).
  formatDuration(value, unit) {
    if (value == null || value === '') return null;
    const unitLabel = unit ? this.durationUnitLabel(unit) : '';
    return unitLabel ? `${value} ${unitLabel}` : `${value}`;
  },
  complexityLabel(value) {
    const entry = COMPLEXITY_LABELS[(value || '').toLowerCase()];
    return entry ? entry[currentLang()] : value;
  },
  // "ARS 12,000,000" / "ARS 12.000.000" — used for both budget_amount and
  // fsu_amount so the two render identically. Null if no value is set.
  formatCurrency(value) {
    if (value == null || value === '') return null;
    return 'ARS ' + Number(value).toLocaleString(currentLang() === 'es' ? 'es-AR' : 'en-US');
  },
  // "USD 70,000,000" / "USD 70.000.000" — used for budget_amount_usd and
  // fsu_amount_usd (migration_v38_usd_amounts.sql). Same formatting
  // convention as formatCurrency() above, just with the USD prefix. Null
  // if no value is set.
  formatCurrencyUSD(value) {
    if (value == null || value === '') return null;
    return 'USD ' + Number(value).toLocaleString(currentLang() === 'es' ? 'es-AR' : 'en-US');
  },
  // ARS-equivalent of a USD figure using project.exchange_rate — purely a
  // display helper (see migration_v38_usd_amounts.sql). Returns null
  // unless both usdValue and exchangeRate are present and > 0; never
  // writes back to budget_amount/fsu_amount, so the "real" ARS fields
  // stay whatever the user explicitly entered (or empty).
  usdToArs(usdValue, exchangeRate) {
    if (usdValue == null || usdValue === '' || !exchangeRate) return null;
    const n = Number(usdValue) * Number(exchangeRate);
    return Number.isFinite(n) ? n : null;
  },

  // FSU Scoring (ENACOM Resolución 359/2025) reference data + pure scoring
  // function — see the section above for full documentation.
  FSU_SCORING_ELIGIBLE_TYPE,
  FSU_SCORING_ELIGIBLE_PROGRAM_TEMPLATES,
  isFsuScoringEligible,
  FSU_MODELO_NEGOCIO_OPTIONS,
  FSU_TECNOLOGIA_OPTIONS,
  FSU_SALTO_TECNOLOGICO_OPTIONS,
  FSU_CAPACIDAD_TECNICA_OPTIONS,
  FSU_CRITERIA_META,
  computeFsuScore,
  fsuScoreBand,
  fsuOptionLabel(list, value) { return labelFor(list, value, currentLang()); },
  fsuCriterionLabel(key) {
    const entry = FSU_CRITERIA_META.find((c) => c.key === key);
    return entry ? entry[currentLang()] : key;
  },

  isConfigured() {
    return !!supabaseClient;
  },

  /* Platform access role — 'advisor' can view every project on the
     platform; 'user' (default) only sees/edits their own. Assigned
     manually by an admin via the Supabase Table Editor, never at signup. */
  isAdvisor(profile) {
    return !!profile && profile.role === 'advisor';
  },

  /* Full platform administrator — can view every project (same as
     advisor) plus change any user's role from app/admin.html. Assigned
     the same way advisors are: an existing admin promotes someone from
     the admin panel, or (for the very first admin) via the Supabase
     Table Editor / SQL Editor. */
  isAdmin(profile) {
    return !!profile && profile.role === 'admin';
  },

  /* ---- Configurable-roles system (migration_v46_role_permissions.sql) ----
     Every canManageX() below used to be a flat "advisor or admin" check.
     They're now backed by entityPermission()/has_entity_access(): admin and
     advisor keep EXACTLY the same result as before (entityPermission()
     fast-paths them first, matching the DB function), and a profile with
     role='user' whose assigned custom_role_id grants can_edit on the
     matching entity now also passes — a capability that didn't exist prior
     to this migration. Function names/signatures are unchanged on purpose,
     so no page's call sites needed to change. As always, RLS on the server
     is what actually enforces this; these only decide what the UI shows. */

  /* Generic accessor, for anything that needs a specific entity by name
     (e.g. app/roles.html's own permission matrix, or a future page) rather
     than one of the fixed canManageX() shortcuts below. */
  canViewEntity(profile, entity) {
    return entityPermission(profile, entity).can_view;
  },
  canEditEntity(profile, entity) {
    return entityPermission(profile, entity).can_edit;
  },
  entityScope(profile, entity) {
    return entityPermission(profile, entity).scope;
  },
  /* Row-level helper: does `profile` have edit access to a SPECIFIC row of
     `entity` owned by `ownerId`? Honors scope='own' by comparing ownerId to
     the signed-in profile's own id. Not required by any existing page today
     (projects/risks/roadmaps already have their own hardcoded owner checks
     that this migration deliberately left untouched — see the migration's
     header comment) but exposed for app/roles.html and any future
     finer-grained UI. */
  canEditRow(profile, entity, ownerId) {
    const perm = entityPermission(profile, entity);
    if (!perm.can_edit) return false;
    if (perm.scope === 'own') return !!profile && ownerId === profile.id;
    return true;
  },

  /* Projects (entity 'projects') — the default "Usuario" signup role has
     can_edit:true/scope:'own' here (see migration_v46_role_permissions.sql),
     so any regular self-registered user can still submit their own
     projects exactly as before this RBAC system existed. A custom role
     that doesn't grant 'projects' access at all (e.g. a "Master Data
     Management" role scoped only to 'master_data') gets can_edit:false —
     used by app/dashboard.html to hide the "Submit New Project" button and
     empty-state CTA for a user who has literally no project of their own
     and no permission to create one, instead of prompting them to do
     something they'll just get a permission error on. */
  canManageProjects(profile) {
    return entityPermission(profile, 'projects').can_edit;
  },

  /* Programs can only be created/edited by an advisor, admin, or a custom
     role with edit access on 'initiatives'/'financing' — see
     migration_v46_role_permissions.sql (programs_insert_advisor_or_admin /
     programs_update_own). Used by app/initiatives.html,
     app/financing-programs.html, app/new-program.html and
     app/new-project.html to hide the "Create Program" entry points from
     users without that access, rather than letting them fill out the whole
     form and hit a permission error on submit. This checks BOTH the
     Iniciativas and Financiación entities (OR'd together) since the same
     "Create Program" gate is shared by both flows and the concrete
     program_role is only chosen inside the form — a page that wants a
     precise per-entity check can call canEditEntity(profile,
     'initiatives'|'financing') directly instead. Any signed-in user —
     including standard users — can still SEE every Program and associate a
     project with one; only creating/editing is restricted. */
  canManagePrograms(profile) {
    return entityPermission(profile, 'initiatives').can_edit || entityPermission(profile, 'financing').can_edit;
  },

  /* Roadmaps (see migration_v46_role_permissions.sql, entity 'roadmaps') —
     a project owner can still see their own project's roadmap checklist
     read-only regardless of this (unchanged, handled by RLS directly), but
     browsing/editing roadmap_templates or writing to a project's roadmap
     instance requires can_edit on 'roadmaps' — true for advisor/admin as
     before, or for a custom role granted it. */
  canManageRoadmaps(profile) {
    return entityPermission(profile, 'roadmaps').can_edit;
  },

  /* View-only access to Roadmaps (entity 'roadmaps') — broader than
     canManageRoadmaps() above. Used to gate page/nav visibility so a
     standard user can browse roadmap templates/instances read-only,
     while canManageRoadmaps() still gates create/edit/delete controls. */
  canViewRoadmaps(profile) {
    return entityPermission(profile, 'roadmaps').can_view;
  },

  /* Risk Matrix (entity 'risks') — the project owner still sees their own
     project's risks read-only regardless of this (unchanged), only
     load/edit/delete requires can_edit on 'risks'. */
  canManageRisks(profile) {
    return entityPermission(profile, 'risks').can_edit;
  },

  /* Casos de Éxito (Success Cases) — see the block comment above
     SUCCESS_CASE_SECTORS. Intentionally a flat advisor/admin check (not
     entityPermission()/RBAC_ENTITIES) — matches migration_v59's plain
     is_advisor()/is_admin() RLS. Every signed-in user can still browse the
     library and link cases to their own projects; only creating, editing
     or deleting a case itself requires this. */
  canManageSuccessCases(profile) {
    return this.isAdvisor(profile) || this.isAdmin(profile);
  },

  /* Master Data directory — Contacts, Companies, Products, Public Agencies
     (entity 'master_data'). No "project owner read-only" carve-out here,
     same as before this migration. */
  canManageMasterData(profile) {
    return entityPermission(profile, 'master_data').can_edit;
  },

  /* Gestión de Usuarios y Roles (entity 'user_management') — true for
     admin (as isAdmin() always was), and now ALSO true for a custom role
     explicitly granted can_edit on 'user_management' by an admin. Advisor
     is deliberately excluded, per Pablo's spec ("el rol advisor lo mismo
     salvo la gestión de usuarios y roles") — entityPermission() already
     encodes that exclusion. Gates both app/admin.html (user role changes)
     and app/roles.html (the new role/permission matrix editor). */
  canManageUsers(profile) {
    return entityPermission(profile, 'user_management').can_edit;
  },

  platformRoleLabel(value) {
    const entry = PLATFORM_ROLE_LABELS[value];
    return entry ? entry[currentLang()] : value;
  },

  roleTypeLabel(value) { return labelFor(ROLE_TYPES, value, currentLang()); },
  projectTypeLabel(value) { return labelFor(PROJECT_TYPES, value, currentLang()); },
  verticalLabel(value) { return labelFor(VERTICALS, value, currentLang()); },
  // "Minería, Agro" — '' for an empty/missing list.
  verticalsLabel(values) { return (values || []).map((v) => labelFor(VERTICALS, v, currentLang())).join(', '); },
  relevanceLevelLabel(level) { return RELEVANCE_LEVEL_LABELS[level] ? RELEVANCE_LEVEL_LABELS[level][currentLang()] : ''; },
  verticalRelevance,
  relevantTypesForVerticals,
  DOCUMENT_TYPES,
  documentTypeLabel(value) { return labelFor(DOCUMENT_TYPES, value, currentLang()); },
  CONTRACT_TYPES,
  contractTypeLabel(value) { return labelFor(CONTRACT_TYPES, value, currentLang()); },
  PROJECT_CONTRACT_SEQUENCE,
  /* The earlier stage of `stages` (a contract's contract_stages rows) that
     isn't signed yet when `stageType` is about to be — null if the
     sequence is respected or the stage isn't part of it. */
  contractStageBlocker(stages, stageType) {
    const idx = PROJECT_CONTRACT_SEQUENCE.indexOf(stageType);
    if (idx <= 0) return null;
    for (let i = 0; i < idx; i++) {
      const prev = (stages || []).find((s) => s.stage_type === PROJECT_CONTRACT_SEQUENCE[i]);
      if (prev && prev.status !== 'signed') return prev;
    }
    return null;
  },
  CONTRACT_STATUS,
  contractStatusLabel(value) { return labelFor(CONTRACT_STATUS, value, currentLang()); },
  CONTRACT_TEMPLATE_TYPES,
  ROADMAP_ENTITY_TYPES,
  roadmapEntityTypeLabel(value) { return labelFor(ROADMAP_ENTITY_TYPES, value, currentLang()); },
  ROADMAP_STATUS,
  roadmapStatusLabel(value) { return labelFor(ROADMAP_STATUS, value, currentLang()); },
  ENTITY_TYPES,
  entityTypeLabel(value) { return labelFor(ENTITY_TYPES, value, currentLang()); },
  ROADMAP_INSTANCE_STEP_STATUS,
  roadmapInstanceStepStatusLabel(value) { return labelFor(ROADMAP_INSTANCE_STEP_STATUS, value, currentLang()); },
  ROADMAP_INSTANCE_STATUS,
  roadmapInstanceStatusLabel(value) { return labelFor(ROADMAP_INSTANCE_STATUS, value, currentLang()); },
  RISK_CATEGORIES,
  riskCategoryLabel(value) { return labelFor(RISK_CATEGORIES, value, currentLang()); },
  RISK_STATUS,
  riskStatusLabel(value) { return labelFor(RISK_STATUS, value, currentLang()); },
  RISK_SCORE_BANDS,
  riskScoreBand(score) { return riskScoreBand(score); },
  riskScoreBandLabel(score) { return riskScoreBandLabel(score, currentLang()); },
  SUCCESS_CASE_SECTORS,
  successCaseSectorLabel(value) { return successCaseSectorLabel(value, currentLang()); },
  RACI_ROLES,
  raciRoleLabel(value) { return raciRoleLabel(value, currentLang()); },
  raciRoleLetter(value) { return raciRoleLetter(value); },
  COMPANY_TYPES,
  companyTypeLabel(value) { return labelFor(COMPANY_TYPES, value, currentLang()); },
  /* types is companies.types (a text[]) — renders every tag, comma-joined.
     Deprecated alongside COMPANY_TYPES itself — kept only to render
     pre-migration_v52 legacy data; new saves use companyIndustryLabel(). */
  companyTypesLabel(types) {
    return (types || []).map((t) => labelFor(COMPANY_TYPES, t, currentLang())).filter(Boolean).join(', ');
  },
  COMPANY_INDUSTRIES,
  companyIndustryLabel(value) { return labelFor(COMPANY_INDUSTRIES, value, currentLang()); },
  PUBLIC_AGENCY_JURISDICTIONS,
  publicAgencyJurisdictionLabel(value) { return labelFor(PUBLIC_AGENCY_JURISDICTIONS, value, currentLang()); },
  /* Guided project-submission templates (see PROJECT_TEMPLATES above).
     Returns undefined for project types without a template — callers use
     that to decide whether to show a "Fill using template" link. */
  PROJECT_TEMPLATES,
  projectTemplateFor(projectType) { return PROJECT_TEMPLATES[projectType]; },
  /* Program-level counterpart to projectTemplateFor() above — see
     PROGRAM_TEMPLATES for why this exists as a separate registry keyed by
     programs.template_key rather than folded into PROJECT_TEMPLATES. */
  PROGRAM_TEMPLATES,
  programTemplateFor(templateKey) { return PROGRAM_TEMPLATES[templateKey]; },
  PROGRAM_TEMPLATE_OPTIONS,
  programTemplateLabel(value) { return labelFor(PROGRAM_TEMPLATE_OPTIONS, value, currentLang()); },
  compileTemplateAnswers(template, answers) { return compileTemplateAnswers(template, answers, currentLang()); },
  /* Translates a stored projects.country value (always the English
     canonical name, see COUNTRIES_AMERICAS) back to the current UI
     language. Falls back to the raw value for any pre-existing free-text
     country that predates this select (doesn't match the curated list). */
  countryLabel(value) { return labelFor(COUNTRIES_AMERICAS, value, currentLang()); },
  statusLabel(value) {
    const entry = PROJECT_STATUS_LABELS[value];
    return entry ? entry[currentLang()] : value;
  },
  stageLabel(value) {
    const entry = READINESS_STAGE_LABELS[value];
    return entry ? entry[currentLang()] : value;
  },
  /* See localizeAnalysis() above — picks the right-language text out of a
     framework_analysis row, with automatic fallback to Spanish for
     anything not yet translated (migration_v40_bilingual_analysis.sql). */
  localizeAnalysis(a, lang) { return localizeAnalysis(a, lang); },
  effectiveStatusValue,
  effectiveStatusLabel,
  effectiveStatusClass,
  statusFilterLabel,
  scoreBandClass,

  /* Sends a confirmation email with a link to app/email-confirmed.html
     (see emailRedirectTo below) — requires "Confirm email" to be turned on
     in Supabase (Authentication → Providers → Email) and that URL to be
     added to Supabase's Redirect URLs allowlist (Authentication → URL
     Configuration) — see PLATFORM_SETUP.md. With that setting on, the
     returned data.session is null until the user clicks the link; the
     caller (register.html) checks for that and shows a "check your email"
     message instead of redirecting straight into the app. With "Confirm
     email" off (the platform's original behavior), Supabase still sends
     nothing and returns a session immediately, so nothing here changes
     for that configuration.

     Also checks for an already-registered email and throws a normalized
     error (err.code === 'email_already_registered') either way, so
     register.html can show one consistent "an account already exists"
     message regardless of the Confirm email setting:
       - With "Confirm email" OFF, Supabase rejects the duplicate outright
         with an error (message varies by version — "User already
         registered" and similar).
       - With "Confirm email" ON, Supabase deliberately does NOT return an
         error for a duplicate email — signUp() "succeeds" with no error,
         but data.user.identities comes back as an empty array (no new
         identity was actually created) instead of the usual one-element
         array. This is Supabase's documented way to detect a duplicate
         signup without letting the response itself reveal whether an email
         is registered (an anti-enumeration measure) — see PLATFORM_SETUP.md. */
  async signUp({ email, password, fullName, organization, roleType }) {
    if (!supabaseClient) throw new Error('Platform not configured yet.');
    const emailRedirectTo = `${location.origin}/app/email-confirmed.html`;
    const { data, error } = await supabaseClient.auth.signUp({
      email,
      password,
      options: {
        data: { full_name: fullName, organization, role_type: roleType },
        emailRedirectTo,
      },
    });
    if (error) {
      if (/already registered|already exists|user_already_exists/i.test(error.message || error.code || '')) {
        const dupErr = new Error(error.message);
        dupErr.code = 'email_already_registered';
        throw dupErr;
      }
      throw error;
    }
    if (data && data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      const dupErr = new Error('Email already registered.');
      dupErr.code = 'email_already_registered';
      throw dupErr;
    }
    return data;
  },

  async signIn({ email, password }) {
    if (!supabaseClient) throw new Error('Platform not configured yet.');
    const { data, error } = await supabaseClient.auth.signInWithPassword({ email, password });
    if (error) throw error;
    if (data && data.user) this.logActivity({ eventType: 'login' });
    return data;
  },

  async signOut() {
    if (!supabaseClient) return;
    // Logged BEFORE signOut() clears the session — logActivity() needs an
    // active session to satisfy activity_log's "insert own row" RLS
    // policy (auth.uid() = user_id).
    this.logActivity({ eventType: 'logout' });
    await supabaseClient.auth.signOut();
  },

  /* ---------- Activity log (see supabase/migration_v63_activity_log.sql) ----------
     Fire-and-forget: never awaited by callers, never throws — a failed
     log write should never block or break the actual user-facing action
     it's recording. Anonymous public-site page views do NOT go through
     here at all (see log-visit.php); this is only for signed-in activity:
     page views (called once per page from requireAuth()) and
     create/update/delete on the platform's main entities (called by
     each createX()/updateX()/deleteX() right after its Supabase write
     succeeds). */
  async logActivity({ eventType, entityType, entityId, entityLabel, path, details } = {}) {
    try {
      if (!supabaseClient) return;
      const session = await this.getSession();
      if (!session) return;
      const net = await getCachedNetworkInfo();
      await supabaseClient.from('activity_log').insert({
        user_id: session.user.id,
        event_type: eventType,
        entity_type: entityType || null,
        entity_id: entityId || null,
        entity_label: entityLabel || null,
        path: path || location.pathname,
        ip_address: net.ip,
        country: net.country,
        user_agent: navigator.userAgent || null,
        details: details || null,
      });
    } catch (e) {
      // Swallow — see comment above.
    }
  },

  /* Called once from requireAuth(), which already runs at the top of
     every authenticated app/*.html page — so every real page view by a
     signed-in user gets logged without each page needing its own call. */
  logPageView() {
    this.logActivity({ eventType: 'page_view' });
  },

  async getSession() {
    if (!supabaseClient) return null;
    const { data } = await supabaseClient.auth.getSession();
    return data.session;
  },

  /* Call at the top of any authenticated page. Redirects to login.html
     (preserving a ?next= return path) if there's no active session, and to
     mfa-challenge.html if the session exists but hasn't completed a pending
     two-factor step-up yet (e.g. a token refresh restored an aal1 session
     for a user who has 2FA enabled). */
  async requireAuth() {
    const session = await this.getSession();
    if (!session) {
      const next = encodeURIComponent(location.pathname + location.search);
      location.href = `login.html?next=${next}`;
      return null;
    }
    if (await this.needsMfaStepUp()) {
      const next = encodeURIComponent(location.pathname + location.search);
      location.href = `mfa-challenge.html?next=${next}`;
      return null;
    }
    this.logPageView();
    this.mountAssistant();
    return session;
  },

  /* Call at the top of app/admin.html. Does everything requireAuth() does,
     then also checks the signed-in user's profile.role and redirects
     non-admins to dashboard.html — the RLS policies would block the actual
     data access anyway, this just avoids showing the page shell first. */
  async requireAdmin() {
    const session = await this.requireAuth();
    if (!session) return null;
    const profile = await this.getProfile(session.user.id);
    if (!this.isAdmin(profile)) {
      location.href = 'dashboard.html';
      return null;
    }
    return session;
  },

  /* Same as requireAdmin() above, but for the 'user_management' entity
     (see migration_v46_role_permissions.sql / canManageUsers()) instead of
     a hard isAdmin() check — passes for admin (as requireAdmin() always
     did) AND for a custom role explicitly granted can_edit on
     'user_management'. Used by app/admin.html (user role changes) and
     app/roles.html (the role/permission matrix editor); RLS is what
     actually enforces this regardless. */
  async requireCanManageUsers() {
    const session = await this.requireAuth();
    if (!session) return null;
    const profile = await this.getProfile(session.user.id);
    if (!this.canManageUsers(profile)) {
      location.href = 'dashboard.html';
      return null;
    }
    return session;
  },

  /* ---------- Password reset ---------- */

  /* Sends a password-reset email. The link inside it lands the user on
     reset-password.html with a temporary recovery session already
     established by the Supabase client. Requires reset-password.html's
     full URL to be added to Supabase's Redirect URLs allowlist
     (Authentication → URL Configuration) — see PLATFORM_SETUP.md. */
  async requestPasswordReset(email) {
    if (!supabaseClient) throw new Error('Platform not configured yet.');
    const redirectTo = `${location.origin}/app/reset-password.html`;
    const { error } = await supabaseClient.auth.resetPasswordForEmail(email, { redirectTo });
    if (error) throw error;
  },

  /* Sets a new password for the current session — used both by
     reset-password.html (recovery session from an emailed link) and
     profile.html's "Change password" form (a normal logged-in session). */
  async updatePassword(newPassword) {
    if (!supabaseClient) throw new Error('Platform not configured yet.');
    const { error } = await supabaseClient.auth.updateUser({ password: newPassword });
    if (error) throw error;
  },

  /* ---------- Two-factor authentication (TOTP) ----------
     Uses Supabase Auth's built-in MFA API — no extra backend or QR-code
     library needed, Supabase returns a ready-to-render QR code SVG.
     Must be enabled once in Supabase: Authentication → Providers →
     Multi-Factor Authentication → Authenticator App (TOTP). */

  async mfaListFactors() {
    if (!supabaseClient) return { totp: [] };
    const { data, error } = await supabaseClient.auth.mfa.listFactors();
    if (error) throw error;
    return data;
  },

  /* Starts enrollment of a new authenticator-app factor. Returns
     { id: factorId, totp: { qr_code, secret, uri } } — qr_code is already
     a data: URI SVG image, usable directly as an <img src>. The factor is
     "unverified" until verifyMfaEnrollment() succeeds. */
  async mfaEnroll() {
    if (!supabaseClient) throw new Error('Platform not configured yet.');
    const { data, error } = await supabaseClient.auth.mfa.enroll({ factorType: 'totp' });
    if (error) throw error;
    return data;
  },

  /* Completes enrollment (or a login step-up) by checking a 6-digit code
     against a factor. challenge() then verify() is the required 2-step
     Supabase flow — this helper does both in one call. */
  async mfaVerifyCode(factorId, code) {
    if (!supabaseClient) throw new Error('Platform not configured yet.');
    const { data: challenge, error: challengeError } = await supabaseClient.auth.mfa.challenge({ factorId });
    if (challengeError) throw challengeError;
    const { data, error } = await supabaseClient.auth.mfa.verify({
      factorId,
      challengeId: challenge.id,
      code,
    });
    if (error) throw error;
    return data;
  },

  async mfaUnenroll(factorId) {
    if (!supabaseClient) return;
    const { error } = await supabaseClient.auth.mfa.unenroll({ factorId });
    if (error) throw error;
  },

  /* { currentLevel, nextLevel, currentAuthenticationMethods } — nextLevel
     is 'aal2' when the account has a verified 2FA factor. If it doesn't
     match currentLevel, this session still needs the 2FA challenge. */
  async mfaAssurance() {
    if (!supabaseClient) return { currentLevel: 'aal1', nextLevel: 'aal1' };
    const { data, error } = await supabaseClient.auth.mfa.getAuthenticatorAssuranceLevel();
    if (error) throw error;
    return data;
  },

  async needsMfaStepUp() {
    if (!supabaseClient) return false;
    try {
      const { currentLevel, nextLevel } = await this.mfaAssurance();
      return nextLevel === 'aal2' && currentLevel !== nextLevel;
    } catch (e) {
      return false;
    }
  },

  /* The nested `custom_role:roles(...)` embed below is what lets every
     canManage*()/entityPermission() call in this file work synchronously,
     without every page's nav-gating script having to become async — see
     migration_v46_role_permissions.sql. It only ever resolves to something
     for profile.role === 'user' (profiles.custom_role_id is null for
     admin/advisor, whose access is fully determined by profiles.role
     itself). Harmless/cheap for admin/advisor: PostgREST just returns
     custom_role: null when custom_role_id is null.

     `roles!custom_role_id` (NOT plain `roles`) — sep 2026, Pablo: user
     skaplan had a custom role ("Gestión Master Data") assigned and correct
     role_permissions rows in the DB, but the Master Data nav item never
     appeared and the dashboard treated them as having no permissions at
     all, exactly like the pre-migration_v62 RLS bug this embed was built
     to avoid. Root cause was different this time: public.roles has TWO FK
     relationships to/from public.profiles — profiles.custom_role_id ->
     roles.id (what we want) AND roles.created_by -> profiles.id (who
     created a configurable role, unrelated) — so plain `roles(...)` is
     ambiguous to PostgREST, which errors PGRST201 ("more than one
     relationship was found for 'profiles' and 'roles'"). That error
     matched the `isMissingRolesSchema` fallback regex below (it contains
     the word "relationship"), so getProfile() silently swallowed it and
     returned a profile with NO custom_role key at all — this has likely
     never worked for ANY custom-role 'user' account since migration_v46
     shipped, just never been caught because nothing surfaced the real
     Postgres error until this session's console debugging. The
     `!custom_role_id` suffix tells PostgREST exactly which FK to embed
     through, removing the ambiguity for good. */
  async getProfile(userId) {
    if (!supabaseClient) return null;
    const { data, error } = await supabaseClient
      .from('profiles')
      .select('*, custom_role:roles!custom_role_id(id, name, role_permissions(entity, can_view, can_edit, scope))')
      .eq('id', userId)
      .single();
    if (!error) return data;
    // Falls back to a plain select if the nested `custom_role` embed itself
    // is what failed — specifically covers the window where platform.js has
    // been deployed but supabase/migration_v46_role_permissions.sql hasn't
    // been run yet in this Supabase project (no `roles`/`role_permissions`
    // tables, or PostgREST's schema cache hasn't picked up the new FK yet).
    // Without this fallback, every caller of getProfile() throws — which
    // silently breaks the ENTIRE nav-gating block on every app page (Admin
    // dropdown, Roadmaps link, avatar, etc. all live inside one try/catch
    // right after getProfile(), see e.g. app/dashboard.html) even though
    // none of that depends on custom roles existing yet. Once the migration
    // has actually run, this branch never fires again — every profile row
    // just resolves custom_role: null (no custom_role_id set) or a real
    // embed, same as any other embed.
    const isMissingRolesSchema = /relationship|schema cache|does not exist|relation .*roles/i.test(error.message || '');
    if (!isMissingRolesSchema) throw error;
    const fallback = await supabaseClient
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .single();
    if (fallback.error) throw fallback.error;
    return fallback.data;
  },

  /* Updates the current user's own personal info. Deliberately never
     accepts a `role` field — the platform access role (user/advisor) is
     admin-assigned only, and a database trigger (see
     supabase/migration_v3_profile_self_update_guard.sql) rejects any
     attempt to change it via a self-update even if this were bypassed. */
  async updateProfile({ fullName, organization, roleType }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data, error } = await supabaseClient
      .from('profiles')
      .update({
        full_name: fullName,
        organization,
        role_type: roleType,
      })
      .eq('id', session.user.id)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'profile', entityId: session.user.id, entityLabel: fullName });
    return data;
  },

  /* ---------- Newsletter opt-in (app/profile.html, migration_v78) ----------
     Self-service, default-off (receives_newsletter defaults to false) —
     separate from app_settings.newsletter_enabled/recipient_email
     (getNewsletterSettings()/setNewsletterSettings() above), which stays
     the admin's own single address + master on/off switch. Covered by
     the same profiles_update_own RLS policy as updateProfile() above, no
     admin privilege needed — a user can only ever set this on their own
     row (.eq('id', session.user.id)). */
  async setNewsletterOptIn(receivesNewsletter) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { error } = await supabaseClient
      .from('profiles')
      .update({ receives_newsletter: !!receivesNewsletter })
      .eq('id', session.user.id);
    if (error) throw error;
  },

  /* Newsletter language ('es' | 'en', migration_v79) — same self-service
     pattern as setNewsletterOptIn() above. */
  async setNewsletterLanguage(language) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { error } = await supabaseClient
      .from('profiles')
      .update({ newsletter_language: language === 'en' ? 'en' : 'es' })
      .eq('id', session.user.id);
    if (error) throw error;
  },

  /* ---------- Manual self-assessment (app/assessment.html) ----------
     Scores the questionnaire client-side (computeManualAssessment above)
     and writes it as a framework_analysis row tagged source='manual'
     (allowed by the analysis_insert_own_manual RLS policy — see
     supabase/migration_v5_manual_assessment.sql). Always sets
     status='completed' so the results panel shows the fresh score/gap
     roadmap ("Próximos pasos").

     readiness_stage handling changed with migration_v20 (the
     promote/demote workflow): this used to always overwrite
     projects.readiness_stage with the score-derived stage (result.stage),
     same as a completed AI analysis. Now the workflow stage is driven
     entirely by explicit owner/advisor actions, not by the score — so
     this only sets readiness_stage the FIRST time (when the project is
     still Not Analyzed / currentReadinessStage is null), moving it to
     'Concept Stage' as specified, and leaves it untouched on every
     subsequent re-run (e.g. re-assessing while already in Concept Stage,
     or later) so a fresh self-assessment can never silently move — let
     alone regress — a project an advisor has already promoted. Callers
     (app/assessment.html) must pass the project's current
     readiness_stage. */
  async submitManualAssessment(projectId, projectType, answers, { beneficiaryCount, currentReadinessStage } = {}) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const result = computeManualAssessment(projectType, answers, { beneficiaryCount });

    const { error: insertError } = await supabaseClient
      .from('framework_analysis')
      .insert({
        project_id: projectId,
        user_id: session.user.id,
        overall_score: result.overall_score,
        stage: result.stage,
        dimensions: result.dimensions,
        gap_roadmap: result.gap_roadmap,
        financing_recommendations: result.financing_recommendations,
        summary: result.summary,
        raw_model_output: JSON.stringify(answers),
        source: 'manual',
      });
    if (insertError) throw insertError;

    const projectUpdate = {
      status: 'completed',
      updated_at: new Date().toISOString(),
    };
    if (!currentReadinessStage) {
      projectUpdate.readiness_stage = 'Concept Stage';
    }
    const { error: updateError } = await supabaseClient
      .from('projects')
      .update(projectUpdate)
      .eq('id', projectId);
    if (updateError) throw updateError;

    return result;
  },

  /* ---------- FSU Scoring (ENACOM Resolución 359/2025) ----------
     app/fsu-scoring.html only offers this for FSU_SCORING_ELIGIBLE_TYPE
     projects. computeFsuScore() is exported separately (pure, synchronous)
     so the page can show a live-updating breakdown as the user fills the
     form, before ever saving — these two methods are the persistence
     layer on top of it. */

  async getFsuScoring(projectId) {
    const { data, error } = await supabaseClient
      .from('fsu_scoring')
      .select('*')
      .eq('project_id', projectId)
      .maybeSingle();
    if (error) throw error;
    return data;
  },

  /* Batch version for dashboard.html's project grid — one query for every
     row instead of one per project (same pattern as
     listProjectProgramsForProjects above). fsu_scoring has a `unique
     (project_id)` constraint, so this is a flat Map keyed by project_id
     (at most one row per project), not an array. Only score_total is
     needed to render the dashboard badge, but the whole row is returned in
     case a caller wants more later. */
  async listFsuScoringForProjects(projectIds) {
    const ids = (projectIds || []).filter(Boolean);
    const map = new Map();
    if (!ids.length) return map;
    const { data, error } = await supabaseClient
      .from('fsu_scoring')
      .select('*')
      .in('project_id', ids);
    if (error) throw error;
    (data || []).forEach((row) => map.set(row.project_id, row));
    return map;
  },

  /* `inputs` uses the camelCase field names the form collects (see
     computeFsuScore's doc comment). Recomputes the full breakdown from
     scratch every save and upserts by project_id — one FSU scoring record
     per project, always reflecting the latest inputs. */
  async upsertFsuScoring(projectId, inputs) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const computed = computeFsuScore(inputs);
    const numOrNull = (v) => (v === '' || v == null ? null : Number(v));
    const { data, error } = await supabaseClient
      .from('fsu_scoring')
      .upsert({
        project_id: projectId,
        user_id: session.user.id,
        total_hogares: numOrNull(inputs.totalHogares),
        accesos_fibra: numOrNull(inputs.accesosFibra),
        modelo_negocio: inputs.modeloNegocio || null,
        tecnologia: inputs.tecnologia || null,
        velocidad_actual_mbps: numOrNull(inputs.velocidadActualMbps),
        velocidad_propuesta_mbps: numOrNull(inputs.velocidadPropuestaMbps),
        salto_tecnologico: inputs.saltoTecnologico || null,
        poblacion_localidad: numOrNull(inputs.poblacionLocalidad),
        anos_capacidad_tecnica: inputs.anosCapacidadTecnica || null,
        ...computed,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'project_id' })
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  /* ---------- Admin: user management ----------
     All admin-only in practice: RLS (profiles_select_own_or_privileged /
     profiles_update_admin, see supabase/migration_v4_admin_role.sql) is
     what actually enforces this — a non-admin calling these gets an empty
     result / a rejected update, not just a hidden button. */

  async listAllProfiles() {
    const { data, error } = await supabaseClient
      .from('profiles')
      .select('*')
      .order('created_at', { ascending: false });
    if (error) throw error;
    return data;
  },

  /* ---------- Activity log (app/activity-log.html, Admin-only) ----------
     See supabase/migration_v63_activity_log.sql. RLS already restricts
     SELECT to Admin (activity_log_select_admin) — the requireAdmin() gate
     on the page itself is just so a non-admin doesn't see an empty shell
     first. Paginated (range()) rather than fetched in full like most
     lists in this file: unlike Master Data, this table accumulates a
     page_view row on every single page load, public-site visits
     included, and can grow into the tens of thousands of rows. */
  async listActivityLog({ eventType, entityType, userId, dateFrom, dateTo, limit = 100, offset = 0 } = {}) {
    let query = supabaseClient
      .from('activity_log')
      .select('*, profiles(full_name, email)', { count: 'exact' })
      .order('occurred_at', { ascending: false })
      .range(offset, offset + limit - 1);
    if (eventType) query = query.eq('event_type', eventType);
    if (entityType) query = query.eq('entity_type', entityType);
    // userId === null (as opposed to undefined) means "anonymous
    // public-site rows" — app/activity-log.html's "Anonymous" filter
    // option passes that in explicitly to mean IS NULL, since .eq()
    // itself can't express that.
    if (userId === null) query = query.is('user_id', null);
    else if (userId) query = query.eq('user_id', userId);
    if (dateFrom) query = query.gte('occurred_at', dateFrom);
    if (dateTo) query = query.lte('occurred_at', dateTo);
    const { data, error, count } = await query;
    if (error) throw error;
    return { rows: data, total: count };
  },

  /* Distinct entity_type values actually present in the log, for the
     filter dropdown — queried separately (rather than derived from
     whatever page of listActivityLog() happens to be loaded) so the
     dropdown always lists every type ever logged, not just the ones on
     the current page/filter. */
  async listActivityLogEntityTypes() {
    const { data, error } = await supabaseClient
      .from('activity_log')
      .select('entity_type')
      .not('entity_type', 'is', null);
    if (error) throw error;
    return Array.from(new Set(data.map((r) => r.entity_type))).sort();
  },

  /* ---------- Admin-only debug mode (app/debug-log.html, migration_v74) ----------
     The flag itself is a single app_settings row — RLS lets anyone SELECT
     it (every page/session needs a cheap way to check it, see
     isDebugModeOn() above) but only an admin can UPDATE it
     (app_settings_update_admin policy); this client call is just
     convenience, RLS is the real enforcement, same bar as every other
     admin-only write in this file. */
  async getDebugMode() {
    const { data, error } = await supabaseClient.from('app_settings').select('debug_mode').eq('id', true).single();
    if (error) throw error;
    return !!(data && data.debug_mode);
  },
  async setDebugMode(on) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { error } = await supabaseClient
      .from('app_settings')
      .update({ debug_mode: !!on, updated_at: new Date().toISOString(), updated_by: session.user.id })
      .eq('id', true);
    if (error) throw error;
  },

  /* ---------- Daily news PDF newsletter (app/admin.html, migration_v77) ----------
     Same app_settings singleton row / RLS bar as debug_mode above — anyone
     can read it, only an admin can write it. api/update-news.js reads
     these two columns after each day's curation run to decide whether to
     email the PDF newsletter it always builds for news.html's own
     "Download PDF" button (that part needs no flag at all — it's a public
     read of already-public data). */
  async getNewsletterSettings() {
    const { data, error } = await supabaseClient
      .from('app_settings')
      .select('newsletter_enabled, newsletter_recipient_email')
      .eq('id', true)
      .single();
    if (error) throw error;
    return {
      enabled: !!(data && data.newsletter_enabled),
      recipientEmail: (data && data.newsletter_recipient_email) || '',
    };
  },
  async setNewsletterSettings({ enabled, recipientEmail }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { error } = await supabaseClient
      .from('app_settings')
      .update({
        newsletter_enabled: !!enabled,
        newsletter_recipient_email: (recipientEmail || '').trim() || null,
        updated_at: new Date().toISOString(),
        updated_by: session.user.id,
      })
      .eq('id', true);
    if (error) throw error;
  },
  /* Same shape as listActivityLog() above — see that function's comments
     for the userId===null convention. logType/agentKey/tableName filter
     on debug_log's own discriminator columns. */
  async listDebugLog({ logType, agentKey, tableName, userId, dateFrom, dateTo, limit = 50, offset = 0 } = {}) {
    let query = supabaseClient
      .from('debug_log')
      .select('*, profiles(full_name, email)', { count: 'exact' })
      .order('occurred_at', { ascending: false })
      .range(offset, offset + limit - 1);
    if (logType) query = query.eq('log_type', logType);
    if (agentKey) query = query.eq('agent_key', agentKey);
    if (tableName) query = query.eq('table_name', tableName);
    if (userId === null) query = query.is('user_id', null);
    else if (userId) query = query.eq('user_id', userId);
    if (dateFrom) query = query.gte('occurred_at', dateFrom);
    if (dateTo) query = query.lte('occurred_at', dateTo);
    const { data, error, count } = await query;
    if (error) throw error;
    return { rows: data, total: count };
  },
  /* Distinct table_name/agent_key values actually present in the log, for
     the filter dropdowns — same reasoning as listActivityLogEntityTypes(). */
  async listDebugLogTableNames() {
    const { data, error } = await supabaseClient.from('debug_log').select('table_name').not('table_name', 'is', null);
    if (error) throw error;
    return Array.from(new Set(data.map((r) => r.table_name))).sort();
  },
  async listDebugLogAgentKeys() {
    const { data, error } = await supabaseClient.from('debug_log').select('agent_key').not('agent_key', 'is', null);
    if (error) throw error;
    return Array.from(new Set(data.map((r) => r.agent_key))).sort();
  },

  /* Changes another user's platform role. Deliberately does nothing to
     stop an admin from calling this on their OWN id from devtools — the
     prevent_role_self_change_trigger rejects that at the database level
     regardless of what the client sends. */
  async updateUserRole(userId, role) {
    const { data, error } = await supabaseClient
      .from('profiles')
      .update({ role })
      .eq('id', userId)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'user_role', entityId: userId, entityLabel: role });
    return data;
  },

  /* Assigns (or clears, with roleId=null) a configurable custom role to a
     'user'-role profile — see migration_v46_role_permissions.sql. Only
     meaningful when the target profile's role === 'user'; setting it on an
     advisor/admin profile is harmless (has_entity_access()/
     entityPermission() never consult custom_role_id for those roles) but
     pointless, so app/roles.html only offers this control for 'user' rows.
     Same self-change guard as updateUserRole(): an admin cannot use this on
     their own id either, prevent_role_self_change_trigger rejects it at the
     database level regardless of what the client sends. */
  async assignCustomRole(userId, roleId) {
    const { data, error } = await supabaseClient
      .from('profiles')
      .update({ custom_role_id: roleId })
      .eq('id', userId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  /* Combined version of updateUserRole()/assignCustomRole() above, for
     app/admin.html's single role selector — which now lists native platform
     roles (User/Advisor/Admin) alongside every configurable custom role in
     one dropdown, instead of only offering the 3 native roles. Picking a
     custom role always implies role:'user' (custom roles only ever apply to
     'user'-role profiles — see entityPermission() in this file); picking a
     native role always implies customRoleId:null, clearing any custom role
     the user previously had. Updates both columns in a single request so
     the row is never left in a role/custom_role_id combination the caller
     didn't ask for. Same self-change guard as its two siblings above:
     prevent_role_self_change_trigger rejects this on the caller's own id
     at the database level regardless of what the client sends. */
  async setUserRole(userId, { role, customRoleId }) {
    const { data, error } = await supabaseClient
      .from('profiles')
      .update({ role, custom_role_id: customRoleId })
      .eq('id', userId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  /* Admin-initiated user creation (app/admin.html's "+ Nuevo Usuario"
     form) — can't reuse signUp() above, which always authenticates the
     CALLING browser as the new user; this instead hits api/create-user.js
     (Supabase Admin API, service-role key), which emails the new user an
     invite link (app/accept-invite.html) to set their own password. The
     server re-verifies the caller is actually authorized to manage users
     (never trust a client flag for that), so this can safely be called by
     anyone — the API just 403s if they're not. */
  async adminCreateUser({ email, fullName, organization, roleType }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const res = await fetch(manageUserUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ action: 'create', email, fullName, organization, roleType }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data && data.error === 'email_already_registered') {
        const dupErr = new Error('Email already registered.');
        dupErr.code = 'email_already_registered';
        throw dupErr;
      }
      throw new Error((data && (data.error || data.detail)) || `Request failed (${res.status})`);
    }
    return data.user;
  },

  /* Deactivates (disabled:true) or reactivates (disabled:false) a user —
     app/admin.html's per-row "Deshabilitar"/"Habilitar" action. Hits
     api/set-user-disabled.js (Supabase Admin API ban_duration), never a
     real delete — see that file's header for why. */
  async setUserDisabled(userId, disabled) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const res = await fetch(manageUserUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ action: 'disable', userId, disabled }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data && (data.error || data.detail)) || `Request failed (${res.status})`);
    return data;
  },

  /* Permanently deletes a user — app/admin.html's per-row "Eliminar"
     action. Hits api/delete-user.js, which refuses (409, has_owned_records)
     if the target still owns any project/program/contract/roadmap
     template — see that file's header for why. Unlike setUserDisabled(),
     this is irreversible. */
  async adminDeleteUser(userId) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const res = await fetch(manageUserUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ action: 'delete', userId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data && data.error === 'has_owned_records') {
        const err = new Error('User still owns records.');
        err.code = 'has_owned_records';
        err.counts = data.counts || {};
        throw err;
      }
      throw new Error((data && (data.error || data.detail)) || `Request failed (${res.status})`);
    }
    return true;
  },

  /* ---------- Configurable roles (app/roles.html) ----------
     RLS (the roles_ and role_permissions_ policies, see
     migration_v46_role_permissions.sql) restricts all of this to a profile with can_edit/can_view on
     'user_management' — today that's admin, plus any custom role an admin
     explicitly grants it to. canManageUsers() above is the matching
     UI-side gate. */

  RBAC_ENTITIES,
  entityLabel(value) {
    const entry = RBAC_ENTITY_LABELS[value];
    return entry ? entry[currentLang()] : value;
  },

  async listRoles() {
    const { data, error } = await supabaseClient
      .from('roles')
      .select('*, role_permissions(*)')
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data;
  },

  async createRole({ name, description }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data, error } = await supabaseClient
      .from('roles')
      .insert({ name, description: description || null, created_by: session.user.id })
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'create', entityType: 'role', entityId: data.id, entityLabel: data.name });
    return data;
  },

  async updateRole(roleId, { name, description }) {
    const { data, error } = await supabaseClient
      .from('roles')
      .update({ name, description: description || null, updated_at: new Date().toISOString() })
      .eq('id', roleId)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'role', entityId: roleId, entityLabel: name || data.name });
    return data;
  },

  /* Deletes a role. If it's currently the default signup role, any future
     signup simply gets custom_role_id = null (see handle_new_user() in
     migration_v46) — no error, just no default permissions until a new
     default is marked. role_permissions rows cascade-delete with it;
     profiles.custom_role_id on any user who had this role is set to null
     (on delete set null), not deleted. */
  async deleteRole(roleId) {
    const { error } = await supabaseClient.from('roles').delete().eq('id', roleId);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'role', entityId: roleId });
  },

  /* Marks `roleId` as the sole default signup role — mirrors the partial
     unique index (roles_single_default_signup) that only allows one row
     with is_default_signup_role=true, so this clears it on every other
     role first, then sets it on the target (two statements rather than one
     atomic upsert, since Supabase's client can't express "set X true, all
     others false" in one call — the unique index still protects against a
     race turning two rows true at once). */
  async setDefaultSignupRole(roleId) {
    const { error: clearError } = await supabaseClient
      .from('roles')
      .update({ is_default_signup_role: false })
      .eq('is_default_signup_role', true);
    if (clearError) throw clearError;
    const { data, error } = await supabaseClient
      .from('roles')
      .update({ is_default_signup_role: true })
      .eq('id', roleId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  /* Upserts one (role_id, entity) permission row — app/roles.html calls
     this once per checkbox/select change in the permission matrix, rather
     than replacing the whole set, so one save can't accidentally wipe
     entities the admin didn't touch. Pass can_view=false, can_edit=false to
     effectively revoke an entity without deleting the row (equivalent
     either way, has_entity_access() treats a missing row and an
     all-false row identically). */
  async upsertRolePermission(roleId, entity, { canView, canEdit, scope }) {
    const { data, error } = await supabaseClient
      .from('role_permissions')
      .upsert({
        role_id: roleId,
        entity,
        can_view: !!canView,
        can_edit: !!canEdit,
        scope: scope || 'all',
        updated_at: new Date().toISOString(),
      }, { onConflict: 'role_id,entity' })
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  /* Updates the current user's own personal info. Deliberately never
     accepts a `role` field — the platform access role (user/advisor) is
     admin-assigned only, and a database trigger (see
     supabase/migration_v3_profile_self_update_guard.sql) rejects any
     attempt to change it via a self-update even if this were bypassed. */
  async updateProfile({ fullName, organization, roleType }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data, error } = await supabaseClient
      .from('profiles')
      .update({
        full_name: fullName,
        organization,
        role_type: roleType,
      })
      .eq('id', session.user.id)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  /* ---------- Projects ---------- */

  /* Lists projects visible to the current user. Row Level Security does
     the actual scoping server-side: a regular user's policy only returns
     their own rows, an advisor's policy returns every row — this query is
     identical for both, no client-side role branching needed. The embedded
     `profiles(full_name, organization)` is what lets the advisor grid show
     who submitted each project.

     projects now has TWO foreign keys into profiles (user_id, the owner,
     and assigned_advisor_id — see supabase/migration_v12_workflow.sql), so
     an unqualified `profiles(...)` embed is ambiguous to PostgREST; both
     embeds below are qualified by the FK CONSTRAINT name
     (`profiles!projects_user_id_fkey`) to disambiguate.

     Tried the FK COLUMN name (`profiles!user_id`) first — PostgREST is
     documented to accept either, but on this project's PostgREST version
     it still errored PGRST201 "more than one relationship was found",
     confirmed from the browser console. The constraint name is the more
     reliable form; Postgres auto-names an unnamed inline `references`
     constraint as `<table>_<column>_fkey`, which is exactly what both
     constraints below were created as (see supabase/schema.sql /
     migration_v12_workflow.sql — neither FK was given an explicit name). */
  async listProjects() {
    const { data, error } = await supabaseClient
      .from('projects')
      .select('*, profiles!projects_user_id_fkey(full_name, organization), programs(name, name_en, template_key)')
      .order('created_at', { ascending: false });
    if (error) throw error;
    return data;
  },

  async getProject(id) {
    const { data, error } = await supabaseClient
      .from('projects')
      .select(`
        *,
        profiles!projects_user_id_fkey(full_name, organization),
        assigned_advisor:profiles!projects_assigned_advisor_id_fkey(full_name, organization),
        programs(name, name_en, template_key)
      `)
      .eq('id', id)
      .single();
    if (error) throw error;
    return data;
  },

  /* A project is always a single type (projectType) — it drives the 9th,
     type-specific dimension in the self-assessment questionnaire and the
     dashboard's type icon. Multi-component initiatives are modeled as a
     Program containing several single-type projects (see "Programs"
     section below and supabase/migration_v9_programs.sql), not as one
     project with several types — see supabase/migration_v10_remove_secondary_types.sql. */
  /* beneficiaryCount is optional — households/beneficiaries reached (the
     key impact metric for Universal Service Fund-style submissions, see
     supabase/migration_v7_beneficiary_count.sql). Null/undefined is
     stored as null. */
  /* programId is optional — groups this project under a Program (see
     "Programs" section below and supabase/migration_v9_programs.sql).
     Null/undefined/empty string all store as null (standalone project). */
  /* generatingEntityName/generatingEntityType describe who submitted this
     project and what kind of organization they are (see
     migration_v27_gestion_instances.sql) — purely informational, also used
     to suggest matching Roadmap templates whose allowed_entity_type
     matches. Both optional. */
  /* Project names are unique across the platform (Pablo, nov 2026: two
     "HUB Digital Chubut" projects had been loaded from the same document).
     The name is compared ignoring case, accents and extra spaces, against
     EVERY project — including other users', which RLS hides from this
     client — through the project_name_taken() RPC; the unique index on
     public.project_name_key(name) is the final guard (both in
     migration_v85_unique_project_names.sql). Before that migration runs
     the RPC doesn't exist and this check is skipped. */
  async assertProjectNameAvailable(name, excludeId = null) {
    const clean = String(name || '').trim();
    if (!clean) return;
    const { data, error } = await supabaseClient.rpc('project_name_taken', { p_name: clean, p_exclude_id: excludeId });
    if (error) {
      console.warn('[assertProjectNameAvailable] check skipped:', error.message);
      return;
    }
    if (data === true) throw this.projectNameTakenError(clean);
  },
  projectNameTakenError(name) {
    const err = new Error(currentLang() === 'es'
      ? `Ya existe un proyecto llamado "${name}". Elegí otro nombre, o abrí el proyecto existente y usá "Subir versión actualizada" si es una nueva versión del mismo documento.`
      : `A project named "${name}" already exists. Choose another name, or open the existing project and use "Upload updated version" if this is a new version of the same document.`);
    err.code = 'project_name_taken';
    return err;
  },
  // 23505 on the projects name index → the same friendly message.
  friendlyProjectNameError(error, name) {
    if (error && error.code === '23505' && /project_name|projects_name/i.test(`${error.message} ${error.details || ''}`)) {
      return this.projectNameTakenError(name || '');
    }
    return error;
  },

  /* verticals: optional array of VERTICALS values (migration_v86). Only
     written when non-empty, so creating a project without verticals keeps
     working on a database where migration_v86 hasn't run yet. */
  async createProject({ verticals, name, projectType, programId, country, description, beneficiaryCount, generatingEntityName, generatingEntityType, durationValue, durationUnit, priority, technicalCriticality, fsuAmount, fsuAmountUsd, fsuScope, fsuPercentage, budgetAmount, budgetAmountUsd, exchangeRate, exchangeRateDate, complexity, otherFinancingPercentage, otherFinancingAmount, otherFinancingNotes, financingRequiredPercentage }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    await this.assertProjectNameAvailable(name);
    const row = {
        user_id: session.user.id,
        name,
        project_type: projectType,
        program_id: programId || null,
        country,
        description,
        beneficiary_count: beneficiaryCount === '' || beneficiaryCount == null ? null : Number(beneficiaryCount),
        generating_entity_name: generatingEntityName || null,
        generating_entity_type: generatingEntityType || null,
        duration_value: durationValue === '' || durationValue == null ? null : Number(durationValue),
        duration_unit: durationUnit || null,
        priority: priority || null,
        technical_criticality: technicalCriticality || null,
        fsu_amount: fsuAmount === '' || fsuAmount == null ? null : Number(fsuAmount),
        // USD twin of fsu_amount — see migration_v38_usd_amounts.sql.
        // Independent, not derived from fsu_amount.
        fsu_amount_usd: fsuAmountUsd === '' || fsuAmountUsd == null ? null : Number(fsuAmountUsd),
        fsu_scope: fsuScope || null,
        // Financing mix (migration_v35_financing_mix.sql) — fsu_percentage
        // and other_financing_* complement fsu_amount/fsu_scope above; the
        // per-Program share of the mix lives on project_programs.
        // financing_percentage/financing_amount instead (set via
        // applyToProgram/updateProjectProgramFinancing, not here).
        fsu_percentage: fsuPercentage === '' || fsuPercentage == null ? null : Number(fsuPercentage),
        budget_amount: budgetAmount === '' || budgetAmount == null ? null : Number(budgetAmount),
        // USD twin of budget_amount — see migration_v38_usd_amounts.sql.
        // Independent, not derived from budget_amount.
        budget_amount_usd: budgetAmountUsd === '' || budgetAmountUsd == null ? null : Number(budgetAmountUsd),
        // Shared ARS-per-USD rate used to render an equivalent for
        // budget_amount_usd/fsu_amount_usd — see
        // migration_v38_usd_amounts.sql. Never derived automatically.
        exchange_rate: exchangeRate === '' || exchangeRate == null ? null : Number(exchangeRate),
        exchange_rate_date: exchangeRateDate || null,
        complexity: complexity || null,
        other_financing_percentage: otherFinancingPercentage === '' || otherFinancingPercentage == null ? null : Number(otherFinancingPercentage),
        // Same "other" bucket, as an absolute amount instead of a % — see
        // migration_v37_financing_amounts.sql. Independent of
        // other_financing_percentage above (same convention as
        // fsu_amount/fsu_percentage).
        other_financing_amount: otherFinancingAmount === '' || otherFinancingAmount == null ? null : Number(otherFinancingAmount),
        other_financing_notes: otherFinancingNotes || null,
        // % of budget_amount that actually needs external financing — see
        // migration_v56_financing_required_percentage.sql. Set from
        // new-project.html's simplified Financing step; everything else
        // about HOW that % gets covered (FSU/Programs/other source) is
        // decided afterward on app/project-financing.html.
        financing_required_percentage: financingRequiredPercentage === '' || financingRequiredPercentage == null ? null : Number(financingRequiredPercentage),
      };
    if (Array.isArray(verticals) && verticals.length) row.verticals = verticals;
    let { data, error } = await supabaseClient
      .from('projects')
      .insert(row)
      .select()
      .single();
    if (error && row.verticals && isMissingVerticalsColumn(error)) {
      delete row.verticals;
      ({ data, error } = await supabaseClient.from('projects').insert(row).select().single());
    }
    if (error) throw this.friendlyProjectNameError(error, name);
    this.logActivity({ eventType: 'create', entityType: 'project', entityId: data.id, entityLabel: data.name });
    return data;
  },

  /* Edits an existing project (owner only — enforced by the
     projects_update_own RLS policy, so this silently fails for anyone
     else even if called). Resets status/readiness_stage so the caller can
     re-trigger analysis against the updated description.
     Always clears description_en/fsu_scope_en/other_financing_notes_en —
     this is a full-row rewrite (every Spanish source field is always sent,
     not a partial patch), so every save invalidates whatever English cache
     existed, letting ensureEnglishTranslations() re-translate next time
     the project is viewed in English instead of silently showing stale
     text next to a just-edited Spanish original. See
     migration_v72_bilingual_free_text.sql. */
  /* verticals: written only when passed (undefined = leave as is) — see
     createProject() above for why. */
  async updateProject(id, { verticals, name, projectType, programId, country, description, beneficiaryCount, generatingEntityName, generatingEntityType, durationValue, durationUnit, priority, technicalCriticality, fsuAmount, fsuAmountUsd, fsuScope, fsuPercentage, budgetAmount, budgetAmountUsd, exchangeRate, exchangeRateDate, complexity, otherFinancingPercentage, otherFinancingAmount, otherFinancingNotes, financingRequiredPercentage }) {
    await this.assertProjectNameAvailable(name, id);
    const row = {
        name,
        project_type: projectType,
        program_id: programId || null,
        country,
        description,
        description_en: null,
        beneficiary_count: beneficiaryCount === '' || beneficiaryCount == null ? null : Number(beneficiaryCount),
        generating_entity_name: generatingEntityName || null,
        generating_entity_type: generatingEntityType || null,
        duration_value: durationValue === '' || durationValue == null ? null : Number(durationValue),
        duration_unit: durationUnit || null,
        priority: priority || null,
        technical_criticality: technicalCriticality || null,
        fsu_amount: fsuAmount === '' || fsuAmount == null ? null : Number(fsuAmount),
        fsu_amount_usd: fsuAmountUsd === '' || fsuAmountUsd == null ? null : Number(fsuAmountUsd),
        fsu_scope: fsuScope || null,
        fsu_scope_en: null,
        fsu_percentage: fsuPercentage === '' || fsuPercentage == null ? null : Number(fsuPercentage),
        budget_amount: budgetAmount === '' || budgetAmount == null ? null : Number(budgetAmount),
        budget_amount_usd: budgetAmountUsd === '' || budgetAmountUsd == null ? null : Number(budgetAmountUsd),
        exchange_rate: exchangeRate === '' || exchangeRate == null ? null : Number(exchangeRate),
        exchange_rate_date: exchangeRateDate || null,
        complexity: complexity || null,
        other_financing_percentage: otherFinancingPercentage === '' || otherFinancingPercentage == null ? null : Number(otherFinancingPercentage),
        other_financing_amount: otherFinancingAmount === '' || otherFinancingAmount == null ? null : Number(otherFinancingAmount),
        other_financing_notes: otherFinancingNotes || null,
        other_financing_notes_en: null,
        financing_required_percentage: financingRequiredPercentage === '' || financingRequiredPercentage == null ? null : Number(financingRequiredPercentage),
        status: 'submitted',
        readiness_stage: null,
        updated_at: new Date().toISOString(),
      };
    if (Array.isArray(verticals)) row.verticals = verticals;
    let { data, error } = await supabaseClient
      .from('projects')
      .update(row)
      .eq('id', id)
      .select()
      .single();
    if (error && row.verticals && isMissingVerticalsColumn(error)) {
      delete row.verticals;
      ({ data, error } = await supabaseClient.from('projects').update(row).eq('id', id).select().single());
    }
    if (error) throw this.friendlyProjectNameError(error, name);
    this.logActivity({ eventType: 'update', entityType: 'project', entityId: id, entityLabel: data.name });
    return data;
  },

  /* Updates ONLY the direct financing fields (FSU amount/USD/scope/%, "other
     source" %/amount/notes) — used by app/project-financing.html, which
     manages these independently of the rest of the project record now that
     financing management is split out of new-project.html (Pablo, sep
     2026). Deliberately NOT updateProject(): that function overwrites every
     project field (name/type/country/description/...) and, on every call,
     resets status to 'submitted' and clears readiness_stage so a real
     content edit triggers re-analysis — neither of those is appropriate
     for "adjust the FSU % on the financing page", which shouldn't touch
     workflow state at all. Only the keys actually passed are written (same
     non-destructive partial-patch convention as
     updateProjectProgramFinancing() below) — e.g. saving just fsuPercentage
     leaves every other financing field on the row untouched. Owner or
     assigned advisor only, same RLS as updateProject/applyToProgram. */
  async updateProjectFinancing(id, { fsuAmount, fsuAmountUsd, fsuScope, fsuPercentage, otherFinancingPercentage, otherFinancingAmount, otherFinancingNotes } = {}) {
    const updates = { updated_at: new Date().toISOString() };
    if (fsuAmount !== undefined) updates.fsu_amount = fsuAmount === '' || fsuAmount == null ? null : Number(fsuAmount);
    if (fsuAmountUsd !== undefined) updates.fsu_amount_usd = fsuAmountUsd === '' || fsuAmountUsd == null ? null : Number(fsuAmountUsd);
    // *_en: null whenever the matching Spanish source field is part of
    // this save (same cache-invalidation reasoning as updateProject() —
    // see migration_v72_bilingual_free_text.sql), only for the keys
    // actually being written, matching this function's own partial-patch
    // convention.
    if (fsuScope !== undefined) { updates.fsu_scope = fsuScope || null; updates.fsu_scope_en = null; }
    if (fsuPercentage !== undefined) updates.fsu_percentage = fsuPercentage === '' || fsuPercentage == null ? null : Number(fsuPercentage);
    if (otherFinancingPercentage !== undefined) updates.other_financing_percentage = otherFinancingPercentage === '' || otherFinancingPercentage == null ? null : Number(otherFinancingPercentage);
    if (otherFinancingAmount !== undefined) updates.other_financing_amount = otherFinancingAmount === '' || otherFinancingAmount == null ? null : Number(otherFinancingAmount);
    if (otherFinancingNotes !== undefined) { updates.other_financing_notes = otherFinancingNotes || null; updates.other_financing_notes_en = null; }
    const { data, error } = await supabaseClient
      .from('projects')
      .update(updates)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'project', entityId: id, entityLabel: 'Financing update' });
    return data;
  },

  /* Owner or admin only — enforced by the projects_delete_own_or_admin RLS
     policy (see supabase/migration_v14_delete_policies.sql), so this
     silently deletes nothing for anyone else even if called. Cascades to
     project_documents, framework_analysis, fsu_scoring and
     project_workflow_events via their existing FKs — nothing else to clean
     up client-side. */
  /* Deleting the row cascades to project_documents/contracts/
     contract_stages, but not to the Storage files they point to — those
     used to be left orphaned (Pablo, oct 2026). So the files go first:
     every path from project_storage_paths() (documents incl. previous
     versions, project contract PDFs — migration_v82_project_delete_
     storage_cleanup.sql), plus whatever is left in the project's own
     folder. Best-effort, same as deleteDocument(): a file that can't be
     removed never blocks deleting the project. Before migration_v82 the
     RPC doesn't exist, so it falls back to the document rows this user
     can read, and only files in their own folder actually get removed. */
  async deleteProject(id) {
    // Same rule as projects_delete_own_or_admin, checked BEFORE touching
    // Storage so files are never removed for a project that then fails
    // to delete.
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data: project, error: projectError } = await supabaseClient.from('projects').select('user_id').eq('id', id).single();
    if (projectError) throw projectError;
    const profile = await this.getProfile(session.user.id).catch(() => null);
    if (project.user_id !== session.user.id && !this.isAdmin(profile)) {
      throw new Error(currentLang() === 'es' ? 'Solo el dueño del proyecto o un admin puede eliminarlo.' : 'Only the project owner or an admin can delete it.');
    }

    const paths = new Set();
    try {
      const { data, error } = await supabaseClient.rpc('project_storage_paths', { p_project_id: id });
      if (error) throw error;
      (data || []).forEach((p) => paths.add(typeof p === 'string' ? p : p.project_storage_paths));
    } catch (e) {
      try {
        (await this.listDocuments(id, { includeSuperseded: true }) || []).forEach((d) => paths.add(d.storage_path));
      } catch (e2) { /* best-effort */ }
    }
    try {
      const folders = new Set([session.user.id, project.user_id]);
      for (const owner of folders) {
        const { data: files } = await supabaseClient.storage.from('project-documents').list(`${owner}/${id}`, { limit: 1000 });
        (files || []).forEach((f) => { if (f.id) paths.add(`${owner}/${id}/${f.name}`); });
      }
    } catch (e) { /* best-effort */ }
    const all = [...paths].filter(Boolean);
    for (let i = 0; i < all.length; i += 100) {
      try {
        await supabaseClient.storage.from('project-documents').remove(all.slice(i, i + 100));
      } catch (e) {
        console.warn('[deleteProject] could not remove some files from Storage:', e);
      }
    }

    const { error } = await supabaseClient
      .from('projects')
      .delete()
      .eq('id', id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'project', entityId: id, details: all.length ? { storage_files_removed: all.length } : null });
  },

  /* ---------- Project phases (see migration_v70_project_phases.sql) ----------
     Optional breakdown of a project into phases, each with its own scope/
     budget/duration. Every create/update/delete below ends with
     recomputeProjectTotalsFromPhases() — once a project has >=1 phase, its
     own budget_amount/budget_amount_usd/duration_value/duration_unit stop
     being hand-entered and become the sum of its phases, read by every
     existing consumer (dashboard, AI Analysis, Investment Proposal, etc.)
     completely unchanged, since they still just read those same columns. */

  async listProjectPhases(projectId) {
    const { data, error } = await supabaseClient
      .from('project_phases')
      .select('*')
      .eq('project_id', projectId)
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data;
  },

  async createProjectPhase({ projectId, name, scope, budgetAmount, budgetAmountUsd, durationValue, durationUnit }) {
    const { data, error } = await supabaseClient
      .from('project_phases')
      .insert({
        project_id: projectId,
        name,
        scope: scope || null,
        budget_amount: budgetAmount === '' || budgetAmount == null ? null : Number(budgetAmount),
        budget_amount_usd: budgetAmountUsd === '' || budgetAmountUsd == null ? null : Number(budgetAmountUsd),
        duration_value: durationValue === '' || durationValue == null ? null : Number(durationValue),
        duration_unit: durationUnit || null,
      })
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'create', entityType: 'project_phase', entityId: data.id, entityLabel: data.name });
    await this.recomputeProjectTotalsFromPhases(projectId);
    return data;
  },

  // name_en/scope_en always nulled — this is a full-row rewrite (name/scope
  // are always sent, not a partial patch), same cache-invalidation
  // reasoning as updateProject() — see migration_v72_bilingual_free_text.sql.
  async updateProjectPhase(id, { projectId, name, scope, budgetAmount, budgetAmountUsd, durationValue, durationUnit }) {
    const { data, error } = await supabaseClient
      .from('project_phases')
      .update({
        name,
        name_en: null,
        scope: scope || null,
        scope_en: null,
        budget_amount: budgetAmount === '' || budgetAmount == null ? null : Number(budgetAmount),
        budget_amount_usd: budgetAmountUsd === '' || budgetAmountUsd == null ? null : Number(budgetAmountUsd),
        duration_value: durationValue === '' || durationValue == null ? null : Number(durationValue),
        duration_unit: durationUnit || null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'project_phase', entityId: data.id, entityLabel: data.name });
    await this.recomputeProjectTotalsFromPhases(projectId);
    return data;
  },

  async deleteProjectPhase(id, projectId) {
    const { error } = await supabaseClient.from('project_phases').delete().eq('id', id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'project_phase', entityId: id });
    await this.recomputeProjectTotalsFromPhases(projectId);
  },

  /* Sums the project's current phases back into its own budget_amount/
     budget_amount_usd/duration_value/duration_unit columns. Deliberately
     leaves a field untouched (rather than writing null/0) whenever every
     phase has a null value for it — a phase with no USD figure shouldn't
     wipe out a manually-entered budget_amount_usd, for instance. With zero
     phases, does nothing at all, so a project that never had phases (or
     just had its last one deleted) keeps whatever was last there. Phase
     durations are normalized to days before summing (months * 30) since
     phases can mix units — the total is always written back as
     {duration_value: <days>, duration_unit: 'days'}, not preserved
     per-unit. */
  async recomputeProjectTotalsFromPhases(projectId) {
    const phases = await this.listProjectPhases(projectId);
    if (!phases.length) return null;

    const sumOrNull = (key) => {
      const vals = phases.map((p) => p[key]).filter((v) => v != null);
      return vals.length ? vals.reduce((a, b) => a + Number(b), 0) : null;
    };
    const budgetAmount = sumOrNull('budget_amount');
    const budgetAmountUsd = sumOrNull('budget_amount_usd');
    const totalDays = phases.reduce((acc, p) => {
      if (p.duration_value == null) return acc;
      const days = p.duration_unit === 'months' ? p.duration_value * 30 : p.duration_value;
      return (acc || 0) + days;
    }, null);

    const update = { updated_at: new Date().toISOString() };
    if (budgetAmount != null) update.budget_amount = budgetAmount;
    if (budgetAmountUsd != null) update.budget_amount_usd = budgetAmountUsd;
    if (totalDays != null) {
      update.duration_value = totalDays;
      update.duration_unit = 'days';
    }
    if (Object.keys(update).length === 1) return null; // nothing but updated_at to write

    const { data, error } = await supabaseClient
      .from('projects')
      .update(update)
      .eq('id', projectId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  /* ---------- Programs ----------
     A Program groups several related projects under one umbrella — e.g.
     Chubut's "Hub Digital Patagónico", which bundled a submarine cable
     landing, a regional backbone and last-mile builds as separate
     projects, each financed independently, all presented by the same
     sponsoring organization. See supabase/migration_v9_programs.sql.
     Creating a Program is advisor/admin-only, but every Program is visible
     to every signed-in user (so any user can associate their own project
     with one) — see supabase/migration_v19_program_permissions.sql and
     canManagePrograms() above. */

  /* Returns every Program on the platform, regardless of who created it —
     enforced by the programs_select_all_authenticated RLS policy, not by
     anything client-side. Used by initiatives.html and
     financing-programs.html (each filters this same full list down to its
     own program_role) and by new-project.html's Initiative dropdown (so
     any user can pick any Program). */
  async listPrograms() {
    const { data, error } = await supabaseClient
      .from('programs')
      .select('*')
      .order('name', { ascending: true });
    if (error) throw error;
    return data;
  },

  async getProgram(id) {
    const { data, error } = await supabaseClient
      .from('programs')
      .select('*')
      .eq('id', id)
      .single();
    if (error) throw error;
    return data;
  },

  /* types is optional — a declared list of one or more project-type values
     (from PROJECT_TYPES) this Program covers, set by the owner independent
     of which projects have actually been submitted under it yet. Unlike a
     project (always single-type), a Program can be several — see
     supabase/migration_v11_program_types.sql. Advisor/admin-only — enforced
     by the programs_insert_advisor_or_admin RLS policy (see
     supabase/migration_v19_program_permissions.sql); a standard user's
     insert is rejected at the database level even if the UI hiding the
     "Create Program" button were somehow bypassed. */
  async createProgram({ verticals, name, nameEn, organization, organizationEn, organizationType, financingEntity, financingEntityEn, types, description, descriptionEn, templateKey, fundingStage, programRole }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    // verticals (migration_v86): only written when non-empty — same
    // reasoning as createProject().
    const row = {
        user_id: session.user.id,
        name,
        // Optional — see programDisplayName() above and
        // migration_v57_program_name_en.sql. '' and undefined both mean
        // "not provided" here, same convention as description below.
        name_en: nameEn || null,
        organization,
        // Optional — see programDisplayOrganization() above and
        // migration_v61_bilingual_organization_financing_entity.sql.
        organization_en: organizationEn || null,
        organization_type: organizationType || 'public',
        // Who actually finances the program — distinct from organization
        // above (who presents it). See migration_v36_program_financing_entity.sql.
        financing_entity: financingEntity || null,
        // Optional — see programDisplayFinancingEntity() above and
        // migration_v61_bilingual_organization_financing_entity.sql.
        financing_entity_en: financingEntityEn || null,
        types: types || [],
        description: description || null,
        // Optional — see programDisplayDescription() above and
        // migration_v60_bilingual_title_description.sql.
        description_en: descriptionEn || null,
        template_key: templateKey || null,
        funding_stage: fundingStage === 'preparation' ? 'preparation' : 'financing',
        // 'umbrella' = groups several independently-financed projects, not
        // itself a funding source (e.g. Atlántico-Pacífico) — see
        // PROGRAM_ROLE_LABELS above and migration_v43_program_role.sql.
        program_role: programRole === 'umbrella' ? 'umbrella' : 'financing',
      };
    if (Array.isArray(verticals) && verticals.length) row.verticals = verticals;
    let { data, error } = await supabaseClient.from('programs').insert(row).select().single();
    if (error && row.verticals && isMissingVerticalsColumn(error)) {
      delete row.verticals;
      ({ data, error } = await supabaseClient.from('programs').insert(row).select().single());
    }
    if (error) throw error;
    this.logActivity({ eventType: 'create', entityType: 'program', entityId: data.id, entityLabel: data.name });
    return data;
  },

  /* Owner-only — enforced by programs_update_own RLS. templateKey is
     optional — see PROGRAM_TEMPLATES/PROGRAM_TEMPLATE_OPTIONS above and
     supabase/migration_v18_program_template_key.sql. fundingStage is
     'preparation' (funds elaborating the project itself, e.g. USTDA) or
     'financing' (funds the project's implementation — FSU, BID, etc.,
     default) — see PROGRAM_FUNDING_STAGE_LABELS below and
     supabase/migration_v21_program_funding_stage_and_applications.sql. */
  async updateProgram(id, { verticals, name, nameEn, organization, organizationEn, organizationType, financingEntity, financingEntityEn, types, description, descriptionEn, templateKey, fundingStage, programRole }) {
    const row = {
        name,
        name_en: nameEn || null,
        organization,
        organization_en: organizationEn || null,
        organization_type: organizationType || 'public',
        financing_entity: financingEntity || null,
        financing_entity_en: financingEntityEn || null,
        types: types || [],
        description: description || null,
        description_en: descriptionEn || null,
        template_key: templateKey || null,
        funding_stage: fundingStage === 'preparation' ? 'preparation' : 'financing',
        program_role: programRole === 'umbrella' ? 'umbrella' : 'financing',
        updated_at: new Date().toISOString(),
      };
    // verticals: only when passed (undefined = leave as is).
    if (Array.isArray(verticals)) row.verticals = verticals;
    let { data, error } = await supabaseClient.from('programs').update(row).eq('id', id).select().single();
    if (error && row.verticals && isMissingVerticalsColumn(error)) {
      delete row.verticals;
      ({ data, error } = await supabaseClient.from('programs').update(row).eq('id', id).select().single());
    }
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'program', entityId: id, entityLabel: data.name });
    return data;
  },

  /* Owner or admin only — enforced by the programs_delete_own_or_admin RLS
     policy (see supabase/migration_v14_delete_policies.sql). Does NOT
     delete the program's member projects — projects.program_id is "on
     delete set null", so they're simply unlinked, not removed. Any
     program_documents attached to this program ARE cascade-deleted along
     with it. */
  async deleteProgram(id) {
    const { error } = await supabaseClient
      .from('programs')
      .delete()
      .eq('id', id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'program', entityId: id });
  },

  /* ---------- Program applications (multi-program) ----------
     A project can apply to several financing Programs at once — e.g. FSU +
     BID together for implementation financing, plus a separate
     'preparation'-stage Program (USTDA) for funding to elaborate the
     project itself — independent of the single "umbrella" program_id on
     projects (Chubut Hub Digital-style grouping). See
     supabase/migration_v21_program_funding_stage_and_applications.sql. */

  /* Every Program this project has applied to, with the program's name/
     template_key/funding_stage embedded — used by project.html to render
     the "Financing Programs" section and to know which Programs are still
     available to apply to. */
  async listProjectPrograms(projectId) {
    const { data, error } = await supabaseClient
      .from('project_programs')
      .select('*, programs(name, name_en, template_key, funding_stage, financing_entity)')
      .eq('project_id', projectId)
      .order('applied_at', { ascending: true });
    if (error) throw error;
    return data;
  },

  /* Batch version for dashboard.html's project grid — one query for every
     row instead of one per project. Returns a Map keyed by project_id, each
     value the array of { program_id, programs: { name, template_key,
     funding_stage, financing_entity } } rows for that project.
     template_key is included (in addition to the fields the umbrella-tag/
     filter UI already used) so dashboard.html can also feed these rows into
     isFsuScoringEligible(project, appliedPrograms) — see that function and
     its PLATFORM_SETUP.md write-up for why applied financing programs, not
     just a project's primary/preparation program, can unlock FSU Scoring. */
  async listProjectProgramsForProjects(projectIds) {
    const ids = (projectIds || []).filter(Boolean);
    const map = new Map();
    if (!ids.length) return map;
    const { data, error } = await supabaseClient
      .from('project_programs')
      .select('project_id, program_id, programs(name, name_en, template_key, funding_stage, financing_entity)')
      .in('project_id', ids);
    if (error) throw error;
    (data || []).forEach((row) => {
      if (!map.has(row.project_id)) map.set(row.project_id, []);
      map.get(row.project_id).push(row);
    });
    return map;
  },

  /* Records (or updates, if already applied) a project's application to a
     Program. templateAnswers/notes are optional — only meaningful when the
     Program has a template_key (see PROGRAM_TEMPLATES); a plain application
     to a Program with no template just passes neither. RLS
     (project_programs_insert_own_or_assigned_advisor) restricts this to the
     project's owner or its currently-assigned advisor.

     financingPercentage/financingAmount (migration_v35_financing_mix.sql /
     migration_v37_financing_amounts.sql — a project's financing can be
     expressed as either, independently, same convention as
     fsu_amount/fsu_percentage) are also optional and, unlike
     templateAnswers/notes above, are deliberately left OUT of the upserted
     object entirely when not passed — rather than defaulting them to null
     like those two — so that calling applyToProgram() again later purely
     to update notes/template answers never wipes out a share set earlier
     via updateProjectProgramFinancing() below, and vice versa. */
  async applyToProgram(projectId, programId, { templateAnswers, notes, financingPercentage, financingAmount } = {}) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const payload = {
      project_id: projectId,
      program_id: programId,
      user_id: session.user.id,
      template_answers: templateAnswers || null,
      notes: notes || null,
    };
    if (financingPercentage !== undefined) {
      payload.financing_percentage = financingPercentage === '' || financingPercentage == null ? null : Number(financingPercentage);
    }
    if (financingAmount !== undefined) {
      payload.financing_amount = financingAmount === '' || financingAmount == null ? null : Number(financingAmount);
    }
    const { data, error } = await supabaseClient
      .from('project_programs')
      .upsert(payload, { onConflict: 'project_id,program_id' })
      .select('*, programs(name, name_en, template_key, funding_stage, financing_entity)')
      .single();
    if (error) throw error;
    return data;
  },

  /* Updates just the financing_percentage/financing_amount of an existing
     application — used by project.html's per-row financing controls so an
     advisor can fill in or adjust a Program's share of the financing mix
     (expressed as a % and/or an absolute amount) without touching its
     template answers/notes. Only the keys actually passed are included in
     the update, so calling this with just { percentage } (say) leaves
     financing_amount on the row untouched — same non-destructive pattern
     as applyToProgram above. Same RLS gate (owner or assigned advisor). */
  async updateProjectProgramFinancing(projectId, programId, { percentage, amount } = {}) {
    const updates = {};
    if (percentage !== undefined) {
      updates.financing_percentage = percentage === '' || percentage == null ? null : Number(percentage);
    }
    if (amount !== undefined) {
      updates.financing_amount = amount === '' || amount == null ? null : Number(amount);
    }
    const { data, error } = await supabaseClient
      .from('project_programs')
      .update(updates)
      .eq('project_id', projectId)
      .eq('program_id', programId)
      .select('*, programs(name, name_en, template_key, funding_stage, financing_entity)')
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'program', entityId: programId, entityLabel: 'Project-program financing update' });
    return data;
  },

  /* Financing mix summary for a project (migration_v35_financing_mix.sql,
     extended by migration_v37_financing_amounts.sql): the FSU's share,
     every financing-stage Program application's share (skipping
     preparation-stage ones — see the column comment on
     project_programs.financing_percentage), and the "other/unregistered
     source" share, plus the total — all expressed as % of budget_amount.

     Each of the three components can be entered as a % OR as an absolute
     amount (ARS), independently (same convention as fsu_amount/
     fsu_percentage since migration_v33). When a % is set explicitly, that's
     used as-is. When only an amount is set, it's converted to a % of
     project.budget_amount — if budget_amount isn't set, an amount alone
     can't be turned into a share of it, so that component contributes 0
     here (the amount is still shown to the user elsewhere, e.g.
     fsuAttrAmount/otherFinancingAmount on project.html — this function only
     computes the % coverage summary, it doesn't hide entered amounts).

     Missing/unset shares count as 0 so a partially-filled-in mix still
     sums to something meaningful; totalPct can legitimately be less than
     100 (mix still being worked out) or, if someone overshoots, more than
     100 — callers (project.html) decide how to flag that, this just does
     the arithmetic.

     FSU double-counting fix (Pablo's report, Sep 2026): the project's own
     direct fsu_percentage/fsu_amount and an FSU-linked Program application's
     own financing_percentage/financing_amount (e.g. applying to "FSU —
     Créditos a Tasa Subsidiada (TASU)") represent the SAME pool of money,
     not two separate ones — project.html's Financing tab already merges
     them into one visual "Universal Service Fund (FSU)" block for exactly
     this reason (see isFsuFinancingEntity() below). Simply adding both to
     the total would double-count that money once a project applies to a
     specific FSU program and fills in ITS share too. So: once at least one
     FSU-linked program has its own saved share, that tracked share (or the
     sum of them, if more than one) IS the FSU contribution to the total —
     the direct project-level field is only used as a fallback while no FSU
     program's share has been entered yet. */
  computeFinancingCoverage(project, projectPrograms) {
    const budget = project && project.budget_amount != null ? Number(project.budget_amount) : null;
    const pctOf = (amount) => (budget && budget > 0 && amount != null ? Math.round((Number(amount) / budget) * 100) : null);
    const effectivePct = (explicitPct, amount) => {
      if (explicitPct != null) return Number(explicitPct);
      const derived = pctOf(amount);
      return derived != null ? derived : 0;
    };

    const otherPct = project ? effectivePct(project.other_financing_percentage, project.other_financing_amount) : 0;
    const programShares = (projectPrograms || [])
      .filter((row) => row.programs && row.programs.funding_stage !== 'preparation' && (row.financing_percentage != null || row.financing_amount != null))
      .map((row) => ({
        name: row.programs.name,
        // Carried through so callers can call programDisplayName({ name,
        // name_en }, lang) instead of hardcoding the Spanish name in the
        // coverage breakdown text — see migration_v57_program_name_en.sql.
        nameEn: row.programs.name_en || null,
        pct: effectivePct(row.financing_percentage, row.financing_amount),
        isFsu: this.isFsuFinancingEntity(row.programs.financing_entity),
      }));
    const fsuProgramShares = programShares.filter((s) => s.isFsu);
    const fsuProgramsPct = fsuProgramShares.reduce((sum, s) => sum + s.pct, 0);
    const fsuPct = fsuProgramShares.length
      ? fsuProgramsPct
      : (project ? effectivePct(project.fsu_percentage, project.fsu_amount) : 0);
    // Non-FSU program shares only, to avoid adding the FSU ones a second
    // time on top of fsuPct above.
    const programsPct = programShares.reduce((sum, s) => sum + (s.isFsu ? 0 : s.pct), 0);
    const totalPct = fsuPct + otherPct + programsPct;
    // requiredPct/remainingToRequiredPct (Pablo, sep 2026 — financing
    // management split out of new-project.html): the TARGET
    // app/project-financing.html's coverage bar tries to reach, from
    // financing_required_percentage (see migration_v56) — defaults to 100
    // when unset, via effectiveFinancingRequiredPercentage() below, so every
    // project created before this field existed keeps behaving exactly like
    // before (100% needs financing). remainingToRequiredPct can go negative
    // once totalPct overshoots requiredPct — callers decide how to flag
    // that, same "just the arithmetic" posture as totalPct vs. 100 above.
    const requiredPct = this.effectiveFinancingRequiredPercentage(project);
    return {
      fsuPct,
      otherPct,
      programShares,
      programsPct,
      totalPct,
      requiredPct,
      remainingToRequiredPct: requiredPct - totalPct,
    };
  },

  /* NULL/unset financing_required_percentage means "not specified", which
     every caller treats as 100 (the whole budget needs external financing)
     — see the column comment in supabase/schema.sql and
     migration_v56_financing_required_percentage.sql. */
  effectiveFinancingRequiredPercentage(project) {
    return project && project.financing_required_percentage != null
      ? Number(project.financing_required_percentage)
      : 100;
  },

  /* Withdraws a project's application to a Program (owner or assigned
     advisor only — project_programs_delete_own_or_assigned_advisor RLS). */
  async removeProjectProgram(projectId, programId) {
    const { error } = await supabaseClient
      .from('project_programs')
      .delete()
      .eq('project_id', projectId)
      .eq('program_id', programId);
    if (error) throw error;
  },

  /* ---------- Casos de Éxito (Success Cases) ----------
     See supabase/migration_v59_success_cases.sql and the block comment
     above SUCCESS_CASE_SECTORS. Same two-layer shape as Programs above:
     a shared library (listSuccessCases/getSuccessCase/createSuccessCase/
     updateSuccessCase/deleteSuccessCase) plus a project-linking join table
     (listProjectSuccessCases/linkSuccessCaseToProject/
     unlinkSuccessCaseFromProject), modeled directly on
     listProjectPrograms/applyToProgram/removeProjectProgram. */

  /* Every case on the platform — success_cases_select_all_authenticated RLS
     already restricts this to signed-in users, so no client-side filtering
     is needed here; app/success-cases.html applies sector/country/text
     filters in the UI. */
  async listSuccessCases() {
    const { data, error } = await supabaseClient
      .from('success_cases')
      .select('*')
      .order('created_at', { ascending: false });
    if (error) throw error;
    return data;
  },

  async getSuccessCase(id) {
    const { data, error } = await supabaseClient
      .from('success_cases')
      .select('*')
      .eq('id', id)
      .single();
    if (error) throw error;
    return data;
  },

  /* Advisor/admin-only — enforced by success_cases_insert_advisor_or_admin
     RLS. titleEn/summaryEn/metrics/beneficiariesCount/sourceLabel/
     sourceUrl/region are all optional. titleEn added sep 2026 — see
     successCaseDisplayTitle() below and
     migration_v60_bilingual_title_description.sql. */
  async createSuccessCase({ title, titleEn, provider, country, region, sector, summaryEs, summaryEn, beneficiariesCount, metricsEs, metricsEn, sourceLabel, sourceUrl }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data, error } = await supabaseClient
      .from('success_cases')
      .insert({
        created_by: session.user.id,
        title,
        title_en: titleEn || null,
        provider: provider || 'Starlink',
        country,
        region: region || null,
        sector,
        summary_es: summaryEs,
        summary_en: summaryEn || null,
        beneficiaries_count: beneficiariesCount != null && beneficiariesCount !== '' ? Number(beneficiariesCount) : null,
        metrics_es: metricsEs || null,
        metrics_en: metricsEn || null,
        source_label: sourceLabel || null,
        source_url: sourceUrl || null,
      })
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'create', entityType: 'success_case', entityId: data.id, entityLabel: data.title });
    return data;
  },

  /* Advisor/admin-only — enforced by success_cases_update_advisor_or_admin
     RLS (no "owner" concept, same as Master Data — any advisor/admin can
     edit any case). */
  async updateSuccessCase(id, { title, titleEn, provider, country, region, sector, summaryEs, summaryEn, beneficiariesCount, metricsEs, metricsEn, sourceLabel, sourceUrl }) {
    const { data, error } = await supabaseClient
      .from('success_cases')
      .update({
        title,
        title_en: titleEn || null,
        provider: provider || 'Starlink',
        country,
        region: region || null,
        sector,
        summary_es: summaryEs,
        summary_en: summaryEn || null,
        beneficiaries_count: beneficiariesCount != null && beneficiariesCount !== '' ? Number(beneficiariesCount) : null,
        metrics_es: metricsEs || null,
        metrics_en: metricsEn || null,
        source_label: sourceLabel || null,
        source_url: sourceUrl || null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'success_case', entityId: id, entityLabel: data.title });
    return data;
  },

  async deleteSuccessCase(id) {
    const { error } = await supabaseClient
      .from('success_cases')
      .delete()
      .eq('id', id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'success_case', entityId: id });
  },

  /* Every success case a project cites as reference/precedent, with the
     case's own fields embedded — used by project.html's "Casos de Éxito de
     Referencia" section and by new-project.html's picker (to know which
     cases are already linked). */
  async listProjectSuccessCases(projectId) {
    const { data, error } = await supabaseClient
      .from('project_success_cases')
      .select('*, success_cases(title, title_en, provider, country, region, sector, summary_es, summary_en, source_label, source_url)')
      .eq('project_id', projectId)
      .order('linked_at', { ascending: true });
    if (error) throw error;
    return data;
  },

  /* Links a success case to a project as reference/inspiration — owner or
     assigned advisor only (project_success_cases_insert_own_or_assigned_advisor
     RLS). note is optional free text on why the case is relevant. Re-linking
     an already-linked case is a no-op error the caller can safely ignore
     (unique (project_id, success_case_id)).

     Pablo, sep 2026: "elijo el caso y presiono link pero no hace nada" —
     the .select() below used to return just the bare project_success_cases
     row (no embedded success_cases). project.html's renderSuccessCases()
     reads `row.success_cases` and silently skips (`if (!c) return;`) any
     row missing it, so linking APPEARED to do nothing even though the
     insert had actually succeeded — the picker's list just never re-drew.
     Embedding the same success_cases(...) fields listProjectSuccessCases()
     already selects means the newly-linked row is immediately renderable
     without a second round-trip. */
  async linkSuccessCaseToProject(projectId, successCaseId, { note } = {}) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data, error } = await supabaseClient
      .from('project_success_cases')
      .insert({
        project_id: projectId,
        success_case_id: successCaseId,
        user_id: session.user.id,
        note: note || null,
      })
      .select('*, success_cases(title, title_en, provider, country, region, sector, summary_es, summary_en, source_label, source_url)')
      .single();
    if (error) throw error;
    return data;
  },

  /* Owner or assigned advisor only — project_success_cases_delete_own_or_assigned_advisor RLS. */
  async unlinkSuccessCaseFromProject(projectId, successCaseId) {
    const { error } = await supabaseClient
      .from('project_success_cases')
      .delete()
      .eq('project_id', projectId)
      .eq('success_case_id', successCaseId);
    if (error) throw error;
  },

  /* Pablo, sep 2026: "El alta de un nuevo Success case se debería poder
     cargar a partir de un documento pdf subido a la plataforma. Luego
     completar los datos restantes, si fuera necesario, a mano." — sends
     the PDF straight to api/extract-success-case.js as base64 (the file
     hasn't been saved anywhere yet, same shape as extractBusinessCard()
     above) and gets back proposed field values to prefill the New Success
     Case form with. Never writes anything — createSuccessCase() still runs
     separately once the advisor reviews/edits and submits the form. */
  /* Uploads a PDF to Storage under a TEMPORARY path — {userId}/tmp-
     extractions/{timestamp}_{filename} in the existing project-documents
     bucket, deliberately reusing the SAME "own folder" RLS policies every
     other upload here already relies on (doc_upload_own_folder/
     doc_read_own_folder_or_advisor/doc_delete_own_folder in schema.sql —
     they key off the path's first segment being auth.uid(), so this new
     'tmp-extractions' second segment needs no new migration/policy at
     all). Used ONLY to get a base64 PDF's bytes to the extraction
     endpoints without hitting Vercel's hard ~4.5MB serverless request-body
     ceiling (see the comment on extractSuccessCase() below for the "413
     Content Too Large" bug this fixes, sep 2026) — the file has no owning
     project/success-case yet, so there's nowhere "real" to attach it;
     deleteTempExtractionFile() below cleans it up right after extraction
     finishes (best-effort, not load-bearing). */
  async uploadTempExtractionFile(file) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const userId = session.user.id;
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    // Random suffix: the version-diff flow uploads the old and the new
    // version in parallel, often with the same file name.
    const storagePath = `${userId}/tmp-extractions/${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${safeName}`;
    const { error } = await supabaseClient.storage.from('project-documents').upload(storagePath, file);
    if (error) throw error;
    return storagePath;
  },

  /* An already-attached project document as a File, so it can go through
     uploadTempExtractionFile() like a freshly picked one —
     api/extract-project-data.js only reads the caller's own
     tmp-extractions folder (the document may have been uploaded by
     someone else). Same read access as getDocumentUrl(). */
  async downloadDocumentAsFile(doc) {
    const { data, error } = await supabaseClient.storage.from('project-documents').download(doc.storage_path);
    if (error) throw error;
    return new File([data], doc.file_name, { type: data.type || 'application/pdf' });
  },

  // Best-effort cleanup — called after an extraction call finishes (success
  // or failure), never awaited by the caller in a way that blocks the UI.
  // A leftover temp file is harmless (same "own folder" RLS means only the
  // uploader/an advisor can ever read it) but there's no reason to keep it.
  async deleteTempExtractionFile(storagePath) {
    if (!storagePath) return;
    try {
      await supabaseClient.storage.from('project-documents').remove([storagePath]);
    } catch (e) { /* non-critical */ }
  },

  /* Sends a PDF for AI extraction — as of sep 2026 this sends the Storage
     PATH (from uploadTempExtractionFile() above), NOT the file's base64
     bytes, in the request body. Originally this endpoint took
     {pdfBase64, fileName} directly, which worked fine against
     local-server.js (Express, configurable body limit) but broke in real
     production on Vercel with "413 Content Too Large" — Vercel's Node.js
     serverless functions enforce a hard ~4.5MB request body ceiling that
     cannot be raised via any app-level config, unrelated to this file's
     own (much larger) MAX_BASE64_LENGTH check in
     api/extract-success-case.js, which never even got a chance to run.
     Sending just a short Storage path keeps the request body tiny
     regardless of PDF size; the endpoint downloads the actual bytes
     server-side via the service-role key, same as api/
     extract-template-data.js already does for documents attached to an
     existing project. */
  async extractSuccessCase(storagePath, fileName) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const res = await fetch(extractSuccessCaseUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ storagePath, fileName }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error('[extractSuccessCase] failed:', body.error, body.detail || body.raw || '');
      throw new Error(body.error || 'PDF extraction request failed.');
    }
    return body;
  },

  /* Pablo, sep 2026: "cuando se carga un proyecto nuevo se debe tener la
     opción de hacerlo desde uno o varios PDF y que un agente lea los
     documentos y obtenga todos los atributos posibles. Luego, permitir la
     edición de los datos como hasta ahora." Same shape/same Storage-path
     fix as extractSuccessCase() above, but takes an ARRAY of files (api/
     extract-project-data.js concatenates their text server-side into one
     model call) and targets new-project.html's fixed wizard field set
     instead of a caller-supplied list. `files` is
     [{storagePath, fileName}, ...] — each storagePath comes from a
     separate uploadTempExtractionFile() call. Never writes anything —
     createProject() still runs separately once the user reviews/edits and
     submits Step 1. */
  async extractProjectData(files) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const res = await fetch(extractProjectDataUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ files }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error('[extractProjectData] failed:', body.error, body.detail || body.raw || '');
      throw new Error(body.error || 'PDF extraction request failed.');
    }
    return body;
  },

  /* "Subir versión actualizada" (Pablo, nov 2026): same endpoint as
     extractProjectData(), in version-diff mode — the server reads both
     versions, returns { identical: true } without any model call when the
     text is the same, and otherwise reports only the project fields,
     technical-template fields (`templateFields`, flattenTemplateFields()
     shape) and phases that the changes between versions alter. */
  async extractProjectVersionChanges(newFile, previousFile, templateFields) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const res = await fetch(extractProjectDataUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({
        files: [newFile],
        previousFiles: [previousFile],
        templateFields: (templateFields || []).map((f) => ({
          key: f.key, label: f.label, type: f.type,
          options: f.type === 'select' ? (f.options || []).map((o) => o.value) : undefined,
        })),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error('[extractProjectVersionChanges] failed:', body.error, body.detail || body.raw || '');
      throw new Error(body.error || 'Document comparison failed.');
    }
    return body;
  },

  // SHA-256 of a File/Blob, hex — used to tell an identical re-upload of
  // the current document version apart before spending any AI call.
  async fileSha256(file) {
    if (!(window.crypto && crypto.subtle)) return null;
    const buf = await file.arrayBuffer();
    const hash = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, '0')).join('');
  },

  programOrgTypeLabel(value) {
    const entry = PROGRAM_ORG_TYPE_LABELS[value];
    return entry ? entry[currentLang()] : value;
  },

  PROGRAM_FUNDING_STAGE_LABELS,
  programFundingStageLabel(value) {
    const entry = PROGRAM_FUNDING_STAGE_LABELS[value];
    return entry ? entry[currentLang()] : value;
  },

  PROGRAM_ROLE_LABELS,
  programRoleLabel(value) {
    const entry = PROGRAM_ROLE_LABELS[value || 'financing'];
    return entry ? entry[currentLang()] : value;
  },
  // Defaults missing/legacy data (programs created before migration_v43) to
  // 'financing' — the role every Program had before 'umbrella' existed, so
  // nothing already in the financing/preparation pickers silently
  // disappears just because it predates this field.
  isUmbrellaProgram(pg) {
    return !!pg && pg.program_role === 'umbrella';
  },
  // Inverse of isUmbrellaProgram() above — used by app/financing-programs.html
  // to list only real funding sources, and treats a missing/legacy
  // program_role as 'financing' (the pre-migration_v43 default) rather than
  // silently dropping older rows.
  isFinancingProgram(pg) {
    return !!pg && pg.program_role !== 'umbrella';
  },

  // Pablo, sep 2026: "lo que no esta traducido son los titulos de los
  // programas de financiamiento" — programs.name is a single plain-text
  // field entered once (in whatever language) when the program is created,
  // so it never changed when the viewer toggled the site to English. Fix:
  // an optional programs.name_en column (migration_v57_program_name_en.sql)
  // — same bilingual convention as framework_analysis.*_en (see
  // localizeAnalysis() above) — that a program creator/editor can fill in.
  // This helper is the single place every screen goes through to decide
  // which name to show: falls back to the original `name` whenever
  // `name_en` hasn't been filled in (every pre-existing Program, and any
  // future one whose creator skips the optional field), so nothing breaks
  // for programs without an English name yet. `program` can be either a
  // full Program row or a plain { name, name_en } shape (e.g. built from a
  // project_programs embed or an AI recommendation item) — only those two
  // keys are read.
  programDisplayName(program, lang) {
    if (!program) return '';
    const targetLang = lang || currentLang();
    if (targetLang === 'en' && program.name_en) return program.name_en;
    return program.name || '';
  },

  // Same fallback convention as programDisplayName() above, for the
  // program's free-text description — Pablo, sep 2026: "tanto en Success
  // Cases como en Financing Programs hay que poner en inglés todo el
  // contenido cuando el idioma seleccionado es el inglés". See
  // migration_v60_bilingual_title_description.sql.
  programDisplayDescription(program, lang) {
    if (!program) return '';
    const targetLang = lang || currentLang();
    if (targetLang === 'en' && program.description_en) return program.description_en;
    return program.description || '';
  },

  // Same fallback convention, for the program's "presenting organization"
  // free-text field — Pablo, sep 2026 follow-up: "en la pantalla
  // financing_program también hay que traducir al inglés el contenido
  // cuando está seleccionado el idioma inglés." organization is almost
  // always entered in Spanish (e.g. "Ente Nacional de Comunicaciones
  // (ENACOM)") and showed up untranslated in English mode. See
  // migration_v61_bilingual_organization_financing_entity.sql.
  programDisplayOrganization(program, lang) {
    if (!program) return '';
    const targetLang = lang || currentLang();
    if (targetLang === 'en' && program.organization_en) return program.organization_en;
    return program.organization || '';
  },

  // Same fallback convention, for financing_entity — who actually funds the
  // program (distinct from organization above, who presents it). Some
  // values are already entered in English (e.g. DFC's full name), others in
  // Spanish (e.g. "Banco Interamericano de Desarrollo (BID)") — this lets
  // either be paired with an explicit override for the other language. See
  // migration_v61_bilingual_organization_financing_entity.sql.
  programDisplayFinancingEntity(program, lang) {
    if (!program) return '';
    const targetLang = lang || currentLang();
    if (targetLang === 'en' && program.financing_entity_en) return program.financing_entity_en;
    return program.financing_entity || '';
  },

  // Same fallback convention, for a success_cases row's title — see
  // migration_v60_bilingual_title_description.sql and the comment above
  // programDisplayName(). `successCase` can be either a full success_cases
  // row or a plain { title, title_en } shape (e.g. from a
  // project_success_cases embed).
  successCaseDisplayTitle(successCase, lang) {
    if (!successCase) return '';
    const targetLang = lang || currentLang();
    if (targetLang === 'en' && successCase.title_en) return successCase.title_en;
    return successCase.title || '';
  },

  // Agreed convention (migration_v36_program_financing_entity.sql): a
  // Program tied to the Universal Service Fund has financing_entity set to
  // exactly this string. Comparison is case/whitespace-insensitive so
  // "Enacom-FSU", "enacom-fsu ", etc. all still match — the DB column has
  // no CHECK constraint enforcing the exact casing, it's a data-entry
  // convention, not a closed enum. Used by app/project.html's Financing
  // tab to group FSU program applications together with the project's own
  // direct FSU fields (fsu_amount/fsu_scope/fsu_percentage) in one block,
  // separate from every other financing source.
  FSU_FINANCING_ENTITY: 'ENACOM-FSU',
  isFsuFinancingEntity(value) {
    return !!value && value.trim().toLowerCase() === 'enacom-fsu';
  },

  async updateProjectStatus(projectId, status) {
    const { error } = await supabaseClient
      .from('projects')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', projectId);
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'project', entityId: projectId, entityLabel: status });
  },

  /* ---------- Project workflow (advisor-driven stage advancement) ----------
     See supabase/migration_v12_workflow.sql and
     supabase/migration_v20_workflow_promote_demote.sql. All writes go
     through the RPCs below (SECURITY DEFINER functions on the database
     side) — never a direct .update() on projects — so an advisor gets
     exactly this narrow capability without a broad "advisors can edit any
     project" RLS grant.

     State machine (see migration_v20 for the full rationale):
       Not Analyzed (readiness_stage null) — owner runs the self-assessment,
         which moves it to Concept Stage (see submitManualAssessment below).
       Concept Stage — an advisor who takes it can send it back to Not
         Analyzed (returnProjectToNotAnalyzed), run AI Analysis, or promote
         it to Early Structuring (promoteProjectWorkflow).
       Early Structuring / Advanced Structuring — promote or demote, always
         with a mandatory comment.
       Investment Ready — terminal, no promote or demote. */

  /* Claims a project for the calling advisor. Unrestricted today: any
     advisor/admin can take (or re-take from someone else) any project. */
  async takeProject(projectId) {
    const { error } = await supabaseClient.rpc('take_project', { p_project_id: projectId });
    if (error) throw error;
  },

  /* Pushes a project exactly one stage forward (Concept Stage → Early
     Structuring → Advanced Structuring → Investment Ready), claims it for
     the calling advisor, and logs the transition. `note` is mandatory — the
     database rejects a null/blank one — so callers should collect it from
     the advisor before calling this rather than relying solely on the
     thrown error. Also throws if the project hasn't had its first
     self-assessment yet (readiness_stage still null) or is already at the
     final stage — callers should check nextWorkflowStage() first to
     disable the button. Returns the new stage. */
  async promoteProjectWorkflow(projectId, note) {
    const { data, error } = await supabaseClient.rpc('promote_project_workflow', {
      p_project_id: projectId,
      p_note: note,
    });
    if (error) throw error;
    return data;
  },

  /* Mirror of promoteProjectWorkflow, one stage backward. Throws if the
     project is at Concept Stage (use returnProjectToNotAnalyzed instead)
     or at Investment Ready (terminal — no demote per spec). `note` is
     mandatory. Returns the new stage. */
  async demoteProjectWorkflow(projectId, note) {
    const { data, error } = await supabaseClient.rpc('demote_project_workflow', {
      p_project_id: projectId,
      p_note: note,
    });
    if (error) throw error;
    return data;
  },

  /* The one stage-change action that isn't a simple forward/backward step:
     sends a Concept Stage project all the way back to Not Analyzed and
     un-claims it (assigned_advisor_id → null), so it's back in the owner's
     hands to redo the self-assessment. Only callable from Concept Stage —
     throws otherwise. `note` is mandatory (the reason shown to the owner).
     Returns 'Not Analyzed'. */
  async returnProjectToNotAnalyzed(projectId, note) {
    const { data, error } = await supabaseClient.rpc('return_project_to_not_analyzed', {
      p_project_id: projectId,
      p_note: note,
    });
    if (error) throw error;
    return data;
  },

  /* Full transition history for a project, oldest first — used to render
     the workflow's "who did what, when" log on project.html. */
  async getWorkflowEvents(projectId) {
    const { data, error } = await supabaseClient
      .from('project_workflow_events')
      .select('*, advisor:profiles!project_workflow_events_advisor_id_fkey(full_name)')
      .eq('project_id', projectId)
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data;
  },

  /* ---------- Promotion requirements (see migration_v65_promotion_requirements.sql) ----------
     Pablo, sep 2026: quiere requisitos mínimos configurables por transición
     de readiness_stage, chequeados tanto por el Promote manual (aviso con
     opción de continuar, comentario obligatorio como siempre) como por un
     "agente de IA de promoción" nuevo (ver runPromotionAgent() más abajo)
     que combina estas mismas reglas con juicio cualitativo de un LLM. */

  MANDATORY_DOCUMENT_TYPES,

  /* Todas las filas de promotion_requirements (una por transición) — usado
     tanto por evaluatePromotionRequirements() como por
     app/promotion-requirements.html para poblar el editor de umbrales. */
  async getPromotionRequirements() {
    const { data, error } = await supabaseClient
      .from('promotion_requirements')
      .select('*')
      .order('from_stage', { ascending: true });
    if (error) throw error;
    return data;
  },

  /* La fila de promotion_requirements para una transición puntual, o null si
     no hay ninguna configurada todavía (evaluatePromotionRequirements()
     trata "sin fila" como "sin requisitos", nunca como bloqueo). */
  promotionRequirementFor(requirements, fromStage, toStage) {
    return (requirements || []).find((r) => r.from_stage === fromStage && r.to_stage === toStage) || null;
  },

  /* Admin-only a nivel RLS (promotion_requirements_write_admin) — usado por
     app/promotion-requirements.html. Upsert manual (select + update/insert)
     en vez de .upsert() con onConflict para quedar en el mismo estilo que
     el resto de platform.js (ver recommend-financing.js del lado servidor
     para el mismo criterio). */
  async updatePromotionRequirement(fromStage, toStage, fields) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const payload = {
      min_analysis_score: fields.minAnalysisScore == null ? null : Number(fields.minAnalysisScore),
      require_mandatory_documents: !!fields.requireMandatoryDocuments,
      min_financing_coverage_pct: fields.minFinancingCoveragePct == null ? null : Number(fields.minFinancingCoveragePct),
      require_risk_matrix: !!fields.requireRiskMatrix,
      updated_by: session.user.id,
      updated_at: new Date().toISOString(),
    };
    const { data: existing, error: findErr } = await supabaseClient
      .from('promotion_requirements')
      .select('id')
      .eq('from_stage', fromStage)
      .eq('to_stage', toStage)
      .maybeSingle();
    if (findErr) throw findErr;
    if (existing) {
      const { data, error } = await supabaseClient
        .from('promotion_requirements')
        .update(payload)
        .eq('id', existing.id)
        .select()
        .single();
      if (error) throw error;
      this.logActivity({ eventType: 'update', entityType: 'promotion_requirement', entityLabel: `${fromStage} → ${toStage}` });
      return data;
    }
    const { data, error } = await supabaseClient
      .from('promotion_requirements')
      .insert({ from_stage: fromStage, to_stage: toStage, ...payload })
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'create', entityType: 'promotion_requirement', entityLabel: `${fromStage} → ${toStage}` });
    return data;
  },

  /* Corazón del chequeo de requisitos — corre enteramente client-side (los
     mismos datos que project.html ya tiene cargados: análisis, documentos,
     financiamiento, riesgos), sin llamar al agente de IA. Usado por:
       (a) el Promote manual, ANTES de llamar a promoteProjectWorkflow() —
           si hay requisitos incumplidos, project.html se los muestra al
           advisor y le pide confirmar igual (avisar pero permitir
           continuar, decisión de Pablo sep 2026) usando el comentario
           obligatorio que el RPC ya exige;
       (b) el propio agente de IA (api/promotion-agent.js) como la parte
           "reglas" de su veredicto reglas+LLM combinado — el servidor
           reimplementa esta misma lógica en Node (no puede importar este
           archivo del navegador), igual que ya hace con
           computeFinancingCoverage() en recommend-financing.js.
     Devuelve null si el proyecto ya está en la etapa final o no tiene
     readiness_stage (nada que evaluar — nextWorkflowStage() ya cubre ese
     caso para decidir si mostrar el botón Promote). */
  async evaluatePromotionRequirements(project, { analysis, documents, projectPrograms, risks } = {}) {
    const toStage = this.nextWorkflowStage(project);
    if (!toStage) return null;
    const fromStage = project.readiness_stage;

    const unmet = [];
    const details = {};

    const score = analysis && analysis.overall_score != null ? Number(analysis.overall_score) : null;
    details.analysisScore = score;

    const docTypesPresent = new Set((documents || []).map((d) => d.document_type));
    const missingDocTypes = MANDATORY_DOCUMENT_TYPES.filter((t) => !docTypesPresent.has(t));
    details.missingDocumentTypes = missingDocTypes;

    const coverage = this.computeFinancingCoverage(project, projectPrograms || []);
    details.financingCoveragePct = coverage.totalPct;

    const riskCount = (risks || []).length;
    details.riskCount = riskCount;

    const allRequirements = await this.getPromotionRequirements();
    const req = this.promotionRequirementFor(allRequirements, fromStage, toStage);
    if (!req) {
      // Sin fila configurada para esta transición = sin requisitos.
      return { fromStage, toStage, eligible: true, unmet: [], requirement: null, details };
    }

    if (req.min_analysis_score != null && (score == null || score < req.min_analysis_score)) {
      unmet.push({ key: 'min_analysis_score', threshold: req.min_analysis_score, actual: score });
    }
    if (req.require_mandatory_documents && missingDocTypes.length) {
      unmet.push({ key: 'require_mandatory_documents', missingDocumentTypes: missingDocTypes });
    }
    if (req.min_financing_coverage_pct != null && coverage.totalPct < req.min_financing_coverage_pct) {
      unmet.push({ key: 'min_financing_coverage_pct', threshold: req.min_financing_coverage_pct, actual: coverage.totalPct });
    }
    if (req.require_risk_matrix && riskCount === 0) {
      unmet.push({ key: 'require_risk_matrix' });
    }

    return { fromStage, toStage, eligible: unmet.length === 0, unmet, requirement: req, details };
  },

  /* Texto legible (bilingüe) de un item `unmet` devuelto por
     evaluatePromotionRequirements() — project.html lo usa tanto en el
     aviso de confirmación del Promote manual como en el panel del agente
     de IA. */
  describeUnmetRequirement(item, lang) {
    const l = lang || currentLang();
    switch (item.key) {
      case 'min_analysis_score':
        return l === 'es'
          ? `Puntaje de análisis insuficiente (mínimo ${item.threshold}, actual ${item.actual == null ? 'sin análisis' : item.actual})`
          : `Analysis score too low (minimum ${item.threshold}, current ${item.actual == null ? 'no analysis yet' : item.actual})`;
      case 'require_mandatory_documents': {
        const names = (item.missingDocumentTypes || [])
          .map((t) => (DOCUMENT_TYPES.find((d) => d.value === t) || {})[l] || t)
          .join(', ');
        return l === 'es'
          ? `Faltan documentos obligatorios: ${names}`
          : `Missing mandatory documents: ${names}`;
      }
      case 'min_financing_coverage_pct':
        return l === 'es'
          ? `Cobertura de financiamiento insuficiente (mínimo ${item.threshold}%, actual ${item.actual}%)`
          : `Financing coverage too low (minimum ${item.threshold}%, current ${item.actual}%)`;
      case 'require_risk_matrix':
        return l === 'es'
          ? 'Falta cargar la Matriz de Riesgos (al menos un riesgo)'
          : 'Risk Matrix is empty (at least one risk required)';
      default:
        return item.key;
    }
  },

  /* Llama a api/promotion-agent.js: el servidor recalcula las mismas reglas
     determinísticas (con la data que él mismo levanta de la base) y le
     agrega el juicio cualitativo de un LLM, persiste el veredicto en
     promotion_agent_runs, y lo devuelve. */
  async runPromotionAgent(projectId) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const res = await fetch(promotionAgentUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ projectId }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error('[runPromotionAgent] failed:', body.error, body.detail || body.raw || '');
      throw new Error(body.error || 'Promotion agent request failed.');
    }
    return body.run;
  },

  /* Historial de corridas del agente para un proyecto, más reciente
     primero — project.html lo muestra en el panel "Agente de Promoción IA"
     junto al botón para correr una nueva evaluación. */
  async getPromotionAgentRuns(projectId) {
    const { data, error } = await supabaseClient
      .from('promotion_agent_runs')
      .select('*, run_by_profile:profiles!promotion_agent_runs_run_by_fkey(full_name)')
      .eq('project_id', projectId)
      .order('created_at', { ascending: false });
    if (error) throw error;
    return data;
  },

  STAGE_ORDER,
  SPECIALIZATION_LABELS,
  specializationLabel(value) {
    const entry = SPECIALIZATION_LABELS[value];
    return entry ? entry[currentLang()] : value;
  },
  /* The stage a project would move to if promoted right now, or null if
     it can't be promoted — either because it's still Not Analyzed (no
     self-assessment yet, readiness_stage null — promote_project_workflow()
     rejects this server-side too) or because it's already at the final
     stage. Unlike the pre-v20 version, a null readiness_stage is NOT
     treated as 'Concept Stage' — promoting only makes sense once the
     project actually has a stage. */
  nextWorkflowStage(project) {
    const current = project && project.readiness_stage;
    if (!current) return null;
    const idx = STAGE_ORDER.indexOf(current);
    if (idx === -1 || idx === STAGE_ORDER.length - 1) return null;
    return STAGE_ORDER[idx + 1];
  },

  /* Mirror of nextWorkflowStage, one stage backward — null when the
     project can't be demoted: still Not Analyzed, already at Concept Stage
     (that's returnProjectToNotAnalyzed's job, not a plain demote — see
     migration_v20), or at Investment Ready (terminal, no demote). */
  prevWorkflowStage(project) {
    const current = project && project.readiness_stage;
    if (!current || current === 'Concept Stage' || current === 'Investment Ready') return null;
    const idx = STAGE_ORDER.indexOf(current);
    if (idx <= 0) return null;
    return STAGE_ORDER[idx - 1];
  },

  /* Whether a Concept Stage project can be sent back to Not Analyzed right
     now — used to gate the "return to owner" action the same way
     nextWorkflowStage/prevWorkflowStage gate promote/demote. */
  canReturnToNotAnalyzed(project) {
    return !!project && project.readiness_stage === 'Concept Stage';
  },

  /* ---------- Documents ---------- */

  // documentType defaults to 'other' — see DOCUMENT_TYPES above and
  // supabase/migration_v24_document_categories_expand.sql. Callers
  // (new-project.html) pass one of the 7 category values depending on which
  // (all optional) drop zone the file was added to.
  async uploadDocument(projectId, file, documentType) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const userId = session.user.id;
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const storagePath = `${userId}/${projectId}/${Date.now()}_${safeName}`;
    const type = DOCUMENT_TYPES.some((t) => t.value === documentType) ? documentType : 'other';

    const { error: uploadError } = await supabaseClient
      .storage
      .from('project-documents')
      .upload(storagePath, file);
    if (uploadError) throw uploadError;

    const { data, error } = await supabaseClient
      .from('project_documents')
      .insert({
        project_id: projectId,
        user_id: userId,
        file_name: file.name,
        storage_path: storagePath,
        document_type: type,
      })
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  /* Current versions only by default — a document replaced through
     "Subir versión actualizada" (migration_v81_document_versions.sql)
     keeps its row with superseded_by set and is left out here, so every
     existing caller (dashboard counts, new-project.html's edit mode, the
     proposal export) keeps seeing just the live set. project.html passes
     includeSuperseded to show the version history. Filtered in JS rather
     than with .is('superseded_by', null) so this keeps working before the
     migration adds the column. */
  async listDocuments(projectId, { includeSuperseded = false } = {}) {
    const { data, error } = await supabaseClient
      .from('project_documents')
      .select('*')
      .eq('project_id', projectId)
      .order('uploaded_at', { ascending: true });
    if (error) throw error;
    return includeSuperseded ? data : (data || []).filter((d) => !d.superseded_by);
  },

  /* Marks oldId as replaced by newId — the old file stays in Storage and
     in project_documents as a previous version. */
  async supersedeDocument(oldId, newId) {
    const { error } = await supabaseClient
      .from('project_documents')
      .update({ superseded_by: newId, superseded_at: new Date().toISOString() })
      .eq('id', oldId);
    if (error) throw error;
  },

  /* ---------- Updated document → reviewed project changes ----------
     The project fields api/extract-project-data.js can read from a
     document, mapped to their projects column. diffProjectAgainstExtraction()
     compares them against the current project row; only rows the user
     ticks get written by applyProjectChanges(). A null extraction means
     "the document doesn't say" — never a proposal to blank the field. */
  PROJECT_EXTRACTABLE_FIELDS: [
    { key: 'name', column: 'name', kind: 'text', en: 'Project name', es: 'Nombre del proyecto' },
    { key: 'projectType', column: 'project_type', kind: 'select', en: 'Project type', es: 'Tipo de proyecto', label: (v) => labelFor(PROJECT_TYPES, v, currentLang()) },
    { key: 'generatingEntityName', column: 'generating_entity_name', kind: 'text', en: 'Generating entity', es: 'Entidad generadora' },
    { key: 'generatingEntityType', column: 'generating_entity_type', kind: 'select', en: 'Entity type', es: 'Tipo de entidad', label: (v) => labelFor(ENTITY_TYPES, v, currentLang()) },
    { key: 'description', column: 'description', kind: 'textarea', en: 'Description', es: 'Descripción' },
    { key: 'country', column: 'country', kind: 'select', en: 'Country', es: 'País', label: (v) => labelFor(COUNTRIES_AMERICAS, v, currentLang()) },
    { key: 'beneficiaryCount', column: 'beneficiary_count', kind: 'number', en: 'Beneficiaries', es: 'Beneficiarios' },
    { key: 'durationValue', column: 'duration_value', kind: 'number', en: 'Duration', es: 'Duración' },
    { key: 'durationUnit', column: 'duration_unit', kind: 'select', en: 'Duration unit', es: 'Unidad de duración', label: (v) => (DURATION_UNIT_LABELS[v] ? DURATION_UNIT_LABELS[v][currentLang()] : v) },
    { key: 'priority', column: 'priority', kind: 'select', en: 'Priority', es: 'Prioridad', label: (v) => (PRIORITY_LABELS[v] ? PRIORITY_LABELS[v][currentLang()] : v) },
    { key: 'technicalCriticality', column: 'technical_criticality', kind: 'select', en: 'Technical criticality', es: 'Criticidad técnica', label: (v) => (CRITICALITY_LABELS[v] ? CRITICALITY_LABELS[v][currentLang()] : v) },
    { key: 'complexity', column: 'complexity', kind: 'select', en: 'Complexity', es: 'Complejidad', label: (v) => (COMPLEXITY_LABELS[v] ? COMPLEXITY_LABELS[v][currentLang()] : v) },
    { key: 'budgetAmount', column: 'budget_amount', kind: 'money', currency: 'ARS', en: 'Budget (ARS)', es: 'Presupuesto (ARS)' },
    { key: 'budgetAmountUsd', column: 'budget_amount_usd', kind: 'money', currency: 'USD', en: 'Budget (USD)', es: 'Presupuesto (USD)' },
    { key: 'exchangeRate', column: 'exchange_rate', kind: 'number', en: 'Exchange rate (ARS/USD)', es: 'Tipo de cambio (ARS/USD)' },
    { key: 'financingRequiredPercentage', column: 'financing_required_percentage', kind: 'number', en: 'Financing required (%)', es: 'Financiamiento requerido (%)' },
  ],

  formatProjectFieldValue(field, value) {
    if (value === null || value === undefined || value === '') return '—';
    if (field.kind === 'select') return field.label ? field.label(value) : String(value);
    if (field.kind === 'number' || field.kind === 'money') {
      const n = Number(value);
      if (!Number.isFinite(n)) return String(value);
      const text = n.toLocaleString(currentLang() === 'es' ? 'es-AR' : 'en-US', { maximumFractionDigits: 2 });
      return field.currency ? `${field.currency} ${text}` : text;
    }
    return String(value);
  },

  /* Returns [{ field, current, proposed, target: 'project' }] for every
     extractable field where the document states a value that differs from
     the project's. Same fact written differently (see sameShortValue())
     is not a change. `ignoreRewording`: for long texts, also skip a
     proposal that adds no number or proper noun the current text lacks
     (textAddsNoFacts()) — the "Detectar datos" flow, where a re-summary of
     the same document is otherwise always "different". The version-diff
     flow leaves it off: there the server already limited the proposals to
     what changed between versions. */
  diffProjectAgainstExtraction(project, extractedFields, { ignoreRewording = false } = {}) {
    const changes = [];
    this.PROJECT_EXTRACTABLE_FIELDS.forEach((field) => {
      const proposedRaw = extractedFields ? extractedFields[field.key] : null;
      if (proposedRaw === null || proposedRaw === undefined || String(proposedRaw).trim() === '') return;
      const current = project[field.column];
      let proposed = proposedRaw;
      let same;
      if (field.kind === 'number' || field.kind === 'money') {
        proposed = Number(String(proposedRaw).replace(/,/g, ''));
        if (!Number.isFinite(proposed)) return;
        const cur = current === null || current === undefined || current === '' ? null : Number(current);
        // Within 0.5% counts as the same figure (rounding in the source).
        same = cur !== null && Math.abs(cur - proposed) <= Math.max(Math.abs(cur), Math.abs(proposed)) * 0.005;
      } else if (field.kind === 'textarea') {
        proposed = String(proposedRaw).trim();
        same = normalizeForCompare(current) === normalizeForCompare(proposed)
          || (ignoreRewording && textAddsNoFacts(current, proposed));
      } else if (field.kind === 'select') {
        proposed = String(proposedRaw).trim();
        same = normalizeForCompare(current) === normalizeForCompare(proposed);
      } else {
        proposed = String(proposedRaw).trim();
        same = sameShortValue(current, proposed);
      }
      if (!same) changes.push({ field, current, proposed, target: 'project' });
    });
    return changes;
  },

  /* Technical-data (Datos Técnicos template) counterpart of the above:
     `answers` is projects.shared_field_answers, `extracted` {key: value}
     from the version-diff endpoint. */
  diffTechnicalAnswers(template, answers, extracted, { ignoreRewording = false } = {}) {
    if (!template || !extracted) return [];
    const es = flattenTemplateFields(template, 'es');
    const en = flattenTemplateFields(template, 'en');
    const changes = [];
    es.forEach((f, i) => {
      const proposedRaw = extracted[f.key];
      if (proposedRaw === null || proposedRaw === undefined || String(proposedRaw).trim() === '') return;
      const proposed = String(proposedRaw).trim();
      const current = (answers || {})[f.key];
      let same;
      if (f.type === 'select') {
        same = normalizeForCompare(current) === normalizeForCompare(proposed);
      } else if (f.type === 'textarea') {
        same = normalizeForCompare(current) === normalizeForCompare(proposed)
          || (ignoreRewording && textAddsNoFacts(current, proposed));
      } else {
        same = sameShortValue(current, proposed);
      }
      if (same) return;
      const optionsEs = f.options || [];
      const optionsEn = (en[i] && en[i].options) || [];
      changes.push({
        target: 'technical',
        current: current ?? null,
        proposed,
        field: {
          key: `tech:${f.key}`,
          answerKey: f.key,
          kind: f.type === 'select' ? 'select' : (f.type === 'textarea' ? 'textarea' : 'text'),
          es: `${f.label} (Datos técnicos)`,
          en: `${(en[i] && en[i].label) || f.label} (Technical data)`,
          label: f.type === 'select'
            ? (v) => {
              const list = currentLang() === 'es' ? optionsEs : optionsEn;
              const o = list.find((x) => x.value === v);
              return o ? o.label : v;
            }
            : undefined,
        },
      });
    });
    return changes;
  },

  /* One change for the whole phase list, or none: phases are replaced as
     a set (names, budgets and durations compared; scope wording ignored). */
  diffPhases(currentPhases, proposedPhases) {
    if (!proposedPhases || !proposedPhases.length) return [];
    if (samePhaseList(currentPhases || [], proposedPhases)) return [];
    return [{
      target: 'phases',
      current: currentPhases || [],
      proposed: proposedPhases,
      field: { key: 'phases', kind: 'phases', es: 'Fases del proyecto', en: 'Project phases' },
    }];
  },

  formatPhaseList(phases) {
    const l = currentLang();
    return (phases || []).map((ph, i) => {
      const usd = ph.budgetAmountUsd ?? ph.budget_amount_usd;
      const ars = ph.budgetAmount ?? ph.budget_amount;
      const dur = ph.durationValue ?? ph.duration_value;
      const unit = ph.durationUnit ?? ph.duration_unit;
      const extras = [];
      if (usd != null) extras.push(`USD ${Number(usd).toLocaleString(l === 'es' ? 'es-AR' : 'en-US')}`);
      if (ars != null) extras.push(`ARS ${Number(ars).toLocaleString(l === 'es' ? 'es-AR' : 'en-US')}`);
      if (dur != null) extras.push(`${dur} ${unit && DURATION_UNIT_LABELS[unit] ? DURATION_UNIT_LABELS[unit][l] : (unit || '')}`.trim());
      return { index: i + 1, name: ph.name, scope: ph.scope || null, extras };
    });
  },

  /* Writes ONLY the approved changes. Deliberately not updateProject():
     that one rewrites every field and resets status/readiness_stage,
     which would drop the project back to "Not Analyzed" just for
     accepting a new budget figure. `changes` is the subset of
     diffProjectAgainstExtraction()'s output the user ticked. */
  async applyProjectChanges(projectId, changes, { documentName, source } = {}) {
    if (!changes.length) return null;
    const projectChanges = changes.filter((c) => (c.target || 'project') === 'project');
    const technicalChanges = changes.filter((c) => c.target === 'technical');
    const phaseChange = changes.find((c) => c.target === 'phases');

    const nameChange = projectChanges.find((c) => c.field.column === 'name');
    if (nameChange) await this.assertProjectNameAvailable(nameChange.proposed, projectId);

    let data = null;
    if (projectChanges.length) {
      const updates = { updated_at: new Date().toISOString() };
      projectChanges.forEach(({ field, proposed }) => {
        updates[field.column] = proposed;
        // Same English-cache invalidation as updateProject() (see
        // migration_v72_bilingual_free_text.sql).
        if (field.column === 'description') updates.description_en = null;
      });
      const res = await supabaseClient
        .from('projects')
        .update(updates)
        .eq('id', projectId)
        .select()
        .single();
      if (res.error) throw this.friendlyProjectNameError(res.error);
      data = res.data;
    }
    if (technicalChanges.length) {
      const patch = {};
      technicalChanges.forEach(({ field, proposed }) => { patch[field.answerKey] = proposed; });
      await this.mergeSharedFieldAnswers(projectId, patch);
    }
    if (phaseChange) {
      // Replace the whole set, then recompute the totals once.
      const { error: delError } = await supabaseClient.from('project_phases').delete().eq('project_id', projectId);
      if (delError) throw delError;
      const rows = phaseChange.proposed.map((ph) => ({
        project_id: projectId,
        name: ph.name,
        scope: ph.scope || null,
        budget_amount: ph.budgetAmount ?? null,
        budget_amount_usd: ph.budgetAmountUsd ?? null,
        duration_value: ph.durationValue ?? null,
        duration_unit: ph.durationUnit || null,
      }));
      if (rows.length) {
        const { error: insError } = await supabaseClient.from('project_phases').insert(rows);
        if (insError) throw insError;
      }
      await this.recomputeProjectTotalsFromPhases(projectId);
    }
    if (!data) {
      const res = await supabaseClient.from('projects').select('*').eq('id', projectId).single();
      data = res.data || { name: null };
    }
    const fmt = (c) => (c.target === 'phases' ? (c.current || []).map((p) => p.name) : c.current ?? null);
    this.logActivity({
      eventType: 'update', entityType: 'project', entityId: projectId, entityLabel: data.name,
      details: {
        source: source || 'document_update',
        document: documentName || null,
        changes: changes.map((c) => ({
          field: c.target === 'technical' ? `shared_field_answers.${c.field.answerKey}` : (c.target === 'phases' ? 'phases' : c.field.column),
          from: fmt(c),
          to: c.target === 'phases' ? c.proposed.map((p) => p.name) : c.proposed,
        })),
      },
    });
    return data;
  },

  /* Owner-only — enforced by the documents_delete_own RLS policy (see
     supabase/migration_v16_document_delete.sql). `doc` is a row from
     listDocuments() (needs .id and .storage_path). Removing the Storage
     object is best-effort: if it fails (e.g. the bucket policy hasn't been
     applied yet), the DB row is still deleted so the UI stays consistent —
     a stray orphaned file in Storage is harmless, a document that won't
     disappear from the list is confusing. There's no separate "replace"
     call: the UI deletes the old file and lets the user drop a new one in
     the same category's upload zone, which uploads as a new row. */
  async deleteDocument(doc) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    try {
      await supabaseClient.storage.from('project-documents').remove([doc.storage_path]);
    } catch (e) { /* best-effort, see doc comment above */ }
    const { error } = await supabaseClient
      .from('project_documents')
      .delete()
      .eq('id', doc.id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'document', entityId: doc.id, entityLabel: doc.file_name });
  },

  /* Same idea as uploadDocument()/listDocuments() above, scoped to a
     Program instead of a Project — see supabase/migration_v13_program_documents.sql.
     Reuses the same "project-documents" Storage bucket (its policies only
     check the {user_id} folder prefix), just under a "programs/" subpath so
     the two don't visually mix in the bucket browser. */
  async uploadProgramDocument(programId, file) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const userId = session.user.id;
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const storagePath = `${userId}/programs/${programId}/${Date.now()}_${safeName}`;

    const { error: uploadError } = await supabaseClient
      .storage
      .from('project-documents')
      .upload(storagePath, file);
    if (uploadError) throw uploadError;

    const { data, error } = await supabaseClient
      .from('program_documents')
      .insert({
        program_id: programId,
        user_id: userId,
        file_name: file.name,
        storage_path: storagePath,
      })
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async listProgramDocuments(programId) {
    const { data, error } = await supabaseClient
      .from('program_documents')
      .select('*')
      .eq('program_id', programId)
      .order('uploaded_at', { ascending: true });
    if (error) throw error;
    return data;
  },

  /* Same idea as deleteDocument() above, scoped to a Program — see
     program_documents_delete_own RLS policy in
     supabase/migration_v16_document_delete.sql. */
  async deleteProgramDocument(doc) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    try {
      await supabaseClient.storage.from('project-documents').remove([doc.storage_path]);
    } catch (e) { /* best-effort, see deleteDocument()'s doc comment */ }
    const { error } = await supabaseClient
      .from('program_documents')
      .delete()
      .eq('id', doc.id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'program_document', entityId: doc.id, entityLabel: doc.file_name });
  },

  /* Signed URL (1 hour) to view/download an uploaded project or program
     document — same pattern as getContactBusinessCardUrl() above (Master
     Data), generalized here since project_documents/program_documents rows
     both just store a .storage_path in the same private "project-documents"
     bucket. Used by project.html's renderDocs() (modo consulta) and
     new-project.html's renderExistingDocs() (modo edición) so clicking a
     filename opens/previews the file instead of it being inert text.
     No new RLS policy needed: the existing "doc_read_own_folder_or_advisor"
     storage policy (schema.sql) already lets the doc's owner or any advisor
     read it, which is exactly who can already see these two screens. */
  async getDocumentUrl(storagePath) {
    if (!storagePath) return null;
    const { data, error } = await supabaseClient
      .storage
      .from('project-documents')
      .createSignedUrl(storagePath, 3600);
    if (error) throw error;
    return data.signedUrl;
  },

  /* ---------- Contracts & Agreements (see migration_v67_contracts.sql,
     migration_v68_contract_stages.sql) ----------
     Advisor/admin-only (enforced by RLS, not just hidden in the UI) —
     app/contracts.html is the only caller. A `contracts` row is the
     RELATIONSHIP with a Project or a Program (exactly one); the actual
     documents live in `contract_stages`, one row per stage_type, always
     pre-created by createContract() below: ['nda','sow','service_contract']
     for a project-linked contract, ['financing_agreement'] for a
     program-linked one. Reuses the same private "project-documents"
     Storage bucket as project_documents/program_documents, under
     "{user_id}/contracts/{contract_id}/{stage_type}/..." — the leading
     {user_id} segment is what the existing doc_upload_own_folder/
     doc_read_own_folder_or_advisor/doc_delete_own_folder Storage policies
     check (storage.foldername(name))[1] against, same convention as
     project_documents' "{user_id}/{project_id}/{filename}". getDocumentUrl()
     above already works for any path in that bucket, so contracts don't
     need their own signed-URL function. */

  async listContracts({ projectId, programId } = {}) {
    let query = supabaseClient
      .from('contracts')
      .select('*, projects(name), programs(name), profiles!contracts_user_id_fkey(full_name), contract_stages(*)')
      .order('created_at', { ascending: false });
    if (projectId) query = query.eq('project_id', projectId);
    if (programId) query = query.eq('program_id', programId);
    const { data, error } = await query;
    if (error) throw error;
    return data;
  },

  async createContract({ projectId, programId, title, counterpartyName, notes }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data, error } = await supabaseClient
      .from('contracts')
      .insert({
        user_id: session.user.id,
        project_id: projectId || null,
        program_id: programId || null,
        title,
        counterparty_name: counterpartyName || null,
        notes: notes || null,
      })
      .select()
      .single();
    if (error) throw error;
    const initialStages = projectId ? ['nda', 'sow', 'service_contract'] : ['financing_agreement'];
    const { data: stages, error: stagesError } = await supabaseClient
      .from('contract_stages')
      .insert(initialStages.map((stageType) => ({ contract_id: data.id, stage_type: stageType })))
      .select();
    if (stagesError) throw stagesError;
    this.logActivity({ eventType: 'create', entityType: 'contract', entityId: data.id, entityLabel: data.title });
    return { ...data, contract_stages: stages };
  },

  async updateContract(id, { title, counterpartyName, notes }) {
    const { data, error } = await supabaseClient
      .from('contracts')
      .update({
        title,
        counterparty_name: counterpartyName || null,
        notes: notes || null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'contract', entityId: data.id, entityLabel: data.title });
    return data;
  },

  async deleteContract(contract) {
    try {
      const paths = (contract.contract_stages || [])
        .flatMap((s) => [s.generated_storage_path, s.final_storage_path, s.signed_storage_path])
        .filter(Boolean);
      if (paths.length) await supabaseClient.storage.from('project-documents').remove(paths);
    } catch (e) { /* best-effort — see deleteDocument()'s comment above */ }
    const { error } = await supabaseClient.from('contracts').delete().eq('id', contract.id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'contract', entityId: contract.id, entityLabel: contract.title });
  },

  /* Updates one stage's status/dates in place — every project-linked
     contract has all 3 stage rows pre-created by createContract() above,
     so this is always an UPDATE, never an insert. */
  async updateContractStage(stageId, { status, effectiveDate, expirationDate }) {
    const { data, error } = await supabaseClient
      .from('contract_stages')
      .update({
        status: status || 'draft',
        effective_date: effectiveDate || null,
        expiration_date: expirationDate || null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', stageId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  /* Fills a CONTRACT_TEMPLATES entry's {{token}} placeholders with real
     data — called from app/contracts.html before handing the text to
     jsPDF. subjectReference is a human-readable description of what the
     agreement concerns (the linked project's name, or the linked
     program's name + organization), built by the caller since it already
     has the joined project/program data from listContracts()/the picker.
     titleOverride/bodyOverride (see contract_templates /
     migration_v69_contract_templates.sql) substitute the org's saved
     default for that stage_type+language instead of the hardcoded
     CONTRACT_TEMPLATES text — everything else about the call is the same. */
  fillContractTemplate(contractType, { counterpartyName, effectiveDate, subjectReference, termYears, governingLaw, titleOverride, bodyOverride, project } = {}) {
    const tpl = CONTRACT_TEMPLATES[contractType];
    if (!tpl && titleOverride == null && bodyOverride == null) return null;
    const lang = currentLang();
    const rawTitle = titleOverride != null ? titleOverride : (tpl ? tpl.title[lang] : '');
    const rawBody = bodyOverride != null ? bodyOverride : (tpl ? tpl.body[lang] : '');
    const tokens = {
      counterparty_name: counterpartyName || (lang === 'es' ? '[Contraparte]' : '[Counterparty]'),
      effective_date: effectiveDate || '__________',
      subject_reference: subjectReference || (lang === 'es' ? '[el Proyecto]' : '[the Project]'),
      term_years: termYears || '__',
      governing_law: governingLaw || '__________',
      // Project data for the SOW header — `project` is a projects row
      // (or the subset listProjects() returns), when the contract is
      // linked to one.
      project_name: (project && project.name) || subjectReference || '__________',
      project_type: (project && project.project_type) ? labelFor(PROJECT_TYPES, project.project_type, lang) : '__________',
      project_country: (project && project.country) ? labelFor(COUNTRIES_AMERICAS, project.country, lang) : '__________',
      project_budget: (project && project.budget_amount_usd)
        ? `USD ${Number(project.budget_amount_usd).toLocaleString(lang === 'es' ? 'es-AR' : 'en-US', { maximumFractionDigits: 0 })}`
        : '__________',
    };
    const fill = (s) => s.replace(/\{\{(\w+)\}\}/g, (_, k) => tokens[k] != null ? tokens[k] : '');
    return { title: fill(rawTitle), body: fill(rawBody) };
  },

  /* ---------- Contract template overrides (contract_templates,
     migration_v69_contract_templates.sql) ---------- */

  async listContractTemplateOverrides() {
    const { data, error } = await supabaseClient.from('contract_templates').select('*');
    if (error) throw error;
    return data;
  },

  /* Upserts only the columns for `lang` (title_en/body_en or
     title_es/body_es) — a partial payload on conflict leaves the other
     language's columns untouched, so editing the Spanish default never
     clobbers a previously-saved English one (or vice versa). */
  async saveContractTemplateOverride(stageType, lang, { title, body }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const payload = {
      stage_type: stageType,
      updated_at: new Date().toISOString(),
      updated_by: session.user.id,
    };
    payload[`title_${lang}`] = title;
    payload[`body_${lang}`] = body;
    const { data, error } = await supabaseClient
      .from('contract_templates')
      .upsert(payload, { onConflict: 'stage_type' })
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'contract_template', entityId: stageType, entityLabel: stageType });
    return data;
  },

  /* ---------- AI agent hints (see migration_v71_agent_hints.sql) ----------
     One row of free-text guidance per AI agent, edited from
     app/ai-hints.html and fetched live by each api/<agent>.js on every
     request (never bundled at deploy time — see that migration's header
     for why a DB row, not a file, is the only way this is genuinely
     editable from a web UI). Admin-only, unlike most tables here. */
  AGENT_HINT_KEYS: [
    { value: 'analyze-project', en: 'AI Analysis', es: 'Análisis IA' },
    { value: 'extract-project-data', en: 'Project PDF extraction', es: 'Extracción de PDF de proyecto' },
    { value: 'extract-success-case', en: 'Success Case extraction', es: 'Extracción de Success Case' },
    { value: 'extract-business-card', en: 'Business card extraction', es: 'Extracción de tarjeta de presentación' },
    { value: 'extract-template-data', en: 'Template autofill', es: 'Autocompletado de template' },
    { value: 'recommend-financing', en: 'Financing Recommendation', es: 'Recomendación de Financiamiento' },
    { value: 'generate-proposal', en: 'Investment Proposal drafting', es: 'Redacción de Propuesta de Financiamiento' },
    { value: 'promotion-agent', en: 'Promotion Agent', es: 'Agente de Promoción' },
    { value: 'translate-project-text', en: 'Project text translation', es: 'Traducción de textos de proyecto' },
    { value: 'suggest-risks', en: 'Risk suggestions from documents', es: 'Sugerencia de riesgos desde documentos' },
    { value: 'assistant', en: 'Platform assistant (chat)', es: 'Asistente de la plataforma (chat)' },
  ],

  async listAgentHints() {
    const { data, error } = await supabaseClient.from('agent_hints').select('*');
    if (error) throw error;
    return data;
  },

  async saveAgentHint(agentKey, hintText) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data, error } = await supabaseClient
      .from('agent_hints')
      .upsert({
        agent_key: agentKey,
        hint_text: hintText || '',
        updated_at: new Date().toISOString(),
        updated_by: session.user.id,
      }, { onConflict: 'agent_key' })
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'agent_hint', entityId: agentKey, entityLabel: agentKey });
    return data;
  },

  async uploadGeneratedContractPdf(contractId, stageId, stageType, blob, contractTitle) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const storagePath = `${session.user.id}/contracts/${contractId}/${stageType}/draft_${Date.now()}.pdf`;
    const { error: uploadError } = await supabaseClient.storage.from('project-documents').upload(storagePath, blob, { contentType: 'application/pdf' });
    if (uploadError) throw uploadError;
    const { data, error } = await supabaseClient
      .from('contract_stages')
      .update({ generated_storage_path: storagePath, updated_at: new Date().toISOString() })
      .eq('id', stageId)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'contract', entityId: contractId, entityLabel: contractTitle, details: { stage: stageType, generated: true } });
    return data;
  },

  /* The negotiated final version, ready to be signed (migration_v83) —
     usually the generated draft after edits in Word. Moves a draft stage
     to "sent"; the signed copy still goes through uploadSignedContract(). */
  async uploadFinalContract(contractId, stageId, stageType, file, contractTitle, currentStatus) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const storagePath = `${session.user.id}/contracts/${contractId}/${stageType}/final_${Date.now()}_${safeName}`;
    const { error: uploadError } = await supabaseClient.storage.from('project-documents').upload(storagePath, file);
    if (uploadError) throw uploadError;
    const updates = { final_storage_path: storagePath, final_uploaded_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    if (!currentStatus || currentStatus === 'draft') updates.status = 'sent';
    const { data, error } = await supabaseClient
      .from('contract_stages')
      .update(updates)
      .eq('id', stageId)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'contract', entityId: contractId, entityLabel: contractTitle, details: { stage: stageType, final_version: true } });
    return data;
  },

  async uploadSignedContract(contractId, stageId, stageType, file, contractTitle) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const storagePath = `${session.user.id}/contracts/${contractId}/${stageType}/signed_${Date.now()}_${safeName}`;
    const { error: uploadError } = await supabaseClient.storage.from('project-documents').upload(storagePath, file);
    if (uploadError) throw uploadError;
    const { data, error } = await supabaseClient
      .from('contract_stages')
      .update({
        signed_storage_path: storagePath,
        status: 'signed',
        signed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', stageId)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'contract', entityId: contractId, entityLabel: contractTitle, details: { stage: stageType, signed: true } });
    return data;
  },

  /* ---------- Shared field-answer pool + document autofill ----------
     See migration_v23_project_shared_field_answers.sql. A project can have
     several guided templates filled in over its life (its own project-type
     template, an umbrella Program template, a preparation-funding Program
     template, one or more financing Program templates), several of which
     ask for the same underlying facts. `shared_field_answers` is a flat
     {field_key: value} pool on the project row that every template reads
     from and writes to, so the same fact only has to be entered once. */

  flattenTemplateFields(template) { return flattenTemplateFields(template, currentLang()); },
  missingRequiredTemplateFields(template, answers) { return missingRequiredTemplateFields(template, answers, currentLang()); },

  async getSharedFieldAnswers(projectId) {
    const { data, error } = await supabaseClient
      .from('projects')
      .select('shared_field_answers')
      .eq('id', projectId)
      .maybeSingle();
    if (error) throw error;
    return (data && data.shared_field_answers) || {};
  },

  /* Merges `patch` into the project's pool (only non-empty values overwrite
     — never clears an already-known fact just because a later template left
     that field blank). Best-effort by design: every caller (project-template.
     html's submit handler) wraps this in try/catch and never blocks
     navigation on it — the pool is a convenience cache, not a place any
     template's own saved answers live.
     Also clears each changed key's cached English translation (see
     ensureEnglishTranslations() below / migration_v72_bilingual_free_text.sql)
     from shared_field_answers_en, so it re-translates next time the project
     is viewed in English instead of silently showing a now-stale English
     value next to the freshly-updated Spanish one. */
  async mergeSharedFieldAnswers(projectId, patch) {
    if (!projectId || !patch) return;
    const { data: row, error: fetchError } = await supabaseClient
      .from('projects')
      .select('shared_field_answers, shared_field_answers_en')
      .eq('id', projectId)
      .maybeSingle();
    if (fetchError) throw fetchError;
    const merged = { ...((row && row.shared_field_answers) || {}) };
    const mergedEn = { ...((row && row.shared_field_answers_en) || {}) };
    Object.keys(patch).forEach((key) => {
      const value = patch[key];
      if (value !== undefined && value !== null && String(value).trim() !== '') {
        merged[key] = value;
        delete mergedEn[key];
      }
    });
    const { error } = await supabaseClient
      .from('projects')
      .update({ shared_field_answers: merged, shared_field_answers_en: mergedEn })
      .eq('id', projectId);
    if (error) throw error;
    return merged;
  },

  /* ---------- English translation cache (migration_v72_bilingual_free_text.sql) ----------
     Pablo, oct 2026: "necesito que se traduzcan todos los textos
     ingresados manualmente al idioma seleccionado. No quiero que en un
     reporte o en pantalla haya mezcla de idiomas." Round 1: app/project.html
     (every tab) + its "Download PDF" export — same "translate once, cache
     the result" pattern framework_analysis's *_en columns already use
     (see localizeAnalysis() above), just for manually-typed free text
     instead of AI-generated analysis prose.

     No-ops instantly in Spanish (the stored original never needs this).
     In English, fetches this project's phases + registered Datos Técnicos
     template, finds every in-scope source field that has real text but no
     cached _en twin yet, translates the whole batch in ONE call to
     /api/translate-project-text, and writes the results back — AND mutates
     `project`/the phases it just fetched in place, so the current render
     pass can use the fresh values immediately without an extra reload.
     Best-effort throughout: any failure (network, auth, model) is caught
     and logged, leaving every field to fall back to its Spanish original —
     same resilience spirit as localizeAnalysis()'s own `_en || original`.
     Only `'textarea'`-type Datos Técnicos fields are translated — `'text'`
     fields mix numbers/proper nouns/short phrases with no type-level way
     to tell them apart, so those are left exactly as entered. */
  async ensureEnglishTranslations(projectId, project) {
    if (!projectId || !project || currentLang() !== 'en') return;

    let phases = [];
    try { phases = await this.listProjectPhases(projectId); } catch (e) { phases = []; }

    const template = this.projectTemplateFor(project.project_type);
    const answers = project.shared_field_answers || {};
    const answersEn = project.shared_field_answers_en || {};
    const textareaKeys = [];
    if (template) {
      const fieldsToCheck = [];
      template.sections.forEach((section) => fieldsToCheck.push(...section.fields));
      if (template.notesField) fieldsToCheck.push(Object.assign({ type: 'textarea' }, template.notesField));
      fieldsToCheck.forEach((f) => {
        if (f.type === 'textarea' && answers[f.key] && !answersEn[f.key]) {
          textareaKeys.push(f.key);
        }
      });
    }

    const pending = [];
    if (project.description && !project.description_en) pending.push({ key: 'description', text: project.description });
    if (project.fsu_scope && !project.fsu_scope_en) pending.push({ key: 'fsu_scope', text: project.fsu_scope });
    if (project.other_financing_notes && !project.other_financing_notes_en) pending.push({ key: 'other_financing_notes', text: project.other_financing_notes });
    phases.forEach((ph) => {
      if (ph.name && !ph.name_en) pending.push({ key: `phase_${ph.id}_name`, text: ph.name });
      if (ph.scope && !ph.scope_en) pending.push({ key: `phase_${ph.id}_scope`, text: ph.scope });
    });
    textareaKeys.forEach((key) => pending.push({ key: `answer_${key}`, text: answers[key] }));

    if (!pending.length) return;

    let translations;
    try {
      const session = await this.getSession();
      if (!session) return;
      const res = await fetch(translateProjectTextUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ texts: pending }),
      });
      if (!res.ok) throw new Error(`translate-project-text ${res.status}`);
      const json = await res.json();
      translations = json.translations || {};
    } catch (e) {
      console.error('[ensureEnglishTranslations]', e);
      return;
    }

    const projectPatch = {};
    if (translations.description) { project.description_en = translations.description; projectPatch.description_en = translations.description; }
    if (translations.fsu_scope) { project.fsu_scope_en = translations.fsu_scope; projectPatch.fsu_scope_en = translations.fsu_scope; }
    if (translations.other_financing_notes) { project.other_financing_notes_en = translations.other_financing_notes; projectPatch.other_financing_notes_en = translations.other_financing_notes; }
    if (textareaKeys.length) {
      const newAnswersEn = { ...answersEn };
      textareaKeys.forEach((key) => {
        if (translations[`answer_${key}`]) newAnswersEn[key] = translations[`answer_${key}`];
      });
      project.shared_field_answers_en = newAnswersEn;
      projectPatch.shared_field_answers_en = newAnswersEn;
    }
    if (Object.keys(projectPatch).length) {
      try { await supabaseClient.from('projects').update(projectPatch).eq('id', projectId); } catch (e) { /* best-effort cache write — translation still shown this session even if the save fails */ }
    }

    await Promise.all(phases.map(async (ph) => {
      const patch = {};
      if (translations[`phase_${ph.id}_name`]) { ph.name_en = translations[`phase_${ph.id}_name`]; patch.name_en = translations[`phase_${ph.id}_name`]; }
      if (translations[`phase_${ph.id}_scope`]) { ph.scope_en = translations[`phase_${ph.id}_scope`]; patch.scope_en = translations[`phase_${ph.id}_scope`]; }
      if (Object.keys(patch).length) {
        try { await supabaseClient.from('project_phases').update(patch).eq('id', ph.id); } catch (e) { /* best-effort */ }
      }
    }));
  },

  /* Calls /api/extract-template-data.js for exactly the given fields (each
     {key,label,type,options} — see flattenTemplateFields() above) and
     returns { answers, documentsUsed, skipped }. Callers should first drop
     any field already present in the shared pool — see
     autofillTemplateAnswers() below, which does this automatically. */
  // `files` (optional): [{storagePath, fileName}] temp uploads (see
  // uploadTempExtractionFile()) read instead of the project's attached
  // documents — new-project.html uses it before the project exists, with
  // projectId null.
  async extractTemplateFieldsFromDocuments(projectId, fields, { files } = {}) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const res = await fetch(extractTemplateDataUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify(files ? { projectId: projectId || null, fields, files } : { projectId, fields }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      // body.raw (the model's actual, unparseable output — present on the
      // "Could not parse extraction output" 502 from api/extract-template-
      // data.js) and body.detail (present on a provider request failure)
      // are logged here rather than thrown, same pattern as
      // requestAnalysis()'s matching fix — so the real cause is visible in
      // DevTools Console even though the thrown Error (caught by
      // app/project-template.html's setAutofillStatus()) only ever shows
      // the short body.error string to the user.
      if (body.raw || body.detail) console.error('[extractTemplateFieldsFromDocuments] failed:', body.error, body.raw || body.detail);
      throw new Error(body.error || 'Autocomplete request failed.');
    }
    return body;
  },

  /* Orchestrates the whole "Autocomplete from documents" button: fields
     already known in the project's shared pool are reused for free (no
     model call, no re-reading the documents); only fields still missing are
     sent to /api/extract-template-data.js, and whatever comes back is
     merged into the pool so the NEXT template opened for this project (e.g.
     the FSU financing template right after the USTDA preparation one) gets
     them for free too. Returns
     { answers, filledFromPool, filledFromDocuments, documentsUsed, skipped }
     — `answers` only contains keys with a known (non-null) value, ready to
     drop straight into the form for whichever fields are still blank. */
  async autofillTemplateAnswers(projectId, template) {
    const fields = this.flattenTemplateFields(template);
    const pool = await this.getSharedFieldAnswers(projectId);
    const known = {};
    const missingFields = [];
    fields.forEach((f) => {
      if (pool[f.key] !== undefined && pool[f.key] !== null && String(pool[f.key]).trim() !== '') {
        known[f.key] = pool[f.key];
      } else {
        missingFields.push(f);
      }
    });
    const filledFromPool = Object.keys(known).length;

    let documentsUsed = [];
    let skipped = [];
    if (missingFields.length) {
      const result = await this.extractTemplateFieldsFromDocuments(projectId, missingFields);
      documentsUsed = result.documentsUsed || [];
      skipped = result.skipped || [];
      const extracted = result.answers || {};
      Object.keys(extracted).forEach((key) => { known[key] = extracted[key]; });
      if (Object.keys(extracted).length) {
        try { await this.mergeSharedFieldAnswers(projectId, extracted); } catch (e) { /* non-critical */ }
      }
    }

    return {
      answers: known,
      filledFromPool,
      filledFromDocuments: Object.keys(known).length - filledFromPool,
      documentsUsed,
      skipped,
    };
  },

  /* ---------- Roadmaps (regulatory/administrative checklist) ----------
     See supabase/migration_v26_gestion_templates.sql for the full schema
     and RLS rationale. All writes here are advisor/admin-only at the RLS
     level — canManageRoadmaps() above is just the UI-side gate that hides
     the relevant buttons/forms from a standard user before they'd hit a
     permission error, same pattern as canManagePrograms(). */

  async listRoadmapTemplates() {
    const { data, error } = await supabaseClient
      .from('roadmap_templates')
      .select('*')
      .order('name', { ascending: true });
    if (error) throw error;
    return data;
  },

  /* Client-side filter, not a query param — a template with project_type
     null is deliberately generic/reusable and should match every type, so
     this can't just be `.eq('project_type', projectType)` server-side. */
  roadmapTemplatesForProjectType(templates, projectType) {
    return (templates || []).filter((t) => !t.project_type || t.project_type === projectType);
  },

  async getRoadmapTemplate(id) {
    const { data, error } = await supabaseClient
      .from('roadmap_templates')
      .select('*')
      .eq('id', id)
      .single();
    if (error) throw error;
    return data;
  },

  async listRoadmapTemplateSteps(templateId) {
    const { data, error } = await supabaseClient
      .from('roadmap_template_steps')
      .select('*')
      .eq('template_id', templateId)
      .order('step_order', { ascending: true });
    if (error) throw error;
    return data;
  },

  /* allowedEntityType is optional — null/undefined/'' means any entity
     type may run this checklist. See migration_v27_gestion_instances.sql. */
  async createRoadmapTemplate({ name, projectType, description, allowedEntityType }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data, error } = await supabaseClient
      .from('roadmap_templates')
      .insert({
        user_id: session.user.id,
        name,
        project_type: projectType || null,
        description: description || null,
        allowed_entity_type: allowedEntityType || null,
      })
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'create', entityType: 'roadmap_template', entityId: data.id, entityLabel: data.name });
    return data;
  },

  async updateRoadmapTemplate(id, { name, projectType, description, allowedEntityType }) {
    const { data, error } = await supabaseClient
      .from('roadmap_templates')
      .update({
        name,
        project_type: projectType || null,
        description: description || null,
        allowed_entity_type: allowedEntityType || null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'roadmap_template', entityId: id, entityLabel: data.name });
    return data;
  },

  /* Cascade-deletes this template's steps (roadmap_template_steps.template_id
     is "on delete cascade") — does NOT touch any project_roadmaps already
     instantiated from it, since those are independent copies
     (template_step_id there is "on delete set null"). */
  async deleteRoadmapTemplate(id) {
    const { error } = await supabaseClient
      .from('roadmap_templates')
      .delete()
      .eq('id', id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'roadmap_template', entityId: id });
  },

  /* Wholesale replace, same simplicity level as how a Program's `types`
     checkbox list is just overwritten on save rather than diffed — steps is
     an ordered array of { title, description, entityName, entityType,
     required, expectedResult, involvedEntities, raci }. expectedResult
     ("resultado esperado") is shown by the roadmap_instances sequential
     tracker when the user is deciding whether to advance past a step.

     raci (see migration_v42_roadmap_raci.sql) is the new, richer way to
     describe who does what on a step — an array of
     { entityName, role: 'responsible'|'accountable'|'consulted'|'informed' }.
     When a step has a non-empty raci array, entity_name/involved_entities
     are DERIVED from it automatically (entity_name = the "responsible"
     entities joined with ", "; involved_entities = every other entity on
     the step) purely for backward compatibility with any rendering code
     that still reads those two plain columns instead of the RACI table —
     app/new-roadmap-template.html always sends raci going forward, so
     entityName/involvedEntities passed alongside it are ignored. A step
     with no raci array falls back to entityName/involvedEntities exactly
     like before migration_v42 (older callers, if any, keep working). */
  async replaceRoadmapTemplateSteps(templateId, steps) {
    const { error: delErr } = await supabaseClient
      .from('roadmap_template_steps')
      .delete()
      .eq('template_id', templateId);
    if (delErr) throw delErr;
    const usable = (steps || []).filter((s) => s.title && s.title.trim());
    if (!usable.length) return [];

    const rows = usable.map((s, i) => {
      const raci = Array.isArray(s.raci)
        ? s.raci.filter((r) => r.entityName && r.entityName.trim()).map((r) => ({ entityName: r.entityName.trim(), role: r.role }))
        : [];
      let entityName = s.entityName ? s.entityName.trim() : null;
      let involvedEntities = Array.isArray(s.involvedEntities)
        ? s.involvedEntities.map((e) => (e || '').trim()).filter(Boolean)
        : [];
      if (raci.length) {
        entityName = raci.filter((r) => r.role === 'responsible').map((r) => r.entityName).join(', ') || null;
        involvedEntities = raci.filter((r) => r.role !== 'responsible').map((r) => r.entityName);
      }
      return {
        template_id: templateId,
        step_order: i,
        title: s.title.trim(),
        description: s.description ? s.description.trim() : null,
        entity_name: entityName,
        entity_type: s.entityType || 'public',
        required: s.required !== false,
        expected_result: s.expectedResult ? s.expectedResult.trim() : null,
        involved_entities: involvedEntities,
        _raci: raci,
      };
    });

    const { data, error } = await supabaseClient
      .from('roadmap_template_steps')
      .insert(rows.map(({ _raci, ...row }) => row))
      .select();
    if (error) throw error;

    const raciRows = [];
    data.forEach((savedStep, i) => {
      rows[i]._raci.forEach((r) => {
        raciRows.push({ template_step_id: savedStep.id, entity_name: r.entityName, role: r.role });
      });
    });
    if (raciRows.length) {
      const { error: raciErr } = await supabaseClient.from('roadmap_step_raci').insert(raciRows);
      if (raciErr) throw raciErr;
    }

    return data;
  },

  /* All RACI rows for every step in stepIds, in one query — used to
     pre-fill app/new-roadmap-template.html's editor when opening an
     existing template, and grouped per step id by the caller. */
  async listStepsRaci(stepIds) {
    if (!stepIds || !stepIds.length) return [];
    const { data, error } = await supabaseClient
      .from('roadmap_step_raci')
      .select('*')
      .in('template_step_id', stepIds);
    if (error) throw error;
    return data;
  },

  /* Same idea for roadmap_instance_step_raci — used by
     app/roadmap-instance.html and project.html's Roadmaps block to render
     each step's R/A/C/I badges. */
  async listInstanceStepsRaci(instanceStepIds) {
    if (!instanceStepIds || !instanceStepIds.length) return [];
    const { data, error } = await supabaseClient
      .from('roadmap_instance_step_raci')
      .select('*')
      .in('instance_step_id', instanceStepIds);
    if (error) throw error;
    return data;
  },

  async listProjectRoadmaps(projectId) {
    const { data, error } = await supabaseClient
      .from('project_roadmaps')
      .select('*')
      .eq('project_id', projectId)
      .order('step_order', { ascending: true });
    if (error) throw error;
    return data;
  },

  /* Copies a template's steps into project_roadmaps as independent rows —
     appended after whatever's already on the checklist (existing.length as
     the starting step_order) rather than replacing it, so loading a second
     template (or re-loading the same one) doesn't wipe out progress already
     tracked on earlier steps. */
  async instantiateRoadmapsFromTemplate(projectId, templateId) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const [steps, existing] = await Promise.all([
      this.listRoadmapTemplateSteps(templateId),
      this.listProjectRoadmaps(projectId),
    ]);
    if (!steps.length) return [];
    const startOrder = existing.length;
    const rows = steps.map((s, i) => ({
      project_id: projectId,
      template_step_id: s.id,
      step_order: startOrder + i,
      title: s.title,
      description: s.description,
      entity_name: s.entity_name,
      entity_type: s.entity_type,
      status: 'pending',
      created_by: session.user.id,
    }));
    const { data, error } = await supabaseClient
      .from('project_roadmaps')
      .insert(rows)
      .select();
    if (error) throw error;
    return data;
  },

  /* Ad-hoc step, not tied to any template — e.g. a one-off procedure
     specific to this particular project. */
  async createProjectRoadmap(projectId, { title, description, entityName, entityType, stepOrder }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data, error } = await supabaseClient
      .from('project_roadmaps')
      .insert({
        project_id: projectId,
        title,
        description: description || null,
        entity_name: entityName || null,
        entity_type: entityType || 'public',
        status: 'pending',
        step_order: stepOrder != null ? stepOrder : 0,
        created_by: session.user.id,
      })
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'create', entityType: 'project_roadmap', entityId: data.id, entityLabel: data.title });
    return data;
  },

  /* patch may include any of: title, description, entityName, entityType,
     status, responsibleName, responsibleContact, dueDate, completedDate,
     notes. Only advisor/admin can call this — project_roadmaps_update_
     advisor_or_admin RLS rejects it otherwise, so the project owner's
     read-only view never even shows editable controls that would hit this. */
  async updateProjectRoadmap(id, patch) {
    const payload = { updated_at: new Date().toISOString() };
    if (patch.title !== undefined) payload.title = patch.title;
    if (patch.description !== undefined) payload.description = patch.description || null;
    if (patch.entityName !== undefined) payload.entity_name = patch.entityName || null;
    if (patch.entityType !== undefined) payload.entity_type = patch.entityType || 'public';
    if (patch.status !== undefined) payload.status = patch.status;
    if (patch.responsibleName !== undefined) payload.responsible_name = patch.responsibleName || null;
    if (patch.responsibleContact !== undefined) payload.responsible_contact = patch.responsibleContact || null;
    if (patch.dueDate !== undefined) payload.due_date = patch.dueDate || null;
    if (patch.completedDate !== undefined) payload.completed_date = patch.completedDate || null;
    if (patch.notes !== undefined) payload.notes = patch.notes || null;
    const { data, error } = await supabaseClient
      .from('project_roadmaps')
      .update(payload)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'project_roadmap', entityId: id, entityLabel: data.title });
    return data;
  },

  async deleteProjectRoadmap(id) {
    const { error } = await supabaseClient
      .from('project_roadmaps')
      .delete()
      .eq('id', id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'project_roadmap', entityId: id });
  },

  /* ---------- Roadmap instances (sequential workflow tracker) ----------
     See supabase/migration_v27_gestion_instances.sql. Replaces the
     free-form project_roadmaps checklist above as the per-project
     tracking UI (that table/those functions are left in place, just
     unused by the app going forward). A roadmap_instance is one named,
     sequential run of a roadmap_template against a specific project AND a
     specific performing entity — its steps are copied from the template
     at creation time (independent copies, same soft-reference pattern as
     everywhere else in this schema) and worked through in order via
     current_step_index. All writes are advisor/admin-only at the RLS
     level; canManageRoadmaps() above is the matching UI-side gate. */

  async listRoadmapInstances(projectId) {
    const { data, error } = await supabaseClient
      .from('roadmap_instances')
      .select('*')
      .eq('project_id', projectId)
      .order('created_at', { ascending: false });
    if (error) throw error;
    return data;
  },

  /* Every Roadmap instance the viewer can see (advisor/admin: all of
     them; a standard user: none, per RLS — Roadmap instances aren't a
     project-owner-facing list) — used by roadmap-templates.html to
     surface Roadmaps that aren't (yet, or ever) linked to a project,
     which wouldn't show up on any project's own page. Embeds the linked
     project's name for display; null when there isn't one. */
  async listAllRoadmapInstances() {
    const { data, error } = await supabaseClient
      .from('roadmap_instances')
      .select('*, projects(name)')
      .order('created_at', { ascending: false });
    if (error) throw error;
    return data;
  },

  async getRoadmapInstance(id) {
    const { data, error } = await supabaseClient
      .from('roadmap_instances')
      .select('*')
      .eq('id', id)
      .single();
    if (error) throw error;
    return data;
  },

  async listRoadmapInstanceSteps(instanceId) {
    const { data, error } = await supabaseClient
      .from('roadmap_instance_steps')
      .select('*')
      .eq('instance_id', instanceId)
      .order('step_order', { ascending: true });
    if (error) throw error;
    return data;
  },

  /* Client-side filter, same reasoning as roadmapTemplatesForProjectType:
     a template with no allowed_entity_type is unrestricted and should
     match any performing entity. */
  roadmapTemplatesForEntityType(templates, entityType) {
    return (templates || []).filter((t) => !t.allowed_entity_type || t.allowed_entity_type === entityType);
  },

  /* Creates the instance, then copies the template's steps into
     roadmap_instance_steps as independent rows (template_step_id kept
     only as a soft "where this came from" reference). current_step_index
     starts at 0 — the first step is immediately active. projectId is
     optional — a Roadmap is often started before the project it concerns
     even exists (see migration_v28_gestion_instance_optional_project.sql)
     and can be linked to one later, or never. */
  async createRoadmapInstance({ projectId, templateId, name, performingEntityName, performingEntityType }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data: instance, error: instErr } = await supabaseClient
      .from('roadmap_instances')
      .insert({
        project_id: projectId || null,
        template_id: templateId || null,
        name,
        performing_entity_name: performingEntityName,
        performing_entity_type: performingEntityType,
        current_step_index: 0,
        status: 'in_progress',
        created_by: session.user.id,
      })
      .select()
      .single();
    if (instErr) throw instErr;

    if (templateId) {
      const templateSteps = await this.listRoadmapTemplateSteps(templateId);
      if (templateSteps.length) {
        const rows = templateSteps.map((s, i) => ({
          instance_id: instance.id,
          template_step_id: s.id,
          step_order: i,
          title: s.title,
          description: s.description,
          expected_result: s.expected_result,
          entity_name: s.entity_name,
          entity_type: s.entity_type,
          involved_entities: s.involved_entities || [],
          required: s.required,
          status: i === 0 ? 'in_progress' : 'pending',
        }));
        const { data: savedSteps, error: stepsErr } = await supabaseClient
          .from('roadmap_instance_steps')
          .insert(rows)
          .select();
        if (stepsErr) throw stepsErr;

        // Copy each template step's RACI rows onto its freshly-created
        // instance step — see migration_v42_roadmap_raci.sql. One query for
        // all steps' RACI rather than one per step.
        const raciByTemplateStep = await this.listStepsRaci(templateSteps.map((s) => s.id));
        if (raciByTemplateStep.length && savedSteps && savedSteps.length) {
          const instanceStepByTemplateStepId = {};
          savedSteps.forEach((is) => { instanceStepByTemplateStepId[is.template_step_id] = is.id; });
          const raciRows = raciByTemplateStep
            .map((r) => ({
              instance_step_id: instanceStepByTemplateStepId[r.template_step_id],
              entity_name: r.entity_name,
              role: r.role,
            }))
            .filter((r) => r.instance_step_id);
          if (raciRows.length) {
            const { error: raciErr } = await supabaseClient.from('roadmap_instance_step_raci').insert(raciRows);
            if (raciErr) throw raciErr;
          }
        }
      }
    }
    this.logActivity({ eventType: 'create', entityType: 'roadmap_instance', entityId: instance.id, entityLabel: instance.name });
    return instance;
  },

  /* The user's decision point: mark the current step completed (or
     skipped/blocked) and, if advancing, move current_step_index forward
     and mark the next step 'in_progress'. Passing advance:false just
     records the decision note/status on the current step without moving
     the pointer — "el usuario decide si avanza al paso siguiente o no". */
  async advanceRoadmapInstanceStep(instanceId, { stepId, status, decisionNote, advance }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const stepPayload = {
      status: status || 'completed',
      decision_note: decisionNote || null,
      updated_at: new Date().toISOString(),
    };
    if (stepPayload.status === 'completed' || stepPayload.status === 'skipped') {
      stepPayload.completed_at = new Date().toISOString();
      stepPayload.completed_by = session.user.id;
    }
    const { error: stepErr } = await supabaseClient
      .from('roadmap_instance_steps')
      .update(stepPayload)
      .eq('id', stepId);
    if (stepErr) throw stepErr;

    if (!advance) {
      const { data } = await supabaseClient.from('roadmap_instances').select('*').eq('id', instanceId).single();
      return data;
    }

    const steps = await this.listRoadmapInstanceSteps(instanceId);
    const idx = steps.findIndex((s) => s.id === stepId);
    const nextStep = idx >= 0 ? steps[idx + 1] : null;
    const instancePayload = { updated_at: new Date().toISOString() };
    if (nextStep) {
      instancePayload.current_step_index = idx + 1;
      await supabaseClient.from('roadmap_instance_steps').update({ status: 'in_progress' }).eq('id', nextStep.id);
    } else {
      instancePayload.status = 'completed';
      instancePayload.current_step_index = steps.length;
    }
    const { data, error } = await supabaseClient
      .from('roadmap_instances')
      .update(instancePayload)
      .eq('id', instanceId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  async deleteRoadmapInstance(id) {
    const { error } = await supabaseClient
      .from('roadmap_instances')
      .delete()
      .eq('id', id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'roadmap_instance', entityId: id });
  },

  /* Direct instance-level status override — used for "abandon"/"reopen"
     rather than the normal step-by-step advanceRoadmapInstanceStep() path. */
  async updateRoadmapInstanceStatus(id, status) {
    const { data, error } = await supabaseClient
      .from('roadmap_instances')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'roadmap_instance', entityId: id, entityLabel: status });
    return data;
  },

  /* ---------- Risk Matrix (app/risk-matrix.html) ----------
     See supabase/migration_v41_project_risks.sql. Writes are advisor/
     admin-only at the RLS level; canManageRisks() above is the matching
     UI-side gate. The project owner can list/read their own project's
     risks (read-only) via the same "select" RLS policy. */

  async listProjectRisks(projectId) {
    const { data, error } = await supabaseClient
      .from('project_risks')
      .select('*')
      .eq('project_id', projectId)
      .order('risk_score', { ascending: false });
    if (error) throw error;
    return data;
  },

  async getProjectRisk(id) {
    const { data, error } = await supabaseClient
      .from('project_risks')
      .select('*')
      .eq('id', id)
      .single();
    if (error) throw error;
    return data;
  },

  async createProjectRisk(projectId, {
    title, description, category, probability, impact,
    mitigationMeasures, ownerEntityName, status, identifiedDate, targetResolutionDate,
  }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data, error } = await supabaseClient
      .from('project_risks')
      .insert({
        project_id: projectId,
        title,
        description: description || null,
        category: category || 'other',
        probability,
        impact,
        mitigation_measures: mitigationMeasures || null,
        owner_entity_name: ownerEntityName || null,
        status: status || 'open',
        identified_date: identifiedDate || new Date().toISOString().slice(0, 10),
        target_resolution_date: targetResolutionDate || null,
        created_by: session.user.id,
      })
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'create', entityType: 'project_risk', entityId: data.id, entityLabel: data.title });
    return data;
  },

  /* patch may include any of: title, description, category, probability,
     impact, mitigationMeasures, ownerEntityName, status,
     targetResolutionDate. risk_score is a generated column (probability *
     impact) — never sent here, Postgres recomputes it automatically
     whenever probability/impact change. */
  async updateProjectRisk(id, patch) {
    const payload = { updated_at: new Date().toISOString() };
    if (patch.title !== undefined) payload.title = patch.title;
    if (patch.description !== undefined) payload.description = patch.description || null;
    if (patch.category !== undefined) payload.category = patch.category || 'other';
    if (patch.probability !== undefined) payload.probability = patch.probability;
    if (patch.impact !== undefined) payload.impact = patch.impact;
    if (patch.mitigationMeasures !== undefined) payload.mitigation_measures = patch.mitigationMeasures || null;
    if (patch.ownerEntityName !== undefined) payload.owner_entity_name = patch.ownerEntityName || null;
    if (patch.status !== undefined) payload.status = patch.status;
    if (patch.targetResolutionDate !== undefined) payload.target_resolution_date = patch.targetResolutionDate || null;
    const { data, error } = await supabaseClient
      .from('project_risks')
      .update(payload)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'project_risk', entityId: id, entityLabel: data.title });
    return data;
  },

  async deleteProjectRisk(id) {
    const { error } = await supabaseClient
      .from('project_risks')
      .delete()
      .eq('id', id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'project_risk', entityId: id });
  },

  /* Calls api/suggest-risks.js: reads the project's documents and returns
     candidate risks shaped like project_risks rows (plus `source` and
     `basis` for the reviewer). Never writes anything — the advisor picks
     which ones to keep in risk-matrix.html, and those go through
     createProjectRisk() above like any hand-typed risk. */
  async requestRiskSuggestions(projectId) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const res = await fetch(suggestRisksUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ projectId, lang: currentLang() }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error('[requestRiskSuggestions] failed:', body.error, body.detail || body.raw || '');
      throw new Error(body.error || 'Risk suggestion request failed.');
    }
    return body;
  },

  /* Small summary used by project.html's read-only Risk Matrix card:
     counts per severity band + the single highest-scoring open risk. */
  riskMatrixSummary(risks) {
    const counts = { low: 0, medium: 0, high: 0, critical: 0 };
    let topRisk = null;
    (risks || []).forEach((r) => {
      const band = riskScoreBand(r.risk_score);
      counts[band] = (counts[band] || 0) + 1;
      if (!topRisk || r.risk_score > topRisk.risk_score) topRisk = r;
    });
    return { counts, topRisk, total: (risks || []).length };
  },

  /* ---------- Master Data (companies, public_agencies, contacts, products) ----------
     See supabase/migration_v44_master_data.sql. RLS restricts all four
     tables to advisor/admin, so these helpers assume the caller already
     gated the page with canManageMasterData(). */

  async listCompanies() {
    const { data, error } = await supabaseClient
      .from('companies')
      .select('*, created_by_profile:profiles!companies_created_by_fkey(full_name)')
      .order('name', { ascending: true });
    if (error) throw error;
    return data;
  },

  async createCompany({ name, industry, country, website, notes }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data, error } = await supabaseClient
      .from('companies')
      .insert({
        name,
        // industry (migration_v52) is the new single-select field — types
        // (the old multi-tag array) is intentionally left at its default
        // ('{}') on every new company; it's read-only legacy data now.
        industry: industry || null,
        country: country || null,
        website: website || null,
        notes: notes || null,
        created_by: session.user.id,
      })
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'create', entityType: 'company', entityId: data.id, entityLabel: data.name });
    return data;
  },

  async updateCompany(id, patch) {
    const payload = { updated_at: new Date().toISOString() };
    if (patch.name !== undefined) payload.name = patch.name;
    if (patch.industry !== undefined) payload.industry = patch.industry || null;
    if (patch.country !== undefined) payload.country = patch.country || null;
    if (patch.website !== undefined) payload.website = patch.website || null;
    if (patch.notes !== undefined) payload.notes = patch.notes || null;
    const { data, error } = await supabaseClient
      .from('companies')
      .update(payload)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'company', entityId: id, entityLabel: data.name });
    return data;
  },

  async deleteCompany(id) {
    const { error } = await supabaseClient.from('companies').delete().eq('id', id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'company', entityId: id });
  },

  async listPublicAgencies() {
    const { data, error } = await supabaseClient
      .from('public_agencies')
      .select('*, created_by_profile:profiles!public_agencies_created_by_fkey(full_name)')
      .order('name', { ascending: true });
    if (error) throw error;
    return data;
  },

  async createPublicAgency({ name, jurisdiction, country, notes }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data, error } = await supabaseClient
      .from('public_agencies')
      .insert({
        name,
        jurisdiction: jurisdiction || 'national',
        country: country || 'Argentina',
        notes: notes || null,
        created_by: session.user.id,
      })
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'create', entityType: 'public_agency', entityId: data.id, entityLabel: data.name });
    return data;
  },

  async updatePublicAgency(id, patch) {
    const payload = { updated_at: new Date().toISOString() };
    if (patch.name !== undefined) payload.name = patch.name;
    if (patch.jurisdiction !== undefined) payload.jurisdiction = patch.jurisdiction || 'national';
    if (patch.country !== undefined) payload.country = patch.country || 'Argentina';
    if (patch.notes !== undefined) payload.notes = patch.notes || null;
    const { data, error } = await supabaseClient
      .from('public_agencies')
      .update(payload)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'public_agency', entityId: id, entityLabel: data.name });
    return data;
  },

  async deletePublicAgency(id) {
    const { error } = await supabaseClient.from('public_agencies').delete().eq('id', id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'public_agency', entityId: id });
  },

  /* Embeds company/public_agency name+country for display — a contact has
     at most one of the two set (contacts_single_affiliation CHECK). country
     is included so app/master-data.html can offer a "Country" filter on
     Contacts without a second round-trip (the contact itself has no country
     of its own — it inherits the affiliated Company/Agency's). */
  async listContacts() {
    const { data, error } = await supabaseClient
      .from('contacts')
      .select('*, companies(id, name, country), public_agencies(id, name, country), created_by_profile:profiles!contacts_created_by_fkey(full_name)')
      .order('full_name', { ascending: true });
    if (error) throw error;
    return data;
  },

  async createContact({ fullName, email, phone, positionTitle, companyId, publicAgencyId, notes }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data, error } = await supabaseClient
      .from('contacts')
      .insert({
        full_name: fullName,
        email: email || null,
        phone: phone || null,
        position_title: positionTitle || null,
        company_id: companyId || null,
        public_agency_id: publicAgencyId || null,
        notes: notes || null,
        created_by: session.user.id,
      })
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'create', entityType: 'contact', entityId: data.id, entityLabel: data.full_name });
    return data;
  },

  async updateContact(id, patch) {
    const payload = { updated_at: new Date().toISOString() };
    if (patch.fullName !== undefined) payload.full_name = patch.fullName;
    if (patch.email !== undefined) payload.email = patch.email || null;
    if (patch.phone !== undefined) payload.phone = patch.phone || null;
    if (patch.positionTitle !== undefined) payload.position_title = patch.positionTitle || null;
    if (patch.companyId !== undefined) payload.company_id = patch.companyId || null;
    if (patch.publicAgencyId !== undefined) payload.public_agency_id = patch.publicAgencyId || null;
    if (patch.notes !== undefined) payload.notes = patch.notes || null;
    if (patch.businessCardPath !== undefined) payload.business_card_path = patch.businessCardPath || null;
    const { data, error } = await supabaseClient
      .from('contacts')
      .update(payload)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'contact', entityId: id, entityLabel: data.full_name });
    return data;
  },

  async deleteContact(id) {
    const { error } = await supabaseClient.from('contacts').delete().eq('id', id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'contact', entityId: id });
  },

  /* ---------- Business card upload (Contacts) — see migration_v45 ----------
     Reads a photographed/scanned business card via api/extract-business-card.js
     (Anthropic vision — see that file's header for why it's the only
     provider wired up here) and returns the extracted fields for the
     caller to pre-fill app/master-data.html's Contact form. Never writes
     anything — the contact is only saved when the user hits Save. */
  async extractBusinessCard(imageBase64, mediaType) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const res = await fetch(extractBusinessCardUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ imageBase64, mediaType }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Same fix as requestAnalysis() above — body.detail carries the
      // actual diagnostic (e.g. the Groq/Anthropic error response) and was
      // being silently dropped.
      console.error('[extractBusinessCard] failed:', body.error, body.detail || body.raw || '');
      throw new Error(body.error || 'Card reading request failed.');
    }
    return body;
  },

  /* Uploads the business card image file to Storage (same "project-documents"
     bucket as project/program documents, reused under a "master-data/"
     prefix rather than a new bucket — see migration_v45) and links it to
     the given contact via business_card_path. Call AFTER the contact
     already exists (createContact/updateContact), since the storage path
     includes the contact's id. */
  async uploadContactBusinessCard(contactId, file) {
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const storagePath = `master-data/contacts/${contactId}/${Date.now()}_${safeName}`;
    const { error: uploadError } = await supabaseClient
      .storage
      .from('project-documents')
      .upload(storagePath, file);
    if (uploadError) throw uploadError;
    return this.updateContact(contactId, { businessCardPath: storagePath });
  },

  /* Signed URL (1 hour) to view/download a contact's business card image —
     the bucket is private, so this is generated on demand rather than
     stored. First client-side use of createSignedUrl() in this codebase;
     see the comment on the "master_data_read_advisor_or_admin" storage
     policy in migration_v45 for why advisor/admin can always read it
     regardless of who uploaded it (Master Data has no "owner" concept). */
  async getContactBusinessCardUrl(path) {
    if (!path) return null;
    const { data, error } = await supabaseClient
      .storage
      .from('project-documents')
      .createSignedUrl(path, 3600);
    if (error) throw error;
    return data.signedUrl;
  },

  async listProducts() {
    const { data, error } = await supabaseClient
      .from('products')
      .select('*, companies(id, name)')
      .order('name', { ascending: true });
    if (error) throw error;
    return data;
  },

  async createProduct({ name, companyId, category, description }) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const { data, error } = await supabaseClient
      .from('products')
      .insert({
        name,
        company_id: companyId || null,
        category: category || null,
        description: description || null,
        created_by: session.user.id,
      })
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'create', entityType: 'product', entityId: data.id, entityLabel: data.name });
    return data;
  },

  async updateProduct(id, patch) {
    const payload = { updated_at: new Date().toISOString() };
    if (patch.name !== undefined) payload.name = patch.name;
    if (patch.companyId !== undefined) payload.company_id = patch.companyId || null;
    if (patch.category !== undefined) payload.category = patch.category || null;
    if (patch.description !== undefined) payload.description = patch.description || null;
    const { data, error } = await supabaseClient
      .from('products')
      .update(payload)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'product', entityId: id, entityLabel: data.name });
    return data;
  },

  async deleteProduct(id) {
    const { error } = await supabaseClient.from('products').delete().eq('id', id);
    if (error) throw error;
    this.logActivity({ eventType: 'delete', entityType: 'product', entityId: id });
  },

  /* ---------- Framework analysis ---------- */

  async getAnalysis(projectId) {
    const { data, error } = await supabaseClient
      .from('framework_analysis')
      .select('*')
      .eq('project_id', projectId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return data;
  },

  /* Single-project, full-row sibling of listAnalysesForProjects() below —
     same "keep the newest row per (project_id, source)" reduction, just
     for one project and with every column (not the narrow dashboard-grid
     selection), so app/project.html's Analysis tab can show the latest AI
     analysis AND the latest self-assessment independently instead of only
     "whichever ran most recently" (what getAnalysis() above returns).
     Returns { manual: row|null, ai: row|null }. */
  async getAnalysesBySource(projectId) {
    const { data, error } = await supabaseClient
      .from('framework_analysis')
      .select('*')
      .eq('project_id', projectId)
      .order('created_at', { ascending: false });
    if (error) throw error;
    const result = { manual: null, ai: null };
    (data || []).forEach((row) => {
      const key = row.source === 'manual' ? 'manual' : 'ai';
      if (!result[key]) result[key] = row; // first hit per source is newest
    });
    return result;
  },

  /* Batch version for dashboard.html's project grid — one query for every
     row instead of one per project. Unlike getAnalysis() (which only ever
     returns the single MOST RECENT row regardless of source, matching
     project.html's "latest result wins" detail view), the dashboard grid
     wants to show the Self-Assessment (source='manual') and the AI
     Analysis (source='ai') side by side even when one is older than the
     other — e.g. an owner self-assessed a project, then later an advisor
     ran the AI analysis; both scores are still meaningful and shouldn't
     make each other disappear. framework_analysis is an append-only
     history table (no unique constraint per project+source), so this
     fetches every row for the visible projects and keeps only the newest
     per (project_id, source) — cheap client-side reduction since rows are
     tiny and already ordered newest-first by the query.
     Returns a Map keyed by project_id, each value { manual: row|null, ai: row|null }. */
  async listAnalysesForProjects(projectIds) {
    const ids = (projectIds || []).filter(Boolean);
    const map = new Map();
    if (!ids.length) return map;
    const { data, error } = await supabaseClient
      .from('framework_analysis')
      .select('id, project_id, overall_score, stage, source, created_at')
      .in('project_id', ids)
      .order('created_at', { ascending: false });
    if (error) throw error;
    (data || []).forEach((row) => {
      if (!map.has(row.project_id)) map.set(row.project_id, { manual: null, ai: null });
      const entry = map.get(row.project_id);
      const key = row.source === 'manual' ? 'manual' : 'ai';
      if (!entry[key]) entry[key] = row; // first hit per source is the newest, thanks to the order() above
    });
    return map;
  },

  /* Calls the serverless function that runs the AI analysis — see
     analyzeProjectUrl() near the top of this file for why the URL isn't
     always the same relative path: on Bluehost production it's a
     cross-origin call to the api.* subdomain on Vercel, which
     /api/analyze-project.js sends matching CORS headers for. */
  async requestAnalysis(projectId) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    // keepalive: true — new-project.html fires this and then immediately
    // navigates to project.html (`location.href = ...`) without awaiting
    // it, so the poller on the results page can start right away instead
    // of the form staying on-screen for up to a minute. Without keepalive,
    // that navigation aborts this fetch mid-flight the instant it fires
    // (Chrome/Firefox both cancel in-flight requests from a page that's
    // being unloaded) — the request never even reaches Vercel, which is
    // why it wouldn't show up in project.html's Network tab (it belonged
    // to the page that just got torn down) and why the project can end up
    // stuck on "Applying the Investment Readiness Index…" until the
    // client-side poll timeout. keepalive keeps the request alive across
    // the navigation, the same mechanism `navigator.sendBeacon()` uses.
    // The request body here is tiny (just `projectId`) so it's nowhere
    // near the ~64KB cap Chrome enforces on keepalive requests.
    const res = await fetch(analyzeProjectUrl(), {
      method: 'POST',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ projectId }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      // body.detail carries the actual diagnostic (the model provider's
      // error response, or a JSON-parse failure with the raw model output)
      // — api/analyze-project.js always includes it on failure, but it was
      // being silently dropped here, which meant the only way to see *why*
      // an analysis failed was to dig through Vercel's Runtime Logs by
      // hand. Logging it directly to the browser console means it's always
      // one F12 away, no Vercel dashboard needed.
      console.error('[requestAnalysis] failed:', body.error, body.detail || body.raw || '');
      throw new Error(body.error || 'Analysis request failed.');
    }
    return body;
  },

  /* ---------- AI Financing Recommendation ----------
     Pablo (sep 2026): "para cualquier proyecto nuevo o ya ingresado agregar
     una nueva funcionalidad que permita utilizar IA para elegir la mejor
     combinación de instrumentos/programas de financiación existentes en la
     plataforma y mostrarlos en el dashboard de proyectos." api/recommend-
     financing.js does the actual work (fetches the project + the full
     Programs catalog, asks the configured LLM provider for the best
     combination, writes the result) — see that file's header comment. One
     row per project in public.financing_recommendations (overwritten on
     every re-run, same convention as FSU Scoring), unlike AI Analysis'
     append-only history. See migration_v55_financing_recommendations.sql. */

  /* Triggers a (re-)run and returns the result — a PREVIEW, not yet saved
     (Pablo, oct 2026: "si salgo sin guardar debería preguntarme si deseo
     guardar o no la recomendación"). Shaped exactly like a saved row
     (minus id/created_at), so financing-recommendation.html can render it
     identically either way; it's only persisted once the caller explicitly
     confirms via saveFinancingRecommendation() below. No keepalive — this
     is a normal awaited button click, not a fire-and-forget right before
     navigating away (unlike requestAnalysis()). */
  async requestFinancingRecommendation(projectId) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const res = await fetch(recommendFinancingUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ projectId }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Same diagnostic-logging pattern as requestAnalysis() above — see
      // its comment for why body.detail/body.raw get logged here instead
      // of silently dropped.
      console.error('[requestFinancingRecommendation] failed:', body.error, body.detail || body.raw || '');
      throw new Error(body.error || 'Financing recommendation request failed.');
    }
    return body.recommendation;
  },

  /* Persists a recommendation previously returned by
     requestFinancingRecommendation() — the explicit "yes, save it" step
     (first-time generation saves immediately with nothing at risk;
     regenerating over an existing saved one holds it as a pending preview
     until this is called, or discards it if the user says no). Same
     endpoint, no model call — see api/recommend-financing.js's save-only
     branch. */
  async saveFinancingRecommendation(projectId, recommendation) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const res = await fetch(recommendFinancingUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ projectId, save: recommendation }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error('[saveFinancingRecommendation] failed:', body.error, body.detail || body.raw || '');
      throw new Error(body.error || 'Could not save the recommendation.');
    }
    return body.recommendation;
  },

  /* Reads the cached recommendation for one project (project.html) —
     RLS-protected direct read, no serverless round-trip needed for this
     (only the write goes through the endpoint, since only that side needs
     the service-role key to call the model and read the full Programs
     catalog regardless of RLS). Returns null if none has been generated
     yet. */
  async getFinancingRecommendation(projectId) {
    const { data, error } = await supabaseClient
      .from('financing_recommendations')
      .select('*')
      .eq('project_id', projectId)
      .maybeSingle();
    if (error) throw error;
    return data;
  },

  /* Batch version for dashboard.html's project grid — one query for every
     visible row instead of one per project, same pattern as
     listAnalysesForProjects()/listProjectProgramsForProjects() above.
     Returns a Map keyed by project_id, each value the row's
     { recommended, recommended_en, summary, summary_en, updated_at }
     (only what the dashboard badge needs, not raw_model_output). */
  async listFinancingRecommendationsForProjects(projectIds) {
    const ids = (projectIds || []).filter(Boolean);
    const map = new Map();
    if (!ids.length) return map;
    const { data, error } = await supabaseClient
      .from('financing_recommendations')
      .select('project_id, recommended, recommended_en, summary, summary_en, updated_at')
      .in('project_id', ids);
    if (error) throw error;
    (data || []).forEach((row) => map.set(row.project_id, row));
    return map;
  },

  /* ---------- Investment Proposal document ----------
     Pablo: "la plataforma INA tiene que generar un documento profesional
     que incluya la propuesta definitiva y completa ... para presentar a
     las entidades financieras". A separate, longer document from the
     project summary "Descargar PDF" — see generateProposalPdf() in
     app/investment-proposal.html. Five narrative chapters (Executive
     Summary, Introduction, Technical Description, Benefits, Planning
     narrative — Executive Summary added in migration_v58, kept as a
     chapter distinct from Introduction rather than merged into it) are
     AI-drafted on request via api/generate-proposal.js, then reviewed/
     edited by the user and explicitly saved — requestProposalDraft()
     below never writes to the database itself, only
     updateProjectProposal() does, once the person clicks Save. See
     supabase/migration_v50_investment_proposal.sql and
     migration_v58_proposal_executive_summary.sql. */

  /* Calls api/generate-proposal.js and returns its 10 bilingual fields
     ({ executive_summary_es, executive_summary_en, introduction_es, ... }).
     No keepalive here (unlike requestAnalysis) — this is a normal
     awaited request from a button click, not a fire-and-forget kicked off
     right before a page navigation. */
  async requestProposalDraft(projectId) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const res = await fetch(generateProposalUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ projectId }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error('[requestProposalDraft] failed:', body.error, body.detail || body.raw || '');
      throw new Error(body.error || 'Proposal draft request failed.');
    }
    return body;
  },

  /* Persists the 5 chapters (both languages each) the person has reviewed/
     edited in app/investment-proposal.html. Plain .update() on projects —
     covered by the same RLS as every other project field (owner, the
     assigned advisor, or an admin). `fields` uses the same camelCase-in/
     snake_case-out convention as updateProject() above. */
  async updateProjectProposal(projectId, {
    executiveSummary, executiveSummaryEn,
    introduction, introductionEn, technicalDescription, technicalDescriptionEn,
    benefits, benefitsEn, planningNarrative, planningNarrativeEn,
  } = {}) {
    const { data, error } = await supabaseClient
      .from('projects')
      .update({
        proposal_executive_summary: executiveSummary != null ? executiveSummary : null,
        proposal_executive_summary_en: executiveSummaryEn != null ? executiveSummaryEn : null,
        proposal_introduction: introduction != null ? introduction : null,
        proposal_introduction_en: introductionEn != null ? introductionEn : null,
        proposal_technical_description: technicalDescription != null ? technicalDescription : null,
        proposal_technical_description_en: technicalDescriptionEn != null ? technicalDescriptionEn : null,
        proposal_benefits: benefits != null ? benefits : null,
        proposal_benefits_en: benefitsEn != null ? benefitsEn : null,
        proposal_planning_narrative: planningNarrative != null ? planningNarrative : null,
        proposal_planning_narrative_en: planningNarrativeEn != null ? planningNarrativeEn : null,
        proposal_updated_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', projectId)
      .select()
      .single();
    if (error) throw error;
    this.logActivity({ eventType: 'update', entityType: 'project', entityId: projectId, entityLabel: 'Proposal update' });
    return data;
  },

  /* ---------- Edit locks (concurrent-edit prevention) ----------
     Pablo: "Cuando un usuario abre un proyecto, programa o roadmap en modo
     edición, debería bloquearse para edición al resto de los usuarios." A
     hard lock — see supabase/migration_v31_edit_locks.sql for the DB side
     (acquire/release RPCs, one pair per table, plus the edit_locked_by/
     edit_locked_at columns). No manual force-unlock: LOCK_TIMEOUT_MINUTES
     below must match the "interval '5 minutes'" hardcoded into each
     acquire_*_edit_lock() RPC — change both together if it's ever tuned.

     Usage from an edit-mode page (new-project.html / new-program.html /
     new-roadmap-template.html), once isEdit is confirmed and the viewer is
     otherwise allowed to edit the record at all:

       const lock = await INAPlatform.acquireEditLock('project', editId);
       if (!lock.acquired) {
         // show the read-only banner using lock.locked_by_name (may be
         // null — see the RLS note in the migration — fall back to a
         // generic "someone else" string) and lock.locked_at, disable the
         // form, stop here.
       } else {
         // proceed as normal; start the heartbeat so the lock survives
         // long edits, and release it on save/cancel/unload:
         const stopHeartbeat = INAPlatform.startEditLockHeartbeat('project', editId);
         // ...later, on save success or Cancel:
         stopHeartbeat();
         await INAPlatform.releaseEditLock('project', editId);
       }

     kind is 'project' | 'program' | 'roadmapTemplate' — maps to the three
     RPC pairs; anything else throws rather than silently doing nothing. */

  LOCK_TIMEOUT_MINUTES: 5,
  LOCK_HEARTBEAT_MS: 60000,

  _EDIT_LOCK_RPC: {
    project: { acquire: 'acquire_project_edit_lock', release: 'release_project_edit_lock', param: 'p_project_id' },
    program: { acquire: 'acquire_program_edit_lock', release: 'release_program_edit_lock', param: 'p_program_id' },
    roadmapTemplate: { acquire: 'acquire_roadmap_template_edit_lock', release: 'release_roadmap_template_edit_lock', param: 'p_template_id' },
  },

  /* Attempts to claim the lock — succeeds immediately if it's free,
     already held by the caller (renewal), or stale (past
     LOCK_TIMEOUT_MINUTES with no renewal). Returns
     { acquired, locked_by, locked_by_name, locked_at } either way; when
     acquired is false, locked_by_name may still be null even though
     someone genuinely holds the lock — RLS only lets the caller read
     another user's profile if they're an advisor/admin (see
     profiles_select_own_or_privileged in supabase/schema.sql), so a
     standard project owner blocked by an advisor's lock won't get a name
     back. Callers should fall back to a generic "someone else" message in
     that case rather than showing a blank one. */
  async acquireEditLock(kind, id) {
    const rpc = this._EDIT_LOCK_RPC[kind];
    if (!rpc) throw new Error(`Unknown edit-lock kind: ${kind}`);
    const { data, error } = await supabaseClient.rpc(rpc.acquire, { [rpc.param]: id });
    if (error) throw error;
    // Set-returning RPCs come back as an array of rows via PostgREST —
    // exactly one row here since p_*_id is a primary key lookup.
    return (data && data[0]) || { acquired: false, locked_by: null, locked_by_name: null, locked_at: null };
  },

  /* No-op (not an error) if the caller isn't the current lock holder —
     e.g. a best-effort beforeunload release firing after the lock had
     already expired and been claimed by someone else; releasing must
     never steal that person's lock out from under them. */
  async releaseEditLock(kind, id) {
    const rpc = this._EDIT_LOCK_RPC[kind];
    if (!rpc) throw new Error(`Unknown edit-lock kind: ${kind}`);
    const { error } = await supabaseClient.rpc(rpc.release, { [rpc.param]: id });
    if (error) throw error;
  },

  /* Re-runs acquireEditLock() on an interval to renew edit_locked_at while
     the page stays open, so a long edit session doesn't get stolen out
     from under the person actively working on it. Returns a stop()
     function — callers must call it before releaseEditLock() (or on
     unmount/navigation) so a stale interval doesn't keep re-acquiring a
     lock that's meant to be released. Renewal failures are swallowed
     (non-critical, matches this file's general non-critical-background-
     task pattern) — worst case the lock simply expires on schedule and
     the editor sees a "someone else is now editing" state next action,
     same as any other timeout. */
  startEditLockHeartbeat(kind, id) {
    const timer = setInterval(() => {
      this.acquireEditLock(kind, id).catch(() => { /* non-critical */ });
    }, this.LOCK_HEARTBEAT_MS);
    return () => clearInterval(timer);
  },

  /* ---------- Persistent project nav (Pablo, sep 2026) ----------
     "El menú con las opciones del proyecto seleccionado debe permanecer
     mientras se mantiene el proyecto seleccionado" — until now, only
     app/project.html showed the project-scoped nav (Project/Financing/
     Documentation/Analysis/Help); every other project-related screen
     (project-financing.html, investment-proposal.html, risk-matrix.html,
     fsu-scoring.html, assessment.html, roadmap-instance.html) fell back
     to the generic site-wide nav, so navigating one level deeper into a
     project's own tools made all its options disappear even though the
     project was still open. These two helpers let those six pages carry
     the same project nav markup (copy-pasted from project.html, ids
     unchanged) and wire it up consistently, without duplicating the menu
     open/close plumbing six times over.

     Deliberately excludes the Workflow menu (Promote/Demote/Return) and
     the "Download PDF"/"AI Analysis" actions — those need project.html's
     live workflow-polling and PDF-generation code, which isn't worth
     re-implementing on every satellite screen. Editing the project
     record, deleting it, and jumping to Financing/Investment Proposal/
     FSU Scoring/Self-Assessment all stay available everywhere; anything
     heavier is still one click away via the "Project" menu → back into
     project.html. */

  /* Generic open/close behavior for any .menu / .menu-panel pair inside
     rootEl — same plain show/hide-via-"open"-class pattern project.html
     has always used inline, just scoped and reusable. Call once per page
     after the nav markup exists in the DOM. */
  initDropdownMenus(rootEl) {
    const menus = Array.from(rootEl.querySelectorAll('.menu'));
    if (!menus.length) return;
    // Whether each MENU (not rootEl) sits inside a mobile nav drawer is
    // checked per-menu via .closest('.app-nav') below — this call can be
    // scoped either directly to .app-nav (most pages) or to a wider
    // container that ALSO holds body-level menus outside the nav (e.g.
    // project.html passes document.body, to wire its Actions/Analysis
    // menu copies AND their nav-header twins in one call) — a single
    // rootEl-level check couldn't tell those apart.
    function keepPanelOnScreen(menu) {
      const panel = menu.querySelector('.menu-panel');
      if (!panel) return;
      panel.style.transform = '';
      const rect = panel.getBoundingClientRect();
      const margin = 10;
      let shift = 0;
      if (rect.left < margin) shift = margin - rect.left;
      else if (rect.right > window.innerWidth - margin) shift = (window.innerWidth - margin) - rect.right;
      if (shift) panel.style.transform = `translateX(${shift}px)`;
      // A scrollIntoView() used to run here for the mobile nav drawer's
      // static-position panel (it used to expand inline below its
      // trigger, so opening it near the bottom of a short drawer could
      // reveal items below the fold). The drawer is drill-down now
      // instead (assets/app.css's .submenu-open rules hide every other
      // top-level item), so the panel always starts at the top of the
      // visible area and there's nothing left to scroll to — removed
      // rather than kept as a no-op, since animating a scroll in the
      // same tick as a display:none->flex change on iOS turned out to
      // need a second tap before the panel actually rendered.
    }
    function closeMenus(except) {
      menus.forEach((m) => {
        if (m === except) return;
        m.classList.remove('open');
        const trigger = m.querySelector('.menu-trigger');
        if (trigger) trigger.setAttribute('aria-expanded', 'false');
        if (!except) {
          const nav = m.closest('.app-nav');
          if (nav) nav.classList.remove('submenu-open');
        }
      });
    }
    menus.forEach((menu) => {
      const trigger = menu.querySelector('.menu-trigger');
      if (!trigger) return;
      const nav = menu.closest('.app-nav');
      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = !menu.classList.contains('open');
        closeMenus();
        menu.classList.toggle('open', willOpen);
        trigger.setAttribute('aria-expanded', String(willOpen));
        if (nav) {
          nav.classList.toggle('submenu-open', willOpen);
          // Forces a synchronous style/layout flush right after toggling
          // two classes across two different elements (menu + nav) in
          // one tap — cheap insurance against the repaint sometimes not
          // landing until a second interaction on iOS.
          void nav.offsetHeight;
        }
        if (willOpen) keepPanelOnScreen(menu);
      });
      // Only <button> menu-items (in-page actions — Delete, AI Analysis,
      // etc.) close the menu synchronously on click; <a> items (every
      // link inside Master Data/Admin's mobile submenu, the Project
      // menu, ...) navigate to another page, which unloads the document
      // anyway. Same bug as the top-level nav links had before
      // (INAPlatform.initMobileNav() above): hiding the menu — and with
      // it, the very <a> just tapped — synchronously inside that <a>'s
      // own click handler suppressed the browser's pending navigation on
      // iOS. This was the one place that fix never got ported to.
      menu.querySelectorAll('.menu-item').forEach((item) => {
        if (item.tagName !== 'A') {
          item.addEventListener('click', () => closeMenus());
        }
      });
    });
    // Same care as above: skip closing when the click is on (or inside)
    // an <a> menu-item — it's about to navigate, and closing the menu
    // it's inside of, synchronously, during that same click can still
    // suppress that pending navigation on iOS even though the item's own
    // listener above no longer does it directly (this one runs too,
    // since the click bubbles all the way to document regardless).
    // Genuine outside-clicks, and clicks on non-link menu-items, still
    // close normally — only skipped when the target IS the navigating link.
    document.addEventListener('click', (e) => {
      if (e.target.closest && e.target.closest('a.menu-item')) return;
      closeMenus();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeMenus();
    });
  },

  /* Wires up the hamburger button(s) that reveal .app-nav as a full-screen
     drawer below 760px (see assets/app.css) — call once per page, after
     the header markup exists. Each .app-nav-toggle pairs with the <nav
     class="app-nav"> immediately after it in the DOM (nextElementSibling)
     rather than an id, so this works unmodified even on a page with more
     than one .app-nav (app/roadmap-instance.html swaps between a generic
     and a project nav; whichever one is currently display:none stays
     unreachable either way, same as its dropdown menus already are). */
  initMobileNav() {
    const pairs = Array.from(document.querySelectorAll('.app-nav-toggle')).map((toggle) => {
      const nav = toggle.nextElementSibling;
      return (nav && nav.classList.contains('app-nav')) ? { toggle, nav } : null;
    }).filter(Boolean);
    if (!pairs.length) return;
    function closeAll() {
      pairs.forEach(({ toggle, nav }) => {
        nav.classList.remove('open');
        toggle.setAttribute('aria-expanded', 'false');
        // Reset any drilled-into submenu (Master Data/Admin — see the
        // drill-down rules in assets/app.css and initDropdownMenus()
        // above) so the drawer always reopens on the first level, not
        // wherever it was left. initDropdownMenus()'s own closeMenus()
        // doesn't run here: this toggle button isn't one of its
        // .menu-trigger elements, and its click handler's
        // stopPropagation() keeps that document-level listener from
        // ever seeing a tap on this button.
        nav.classList.remove('submenu-open');
        nav.querySelectorAll('.nav-menu.open').forEach((m) => {
          m.classList.remove('open');
          const t = m.querySelector('.menu-trigger');
          if (t) t.setAttribute('aria-expanded', 'false');
        });
      });
    }
    pairs.forEach(({ toggle, nav }) => {
      toggle.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = !nav.classList.contains('open');
        closeAll();
        if (willOpen) {
          // Measured, not the CSS fallback's hardcoded 58px — the header
          // can render taller than that (text wrapping, larger iOS
          // accessibility font sizes, etc.), which left part of the
          // drawer positioned under the header and swallowing taps.
          const header = toggle.closest('.app-header');
          if (header) nav.style.top = header.getBoundingClientRect().bottom + 'px';
        }
        nav.classList.toggle('open', willOpen);
        toggle.setAttribute('aria-expanded', String(willOpen));
      });
      // No close-on-link-tap handler here on purpose: every link in this
      // drawer navigates to another page, which unloads the document
      // anyway, so there's nothing to clean up — and hiding the nav
      // (display:none via the "open" class) synchronously inside the same
      // click that's activating an <a> turned out to suppress the
      // browser's own pending navigation on iOS Safari/Chrome (reported:
      // menu opens, options are visible, but tapping any of them does
      // nothing). closeAll() below only fires for taps OUTSIDE the nav.
    });
    document.addEventListener('click', (e) => {
      const openPair = pairs.find(({ nav }) => nav.classList.contains('open'));
      if (openPair && !openPair.nav.contains(e.target) && !openPair.toggle.contains(e.target)) closeAll();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeAll();
    });
  },

  /* Sets hrefs/visibility on the shared project-nav elements (same ids
     as project.html's #navProjectMenu/#navFinancingLink/#navDocsMenu/
     #navAnalysisMenu/#navHelpLink). `opts`:
       projectId, project (row, needs .name for the delete confirm),
       isOwner, isAssignedAdvisor, isAdmin, fsuEligible, canEditProposal.
     Safe to call even if some of these elements aren't present on the
     calling page (checks each one first) — every caller currently
     includes the full markup, but this keeps it from throwing if a page
     later trims it further. */
  wireProjectNav(opts) {
    const { projectId, project, isOwner, isAssignedAdvisor, isAdmin, fsuEligible, canEditProposal } = opts;
    const byId = (id) => document.getElementById(id);

    const helpLink = byId('navHelpLink');
    if (helpLink) helpLink.addEventListener('click', (e) => e.preventDefault());

    const financingLink = byId('navFinancingLink');
    if (financingLink) financingLink.href = `project-financing.html?id=${projectId}`;

    if (isOwner || isAssignedAdvisor) {
      const editLink = byId('navEditLink');
      if (editLink) {
        editLink.href = `new-project.html?id=${projectId}`;
        editLink.style.display = 'flex';
      }
      if (fsuEligible) {
        const fsuLink = byId('navFsuLink');
        if (fsuLink) {
          fsuLink.href = `fsu-scoring.html?id=${projectId}`;
          fsuLink.style.display = 'flex';
        }
      }
    }
    if (isOwner) {
      const assessLink = byId('navAssessLink');
      if (assessLink) {
        assessLink.href = `assessment.html?id=${projectId}`;
        assessLink.style.display = 'flex';
      }
    }
    if (isOwner || isAdmin) {
      const deleteLink = byId('navDeleteLink');
      if (deleteLink) {
        deleteLink.style.display = 'flex';
        deleteLink.addEventListener('click', async () => {
          const lang = this.currentLang();
          const msg = lang === 'es'
            ? `¿Está seguro que desea eliminar definitivamente el proyecto "${project.name}"? Esta acción no se puede deshacer — se borran también sus documentos y análisis.`
            : `Are you sure you want to permanently delete the project "${project.name}"? This can't be undone — its documents and analysis will be deleted too.`;
          if (!confirm(msg)) return;
          deleteLink.disabled = true;
          try {
            await this.deleteProject(projectId);
            location.href = 'dashboard.html';
          } catch (err) {
            alert(lang === 'es'
              ? `No se pudo eliminar el proyecto: ${err.message || err}`
              : `Couldn't delete the project: ${err.message || err}`);
            deleteLink.disabled = false;
          }
        });
      }
    }
    if (canEditProposal) {
      const proposalLink = byId('navDownloadProposalBtn');
      if (proposalLink) {
        proposalLink.href = `investment-proposal.html?id=${projectId}`;
        proposalLink.style.display = 'inline-flex';
      }
    }
    // Hide the Analysis dropdown entirely rather than leave it openable
    // with nothing inside, for a viewer who's neither the owner nor the
    // assigned advisor (both FSU Scoring and Self-Assessment stay hidden
    // for them).
    const analysisMenu = byId('navAnalysisMenu');
    if (analysisMenu) {
      const anyVisible = Array.from(analysisMenu.querySelectorAll('.menu-item'))
        .some((el) => el.style.display !== 'none');
      analysisMenu.style.display = anyVisible ? '' : 'none';
    }
  },

  /* ---------- Platform assistant (chat bot) ----------
     See api/_assistant.js. Read-only: answers how-to questions from the
     user manual and data questions through fixed queries that run with
     the user's own session, so RLS limits it to what they can already see. */

  /* messages: [{role:'user'|'assistant', content}], last one from the user.
     Returns { reply, toolsUsed }. */
  async askAssistant(messages) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in.');
    const res = await fetch(assistantUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ messages, lang: currentLang(), page: location.pathname }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Same diagnostic-logging pattern as requestAnalysis().
      console.error('[askAssistant] failed:', body.error, body.detail || '');
      throw new Error(body.error || 'Assistant request failed.');
    }
    return { reply: body.reply, toolsUsed: body.toolsUsed || [] };
  },

  /* Floating chat button + panel, added once per page by requireAuth().
     The conversation is kept in sessionStorage so it survives moving
     between pages in the same tab, and is cleared by "New chat" or when
     the tab closes. */
  mountAssistant() {
    if (this._assistantMounted || typeof document === 'undefined') return;
    this._assistantMounted = true;
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => this._buildAssistant());
    } else {
      this._buildAssistant();
    }
  },

  _buildAssistant() {
    const STORAGE_KEY = 'ina_assistant_history';
    const MAX_STORED = 30;
    const T = {
      open: { en: 'Assistant', es: 'Asistente' },
      title: { en: 'INA Assistant', es: 'Asistente INA' },
      subtitle: { en: 'Ask about the platform or your projects', es: 'Consultá sobre la plataforma o tus proyectos' },
      placeholder: { en: 'Type your question…', es: 'Escribí tu consulta…' },
      send: { en: 'Send', es: 'Enviar' },
      reset: { en: 'New chat', es: 'Nueva consulta' },
      close: { en: 'Close', es: 'Cerrar' },
      thinking: { en: 'Looking it up…', es: 'Consultando…' },
      error: { en: 'Sorry, something went wrong. Please try again.', es: 'Perdón, algo falló. Probá de nuevo.' },
      disclaimer: { en: 'Read-only. Answers are AI-generated — check important data in the platform.', es: 'Solo lectura. Las respuestas las genera una IA — verificá los datos importantes en la plataforma.' },
      welcome: {
        en: 'Hi! I can explain how to use the platform and answer questions about the projects, risks and financing Programs you have access to. For example:',
        es: '¡Hola! Puedo explicarte cómo usar la plataforma y responder preguntas sobre los proyectos, riesgos y programas de financiamiento a los que tenés acceso. Por ejemplo:',
      },
      examples: {
        en: ['How many projects are in each stage?', 'Which projects have high risks?', 'How do I create a roadmap for a project?'],
        es: ['¿Cuántos proyectos hay en cada etapa?', '¿Qué proyectos tienen riesgos altos?', '¿Cómo creo una hoja de ruta para un proyecto?'],
      },
    };
    const t = (key) => T[key][currentLang()] || T[key].es;
    const esc = (str) => String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    // Minimal markdown for the model's replies: escape everything first,
    // then allow **bold**, `code`, "- " lists and links — links only to
    // relative platform pages (e.g. project.html?id=…), never external.
    const inline = (line) => line
      .replace(/\[([^\]]+)\]\(([a-z0-9-]+\.html(?:\?[a-zA-Z0-9_=&;%.-]*)?)\)/g, '<a href="$2">$1</a>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
    const renderMarkdown = (text) => {
      const out = [];
      let list = null;
      let table = null;
      const flushTable = () => {
        if (!table) return;
        const [head, ...body] = table;
        out.push(`<div class="ina-assistant-table"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>`
          + `<tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
        table = null;
      };
      esc(text).split('\n').forEach((raw) => {
        const line = raw.trim();
        // Markdown tables ("| a | b |" rows; the "|---|---|" separator row
        // is dropped) — the model uses them for counts/comparisons.
        if (/^\|.*\|$/.test(line)) {
          if (list) { out.push(`</${list.tag}>`); list = null; }
          const cells = line.slice(1, -1).split('|').map((c) => c.trim());
          if (cells.every((c) => /^:?-{2,}:?$/.test(c))) return;
          (table = table || []).push(cells);
          return;
        }
        flushTable();
        const item = /^([-*•]|\d+[.)])\s+(.*)$/.exec(line);
        if (item) {
          const tag = /^\d/.test(item[1]) ? 'ol' : 'ul';
          if (!list || list.tag !== tag) {
            if (list) out.push(`</${list.tag}>`);
            list = { tag };
            out.push(`<${tag}>`);
          }
          out.push(`<li>${inline(item[2])}</li>`);
          return;
        }
        if (list) { out.push(`</${list.tag}>`); list = null; }
        if (!line) return;
        const heading = /^#{1,4}\s+(.*)$/.exec(line);
        out.push(heading ? `<p><strong>${inline(heading[1])}</strong></p>` : `<p>${inline(line)}</p>`);
      });
      if (list) out.push(`</${list.tag}>`);
      flushTable();
      return out.join('');
    };

    let history = [];
    try { history = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || '[]'); } catch (e) { history = []; }
    if (!Array.isArray(history)) history = [];
    const save = () => {
      try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(history.slice(-MAX_STORED))); } catch (e) { /* private mode */ }
    };

    const root = document.createElement('div');
    root.className = 'ina-assistant';
    root.innerHTML = `
      <button type="button" class="ina-assistant-fab" aria-expanded="false">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 5h16v11H9l-5 4V5z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M8 9.5h8M8 12.5h5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        <span class="ina-assistant-fab-label"></span>
      </button>
      <div class="ina-assistant-panel" role="dialog" aria-modal="false" hidden>
        <header class="ina-assistant-head">
          <div><strong class="ina-assistant-title"></strong><span class="ina-assistant-sub"></span></div>
          <div class="ina-assistant-head-actions">
            <button type="button" class="ina-assistant-reset"></button>
            <button type="button" class="ina-assistant-close">&times;</button>
          </div>
        </header>
        <div class="ina-assistant-log" aria-live="polite"></div>
        <form class="ina-assistant-form">
          <textarea rows="1" maxlength="2000" required></textarea>
          <button type="submit" class="ina-assistant-send"></button>
        </form>
        <p class="ina-assistant-disclaimer"></p>
      </div>`;
    document.body.appendChild(root);

    const fab = root.querySelector('.ina-assistant-fab');
    const panel = root.querySelector('.ina-assistant-panel');
    const log = root.querySelector('.ina-assistant-log');
    const form = root.querySelector('.ina-assistant-form');
    const input = form.querySelector('textarea');
    const sendBtn = root.querySelector('.ina-assistant-send');
    let busy = false;

    const applyLabels = () => {
      root.querySelector('.ina-assistant-fab-label').textContent = t('open');
      fab.setAttribute('aria-label', t('title'));
      panel.setAttribute('aria-label', t('title'));
      root.querySelector('.ina-assistant-title').textContent = t('title');
      root.querySelector('.ina-assistant-sub').textContent = t('subtitle');
      root.querySelector('.ina-assistant-reset').textContent = t('reset');
      root.querySelector('.ina-assistant-close').setAttribute('aria-label', t('close'));
      input.placeholder = t('placeholder');
      sendBtn.textContent = t('send');
      root.querySelector('.ina-assistant-disclaimer').textContent = t('disclaimer');
    };

    const renderLog = (pending) => {
      if (!history.length) {
        log.innerHTML = `<div class="ina-assistant-msg bot"><p>${esc(t('welcome'))}</p></div>
          <div class="ina-assistant-examples">${T.examples[currentLang()].map((q) => `<button type="button">${esc(q)}</button>`).join('')}</div>`;
      } else {
        log.innerHTML = history.map((m) => (m.role === 'user'
          ? `<div class="ina-assistant-msg user"><p>${esc(m.content)}</p></div>`
          : `<div class="ina-assistant-msg bot${m.error ? ' error' : ''}">${renderMarkdown(m.content)}</div>`)).join('')
          + (pending ? `<div class="ina-assistant-msg bot pending"><p>${esc(t('thinking'))}</p></div>` : '');
      }
      log.scrollTop = log.scrollHeight;
    };

    const setOpen = (open) => {
      panel.hidden = !open;
      fab.setAttribute('aria-expanded', String(open));
      root.classList.toggle('is-open', open);
      if (open) {
        renderLog(busy);
        input.focus();
      }
    };

    const ask = async (question) => {
      const q = String(question || '').trim();
      if (!q || busy) return;
      busy = true;
      sendBtn.disabled = true;
      history.push({ role: 'user', content: q });
      save();
      renderLog(true);
      try {
        const payload = history.filter((m) => !m.error).map((m) => ({ role: m.role, content: m.content }));
        const { reply } = await this.askAssistant(payload);
        history.push({ role: 'assistant', content: reply });
      } catch (e) {
        history.push({ role: 'assistant', content: t('error'), error: true });
      }
      save();
      busy = false;
      sendBtn.disabled = false;
      renderLog(false);
    };

    fab.addEventListener('click', () => setOpen(panel.hidden));
    root.querySelector('.ina-assistant-close').addEventListener('click', () => setOpen(false));
    root.querySelector('.ina-assistant-reset').addEventListener('click', () => {
      if (busy) return;
      history = [];
      save();
      renderLog(false);
      input.focus();
    });
    log.addEventListener('click', (e) => {
      const example = e.target.closest('.ina-assistant-examples button');
      if (example) ask(example.textContent);
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const q = input.value;
      input.value = '';
      input.style.height = '';
      ask(q);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
    input.addEventListener('input', () => {
      input.style.height = '';
      input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !panel.hidden) setOpen(false);
    });
    // The EN/ES switch (assets/i18n.js) relabels the page in place without
    // a reload, so follow it here too.
    document.querySelectorAll('.lang-btn').forEach((b) => b.addEventListener('click', () => {
      setTimeout(() => { applyLabels(); if (!panel.hidden) renderLog(busy); }, 0);
    }));

    applyLabels();
  },
};

window.INAPlatform = INAPlatform;
window.supabaseClient = supabaseClient;

/* Header profile menu (Pablo, nov 2026): the avatar/name opens a small
   dropdown with "My profile" and "Sign out", replacing the separate Sign
   out button in the header. Wired here, once, for every app page — the
   pages' own signOutBtn click handlers stay as they were. Deliberately
   not a .menu/.menu-trigger pair: pages that run initDropdownMenus() on
   document.body would wire it a second time and cancel each toggle. */
(function () {
  function initUserMenu() {
    document.querySelectorAll('.user-menu').forEach((menu) => {
      const trigger = menu.querySelector('.user-menu-trigger');
      if (!trigger) return;
      const setOpen = (open) => {
        menu.classList.toggle('open', open);
        trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
      };
      trigger.addEventListener('click', () => setOpen(!menu.classList.contains('open')));
      // Capture phase, so it still closes when another menu's trigger
      // (which stopPropagation()s) is clicked.
      document.addEventListener('click', (e) => { if (!menu.contains(e.target)) setOpen(false); }, true);
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setOpen(false); });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initUserMenu);
  else initUserMenu();
})();

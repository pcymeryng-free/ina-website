/**
 * Shared vertical context for the AI agents (not an endpoint — the leading
 * underscore keeps Vercel from exposing it as a function, same as
 * api/_assistant-manual.js).
 *
 * Every INA project is digital infrastructure. projects.project_type says
 * WHAT technology is deployed; projects.verticals (migration_v86) says WHICH
 * SECTOR it serves — mining, oil_gas, agro. A private LTE network in a mine
 * is project_type 'private_network' + vertical 'mining'.
 *
 * The labels and the relevance matrix duplicate VERTICALS /
 * VERTICAL_TYPE_RELEVANCE in assets/platform.js (api/ can't import that
 * browser file) — keep both in sync. Source for the matrix and the
 * per-vertical notes: INA's survey "Infraestructura digital por vertical"
 * (INA_Verticales_Tipos_de_Proyecto.pdf, nov 2026).
 */

const VERTICAL_LABELS = {
  mining: 'Mining',
  oil_gas: 'Oil & Gas',
  agro: 'Agriculture (agro)',
};

const RELEVANCE_WORD = { 3: 'high', 2: 'medium', 1: 'low' };

const VERTICAL_TYPE_RELEVANCE = {
  mining: {
    private_network: 3, satellite_constellation: 3, fiber_backbone_last_mile: 2, ai_datacenter: 2,
    passive_infrastructure: 2, fixed_wireless_access: 1, wholesale_neutral_network: 1,
  },
  oil_gas: {
    private_network: 3, satellite_constellation: 3, fiber_backbone_last_mile: 3, ai_datacenter: 2,
    passive_infrastructure: 2, fixed_wireless_access: 1, wholesale_neutral_network: 1, submarine_cable: 1,
  },
  agro: {
    satellite_constellation: 3, fiber_backbone_last_mile: 3, fixed_wireless_access: 3, wholesale_neutral_network: 3,
    private_network: 2, passive_infrastructure: 2, ai_datacenter: 1,
  },
};

// What digital infrastructure typically looks like in each vertical, from
// the survey's documented cases — model context, English only.
const VERTICAL_NOTES = {
  mining: 'Digital infrastructure for mining operations. Typical stack: private LTE/5G inside the mine perimeter (autonomous haulage, sensors, remote operation, safety), multi-orbit satellite (LEO + GEO) for exploration fronts, camps and isolated high-altitude sites where fiber or microwave towers are often unviable by cost or civil-works time, edge computing near the pit, and supply-chain traceability for critical minerals (lithium, copper). The sponsor is usually the mining company itself; remote Andean/Puna sites, provincial jurisdiction and community relations shape permitting and risk.',
  oil_gas: 'Digital infrastructure for oil & gas operations (e.g. Vaca Muerta). Typical stack: fiber backbone between field nodes and along pipelines (often with fiber-based monitoring), private LTE for SCADA/telemetry/IoT in the fields, satellite for isolated wells and as backup, and edge processing for latency-sensitive safety functions. The sponsor is usually the operator or a midstream company; offtake is the operator\'s own operational use or long-term capacity contracts.',
  agro: 'Digital infrastructure for agriculture and rural producers. Typical stack: rural fiber/last mile (e.g. via the national fiber network), fixed wireless access, neutral wholesale networks, LEO satellite, and low-power IoT (LoRaWAN, satellite IoT) for sensors and machinery telemetry. Sponsors are often cooperatives, municipalities, provinces or ISPs; multilateral rural-connectivity loans (IDB, CAF) are relevant precedents, and Universal Service Funds can apply where households/communities benefit.',
};

const PRIVATE_NETWORK_NOTE = 'Project type "private_network" = a private LTE/5G network inside a company\'s own operational perimeter (mine, oilfield, plant, port, farm). In Argentina it falls under the SPIBA regime (ENACOM Res. 1111/2025, 2.3–2.4 GHz band): the license holder is the operating company, ICT service providers may not use that band, and the Universal Service Fund (FSU) is not an applicable financing source for it.';

function projectVerticals(project) {
  return Array.isArray(project && project.verticals) ? project.verticals.filter((v) => VERTICAL_LABELS[v]) : [];
}

/* Plain "Mining, Oil & Gas" — '' when the project has no vertical. */
function verticalsText(project) {
  return projectVerticals(project).map((v) => VERTICAL_LABELS[v]).join(', ');
}

/* A block to append to the project text each agent sends the model:
   the verticals, how relevant this project type is for each (per INA's
   survey), what the vertical's infrastructure typically looks like, and the
   private-network regulatory note when applicable. '' when there's nothing
   to add (no verticals and not a private network) so prompts for ordinary
   projects stay exactly as before. */
function verticalContextBlock(project) {
  const verticals = projectVerticals(project);
  const type = project && project.project_type;
  const lines = [];
  if (verticals.length) {
    lines.push(`VERTICAL(S) — the sector(s) this digital infrastructure serves: ${verticals.map((v) => VERTICAL_LABELS[v]).join(', ')}`);
    verticals.forEach((v) => {
      const level = VERTICAL_TYPE_RELEVANCE[v][type];
      const rel = level
        ? `INA rates the "${type}" project type as ${RELEVANCE_WORD[level]} relevance for this vertical.`
        : `"${type}" is not among the project types INA's survey identified as typical for this vertical — check the fit.`;
      lines.push(`- ${VERTICAL_LABELS[v]}: ${rel} ${VERTICAL_NOTES[v]}`);
    });
    lines.push('Use this sector context to interpret the project (sponsor profile, demand/offtake, risks, financing fit), but base every judgement on evidence this specific project actually provides.');
  }
  if (type === 'private_network') lines.push(PRIVATE_NETWORK_NOTE);
  return lines.length ? `\n\n${lines.join('\n')}` : '';
}

module.exports = {
  VERTICAL_LABELS,
  VERTICAL_TYPE_RELEVANCE,
  projectVerticals,
  verticalsText,
  verticalContextBlock,
};

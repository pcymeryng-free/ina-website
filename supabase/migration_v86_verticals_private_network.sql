-- ============================================================================
-- INA Platform — Migration v86: verticales + tipo "Red privada LTE/5G"
--
-- QUÉ AGREGA
-- Todos los proyectos de INA son de infraestructura digital. Hasta ahora el
-- único eje era el TIPO de proyecto (qué tecnología se despliega: fibra,
-- satelital, datacenter…). Se suma un segundo eje, la VERTICAL: para qué
-- sector se construye esa infraestructura (minería, Oil & Gas, agro). Una
-- red LTE privada en una mina es tipo 'private_network' y vertical
-- 'mining'. Ver el relevamiento "Infraestructura digital por vertical"
-- (INA_Verticales_Tipos_de_Proyecto.pdf, nov 2026) y VERTICALS /
-- VERTICAL_TYPE_RELEVANCE en assets/platform.js.
--
-- 1. projects.verticals text[] — cero, una o varias verticales (un
--    corredor de fibra puede servir a minería y a agro a la vez). Vacío =
--    proyecto sin vertical específica (conectividad general), que es lo que
--    quedan todos los proyectos existentes.
-- 2. programs.verticals text[] — verticales a las que apunta un Programa de
--    financiamiento. Vacío = cualquier vertical (mismo criterio que
--    programs.types). Lo usa api/recommend-financing.js para el matcheo.
-- 3. Nuevo project_type 'private_network' (Red privada LTE/5G) — redes
--    privadas dentro del perímetro operativo de minas, yacimientos, plantas
--    o puertos (régimen SPIBA, Res. ENACOM 1111/2025, banda 2,3–2,4 GHz).
--    Es el tipo más relevante para minería y Oil & Gas según el
--    relevamiento. Mismo patrón que migration_v32 (ensancha los dos CHECK
--    existentes) y su 9ª dimensión vive en assets/platform.js.
--
-- QUÉ NO CAMBIA
-- Ningún proyecto ni programa existente cambia: verticals arranca vacío.
-- No hay políticas RLS nuevas — las columnas nuevas quedan cubiertas por
-- las políticas existentes de projects y programs.
--
-- CÓMO USAR
-- Ejecutar UNA vez en Supabase: Dashboard → SQL Editor → New query →
-- pegar todo este archivo → Run. Es seguro correrlo más de una vez.
-- ============================================================================

-- 1. project_type: + private_network ------------------------------------------
alter table public.projects
  drop constraint if exists projects_project_type_check;

alter table public.projects
  add constraint projects_project_type_check check (project_type in (
    'submarine_cable',
    'fiber_backbone_last_mile',
    'fixed_wireless_access',
    'wholesale_neutral_network',
    'ai_datacenter',
    'satellite_constellation',
    'early_warning_system',
    'passive_infrastructure',
    'private_network',
    'other'
  ));

alter table public.programs
  drop constraint if exists programs_types_check;

alter table public.programs
  add constraint programs_types_check check (types <@ array[
    'submarine_cable',
    'fiber_backbone_last_mile',
    'fixed_wireless_access',
    'wholesale_neutral_network',
    'ai_datacenter',
    'satellite_constellation',
    'early_warning_system',
    'passive_infrastructure',
    'private_network',
    'other'
  ]::text[]);

-- 2. verticals ------------------------------------------------------------------
alter table public.projects
  add column if not exists verticals text[] not null default '{}';

alter table public.projects
  drop constraint if exists projects_verticals_check;

alter table public.projects
  add constraint projects_verticals_check check (verticals <@ array[
    'mining',
    'oil_gas',
    'agro'
  ]::text[]);

comment on column public.projects.verticals is
  'Verticales/sectores a los que sirve la infraestructura digital del proyecto (mining, oil_gas, agro). Vacío = sin vertical específica. Ver VERTICALS en assets/platform.js y migration_v86.';

create index if not exists projects_verticals_idx on public.projects using gin (verticals);

alter table public.programs
  add column if not exists verticals text[] not null default '{}';

alter table public.programs
  drop constraint if exists programs_verticals_check;

alter table public.programs
  add constraint programs_verticals_check check (verticals <@ array[
    'mining',
    'oil_gas',
    'agro'
  ]::text[]);

comment on column public.programs.verticals is
  'Verticales a las que apunta el Programa (mining, oil_gas, agro). Vacío = cualquier vertical, mismo criterio que programs.types. Ver migration_v86.';

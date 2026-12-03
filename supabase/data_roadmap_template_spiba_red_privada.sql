-- ============================================================================
-- Roadmap Template: "Red privada LTE/5G — Autorización SPIBA (Res. ENACOM 1111/2025)"
--
-- QUÉ CARGA ESTE SCRIPT
-- Un roadmap_template REUTILIZABLE con los pasos para obtener y mantener
-- una autorización de Sistema Privado Inalámbrico de Banda Ancha (SPIBA)
-- en la banda de 2300–2400 MHz, para proyectos de tipo 'private_network'
-- (red LTE/5G privada dentro del perímetro operativo de una mina,
-- yacimiento, planta o puerto — ver migration_v86_verticals_private_network.sql
-- y el relevamiento INA_Verticales_Tipos_de_Proyecto.pdf). Solo crea el
-- template: no lo instancia sobre ningún proyecto. Se instancia desde la
-- sección "Roadmaps" de un proyecto de tipo Red Privada LTE/5G.
--
-- FUENTES
-- - Resolución ENACOM 1111/2025 (RESOL-2025-1111-APN-ENACOM#JGM), BO
--   25/08/2025, vigente desde los 60 días corridos de su publicación
--   (art. 12): https://www.boletinoficial.gob.ar/detalleAviso/primera/330278/20250825
-- - Marval O'Farrell Mairal, "Sistemas privados inalámbricos de banda
--   ancha" (23/09/2025) — interpretación de la firma sobre el Anexo III:
--   https://www.marval.com/Publicacion/sistemas-privados-inalambricos-de-banda-ancha-17319
--
-- LIMITACIÓN IMPORTANTE
-- Los Anexos I (requerimientos técnicos), II (disposición de canales) y III
-- (procedimiento de solicitud y asignación de canales) NO se pudieron leer:
-- se publican aparte en la edición web del BORA. Lo que se cita por
-- artículo sale del texto de la resolución; lo que viene del resumen de
-- Marval o que depende de los anexos está marcado "(a verificar en el
-- Anexo …)" en cada paso. Revisar esos pasos contra los anexos antes de
-- usar el roadmap con un cliente.
--
-- DECISIONES
-- - project_type = 'private_network': el template solo aparece en
--   proyectos de ese tipo (INAPlatform.roadmapTemplatesForProjectType()).
-- - allowed_entity_type = null: la autorización la tramita la empresa
--   operadora (minera, petrolera, logística), que en la lista de tipos de
--   entidad es "other", pero en la práctica muchas veces lo conduce un
--   integrador — no se restringe.
-- - Sin RACI: los responsables quedan en entity_name / involved_entities,
--   igual que los otros templates cargados por SQL; la matriz RACI se
--   puede completar desde app/new-roadmap-template.html.
--
-- CÓMO USAR
-- 1. EDITAR el email si el dueño del template no es 'pcymeryng@gmail.com'
--    (tiene que ser advisor/admin para verlo en roadmap-templates.html;
--    desde el SQL Editor corre igual porque no pasa por RLS).
-- 2. Ejecutar el script completo. Es seguro correrlo más de una vez: si ya
--    existe un template con este nombre, no inserta nada. Al final corre
--    un SELECT de verificación.
-- ============================================================================

with new_template as (
  insert into public.roadmap_templates (user_id, project_type, name, description, allowed_entity_type)
  select
    (select id from public.profiles where email = 'pcymeryng@gmail.com'),
    'private_network',
    'Red privada LTE/5G — Autorización SPIBA (Res. ENACOM 1111/2025)',
    'Checklist para obtener, desplegar y mantener una red privada LTE/5G bajo el régimen de Sistemas Privados Inalámbricos de Banda Ancha (SPIBA) en la banda de 2300–2400 MHz (Banda 40 3GPP, TDD), pensado para redes dentro del perímetro operativo de minas, yacimientos de Oil & Gas, plantas o puertos. El SPIBA es de uso privado del titular: queda expresamente prohibido usarlo para prestar Servicios de TIC de cualquier índole (art. 3). La asignación de canales dura 10 años (art. 9). Fuentes: Res. ENACOM 1111/2025 (BO 25/08/2025) y resumen de Marval O''Farrell Mairal; los pasos que dependen de los Anexos I–III están marcados para verificar.',
    null
  where not exists (
    select 1 from public.roadmap_templates
    where name = 'Red privada LTE/5G — Autorización SPIBA (Res. ENACOM 1111/2025)'
  )
  returning id
),
step_data (step_order, title, description, entity_name, entity_type, involved_entities, expected_result) as (
  values
    (
      0,
      'Definición del caso de uso, perímetro operativo y titular',
      'Definir para qué se usa la red (SCADA, telemetría/IoT, flota autónoma, voz/datos operativos, seguridad), el perímetro operativo a cubrir (mina, yacimiento, planta, puerto) y quién será el titular de la autorización. El SPIBA es de uso privado del titular como complemento de su actividad: la norma prohíbe expresamente usar estos sistemas o sus frecuencias para prestar Servicios de TIC de cualquier índole (Res. 1111/2025, art. 3), por lo que la red no puede dar servicio a terceros abonados. Los sujetos habilitados y los requisitos del titular no surgen del articulado (a verificar en el Anexo III).',
      'Empresa operadora (titular de la red)',
      'private',
      array['Integrador / proveedor de la red privada', 'Asesor regulatorio']::text[],
      'Documento de alcance aprobado por la empresa operadora: casos de uso, perímetro operativo (con su delimitación geográfica), titular de la autorización y confirmación de que la red no prestará servicios TIC a terceros.'
    ),
    (
      1,
      'Elección de modalidad (SPIBA General o Interior) y canales',
      'Determinar si corresponde la modalidad SPIBA General o SPIBA Interior y cuántos canales de la banda 2300–2400 MHz se necesitan, según la disposición de canales del Anexo II (art. 5). La modalidad cambia el procedimiento y los costos: arancel de asignación de U$S 2.500 por canal por año (General) o U$S 500 por canal por año (Interior), pagadero en pesos al tipo de cambio vendedor billete del Banco Nación del día anterior a la factura (art. 8); y derechos radioeléctricos mensuales de 100 U.T.R. (General) o 50 U.T.R. (Interior) por estación y por canal (art. 7, punto 1.28 del Régimen de Derechos y Aranceles Radioeléctricos). El criterio para encuadrar un proyecto en General o Interior no surge del articulado (a verificar en el Anexo III).',
      'Empresa operadora (titular de la red)',
      'private',
      array['Integrador / proveedor de la red privada', 'ENACOM — Dirección Nacional de Ingeniería del Espectro Radioeléctrico y Servicios de TIC (DNIERYSTIYC)']::text[],
      'Modalidad definida (General o Interior), cantidad de canales y estaciones base estimadas, y costo anual de espectro calculado (aranceles de asignación + derechos radioeléctricos) e incorporado al modelo financiero del proyecto.'
    ),
    (
      2,
      'Diseño técnico de la red y selección de equipamiento',
      'Diseñar la red radio (ubicación y características de las estaciones base, cobertura y capacidad en todo el perímetro, backhaul por fibra o microondas, respaldo satelital para zonas aisladas) cumpliendo los requerimientos técnicos aplicables a los SPIBA del Anexo I (art. 4). Seleccionar equipamiento IMT Banda 40 (TDD): los modelos de equipo deben estar inscriptos en los registros correspondientes del ENACOM (art. 11). Límites de potencia, coordinación y protección frente a otros usuarios: a verificar en los Anexos I y II.',
      'Integrador / proveedor de la red privada',
      'private',
      array['Empresa operadora (titular de la red)', 'Fabricante de equipamiento']::text[],
      'Proyecto técnico de la red (estaciones base, cobertura del perímetro, backhaul y respaldo) conforme al Anexo I, con todos los modelos de equipo verificados como inscriptos en los registros del ENACOM.'
    ),
    (
      3,
      'Presentación de la solicitud de asignación de canales',
      'Presentar ante el ENACOM la solicitud de asignación de canales según el "Procedimiento para la Solicitud y Asignación de Canales del SPIBA" (Anexo III, art. 6). Según Marval, la documentación incluye los datos del solicitante, la descripción del área de operación, el equipamiento a utilizar y las características técnicas de las estaciones base. Canal de presentación (TAD u otro), formularios y firma profesional: a verificar en el Anexo III.',
      'Empresa operadora (titular de la red)',
      'private',
      array['Integrador / proveedor de la red privada', 'ENACOM — Dirección Nacional de Ingeniería del Espectro Radioeléctrico y Servicios de TIC (DNIERYSTIYC)']::text[],
      'Solicitud presentada ante el ENACOM con número de expediente, con la documentación del Anexo III completa (datos del solicitante, área de operación, equipamiento y estaciones base).'
    ),
    (
      4,
      'Evaluación de la solicitud y asignación de canales por el ENACOM',
      'El ENACOM evalúa la solicitud. Según Marval: en SPIBA General, la solicitud se publica en el Boletín Oficial y en el sitio del ENACOM y se abre un plazo de 30 días corridos para que terceros manifiesten interés; si la demanda no supera los canales disponibles se otorga la autorización, y si la supera se convoca a subasta y se adjudica a la mejor oferta económica. En SPIBA Interior los canales se asignan a demanda, previa verificación de la documentación. Los detalles del procedimiento están en el Anexo III (a verificar).',
      'ENACOM',
      'public',
      array['ENACOM — Dirección Nacional de Ingeniería del Espectro Radioeléctrico y Servicios de TIC (DNIERYSTIYC)', 'Empresa operadora (titular de la red)']::text[],
      'Resolución favorable del ENACOM sobre la asignación de canales (o, en SPIBA General con más interesados que canales, resultado de la subasta), con los canales asignados identificados.'
    ),
    (
      5,
      'Pago del arancel y otorgamiento de la autorización',
      'Pagar el arancel de asignación de canales del primer año (art. 8: U$S 2.500 por canal/año en General, U$S 500 por canal/año en Interior, en pesos al tipo de cambio BNA vendedor billete del día anterior a la factura). Según Marval, en SPIBA Interior el pago debe hacerse dentro de los 30 días corridos de recibida la comunicación del ENACOM (a verificar en el Anexo III). La asignación de canales tiene una vigencia de 10 años desde el otorgamiento de la autorización (art. 9).',
      'Empresa operadora (titular de la red)',
      'private',
      array['ENACOM']::text[],
      'Arancel pagado y autorización SPIBA otorgada a nombre de la empresa operadora, con fecha de otorgamiento registrada (inicio del plazo de 10 años) y vencimiento agendado.'
    ),
    (
      6,
      'Despliegue, puesta en servicio e integración operativa',
      'Instalar las estaciones base y el core, poner la red en servicio solo con los canales y equipos autorizados, e integrarla con los sistemas operativos (SCADA, telemetría/IoT, flota autónoma, sistemas de seguridad), con ciberseguridad y modelo de operación y mantenimiento definidos. Desde la puesta en operación corren los derechos radioeléctricos mensuales del art. 7 (100 U.T.R. General / 50 U.T.R. Interior, por estación y por canal). Obligaciones de reporte o inspección durante la operación: a verificar en los Anexos y en el Reglamento General de Espectro (Res. ENACOM 682/23).',
      'Integrador / proveedor de la red privada',
      'private',
      array['Empresa operadora (titular de la red)', 'Fabricante de equipamiento']::text[],
      'Red operativa en todo el perímetro, integrada con los sistemas operativos, con acta de puesta en servicio, plan de O&M vigente y derechos radioeléctricos al día.'
    ),
    (
      7,
      'Operación, pagos anuales y renovación de la asignación',
      'Mantener al día el arancel anual de asignación (art. 8) y los derechos radioeléctricos mensuales (art. 7), y registrar cualquier cambio de estaciones o equipamiento. Para renovar la asignación al cabo de los 10 años: solicitarla con al menos 6 meses de anticipación al vencimiento, presentar la documentación del Anexo III actualizada solo en lo que haya cambiado y tener pagado el arancel del año en curso; el ENACOM analiza la factibilidad según la ocupación del espectro, la demanda y la planificación, conforme al Reglamento General de Administración, Gestión y Control del Espectro (Anexo I de la Res. ENACOM 682/23) (art. 10). Transferencia de la autorización: no regulada en el articulado (a verificar).',
      'Empresa operadora (titular de la red)',
      'private',
      array['ENACOM']::text[],
      'Aranceles y derechos pagados en término cada año, y solicitud de renovación presentada al menos 6 meses antes del vencimiento de los 10 años, con la documentación actualizada.'
    )
)
insert into public.roadmap_template_steps (
  template_id, step_order, title, description, entity_name, entity_type, required, expected_result, involved_entities
)
select nt.id, sd.step_order, sd.title, sd.description, sd.entity_name, sd.entity_type, true, sd.expected_result, sd.involved_entities
from new_template nt cross join step_data sd;

-- ============================================================================
-- Verificación
-- ============================================================================
select
  rt.name as template_name,
  rt.project_type,
  rts.step_order,
  rts.title as step_title,
  rts.entity_name as step_responsible,
  rts.involved_entities
from public.roadmap_templates rt
join public.roadmap_template_steps rts on rts.template_id = rt.id
where rt.name = 'Red privada LTE/5G — Autorización SPIBA (Res. ENACOM 1111/2025)'
order by rts.step_order;

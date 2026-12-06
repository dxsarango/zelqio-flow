# Activación de Zelqio · Automatic desde el Composer — diagnóstico y corrección

Fecha: 2026-12-05 · Paseo 0.19.1 · Base: `main` en `9bbc810`.

## Incidencia

Una conversación creada con Automatic activado en el Composer (modelo elegido: Claude Sonnet 5.5) terminó en DeepSeek V4.1 Flash Free sin herramientas de coordinación. Después de un turno, `zelqio_authority` informaba `unverified / lease_expired`.

## Recorrido real (Paseo 0.19.1, daemon aislado)

Orden de hooks verificado en el SDK y en el daemon: `agent.create.before` (espera) → `agent.open.before` (espera, `reason: "create"`) → `agent.create.after` (no espera) → `agent.turn.before` (no espera). Las herramientas se ofrecen en `open.before` a partir de la metadata del Composer, no de que exista un run.

El run **sí existía**: `adopt` se completó (historial `started: adopted` → `reconciled: session bound` → `delivered`). El `catch(() => undefined)` no ocultó un fallo en este caso, pero habría ocultado cualquiera.

## Causas encontradas

| # | Causa | Evidencia |
|---|-------|-----------|
| 1 | El enrutado de una raíz nativa usaba el rol `developer` (candidatos de implementación gratuitos), no `orchestrator`. | `automaticRouting` con `roleId = "developer"` y el hook sin otro rol. |
| 2 | El daemon del propietario tiene `agents.providers.opencode.paseoTools.enabled = false`. Con esa política `attachLaunchPaseoTools` no entrega herramientas (ni las de plugin) a ese proveedor, y el puente de OpenCode responde «Paseo tools are disabled for this session». Zelqio enrutó una raíz coordinadora a un proveedor que no puede coordinar. | `server/agent/agent-manager.js` (`useNativeTools`, `getPluginTools`), `opencode/bridge.js` y la configuración del daemon. |
| 3 | Un run adoptado se entrega al quedar el agente inactivo: el primer turno terminaba el run y el siguiente turno de la misma conversación no tenía run, lease ni herramientas útiles. Un run terminal no se reabre. | Historial `delivered` a los 5 min; `authority` → `lease_expired`. |
| 4 | El indicador del Composer depende de `zelqio.run` en la metadata; una raíz adoptada nunca la recibía y el composer del agente no expone su id. | Línea base D8: la metadata no tenía `zelqio.run`. |
| 5 | `modeId` y `providerOptions` se descartaban al cambiar de proveedor; en un relevo (handoff) el reemplazo nunca heredaba permisos. | `automatic-routing.ts` y `run-manager.ts#launch`. |

## Corrección

- Una creación nativa Automatic se enruta como `orchestrator` (preferencias del propietario, sin modelos fijados en el código) y solo sobre proveedores cuya política de herramientas del daemon (`paseo.config.get()`, solo lectura) permite `zelqio_delegate`. Si no se puede leer la política se enruta igual y la nota dice `tools: unverified`; si ninguno puede coordinar, `unrouted / no_coordination_tools` y la petición queda como estaba. Zelqio no cambia la configuración del daemon.
- Cada turno de una raíz Automatic que terminó bien es un run nuevo (lease, época 1), creado en `agent.turn.before` o, sin carrera, antes de ejecutar cualquier herramienta de coordinación. Un run `delivered` no se reabre; uno `failed`, `cancelled` o tomado por una persona no se sustituye.
- Tras adoptar se vincula la sesión del proveedor y se sella `zelqio.run` en el agente (`agents.ref(id).setMetadata`), que es la identidad que ya lee el indicador.
- Un fallo de adopción, vinculación o sello deja una línea acotada y saneada en el log del plugin.
- Permisos: `server/permission-continuity.ts` define clases de equivalencia documentadas (plan, preguntar, aceptar ediciones, revisor automático). Solo se traslada un modo a otro proveedor dentro de una clase y si el destino lo ofrece. Los modos sin equivalencia o no supervisados (`bypassPermissions`, `full-access`) nunca se trasladan y el destino conserva su valor restrictivo. Se aplica en la creación Automatic y en el relevo (`handoff.fromMode`).

## Validación

- Línea base (código de `main` + escenarios nuevos), daemon 0.19.1 aislado, proveedores sintéticos: D8 falla (la raíz adoptada no recibe `zelqio.run`) y D9 falla (se elige `fixture-a` con herramientas desactivadas).
- Con la corrección: D8 y D9 pasan (`poc/e2e/delegation.mjs`). D8: raíz con run y lease propios, seis herramientas, `authoritative` en dos turnos con runs distintos, una delegación por run, run entregado sin reabrir y sello actualizado. D9: ruta a otro proveedor con las herramientas expuestas.
- `poc/e2e/run.mjs S5` (adopción nativa y relevo) pasa.
- Pruebas unitarias nuevas: enrutado como coordinador, política de herramientas, equivalencia de permisos, adopción por turno, relevo con permisos, preparación previa de las herramientas.

Limitaciones: los proveedores del arnés son sintéticos; no se validó con Claude, Codex u OpenCode reales ni con el Composer en pantalla. D1–D7 de `delegation.mjs` ya fallaban en `main` (`not_a_git_checkout`: el arnés trabaja en un directorio sin repositorio) y no se tocaron. Falta la revisión independiente de Codex de los cambios de autoridad y permisos: requiere una raíz con autoridad confirmada.

## Visibilidad en el Composer (investigación)

`addComposerItem` coloca el control donde decide Paseo; en una conversación existente lo agrupa en el modal Features y el SDK 0.19.1 no ofrece un parámetro de prioridad ni de fila. El SDK sí ofrece `addComposerPill({ id, workspaceId, agentId, button })`, un botón por agente con `kind: "popover"` y contenido que recibe `agentId` (identidad fiable del agente). No se ha comprobado visualmente que la pill ocupe la fila principal ni que un plugin pueda registrarla para cada agente sin enumerarlos; por eso no se ha cambiado la interfaz. Propuesta upstream: permitir que `addComposerItem` declare `placement: "primary"` y exponer `agent.id` en `PluginComposer.agent`.

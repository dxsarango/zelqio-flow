# Activación de Zelqio · Automatic desde el Composer — diagnóstico y corrección

Fecha: 2026-12-05 · Base de Paseo: 0.19.2 (diagnóstico original en 0.19.1) · Rama `fix/automatic-root-activation` (PR 183).

## Incidencia

Una conversación creada con Automatic activado en el Composer (modelo elegido: Claude Sonnet 5.5) terminó en DeepSeek V4.1 Flash Free sin herramientas de coordinación. Después de un turno, `zelqio_authority` informaba `unverified / lease_expired`.

## Causas encontradas (recorrido real, Paseo 0.19.1, daemon aislado)

Orden de hooks verificado en el SDK y en el daemon: `agent.create.before` (espera) → `agent.open.before` (espera) → `agent.create.after` (no espera) → `agent.turn.before` (no espera). Las herramientas se ofrecen en `open.before` a partir de la metadata del Composer, no de que exista un run. El run sí existía; `adopt` terminó bien.

| # | Causa | Evidencia |
|---|-------|-----------|
| 1 | El enrutado de una raíz nativa usaba el rol `developer` (candidatos de implementación gratuitos), no `orchestrator`. | `automaticRouting` con `roleId = "developer"`. |
| 2 | El daemon del propietario tiene `agents.providers.opencode.paseoTools.enabled = false`: no entrega herramientas de plugin a ese proveedor y el puente responde «Paseo tools are disabled for this session». Se enrutó una raíz coordinadora a un proveedor que no puede coordinar. | `attachLaunchPaseoTools`, puente de OpenCode y configuración del daemon. |
| 3 | Un run adoptado se entrega al quedar el agente inactivo; el turno siguiente de la misma conversación no tenía run, lease ni herramientas útiles. Un run terminal no se reabre. | Historial `delivered` y `authority` → `lease_expired`. |
| 4 | El indicador del Composer depende de `zelqio.run` en la metadata; una raíz adoptada nunca la recibía. | Línea base: la metadata no tenía `zelqio.run`. |
| 5 | `modeId` y `providerOptions` se descartaban al cambiar de proveedor. | `automatic-routing.ts` y `run-manager.ts#launch`. |

## Revisión independiente de Codex sobre 4471da4 (no apta) y respuesta

La primera corrección creaba la autoridad en el momento de consultarla, trasladaba permisos por equivalencia de nombres de modo y no revalidaba la política de herramientas. Esta iteración la sustituye por un modelo más pequeño:

**Identidad (lo mínimo que resuelve los hallazgos).** Una conversación nativa Automatic tiene una `coordinationId` (la del primer run). Cada turno nativo es un run propio con su lease y época 1, porque un run terminal no se reabre y `delivered` es definitivo. Los runs de una misma coordinación forman una cadena (`rootRunOf`, `coordinationChain`); las tareas delegadas, sus resultados, revisiones y dependencias se consultan sobre toda la cadena (`coordinationChildren`), de modo que el turno siguiente puede leerlas y depender de ellas. No hay un identificador lógico nuevo con vida propia ni un planificador nuevo.

**Paralelismo.** Los trabajadores no pertenecen al turno del coordinador: siguen su ciclo (cola, dependencias, worktrees, leases, supervisión existentes) entre turnos. Un turno que llega mientras el run está vivo se une a él (`turns[]`); solo tras la entrega se crea el run siguiente. Nada serializa globalmente ni obliga a esperar a todos los trabajadores para admitir trabajo nuevo; una validación humana pendiente no bloquea otras tareas independientes. Los escritores independientes corren a la vez en worktrees propios (D2, D6).

**Autoridad.**
- Las consultas (`zelqio_authority`, estado de sesión, hijos) no escriben, no adoptan, no reconcilian ni conceden. Las herramientas solo esperan (`settle`) una admisión nativa ya pendiente del mismo agente.
- Un turno nuevo solo entra por un evento nativo verificado (`agent.turn.before`) y `admitTurn` lo acepta únicamente con `turnId`, agente verificado con proveedor y modelo efectivos que informa Paseo, turno activo igual al del evento (`activeTurnId`) y sin duplicar (`turns`). Un coordinador sustituido (`superseded`), archivado, cerrado, cancelado o fallido no recupera autoridad iniciando otro turno; los rechazos no escriben.
- El resultado de un run se lee del turno que admitió (`lastReply(agentId, turnId)`), nunca de uno anterior.
- La política de herramientas del daemon se revalida en cada lectura y uso de autoridad. Si no se puede leer, no hay autoridad (`coordination_tools_unverified`); si está desactivada, `coordination_tools_unavailable`. Seleccionar, recuperar o reemplazar un coordinador exige la capacidad confirmada (`coordination_unavailable` / `coordination_unverified`); los proveedores sin herramientas siguen siendo candidatos como trabajadores.
- La admisión reserva el intento, confirma y guarda; si el guardado falla se libera la reserva (antes quedaba en `running`: defecto encontrado por la prueba nueva y corregido).

**Permisos.** Se elimina la equivalencia de modos. El contrato nativo solo expone un `modeId` opaco y `extra`: no hay forma de demostrar sandbox, aprobación o restricciones efectivas equivalentes entre proveedores, ni siquiera para un agente de reemplazo del mismo proveedor. Por tanto:
- Automatic cambia el modelo únicamente dentro del proveedor elegido y conserva modo y opciones tal cual; si el proveedor elegido no es apto queda `unrouted` con motivo (`permission_not_transferable`, `no_coordination_tools`) y se respeta la selección original del Composer.
- Una raíz nativa no se traspasa a otro proveedor ni se reemplaza al perderse: el relevo queda retenido con el motivo explícito en el historial (`waiting_quota`) o el run falla visiblemente.
- No se asumen valores por defecto restrictivos ni se habilitan herramientas o permisos.

## Validación

Entorno: daemon aislado de Paseo 0.19.2 (`C:\dev\zelqio-sandbox-0175\v0.19.2`), proveedores sintéticos, daemon habitual (6767) verificado intacto al final de cada ejecución.

- Arnés: el espacio de trabajo es ahora un repositorio Git con un commit; con ello D1–D7 ya no fallan con `not_a_git_checkout` (fallo anterior a este cambio, presente en `main`).
- `delegation.mjs` D1–D9 completos: PASS (ejecución única). D2 y D6 se ajustaron porque, con checkout Git, los escritores independientes corren a la vez en worktrees propios (la expectativa de escritor en cola era del directorio sin repositorio); D5 espera 31 s a que el plugin relea el uso (caché de 30 s) tras D4; D8 verifica turno 1 y 2 con admisión por evento y autoridad confirmada en ambos; D9 verifica que con las herramientas del proveedor elegido desactivadas no se mueve la sesión y no se ofrecen herramientas.
- `run.mjs` S1–S8: PASS por escenario. S5 se reescribió al nuevo modelo (la raíz nativa espera en su proveedor y el relevo queda retenido, sin agente de reemplazo). Ejecutados en una sola tanda, S3–S8 fallan tras S2 por estado compartido de uso/suspensión (misma causa de caché de uso que D5); cada uno pasa de forma aislada. No se reprodujo sobre la línea base `main`; el módulo de uso no se tocó.
- Pruebas unitarias nuevas o reescritas: `test/native-coordination.test.ts` (admisión por evento y por turno, duplicados y turnos tardíos, coordinador sustituido/cancelado/archivado, consultas sin escritura, política cambiante y no legible, selección solo con herramientas confirmadas, resultados del turno correcto, tareas y dependencias entre turnos, paralelismo de independientes, relevo retenido, liberación de reserva), `test/automatic-routing.test.ts`, `test/coordination-tools.test.ts`, `test/paseo-agent-port.test.ts` (turno activo y respuesta por turno).

Limitaciones reales: proveedores sintéticos, sin Claude, Codex ni OpenCode reales ni Composer en pantalla; `lastReply` conserva el comportamiento anterior si Paseo no etiqueta las entradas con `turnId`; falta la revisión independiente focalizada de Codex sobre estas correcciones (no se puede lanzar desde una sesión sin autoridad confirmada) y el informe completo de Codex original no llegó al sucesor, por lo que los hallazgos se atendieron a partir de las exigencias enumeradas.

## Base de compatibilidad con Paseo

Paseo 0.19.2 (publicado 2026-12-05) solo corrige skills de OpenCode y Codex y adjuntos de escritorio; los `.d.ts` de `plugin`, `client` y `protocol` son idénticos a 0.19.1. Es la nueva base: SDK fijado en 0.19.2, manifiesto `>=0.19.2 <0.20.0`, matriz y arneses actualizados. Política permanente mientras Paseo < 1.0.0 en `docs/COMPATIBILITY.md`. La instalación habitual y el daemon activo no se han actualizado: el propietario debe actualizar el daemon a 0.19.2 antes de instalar este plugin.

## Visibilidad en el Composer (investigación)

`addComposerItem` coloca el control donde decide Paseo; en una conversación existente lo agrupa en el modal Features y el SDK no ofrece prioridad ni fila. El SDK ofrece `addComposerPill({ id, workspaceId, agentId, button })`, un botón por agente con popover que recibe `agentId`. No se ha comprobado visualmente que la pill ocupe la fila principal ni que un plugin pueda registrarla para cada agente sin enumerarlos; no se cambió la interfaz. Propuesta upstream: `placement: "primary"` en `addComposerItem` y `agent.id` en `PluginComposer.agent`.

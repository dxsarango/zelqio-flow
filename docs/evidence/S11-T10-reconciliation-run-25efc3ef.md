# S11-T10 — Reconciliación de la coordinación fallida del 2026-12-03

Revisión de solo lectura hecha el 2026-12-10: registros de Zelqio, sesión nativa archivada, Git y PR. No se cambió ningún registro, rama ni worktree, y no se cargó la sesión archivada.

Run `run-25efc3ef-8f56-494d-ba41-0f423bdeefbb`: raíz `orchestrator` (Codex), `local_only`, remoto denegado, base `feat/autopilot-request-fix` en `2c629429`. Arrancó el 2026-12-03 15:04 y terminó el mismo día a las 19:08 (UTC).

## Cinco cosas distintas

| # | Qué | Estado comprobado |
|---|---|---|
| 1 | Resultado histórico del run | `failed`. Entrega `blocked`, `integration_worktree_dirty`, worktree retenido. No cambia |
| 2 | Sesión nativa | Siguió activa hasta el 2026-12-05 21:51 y fue archivada a las 21:52 |
| 3 | Incidencia | La integración Git delegada que se detuvo nunca se ejecutó después por Zelqio |
| 4 | Entrega | No hubo entrega del run. Parte del trabajo llegó a `main` por otro camino (fila 5) |
| 5 | Recuperación posterior | Parcial, ver abajo |

## Tareas hijas y destino de su trabajo

| Tarea | Entrega registrada | En `main` |
|---|---|---|
| `a19d2cb3`, `7d5f3d59` | sin cambios | no aplica |
| `2260ccdd` (Composer) | `blocked`, commit `8c13f74e` | Su `client/orchestration.tsx` es idéntico al integrado por #157 (`8af2603`). La sesión enlaza ese candidato con #157 |
| `371a7d1f` (índice de ajustes) | local, `81a6ee1b` | Las 77 líneas añadidas están en `main` |
| `c00bb80c` (progreso de preparación) | local, `d4346213` | 29 de 30 líneas añadidas están en `main` |

## Trabajo sin integrar

El worktree de la raíz conserva **22 archivos modificados y 1 sin seguimiento** (+1064/−85). Ninguno coincide con una versión de `main` y solo 41 de 590 líneas añadidas aparecen en él. **No está integrado: no se debe borrar ese worktree ni su rama.**

La sesión terminó dejando preparada una actualización a `8af2603`; la instalación actual ya contiene ese commit, así que ese pendiente quedó superado. El PR #156 sigue abierto.

## Clasificación de los 23 archivos (2026-12-10, contra `main` en `d875e17`)

Comparación de solo lectura por contenido y comprobación en `main` de cada comportamiento. Ningún parche se aplicó.

| Grupo | Archivos | Clase | Evidencia |
|---|---|---|---|
| Modo de revisión de permisos por proveedor y su texto | `server/run-manager.ts` (esa parte), `client/resources.ts`, `test/real-test-findings.test.ts` | Sustituido | #210 |
| Confirmar que el turno se detuvo | `server/paseo-agent-port.ts` (`stop`) | Sustituido | `stop` ya comprueba el estado nativo en `main` |
| Planificación antigua | `planning/tasks.json`, `planning/PLAN.md` | Obsoleto | `main` tiene el plan posterior |
| La evidencia dice «CI: PASS» a partir del estado de entrega | `server/evidence-preview.ts`, `test/evidence-preview-rpc.test.ts` | Sustituido | #217: la CI figura como no ejecutada (`not_recorded`) |
| `auto_accept: false` para agentes OpenCode | `server/paseo-agent-port.ts`, `test/paseo-agent-port.test.ts` | **Útil, pendiente de decisión del propietario** | Ausente en `main`. Es el cambio B de [S11-T10-opencode-permissions.md](S11-T10-opencode-permissions.md) |
| Límite del modo Plan y registro de la prueba local fallida | `docs/LOCAL-MODELS.md`, `docs/evidence/S11-local-models.md`, `docs/evidence/S05-watchdog-fixtures.md` | **Útil, pendiente** (documentación) | Ausente en `main` |
| Cancelar una tarea local autorizada a mano no detiene su turno | `server/run-manager.ts` (`stopRun`), `test/local-authorization.test.ts` | **Útil, pendiente** (modelos locales apagados) | `main` solo detiene hijas y ejecuciones por política |
| Registrar el modo de permisos pedido y el efectivo | `shared/runs.ts`, `shared/run-views.ts`, `server/run-views.ts`, `server/run-manager.ts`, `test/run-views-rpc.test.ts` | Incierto | Útil para verificar #210, pero añade campos persistidos y rompe la vuelta atrás |
| Herramientas de solo lectura para coordinadoras terminadas; exigir cierre confirmado antes de sustituir una coordinadora; liquidar su intento | `index.server.ts`, `server/watchdog.ts`, `server/run-manager.ts`, `test/watchdog.test.ts`, `test/delegation.test.ts`, `test/coordination-journal.test.ts` | Incierto | Ausente en `main`; la autoridad ya rechaza mutaciones. Requiere diseño propio |
| Registro de aprobaciones visuales | `docs/evidence/S08-T04-visual-approvals.md` | Histórico | Superado por las aprobaciones v1.1; sirve como archivo |

**Plan de recuperación**, cada punto en su propio PR y partiendo de `main`: (1) la evidencia de CI; (2) la documentación del modo Plan y la prueba fallida; (3) `auto_accept`, tras la comprobación aislada; (4) la cancelación local, antes de volver a usar modelos locales. Los dos grupos inciertos no se recuperan sin un diseño aprobado.

## Conclusión

Incidencia **parcialmente recuperada** y con trabajo retenido **sin resolver** hasta completar ese plan. El archivo de la sesión y el tiempo transcurrido no son resolución. El worktree y su rama se conservan.

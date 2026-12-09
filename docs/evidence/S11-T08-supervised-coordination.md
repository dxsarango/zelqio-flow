# S11-T08 — Coordinación supervisada: camino soportado hoy

Fecha: 2026-12-09. Solo lectura: no se modificó el daemon habitual ni `~/.zelqio-flow`, no se concedió autoridad ni se reabrió ningún run. Distingue **implementado**, **prueba sintética** y **validación con proveedores reales**.

## 0. Validación de #200 en uso real (propietario)

En Pigxel: Automatic eligió DeepSeek; el primer run terminó; el propietario envió tareas en la misma conversación y cambió a mano a GPT-Terra. La conversación apareció en el panel de sesiones activas de Overview, Runs y Agents y desapareció al terminar. Queda validado el seguimiento informativo para este escenario; no requiere otra iteración visual.

## 1. Diagnóstico de la conversación de desarrollo de Zelqio Flow (solo lectura)

| Aspecto | Resultado |
|---|---|
| Vinculación | Creada con Automatic y adoptada: un run raíz `developer` sobre OpenCode / DeepSeek V4.1 Flash Free, de 2026-12-06 02:08 a 02:13 UTC. Terminó entregado con el primer turno. |
| Autoridad efectiva | `zelqio_authority`: `unverified`, motivo `lease_expired`; entorno `blocked` (`wrong_base`). Es lo esperado: el run es terminal, no se reabre y su lease venció. |
| Herramientas | `zelqio_authority`, `zelqio_status`, `zelqio_wait`, `zelqio_delegate` existen en la sesión (las concede `agent.open.before` a raíces Automatic), pero `zelqio_delegate` exige una raíz viva con autoridad confirmada y un checkout apto: hoy se rechazaría. `zelqio_status` devuelve 0 hijos. |
| Delegaciones anteriores | El registro de Zelqio no tiene ningún hijo de este run. Las revisiones independientes de esta conversación se hicieron con agentes nativos de Paseo (`create_agent` / `send_agent_prompt`), no con Zelqio. Por eso no cuentan como delegación gestionada, aunque su veredicto se verificó contra el SHA exacto. |
| Reparto por Zelqio ahora | No. Los turnos posteriores al primero no tienen run (no hay admisión por turno) y esta conversación no puede adquirir autoridad de forma segura sin PASEO-C01 / #183. No se intenta. |

## 2. Qué existe y qué se puede usar

| Capacidad | Implementada | Prueba sintética | Real |
|---|---|---|---|
| Automatic al crear (New Agent / New Workspace): elige modelo autorizado y adopta la sesión | sí | sí (S1–S8 8/8 en 0.20.2) | sí (Pigxel, 0.20.2) |
| Delegación desde una raíz viva (`zelqio_delegate`, dependencias, máx. 8 tareas, 3 simultáneas, escritores serializados, un informe, parada en cascada) | sí | sí (D1–D7 7/7 en 0.20.2) | sí en 0.18.1 (coordinador con dos hijos reviewer) |
| Autoridad verificable (lease + vínculo de sesión; cambio de proveedor ⇒ reconciliación) | sí | sí | parcial |
| Revisión independiente (`zelqio_review`, ligada al SHA y a proveedores distintos) | sí | sí | no con proveedores reales en 0.20.2 |
| Entrega Git/PR supervisada | sí | sí | sí (entrega local 0.18.1) |
| `runs.submit` (coordinador gestionado con worktree propio) | sí | sí | sí en 0.18.1 | 
| Seguimiento de sesiones vinculadas sin run | sí (#200) | sí | sí (Pigxel) |
| Admisión por turno, autoridad en turnos posteriores | **no** (B1 / PASEO-C01 / #183) | — | — |

`runs.submit` no tiene interfaz: solo se invoca por RPC (los E2E lo hacen con el cliente del daemon). Para el propietario, **el único camino con interfaz es Automatic al crear**.

## 3. Camino soportado ahora

1. Crear un agente o workspace nuevo con **Automatic activado** y un único mensaje inicial que sea el encargo de coordinación. Ese primer turno es el run raíz vivo: tiene las herramientas `zelqio_*` y autoridad mientras dure.
2. Automatic enruta la raíz como rol `developer`, que en tu configuración va a OpenCode/DeepSeek. Para un coordinador conviene un modelo fuerte: cámbialo en el compositor antes de enviar o al inicio del turno. El cambio de proveedor deja la autoridad en `reconcile` hasta que el gestor la reconfirma; la primera instrucción del encargo debe ser leer `zelqio_authority` y seguir solo con `authoritative`.
3. La coordinación debe cerrarse **dentro del primer turno** (`zelqio_wait` en bucles de hasta 600 s): al terminar ese turno el run se entrega y la autoridad caduca. El trabajo posterior abre un nuevo agente/workspace; no se puede reanudar la coordinación.
4. En Paseo, la aprobación de cada herramienta `zelqio_*` se gestiona con el modo nativo del agente; Auto Accept de Paseo no es autoridad de Zelqio, solo evita el aviso.

## 4. Qué se puede delegar y a qué modelo (configuración actual del propietario)

- `reviewer`, `qa`, `assistant` → modelos gratuitos primero (DeepSeek, hy4, Antigravity, Junie, después Claude).
- `developer` → DeepSeek / hy4 (gratuitos); `senior_developer`, `ui_developer` → Claude Sonnet 5.5; `orchestrator` → Codex gpt-6.2-sol, después Claude Sonnet.
- Tareas de escritura se serializan en la misma carpeta; las de solo lectura (revisión, tests, docs) corren en paralelo hasta 3. Cada tarea declara `dependsOn`.
- Sin consumo de pago, modelo local apagado, entrega por PR con autorización remota por proyecto.
- La guía que Zelqio inyecta al coordinador ya dice «no delegar trabajo trivial».

## 5. Limitaciones que permanecen

- No hay coordinación en turnos posteriores ni en conversaciones ya terminadas (PASEO-C01 / #183, congelado).
- No hay interfaz para lanzar un run gestionado; `runs.submit` queda como RPC.
- El routing nativo trata toda raíz Automatic como `developer`; la elección de un coordinador fuerte es manual.
- Sin validación real en 0.20.2 de delegación ni de revisión independiente con proveedores reales: hasta ahora son pruebas sintéticas en 0.20.2 y real en 0.18.1.
- La conversación de desarrollo actual no puede coordinar con Zelqio; no se ha intentado concederle autoridad.

## 6. Traslado del desarrollo a un coordinador gestionado (no ejecutado)

1. Punto de recuperación: `planning/tasks.json`, Engram (`zelqio-flow`), `git log`, PR abiertos y el relevo de `planning/DEVELOPMENT-WORKFLOW.md#relevo-de-coordinación`; sin interrumpir esta conversación.
2. Crear un workspace nuevo desde `main` con Automatic activado y un coordinador fuerte (ver §3). El encargo incluye: leer la skill de desarrollo, recuperar el estado, comprobar `zelqio_authority`, delegar tareas independientes (revisión, QA y documentación a gratuitos), recibir resultados, pedir revisión independiente y entregar por PR.
3. El coordinador completa un lote dentro de su primer turno; el siguiente lote abre otro coordinador.

## 7. Primer escenario real supervisado propuesto

Tarea pequeña y sin cuota apreciable en el propio repositorio (por ejemplo, revisar un PR pequeño y redactar su resumen): el coordinador delega una revisión (`reviewer`, gratuito) y una tarea de documentación (`assistant`) en paralelo, espera, y entrega por PR. Después se contrastan en `runs.json`/Overview: hijos con padre, modelos usados, resultados y la revisión registrada con `zelqio_review`. Sin agotar cuotas deliberadamente. Resultado pendiente: lo ejecuta el propietario con la guía de §3.

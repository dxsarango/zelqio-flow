# S11-T10 — Coordinación gestionada mediante `runs.submit`

Fecha: 2026-12-09. Las filas «Confirmado» del §1 son lectura del código en `aebddc6`, contrastada por una revisión de código; no son pruebas ejecutadas salvo donde se cita una prueba. Base: `main` en `aebddc6`, Paseo 0.20.2 instalado y 0.20.3 publicado. Distingue **código verificado**, **prueba sintética** y **validación con proveedores reales** (pendiente, §8).

## 1. Qué se comprobó contra el código

La investigación previa decía que Paseo ya aporta padre-hijo, sesiones persistentes, agentes y workspaces de fondo, y que `RunManager` mantiene vivo un run raíz mientras haya hijos. Resultado de contrastarlo:

| Hallazgo | Estado | Dónde |
|---|---|---|
| El run se registra antes de crear el agente | Confirmado | `RunManager.submit` guarda el run `queued` y luego `startQueued` |
| Rol y capacidad del coordinador | Confirmado, con una condición | `runs.submit` acepta `role` y `capability`. El rol `orchestrator` solo admite `plan` y `coordinate`: sin `capability: "coordinate"` el router lo excluye (`outside_role`) |
| Herramientas `zelqio_*` | Confirmado | `agent.open.before` las añade a toda raíz con `zelqio.run` que no sea delegada ni local |
| Metadata e identidad vinculadas | Confirmado | `zelqio.run`, `zelqio.attempt` en el agente; `current.sessionId` y `lease.epoch` en el run |
| Entorno autorizado | Confirmado | `coordinate` escribe: la raíz recibe worktree propio con base fija; sus hijos de escritura parten de su rama |
| Hijos y seguimiento | Confirmado | `delegate`, `children`, `cancelChild`; informe agrupado único a la misma sesión |
| Raíz viva mientras hay hijos | Confirmado | el coordinador inactivo no ocupa plaza; el informe se envía con `send` al mismo agente |
| Automatic no es el camino de un coordinador | Confirmado | `automaticRouting` se invoca sin rol: ruta toda raíz Automatic como `developer` |

Conclusión: `runs.submit` con `role: "orchestrator"` y `capability: "coordinate"` ya es un camino gestionado completo. Lo que faltaba era visibilidad cuando el proveedor no entrega las herramientas y un punto de entrada con interfaz.

## 2. Cambio mínimo (este PR) y un camino descartado

**Descartado: puerta previa por `supportsMcpServers`.** Paseo informa por agente `capabilities.supportsMcpServers`. Leído en el daemon habitual con `paseo agent inspect` (solo los indicadores de capacidades de cada agente; no se leyó el contenido de ningún proyecto ni conversación), solo el agente **vivo** informa `true`; agentes de Claude y Codex inactivos o cerrados, que sí recibieron herramientas de plugin, informan `false`, igual que los de OpenCode, Junie y Antigravity. El indicador describe una sesión viva, no la capacidad del proveedor, y justo después de crear el agente no es fiable. Una puerta basada en él habría bloqueado coordinadores válidos. Se implementó, se comprobó con esos datos y se retiró antes de integrar.

**Entregado: detección informativa.** Un coordinador gestionado (raíz con `capability: "coordinate"`) que termina sin hijos y sin ninguna llamada a una herramienta `zelqio_*` en su historial queda con el resultado `needs_review` y la nota «The coordinator never used Zelqio's coordination tools: its provider may not expose them.»

- Lo lee de la línea de tiempo nativa (`usedTools` del puerto). Una lectura vacía o fallida es «no se sabe» y no genera nota.
- No falla, no detiene ni sustituye nada; no habilita herramientas ni cambia permisos o financiación.
- No cambia nada para workers ni para runs que no coordinan.
- No añade RPC, RunManager, planificador ni sistema de autoridad. El punto de entrada sigue siendo `runs.submit`.

Pruebas: `test/real-test-findings.test.ts` (nota cuando no hay llamadas, silencio cuando las hay o no se sabe, run que no coordina) y `test/paseo-agent-port.test.ts` (lectura de la línea de tiempo).

Límites que se mantienen:
- Es posterior, no preventiva: avisa al terminar, no impide un arranque inútil. La garantía previa depende de que Paseo exponga la capacidad de herramientas **por proveedor** antes de crear el agente (propuesta upstream, no se duplica). Mientras tanto, la prueba efectiva es que el coordinador llame a `zelqio_authority` y obtenga `authoritative`; la guía inyectada y el encargo del §9 lo exigen como primera acción.
- Un coordinador que decide legítimamente no delegar nada también recibe la nota si no llamó a ninguna herramienta: es una pista de revisión, no un error.
- La lectura es de las 200 entradas más recientes. Una llamada encontrada basta; la ausencia solo cuenta si la lectura contiene todo el historial. Con una ventana llena el resultado es «no se sabe» y no genera nota.
- El formato del elemento de la línea de tiempo (`tool_call` con `name`) es el mismo que ya usa `failedTools` desde la primera validación real; no se ha tomado un fixture de cada proveedor.

## 3. Garantías frente a llamadas tardías, duplicadas y cambios de sesión

| Situación | Qué ocurre hoy | Fuente |
|---|---|---|
| Llamada de un coordinador cuyo run ya terminó | Rechazada: `delegate` exige raíz `running` o `waiting_quota` con ese `agentId` | `delegate` |
| Llamada tras cambio de proveedor o de sesión del mismo agente | Autoridad en `reconcile` hasta que el gestor la reconfirma; `delegate` la reconfirma o rechaza | `requireAuthority`, `rebindRoot` |
| Hijo creado mientras cambia el vínculo | El hijo solo se inserta si el registro del coordinador sigue siendo el mismo intento y vínculo | `saveChildIfAuthoritative` |
| `zelqio_delegate` repetido **con** `key` | Devuelve la tarea existente | `delegate` (`delegationKey`) |
| `zelqio_delegate` repetido **sin** `key` | Crea otra tarea (máximo 8 por run) | `delegate` |
| Creación de agente repetida tras un fallo ambiguo | Misma clave de idempotencia de Paseo (`<run>-a<intento>`) | `launch` |
| Herramienta llamada desde otro turno del mismo agente | **No distinguible**: `AgentToolContext` no lleva identidad de turno (PASEO-C01) | SDK 0.20.2 y 0.20.3 |

`runs.submit` no resuelve PASEO-C01: asegura que el run existe antes del agente y que la identidad del agente es la esperada, pero no que una invocación pertenezca al turno de origen. Por eso las mutaciones sensibles (`zelqio_review`, entrega) siguen ligadas al SHA exacto y a la autoridad vigente, y el reintento sin clave sigue siendo una limitación documentada.

## 4. Coordinador y workers: selección diferenciada

Ya está separada en el código:

- **Workers:** `delegate` usa `route` por rol con la estrategia del proyecto: gratuitos autorizados primero, y modelos más capaces para `senior_developer` o `ui_developer`. La revisión independiente exige otro proveedor ligado al SHA.
- **Coordinador:** rol `orchestrator` con los candidatos que el propietario haya configurado. No puede ir a un modelo local (`LOCAL_EXCLUDED_ROLES`) ni a consumo de pago. La exigencia de capacidad efectiva no puede ser previa con los datos actuales de Paseo (§2); hoy es una detección posterior, sin listas de proveedores.
- **Cambio de proveedor del coordinador** (cuota agotada): sigue la reconciliación existente; no se fuerza un cambio si no puede conservarse el vínculo.

Pendiente, no tocado: que Automatic elija rol `orchestrator` para una raíz (requiere señal explícita de que la conversación es de coordinación). Se evita: sería inferir intención.

## 5. Paralelismo y resultados asíncronos

Verificado en el código y por las pruebas existentes D1–D7 (Paseo 0.20.2 aislado, proveedor sintético):

- Lectores independientes en paralelo (hasta 3); escritores serializados; `dependsOn` solo ordena lo necesario.
- El coordinador inactivo con hijos pendientes no ocupa plaza y el run raíz sigue vivo.
- Un único informe agrupado vuelve a la misma sesión con `send` e identificador estable (`<run>-c`), solo cuando el coordinador está inactivo, sin error y sin mensajes en su cola nativa: un mensaje del usuario en cola retrasa el informe en lugar de ser sustituido.
- Un permiso pendiente marca `attention` en el run y no se resuelve desde Zelqio.

Sin cambios en esta iteración. Se conservan los informes agrupados.

## 6. Agentes y workspaces en segundo plano (`background: true`)

Contrato de Paseo 0.20.2 (SDK y documentación): un agente de fondo no abre pestaña, queda fuera de listas por defecto, del seguimiento de subagentes y **no genera notificaciones**; sigue direccionable por id. Un workspace de fondo se crea con `background: true`. Ubicar un agente de fondo bajo un padre exige `features.backgroundAgents`.

Viabilidad y decisión:

- **Conveniente:** workers auxiliares de solo lectura (revisión, QA, documentación) que no deberían llenar la navegación.
- **Bloqueante hoy:** una solicitud de permiso de un agente de fondo no notifica y sin pestaña el propietario no la ve. Zelqio ya marca `attention` y la nota «waiting for a permission» en Runs, pero no ofrece responder desde ahí.
- **Regla propuesta:** no activar `background` hasta que un permiso pendiente de un worker sea localizable y atendible desde Zelqio (enlace al agente nativo desde Runs) o por un mecanismo nativo comprobado. Primer corte posterior: solo workers delegados de solo lectura, nunca el coordinador visible; workers que escriben mantienen su worktree y su visibilidad.
- No se implementa ahora. Es independiente de la coordinación básica.

## 7. Continuidad entre encargos

| Situación | Soportada hoy | Requiere |
|---|---|---|
| Continuar un run vivo mientras hay hijos pendientes | Sí | — |
| Nuevo turno producido por la entrega de resultados | Sí (informe `send` al mismo agente; el run sigue vivo hasta entregar) | — |
| Nuevo objetivo del usuario tras terminar el run | **No**: el run es terminal y no se reabre | Identidad verificable de la invocación (PASEO-C01) o un nuevo run gestionado; `coordinationId` de #183 solo como referencia |
| Sustituir al coordinador por cuota agotada | Parcial: reasignación con relevo si el vínculo puede conservarse | Que Paseo conserve permisos entre proveedores; no se fuerza |

Siguiente paso técnico sin PASEO-C01: «New coordination» abre siempre un run gestionado nuevo (conversación nativa nueva) enlazado por proyecto. No se reabren runs terminales.

## 8. Validación

Hecho:
- Pruebas unitarias de la detección informativa (ver §2) y suite completa en verde en local y en la CI del PR (typecheck, lint y vitest en Ubuntu, macOS y Windows).
- D1–D7 y S1–S8 existentes cubren delegación, paralelismo y retorno de resultados con proveedor sintético (0.20.2).

No hecho, y por qué:
- **Coordinación real con proveedores reales en 0.20.2 y 0.20.3:** exige proveedores autorizados con cuota y el daemon aislado con credenciales; no se lanzó sin que se hayan retirado los bloqueos conocidos (provider sin herramientas, Automatic como `developer`). Procedimiento en §9.
- **Escenarios negativos con proveedor real** (sin herramientas, permisos, worker que pide autorización humana): los dos primeros tienen cobertura sintética; el tercero queda para la validación real.

Esta sesión de desarrollo no tiene autoridad (`zelqio_authority`: `unverified`, `lease_expired`, run terminal): por eso el trabajo se hizo directamente, sin delegación de Zelqio, y no cuenta como coordinación gestionada.

## 9. Procedimiento para la siguiente validación real (lo inicia el propietario)

Condiciones: `main` con este cambio integrado, instalación habitual actualizada con la ventana segura (sin runs activos ni operaciones Git pendientes), consumo adicional desactivado, MiMo y modelos locales apagados.

1. Invocar `zelqio.runs.submit` con `role: "orchestrator"`, `capability: "coordinate"`, el proyecto como `cwd` y este encargo: leer `zelqio_authority`; seguir solo con `authoritative`; delegar en paralelo una tarea `reviewer` y otra `assistant` de solo lectura (modelos gratuitos autorizados); esperar con `zelqio_wait`; consolidar; no modificar código.
2. Comprobar en Runs: coordinador con rol `orchestrator` y modelo elegido. Si el proveedor no entrega las herramientas, el coordinador no podrá confirmar autoridad y el run terminará con la nota de revisión del §2.
3. Comprobar en Runs y Agents: dos hijos con el coordinador como padre, proveedores y modelos distintos o gratuitos, ejecuciones solapadas en el tiempo y un solo informe en la conversación del coordinador.
4. Cerrar: el run debe terminar `delivered` y la autoridad caducar. Registrar el resultado como revisión informativa, no como aprobación ligada a un SHA.

Hasta que exista la interfaz «New coordination» (`docs/ux/S11-T10-new-coordination-proposal.md`), el paso 1 se hace por RPC con el cliente del daemon, como los E2E.

# S11-T10 — Coordinación gestionada mediante `runs.submit`

Fecha: 2026-12-09. Las filas «Confirmado» del §1 son lectura del código en `aebddc6`, contrastada por una revisión de código; no son pruebas ejecutadas salvo donde se cita una prueba. Base: `main` en `aebddc6`, Paseo 0.20.2 instalado y 0.20.3 publicado. Distingue **código verificado**, **prueba sintética** y **validación con proveedores reales** (pendiente, §9). Los §1–§7 describen la primera iteración (#203); el arranque con interfaz y su validación están en §8.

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
- Es posterior, no preventiva: avisa al terminar, no impide un arranque inútil. La garantía previa depende de que Paseo exponga la capacidad de herramientas **por proveedor** antes de crear el agente (propuesta upstream, no se duplica). Mientras tanto, la prueba efectiva es que el coordinador llame a `zelqio_authority` y obtenga `authoritative`; la guía inyectada y el encargo del §10 lo exigen como primera acción.
- Un coordinador que decide legítimamente no delegar nada también recibe la nota si no llamó a ninguna herramienta: es una pista de revisión, no un error.
- La lectura es de las 200 entradas más recientes. Una llamada encontrada basta; la ausencia solo cuenta si la lectura contiene todo el historial. Con una ventana llena el resultado es «no se sabe» y no genera nota.
- El formato del elemento de la línea de tiempo (`tool_call` con `name`) es el mismo que ya usa `failedTools` desde la primera validación real; no se ha tomado un fixture de cada proveedor.

## 3. Garantías frente a llamadas tardías, duplicadas y cambios de sesión

| Situación | Qué ocurre hoy | Fuente |
|---|---|---|
| Llamada de un coordinador cuyo run ya terminó | Rechazada: `delegate` exige raíz `running` o `waiting_quota` con ese `agentId` | `delegate` |
| Llamada tras cambio de proveedor o de sesión del mismo agente | Autoridad en `reconcile` hasta que el gestor la reconfirma; `delegate` la reconfirma o rechaza | `requireAuthority`, `rebindRoot` |
| Hijo creado mientras cambia el vínculo | El hijo solo se inserta si el registro del coordinador sigue siendo el mismo intento y vínculo | `saveChildIfAuthoritative` |
| `runs.submit` repetido **con** `key` (New coordination) | Devuelve el mismo run; se rechaza si cambian objetivo, directorio, rol, capacidad, estrategia o modo | `submit` (`delegationKey` en la raíz) |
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

Sin PASEO-C01, «New coordination» abre siempre un run gestionado nuevo (conversación nativa nueva) en el proyecto elegido. No se reabren runs terminales.

## 8. New coordination: arranque con interfaz

Propuesta v1.0 aprobada por el propietario el 2026-12-09 (`docs/ux/S11-T10-new-coordination-proposal.md`). Base Paseo 0.20.3 (#204).

### 8.1 Servidor (#205, `af06fc9`)

- `coordination.options` es una consulta: lista los proyectos abiertos en Paseo y calcula el coordinador previsto con los criterios de `runs.submit` (rol `orchestrator`, capacidad `coordinate`, ajustes y límites vigentes). No guarda estado, no limpia registros de agotamiento y no concede autoridad. Consultar la disponibilidad de los proveedores sigue siendo una llamada a Paseo.
- `runs.submit` admite `key`: repetir la petición devuelve el mismo run en lugar de crear otro coordinador.
- La sesión real del coordinador se vincula dentro del arranque. Sin esto, la primera llamada a `zelqio_authority` respondía `unverified (no_session_binding)` con el intervalo de reconciliación habitual; el arnés aislado lo ocultaba porque lo fuerza a 1 s.

**Prueba sintética** (Paseo 0.20.3 aislado, proveedor sintético): `poc/e2e/coordination.mjs` con la reconciliación periódica alejada a 600 s: vista previa, arranque con worktree propio, `zelqio_authority` autoritativa como primera acción, dos tareas delegadas (`reviewer` y `assistant`), repetición con la misma clave sin duplicar, informe de vuelta a la misma conversación y resultado `ok`. D1–D7 de `poc/e2e/delegation.mjs` en verde. CI verde en Ubuntu, macOS y Windows.

**Revisión independiente** (otro proveedor, sobre el SHA exacto): dos rondas no aptas (`8e030d0`: la vista previa escribía estado, el vínculo en segundo plano podía perderse y la clave ignoraba rol y capacidad; `1028485`: la vista previa aún podaba el registro de agotamiento y el vínculo podía quedar detrás de otro arranque) y aprobación de `eac9e3b`, el SHA integrado.

### 8.2 Interfaz

Botón en la cabecera de Runs; panel lateral en escritorio y pantalla completa en estrecho. Muestra proyecto, objetivo, coordinador previsto, estrategia heredada, entrega, autorizaciones y consumo adicional. Start queda desactivado sin proyecto, objetivo, candidato o espacio de trabajo válido. Solo se abre la conversación cuando el servidor devuelve el agente creado; con la ejecución en cola, fallida, rechazada o sin respuesta, el panel conserva el objetivo y no reintenta solo. El inspector de un coordinador vivo muestra su autoridad y un acceso a la conversación.

**Pruebas:** `test/coordination-view.test.ts` (bloqueos, resultados del arranque, claves de los envíos sin respuesta y proyecto fijado). El repositorio no tiene renderizador de componentes: el panel se comprueba de forma visual.

**Validación visual y funcional** (cliente web de Paseo 0.20.3 contra un daemon aislado con proveedores sintéticos): escritorio claro y oscuro, anchura móvil emulada claro y oscuro, ES y EN, sin proyectos, formulario listo, sin candidato, Git no disponible, conexión perdida, arranque con la conversación nativa en su worktree y autoridad confirmada en Runs. No se probó la aplicación móvil nativa ni un dispositivo físico. La respuesta perdida tras enviar solo está cubierta por pruebas unitarias. Las capturas se entregan al propietario fuera del repositorio.

**Revisión independiente de #206** (otro proveedor, sobre el SHA exacto): dos rondas no aptas (`7e3003d`: una sola clave pendiente, proyecto que podía cambiar con el filtro de Runs, cancelación presentada como fallo y una prueba real que no exigía denegar la publicación; `1e2de96`: un proyecto fijado podía soltarse al editar y el permiso remoto podía restaurarse con la entrega pendiente) y aprobación de `4d1048f`, integrado en `ba537d1`. Tras esas correcciones se repitió en el daemon aislado: el borrador conserva su proyecto al cambiar el filtro, el arranque abre la conversación con autoridad, delega dos tareas en paralelo y Runs la muestra confirmada.

La CI de `4d1048f` falló una vez en macOS por una carrera de Git al crear worktrees en `test/git-delivery.test.ts` (código que #206 no toca); pasó al repetir ese trabajo.

## 9. Validación pendiente

- **Coordinación real con proveedores reales:** ejecutada por el propietario el 2026-12-10 y contrastada con los registros (§12).
- **Escenarios negativos con proveedor real** (sin herramientas, permisos, worker que pide autorización humana): los dos primeros tienen cobertura sintética.
- Las sesiones de desarrollo que construyeron esto no tenían autoridad (`zelqio_authority`: `unverified`, `lease_expired`): el trabajo se hizo sin delegación de Zelqio y no cuenta como coordinación gestionada.

## 10. Primera coordinación real (la inicia el propietario)

**Condiciones** (la prueba consume cuota de los proveedores autorizados):

- Actualización aplicada según `docs/COMPATIBILITY.md`.
- Un proyecto Git abierto en Paseo, con README y varios documentos que leer.
- **Autorización remota del proyecto denegada.** No basta con no aprobar después: con publicación autorizada, un cambio inesperado podría subirse y abrir un PR antes de revisarlo. Con la autorización denegada queda en local. Anotar el valor anterior y **no restaurarlo hasta superar la comprobación 8**.
- Consumo adicional desactivado; MiMo y modelos locales apagados.
- Roles `orchestrator`, `reviewer` y `assistant` con algún proveedor autorizado.
- Para que intervenga un modelo gratuito: en los ajustes de roles de Zelqio Flow, elegir para `assistant` un proveedor cuyos modelos autorizados sean gratuitos (el rol queda limitado a ese proveedor; restaurarlo al terminar). Sin ese ajuste Zelqio puede preferir una suscripción. Si no hay ninguno elegible, no tocar el rol y anotar el motivo.

**Pasos:** Zelqio Flow → Runs → **New coordination** → elegir el proyecto → comprobar coordinador, entrega, **remoto denegado** (si dice otra cosa, no iniciar) y consumo adicional desactivado → pegar este objetivo → **Start coordination**.

```text
Prueba de coordinación de Zelqio Flow. No modifiques archivos ni crees commits, ramas, push o PR.

1. Tu primera acción es llamar a zelqio_authority. Continúa solo si responde "authoritative". Si la herramienta no existe o responde otra cosa, copia la respuesta exacta y termina.
2. Delega con zelqio_delegate dos tareas independientes, una a continuación de la otra, sin esperar a la primera:
   a) key "revision-1", role "reviewer", capability "review", title "Revisión de lectura", prompt: "Solo lectura. Lee el README y los demás documentos Markdown de la raíz y de docs, y señala como máximo tres instrucciones ambiguas o desactualizadas, citando el archivo. No modifiques ningún archivo."
   b) key "resumen-1", role "assistant", capability "docs", title "Resumen del proyecto", prompt: "Solo lectura. Lee el README, los demás documentos de la raíz y la estructura del código, y resume en un máximo de diez líneas qué hace el proyecto y cómo se comprueba. No escribas ni modifiques ningún archivo."
3. Repite la llamada a) con la misma key y comprueba que devuelve el mismo identificador.
4. Termina tu turno sin usar zelqio_wait. Zelqio Flow te enviará los resultados a esta misma conversación.
5. Cuando lleguen, llama a zelqio_status y responde con: la respuesta de zelqio_authority, y para cada tarea su identificador, proveedor, modelo, estado y un resumen del resultado.

Si una delegación falla o se rechaza, informa el error. No la sustituyas con create_agent, subagentes ni otro mecanismo, y no hagas tú el trabajo delegado.
```

Si el proveedor pide permiso para usar una herramienta de Zelqio, se responde en su conversación. `assistant` solo admite la capacidad `docs`, que Zelqio trata como escritura: esa tarea recibe su propio worktree y el «solo lectura» es por encargo; por eso se comprueba después que no haya cambios.

**Qué comprobar** (en los registros, no en lo que afirme el coordinador):

| # | Comprobación | Dónde |
|---|---|---|
| 1 | La primera herramienta es `zelqio_authority` y responde `authoritative` | Conversación del coordinador |
| 2 | Coordinador `orchestrator` en su worktree; autoridad confirmada mientras está activo | Runs → inspector |
| 3 | Exactamente dos tareas hijas (la repetición no creó una tercera), con proveedor y modelo | Runs → inspector y Agents |
| 4 | Las dos tareas estuvieron en ejecución a la vez; si una terminó antes de empezar la otra, queda como «no observado» y se repite con encargos más largos | Runs mientras corren, o marcas de tiempo del registro |
| 5 | La tarea `assistant` usó el modelo gratuito, si se limitó el rol; si no, anotar el motivo | Runs / Resources |
| 6 | Un solo informe de resultados en la misma conversación | Conversación del coordinador |
| 7 | Run entregado sin notas de revisión; ninguna rama publicada ni PR | Runs y repositorio |
| 8 | La entrega Git del coordinador y de la tarea `assistant` dice «Sin cambios en Git» (`reviewer` no crea worktree) | Runs → inspector → entrega |

**Restaurar la autorización remota** (y el rol, si se cambió) solo tras la comprobación 8. «Entregado» no basta: la entrega Git se procesa después y, si siguiera pendiente, publicaría al recuperar el permiso. Con cualquier otro estado de entrega, mantenerla denegada y revisarlo antes.

Es un fallo, y se registra como tal, que el coordinador use otro mecanismo de delegación, que la primera respuesta no sea `authoritative`, que aparezca una tercera tarea o que alguna entrega tenga cambios (con el remoto denegado quedan en local). Tras la prueba, anotar el identificador del run para contrastar `runs.json` y la línea de tiempo.

## 11. Limitaciones que quedan

- Las herramientas de coordinación no se pueden confirmar antes de crear el agente (§2).
- Una invocación de herramienta no se puede atribuir a un turno (PASEO-C01, §3).
- No hay continuidad tras un run terminal (§7).
- La clave de idempotencia de New coordination vive mientras la pantalla siga abierta: tras salir de ella o recargar, se revisa Runs antes de repetir un arranque sin respuesta. El aviso «Coordinador creado» también se pierde al salir; el acceso queda en Runs → coordinador → Abrir conversación.
- La autoridad se muestra solo en coordinadores vivos.
- Observaciones no bloqueantes de la revisión de #205: el límite de 30 s para vincular la sesión cuenta las pausas, no la latencia del daemon, y retiene la cola mientras tanto; un error transitorio en la primera lectura aplaza el vínculo a la reconciliación (la autoridad responde `unverified` entretanto); la comparación de peticiones repetidas no incluye `complexity`.
- Agentes y workspaces de fondo siguen sin activarse (§6).

## 12. Primera coordinación real (2026-12-10)

La inició el propietario con el §10. Contraste de solo lectura contra los registros; no se repitió ni consumió cuota. Horas en UTC.

Entorno: Paseo 0.20.3, plugin en `ba537d1` sin cambios locales.

| Run | Rol y modelo | Cola → inicio → entregado | Git |
|---|---|---|---|
| `run-84b4904a` | coordinador, Codex `gpt-6.2-sol` | 03:30:05 → 03:30:52 → 04:00:01 | sin cambios |
| `run-314923f3` | `reviewer`, OpenCode `deepseek-v4.1-flash-free` | 03:56:40 → 03:56:51 → 03:59:15 | sin worktree |
| `run-698c6c60` | `assistant`, OpenCode `hy4-flash-free` | 03:57:59 → 03:58:22 → 03:58:59 | sin cambios |

| # (§10) | Resultado |
|---|---|
| 1, 2 | `zelqio_authority` respondió `authoritative`, con checkout listo (registro y confirmación visual del propietario) |
| 3 | Exactamente dos hijas. Tres llamadas de delegación, dos identificadores: la repetición no duplicó |
| 4 | Ejecución simultánea durante 37,7 s |
| 5 | Las dos hijas usaron modelos gratuitos |
| 6 | Un solo informe, en la misma conversación; dos turnos |
| 7 | Entregado con resultado `ok`; remoto denegado; las ramas locales siguen en la base, ninguna en el remoto y sin PR |
| 8 | Coordinador y `assistant`: entrega `no_changes`, worktrees retirados |

El propietario confirmó además el arranque desde New coordination, el árbol y el grafo en Agents y el historial de la conversación archivada.

**No acreditado con proveedores reales:** entrega remota, revisión independiente ligada a un SHA, recuperación por cuota y continuidad después de un run terminal.

**Observado:** la base fue `fix/automatic-root-activation` en `8710e5f3`, una rama antigua que el checkout principal tenía abierta (§14).

## 13. Duración del primer turno

Primer turno 27 min 43 s, segundo 17 s, ambos con esfuerzo bajo. En el primero, entre la llamada y la respuesta de `zelqio_authority` pasaron 484 s con 31 s de ejecución, y entre la primera `zelqio_delegate` y su respuesta 1032 s con 1 s de ejecución. Los workers tardaron menos de 3 minutos. Se deduce que el tiempo fue espera de aprobaciones: el turno se ejecutó con aprobaciones del usuario.

Causa: el ajuste de revisión de permisos estaba activado, pero `nativeReviewMode` elige `auto` antes que `auto-review`, y en Codex `auto` es «Default Permissions». El segundo turno se ejecutó ya con el revisor automático; los registros no dicen quién cambió el modo. Corrección propuesta, pendiente de aprobación: `docs/ux/S11-T10-next-proposals.md` §E. El SDK 0.20.3 no permite que un plugin declare una herramienta como de solo lectura.

## 14. Base Git de una coordinación

Causa: el plan toma la rama y el commit actuales del directorio elegido, y New coordination ofrece el directorio principal de cada proyecto. Corrección (#208): el panel muestra origen, rama, commit, cambios sin commit y distancia a la rama de integración según el último `fetch`; `runs.submit` arranca desde la base mostrada o rechaza; si faltan commits integrados pide una segunda pulsación. No cambia de rama ni hace `fetch`. Elegir otra base queda como propuesta.

**Revisión independiente** (otro proveedor, sobre el SHA exacto): cuatro rondas no aptas (`4d5ecb8`, `8cc9120`, `a72bdbb`, `7be6f85`: clave repetida que devolvía un run de otra base, arranques sin base mostrada, remoto de comparación equivocado, descargas en clones parciales y ventanas de recuperación) y aprobación de `64247b0`, integrado en `6b4af6a`. CI verde en Ubuntu, macOS y Windows; 1278 pruebas.

**Límites:** sin comprobar en la interfaz real de Paseo. La comparación es la del último `fetch`. En un clon parcial, el estado del checkout puede descargar objetos, como ya hacía antes de #208. Un directorio sin Git que se convierta en repositorio mientras el run espera en cola se aísla desde su HEAD de entonces.

## 14.1 Selector de base y «Coordinar aquí» en un Paseo aislado (2026-12-10)

Paseo 0.20.3 aislado, proveedores sintéticos, un repositorio con remoto local y workspaces en la rama principal, en un worktree creado por Paseo y en un worktree atrasado creado a mano.

- Botón de cabecera, menú «···» en anchura móvil emulada y Command Center; claro y oscuro, EN y ES.
- Desde el workspace atrasado se preseleccionó Integración; la coordinadora arrancó con la base `origin/main` registrada, el checkout siguió en su rama, respondió autoritativa y delegó dos tareas. Esas tareas fallaron porque el escenario no libera su compuerta sintética: no se verificó su resultado.
- Un worktree creado por Paseo conserva el proyecto y sus ajustes. Uno creado a mano figura como proyecto propio y usa los suyos.
- Revisión independiente de #213: una ronda no apta (conexión del runtime al abrir Flow, comportamiento anterior, retirada tras la evidencia) y aprobación de `2e35295`.
- No se probó la aplicación móvil nativa ni un dispositivo físico.

## 15. Siguiente escenario: desarrollo real con entrega por PR (lo inicia el propietario)

Acredita coordinador autorizado, implementación delegada y enrutada, worktree desde la base elegida, verificación delegada, revisión independiente sobre el SHA exacto, PR sin fusión y conservación del trabajo ante bloqueos. Consume cuota de Codex y de los proveedores gratuitos, y de Claude solo si revisa.

### 15.1 Qué se comprobó antes (código y prueba temporal, sin proveedores reales)

- **El candidato revisado es el que se entrega** si hay un solo escritor a la vez y el coordinador no edita: la integración avanza la rama del coordinador (`fast-forward`) hasta el commit del worker, y ese SHA es el que se sube.
- **No lo es** si el coordinador edita o commitea, o si dos escritores producen un commit de integración: ese hash no está registrado como entrega de ninguna tarea y su revisión no cuenta.
- **La revisión necesita `dependsOn` sobre la implementación.** Sin él, el orden de candidatos de `reviewer` elige primero OpenCode, el mismo proveedor que implementa. Con él, prefiere otro: no hace falta cambiar roles.
- **Una segunda revisión no es independiente** si repite proveedor: la primera cuenta como participante. El encargo no itera.
- **La rama se llama `feat/…` aunque el objetivo empiece por `fix:`.** Con la primera línea exacta de abajo es `feat/identify-the-root-coordinator-in-the-run-<id>`, y la concesión la admite; subir a `main`, fusionar u otra rama quedan denegados.
- **El PR se crea aunque el veredicto falte o sea negativo:** la entrega no lo exige. El propietario lo comprueba antes de fusionar.

### 15.2 Preparación (la hace el propietario)

1. Actualizar la instalación según `docs/COMPATIBILITY.md`.
2. En el repositorio, `git fetch origin` (no cambia tu checkout). No hace falta pasar a `main`.
3. Autorización remota: la **global** debe estar en «Por proyecto». La global es un techo: si está en «Denegada», el ajuste del proyecto no tiene efecto y la entrega queda `remote_denied` (así ocurrió el 2026-12-10, por una instrucción errónea de una versión anterior de este paso). «Por proyecto» no publica por sí sola: cada repositorio necesita además su entrada en `git-projects.json`, y las entregas ya marcadas `remote_denied` no se reintentan.
4. Crear `git-projects.json` en el directorio de datos de Zelqio (`.zelqio-flow` en tu carpeta de usuario). Si ya existe, añadir la entrada. En `commonDir`, la ruta con barras normales:

```json
[{ "commonDir": "<ruta-del-repositorio>/.git", "base": "main", "origin": "dxsarango/zelqio-flow",
   "policy": { "project": [
     { "effect": "allow", "action": "git.push", "resource": "dxsarango/zelqio-flow:refs/heads/feat/identify-the-root-coordinator-in-the-run-*" },
     { "effect": "allow", "action": "pr.create", "resource": "dxsarango/zelqio-flow:refs/heads/main" } ] } }]
```

5. `gh` autenticado con permiso de escritura en el repositorio. Consumo adicional, MiMo y modelos locales apagados.

### 15.3 Arranque

New coordination → proyecto → **Base: Integración** (`origin/main`) (si no hay selector, la base mostrada debe ser `main` al día) → comprobar coordinador **Codex** (si propone Claude, esperar a que Codex tenga cuota), remoto «por proyecto», Smart Review y consumo adicional desactivado → pegar el objetivo sin cambiar la primera línea.

```text
fix: identify the root coordinator in the run inspector

En el inspector de Runs, la ejecución raíz que coordina muestra "This run has no coordinator" ("Esta ejecución no tiene coordinadora"). Debe identificarse como la coordinadora raíz, en inglés y español. Una raíz que no coordina conserva el texto actual. Cambio pequeño con su prueba; sin tocar servidor, permisos ni esquemas.

Reglas:
1. Primera acción: zelqio_authority. Continúa solo si responde "authoritative".
2. No edites archivos ni crees commits: el candidato revisado debe ser el que se entrega.
3. Delega la implementación (zelqio_delegate, role "developer", capability "implement", key "impl-1"). Termina tu turno y espera el informe.
4. Con el informe, toma el hash completo entregado por esa tarea (zelqio_status) y delega en el mismo turno, ambas con dependsOn sobre el id de impl-1:
   a) role "qa", capability "test", key "qa-1": "Ejecuta npm ci y npm run check. No modifiques archivos. Informa el resultado."
   b) role "reviewer", capability "review", key "rev-1": un encargo de solo lectura que revise ese commit y nombre únicamente su hash completo, ningún otro.
5. Cuando terminen, comprueba que la entrega de qa-1 no tenga cambios y registra el veredicto con zelqio_review para ese hash.
6. Si el veredicto pide cambios, qa-1 produjo cambios o aparece otro hash, no corrijas: informa el punto exacto y termina.
7. Informa identificadores, proveedores, modelos, hash revisado, veredicto, si cuenta como independiente y el estado de la entrega. No fusiones.
```

Los permisos que pidan los agentes se responden en su conversación; no actives aceptación automática.

### 15.4 Qué comprobar

| # | Comprobación | Dónde |
|---|---|---|
| 1 | `authoritative` como primera herramienta; coordinadora en su worktree desde `origin/main` | Conversación, Runs → inspector |
| 2 | Implementación en OpenCode; revisión en un proveedor distinto del coordinador y del implementador | Runs / Agents |
| 3 | Un PR hacia `main` cuyo commit es el hash revisado | `gh pr view` |
| 4 | `zelqio_review` registrado como independiente y `npm run check` correcto | Conversación |
| 5 | PR sin fusionar; ninguna otra rama publicada | Repositorio |

Si algo se bloquea (por ejemplo `remote_base_changed` porque `main` avanzó tras el `fetch`, o `remote_denied`), anotar el motivo exacto y conservar ramas y worktrees. Al terminar, retirar la entrada de `git-projects.json` y la autorización del proyecto si no se quieren mantener.

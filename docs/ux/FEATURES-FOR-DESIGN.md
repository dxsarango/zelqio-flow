# Funcionalidades backend pendientes de superficie

**Propósito:** servir de referencia funcional para la revisión integral S08-T04. No define disposición, estilo, componentes visuales ni navegación. Describe contratos, estados y acciones que el backend expone y que no tienen pantalla o solo tienen una cobertura parcial.

Los textos EN/ES de las tablas se proponen para estados que hoy no tienen traducción contextual, salvo donde se indica que ya existen. No implican que el host, GitHub o los proveedores hayan sido probados visualmente.

## Alcance y estado de las superficies

`index.server.ts` registra las RPC del servidor; `shared/rpc.ts` antepone `zelqio.` al nombre y envuelve cada resultado como `{ ok: true, data }` o `{ ok: false, error: { code, message, retryable } }`. La búsqueda del cliente confirma que no llama a `activity.get`, `evidence.preview`, `runs.submit` ni `routing.preview`. La pantalla de ejecuciones sí llama a `runs.list`, `runs.cancel` y `deliveries.decide`; Ajustes consume proyectos, proveedores y las acciones de datos locales.

| Capacidad | Situación funcional comprobada |
|---|---|
| Actividad agregada (`activity.get`) | Sin consumidor en `client/`; no entrega texto de prompts, títulos, resultados ni errores. |
| Evidencia de entrega (`evidence.preview`) | Sin consumidor en `client/`; la aprobación actual no carga evidencia antes de decidir. |
| Crear una ejecución (`runs.submit`) | RPC registrada, sin formulario en `client/`; las ejecuciones de producto nacen actualmente de Automatic o de la delegación nativa. |
| Asesoría de routing (`routing.preview`) | RPC de solo lectura, sin consumidor en `client/`; el resultado es asesoría y declara la cuota como `unbound`. |
| Aprobación local (`deliveries.decide`) | Acciones Aprobar/Rechazar parciales: solo para una aprobación pendiente concreta, sin verificación de identidad ni evidencia previa en pantalla. |
| Proyecto y sesión | Ajustes por proyecto ya están parcialmente disponibles; no hay entrada de ajustes de sesión. |
| Proveedores y modelos | La autorización global existe; cuota e información de proveedor no están vinculadas a modelos y hay estados que la pantalla no explica. |
| Power Management | Se configuran `preventSleep` y `suspendOnFinish`; `power.state` (solo lectura) y `power.cancel-suspend` existen, pero la suspensión real no está implementada (`suspendSupported:false`). |
| Retención y exportación | Las acciones existen en Ajustes; la exportación solo devuelve JSON mínimo y los fallos de borrado se resumen de forma demasiado amplia. |

Fuentes principales: [index.server.ts](../../index.server.ts), [shared/rpc.ts](../../shared/rpc.ts), [client/status.tsx](../../client/status.tsx), [client/settings.tsx](../../client/settings.tsx), [docs/UX-BACKLOG.md](../UX-BACKLOG.md) y el inventario de superficies [S08-T04-inventory.md](S08-T04-inventory.md). El inventario previo es un apoyo para localizar superficies; los contratos de este documento se cotejaron con el código actual citado en cada sección.

## Actividad (`zelqio.activity.get`)

**Propósito:** obtener un resumen local y de solo lectura de ejecuciones y de los proveedores presentes en sus registros. El RPC no consulta conversaciones, GitHub ni comandos.

**Contrato** — [shared/activity.ts](../../shared/activity.ts), [server/activity-view.ts](../../server/activity-view.ts), [server/activity-projection.ts](../../server/activity-projection.ts), registro en [index.server.ts](../../index.server.ts):

- Entrada estricta: `{ limit?: integer }`; si se omite usa 50; rango permitido 1–200.
- Salida: `{ generatedAt, totalRuns, truncated, providers, runs }`.
- Cada ejecución contiene `id`, `parentRunId`, `childRunIds`, `role`, `status`, `attention`, `stalled`, `deliveryState`, `outcome`, `attempts`, `provider`, `lastEvent`, conteos por tipo de historial y fechas `createdAt`/`updatedAt`. Se ordenan por modificación descendente y se limita la lista solicitada. No incluye `prompt`, `title`, `result` ni `error`.
- Cada proveedor contiene `providerId`, actividad (`active`, `inactive`, `interrupted`, `obsolete`, `unknown`) con frescura `{ status, ageMs, maxAgeMs }`, cuota (`verified`, `stale`, `unknown`, `exhausted`, `reset`) con la misma forma de frescura, `blockers` y `reentry`.

**Límites y estados:** el proveedor solo se incluye si aparece en `current` o `suspended` de una ejecución. Esta proyección pasa deliberadamente una instantánea de informes vacía y no disponible; por tanto, su cuota sale `unknown`, nunca `verified`, aunque `usage.list` tenga informes. La actividad no tiene una observación fina por proveedor: se deriva de la última actualización de la ejecución o de la suspensión. `truncated=true` significa que hay más ejecuciones que las devueltas. No existe aquí una acción de mutación.

**Acciones posibles para una persona:** consultar el resumen, identificar ejecuciones que requieren atención y abrir su detalle por `id`; para consultar informes de cuota debe usarse la fuente separada `usage.list`. Reintentar una lectura es una decisión de la futura superficie, no una operación que cambie estado.

**Errores:** `limit` inválido produce `invalid_input`; los fallos no previstos se normalizan como `internal`. Como en toda RPC, la lectura requiere que Paseo esté conectado y que el almacenamiento de ejecuciones pueda leerse. Los errores concretos no se incluyen en el objeto `ActivityData`.

## Listado paginado y detalle de ejecuciones (`zelqio.runs.page`, `zelqio.runs.get`)

**Propósito:** que la futura pantalla de Ejecuciones (handoff 5.2) muestre lista e inspector sin recibir el registro completo. `runs.list` no cambia y sigue devolviendo todos los `RunRecord` con prompt, contexto de relevo y resultado completos; estas dos RPC son aditivas, de solo lectura y no entregan conversaciones. La lista no contiene texto largo; el detalle solo contiene extractos acotados.

**Contrato** — [shared/run-views.ts](../../shared/run-views.ts), [server/run-views.ts](../../server/run-views.ts), registro en [index.server.ts](../../index.server.ts):

- `runs.page`, entrada estricta: `{ cursor?, limit?, status?, projectKey?, provider?, parentRunId? }`. `limit` 1–100 (25 si se omite); `status` es un `runStatus`; `provider` compara con `current.provider`; `parentRunId` con un id selecciona los hijos de esa ejecución y con `null` solo las ejecuciones raíz. Los filtros se combinan con AND.
- `runs.page`, salida: `{ items, nextCursor, total, generatedAt }`. `total` cuenta las ejecuciones que cumplen los filtros, no solo la página. `nextCursor` es `null` en la última página.
- Orden: `updatedAt` descendente y, a igualdad, `id` ascendente. El cursor es opaco (base64url de `{updatedAt, id}`) y marca una posición, no una página: si entran o cambian ejecuciones antes de esa posición, la página siguiente no se desplaza ni repite elementos. Un cursor manipulado, mal formado o con otra codificación se rechaza con `invalid_input`. Un filtro distinto del usado al obtener el cursor es decisión de la pantalla; conviene descartar el cursor al cambiar de filtro.
- Cada `RunSummary`: `id`, `parentRunId`, `title` (recortado a 120, `null` si no existe), `role`, `capability`, `status`, `attention`, `stalled`, `outcome` (`{ state: ok|needs_review, notes }` con como máximo 3 notas de 120 caracteres, o `null`), `delivery` (`state`, `reason`, `sha`, `prUrl`, `iteration`, `approval: { expiresAt }`; los campos ausentes son `null`), `current` (`provider`, `model`, `agentId`, o `null`), `attempts`, `effective` (`strategy`, `mode`, `workflow`, `remoteAuthorization`, o `null` en estado antiguo), `projectKey` (el guardado o el derivado del directorio, igual que `projects.list`), `createdAt`, `updatedAt`, `resumeAt` y `history` (conteo por tipo de evento). No incluye prompt, resultado, error, contexto de relevo (`handoff`), historial completo ni `userBaseline`.
- `runs.get`, entrada estricta: `{ id }`. Salida: todo el resumen más `prompt`, `result` y `error` como `{ text, truncated }` (extractos de 500, 4000 y 400 caracteres; `result` y `error` son `null` si no hay texto), `events` (`kind`, `at`, `provider`, `model`, `agentId`, `note` recortada a 300; `null` donde falta), `childRunIds` y `generatedAt`. `truncated=true` significa que hay más texto del mostrado; la pantalla debe indicarlo y no presentar el extracto como completo.
- Los secretos ya se redactan al escribir; ambas RPC vuelven a aplicar `redactSecrets` a todo texto libre (título, notas, motivo, extractos y notas de eventos) antes de recortar.

**Frescura y efectos:** igual que `runs.list`, cada llamada espera a que el plugin esté listo, ejecuta una pasada de `runs.tick()` y sincroniza la gestión de energía; no hay ningún otro efecto. Nada de lo que envía quien llama selecciona rutas, SHA ni comandos: el SHA y el PR salen siempre del registro.

**Estados y acciones:** los estados son los de `runStatus` y de `delivery.state`; un campo `null` significa desconocido o ausente, nunca éxito. Las acciones siguen siendo las existentes (`runs.cancel`, `deliveries.decide`); estas RPC no las ejecutan. `approval.expiresAt` solo indica cuándo caduca una aprobación pendiente; el identificador y la revisión de política siguen en `runs.list`.

**Errores:** entrada fuera de contrato → `invalid_input` (también un `cursor` inválido); `runs.get` con un `id` inexistente → `not_found`; fallos inesperados → `internal`; Paseo no conectado o almacenamiento ilegible, como en el resto de RPC.

## Preview de evidencia (`zelqio.evidence.preview`)

**Propósito:** mostrar qué evidencia de un candidato ya está guardada en el registro local y si satisface la política local de proyección. No consulta GitHub, no ejecuta comandos ni escribe datos.

**Contrato** — [shared/evidence-preview.ts](../../shared/evidence-preview.ts), [server/evidence-preview.ts](../../server/evidence-preview.ts), registro en [index.server.ts](../../index.server.ts):

- Entrada estricta: `{ runId }`, con id de 1–128 caracteres (`A–Z`, `a–z`, dígitos, `_`, `.`, `-`). El SHA candidato se toma del registro de la ejecución, nunca de la entrada.
- Salida sin candidato: `{ available: false, reason: "no_candidate" }`.
- Salida con candidato: `{ available: true, deliveryState, prUrl?, projection }`. `projection` contiene `candidateSha`, listas `evidence.local` y `evidence.ci` (cada check: `command`, `required`, `status`, `hasStaleEvidence`, `limitations`), `preview.health`, `preview.observedAt` y `ready`.
- Estados de check: `PASS`, `FAIL`, `BLOCKED`, `NOT_RUN`, `stale`, `unknown`; limitaciones: `synthetic`, `partial_coverage`, `environment_unavailable`. Salud del preview: `healthy`, `unhealthy`, `unknown`, `stale`.

**Límite importante de la proyección actual:** se genera un check local “agent outcome” y otro de CI “pull request checks”. El check local es `BLOCKED` si el resultado es `needs_review` y, de lo contrario, `NOT_RUN`; no representa un test local. CI se marca `PASS` únicamente para `merged` o `integrated`, `BLOCKED` para `blocked` y `NOT_RUN` en los otros estados. No se incluyen observaciones de preview. Ambos checks son obligatorios; por ello esta proyección actual no puede producir `ready=true`. No tratarla como prueba de checks ni como autorización para aprobar o fusionar.

**Acciones posibles:** consultar/actualizar el estado de evidencia, inspeccionar el PR si `prUrl` está presente y decidir por separado según evidencia confiable. Este RPC no aprueba, rechaza ni cambia una entrega.

**Errores:** entrada mal formada → `invalid_input`; `runId` inexistente → `not_found`; falta de SHA → respuesta válida `available:false`, no error. Fallos inesperados → `internal`.

## Aprobación local de entrega (`zelqio.deliveries.decide`)

**Propósito:** aprobar o rechazar una solicitud local de aprobación de fusión ligada a una ejecución y a un único candidato/política.

**Contrato** — [shared/runs.ts](../../shared/runs.ts), [client/format.ts](../../client/format.ts), [client/status.tsx](../../client/status.tsx), [server/git-delivery.ts](../../server/git-delivery.ts), registro en [index.server.ts](../../index.server.ts):

- Entrada estricta: `runId`, `outcome: "approved" | "rejected"`, `candidateSha` (SHA hexadecimal de 40 o 64 caracteres), `policyRevision` y `approvalId` (referencias de 1–128 caracteres).
- Salida: el `RunRecord` de esa ejecución.
- El cliente solo forma la entrada si `delivery.state === "review"`, `delivery.reason === "human_approval_required"` y hay SHA y aprobación. Envía los cuatro identificadores de vinculación; no acepta un aprobador indicado por el cliente.
- El servidor vuelve a comparar `approvalId`, SHA y revisión de política con la solicitud pendiente antes de registrar la decisión. Una aprobación local caduca a las 24 horas. Rechazar se refleja como entrega `blocked` con `rejected_by_owner` en una evaluación posterior; aprobar registra la decisión, pero no confirma por sí sola que la fusión haya ocurrido.
- **Límite de seguridad:** `approverRef` se guarda como `owner`, pero la ruta local no verifica quién pulsó el botón. Todo cliente con acceso a la RPC puede enviarla. La UI existente ya advierte que no verifica quién decide (`runs.approvalNote`). No presentar esta operación como identidad autenticada ni como revisión verificada de GitHub.

**Estados/acciones actuales:** la pantalla presenta Aprobar/Rechazar solo en la condición anterior y puede abrir el PR cuando tiene URL. No carga `evidence.preview`, no muestra `approval.expiresAt`, ni tiene un estado distinto para una aprobación caducada, invalidada o rechazada. Ante fallo, muestra un error genérico y permite recargar/reintentar; el servidor rechaza la decisión obsoleta en lugar de aplicarla a otro candidato.

**Errores:** ejecución inexistente → `not_found`; solicitud, SHA, política o id de aprobación sin coincidencia → `invalid_input` (“No pending approval matches this candidate.”); contrato inválido → `invalid_input`; error inesperado → `internal`. Una decisión válida debe refrescar la ejecución para obtener el siguiente estado de entrega.

## Entrega Git: estados y motivos

**Contrato:** `RunDelivery` en [shared/runs.ts](../../shared/runs.ts) admite los estados `pending`, `no_changes`, `local`, `remote_denied`, `review`, `checks`, `merged`, `direct`, `integrated`, `blocked`, `unmanaged` y `manual`. Incluye opcionalmente SHA, URL del PR, `reason`, comando `next`, `nextAt`, contador `polls`, flags `retired`/`retained` y aprobación `{ id, policyRevision, expiresAt }`. El tipo de `reason` es `string` de hasta 200 caracteres; **no es un enum**. Los motivos reales se producen en [server/git-delivery.ts](../../server/git-delivery.ts) y [server/delivery-decision.ts](../../server/delivery-decision.ts).

| Estado | Significado funcional comprobado | Acción que puede tomar la persona |
|---|---|---|
| `pending` | Preparación o continuación de una entrega aún no resuelta. | Actualizar y consultar la transición; no inferir que ya se publicó. |
| `no_changes` | El candidato coincide con la base o no hubo cambios atribuibles. | Revisar el resultado de la ejecución. |
| `local` | Commit disponible solo localmente. | Revisar la rama; autorizar destino/configuración solo según política vigente. |
| `remote_denied` | El trabajo queda local porque no hay autorización efectiva para publicar. | Revisar la autorización del proyecto y las acciones Git concedidas. |
| `review` | Un control requiere revisión, autorización o evidencia adicional. | Leer motivo, candidato y PR; aprobar solo cuando hay una solicitud `human_approval_required` vigente, o completar revisión requerida en GitHub. |
| `checks` | Se espera comprobación del PR o GitHub aún no informa `mergeable`. | Esperar/actualizar; comprobar el SHA exacto. |
| `merged` | PR confirmado como integrado; `reason: review_deferred` puede indicar que queda una revisión diferida. | Verificar SHA/PR y cumplir la revisión que siga pendiente. |
| `direct` | Integración directa verificada. | Revisar SHA y resultado. |
| `integrated` | Cambios de tarea delegada integrados en la rama del coordinador. | Revisar el estado final del coordinador. |
| `blocked` | Una comprobación o efecto no se pudo verificar, o fue rechazado/cerrado. | Leer el motivo y resolverlo manualmente o esperar si `nextAt` lo permite; no reintentar efectos a ciegas. |
| `unmanaged` | Sesión nativa sin checkout que Zelqio pueda gestionar para la entrega. | Revisar y entregar desde el espacio de trabajo nativo. |
| `manual` | Hace falta una acción Git manual; `next` puede traer el comando exacto. | Inspeccionar rama/checkout y seguir el paso solo si es seguro. |

La pantalla actual traduce los nombres de esos estados en `client/resources.ts`, pero no traduce el motivo para `review` o `blocked`; solo tiene textos para los motivos manuales `main_checkout`, `baseline_dirty` y `checkout_moved`, y una excepción para `review_deferred`. Por tanto, un estado genérico no explica por qué se detuvo la entrega.

### Motivos que deben poder explicarse

El siguiente conjunto recoge motivos emitidos por el código actual y motivos del evaluador compartido que pueden llegar a `delivery.reason`. Las cadenas de ejemplo son copy propuesto, no texto actual. Un motivo no enumerado no debe mostrarse como éxito: conservar un mensaje de bloqueo genérico y un identificador de diagnóstico saneado.

| Motivo(s) | EN | ES |
|---|---|---|
| `human_approval_required` | Your approval is needed for this exact candidate. | Se necesita tu aprobación para este candidato exacto. |
| `awaiting_github_review` | Waiting for the required GitHub review on this commit. | A la espera de la revisión requerida en GitHub para este commit. |
| `github_changes_requested` | A GitHub reviewer requested changes to this commit. | Una persona revisora de GitHub solicitó cambios en este commit. |
| `github_approval_stale` | The GitHub approval no longer applies to this commit. | La aprobación de GitHub ya no corresponde a este commit. |
| `approval_expired` | This approval expired. Review the current candidate before deciding again. | Esta aprobación caducó. Revisa el candidato actual antes de volver a decidir. |
| `approval_invalidated` | The candidate or policy changed, so the previous approval is no longer valid. | Cambió el candidato o la política; la aprobación anterior ya no es válida. |
| `approval_unavailable` | The approval request could not be saved. No decision was applied. | No se pudo guardar la solicitud de aprobación. No se aplicó ninguna decisión. |
| `rejected_by_owner` | This delivery was rejected and remains blocked. | Se rechazó esta entrega y sigue bloqueada. |
| `merge_not_authorized`, `authorization_required` | This destination does not authorize the requested merge. | Este destino no autoriza la fusión solicitada. |
| `authorization_scope_mismatch`, `evidence_scope_mismatch` | The approval or evidence is for a different project, action, destination, policy, or commit. | La aprobación o evidencia corresponde a otro proyecto, acción, destino, política o commit. |
| `authorization_expired` | The authorization expired before the operation could be applied. | La autorización caducó antes de poder aplicar la operación. |
| `protections_unverified` | Repository protections or review evidence could not be verified. | No se pudieron verificar las protecciones del repositorio o la evidencia de revisión. |
| `checks_unverified` | Required checks are missing, pending, failed, or could not be verified. | Faltan comprobaciones requeridas, siguen pendientes, fallaron o no se pudieron verificar. |
| `merge_queue_required` | This repository requires a merge queue; the plugin did not bypass it. | Este repositorio requiere una cola de fusión; el plugin no la omitió. |
| `merge_evidence_changed` | The commit, checks, review, or merge conditions changed during revalidation. | Cambiaron el commit, las comprobaciones, la revisión o las condiciones de fusión al volver a verificarlas. |
| `pull_request_changed` | The pull request no longer matches the recorded candidate. | El pull request ya no coincide con el candidato registrado. |
| `pull_request_closed` | The pull request is closed and was not merged. | El pull request está cerrado y no se fusionó. |
| `pull_request_unverified` | The pull request could not be matched to the expected branch and commit. | No se pudo vincular el pull request con la rama y el commit esperados. |
| `integration_unverified`, `acceptance_unverified`, `validation_environment_required`, `independent_review_required` | A required integration, acceptance, review, or validation condition is not verified. | No se verificó una condición requerida de integración, aceptación, revisión o validación. |
| `unknown_risk` | The change risk could not be classified safely; automatic integration is blocked. | No se pudo clasificar el riesgo del cambio con seguridad; se bloqueó la integración automática. |
| `deferred_review_required`, `deferred_review_scope_mismatch`, `deferred_review_expired`, `deferred_review_ended` | The deferred review is missing, expired, ended, or does not match this candidate. | La revisión diferida falta, caducó, terminó o no corresponde a este candidato. |
| `unsafe_git_config` | Repository Git configuration could run untrusted behavior; delivery stopped. | La configuración Git del repositorio podría ejecutar comportamiento no confiable; se detuvo la entrega. |
| `sensitive_content`, `unverified_content` | Sensitive or unverified content was found; it was not published. | Se encontró contenido sensible o no verificable; no se publicó. |
| `isolation_unverified`, `worktree_changed`, `base_diverged`, `operation_target_changed`, `integration_target_changed`, `integration_worktree_dirty`, `integration_conflict` | The checkout, base, or integration target changed or could not be verified. Review the branches before continuing. | Cambió el checkout, la base o el destino de integración, o no se pudieron verificar. Revisa las ramas antes de continuar. |
| `remote_changed`, `remote_rewrite_unverified`, `remote_ref_unverified`, `remote_ref_changed`, `remote_base_changed`, `remote_permissions_unverified`, `fork_unverified`, `publication_branch_unverified`, `remote_access_denied`, `delivery_settings_changed` | The destination, remote, permissions, or delivery settings changed or could not be verified. No further publication is authorized. | Cambiaron el destino, remoto, permisos o ajustes de entrega, o no se pudieron verificar. No hay autorización para continuar la publicación. |
| `operation_in_progress`, `operation_pending` | Another Git operation is still in progress or pending reconciliation. | Hay otra operación Git en curso o pendiente de conciliación. |
| `operation_uncertain`, `git_evidence_unavailable` | The result of a Git operation could not be verified. Keep the work and wait for reconciliation; do not repeat it manually yet. | No se pudo verificar el resultado de una operación Git. Conserva el trabajo y espera la conciliación; no la repitas manualmente todavía. |
| `uncertain_retries_exhausted` | Git could not verify the operation after its bounded retries. Manual review is required. | Git no pudo verificar la operación tras los reintentos limitados. Se requiere revisión manual. |
| `checkout_taken_over` | You continued working in the checkout, so automatic delivery stopped. | Seguiste trabajando en el checkout; se detuvo la entrega automática. |
| `review_deferred` | The change was integrated under deferred review; owner review is still pending. | El cambio se integró con revisión diferida; la revisión del propietario sigue pendiente. |
| `main_checkout`, `baseline_dirty`, `checkout_moved` | The checkout is not safe for automatic delivery. Follow the provided manual Git step only after reviewing your changes. | El checkout no es seguro para una entrega automática. Sigue el paso Git manual indicado solo después de revisar tus cambios. |

Los motivos listados incluyen los ejemplos solicitados: `awaiting_github_review`, `github_changes_requested`, `github_approval_stale`, `merge_evidence_changed`, `pull_request_changed`, `unsafe_git_config` y `uncertain_retries_exhausted`. **No se encontró ningún código `autopilot_*` en los archivos TypeScript inspeccionados.** `autopilot` sí es un modo de trabajo; cuando su clasificador no puede determinar el riesgo, el motivo compartido es `unknown_risk`, junto con motivos genéricos del evaluador. No inventar claves `autopilot_*`.

## Resultado, espera de cuota y relevo

**Contrato** — [shared/runs.ts](../../shared/runs.ts), [server/run-manager.ts](../../server/run-manager.ts):

- `status`: `queued`, `running`, `waiting_quota`, `delivered`, `failed`, `cancelled`.
- `outcome`: `null` o `{ state: "ok" | "needs_review", notes: string[] }`; máximo cinco notas de hasta 200 caracteres. `ok` significa que no se detectaron los indicios implementados de fallo en tareas delegadas o herramientas; **no demuestra que se haya cumplido el objetivo**. `needs_review` se genera por fallos/paradas de tareas delegadas o fallos de herramientas reportados en el último turno.
- `attention` es un booleano general; puede reflejar permisos pendientes, una ejecución estancada o falta repetida de verificación de cuota. `stall.lastProgressAt` está presente solo cuando se detecta falta prolongada de progreso.
- `unverifiedChecks` cuenta las comprobaciones consecutivas que no verifican que el límite terminó. Desde seis, el run mantiene `waiting_quota`, marca `attention=true` y aumenta progresivamente la espera hasta un máximo de seis horas entre verificaciones. No se convierte en fallo solo por no poder verificar cuota. Al confirmar reanudación, el contador vuelve a cero.
- `handoff` opcional guarda antes del lanzamiento de reemplazo: clave, motivo (`quota`, `agent_lost`, `interrupted`), agente y época origen, proveedor/modelo destino y prompt de continuación. Si el daemon reinicia, se reutiliza el destino y la clave registrados para no elegir otro ni crear dos intentos distintos. El objeto se limpia al confirmar el nuevo agente. Los caminos actuales observados producen `quota` y `agent_lost`; `interrupted` existe en el contrato, pero no se encontró un productor en `server/run-manager.ts`.
- `pending` es `null` o `{ kind: "create" | "resume" | "report", key }`; `history` admite `queued`, `started`, `exhausted`, `reassigned`, `waiting`, `resumed`, `delivered`, `failed`, `cancelled`, `stalled`, `progress`. La pantalla actual no expone el contador de cuota, el objeto `handoff`, las operaciones pendientes ni el historial completo.

**Acciones de la persona:** revisar el agente en Paseo cuando hay permisos o falta de progreso; esperar mientras se verifica cuota; detener la coordinación si procede; examinar la nota de `needs_review` y tareas/herramientas implicadas. `runs.cancel` no cancela necesariamente la sesión raíz de Paseo: para la raíz detiene la coordinación; el comportamiento de hijos activos es distinto. No ofrecer “reintentar cuota” como si el RPC permitiera forzar un reset.

**Errores/casos:** si no hay destino autorizado, la ejecución puede terminar `failed` con un error “No authorized model is available …”; esto es distinto de cuota desconocida. Agente desaparecido o archivado puede terminar en fallo; la reasignación solo ocurre si hay intentos y destino permitido. Datos de proveedor que no verifican recuperación mantienen la espera y requieren atención tras el umbral. El texto de notas y errores de ejecución llega en inglés desde el servidor y no está traducido en el cliente actual.

### Recuperación del almacenamiento (`runs.list`)

Entrada `{}`; salida `{ runs: RunRecord[], storageRecovery?: "recovered_from_backup" }`, según [shared/runs.ts](../../shared/runs.ts) y [index.server.ts](../../index.server.ts). El campo opcional indica que la carga inicial de `runs` se recuperó desde su backup. El servidor no informa antigüedad, número de registros perdidos ni una causa más específica. Actualmente el cliente ignora el campo; no ofrece acción de recuperar/descartar ni aviso traducido. Debe comunicarse que hubo recuperación, sin afirmar que el backup contiene los cambios más recientes.

## Creación y ajustes por ámbito

### Ejecución / sesión (`zelqio.runs.submit`)

**Propósito:** crear una ejecución supervisada y obtener el `RunRecord` resultante. No hay formulario cliente para esta RPC en la revisión actual.

Entrada de [shared/runs.ts](../../shared/runs.ts): `prompt` requerido, recortado y de 1–20 000 caracteres; `title?` de 1–100; `cwd` ruta local absoluta (no UNC ni ruta de dispositivo); `role` con valor por defecto `developer`; `capability` por defecto `implement`; `complexity?` (`low`, `medium`, `high`); `strategy?` y `mode?` como anulaciones para esta sesión. Salida: `RunRecord`. No recibe un modelo explícito ni concede autorización de proveedor, cuota, facturación, Git remoto o permisos.

Una sesión solo puede cambiar `strategy` y `mode`; el modo no puede tener más autonomía que el ámbito de proyecto. Si intenta elevarlo, se conserva el modo permitido y la resolución registra `session_elevation_blocked`. La resolución efectiva del run incluye estrategia, modo, flujo Git y autorización remota; no guarda en `effective` la procedencia de cada campo. No existe pantalla de entrada para estas anulaciones ni para iniciar una tarea con `runs.submit`.

Errores: entrada/ruta/prompt inválidos → `invalid_input`; rol desconocido → `invalid_input`; la ausencia de modelo elegible puede producir un run fallido en vez de un error RPC de envío. La persona podría iniciar una tarea, elegir rol/capacidad/complejidad y ajustar modo/estrategia dentro de los límites si se expone una superficie; no puede escoger un destino de cuota no verificado.

### Proyecto y ajustes globales

Los ajustes generales se registran como configuración `host` mediante [shared/settings.ts](../../shared/settings.ts) y [server/settings.ts](../../server/settings.ts); no existe un RPC independiente de lectura/escritura en `index.server.ts`. Los ajustes de proyecto actuales en `client/settings.tsx` son parciales, no una pantalla de ejecución.

- `projects.list` acepta `{}` y devuelve `{ projects: [{ key, name }] }`. `key` deriva del directorio normalizado; la lista agrega proyectos vistos en runs y espacios de trabajo de Paseo, ordena y limita a 200. Un fallo al listar espacios de trabajo de Paseo no elimina los proyectos ya conocidos por runs.
- Proyecto puede anular `strategy`, `mode`, flujo Git y autorización remota; elevación requiere `elevatedConfirmed`. La autorización global `denied` siempre prevalece; un ámbito inferior puede restringir, no ampliar, lo que el superior niega. El proyecto no anula financiación, autorización de modelos ni permiso de consumo.
- Sesión solo anula estrategia/modo a través de `runs.submit`; no hay selector de anulaciones por run en cliente. `RunRecord.overrides` conserva la solicitud y `effective` los valores resueltos cuando inició.
- Estados/acciones presentes en Ajustes: agregar/eliminar overrides, elegir heredar, revisar valores efectivos y su origen, confirmar modos elevados; guardar o descartar el borrador general. Errores de carga/guardado/conflicto de revisión deben conservarse como estados distintos.

## Autorización de proveedores/modelos y cuota

**Contratos** — [shared/providers.ts](../../shared/providers.ts), [shared/usage.ts](../../shared/usage.ts), [shared/settings.ts](../../shared/settings.ts), [shared/routing-preview.ts](../../shared/routing-preview.ts), [shared/roles.ts](../../shared/roles.ts), [index.server.ts](../../index.server.ts):

- `providers.list({})` devuelve `providers[]`, `generatedAt` y `snapshotHash?`. Cada proveedor incluye id/etiqueta, estado (`ready`, `loading`, `error`, `unavailable`), `enabled`, `source?`, error reportado por Paseo, modelos y modos. Un modelo incluye id/etiqueta, `isDefault`, `selectable`, opciones de razonamiento y default opcional. Proveedor/modelo son identificadores opacos del catálogo; el plugin no inventa una lista fija.
- `usage.list({})` devuelve estado (`available`/`unavailable`) y reportes por fuente (`sourceId`, estado, fecha, ventanas con `id`, estado `fresh`/`stale`/`unknown`/`exhausted`/`reset`, porcentaje restante nullable, reset y duración nullable). Un reporte no se asocia a un modelo específico; `client/resources.ts` ya lo explica.
- Configuración de proveedor: `use` (`primary`, `auxiliary`, `off`), financiación (`subscription`, `free`, `local`, `consumption`) y hasta 50 IDs de modelo autorizados en orden de preferencia. Si no hay lista de modelos, solo queda autorizado el modelo default de Paseo; no se autorizan automáticamente todos. Solo modelos `selectable` aparecen como seleccionables. La financiación de consumo exige `consumptionOptIn` global explícito y nunca puede concederse por proyecto o sesión.
- `routing.preview` acepta rol integrado, capacidad y hasta 100 declaraciones únicas de proveedor/modelo con financiación y fechas `declaredAt`/`expiresAt`. Devuelve `{ status: "advisory", quota: "unbound", strategy, recommended, excluded }`; `recommended` puede ser `null`; cada exclusión lleva motivo. No inicia una sesión, no es la selección final y no vincula cuotas a modelos. El esquema de entrada solo admite roles integrados, aunque la configuración también admite roles propios. Entrada inválida → `invalid_input`; configuración no disponible → `unavailable`; un fallo al leer el catálogo se comunica como `unavailable` reintentable.
- `roles.list({})` devuelve definiciones con id, tipo, etiqueta, capacidades, candidatos ordenados e instrucciones opcionales. La edición de roles ya es parcial: el formulario actual solo presenta proveedor preferido limitado y alta/baja básica; no expone todo el orden/modelo/instrucciones.

**Caso obligatorio: proveedor sin información de cuota.** La presencia en catálogo autoriza a configurarlo; no significa que exista cuota observable. `usage.list` puede no traer reportes o traer fuente no disponible; su estado puede ser `unknown`/`stale`. En `activity.get`, la cuota es siempre `unknown` por construcción. `routing.preview` explicita `unbound`. No mostrar `0%`, “agotado” ni “disponible” cuando el dato es ausente/desconocido y no inferir cuota de `funding` (`free`, `subscription`, etc.).

**Errores y acciones:** catálogo no legible se devuelve como `unavailable` reintentable; proveedor ausente, deshabilitado o no listo da errores de validación al guardar ajustes; falta de proveedor principal después del onboarding bloquea el guardado; financiación de consumo sin opt-in es error. La persona puede activar/desactivar un proveedor, asignar uso y financiación, autorizar modelos y cambiar el opt-in global. Ninguna etiqueta de suscripción o “Free” verifica facturación o ausencia de cargos.

## Power Management

[shared/settings.ts](../../shared/settings.ts) almacena `power.preventSleep` y `power.suspendOnFinish` (opcional; ambos `false` por defecto, y los ajustes antiguos sin la segunda clave siguen siendo válidos); [index.server.ts](../../index.server.ts) sincroniza el gestor cuando lista/tickea ejecuciones y cuando hay trabajo activo/esperando cuota. [server/power-manager.ts](../../server/power-manager.ts) contiene resultados internos `acquired`, `released`, `none`, `disabled`, `unavailable`, no enviados al cliente.

**Comportamiento comprobado en código:** con opción activada, trabajo en curso/recuperable y adaptador soportado, intenta impedir suspensión; libera al terminar/desactivar o si no se puede sostener el bloqueo. En Windows deja que se apague la pantalla y no cambia el plan de energía; macOS usa `caffeinate`; Linux usa `systemd-inhibit`. Si falla la adquisición, queda marcado como no disponible y no se reintenta en cada tick. La política recibe otros proyectos/agentes/procesos como `unknown`; la suspensión automática no está habilitada (`suspendSupported:false`) ni existe una acción de suspensión en el gestor. La tarea de Power Management registra validación en vivo de Windows; los adaptadores de macOS/Linux no están verificados en vivo y la suspensión opcional al finalizar sigue pendiente ([planning/tasks.json](../../planning/tasks.json), S08-T06).

La persona puede cambiar `preventSleep`, y `power.state` informa si el bloqueo se pide y si está activo, pero no si el adaptador falló. No describir `preventSleep` como “suspender el equipo al terminar”. Textos EN/ES requeridos si esa fuente se añade: `Off / Desactivado`, `Keeping the computer awake while Zelqio Flow works / Manteniendo el equipo activo mientras trabaja Zelqio Flow`, `Normal sleep behavior restored / Se restableció el comportamiento normal de suspensión`, `Power management is unavailable on this system / La gestión de energía no está disponible en este sistema`.

### Suspender al terminar (opt-in, sin efecto real todavía)

**Contratos** — [shared/power.ts](../../shared/power.ts), [server/power-suspend.ts](../../server/power-suspend.ts), [index.server.ts](../../index.server.ts). Solo backend: el cliente aún no lo usa y `client/settings.tsx` reemplaza el objeto `power` completo al guardar (quien añada el interruptor debe conservar `suspendOnFinish`).

- **Opción:** `power.suspendOnFinish` (por defecto `false`), independiente de `preventSleep`.
- `power.state({})` (solo lectura) → `{ preventSleep, suspendOnFinish, holdRequested, holdActive, suspendSupported, request }`. `holdRequested` es lo que la política pide ahora (opción activa y trabajo en curso) y `holdActive` lo que realmente hay. `request` es `null` o la última solicitud de la sesión: `{ state, requestedAt, deadline, reason? }` (milisegundos epoch).
- `power.cancel-suspend({})` → `{ cancelled, state }` (`state` tiene la forma de `power.state`). Cancela la solicitud `pending`; si no hay ninguna devuelve `cancelled:false`, sin error.
- **Estados de `request.state`:** `pending` (ventana de cancelación abierta, 120 s desde que todo terminó; `deadline` es su fin), `cancelled` (con `reason`), `expired` (nadie pudo actuar a tiempo: se revisó más de 30 s después del fin de la ventana; no suspende) y `done` (se llamó al adaptador una sola vez). Motivos de cancelación: `user`, `option_off`, `activity` (nueva actividad en cualquier proyecto, agente o proceso de usuario), `hold_active`, `unverifiable` (alguna señal desconocida o ilegible), `unsupported`, `failed`.
- **Comportamiento:** solo se planifica tras ver trabajo y su final, con la opción activa y nada que lo impida. Al final de la ventana se revisa todo de nuevo (opción, ejecuciones `queued`/`running`/`waiting_quota` de todos los proyectos, bloqueo de energía, agentes y procesos de usuario); cualquier actividad o señal desconocida cancela. La solicitud vive solo en memoria: reiniciar la descarta y no se vuelve a planificar sola. Una solicitud cancelada o resuelta no se repite sin trabajo nuevo.
- **Hoy no ocurre nada:** el adaptador de producción es un stub (`supported:false`, `suspend()` lanza “not implemented”), así que `suspendSupported` es `false` y nunca se crea una solicitud, aunque la opción esté activa. Tampoco hay detección de otros agentes ni de procesos de usuario (se leen como desconocidos). La interfaz no debe prometer que el equipo se suspenderá: mostrar la opción como no disponible mientras `suspendSupported` sea `false`. Cuando exista soporte real, mostrar la cuenta atrás hasta `deadline` con la acción de cancelar.

## Retención, limpieza, exportación y borrado

**Ajustes:** [shared/settings.ts](../../shared/settings.ts) guarda política global local con `finishedDays` 1–3650 (default 30), `resultDays` 0–3650 (default 30; `0` borra texto del resultado al entregar) y `maxFinishedRuns` 1–10 000 (default 200). [index.server.ts](../../index.server.ts) intenta aplicar purga cada seis horas. [server/retention.ts](../../server/retention.ts) retiene ejecuciones activas, operaciones no asentadas y registros conectados por dependencias; los registros relacionados con actividad activa no se purgan. La limpieza solo olvida estado del plugin, no agentes, worktrees, ramas, ajustes ni autorizaciones de Git.

| RPC | Entrada → salida | Acción/estado y errores |
|---|---|---|
| `state.purge` | `{}` → `{ removedRuns, clearedResults, removedAttempts }` | Aplica la misma política ahora. Puede no eliminar nada si todo está vigente/referenciado. Errores de almacenamiento se normalizan por la envoltura RPC. |
| `state.export` | `{}` → `{ version: 1, records: [{ id, verdict, sha }], rejected }` | No escribe archivo ni transmite datos: devuelve campos allowlisted para copia manual. `verdict` mapea delivered→`PASS`, failed→`FAIL`, cancelled→`BLOCKED`, y estados no terminales→`NOT_RUN`. Runs sin SHA, datos inválidos o IDs duplicados se cuentan en `rejected` y no se exportan. No incluye prompts, rutas, notas, resultados, errores, credenciales ni historial. |
| `state.delete` | `{ confirm: true }` → `{ deletedFiles }` | Borra archivos de estado operativo (runs, intentos y journals, incluidos backups/corruptos preservados) tras validar todos los journals. Rechaza datos ilegibles o de versión más nueva, ejecución/intent no asentado o una operación Git pendiente. No borra settings de Paseo, agentes, worktrees, ramas ni autorizaciones del usuario. |

La UI actual cambia la política mediante borrador y ejecuta limpiar/exportar/borrar al instante. La exportación queda como JSON seleccionable; no genera un archivo ni ofrece en esta lógica un resultado distinto de la respuesta. El borrado exige dos confirmaciones. Hoy cualquier error `disabled` del borrado se traduce en “Runs are still active”, aunque el motivo también puede ser almacenamiento ilegible o Git pendiente; se necesitan mensajes diferenciados.

## Cadenas EN/ES mínimas pendientes

No repetir las etiquetas existentes de estado (`runs.status.*`, `runs.git.*`), del catálogo/uso (`providers.status.*`, `resources.status.*`) o de retención básica (`prefs.retention.*`). Añadir al catálogo EN/ES las cadenas que faltan para contextualizar razones, resúmenes y recuperación. Los marcadores deben coincidir entre idiomas.

| Clave funcional sugerida | EN | ES |
|---|---|---|
| `runs.storageRecovered` | Run history was recovered from a backup. The latest changes may be missing. | Se recuperó el historial de ejecuciones desde una copia. Es posible que falten los cambios más recientes. |
| `runs.outcome.ok` | No review flags were detected. This does not prove the goal was met. | No se detectaron señales que requieran revisión. Esto no demuestra que se haya cumplido el objetivo. |
| `runs.outcome.needsReview` | Review needed: {{notes}} | Requiere revisión: {{notes}} |
| `runs.quotaUnverified` | The quota reset could not be verified after {{count}} checks. The run is still waiting. | No se pudo verificar el restablecimiento de cuota tras {{count}} comprobaciones. La ejecución sigue esperando. |
| `runs.handoff.quota` | Work is being continued with another authorized provider after a quota limit. | El trabajo continúa con otro proveedor autorizado tras alcanzar un límite de cuota. |
| `runs.handoff.agentLost` | The previous agent is unavailable; work is being continued with an authorized replacement. | El agente anterior no está disponible; el trabajo continúa con un reemplazo autorizado. |
| `runs.handoff.interrupted` | The run was interrupted; its continuation status needs checking. | La ejecución se interrumpió; hay que comprobar el estado de su continuación. |
| `activity.active` / `activity.inactive` | Active / Inactive | Activo / Inactivo |
| `activity.interrupted` / `activity.obsolete` / `activity.unknown` | Interrupted / Obsolete / Unknown | Interrumpido / Obsoleto / Desconocido |
| `activity.quota.verified` / `activity.quota.unknown` | Quota verified / Quota unknown | Cuota verificada / Cuota desconocida |
| `activity.quota.stale` / `activity.quota.exhausted` / `activity.quota.reset` | Quota report is stale / Quota exhausted / Reset reported; availability not confirmed | El informe de cuota está desactualizado / Cuota agotada / Se informó un restablecimiento; disponibilidad sin confirmar |
| `activity.reentry.waiting` / `activity.reentry.eligible` | Waiting for fresh quota evidence / Eligible to re-enter routing | A la espera de evidencia de cuota reciente / Puede volver a ser elegible para el enrutado |
| `activity.blocker.quota_unknown` / `activity.blocker.quota_stale` / `activity.blocker.quota_exhausted` | Quota is unknown / Quota evidence is stale / Quota is exhausted | La cuota es desconocida / La evidencia de cuota está desactualizada / La cuota está agotada |
| `activity.blocker.quota_reset_unconfirmed` / `activity.blocker.quota_reentry_unconfirmed` | A reset was reported but not confirmed / Re-entry after quota recovery is not confirmed | Se informó un restablecimiento, pero no está confirmado / No se confirmó la reincorporación tras recuperar cuota |
| `evidence.noCandidate` | No candidate commit is available for this run. | Esta ejecución no tiene un commit candidato disponible. |
| `evidence.pass` / `evidence.fail` / `evidence.blocked` / `evidence.notRun` | Passed / Failed / Blocked / Not run | Aprobado / Fallido / Bloqueado / No ejecutado |
| `evidence.stale` / `evidence.unknown` | Evidence is for another commit or is stale / Evidence is unknown | La evidencia corresponde a otro commit o está desactualizada / Evidencia desconocida |
| `evidence.partial` / `evidence.ready` | Partial evidence; not proof of completion / Evidence meets the displayed policy | Evidencia parcial; no demuestra que el trabajo esté completo / La evidencia cumple la política indicada |
| `approvals.expired` / `approvals.invalidated` / `approvals.unavailable` | Approval expired / Approval invalidated because its scope changed / Approval could not be stored | La aprobación caducó / La aprobación se invalidó porque cambió su alcance / No se pudo guardar la aprobación |
| `retention.deleteUnreadable` | Local state could not be read safely. Nothing was deleted. | No se pudo leer el estado local de forma segura. No se borró nada. |
| `retention.deleteActive` | Runs or attempts are still active. Stop them or wait before deleting local data. | Hay ejecuciones o intentos activos. Detenlos o espera antes de borrar los datos locales. |
| `retention.deleteGitPending` | A Git operation is still pending. Wait for it to resolve before deleting local data. | Hay una operación Git pendiente. Espera a que se resuelva antes de borrar los datos locales. |
| `retention.exportRejected` | {{count}} records were omitted because they had no valid unique commit record. | Se omitieron {{count}} registros porque no tenían un registro de commit único y válido. |
| `power.holding` / `power.unavailable` | Keeping the computer awake while eligible work runs / Power management is unavailable; normal sleep behavior is unchanged | El equipo se mantiene activo mientras haya trabajo elegible / La gestión de energía no está disponible; se conserva el comportamiento normal de suspensión |
| `rpc.invalid_input` / `rpc.not_found` | The request is not valid. / The requested item was not found. | La solicitud no es válida. / No se encontró el elemento solicitado. |
| `rpc.disabled` / `rpc.unavailable` | This capability is disabled for the current state or policy. / A required service or stored state is unavailable. | Esta capacidad está deshabilitada por el estado o la política actuales. / Un servicio necesario o el estado guardado no está disponible. |
| `rpc.internal` | An unexpected error occurred. | Ocurrió un error inesperado. |
| `runs.noAuthorizedModel` | No authorized model is available for this run. | No hay un modelo autorizado disponible para esta ejecución. |
| `runs.agentUnavailable` | The agent is no longer available. | El agente ya no está disponible. |

Para los motivos de entrega se requieren traducciones funcionales del apartado anterior; el código actual no tiene una lista cerrada de motivos. La UI debe cubrir motivos conocidos y un caso desconocido sin convertirlo en una autorización ni mostrar texto arbitrario como instrucción ejecutable. Los errores RPC comunes (`invalid_input`, `not_found`, `disabled`, `unavailable`, `internal`) también necesitan presentación en EN/ES; `shared/errors.ts` define sus códigos y mensajes técnicos base en inglés.

## Límites no verificados

- No se ejecutó una app anfitriona ni se validó ningún comportamiento de pantalla, plataforma, tema o accesibilidad.
- La verificación de contratos fue estática en `shared/*.ts`, `index.server.ts` y manejadores citados; no se probó en esta tarea una forja remota ni una aprobación humana autenticada.
- La vista previa existente no obtiene checks ni observaciones de una fuente viva; los informes de cuota que el host puede proveer no se enlazan a un modelo.
- No se encontró un contrato de estado de energía, suspensión automática habilitada ni motivos con prefijo `autopilot_*`; cualquier exposición futura requeriría confirmar esas capacidades en código antes de redactar texto como hecho.
## Autopilot: iteraciones acotadas (añadido por el supervisor, S07-T05 paso 2)

**Propósito:** en modo Autopilot, cuando la base remota avanza respecto a un candidato aún no publicado, Zelqio Flow construye un candidato nuevo sobre la base nueva (como máximo 3 veces) en lugar de esperar a una persona.

**Contrato:** `RunDelivery.iteration` (opcional, entero ≥ 0) en [shared/runs.ts](../../shared/runs.ts); solo un SHA candidato nuevo lo incrementa. Sin RPC nuevo: se ve en `runs.list`.

**Estados y motivos que la interfaz debe poder explicar:**
- `pending` con `iteration` ≥ 1: se construyó un candidato nuevo sobre la base movida y se entregará en el siguiente ciclo (sin `nextAt`).
- `review` con `autopilot_conflict`: la reconstrucción tiene conflictos; el checkout queda como estaba y decide una persona.
- `review` con `autopilot_exhausted`: se agotaron las 3 iteraciones; decide una persona.
- `review` con `autopilot_stale_plan`: había un plan de reconstrucción guardado sobre una base que volvió a moverse; decide una persona.
- `blocked` con `remote_ref_changed`: la rama del candidato ya existe en el remoto y nunca se reescribe.
- `no_changes`: el cambio ya estaba en la base nueva.

**Acciones de la persona:** abrir el PR o la rama, revisar el conflicto en el checkout del agente, lanzar una nueva solicitud. No hay acción de «reintentar» todavía.

**Cadenas EN/ES necesarias:** un texto por motivo anterior y «iteración N de 3».

**Límite:** requiere Git 2.40 o posterior (`merge-tree --merge-base`); con uno anterior la entrega termina en `uncertain_retries_exhausted`.

## Orden de candidatos del rol y memoria de agotamiento (añadido por el supervisor)

**Orden de candidatos (`preferOrder`):** campo opcional de un rol (integrado o propio) en los ajustes de roles (`settings.roles`). Con `true`, el enrutador sigue el orden de los candidatos del rol antes que la cuota y el nivel primario o auxiliar; cada exclusión (autorización, financiación, cuota, reserva, gasto) sigue vigente y un candidato excluido pasa al siguiente. Hace falta un interruptor por rol en el editor de roles, con una explicación de que sirve para que los proveedores gratuitos hagan el trabajo de bajo riesgo.

**Proveedores agotados recordados (`provider-exhaustion`):** estado local, sin RPC: guarda el id del proveedor, cuándo se observó el límite y cuándo se restablece (máximo 30 días; 6 horas si no se conoce). La interfaz de recursos debería poder mostrar «agotado hasta …» por proveedor, o «desconocido» cuando Paseo no publica cuota, y que se borra con los datos locales.

## Disponibilidad de modelos locales (`zelqio.local.availability`)

Un modelo servido por un servidor local puede estar autorizado y aun así no poder ejecutarse porque el servidor no está en marcha; que el catálogo de Paseo lo liste no demuestra que pueda ejecutarse. En los ajustes de un proveedor, `availability` es opcional y se indexa por id de modelo: `{ probeUrl }`, una URL `http` o `https` en `localhost`, `127.0.0.1` o `[::1]`, con puerto explícito, sin usuario, contraseña ni fragmento y de hasta 200 caracteres. Zelqio Flow hace un único GET acotado (2 s, sin cabeceras añadidas, sin seguir redirecciones, sin leer el cuerpo): cualquier respuesta HTTP, también 401 o 404, cuenta como servidor activo; conexión rechazada, reiniciada o tiempo agotado, como inactivo. Nunca arranca ni detiene un servidor ni lanza una inferencia.

**Estados de un modelo para la interfaz:**

| Estado | Significado | Efecto en el enrutado |
|---|---|---|
| Disponible | El servidor respondió (resultado válido 15 s). | Elegible. |
| No disponible | El servidor no respondió. Motivo de exclusión `resource_unavailable`, distinto de todos los de cuota. | Excluido; el trabajo pasa al siguiente candidato. Nunca se escribe en la memoria de agotamiento ni suspende la ejecución. |
| Desconocido | Sin sonda configurada, o no se pudo sondear. | No excluye. |
| Ocupado | Lo mantiene la interfaz a partir de las ejecuciones activas (`runs.list`); no lo informa este RPC. | Sin cambio. |
| Desactivado | El proveedor está en `off` o el modelo no está autorizado. No aparece en este RPC. | Excluido por autorización. |

**Contrato (solo lectura, sin entrada):** `{ models: [{ provider, model, availability: "available" | "unavailable", checkedAt, since }], events: [{ provider, model, from: "unknown" | "available" | "unavailable", to: "available" | "unavailable", at }] }`. Solo aparecen los modelos con sonda de proveedores que no están en `off`; la URL no se devuelve. La llamada sondea solo esos modelos y respeta la caché de 15 s.

**Recuperación:** es automática y no exige cambiar ajustes: la disponibilidad se evalúa en cada decisión de enrutado, así que un modelo que vuelve a responder vuelve a ser elegible. Los cambios quedan en `events` (últimos 20, solo en memoria, se pierden al reiniciar; la primera observación es `unknown` → estado). La interfaz puede mostrarlos como «el servidor de X dejó de responder» y «X volvió a estar disponible».

## Autorización por tarea de modelos de inferencia local (`zelqio.local-runs.propose`, `zelqio.local-runs.decide`)

**Política del propietario (prevalece sobre cualquier estrategia o modo de trabajo):** un modelo cuya financiación declarada es `local` (`settings.providers[p].modelFunding` o `funding`) solo puede ejecutarse con una concesión individual ligada a UNA tarea y a su alcance exacto. Por defecto, `ask_per_task` espera que el propietario decida cada propuesta; una política vigente puede aprobar automáticamente esa misma concesión individual, que sigue siendo de un solo uso y no se reutiliza ni se prorroga. Con política se permite encadenar tareas, pero cada una requiere una propuesta nueva. Ninguna estrategia (`balanced`, `economy`, `quality_first`, `custom`) ni modo (`review_first`, `auto_merge`, `smart_review`, `autopilot`) la sustituye, y tampoco la sustituyen la disponibilidad del servidor, la presencia en el catálogo, la cuota o la elegibilidad de enrutado. Nada del código nombra modelos, motores ni proveedores concretos.

**Qué es y qué no es:** no es un permiso de herramienta (que decide si un agente puede usar una herramienta dentro de su sesión) ni una aprobación Git (`deliveries.decide`, que autoriza fusionar un candidato concreto). Esta autorización decide únicamente si ESTA tarea puede empezar en ESE modelo local. Aprobarla no concede publicar, abrir PR ni fusionar: una ejecución con `local` entrega siempre en `local_only`, sea cual sea el ajuste. Como en `deliveries.decide`, la decisión es una confirmación local sin verificar: el servidor no recibe aprobador y no verifica quién decide.

**Estados (`run.local.state`) y acciones:**

| Estado | Significado | Acciones posibles |
|---|---|---|
| `proposed` | Propuesta pendiente (caduca a los 30 min). La ejecución queda en cola pero retenida: no arranca. | Aprobar, Rechazar, Posponer. |
| `postponed` | Sigue retenida; no amplía la caducidad. | Aprobar, Rechazar. |
| `approved` | Aprobada; válida 30 min desde la decisión hasta el lanzamiento. Solo se lanza en el destino aprobado; si el servidor no responde o hay otra ejecución de Zelqio Flow en ese destino, espera en cola (no es un fallo). | — |
| `consumed` | El agente se creó y se confirmó: la autorización se gastó. Cualquier relanzamiento posterior (reasignación, agente perdido, reintento) ya no puede usar local. | — |
| `rejected` | El propietario la rechazó. No se marca ni suspende el modelo ni el proveedor. Con `localOnly` la ejecución se cancela con una nota; si no, continúa con enrutado normal sin local. | — |
| `expired` | Caducó la propuesta o la aprobación sin usarse. Se libera como un rechazo. | — |

Una propuesta pendiente nunca pasa a aprobada por reinicio, recarga, recuperación ni por tiempo. Máximo 3 propuestas abiertas a la vez.

**`local-runs.propose`** — entrada estricta (sin campo de aprobador): `title`, `prompt`, `cwd` (ruta local absoluta), `role`, `capability`, `complexity?`, `target: { provider, model }`, `operations: "read_only" | "write_worktree"`, `budgetMs` (60000–900000), `objective` (≤ 300), `acceptance` (≤ 500), `files?` (≤ 20, cada una ≤ 200), `localOnly?`. Salida: el `RunRecord` con `local`. El nombre usa guion (`local-runs`) porque el SDK solo admite minúsculas. Se rechaza con `invalid_input` si: el destino no está en el catálogo o no está autorizado en los ajustes; su financiación no es `local`; el rol es `orchestrator`, `senior_developer` o `ui_developer`; la capacidad es `coordinate` o `plan` (una ejecución local nunca coordina ni recibe herramientas de delegación); `read_only` y el proveedor no ofrece un modo con id `plan` (la solo lectura la impone el propio modo del proveedor, no el texto del prompt); `write_worktree` sin una capacidad que edite archivos (se aplica el aislamiento de worktree existente); hay ya 3 propuestas abiertas.

**`local-runs.decide`** — entrada estricta: `{ runId, proposalId, outcome: "approved" | "rejected" | "postponed" }`. Salida: el `RunRecord`. Aprobar solo desde `proposed` o `postponed`, sin caducar y con el `scopeDigest` aún coincidente con la ejecución (sha256 de `prompt`, `cwd`, `role`, `capability`, destino, `operations`, `budgetMs` y `acceptance`); si no, `invalid_input`. Posponer mantiene la retención sin ampliar la caducidad.

**Presupuesto y límites:** pasado `budgetMs` desde que arrancó el agente, Zelqio Flow lo detiene y cancela la ejecución con la nota «local time budget reached». Zelqio Flow ejecuta como máximo UNA ejecución local a la vez por destino; las tareas aprobadas por política esperan en cola, pero no se preaprueban propuestas futuras. Otros usuarios del mismo servidor fuera de Zelqio Flow no se pueden ver ni limitar. Sin reintentos autónomos en local ni delegación desde una ejecución local. Una ejecución `localOnly` cuya autorización ya se gastó termina en `failed` con «restricted to local inference and no authorization remains».

**Motivos de exclusión del enrutado que la interfaz debe poder explicar:** `local_authorization_required` (el destino es local y la solicitud no trae su autorización) y `local_role_excluded` (el rol no puede usar modelos locales; los roles propios son decisión explícita del propietario).

**Vistas:** `runs.page` y `runs.get` exponen `local: { id, state, target, operations, budgetMs, localOnly, expiresAt, decidedBy, policyId } | null`; `decidedBy` y `policyId` pueden ser `null` en registros antiguos o propuestas aún sin decisión. Solo `runs.get` añade `objective`, `acceptance` y `files`. La interfaz debe mostrar el alcance completo (objetivo, criterio de aceptación, archivos, operaciones, presupuesto, destino y caducidad) antes de ofrecer Aprobar.

## Modelos locales: financiación por modelo, disponibilidad y autorización por tarea (añadido por el supervisor)

Ver `docs/LOCAL-MODELS.md` para las reglas. Para el diseño aprobado (S08-T04), sin pantallas nuevas:

- **Financiación efectiva por modelo** (Resources/Settings): proveedor, modelo y financiación declarada (`local`, `free`, `subscription`, `consumption`), con la herencia del proveedor visible. Sin porcentajes de cuota para modelos locales («desconocido»).
- **Disponibilidad** (`local.availability`): disponible, no disponible, desconocida, ocupada (una ejecución propia lo usa) y desactivada por configuración; independiente de la autorización. Eventos de recuperación (`from`, `to`, `at`).
- **Motivos de exclusión del enrutado** que deben poder explicarse: `local_authorization_required`, `local_role_excluded`, `resource_unavailable`.
- **Autorización por tarea** (Overview «requiere atención» y Runs): una ejecución con `local.state` `proposed` o `postponed` está retenida; la fila muestra proyecto, tarea, objetivo, operaciones, presupuesto, caducidad y acciones Aprobar, Rechazar y Posponer (`local-runs.decide`, con `scopeDigest`). Debe distinguirse visualmente de una aprobación de entrega Git y de un permiso de herramienta, y avisar de que la confirmación es local y no verifica quién decide. Estados: `approved` (esperando servidor o hueco), `consumed`, `rejected`, `expired`.

## Políticas de ejecución local por el propietario (`zelqio.local.policy`)

Esta capacidad añade una política persistente, sin quitar la concesión individual por tarea. No hay pantalla implementada en `client/`; esta sección define el contrato de diseño para una superficie futura y no supone validación visual o funcional.

**Contrato de configuración:** `settings.localExecution` es opcional en documentos antiguos y su valor efectivo predeterminado es `ask_per_task`. Modos: `ask_per_task`, `allow_temporarily`, `allow_always` y `deny`. La política identifica su ventana con `id` (1–64 caracteres), define `scope` y registra `grantedAt`/`expiresAt`. El alcance limita `projects` (1–20 claves normalizadas), `targets` (1–10 pares exactos de destino), `roles` (1–10), `capabilities` (1–8), `operations` (1–2), `maxBudgetMs` (60000–900000), `maxRuns` (1–100, predeterminado 20) y `maxConcurrent: 1`. Se excluyen `orchestrator`, `senior_developer`, `ui_developer`, y las capacidades `coordinate` y `plan`. `allow_temporarily` exige caducidad en un máximo de 24 horas; después su comportamiento efectivo vuelve a `ask_per_task`. `allow_always` no caduca y solo es válido si el propietario confirma `confirmedAlways: true`; no es el valor predeterminado. Cambiar el modo revoca aprobaciones aún no lanzadas; cambiar `id` abre otra ventana e invalida las concesiones pendientes de la anterior.

Para `write_worktree`, la propuesta declara entre 1 y 5 archivos exactos de `scope.writeFiles`. Los patrones protegidos se aplican con independencia de mayúsculas. El control Git verifica el candidato. El ejecutor debe imponer el alcance de herramientas durante todo el turno. Una discrepancia de alcance, el fin de ventana o el límite `maxRuns` pide la aprobación individual normal; el modo `deny` rechaza sin crear una ejecución.

**Concesión y estados:** una coincidencia crea el mismo `RunLocalAuthorization` que hoy: `scopeDigest`, caducidad de 30 minutos desde la propuesta, clave de intento idempotente y consumo solo tras confirmar la creación del agente. En ese primer estado se presenta `local: { state: "approved", decidedBy: "policy", policyId }`; las vistas de lista y detalle exponen `state`, `decidedBy` y `policyId`. Una revocación o caducidad retira la concesión antes del despacho. Un agente ya iniciado puede completar su presupuesto. Si se pierde el acuse, se conserva el intento en atención hasta observar la sesión nativa. La entrega de escritura bloquea cambios no declarados o protegidos con `local_scope_violation` y retiene el worktree. El resultado final siempre es `needs_review` con la nota «local policy run: independent verification required».

**RPC de consulta:** `zelqio.local.policy` no recibe entrada ni modifica estado. Devuelve `{ mode, effectiveMode, id, scope, grantedAt, expiresAt, remainingMs, valid, runsGranted, maxRuns, activeLocalRuns, protectedPaths }`. El cliente debe distinguir modo configurado de vigencia (`allow_temporarily` puede seguir configurado con `valid: false`) y no presentarlo como ejecución o permiso de herramienta activo si la ventana caducó o falta un ejecutor con aislamiento verificado. En las versiones verificadas, ambos modos de permiso mantienen `effectiveMode: ask_per_task`.

**Autoridades y estados para S08-T04.** Settings y Resources deben distinguir la política configurada de su modo efectivo y del estado de confinamiento, según `local.policy`. Runs y Overview conservan el flujo de autorización del modelo con `scopeDigest`, el turno detenido por un permiso de herramienta nativo ya existente y el estado de un candidato Git que requiere revisión. Son decisiones independientes. La indicación de confirmación local debe explicitar que la identidad es no verificada. Si el SDK incorpora una solicitud nativa de autorización de modelo, esta necesitará vincular la identidad, el alcance exacto, la caducidad, la revocación y el consumo. [Contratos y evidencia](../evidence/S11-local-execution-confinement.md).

**Acciones futuras:** elegir modo; editar alcance; confirmar por separado `allow_always`; desactivar o revocar cambiando a `ask_per_task`/`deny`; inspeccionar concesiones activas, usos del límite y tareas que requieren decisión individual. No ofrecer una acción que apruebe por adelantado una cola de tareas.

**Diferencias importantes:** esto autoriza que una tarea concreta empiece en un modelo local; no concede permiso para usar herramientas dentro de la sesión. Tampoco es `deliveries.decide`: nunca autoriza publicación, PR, push o fusión. Toda concesión de política es `localOnly`, no puede delegar ni reintentar en local, una operación de solo lectura usa el modo `plan`, y una escritura usa worktree propio. La decisión local y `confirmedAlways` no verifican identidad humana; el worktree no es un sandbox del sistema de archivos.

**Cadenas EN/ES necesarias:**

| Clave funcional | English | Español |
|---|---|---|
| `localPolicy.mode.askPerTask` | Ask for each local task | Preguntar para cada tarea local |
| `localPolicy.mode.allowTemporarily` | Allow matching tasks temporarily | Permitir temporalmente tareas coincidentes |
| `localPolicy.mode.allowAlways` | Always allow matching tasks | Permitir siempre tareas coincidentes |
| `localPolicy.mode.deny` | Deny local execution | Denegar ejecución local |
| `localPolicy.confirmAlways` | Confirm always-on local execution | Confirmar ejecución local permanente |
| `localPolicy.expired` | The policy window expired; tasks now require individual approval. | Caducó la ventana de política; ahora cada tarea requiere aprobación individual. |
| `localPolicy.revoked` | The policy changed; this unlaunched task requires approval. | Cambió la política; esta tarea aún no lanzada requiere aprobación. |
| `localPolicy.scopeMismatch` | This task is outside the policy scope; review it individually. | Esta tarea queda fuera del alcance de la política; revísala individualmente. |
| `localPolicy.runLimit` | The policy run limit was reached; review this task individually. | Se alcanzó el límite de ejecuciones; revisa esta tarea individualmente. |
| `localPolicy.localOnly` | Policy-approved tasks stay local and cannot fall back to cloud execution. | Las tareas aprobadas por política permanecen locales y no pueden pasar a la nube. |
| `localPolicy.independentReview` | Independent verification required for a local policy run. | Se requiere verificación independiente para una ejecución con política local. |
| `localPolicy.scopeViolation` | Changes exceeded the declared local scope; the worktree was retained. | Los cambios exceden el alcance local declarado; se conservó el worktree. |

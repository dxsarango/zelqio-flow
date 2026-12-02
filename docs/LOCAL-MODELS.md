# Modelos de inferencia local

Zelqio Flow puede usar un modelo servido por un motor de inferencia local (por ejemplo, mediante OpenCode) como recurso auxiliar. Nada del código depende de un modelo, un motor o un proveedor concretos: todo se declara en los ajustes.

## Qué se declara

En los ajustes del proveedor (`settings.providers[id]`):

- `models`: modelos autorizados, en orden de preferencia. El identificador es el que publica Paseo para ese proveedor (en OpenCode el modelo local aparece como `llamacpp/<id>`, sin el prefijo `opencode/` de los modelos en la nube; se obtiene de `providers.list`, no se supone).
- `modelFunding`: financiación declarada de un modelo concreto (`local`, `free`, `subscription`, `consumption`); un modelo sin entrada hereda `funding` del proveedor. Es una declaración del propietario, no se verifica. Un proveedor puede servir a la vez modelos gratuitos, de suscripción y locales.
- `availability`: por modelo, una URL de comprobación (`probeUrl`) para saber si su servidor está encendido.

## Disponibilidad

El catálogo de Paseo lista el modelo aunque su servidor esté apagado, así que no prueba que pueda ejecutarse. Si el modelo declara `probeUrl`, Zelqio Flow hace una petición `GET` acotada: solo `localhost`, `127.0.0.1` o `[::1]` con puerto explícito, sin credenciales ni cabeceras añadidas, sin seguir redirecciones, con 2 s de límite y caché de 15 s (cualquier respuesta HTTP significa que el servidor contesta). No genera inferencias ni arranca ni detiene ningún servidor. Estados: disponible, no disponible, desconocido (sin sonda) y ocupado (una ejecución propia lo está usando). Un modelo no disponible se excluye del enrutado con el motivo `resource_unavailable`, que no es agotamiento de cuota: no se recuerda ni suspende al proveedor, y el modelo vuelve a ser elegible por sí solo en cuanto el servidor contesta. La RPC `local.availability` muestra el estado y las últimas transiciones.

## Autorización por tarea (Ask per task)

Un modelo con financiación `local` solo se ejecuta con una autorización individual del propietario, ligada a una tarea y a su alcance exacto. Esta regla prevalece sobre cualquier estrategia (Balanced, Economy, Quality First, Custom) y modo de trabajo (Review First, Auto Merge, Smart Review, Autopilot): la disponibilidad del servidor, la presencia en el catálogo, la cuota y la elegibilidad técnica no la sustituyen.

1. **Propuesta** (`local-runs.propose`): proyecto, título, tarea, objetivo, criterio de aceptación, rol, riesgo, operaciones (`read_only` o `write_worktree`), archivos o módulos y presupuesto de tiempo (entre 1 y 15 minutos), además de si la tarea debe permanecer local (`localOnly`). En `ask_per_task`, la tarea queda en cola y retenida; máximo 3 propuestas abiertas. Para una política de escritura, los archivos son obligatorios (1–5) y deben estar dentro del alcance permitido. El texto de la tarea se limita a 500 caracteres: se enseña entero.
2. **Decisión** (`local-runs.decide`): aprobar, rechazar o posponer, repitiendo el resumen de alcance (`scopeDigest`) que se mostró. La confirmación es local y **no verifica quién decide**, igual que la aprobación local de entregas; la RPC no acepta un aprobador.
3. **Un solo uso.** La aprobación vale para esa tarea, 30 minutos y un solo arranque; se consume al confirmarse el agente. Un reintento, una reasignación, una reanudación o una tarea nueva requieren otra autorización. Una tarea `localOnly` sin autorización termina sin pasar a la nube.
4. **Rechazo.** No es un fallo del modelo ni agotamiento de cuota: no marca nada en el modelo ni en el proveedor. Una tarea no restringida continúa por el enrutado normal (el modelo local queda excluido); una tarea `localOnly` se cancela.
5. **Pendiente.** Una propuesta pendiente nunca pasa a aprobada por un reinicio, una recarga, una recuperación ni por el paso del tiempo: caduca a los 30 minutos y se libera como un rechazo.
6. **Finalización.** En `ask_per_task`, al terminar la tarea se libera el recurso y no inicia ninguna otra. Con una política activa se permite encadenar tareas de forma secuencial, pero cada una debe volver a pasar por `local-runs.propose` con su alcance exacto; no existe preaprobación por lote. No hay reintentos en local ni delegación desde un modelo local (no recibe las herramientas de delegación, tampoco si se reasigna a otro proveedor).

Es independiente de los permisos de herramientas y de las aprobaciones de entrega Git: no sustituye a ninguna.

## Políticas de ejecución local definidas por el propietario

`settings.localExecution` es opcional; si falta en ajustes antiguos, se aplica `ask_per_task`, que conserva el flujo existente de aprobación individual. La política no sustituye la concesión individual: cada propuesta que coincida crea el mismo registro por tarea, con su `scopeDigest`, un solo uso, caducidad de 30 minutos desde la creación y consumo solo cuando se confirma la creación del agente. Una recuperación tras una creación incierta reutiliza la misma clave de intento.

| Modo | Comportamiento |
|---|---|
| `ask_per_task` | Valor predeterminado; espera la decisión individual del propietario en cada propuesta. |
| `allow_temporarily` | Con alcance coincidente y ventana vigente, autoriza automáticamente la concesión individual de esa tarea. La ventana no puede superar 24 horas. Al llegar `expiresAt`, el comportamiento efectivo vuelve a `ask_per_task` sin modificar ni borrar automáticamente el ajuste; `local.policy` muestra `valid: false`. |
| `allow_always` | Solo existe cuando el propietario confirma explícitamente `confirmedAlways: true` y define un alcance no vacío. No tiene caducidad: para revocarlo, cambiar el modo. No se activa por defecto. |
| `deny` | Rechaza la propuesta antes de crear una ejecución. |

El alcance es estricto: `projects` (1–20 claves normalizadas), `targets` (1–10 pares exactos de proveedor/modelo), `roles` (1–10), `capabilities` (1–8), `operations` (1–2: `read_only` o `write_worktree`), `maxBudgetMs` (60000–900000), `maxRuns` (1–100; por defecto 20) y `maxConcurrent: 1`. Un proyecto permite el directorio indicado y sus subdirectorios. `id` identifica la ventana: cambiarlo inicia otra ventana y reinicia el cómputo de usos. Un objetivo fuera del alcance, presupuesto excesivo, ventana vencida, límite de ejecuciones alcanzado o una escritura sin archivos permitidos no recibe concesión automática: vuelve a la aprobación individual. `deny` siempre prevalece. Los roles `orchestrator`, `senior_developer` y `ui_developer`, y las capacidades `coordinate` y `plan`, no se admiten en el alcance.

Para `write_worktree`, la propuesta debe declarar entre 1 y 5 rutas y ninguna puede estar protegida. Los patrones exportados por el servidor, también devueltos en `local.policy`, son:

`**/.git*`, `**/.git*/**`, `**/.github/**`, `**/node_modules/**`, `**/.env*`, `**/package.json`, `**/package-lock.json`, `**/tsconfig*`, `**/vitest.config*`, `**/eslint.config*`, `**/.eslintrc*`, `tools/**`, `poc/**`, `planning/**`, `docs/SECURITY.md`, `docs/GIT-POLICY.md`, `paseo-plugin.json`, `index.server.ts`, `index.client.tsx`, `shared/settings.ts`, `shared/scoped-settings.ts`, `shared/policy.ts`, `shared/runs.ts`, `shared/roles.ts`, `server/router.ts`, `server/model-facts.ts`, `server/selection-authority.ts`, `server/funding-verification.ts`, `server/fallback.ts`, `server/run-manager.ts`, `server/store.ts`, `server/retention.ts`, `server/export-retention.ts`, `server/attempt-journal.ts`, `server/coordination-journal.ts`, `server/watchdog.ts`, `server/power-*`, `server/git-*.ts`, `server/github-*.ts`, `server/approval-*.ts`, `server/local-*.ts`, `server/policy.ts`, `server/delivery-decision.ts`, `server/quota-signal.ts`, `server/paseo-agent-port.ts`, `server/automatic-routing.ts`, `server/delegation-tools.ts`, `shared/delegation*`, `client/**`.

Una concesión automática queda forzada a `localOnly`: nunca pasa a la nube ni publica. La aprobación pendiente queda invalidada de inmediato si el propietario cambia la política o vence su ventana; la ejecución cuyo agente ya fue confirmado puede terminar dentro de su presupuesto, sin iniciar otra. Las modificaciones fuera de los archivos declarados o en rutas protegidas bloquean la entrega Git y conservan el worktree para inspección. Todo resultado de una tarea con política queda en `needs_review` con la nota «local policy run: independent verification required».

La RPC de solo lectura `local.policy` informa modo, alcance, vigencia, ejecuciones concedidas, ejecuciones locales activas y patrones protegidos. `runs.page` y `runs.get` exponen `local.state`, `local.decidedBy` y `local.policyId`; `decidedBy: "policy"` permite distinguir la concesión automática de una decisión individual. Esto no es un permiso de herramienta ni una aprobación Git: no concede herramientas, publicación ni fusión.

**Riesgos residuales:** la confirmación de `allow_always` y las decisiones locales no autentican a una persona; la etiqueta `local` del proveedor sigue siendo una declaración del propietario; un worktree aísla el checkout, no el sistema de archivos ni otros procesos; las herramientas que Paseo o el proveedor ofrezcan pueden tener límites que el plugin no observa. La política reduce alcance y bloquea rutas sensibles, pero no equivale a un sandbox ni sustituye la revisión independiente.

## Límites de seguridad del uso local

- Roles excluidos: Orchestrator, Senior Developer y UI Developer (pendiente de evaluación). Los roles propios son decisión del propietario.
- Solo lectura se aplica con el modo `plan` del proveedor, no con texto en el prompt; si el proveedor no lo ofrece, la propuesta se rechaza (y una tarea de solo lectura nunca arranca en otro proveedor sin ese modo).
- Una tarea que escribe usa siempre su propio worktree, nunca el checkout del propietario, y nunca recibe la revisión automática de permisos del proveedor.
- La entrega de una tarea local es siempre `local_only`: no publica, no abre PR ni fusiona.
- Un agente creado a mano en Paseo con un modelo local no se adopta como ejecución gestionada.
- Concurrencia máxima 1 por modelo local **entre las ejecuciones de Zelqio Flow**. Otros usuarios del mismo servidor (por ejemplo, el propietario desde Paseo) no se ven ni se limitan.
- El presupuesto de tiempo cancela la ejecución por el camino de cancelación normal; los cambios del worktree se conservan.
- Zelqio Flow no arranca, detiene ni reinicia el servidor, y no lee sus credenciales.

## Limitaciones conocidas

- La financiación `local` es una declaración; nada comprueba que un modelo de un proveedor sea realmente local.
- La disponibilidad se infiere de una URL configurada por el propietario; sin ella es desconocida.
- Paseo y OpenCode no exponen límites de pasos ni de herramientas: solo se aplica el presupuesto de tiempo del plugin.
- Un estado guardado con el campo `local` no lo lee una versión anterior del plugin (ver `docs/COMPATIBILITY.md`).

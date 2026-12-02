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
6. **Finalización.** En `ask_per_task`, al terminar la tarea se libera el recurso y no inicia ninguna otra. El contrato de política admite propuestas secuenciales, cada una con alcance propio. No hay reintentos en local ni delegación desde un modelo local (no recibe las herramientas de delegación, tampoco si se reasigna a otro proveedor).

Es independiente de los permisos de herramientas y de las aprobaciones de entrega Git: no sustituye a ninguna.

## Políticas de ejecución local definidas por el propietario

La configuración `settings.localExecution` conserva `ask_per_task` por defecto, también con ajustes antiguos. Las políticas de permiso requieren un ejecutor que pueda imponer el alcance durante todo el turno. El adaptador actual de Paseo sigue usando Ask per task para estos modos. `local.policy` distingue `mode` de `effectiveMode`.

| Modo | Comportamiento |
|---|---|
| `ask_per_task` | Retiene la tarea para decisión individual. |
| `allow_temporarily` | En un entorno con aislamiento verificado, permite una concesión individual si la ventana y el alcance coinciden. Vuelve a Ask per task al vencer. |
| `allow_always` | Requiere confirmación explícita y el mismo aislamiento. Está deshabilitado en el entorno actual. |
| `deny` | Rechaza nuevas propuestas locales e invalida las aprobaciones pendientes de lanzamiento. |

El alcance identifica proyectos por directorio exacto, pares proveedor/modelo, roles, capacidades, operaciones, presupuesto y máximo de concesiones. Una escritura requiere entre uno y cinco archivos concretos dentro de `scope.writeFiles`, usa un worktree propio y excluye rutas sensibles. La inspección rechaza rutas ambiguas, enlaces simbólicos, junctions y archivos con enlaces duros en los destinos declarados. El ejecutor debe mantener estas restricciones durante el turno.

Cada concesión queda ligada a la tarea y a la revisión exacta de la política. El registro de usos vive separado del historial de ejecuciones. Si una concesión caduca o se revoca antes del despacho, se cancela. Si se pierde el acuse de creación, se conserva el intento y su cupo hasta reconciliar la sesión nativa. Una ejecución ya confirmada puede terminar dentro de su presupuesto. Una coincidencia retenida para decisión individual conserva el destino exclusivamente local.

La entrega comprueba rutas y tipos de los archivos del candidato Git y conserva el worktree para revisión independiente. El aislamiento durante la ejecución exige controles separados sobre el sistema de archivos, los procesos, la red, las herramientas y la delegación. Los patrones protegidos se consultan en `local.policy`. La concesión de modelo deja vigentes los permisos de herramientas y la autorización Git.

La consulta `local.policy` devuelve la configuración y el modo efectivo, el alcance, la vigencia, los usos concedidos, las ejecuciones locales activas y los patrones protegidos. `runs.page` y `runs.get` exponen el estado de la concesión, `decidedBy` y `policyId`.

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

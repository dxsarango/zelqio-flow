# S11 · Migración a Paseo 0.21

2026-12-11. SDK fijado en `@getpaseo/plugin` 0.21.1 y rango `>=0.21.0 <0.22.0`. 0.21.1 solo corrige la autenticación de Desktop y CLI frente a 0.21.0 (upstream #12990). El análisis de capacidades está en [S11-paseo-0.21.0-capabilities.md](S11-paseo-0.21.0-capabilities.md) y el inventario permanente en [PASEO-INVENTORY.md](../PASEO-INVENTORY.md).

## Cambios necesarios

- **Esperas nativas.** El estado nativo no cambia y `waitingOn > 0` se lee aparte. Mientras dure, el run no se cierra, no se entrega por Git y su worktree no se retira; una espera larga y sin actividad se señala a la persona. El coordinador sigue recibiendo y se integran los resultados de sus tareas. Un agente agotado solo se sustituye si, releído justo antes, no tiene turno, permisos, mensajes nuevos de una persona ni trabajo que Paseo espere. En otro caso el run espera, sin interrumpirlo. Una parada no se da por confirmada mientras el agente espere a otros agentes, y un corte por presupuesto sin confirmar sigue pendiente aunque el agente quede después en silencio. Antes de reanudar se relee el agente; el envío en sí es directo, como en 0.20.3 (se descartó la cola de Paseo: retiene el mensaje tras un rechazo y exigiría retirarlo al cancelar). El presupuesto de tiempo de un run local se aplica también durante la espera. La cancelación detiene también el trabajo en segundo plano que sobrevive a una recarga, como una vigilancia de PR, y conserva los heartbeats. La señal de energía recorre todos los agentes.
- **Contrato de herramientas.** `AgentToolContext` añade `notifications`. Solo afectaba a un doble de prueba.
- **Arnés e2e.** El daemon identifica al agente por el bearer que le inyecta, sin `callerAgentId` en la URL. El fixture exige ese encabezado.

## Probado en daemon aislado con proveedores sintéticos

| Prueba | 0.21.0 | 0.21.1 |
|---|---|---|
| S1–S8 (`run-isolated.mjs`) | 8/8 | 8/8 |
| D1–D7 (`delegation.mjs`): autoridad, delegación, dependencias, cuota, cancelación y recuperación | 7/7 | 7/7 |
| `worktree-base.mjs` | PASS | PASS |
| `coordination.mjs` (coordinación gestionada) | PASS | PASS |
| `recovery.mjs` (cola nativa y reinicio) | PASS | No ejecutado |
| `fault.mjs` (muerte del daemon, estado truncado, agente ausente) | 3/3 | No ejecutado |
| `opencode-auto-accept.mjs` con OpenCode 1.19.6 aislado | PASS | No ejecutado |
| `upgrade-rollback.mjs`: 0.20.3 → 0.21.0 → 0.20.3 sobre el mismo home | PASS | No ejecutado |

En la ida y vuelta se conservan en las tres etapas los ajustes de proveedores, la identidad, workspace y mensajes del timeline de cada agente y el estado y resultado de cada run, y la primera sesión se reabre. Cubre registros sin política de herramientas nueva: ver [Rollback de Paseo](../COMPATIBILITY.md#rollback-de-paseo). `paseo plugin remove` borra los ajustes del plugin.

## Interfaz

Cliente web que sirve el daemon 0.21.0 aislado, en navegador sin ventana:

- Escritorio claro en inglés: carga del plugin, control Automatic del compositor, «Coordinate here» desde el workspace y formulario de nueva coordinación.
- Ancho móvil emulado, oscuro y en español: «Coordinar aquí» desde el menú del workspace y el mismo formulario.

El cliente pide permitir el plugin antes de cargarlo, como ya hacía 0.20.3.

## Sin validar

- Proveedores reales con Paseo 0.21, incluido Codex con auto-review (cubierto por pruebas unitarias).
- Paseo Desktop y la aplicación móvil nativa.
- Un agente real que quede esperando trabajo en segundo plano: la semántica sale del código de Paseo 0.21.0 y de pruebas unitarias.
- Recarga del plugin durante un turno y reconexión del cliente.

## Limitaciones identificadas

| # | Limitación | Origen | Tratamiento |
|---|---|---|---|
| 1 | La confirmación de una reanudación por cuota se basa en ver un turno en marcha sin un mensaje de usuario más reciente. Si el envío se pierde y una notificación nativa despierta al agente, puede darse por entregado un mensaje que no llegó. | Preexistente (igual con 0.20.3) | **Corregida (2026-12-12):** la reanudación pendiente se juzga por su identificador en la línea de tiempo completa. Entregada: es el último mensaje de usuario y el agente escribió en su mismo turno (el mensaje solo no basta: Paseo también registra uno rechazado o detenido al arrancar). Ausente, y entonces no se confirma aunque el agente trabaje: no está y el último mensaje de usuario conserva un identificador de la misma ejecución (un historial recargado puede restaurar un mensaje sin él). En cualquier otro caso se mantiene el criterio anterior, con la limitación original. Coste aceptado: si el daemon cae después de que el proveedor reciba la reanudación y antes de que Paseo guarde su fila, se lee como ausente; la ejecución queda con atención pidiendo que una persona revise el agente, sin reenviar nada, donde antes se daba por entregada al verlo trabajar. Una vez leída como ausente, ni una lectura fallida posterior, ni actividad, ni una sesión que aparece cerrada la liberan o traspasan el trabajo: solo el propio mensaje como prueba. Si el agente está archivado o ya no existe, la ejecución falla sin sustituto. Comprobado en daemon 0.21.1 aislado (`recovery.mjs` R1b) |
| 2 | Los resultados de las tareas se integran en el árbol de un coordinador sin turno aunque un comando suyo en segundo plano esté escribiendo en él. Si lo deja sucio, la integración se bloquea como `integration_worktree_dirty`. | Preexistente (igual con 0.20.3) | Se evaluará con las capacidades nativas de 0.21 |
| 3 | Un turno puede empezar entre la relectura del agente y el envío de la reanudación, y el envío lo interrumpiría. | Preexistente (el envío directo es el mismo). La migración añade la relectura, que acota el riesgo sin eliminarlo | Bloqueo upstream concreto: falta un envío condicionado («solo si no hay turno») que no interrumpa ni retenga. Cerrarlo exige un envío que no interrumpa y no retenga el mensaje. Paseo 0.21 solo ofrece la cola, que retiene tras un rechazo, así que se descartó (revisión del 2026-12-11) |
| 4 | Una actualización interrumpida a mitad de un informe pendiente podía dejarlo sin reconciliar. | Aparecía solo con el envío en cola, que se retiró. Con el envío directo no se produce | Sin acción. Se anota por transparencia |

Ninguna limitación nueva queda introducida por la migración. Las garantías de identidad y reanudación (1 y 3) tienen prioridad sobre ampliar capacidades.

## PASEO-C01

Sigue abierto: `AgentToolContext` identifica al agente y carece de identidad del turno o de la llamada. La propuesta upstream ([Discussion #12442](https://github.com/getpaseo/paseo/discussions/12442)) no tiene respuestas a 2026-12-11. Las restricciones vigentes se mantienen.

## Pendiente, fuera de esta migración

| Capacidad | Uso posible | Prioridad |
|---|---|---|
| `request.capabilities` en `agent.open.before` | Avisar antes del primer turno de que un coordinador no tendrá herramientas, sin retirar la detección reactiva | P1 |
| `toolPolicy` nativa | Reducir solicitudes rutinarias de lectura. Exige probar reglas del propietario y rollback | P2 |
| `ProjectIcon` y escala tipográfica del host | Coherencia visual | P3 |
| `sidebarView`, temas de plugin, plugin obligatorio | No aplica. Zelqio sigue siendo opcional | — |

Los temas propios de Zelqio no son necesarios para esta migración. Quedan como posibilidad futura, vinculada a Indigo Nexus, y requieren propuesta visual previa. #220 sigue en borrador hasta completar D.

# Lectura de la cola de mensajes de un agente (Paseo 0.18.2+)

**Resultado: PASS en tipos y pruebas automatizadas; NOT RUN en un daemon real.**

## Qué expone Paseo

Inspección de los paquetes publicados `@getpaseo/client`, `@getpaseo/plugin` y `@getpaseo/protocol` 0.19.1, descargados en un directorio aislado (`npm pack`), sin ejecutar su código:

- `PaseoAgentHandle.queue: PaseoAgentQueueHandle` con `list()`, `withdraw()`, `promote()` y `subscribe()` (`@getpaseo/client`, `dist/index.d.ts`).
- `list()` resuelve `{ held: boolean; items: AgentQueueItem[] }`; `AgentQueueItem` es `QueuedAgentMessagePayload` del protocolo (`id`, `seq`, `enqueuedAt`, `text`, adjuntos).
- El cliente rechaza la llamada si el host no anuncia `features.agentMessageQueue` (`assertAgentMessageQueueSupported`, marcado como añadido en 0.18.2): «Update the host to view or manage an agent's message queue».
- Los tipos 0.17.4 que fijaba el repositorio no exponen `queue`; esa era la causa del bloqueo anterior.

## Qué se hizo

- Los tipos de desarrollo de `@getpaseo/plugin` pasan a 0.19.1 (solo tipos; el plugin se ejecuta con el SDK del host). `typecheck` y la suite completa pasan con ellos.
- `paseoAgentPort().queue()` lee la cola solo si el handle la ofrece. Un runtime sin `queue`, un host que la rechaza o un error de lectura devuelven `null` («desconocido»), nunca «vacía»; el flujo no cambia en ese caso. Sin casts: se asigna el campo a `PaseoAgentQueueHandle | undefined`.
- Uso: un agente `idle` con mensajes en cola no se entrega ni se reemplaza; si la cola está retenida (`held`) se pide atención. No se retira ni promueve ningún mensaje.

## Límites

- Pruebas con dobles del handle. No se ejecutó contra un daemon 0.18.2+ real; la validación en uso real queda pendiente.
- En hosts anteriores a 0.18.2 la lectura devuelve «desconocido» y se conserva el comportamiento anterior.

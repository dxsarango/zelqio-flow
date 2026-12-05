# S05-T04: recuperación acotada del coordinador

Estado: implementado y probado de forma automatizada; **validación en uso real parcial** (ver «Validación contra el daemon real»).

## Qué decide el runtime y qué no

La caducidad del lease **nunca** acredita que el proceso anterior murió. La señal fiable es el estado nativo del agente que devuelve Paseo.

| Señal del runtime | Acción |
|---|---|
| Lectura de Paseo falla (lease vigente) | Nada: se reintenta en el siguiente ciclo. |
| Lectura falla tras caducar el lease | Se cuenta con retroceso (5 fallos como máximo); al agotarse se pide atención una vez. Nunca reemplaza. |
| Agente `running` sin progreso | Se marca el estancamiento; no se detiene, reenvía ni reemplaza (sin cambios). |
| Agente `idle` con mensajes en su cola nativa | No se entrega ni se reemplaza; cola retenida (`held`) pide atención. Cola ilegible = desconocida. |
| Sesión `closed` restaurable, mismo proveedor y modelo autorizados | Una reapertura (`reload`) por intento, reclamada en una transacción condicional antes de enviarse. |
| Reapertura con resultado desconocido (error o caída antes de confirmarse) | Se retiene para una persona; no se reemplaza, porque el `reload` podría surtir efecto después. |
| Reapertura terminada y sesión sigue `closed` tras la ventana de asentamiento | Reemplazo por el camino existente (`agent_lost`): relevo registrado antes de crear, misma clave `-aN`, época = intento. |
| Sesión no restaurable, ausente o proveedor/modelo distintos | Reemplazo directo por el mismo camino; la autorización de destino la decide el enrutador. |
| Archivada por una persona, run terminal, run local | Sin reapertura ni reemplazo automáticos (sin cambios). |

## Garantías y cómo se prueban

- **Autoridad exclusiva y fencing:** un coordinador anterior pierde autoridad al cambiar `current`/época (`other_agent`); los relevos pendientes no se reconcilian con el predecesor (`reconcile` sale si hay `handoff` o `create` pendiente).
- **Escrituras condicionales:** las escrituras nuevas (`patchLive`) modifican solo campos propios sobre el registro más reciente y solo si sigue siendo el mismo intento vivo; si no, no hacen nada. Prueba: «does not write a stale record back…» (falla si se quita la guarda).
- **Sin bucles:** una reapertura por intento, fallos de lectura con presupuesto, relevo con clave idempotente, `maxAttempts` existente.
- **Sin ampliar permisos:** no se cambia política, financiación ni destinos; la reapertura exige el mismo proveedor y modelo del vínculo autorizado y excluye runs `local`.
- Revisión independiente (Codex, solo lectura, sobre `07ed19a`) halló tres bloqueos y tres importantes. Corregidos aquí: escrituras obsoletas, reapertura con efecto tardío, predecesor elegible durante un relevo pendiente, comprobación de proveedor/modelo y escrituras sin límite tras agotar el presupuesto.

## Limitaciones conocidas (no corregidas aquí)

1. La atomicidad de `store.update` y `exclusive()` vale dentro de un proceso del plugin, que es la topología soportada. Entre procesos distintos no hay bloqueo; no se introduce uno nuevo.
2. ~~Relevo registrado sin revalidar~~ Corregido: antes de crear, el destino registrado se revalida con la política vigente (autorización, disponibilidad, financiación); si ya no es válido y la creación pudo haberse pedido, el run falla con atención y no se vuelve a pedir; si no se pidió, se enruta de nuevo.
3. ~~`recover` quitaba la suspensión por cuota~~ Corregido: un run en `waiting_quota` que pierde su agente conserva la suspensión; solo vuelve al mismo proveedor con cuota fresca posterior.
4. El `reload` real de Paseo no se ejercitó contra un daemon; las pruebas usan dobles.

## Validación contra el daemon real (Paseo 0.19.1 aislado)

Instalación controlada en un home y puerto propios; el daemon habitual (127.0.0.1:6767) no se tocó (el arnés verifica su PID antes y después). Proveedores sintéticos del fixture: sin inferencia externa ni consumo.

| Comprobación | Resultado |
|---|---|
| Lectura nativa de la cola de mensajes (`queue.list()`, R1) | Comprobada: 1 elemento con `id`, `seq`, `state`, `held`, `sender`, `text`, `enqueuedAt`. |
| Reanudación por cuota del mismo agente (S3, S6 con reinicio del daemon, S7 con RPC solapados) | Comprobada: un único mensaje de reanudación, mismo agente, sin duplicados. |
| Continuidad al cambiar de proveedor (S2, S4, S5) | Comprobada: original conservado, un reemplazo, un único prompt de relevo. |
| Ausencia de coordinadores duplicados tras reinicio y ráfagas de ticks (R2/R3) | Comprobada: 1 creación de agente, 0 reemplazos. |
| Recuperación de una sesión **cerrada** restaurable (`reload` real) | **No comprobada**: tras reiniciar, el daemon proyectó el agente como `idle` restaurable, no `closed`; la ruta de reapertura no se ejerció. El cliente no ofrece un cierre nativo para provocarla. |
| Autoridad efectiva del coordinador desde un agente real (`zelqio_authority`) | **No comprobada** aquí (requiere el arnés de delegación con herramientas MCP). |
| Recuperación de cuota con datos frescos de Paseo, incl. Antigravity | **No comprobada**: solo cuota sintética; sin datos reales ni consumo provocado. |

Hallazgo de arnés (no del producto): S3 y S7 eran sensibles a una carrera. Un tick del temporizador entre la hora de comprobación y la muestra de cuota desplaza la siguiente comprobación y la muestra única queda obsoleta; antes de corregirlo S3 falló en 2 de 5 ejecuciones del código fusionado y S7 solo falla en aislamiento también sobre el commit previo. El arnés ahora vuelve a muestrear mientras espera y S7 espera al reinicio de la cuota recordada. Tras el cambio: S3 3/3, S6 1/1, S7 1/1.

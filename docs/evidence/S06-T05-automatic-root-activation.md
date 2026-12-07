# Activación de Zelqio · Automatic desde el Composer — diagnóstico y corrección

Fecha: 2026-12-05 · Base de Paseo: 0.19.3 (diagnóstico original en 0.19.1) · Rama `fix/automatic-root-activation` (PR 183).

## Incidencia

Una conversación creada con Automatic activado en el Composer (modelo elegido: Claude Sonnet 5.5) terminó en DeepSeek V4.1 Flash Free sin herramientas de coordinación. Después de un turno, `zelqio_authority` informaba `unverified / lease_expired`.

## Causas encontradas (recorrido real, Paseo 0.19.1, daemon aislado)

Orden de hooks verificado en el SDK y en el daemon: `agent.create.before` (espera) → `agent.open.before` (espera) → `agent.create.after` (no espera) → `agent.turn.before` (no espera). Las herramientas se ofrecen en `open.before` a partir de la metadata del Composer, no de que exista un run. El run sí existía; `adopt` terminó bien.

| # | Causa | Evidencia |
|---|-------|-----------|
| 1 | El enrutado de una raíz nativa usaba el rol `developer` (candidatos de implementación gratuitos), no `orchestrator`. | `automaticRouting` con `roleId = "developer"`. |
| 2 | El daemon del propietario tiene `agents.providers.opencode.paseoTools.enabled = false`: no entrega herramientas de plugin a ese proveedor y el puente responde «Paseo tools are disabled for this session». Se enrutó una raíz coordinadora a un proveedor que no puede coordinar. | `attachLaunchPaseoTools`, puente de OpenCode y configuración del daemon. |
| 3 | Un run adoptado se entrega al quedar el agente inactivo; el turno siguiente de la misma conversación no tenía run, lease ni herramientas útiles. Un run terminal no se reabre. | Historial `delivered` y `authority` → `lease_expired`. |
| 4 | El indicador del Composer depende de `zelqio.run` en la metadata; una raíz adoptada nunca la recibía. | Línea base: la metadata no tenía `zelqio.run`. |
| 5 | `modeId` y `providerOptions` se descartaban al cambiar de proveedor. | `automatic-routing.ts` y `run-manager.ts#launch`. |

## Revisión independiente de Codex sobre 4471da4 (no apta) y respuesta

La primera corrección creaba la autoridad en el momento de consultarla, trasladaba permisos por equivalencia de nombres de modo y no revalidaba la política de herramientas. Esta iteración la sustituye por un modelo más pequeño:

**Identidad (lo mínimo que resuelve los hallazgos).** Una conversación nativa Automatic tiene una `coordinationId` (la del primer run). Cada turno nativo es un run propio con su lease y época 1, porque un run terminal no se reabre y `delivered` es definitivo. Los runs de una misma coordinación forman una cadena (`rootRunOf`, `coordinationChain`); las tareas delegadas, sus resultados, revisiones y dependencias se consultan sobre toda la cadena (`coordinationChildren`), de modo que el turno siguiente puede leerlas y depender de ellas. No hay un identificador lógico nuevo con vida propia ni un planificador nuevo.

**Paralelismo.** Los trabajadores no pertenecen al turno del coordinador: siguen su ciclo (cola, dependencias, worktrees, leases, supervisión existentes) entre turnos. Un turno que llega mientras el run está vivo se une a él (`turns[]`); solo tras la entrega se crea el run siguiente. Nada serializa globalmente ni obliga a esperar a todos los trabajadores para admitir trabajo nuevo; una validación humana pendiente no bloquea otras tareas independientes. Los escritores independientes corren a la vez en worktrees propios (D2, D6).

**Autoridad.**
- Las consultas (`zelqio_authority`, estado de sesión, hijos) no escriben, no adoptan, no reconcilian ni conceden. Las herramientas solo esperan (`settle`) una admisión nativa ya pendiente del mismo agente.
- Un turno nuevo solo entra por un evento nativo verificado (`agent.turn.before`) y `admitTurn` lo acepta únicamente con `turnId`, agente verificado con proveedor y modelo efectivos que informa Paseo, turno activo igual al del evento (`activeTurnId`) y sin duplicar (`turns`). Un coordinador sustituido (`superseded`), archivado, cerrado, cancelado o fallido no recupera autoridad iniciando otro turno; los rechazos no escriben.
- El resultado de un run se lee del turno que admitió (`lastReply(agentId, turnId)`), nunca de uno anterior.
- La política de herramientas del daemon se revalida en cada lectura y uso de autoridad. Si no se puede leer, no hay autoridad (`coordination_tools_unverified`); si está desactivada, `coordination_tools_unavailable`. Seleccionar, recuperar o reemplazar un coordinador exige la capacidad confirmada (`coordination_unavailable` / `coordination_unverified`); los proveedores sin herramientas siguen siendo candidatos como trabajadores.
- La admisión reserva el intento, confirma y guarda; si el guardado falla se libera la reserva (antes quedaba en `running`: defecto encontrado por la prueba nueva y corregido).

**Permisos.** Se elimina la equivalencia de modos. El contrato nativo solo expone un `modeId` opaco y `extra`: no hay forma de demostrar sandbox, aprobación o restricciones efectivas equivalentes entre proveedores, ni siquiera para un agente de reemplazo del mismo proveedor. Por tanto:
- Automatic cambia el modelo únicamente dentro del proveedor elegido y conserva modo y opciones tal cual; si el proveedor elegido no es apto queda `unrouted` con motivo (`permission_not_transferable`, `no_coordination_tools`) y se respeta la selección original del Composer.
- Una raíz nativa no se traspasa a otro proveedor ni se reemplaza al perderse: el relevo queda retenido con el motivo explícito en el historial (`waiting_quota`) o el run falla visiblemente.
- No se asumen valores por defecto restrictivos ni se habilitan herramientas o permisos.

## Segunda revisión de Codex sobre 7055241 (no apta) y respuesta

El informe completo no llegó al sucesor; los hallazgos se atendieron a partir de las exigencias enumeradas por el propietario. Todo se resolvió con controles comunes del runtime existente, sin nuevo planificador, modelo de autoridad ni subsistema de permisos.

- **Permisos y recuperación.** `launch` es el único punto por el que pasa todo agente nuevo de un run existente (inicio, relevo, reemplazo, destino persistido tras un reinicio). Si el run es nativo no crea nada: descarta el destino y deja la sesión en su propio agente (`withholdHandoff`) o, sin agente, termina visiblemente (`failNative`). `prepareHandoff` falla si se le pide un relevo nativo. La procedencia nativa (`native`, `coordinationId` o historial «adopted») se rellena de forma duradera al guardar, de modo que un run antiguo sin `coordinationId` queda cubierto. Nada de lo que `exhausted` retiene se puede reactivar por otra ruta. El mismo agente se reanuda solo si siguen vigentes proveedor, modelo, sesión y herramientas de coordinación (`mayActOn`, un único control aplicado a reanudar, reenviar una reanudación pendiente, enviar informes y reabrir). El bloqueo del relevo multiproveedor es temporal para este PR, no una limitación definitiva del producto.
- **Identidad del turno y autoridad.** Los cierres se atribuyen por `turnId`: un error de un turno que no es el último admitido, o sin `turnId`, no cambia el run. El SDK 0.19.3 no pasa `turnId` ni identificador de llamada al contexto de una herramienta (`AgentToolContext = {agent, paseo, signal}`), así que la identidad se fija al llegar la llamada (turno activo en ese instante) y una mutación solo se acepta si ese turno fue admitido, sigue siendo el último y sigue activo; en otro caso se rechaza («cannot be attributed»). La identidad del llamante no se deduce solo del turno activo en el momento de actuar. Consultas (incluida la de hijos) estrictamente de solo lectura.
- **Admisión.** Reserva válida antes de admitir, unicidad y registro del run en la misma transacción de persistencia, reserva liberada si falla o se pierde, y liquidación de intentos de runs terminales como respaldo del guardado.
- **Petición y respuesta por turno.** Cada run toma la petición y la respuesta de su propio turno; un historial ambiguo da resultado «no verificado» que no activa decisiones de cuota. Cubre turnos cortos ya terminados, cierres tardíos y respuestas sin `turnId`.
- **Independencia de revisiones.** Se calcula con la procedencia completa del candidato (coordinadores anteriores y trabajadores relevantes); si falta evidencia queda sin verificar, nunca independiente de forma retroactiva.
- **Coordinación asíncrona.** Seguimiento, integración, dependencias y retención reconocen toda la coordinación lógica: una coordinación activa conserva runs y resultados anteriores (`planRetention`), y una raíz nativa sin `gitPlan` prepara su worktree de entrega (`git.adopt`) para integrar pronto lo que sus trabajadores entregaron localmente, de modo que los dependientes no esperan al fin del coordinador. No se serializan los trabajadores; solo las transiciones de estado usan el mutex existente.

Dos puntos de esta respuesta quedan sustituidos en la tercera iteración (ver abajo): la atribución de llamadas al turno activo en el momento de llegar, y la integración temprana mediante `git.adopt`.

## Tercera revisión de Codex sobre 148ccdb (no apta) y respuesta

Enfoque: separar los defectos propios de Zelqio, que se corrigen con el runtime existente, de las limitaciones estructurales del SDK de Paseo, que se documentan sin compensarlas con heurísticas.

### Defectos de Zelqio corregidos

- **B2 · Recuperación bajo otra sesión o sin autorización.**
  - Cada efecto pendiente persistido (reanudación o informe) guarda la identidad que lo autorizó: `binding {provider, model, sessionId}`.
  - `mayActOn` lo compara con el agente real y con el run actual. Un vínculo reconciliado después (por ejemplo, el mismo `agentId` bajo otra sesión) no autoriza un efecto anterior, y uno sin vínculo registrado se retiene con el motivo `authorization_unrecorded`.
  - Una raíz nativa de cualquier rol (también las antiguas adoptadas como `developer/implement`) exige herramientas de coordinación confirmadas antes de reanudarse.
  - La procedencia es triestado (`originOf`: nativa, Zelqio o incierta). Solo un run creado por Zelqio (`origin: "zelqio"` o historial `queued`) admite relevo. Uno de origen incierto, como un registro antiguo sin `native`, sin `coordinationId` y sin `adopted`, retiene el relevo con su motivo.
- **B3 · Integración Git real de los workers.**
  - Antes de asignar escritores, una raíz nativa recibe un destino de integración propio: una rama en el HEAD del checkout del coordinador, en un worktree de Zelqio (`prepareIntegration`).
  - Los escritores se planifican desde ese destino, de modo que su `gitPlan.source` coincide con el destino en el que se integran. Cada commit se integra en cuanto termina, los dependientes parten del destino ya integrado y no hay serialización global.
  - Al entregar, el trabajo propio del coordinador (sus commits y sus cambios sin confirmar) se incorpora con `foldCheckout`, que usa el mismo núcleo de fusión (`mergeInto`) que la integración y no modifica el checkout del coordinador.
  - Se eliminó la adopción tardía que creaba un destino distinto (`integration_target_changed` / `no_changes`).
- **B4 · Procedencia de revisiones.**
  - Para ser independiente, una revisión exige evidencia completa de los autores y del revisor; un historial truncado en 200 entradas no basta.
  - También exige que el SHA revisado descienda en Git de la base de la coordinación y que ninguna adopción partiera de un checkout con cambios. Sin Git, la revisión queda sin verificar.
  - La lista de participantes posibles no se usa como prueba de contribución.
- **Hallazgo 1 · Turnos tardíos.** Un `turn.before` que llega cuando no hay turno activo solo se admite si el timeline de Paseo muestra que va después del último admitido (`turnFollows`). Un evento antiguo se rechaza (`stale_turn`), y uno de orden no comprobable también (`turn_order_unverified`). Una raíz nativa sin turno acreditado da un resultado sin verificar.
- **Hallazgo 2 · Raíz duplicada.** El evento de creación de un agente se admite una sola vez de forma persistente, aunque la primera raíz ya se haya entregado.
- **Hallazgo 3 · Idempotencia de la delegación.** La clave de delegación y el límite de hijos se comprueban dentro de la misma transacción que inserta el hijo. Dos gestores con la misma clave producen una sola tarea.
- **Hallazgo 4 · Reserva huérfana.** Al reiniciar, la reconciliación existente liquida las reservas ambiguas cuya tarea no llegó a guardarse (`restart-orphan`).
- **D7 · Defecto real de la recuperación por cuota.**
  - La muestra de uso tenía que ser posterior a `resumeAt`, pero cada comprobación no verificada adelanta `resumeAt` hasta la siguiente comprobación.
  - Además, el plugin solo relee el uso de Paseo cada 30 s y nunca fuerza un refresco. Por eso una espera solo terminaba si Paseo muestreaba justo entre la hora programada de una comprobación y su ejecución.
  - En la ejecución fallida, el arnés forzó una muestra de Paseo (95 % disponible) cada 250 ms durante 491 s y hubo 14 comprobaciones sin verificar.
  - Hay un segundo caso del mismo defecto. La nota que pide atención tras 6 comprobaciones sin verificar añadía una entrada «waiting» que adelantaba el inicio de la espera. Lo destapó S7 aislado: con el recheck de 500 ms del arnés, la nota llegó 2,8 s después de la única muestra forzada. Con los 5 min de producción, esa muestra ya habría caducado.
  - Corrección: el umbral se fija al empezar la espera (`verifyAfter`, el mayor entre el inicio y el reinicio anunciado más su margen). Ni la siguiente comprobación ni las notas posteriores de la misma espera lo mueven. Un registro anterior fija el suyo en la primera comprobación.
  - Con la corrección, D7 pasa en unos 16 s, en la segunda comprobación.
  - El arnés registra la muestra de Paseo, el umbral fijo y la siguiente comprobación durante toda la espera.
- **Arnés.** D1 compartía el checkout de la raíz principal con agentes nativos, lo que daba `claimed_by_other` también en 148ccdb. Ahora usa su propio repositorio. `run-isolated.mjs` ejecuta cada escenario S1–S8 en un daemon y un home propios.

### Limitaciones de Paseo (upstream, sin heurísticas)

- **B1 · Sin identidad de turno ni de invocación en las herramientas.**
  - `AgentToolContext` solo trae `agent`, `paseo` y `signal`, en todas las rutas de despacho: MCP, puente de OpenCode y OMP.
  - Zelqio ya no atribuye una llamada al turno activo. La autoridad se comprueba a nivel de agente y coordinación viva (vínculo, política y transacción), y una llamada que Paseo canceló no produce efectos.
  - Límite residual: una llamada tardía de un turno anterior, mientras la coordinación sigue viva, cuenta como llamada de esa coordinación.
  - Propuesta no publicada: [`docs/upstream/paseo-agent-tool-invocation.md`](../upstream/paseo-agent-tool-invocation.md).
- **Sin lectura de permisos efectivos por agente.** No se puede leer sandbox, aprobaciones ni red de cada agente, así que no se puede demostrar un relevo con permisos equivalentes. Ese relevo sigue retenido.
- **`resumeOnStartup` es global** y no se puede vetar desde un plugin.

### Investigación de recuperación nativa de Paseo (punto 7)

- El único mecanismo de continuación automática de Paseo 0.19.x es `agents.resumeOnStartup` (+ `resumePrompt`): reanuda al reiniciar el daemon los agentes que estaban ejecutándose. Es global, no se dispara por cuota y no es enganchable desde un plugin (los hooks `turn.before/after` no esperan ni vetan). No hay recuperación nativa por cuota que pueda reactivar un coordinador ya reemplazado: la reanudación tras reinicio actúa sobre el agente nativo y entra como un turno más, que `admitTurn` rechaza si el coordinador fue sustituido (`superseded`).
- Configuración por proveedor reutilizable hoy: `disallowedTools` y `paseoTools{enabled, disabledTools}`, leídos con `coordinationToolsAvailable`. No existe lectura de sandbox/aprobación/red efectivos por agente ni un campo verificable de autorizaciones; por eso el reemplazo nativo con permisos equivalentes sigue sin ser demostrable.
- Límites upstream que habilitarían lo pendiente: (1) `turnId` e identificador de llamada en `AgentToolContext`; (2) lectura de permisos efectivos del agente (modo, sandbox, red, aprobaciones); (3) configuración de reanudación por agente o enganche vetable.
- Paseo 0.19.3 frente a 0.19.2: sin cambios en los tipos de `plugin`, `client` ni `protocol`.

## Validación de la tercera iteración

Entorno: daemon aislado de Paseo 0.19.3 con proveedores sintéticos.

- `delegation.mjs` D1–D9: 9 PASS sobre el código final. D7 tarda unos 16 s; antes fallaba a los 491 s.
- `run-isolated.mjs` S1–S8, cada escenario en su propio daemon y home: 8 PASS. Antes de la corrección del aviso, S7 falló una vez (ver D7).
- `tsc`, `eslint` y `vitest run`: 1249 pruebas superadas y 7 omitidas.
- Pruebas nuevas con Git real en `test/native-integration.test.ts`:
  - dos escritores en paralelo y la integración de cada commit;
  - un dependiente que parte del destino ya integrado;
  - el commit y los cambios posteriores del coordinador conservados, y el árbol final exacto;
  - la independencia de revisiones (SHA ajeno, historial truncado, coordinador anterior en otro proveedor, adopción con cambios).
- Reproducciones literales de la revisión en `test/native-coordination.test.ts`. Recuperación por cuota en `test/run-manager.test.ts`.
- El daemon habitual no se tocó. El sistema se reinició antes de este trabajo y el daemon volvió a arrancar solo con la versión instalada; el mismo proceso siguió escuchando en su puerto antes y después de cada escenario.

Pendiente de validación real: proveedores reales (Claude, Codex, OpenCode), el Composer en pantalla y una revisión independiente de Codex sobre el SHA final.

## Validación de la segunda iteración (histórica)

Entorno: daemon aislado de Paseo 0.19.3 (sandbox de pruebas), proveedores sintéticos, daemon habitual (6767) verificado intacto (mismo proceso) al final.

- Arnés: el espacio de trabajo es un repositorio Git con un commit (corrige un fallo `not_a_git_checkout` anterior a este cambio, presente en `main`). D2 y D6 esperan escritores independientes simultáneos en worktrees propios; D5 espera 31 s a que el plugin relea el uso (caché de 30 s); D8 verifica turnos 1 y 2 con admisión por evento y autoridad confirmada; D9 verifica que con las herramientas del proveedor desactivadas no se mueve la sesión.
- `delegation.mjs` D1–D9: D1–D6, D8 y D9 PASS. **D7 (reinicio del daemon con tarea en espera de cuota) es intermitente**: 6 PASS y 2 FAIL en el candidato (los dos fallos fueron las dos primeras ejecuciones, una dentro de la tanda completa y otra aislada) y 6 PASS en 6 ejecuciones del commit anterior 7055241 en un worktree limpio (una de ellas con otro bucle del arnés ejecutándose a la vez). En los fallos la tarea sigue en `waiting_quota` con comprobaciones «no verificadas»: la muestra de uso que fuerza el arnés cae antes de la siguiente comprobación y Paseo no vuelve a muestrear dentro del tiempo del escenario. No se identificó una causa en los cambios de esta iteración (la ruta de verificación de cuota no se modificó) pero tampoco se descarta; queda como riesgo abierto.
- `run.mjs` S1–S8: PASS, ejecutado cada escenario por separado con id propio (los escenarios en una sola tanda se contaminan por la caché de uso de 30 s; ya ocurría antes de este cambio).
- Pruebas unitarias nuevas: `test/native-coordination.test.ts` cubre relevo nativo durante la espera de cuota, destinos persistidos sin `coordinationId` tras reinicio, reanudación del mismo agente con identidad/sesión/política vigentes y su bloqueo si cambian, cierres y llamadas tardías, unicidad de admisión desde dos gestores, reservas bloqueadas y agentes perdidos, petición/respuesta por turno (corto, ambiguo), independencia de revisiones entre coordinadores, retención de una cadena activa, integración temprana para dependencias de trabajadores y consultas sin escritura. Más `test/automatic-routing.test.ts`, `test/coordination-tools.test.ts`, `test/paseo-agent-port.test.ts`.

Limitaciones reales: proveedores sintéticos, sin Claude, Codex ni OpenCode reales ni Composer en pantalla; `lastReply` conserva el comportamiento anterior si Paseo no etiqueta las entradas con `turnId`; el SDK no ofrece `turnId` en las herramientas (las mutaciones ambiguas se rechazan); falta la revisión independiente focalizada de Codex sobre estas correcciones (no se puede lanzar desde esta sesión) y el informe completo de Codex no llegó al sucesor.

## Base de compatibilidad con Paseo

Paseo 0.19.3 es la nueva base (los `.d.ts` de `plugin`, `client` y `protocol` son idénticos a 0.19.2 y 0.19.1): SDK fijado en 0.19.3, manifiesto `>=0.19.3 <0.20.0`, matriz y arneses actualizados. Política permanente mientras Paseo < 1.0.0 en `docs/COMPATIBILITY.md`. La instalación habitual y el daemon activo no se han actualizado: el propietario debe actualizar el daemon a 0.19.3 antes de instalar este plugin.

## Visibilidad en el Composer (investigación)

`addComposerItem` coloca el control donde decide Paseo; en una conversación existente lo agrupa en el modal Features y el SDK no ofrece prioridad ni fila. El SDK ofrece `addComposerPill({ id, workspaceId, agentId, button })`, un botón por agente con popover que recibe `agentId`. No se ha comprobado visualmente que la pill ocupe la fila principal ni que un plugin pueda registrarla para cada agente sin enumerarlos; no se cambió la interfaz. Propuesta upstream: `placement: "primary"` en `addComposerItem` y `agent.id` en `PluginComposer.agent`.

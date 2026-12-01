# S07-T05: diseño de la gestión acotada de checks fallidos de Autopilot (2026-12-01)

Propuesta de solo lectura producida por una ejecución de Zelqio Flow (rol de arquitectura). Se implementa por pasos pequeños: los pasos 1 y 2 (estado, clasificación y push fast-forward sobre un PR publicado) primero; el paso 3 (`requestFix`) después de revisar los anteriores.

**Modelo:** Sonnet 5.5, porque es diseño de lectura sin cambios. No pude leer `docs/evidence/S11-dogfooding-designs.md`: no contiene "Autopilot". Lo diseñé con el código y con el criterio de `S07-T05`, que dice que falta "la gestión de comprobaciones fallidas con un intento de corrección del agente".

## Punto de partida

- **Lectura del estado de checks.** `inspectGitHubEvidence` ya devuelve `checks[{name, appId, status}]` con `failed` o `pending`. En `finishPull`, la rama `checks_blocked` solo reintenta si todos están `missing`, `pending` o `passed`. Con un `failed` devuelve `review("checks_unverified")`.
- **Rebase y PR publicado.** `rebase` exige rama no publicada, así que no sirve con un PR abierto. Un arreglo debe ser un commit nuevo encima, con push normal sin fuerza.
- **Retiro del worktree.** `retire` ya devuelve `false` con `prUrl` sin `merged` o con estado `review` o `checks` (`pendingValidation`). Mientras el PR siga abierto, el worktree se conserva.
- **Reasignación de agentes.** `reassignLost` y `prepareHandoff` ya cubren "otro agente en el mismo worktree" con clave `${run.id}-a${n}` y `launch`.

## Diseño mínimo

**1. Lectura.** Cuando todos los checks están terminados y al menos uno es `failed`, se extrae solo `{name, status}` de los checks requeridos. Nunca se leen logs, anotaciones ni `output.summary`. El prompt de arreglo contiene únicamente los nombres, acotados y saneados (`clip`, sin saltos de línea), con esta frase fija: "estos checks requeridos fallaron; reproduce localmente con los scripts del repo". Nada de texto de GitHub llega como instrucción. Si hay `ambiguous` o `missing` mezclados con `failed`, no se intenta arreglar y se pasa a `review`.

**2. Solicitud del arreglo.** Es una función nueva en `RunManager` (`requestFix`), disparada desde `advanceDelivery` cuando `delivery.state === "review"` con `reason: "checks_failed"` y el modo es Autopilot.
- Reserva una clave `${run.id}-fix${n}` y registra el plan en `plans` antes de actuar, igual que `rebase`, para que un reinicio no duplique.
- Usa `prepareHandoff` con `reason: "checks_fix"` sobre `launch`. Prefiere el mismo agente si sigue vivo (`snapshot` no archivado). Si no, `choose` selecciona uno nuevo, y respeta cuota y autorización.
- El run pasa de `delivered` a `running` con el mismo `gitPlan.cwd`.
- Tope de 2 intentos (`fixAttempts`), contado aparte de `iteration` y de `maxAttempts`.
- Al terminar el agente, `deliver` hace `commit()` sobre el worktree. El `sha` nuevo vuelve a `pending`.

**3. Nuevo candidato.** Hace falta una ruta de push que hoy no existe:
- Hoy `previous && previous !== candidate` produce `remote_ref_changed`.
- Se añade el caso "la rama remota es ancestro del candidato y el PR existente apunta a ella". Hace push sin fuerza con expected-old.
- `exactPull` tolera `head.sha` igual al candidato anterior, guardado en `fix.previousSha`.
- Se re-ejecuta todo el pipeline: `scan(since..candidate)`, inspección de commits, `decision`, `prEvidence` y `ownerApproval`.
- `since` queda fijado en `fix.since`, el `baseSha` del PR. La lógica actual de `iteration` asume un commit único (`candidate^`) y se rompería con commits de arreglo.
- El `approval` se descarta (`approval: undefined`). Ya se invalida por cambio de `head.sha` en `finishPull`.

**4. Lo que sigue deteniendo (a `review`, sin intento):**
- Rutas sensibles o contenido sin clasificar: lo decide `scan`/`decision` sobre el diff completo `since..candidate`.
- Reviews requeridas: owner o GitHub (`githubWaiting`).
- Riesgo desconocido.
- Presupuesto vencido: `approvalExpiresAt` y `validUntil`.
- Cuota agotada o sin objetivo autorizado: `choose` no devuelve selección.
- Cambios de ajustes, `checkout_taken_over` (mensaje del usuario), `autopilot_exhausted`, y el mismo check fallando tras 2 arreglos.

**5. Retiro retrasado.** No requiere código nuevo si el estado se mantiene en `review` o `checks` con `prUrl`. Hay que añadir una prueba que lo fije, y que `retained` no se marque mientras `fixAttempts < 2` y haya un fix pendiente. `retire` solo corre en `merged`, `direct`, `local` o cancelado.

## Estado (todo opcional, el estado antiguo parsea)

En `RunDelivery`:
```
fix?: { attempts: number; since: string; previousSha?: string; checks?: {name; status}[] }
```
Razón nueva: `checks_failed`. No hay migración: sin `fix` el comportamiento es el actual. `run-views.ts` lo expone igual que `iteration`.

## Pruebas

Se usan los fixtures de Git real y el `gh` falso.
- Un check `failed` genera una solicitud con un solo intento y una clave estable tras reinicio.
- El prompt no contiene el texto del log. Se prueba con un `output.summary` hostil.
- El push con el candidato nuevo es fast-forward y el PR existente se reutiliza.
- Cambia el SHA, se invalida la aprobación y se vuelve a ejecutar el pipeline completo.
- El tercer fallo y el mismo check repetido van a `review`.
- Cada parada de la sección 4 tiene su caso.
- El worktree sigue registrado y no se retira durante el arreglo.
- Se guarda un estado antiguo sin `fix` como fixture.
- Los demás modos no cambian.

## Riesgos

- **Push a rama publicada:** es la parte delicada. Debe verificar el ancestro y usar expected-old, sin `--force`.
- **Agente que cambia ajustes, workflows o tests para pasar el check:** lo cubre el escaneo de rutas sensibles sobre el diff acumulado.
- **Checks inestables:** pueden gastar los 2 intentos en un fallo que no es del código.
- **Carrera entre un fix y un rebase de base movida:** se serializan, porque con PR publicado el rebase ya está prohibido.

## Pasos (por dependencia)

1. **Estado y clasificación.** Añade `fix`, la razón `checks_failed` y la lectura de `{name, status}`, con el check fallido llevado a `review`. Incluye la vista y las pruebas del estado antiguo.
2. **Push fast-forward sobre PR existente.** Es independiente del agente: una ruta para el candidato nuevo con commits previos. Prueba con Git real y revalidación del pipeline.
3. **`requestFix` en `RunManager`.** Prompt…

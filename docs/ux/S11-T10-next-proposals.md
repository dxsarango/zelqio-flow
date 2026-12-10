# S11-T10 — Propuestas A–E (aprobadas el 2026-12-10)

El propietario aprobó las cinco, con las condiciones que figuran bajo cada una. Aprobada no significa implementada ni validada con proveedores reales.

| Propuesta | Estado |
|---|---|
| A. Selector de base | Integrada (#211); comprobada en el cliente web contra un Paseo aislado |
| B. Iniciar desde el workspace | Integrada (#213); comprobada en el cliente web contra un Paseo aislado |
| C. Active / Attention / History | Pendiente; plan abajo |
| D. Reconocer frente a resolver | Pendiente; plan abajo |
| E. Revisión de permisos en Codex | Integrada (#210); probada de forma aislada |

## A. Selector de base en New coordination

Hoy el panel muestra la base del checkout y pide una segunda pulsación si le faltan commits (#208). Para empezar desde la rama de integración sin tocar el checkout:

```
Origen    <directorio del proyecto>
Base      ( ) Rama abierta   fix/old-topic @ 8710e5f3   6 por detrás
          (•) Integración    origin/main  @ 3846538c   según el último fetch
```

- El worktree se crearía desde el commit exacto elegido; no se cambia de rama ni se descartan cambios.
- Preseleccionada: la rama abierta, salvo que le falten commits.
- Sin integración conocida no aparece el selector.
- No hace `fetch`.

Condiciones: si el contexto cambia entre la selección y el arranque, se rechaza o se pide confirmar de nuevo; se mantiene la idempotencia de #208; no se fuerza `main`; la entrega solo puede ir a la rama de integración elegida.

## B. Iniciar desde el workspace

Mecanismo nativo de Paseo 0.20.3: elemento del Command Center y botón de cabecera con contexto de workspace, que abren un panel.

```
[workspace fix/algo]  ···  ◇ Coordinar aquí
   → panel New coordination con
     Proyecto  (fijado por el workspace)
     Origen    directorio de ese workspace
     Base      su rama @ commit
     Objetivo  [______________]
```

- Reutiliza `coordination.options` y `runs.submit`; el servidor resuelve el directorio a partir del workspace que lista Paseo, no de lo que envíe el cliente.
- Crea una conversación gestionada nueva. Convertir la conversación actual (Automatic con continuidad) depende de PASEO-C01 y no se propone.
- Runs → New coordination se mantiene.
- La v1.0 aprobada decía «sin entrada extra en el Command Center»: esto la revisa.

Condiciones: incluye el selector A; el servidor verifica workspace, proyecto, directorio y base; no se presenta como convertir una conversación existente; no se modifica el Composer (#191); escritorio, móvil, claro y oscuro, inglés y español.

## C. Active / Attention / History

```
Runs:  [ Activas 0 ]  [ Atención 14 ]  [ Historial 100 ]
Overview y Agents usan los mismos tres contadores.
```

| Vista | Contiene |
|---|---|
| Activas | `running`, `queued`, `waiting_quota` y coordinaciones con trabajo pendiente |
| Atención | permisos, bloqueos, estancadas, resultados por revisar, autorizaciones de modelo, entregas que piden intervención e incidencias fallidas sin reconocer ni resolver |
| Historial | terminadas sin pendientes, incidencias reconocidas y resueltas con evidencia |

- Un solo clasificador compartido; se elimina el corte de 7 días.
- Efecto hoy: Atención tendría 14 (5 recientes más 9 que ahora salen como pasadas). Por eso va junto con D.

Condiciones: actividad y atención son distintas (una ejecución activa puede pedir atención) y los contadores no deben contar dos veces sin explicarlo; el historial conserva el resultado original.

## D. Reconocer frente a resolver

| | Reconocida | Resuelta |
|---|---|---|
| Quién | el propietario, con un botón | Zelqio, solo con evidencia vinculada |
| Evidencia válida | ninguna: es un «visto» | PR fusionado vinculado al run, entrega posterior del mismo candidato, recuperación registrada, operación Git completada |
| Efecto | sale de Atención, queda en Historial como reconocida | igual, con la evidencia enlazada |

No sirven como resolución: sesión archivada, PR sin vínculo, que un agente diga que terminó, o el paso del tiempo. Reconocer no autoriza, no aprueba, no reabre, no ejecuta ni cambia `failed`. Es un registro persistente nuevo, fuera del esquema de runs para no romper la vuelta atrás, y requiere revisión independiente. La resolución automática se limitaría a las entregas que Zelqio ya observa.

Condiciones: reconocer queda registrado y consultable; no aprueba permisos, no autoriza entregas, no elimina worktrees ni oculta permisos activos, operaciones pendientes o trabajo recuperable; una incidencia material nueva vuelve a Atención.

## E. Revisión de permisos en Codex

Defecto comprobado (`docs/evidence/S11-T10-managed-coordination.md` §13): con «Revisión de permisos del proveedor» activada, Zelqio elige el modo `auto`, que en Codex es el flujo normal con aprobaciones del usuario. La revisión automática de Codex es `auto-review`.

Cambio: en `nativeReviewMode` preferir `auto-review` y después `auto`. Claude sigue usando `auto`. **Efecto:** los agentes de Codex que escriben en su worktree preguntarán menos, porque su revisor automático resolverá los avisos rutinarios. Requiere tu aprobación por ser un cambio de permisos.

Condiciones: solo agentes gestionados que escriben en su worktree; respeta la opción existente, el sandbox y las políticas; no cambia la configuración global de Codex ni sesiones existentes; sin acceso total ni aceptación indiscriminada. El revisor automático puede consumir cuota del plan.

## Plan para C y D (siguiente ciclo)

Dos PR, partiendo de `main`:

1. **Clasificador (C).** `client/run-attention.ts` pasa a devolver, por ejecución, `active` (abierta) y `attention` (pide intervención o es una incidencia sin reconocer), que no se excluyen; Historial es lo terminado sin ninguna de las dos. `runs-view`, `overview-view`, `agents-view` y `agent-topology` usan solo eso. Desaparece el corte de siete días. Los contadores indican que una ejecución activa con atención cuenta en ambas.
2. **Reconocer y resolver (D).** Almacén propio `acknowledgements.json` (versionado, fuera del esquema de runs: la versión anterior lo ignora). Cada entrada: identificador del run y huella de la incidencia (estado, motivo de entrega y resultado); si la huella cambia, vuelve a Atención. Una RPC para reconocer y su lectura en las vistas. No se reconoce lo que tenga permisos activos, operaciones Git pendientes, autorizaciones propuestas o trabajo retenido sin resolver. Resuelta solo cuando la entrega que Zelqio ya observa queda `merged`, `integrated` o `direct`, con su SHA o PR. Revisión independiente por la mutación persistente.

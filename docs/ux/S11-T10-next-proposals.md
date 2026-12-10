# S11-T10 — Propuestas pendientes de aprobación (2026-12-10)

Nada de esto está implementado. Cada bloque se aprueba o rechaza por separado.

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

## D. Reconocer frente a resolver

| | Reconocida | Resuelta |
|---|---|---|
| Quién | el propietario, con un botón | Zelqio, solo con evidencia vinculada |
| Evidencia válida | ninguna: es un «visto» | PR fusionado vinculado al run, entrega posterior del mismo candidato, recuperación registrada, operación Git completada |
| Efecto | sale de Atención, queda en Historial como reconocida | igual, con la evidencia enlazada |

No sirven como resolución: sesión archivada, PR sin vínculo, que un agente diga que terminó, o el paso del tiempo. Reconocer no autoriza, no aprueba, no reabre, no ejecuta ni cambia `failed`. Es un registro persistente nuevo, fuera del esquema de runs para no romper la vuelta atrás, y requiere revisión independiente. La resolución automática se limitaría a las entregas que Zelqio ya observa.

## E. Revisión de permisos en Codex

Defecto comprobado (`docs/evidence/S11-T10-managed-coordination.md` §13): con «Revisión de permisos del proveedor» activada, Zelqio elige el modo `auto`, que en Codex es el flujo normal con aprobaciones del usuario. La revisión automática de Codex es `auto-review`.

Cambio: en `nativeReviewMode` preferir `auto-review` y después `auto`. Claude sigue usando `auto`. **Efecto:** los agentes de Codex que escriben en su worktree preguntarán menos, porque su revisor automático resolverá los avisos rutinarios. Requiere tu aprobación por ser un cambio de permisos.

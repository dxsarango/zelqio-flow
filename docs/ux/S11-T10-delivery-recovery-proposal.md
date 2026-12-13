# S11-T10 · Recuperar una entrega conservada

Estado: **propuesta, sin implementar**. Publicar un candidato es un efecto remoto nuevo y necesita aprobación del propietario.

## Qué ocurre hoy

- Una publicación denegada queda como `remote_denied` sin siguiente comprobación. Conceder después el permiso al proyecto no la publica: no hay reintento automático, ni para este candidato ni para otros conservados.
- El worktree puede retirarse; la rama y el commit se conservan.
- Publicar a mano es posible, pero Zelqio Flow no registra la PR y la ejecución sigue pidiendo atención. El reconocimiento de fusiones externas no lo cubre, porque parte de una PR registrada.
- La retención borra la ejecución terminal pasado el plazo. La rama permanece en Git; la referencia desde Zelqio Flow, no.

## Operación propuesta

Dos pasos, solo desde la interfaz y nunca como herramienta de un agente.

**1. Comprobar (solo lectura).** Para una ejecución terminal con commit registrado y sin PR:

| Comprobación | Si falla |
|---|---|
| El commit existe y la rama planificada o su referencia conservada apunta a él | No se ofrece publicar |
| La rama remota no existe o ya apunta a ese commit | Se muestra y no se publica |
| No hay ya una PR de esa rama | Se muestra la PR y no se crea otra |
| La concesión del proyecto permite `git.push` de la rama y `pr.create` sobre la base | Se indica qué permiso falta |
| No hay operación Git pendiente de la ejecución | Primero se reconcilia |

Informa también de si la base avanzó, del estado de la revisión independiente de ese SHA y de las comprobaciones registradas. Lo que no se sabe se muestra como desconocido.

**2. Publicar (confirmación por candidato).** La confirmación queda ligada a ejecución, SHA, destino y base, revisión de la política y caducidad corta. Ejecuta el envío de la rama y la creación de la PR con el mismo diario de operaciones que la entrega normal, de modo que un resultado ambiguo se reconcilia antes de repetir.

## Límites

- El commit se publica tal cual: sin rebase, sin correcciones y sin fusionar.
- La ejecución no se reabre ni cambia su estado histórico. La recuperación se guarda aparte, como las resoluciones, y entra en retención y borrado local.
- Conceder un permiso no publica nada por sí solo.
- No depende de identificar al agente ni de enviarle mensajes.

## Aceptación

Permiso ausente y concedido; SHA o rama cambiados; rama remota con otro commit; PR ya existente; corte tras el envío y antes de crear la PR; confirmación caducada o con destino distinto; dos confirmaciones simultáneas; purga durante la operación. Revisión independiente del SHA exacto antes de integrar.

## Decisión pendiente

Autorizar la implementación de la comprobación de solo lectura y de la publicación confirmada, o solo la primera.

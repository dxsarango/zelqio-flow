# Archivado de workspaces nativos de Paseo: no se implementa

**Progreso.** Se revisaron los tipos instalados de `@getpaseo/client`, `@getpaseo/plugin` y `@getpaseo/protocol` 0.17.4 para decidir si Zelqio Flow puede archivar el workspace nativo de un worktree retirado. Conclusión: **no se implementa**, porque archivar un workspace puede eliminar el worktree y no hay una variante no destructiva documentada. No se ejecutó ningún código ni se arrancó un daemon.

## Qué existe

| API | Ubicación en los tipos | Observación |
|---|---|---|
| `DaemonClient.archiveWorkspace(workspaceId, requestId?)` | `client/dist/daemon-client.d.ts:986` | Mensaje `archive_workspace_request`; la respuesta trae `archivedAt`, `error` y `canceled`. Sin opciones: no hay modo "solo ocultar", ni "no tocar el directorio". |
| `PaseoWorkspaceHandle.archive()` y `workspaces.archive()` | `client/dist/index.d.ts:142,166` | Envoltorio de lo anterior; mismo contrato. |
| `DaemonClient.undoWorkspaceArchive` | `client/dist/daemon-client.d.ts:1048` | Su comentario dice que deshacer "recrea el worktree". Implica que archivar lo elimina. |
| Hook `PluginWorktreeRemoveRequest` | `plugin/dist/server/worktree.d.ts:16-23` | Incluye `reason: "archive" \| "rollback"` y `force`. Archivar dispara la eliminación del worktree. |

## Por qué se descarta

1. El comentario de `archiveWorkspace` en `client/dist/daemon-client.js:1983` indica que el archivado puede esperar una operación de checkout y luego "ejecutar teardown y eliminación por el manager". Es decir, borra el directorio del worktree.
2. La eliminación llega al plugin con `reason: "archive"` y un `force` que Zelqio Flow no controla.
3. El RPC no admite parámetros para evitar la eliminación. No se puede garantizar que sea no destructivo ni que no fuerce.
4. Aunque `GitDelivery.retire` ya haya retirado el worktree, el archivado volvería a ejecutar el borrado sobre una ruta que Zelqio Flow no puede verificar en ese momento. Para un workspace adoptado o el checkout principal sería peligroso.

## Límites de esta revisión

- Solo análisis estático de tipos y del cliente JS instalado; no se probó el efecto real en un daemon.
- Se podría reconsiderar si una versión futura de Paseo documenta un archivado que solo oculte la entrada sin tocar el directorio, o si se verifica en un daemon de prueba que sobre un worktree ya retirado es un no-op.

## Alternativa mientras tanto

Las entradas muertas quedan listadas y pueden archivarse manualmente desde Paseo, bajo supervisión del propietario.

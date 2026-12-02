# S11-T09 · Relevo y revisión de políticas de modelos locales

## Dogfooding del 2 de diciembre de 2026

| Control | Resultado | Evidencia |
|---|---|---|
| Reasignación del encargo ante agotamiento natural | PASS | El run de implementación agotó Claude a las 05:47:51 UTC y quedó asignado a Junie Lite a las 05:47:56 UTC. Junie completó el encargo y Zelqio Flow registró la entrega Git local `f8dec3c66919c4c09feeef80dc8d939b48def9a4` a las 06:44:03 UTC. El reflog registra `deliver run`. La rama local conserva el resultado y la entrega registra el retiro del worktree. |
| Sucesión automática de la sesión coordinadora raíz | BLOCKED | La sesión anterior quedó inactiva tras el aviso del límite de cinco horas. El run del encargo tenía su propio registro, sin `parentRunId`. La sesión raíz se inició directamente en Paseo y carecía de un run de Zelqio Flow asociado. No había un schedule de relevo vigente para el proyecto. El journal y el watchdog de coordinación permanecen sin conexión al runtime de la sesión raíz. El propietario autorizó el relevo manual y se conservaron ambas sesiones. |
| CI y publicación del candidato original | NOT_RUN | GitHub devolvió cero PR abiertos. `main` conserva protección de rama al día y los cuatro checks obligatorios. El commit del candidato está en una rama local. |

La reasignación de un run gestionado tenía una tarea y un intento persistidos. La continuidad de una sesión raíz externa requiere asociar su autoridad, cercarla por época y verificar una vía soportada de sucesión en S05-T04. El incidente se registra allí y no introduce un supervisor adicional.

## SDK nativo de permisos

Se inspeccionaron las declaraciones públicas de `@getpaseo/plugin` y `@getpaseo/client` 0.17.4, 0.17.5, 0.17.6, 0.18.0 y 0.18.1. `agent.permission.before` y `.after` observan solicitudes de una sesión. `PaseoAgentRef.respondToPermission` responde a una solicitud existente por ID. `toolPolicy.preapproved` acota preaprobaciones MCP por servidor y herramienta exactos. Los contratos públicos inspeccionados no exponen una operación para originar desde el plugin una solicitud nativa de autorización de modelo en una sesión existente. La emisión de un proveedor propio corresponde a sus sesiones y no habilita inyectar solicitudes en OpenCode. [Documentación de hooks de Paseo](https://paseo.sh/docs/plugins/hooks).

Quedan pendientes la validación de los permisos efectivos durante toda la sesión de OpenCode y la prueba del límite de tiempo real sin efectos externos al alcance. Durante esta revisión se consultaron superficies de solo lectura y fixtures. La ventana de dos horas no se inició. [Decisión de alcance](../adr/S11-local-execution-policy.md).

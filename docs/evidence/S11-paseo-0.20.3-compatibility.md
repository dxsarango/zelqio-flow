# Compatibilidad con Paseo 0.20.3 (nueva base)

Estado: candidato. El daemon habitual del propietario no se ha actualizado ni recargado.

## Cambios del SDK (0.20.2 → 0.20.3)

Comparación de los ficheros de `getpaseo/paseo` entre `v0.20.2` y `v0.20.3` (`gh api repos/getpaseo/paseo/compare/v0.20.2...v0.20.3`) y de las notas de la versión.

- **Sin cambios** en `packages/plugin/src/server/agent-tools.ts` ni en `lifecycle.ts`. `AgentToolContext` sigue siendo `{agent, paseo, signal}`: ninguna llamada a una herramienta lleva la identidad inmutable del turno de origen. **0.20.3 no resuelve PASEO-C01.**
- **Protocolo:** una llamada a una herramienta MCP y una solicitud de permiso pueden llevar `mcp: { server, tool }`; `name` sigue siendo el nombre del proveedor. El plugin busca `zelqio_` en `name` y no depende de ese campo.
- **Cliente de plugins:** `client.addChatFooterItem` (elementos al pie de una conversación). No se usa todavía.
- **Plugins, correcciones:** un padre ya no se despierta por un permiso de un hijo que un plugin ya respondió; las notificaciones de un agente ya no se deduplican con las de otro. Sin efecto en contratos usados.
- **Daemon, correcciones relevantes:** agentes OpenCode v2 ya piden permiso al usar herramientas de Paseo cuando una regla `ask` aplica; fallo de creación de agente informa su código específico en lugar de `unknown` (el plugin clasifica por nombre de error, no por ese código).
- **Herramientas MCP de Paseo:** `list_agents` y `list_workspaces` devuelven resultados cortos; `inspect_workspace` es nuevo. El plugin no las usa.

## Verificación

- `@getpaseo/plugin` fijado a 0.20.3 (`package.json` y `package-lock.json`); `client`, `protocol` y `relay` resuelven a 0.20.3.
- `tsc`, `eslint` y la suite completa pasan con el SDK 0.20.3.
- Manifiesto: `>=0.20.3 <0.21.0`. Los arneses `poc/e2e` toman 0.20.3 como versión predeterminada.

## E2E en un daemon real 0.20.3 aislado

Paquetes `@getpaseo/cli`, `client` y `plugin` 0.20.3 instalados en un sandbox temporal fuera del repositorio; cada escenario con su propio daemon, home y perfil Git aislado. Proveedor sintético, sin cuota ni cuentas reales. El daemon habitual (puerto 6767) conservó dirección y proceso antes y después.

| Arnés | Resultado |
|---|---|
| `run-isolated.mjs` S1–S8 (un daemon por escenario) | 8 PASS, 0 fallos |
| `delegation.mjs` D1–D7 (delegación, dependencias, límites, cascada de parada, reinicio y reanudación) | 7 PASS |
| `worktree-base.mjs` (el worktree parte de la base fijada por SHA aunque la rama local se mueva) | PASS |

## No verificado

- Interfaz en un cliente 0.20.3 real (escritorio e iOS): la comprueba el propietario al actualizar.
- Proveedores reales en 0.20.3 (ver `docs/evidence/S11-T10-managed-coordination.md`, §9).

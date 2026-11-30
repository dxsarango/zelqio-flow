# Compatibilidad con Paseo 0.18.0 y 0.18.1 (2026-11-29)

**Motivo.** El cliente iOS del propietario pasó a 0.18.0 y marcó Zelqio Flow como fallido: el manifiesto exigía `>=0.17.4 <0.18.0`. **Resultado: PASS** para 0.18.0 y 0.18.1; el rango pasa a `>=0.17.4 <0.19.0`.

## Versiones efectivas

| Componente | Versión |
|---|---|
| Daemon habitual (no se toca) | 0.17.4 |
| CLI local | 0.17.4 |
| Cliente iOS del propietario | 0.18.0 |
| Última publicada en npm | 0.18.1 (0.18.0 y 0.18.1 salieron el 2026-11-27) |

El rechazo lo hace la comprobación del rango contra la versión del cliente o del daemon; en un daemon aislado 0.18.1 se reprodujo el mensaje `Plugin … requires Paseo >=0.17.4 <0.18.0. Your daemon is 0.18.1`.

## Cambios oficiales y del SDK

Notas de 0.18.0 y 0.18.1 (`gh release view`): navegador remoto, preferencias de notificación por dispositivo y notificaciones de plugins, prompts de sistema en perfiles de agente, resaltado de sintaxis, uso de gasto extra, instrucciones de metadatos de host y correcciones. Una corrección de 0.18.0 relevante: «iOS fallaba al conectar cuando un plugin de cliente importa `react-native`» (el plugin lo hace).

Comparación de los `.d.ts` 0.17.4 → 0.18.1 (`plugin`, `client`, `protocol`): **sin archivos ni exportaciones eliminados y sin cambios de firma incompatibles**. Solo añadidos:
- `plugin`: `PluginNotifications` y `onNotificationOpen`, `PluginHostNavigationActions`, `parentWorkspace`, `workspaceId` en la petición de `agent.create.before`, ganchos `terminal.create.before` y `command.run.before`, `wrap` de lanzamiento, capacidades `session.launch_wrap` y `request.cancel`, `catalogRefresh` de proveedor.
- `client`: `livenessHeartbeat`, `includeProviders`, `createNetworkTunnelTicket`, `setTailscaleEnabled`, preferencias de notificación en `registerPushToken`.
- `protocol`: `systemPrompt` opcional en perfiles de agente, `launchWrap`.

## Pruebas

Todas en aislamiento: puerto y home propios, daemon real de la versión probada; al final cada ejecución comprueba que el daemon habitual (puerto 6767, PID 26612) no cambió.

| Prueba | 0.17.6 (base) | 0.18.0 | 0.18.1 |
|---|---|---|---|
| E2E S1–S8: creación, reasignación por cuota, espera y reanudación, respuesta con aviso, Automatic nativo, reinicio del daemon, reasignación solapada, takeover | PASS | PASS | PASS |
| Delegación D1–D7: coordinador con herramientas, hijos nativos y dependencias, informe, reasignación de un hijo, límites y sin recursión, cancelación en cascada, reinicio con hijo en espera | PASS | PASS | PASS |
| `npm run check` (typecheck, lint, 610 pruebas) con el SDK de esa versión | PASS | PASS | PASS |

Con el SDK 0.17.5 también pasa (610 pruebas). Con 0.17.4 pasa en la integración continua y es la versión del daemon habitual donde se hicieron las pruebas reales.

Hallazgo del arnés (no de Paseo): desde #99 una reanudación exige una muestra de cuota observada después del instante de comprobación, y los arneses S3, S6, S7 y D7 refrescaban la cuota antes. Fallaban igual en 0.17.6, que descartó 0.18 como causa. Los arneses refrescan ahora tras el restablecimiento, como hace Paseo en uso real.

## Cobertura de lo pedido

Compositor y routing (S5, Automatic nativo y selección), delegación (D1–D7), RPC (todos los `zelqio.*` usados por los escenarios), cuotas (S2–S7, D4, D7), hooks (`agent.create.before/after`, `agent.open.before` con herramientas, `agent.turn.after`) y SDK de servidor: probados en daemon real. Componentes de interfaz: **compilan y se empaquetan contra los tipos de cliente 0.18.x**, pero no se ejecutó la interfaz en un cliente 0.18.0.

## Validación del propietario

2026-11-29: el propietario confirmó que Zelqio Flow vuelve a funcionar correctamente desde el cliente iOS 0.18.0 con el daemon habitual 0.17.4, tras la recarga del plugin en `ad36901`. Queda cerrada la comprobación visual y la combinación exacta cliente 0.18.0 con daemon 0.17.4.

## Actualización del propietario a 0.18.1 (2026-11-30)

El propietario actualizó Paseo a 0.18.1 y volvió a usarlo desde el escritorio. Versiones efectivas: daemon 0.18.1 (iniciado 2026-11-30 02:23 UTC), CLI 0.18.1, cliente de escritorio 0.18.1, iOS 0.18.0. Zelqio Flow aparece en escritorio y el dashboard y el asistente de configuración funcionan (confirmación del propietario: evidencia visual parcial).

Con la instalación real (`ad36901` y después `6da09c2`, sin reinstalar):
- **Preservación:** 37 ejecuciones (34 entregadas, 2 canceladas, 1 fallida), onboarding completado, modo Smart Review, estrategia equilibrada, proveedores Claude y Codex como primarios y OpenCode como auxiliar, Power Management sin activar y los 7 roles.
- **Escritura con entrega Git:** run real en worktree propio, commit local, retirada del worktree y rama conservada.
- **Delegación multiagente:** coordinador con dos hijos de rol reviewer que contaron 42 y 18 archivos (correcto) y devolvieron el informe.
- **Cliente antiguo:** un cliente SDK 0.17.4 también se conecta y usa los RPC del plugin contra el daemon 0.18.1.

## Limitaciones

- La confirmación del propietario es general (el plugin deja de aparecer como fallido y funciona); no hay detalle por pantalla ni captura.
- El cliente de escritorio y un daemon 0.18.x con interfaz real no se probaron; el daemon 0.18.x se probó por RPC y E2E aislados.
- Los parches futuros de 0.18 quedan cubiertos por el rango y deben verificarse con `tools/check-paseo-compat.mjs` y el procedimiento de `docs/COMPATIBILITY.md`.

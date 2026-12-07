# Propuesta upstream: identidad de turno e invocación en `AgentToolContext`

Estado: **borrador, no publicado**. Requiere la aprobación del propietario antes de abrir nada en el repositorio oficial de Paseo.

## Problema

Zelqio Flow expone herramientas de agente (`zelqio_delegate`, `zelqio_wait`, `zelqio_review`, …) mediante
`defineAgentTool`. Una herramienta que crea efectos persistentes (por ejemplo, un hijo de coordinación) necesita saber
**qué turno** del agente la invocó, para atribuirle el efecto y rechazar llamadas de un turno que ya terminó.

La tercera revisión independiente del PR #183 reprodujo el fallo: una llamada emitida en el turno T1 y recibida por el
plugin mientras ya corría el turno T2 creó un hijo atribuido a T2. Zelqio solo puede ver qué turno está activo cuando
llega la llamada, y eso no identifica el turno que la emitió.

## Limitación exacta en Paseo 0.19.3

`AgentToolContext` (`@getpaseo/plugin`, `server/agent-tools.d.ts`) solo contiene:

```ts
export interface AgentToolContext { agent: PluginHookAgent; paseo: PaseoApi; signal: AbortSignal; }
```

Recorrido del despacho en el daemon 0.19.3 (servidor MCP del proveedor, puente de OpenCode y herramientas de host de OMP):

1. El catálogo de herramientas de Paseo ejecuta `executeTool(name, input, { signal })`.
2. El adaptador de herramientas de plugin llama a `handler(input, { signal })`.
3. El gestor de agentes ejecuta `executePluginTool({ pluginId, toolName, agentId, input, signal })`.
4. El runtime del plugin llama a `callTool`, que genera un `requestId` interno con `randomUUID()`.
5. Se envía el mensaje IPC `tool.call { requestId, agent, name, input }`.
6. En el proceso del plugin, `tool.execute(parsed, { agent, paseo, signal })`.

- El `turnId` existe en los eventos de stream y en los hooks `agent.turn.*`, pero no llega a la herramienta.
- El `callId` del elemento `tool_call` del timeline tampoco llega a la herramienta.
- El `request.id` de OMP tampoco se propaga.
- El `requestId` del IPC es interno y no se expone.
- La señal se aborta con `tool.cancel` (cancelación MCP o timeout), con `tools.detach` o al cerrar, pero **no** al terminar
  el turno que emitió la llamada.

Por tanto, ningún plugin puede acreditar el turno ni la invocación de una llamada en 0.19.3.

## Solución mínima aplicada en Zelqio (sin heurísticas)

- La autoridad se evalúa a nivel de agente y de coordinación lógica: un run vivo, una vinculación de identidad (proveedor,
  modelo y sesión) y la política de herramientas, todo en la misma transacción.
- Se respeta la señal nativa de cancelación de Paseo: una llamada abortada no produce efectos.
- **No** se atribuye la llamada a un turno. No se infiere el turno a partir del turno activo.
- Límite residual documentado: una llamada tardía de un turno anterior del mismo agente, recibida mientras su coordinación
  sigue viva, se trata como una llamada de esa coordinación. No se puede distinguir sin el cambio upstream.

## Cambio propuesto en el SDK

Añadir un campo opcional y retrocompatible:

```ts
export interface AgentToolInvocation {
  /** Identificador estable de esta llamada, el mismo que identifica su cancelación. */
  id: string;
  /** Turno del agente que emitió la llamada, si el proveedor lo conoce. */
  turnId?: string;
  /** Id del elemento tool_call del timeline, si existe. */
  callId?: string;
}
export interface AgentToolContext { agent: PluginHookAgent; paseo: PaseoApi; signal: AbortSignal; invocation?: AgentToolInvocation; }
```

Propagación necesaria, sin cambios de comportamiento para plugins existentes:

1. **Contexto del catálogo.** `executeTool` acepta `{ signal, turnId?, callId? }`. Cada adaptador (MCP, OpenCode, OMP) los
   rellena con lo que conoce. En OMP, `request.id` sirve como `callId`.
2. **`executePluginTool`.** Pasa esos campos al runtime.
3. **IPC.** `tool.call` añade `invocation { id: requestId, turnId?, callId? }`. Es un campo nuevo y opcional: un plugin
   antiguo lo ignora.
4. **Proceso del plugin.** El receptor del plugin lo copia a `context.invocation`.
5. **Opcional, discutible por separado.** Abortar `signal` cuando termina el turno que emitió la llamada.

## Alcance de una posible contribución

- Archivos afectados: la definición de tipos de `AgentToolContext` en el paquete `@getpaseo/plugin`, el catálogo y los adaptadores de
  herramientas del daemon, el runtime de plugins (IPC `tool.call`) y el receptor del plugin.
- Estimación: unas 60–120 líneas más pruebas de los tres caminos de despacho.
- Pruebas: una llamada lleva `invocation.id` y el mismo id que su cancelación. El `turnId` coincide con el del hook
  `agent.turn.before`. Un plugin sin el campo sigue funcionando.

## Vía de contribución

- Repositorio: `getpaseo/paseo`, licencia Apache-2.0.
- Su `CONTRIBUTING.md` indica que los puntos de extensión ausentes se plantean primero en **Discussions** y que los pull
  requests se cierran por defecto salvo acuerdo previo.
- Pasos:
  1. Abrir una Discussion con el problema y la propuesta de este documento.
  2. Si los mantenedores aceptan el diseño, preparar un PR pequeño con el alcance anterior.
- Nada se publica sin autorización explícita del propietario.

## Efecto en Zelqio cuando exista

Con `invocation.turnId`, `requireAuthority` puede exigir que la llamada pertenezca a un turno admitido de esa coordinación
y rechazar llamadas de turnos terminados. Hasta entonces, la delegación sigue limitada al nivel de agente y coordinación
descrito arriba.

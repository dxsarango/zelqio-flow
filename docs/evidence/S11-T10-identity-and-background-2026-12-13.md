# S11-T10 · Identidad al reanudar y agentes en segundo plano (Paseo 0.21.1)

Fecha: 2026-12-13. Base `3a6a047`. Revisión de código de Zelqio Flow y de las fuentes de Paseo v0.21.0. No se hicieron pruebas nuevas.

## Reanudación pendiente

La confirmación usa el `clientMessageId` de la línea de tiempo (#235). El criterio anterior, por estado del agente, sigue aplicándose solo cuando no hay respuesta por el mensaje, el agente está ocupado y no consta un mensaje de usuario más reciente:

| Situación | Resultado |
|---|---|
| No se puede leer la línea de tiempo | Criterio anterior, salvo que ya constara la ausencia: entonces sigue retenida |
| El mensaje es el último, pero su turno aún no tiene salida | Criterio anterior |
| La lectura es parcial, o el último mensaje de usuario no lleva identificador de Zelqio | Criterio anterior: no se puede afirmar la ausencia |
| Hay mensajes de usuario posteriores | Se retiene para una persona si consta el mensaje más reciente |
| El agente está libre y nada demuestra la entrega | Se retiene para una persona; no se reenvía |

## Carrera entre leer el estado y enviar

Zelqio Flow envía en dos sitios (`server/run-manager.ts`): el informe de los hijos al coordinador y la reanudación tras recuperarse la cuota. En ambos se comprueba el estado antes, en una llamada distinta. Si alguien inicia un turno en ese intervalo, el envío del SDK sin `activeTurnBehavior` **interrumpe** ese turno (valor por defecto del daemon para un envío que no procede de un agente).

- **Dependencia upstream.** El daemon tiene una entrega interna `idleOnly` que rechaza con `AgentTurnBusyError` si hay un turno en curso, pero ni el protocolo ni el SDK de plugins la exponen. Propuesta: añadir `idleOnly` a `send_agent_message_request` y a `agents.ref(id).send`, con un rechazo tipado.
- **Mitigación disponible, no aplicada.** Enviar con `activeTurnBehavior: "steer"` evitaría interrumpir en esa ventana. Cambia el comportamiento de una ruta de recuperación y necesita prueba en daemon aislado y revisión independiente.
- Las mutaciones restringidas por PASEO-C01 siguen desactivadas. Ninguna operación ambigua se reenvía.

## Agentes en segundo plano

Paseo 0.21 permite crear agentes `background: true`. Quedan ocultos en listas, pestañas, la pista de subagentes del padre y las notificaciones, y no generan atención: avisan a quien los creó, no a la persona.

**Decisión: no usarlos para los workers.** Una solicitud de permiso dejaría de verse y quedaría en manos del coordinador, que no debe aprobarla. Los workers siguen siendo subagentes normales con `parent`. La limpieza de espacios de trabajo sigue en la retirada conservadora de worktrees. Reevaluar si Paseo permite ocultar un agente sin ocultar sus permisos.

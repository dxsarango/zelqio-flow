# S08-T04 — Conversaciones vinculadas y alertas históricas

Primer uso real en un proyecto externo. Diagnóstico de solo lectura; no se tocó el daemon habitual ni el almacén.

## Diagnóstico confirmado

- La conversación se enrutó y se adoptó al crearse; el run adoptado terminó como entregado (manual) cuando acabó su primer turno.
- El propietario siguió la conversación. Ningún run cubre los turnos posteriores: no existe admisión por turno (`agent.turn.before`) y los runs terminales no se reabren. Por eso Overview, Runs y Agents no muestran actividad.
- Los runs adoptados nunca reciben `zelqio.run`; la píldora muestra «linked · authority unconfirmed» con independencia del registro. Auto Accept de Paseo no es evidencia de autoridad de Zelqio.
- Las dos coordinaciones fallidas antiguas siguen marcadas: no hay evidencia de resolución ni mecanismo de reconocimiento en el diseño actual.
- Dos definiciones distintas de «Delivered» (cabecera y resumen por proyecto).

## Cambios

- `zelqio.flow.sessions` (solo lectura, sin `ready()`): conversaciones nativas con intención Automatic que trabajan ahora sin run vivo; autoridad siempre `unconfirmed`. No crea runs, no reabre registros, no concede coordinación.
- Alertas: `pending` (intervención vigente) frente a `past` (resultado terminal señalado hace más de 7 días, «resolución no registrada»). Siguen visibles y contadas; nunca se marcan como resueltas ni como entregadas.
- «Delivered» unificado (`deliveredRecently`): una entrega no desaparece del contador por conservar una marca de seguimiento.
- Overview, Runs y Agents muestran el panel de conversaciones y los resultados anteriores.

## Dependencias y límites

- La admisión por turno y el sellado de autoridad dependen de #183 / PASEO-C01; no se tocan.
- Reconocimiento manual de alertas: requeriría escribir en el registro del run; no se implementa y queda propuesto.
- Validación: pruebas unitarias del proyector, de la clasificación y de los contadores; no se capturó en un host real.

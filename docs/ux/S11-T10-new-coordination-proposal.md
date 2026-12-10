# Propuesta visual: New coordination

Estado: **v1.0, aprobada por el propietario sin observaciones (2026-12-09) e implementada**. Validada de forma visual y funcional en un daemon aislado con proveedores sintéticos; la validación con proveedores reales la inicia el propietario (`docs/evidence/S11-T10-managed-coordination.md`).

## Dónde

Un botón **New coordination** en la cabecera de **Runs**, junto a las acciones existentes. No toca el Composer (#191 sigue en pausa) ni Overview. Abre un panel lateral compacto en escritorio y una hoja a pantalla completa en móvil, con los componentes y los temas de Paseo (claro y oscuro) y las cadenas ES/EN existentes.

## Qué muestra

```
┌ New coordination ───────────────────────────────┐
│ Project        [ zelqio-flow            ▾ ]     │  proyectos abiertos en Paseo
│ Goal           ┌───────────────────────────┐    │
│                │ Review PR 210 and …       │    │  obligatorio, máx. 20 000
│                └───────────────────────────┘    │
│                                                 │
│ Coordinator    <provider> · <model>             │  solo lectura, de coordination.options
│                Tools: confirmed after start     │  o motivos si no hay candidato
│ Strategy       Balanced (project default)       │  informativa, heredada del proyecto
│ Delivery       Pull request · ask per project   │  política efectiva del proyecto
│ Authorizations Remote: ask · local models       │  autorizaciones aplicables
│ Extra usage    Off                              │  consumo adicional desactivado
│                                                 │
│ [Cancel]                    [Start coordination]│
└─────────────────────────────────────────────────┘
```

## Reglas de diseño

- **Nada se reconfigura.** Proveedores, roles, estrategia, política de entrega y autorizaciones vienen de los ajustes existentes (global y por proyecto). El panel no admite sustituciones.
- **Coordinador elegible, no económico.** La fila muestra el resultado del enrutado del rol `orchestrator` con la capacidad `coordinate`, calculado por `coordination.options` con los mismos criterios que `runs.submit` y sin escribir nada. `routing.preview` no se usa: no recibe capacidad ni proyecto. Sin candidato elegible se muestra el motivo (por ejemplo, proveedor apagado) y el botón queda desactivado. Nunca aparece un modelo local; con el consumo adicional desactivado tampoco uno de consumo.
- **Herramientas de coordinación.** Paseo no informa de forma fiable, antes de crear el agente, si un proveedor las entrega (ver el documento de evidencia, §2). Por eso la fila no promete nada antes del arranque. Tras el arranque, Runs muestra si el coordinador confirmó su autoridad y, si terminó sin usarlas, la nota de revisión.
- **Consumo adicional**: fila informativa fija. No hay interruptor en este panel.
- **Resultado.** Al pulsar Start se llama a `runs.submit` con una clave de idempotencia. Solo si el servidor devuelve el agente creado se cierra el panel y se abre su conversación nativa; en cola, fallo, rechazo o respuesta perdida el panel permanece, conserva el objetivo y no reintenta por su cuenta. El run aparece en Runs, con la autoridad del coordinador en su inspector y sus hijos a medida que se delegan.
- **Estados vacíos y errores** con el mismo lenguaje que Runs: sin proyectos, ajustes no disponibles, Paseo sin conexión, rechazo del servidor (mensaje visible, reintento sin perder el texto del objetivo).
- **Accesibilidad:** etiquetas asociadas, foco inicial en Goal, Esc cierra, el botón principal indica su estado ocupado, contraste de los temas de Paseo.

## Decisiones aprobadas

- Botón en la cabecera de Runs; sin entrada adicional en el Command Center y sin cambios en el Composer.
- Estrategia informativa, heredada del proyecto.
- Panel lateral en escritorio y hoja a pantalla completa en móvil.
- Coordinador por selección automática con el rol `orchestrator`.

# Propuesta visual: New coordination

Estado: **propuesta para aprobación**. No se implementa interfaz hasta que el propietario la apruebe. Condición técnica ya cumplida: el camino `runs.submit` con `role: "orchestrator"` y `capability: "coordinate"` está acreditado en pruebas sintéticas (`docs/evidence/S11-T10-managed-coordination.md`). Falta la validación real del propietario.

## Dónde

Un botón **New coordination** en la cabecera de **Runs**, junto a las acciones existentes. No toca el Composer (#191 sigue en pausa) ni Overview. Abre un panel lateral compacto en escritorio y una hoja a pantalla completa en móvil, con los componentes y los temas de Paseo (claro y oscuro) y las cadenas ES/EN existentes.

## Qué muestra

```
┌ New coordination ───────────────────────────────┐
│ Project        [ zelqio-flow            ▾ ]     │  proyectos de flow.projects
│ Goal           ┌───────────────────────────┐    │
│                │ Review PR 210 and …       │    │  obligatorio, máx. 20 000
│                └───────────────────────────┘    │
│                                                 │
│ Coordinator    <provider> · <model>  (eligible) │  solo lectura, de routing.preview
│                Tools: checked at start          │  o motivo si no hay candidato
│ Strategy       Balanced (project default)  [Change] │  sustituye solo para este encargo
│ Delivery       Pull request · ask per project   │  política efectiva del proyecto
│ Permissions    Ask per task · remote: ask       │  autorizaciones aplicables
│ Extra usage    Off                              │  consumo adicional desactivado
│                                                 │
│ [Cancel]                    [Start coordination]│
└─────────────────────────────────────────────────┘
```

## Reglas de diseño

- **Nada se reconfigura.** Proveedores, roles, estrategia, política de entrega y autorizaciones vienen de los ajustes existentes (global y por proyecto). Solo la estrategia y el modo admiten un cambio puntual para este encargo (`sessionOverride`), sin elevar permisos.
- **Coordinador elegible, no económico.** La fila muestra el resultado del enrutado del rol `orchestrator` (`routing.preview`). Sin candidato elegible se muestra el motivo (por ejemplo, proveedor apagado) y el botón queda desactivado. Nunca aparece un modelo local ni de consumo.
- **Herramientas de coordinación.** Paseo no informa de forma fiable, antes de crear el agente, si un proveedor las entrega (ver el documento de evidencia, §2). Por eso la fila no promete nada antes del arranque. Tras el arranque, Runs muestra si el coordinador confirmó su autoridad y, si terminó sin usarlas, la nota de revisión.
- **Consumo adicional**: fila informativa fija. No hay interruptor en este panel.
- **Resultado.** Al pulsar Start se llama a `runs.submit`, el panel se cierra y se abre la conversación nativa del coordinador en Paseo (nuevo agente en su workspace). El run aparece en Runs con sus hijos a medida que se delegan.
- **Estados vacíos y errores** con el mismo lenguaje que Runs: sin proyectos, ajustes no disponibles, Paseo sin conexión, rechazo del servidor (mensaje visible, reintento sin perder el texto del objetivo).
- **Accesibilidad:** etiquetas asociadas, foco inicial en Goal, Esc cierra, el botón principal indica su estado ocupado, contraste de los temas de Paseo.

## Decisiones que necesita el propietario

1. ¿El botón va en Runs (recomendado: ya muestra coordinadores, hijos y alertas) o prefieres una entrada en el Command Center además?
2. ¿Mostrar la fila «Strategy» editable, o solo informativa en la primera versión (recomendado: informativa, menos superficie)?

## Después de aprobar

PR pequeño solo de interfaz: panel, textos ES/EN, llamada a `runs.submit` y pruebas de componentes; sin cambios en el servidor. Se valida de forma visual y funcional en un entorno aislado antes de integrar.

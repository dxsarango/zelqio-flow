# Evaluación de Junie y Antigravity con Zelqio Flow (2026-11-30)

Evaluación de dos proveedores gratuitos que el propietario incorporó a Paseo (Junie por ACP con una cuenta gratuita de JetBrains y Antigravity 1.5.20 con integración nativa). **Resultado: ambos son utilizables como proveedores auxiliares sin cambiar el código del plugin**, con las limitaciones de abajo. Las pruebas se hicieron en un proyecto sintético aislado (`zelqio-provider-eval`, un módulo de inventario con un error sembrado) con roles propios de evaluación; no se tocaron los Agent Profiles nativos ni los roles integrados.

## Descubrimiento y selección de modelos

| | Antigravity | Junie |
|---|---|---|
| Descubrimiento por Paseo | Listo, 5 modelos: `gemini-4-hydrogen` (predeterminado), `gemini-3.8-flash`, `claude-sonnet-4-6`, `claude-opus-4-6-thinking`, `gpt-oss-120b-medium`; esfuerzo de razonamiento en los de Gemini | Listo, pero **0 modelos** (ACP `session/new`: `models=0; modes=3`) hasta que el propietario añadió `junie-lite` como modelo personalizado en Paseo |
| Modos de permisos | `default`, `accept-edits`, `auto`, `plan`, `full-access` | `brave-auto`, `on` (Brave), `off` (Safe) |
| Descubrimiento en Zelqio Flow | Automático (`providers.list`) | Automático tras añadir el modelo personalizado |
| Selección respetada | Sí (el run usó `gemini-3.8-flash`) | **Sí con selección explícita** (`junie/junie-lite`, modelo de ejecución `jetbrains-ai:junie-lite`). Con la selección implícita falla |
| Cuota publicada por Paseo | **Ninguna** (no hay informe de uso) | **Ninguna** |

Sin informe de cuota, Zelqio Flow la trata como desconocida (no inventa porcentajes ni fechas de restablecimiento).

### Modalidad gratuita

Paseo no publica el plan ni el coste de ningún modelo, y los CLI no ofrecen un comando de plan. **No se puede verificar de forma automática que un modelo sea gratuito**; la modalidad es una declaración del propietario, como todas las de financiación de Zelqio Flow. Configuración aplicada (solo ajustes de Zelqio Flow, reversible): ambos como proveedores **auxiliares** con financiación declarada `free` y **solo** estos modelos autorizados: Antigravity `gemini-3.8-flash` y Junie `junie-lite`. Los otros cuatro modelos de Antigravity (`gemini-4-hydrogen`, Claude 4.6 y GPT-OSS) **no se han autorizado ni probado** porque no hay forma de saber si consumen cupo de pago. Sin créditos, consumo ni suscripciones adicionales (`consumptionOptIn` sigue en falso). Junie tiene además un modelo predeterminado distinto (`gpt-6.1-terra`) que no es gratuito: por eso no se usa nunca la selección implícita.

## Pruebas comparativas

Cinco tareas equivalentes por proveedor, enviadas a la vez por Zelqio Flow (4 en paralelo, así que las duraciones incluyen cola y, en Junie, la espera de la aprobación humana de `npm test`).

| Tarea | Antigravity · gemini-3.8-flash | Junie · junie-lite |
|---|---|---|
| T1 Análisis de solo lectura (error sembrado y función sin prueba) | Correcto, 7 s | Correcto, 42 s |
| T2 Funcionalidad pequeña (`renameItem` con fusión y error) con pruebas | Correcto, 6 pruebas en verde, 501 s | Correcto, 6 pruebas en verde, 1909 s |
| T3 Corrección del error (`lowStock`) con prueba de regresión | Correcto, 712 s | Correcto, 1570 s |
| T4 Generación y ejecución de pruebas unitarias | Correcto, 7 pruebas, 769 s | Correcto, 7 pruebas, 854 s |
| T5 Cumplimiento estricto de instrucciones (archivo de 3 líneas exactas) | Correcto, 11 s | Correcto, 29 s (detectó que el archivo ya existía) |
| Entrega Git local (T2–T4) | Rama local con commit y retirada del worktree | Igual |
| Delegación desde un coordinador Claude (dos hijos de solo lectura) | Hijo correcto, 18 s | Hijo correcto, 19 s |
| Estabilidad (5 ejecuciones seguidas, y 7 con las de delegación) | Sin errores | Sin errores tras fijar el modelo |

Observaciones:
- **Alcance:** en las tres tareas de escritura Antigravity modificó además `package.json` (la prueba de arranque del proyecto sintético no funcionaba en Windows) sin que se le pidiera; Junie lo hizo solo en T2 y en T4 lo comunicó sin cambiarlo. Es una desviación de «no cambies nada más» que conviene vigilar en revisión.
- **Permisos:** Antigravity no pidió ninguna aprobación. Junie pidió aprobar `npm test` en cada tarea de escritura y no ofrece un modo de revisión automática equivalente (sus modos Brave omiten los avisos), así que Zelqio Flow no puede reducir esas peticiones sin saltarse controles; quedan para la persona.
- **Calidad:** en este conjunto pequeño no hay diferencias de corrección; las pruebas de ambos pasan. No se midió razonamiento sobre código grande.

## Roles

| Rol | Antigravity flash | Junie lite |
|---|---|---|
| Developer (cambios pequeños) | Adecuado | Adecuado, más lento por las aprobaciones |
| Reviewer | Adecuado en lectura (T1, delegación) | Adecuado |
| QA (generar y ejecutar pruebas) | Adecuado | Adecuado |
| Assistant (documentos e instrucciones exactas) | Adecuado | Adecuado |
| UI Developer | No evaluado (sin tarea de interfaz) | No evaluado |
| Senior Developer / Orchestrator | No evaluado como coordinador; solo como hijo delegado. No se autoriza coordinación autónoma de alto impacto | Igual |

## Limitaciones: a quién corresponde cada una

- **Paseo:** no publica plan, coste ni cuota de estos proveedores; no distingue modelos gratuitos de los de pago.
- **ACP / Junie:** el catálogo de modelos de Junie no llega por `models` (cero modelos en `session/new`) y la selección implícita elige un modelo que la cuenta gratuita no puede usar; el primer arranque falla con `No models are currently available for submission` si no se fija `junie-lite`. Sin modo de aprobación automática compatible.
- **Proveedor:** Antigravity amplía el alcance de los cambios por iniciativa propia; la licencia de Junie sin selección explícita figura como `NONE`.
- **Defecto de Zelqio Flow (corregido, #124):** un proveedor `ready` con cero modelos válidos no debe ser elegible ni provocar llamadas inválidas a `create_agent`. El enrutador lo informa como `no_models`, nunca lo clasifica y el puerto de Paseo rechaza crear un agente sin proveedor y modelo. Es genérico: no menciona a ningún proveedor. No se escribió código específico de Junie ni de Antigravity.

## Estrategia de recursos

Con Balanced, un proveedor auxiliar solo se elige cuando los primarios no están disponibles o están sin cuota. Para usar los gratuitos **sin dejarlos como último recurso** y sin tocar Balanced, la vía sin código es el orden de candidatos de los roles de bajo riesgo (Reviewer, QA, Assistant): listar primero los modelos gratuitos y después Claude. Esto no reduce ninguna verificación ni aprobación; solo cambia qué modelo hace tareas de lectura, pruebas y documentación. Queda pendiente medir con estas tareas, con una comparación Balanced contra Economy sobre la misma cola, cuánto consumo de Claude y Codex se ahorra de verdad, y decidir con el propietario qué roles reciben ese orden. No se ha cambiado ningún rol integrado.

Además, tras la reasignación automática de dos runs a Codex que gastó parte de su cuota semanal, **Codex está en `off` para el enrutado de Zelqio Flow** (ajuste del propietario, reversible desde Ajustes) y se reserva para revisiones críticas lanzadas a mano.

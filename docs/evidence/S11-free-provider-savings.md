# Ahorro de cuota con proveedores gratuitos (2026-11-30)

Primera medición, deliberadamente pequeña: seis tareas de bajo riesgo y solo lectura (3 revisiones, 2 resúmenes, 1 búsqueda de pruebas) enviadas por Zelqio Flow dos veces con las mismas instrucciones.

| | Control (Claude, estrategia Balanced, sin cambios) | Con `preferOrder` y candidatos gratuitos primero (Antigravity `gemini-3.8-flash`, Junie `junie-lite`, OpenCode, después Claude) |
|---|---|---|
| Proveedor que hizo las 6 tareas | Claude: 6 | Antigravity: 5, Junie: 1 (tras reasignación); Claude: 0 |
| Duración por tarea | 23–35 s | 6–20 s (Antigravity), 31 s (la reasignada) |
| Resultado | 6 correctas | 6 correctas; las tres revisiones señalaron los mismos tipos de problema que Claude (por ejemplo, en `executable-path.ts`, que Windows solo busca `.exe` y no usa `PATHEXT`) |
| Ventana de Claude de 5 h | consumió una fracción pequeña (36%→34% entre las dos horas de muestra, ruido incluido) | sin consumo atribuible |

**Hallazgo 1, la configuración por sí sola no bastaba.** Con Balanced y candidatos gratuitos primero en los roles Reviewer, QA y Assistant, las seis tareas siguieron en Claude: el enrutador pone antes cualquier objetivo con cuota fresca y proveedor primario que un auxiliar sin cuota publicada. Se añadió el campo `preferOrder` del rol (#132), genérico y sin nombres de proveedor; no relaja ninguna exclusión, y un candidato excluido cae al siguiente.

**Hallazgo 2, agotamiento natural fuera de Claude y Codex.** La última tarea (QA) agotó el cupo individual de Antigravity: «Individual quota reached… Resets in 159h47m13s» (unos 6,7 días). Zelqio Flow leyó el aviso de la última respuesta, marcó el agotamiento, reasignó la tarea a Junie en el acto y se entregó correcta. Es la primera reasignación por agotamiento natural con un proveedor gratuito. Defecto encontrado: la exclusión solo se recordaba dentro de esa ejecución, así que la siguiente habría vuelto a empezar en Antigravity durante ~160 horas; se corrigió recordando el agotamiento entre ejecuciones (#133). **El cupo gratuito de Antigravity es pequeño: se agotó tras unas veinte tareas cortas** (cinco de la evaluación, una de ahorro, más las pruebas).

**Conclusiones y límites**
- El ahorro es real y está en la dirección esperada para tareas de bajo riesgo (Claude no se usó en la tanda), pero **la cuota de Claude consumida por estas tareas es pequeña**: la medición por porcentaje de ventana no tiene resolución para cuantificarlo. Con 6 tareas de ~30 s no se puede afirmar un porcentaje de ahorro.
- El tope práctico lo pone el cupo gratuito, no la calidad: Antigravity flash queda inutilizable unos 6,7 días tras agotarse y Junie lite no publica su cupo. Hay que esperar más reasignaciones para saber cuánto trabajo absorbe cada uno.
- No se redujo ninguna verificación: las tareas eran de solo lectura; la entrega, los checks, las revisiones de seguridad y las aprobaciones siguen como antes. Los cambios sensibles seguirán con Claude (rol Senior Developer, Developer y Orchestrator no tienen candidatos gratuitos).
- Siguiente medición útil: una semana de uso real con el contador de tareas por proveedor y la ventana semanal de Claude.

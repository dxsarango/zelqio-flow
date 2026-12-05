# S08-T04: candidato de revisión de Agents (árbol, inspector y grafo)

Estado: **implementado y probado de forma automatizada; pendiente de la validación visual y funcional del propietario**. No instalado en la instalación habitual.

## Qué incluye (handoff UI/UX v1.0, sección 5.3)

- Árbol expandible por proyecto con rol, estado, proveedor y modelo, y marcas de estancada, requiere atención y reintentada. Los intentos y reasignaciones no se cuentan como agentes activos.
- Inspector con Resumen, Relaciones y Actividad. La sesión nativa se abre solo si el host expone la navegación; si no, se indica.
- Grafo complementario de solo lectura: arista continua para delegación y discontinua para dependencia, leyenda y alternativa textual (pestaña Relaciones). Solo se dibujan relaciones registradas; un padre o una dependencia fuera de la vista se lista como no disponible.
- `activity.get` expone `dependsOn` (solo ids).
- Sin pan/zoom (desplazamiento horizontal) y sin editor de DAG, como acota el handoff.

## Segunda iteración tras la revisión visual del propietario

Correcciones sobre el mismo PR, sin tocar otras superficies:
- Filas compactas (32 px en escritorio, 40 px en móvil), guías de sangría por nivel, raíces y ramas en negrita, contador de ramas contraídas y estado en texto con tono semántico (activo, en espera, entregado, fallido, neutro) además del color.
- Inspector lateral en ancho amplio (contenedor de 960 px o más), bajo demanda en ancho intermedio (botón Mostrar/Ocultar) y como detalle que sustituye a la lista en móvil, con «Volver a la lista». El título completo se muestra siempre en el inspector; en filas y nodos se ajusta a dos líneas.
- Grafo: columnas por la cadena más larga de delegación y dependencia, nodos que se ajustan al ancho disponible, aristas ortogonales que viajan por los huecos entre filas y por canales entre columnas (nunca sobre un nodo; comprobado por pruebas), flechas, énfasis de las aristas de la selección y atenuación del resto.
- Selección compartida entre árbol, grafo e inspector, y alternativa textual (árbol y pestaña Relaciones).
- Mensaje de capacidades pendientes actualizado: ya no dice que la topología esté pendiente.
- Colores solo del tema de Paseo (superficies, bordes, acento y estados). Un tema propio de Zelqio queda para después de aprobar su propuesta.

## Entorno de revisión

Daemon Paseo 0.19.1 aislado (loopback, relay desactivado, home propio) con el plugin instalado desde el worktree de la rama y un árbol sintético de seis ejecuciones terminales: un coordinador, una tarea con reasignación, dependencias entre hermanas (incluida una a una tarea ausente), una tarea fallida y una ejecución cuyo padre está fuera de la vista. No crea agentes ni consume nada externo.

- Daemon: `127.0.0.1:16791`. App web: `http://127.0.0.1:16792/` (`tools/serve-app.mjs`, build de la aplicación instalada).
- Reproducir: `node poc/e2e/preview.mjs <sandbox> run-<id> <git.exe> 0.19.1` y `node tools/serve-app.mjs <app-dist> 16792 127.0.0.1:16791`.

## Qué comprobar

1. Agents → árbol: el coordinador con cuatro tareas; expandir y contraer; la ejecución huérfana aparece como raíz con «fuera de esta vista».
2. Inspeccionar `Implement the change`: Resumen (2 intentos, 1 reasignación), Relaciones (espera a `Explore the code`, esperada por Review y QA), Actividad.
3. Inspeccionar `QA the change`: una dependencia no disponible listada como texto y sin arista.
4. Grafo: tres columnas como mucho, aristas continuas y discontinuas, selección compartida con el inspector, legibilidad en tema claro y oscuro y en ancho compacto.

## Limitaciones

- La primera versión no se observó en un navegador. La segunda iteración se observó en Chrome sin interfaz sobre el daemon aislado: escritorio amplio e intermedio, móvil (430 px), tema oscuro y claro, árbol, grafo e inspector. No se probó con otros temas de Paseo ni en un dispositivo móvil real. Solo se comprobó que el daemon carga el plugin, que `runs.list` devuelve las seis ejecuciones y que el servidor web responde 200. Que el enlace abra una interfaz funcional queda por confirmar.
- El grafo usa vistas posicionadas con segmentos ortogonales, sin SVG; su precisión visual depende del host. Con muchas columnas se desplaza horizontalmente.
- Pruebas automatizadas: lógica de proyección, árbol, relaciones y trazado (`test/agent-topology.test.ts` incluye que ninguna arista cruza un nodo, ciclos y ancho de nodo; `test/activity-view.test.ts`, `test/activity-rpc.test.ts`).

## Cierre

Tras la decisión: detener el daemon (`paseo daemon stop --home <home>`), el servidor web, eliminar el home y el worktree `agents-preview` y comprobar que el daemon habitual en `127.0.0.1:6767` sigue intacto.

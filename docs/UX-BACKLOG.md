# Mejoras pendientes de UX/UI (S08-T04)

**Estado: diseño aprobado el 2026-11-30; implementación no autorizada.** La especificación vigente está en `docs/ux/Zelqio-Flow-S08-T04-HANDOFF-UIUX-v1.0.md` y su referencia visual en `docs/ux/Zelqio-Flow-S08-T04-Visual-Reference-v1.0.html`; este archivo conserva la lista de trabajo original. Recoge lo observado en las pruebas reales en iOS y en escritorio. Las mejoras de abajo son la lista de trabajo original, no el diseño.

## Navegación y estructura

- Navegación interna organizada en **Resumen, Ejecuciones, Agentes, Recursos y Ajustes** (propuesta sujeta a revisión de UX).
- Unificar el acceso al **setup** y al **dashboard**: hoy hay dos iconos en la barra lateral.
- Menos desplazamiento vertical, sobre todo en móvil: secciones plegables y resumen arriba.

## Dashboard y datos

- Dashboard compacto con jerarquía visual e indicadores de actividad (ejecuciones en curso, en espera, entregadas).
- Cuotas con indicadores visuales y ventanas de sesión y semanales, en lugar de solo texto.
- Historial de ejecuciones con detalles expandibles (proveedor, modelo, esfuerzo, reasignaciones, esperas, entrega).
- Estados de **error, bloqueo, atención requerida y entrega** claramente diferenciados, y la diferencia entre «sesión terminada» y «objetivo cumplido» ya recogida en el modelo (`outcome`).
- Renderizado correcto de **Markdown** en los resultados.

## Calidad

- Corrección de traducciones incompletas (EN y ES).
- Compatibilidad con tamaños compactos y de escritorio y con los temas nativos de Paseo.
- Validación visual del propietario en iOS y en escritorio antes de cerrar cada pantalla.

## Hallazgos de las pruebas en iOS ya corregidos

- El compositor decía que la selección automática seguía desactivada.
- Una ejecución con un fallo de delegación aparecía como «Entregada» sin más.
- Formato de fechas en motores móviles.

## Pendiente de verificar

- Ubicación del control Automatic en pantallas compactas: el propietario lo encontró dentro del selector de modelos.

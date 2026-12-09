# Zelqio Flow — Agents y Resources v1.1

Revisión visual aprobada por el propietario el 2026-12-08. Evoluciona las secciones 5.3 (Agents) y 5.4 (Resources) del [handoff UI/UX v1.0](Zelqio-Flow-S08-T04-HANDOFF-UIUX-v1.0.md). Lo que esta revisión no cambia sigue vigente en v1.0.

## Motivo

Con 109 ejecuciones reales, Agents dibujaba todo el historial a la vez. Resources mostraba sus vistas tras un selector desplegable y Utilization se limitaba a recuentos por proveedor. El objetivo es una interfaz útil para el trabajo diario.

## Agents v1.1

**Se conserva:** diseño compacto, jerarquía, colores semánticos e inspector aprobados.

**Cambia:**
- Jerarquía expandible proyecto → ejecución (coordinación) → agentes.
- Filtros Activas, Recientes (últimos 7 días) y Todas.
- Selector de proyecto y búsqueda por título, rol, proveedor, modelo o id.
- Historial contraído por defecto. Solo se abren las ramas vivas o que requieren atención.
- Carga progresiva con el cursor existente de `runs.page`.
- 20 coordinaciones por proyecto antes de «ver más».
- Inspector persistente con desplazamiento propio en escritorio. En móvil sustituye a la lista.
- Estado vacío útil cuando no hay trabajo activo.
- Títulos: el registrado y, si falta, rol e id corto, sin inventar historial.

**Grafo:**
- Centrado por defecto en la coordinación seleccionada.
- Vista resumida del proyecto (hasta 30 coordinaciones, en cuadrícula si no hay relaciones registradas entre ellas).
- Selección sincronizada con árbol e inspector.
- Conexiones ortogonales existentes, con delegación y dependencia diferenciadas.
- Zoom de 50 % a 160 % y ajuste al ancho.
- Solo relaciones registradas.

**Fuera de alcance:** la retención de datos no se modifica por motivos de presentación.

## Resources v1.1

- Pestañas visibles Providers, Capacity y Utilization, adaptadas a pantallas pequeñas.
- **Providers:** lista compacta agrupada por función de routing e inspector contextual. Se distinguen disponibilidad, autorización, financiación y rol de routing. Catálogo dinámico y configuración en Settings.
- **Capacity:** vista compacta de la capacidad relevante para las decisiones de Zelqio, sin duplicar el panel de cuotas nativo de Paseo. Se distinguen datos frescos, caducados, agotados y desconocidos, y el porcentaje restante del usado.

## Utilization: nuevo enfoque

Mide el valor que aporta Zelqio Flow, no las métricas generales de Paseo.

- **Métricas:**
  - ejecuciones y tareas gestionadas;
  - distribución por proveedor, modelo y rol;
  - intentos, reasignaciones y recuperaciones;
  - aprovechamiento declarado de suscripciones, rutas gratuitas y ejecución local;
  - tokens, coste real, coste equivalente API, coste evitado, tokens desplazados y ahorro, cada uno solo con fuente verificable.
- **Presentación:** gráficos compactos, filtros por período y proyecto, cobertura y denominadores explícitos.
- **Clasificación:** cada métrica se marca como observada, estimada o no disponible.
- **No se hace:**
  - presentar el coste equivalente API como dinero cobrado;
  - equiparar el uso de otro proveedor con ahorro;
  - inventar tarifas, consumos, contrafactuales ni historial;
  - crear base de datos analítica, telemetría externa ni servicio de precios.

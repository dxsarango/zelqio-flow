# Zelqio Flow — Handoff UI/UX v1.0

**Tarea:** S08-T04 · Entrega y UX final  
**Fecha:** 2026-11-30 · **Estado:** diseño y auditoría aprobados por el propietario; implementación no autorizada en esta entrega.  
**Proyecto:** plugin MIT para Paseo, independiente de Zelqio.  
**Repositorio:** https://github.com/dxsarango/zelqio-flow · **Entorno habitual:** Windows 11, `C:\dev\zelqio-flow`.  
**Transferencia:** 03 · UI/UX Design → 02 · Desarrollo y seguimiento.

## 0. Cómo utilizar este documento

Esta especificación consolida las aprobaciones visuales sucesivas de la conversación 03 y la auditoría integral v1.0. Es un entregable de diseño, no una orden de ejecutar cambios ni una autorización para nuevos permisos, gasto o publicación. El prototipo HTML adjunto es una referencia visual sintética autónoma, no código de producción ni sustituto de las maquetas detalladas de la conversación.

Precedencia: instrucciones permanentes y políticas de seguridad aprobadas → contratos vigentes del producto → correcciones de auditoría → decisiones visuales aprobadas → ejemplos ilustrativos. Si una interacción no existe en el SDK o backend, registrar la brecha y proponer la alternativa nativa mínima; no simular funcionalidad real. Una desviación visual material requiere revisión del propietario. No cambiar defaults, permisos, datos ni comportamiento existente por motivos cosméticos.

**Decisión de alcance final:** todas las ampliaciones se incluyen en la revisión inicial de alcance; no se descartan ni se posponen automáticamente. La evaluación puede secuenciar trabajo por dependencias y separar cambios funcionales, pero debe justificar explícitamente cada inclusión, bloqueo o propuesta de aplazamiento. No equivale a aprobar cualquier ampliación funcional ni a exigir implementarlas simultáneamente.

## 1. Fuentes y baseline verificable

Lecturas de GitHub realizadas el 30 de noviembre de 2026. Árbol de `main` observado en la auditoría: `c7d1eb8b4c4118cbe9502a9180626bca902995da` (SHA del árbol, no de un commit). La planificación se volvió a consultar para este handoff; blob `a0401fe4cdb6e72a930ae197e5407e21664cd31e`. No se inspeccionó el checkout local ni ramas no publicadas; actualizar el baseline antes de trabajar.

- [Plan operativo](https://github.com/dxsarango/zelqio-flow/blob/main/planning/tasks.json): S08-T04 `todo`, dependencias S08-T01 y S08-T03, rol UI Developer, riesgo medium, sin evidencia registrada. Aceptación: resultado o bloqueo honesto, preview/PR/diff según modo; navegación, dashboard compacto, cuotas, historial, estados, Markdown, traducciones y adaptación. La frase histórica «Sin diseño aprobado» debe reconciliarse en la fase de desarrollo con esta aprobación, sin marcar la tarea como done.
- [UX-SPEC](https://github.com/dxsarango/zelqio-flow/blob/main/docs/UX-SPEC.md), [UX-BACKLOG](https://github.com/dxsarango/zelqio-flow/blob/main/docs/UX-BACKLOG.md), [README](https://github.com/dxsarango/zelqio-flow/blob/main/README.md).
- [Registro de cliente](https://github.com/dxsarango/zelqio-flow/blob/main/index.client.tsx): dos accesos de sidebar, screens status/onboarding, settings nativo y composer item; reutilizar sus mecanismos.
- [Compositor](https://github.com/dxsarango/zelqio-flow/blob/main/client/orchestration.tsx), [metadata y preferencia](https://github.com/dxsarango/zelqio-flow/blob/main/shared/orchestration.ts), [evidencia SDK](https://github.com/dxsarango/zelqio-flow/blob/main/docs/evidence/S04-native-composer-routing.md).
- [Settings](https://github.com/dxsarango/zelqio-flow/blob/main/shared/settings.ts), [resolución](https://github.com/dxsarango/zelqio-flow/blob/main/shared/scoped-settings.ts), [evidencia de ámbitos y retención](https://github.com/dxsarango/zelqio-flow/blob/main/docs/evidence/S07-T06-S09-T03-scoped-settings-retention.md).
- [Runs](https://github.com/dxsarango/zelqio-flow/blob/main/shared/runs.ts), [catálogo](https://github.com/dxsarango/zelqio-flow/blob/main/shared/providers.ts), [cuotas](https://github.com/dxsarango/zelqio-flow/blob/main/shared/usage.ts), [modos](https://github.com/dxsarango/zelqio-flow/blob/main/docs/WORK-MODES.md), [privacidad](https://github.com/dxsarango/zelqio-flow/blob/main/docs/PRIVACY.md).
- [Compatibilidad](https://github.com/dxsarango/zelqio-flow/blob/main/docs/COMPATIBILITY.md), [matriz](https://github.com/dxsarango/zelqio-flow/blob/main/docs/paseo-compatibility.json), [validaciones](https://github.com/dxsarango/zelqio-flow/blob/main/docs/VALIDATION-BACKLOG.md).
- Referencias de diseño originales: Stitch (A Native Dev Tool, B Control Center, C Hybrid Workspace) y Claude Design; capturas de Paseo y maquetas de la conversación 03. Se adopta organización de C, densidad de A, inspección de B e interacciones útiles de Claude, no una copia de ninguna propuesta.

El documento exacto `Zelqio-Flow-HANDOFF-2026-11-30.md` no se localizó en las búsquedas anteriores. No se presume su contenido. Este handoff debe contrastarse con él si está disponible en 02.

## 2. Principios no negociables

- Autonomía, continuidad y seguridad; evitar pedir decisiones técnicas rutinarias al propietario. Aprovechar Paseo antes de construir soluciones propias. Sin sobreingeniería.
- Sin habilitar consumo adicional de pago en esta instalación. Aprovechar suscripciones existentes y rutas gratuitas/locales autorizadas; etiquetas Free y suscripción no prueban ausencia de cargos. No reducir controles para ahorrar tokens. El esquema open-source contempla opt-in de consumo global; no activarlo ni eliminarlo silenciosamente del producto general.
- Catálogo dinámico de proveedores, modelos y opciones de razonamiento; IDs opacos. No listas estáticas de modelos ni fallback a pago implícito.
- No chat paralelo, ni perfiles nativos duplicados, ni dependencia de Quick Chat. Mantener permisos, conversaciones, adjuntos y selector nativo de Paseo.
- Desktop, móvil, Light/Dark y temas personalizados, ES/EN. Conventional Commits, sin menciones a inteligencia artificial en commits, PRs o comentarios Git.
- No modificar instalación habitual ni recargar durante trabajo activo. Validar en aislamiento; no ampliar rango compatible sin pruebas.

## 3. Arquitectura de información y navegación

Una sola entrada de Zelqio Flow en sidebar. Primera instalación/configuración incompleta → Setup; configuración válida → Overview. Setup se reabre desde Settings > General. Mantener acceso nativo a Settings cuando proceda, reutilizando la misma configuración, no un segundo sistema. Cinco secciones internas: Overview/Resumen, Runs/Ejecuciones, Agents/Agentes, Resources/Recursos, Settings/Ajustes. Escritorio: pestañas horizontales. Móvil: pestañas adaptativas o selector compacto si no caben. Sin barra inferior adicional.

Shell: encabezado nativo, navegación, toolbar contextual, área de trabajo, inspector opcional. Inspector inicialmente cerrado; escritorio amplio lista + inspector, ancho intermedio bajo demanda, compacto detalle independiente con Atrás. Umbrales orientativos de ancho útil del plugin: 1100 y 720 px; no son breakpoints contractuales. Usar ancho disponible real, no el ancho global de la ventana. Preservar filtros, selección válida, scroll y borradores cuando corresponda. Enlaces contextuales deben apuntar a la entidad concreta o explicar que el acceso no está disponible.

Recorridos: Overview → intervención → Runs/Entrega → evidencia/acción autorizada; Overview → Agents → relación → conversación nativa; Resources → proveedor → Settings/financiación → volver a recurso; Settings → Setup → revisar → guardar confirmado → Overview; New Agent/New Workspace → Flow → aplicar → envío nativo. No interceptar sesiones convencionales.

## 4. Sistema visual

Dirección: herramienta de desarrollo nativa, profesional, mínima, compacta. Filas y divisores, no tarjetas por cada dato, gradientes, glassmorphism, decoraciones SaaS ni interfaz de logs como vista principal. Los colores de los prototipos son muestras, nunca paletas de producción.

Tema: consumir `theme.colors` de Paseo (uso existente de `border`, `surface0`, `surface2`, `foreground`, `foregroundMuted`, `statusDanger`); mapear los demás tokens semánticos a las propiedades realmente soportadas. Heredar fondo, superficies, texto, bordes, acento, estados y tipografía cuando el anfitrión lo exponga. Sin selector de temas propio ni dependencia del plugin de temas del propietario. Cambio dinámico sin perder estado como criterio de prueba. No inventar nombres de tokens SDK.

Escala orientativa: título 20, sección 15, cuerpo 13–14, metadatos 11–12, monospace técnico 12; respetar tipografía y escalado nativos. Espaciado 4/8/12/16/24/32; filas desktop 36–44, móvil 48–64 según contenido; objetivos táctiles adecuados (preferiblemente 44x44 donde sea posible). Foco visible, orden de teclado, restaurar foco al cerrar, contraste y nombres accesibles, texto e icono además de color. Objetivo WCAG 2.2 AA, aún no verificado. No truncar información crítica sin vía de inspección. Internacionalización completa, formatos de fecha localizados compatibles con motores móviles.

Componentes conceptuales (reutilizar primitivas SDK y código existente; nombres no prescriptivos): AppShell, SectionNav, ScopeSelector, RunRow, AgentRow, ProviderRow, DetailPane, DetailTabs, StatusIndicator, EmptyState, ErrorState, QuotaIndicator, FundingLabel, SettingRow, InheritanceIndicator, PolicySummary, AuthorizationIndicator, ApprovalContext, CompactSelector, DetailNavigation, StepIndicator, ReviewSummary, AgentTree, AgentGraph, FlowComposerControl. Compartir presentaciones, no duplicar lógica de dominio ni crear una biblioteca excesiva.

## 5. Especificaciones por superficie

### 5.1 Overview / Resumen (OVR)

**Aprobado:** espacio de trabajo con contexto secundario; intervenciones y bloqueos primero; todos los proyectos con filtro individual; franja compacta de indicadores.

- Encabezado y selector Todos los proyectos / proyecto individual. Franja de actividad con recuentos sustentados (activas, en espera, en cola, entregas si se define período). No contar la misma entidad en categorías mutuamente excluyentes sin aclaración.
- Columna principal: requiere atención (permisos, revisión, bloqueos, capacidad), trabajo en curso, entregas recientes. Ordenar por necesidad de intervención, no por decoración. Distinguir espera automática de acción humana requerida.
- Contexto secundario: agentes/coord., recursos/cuota y política efectiva. En compacto, una columna con intervenciones arriba y contexto después. Sin KPI gigantes ni replicar tablas completas.
- Cada fila enlaza al run/agente/recurso concreto. Mostrar ausencia de actividad, error, carga, datos incompletos o desactualizados. No sugerir que no hay problemas si no se pudo consultar el estado.
- Aceptación: mismo registro y estado que Runs/Agents/Resources; ámbito coherente; contadores derivados de fuente documentada; no acciones de aprobación genéricas.

### 5.2 Runs / Ejecuciones (RUN)

**Aprobado:** lista e inspector contextual, cuatro pestañas, móvil detalle independiente. Lista reciente primero, filtros proyecto/estado/proveedor, búsqueda si respaldada; agrupación padre-hijo sin perder contexto. Fila: título, identificador, estado, proyecto, recurso efectivo, fechas relevantes. No inventar porcentajes de progreso.

Inspector: **Resultado** (objetivo, resultado Markdown seguro, evidencia y limitaciones), **Eventos** (cronología estructurada: asignación, cuota, reasignación, reanudación, bloqueo, etc.), **Agentes** (coordinación, roles, intentos y acceso nativo), **Entrega** (estado Git, SHA, checks, evidencia, destino, revisión/acción autorizada). Diferenciar Markdown renderizado de detalle técnico opcional; impedir HTML/scripts inseguros y tratar enlaces con mecanismos seguros. Mostrar resultados truncados/expirados como tales.

Estados reales `runStatus`: queued, running, waiting_quota, delivered, failed, cancelled. No añadir estados backend por razones estéticas. Reasignado es evento; revisión/blocked/checks/local/remote_denied/etc. son dimensiones de entrega. Resultado del objetivo (`outcome`) separado de fin de sesión y entrega. Si falta evidencia, mostrar desconocido, no éxito. Progreso solo si cuantificable. Cancelación o reintento únicamente si acción existente, autorizada y con explicación de impacto; no repetir efecto ambiguo.

Aprobaciones contextuales: operación, proyecto, destino, candidato SHA completo disponible, evidencia, política y actor/canal requerido; invalidación cuando cambia SHA o política relevante. Aprobación local no verifica identidad humana; no equiparar con revisión autenticada de GitHub ni permitir publicación por aprobar integración. Si autoridad insuficiente, evidencia y traspaso manual. Historial accesible con orquestación desactivada. Aceptación: filtros conservados, detalle coherente, sin éxito ficticio ante delegación fallida, reingreso móvil, Markdown seguro y revisión vinculada al candidato exacto.

### 5.3 Agents / Agentes (AGT)

**Aprobado:** árbol jerárquico e inspector contextual; agrupar proyecto → ejecución → agentes; detalle Resumen, Relaciones, Actividad; grafo interactivo complementario.

- Árbol expandible con coordinador y delegaciones, rol, proveedor/modelo/esfuerzo efectivo cuando exista, estado y dependencias. Separar linaje lógico de jerarquía nativa; preservar intentos anteriores y reasignaciones sin duplicar como agentes activos.
- Resumen: responsabilidad y asignación; Relaciones: padre/hijos/dependencias/linaje; Actividad: eventos relevantes con enlace a Runs. Conversación se abre por mecanismo nativo comprobado, no copia de chat. Configuración de roles en Settings.
- Grafo: vista complementaria de solo lectura, selección compartida con árbol/inspector, distinguir aristas de delegación de dependencias, leyenda y alternativa accesible. Pan/zoom y ajuste a vista sujetos a viabilidad; no editor DAG ni nuevas dependencias por defecto. No dibujar aristas inferidas sin datos.
- `activity.get` ya documentado por PR #113 como RPC de solo lectura con IDs, estados y relaciones padre-hijo sin texto de prompts/títulos/resultados/errores; combinar únicamente con fuentes autorizadas. Plan S05-T05 aún in_progress. DAG completo y dependencias requieren contraste con implementación real.
- Aceptación: no duplicar Agent Observatory; árbol lógico correcto con reemplazos y datos faltantes; navegación nativa comprobada o alternativa explícita; grafo incluido en revisión de alcance.

### 5.4 Resources / Recursos (RES)

**Aprobado:** lista agrupada e inspector, Proveedores / Capacidad / Utilización; configuración centralizada en Settings; métricas sustentadas.

Proveedores: distinguir catálogo detectado, estado de disponibilidad (ready/loading/error/unavailable), habilitación host, rol de routing (primary/auxiliary/off), financiación declarada y verificación de ruta, autorización de modelo, selectabilidad y esfuerzo. Mostrar IDs exactos en detalle, modelos desaparecidos o no seleccionables, sin autorizar otros automáticamente. El esquema permite varios primary; no imponer selector singular por una maqueta. Lista de modelos ausente significa solo default de Paseo autorizado, no catálogo entero; respetar contrato y política vigentes. Roles, financiación y autorización se editan en Settings.

Capacidad: cada ventana por fuente y duración, porcentaje restante (`remainingPct`), reset, timestamp, estado y origen. No intercambiar usado/restante. 0% distinto de desconocido. `shared/usage.ts`: fresh/stale/unknown/exhausted/reset; umbral vigente 5 min, reset vencido no implica cuota recuperada. Retirar porcentajes caducados como actuales; histórico etiquetado si se conserva. Sin reset inventado, sin sumar ventanas solapadas; off sigue visible si hay telemetría.

Utilización: recuentos registrados por proveedor/modelo/rol/financiación, con período, denominador, cobertura, fuente y exclusiones. Distinguir intentos, tareas y ejecuciones; no equiparar delegación gratuita con ahorro monetario. Si no hay coste contrafactual verificable, «Ahorro no calculable»; no tokens/dólares ficticios, no afirmar gratuidad por etiqueta. Revisar alcance de medición del aprovechamiento gratuito con datos reales y privacidad local. Propuesta de métricas: número de intentos elegibles completados por ruta gratuita autorizada, proporción sobre intentos clasificados y número de no clasificados; si no hay evidencia de financiación efectiva, etiquetar como configurada. No habilitar telemetría externa.

Aceptación: catálogo dinámico, datos desconocidos y caducados correctos, separación financiación/autorización/capacidad, configuración contextual, cifras reproducibles. Junie Lite y Antigravity son contexto de dogfooding, no garantías globales; no cambiar Codex off ni autorizar Gemini 4 Hydrogen por el diseño.

### 5.5 Settings / Ajustes (SET)

**Aprobado:** índice de categorías y panel; global → proyecto → sesión con restricciones superiores; guardado explícito, borrador persistente entre categorías, divulgación progresiva. Móvil: índice → formulario independiente. No duplicar ajustes de Paseo.

1. General: activación/preferencia recordada según contrato (no activación implícita de borradores), reabrir Setup, apariencia/idioma heredados cuando se soporten, versión y diagnóstico.
2. Routing y estrategias: Balanced, Economy, Quality First, Custom; esfuerzo automático y alternativas conforme al motor. Custom requiere parámetros reales válidos. Sin porcentajes de calidad/ahorro inventados. Seguridad y elegibilidad antes de ranking.
3. Proveedores y financiación: primary/auxiliary/off; subscription/free/local/consumption según esquema, política de no consumo adicional en esta instalación; catálogo dinámico, modelos autorizados y orden de preferencia; financiación configurada ≠ facturación verificada. No conceder permisos por detectar proveedor.
4. Roles y agentes: responsabilidades, capacidades, candidatos, preferencias de proveedor/modelo/esfuerzo y límites reales; no perfiles Paseo nuevos. Roles personalizados si soportados; no inventar catálogo.
5. Modo de trabajo y Git: Review First, Smart Review, Auto Merge, Autopilot; flujos local_only/pull_request/fork/direct; autorización denied/per_project. Confirmación explícita de modos elevados, explicar si efecto no activo. Preservar controles de revisión nativa de permisos y reglas Git. No ocultar capacidades existentes aunque no se utilicen en esta instalación.
6. Proyectos y límites: clave normalizada de workspace (no raíz Git asumida), proyecto más específico; selección conocida, origen por campo, «Heredar» individual, notas de restricciones. Revisar concurrencia global/proyecto/delegaciones como ampliación; no presentar controles que no tengan respaldo.
7. Power Management: control existente `power.preventSleep` (default false), mostrar solicitud vs estado real del host. Revisar soporte de temporizador, fin automático y plataformas; no alterar políticas permanentes ni impedir suspensión indefinidamente.
8. Privacidad y datos: `finishedDays` 30 (1–3650), `resultDays` 30 (0–3650; 0 borra texto al entregar), `maxFinishedRuns` 200 (1–10000). Exportar evidencias JSON id/veredicto/SHA; omitidos explícitos. Limpieza elegible y borrado total propio son operaciones distintas; preservar las existentes con confirmación y rechazos, no ocultarlas. Revisar previsualización de limpieza como ampliación; proteger activos, pendientes, intentos ambiguos y relaciones. No tocar agentes, worktrees, ramas, datos ajenos ni autorizaciones de proyecto preservadas por el contrato. Datos en host del daemon, prompts/resultados en texto plano según evidencia, redacción heurística de errores; no prometer cifrado ni procesamiento totalmente local.

**Matriz de ámbitos vigente:** global: todos los campos del esquema; proyecto: strategy, mode, git.workflow, remoteAuthorization, elevatedConfirmed; sesión (una ejecución): strategy y mode vía runs.submit. Activación del compositor es metadata/preferencia separada, no override de scoped-settings. Denegación remota superior prevalece; consumo opt-in global solo; confirmación de modos elevados por proyecto; sesión nunca más elevada que el modo efectivo del proyecto/global. UI debe mostrar valor solicitado, efectivo, origen y razón de restricción. No replicar resolución en cliente como autoridad.

**Guardado:** conservar revisión de configuración (CAS si aplica), validar con backend, deshabilitar sin cambios, conservar borrador en error, distinguir conflicto concurrente, confirmar cambios sensibles por canal previsto, avisar al salir con cambios. No modificar retrospectivamente snapshot `effective` inicial; revalidar política vigente antes de efectos, especialmente publicación. Los cambios de restricciones pueden afectar entregas en curso. No prometer configuración congelada durante toda la ejecución.

### 5.6 Setup / Configuración inicial (STP)

**Aprobado:** seis pasos con índice y formulario adaptativo, recomendaciones seguras personalizables, borrador recuperable y reconfiguración sin perder preferencias, revisión explícita y acceso a Overview. Reutilizar componentes de Settings/Resources.

1. Detectar proveedores: catálogo vivo y errores, número de modelos como dato secundario; permitir reintentar. No pedir credenciales ni instalar proveedores. Sin recursos válidos, orientar a Paseo; un único proveedor compatible puede ser suficiente.
2. Recursos y financiación: principal(es) y auxiliares, roles off, revisión de rutas y modelos, sin autorización económica implícita. Mantener financiación existente; no autoautorizar nuevos modelos.
3. Estrategia: Balanced como default real; Economy, Quality First, Custom si configuración válida.
4. Autonomía y Git: Review First default real, Smart Review si ya configurado; modos elevados con confirmación y límites; Local only y denied en instalación nueva. No cambiar preferencias existentes por recomendaciones.
5. Proyectos y límites: políticas por proyecto realmente soportadas; no exponer concurrencia inexistente. Activación de borrador y preferencia recordada diferenciadas. Avanzados después en Settings.
6. Revisar y finalizar: resumen editable por paso, validación, persistencia confirmada, luego Overview. No iniciar agentes, ni gastar, ni activar una ejecución automáticamente. Error conserva borrador y política anterior.

Escritorio índice de seis pasos, móvil barra segmentada/indicador y acceso a pasos previos. Continuar más tarde preserva borrador si persistencia viable; no confundir borrador con configuración aplicada. Reconfiguración precarga valores, preserva campos ajenos al asistente y no vuelve a inicializar historial ni permisos. Revisar persistencia a través de reinicio y migraciones como ampliación de alcance.

### 5.7 Compositor nativo (CMP)

**Aprobado:** control compacto Flow · Automatic/Disabled, versión mínima adaptativa, popover escritorio, bottom sheet móvil, aplicación explícita a sesión/borrador. Estado y configuración bajo demanda; estrategia/modo efectivos y origen, restricciones expandibles, acceso contextual a Settings/Setup/Runs. No segundo campo de escritura, envío o selector de modelos. No ocultar controles nativos.

**Corrección crítica:** `DraftOrchestrationControl` retorna null si `composer.context === "agent"`; la implementación actual corresponde a New Agent/New Workspace. `draftPreference.remembered` es host, default disabled; recordar Automatic no activa automáticamente un nuevo borrador (evidencia S04-T01). Metadata `zelqio-flow.orchestration` registra intención, no autoridad. Preservar opt-in explícito, opt-out visible y acción de recordar separada. Aplicar solo después de éxito de setMetadata; no mostrar éxito si falla. No introducir interceptación de envío o reemplazo de modelo silencioso. La posición móvil actual puede estar dentro del menú de modelos; popover/sheet y posición exacta requieren prueba SDK.

Overrides de estrategia/modo para creación nativa son brecha (runs.submit sí soporta ambos para una ejecución); revisar integración sin segundo chat. Modos bloqueados por proyecto visibles con razón. No seleccionar Custom inválido. Estado Automatic independiente de cuota, error o ejecución activa; error de política no se convierte en fallback silencioso. Disabled no cancela agentes activos. Conservar texto, adjuntos y selección nativa al cerrar/aplicar/cambiar tema. Estado actual y estado propuesto diferenciados. Accesibilidad de control mínimo y teclado/áreas seguras móviles. No ampliar a conversaciones existentes sin contrato y revisión de seguridad.

## 6. Registro de decisiones consolidadas

Los identificadores siguientes preservan las familias de las propuestas; los grupos enumeran decisiones, no nuevos contratos de código. Las correcciones AUD prevalecen sobre ejemplos anteriores.

| Familia | Decisiones aprobadas |
|---|---|
| UX-001–014 | Entrada única; cinco secciones; tabs desktop; navegación adaptativa móvil; Setup condicional; tema y tipografía heredados; densidad adaptativa; inspector opcional; reutilización nativa; accesibilidad; ES/EN; estados y métricas sustentados; compositor mínimo. |
| RUN-001–015 | Lista; inspector; detalle móvil; cerrado inicialmente; orden reciente; filtros; cuatro pestañas; Markdown; cronología; reasignación como evento; progreso cuantificable; aprobación contextual; Git local/integración/publicación separados; preservar filtros/scroll; tema dinámico. |
| AGT | Árbol e inspector; proyecto/ejecución/agente; Resumen/Relaciones/Actividad; grafo complementario; conversación nativa; roles en Settings. |
| RES | Lista agrupada e inspector; Proveedores/Capacidad/Utilización; configuración centralizada; métricas sustentadas; catálogo dinámico; distinguir cuota, financiación y autorización. |
| OVR | Espacio con contexto secundario; atención primero; ámbito global/proyecto; franja compacta; enlaces a registros concretos. |
| SET-001–020 | Índice; ocho categorías; detalle móvil; herencia; origen; restablecimiento individual; restricciones superiores; estrategias; financiación; modelos; roles; esfuerzo dinámico; modos; Git; revisión de concurrencia; power nativo; privacidad; guardado explícito; tema; divulgación progresiva. |
| STP-001–018 | Entrada integrada; seis pasos; índice desktop; progreso móvil; detección nativa; revisión financiación; Balanced; Review First por corrección AUD; Local only; denied; avanzados en Settings; borrador; guardado final; preservar configuración; Overview; reutilización; tema; seguridad. |
| CMP-001–019 | Extensión nativa; control compacto; variante mínima; activación; herencia cuando soportada; popover; sheet; preferencias de sesión; Settings; aplicar explícitamente; límites; selector nativo; sin chat paralelo; resumen contextual; trazabilidad; tema; continuidad; accesibilidad; sin fallback inseguro. |

Correcciones de auditoría expresamente aprobadas:

| ID | Regla |
|---|---|
| AUD-001 | Estados y contratos reales. |
| AUD-002 | Separar ejecución, objetivo y entrega. |
| AUD-003 | Review First default de instalación. |
| AUD-004 | Preservar configuración existente. |
| AUD-005 | Sobrescrituras solo en ámbitos soportados. |
| AUD-006 | Restricciones superiores de autonomía. |
| AUD-007 | Puntos de extensión reales del compositor. |
| AUD-008 | No interceptar sesiones convencionales. |
| AUD-009 | Power básico existente como base; evaluar extensiones. |
| AUD-010 | Tres parámetros reales de retención. |
| AUD-011 | Exportar evidencia no equivale a exportar conversación. |
| AUD-012 | Primitivas/tokens nativos prioritarios. |
| AUD-013 | Separar trabajo visual y ampliación funcional. |
| AUD-014 | Grafo complementario. |
| AUD-015 | Validación visual del propietario en Paseo antes del cierre. |
| AUD-016 | Todas las ampliaciones entran en revisión de alcance inicial (decisión del 30 de noviembre). |

## 7. Revisión inicial de alcance: inventario obligatorio

Clasificación A = rediseño con datos existentes; B = integración condicionada; C = ampliación funcional candidata. Las clases no son exclusiones ni prioridades aprobadas de implementación.

| ID | Capacidad | Clase | Evidencia / brecha | Criterio para decidir |
|---|---|---|---|---|
| EXT-01 | Shell único, tabs, navegación, inspector | A/B | index.client tiene dos entradas | Probar registro y navegación SDK; conservar Settings nativo. |
| EXT-02 | Overview y proyección actividad | A/B | activity.get documentado PR #113 | Contadores, alcance, sin copiar chats. |
| EXT-03 | Markdown, detalle y navegación Runs | A/B | Resultado e historial existentes | Render seguro, enlaces y estados reales. |
| EXT-04 | Árbol de agentes, linaje y dependencias | A/B | Relaciones padre-hijo; DAG no íntegramente probado | Mapear datos reales, faltantes explícitos. |
| EXT-05 | Grafo interactivo complementario | C | Diseño aprobado; implementación no acreditada | Datos reales, selección compartida, alternativa accesible, coste de dependencia. |
| EXT-06 | Navegar a conversación nativa específica | B | SDK a comprobar | Identificador y navegación soportados, sin duplicar chats. |
| EXT-07 | Métricas de utilización gratuita/ahorro | C | Trabajo funcional en curso según contexto; sin verificación completa | Definición, cobertura, fuente, financiación efectiva, privacidad, no coste ficticio. |
| EXT-08 | Overrides nativos estrategia/modo por sesión | B/C | runs.submit sí; native Automatic solo global/proyecto | Contrato SDK, sin interceptar, validación backend. |
| EXT-09 | Popover/sheet/variante mínima y acceso móvil | B | Item actual; ubicación móvil en menú de modelos | Pruebas real desktop/iOS; fallback nativo. |
| EXT-10 | Compositor de agente existente | C | Excluido por código | Verificar autoridad/SDK antes de exponer; no interceptar por defecto. |
| EXT-11 | Guardado de borradores Setup/Settings y recuperación | B/C | Persistencia de borrador no acreditada | Recuperación, revisión CAS, migración y descarte sin activar. |
| EXT-12 | Concurrencia global/proyecto/delegaciones | C | No en esquema scoped-settings consultado | Distinguir límites runtime, no elevar ni crear controles ficticios. |
| EXT-13 | Restricciones adicionales por proyecto de recursos | C | No en ProjectOverride actual | Evaluar necesidad y autorización restrictiva; no ampliación de permisos. |
| EXT-14 | Power temporal y estado aplicado | C | preventSleep boolean existente | Prueba Windows/host, duración acotada y restauración. |
| EXT-15 | Preview de limpieza, exportación ampliada | C | Purga y exportFixtures existentes | Alcance de datos, privacidad, protección de dependencias; no prometer export completo. |
| EXT-16 | Tema dinámico y tipografía de anfitrión | B | theme.colors ya usado | Probar cambios en vivo y contraste sin perder estado. |
| EXT-17 | Roles, Custom y opciones de esfuerzo avanzadas | A/B/C | Contratos parciales; catálogo y automaticEffort existentes | Exponer solo capacidades soportadas; revisar extensiones faltantes. |
| EXT-18 | Estado Autopilot, recuperación y entrega resultado-first | A/B | S07-T05 in_progress; PR #119 endurece cambios no clasificados | Reflejar capacidades reales y bloqueos, sin promesa de autonomía completa. |

Para cada fila, el equipo debe registrar: estado actual (implementado / prueba aislada / uso real / pendiente), fuente exacta, brecha, dependencia, impacto seguridad/coste, estrategia de reutilización, esfuerzo relativo, criterio de aceptación, tarea propietaria, secuencia propuesta y motivo de cualquier aplazamiento. No cerrar S08-T04 alegando que todas las extensiones quedan fuera sin revisión.

## 8. Estado funcional conocido y dependencias

| Capacidad | Evidencia disponible | Límite |
|---|---|---|
| Setup/settings | S02-T04 done; aceptación funcional y sandbox EN/ES | Visual final no implementada. |
| UI recursos | S03-T04 done; cuotas sintéticas, Light/Dark y expiración | No equivale a métricas reales nuevas. |
| Control nativo | S04-T01 done; New Agent/New Workspace en aislamiento y observación del propietario | Recordar no activa borrador; no agente existente. |
| Delegación | README documenta uso real Claude/Codex | No toda topología ni todos los proveedores validados. |
| Reasignación natural | S05-T04 registra run real Claude→Codex entregado | Espera/reanudación natural del mismo agente pendiente en evidencia consultada; otros fallos abiertos. |
| Actividad | S05-T05 in_progress; PR #113, RPC y relaciones | UI no cableada según evidencia. |
| Autopilot | S07-T05 in_progress; PR #119, cambios no clasificados paran en revisión | Iteraciones acotadas sobre bloqueos recuperables pendientes según última evidencia. |
| Ámbitos | S07-T06 in_progress; resolución y tests documentados | Session override solo runs.submit, no selector nativo. |
| Retención | S09-T03 in_progress; código y pruebas | No validación formal de privacidad; texto plano. |
| Power | Configuración y tests existentes | Estado operativo y temporizador no comprobados aquí. |
| Diseño UI/UX | Aprobado por propietario en chat | Implementación y validación real nuevas pendientes. |

No se han ejecutado pruebas en esta entrega. Los resultados anteriores son registros del repositorio, no resultados nuevos. Verificar S08-T01/S08-T03, tareas relacionadas y actividad paralela antes de asignar trabajo. No duplicar lo que agentes estén desarrollando. Mantener Junie/Antigravity/Codex y Gemini Hydrogen según política efectiva actual, no según valores históricos de la maqueta.

## 9. Plan de trabajo recomendado (no autorización de ejecución)

1. Reconciliación inicial de alcance completo EXT-01–18, baseline exacto de código/SDK, dependencias y cambios locales; registrar propuesta de secuencia y bloqueos. No iniciar implementación hasta orden posterior del propietario en 02.
2. Fundamentos: navegación, tokens, i18n, estados, adaptabilidad; reutilizar `client/`, primitives SDK y contratos existentes. Aislar la presentación del dominio.
3. Runs y Resources: fuentes, inspector, estados, Markdown, capacidad. Después Agents y Overview reutilizando proyecciones comunes; evaluar grafo desde el inicio aunque su implementación se secuencie.
4. Settings y Setup: controles reales, ámbitos, retención y revisiones; migraciones solo si imprescindibles y compatibles. Revisar extensiones de borradores, concurrencia, power, privacidad y roles.
5. Compositor: comprobar extensión actual y límites de metadata/autoridad; diseño adaptativo en New Agent/New Workspace; evaluar overrides y ampliaciones sin chat paralelo.
6. Integrar ampliaciones viables en orden acordado; si requieren nueva capacidad backend, tarea relacionada explícita y revisión de seguridad. No convertir controles mock en acciones operativas.
7. Verificación aislada, revisión independiente, validación visual del propietario en desktop/iOS, documentación, integración y actualización controlada únicamente con autorizaciones vigentes.

Orden orientativo, no planificación nueva ni asignación de agentes. Priorizar pequeñas entregas revisables, mantener funcionalidades paralelas, respetar worktrees y ramas existentes. No generar prompts de ejecución adicionales en este handoff.

## 10. Criterios de aceptación transversales y pruebas

Cada evidencia debe incluir SHA exacto, versión Paseo/SDK, plataforma, idioma, tema, escenario, esperado/observado, resultado PASS/FAIL/BLOCKED/NOT_RUN y limitación. Capturas sin datos privados. Tests existentes primero; nuevas pruebas proporcionales a cambios. No usar datos reales ni inferencia pagada para fixtures.

| ID | Escenario | Resultado exigido |
|---|---|---|
| QA-01 | Instalación nueva y existente | Una entrada, Setup condicional, defaults y preferencias preservados. |
| QA-02 | Navegar cinco secciones desktop y compacto | Sin duplicación, desbordamiento o pérdida de contexto; enlaces específicos. |
| QA-03 | iOS, teclado virtual, safe area, orientación | Controles nativos utilizables; detalle independiente, sheet si soportado. |
| QA-04 | Light, Dark y al menos un tema personalizado; cambiar en vivo | Colores/tipografía heredados donde disponibles, contraste, sin perder texto/estado. |
| QA-05 | ES/EN, textos largos, fechas, identificadores | Sin traducciones incompletas, fechas correctas, IDs opacos conservados. |
| QA-06 | Teclado, foco, lector de pantalla y táctil | Estados comprensibles sin color, foco visible/restaurado, navegación accesible. |
| QA-07 | Loading, vacío, error, unknown, stale, reset | No datos inventados; diagnóstico y recuperación; cuota vieja retirada. |
| QA-08 | Run terminado con delegación fallida, revisión pendiente y reasignación | Estado/objetivo/entrega diferenciados; cronología correcta. |
| QA-09 | Markdown hostil, enlaces, resultados expirados | Sin ejecución de contenido inseguro; render o ausencia explicada. |
| QA-10 | Árbol/grafo con relevo y relaciones faltantes | No duplicados activos, no aristas inferidas, acceso nativo o alternativa. |
| QA-11 | Nuevo modelo, proveedor off, financiación desconocida | No autoautorización ni pago implícito; elegibilidad del backend respetada. |
| QA-12 | Métricas de utilización con datos incompletos | Período/denominador/cobertura, unknown separado, ahorro no calculable si falta base. |
| QA-13 | Herencia y modo elevado | Origen, notas, restricciones superiores, confirmación; no elevar sesión. |
| QA-14 | Guardado fallido/conflicto, cambio categoría/tema | Borrador conservado, sin falso éxito, CAS respetado. |
| QA-15 | Setup pausa/reinicio/reconfiguración | Recuperación si implementada; política previa intacta; revisión y guardado antes de activar. |
| QA-16 | Compositor New Agent/New Workspace, recordar y aplicar | Borrador disabled por defecto, intención explícita, selector/adjuntos/envío nativos intactos. |
| QA-17 | Conversación existente, error metadata y cuota | No interceptación ni fallback silencioso; preservar política. |
| QA-18 | Aprobación cambia SHA o política; publicación denegada | Invalidación y revalidación; no efecto no autorizado ni aprobación ficticia. |
| QA-19 | Power host y fin de ejecución | Estado real vs solicitado; liberación segura; temporizador solo si probado. |
| QA-20 | Retención/export/borrado con dependencias | No borrar activos/pendientes/recursos ajenos; export saneada; rechazos coherentes. |
| QA-21 | Regresión routing, fallback, delegación, Git, permisos, privacidad | Suite y pruebas aisladas sin reducir controles ni habilitar gasto. |
| QA-22 | Rollback y compatibilidad | Estado compatible, instalación habitual intacta durante prueba. |

Comandos previstos por el repositorio: `npm ci` si procede en entorno aislado, `npm run check`, `node tools/check-planning.mjs`; comprobar scripts actuales y equivalentes Windows si fallan. No asumir que un fallo del script de test equivale a pruebas funcionales fallidas ni sustituir checks sin documentarlo. E2E aislado y pruebas negativas según contrato modificado; no ejecutar inferencia adicional de pago. Rango declarado observado `>=0.17.4 <0.19.0`; matriz registra 0.17.4, 0.17.5, 0.17.6, 0.18.0, 0.18.1. No implica validación del nuevo diseño. Seguir COMPATIBILITY.md para series nuevas.

**Gate visual:** capturas del producto real en escritorio Windows e iOS, Light/Dark/tema personalizado, ES/EN y estados excepcionales. Revisión por pantalla y recorridos completos; propietario acepta candidato real. No cerrar por typecheck o por aprobación de maqueta únicamente. Si una ampliación no está disponible, explicar y registrar decisión de alcance, no marcarla validada.

## 11. Transferencia y definición de terminado

El chat 02 debe recibir este documento y la referencia visual adjunta, recuperar su handoff de desarrollo y contrastar el estado operativo real. Antes de autorizar cualquier código, presentar la revisión inicial completa de alcance EXT-01–18 y la secuencia propuesta, sin reiniciar planificación. Las decisiones rutinarias no requieren intervención; cambios de seguridad, consumo, publicación o desviaciones visuales materiales sí respetan sus gates.

S08-T04 solo se considerará cerrada después de implementación acordada, evidencia funcional/visual, ausencia de regresiones, revisión de alcance completo y aceptación del propietario en Paseo; actualizar documentación y planificación conforme al workflow. La aprobación registrada aquí es de diseño y auditoría, no de candidato implementado. No se ha escrito en GitHub, modificado archivo del repositorio, creado rama, ejecutado agente ni cambiado configuración.

### Limitaciones del handoff

Fuentes remotas leídas de forma selectiva; no checkout local, no ejecución de pruebas ni inspección exhaustiva de SDK. Las maquetas y el prototipo adjunto usan fixtures; no prueban compatibilidad ni capacidades. El prototipo es una representación compacta de navegación y layout, no contiene todas las interacciones de las maquetas aprobadas. Los nombres de componentes, umbrales y orden de trabajo son propuestas de diseño/implementación, no decisiones de arquitectura obligatorias. Las nuevas ampliaciones requieren revisión de alcance antes de implementación. No se ha localizado el handoff de desarrollo exacto citado arriba.

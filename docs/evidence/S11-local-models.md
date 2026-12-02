# Modelos locales en Zelqio Flow (2026-12-02)

Primer modelo: MiMo V2.6 Distill Qwen 9B (Q4_K_M, llama.cpp, GPU local) servido a Paseo mediante OpenCode. El plugin no contiene nada específico de ese modelo ni de ese motor (ver `docs/LOCAL-MODELS.md`).

## Identificador que exige Paseo

Verificado con `providers.list` y `list_models` en el daemon real 0.18.1: proveedor `opencode`, modelo `llamacpp/mimo-9b-local` (el de OpenCode con el proveedor `llamacpp` como prefijo; los modelos en la nube aparecen como `opencode/<id>`). No son idénticos al identificador de API del servidor (`mimo-9b-local`). Paseo publica 4 niveles de razonamiento (default, low, medium, high), contexto de 65.536 tokens, coste 0 y `selectable`.

## Implementado y probado en aislamiento (pruebas automatizadas, CI en verde sobre el SHA exacto)

| Pieza | PR | Qué hace |
|---|---|---|
| Financiación por modelo | #146 | `modelFunding` opcional por proveedor, heredada; los ajustes antiguos no cambian; la declaración de consumo en un modelo exige el opt-in global |
| Disponibilidad genérica | #147 | `availability[model].probeUrl` (solo loopback, sin credenciales, sin redirecciones, 2 s, caché 15 s); `resource_unavailable` distinto de cualquier cuota; se recupera sola; RPC `local.availability` |
| Autorización por tarea | #148 | Ask per task por encima de estrategias y modos; propuesta y decisión; un solo uso; concurrencia 1 gestionada; modo `plan` para solo lectura; worktree propio y entrega `local_only` para escritura; presupuesto de tiempo; sin encadenado, reintentos, delegación ni adopción |

Revisión independiente de seguridad (Claude) de #148: un bloqueante y tres altos (escritura local en el checkout del propietario por la vía de ejecución trivial, pérdida del modo de solo lectura al reasignar, adopción de un agente local como ejecución gestionada, revisión automática de permisos aplicada a un modelo local) y cuatro medios; todos corregidos con pruebas de regresión antes de integrar. Queda aceptado: el estado guardado con `local` no lo lee una versión anterior del plugin.

## Configuración aplicada (solo ajustes de Zelqio Flow, reversibles)

OpenCode, auxiliar, financiación del modelo `local`, modelo autorizado y sonda `http://127.0.0.1:8080/v1/models`. No se tocó la configuración de OpenCode ni de llama.cpp, no se leyeron credenciales, no se ejecutó ningún comando del servidor. Modo de ejecución local: Ask per task (único implementado); encadenado, ciclo de vida automático, reintentos y delegación autónomos: deshabilitados (no existen). Roles propios de evaluación: ninguno asignado al modelo local; los integrados Orchestrator, Senior Developer y UI Developer están excluidos.

## Validado en uso real

- Descubrimiento del modelo y su identificador en Paseo: sí.
- Disponibilidad con el servidor encendido: sí (`available`, transición `unknown`→`available` registrada).
- Control negativo: una vista previa de enrutado de un revisor ordinario **no** recomienda el modelo local sin autorización.
- Propuesta de una tarea de solo lectura creada y retenida sin arrancar (`run-cd47be08`) hasta que el propietario la autorizó expresamente (solo esa tarea, límite de 5 minutos).
- **Primera ejecución local real**, `run-cd47be08`: lectura de `server/local-authorization.ts` y listado de sus exportaciones. Arrancó con `opencode/llamacpp/mimo-9b-local` en modo `plan` (solo lectura), un solo intento, 32 s, resultado correcto: las cinco exportaciones reales (`LOCAL_AUTHORIZATION_TTL_MS`, `MAX_OPEN_LOCAL_PROPOSALS`, `localScopeDigest`, `heldForOwner`, `localGrant`) con descripciones acertadas, verificado contra el archivo. La autorización quedó `consumed`; al terminar no queda ninguna ejecución activa ni retenida y no se creó ninguna otra ejecución local (la última ejecución creada es la propia propuesta). Sin entrega Git (solo lectura).
- Sonda: se sustituyó `/v1/models` por `/health` tras el aviso `unauthorized: Invalid API Key` del servidor (la sonda no envía credenciales por diseño; ese aviso era la propia sonda). La disponibilidad quedó `available`.
- **Segunda ejecución local real, primera como Developer en worktree aislado**, `run-d2674379` (autorizada por el propietario con el texto exacto y un presupuesto de 10 minutos): crear `test/limit-from-reply.test.ts` con pruebas directas de `limitFromReply`. `opencode/llamacpp/mimo-9b-local`, esfuerzo `medium`, un solo intento, 188 s, entrega local `feat/deliver-task-changes-…`, worktree retirado, solo ese archivo cambiado, 7 pruebas que pasan. Verificación independiente del supervisor: lectura del diff, `tsc`, `eslint` y `vitest` limpios. Defecto de calidad: la prueba de respuesta larga pasaba sin ejercitar la regla de longitud (su texto no contenía vocabulario de límite); el supervisor añadió un caso que sí la ejercita. Se integró como #151 (CI sobre el SHA exacto). Observado: pidió la aprobación de un comando de shell de lectura al propietario, y esa espera cuenta contra el presupuesto. Rol Developer solo declara la capacidad `implement`; con `test` la propuesta se habría rechazado, y la autorización se creó con `implement`. Autorización consumida; sin otra ejecución local ni activa.
- **Tercera ejecución local real, primera sobre código de producción**, `run-f1b6ccb3`: sustituir los dos `localeCompare` de `server/activity-view.ts` por una comparación por unidad de código y añadir una prueba. Rol `developer`, capacidad `implement`, `write_worktree`, `opencode/llamacpp/mimo-9b-local`, esfuerzo `medium`, tarea `localOnly` con el texto exacto aprobado por el propietario (477 caracteres). Un intento, 421 s de 600 permitidos, entrega local, worktree retirado, dos archivos cambiados. Verificación independiente del supervisor: lectura del diff; la prueba nueva **falla con el código antiguo** (2 fallos) y pasa con el nuevo; `activity-rpc.test.ts` sigue pasando; `tsc` y `eslint` limpios. Sin retrabajo: el resultado fue correcto a la primera. Integrado como #153. Autorización consumida; sin otra ejecución local ni activa.
  - **Medición (solo lectura, 73 muestras cada ~5 s durante 423 s):** GPU hasta 100 % (media 78 %, ~320 s con más del 20 %), VRAM de 7.485 a 7.562 MiB (modelo ya cargado: el uso no creció), memoria física libre del equipo entre 3,6 y 8,1 GB, y 27 a 1.823 MB de RAM en los procesos cuyo nombre contiene «llama» (no incluye lo que el motor mapee en GPU). Tiempo de espera de permisos: unos 10 s con la ejecución marcada como que requiere atención; ninguna petición quedó pendiente al terminar. Supervisión del supervisor: una propuesta, una decisión y dos comprobaciones; sin intervención durante la ejecución.
  - **Tiempo de inferencia:** el reparto fino entre tokens de prompt, razonamiento y salida no lo expone Paseo; el tiempo de la ejecución es casi todo inferencia más `npm ci` y `vitest` (unos 320 s con la GPU ocupada).
  - **Límites de la medición:** el muestreo incluye todo lo que haga el equipo, no solo el modelo; las cifras de RAM son de proceso, sin atribución exacta.

## Pendiente de validar en uso real (requiere decisión del propietario por tarea)

Delegación desde un coordinador a un modelo local (no se ha probado: la política lo prohíbe sin una autorización específica), una tarea de más de 10 minutos y el comportamiento con el servidor apagado a mitad de una ejecución real (solo simulado). No se detiene el servidor real: las pruebas de indisponibilidad, concurrencia, recuperación y reintentos son simuladas.

## Limitaciones

- Paseo y OpenCode no exponen límites de pasos o herramientas ni cuota del modelo local: solo se aplica el presupuesto de tiempo; la cuota del modelo local es desconocida y no se representa con porcentajes.
- Los 5 y 10 minutos son valores iniciales a ajustar con evidencia.
- La interfaz de aprobación aún no existe (S08-T04): la decisión se envía por la RPC `local-runs.decide`; los estados y contratos están en `docs/ux/FEATURES-FOR-DESIGN.md` para el diseño aprobado.
- La concurrencia máxima 1 solo cuenta lo que lanza Zelqio Flow.

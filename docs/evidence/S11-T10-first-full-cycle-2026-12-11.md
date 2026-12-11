# S11-T10 · Primer ciclo real completo (2026-12-11)

Ejecutado por el propietario con la instalación habitual: Paseo 0.20.3 y Zelqio Flow `45254fd`. Contrastado después, en solo lectura, con el registro persistido de runs, el estado nativo de los agentes, sus conversaciones y GitHub. No se repitió.

## Resultado

| Elemento | Verificado |
|---|---|
| Raíz | `run-170769af-cd05-4e33-ab79-bded013b8553`, rol orchestrator, Codex `gpt-6.2-sol` |
| Base | `4c84dcbe750aaf15666b9dbc1f4ea8edd60a0810` (rama de integración del remoto) |
| Implementación | `run-e12f4a9a-dd10-4406-9168-00fe6ec7f688`, OpenCode `deepseek-v4.1-flash-free`, integrada en el árbol del coordinador |
| QA | `run-68ccbbab-6756-4fa4-9ed1-1aff99a75f79`, mismo modelo, dependiente de la implementación, `no_changes` |
| Revisión | `run-1245ef52-8f1b-42bf-bd6e-25cb61afc74f`, Junie `junie-lite`, aprobada e independiente |
| Candidato | `a5318b8e819db4a95057b6f39c43815ce782a4a4` |
| QA declarada | `npm ci` correcto y 1322 pruebas superadas, 7 omitidas |
| Entrega | [PR #226](https://github.com/dxsarango/zelqio-flow/pull/226) creado por Zelqio, cabeza igual al candidato revisado |
| CI | `planning-integrity` y las tres plataformas en verde |
| Fusión | Sin auto-merge. Estado de entrega `review` con motivo `merge_not_authorized` |

Duración de la raíz: 06:40:55 a 07:23:17 UTC.

El coordinador consultó primero su autoridad (autoritativa), delegó la implementación, cerró el turno, recibió el informe, consultó el estado, delegó QA y revisión con `dependsOn`, recibió el segundo informe y registró el veredicto con `zelqio_review`.

El agente de implementación conserva `auto_accept: false` en sus opciones nativas. Es la primera comprobación con proveedor real del cambio de #223.

## Alcance de la validación

- **Con proveedores reales:** coordinación en varias tandas, integración local, revisión por SHA, publicación del PR y CI.
- **Informado por el propietario, sin comprobación independiente:** solicitudes de permiso por `rg` y `npm ci`, y el agente mostrado como «Unconfirmed».
- **Pendiente:** validación visual del cambio de #226 en la aplicación (ES/EN, claro/oscuro, escritorio/móvil). La revisión independiente señaló que el cambio carece de prueba de render.

## Observaciones registradas

| # | Observación | Comprobación en el código | Prioridad | Incremento |
|---|---|---|---|---|
| O1 | El coordinador declaró una entrega local y el PR apareció después de su respuesta final | La publicación ocurre tras el turno del coordinador. La conversación nativa lo confirma | P1 | A |
| O2 | Una entrega publicada a la espera de fusión manual figura como incidencia | `client/run-attention.ts` incluye el estado `review` entre las entregas detenidas | P2 | C |
| O3 | El PR empieza por `feat:` aunque el objetivo decía `fix:` | `gitLabel` (`server/git-delivery.ts`) descarta el prefijo pedido y deduce el tipo de la capacidad | P1 | B |
| O4 | Descripción genérica del PR | Texto fijo en `server/git-delivery.ts` | P1 | B |
| O5 | Permisos por `rg` y `npm ci` en OpenCode | La indicación de búsqueda nativa existe. `npm ci` es una solicitud legítima | P2 | D |
| O6 | Un worker aparece sin confirmar aunque no necesita autoridad de coordinador | Las sesiones sin run vigente se muestran con autoridad sin confirmar (`server/linked-sessions.ts`) | P3 | C |
| O7 | `npm ci` informa 19 vulnerabilidades | Ver el apartado siguiente | P2 | E |

## Dependencias

`npm audit` da el mismo resultado con el SDK 0.20.3 de `main` y con el SDK 0.21.1: 19 avisos (1 bajo, 13 moderados, 5 altos, ninguno crítico). Son anteriores a esta migración. `npm audit --omit=dev` informa cero: el paquete solo declara dependencias de desarrollo, y en ejecución el daemon aporta sus propios módulos, entre ellos `zod`.

| Paquete | Origen | Vía de corrección |
|---|---|---|
| `zod` < 4.6.6 (alto) | Dependencia de desarrollo directa | Subir a 4.6.6 o posterior, en un cambio propio |
| `ws`, `i18next` (alto y moderado) | Fijados por el SDK de Paseo | Corrección upstream |
| `minimatch` 11.x (bajo) | `eslint` | `npm audit fix` sin forzar |
| Cadena de `react-native` (moderados) | Tipos y herramientas de desarrollo | Exigiría un salto de versión mayor, sin beneficio en ejecución |

No se ejecutó `npm audit fix --force`. Las correcciones que propone npm para el SDK implican retroceder a 0.20.0.

## Integración de #224 y #226

- Ambos siguen abiertos y sin auto-merge. #224 en `7a45a0a6a6437f19d8f2504ea5f27954ca40d865`, #226 en `a5318b8e819db4a95057b6f39c43815ce782a4a4`.
- Sin conflictos textuales con `main` ni entre sí.
- El árbol de `main` con ambos candidatos pasa `npm run check` (1323 superadas, 7 omitidas), comprobado en local sin publicarlo.
- `main` exige historial lineal y rama al día. No se admite el commit de fusión, así que el SHA original `b6c71d44` no puede entrar tal cual. La fusión por rebase conserva como commits separados su autor, mensaje y contenido. El SHA original sigue accesible desde la referencia del PR.
- Orden propuesto: #226 primero, porque está al día y su candidato revisado entra sin cambios. Después actualizar #224 por rebase, verificar el SHA nuevo con revisión proporcional y CI, y fusionarlo por rebase.
- La fusión requiere autorización del propietario.

## Incrementos siguientes

Cada uno en su propio PR, después de la migración a Paseo 0.21.

1. **A. Comunicación definitiva de la entrega:** PR, enlace, SHA, estado efectivo y restricciones en la superficie nativa, sin turno de modelo adicional, sin duplicados, recuperable tras reinicio y sin afirmar nada sin confirmar.
2. **B. Calidad del PR:** conservar el tipo convencional pedido y componer una descripción determinista desde la evidencia registrada, con QA y revisión separadas de CI.
3. **C. Incidencias:** continuar #220 junto con reconocer y resolver. Una entrega publicada a la espera de fusión manual no cuenta como fallo.
4. **D. Recuperación de entregas pendientes:** operación explícita para continuar un candidato conservado, con autorización exacta, revisión del SHA y reconciliación, sin reabrir runs terminales. Incluye exigir evidencia ligada al identificador del mensaje antes de dar por entregada una reanudación por cuota (hallazgo de la revisión de la migración, presente también con 0.20.3).
5. **E. Dependencias de desarrollo:** `zod` y `minimatch`.

Los workers en segundo plano se evaluarán con las capacidades nativas de 0.21. Un cambio visual amplio requiere propuesta previa.

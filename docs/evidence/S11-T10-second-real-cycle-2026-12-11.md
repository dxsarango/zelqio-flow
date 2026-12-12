# S11-T10 · Segundo ciclo real sobre Paseo 0.21.1 (2026-12-11)

Contrastado en solo lectura con `runs.json` de Zelqio, el almacén de Paseo (línea de tiempo de cada agente), GitHub y la integración posterior. No se repitió la prueba.

## Resultado

| Elemento | Dato |
|---|---|
| Entorno | Paseo 0.21.1 (daemon real), Zelqio `c9a96aa`, base `bf983a2` |
| Objetivo | `fix: preserve the requested conventional commit type in pull request titles` |
| Raíz | `run-e0bf810e`, Codex `gpt-6.2-sol`. Estado `delivered` |
| `impl-1` | `run-f2b5c4c9`, OpenCode `deepseek-v4.1-flash-free`. Integrada localmente |
| `qa-1` | `run-281597dc`, OpenCode `deepseek-v4.1-flash-free`. `npm ci` y `npm run check`: 1361 pruebas correctas y 7 omitidas. `no_changes` |
| `rev-1` | `run-c698181b`, Junie `junie-lite`. `approved`, `independent: true`, sobre `787ba744` |
| PR | #230, publicado con `787ba744b2f5e14e2bf4b94b19a13fd8219f8a68`, igual al revisado. CI y planning en verde. Sin fusión automática |
| Integración | #230 fusionada con autorización del propietario (squash). `main` = `b6934ca`. El árbol resultante es idéntico al candidato revisado |

Coincidencia comprobada: el SHA revisado, el publicado y el del PR son el mismo; la revisión quedó registrada por Zelqio con el identificador del run revisor.

## Tiempos (hora de Ecuador, 2026-12-11)

| Tramo | Inicio | Fin | Duración |
|---|---|---|---|
| Ejecución raíz | 20:19:15 | 22:40:09 | 141 min |
| `impl-1` | 20:21:34 | 22:23:20 | 122 min |
| `qa-1` | 22:24:38 | 22:38:23 | 14 min |
| `rev-1` | 22:24:46 | 22:26:09 | 1,4 min |
| PR publicado | | 22:40:22 | 13 s después de que el coordinador terminara |

La línea de tiempo de `impl-1` tiene 36 llamadas a herramientas y cada fila lleva la hora de **finalización**. Las 29 llamadas nativas (lectura, búsqueda, edición) terminan en segundos. Las llamadas de shell se separan así:

| Comando de shell | Duración observada | Lectura |
|---|---|---|
| `rg -n "conventional\|gitLabel…"` | 99,0 min | `rg` no está instalado: el comando falla al instante, así que el tiempo es espera de autorización |
| `rg -n "capability" shared/runs.ts` | 8,6 min | Igual: espera de autorización |
| `npx vitest run test/git-delivery.test.ts` (1.ª) | 10 s | Sin espera: lo permite la configuración del propietario |
| `Test-Path node_modules; Test-Path …` | 5,8 min | Comando instantáneo: espera de autorización |
| `Get-ChildItem -Name package-lock.json …` | 4 s | Sin espera |
| `npm ci --no-audit --no-fund` | 24 s | Sin espera |
| `npx vitest run test/git-delivery.test.ts` (2.ª) | 3,9 min | **Ejecución real** (pruebas con repositorios Git reales), no espera |
| `npx vitest run test/autopilot-fix.test.ts` | 1,5 min | Ejecución real |

Espera de autorización de `impl-1`: **≈ 113 min** en tres comandos (dos `rg` y un `Test-Path`), el 93 % de sus 122 min. El resto fueron unos 9 min de trabajo del modelo y de pruebas. Ninguna de las tres operaciones necesitaba shell: un `grep` o `glob` nativo las sustituye.

En `qa-1`, `npm run check` tardó 8,7 min (ejecución real) y un `git rev-parse HEAD; git status …` compuesto tardó 3,2 min, probablemente una espera de autorización: la medida no lo distingue. `rev-1` no esperó.

Reparto de la ejecución completa (141 min), todo estimado:

| Concepto | Estimación |
|---|---|
| Espera de autorizaciones de los workers | ≈ 113 min en `impl-1` y ≈ 3 min probables en `qa-1` (≈ 82 % del total) |
| Espera del coordinador por sus tareas | Se solapa con lo anterior: no se suma |
| Ejecución efectiva | ≈ 9 min de `impl-1`, ≈ 11 min de QA, 1,4 min de revisión y el trabajo del coordinador |

Límite de la medida: Paseo no guarda la hora de solicitud ni de respuesta de un permiso. La espera se infiere cuando el comando termina al instante o falla por no existir. Zelqio ya consulta `pendingPermissions` en cada ciclo y puede registrar el inicio y el fin de cada espera sin ampliar permisos (incremento propuesto en el §3 del encargo).

Observación adicional: el worker intentó `rg` (no instalado en el equipo) dos veces y `Test-Path` una vez, pese a la instrucción de preferir `read`, `glob` y `grep`. Cada intento exigió una autorización y los `rg` fallaron después.

## Hallazgos de comunicación

- El coordinador terminó su respuesta a las 22:40:09 y Zelqio publicó el PR a las 22:40:22. El informe final no podía confirmar la publicación (el mismo desfase que en #226). Resultado histórico de la raíz: el texto no se modifica.
- El PR se publicó con el título `feat: …` porque la corrección de #230 aún no estaba instalada. El cuerpo es el genérico `Changes for the requested task.`
- El estado de entrega de la raíz pasó a `merged` tras la fusión de #230 por el propietario: Zelqio reconcilió el PR sin intervención.

## Pendiente

- Validación visual de las pantallas de esta corrida por el propietario (la realizó para la actualización a 0.21.1).
- Medir permisos: ver `docs/evidence/S11-T10-permissions-0.21.1.md`.

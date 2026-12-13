# S11-T10: resultados reales del 2026-12-10 y correcciones

Instalación habitual en `6037a58` con Paseo 0.20.3 (incluye #210, #211 y #213). La coordinación multiproveedor básica ya estaba acreditada y no se repitió.

## 1. Validado por el propietario con la instalación habitual

- Selector de base disponible y `origin/main` elegible; «Coordinate here» en la cabecera del workspace; «New coordination» contextual; Auto-review visible en una ejecución Codex gestionada.
- Desarrollo real en un proyecto del propietario: un coordinador Codex implementó en un worktree desde `origin/main` y dejó un commit local; 805 pruebas correctas según el informe del agente; comprobaciones locales bloqueadas por cobertura parcial; CI no ejecutada; sin publicación y sin delegación.

## 2. Coordinación sobre este repositorio

Datos leídos de los registros persistidos (solo lectura).

| | Coordinadora | Worker |
|---|---|---|
| Run | `run-515c0f86-a80e-40a4-9da7-011bf9ff7c51` | `run-e4abedf9-da3b-4ba3-8427-358bc42e4537` |
| Modelo | `codex/gpt-6.2-sol` | `opencode/deepseek-v4.1-flash-free` |
| Estado | `delivered`, entrega `remote_denied` | `delivered`, entrega `integrated` |
| Base | `2f9dfd13a750dd4cb0b6defe76a58c173848463a` | la misma |
| Commit | `b6c71d44533b71bee7f896148a65db9fd0c2777a` | el mismo (fast-forward) |

QA y revisión independiente no se ejecutaron: **`zelqio_status` no entregaba ningún hash** y el encargo exigía tomarlo de ahí, así que la coordinadora se detuvo correctamente. No fue un abandono del modelo.

## 3. Causas confirmadas y correcciones

| Bloqueo | Causa | Estado |
|---|---|---|
| Sin hash para QA y revisión | La proyección de las herramientas omitía `gitPlan` y `delivery` | Corregido en #215 (`24e69dd`) |
| Publicación denegada | La autorización global estaba en «Denegada», que es un techo. La concesión de `git-projects.json` era correcta. Origen: instrucción errónea del §15.2 | Comportamiento correcto; instrucción corregida. #216 muestra el motivo en la previsualización |
| «CI: PASS» sin CI | El estado de entrega `merged` o `integrated` se leía como comprobaciones correctas | Corregido en #217 (`8b0499b`) |
| «Result checked» | Solo significaba que no se vieron señales de fallo | Etiqueta corregida en #217 |
| Esperas por aprobaciones en OpenCode | El worker buscó por shell; las herramientas nativas ya estaban permitidas | Instrucción de usar las herramientas nativas en #219 (`04ad593`); resto en la [propuesta](S11-T10-opencode-permissions.md) |
| Tareas delegadas tras el primer informe | Solo se informaba una vez: no se integraban ni se informaban, y la raíz podía quedar `delivered` sin verlas. Confirmado con una prueba temporal, sin proveedores | Corregido en #218 (`c62aec4`) |
| «Not a Git repository» en un worktree retirado | La carpeta vacía que queda tras la retirada se trataba como un proyecto sin Git | Corregido en #221 (`d4b26f4`) |

La integración es ahora la primera opción y la predeterminada del selector (#216, `454022b`).

## 4. Candidato recuperado

- `b6c71d44` es un único commit sobre `2f9dfd13`; sus ramas se conservan sin cambios. `npm run check` en un worktree aislado: 1299 correctas, 7 omitidas.
- Revisión independiente (Codex, sesión nativa de Paseo): **cambios solicitados**. Una raíz adoptada por Automatic que delega queda registrada como `implement` y el inspector decía que no tenía coordinadora.
- Corrección encima, en la rama `fix/identify-root-coordinator`: `b93365f9d80f4a604baab37e3d52e45a11cfb9a1`, **aprobada** sobre ese SHA. `npm run check`: 1299 correctas, 7 omitidas.
- Esta revisión no convierte en revisada la coordinación original.
- **Publicado con autorización del propietario en el PR #224, sin fusionar.** La rama incorpora `main` (`45254fd`) mediante una fusión, así que `b6c71d44` (trabajo del worker `opencode/deepseek-v4.1-flash-free` de `run-e4abedf9`) conserva su hash. Cabeza publicada y revisada: `7a45a0a6a6437f19d8f2504ea5f27954ca40d865`. Comprobaciones: tipos, lint, 1320 pruebas correctas y 7 omitidas, CI. Revisión independiente (Codex) sobre ese SHA: aprobada; sugiere, sin bloquear, una prueba del inspector para la raíz adoptada en ambos idiomas.
- Una fusión *squash* colapsaría el commit original en `main`; la rama y las ramas de la corrida lo conservan.

## 5. Observaciones pendientes

- El panel de entrega muestra insignias «passed» de comprobaciones de Autopilot sin indicar sobre qué SHA se observaron.
- El resultado del agente aparece bajo «Local checks» (nunca como `PASS`).
- La cancelación local pendiente de la [conciliación](S11-T10-reconciliation-run-25efc3ef.md) sigue sin recuperar.
- Indicador nativo que distinga coordinadora y workers, Markdown en «Result», etiqueta «Authorizations» cortada, diferencias de marcas de tiempo y workers en segundo plano.

## Propuesta C (PR #220, borrador): revisión

Revisión cruzada del diff completo, sin defectos de corrección confirmados. Puntos para decidir en la validación visual:

- La propuesta aprobada dice que C va junto con D: sin reconocer ni resolver, **Atención acumula para siempre** los fallos antiguos. Se recomienda no fusionar C sin D.
- En Runs y Agents, una coordinación en curso también figura en Historial si tiene alguna tarea terminada (coherente con los contadores por ejecución, discutible frente a «terminadas sin pendientes»).
- Una ejecución cancelada con una entrega detenida pasa a figurar en Atención.
- Las tres pantallas cargan todas las páginas de ejecuciones y las releen cada 15 s.

## 6. Límites de estas correcciones

Implementadas y probadas con la suite y CI en las tres plataformas. **Ninguna se ha validado todavía con proveedores reales ni visualmente en la interfaz.**

## 7. Siguiente escenario real (lo inicia el propietario)

Acredita lo que faltó: hash tomado de `zelqio_status`, QA delegada, revisión independiente sobre el SHA entregado y PR sin fusión. Consume cuota de Codex, de un proveedor gratuito y del revisor (previsiblemente Claude).

**Preparación**

1. Actualizar la instalación según `docs/COMPATIBILITY.md`, sin ninguna coordinación en curso.
2. `git fetch origin` en el repositorio.
3. Autorización remota **global** en «Por proyecto» y este proyecto en «Por proyecto».
4. En `git-projects.json`, sustituir la regla de `git.push` anterior por:
   `{ "effect": "allow", "action": "git.push", "resource": "dxsarango/zelqio-flow:refs/heads/feat/do-not-list-the-agent-outcome-*" }`, conservando la de `pr.create` sobre `refs/heads/main`.

**Arranque:** Coordinate here o New coordination; la base de integración aparece seleccionada. Pegar sin cambiar la primera línea:

```text
fix: do not list the agent outcome as a local check

En el inspector de Runs, la evaluación del resultado del agente aparece bajo «Local checks» aunque Zelqio no ejecuta ninguna comprobación local. Debe presentarse como evaluación del resultado, separada de las comprobaciones, en inglés y español, sin que se lea nunca como superada. Cambio pequeño con su prueba; sin tocar permisos ni datos persistidos.

Reglas:
1. Primera acción: zelqio_authority. Continúa solo si responde "authoritative".
2. No edites archivos ni crees commits.
3. Delega la implementación (role "developer", capability "implement", key "impl-1"). Termina tu turno y espera el informe.
4. Con el informe, toma de zelqio_status el "delivered commit" de impl-1 y delega, ambas con dependsOn sobre impl-1:
   a) role "qa", capability "test", key "qa-1": "Ejecuta npm ci y npm run check. No modifiques archivos. Informa el resultado."
   b) role "reviewer", capability "review", key "rev-1": revisión de solo lectura de ese commit, nombrando únicamente su hash completo.
   Termina tu turno y espera el segundo informe.
5. Comprueba que qa-1 figure sin cambios y registra el veredicto con zelqio_review para ese hash.
6. Si el veredicto pide cambios, qa-1 produjo cambios o aparece otro hash, no corrijas: informa el punto exacto y termina.
7. Informa identificadores, proveedores, modelos, hash revisado, veredicto, si cuenta como independiente y estado de la entrega. No fusiones.
```

Los permisos se responden en la conversación de cada agente (`npm ci` pedirá aprobación en OpenCode). No activar Auto Accept.

**Comprobar:** coordinadora desde `origin/main`; revisor de un proveedor distinto del coordinador, del implementador y de QA; un PR hacia `main` cuyo commit es el hash revisado; sin fusión ni otras ramas publicadas.

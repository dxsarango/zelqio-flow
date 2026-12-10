# Compatibilidad con Paseo

Zelqio Flow declara en `paseo-plugin.json` el intervalo de distribución aceptado por el daemon y los clientes. Una actualización ordinaria de Paseo debe conservar el funcionamiento de los contratos compatibles y el estado del usuario. La compatibilidad fina se decide por capacidad en los adaptadores existentes.

## Política mientras Paseo sea anterior a 1.0.0

Paseo todavía publica versiones preliminares (0.x). Mientras no exista 1.0.0, Zelqio Flow evoluciona con las versiones estables de Paseo y no mantiene compatibilidad indefinida con previsualizaciones antiguas:

- **La base es la última estable verificada.** Cuando hay una versión publicada compatible y buena base, se actualizan juntos el SDK (`@getpaseo/plugin`, fijado a la versión exacta), el mínimo soportado en `paseo-plugin.json`, los arneses (`poc/e2e`), la CI y la documentación.
- **El mínimo sube cuando es viable.** No se conservan ramas de código ni pruebas para versiones antiguas. Las pruebas fijan una versión exacta; esa versión se sustituye en la siguiente actualización. El historial de lo verificado queda en Git y en `docs/evidence/`.
- **La actualización del plugin precede a la instalación habitual.** El propietario actualiza el daemon (≥ el nuevo mínimo) antes de instalar el plugin; la instalación habitual y el daemon activo no se tocan durante turnos activos ni sin aprobación.
- **Paseo 1.0.0.** Al publicarse, tras comprobar su compatibilidad pasa a ser la nueva base y se reevalúa esta política.

## Qué se declara

- El rango tiene la forma `>=A.B.C <D.E.F`.
- **Inferior:** la versión verificada más antigua que se sigue soportando (hoy 0.20.3).
- **Superior (exclusivo):** la **siguiente versión menor** a la más reciente verificada. Ejemplo: con 0.18.1 verificada, el rango termina en `<0.19.0`.
- Los parches de una serie menor verificada (por ejemplo 0.18.2) quedan cubiertos por el rango sin prueba previa. Las versiones de Paseo han mantenido el SDK de plugins aditivo dentro de una serie menor (comparación de tipos 0.17.4 → 0.18.1 sin eliminaciones ni cambios de firma en `plugin`, `client` y `protocol`). Esa presunción se comprueba después: `node tools/check-paseo-compat.mjs` lista los parches dentro del rango sin evidencia y deben verificarse con el mismo procedimiento.
- Para una nueva serie se verifica la estable disponible y se prepara el manifiesto como parte del ciclo ordinario de compatibilidad. Si el host actualizado queda fuera del intervalo, la regresión se trata como bloqueo de distribución. Se conserva la instalación y sus datos mientras se valida el candidato.

La fuente de verdad de lo verificado es [`docs/paseo-compatibility.json`](paseo-compatibility.json). La prueba `test/paseo-compatibility.test.ts` falla si el manifiesto declara un rango que la matriz no respalda (límite inferior, límite superior o una serie menor sin ninguna versión verificada).

## Matriz de comprobación

| Entorno | Verificación proporcional |
|---|---|
| Versión mínima soportada (0.20.3) | Contratos públicos usados, instalación y carga, lectura de estado compatible, registro básico de hooks y contribuciones. Repetir al cambiar adaptadores, manifiesto o formato persistido. |
| Última versión estable | Instalación aislada y actualización de un home de prueba con ajustes, historial y sesiones existentes. Verificar un recorrido de Flow y Composer, las capacidades nativas cambiadas y sus fallos, y el reinicio con estado pendiente. |

Reutilizar las sondas ya acreditadas cuando el contrato correspondiente permanezca estable. Añadir casos por capacidad. Un fallo opcional se aísla, con señales como cuota desconocida o control no disponible. Si falta evidencia de autorización, autoridad o seguridad de los datos, se conserva el estado y se bloquea el efecto. Un intervalo admitido por el manifiesto tampoco habilita una función por sí solo.

## Procedimiento ante una versión nueva de Paseo

Siempre en aislamiento: no se actualiza ni se reinicia la instalación habitual del propietario.

1. **Detectar:** `node tools/check-paseo-compat.mjs` (lee los metadatos de npm) y las notas de la versión oficial (`gh release view vX.Y.Z -R getpaseo/paseo`).
2. **Instalar en el sandbox:** un directorio `v<versión>` con `@getpaseo/cli`, `@getpaseo/plugin` y `@getpaseo/server` de esa versión exacta.
3. **Comparar el SDK:** diferencias de los `.d.ts` de `@getpaseo/plugin`, `@getpaseo/client` y `@getpaseo/protocol` frente a la última versión verificada. Importan las eliminaciones y los cambios de firma de lo que usa el plugin: hooks (`agent.create.before/after`, `agent.open.before`, `agent.turn.after`), `paseo.agents`, `paseo.workspaces`, `paseo.providers.listUsage`, herramientas de agente, RPC y componentes de cliente.
4. **Contratos:** comprobar los tipos contra el SDK fijado y ejecutar los casos focalizados afectados. Ejecutar la suite completa para cambios transversales o cuando cambie el contrato del adaptador.
5. **Daemon aislado:** usar `poc/e2e/run.mjs` (S1–S8, un daemon por escenario), `poc/e2e/delegation.mjs` (D1–D7) y `poc/e2e/worktree-base.mjs` (base de los worktrees) con las selecciones relevantes. Cada ejecución usa su propio puerto y su propio home y verifica al final que se haya preservado el daemon habitual.
6. **Cliente:** el cliente móvil no se puede automatizar aquí. Se revisan las notas de la versión por cambios en plugins de cliente y se pide al propietario la comprobación visual cuando el cambio la justifique (ver S08-T04).
7. **Registrar:** añadir la versión a `docs/paseo-compatibility.json`, ajustar el rango y dejar la evidencia en `docs/evidence/`.
8. Integrar con Smart Review y actualizar la instalación en vivo (más abajo).

Una versión que falle se anota con la causa en la evidencia y el rango **no** se amplía. Si el fallo es del plugin se corrige y se vuelve a probar; si es de Paseo se informa.

## Instalación en vivo y rollback

- La instalación habitual apunta a un checkout fijo (`zelqio-flow-live`, en HEAD desacoplado). Para actualizar: `git fetch`, `git checkout --detach <sha>` y `paseo plugin reload zelqio-flow`, solo cuando no haya ejecuciones activas (una recarga durante un turno del coordinador pierde las herramientas del plugin hasta 0.17.5).
- **Rollback:** `git checkout --detach <sha anterior>` en el mismo checkout y `paseo plugin reload zelqio-flow`. El SHA anterior queda anotado en la evidencia de cada actualización. El estado local de `~/.zelqio-flow` es compatible hacia atrás (los campos nuevos son opcionales).
- No se reinicia el daemon ni se cambia la versión de Paseo del propietario para esto. Cuando la candidata sube el mínimo de Paseo, el propietario actualiza Paseo primero (ver abajo).

## Qué no se hace

- No se quita el límite superior para «no volver a bloquearse»: un cambio de SDK sin probar puede romper el compositor, el enrutado o la delegación sin aviso.
- No se declara una versión por haberse probado solo parte de lo que usa el plugin.
- No se depende de comportamientos no documentados del cliente móvil; lo que no se pueda probar se registra como limitación.

## Capacidades condicionales

- **Cola de mensajes del agente.** `PaseoAgentHandle.queue.list()` existe en los tipos del SDK desde 0.19 y el host la acepta desde 0.18.2 (`features.agentMessageQueue`); en 0.17.4 el tipo no la expone. Los tipos de desarrollo se fijan en `@getpaseo/plugin` 0.20.2 y el adaptador (`server/paseo-agent-port.ts`) lee la cola solo si el runtime la ofrece. Si falta o el host la rechaza, el resultado es «desconocido» (`null`), nunca «vacía», y el flujo no cambia. Sin esta lectura, un agente inactivo con mensajes pendientes se trata como antes.

- **Base de los worktrees (desde 0.20.0).** Paseo resuelve un nombre de rama sin prefijo primero contra su rama remota (`origin/<nombre>`); `refs/heads/<nombre>` selecciona la rama local. Zelqio crea los worktrees de sus tareas desde el commit exacto del plan (`baseSha` como `baseBranch` y `refName`, que Paseo acepta como ID de commit), así que no depende de la rama remota ni de que la rama local se mueva después; `attach` lo verifica. Con el nombre sin prefijo, un repositorio con commits locales sin publicar bloqueaba cada tarea de escritura con `isolation_unverified`. `poc/e2e/worktree-base.mjs` lo comprueba en un daemon aislado, también tras mover la rama local.

### Actualización pendiente de la instalación habitual (preparada, no aplicada)

La aplica el propietario. Dos pasos en este orden: **Paseo 0.20.3** y después **Zelqio Flow `ba537d1`** (main tras #203, #204, #205 y #206).

Estado leído el 2026-12-09, sin modificar nada: Paseo 0.20.2 con daemon gestionado por la aplicación de escritorio; plugin `zelqio-flow` `running` y habilitado desde `C:\dev\zelqio-flow-live`, en HEAD desacoplado `74febc4` y sin cambios locales. La candidata exige `>=0.20.3 <0.21.0`, así que el plugin no se actualiza antes que Paseo.

**0. Ventana segura** (si algo falla aquí, no seguir):

- Zelqio Flow → Runs → Activas vacío (nada en cola, en ejecución ni esperando cuota) y ninguna entrega Git pendiente.
- `paseo agent ls -g`: ningún agente en ejecución. `paseo permit ls`: sin permisos pendientes. Actualizar Paseo puede interrumpir agentes activos, también los ajenos a Zelqio.

**1. Copia de seguridad y estado de partida** (PowerShell):

```powershell
$backup = "$HOME\zelqio-backup-$(Get-Date -Format yyyyMMdd-HHmm)"
New-Item -ItemType Directory "$backup\state", "$backup\settings" | Out-Null
Copy-Item "$HOME\.zelqio-flow\*" "$backup\state" -Recurse
Copy-Item "$HOME\.paseo\plugin-settings\zelqio-flow*" "$backup\settings" -Recurse
paseo --version
paseo plugin ls zelqio-flow
git -C C:\dev\zelqio-flow-live rev-parse HEAD      # anotar: es el SHA de rollback
git -C C:\dev\zelqio-flow-live status --short      # debe salir vacío
```

**2. Paseo 0.20.3:** en la aplicación de escritorio, Settings → About → **Check** ([documentación de actualizaciones](https://paseo.sh/docs/updates.md)). Después, `paseo daemon status` debe informar `daemonVersion: 0.20.3`. Si sigue en 0.20.2, cerrar y volver a abrir Paseo, sin agentes activos. Si ofreciera una 0.21 o posterior, no instalarla: la candidata la rechaza. Comprobar que `zelqio-flow` sigue `running` (`paseo plugin ls`) antes de continuar.

**3. Zelqio Flow** (repetir la comprobación del paso 0):

```powershell
git -C C:\dev\zelqio-flow-live fetch origin
git -C C:\dev\zelqio-flow-live merge-base --is-ancestor 74febc4 ba537d13de511c657cef50bbe7292cb481560aaf; $LASTEXITCODE   # 0
git -C C:\dev\zelqio-flow-live checkout --detach ba537d13de511c657cef50bbe7292cb481560aaf
paseo plugin reload zelqio-flow
```

No hay dependencias de ejecución nuevas (solo cambia la versión del SDK de desarrollo), así que no hace falta `npm install` ni reinstalar el plugin.

**4. Comprobación posterior**, sin lanzar trabajo:

- `git -C C:\dev\zelqio-flow-live rev-parse HEAD` → `ba537d13de511c657cef50bbe7292cb481560aaf`.
- `paseo plugin ls zelqio-flow` → `running`, habilitado, sin error. Si hay error: `paseo plugin logs zelqio-flow`.
- Zelqio Flow → Runs muestra el botón **New coordination** y el historial anterior. Abrirlo y elegir un proyecto no inicia nada: debe mostrar coordinador previsto, entrega y autorizaciones. Cerrar con Cancelar.

**Recuperación** (misma ventana segura):

- Plugin: `git -C C:\dev\zelqio-flow-live checkout --detach <SHA anotado>` y `paseo plugin reload zelqio-flow`. `74febc4` declara `>=0.20.2 <0.21.0`, así que funciona con Paseo 0.20.3 sin bajar de versión. El formato de los datos no cambia.
- Datos: solo si quedaran dañados, `paseo plugin disable zelqio-flow`, restaurar los archivos de `$backup` y `paseo plugin enable zelqio-flow`. Restaurar descarta lo registrado después de la copia.
- Paseo: la documentación no describe cómo volver a una versión anterior. Si 0.20.3 diera problemas ajenos a Zelqio, se informa antes de intentar nada.

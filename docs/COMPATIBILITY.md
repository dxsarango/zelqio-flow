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
- **Inferior:** la versión verificada más antigua que se sigue soportando (hoy 0.21.0).
- **Superior (exclusivo):** la **siguiente versión menor** a la más reciente verificada. Ejemplo: con 0.18.1 verificada, el rango termina en `<0.19.0`.
- Los parches de una serie menor verificada (por ejemplo 0.18.2) quedan cubiertos por el rango sin prueba previa. Las versiones de Paseo han mantenido el SDK de plugins aditivo dentro de una serie menor (comparación de tipos 0.17.4 → 0.18.1 sin eliminaciones ni cambios de firma en `plugin`, `client` y `protocol`). Esa presunción se comprueba después: `node tools/check-paseo-compat.mjs` lista los parches dentro del rango sin evidencia y deben verificarse con el mismo procedimiento.
- Para una nueva serie se verifica la estable disponible y se prepara el manifiesto como parte del ciclo ordinario de compatibilidad. Si el host actualizado queda fuera del intervalo, la regresión se trata como bloqueo de distribución. Se conserva la instalación y sus datos mientras se valida el candidato.

La fuente de verdad de lo verificado es [`docs/paseo-compatibility.json`](paseo-compatibility.json). La prueba `test/paseo-compatibility.test.ts` falla si el manifiesto declara un rango que la matriz no respalda (límite inferior, límite superior o una serie menor sin ninguna versión verificada).

## Matriz de comprobación

| Entorno | Verificación proporcional |
|---|---|
| Versión mínima soportada (0.21.0) | Contratos públicos usados, instalación y carga, lectura de estado compatible, registro básico de hooks y contribuciones. Repetir al cambiar adaptadores, manifiesto o formato persistido. |
| Última versión estable | Instalación aislada y actualización de un home de prueba con ajustes, historial y sesiones existentes. Verificar un recorrido de Flow y Composer, las capacidades nativas cambiadas y sus fallos, y el reinicio con estado pendiente. |

Reutilizar las sondas ya acreditadas cuando el contrato correspondiente permanezca estable. Añadir casos por capacidad. Un fallo opcional se aísla, con señales como cuota desconocida o control no disponible. Si falta evidencia de autorización, autoridad o seguridad de los datos, se conserva el estado y se bloquea el efecto. Un intervalo admitido por el manifiesto tampoco habilita una función por sí solo.

## Procedimiento ante una versión nueva de Paseo

Siempre en aislamiento: no se actualiza ni se reinicia la instalación habitual del propietario. Cada versión pasa además por la [evolución continua](#evolución-continua-frente-a-paseo).

1. **Detectar:** `node tools/check-paseo-compat.mjs` (lee los metadatos de npm) y las notas oficiales de cada versión posterior a la última verificada (`gh release view vX.Y.Z -R getpaseo/paseo`).
2. **Instalar en el sandbox:** un directorio `v<versión>` con `@getpaseo/cli`, `@getpaseo/plugin` y `@getpaseo/server` de esa versión exacta.
3. **Comparar el SDK y el inventario:** diferencias de los `.d.ts` de `@getpaseo/plugin`, `@getpaseo/client` y `@getpaseo/protocol` frente a la última versión verificada. Importan las eliminaciones y los cambios de firma de lo que usa el plugin: hooks (`agent.create.before/after`, `agent.open.before`, `agent.turn.after`), `paseo.agents`, `paseo.workspaces`, `paseo.providers.listUsage`, herramientas de agente, RPC y componentes de cliente. Cruzar los cambios con [`docs/PASEO-INVENTORY.md`](PASEO-INVENTORY.md) y consultar el código del tag exacto en las filas afectadas.
4. **Contratos:** comprobar los tipos contra el SDK fijado y ejecutar los casos focalizados afectados. Ejecutar la suite completa para cambios transversales o cuando cambie el contrato del adaptador.
5. **Daemon aislado:** usar `poc/e2e/run.mjs` (S1–S8, un daemon por escenario), `poc/e2e/delegation.mjs` (D1–D7) `poc/e2e/worktree-base.mjs` (base de los worktrees), `coordination.mjs`, `recovery.mjs`, `fault.mjs` y `opencode-auto-accept.mjs` con las selecciones relevantes. `upgrade-rollback.mjs` abre el mismo home con la versión anterior, la candidata y otra vez la anterior. Cada ejecución usa su propio puerto y su propio home y verifica al final que se haya preservado el daemon habitual.
6. **Cliente:** el cliente móvil no se puede automatizar aquí. Se revisan las notas de la versión por cambios en plugins de cliente y se pide al propietario la comprobación visual cuando el cambio la justifique (ver S08-T04).
7. **Registrar:** añadir la versión a `docs/paseo-compatibility.json`, ajustar el rango, actualizar las filas afectadas del inventario y su línea de versión evaluada, y dejar la evidencia en `docs/evidence/` y la planificación.
8. Integrar con Smart Review y actualizar la instalación en vivo (más abajo).

Una versión que falle se anota con la causa en la evidencia y el rango **no** se amplía. Si el fallo es del plugin se corrige y se vuelve a probar; si es de Paseo se informa.

## Instalación en vivo y rollback

- La instalación habitual apunta a un checkout fijo (`zelqio-flow-live`, en HEAD desacoplado). Para actualizar: `git fetch`, `git checkout --detach <sha>` y `paseo plugin reload zelqio-flow`, solo cuando no haya ejecuciones activas (una recarga durante un turno del coordinador pierde las herramientas del plugin hasta 0.17.5).
- **Rollback:** `git checkout --detach <sha anterior>` en el mismo checkout y `paseo plugin reload zelqio-flow`. El SHA anterior queda anotado en la evidencia de cada actualización. El estado local de `~/.zelqio-flow` es compatible hacia atrás (los campos nuevos son opcionales). Volver además a una versión anterior de Paseo afecta a los datos del daemon: ver [Rollback de Paseo](#rollback-de-paseo).
- No se reinicia el daemon ni se cambia la versión de Paseo del propietario para esto. Cuando la candidata sube el mínimo de Paseo, el propietario actualiza Paseo primero (ver abajo).

## Rollback de Paseo

El daemon anterior lee sus propios registros con esquemas estrictos. Desde 0.21.0, un agente guardado con una política de herramientas nueva (`config.toolPolicy` con `unmatched`, `denyMessage` o herramientas nativas) no se carga en 0.20.3: el archivo sigue en disco y el agente desaparece de la lista. Zelqio no escribe esos campos, pero otros caminos del daemon pueden hacerlo. Antes de actualizar Paseo se copia su estado con el daemon detenido, y volver atrás significa restaurar la versión de Paseo, el commit anterior del plugin y, si algún agente falta, esa copia.

## Evolución continua frente a Paseo

Zelqio Flow revisa qué ofrece Paseo en cada versión, además de comprobar que sigue funcionando. La fuente de verdad versionada es [`docs/PASEO-INVENTORY.md`](PASEO-INVENTORY.md): una fila por funcionalidad con su implementación, la capacidad nativa relacionada, clasificación, validación, prioridad y acción. Engram solo ayuda a recordarlo.

- **Clasificación:** Nativa, Extendida, Propia, Candidata a modernización, Dependencia upstream u Obsoleta/sustituible.
- **Alcance:** la primera revisión (0.21.0) fue integral. Las siguientes revisan solo las filas que toca la versión nueva. Una auditoría completa necesita un motivo técnico.
- **Sustituir una implementación propia** exige comprobar equivalencia en seguridad, comportamiento efectivo, persistencia, recuperación, permisos, compatibilidad y experiencia de uso. Una coincidencia superficial no basta, y ninguna garantía se retira para reducir código. El código sustituido se elimina después de verificar su reemplazo.
- **Prioridad:** seguridad y compatibilidad, fiabilidad, autonomía, capacidades nativas, reducir complejidad, mantenimiento, experiencia de uso y funciones nuevas.
- **Cambios acotados:** el PR de compatibilidad lleva lo necesario para funcionar con la versión nueva. Cada modernización va en su propio PR, y la revisión no detiene el resto del desarrollo.
- **Límites:** los diseños definitivos y las ampliaciones de permisos requieren aprobación del propietario. Se distinguen siempre investigación, implementación, prueba aislada y validación real.
- **Cómo se ejecuta:** con la planificación y la coordinación existentes. Una revisión puede encargarse a Zelqio Flow cuando sus tareas son de lectura y comparación, sin infraestructura ni consumo adicionales.

## Qué no se hace

- No se quita el límite superior para «no volver a bloquearse»: un cambio de SDK sin probar puede romper el compositor, el enrutado o la delegación sin aviso.
- No se declara una versión por haberse probado solo parte de lo que usa el plugin.
- No se depende de comportamientos no documentados del cliente móvil; lo que no se pueda probar se registra como limitación.

## Capacidades condicionales

- **Cola de mensajes del agente.** `PaseoAgentHandle.queue.list()` existe en los tipos del SDK desde 0.19 y el host la acepta desde 0.18.2 (`features.agentMessageQueue`); en 0.17.4 el tipo no la expone. Los tipos de desarrollo se fijan en `@getpaseo/plugin` 0.21.1 y el adaptador (`server/paseo-agent-port.ts`) lee la cola solo si el runtime la ofrece. Si falta o el host la rechaza, el resultado es «desconocido» (`null`), nunca «vacía», y el flujo no cambia. Sin esta lectura, un agente inactivo con mensajes pendientes se trata como antes.

- **Base de los worktrees (desde 0.20.0).** Paseo resuelve un nombre de rama sin prefijo primero contra su rama remota (`origin/<nombre>`); `refs/heads/<nombre>` selecciona la rama local. Zelqio crea los worktrees de sus tareas desde el commit exacto del plan (`baseSha` como `baseBranch` y `refName`, que Paseo acepta como ID de commit), así que no depende de la rama remota ni de que la rama local se mueva después; `attach` lo verifica. Con el nombre sin prefijo, un repositorio con commits locales sin publicar bloqueaba cada tarea de escritura con `isolation_unverified`. `poc/e2e/worktree-base.mjs` lo comprueba en un daemon aislado, también tras mover la rama local.

### Actualización pendiente de la instalación habitual (preparada, no aplicada)

La aplica el propietario: **Paseo 0.21.1** y el commit de `main` `c9a96aa8a2ecc9687846fdcf6952f1c0c352aabd` (último cambio de código, con la migración a 0.21, #226 y #224). Los commits posteriores que solo cambien documentación no alteran el plugin. Sustituye a cualquier instrucción anterior. Hasta entonces, no aceptar la actualización de Paseo Desktop: el plugin instalado declara `<0.21.0` y dejaría de cargar.

**0. Ventana segura** (si algo falla, no seguir; repetirla antes de una vuelta atrás): Runs → Activas vacío y ninguna entrega Git pendiente; `paseo agent ls -g --background` sin agentes en ejecución ni inicializando; en la aplicación, ningún agente esperando comandos en segundo plano, vigilancias de PR u otros agentes; `paseo permit ls` sin permisos pendientes.

**1. Copia, con el daemon detenido.** Cerrar Paseo Desktop, detener el daemon y comprobar que está detenido antes de copiar (PowerShell):

```powershell
paseo daemon stop
paseo daemon status                                  # debe figurar detenido
$backup = "$HOME\zelqio-backup-$(Get-Date -Format yyyyMMdd-HHmm)"
New-Item -ItemType Directory "$backup\zelqio", "$backup\paseo" | Out-Null
Copy-Item "$HOME\.zelqio-flow*" "$backup\zelqio" -Recurse
Get-ChildItem "$HOME\.paseo" -Force -Exclude worktrees | Copy-Item -Destination "$backup\paseo" -Recurse
git -C C:\dev\zelqio-flow-live rev-parse HEAD      # anotar: es el commit de vuelta
git -C C:\dev\zelqio-flow-live status --short      # debe salir vacío
```

**2. Actualizar Paseo** a 0.21.1 desde Paseo Desktop.

**3. Actualizar el plugin:**

```powershell
git -C C:\dev\zelqio-flow-live fetch origin
git -C C:\dev\zelqio-flow-live checkout --detach c9a96aa8a2ecc9687846fdcf6952f1c0c352aabd
git -C C:\dev\zelqio-flow-live rev-parse HEAD      # debe mostrar ese commit
paseo plugin reload zelqio-flow
```

No desinstalar el plugin para actualizarlo: `paseo plugin remove` borra sus ajustes.

**4. Comprobar**, sin lanzar trabajo: `paseo daemon status` muestra 0.21.1; `paseo plugin ls zelqio-flow` → `running`; Runs conserva el historial; los agentes anteriores siguen en sus workspaces.

**Vuelta atrás:** repetir la ventana segura, cerrar Paseo Desktop, `paseo daemon stop` y comprobar con `paseo daemon status`; instalar Paseo 0.20.3 y `git -C C:\dev\zelqio-flow-live checkout --detach <commit anotado>`; arrancar Paseo Desktop (o `paseo daemon start`), comprobar con `paseo daemon status` que es 0.20.3 y entonces `paseo plugin reload zelqio-flow`. Si falta algún agente, detener de nuevo el daemon y restaurar la copia de `.paseo`.

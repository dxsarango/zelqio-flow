# S11-T10 · Autonomía de permisos de workers OpenCode sobre Paseo 0.21.1

Fecha: 2026-12-11. Estado: **investigado y validado en aislamiento; propuesta pendiente de aprobación del propietario**. Nada de lo descrito amplía permisos, y no se ha modificado la configuración de OpenCode, de Paseo ni la instalación habitual. Continúa [S11-T10-opencode-permissions.md](S11-T10-opencode-permissions.md).

## Problema, medido

En el segundo ciclo real ([evidencia](S11-T10-second-real-cycle-2026-12-11.md)), `impl-1` esperó **≈ 113 de sus 122 minutos** autorizaciones de tres comandos de shell: dos `rg` (no está instalado: fallaron después) y un `Test-Path node_modules`. Las tres operaciones tienen sustituto nativo (`grep`, `glob`, `list`). La instrucción de preferir esas herramientas (#219) no bastó con DeepSeek V4.1 Flash Free. `auto_accept: false` (#223) funcionó: nada se aprobó solo.

## Qué llega a Paseo y qué se decide dentro de OpenCode

Fuentes: Paseo v0.21.0 (`agent/tool-policy.ts`, `providers/opencode/options.ts`, `opencode-agent.ts`), SDK 0.21.1 y la sonda `poc/e2e/permission-policy.mjs`.

- OpenCode evalúa su conjunto de reglas (agente + sesión, gana la última que coincide). Solo las solicitudes que resultan `ask` llegan a Paseo, con el nombre de la herramienta (`bash`) y el comando en `input` y `detail`. Un `allow` o un `deny` se resuelve dentro del proveedor y Paseo no lo ve.
- `ToolPolicy` actúa **solo sobre lo que llega a Paseo** y no es un sandbox. Sus campos son `preapproved` (herramientas por nombre, o por servidor y herramienta MCP), `unmatched` (`ask` o `deny`) y `denyMessage`. Un nombre de herramienta simple coincide con **todas** las solicitudes de esa herramienta: no hay argumentos, rutas ni rol.
- La política de un padre sin persona que responda (`unmatched: deny`) se hereda al hijo. Las aprobaciones no se heredan.
- Los permisos de sesión de OpenCode se envían como opción del agente (`options.permission`). Paseo los añade **después** de las reglas del propietario.

## Resultados de la sonda (daemon 0.21.1 aislado, OpenCode 1.19.6 real, modelo simulado)

El propietario simulado: shell en `ask` y `echo denied*` en `deny`. Todos los casos con `auto_accept: false`.

| Caso | Resultado |
|---|---|
| Comando no listado | Espera una persona (1 solicitud, nombre `bash`) |
| Sesión `allow` con el comando exacto | Se ejecuta sin preguntar |
| Mismo `allow`, otro comando | Sigue preguntando |
| Sesión `allow` con comodín (`echo ran*`) y argumentos nuevos | Se ejecuta: el comodín cubre cualquier argumento |
| Comodín y comando encadenado (`echo ran; echo second`) | Pregunta: cada parte se evalúa por separado |
| Comodín y subexpresión (`echo ran $(echo injected)`) | Pregunta, en este entorno |
| Sesión `allow` sobre un comando que el propietario deniega | **Se ejecuta: el `allow` de sesión anula el `deny` del propietario** |
| `ToolPolicy` con `bash` preaprobado, comando preguntado | Se ejecuta: aprueba todo el shell que OpenCode pregunta |
| `ToolPolicy` con `bash` preaprobado, comando que el propietario deniega | Sigue denegado: la política no ve lo que OpenCode resuelve |
| `ToolPolicy` con `unmatched: deny` | Rechazo inmediato con el mensaje indicado. Convierte la necesidad en fallo |
| Sesión `deny` de `rg *` y `Test-Path *`, comando `rg foo` | Rechazo inmediato, sin esperar a nadie |
| Mismas reglas, comando `echo ran` | Sigue preguntando |
| Mismas reglas, cadena `echo ran; rg foo` | Rechazada entera |
| Una persona responde `allow` o `deny` a la solicitud pendiente | La solicitud sigue viva y el worker continúa con ese resultado |

## Respuestas

| Pregunta | Respuesta |
|---|---|
| ¿Qué herramientas admiten autorizaciones específicas? | OpenCode: cualquier permiso por nombre y patrón (`bash`, `edit`, `external_directory`, herramientas MCP). `ToolPolicy`: por nombre de herramienta o por servidor y herramienta MCP. Claude traduce lo preaprobado a `allowedTools`. Codex solo aplica las aprobaciones MCP |
| ¿Se acota por rol? | Sí: Zelqio decide las opciones al crear cada agente, así que puede diferenciar por rol |
| ¿Por operación? | Sí, por nombre de herramienta |
| ¿Por recurso o argumentos? | Solo con patrones de texto sobre el comando completo. Un comando literal es exacto. Un comodín cubre cualquier argumento: `rg *` incluye `rg --pre <programa>` |
| ¿Qué no se puede expresar de forma segura? | Confinar rutas de comandos de lectura (`rg`, `Select-String`, `Get-ChildItem` no pasan por `external_directory`), restringir argumentos de `npx`/`npm` (un `--config` ejecuta código) y distinguir una invocación de otra con el mismo texto |
| ¿Precedencia? | Propietario → agente → opciones de sesión de Paseo, gana la última. `ToolPolicy` queda por encima solo de lo que OpenCode pregunta |
| ¿Una preaprobación anula denegaciones? | Un `allow` de sesión **sí** (probado). Una preaprobación de `ToolPolicy` **no** |
| ¿Cómo afecta Auto Accept? | `auto_accept: true` aprueba todo lo preguntado; se mantiene `false` en los workers. Un `deny` de sesión sigue valiendo con Auto Accept porque OpenCode lo resuelve antes |
| ¿Sustituyen las herramientas nativas al shell observado? | Sí para búsqueda, listado y existencia de ficheros (`grep`, `glob`, `list`, `read`). No para `npm`, pruebas ni `git` |
| Otros proveedores | Codex decide por su propio modo (auto-review) y solo recibe aprobaciones MCP por política. Claude usa `allowedTools`. Junie y los proveedores ACP declaran `permission.tool_policy`. La sonda cubre solo OpenCode; los demás no se comprobaron aquí |
| Sin persona conectada | La solicitud queda pendiente en el daemon el tiempo que haga falta (99 min en la corrida real) y el worker sigue al responder |

## Propuesta para el propietario

Orden de preferencia. Ninguna concede permisos generales de terminal, y la primera no cambia ningún permiso.

1. **Medir y mostrar la espera (implementable ya, sin cambio de permisos).** El SDK ofrece los eventos `agent.permission.before` y `agent.permission.after` (solo observación, no esperan). Zelqio los usará para registrar inicio y fin de cada espera por run, separarla del procesamiento efectivo y mostrarla en Runs («esperando tu aprobación desde hace N min: `bash`, comando abreviado y sin datos sensibles»). Sustituye el sondeo de `pendingPermissions`.
2. **Reglas de sesión `deny` para el shell que duplica herramientas nativas (necesita tu aprobación).** En workers de implementación, documentación y revisión, denegar `rg *`, `grep *`, `Select-String *`, `findstr *`, `Test-Path *` y `Get-ChildItem *`. Efecto: el worker recibe un rechazo inmediato y usa `grep`, `glob` o `list`, en lugar de esperar horas. **Reduce permisos y no anula ninguno del propietario**, pero también bloquea un `allow` propio que cubriera esos comandos. El rol de pruebas queda fuera porque filtra la salida de `npm run check`. La denegación es una orientación, no un sandbox: otros comandos de shell siguen preguntando.
3. **Nada más sin tu decisión.** No se recomienda: preaprobar `bash` (equivale a Auto Accept para el shell), `unmatched: deny` general (convierte `npm ci`, pruebas o `git` legítimos en fallos) ni un `allow` de sesión con comodín (anula tus `deny` y cubre cualquier argumento).

Operaciones que seguirán requiriendo intervención: shell no cubierto por tu configuración, red, escritura fuera del worktree y cualquier comando no previsto.

## No verificado

Que otros modelos usen las herramientas nativas tras un rechazo, la precedencia de Junie, Claude y Codex con reglas de sesión, y el comportamiento de `$(…)` en PowerShell (la sonda corre con el shell que OpenCode elige en el entorno aislado).

## Política experimental implementada (autorizada el 2026-12-12, desactivada por defecto)

El propietario autorizó implementar y probar en aislamiento la reducción de permisos. **No está activada en ninguna instalación**: su activación depende de una validación real controlada que inicie el propietario.

**Alcance.** Solo workers delegados del proveedor integrado `opencode` con capacidad `implement`, `docs` o `review`. No afecta a la ejecución raíz, a conversaciones, a QA (`test`), a `architecture`/`ui`, a ejecuciones locales ni a otros proveedores. `auto_accept: false` se conserva. Solo se añaden reglas `deny`; no hay `allow`, ni `unmatched: deny`, ni intervención en el motor de permisos.

**Activación.** Fichero `experiments.json` en el estado del plugin (`~/.zelqio-flow`) con `{"opencodeShellDeny": true}`. Ausente, ilegible o distinto de `true`: apagado. La versión anterior del plugin ignora el fichero, así que la vuelta atrás no necesita nada.

**Configuración del propietario.** Antes de crear el worker, Zelqio lee `providers.opencode` de la configuración del daemon. Paseo fusiona las opciones de la creación sobre las configuradas: objetos clave a clave, y cualquier otro valor se sustituye. La sonda lo confirmó: con `permission.bash: "deny"` configurado, enviar el objeto **sustituye esa denegación** y el comando vuelve a preguntar. Por eso, si la configuración no se puede leer o alguno de `options`, `permission` o `permission.bash` no es un objeto, Zelqio no añade nada y lo anota en el historial del run. Si ya definió alguno de los patrones, tampoco se añade nada.

## Sustitución por herramientas nativas, comando a comando

OpenCode 1.19.6 ofrece al modelo `bash`, `edit`, `glob`, `grep`, `read`, `write`, `task`, `todowrite`, `webfetch`, `question` y `skill`. **No hay herramienta `list`**: `read` sobre un directorio lista sus entradas.

| Comando | Uso habitual | Sustituto | Lo que no cubre |
|---|---|---|---|
| `rg` | Buscar texto, listar ficheros (`--files`) | `grep`, `glob` | Opciones avanzadas (multilínea, recuentos, tipos), PCRE |
| `grep` | Buscar, o filtrar la salida de otro comando | `grep` | **Filtrar una salida por tubería**: se rechaza el comando entero y hay que ejecutarlo sin filtro |
| `Select-String` | Buscar y filtrar en PowerShell | `grep` | Igual que arriba; objetos de PowerShell |
| `findstr` | Buscar y filtrar en cmd | `grep` | Igual que arriba |
| `Test-Path` | Comprobar si algo existe, a veces dentro de `if` | `glob`, `read` | **Condiciones compuestas** (`if (Test-Path x) { … }`), tipos de entrada |
| `Get-ChildItem` | Listar y recorrer directorios | `glob`, `read` | Tamaño, fechas, atributos ocultos y otros proveedores de PowerShell (`Env:`, `HKCU:`) |

## Resultados en aislamiento

| Caso | Resultado |
|---|---|
| Los seis comandos con argumentos | Rechazo inmediato, sin solicitud pendiente |
| `rg` y `Get-ChildItem` sin argumentos | Rechazo |
| `get-childitem`, `select-string` (minúsculas) | Rechazo |
| `echo ran \| Select-String ran`, `if (Test-Path a.txt) { … }`, `echo ran; rg foo` | Rechazo del comando entero |
| Alias `sls`, `gci`, `ls`, `dir` | **Siguen preguntando** (no se listan: pueden volver a causar esperas) |
| `git grep`, `npm run check` | Siguen preguntando, como antes |
| Mensaje al modelo | «The user has specified a rule which prevents you…» seguido de las reglas, con los patrones denegados. Zelqio añade al encargo qué comandos se rechazan, qué herramienta usar y que no reintente |
| Camino real del plugin (leer configuración → crear por el puerto) | Rechazo inmediato; el resto sigue preguntando |
| `permission.bash: "deny"` configurado | No se añade nada: la denegación se conserva |

## Limitaciones de la política experimental

- **No validado con un modelo real:** reintentos repetidos, abandono del encargo y calidad de la sustitución solo pueden medirse en una coordinación real. Las notas de espera (#233) y la nota «experiment: …» del historial permiten comparar antes y después.
- Los patrones son texto: un alias o una ruta al ejecutable evita la regla, y entonces el comando pregunta como hoy. No es un sandbox.
- Un `allow` del propietario definido en `opencode.json` sobre estos comandos queda anulado para estos workers (reducción). Zelqio no lee ese fichero.
- **Garantía que este mecanismo no puede dar (revisión independiente, bloqueante para fusionar):** una denegación que el propietario configure **como texto** en las opciones de Paseo (`permission.bash: "deny"`) puede quedar sustituida por el objeto del experimento si la configura después de que Zelqio la leyera: entre la lectura y la creación, o al reabrirse un worker experimental ya creado. Apagar el experimento no retira las opciones guardadas en esos agentes. `options.permission` no permite añadir reglas sin poder sustituir. Requiere decisión del propietario: aceptar ese riesgo residual (solo afecta a quien endurezca las opciones de OpenCode **en Paseo** mientras existan workers experimentales) o descartar el experimento hasta que Paseo permita añadir denegaciones.
- La decisión de cada intento se anota en el historial antes de crear el agente, de modo que un reintento repite la misma petición. Si entretanto la configuración se vuelve incompatible, no se envía y el run queda para una persona.
- Si el propietario ya definió alguno de los seis patrones en Paseo, no se añade ninguno.

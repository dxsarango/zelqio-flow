# S11-T10: permisos de workers OpenCode

Fecha: 2026-12-10. Estado: **A y B aplicados; B autorizado por el propietario**. Nada de lo descrito amplía permisos, y no se ha modificado la configuración de OpenCode ni de Paseo.

## Problema observado

En la primera coordinación con entrega, un worker OpenCode (Build, Auto Accept desactivado) esperó horas por aprobaciones de búsquedas rutinarias hechas por shell (`rg`, `Select-String`).

## Qué se comprobó

Fuentes: `opencode debug agent build` (OpenCode 1.19.6), el bloque `permission` de la configuración global, el código de Paseo 0.20.3 instalado y el código público de OpenCode en la etiqueta `v1.19.6`. No se ejecutó ningún modelo.

- **La política efectiva ya permite buscar y leer sin aprobación**, con las herramientas nativas: `read` (con `.env` denegado), `glob`, `grep` y `list`. `edit` está permitido, los directorios externos denegados, y el shell pide aprobación salvo unos comandos `git` de lectura y de `npm`/`npx`. `git push`, borrados y `sudo` están denegados.
- Zelqio crea el worker sin opciones de permisos propias: rige la configuración del propietario.
- **Precedencia:** OpenCode evalúa `reglas del agente` + `reglas de la sesión` y gana la última que coincide (`permission/index.ts`, `session/tools.ts`). Paseo escribe `providerOptions.permission` como reglas de sesión. **Un `allow` por agente anula un `deny` del propietario que coincida.**
- **Comandos compuestos:** cada comando de una tubería o cadena se evalúa por separado (`tool/shell.ts`). Encadenar no hereda el permiso del primero.
- **Directorios externos en shell:** solo se comprueban para comandos de archivo (`cd`, `rm`, `cp`, `mv`, `mkdir`, `cat`, `Get-Content`, `Set-Content`, `Copy-Item` y similares). `rg`, `Select-String`, `findstr`, `Get-ChildItem` o `git` **no** se comprueban.
- **Los patrones son texto con comodines:** `rg *` incluye `rg --pre <programa>`, que ejecuta un programa. `git log*` también coincide con una redirección a un archivo (`git log > ruta`); esto ya ocurre con las reglas actuales del propietario.
- **Auto Accept en agentes creados por el plugin** (corregido tras validarlo; la versión inicial de este documento decía que se heredaba de un padre desatendido): Paseo 0.20.3 resuelve esas creaciones sin padre, así que **no heredan**. Sí reciben las opciones que el propietario configure en Paseo (`agents.providers.opencode.options`), Auto Accept incluido; el valor de la creación tiene prioridad. La herencia desde un padre solo ocurre al crear agentes con la herramienta `create_agent` de otro agente.

Un worktree no es un aislamiento del sistema operativo: un comando permitido actúa con la cuenta del usuario.

## Propuesta por operación

| Operación | Hoy | Propuesta |
|---|---|---|
| Leer, listar, buscar con herramientas nativas | permitido | Conservar. Pedir al worker que las use (cambio A) |
| Editar en su worktree | permitido | Conservar |
| `git status/diff/log/show`, `npm test/run`, `npx tsc/eslint/vitest/jest` | permitido por el propietario | Conservar; no añadir comandos |
| `rg`, `Select-String`, `Get-ChildItem` por shell | pide aprobación | **Seguir pidiendo.** No se pueden acotar argumentos ni rutas |
| Red (`webfetch`, `websearch`, `curl`) | pide aprobación | Conservar |
| Publicación Git, borrados, `sudo` | denegado | Conservar |
| Fuera del worktree | denegado (con la limitación de arriba) | Conservar |

Los revisores y QA no reciben permisos distintos de los anteriores.

## Cambios propuestos

- **A. No amplía permisos (aplicado en #219, `04ad593`):** en el encargo de un worker OpenCode, indicar que lea y busque con `read`, `glob` y `grep` en lugar de comandos de shell, porque estos pueden quedar esperando a una persona. Es una instrucción, no una garantía.
- **B. Reduce permisos (aplicado con autorización del propietario):** Zelqio crea sus workers OpenCode con `auto_accept: false` explícito cuando usan el proveedor integrado `opencode`. El plugin solo puede enviar `false`. No se aplica a una coordinadora (pedida como tal, con tareas delegadas o conversación adoptada): la autorización fue para workers. **Rige al crear el agente:** quien use Paseo puede activar Auto Accept después en esa conversación. **Límite:** un proveedor personalizado que extienda OpenCode con otro identificador no queda cubierto, porque el SDK del plugin no informa de qué proveedor extiende (solo la configuración del daemon, que incluye claves). El propietario no tiene hoy ninguno.
- **C. Ampliaciones (`allow` de shell por agente): no se recomiendan.** Anularían `deny` suyos que coincidan, no protegen rutas externas y no restringen argumentos.

## Si la política efectiva se desconoce

Zelqio no lee la configuración de OpenCode. Ante la duda no añade reglas: el worker conserva el comportamiento del proveedor y el propietario aprueba cada petición.

## Validación de B

`poc/e2e/opencode-auto-accept.mjs`: daemon Paseo 0.20.3 y OpenCode 1.19.6 aislados, con un modelo local simulado (sin consumo) y el adaptador real del plugin. Resultado: PASS. Comprueba cómo trata Paseo la opción; qué lanzamientos la envían lo cubren las pruebas unitarias.

| Caso | Resultado |
|---|---|
| Hijo de un padre desatendido, sin opción ni valor configurado | espera aprobación |
| Valor configurado `auto_accept: true`, sin la opción | ejecuta sin preguntar |
| Mismo valor, con `auto_accept: false` | espera aprobación |
| Comando denegado por una regla | la regla lo rechaza |

El propietario no tiene hoy ese valor configurado (se leyó solo esa clave), así que B no cambia nada visible: protege si se configura.

## Lo que B no resuelve

B impide la aceptación automática. **No reduce las solicitudes humanas rutinarias**, que sigue siendo un objetivo pendiente: depende de que el modelo use las herramientas nativas (A) y no hay una ampliación de permisos recomendada.

## No verificable hoy

Que un modelo real siga la instrucción A; el comportamiento con configuraciones por proyecto de otros repositorios; y la precedencia de `allow` por agente (se dedujo del código).

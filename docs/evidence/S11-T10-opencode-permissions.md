# S11-T10: permisos de workers OpenCode (propuesta, sin aplicar)

Fecha: 2026-12-10. Estado: **pendiente de decisión del propietario**. Nada de lo descrito amplía permisos, y no se ha modificado la configuración de OpenCode ni de Paseo.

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
- **Auto Accept heredado:** Paseo activa Auto Accept en un hijo OpenCode si se crea como desatendido o su padre lo es (`resolveOpenCodeCreateConfig`), salvo que se indique `auto_accept: false`. No se observó en la corrida real (el worker sí pidió aprobación).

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
- **B. Reduce permisos; requiere su decisión porque cambia el comportamiento:** que Zelqio cree sus workers OpenCode con `auto_accept: false` explícito, para que un coordinador desatendido no lo active en ellos. El cliente de Paseo 0.20.3 admite `providerOptions`; habría que validarlo antes en un daemon aislado.
- **C. Ampliaciones (`allow` de shell por agente): no se recomiendan.** Anularían `deny` suyos que coincidan, no protegen rutas externas y no restringen argumentos.

## Si la política efectiva se desconoce

Zelqio no lee la configuración de OpenCode. Ante la duda no añade reglas: el worker conserva el comportamiento del proveedor y el propietario aprueba cada petición.

## No verificable hoy

Que un modelo siga la instrucción A; el comportamiento con configuraciones por proyecto de otros repositorios; y la evaluación real de las reglas con un worker en ejecución (se dedujo del código).

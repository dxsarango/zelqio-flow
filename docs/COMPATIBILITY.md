# Compatibilidad con Paseo

Zelqio Flow declara en `paseo-plugin.json` el rango de versiones de Paseo con el que funciona. El daemon y los clientes (iOS, escritorio, web) rechazan un plugin cuyo rango no incluye su versión: el plugin aparece como fallido. Esta política evita dos errores: declarar versiones sin haberlas probado y bloquear el plugin cada vez que Paseo publica una versión.

## Qué se declara

- El rango tiene la forma `>=A.B.C <D.E.F`.
- **Inferior:** la versión verificada más antigua que se sigue soportando.
- **Superior (exclusivo):** la **siguiente versión menor** a la más reciente verificada. Ejemplo: con 0.18.1 verificada, el rango termina en `<0.19.0`.
- Los parches de una serie menor verificada (por ejemplo 0.18.2) quedan cubiertos por el rango sin prueba previa. Las versiones de Paseo han mantenido el SDK de plugins aditivo dentro de una serie menor (comparación de tipos 0.17.4 → 0.18.1 sin eliminaciones ni cambios de firma en `plugin`, `client` y `protocol`). Esa presunción se comprueba después: `node tools/check-paseo-compat.mjs` lista los parches dentro del rango sin evidencia y deben verificarse con el mismo procedimiento.
- Una **serie menor nueva** (0.19, 1.0) **no** se declara hasta completar el procedimiento. Mientras tanto el plugin aparece como fallido en esa versión, a propósito.

La fuente de verdad de lo verificado es [`docs/paseo-compatibility.json`](paseo-compatibility.json). La prueba `test/paseo-compatibility.test.ts` falla si el manifiesto declara un rango que la matriz no respalda (límite inferior, límite superior o una serie menor sin ninguna versión verificada).

## Procedimiento ante una versión nueva de Paseo

Siempre en aislamiento: no se actualiza ni se reinicia la instalación habitual del propietario.

1. **Detectar:** `node tools/check-paseo-compat.mjs` (lee los metadatos de npm) y las notas de la versión oficial (`gh release view vX.Y.Z -R getpaseo/paseo`).
2. **Instalar en el sandbox:** un directorio `v<versión>` con `@getpaseo/cli`, `@getpaseo/plugin` y `@getpaseo/server` de esa versión exacta.
3. **Comparar el SDK:** diferencias de los `.d.ts` de `@getpaseo/plugin`, `@getpaseo/client` y `@getpaseo/protocol` frente a la última versión verificada. Importan las eliminaciones y los cambios de firma de lo que usa el plugin: hooks (`agent.create.before/after`, `agent.open.before`, `agent.turn.after`), `paseo.agents`, `paseo.workspaces`, `paseo.providers.listUsage`, herramientas de agente, RPC y componentes de cliente.
4. **Tipos, lint y pruebas contra ese SDK:** instalar `@getpaseo/plugin@<versión>` sin guardar y ejecutar `npm run check`.
5. **Daemon aislado:** `node poc/e2e/run.mjs <sandbox> <run-id> <git.exe> <versión>` (S1–S8: creación, reasignación, espera y reanudación, Automatic nativo, reinicio, takeover) y `node poc/e2e/delegation.mjs … <versión>` (D1–D7). Cada ejecución usa su propio puerto y su propio home, y verifica al final que el daemon habitual no se tocó.
6. **Cliente:** el cliente móvil no se puede automatizar aquí. Se revisan las notas de la versión por cambios en plugins de cliente y se pide al propietario la comprobación visual cuando el cambio la justifique (ver S08-T04).
7. **Registrar:** añadir la versión a `docs/paseo-compatibility.json`, ajustar el rango y dejar la evidencia en `docs/evidence/`.
8. Integrar con Smart Review y actualizar la instalación en vivo (más abajo).

Una versión que falle se anota con la causa en la evidencia y el rango **no** se amplía. Si el fallo es del plugin se corrige y se vuelve a probar; si es de Paseo se informa.

## Instalación en vivo y rollback

- La instalación habitual apunta a un checkout fijo (`zelqio-flow-live`, en HEAD desacoplado). Para actualizar: `git fetch`, `git checkout --detach <sha>` y `paseo plugin reload zelqio-flow`, solo cuando no haya ejecuciones activas (una recarga durante un turno del coordinador pierde las herramientas del plugin hasta 0.17.5).
- **Rollback:** `git checkout --detach <sha anterior>` en el mismo checkout y `paseo plugin reload zelqio-flow`. El SHA anterior queda anotado en la evidencia de cada actualización. El estado local de `~/.zelqio-flow` es compatible hacia atrás (los campos nuevos son opcionales).
- No se reinicia el daemon ni se cambia la versión de Paseo del propietario para esto.

## Qué no se hace

- No se quita el límite superior para «no volver a bloquearse»: un cambio de SDK sin probar puede romper el compositor, el enrutado o la delegación sin aviso.
- No se declara una versión por haberse probado solo parte de lo que usa el plugin.
- No se depende de comportamientos no documentados del cliente móvil; lo que no se pueda probar se registra como limitación.

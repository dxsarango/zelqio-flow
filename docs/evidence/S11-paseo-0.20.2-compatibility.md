# Compatibilidad con Paseo 0.20.2 (nueva base)

Estado: candidato. El daemon habitual del propietario no se ha actualizado.

## Cambios del SDK (0.19.3 → 0.20.2)

Comparación de los `.d.ts` publicados de `@getpaseo/plugin`, `@getpaseo/client` y `@getpaseo/protocol`. Los cambios son aditivos: no se eliminan exportaciones ni cambian firmas de lo que usa el plugin (hooks de agente, `paseo.agents`, `paseo.workspaces`, `paseo.providers.listUsage`, herramientas de agente, RPC y componentes de cliente). `tsc`, `eslint` y la suite completa pasan con el SDK 0.20.2 fijado.

### Novedades del cliente de plugins

- **`addComposerPillItem` y `<ComposerPill>`:**
  - una pill encima del Composer de cada pestaña de agente visible;
  - el componente y su popover reciben `workspaceId` y `agentId`.
- **`<AgentChat>`:** la conversación de un agente embebida en una superficie del plugin, con su Composer o sin él.
- **`<HtmlFrame>`:** HTML aislado con CSP propia.
- **Acciones y atajos de teclado:**
  - `addAction` y `addKeybinding`, con `useActionScope` y `useActionHandler`;
  - el usuario puede cambiar los atajos en Ajustes; Paseo avisa de colisiones;
  - el Command Center puede mostrar filas de acciones.
- **Paneles:** `params` validados con Zod, `identity` para reutilizar pestañas, `tab.setTitle`, `openScreen` y `minWidth`.

### Servidor y protocolo

- **Modos de proveedor:** cada modo puede declarar `permissionTier` (`planning` < `safe` < `moderate` < `dangerous`) e `isUnattended`. El nivel lo declara el proveedor. En 0.20.2 Paseo solo lo usa para impedir que un agente, mediante sus herramientas MCP, se cambie a sí mismo a un modo más permisivo (`assertSelfWithinCeiling`).
- **Uso:** una fuente de uso puede entregar su informe ya durante el descubrimiento. Se añade `isWrapperLaunch`.
- **Checkout:** el estado de un checkout añade `defaultBaseRef` y `baseRefBranch`.
- **Daemon:** contraseña configurable en caliente (`DaemonHelloRejectedError`) y compresión de tramas.

### Herramientas de agente sin cambios

`AgentToolContext` sigue siendo `{agent, paseo, signal}`: ninguna llamada a una herramienta lleva identidad de turno ni de invocación. La limitación B1 de Automatic persiste; su propuesta upstream sigue su propio seguimiento (C01).

## Cambios de comportamiento del daemon que afectan a Zelqio

Fuente: notas de 0.20.0, 0.20.1 y 0.20.2 (`gh release view v0.20.x -R getpaseo/paseo`), contrastadas con sondas en un daemon aislado.

### Base de los worktrees (#12128): corregido en Zelqio

En 0.20.x, `branch-off` con `baseBranch: "main"` corta el worktree desde `origin/main` aunque la base sea explícita. `refs/heads/main` corta desde la rama local. Un ID de commit completo se acepta como base cuando ninguna rama tiene ese nombre (`resolveBaseRefInput`, `rev-parse --verify <id>^{commit}`).

Medición con `poc/e2e/worktree-base.mjs`, en un repositorio cuya `main` local va un commit por delante de `origin/main` y viceversa:

| Versión | `main` | sin base | `refs/heads/main` |
|---|---|---|---|
| 0.19.3 | local | local | — |
| 0.20.2 | **remota** | remota | local |

- **Efecto sin corrección:** el plan de Zelqio fija como base la rama local en `baseSha`, y `attach` exige que el worktree empiece exactamente ahí. Con commits locales sin publicar, cada tarea de escritura se habría bloqueado con `isolation_unverified`. El fallo es cerrado, sin pérdida de datos, pero detiene el trabajo.
- **Corrección:** `server/paseo-agent-port.ts` pasa `baseSha` como `baseBranch` y `refName`, de modo que Paseo corta el worktree desde el commit exacto del plan. Una prueba unitaria fija ese contrato.
  - No depende de la rama remota ni de que la rama local siga en su sitio.
  - Si una rama se llamara exactamente como el SHA, Paseo la resolvería antes que el commit. En ese caso `attach` sigue rechazando cualquier worktree cuyo HEAD no sea `baseSha`, y el fallo es cerrado.
- **Sonda aislada:** todas las operaciones Git de la sonda usan el perfil aislado del daemon (`probe.git` de `poc/e2e/isolation.mjs`, sin configuración global ni del sistema).
- **Por qué no lo veían los escenarios:** los repositorios del arnés no tienen remoto. Por eso la sonda nueva forma parte del procedimiento.

### Resto de cambios del daemon

- **Seguridad de las herramientas MCP (#11862) y creación entre proveedores (#12446).** Comprobado en el código del servidor 0.20.2 (`agent-caller-policy.js`, `create-agent-mode.js`, `create-agent/create.js`):
  - Las comprobaciones de llamante solo se aplican a las herramientas MCP que usa un agente: etiquetas `paseo.*` reservadas, acciones limitadas a agentes descendientes y techo de modo cuando el agente cambia su propio modo.
  - Crear un agente mediante MCP no tiene techo de nivel en 0.20.2. Si el llamante indica un modo, Paseo solo comprueba que el proveedor lo ofrezca. Si no lo indica, un hijo del mismo proveedor hereda el modo del llamante; uno de otro proveedor recibe el modo desatendido solo si el llamante ya es desatendido. Si el proveedor destino no ofrece ningún modo, se crea sin modo. En los demás casos Paseo exige un modo explícito (`create-agent-mode.js`).
  - Zelqio crea sus agentes desde el servidor del plugin (`paseo.agents.create`). Esa vía es la de una sesión, sin agente llamante (`parent: null`, `unattended: false`), y no pasa por esas comprobaciones. Paseo valida que el modo pedido exista y, si no se pide ninguno, usa el predeterminado del proveedor sin inferir el desatendido.
  - Consecuencia: los techos de Paseo no limitan los modos de los agentes que crea Zelqio. Ese control sigue siendo de Zelqio (perfiles autorizados, Ask por proyecto y por tarea, mutaciones Automatic restringidas) y no cambia con la actualización. D1–D7 comprueban que la delegación funciona con proveedores sintéticos; no comprueban techos de permisos.
  - Un agente nativo que use directamente las herramientas de Paseo para crear otros agentes queda sujeto a las reglas anteriores, no a las de Zelqio.
- **Uso de Oh My Pi (#12231) y `list_profiles` con cuota (#12112):**
  - Los proveedores Oh My Pi ya tienen fuente de uso propia, así que su cuota se puede verificar como la del resto en lugar de quedar «sin informe».
  - `list_profiles` es una herramienta de agente; Zelqio no la usa.
- **Claude Code ≥ 2.1.326 (#11911):** obligatorio para las sesiones de Claude Code con MCP, que es por donde llegan las herramientas de Zelqio. Es un requisito del entorno del propietario, no del plugin.
- **Recarga de plugins (#11938):** la reapertura de sesiones se aplaza hasta que termina el trabajo en segundo plano, lo que facilita actualizar la instalación habitual.

## Limitaciones anteriores: qué resuelven los contratos nuevos

| Limitación | Estado en 0.20.2 |
|---|---|
| Identidad de turno e invocación en las herramientas (B1, C01) | Sin cambios. Sigue pendiente upstream. |
| Lectura de los permisos efectivos de un agente | No resuelta. `permissionTier` declara el nivel de cada modo, pero no da el sandbox, la red ni las aprobaciones efectivas de un agente. Sirve como dato declarado, no como prueba de equivalencia; no habilita un relevo nativo entre proveedores. |
| `resumeOnStartup` global y sin veto | Sin cambios. |
| Control en la fila principal del Composer y `agent.id` (C04) | **Cubierta casi por completo**, ver abajo. |

### Composer y C04

C04 pedía dos cosas: una colocación principal para el control de Zelqio en el Composer y la identidad del agente en ese control. `addComposerPillItem` las cubre:

- la pill se monta encima del Composer de cada pestaña de agente visible, sin enumerar agentes;
- recibe `agentId` y `workspaceId`, con un popover anclado en escritorio y una hoja en móvil.

Esto permitiría mostrar el indicador de estado de la sesión (`session.state`, PR #181) por agente, en lugar del control agrupado en el modal Features.

- **Necesidad restante de C04:** limitada a lo que la pill no ofrezca, por ejemplo prioridad u orden entre pills. Debe evaluarlo quien lleva C04.
- **Sin cambios visuales en este trabajo:** mover el indicador a una pill requiere aprobación visual del propietario.
- **`<AgentChat>`** podría mostrar la conversación de un trabajador dentro de Flow. Tampoco se ha adoptado.

## Validación

Entorno: daemon aislado de Paseo 0.20.2 en el sandbox de pruebas, con proveedores sintéticos. El daemon habitual se preservó: el mismo proceso escuchaba en su puerto antes y después de cada ejecución.

- **Esta rama:** `npm run check` desde una instalación limpia (`npm ci`) con `@getpaseo/plugin` 0.20.2 pasa: 1175 pruebas superadas y 7 omitidas.
- **Código de main con 0.20.2:** `poc/e2e/run.mjs` S1–S8, un daemon por escenario, 8/8 PASS.
- **`poc/e2e/worktree-base.mjs`:** PASS en 0.20.2 con la base fijada por SHA, también tras mover la rama local. La medición en 0.19.3 sirve de referencia.
- **Rama con la base fijada por SHA, en 0.20.2:**
  - `run.mjs` S1–S8 en un solo daemon: S1, S2 y S5 pasan. S3, S4, S6, S7 y S8 fallan por el estado de cuota que dejan los escenarios anteriores (`quota_reset_unconfirmed`), el defecto que corrigen #185 y #187.
  - Ejecutados por separado, S3, S4, S6, S7 y S8 pasan los cinco.
- **Candidatos integrados localmente:** main más #185 (umbral fijo de cuota), #186 (reservas huérfanas y consulta de solo lectura), #187 (aislamiento E2E) y esta rama.
  - `delegation.mjs` D1–D7: 7/7 PASS. D7 pasa en 27 s.
  - `run-isolated.mjs` S1–S8: 8/8 PASS.
  - `worktree-base.mjs`: PASS.
- **Arnés de main con 0.20.2:** D1 falla con `not_a_git_checkout`, porque su espacio de trabajo no es un repositorio Git. Es un defecto del arnés anterior a esta versión y lo corrige #187.
- **Arnés de #187 sobre main con 0.19.1:** D7 y S3 fallan por el umbral de cuota que se mueve con cada comprobación. Es un defecto de producción y lo corrige #185.

Solo se ha validado con proveedores sintéticos. Falta comprobar con proveedores reales y con el Composer en pantalla.

## Instalación habitual

El manifiesto pasa a `>=0.20.2 <0.21.0`. Antes de instalar un SHA con esta base, el propietario actualiza el daemon habitual a 0.20.2 o posterior dentro de la serie. Si no, Paseo rechaza el plugin. Este trabajo no actualiza el daemon.

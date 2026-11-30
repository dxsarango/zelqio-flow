# S08-T04: inventario de UI/UX del plugin

**Estado: inventario factual para revisión del propietario. No es un diseño visual y no propone cambios de estilo.** Describe lo que existe hoy, lo que falta y qué decisiones necesita el propietario antes de rediseñar. La lista de trabajo previa está en `docs/UX-BACKLOG.md` (propuesta sin aprobar); este documento la contrasta con el código.

## 0. Alcance, método y límites

- **Base**: rama de trabajo sobre `main` en `bdd4bfa`. Versión del SDK instalada: `@getpaseo/plugin` 0.17.4 (`package.json`); `paseo-plugin.json` declara `paseo >=0.17.4 <0.19.0`.
- **Leído**: `index.client.tsx`, `client/*.ts(x)` (incluye `resources.ts` EN/ES y `translations.ts`), `shared/*.ts` (contratos RPC), `index.server.ts` (qué RPC y hooks se registran), partes de `server/run-manager.ts`, `server/git-delivery.ts`, `server/retention.ts`, `server/status.ts`, `docs/UX-BACKLOG.md`, `docs/WORK-MODES.md` y `docs/UX-SPEC.md` (este último no se pidió, pero fija el contrato de UX vigente). Las definiciones de tipos del SDK se leyeron en `node_modules/@getpaseo/plugin/dist/**/*.d.ts`.
- **Lista del propietario**: se interpreta como la lista de `docs/UX-BACKLOG.md` (sin otra lista aparte). Cada punto se contrasta en el apartado 8.
- **No verificado** (se marca como «no verificado» donde aplica): no se ejecutó la aplicación Paseo ni un host real, así que no hay observación visual, de tamaños compactos ni de temas. Todo lo que dice «se muestra» o «se oculta» sale de leer el código. El comportamiento interno del SDK (recorte de texto, selección, plegado, traducción con configuración regional no soportada) tampoco se probó.
- **Fuera del producto**: `poc/**` contiene plugins de prueba (por ejemplo `poc/s00-t02/plugin/index.client.tsx`) que `package.json` no incluye en `files`. Quedan fuera de este inventario.
- Las rutas son relativas a la raíz del repositorio. «L» = línea.

---

## 1. Superficies existentes y el archivo que las renderiza

Registro único de contribuciones: `index.client.tsx:29-37`. Es lo **único** que el plugin añade a Paseo en el cliente: 1 composer item, 2 pantallas, 1 pantalla de ajustes y 2 items de cabecera de la barra lateral.

| # | Tipo | Id / título | Se registra en | Se renderiza en |
|---|---|---|---|---|
| 1 | Item de la barra lateral (cabecera) | `status`, título `title` = «Zelqio Flow» (`resources.ts` EN L4, ES L343), icono `Workflow` | `index.client.tsx:34` | `StatusItem`, `index.client.tsx:9-17` (usa `SidebarRow` nativo; la etiqueta es el título registrado, no se pasa `label`) |
| 2 | Item de la barra lateral (cabecera) | `onboarding`, título `setup.title` = «Zelqio Flow setup» / «Configuración inicial de Zelqio Flow», icono `ListChecks` | `index.client.tsx:35` | `SetupItem`, `index.client.tsx:19-27` |
| 3 | Pantalla | `status` («Zelqio Flow»). Cabecera interna: «Resources» / «Recursos» (`resources.title`) | `index.client.tsx:31` | `StatusScreen`, `client/status.tsx:241-264` |
| 3a | Panel dentro de 3 | Ejecuciones (`runs.title`) | n/a | `RunsSection`, `client/status.tsx:149-239` |
| 3b | Panel dentro de 3 | Proveedores | n/a | `ProvidersSection`, `client/status.tsx:52-87` |
| 3c | Panel dentro de 3 | Cuotas y límites | n/a | `UsageSection`, `client/status.tsx:89-147` |
| 3d | Panel dentro de 3 | Preferencias de selección (solo estrategia) | n/a | `RoutingPreferences`, `client/status.tsx:17-50` |
| 4 | Pantalla | `onboarding` («Zelqio Flow setup») | `index.client.tsx:32` | `OnboardingScreen`, `client/onboarding.tsx:147-356`; 6 pasos (`STEPS`, L24): providers, sources, strategy, work, projects, summary |
| 4a | Componentes propios del asistente | `Button`, `Choice`, `Check`, `Card`, `ProviderRow`, `Summary` | n/a | `client/onboarding.tsx:27-49, 52-102, 104-131, 133-139, 358-397, 399-455` |
| 5 | Pantalla de ajustes de Paseo | `settings`, título `prefs.title` = «Zelqio Flow», icono `Workflow` | `index.client.tsx:33` | `SettingsScreen`, `client/settings.tsx:352-530` |
| 5a | Secciones de 5 | General, Providers & Usage, Roles, Work Modes, Git, Projects & Permissions, Project overrides, Local data & retention, About / Privacy | n/a | `client/settings.tsx:407-503` (una por una: General 407, Providers 420, Roles 459, Modes 463, Git 473, Projects 483, Scopes 493, Retention 497, About 501) |
| 5b | Subcomponentes de 5 | `ProjectOverrides` (68-157), `LocalData` (160-248), `RolesEditor` (251-315), `ModelChooser` (318-350) | n/a | `client/settings.tsx` |
| 6 | Integración en el compositor | Id `draft-orchestration`, conmutador «Orquestación · Desactivada/Automática» y enlace «Recordar esta elección» | `index.client.tsx:30` | `DraftOrchestrationControl`, `client/orchestration.tsx:8-93`. Devuelve `null` cuando `composer.context === "agent"` (L15); solo aparece en los compositores `draft` y `new-workspace` |
| 7 | Compartido | `useCatalog`, `useZelqioSettings`, `useIssueText`, `IssueList` | n/a | `client/settings-common.tsx:10-54` |
| 8 | Compartido | `dateFormatter`, `groupRunsUnderParents`, `ownerDecisionInput` | n/a | `client/format.ts:5-21, 27-48, 56-60` |
| 9 | Cadenas | EN y ES | n/a | `client/resources.ts` (EN L3-341, ES L342-680), `client/translations.ts:4` |

**Comandos.** El plugin **no registra ningún comando** del cliente: `index.client.tsx:29-37` (el registro completo) solo llama a `addComposerItem`, `addScreen`, `addSettingsScreen` y `addSidebarHeaderItem`; no hay `addSlashCommand`, `addCommandCenterItem`, `addHeaderButton`, `addComposerPill`, `addSidebarView`, `addAgentPanel`, `addWorkspaceRowBadgeItem`, `addWorkspacePanel`, `addFilePanel` ni `addNewWorkspaceItem` en `client/` (comprobado leyendo los archivos). Esas contribuciones existen en el SDK (`node_modules/@getpaseo/plugin/dist/client/contracts.d.ts:184-211`), pero el plugin no las usa.

**Superficies del servidor que el usuario percibe aunque no sean UI del plugin** (`index.server.ts`):

- Hook `agent.create.before` (L234): elige el modelo cuando el borrador está en Automatic.
- Hook `agent.create.after` (L240): adopta el agente para vigilarlo.
- Hook `agent.open.before` (L249): añade al coordinador las herramientas `zelqio_delegate`, `zelqio_status`, `zelqio_wait` y `zelqio_cancel` (`server/delegation-tools.ts:52,74,84,99`) y una guía de sistema en inglés (`DELEGATION_GUIDANCE`, `index.server.ts:39`).
- Hook `agent.turn.after` (L258): detecta límites y entrega.
- Esas herramientas se verán en el timeline nativo de Paseo como llamadas a herramienta. El plugin no tiene renderizador propio de timeline (no verificado cómo se muestran).

---

## 2. Datos, acciones y estados por pantalla

Leyenda de estados: **Sí** = hay texto o rama de UI explícita; **Parcial** = existe pero mezclado con otro caso o sin acción; **No** = no hay rama en el código.

RPC usados por el cliente (todos con prefijo `zelqio.`): `status`, `providers.list`, `usage.list`, `runs.list`, `runs.cancel`, `deliveries.decide`, `roles.list`, `projects.list`, `state.export`, `state.purge`, `state.delete`. Más los ajustes persistentes `zelqioSettingsDefinition`, `rolesSettingsDefinition` y `draftPreference` mediante `useSettings`.

### 2.1 Pantalla «Zelqio Flow» (`StatusScreen`, `client/status.tsx:241-264`)

Orden vertical fijo (L257-260): Ejecuciones → Proveedores → Cuotas → Preferencias. Ancho máximo 840 (L248). Sin secciones plegables, sin resumen superior, sin navegación interna.

**Cabecera** (L249-255). Muestra «Resources/Recursos» y una línea de estado a partir de `zelqio.status`. Solo se usa `effectsEnabled`. `version` y `level` se leen pero no se muestran. Hallazgo: el servidor devuelve siempre `effectsEnabled: true` y `level: "advanced"` (`server/status.ts:4-5`), por lo que el texto `resources.selectionInactive` («Automatic model selection is disabled in this version.») es una rama inalcanzable hoy. El título de la pantalla en la barra superior («Zelqio Flow») y la cabecera interna («Resources») no coinciden.

**Ejecuciones** (`RunsSection`, L149-239). Datos de `zelqio.runs.list`, con refresco cada 10 s (L159) y al pulsar «Reload».

| Dato mostrado | Origen en el contrato (`shared/runs.ts`) | Dónde se pinta |
|---|---|---|
| Etiqueta: `title` o `prompt` recortado a 80 caracteres | `title`, `prompt` | L201, 211, 226, 229 |
| Estado (texto) | `status` (6 valores) | L195 |
| Proveedor · modelo actuales | `current.provider`, `current.model` | L179 |
| Modo y estrategia efectivos | `effective.mode`, `effective.strategy` | L193 |
| Espera de cuota hasta una fecha | `status=waiting_quota` y `resumeAt` | L180-182 |
| «Sin progreso hace N minutos» | `status=running` y `stall.lastProgressAt` | L167-170 |
| «Requiere tu atención en Paseo» | `attention` | L170 |
| «Terminó, pero revísala: …» | `outcome.state=needs_review` y `outcome.notes` | L194 |
| Rama, SHA (12 caracteres), estado de entrega, motivo manual, comando siguiente, «Worktree conservado», URL del PR | `gitPlan.branch`, `delivery.*` | L184-192 |
| Resultado o error recortado a 200 caracteres | `result` (entregada), `error` (fallida) | L183, 195 |
| Sangría de los hijos delegados (16 px × profundidad) | `parentRunId` | L171, 231 y `format.ts:27-48` |
| Nota sobre financiación | texto fijo | L236 |

Todo se concatena con « · » en **una sola línea de pista** (L195-196). No hay jerarquía visual entre estado, proveedor, entrega y resultado.

**Acciones**: «Stop coordinating» en ejecuciones activas (`queued`, `running`, `waiting_quota`; L197-208, `runs.cancel`); «Open pull request» (L211-212, 225-227; abre con `Linking.openURL`); «Approve» y «Reject» (L213-223; `deliveries.decide`); «Reload» (L235). La parada se hace sin confirmación. No detiene el agente de Paseo: para una ejecución raíz solo deja de coordinarla (`server/run-manager.ts:443-447` solo llama a `port.stop` en ejecuciones hijas en curso).

**Estados**

| Estado | ¿Manejado? | Evidencia y detalle |
|---|---|---|
| Cargando | Sí | `runs.loading` (L174), solo con `isPending`. |
| Vacío | Sí | `runs.empty` (L176) con instrucción de activar Automatic. |
| Error de lectura | Sí, sin recuperación propia | `runs.unavailable` (L175). Sin causa ni reintento específico; solo el botón «Reload» genérico (L235). |
| En cola (`queued`) | Parcial | Solo la etiqueta «Queued». |
| En curso (`running`) | Parcial | Etiqueta, proveedor y modelo. Sin tiempo en curso ni último evento. |
| Esperando cuota (`waiting_quota`) | Parcial | Etiqueta más hora de comprobación (L180-182). No dice qué proveedor agotó el límite (`suspended`), ni cuántas comprobaciones no verificadas hubo (`unverifiedChecks`), ni cuenta atrás. Si `resumeAt` es `null` no hay hora. La hora se pinta con fecha y hora (`dateFormatter(...,"short")`), mientras el texto ES dice «a las {{at}}» (ver 4.4). |
| Entregada (`delivered`) | Parcial | Etiqueta, `result` recortado a 200 caracteres como texto plano, estado Git. `outcome.state=ok` no se distingue de «terminó» (no hay «objetivo cumplido»). `needs_review` sustituye la etiqueta por «Finished, but check it» (L194). |
| Fallida (`failed`) | Parcial | Etiqueta más `error` recortado a 200 (L183). No hay acción de reintento ni de abrir el agente. |
| Detenida (`cancelled`) | Parcial | Etiqueta. El `error` que el servidor puede dejar (`"The coordinator run has stopped."`, `run-manager.ts:511`) no se muestra, porque `detail` solo toma `result` o `error` en entregada o fallida (L183). |
| Atención requerida | Parcial | `attention` se puede activar por permisos pendientes, por estancamiento o por comprobaciones de cuota no verificadas (`run-manager.ts:695,1013`). La UI usa una sola frase («Needs your attention in Paseo») y no distingue la causa. Sin color de estado. |
| Estancada | Sí | `runs.stalled` con minutos (L168-169). Con `Math.max(1, …)` puede salir «1 minutes/minutos» (sin plural). Sin acción asociada. |
| Aprobación pendiente | Sí, con huecos | Aprobar y rechazar aparecen solo si `delivery.state=review`, `reason=human_approval_required` y hay `approval` (`format.ts:56-60`). Muestra el SHA, pero **no** `approval.expiresAt`. El botón «Open pull request» se pinta aunque no haya `prUrl` y entonces no hace nada (L211-212). No se muestra evidencia (comprobaciones, vista previa) antes de decidir. |
| Aprobación cerrada | No | Los motivos `approval_expired`, `approval_invalidated`, `approval_unavailable` y `rejected_by_owner` (`git-delivery.ts:735-738, 859-866`) no tienen texto: `gitHint` solo traduce motivos para `manual` y `review_deferred` (L184-192). |
| Bloqueada (entrega `blocked`) | Parcial | Texto genérico «Git delivery stopped. Inspect the branch…». El motivo (`operation_in_progress`, `pull_request_closed`, `rejected_by_owner`, `operation_uncertain`, `integration_unverified`, etc.) no se muestra. `nextAt` y `retired` tampoco. |
| Entrega manual | Sí | Motivo traducido para 3 motivos (L163-166) y comando literal (L189). El comando no es copiable desde un botón (el SDK ofrece `copyText`, sin uso). |
| Esperando comprobaciones / fusionada / directa / integrada / sin cambios / local / remoto denegado / sin gestionar | Sí | Las 12 entradas de `delivery.state` tienen texto `runs.git.*` en EN y ES. |
| Fallo al parar o al decidir | Sí | `runs.cancelFailed`, `runs.decideFailed` (L233-234), pintados **al final de la lista**, lejos de la fila afectada. |
| Límite de lista | No documentado en la UI | Se muestran como mucho 20 filas (`slice(0, 20)`, L171) tras agrupar. Un coordinador con muchos hijos puede perder hijos. Sin paginación ni contador «mostrando 20 de N». |

No se muestran estos campos que ya existen en `runRecord`: `role`, `capability`, `complexity`, `attempts`, `history` (hasta 200 eventos con `exhausted`, `reassigned`, `waiting`, `resumed`, `stalled`, etc.), `suspended`, `dependsOn`, `projectKey`/`cwd`, `adopted`, `overrides`, `delivery.approval.expiresAt`, `delivery.nextAt`, `current.agentId`, `createdAt`/`updatedAt`, `reported`.

**Proveedores** (`ProvidersSection`, L52-87). Datos de `providers.list`. Muestra los proveedores listos (`enabled && status=ready`) con «Ready · N modelos» (N = modelos `selectable`). Los no listos están plegados tras «Show/Hide» (L71-84) y muestran solo el estado. Estados: cargando (L61), error con «Retry» (L62), sin proveedores listos (L63). No muestra `provider.error` (que Onboarding y Ajustes sí muestran, `onboarding.tsx:269,376`), modelos, financiación ni uso configurado. Es de solo lectura.

**Cuotas** (`UsageSection`, L89-147). Datos de `usage.list`, refresco cada 30 s (L96-97). Reloj propio de 1 s que vuelve a pintar toda la sección (L100-103, solo para recalcular `displayedUsageStatus`). Por fuente: `sourceId` en bruto (L117), hora del informe, y por ventana: etiqueta (solo «5 horas» si `durationSeconds=18000` y «semanal» si `604800`; en otro caso muestra `window.id` sin traducir, L126-128), porcentaje restante con `Intl.NumberFormat` (L107, 130) y hora de reinicio. Estados: cargando (110), no disponible (111), sin informes (112), fuente con error (121), ventana `fresh/stale/unknown/exhausted/reset` (125, 129-131). No hay barras ni indicadores visuales, solo texto. «Reload» (L137-144). No se asocia la cuota a un modelo concreto (lo dice `resources.reportScope`).

**Preferencias de selección** (`RoutingPreferences`, L17-50). Un único selector de estrategia con botón «Save strategy». Estados: cargando (L22-26 comparte rama con «no disponible»: `store.status !== "ready"` pinta `preferencesUnavailable` también para `error` e `invalid`), guardado fallido (L47). Duplica el selector de estrategia de Ajustes (`settings.tsx:450-456`), pero con otro modelo de guardado (aquí guarda con un botón propio; allá con «Save changes» global).

### 2.2 Asistente «Zelqio Flow setup» (`OnboardingScreen`, `client/onboarding.tsx`)

| Paso | Contenido | Líneas | RPC y ajustes |
|---|---|---|---|
| 1 Detect providers | Lista de proveedores del catálogo con estado, nº de modelos y `provider.error` | 254-273 | `providers.list` |
| 2 Sources and funding | Por proveedor: uso (Primary/Auxiliary/Off) y financiación; casilla de opt-in de pago por uso; proveedores desaparecidos | 275-286, 358-397, 225-245 | catálogo + ajustes |
| 3 Strategy | Estrategia con pista | 288-296 | ajustes |
| 4 Work mode and Git | Modo y flujo Git | 298-315 | ajustes |
| 5 Projects and limits | Publicación remota global | 317-328 | ajustes |
| 6 Summary | Resumen, errores de validación, confirmaciones de elecciones elevadas | 330, 399-455 | ajustes (`store.save`) |

Estados manejados: cargando ajustes (L187), error de lectura (L188), ajustes inválidos con Reload y Reset (L189-199), catálogo cargando (L257), catálogo fallido con Retry (L258-263), sin proveedores (L264), proveedor no listo (L377), proveedor desaparecido (L142-145, 230-243), errores y avisos de validación (`IssueList`), bloqueo por errores (L452), confirmación de elevadas (L438-451), guardado fallido y conflicto (L332-338), «guardando» (L348), fin (L200-207).

Estados **no** manejados o con huecos:

- Tras terminar (L200-207) no hay botón ni enlace para ir al panel ni a Ajustes; el estado `done` es local y al volver a entrar se reinicia en el paso 1.
- No pide ni muestra: modelos autorizados por proveedor, roles, esfuerzo de Automatic, revisión de permisos nativa, evitar suspensión, retención. Todo eso solo existe en Ajustes.
- Paso 5 «Projects and limits» solo configura la publicación remota global (la pantalla de «límites» no existe como tal).
- «Reset stored settings» (L195, `store.reset()`) se ejecuta sin confirmación.

### 2.3 Pantalla de ajustes (`SettingsScreen`, `client/settings.tsx:352-530`)

Estados globales: cargando (L372), error sin acción de reintento (L373: solo texto con `state.error`), ajustes inválidos con Reload y Reset sin confirmación (L374-382), borrador vacío (L383).

| Sección | Controles | Líneas |
|---|---|---|
| General | Estado de la configuración inicial; esfuerzo de Automatic; revisión de permisos nativa; evitar suspensión | 407-418 |
| Providers & Usage | Por proveedor: uso, financiación, modelos autorizados (`ModelChooser`); opt-in de pago por uso; estrategia | 420-457 |
| Roles | `RolesEditor`: un proveedor preferido por rol (primer candidato), añadir rol personalizado (nombre y una capacidad), quitar rol personalizado | 251-315, 459-461 |
| Work Modes | Modo de trabajo | 463-471 |
| Git | Flujo Git | 473-481 |
| Projects & Permissions | Publicación remota global (único control) | 483-491 |
| Project overrides | `ProjectOverrides`: por proyecto, estrategia, modo (con confirmación si es elevado), flujo Git, publicación remota; efectivos y su origen; notas de resolución | 68-157, 493-495 |
| Local data & retention | `LocalData`: tres selectores de retención, «Clean up now», «Export», «Delete all local data» en dos pasos | 160-248, 497-499 |
| About / Privacy | Un párrafo | 501-503 |

Estados y huecos específicos:

- **Guardado global**: botones «Save changes» / «Discard changes» (L521-527), aviso «Unsaved changes» (L520), conflicto de revisión con Reload (L514-519), validación bloqueante (`canSave`, L393) y confirmación de elecciones elevadas (L506-513). Los botones están **al final** de una página larga: en móvil, el usuario puede cambiar algo arriba y no ver que hay cambios pendientes salvo el aviso inferior.
- **Mezcla de modelos de guardado**: General, Providers, Modes, Git, Scopes y Retention (selectores) usan borrador y «Save changes». Roles guarda al instante (`store.save`, L266). Las acciones de retención actúan al instante (L159 y comentario). La estrategia de la pantalla de estado guarda con su botón.
- **Roles**: `rolesListRpc` devuelve etiquetas, capacidades y candidatos. Solo se edita el primer candidato (`candidates[0]`, L279-281) y solo hay una capacidad al crear un rol (L308). `rolesConfig.overrides[*].instructions` (hasta 2000 caracteres, `shared/roles.ts:46`) no tiene campo. Error de carga sin reintento (L262).
- **Retención**: tras exportar, el JSON se muestra en un `Text selectable` monoespaciado (L226) y la pista dice «Copy it» (`prefs.retention.exportHint`), pero no hay botón de copia. El export solo contiene `id`, `verdict` y `sha` (`server/retention.ts:116-118`). Borrar todo exige dos pulsaciones y falla con `deleteBlocked` si hay ejecuciones activas (L178, `retention.ts:139`). No hay estado «última limpieza» ni cuántas ejecuciones se conservan.
- **Energía**: solo el interruptor `power.preventSleep` (L417). No hay estado visible de si el equipo se está manteniendo despierto ahora ni de si el adaptador de la plataforma funciona (no hay RPC que lo exponga).
- **Sección «Local Activity»** de `docs/UX-SPEC.md` (L13): no existe en Ajustes.
- El nombre de la sección «Providers & Usage» no corresponde al contenido (el uso está en la otra pantalla).

### 2.4 Control del compositor (`DraftOrchestrationControl`, `client/orchestration.tsx`)

- **Datos**: metadatos del borrador (`draftOrchestration(composer.agent.metadata)`, `shared/orchestration.ts`) y la preferencia recordada (`useSettings(draftPreference)`).
- **Acciones**: alternar Disabled/Automatic con `composer.setMetadata` (L23-36), «Remember this choice on this host» (L75-85).
- **Estados**: guardando (deshabilita y `opacity: 0.65`, L58), fallo al actualizar (L65-69), fallo al guardar preferencia (L86-90), preferencia recordada en Automatic con el borrador desactivado (L70-74).
- **No manejado**: la preferencia en carga o con error no muestra nada (`preference.status !== "ready"` oculta el enlace sin aviso, L20-21). No se muestra qué proveedor y modelo se eligieron ni por qué (`docs/UX-SPEC.md` L10 pide «proveedor elegido y razón breve»). No hay vista del esfuerzo de Automatic que se aplicará ni del modo o la estrategia efectivos para el proyecto del borrador.
- **Ubicación**: se pinta como `Pressable` propio con una fila de pista debajo, no con el control nativo `Toggle` del SDK (`ui.d.ts`, «Paseo draws them where the item sits: inline when the composer has room and as rows in its overflow sheet»). Con eso Paseo no puede reubicarlo en la hoja de desbordamiento. Esto es el punto que `UX-BACKLOG.md` L33 deja «pendiente de verificar» (el propietario lo encontró dentro del selector de modelos). **No verificado** en pantalla.

---

## 3. Componentes compartidos y uso de componentes y tokens nativos

### 3.1 Componentes nativos del SDK usados

| Componente (`@getpaseo/plugin/client/ui`) | Dónde se usa |
|---|---|
| `SidebarRow` | `index.client.tsx:2` (2 items) |
| `SettingsSection`, `SettingsRow`, `SettingsAction`, `SettingsSelect` | `client/status.tsx:3` (toda la pantalla de estado), `client/settings.tsx:3-9` |
| `SettingsSwitch` | `client/settings.tsx` (L111, 339, 416-417, 449, 507) |
| `useTranslation`, `useRpc`, `useSettings`, `useComposer`, `defineTranslations` (`@getpaseo/plugin/client`) | todos los archivos de `client/` |

### 3.2 Componentes del SDK disponibles y **no** usados

Declarados en `node_modules/@getpaseo/plugin/dist/client/ui.d.ts`:

| Componente | Relación con huecos de este inventario |
|---|---|
| `Markdown` (L166-170, «usa el tema de Paseo, selección y enlaces») | Resultados y errores de agentes (apartado 5) |
| `Toggle`, `Select`, `Action`, `Combobox` (L171-235) | Control del compositor (apartado 2.4) |
| `Loading` (L160) | Hoy cada estado de carga es una fila de texto |
| `ExternalLink` (L119-126) | Hoy se usa `Linking.openURL(...).catch(() => undefined)` (`status.tsx:212, 227`), que ignora el fallo en silencio |
| `copyText` (L57) | Exportación y comandos manuales |
| `useToast` / `ToastApi` (L24-43) | Confirmaciones y errores de acciones puntuales |
| `WorkspaceRowBadge` (L147-158) | Atención o espera en la lista de workspaces |
| `SettingsCard`, `SettingsGroup`, `SettingsInput` (L108-118) | Hoy hay `View` y `TextInput` propios (`settings.tsx:288-296`) |
| `Modal`, `StreamedText`, `DocumentFrame`, `SidebarSeparator`, `Icon` | Sin uso |
| `ScrollView`, `FlatList`, `TextInput` (versiones del SDK, L52-59) | El plugin importa los de `react-native` (`status.tsx:6`, `settings.tsx:12`, `onboarding.tsx:4`). Si difieren en el host: **no verificado** |

### 3.3 Tokens de tema

El tema que reciben las pantallas (`PluginTheme.colors`, `dist/contracts.d.ts:6-20`) tiene 11 colores: `surface0`, `surface1`, `surface2`, `border`, `foreground`, `foregroundMuted`, `accent`, `accentForeground`, `statusSuccess`, `statusWarning`, `statusDanger`. Los archivos de `client/` usan 10 de ellos. **`statusSuccess` no se usa en ningún sitio** (recuento 0), por lo que «Entregada» y «Listo» no tienen color de éxito. `statusDanger` se usa solo para errores de carga y de validación y `statusWarning` para avisos de validación y notas; **los estados de ejecución no usan colores de estado** (todo el texto de la fila va con el color por defecto de `SettingsRow`).

No hay tokens de espaciado, tipografía ni radios en el tema del SDK que el plugin use (no verificado si el host los ofrece). Todo eso está fijo en el código.

### 3.4 Estilos fijos (no vienen de tokens)

| Archivo | Valores fijos |
|---|---|
| `client/status.tsx` | `padding` 16/24 según `layout.compact` (L247), `maxWidth: 840` (L248), título `fontSize: 24`, `fontWeight: "600"`, `marginBottom` 6 y 16 (L249-252), sangría `16 * depth` (L231) |
| `client/settings.tsx` | `padding` 16/24 y `maxWidth: 720` (L367), título 20/600 (L404), `fontFamily: "monospace"` y `fontSize: 12` (L226), `TextInput` con borde 1, radio 6, padding 8 y `borderColor: foregroundMuted` (L295), márgenes 8 y 12 |
| `client/onboarding.tsx` | `Button`: padding 10/16, radio 8, `opacity` 0.5 (L36-44). `Choice`: chips con radio 16, padding 6/12, `opacity` 0.4 (L84-92). `Check`: caja 20×20, radio 4, carácter «✓» literal (L114-126). `Card`: padding 12, radio 8, margen 12 (L135). `maxWidth: 720` (L178). Pesos 600 (L179, 250, 374, 426, 440) |
| `client/orchestration.tsx` | `minHeight: 40`, radio 8, padding horizontal 10, `fontSize` 13 y 12, `opacity` 0.65 (L49-87) |

Resultado: los tres anchos máximos son distintos (840, 720, 720) y los tamaños de título también (24, 20, 20). Las pantallas de estado y de ajustes usan los componentes `Settings*` del SDK; el asistente y el control del compositor usan componentes propios con estilo propio. **Consistencia con los temas nativos de Paseo: no verificada visualmente** (el backlog la pide en `UX-BACKLOG.md` L22).

### 3.5 Accesibilidad (lo que se ve en el código)

Hay `accessibilityRole`, `accessibilityLabel` y `accessibilityState` en `Button`, `Choice` (`radiogroup`/`radio`), `Check` (`checkbox`) y en el control del compositor (`switch` con `aria-checked`); los errores de validación usan `accessibilityRole="alert"`. Los títulos usan `accessibilityRole="header"`. No hay revisión de contraste, de tamaño táctil mínimo (solo el compositor fija `minHeight: 40`) ni de lectores de pantalla: **no verificado**.

---

## 4. Cobertura de i18n

Método: se aplanaron `resources.en` y `resources.es` con un script temporal (no incluido en el repositorio) y se contrastó con las llamadas `t(...)` del código.

### 4.1 Claves

- **296 claves en EN y 296 en ES; ninguna falta en un idioma y no hay claves sobrantes**; los marcadores `{{…}}` coinciden en todas. Esto coincide con `test/i18n.test.ts` y `test/i18n-states.test.ts`, que ya lo exigen y que además comprueban que los estados de uso, proveedor, `issues`, `notes` y `scopes` están nombrados y que hay plurales completos.
- **Claves de ejecución**: `runs.status.*` cubre los 6 estados (`queued`…`cancelled`) y `runs.git.*` cubre los 12 estados de entrega más `deferred`. **Pero** `test/i18n-states.test.ts` no incluye `runs.status` ni `runs.git` entre los estados que comprueba (solo `prefs.scopes.*`, `status.level`, `providers.status`, `resources.status` e `issues`). Si se añade un estado de ejecución o de entrega al contrato, el typecheck no avisa de que falta el texto (`t(`runs.git.${state}`)` es dinámico).
- **Claves sin uso en el código** (verificado con `grep`): `status.version`, `status.level.foundation|advanced|complete`, `status.effects.on|off`, `providers.empty`, `state.saved`. Los textos de `resources.selectionInactive` y `resources.selectionEnabled` se usan, pero el primero es inalcanzable hoy (apartado 2.1).
- **Claves duplicadas con el mismo texto**: `resources.retry` y `state.retry`; `resources.refresh`, `runs.refresh` y `state.reload` (EN «Reload»; ES «Actualizar» en `resources.refresh` y «Recargar» en las otras dos, es decir, **el mismo botón se llama distinto** según la sección); `resources.disabled` y `options.use.off` («Disabled» frente a «Off» en EN; «Desactivado» en ambos en ES).

### 4.2 Cadenas fijas (sin pasar por `t`)

| Texto fijo | Lugar |
|---|---|
| «✓» | `onboarding.tsx:126` |
| Separador « · » al construir líneas | `status.tsx:133, 195`, `settings.tsx:437`, `onboarding.tsx:429` |
| `:` tras la etiqueta del resumen | `onboarding.tsx:419` |
| Recortes `slice(0, 80)`, `slice(0, 200)`, `slice(0, 12)` | `status.tsx:201,211,226,229,195,185,215` |
| Umbrales de ventana de cuota 18 000 s y 604 800 s para las etiquetas | `status.tsx:126-128` |
| `window.id`, `report.sourceId`, `provider.label`, `provider.error` de Paseo (idioma del origen) | `status.tsx:117, 128`, `onboarding.tsx:269,376` |
| `store.error`, `store.saveError` (texto del SDK, en el idioma del SDK) interpolado en `state.error|invalid|saveFailed` | `settings.tsx:373,377,516`, `onboarding.tsx:188,192,334` |
| Iconos `"Workflow"` y `"ListChecks"` | `index.client.tsx:12,21,33` (son identificadores, no texto) |

### 4.3 Texto que llega del servidor en inglés y se muestra tal cual en ES

`result`, `error` y `outcome.notes` los genera `server/run-manager.ts` en inglés y la UI los pinta sin traducir:

- `"The agent is no longer available."` (L425, 688, 956), `"A task it depends on did not finish."` (L518), `"The coordinator run has stopped."` (L511), `"Could not create the agent in its verified worktree."` (L649), `"Delegated Git integration stopped. Review the child and coordinator branches."` (L781), `"Could not reserve the attempt (…)"` (L593), `"No authorized model is available (…)"` (L583), `"The agent finished without a final message."` (L737).
- Notas de `outcome`: `"A delegated task failed: …"`, `"A delegated task was stopped: …"`, `"The tool … failed in the last turn"` (L656-663), que se insertan en `runs.review` (ES: «Terminó, pero revísala: …»).
- `delivery.next` (comandos) y `delivery.reason` son identificadores o comandos; solo 3 motivos se traducen.

Los mensajes de error `ZelqioError` de las RPC no se muestran en la UI (se usan textos fijos como `runs.unavailable`); la causa técnica no llega al usuario.

### 4.4 Formatos y consistencia

- **Fechas**: `dateFormatter(locale, style)` (`format.ts:5-21`) con cuatro niveles de reserva hasta ISO, creado por un hallazgo real en iOS (`UX-BACKLOG.md` L28). Se usa «short» en ejecuciones y «medium» en cuotas. No hay fecha relativa («hace 5 min»).
- **ES «a las {{at}}»**: `runs.waitingUntil` (ES L407) antepone «a las» a un valor que incluye fecha y hora; el resultado es del tipo «a las 29/11/2026, 21:30». **No verificado** visualmente.
- **Porcentajes**: `Intl.NumberFormat` con `style: "percent"` (`status.tsx:107`).
- **Plurales**: bien en `providers.summary_*` y `prefs.modelsCount_*`. **Sin plural**: `runs.stalled` («{{minutes}} minutes»), `prefs.retention.runs` («{{count}} runs»), `prefs.retention.cleaned`, `prefs.retention.exported`, `prefs.retention.deleted` («{{count}} files»). `prefs.retention.days` («{{count}} d») es abreviatura.
- **Idioma mezclado en ES**: «Automatic», «New Agent», «New Workspace» (`runs.empty` ES L396; `orchestration.hintDisabled` L349; `notice.effects` L528), «Worktree conservado» (L433), «pull request», «checks», «commit», «Foundation» (L451, clave sin uso), «Free» (L444). Mientras el control del compositor se llama «Automática» (ES L348), sus pistas hablan de «Automatic». `docs/UX-SPEC.md` L10 fija el control como «Orquestación: Desactivada / Automática».
- **Textos idénticos EN=ES**: `title`, `prefs.title`, `runs.using`, `status.level.foundation`, `providers.status.error`, `options.funding.local`, `options.workflow.pull_request`, `prefs.sections.general|roles|git`, `prefs.retention.days`. Los de proveedor, formato y nombres propios son esperables; `status.level.foundation` es una clave sin uso.
- **Capitalización**: títulos de sección de Ajustes en EN con mayúsculas tipo título («Work Modes», «Projects & Permissions», «About / Privacy») y otros con minúscula («Project overrides», «Local data & retention»).
- **Configuración regional no soportada**: solo existen `en` y `es` (`test/i18n.test.ts`). Qué idioma muestra el host si el usuario usa otro: **no verificado** (no se documenta en los tipos de `translations.d.ts`).

---

## 5. Dónde el Markdown de los agentes se muestra como texto plano

Ningún archivo de `client/` importa `Markdown` del SDK (hay 0 coincidencias de `Markdown` en `client/` e `index.client.tsx`).

| Contenido que puede traer Markdown | Dónde se pinta | Cómo | Límite |
|---|---|---|---|
| `run.result` (última respuesta del agente, hasta `MAX_REPLY = 6000` caracteres, `run-manager.ts:122`) | `status.tsx:183, 195` | `slice(0, 200)` unido con « · » dentro de `hint` de `SettingsRow` o `SettingsAction`. Los marcadores `#`, `**`, listas y bloques de código aparecen literales y un resultado largo queda cortado a 200 caracteres sin «ver más» | 200 de hasta 6000 |
| `run.error` (hasta 300 caracteres tras `redactSecrets`, `run-manager.ts:748`) | `status.tsx:183, 195` | Igual. Puede traer rastros de pila o código | 200 de 300 |
| `run.outcome.notes` | `status.tsx:194` | Texto plano dentro de `runs.review`. Incluye títulos de tareas delegadas | 5 notas de 200 |
| `run.prompt` | `status.tsx:201, 226, 229` | Etiqueta de la fila (80 caracteres) | 80 de 20 000 |
| `run.title` | `status.tsx:211, 226` | Etiqueta | 200 |
| `provider.error` | `onboarding.tsx:269, 376` | Texto plano | sin límite en el cliente |
| Exportación | `settings.tsx:226` | JSON monoespaciado seleccionable (no es Markdown) | n/a |

**Consecuencia**: la pantalla no ofrece ninguna vista del resultado completo de una ejecución, ni en texto ni en Markdown. Un resultado de hasta 6000 caracteres solo se ve cortado en 200. `Markdown` del SDK recibe un único `children: string` y usa tema, selección y enlaces de Paseo (`ui.d.ts:166-170`). Cómo se comporta con textos largos, enlaces no seguros o HTML embebido: **no verificado**.

Fuera del plugin, el agente sí ve su Markdown renderizado en el chat nativo de Paseo; el problema es solo de lo que el plugin muestra en su panel de ejecuciones.

---

## 6. Capacidades del servidor sin UI (o con UI parcial)

RPC registrados en `index.server.ts:152-221` (15). El cliente solo consume 11. El test `test/status.test.ts:17` confirma la lista de 15.

| Capacidad | Contrato y manejador | Estado de la UI |
|---|---|---|
| `activity.get` | `shared/activity.ts:53`, manejador L196. Devuelve por ejecución solo ids y estados (`status`, `attention`, `stalled`, `deliveryState`, `outcome`, `attempts`, `provider`, `lastEvent`, `history` como contadores, hijos) y por proveedor `activity`, `quota`, `blockers`, `reentry`. Nunca prompt, título, resultado ni error | **Sin UI.** Ningún archivo de `client/` la usa. Sería la fuente natural de contadores y de la vista «Resumen», pero no trae los textos de las ejecuciones |
| `evidence.preview` | `shared/evidence-preview.ts:82`, manejador L188. Por ejecución devuelve `available`, `deliveryState`, `prUrl` y una proyección de comprobaciones locales y de CI (`PASS/FAIL/BLOCKED/NOT_RUN/stale/unknown`), estado de la vista previa y `ready` | **Sin UI.** La aprobación de `status.tsx:213-223` se decide sin mostrar esta evidencia. `WORK-MODES.md` L9 y L14 y `UX-SPEC.md` L16 piden evidencia/preview antes de aprobar |
| `runs.submit` | `shared/runs.ts:163`, L172. Acepta `prompt`, `cwd`, `role`, `capability`, `complexity`, **`strategy` y `mode` de sesión** | **Sin UI.** Solo lo usan las pruebas y `poc/e2e`. Las ejecuciones nacen hoy solo de los hooks de Automatic. Por eso el origen «from this run» (`prefs.scopes.source.session`) y la nota `session_elevation_blocked` no se pueden provocar desde la interfaz |
| Anulaciones de sesión (`sessionOverride`) | `shared/settings.ts:54`, `RunRecord.overrides` | **Sin UI de entrada.** `RunRecord.effective` sí se muestra (modo y estrategia, `status.tsx:193`); `overrides` no |
| `routing.preview` | `shared/routing-preview.ts:25`, L163. Asesor: recomendado y excluidos con motivo, cuota «unbound» | **Sin UI.** Tampoco hay explicación «por qué se eligió este modelo» en la ejecución (`UX-SPEC.md` L10) |
| Edición de roles integrada | `rolesSettingsDefinition`, `rolesConfig.overrides[*].candidates|instructions` (`shared/roles.ts:44-48`) | **UI parcial** (`RolesEditor`): un candidato por rol, sin orden de candidatos, sin modelo por candidato, sin `instructions`, sin capacidades de roles integrados |
| Gestión de energía | `settings.power.preventSleep` (`shared/settings.ts:81`), `server/power-manager.ts`, `power-policy.ts` | **UI parcial:** solo el interruptor. Sin estado actual ni fallo del adaptador |
| Retención | `settings.retention` (`:61-66`), `state.purge` (L213) | **UI parcial** (apartado 2.3): sin fecha de la última limpieza ni recuento previo; la limpieza automática cada 6 h (`PURGE_MS`, `index.server.ts:43`) no se refleja |
| Exportación | `state.export` (L209), `server/retention.ts:116-118` | **UI parcial:** JSON en pantalla sin botón de copia. Contenido mínimo (id, veredicto, SHA); no es un historial exportable |
| Borrado local | `state.delete` (L217) | Sí, en dos pasos. Sin diálogo nativo (`Modal`) |
| Aprobaciones | `deliveries.decide` (L202), `server/approval-requests.ts` | **UI parcial** (apartado 2.1): sin caducidad, sin evidencia, sin historial de decisiones, sin estado cerrado/expirado/invalidado. El rechazo («rejected_by_owner») y la invalidación por cambio de SHA no tienen texto |
| Revisión inteligente (Smart Review) | `WORK-MODES.md` L9, L12 | Existe como valor de modo y texto de pista; no hay interfaz de prueba, de «pedir cambios» ni de aprobación con preview |
| Herramientas de delegación | `server/delegation-tools.ts` | Solo se ven en el timeline nativo. No hay vista de árbol más allá de la sangría de la lista |
| Selección de agente actual | `current.agentId` y `history[].agentId` en `runRecord` | No se muestran ni enlazan. Si la pantalla puede abrir un agente de Paseo (`PluginNavigableHostProps`, `openAgent`): **no verificado** (sí lo ofrece `PluginSidebarViewProps.navigation`, `contracts.d.ts:88-93`) |
| `projects.list` | `shared/local-state.ts:35` | Solo se usa para añadir proyectos en «Project overrides» |
| Estado de quota por proveedor para el planificador | `activity.get.providers[].quota/reentry/blockers` | Sin UI; `usage.list` muestra otra visión (informes de Paseo) |

---

## 7. Navegación propuesta frente a lo existente

Propuesta del backlog (`UX-BACKLOG.md` L7): **Resumen, Ejecuciones, Agentes, Recursos, Ajustes** («sujeta a revisión de UX»). Hoy hay dos items de barra lateral que abren dos pantallas, más una pantalla en Ajustes de Paseo. No existe navegación interna.

### 7.1 Correspondencia

| Área propuesta | Contenido existente que encaja | Archivo | Huecos |
|---|---|---|---|
| **Resumen** | Línea de estado de la cabecera (`effectsEnabled`, siempre «activada»); parte superior de la lista de ejecuciones; texto de nota de financiación | `status.tsx:249-255, 236` | No hay contadores (en curso, esperando, entregadas, fallidas), ni lista de «necesita atención», ni aprobaciones pendientes, ni resumen de cuotas, ni estado de la configuración inicial (solo en Ajustes, `settings.tsx:408`). `activity.get` está sin usar |
| **Ejecuciones** | `RunsSection` completa; `groupRunsUnderParents`; `ownerDecisionInput` | `status.tsx:149-239`, `format.ts` | Detalle expandible, historial, filtros, resultado completo (Markdown), evidencia (`evidence.preview`), recorte de 20, paginación, causas de atención y de bloqueo, motivos de aprobación cerrada, copia de comandos, abrir el agente nativo, confirmación al parar, crear una ejecución (`runs.submit`) con anulaciones de sesión |
| **Agentes** | Ninguna pantalla. Piezas sueltas: roles (`RolesEditor`), modelos autorizados (`ModelChooser`), proveedor y modelo actual por fila | `settings.tsx:251-350`, `status.tsx:179` | Lista de agentes por ejecución (actual y anteriores), roles con candidatos y orden, `instructions`, delegaciones como árbol, selección de agente nativo, `routing.preview` |
| **Recursos** | `ProvidersSection`, `UsageSection`, `RoutingPreferences` (la pantalla ya se titula «Resources») | `status.tsx:17-147` | Indicadores visuales de cuota por ventana de sesión y semanal, proveedores no listos con su error, financiación y modelos junto al proveedor, relación proveedor-cuota-uso configurado, estado de energía |
| **Ajustes** | `SettingsScreen` completa; `OnboardingScreen` | `settings.tsx`, `onboarding.tsx` | Unificar «setup» y panel (hoy dos iconos), sección «Local Activity» de `UX-SPEC.md`, reintentos en errores de carga, confirmaciones de restablecimiento, copia de la exportación, estado de retención y energía, duplicidades (estrategia en dos sitios) |

### 7.2 Información y acciones que necesita cada área

Derivadas de los contratos existentes, no de un diseño nuevo.

| Área | Información | Acciones |
|---|---|---|
| **Resumen** | Recuento por `status` y `deliveryState`; ejecuciones con `attention` o `stalled`; aprobaciones pendientes; proveedores con `quota.state` y `reentry`; estado de configuración inicial; versión (`status.version`, hoy sin mostrar) | Abrir la ejecución que pide atención; aprobar o rechazar (con evidencia); continuar la configuración inicial; reintentar lectura |
| **Ejecuciones** | Estado, proveedor y modelo, esfuerzo (`complexity`), modo y estrategia efectivos y su origen, reasignaciones y esperas (`history`), intentos, Git (rama, SHA, PR, motivo de bloqueo, `nextAt`), evidencia (`evidence.preview`), resultado completo, `outcome` | Parar coordinación (con confirmación), abrir PR, aprobar o rechazar, copiar comando manual, abrir agente nativo, exportar, crear con anulaciones (`runs.submit`) |
| **Agentes** | Rol, capacidad, candidatos y su orden, instrucciones, agente actual y anteriores (`agentId`), árbol de delegación, modelos autorizados | Editar candidatos y orden, editar instrucciones, añadir y quitar roles propios, previsualizar el enrutado (`routing.preview`) |
| **Recursos** | Catálogo con estado, error y modelos; financiación configurada; ventanas de cuota con porcentaje, estado y reinicio; antigüedad del informe; proveedores suspendidos por límite | Reintentar, autorizar o desautorizar modelos, cambiar uso y financiación (hoy en Ajustes), actualizar informes |
| **Ajustes** | Valores globales, por proyecto y efectivos con su origen; retención y última limpieza; energía; privacidad | Guardar y descartar, anulaciones por proyecto, limpieza, exportar, borrar, reiniciar con confirmación |

### 7.3 Observaciones de arquitectura de navegación (sin elegir solución)

- El SDK permite a `addScreen` recibir `params` y a `openScreen` abrirlas (`PluginScreenProps.params`, `contracts.d.ts:62-65`), lo que permitiría una navegación interna por parámetros. También existe `addSidebarView` (vista propia en la barra lateral) y `WorkspaceRowBadge`. **No verificado** cómo resuelve el host el resaltado del item activo con parámetros ni el comportamiento en móvil.
- `StatusItem` resalta solo `currentScreen?.screenId === "status"` (L13): con navegación por parámetros habría que decidir si el resaltado depende del parámetro.
- La pantalla de Ajustes está bajo los ajustes de Paseo, no en la barra lateral del plugin: «Ajustes» como área propia implica decidir si se duplica, si se enlaza o si se deja solo en Paseo.

---

## 8. Cruce con `docs/UX-BACKLOG.md`

| Punto del backlog | Estado en el código | Evidencia |
|---|---|---|
| Navegación en 5 áreas | No existe | apartado 7 |
| Unificar acceso a setup y panel | No: dos items | `index.client.tsx:34-35` |
| Menos desplazamiento, secciones plegables, resumen arriba | No: la pantalla de estado es una columna fija sin plegado (solo «Unavailable providers» y «Choose» de modelos) | `status.tsx:257-260` |
| Dashboard compacto con indicadores (en curso, en espera, entregadas) | No hay contadores | apartado 2.1 |
| Cuotas con indicadores visuales y ventanas de sesión y semanales | Solo texto; ventanas de 5 h y semanal ya se reconocen por duración | `status.tsx:126-133` |
| Historial con detalles expandibles | No; `history` no se muestra | apartado 2.1 |
| Error, bloqueo, atención y entrega diferenciados, y «sesión terminada» frente a «objetivo cumplido» (`outcome`) | El modelo existe (`outcome`), la UI lo usa solo para sustituir la etiqueta (`status.tsx:194`); sin colores y sin separar causas de atención | apartado 2.1 |
| Markdown correcto en resultados | No | apartado 5 |
| Corregir traducciones incompletas | Paridad de claves completa; quedan mezclas de idioma, textos del servidor en inglés y plurales | apartado 4 |
| Compatibilidad con tamaños compactos y temas nativos | Solo `layout.compact` para el padding; sin verificación visual | apartado 3.4 |
| Validación visual del propietario en iOS y escritorio | Pendiente. Esta tarea no la hace | n/a |
| Ya corregidos: compositor «sigue desactivada», entrega fallida como «Entregada», formato de fechas | Consistente con el código (`ownerDecisionInput`, `outcome.needs_review`, `dateFormatter`) | `format.ts`, `status.tsx:194` |
| Pendiente: ubicación de Automatic en pantallas compactas | Sin resolver; usa `Pressable` propio, no el control nativo | apartado 2.4 |

---

## 9. Preguntas abiertas para el propietario

1. **Alcance de la propuesta**: ¿las cinco áreas (Resumen, Ejecuciones, Agentes, Recursos, Ajustes) son pantallas separadas de la barra lateral, pestañas dentro de una pantalla, o una pantalla por área con un solo icono? ¿Se mantiene la pantalla de Ajustes dentro de los ajustes de Paseo?
2. **Setup frente a panel**: ¿el asistente inicial pasa a ser un estado de «Resumen» (un banner mientras no esté completado) o sigue siendo una pantalla propia? ¿Debe poder repetirse?
3. **Qué es «Agentes»** si no hay un listado de agentes propio: ¿roles y modelos autorizados, los agentes de cada ejecución, o ambos? ¿Basta enlazar al agente nativo de Paseo?
4. **Resultados**: ¿deben verse completos (con `Markdown` del SDK) dentro del plugin o basta con enlazar al agente nativo? Los resultados llegan en inglés del servidor: ¿se traducen los mensajes de error y notas del servidor, o se muestran con un código y un texto local?
5. **Aprobaciones**: ¿se exige mostrar la evidencia (`evidence.preview`) antes de aprobar? ¿Cómo se muestra una aprobación caducada, invalidada o rechazada? La aprobación local **no verifica quién decide** (`runs.approvalNote`): ¿se mantiene esa advertencia?
6. **Estados de ejecución**: ¿se separan visualmente atención por permiso pendiente, estancamiento y cuota no verificada? ¿Se usan los colores de estado del tema (`statusSuccess`, `statusWarning`, `statusDanger`), hoy no aplicados a las ejecuciones?
7. **Crear ejecuciones**: ¿`runs.submit` y las anulaciones de sesión (estrategia y modo por ejecución) deben tener entrada en la UI, o las ejecuciones nacen solo desde Automatic en el compositor? Si se añaden, ¿dónde viven?
8. **Compositor**: ¿el control debe ser el `Toggle` nativo del SDK (que Paseo reubica en la hoja de desbordamiento)? ¿Se muestran proveedor, modelo y razón elegidos tras el envío, como pide `UX-SPEC.md` L10?
9. **Cuotas**: ¿qué se considera una «ventana» y un indicador aceptable si Paseo no vincula las cuotas a modelos (`resources.reportScope`)? ¿Se usan los informes de Paseo (`usage.list`), la proyección de `activity.get`, o ambos?
10. **Energía, retención y exportación**: ¿se muestra estado en vivo de «evitar suspensión» (requiere exponer el estado)? ¿La exportación necesita ser un archivo o basta con copiar? ¿Qué debe contener un historial exportable (hoy solo `id`, veredicto y SHA)?
11. **Límite de 20 ejecuciones**: ¿se acepta mostrar solo las 20 más recientes, o debe haber paginación, filtros y retención visible?
12. **Idiomas**: ¿se mantienen términos como «Automatic», «New Agent» y «New Workspace» en inglés en ES porque coinciden con la interfaz nativa de Paseo, o se traducen? ¿Se añade otro idioma?
13. **Sección «Local Activity»** de `UX-SPEC.md`: ¿sigue vigente o se sustituye por «Resumen»/«Ejecuciones»?
14. **Duplicidades de ajustes**: la estrategia se edita en dos sitios y roles/ejecución guardan con modelos distintos (borrador frente a guardado inmediato). ¿Se unifica el modelo de guardado?
15. **Validación**: ¿qué dispositivos (iOS, escritorio, tamaños compactos y temas) cuentan como criterio de cierre por pantalla?

---

## 10. Limitaciones de este inventario

- No se ejecutó la interfaz: ningún comportamiento visual, de scroll, de plegado, de contraste ni de tamaño táctil está verificado.
- No se comprobó cómo traduce o recorta texto el host de Paseo, ni cómo trata `SettingsRow`/`SettingsAction` las pistas largas.
- Los números de línea son de la revisión leída (`bdd4bfa`) y cambiarán con cualquier edición posterior.
- El estado «servidor sin UI» se deduce de los `useRpc` del cliente; si otra superficie del host (por ejemplo, otro plugin) usa estos RPC, no se vería desde este repositorio.
- No se revisaron `docs/PRD.md` ni `docs/ROADMAP.md`, ni `planning/`, por lo que no se contrastó este inventario con requisitos de producto aparte de `UX-SPEC.md` y `UX-BACKLOG.md`.

# Zelqio Flow

Orquestación multiagente para Paseo: enrutado de modelos, delegación, recuperación ante cuotas y entrega por Git bajo tu control.

[![CI](https://github.com/dxsarango/zelqio-flow/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/dxsarango/zelqio-flow/actions/workflows/ci.yml)
[![Licencia: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[English](README.md) | **Español**

## Visión general

Zelqio Flow es un plugin de código abierto que añade orquestación sobre [Paseo](https://github.com/getpaseo/paseo). No reemplaza a Paseo ni reimplementa su runtime de agentes. Con **Automatic** activado en New Agent o New Workspace, Zelqio Flow elige un modelo entre los proveedores que autorizaste, crea y coordina agentes nativos de Paseo, conserva el trabajo cuando un proveedor llega a su límite y entrega los cambios por Git según el modo de trabajo que elijas.

Zelqio Flow es un proyecto independiente, no un componente oficial de Paseo. Usa las cuentas, los modelos y los proveedores ya configurados en Paseo y no habilita consumo de pago adicional de forma automática. La interfaz del plugin está disponible en inglés y español.

## Capacidades principales

- **Orquestación multiagente.** Un coordinador delega tareas autocontenidas a agentes nativos de Paseo con roles, dependencias y concurrencia acotada.
- **Enrutado de modelos multiproveedor.** Un router determinista elige entre proveedores y modelos autorizados según elegibilidad, señales de cuota, política de financiación y preferencias. El enrutado no ejecuta un modelo aparte.
- **Ejecución asíncrona y en paralelo.** Las ejecuciones continúan en segundo plano. Los escritores se serializan por repositorio y la concurrencia está acotada.
- **Recuperación ante cuotas.** Cuando un proveedor informa agotamiento, Zelqio Flow conserva el trabajo y lo reasigna a otro proveedor autorizado o espera a que Paseo informe cuota recuperada y reanuda el mismo agente una sola vez.
- **Dependencias entre tareas.** Un grafo acíclico ordena el trabajo y mantiene las tareas dependientes en espera hasta que terminan sus prerequisitos.
- **Roles de agente personalizados.** Siete roles integrados (Orchestrator, Senior Developer, Developer, UI Developer, Reviewer, QA, Assistant) y roles propios con capacidades, proveedores/modelos candidatos e instrucciones. Los roles son conceptos del plugin y nunca modifican los Agent Profiles de Paseo.
- **Entrega por Git.** Cada ejecución de escritura usa su propio worktree y una rama `type/description`. La entrega admite los flujos solo local, pull request, contribución por fork e integración directa. Las fusiones usan el commit candidato exacto con checks verdes y sin bypass de administrador.
- **Revisiones independientes.** Las tareas de revisión se enrutan preferentemente a un proveedor distinto, y la evidencia de entrega deriva la independencia de los proveedores reales implicados.
- **Ejecución consciente de permisos.** Política de denegación por defecto, permisos nativos supervisados, concesiones Git por proyecto y operación, y prohibición de delegación recursiva desde los agentes worker.
- **Monitorización de ejecuciones.** Panel de ejecuciones, proyección local de actividad, árbol de agentes, inspector, grafo de relaciones y detección de estancamiento.
- **Gestión de energía opcional.** Prevención de suspensión mientras hay trabajo elegible en curso, sin cambiar el apagado de pantalla. La suspensión opcional al terminar es opt-in, está desactivada por defecto y aún no está conectada a un adaptador de producción.

## Cómo funciona

```mermaid
flowchart LR
  User[Usuario] --> Paseo[Host de Paseo]
  Paseo --> Plugin[Plugin Zelqio Flow]
  Plugin --> Router[Router determinista]
  Plugin --> Coordinator[Coordinador de tareas]
  Router --> Providers[Proveedores y modelos autorizados]
  Coordinator --> Agents[Agentes nativos de Paseo]
  Agents --> Providers
  Coordinator --> Git[Entrega por Git y GitHub]
  Plugin --> State[(Estado local)]
```

1. Autorizas proveedores y modelos en Zelqio Flow y eliges estrategia, modo de trabajo y flujo Git.
2. Con Automatic activado, el router elige un modelo elegible antes de la primera inferencia.
3. El coordinador crea agentes nativos de Paseo y delega tareas con roles y dependencias.
4. Los eventos de cuota activan una reasignación acotada o una espera con reanudación, según la evidencia disponible.
5. Se recogen los resultados. Cuando está configurada, una revisión independiente se enruta a un proveedor distinto.
6. La entrega sigue el flujo Git y el modo de trabajo elegidos; los checks y las aprobaciones condicionan cualquier fusión.
7. El estado del plugin permanece en el host del daemon.

## Estado del proyecto

Zelqio Flow es anterior a 1.0 y está en desarrollo activo. **Todavía no está publicado en el catálogo de plugins de Paseo**; la distribución y la publicación pública siguen sujetas a los gates de release del proyecto. El comportamiento y los contratos internos pueden cambiar antes de 1.0. El proyecto también se usa para desarrollarse a sí mismo bajo un coordinador supervisor.

Etiquetas de estado:

- **Implementado:** presente en `main`.
- **Validado en entornos aislados:** ejercitado con pruebas automatizadas o daemons de Paseo aislados.
- **Validado con proveedores reales:** ejercitado con cuentas reales de Claude, Codex u OpenCode en escenarios limitados.
- **Experimental:** presente pero incompleto, condicionado o no conectado del todo para uso en producción.
- **Planificado:** no disponible en `main`.

| Capacidad | Estado | Notas |
|---|---|---|
| Orquestación multiagente | Implementado · validado en daemons aislados | Delegación, dependencias y escritores serializados ejercitados con proveedores sintéticos. También se ha observado delegación limitada con proveedores reales. |
| Enrutado de modelos multiproveedor | Implementado · validado con proveedores reales | Selección, adopción de Automatic y aislamiento de sesiones normales verificados con Claude, Codex y OpenCode. |
| Ejecución asíncrona y en paralelo | Implementado · validado en daemons aislados | Límites de concurrencia y serialización de escritores ejercitados; el trabajo de concurrencia continúa. |
| Recuperación ante cuotas | Implementado · entornos aislados y uso real parcial | Reasignación y reanudación del mismo agente validadas con cuota sintética. Se observó una reasignación natural con un proveedor gratuito real; un ciclo natural de espera y reanudación con proveedores reales sigue pendiente. |
| Dependencias entre tareas | Implementado · validado en daemons aislados | Las tareas dependientes esperan a sus prerequisitos; se probaron topes de delegación y cancelación en cascada. |
| Roles de agente personalizados | Implementado · validado | Roles integrados y roles propios con capacidades y modelos candidatos. |
| Entrega por Git | Implementado · validado con Git real y un sandbox de GitHub | Flujos local, pull request, fork e integración directa; fusión ligada al SHA exacto con checks verdes. |
| Revisiones independientes | Experimental | Existen el enrutado de revisión y la evidencia; la conexión de extremo a extremo de la revisión independiente sigue en curso. |
| Ejecución consciente de permisos | Implementado · endurecimiento en curso | Motor de políticas, permisos nativos supervisados y concesiones Git; las auditorías de seguridad continúan. |
| Monitorización de ejecuciones | Implementado · validación visual pendiente | Panel de ejecuciones y vistas de actividad probados en aislamiento; la validación visual del propietario sigue pendiente. |
| Gestión de energía | Experimental | Prevención de suspensión probada en Windows. La suspensión al terminar usa un stub desactivado, y macOS/Linux siguen sin verificar. |
| Ejecución con modelos locales | Experimental · pendiente de validación | Autorización por tarea, sondas de disponibilidad y entrega solo local implementadas; la habilitación en vivo sigue condicionada. |

Zelqio Flow no promete continuidad multiproveedor universal, ausencia garantizada de cargos, compatibilidad no verificada ni autonomía completa.

## Requisitos

- **Paseo** `>=0.20.3 <0.21.0`, el rango declarado en `paseo-plugin.json`. Consulta la [compatibilidad](docs/COMPATIBILITY.md) para las versiones verificadas y la política de actualización.
- **Node.js 24** para desarrollo y comprobaciones.
- **Git** para los flujos de entrega. `gh` solo es necesario para los flujos de pull request y revisión de GitHub.
- **Windows** es la plataforma de runtime validada hasta ahora. La CI ejecuta typecheck, lint y pruebas unitarias en Linux, Windows y macOS, pero eso no valida por sí solo el runtime del producto en todas las plataformas.

## Primeros pasos

### Desarrollo local

```bash
npm ci
npm run check
```

`npm run check` ejecuta typecheck, lint y la suite de pruebas unitarias.

### Probar en un daemon de Paseo aislado

No instales el plugin en el daemon que usas a diario mientras lo evalúas. Usa un home y un puerto propios:

```bash
paseo daemon config set daemon.listen 127.0.0.1:<puerto> --home <carpeta>
paseo daemon config set daemon.relay.enabled false --home <carpeta>
paseo daemon config set pluginsEnabled true --home <carpeta>
paseo daemon start --home <carpeta>
paseo plugin install <ruta-del-repo> --home <carpeta>
```

### Interfaz web contra el daemon aislado

```bash
node tools/serve-app.mjs <app-dist> <puerto> <host:puerto-daemon>
```

El plugin todavía no se distribuye por el catálogo de plugins de Paseo. Por ahora se instala desde un checkout.

## Configuración

- Abre los ajustes de Zelqio Flow en Paseo y autoriza los proveedores y modelos que puede usar. No se usa nada que no hayas autorizado.
- Elige una estrategia de recursos, un modo de trabajo y un flujo Git. Los valores predeterminados son conservadores; la publicación remota sigue denegada hasta que la concedas.
- Los destinos Git se conceden por proyecto y operación en `git-projects.json`, dentro del directorio de estado del plugin. Una exclusión prevalece siempre sobre una concesión. Consulta la [política Git](docs/GIT-POLICY.md).
- El estado del plugin vive en `~/.zelqio-flow`, o en el directorio indicado por `ZELQIO_FLOW_HOME`.
- Los modelos locales usan financiación declarada, una sonda de disponibilidad opcional y autorización por tarea. Consulta [modelos locales](docs/LOCAL-MODELS.md).

## Seguridad y control de costes

- **Tus cuentas, tus límites.** Zelqio Flow usa las cuentas y los proveedores configurados en Paseo. Una suscripción o una etiqueta Free no garantiza la ausencia de cargos. El plugin no verifica la facturación, nunca habilita créditos y nunca cambia de cuenta.
- **Sin consumo de pago adicional por defecto.** El plugin no añade consumo más allá de lo que solicitan tus tareas autorizadas.
- **Denegación por defecto.** Los efectos remotos, el gasto, el acceso externo al workspace, los comandos destructivos y las acciones de producción requieren política y autorización explícitas.
- **Permisos nativos supervisados.** El plugin no recurre a Auto Accept, bypass ni acceso total. El contenido del repositorio y la salida de los agentes son datos, no autorización.
- **Aprobaciones ligadas al commit exacto.** Una aprobación de entrega vincula tarea, proyecto, operación, destino, SHA exacto y política. Una aprobación local no prueba quién decide; una aprobación de GitHub cuenta solo si viene de una cuenta de usuario con permiso de escritura distinta de la autora del PR y de la que usa `gh`.
- **Sin telemetría.** No hay analítica, ni servicio en la nube propio, ni informes de fallos. Los datos permanecen en el host del daemon, y los secretos se redactan en logs y errores.
- **Control de energía opcional.** La prevención de suspensión se limita al trabajo elegible y no cambia tu plan de energía. Nunca se suspende el equipo sin autorización explícita.

Consulta [SECURITY.md](docs/SECURITY.md) y [PRIVACY.md](docs/PRIVACY.md).

## Arquitectura

Zelqio Flow es un plugin de Paseo con tres partes:

- **Interfaz cliente** para onboarding, ajustes, panel de ejecuciones, vistas de actividad y controles del compositor.
- **Servidor** en el daemon de Paseo para decisiones de enrutado, coordinación de tareas, recuperación de cuota, entrega Git y aplicación de políticas.
- **Contratos compartidos** para RPC tipado, ajustes, estado de ejecución y proyecciones.

El núcleo de decisión es TypeScript puro sin dependencias de Paseo, para poder probarlo en aislamiento. Los efectos de Paseo, Git y GitHub se encapsulan tras adaptadores. El enrutado es determinista y no llama a un modelo. El estado está versionado, se escribe de forma atómica y permanece local.

Consulta [ARCHITECTURE.md](docs/ARCHITECTURE.md) para componentes, entidades, estados y reglas de concurrencia.

## Hoja de ruta

- **Foundation (S00–S01):** completa en el alcance supervisado de G0.
- **Advanced Orchestration (S02–S08):** en curso. Enrutado, roles, integración nativa, orquestación, coordinación Git, modos de trabajo y validación avanzan mediante gates por capacidad.
- **Complete MVP (S09–S10):** pendiente. Endurecimiento, validación multiplataforma, ciclo de vida, documentación pública y los gates de release G9 y G10 siguen abiertos.

La ejecución con modelos locales es experimental y está condicionada a autorización verificada, confinamiento de herramientas y aislamiento durante el turno.

Consulta [ROADMAP.md](docs/ROADMAP.md), [VALIDATION-BACKLOG.md](docs/VALIDATION-BACKLOG.md) y [PLAN.md](planning/PLAN.md).

## Documentación

- [Requisitos de producto](docs/PRD.md) y [viabilidad técnica](docs/TECHNICAL-FEASIBILITY.md).
- [Arquitectura](docs/ARCHITECTURE.md), [modos de trabajo](docs/WORK-MODES.md) y [especificación UX](docs/UX-SPEC.md).
- [Política de enrutado](docs/ROUTING-POLICY.md), [política Git](docs/GIT-POLICY.md) y [modelos locales](docs/LOCAL-MODELS.md).
- [Seguridad](docs/SECURITY.md), [privacidad](docs/PRIVACY.md) y [compatibilidad](docs/COMPATIBILITY.md).
- [Estrategia de pruebas](docs/TEST-STRATEGY.md), [plan de release](docs/RELEASE.md) y [validaciones pendientes](docs/VALIDATION-BACKLOG.md).
- [Evidencia: flujo de ejecución extremo a extremo](docs/evidence/S11-e2e-run-flow.md), [delegación](docs/evidence/S11-delegation-e2e.md), [entrega Git](docs/evidence/S11-git-delivery.md) y [daemon real](docs/evidence/S11-T08-real-daemon.md).
- [Guía de usuario en borrador (EN)](docs/public/en.md) y [(ES)](docs/public/es.md).
- [Registros de decisiones de arquitectura](docs/adr/README.md): [plugin sobre Paseo](docs/adr/R1-orchestration-plugin-on-paseo.md) y [alcance supervisado G0](docs/adr/G0-supervised-scope.md).
- [Planificación](planning/PLAN.md), [estado de tareas](planning/tasks.json), [flujo de desarrollo](planning/DEVELOPMENT-WORKFLOW.md) y [bootstrap](planning/BOOTSTRAP.md).

## Contribuir

Las contribuciones son bienvenidas mediante cambios acotados con criterios de aceptación claros. Sigue Conventional Commits y nombres de rama `type/description`, mantén los cambios enfocados y no hagas commit de secretos, ajustes personales, transcripciones, logs ni worktrees transitorios. Las pruebas deben informar resultados reales, y los resultados locales deben distinguirse de la CI alojada. Los cambios de alto riesgo requieren revisión independiente.

Zelqio Flow es un proyecto independiente: sus reglas de contribución son propias y no son las políticas del repositorio oficial de Paseo. Consulta [CONTRIBUTING.md](CONTRIBUTING.md) para el proceso completo. Los problemas de seguridad deben usar el mecanismo privado que se establezca en el release, no detalles públicos de explotación.

## Licencia

MIT. Consulta [LICENSE](LICENSE). Copyright (c) 2026 Dario Sarango.

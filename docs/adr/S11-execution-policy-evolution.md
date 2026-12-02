# S11-T09 · Evolución de la autorización de ejecución

El propietario autorizó el 2 de diciembre la evolución hacia políticas independientes del proveedor y de la financiación. Este ADR complementa el [gate de S11-T09](S11-local-execution-policy.md) y conserva los hallazgos de la [investigación de runtime](../evidence/S11-local-execution-confinement.md). Hyper-V, Windows Sandbox y el hook de arranque de Paseo pasan a ser alternativas opcionales. El plugin puede operar con los permisos nativos de un único proveedor y retener las operaciones que dependan de una intervención. El gate de una operación desatendida exige acreditar sus efectos, permisos y recuperación según riesgo.

| Dónde | Clasificación | Dirección |
|---|---|---|
| server/router.ts, RunManager.proposeLocal, shared/settings.ts | Exclusiones de roles y capacidades ligadas a financiación local | Sustituir progresivamente por política explícita y prueba de capacidades. Conservar los rechazos efectivos en configuraciones antiguas durante la transición. |
| RunManager.adopt, launch y fallback | La clasificación local dispara el control de admisión. localOnly preserva un destino exclusivo cuando se autorizó así. | Aplicar el control de admisión en cada entrada según política. Mantener la vinculación del destino, la exclusión de nuevas operaciones y la prohibición de fallback no autorizado. |
| RunManager.delegate y settingsForRun | Las restricciones de una concesión local terminan ligadas al tipo de registro | Separar delegación y Git como permisos explícitos de la tarea. Mantener las restricciones actuales de los registros antiguos. |
| LocalPolicyUsage, scopeDigest y RunLocalAuthorization | Cupo persistente, revisión, caducidad y autorización individual genéricos en esencia | Evolucionar estos contratos en el mismo flujo y sin otorgar acceso por migración. |
| AgentPort y OpenCode/Paseo | El modo y las herramientas efectivas son capacidades del adaptador | Usar permisos nativos. Una espera de permisos conserva el turno y deja avanzar trabajo independiente cuando hay cupo. Un worktree protege el checkout, y la comprobación Git valida el candidato tras el turno. |
| Consumo, Git y autorización de modelo | Autoridades independientes | Mantener opt-in económico y autorización Git independientes de Ask, Allow y Deny. |

Los hallazgos de acuse perdido y procedencia en el PR #155 siguen abiertos. Antes de habilitar una autorización desatendida se requiere una fuente verificable, conciliación de intentos, límites efectivos y revisión sobre el candidato. La autorización de modelo se presenta en las superficies aprobadas de Zelqio Flow mientras Paseo solo permita observar o contestar solicitudes nativas ya existentes. La configuración de esta instalación conserva Ask per task y las restricciones de MiMo.

Validación pendiente: una ruta exclusivamente local, una ruta exclusivamente gratuita y un proveedor único. Cada escenario debe probar el flujo con las capacidades efectivas, las restricciones de Git y el comportamiento ante falta de cuota o permiso. Las pruebas sintéticas y las ejecuciones con un proveedor real se registran por separado.

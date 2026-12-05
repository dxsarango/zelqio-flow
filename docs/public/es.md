# Zelqio Flow — guía de usuario (borrador, ES)

> Borrador preparado antes del gate G9. Solo afirma lo que el repositorio documenta hoy; lo que el [README](../../README.md) marca como pendiente no se describe como disponible. Versión en inglés: [en.md](en.md).

Zelqio Flow es un plugin de Paseo. Con **Automatic** activado en New Agent o New Workspace elige un modelo entre los que autorizaste, crea y coordina agentes nativos de Paseo y, si un proveedor llega a su límite, conserva el trabajo y lo reasigna a otro proveedor autorizado o espera a que Paseo informe cuota recuperada.

## Instalación
- Requisitos: Paseo dentro del rango declarado en `paseo-plugin.json` (hoy `>=0.17.4 <0.20.0`); Node.js 24 para las comprobaciones de desarrollo.
- Pruébalo primero en un daemon aislado (home y puerto propios), nunca en el daemon de uso diario: `paseo plugin install <ruta-del-repo> --home <carpeta>` tras iniciar `paseo daemon start --home <carpeta>` con `pluginsEnabled true`.
- Reglas de compatibilidad y procedimiento de actualización: [COMPATIBILITY](../COMPATIBILITY.md).

## Configuración
- En los ajustes de Zelqio Flow dentro de Paseo, autoriza los proveedores y modelos que puede usar. No se usa nada que no hayas autorizado.
- Los destinos Git se conceden por proyecto y operación; una exclusión prevalece sobre una concesión ([GIT-POLICY](../GIT-POLICY.md)).

## Modos de trabajo
| Modo | Gate humano | Entrega |
|---|---|---|
| Review First (predeterminado) | Cada integración final | Evidencia y aprobación ligada al commit exacto |
| Auto Merge | Ninguno, salvo que la política lo exija | Fusión automática con checks verdes |
| Smart Review | Cuando el diff real lo justifica o lo pides | Preview/diff; iteraciones en la misma rama/PR |
| Autopilot | Solo bloqueos de seguridad, permisos o externos | Resultado funcional, Git discreto |

Ningún modo salta protecciones del repositorio ni checks requeridos. Detalle: [WORK-MODES](../WORK-MODES.md).

## Git y permisos
- Flujos: solo local, pull request, contribución por fork, integración directa (solo si está autorizada y permitida).
- Fetch, rama, commit, push, PR, merge y limpieza son autorizaciones separadas.
- La fusión usa el commit exacto con checks verdes y sin bypass de administrador.
- La aprobación local la registra quien alcance los RPC del plugin; no prueba quién decide. Las aprobaciones de GitHub cuentan solo si vienen de una cuenta de usuario con permiso de escritura distinta de la autora del PR y de la que usa `gh`.
- Los agentes usan permisos nativos supervisados; el contenido del repositorio y la salida de los agentes son datos, no autorización. Solo el coordinador con autoridad verificada puede delegar, cancelar o recolectar resultados; los workers no delegan. Ver [SECURITY](../SECURITY.md).

## Privacidad
Sin telemetría, cuentas ni servicio en la nube. Los datos permanecen en el host del daemon. Los proveedores de modelos en la nube y GitHub reciben lo necesario para las tareas autorizadas. Ver [PRIVACY](../PRIVACY.md).

## Solución de problemas
- El plugin no carga: comprueba la versión de Paseo frente al rango del manifiesto y que `pluginsEnabled` sea true.
- Una ejecución está en espera: el proveedor llegó a su límite; se reanuda cuando Paseo informa cuota recuperada o se reasigna si hay otro proveedor autorizado.
- Una entrega queda en revisión con un código (por ejemplo `awaiting_github_review`, `protections_unverified`): el plugin no pudo verificar las protecciones o aprobaciones exigidas y no fusiona.

## Límites
- La recuperación de cuota con proveedores reales y la reapertura de sesiones cerradas siguen pendientes de validación en uso real.
- Power Management es opcional; no se suspende el equipo sin autorización explícita.
- La aprobación local no verifica identidad.

## Desinstalación
Retira el plugin con los comandos de plugins de Paseo. Zelqio Flow guarda su estado en el home del daemon y no modifica repositorios ni datos de Paseo que no hayas autorizado. El procedimiento probado de desinstalación y rollback forma parte de S09-T05 y sigue pendiente.

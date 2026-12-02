# S11-T09 · Políticas de autorización de modelos locales

Estado al 2 de diciembre de 2026: implementación y verificación aislada autorizadas por el propietario. Integración de seguridad aprobada expresamente y fusionada en el PR #155 tras revisión independiente y cuatro checks protegidos sobre el SHA candidato. Habilitación en vivo bloqueada por los controles de servidor, herramientas y aislamiento descritos abajo. G0 conserva el alcance Foundation. G9 y G10 mantienen sus criterios y aprobaciones.

La implementación usa las concesiones individuales existentes, distingue la revisión de la política y conserva el contador de concesiones por identificador de ventana al purgar historial. El runtime debe comprobar la autorización al despachar, aplicar el presupuesto y mantener la sesión acotada. Una creación sin acuse conserva el cupo hasta reconciliar el agente de Paseo. Una entrega de escritura se conserva para revisión independiente.

## Autoridades y condiciones de habilitación

- Autorización de modelo: el propietario decide el destino y alcance. Una política persistente requiere procedencia verificable de la decisión y una ruta de revocación efectiva hasta el despacho. La confirmación de la RPC existente es local y su actor es no verificado.
- Permisos de herramientas: el runtime debe verificar el entorno efectivo y restringir archivos y operaciones, impedir publicación, delegación, fallback a la nube y reintentos autónomos, y hacer cumplir el presupuesto. El modo plan y el worktree son condiciones de colocación y ejecución supervisada. Hace falta una frontera de seguridad que cubra las herramientas nativas, procesos y red.
- Entrega Git: solo local, dentro del alcance y con evidencia de revisión independiente antes de integrar. La comprobación del candidato Git se ejecuta después del turno.

Mientras falte esa superficie verificada, las políticas de permiso quedan en Ask per task en el adaptador de producción. El candidato integrado expone el contrato y los controles de seguridad. La capacidad de ejecución por política sigue bloqueada. El siguiente gate técnico requiere pruebas negativas en daemon aislado de la procedencia de la decisión, revocación y caducidad en despacho, límite persistente, no ampliación de permisos y acotación efectiva de los efectos. La habilitación requiere también CI protegida sobre el SHA exacto y una comprobación funcional.

## Ventana autorizada

Dos horas desde la activación legítima, para Zelqio Flow y MiMo Local (`opencode/llamacpp/mimo-9b-local`). Developer y tareas de solo lectura con capacidades ya validadas, únicamente backlog pequeño y de bajo riesgo, una ejecución local a la vez, diez minutos por tarea como máximo, worktree aislado para escritura, entrega exclusivamente local y verificación independiente. El supervisor puede seleccionar tareas independientes. MiMo carece de delegación y reintentos autónomos. Se excluyen cambios en seguridad, permisos, autenticación, persistencia y routing durante sus turnos. Se permite finalizar una tarea en curso dentro de su presupuesto. Al vencer, vuelve Ask per task. La ventana carece de renovación automática. Allow always queda fuera de la autorización.

La [investigación de confinamiento](../evidence/S11-local-execution-confinement.md) documenta la superficie de Paseo, las reglas de OpenCode y las opciones de Windows. La comprobación funcional con confinamiento y la habilitación siguen pendientes.

El [ADR de evolución](S11-execution-policy-evolution.md) registra la dirección y separa autonomía de orquestación, permisos de herramientas y confinamiento opcional. El gate de habilitación sigue abierto.

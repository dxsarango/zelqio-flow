# Paseo 0.19.1 · Actualización nativa y compatibilidad de Zelqio Flow

## Instalación habitual observada

El cliente Windows y el daemon reportaron 0.19.1 tras la actualización nativa. La instalación de Flow seguía apuntando al SHA `8af2603ed93eaff7396a12c5faf67166330b9259`, con dependencia del SDK 0.17.4. El manifiesto `>=0.17.4 <0.19.0` impidió cargar el plugin y exponer sus herramientas y superficies.

Persistieron 105 ejecuciones, el vínculo de la sesión nativa con su run entregado y los ajustes Pull request, Ask per project, Ask per task y consumo adicional desactivado. El run histórico entregado carece de autoridad activa aunque continúe su sesión de Paseo. El catálogo nativo 0.19.1 volvió a enumerar proveedores y modelos; la disponibilidad del catálogo sigue siendo distinta de la autorización de un modelo. La instalación habitual se conservó para una ventana de actualización segura.

El PR #158 se integró en `d60b93d91b1895bd428907734c3a52b08d8dcf4b` con el árbol exacto revisado `8ac1e900bd1320963dd51eb555cfeac94b783bfd`. Ese árbol aún contiene el límite incompatible del manifiesto.

## Pruebas aisladas

- SDK, daemon y CLI oficiales 0.19.1. Sin inferencia externa. Los escenarios sintéticos verificaron instalación, ejecución normal, selección manual intacta, Automatic y reasignación, cancelación de dos turnos nativos y exclusión de un hijo en cola. S6, en un home limpio, restauró el mismo agente y entregó tras reiniciar con un solo intento. Una ejecución conjunta de S5 y S6 dejó la cuota del fixture agotada para S6; se comprobó S6 de forma independiente.
- `DaemonClient.switchAgentProvider` cambió de proveedor sintético conservando el ID del agente y los resultados de ambos proveedores en el historial del host. Una solicitud en `queue` ya observada antes de reiniciar se despachó una sola vez después.
- En el cliente web oficial 0.19.1 con perfil desechable se aprobaron las siete superficies: Shell y Overview, Runs, Agents, Resources, Settings, Setup y Composer. El borrador pasó de Disabled a Automatic y se conservó sin enviar. La aprobación de ejecución del plugin se realizó solo en el host sintético.
- Typecheck, lint, integridad de planificación y 24 pruebas focalizadas. La sonda adicional de arranque del daemon mínimo 0.17.4 agotó el tiempo de disponibilidad en el entorno actual antes de instalar el candidato. Se conserva la evidencia anterior de esa versión.

## Incorporación por capacidad

| Capacidad | Reutilización y límite |
|---|---|
| Cambio de proveedor e historial en el host | La interfaz cliente `DaemonClient.switchAgentProvider` permite conservar el hilo. La superficie alta `PaseoAgentHandle` disponible para plugins carece de ese método. Mantener el adaptador actual y la selección autorizada de proveedor y modelo. Usar historial acotado para evidencia y contexto. |
| Colas persistentes | `PaseoAgentHandle.queue` permite observar, suscribirse, retirar y promover entradas en esta versión. Conciliar por ID estable con el journal de Zelqio antes de reenviar o retirar. El mensaje en cola carece por sí solo de autorización de despacho y de prueba de ejecución exacta una vez frente a todos los fallos. |
| Steer, queue e interrupt | Solicitar comportamiento explícito en cada operación que lo requiera. El changelog describe steer con caída a queue para mensajes de agentes; algunos comentarios del SDK describen los valores anteriores. Validar acuses, turno vigente y proveedor efectivo antes de usar una de estas rutas como cierre de cancelación o relevo. |
| Finalización y ciclo de vida | Aprovechar los eventos `agent.turn.after`, creación, apertura, permisos y cierre, y la observación de finalización que expone el SDK. Las notificaciones sirven para despertar la reconciliación, con deduplicación y lectura de estado posterior. |
| Reinicio y sucesión | Correlacionar el agente, turno, entrada de cola e intento con una época vigente. La recuperación automática del PR #156 conserva su bloqueo hasta verificar exclusión de autoridad, revocación por época, conciliación de efectos y permisos y ausencia de despachos duplicados con dos daemons. Los gates de S11-T09 siguen separados. |

Paseo introdujo además una confirmación de ejecución de plugins por host en el cliente. Esa aprobación del propietario conserva su alcance y no se automatiza en la instalación habitual. [Changelog oficial de Paseo 0.19](https://paseo.sh/changelog#paseo-019)

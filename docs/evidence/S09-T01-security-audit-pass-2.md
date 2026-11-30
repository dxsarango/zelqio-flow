# S09-T01: auditoría de seguridad, pasada 2 (2026-11-30)

Revisión estática de solo lectura hecha por un agente Codex independiente (proveedor distinto al que escribió la mayor parte del código) sobre `main` en `da5bfab`. No se ejecutó código ni red. La pasada 1 (Claude, #112 y #114) cubrió el escalado de modo de sesión, la redacción de secretos, el `cwd`, la búsqueda de ejecutables y la configuración Git insegura; esta pasada cubrió los journals, el store, la retención, las aprobaciones, la delegación, el puerto de agentes, los RPC y el cliente.

| # | Severidad | Hallazgo | Decisión |
|---|---|---|---|
| 1 | Alta | `deliveries.decide` no verifica quién decide: un cliente con acceso a los RPC y a `runs.list` puede aprobar una fusión de Review First | Límite ya documentado de la aprobación local. Mitigación: la aprobación local solo autoriza la fusión si la concesión del proyecto lo permite expresamente (por defecto no); la vía verificada es la revisión nativa de GitHub (Tier 1, en curso) |
| 2 | Alta | La rama base del PR puede cambiar entre la última validación y la fusión; `--match-head-commit` solo protege el SHA | Aceptado como límite de la API de GitHub (la fusión no admite precondición sobre la base); la revalidación inmediata antes de fusionar ya compara base y SHA base. Se documenta |
| 3 | Media | El borrado de `node_modules` tras la retirada podría seguir una *junction* de Windows | Se corrige: solo se borra si cwd y `node_modules` son directorios reales |
| 4 | Media | El push directo no condiciona el SHA remoto previo | Pendiente de evaluar: exigir el SHA previo exacto sin usar fuerza |
| 5 | Media | Un agente nativo con padre y metadatos Automatic puede adoptarse como raíz y saltarse el límite de delegación | Se corrige: no se adopta un agente que tenga padre |
| 6 | Media | Un fallo de lanzamiento deja el intento en `reserved` y agota los cupos | Se corrige: se cierra como `not_launched` y el reinicio reconcilia también ejecuciones terminales |
| 7 | Media | Una intención Git que nunca se ejecutó bloquea el repositorio; la reconciliación incierta se consulta sin límite | Se corrige: estado `aborted`, presupuesto de reintentos y retención de entradas resueltas |
| 8 | Media | El borrado total puede tratar un estado ilegible como vacío tras volver a una versión anterior | Se corrige: lectura válida de todos los journals antes de borrar |
| 9 | Media | Una purga interrumpida deja datos en el respaldo `.bak` | Se corrige: limpieza reanudable del respaldo |
| 10 | Media | `runs.list` envía el prompt completo, el contexto de relevo y la respuesta aunque la pantalla muestre extractos | Pendiente: listado paginado con extractos (se diseña con la revisión de interfaz S08-T04) |

**Controles comprobados y sólidos según la auditoría:** identidad de las herramientas de delegación derivada del contexto de Paseo, con raíz, dependencias y cupo comprobados en la misma cola; watchdog con evidencia fresca de la época correcta y presupuesto de reintentos; mutaciones del store que rechazan datos corruptos; exportación manual limitada a id, veredicto y SHA; resultados tratados como texto en la interfaz y enlaces de PR limitados a HTTPS en `github.com`.

**Limitaciones:** revisión estática; el hallazgo 2 y el 4 dependen del comportamiento de GitHub y de Git que no se probó contra un remoto real en esta pasada.

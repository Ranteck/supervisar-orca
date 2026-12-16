# Supervisar para Orca

> **Espejo:** este repositorio es un espejo de la carpeta `supervisar-orca/` en [Ranteck/project-supervisor](https://github.com/Ranteck/project-supervisor). Los cambios y pull requests se hacen allá; el resto de este README sigue valiendo para instalarlo suelto.

**Preguntas pendientes** ("Te necesitan N") cuenta las preguntas y los conflictos de proyectos desplegados; el estado vacío aparece solo si no queda ninguna pregunta ni conflicto, plegado o no, y ninguna lectura falló. Cada proyecto es un plegable con su cantidad que el panel recuerda, y cada fila muestra el inicio de la pregunta, el orquestador y la antigüedad, ordenadas de la más vieja a la más nueva. Las preguntas de orquestadores caídos quedan bajo **Sin nadie esperando**, fuera del contador.

Tocá una fila para ver la pregunta completa y su contexto. En un conflicto, el detalle muestra las respuestas recibidas con su origen y te deja tocar la opción que vale o escribir otra respuesta (sale como definitiva), o marcarlo como resuelto. La estrella y "Recomendada" marcan la opción recomendada. Tocá una opción para enviarla. Para dar otra respuesta, escribí una línea de hasta 500 caracteres y mandala con **Enviar** o Enter. **Ya resuelta** retira la pregunta sin avisarle al orquestador después de tocar **Confirmar**. **Ir a la pestaña** la enfoca si sigue abierta. Durante el envío se bloquean los controles. Si se confirma, el panel lo avisa y abre la siguiente pregunta de un proyecto desplegado o vuelve a la lista. Si falla, el panel muestra el error, conserva el borrador y permite reintentar.

El panel consulta al abrirse, al pulsar **Actualizar** (⟳) o después de un cambio de estado de un agente. Los eventos se agrupan durante cinco segundos y el worker inicia como máximo una ronda por minuto. Si pedís otra lectura dentro de ese minuto, el panel conserva la vista anterior hasta que llegue la lectura programada. Reiniciar el worker fuerza una lectura nueva.

## Instalación de desarrollo

Requiere Orca 1.4.260 o posterior, Git y Python 3. El plugin incluye `scripts/estado`, `scripts/avisos` y `scripts/responder`.

Desde este directorio:

```sh
orca plugin dev load . --json
```

Orca muestra los permisos y el comando con `--approve` para aceptar esa huella. Una vez aprobado:

```sh
orca plugin open local.supervisar-orca --panel pendientes
```

Para retirar el plugin de desarrollo, ejecutá `orca plugin dev unload . --json`. Orca carga los archivos TypeScript directamente.

## Vigía

La barra de estado muestra el total de preguntas abiertas y se oculta cuando llega a cero. El vigía reevalúa los proyectos cuando
Orca informa un cambio de estado y en el próximo vencimiento. **Umbral de espera** vale 15 minutos
por defecto. **Solo registrar despertares** (`dryRun`) viene activado. Para habilitar los envíos,
desactivá esa opción en **Configuración → Plugins → Supervisar**. Los hallazgos y su ruta aparecen
en `orca plugin logs local.supervisar-orca`.

El vigía verifica la pestaña y su estado en el workspace de destino, incluso en segundo plano.
Para las condiciones a–f, si la pestaña desapareció, está ocupada, bloqueada o muestra un diálogo
de permisos, busca un supervisor disponible. Envía un correo de Orca de tipo `handoff` al run
elegido desde una terminal temporal del plugin. El asunto empieza con `vigía:` y el cuerpo contiene
los IDs de evidencia.
La causa queda registrada cuando el comando confirma el envío. El envío por correo permite
llegar a workspaces en segundo plano. El host de Orca restringe
[`terminal.sendText`](https://github.com/stablyai/orca/blob/9f7eeea4f87e80640d5db17f23b96cc337fdb648/src/main/plugins/workers/host-api/plugin-host-method-bindings.ts#L199)
al workspace enfocado.

En la condición g, el vigía envía el despertar exclusivamente al run del orquestador quieto con
correo pendiente. A los dos minutos envía al supervisor un aviso `vigía: orquestador quieto`
con el run y el resultado. Si falla el despertar, registra el fallo y avisa enseguida.

## Permisos

| Permiso | Uso |
| --- | --- |
| `workspace:read` | Descubrir proyectos Git locales y un workspace local donde abrir la terminal de lectura. |
| `agent:read` | Recibir cambios de estado y programar la actualización. |
| `terminal:send` | Abrir y cerrar terminales temporales para leer estado y enviar correo cuando está habilitado. |
| `terminal:read` | Leer el resultado de la terminal temporal. |
| `storage:own` | Recordar las causas ya notificadas mientras sigan presentes y guardar los episodios de la condición g hasta notificar su resultado. |
| `settings:own` | Leer el umbral y el modo de prueba. |

La lectura de estado agrupa los proyectos Git locales en una terminal temporal, en el primer workspace local que devuelve Orca. Cada consulta usa su propio directorio de trabajo. El comando comprueba `supervisar/run` en el directorio común de cada repo y ejecuta `estado --json` en los registrados. Cuando el vigía tiene proyectos que observar, consulta el correo en otra terminal temporal. El panel muestra las preguntas y los conflictos que devuelve `estado`. Un error de estado o una salida que no entra en el búfer aparece en el proyecto afectado. El worker conserva la última vista en memoria durante la ventana de refresco. Al responder desde el panel o el bot, el worker corre `scripts/responder`, que manda el reply y anota el canal en `supervisar/respuestas.jsonl` del directorio común de git.

## Pruebas

```sh
orca plugin test . --json
orca plugin check . --json
```

## Preguntas en el celular

Debajo de la lista, en el plegable **Bot del celular** (cerrado resume **Al celular: al
instante** o **Al celular: las que esperan más de n min**), están el interruptor **Fuera de la PC**
(arranca apagado y se guarda al reiniciar Orca) y **Reiniciar chat del bot**. Junto al
interruptor, el panel muestra cuándo reenvía: encendido dice **Al celular: al instante**; apagado
con el **Umbral del bot (minutos)** (`botThresholdMinutes`) en `0` (valor por defecto), **Al
celular: al instante, también con esto apagado**; y con un umbral `n` mayor que cero, **Al
celular: las que esperan más de n min**. Cuando **Fuera de la PC** está encendido, arriba de la
lista aparece una línea con el botón **Volví** para apagarlo. En **Configuración → Plugins →
Supervisar** podés cambiar ese umbral y el **Nombre del bot** (`botName`), que por defecto es
`Supervisor`.

Las preguntas llegan al Inicio del bot, sin abrir pestañas nuevas, y aparecen en **Te necesita**
en la app de Orca. Respondé tocando el botón de la opción. Escribir en el ítem no cuenta como
respuesta. El `SOUL.md` del bot lleva la regla de solo publicar y cerrar estos ítems, sin
responderlos. El worker lee tu elección y la manda al orquestador.

Cada pregunta suma unos 3 mil tokens al contexto del bot. Para renovarlo, el worker reinicia el
Inicio la primera vez que lo usa y cada 12 preguntas. También podés pedirlo con **Reiniciar
chat del bot**. El pedido se guarda y se procesa en una tanda de envíos. El reinicio espera si
alguna pregunta todavía espera su ítem. El automático espera además a que pasen 5 minutos sin
actividad en el Inicio.

Si queda un envío o una respuesta sin confirmar, una elección rechazada o un ítem que apareció en otro chat, el
panel lo muestra con su motivo. Para volver a intentar un envío sin confirmar, tocá **Reintentar**.

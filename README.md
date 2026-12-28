# Supervisar para Orca

> **Espejo:** este repositorio es un espejo de la carpeta `supervisar-orca/` en [Ranteck/project-supervisor](https://github.com/Ranteck/project-supervisor). Los cambios y pull requests se hacen allá; el resto de este README sigue valiendo para instalarlo suelto.

**Preguntas pendientes** ("Te necesitan N") cuenta las preguntas, los conflictos y los avisos de pestaña de proyectos desplegados; el estado vacío aparece solo si no queda ninguno, plegado o no, y ninguna lectura falló; si en esas condiciones alguna fila de **En espera**, **Cerrada**, **Suspendido** o **Dormida** lleva la marca **Te toca**, en su lugar aparece «Te toca algo más abajo». Si hay algo de eso en proyectos plegados, debajo del título aparece cuántos son («1 plegada», «3 plegadas»). Una línea separa la cabecera de la lista. Cada proyecto tiene un rótulo chico con su cantidad y a la derecha un botón que lo pliega o despliega (tocar el nombre no hace nada); el panel recuerda lo plegado. Cada fila de pregunta lleva un ícono y muestra el inicio de la pregunta, el orquestador («Sin trabajo anotado» si no se sabe cuál es) y la antigüedad, ordenadas de la más vieja a la más nueva. Antes de las preguntas de su proyecto salen, con un ícono de terminal a la izquierda y un «?» a la derecha, los **avisos de pestaña** que arma `estado`: «Pide permiso para correr git push» (o «Frenada por un permiso», si no se sabe qué pide), «Frenada por el cartel de modo automático» y «Te preguntó algo sin mandarlo», con el nombre de la pestaña y desde cuándo, del más viejo al más nuevo. De un comando se ve, como mucho, el programa y un subcomando conocido; ante la duda, «correr un comando». No se contestan en el panel: tocarlos lleva a la pestaña, y no muestran el texto del cartel. El aviso tocado sale de la lista y de las cuentas; si a los 3 minutos la pestaña sigue en el mismo cartel, vuelve solo, y si falla la lectura del panel, vuelve enseguida. Durante esos 3 minutos nada muestra que sigue frenada. Un cartel nuevo aparece enseguida. Suman al título, al proyecto, a las plegadas y al número de la barra de estado; el bot y Telegram no los reciben. Mientras haya proyectos, el panel vuelve a leer a los 4 minutos aunque no haya actividad. Los trabajos quietos van debajo de las preguntas, en el recuadro **Trabajos quietos**, en cuatro grupos: **En espera**, **Cerrada, no sigue sola**, **Suspendido** y **Dormida, se despierta sola** (acá, **Cerrada** y **Dormida**). Los trabajos caídos (sin pestaña, o con una que quedó sin agente, y sin pausa) quedan bajo **Cerrada**, fuera del contador, con un aviso si tenían preguntas. Los trabajos en pausa y sin pestaña van aparte, bajo **Suspendido**, sin límite de días y sin sumar al contador, aunque sus preguntas siguen en la lista y cuentan; reabrir uno no le saca la pausa, que se saca desde el supervisor. **En espera** es una lista plegada que solo se lee, sin sumar al contador: cada trabajo abierto cuyo orquestador está quieto, con la pestaña dormida o no (una despierta sin agente a la vista no aparece), con su nombre y qué espera (tu respuesta a una pregunta, que elijas entre tus respuestas, que el orquestador lea la que diste, el motivo que avisó, o «No avisó qué espera»); la arma `estado`, y con una versión que no la informa el grupo no aparece. Si contestás o resolvés desde el panel la pregunta o el conflicto que nombra una fila de **En espera** con **Te toca**, la fila desaparece en el momento; si el trabajo sigue quieto, vuelve en la próxima lectura con lo que espera ahora. En los otros grupos la marca queda porque todavía hay que reabrir el trabajo o despertar la pestaña. Cada fila de **Cerrada**, **Suspendido** y **Dormida** dice además qué espera el trabajo y, si es un motivo avisado y no se sabe desde cuándo está quieto (también en una dormida sin agente a la vista), hace cuánto lo avisó; la insignia **Te toca**, también en **En espera**, marca los que esperan algo tuyo, y el título de cada grupo dice cuántos son. La pregunta que ese texto muestra entera no se repite en la lista de la fila, y, en **Cerrada**, las contestadas con texto libre salen como «Contestada». Con una versión de `estado` que no lo informa, las filas quedan sin eso. Los trabajos cuya pestaña durmió Orca van en **Dormida**, plegado y sin sumar al contador (una dormida en pausa sale ahí y en **En espera**, no en **Suspendido**). Tocar una fila despierta con el CLI su propia pestaña, comprueba que volvió su conversación, va a ella y le pide que retome (gasta cuota), sin crear otra ni buscarla por nombre; si no vuelve en 30 segundos, la fila pide abrirla en Orca y escribirle «seguí», y si tiene otra conversación o no se puede comprobar, lo dice. En esos casos no le escribe el pedido. Despertarla necesita el CLI de Orca (ver abajo) y respeta los mismos bloqueos que los otros grupos. Tocá una fila de **Cerrada** o **Suspendido** para reabrir su pestaña (retoma el trabajo sola y gasta cuota; las de **Cerrada** salen de la lista 7 días después de su última alta, salvo que su pestaña siga abierta con una terminal sin agente); si falta su sesión, su perfil o su conversación en el disco, o su proyecto está en segundo plano (tiene que correr aislado: lo retoma el supervisor) o no se pudo leer su nivel o sus pausas, queda deshabilitada y muestra el motivo. Si al despertar una pestaña no se confirma el mensaje para que retome, el panel lo avisa arriba de la lista con el nombre del trabajo y hay que escribirle «seguí».

Tocá la fila de una pregunta para verla completa, con su contexto. En un conflicto, el detalle muestra las respuestas recibidas con su origen y te deja tocar la opción que vale o escribir otra respuesta (sale como definitiva), o marcarlo como resuelto. La estrella y "Recomendada" marcan la opción recomendada. Tocá una opción para enviarla; si hay texto en la caja viaja como comentario, y **Enviar** o Enter mandan solo el texto. Para dar otra respuesta, escribí una línea de hasta 500 caracteres y mandala con **Enviar** o Enter. Si la pregunta tenía opciones, deja de mostrarse y de contar en el panel y no se manda al bot; `estado` la lista en «Contestadas con otro texto, a la espera del orquestador» hasta que el orquestador la cierre o la reemplace con otra pregunta. **Ya resuelta** retira la pregunta sin avisarle al orquestador después de tocar **Sacar sin avisar**. **Ir a la pestaña** la enfoca si sigue abierta; el botón queda habilitado durante el envío y no lo corta. Mientras se envía, el resto de los controles queda bloqueado. Con dos ventanas de Orca, la pestaña puede abrirse en la otra. Si la ventana del panel no cambia de proyecto después de tocar **Ir a la pestaña**, el icono de una respuesta enviada o un aviso de pestaña, sale «Si no ves la pestaña acá y tenés otra ventana de Orca, buscala ahí.». También puede salir cuando la ventana ya estaba en ese proyecto. Si tocaste un aviso de pestaña, esa frase queda arriba de la lista hasta que la pestaña se destraba, el aviso vuelve o aparece otro cartel. El texto que pide el **Ir a la pestaña** de arriba del detalle sale abajo, sobre la caja de respuesta; el de los demás botones, debajo de cada uno o en su fila. Si se confirma una respuesta, el panel lo avisa con un icono de terminal **Ir a la pestaña contestada** (si tenía pestaña abierta): debajo de las opciones si pasó solo a la siguiente pregunta de un proyecto desplegado, o arriba de la lista si volvió a ella. **Ya resuelta** se avisa sin ese botón. Si falla, el panel muestra el error, conserva el borrador y permite reintentar. Si la pregunta que estabas mirando la reemplazó otra, el aviso lo dice y ofrece **Ir a la nueva**: la abre con tu texto en el campo, sin enviarlo ni elegir opción. Si la nueva ya tenía un borrador, no se pisa y tu texto anterior sigue en el aviso.

El panel consulta al abrirse, al pulsar **Actualizar** (⟳), después de un cambio de estado de un agente o a los 4 minutos sin actividad. Los eventos se agrupan durante cinco segundos y el worker inicia como máximo una ronda por minuto. Si siguen llegando eventos, cada uno reinicia esos cinco segundos, pero la relectura no se atrasa más de 15 segundos desde el primer evento sin leer, salvo que haya una lectura o una actualización del bot en curso, o que todavía no haya pasado ese minuto. Si pedís otra lectura dentro de ese minuto, el panel conserva la vista anterior hasta que llegue la lectura programada. Reiniciar el worker fuerza una lectura nueva. En los primeros 30 segundos, una lectura con trabajos en **Cerrada** o **Suspendido** es provisoria (Orca puede no haber enganchado todavía las pestañas): esas filas no salen, el panel dice que está comprobando las pestañas y relee a los 15 segundos, sin esperar el minuto.

## Instalación de desarrollo

Requiere Orca 1.4.306 o posterior, Git y Python 3. El plugin incluye `scripts/estado`, `scripts/avisos`, `scripts/responder` y `scripts/canal`.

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

La barra de estado muestra el total de preguntas abiertas, conflictos y avisos de pestaña, y se oculta cuando llega a cero. El vigía reevalúa los proyectos cuando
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

Si una lectura de un proyecto (`estado` o la bandeja) falla tres veces seguidas, el vigía envía al
supervisor `vigía: no puedo leer` con la operación y el código, una sola vez por falla, aunque el plugin
se reinicie; la falla termina cuando esa lectura sale bien. Mientras haya una falla sin avisar, relee cada
60 segundos; con **Solo registrar despertares** deja de releer por ella después de anotarla en el log. Si el supervisor no está o está ocupado, el aviso queda pendiente. Con `estado` fallando desde
que arrancó el plugin no se sabe quién es el supervisor: queda solo en el log.

En la condición g, el vigía envía el despertar exclusivamente al run del orquestador quieto con
correo pendiente. A los dos minutos envía al supervisor un aviso `vigía: orquestador quieto`
con el run y el resultado. Si falla el despertar, registra el fallo y avisa enseguida.

En la condición h, una pregunta contestada con texto libre sigue abierta, el orquestador leyó todas las
respuestas y está quieto. Cuando pasa el umbral desde la respuesta más nueva o desde que quedó quieto, lo que haya ocurrido último, el vigía envía `vigía: respuesta sin atender` al run del orquestador, una vez por respuesta,
también si está dormido. Si pasa otro umbral y la pregunta sigue abierta, avisa al supervisor. Va directo
al supervisor cuando el orquestador no tiene pestaña, está dormido y bloqueado (por ejemplo, en segundo
plano) o rechazó el despertar. Sin supervisor, o con él ocupado, el aviso queda pendiente.

## Permisos

| Permiso | Uso |
| --- | --- |
| `workspace:read` | Descubrir proyectos Git locales y un workspace local, necesario para la lectura, y comprobar que el workspace de la pestaña despertada esté activo. |
| `workspace:write` | Enfocar la pestaña con **Ir a la pestaña** o al reabrir un trabajo. |
| `agent:read` | Recibir cambios de estado y programar la actualización. |
| `terminal:send` | Abrir y cerrar terminales temporales para leer estado si falta el CLI, responder y enviar correo cuando está habilitado, y abrir la pestaña que retoma un trabajo cuando tocás su fila en **Cerrada** o **Suspendido**, y escribir el pedido de retomar en una pestaña dormida que se despertó. |
| `terminal:read` | Leer el resultado de la terminal temporal y, al reabrir desde **Cerrada** o **Suspendido**, despertar la pestaña dormida que tiene el nombre del trabajo (no usa ni registra lo leído). Las filas de **Dormida** se despiertan con el CLI, no con este permiso. |
| `storage:own` | Recordar las causas ya notificadas mientras sigan presentes, guardar los avisos de lectura fallida ya enviados y los episodios de las condiciones g y h hasta que se resuelvan. |
| `settings:own` | Leer el umbral y el modo de prueba. |

El worker también lee del disco `~/.local/state/supervisar/canales.json`, el archivo legado `canal`, `~/.local/state/supervisar/telegram/latido` y `~/.local/state/supervisar/telegram/mensajes.json` para saber qué canales están activos, si Telegram entrega y cuáles preguntas ya publicó. Para saber si un trabajo se puede reabrir, comprueba que exista `<sesión>.jsonl` en `~/.claude/projects/` o `~/.claude-personal/projects/`, sin leer su contenido.

La lectura de estado agrupa los proyectos Git locales en un solo proceso, con el CLI de Orca en `$ORCA_USER_DATA_PATH/linux-orca-cli-shim`. Hace falta un workspace local; sin ese CLI, la lectura usa una terminal temporal en el primero que devuelve Orca. Cada consulta usa su propio directorio de trabajo. El comando comprueba `supervisar/run` en el directorio común de cada repo y ejecuta `estado --json` en los registrados. Cuando el vigía tiene proyectos que observar, consulta el correo de la misma forma. El panel muestra las preguntas y los conflictos que devuelve `estado`. Un error de estado o una salida que no entra en el búfer aparece en el proyecto afectado. El worker conserva la última vista en memoria durante la ventana de refresco. Al responder desde el panel o el bot, el worker vuelve a verificar el estado mediante un proceso con el mismo CLI. Solo si corresponde enviar, abre una terminal temporal propia sin comando, ejecuta el envío en otro proceso con el identificador de esa terminal como remitente y la cierra. Sin ese CLI, usa dos terminales temporales, una para verificar y otra para enviar. Para un reply corre `scripts/responder`, que manda el reply y anota el canal en `supervisar/respuestas.jsonl` del directorio común de git. Un envío incierto no se reintenta automáticamente por terminal. El evento `panel.responder` registra `duration_ms` desde la llegada del pedido y `transport` (`process` o `terminal`), sin incluir el texto de la pregunta ni de la respuesta.

El pedido `reabrir` busca la sesión activa en los workspaces locales del proyecto y vuelve a comprobar el estado antes de crear una pestaña con la sesión y el perfil guardados. Si falta la carpeta, usa la principal y avisa al orquestador. Una fila de **Dormida** despierta su propia pestaña con el CLI y, si no vuelve en 30 segundos, pide abrirla en Orca. En **Cerrada** y **Suspendido**, antes de crear una pestaña busca por nombre una que haya quedado dormida (por ejemplo, tras reiniciar la PC): la despierta y le escribe el pedido; si no vuelve en 30 segundos o hay varias con ese nombre, no crea nada y pide cerrarlas en Orca. Tampoco crea nada con un trabajo caído cuya pestaña quedó abierta con una terminal sin agente: cerrala y volvé a tocar la fila. El evento `panel.reopen` registra el run, el resultado, si abrió y enfocó la pestaña y si usó la carpeta principal por ausencia de la original; también si despertó una pestaña y si el mensaje quedó confirmado; ante un fallo agrega la operación y el código.

## Línea de tiempo

Al final del panel, plegada al empezar, aparece la sección **Línea de tiempo**. Mientras está plegada no pide datos; al abrirla consulta al worker los trabajos en curso o cerrados en los últimos 7 días (incluidos los archivados) y se actualiza cada vez que llega `linea.changed`. Mientras el panel pide datos, el worker recalcula cada 4 minutos y emite `linea.changed` al terminar cada trabajo y al cerrar la vuelta; un trabajo cerrado se recalcula si cambiaron su estado o su fecha de cierre. Si no hay filas, `calculado: null` y ningún error, muestra «Calculando…»; con `calculado` y sin filas indica que no hay trabajos en curso ni cerrados en los últimos 7 días.

Cada fila muestra el nombre (con el proyecto si hay más de uno), la duración, la barra repartida entre **trabajando** (`success`), **espera respuesta** (`warning`), **quieto** (`danger`) y **sin causa** (`muted`, con borde en cada tramo), la fase actual, «cerrado hace…» o «abandonado hace…», el tiempo bloqueado (`espera respuesta` + `quieto`), el costo y, si corresponde, la cantidad de repetidos y sin entregar. Con duración 0 no se dibuja barra. Una fila con error conserva su último cálculo bueno, si ya tenía uno, junto con el mensaje de error. Si falla la lectura de un proyecto o la comprobación de su carpeta, sus filas anteriores con datos dicen «Datos de la última lectura buena.» hasta la primera vuelta buena. Si Orca ya no guarda los workers de un trabajo, su fila y su detalle lo avisan y la fila no cuenta repetidos ni sin entregar. Si falla la línea de tiempo, las preguntas y los grupos siguen igual.

Al tocar una fila con datos se abre su detalle, solo de lectura: los cuatro tiempos, tokens (`entrada + salida`, con la caché aparte), costo, fases con estado, fecha y duración, y agentes con su título como nombre, seguido del rol, o solo el rol si no tienen título (la última sesión del orquestador suma «última sesión» solo si está en curso; una consulta sin título dice además «sesión entera»), estado (sin repetir «sin entregar» cuando lleva la insignia), duración (la del orquestador dice «entre altas»), tokens, costo y marcas (**Repetido** y **Sin entregar**). Los valores faltantes dicen «sin datos» (nunca 0), los totales incompletos de tokens y de costo dicen «parcial» (en un agente, una sola vez, pegado al último número; nunca después de un «sin datos») y «aproximada» marca el tiempo trabajando o la duración de un agente sin telemetría. Si hay algo pendiente, al lado de **Volver** aparece el aviso de la cabecera («Te necesita 1» o «Te necesitan N»). **Volver** regresa a la lista.

## Pruebas

```sh
orca plugin test . --json
orca plugin check . --json
```

## Preguntas en el celular

Arriba, el panel muestra **Avisos por:** con los canales activos o **Sin avisos**. El menú de tres puntos junto a **Actualizar** tiene un interruptor por canal (Diálogo en la PC, Bot de Orca, Telegram) y muestra si cada prendido entrega. Los cambios valen para todos los proyectos y perfiles; si fallan, el menú muestra el error y conserva el estado guardado. Aunque todos estén apagados, el panel muestra y deja responder todas las preguntas y conflictos abiertos.

La configuración se guarda en `~/.local/state/supervisar/canales.json`. Antes del primer cambio se usa la elección del archivo legado `canal`, o `panel` por defecto. El panel advierte si el estado es inválido (sin avisos, código 4 de `canal`; elegí un canal con «usá X» en el chat del supervisor o `canal <canal>` para recuperarlo), si una skill vieja vuelve a cambiar `canal` (se mantienen los interruptores guardados) o si un externo prendido no entrega. Telegram necesita un latido reciente (hasta 3 minutos) con contrato 2; el bot necesita un Inicio abierto.

Al prender bot o Telegram, las preguntas nuevas llegan desde ese momento. Si hay abiertas anteriores, el menú ofrece **Sí** o **No** para enviarlas juntas o descartarlas de esa activación. Sin respuesta quedan pendientes mientras siga prendido; al apagarlo vence la oferta. También se puede responder desde el chat donde se ofreció. Apagar un canal detiene avisos y reintentos, y permite seguir respondiendo los ítems ya publicados.

En **Acciones** del menú aparece **Reiniciar chat del bot** cuando el bot está prendido. En **Configuración → Plugins → Supervisar** podés cambiar el **Nombre del bot** (`botName`), que por defecto es `Supervisor`.

Las preguntas llegan al Inicio del bot, sin abrir pestañas nuevas, y aparecen en **Te necesita** en la app de Orca. Al bot se le pide operar solo sobre ese ítem, sin usar `reply` ni `send`: publicarlo, cerrarlo y, si hace falta, reabrirlo, comentar un aviso o enlazar la pestaña. El worker lee tu respuesta y la manda al orquestador.

- **Qué trae el ítem:** la tarjeta empieza con el proyecto y marca la opción recomendada. Al abrirlo se ven la explicación (`resumen:`), el contexto si no es una ruta y qué orquestador recibe la respuesta. Lo que no entra se corta entre palabras con «…». La pregunta, las opciones y el contexto quedan enteros en el ítem.
- **Responder:** tocá una opción o escribí con tus palabras, hasta 500 caracteres; los saltos de línea pasan a espacios. Solo la opción exacta, tocada o escrita, autoriza un freno o un intent. Cualquier otro texto llega al orquestador, pero no autoriza.
- **Si tu respuesta no se entregó:** si la pregunta sigue abierta, el ítem vuelve a **Te necesita** con el motivo. Si ya cerró, queda cerrado con el motivo. Si no se sabe si llegó, lo dice y no la manda de nuevo.
- **Ir a la pestaña:** una fila del ítem abre la pestaña que pregunta. Si el orquestador se traspasa con la pregunta abierta, se suma otra fila que lleva a la nueva. Sin pestaña, no hay fila.
- **Comentar un ítem ya contestado o cerrado:** durante siete días, el comentario le llega a quien preguntó, con la ruta de cada captura. No cuenta como respuesta ni autoriza nada. También le llega si cancelás el ítem sin contestar: la pregunta sigue abierta, y los siete días corren desde que se cierra la pregunta. El ítem avisa si falta la pestaña, si Orca rechaza el envío o si no se sabe si llegó.

El worker reinicia el Inicio la primera vez que lo usa y cada 12 preguntas para renovar el contexto. También podés pedirlo con **Reiniciar chat del bot**. El pedido se guarda y se procesa en una tanda de envíos cuando ninguna pregunta espera su ítem; el automático espera además a que pasen 5 minutos sin actividad en el Inicio.

Con `bot` apagado, el worker relee los ítems de preguntas abiertas y los ya contestados o cerrados en los que todavía podés comentar. Si `orca bot list` dice que el bot está pausado, solo relee estos últimos. Si esa consulta falla, sigue leyendo ambos grupos y lo registra como `degraded`.

Con `bot` prendido, si queda un envío o una respuesta sin confirmar, una elección rechazada o un ítem en otro chat, el panel lo muestra con su motivo (y el botón **Reintentar** cuando es `Envío sin confirmar`; si esa pregunta ya cerró, el aviso desaparece solo). Al apagar el bot se ocultan sus avisos; al reactivarlo y aceptar el envío de las preguntas que ya estaban abiertas, el menú muestra las que no se reenviaron por un envío sin confirmar, con **Reintentar**.

> **Actualización conjunta:** después de traer `main`, actualizá el marketplace y la skill/plugin `supervisar` en ambos perfiles (`claude` y `claude-personal`), ejecutá `orca plugin update ranteck.supervisar-orca --json` (o `orca plugin update --all`) y `systemctl --user restart supervisar-telegram`. Si cambió la ruta de instalación de la skill, actualizala en la configuración del plugin y abrí nuevas sesiones del supervisor para que usen los interruptores.

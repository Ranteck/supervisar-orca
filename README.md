# Supervisar para Orca

> **Espejo:** este repositorio es un espejo de la carpeta `supervisar-orca/` en [Ranteck/project-supervisor](https://github.com/Ranteck/project-supervisor). Los cambios y pull requests se hacen allá; el resto de este README sigue valiendo para instalarlo suelto.

**Preguntas pendientes** reúne las preguntas abiertas y los conflictos de los supervisores de los proyectos Git locales de Orca. Cada pregunta muestra el orquestador, el texto, las opciones y la antigüedad. Cuando `estado` detecta una respuesta o un cierre, la pregunta deja de aparecer en la siguiente lectura. Los conflictos se ven aparte con las respuestas en desacuerdo.

El panel consulta al abrirse, al pulsar **Actualizar** o después de un cambio de estado de un agente. Los eventos se agrupan durante cinco segundos y el worker inicia como máximo una ronda por minuto. Si pedís otra lectura dentro de ese minuto, el panel conserva la vista anterior hasta que llegue la lectura programada. Reiniciar el worker fuerza una lectura nueva.

## Instalación de desarrollo

Requiere Orca 1.4.260 o posterior, Git, Python 3 y la skill `supervisar` con el comando `scripts/estado --json`. La ruta por defecto es `~/.claude/skills/supervisar`. Podés cambiarla en la configuración del plugin.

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

La barra de estado muestra el total de preguntas abiertas. El vigía reevalúa los proyectos cuando
Orca informa un cambio de estado y en el próximo vencimiento. **Umbral de espera** vale 15 minutos
por defecto. **Solo registrar despertares** (`dryRun`) viene activado. Para habilitar los envíos,
desactivá esa opción en **Configuración → Plugins → Supervisar**. Los hallazgos y su ruta aparecen
en `orca plugin logs local.supervisar-orca`.

El vigía verifica la pestaña y su estado en el workspace de destino, incluso en segundo plano.
Si la pestaña desapareció, está ocupada, bloqueada o muestra un diálogo de permisos, busca un
supervisor disponible. Envía un correo de Orca de tipo `handoff` al run elegido desde una terminal
temporal del plugin. El asunto empieza con `vigía:` y el cuerpo contiene los IDs de evidencia.
La causa queda registrada cuando el comando confirma el envío. El envío por correo permite
llegar a workspaces en segundo plano. El host de Orca restringe
[`terminal.sendText`](https://github.com/stablyai/orca/blob/9f7eeea4f87e80640d5db17f23b96cc337fdb648/src/main/plugins/workers/host-api/plugin-host-method-bindings.ts#L199)
al workspace enfocado.

## Permisos

| Permiso | Uso |
| --- | --- |
| `workspace:read` | Descubrir proyectos Git locales y un workspace local donde abrir la terminal de lectura. |
| `agent:read` | Recibir cambios de estado y programar la actualización. |
| `terminal:send` | Abrir y cerrar terminales temporales para leer estado y enviar correo cuando está habilitado. |
| `terminal:read` | Leer el resultado de la terminal temporal. |
| `storage:own` | Recordar las causas ya notificadas mientras sigan presentes. |
| `settings:own` | Leer la ruta de la skill, el umbral y el modo de prueba. |

Cada lectura usa una terminal temporal para todos los proyectos Git locales. Se abre en el primer workspace local que devuelve Orca, incluido un workspace de carpeta: la terminal aloja el comando y cada consulta usa su propio directorio de trabajo. El comando comprueba `supervisar/run` en el directorio común de cada repo y ejecuta `estado --json` en los registrados. El panel muestra las preguntas y los conflictos que devuelve. Un error o una salida que no entra en el búfer aparece en ese proyecto. El worker conserva la última vista en memoria durante la ventana de refresco. El plugin funciona en Orca de escritorio y usa las bandejas de Orca como fuente.

## Pruebas

```sh
orca plugin test . --json
orca plugin check . --json
```

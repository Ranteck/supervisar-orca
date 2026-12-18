"""Estado compartido de los canales y cambios serializados por activación."""

from dataclasses import asdict, dataclass, replace
import fcntl
import json
import os
from pathlib import Path
import re
import stat
from tempfile import NamedTemporaryFile
import time
from typing import Literal
import uuid

CANALES = ("panel", "bot", "telegram")
CONTRATO = 2
MAX_BYTES_CANAL = 64
MAX_BYTES_CANALES = 4096
PROCEDENCIAS = ("menu", "chat", "telegram")


@dataclass(frozen=True)
class Activacion:
    id: str
    desde_ms: int
    anteriores: str
    por: str


@dataclass(frozen=True)
class Estado:
    activos: dict[str, Activacion]
    origen: Literal["json", "canal", "defecto"]
    invalido: str | None
    canal_viejo: bool


class Vencida(Exception):
    pass


class Invalido(Exception):
    pass


def ruta_canal(home=None) -> Path:
    base = Path(home) if home is not None else Path.home()
    return base / ".local/state/supervisar/canal"


def leer_canal(path=None) -> tuple[str | None, str, str | None, str | None]:
    """Lee y valida el archivo de canal sin modificarlo.

    Devuelve (canal, origen, motivo_invalido, codigo) con origen en archivo|defecto|invalido;
    codigo distingue un error de lectura (nombre de la excepción) del contenido inválido.
    """
    objetivo = Path(path) if path is not None else ruta_canal()
    try:
        # O_NONBLOCK: abrir un FIFO sin escritor no debe bloquear al comando.
        with open(
            objetivo,
            "rb",
            opener=lambda name, flags: os.open(name, flags | os.O_NONBLOCK),
        ) as fuente:
            info = os.fstat(fuente.fileno())
            if not stat.S_ISREG(info.st_mode):
                return None, "invalido", "el archivo de canal no es un archivo regular", "not_regular_file"
            crudo = fuente.read(MAX_BYTES_CANAL)
    except FileNotFoundError:
        return "panel", "defecto", None, None
    except OSError as error:
        return None, "invalido", "no se pudo leer el archivo de canal", type(error).__name__

    try:
        texto = crudo.decode("utf-8")
    except UnicodeDecodeError:
        return None, "invalido", "contenido inválido en el archivo de canal", "invalid_canal"

    if texto not in {f"{nombre}\n" for nombre in CANALES}:
        return None, "invalido", "contenido inválido en el archivo de canal", "invalid_canal"
    return texto[:-1], "archivo", None, None


def _escribir_atomico(objetivo: Path, contenido: bytes) -> None:
    objetivo.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = NamedTemporaryFile(
        mode="wb",
        dir=objetivo.parent,
        prefix=".canal.",
        delete=False,
    )
    ruta_tmp = Path(tmp.name)
    try:
        with tmp:
            tmp.write(contenido)
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(ruta_tmp, objetivo)
    finally:
        ruta_tmp.unlink(missing_ok=True)


def _activaciones(payload):
    if (not isinstance(payload, dict) or set(payload) != {"version", "activos"}
            or type(payload["version"]) is not int or payload["version"] != CONTRATO
            or not isinstance(payload["activos"], dict)):
        raise Invalido("invalid_canales")
    activos = {}
    for canal, act in payload["activos"].items():
        if (canal not in CANALES or not isinstance(act, dict)
                or set(act) != {"id", "desde_ms", "anteriores", "por"}
                or not isinstance(act["id"], str)
                or re.fullmatch(r"[0-9a-f]{32}", act["id"]) is None
                or type(act["desde_ms"]) is not int
                or not 0 <= act["desde_ms"] <= 2**53 - 1
                or act["anteriores"] not in ("pendiente", "si", "no")
                or (canal == "panel" and act["anteriores"] != "no")
                or act["por"] not in PROCEDENCIAS):
            raise Invalido("invalid_canales")
        activos[canal] = Activacion(**act)
    return activos


def leer(home=None) -> Estado:
    legado = ruta_canal(home)
    archivo = legado.with_name("canales.json")
    try:
        with open(archivo, "rb", opener=lambda name, flags: os.open(name, flags | os.O_NONBLOCK)) as fuente:
            if not stat.S_ISREG(os.fstat(fuente.fileno()).st_mode):
                raise Invalido("not_regular_file")
            crudo = fuente.read(MAX_BYTES_CANALES + 1)
            if len(crudo) > MAX_BYTES_CANALES:
                raise Invalido("invalid_canales")
            activos = _activaciones(json.loads(crudo))
    except FileNotFoundError:
        canal, origen, _, codigo = leer_canal(legado)
        if codigo:
            return Estado({}, "canal", codigo, False)
        # La activación importada conserva todas las preguntas como nuevas.
        return Estado({canal: Activacion("0" * 32, 0, "no", "chat")},
                      "defecto" if origen == "defecto" else "canal", None, False)
    except (ValueError, RecursionError):
        return Estado({}, "json", "invalid_canales", False)
    except Invalido as error:
        return Estado({}, "json", str(error), False)
    except OSError as error:
        return Estado({}, "json", type(error).__name__, False)

    canal, origen, _, _ = leer_canal(legado)
    return Estado(activos, "json", None, origen != "defecto" and (origen != "archivo" or canal != "panel"))


def cambiar(op: str, canal: str | None, *, por: str, id: str | None = None,
            respuesta: str | None = None, home=None) -> Estado:
    if op not in ("usar", "prender", "apagar", "anteriores") or canal not in CANALES or por not in PROCEDENCIAS:
        raise ValueError("operación de canal inválida")
    if op == "anteriores" and (respuesta not in ("si", "no")
                               or not isinstance(id, str) or re.fullmatch(r"[0-9a-f]{32}", id) is None):
        raise ValueError("respuesta de anteriores inválida")
    legado = ruta_canal(home)
    archivo = legado.with_name("canales.json")
    legado.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(legado.with_name("canales.lock"), os.O_CREAT | os.O_RDWR, 0o600)
    with os.fdopen(fd, "r+b") as bloqueo:
        fcntl.flock(bloqueo, fcntl.LOCK_EX)
        estado = leer(home)
        if estado.invalido and not (op == "usar" and estado.invalido in ("invalid_canal", "invalid_canales")):
            raise Invalido(estado.invalido)
        activos = dict(estado.activos)
        if op == "anteriores":
            act = activos.get(canal)
            if act is None or act.id != id or act.anteriores != "pendiente":
                raise Vencida()
            activos[canal] = replace(act, anteriores=respuesta)
        elif op == "apagar":
            activos.pop(canal, None)
        else:
            if canal not in activos:
                # Orca emite created_at con resolución de segundos.
                activos[canal] = Activacion(uuid.uuid4().hex, time.time_ns() // 1_000_000_000 * 1000,
                                          "no" if canal == "panel" else "pendiente", por)
            if op == "usar":
                activos = {canal: activos[canal]}

        payload = {"version": CONTRATO, "activos": {c: asdict(a) for c, a in activos.items()}}
        _escribir_atomico(archivo, (json.dumps(payload) + "\n").encode("utf-8"))
        if estado.origen != "json" or estado.canal_viejo or estado.invalido:
            _escribir_atomico(legado, b"panel\n")
        return Estado(activos, "json", None, False)

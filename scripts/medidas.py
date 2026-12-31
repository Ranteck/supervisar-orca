#!/usr/bin/env python3
"""Métricas de preguntas, canales, telemetría en streaming y vueltas de project-supervisor."""

from collections import defaultdict
from datetime import datetime, timedelta, timezone
import importlib.machinery
import importlib.util
import json
import math
from pathlib import Path, PurePosixPath
import re
import statistics
import sys
import unicodedata

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import agy_uso  # noqa: E402
import genai  # noqa: E402

DIR_OTEL_DEFECTO = "~/.local/state/supervisar/otel"
SERVICIO_TRAZA = "supervisar-traza"
MODELO_INTEGRIDAD = "gpt-6.3-astra"
CANALES_REGISTRO = frozenset({"panel", "bot", "supervisor", "reglas"})
CANALES_DENIS = frozenset({"telegram", "pestaña", "panel", "bot", "supervisor"})
ORDEN_CANALES = (
    "telegram",
    "pestaña",
    "panel",
    "bot",
    "supervisor",
    "reglas",
    "ya resuelta (panel)",
    "canal sin datos",
)
SENALES_PRIORIDAD = ("logs", "traces", "metrics")
_DUENOS_CON_SUBAGENTES = frozenset({"orquestador", "consulta", "supervisor"})
_DUENOS_CON_TURNOS = frozenset({"orquestador", "supervisor"})
ESTADOS_DISPATCH_PARADO = frozenset({"stopped", "failed", "error", "errored", "cancelled", "timed_out"})

_MIN_UTC = datetime.min.replace(tzinfo=timezone.utc)
_MAX_UTC = datetime.max.replace(tzinfo=timezone.utc)
_CONCILIO_RE = re.compile(r"^\s*(?:concilio|code[- ]review|revisi[oó]n)\b", re.IGNORECASE)
_ADVERSARIO_RE = re.compile(r"^\s*adversario\b", re.IGNORECASE)
_ARREGLO_RE = re.compile(r"^\s*arreglos?\b", re.IGNORECASE)
_ENLACE_RE = re.compile(r"\b[hr]_[0-9a-f]{12}\b")
_PASO_RE = re.compile(r"^\s*paso \d+:", re.IGNORECASE)
_PRUEBA_APRUEBA_RE = re.compile(r"prueba final: aprueba · commit ([a-fA-F0-9]+)")
_DEFINITIVA_RE = re.compile(r"definitiva:\s*(.*)", re.IGNORECASE | re.DOTALL)
_ANULADA_RE = re.compile(r"anulada:", re.IGNORECASE)
_REEMPLAZA_BLOQUE_RE = re.compile(r"\breemplaza a\s+(msg_[\w-]+(?:[\s,]+(?:y\s+)?msg_[\w-]+)*)")
_MSG_ID_RE = re.compile(r"msg_[\w-]+")
_ASUNTO_REGRESION_RE = re.compile(r"regresion (critica|importante)\b")
_SHA_NULO_RE = re.compile(r"0+")
_SHA_RE = re.compile(r"[0-9a-fA-F]{7,64}")
_CAUSA_RE = re.compile(r"\s*([0-9a-fA-F]{4,64})(?![0-9A-Za-z])")
_MERGE_CON_CONFLICTO_RE = re.compile(r"Merge (remote-tracking )?branch '([^']+)'( of )?")
# No se usan los trailers de git: solo ve el último párrafo.
_TRAILER_RE = re.compile(r"^(fixes|severity):(.*)$", re.IGNORECASE | re.MULTILINE | re.ASCII)
# Detrás del primer SHA: 7 o más es la abreviatura de git; de 4 a 6, solo tras un separador de lista, porque
# suelto suele ser una palabra o un año del texto.
_OTRA_CAUSA_RE = re.compile(
    r"(?<![0-9A-Za-z])([0-9a-fA-F]{7,64})(?![0-9A-Za-z])"
    r"|(?:[,;&]|\b(?:y|and)\b)\s*([0-9a-fA-F]{4,64})(?![0-9A-Za-z])"
)


class MedidasError(Exception):
    """Error controlado con operación y código para llamadores CLI."""

    def __init__(self, operation, code, message, *, request_id=None):
        super().__init__(message)
        self.operation = operation
        self.code = code
        self.request_id = request_id


def _cargar_estado():
    """Importa estado, que no tiene extensión .py, sin ejecutar su CLI."""
    estado_path = SCRIPTS_DIR / "estado"
    loader = importlib.machinery.SourceFileLoader("supervisar_estado", str(estado_path))
    spec = importlib.util.spec_from_loader("supervisar_estado", loader)
    modulo = importlib.util.module_from_spec(spec)
    loader.exec_module(modulo)
    return modulo


estado = _cargar_estado()


def parsear_fecha(valor):
    """Convierte ISO 8601, timestamp SQLite o epoch a (datetime UTC, None) o (None, motivo)."""
    if valor is None or valor == "":
        return None, "sin fecha"
    if isinstance(valor, bool):
        return None, "fecha ilegible"
    if isinstance(valor, (int, float)):
        if not math.isfinite(valor) or valor < 0:
            return None, "fecha ilegible"
        segundos = valor / 1000.0 if valor > 1e11 else float(valor)
        try:
            return datetime.fromtimestamp(segundos, tz=timezone.utc), None
        except (OverflowError, OSError, ValueError):
            return None, "fecha ilegible"
    if not isinstance(valor, str):
        return None, "fecha ilegible"
    texto = valor.strip()
    if not texto:
        return None, "sin fecha"
    if texto.endswith("Z"):
        texto = texto[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(texto)
    except ValueError:
        return None, "fecha ilegible"
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc), None


def _orden_mensaje(msg):
    dt, _ = parsear_fecha(msg.get("created_at"))
    return (dt is None, dt or _MIN_UTC, str(msg.get("created_at") or ""), str(msg.get("id") or ""))


def _normalizar_ahora(ahora):
    if ahora is None:
        return datetime.now(timezone.utc)
    if ahora.tzinfo is None:
        return ahora.replace(tzinfo=timezone.utc)
    return ahora.astimezone(timezone.utc)


def leer_registro_respuestas(registro_path):
    """Lee en streaming respuestas.jsonl; salta y cuenta líneas corruptas."""
    canales = {}
    invalidas = 0
    if registro_path is None:
        return canales, invalidas
    path = Path(registro_path)
    try:
        fh = path.open("rb")
    except FileNotFoundError:
        return canales, invalidas
    except OSError as error:
        raise MedidasError("leer registro de respuestas", "registry_read_failed",
                           f"no se pudo leer {path}") from error
    with fh:
        for linea_bytes in fh:
            if not linea_bytes.strip():
                continue
            try:
                linea_raw = linea_bytes.decode("utf-8")
                dato = json.loads(linea_raw)
            except (UnicodeDecodeError, ValueError):
                invalidas += 1
                continue
            if not isinstance(dato, dict):
                invalidas += 1
                continue
            reply_id = dato.get("reply_id")
            canal = dato.get("canal")
            if not isinstance(reply_id, str) or not reply_id.strip() or canal not in CANALES_REGISTRO:
                invalidas += 1
                continue
            canales[reply_id.strip()] = canal
    return canales, invalidas


def _resolver_canal_respuesta(pregunta_msg, resp_msg, estado_q, es_rele, reg_canales):
    if es_rele:
        return None, False
    if estado_q == "anulada":
        return "anulada", False
    if estado_q == "resuelta_panel":
        return "ya resuelta (panel)", False
    if resp_msg is None or estado_q in ("abierta", "conflicto", "reemplazada"):
        return None, False
    if str(resp_msg.get("subject") or "").startswith("decisión: "):
        return "pestaña", True
    to_handle = str(pregunta_msg.get("to_handle") or "")
    if to_handle.startswith("run:") and resp_msg.get("from_handle") == to_handle:
        return "telegram", True
    rid = resp_msg.get("id")
    if isinstance(rid, str) and rid in reg_canales:
        canal = reg_canales[rid]
        return canal, canal != "reglas"
    return "canal sin datos", False


def _evaluar_pregunta_individual(q_msg, eventos_ordenados):
    """Evalúa respuestas y estado base de una pregunta según el protocolo de supervisar."""
    options, _, _, _, _ = estado.question_fields(q_msg.get("body") or "")
    answers_by_label = {}
    first_valid = None
    last_definitiva = None
    panel_resolved = None
    anulada_msg = None

    for kind, msg in eventos_ordenados:
        if kind == "anulada":
            anulada_msg = msg
            # Cualquier respuesta posterior a anulada: (incluida definitiva:) se ignora.
            break
        if kind == "resuelta_panel":
            if panel_resolved is None:
                panel_resolved = msg
            continue
        body = str(msg.get("body") or "").strip()
        if kind == "decision":
            label = estado.answer_label(body, options)
            key = label if label is not None else body
            answers_by_label.setdefault(key, msg)
            if first_valid is None:
                first_valid = msg
            continue
        final_match = _DEFINITIVA_RE.match(body)
        if final_match:
            candidate = final_match.group(1).strip()
            if candidate:
                last_definitiva = msg
            continue
        label = estado.answer_label(body, options)
        if label is not None:
            answers_by_label.setdefault(label, msg)
            if first_valid is None:
                first_valid = msg

    if anulada_msg is not None and len(answers_by_label) != 1 and last_definitiva is None:
        return {
            "estado": "anulada",
            "resp_msg": anulada_msg,
            "espera_fin_msg": anulada_msg,
            "first_valid": first_valid,
            "last_definitiva": None,
            "tenia_respuestas": bool(answers_by_label),
            "decision_unica": None,
        }
    if last_definitiva is not None:
        sin_conflicto_previo = (
            first_valid is not None
            and len(answers_by_label) <= 1
            and _orden_mensaje(first_valid) < _orden_mensaje(last_definitiva)
        )
        return {
            "estado": "respondida",
            "resp_msg": last_definitiva,
            "espera_fin_msg": first_valid if sin_conflicto_previo else last_definitiva,
            "first_valid": first_valid,
            "last_definitiva": last_definitiva,
            "tenia_respuestas": True,
            "decision_unica": None,
        }
    if panel_resolved is not None and (len(answers_by_label) == 0 or len(answers_by_label) > 1):
        return {
            "estado": "resuelta_panel",
            "resp_msg": panel_resolved,
            "espera_fin_msg": panel_resolved,
            "first_valid": first_valid,
            "last_definitiva": None,
            "tenia_respuestas": bool(answers_by_label),
            "decision_unica": None,
        }
    if len(answers_by_label) == 1:
        decision_unica = (
            first_valid
            if first_valid is not None and str(first_valid.get("subject") or "").startswith("decisión: ")
            else None
        )
        return {
            "estado": "respondida",
            "resp_msg": first_valid,
            "espera_fin_msg": first_valid,
            "first_valid": first_valid,
            "last_definitiva": None,
            "tenia_respuestas": True,
            "decision_unica": decision_unica,
        }
    if len(answers_by_label) > 1:
        return {
            "estado": "conflicto",
            "resp_msg": None,
            "espera_fin_msg": None,
            "first_valid": first_valid,
            "last_definitiva": None,
            "tenia_respuestas": True,
            "decision_unica": None,
        }
    return {
        "estado": "abierta",
        "resp_msg": None,
        "espera_fin_msg": None,
        "first_valid": None,
        "last_definitiva": None,
        "tenia_respuestas": False,
        "decision_unica": None,
    }


def analizar_preguntas(
    mensajes,
    *,
    ahora=None,
    cierre=None,
    registro_canales=None,
    lineas_registro_invalidas=0,
    preguntas_ids=None,
    orchestrator_handles=None,
):
    """Calcula espera y canal por pregunta, y la mayor y mediana del conjunto según las reglas de supervisar."""
    ahora_dt = _normalizar_ahora(ahora)
    cierre_dt = _normalizar_ahora(cierre) if cierre is not None else None
    reg_canales = registro_canales or {}
    orq_handles = set(orchestrator_handles or ())
    ordenados = sorted(mensajes, key=_orden_mensaje)

    eventos_por_pregunta = defaultdict(list)
    preguntas_msgs = []
    for msg in ordenados:
        subj = str(msg.get("subject") or "")
        qid = msg.get("id")
        if subj.startswith("pregunta: ") and isinstance(qid, str):
            preguntas_msgs.append(msg)
        elif subj.startswith("decisión: "):
            target = subj.removeprefix("decisión: ")
            body = str(msg.get("body") or "").strip()
            if body == "ya resuelta (panel)":
                eventos_por_pregunta[target].append(("resuelta_panel", msg))
            elif _ANULADA_RE.match(body):
                eventos_por_pregunta[target].append(("anulada", msg))
            else:
                eventos_por_pregunta[target].append(("decision", msg))
        elif isinstance(msg.get("thread_id"), str) and subj.startswith("Re:"):
            eventos_por_pregunta[msg["thread_id"]].append(("re", msg))

    prev_por_cf = {}
    id_por_cf = {}
    replaced_by = {}
    for msg in preguntas_msgs:
        qid = msg["id"]
        q_cf = qid.casefold()
        ord_msg = _orden_mensaje(msg)
        for group in _REEMPLAZA_BLOQUE_RE.findall(str(msg.get("subject") or "").casefold()):
            for target_cf in _MSG_ID_RE.findall(group):
                earlier = prev_por_cf.get(target_cf)
                if earlier is not None and earlier < ord_msg:
                    old_id = id_por_cf[target_cf]
                    replaced_by.setdefault(old_id, qid)
        prev_por_cf[q_cf] = ord_msg
        id_por_cf[q_cf] = qid

    base = {}
    for msg in preguntas_msgs:
        qid = msg["id"]
        ev_list = sorted(eventos_por_pregunta.get(qid, ()), key=lambda item: _orden_mensaje(item[1]))
        base[qid] = _evaluar_pregunta_individual(msg, ev_list)

    # Detectar relé: definitiva: en la pregunta original + decisión: del orquestador cerrando su repregunta.
    reles_definitiva = set()
    for orig_id, rep_id in replaced_by.items():
        b_orig = base.get(orig_id)
        b_rep = base.get(rep_id)
        if not b_orig or not b_rep or b_orig["last_definitiva"] is None:
            continue
        dec_rep = b_rep["decision_unica"]
        if dec_rep is None:
            continue
        ord_def = _orden_mensaje(b_orig["last_definitiva"])
        if _orden_mensaje(dec_rep) >= ord_def and (not orq_handles or dec_rep.get("from_handle") in orq_handles):
            reles_definitiva.add(rep_id)

    def _terminal_cadena(qid):
        curr = qid
        visitados = {curr}
        while curr in replaced_by:
            b_curr = base[curr]
            if b_curr["estado"] == "anulada" or b_curr["last_definitiva"] is not None:
                break
            nxt = replaced_by[curr]
            if nxt in visitados or nxt not in base:
                break
            visitados.add(nxt)
            curr = nxt
        return curr

    filtro_ids = set(preguntas_ids) if preguntas_ids is not None else None
    detalle = []
    por_canal = {canal: 0 for canal in ORDEN_CANALES}
    esperas_validas = []
    fechas_ilegibles = 0

    for msg in preguntas_msgs:
        qid = msg["id"]
        if filtro_ids is not None and qid not in filtro_ids:
            continue
        b = base[qid]
        es_rele = qid in reles_definitiva
        terminal_id = _terminal_cadena(qid)
        fue_reemplazada = terminal_id != qid
        estado_q = "reemplazada" if fue_reemplazada else b["estado"]
        reemplazada_por = replaced_by.get(qid) if fue_reemplazada else None

        b_term = base[terminal_id] if fue_reemplazada else b
        fin_msg = b_term["espera_fin_msg"]
        resp_msg = None if fue_reemplazada else b["resp_msg"]

        ini_dt, ini_motivo = parsear_fecha(msg.get("created_at"))
        del_dt, _ = parsear_fecha(msg.get("delivered_at"))
        if ini_dt is None:
            espera_s = None
            sin_datos_motivo = ini_motivo or "fecha ilegible"
            fin_dt = None
            fechas_ilegibles += 1
        elif fin_msg is not None:
            fin_dt, fin_motivo = parsear_fecha(fin_msg.get("created_at"))
            if fin_dt is None:
                espera_s = None
                sin_datos_motivo = fin_motivo or "fecha ilegible"
                fechas_ilegibles += 1
            else:
                espera_s = max(0.0, (fin_dt - ini_dt).total_seconds())
                sin_datos_motivo = None
                esperas_validas.append(espera_s)
        else:
            if cierre_dt is not None and ini_dt <= cierre_dt:
                fin_dt = min(ahora_dt, cierre_dt)
            else:
                fin_dt = ahora_dt
            espera_s = max(0.0, (fin_dt - ini_dt).total_seconds())
            sin_datos_motivo = None
            esperas_validas.append(espera_s)

        canal, es_denis = _resolver_canal_respuesta(msg, resp_msg, estado_q, es_rele, reg_canales)
        if canal in por_canal:
            por_canal[canal] += 1

        resp_at_dt = None
        resp_del_dt = None
        if resp_msg is not None:
            resp_at_dt, _ = parsear_fecha(resp_msg.get("created_at"))
            resp_del_dt, _ = parsear_fecha(resp_msg.get("delivered_at"))

        asunto = str(msg.get("subject") or "").removeprefix("pregunta: ").strip() or str(msg.get("subject") or "")
        detalle.append({
            "id": qid,
            "asunto": asunto,
            "from_handle": msg.get("from_handle") or "",
            "to_handle": msg.get("to_handle") or "",
            "created_at": ini_dt,
            "created_at_raw": msg.get("created_at"),
            "delivered_at": del_dt,
            "estado": estado_q,
            "respondida": estado_q == "respondida",
            "tenia_respuestas_antes_de_reemplazo": fue_reemplazada and b["tenia_respuestas"],
            "respuesta_id": resp_msg.get("id") if resp_msg else None,
            "respuesta_at": resp_at_dt,
            "respuesta_delivered_at": resp_del_dt,
            "canal": canal,
            "es_respuesta_denis": es_denis,
            "es_rele_definitiva": es_rele,
            "reemplazada_por": reemplazada_por,
            "reemplazo_final_id": terminal_id if fue_reemplazada else None,
            "espera_s": espera_s,
            "sin_datos_motivo": sin_datos_motivo,
        })

    respuestas_denis = sum(por_canal[c] for c in CANALES_DENIS)
    return {
        "preguntas": detalle,
        "espera_mayor_s": max(esperas_validas) if esperas_validas else None,
        "espera_mediana_s": statistics.median(esperas_validas) if esperas_validas else None,
        "fechas_ilegibles": fechas_ilegibles,
        "por_canal": por_canal,
        "respuestas_denis": respuestas_denis,
        "lineas_registro_invalidas": lineas_registro_invalidas,
        "mensajes_libres_no_contados": True,
        "aviso_mensajes_libres": "Los mensajes libres en una pestaña no se cuentan.",
    }


def _normalizar_worktree_ruta(worktree_id):
    if not isinstance(worktree_id, str) or not worktree_id.strip():
        return None
    texto = worktree_id.strip()
    if "::" in texto:
        _, _, resto = texto.partition("::")
        texto = resto
    try:
        return str(Path(texto).expanduser().resolve())
    except (OSError, RuntimeError, ValueError):
        return texto


def _normalizar_ruta_local(raw_path):
    path = Path(str(raw_path or ""))
    if path.parts[:1] == ("~",):
        try:
            path = path.expanduser()
        except RuntimeError:
            pass
    try:
        return str(path.resolve())
    except (OSError, RuntimeError, ValueError):
        return str(path)


def _parsear_payload_dict(raw):
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            dato = json.loads(raw)
        except ValueError:
            return {}
        if isinstance(dato, dict):
            return dato
    return {}


def identificar_runs(sup_messages):
    """Indexa altas válidas (primera y todas), cierres y mapa senders (id de mensaje -> run_id)."""
    altas_por_run = defaultdict(list)
    primera_alta = {}
    ultima_alta = {}
    by_handle = {}
    senders = {}
    cierres = {}
    invalidas = []

    for msg in sorted(sup_messages, key=_orden_mensaje):
        subj = str(msg.get("subject") or "")
        kind, _, value = subj.partition(": ")
        handle = msg.get("from_handle") or ""
        if kind == "alta":
            data = estado.fields(msg.get("body") or "")
            run_id = data.get("run", "")
            raw_path = data.get("proyecto", "")
            path = Path(raw_path)
            if path.parts[:1] == ("~",):
                try:
                    path = path.expanduser()
                except RuntimeError:
                    pass
            intent = PurePosixPath(value)
            if (
                not re.fullmatch(r"run_[\w-]+", run_id)
                or not data.get("rama")
                or not path.is_absolute()
                or intent.parts[:1] != ("intent",)
                or intent.name != "intent.md"
                or ".." in intent.parts
            ):
                invalidas.append({"msg_id": msg.get("id"), "code": "invalid_registration"})
                continue
            by_handle[handle] = run_id
            altas_por_run[run_id].append((msg, data, value, _normalizar_ruta_local(path)))
            if run_id not in primera_alta:
                primera_alta[run_id] = (msg, data, value, _normalizar_ruta_local(path))
            ultima_alta[run_id] = (msg, data, value, _normalizar_ruta_local(path))
            cierres.pop(run_id, None)
        run_id = by_handle.get(handle)
        if run_id:
            if isinstance(msg.get("id"), str):
                senders[msg["id"]] = run_id
            if kind == "cierre" and value == ultima_alta[run_id][2]:
                cierres[run_id] = msg

    return {
        "altas_por_run": dict(altas_por_run),
        "primera_alta": primera_alta,
        "ultima_alta": ultima_alta,
        "cierres": cierres,
        "senders": senders,
        "invalidas": invalidas,
    }


def identificar_sesiones_supervisor(
    mensajes,
    *,
    sup_terminal="",
    supervisor_run="",
    orchestrator_handles=None,
    worker_handles=None,
):
    """Identifica terminales del supervisor por archivo terminal y respuestas a preguntas."""
    excluidos = set(orchestrator_handles or ()) | set(worker_handles or ())
    handles = set()
    if isinstance(sup_terminal, str) and sup_terminal.strip():
        handles.add(sup_terminal.strip())

    prefijo_sup = f"run:{supervisor_run}" if supervisor_run else ""
    sup_pregunta_ids = {
        msg["id"]
        for msg in mensajes
        if isinstance(msg.get("id"), str)
        and str(msg.get("subject") or "").startswith("pregunta: ")
        and (not prefijo_sup or msg.get("to_handle") == prefijo_sup)
    }

    for msg in mensajes:
        rem = msg.get("from_handle")
        if not isinstance(rem, str) or not rem.startswith("term_") or rem in excluidos:
            continue
        subj = str(msg.get("subject") or "")
        if subj.startswith("Re:") and msg.get("thread_id") in sup_pregunta_ids:
            handles.add(rem)
        elif subj.startswith("decisión: "):
            target = subj.removeprefix("decisión: ")
            if target in sup_pregunta_ids and str(msg.get("body") or "").strip() != "ya resuelta (panel)":
                handles.add(rem)
    return handles


def _rango_dispatch(w, task, mensajes_run):
    recurso = w.get("resource") or {}
    candidatos_ini = []
    worker_done_fin = []
    task_fin = []
    release_fin = []
    if task:
        t_ini, _ = parsear_fecha(task.get("created_at"))
        t_fin, _ = parsear_fecha(task.get("completed_at"))
        if t_ini:
            candidatos_ini.append(t_ini)
        if t_fin:
            task_fin.append(t_fin)
    for raw in (recurso.get("releaseCompletedAt"), recurso.get("releaseRequestedAt")):
        dt, _ = parsear_fecha(raw)
        if dt:
            release_fin.append(dt)
    did = w.get("dispatchId")
    for msg in mensajes_run:
        if msg.get("type") != "worker_done":
            continue
        payload = _parsear_payload_dict(msg.get("payload"))
        if did and payload.get("dispatchId") == did:
            dt, _ = parsear_fecha(msg.get("created_at"))
            if dt:
                worker_done_fin.append(dt)
    ini = min(candidatos_ini) if candidatos_ini else None
    if worker_done_fin:
        fin = max(worker_done_fin)
    elif task_fin:
        fin = max(task_fin)
    elif release_fin:
        fin = max(release_fin)
    else:
        fin = None
    return ini, fin


def _elegir_intervalo(candidatos, ts):
    """Elige un único dueño entre los usos de la terminal cuyo run sigue activo en ts."""
    if not candidatos:
        return None
    if len(candidatos) == 1:
        return candidatos[0][2]
    contienen = [
        (idx, item)
        for idx, item in enumerate(candidatos)
        if (item[0] is None or item[0] <= ts) and (item[1] is None or ts <= item[1])
    ]
    if contienen:
        # Si varios intervalos coinciden en el borde, elegir el último iniciado <= ts.
        contienen.sort(key=lambda pair: (pair[1][0] or _MIN_UTC, pair[0]))
        return contienen[-1][1][2]
    anteriores = [
        (idx, item)
        for idx, item in enumerate(candidatos)
        if item[0] is not None and item[0] <= ts
    ]
    if anteriores:
        anteriores.sort(key=lambda pair: (pair[1][0], pair[0]))
        return anteriores[-1][1][2]
    con_ini = [(abs((item[0] - ts).total_seconds()), idx, item) for idx, item in enumerate(candidatos) if item[0] is not None]
    if con_ini:
        con_ini.sort(key=lambda triple: (triple[0], triple[1]))
        return con_ini[0][2][2]
    return candidatos[-1][2]


def _nuevo_acumulador_senal():
    return {
        "tokens_entrada": 0,
        "tiene_entrada": False,
        "tokens_cache": 0,
        "tiene_cache": False,
        "tokens_salida": 0,
        "tiene_salida": False,
        "costo_usd": 0.0,
        "tiene_costo": False,
        "modelos": defaultdict(lambda: {"in": 0, "cache": 0, "out": 0, "tiene_in": False, "tiene_out": False}),
    }


def _registrar_uso_en_bucket(bucket, senal, uso):
    bucket["tiene_eventos"] = True
    if uso.get("agente"):
        bucket["agente"] = uso["agente"]
    if uso.get("modelo"):
        bucket["modelo"] = uso["modelo"]
        bucket.setdefault("modelos_vistos", set()).add(uso["modelo"])
    if uso.get("effort"):
        bucket["effort"] = uso["effort"]
        bucket.setdefault("efforts_vistos", set()).add(uso["effort"])
    if uso.get("nombre_agente"):
        bucket["nombre"] = uso["nombre_agente"]
    if senal not in SENALES_PRIORIDAD:
        return
    acc = bucket["por_senal"][senal]
    modelo_key = uso.get("modelo") or ""
    mod_acc = acc["modelos"][modelo_key]
    if uso.get("tokens_entrada") is not None:
        acc["tokens_entrada"] += uso["tokens_entrada"]
        acc["tiene_entrada"] = True
        mod_acc["in"] += uso["tokens_entrada"]
        mod_acc["tiene_in"] = True
        if uso.get("tokens_cache") is not None:
            acc["tokens_cache"] += uso["tokens_cache"]
            acc["tiene_cache"] = True
            mod_acc["cache"] += uso["tokens_cache"]
    if uso.get("tokens_salida") is not None:
        acc["tokens_salida"] += uso["tokens_salida"]
        acc["tiene_salida"] = True
        mod_acc["out"] += uso["tokens_salida"]
        mod_acc["tiene_out"] = True
    if uso.get("costo_usd") is not None:
        acc["costo_usd"] += uso["costo_usd"]
        acc["tiene_costo"] = True


def _finalizar_bucket(bucket):
    por_senal = bucket["por_senal"]
    tokens_entrada = None
    tokens_cache = None
    modelos_tokens = None
    for senal in SENALES_PRIORIDAD:
        acc = por_senal[senal]
        if acc["tiene_entrada"]:
            tokens_entrada = acc["tokens_entrada"]
            tokens_cache = acc["tokens_cache"] if acc["tiene_cache"] else 0
            modelos_tokens = acc["modelos"]
            break

    tokens_salida = None
    for senal in SENALES_PRIORIDAD:
        acc = por_senal[senal]
        if acc["tiene_salida"]:
            tokens_salida = acc["tokens_salida"]
            if modelos_tokens is None:
                modelos_tokens = acc["modelos"]
            break

    costo_usd = None
    for senal in SENALES_PRIORIDAD:
        acc = por_senal[senal]
        if acc["tiene_costo"]:
            costo_usd = acc["costo_usd"]
            break

    sin_tarifa = set()
    costo_parcial = False
    if costo_usd is None and modelos_tokens:
        suma_est = 0.0
        alguno = False
        for mod, m_acc in modelos_tokens.items():
            if not m_acc["tiene_in"] or not m_acc["tiene_out"]:
                costo_parcial = True
                continue
            est = genai.estimar_costo(mod, m_acc["in"], m_acc["out"], m_acc["cache"])
            if est is None:
                if mod:
                    sin_tarifa.add(mod)
                costo_parcial = True
            else:
                suma_est += est
                alguno = True
        if alguno:
            costo_usd = suma_est

    if tokens_entrada is not None:
        cache_leida = tokens_cache if tokens_cache is not None else 0
        entrada_nueva = tokens_entrada - cache_leida
    else:
        cache_leida = None
        entrada_nueva = None

    return {
        "tiene_telemetria": bool(bucket["tiene_eventos"]),
        "tiene_tokens": tokens_entrada is not None or tokens_salida is not None,
        "agente": bucket["agente"],
        "modelo": bucket["modelo"],
        "effort": bucket.get("effort"),
        "nombre": bucket.get("nombre"),
        "modelos_vistos": sorted(bucket.get("modelos_vistos", ())),
        "efforts_vistos": sorted(bucket.get("efforts_vistos", ())),
        "tokens": {
            "entrada_nueva": entrada_nueva,
            "cache_leida": cache_leida,
            "salida": tokens_salida,
        },
        "tokens_entrada_total": tokens_entrada,
        "costo_usd": costo_usd,
        "costo_rotulo": "estimación" if costo_usd is not None else None,
        "costo_parcial": costo_parcial,
        "sin_tarifa_modelos": sorted(sin_tarifa),
    }


def _sumar_consumos(items):
    """Suma listas de dicts de consumo finalizados, preservando None si falta todo."""
    con_entrada = [x for x in items if x["tokens"]["entrada_nueva"] is not None]
    con_salida = [x for x in items if x["tokens"]["salida"] is not None]
    con_costo = [x for x in items if x["costo_usd"] is not None]

    tokens = {
        "entrada_nueva": sum(x["tokens"]["entrada_nueva"] for x in con_entrada) if con_entrada else None,
        "cache_leida": sum(x["tokens"]["cache_leida"] for x in con_entrada) if con_entrada else None,
        "salida": sum(x["tokens"]["salida"] for x in con_salida) if con_salida else None,
    }
    costo_usd = sum(x["costo_usd"] for x in con_costo) if con_costo else None
    sin_tarifa = sorted({m for x in items for m in x.get("sin_tarifa_modelos", ())})
    parcial = any((not x.get("tiene_tokens")) or x.get("total_parcial") for x in items) if items else False
    costo_parcial = (
        any(
            x.get("costo_parcial")
            or bool(x.get("sin_tarifa_modelos"))
            or (x.get("tiene_tokens") and x.get("costo_usd") is None)
            for x in items
        )
        if items
        else False
    )
    return {
        "tokens": tokens,
        "costo_usd": costo_usd,
        "costo_rotulo": "estimación" if costo_usd is not None else None,
        "total_parcial": parcial,
        "costo_parcial": costo_parcial,
        "sin_tarifa_modelos": sin_tarifa,
    }


def _nuevo_bucket():
    return {
        "tiene_eventos": False,
        "agente": None,
        "modelo": None,
        "por_senal": {s: _nuevo_acumulador_senal() for s in SENALES_PRIORIDAD},
    }


def _clave_agente(uso):
    """Clave del subagente de un pedido, o None si es del hilo principal."""
    if uso.get("workflow_id"):
        return f"workflow:{uso['workflow_id']}"
    if uso.get("agente_id"):
        return f"agente:{uso['agente_id']}"
    origen = uso.get("origen") or ""
    return f"agente:{origen}" if origen.startswith("agent:") else None


def _registrar_turno(turnos, owner_key, senal, uso, ts):
    turno = turnos.setdefault(
        (owner_key, uso["sesion_id"], uso["prompt_id"]),
        {"bucket": _nuevo_bucket(), "inicio": None, "primeros": {},
         "sesion_id": uso["sesion_id"], "prompt_id": uso["prompt_id"]},
    )
    _registrar_uso_en_bucket(turno["bucket"], senal, uso)
    if turno["inicio"] is None or ts < turno["inicio"]:
        turno["inicio"] = ts
    if senal in SENALES_PRIORIDAD and uso.get("tokens_entrada") is not None:
        primero = turno["primeros"].get(senal)
        if primero is None or ts < primero[0]:
            turno["primeros"][senal] = (ts, uso["tokens_entrada"], uso.get("tokens_cache"))


def _finalizar_turno(owner_key, turno):
    cons = _finalizar_bucket(turno["bucket"])
    primero = next((turno["primeros"][s] for s in SENALES_PRIORIDAD if s in turno["primeros"]), None)
    contexto = primero[1] if primero else None
    motivos = []
    if cons["modelo"] is None:
        motivos.append("sin modelo")
    if contexto is None:
        motivos.append("sin tokens de entrada")
    return owner_key, {
        "rol": owner_key[0],
        "sesion_id": turno["sesion_id"],
        "prompt_id": turno["prompt_id"],
        "inicio": turno["inicio"],
        "modelo": cons["modelo"],
        "effort": cons["effort"],
        "contexto": contexto,
        # Frío: más de la mitad del primer pedido es entrada nueva (la caché venció).
        "frio": None if primero is None or primero[2] is None else (primero[1] - primero[2]) * 2 > primero[1],
        "tokens": cons["tokens"],
        "costo_usd": cons["costo_usd"],
        "costo_rotulo": cons["costo_rotulo"],
        "costo_parcial": cons["costo_parcial"],
        "sin_tarifa_modelos": cons["sin_tarifa_modelos"],
        "sin_datos_motivo": "sin datos: " + " y ".join(motivos) if motivos else None,
    }


def _streaming_telemetria(otel_dir, t_min, t_max, resolver_dueno):
    """Lee en streaming una sola pasada sobre los JSONL del colector.

    Devuelve buckets por (dueño, agente), líneas inválidas, fechas y turnos por
    (dueño, sesión, prompt) del hilo principal de supervisor y orquestador.
    """
    buckets = defaultdict(_nuevo_bucket)
    turnos = {}
    lineas_invalidas = 0
    otel_dates = []
    if not otel_dir.is_dir():
        return buckets, lineas_invalidas, otel_dates, turnos

    dia_ini = (t_min - timedelta(days=1)).date() if t_min is not None else None
    dia_fin = (t_max + timedelta(days=1)).date() if t_max is not None else None

    for path in sorted(otel_dir.glob("*.jsonl")):
        try:
            dia_archivo = datetime.strptime(path.stem, "%Y-%m-%d").date()
        except ValueError:
            dia_archivo = None
        if dia_archivo is not None:
            otel_dates.append(dia_archivo)
            if (dia_ini is not None and dia_archivo < dia_ini) or (dia_fin is not None and dia_archivo > dia_fin):
                continue
        try:
            fh = path.open("rb")
        except OSError as error:
            raise MedidasError("leer telemetría", "telemetry_read_failed",
                               f"no se pudo leer {path.name}") from error
        with fh:
            for linea_bytes in fh:
                if not linea_bytes.strip():
                    continue
                try:
                    linea_raw = linea_bytes.decode("utf-8")
                    dato = json.loads(linea_raw)
                except (UnicodeDecodeError, ValueError):
                    lineas_invalidas += 1
                    continue
                if not isinstance(dato, dict):
                    lineas_invalidas += 1
                    continue
                recurso = dato.get("recurso") if isinstance(dato.get("recurso"), dict) else {}
                if dato.get("servicio") == SERVICIO_TRAZA or recurso.get("service.name") == SERVICIO_TRAZA:
                    continue
                ts, _ = parsear_fecha(dato.get("fin") or dato.get("inicio") or dato.get("recibido"))
                if ts is None:
                    lineas_invalidas += 1
                    continue
                if (t_min is not None and ts < t_min) or (t_max is not None and ts > t_max):
                    continue
                u = genai.uso(dato)
                if u is None:
                    continue
                owner_key = resolver_dueno(u, ts)
                # Los workers (dispatch) se miden enteros por tarea: solo estos dueños separan subagentes.
                agente = _clave_agente(u) if owner_key[0] in _DUENOS_CON_SUBAGENTES else None
                senal = dato.get("senal")
                _registrar_uso_en_bucket(buckets[(owner_key, agente)], senal, u)
                if agente is None and owner_key[0] in _DUENOS_CON_TURNOS and u.get("sesion_id") and u.get("prompt_id"):
                    _registrar_turno(turnos, owner_key, senal, u, ts)
    return buckets, lineas_invalidas, otel_dates, turnos


def _es_dispatch_parado(w):
    outcome = str((w.get("projection") or {}).get("outcome") or "").strip().lower()
    ws = str(w.get("workerState") or "").strip().lower()
    ds = str(w.get("dispatchStatus") or "").strip().lower()
    return outcome in ESTADOS_DISPATCH_PARADO or ws in ESTADOS_DISPATCH_PARADO or ds in ESTADOS_DISPATCH_PARADO


def _estado_prueba_final(task):
    """Clasifica una tarea raíz 'prueba final' por su estado/body; a diferencia de estado:task_status, no coteja el commit del cierre ni exige líneas de chequeo."""
    status = task.get("status")
    if status == "failed":
        return "fallida"
    if status != "completed":
        return "en_curso"
    result = _parsear_payload_dict(task.get("result"))
    body = result.get("body") if isinstance(result, dict) else None
    if not isinstance(body, str) or not body.strip():
        return "no_verificable"
    heading = body.splitlines()[0]
    if _PRUEBA_APRUEBA_RE.fullmatch(heading):
        return "aprobada"
    return "fallida"


def _paso_ancestro(tid, pasos, tasks_por_id):
    """Id del primer paso entre `tid` y sus ancestros, o None."""
    visto = set()
    while tid is not None and tid not in visto:
        if tid in pasos:
            return tid
        visto.add(tid)
        tid = (tasks_por_id.get(tid) or {}).get("parent_id")
    return None


def clasificar_tareas_y_vueltas(
    tasks, workers, consumo_por_dispatch, *, motivo_sin_telemetria="sin telemetría", ids_conocidos=frozenset()
):
    """Clasifica pasos, tareas hijas, tokens por tarea y vueltas por estructura.

    Un arreglo cuyo título trae un id (`h_…`/`r_…`) de `ids_conocidos` es fruto de la revisión: va en
    `vueltas["frutos"]`, aparte de las vueltas evitables. Un id desconocido se lista en `ids_desconocidos`.
    """
    if tasks is None or workers is None:
        return None
    # Las `espera:` son avisos para `estado`, no trabajo del intent.
    tasks = [t for t in tasks if not estado.is_wait_task(t)]

    workers_por_task = defaultdict(list)
    for w in workers:
        tid = w.get("taskId")
        if isinstance(tid, str) and tid:
            workers_por_task[tid].append(w)

    pasos = {}
    pruebas_finales = {}
    tasks_por_id = {}
    for t in tasks:
        tid = t.get("id")
        if not isinstance(tid, str):
            continue
        tasks_por_id[tid] = t
        title = str(t.get("task_title") or "")
        parent_id = t.get("parent_id")
        cancelada = t.get("status") == "failed" and "cancelado" in str(t.get("result") or "").casefold()
        if parent_id is None and _PASO_RE.match(title) and not t.get("dispatch_id") and tid not in workers_por_task:
            res_txt = str(t.get("result") or "").strip()
            pasos[tid] = {
                "id": tid,
                "titulo": title,
                "aceptado": (not cancelada) and t.get("status") == "completed" and res_txt.startswith("aceptado:"),
            }
        elif cancelada:
            continue
        elif parent_id is None and title.strip().lower() == "prueba final":
            pruebas_finales[tid] = {
                "id": tid,
                "titulo": title,
                "estado": _estado_prueba_final(t),
                "hijas_ids": [],
            }

    for t in tasks:
        tid = t.get("id")
        pid = t.get("parent_id")
        if isinstance(tid, str) and pid in pruebas_finales:
            pruebas_finales[pid]["hijas_ids"].append(tid)

    tareas_out = []
    consumo_por_task = {}
    vueltas_items = []
    arreglos_sin_padre = []
    frutos = []
    ids_desconocidos = []
    vueltas_vistas = set()

    # Excluir pasos contenedores (aceptados, abiertos o cancelados); tareas sin worker figuran con motivo "sin worker" y no afectan cobertura.
    candidatas_ids = []
    vistos = set()
    for t in tasks:
        tid = t.get("id")
        if isinstance(tid, str) and tid not in pasos and tid not in vistos:
            candidatas_ids.append(tid)
            vistos.add(tid)
    for tid in workers_por_task:
        if tid not in pasos and tid not in vistos:
            candidatas_ids.append(tid)
            vistos.add(tid)

    for tid in candidatas_ids:
        t = tasks_por_id.get(tid, {"id": tid, "task_title": tid, "parent_id": None, "status": "unknown"})
        title = str(t.get("task_title") or tid)
        parent_id = t.get("parent_id")
        disps = workers_por_task.get(tid, [])
        paso_id = _paso_ancestro(parent_id, pasos, tasks_por_id)
        disps_consumos = [
            consumo_por_dispatch.get(w.get("dispatchId")) or _consumo_vacio()
            for w in disps
            if w.get("dispatchId")
        ]
        if disps_consumos:
            agregado = _sumar_consumos(disps_consumos)
            tiene_tel = any(c["tiene_tokens"] for c in disps_consumos)
            total_parcial_t = agregado["total_parcial"] or not tiene_tel
            motivo_sd = motivo_sin_telemetria if total_parcial_t else None
        else:
            agregado = _sumar_consumos([])
            tiene_tel = False
            total_parcial_t = False
            motivo_sd = "sin worker"

        if tid in pruebas_finales:
            tipo = "prueba_final"
        elif parent_id in pruebas_finales:
            tipo = "arreglo_prueba_final"
        elif paso_id and _ARREGLO_RE.match(title):
            tipo = "arreglo"
        elif _ARREGLO_RE.match(title):
            tipo = "arreglo_sin_padre"  # sin ningún paso entre sus ancestros
        elif _ADVERSARIO_RE.match(title):
            tipo = "adversario"
        elif _CONCILIO_RE.match(title):
            tipo = "concilio"
        else:
            tipo = "construccion"

        entrada_t = {
            "id": tid,
            "parent_id": parent_id,
            "titulo": title,
            "tipo": tipo,
            "dispatches": [w.get("dispatchId") for w in disps if w.get("dispatchId")],
            "tokens": agregado["tokens"],
            "costo_usd": agregado["costo_usd"],
            "costo_rotulo": agregado["costo_rotulo"],
            "total_parcial": total_parcial_t,
            "costo_parcial": agregado["costo_parcial"],
            "tiene_telemetria": tiene_tel,
            "paso_id": paso_id,
            "sin_datos_motivo": motivo_sd,
            "sin_tarifa_modelos": agregado["sin_tarifa_modelos"],
            "_disps_consumos": disps_consumos,
        }
        tareas_out.append(entrada_t)
        consumo_por_task[tid] = entrada_t

        enlace = None
        if tipo in ("arreglo", "arreglo_sin_padre"):
            for ref in _ENLACE_RE.findall(title):
                if ref in ids_conocidos:
                    enlace = enlace or ref
                else:
                    ids_desconocidos.append({"tarea": tid, "id": ref})

        # Clasificación de vueltas por estructura sin contar dos veces una tarea.
        if enlace:
            vueltas_vistas.add(tid)
            frutos.append({
                "id": tid,
                "parent_id": parent_id,
                "titulo": title,
                "motivo": "fruto_de_revision",
                "enlace": enlace,
                "tokens": agregado["tokens"],
                "costo_usd": agregado["costo_usd"],
                "costo_rotulo": agregado["costo_rotulo"],
                "total_parcial": entrada_t["total_parcial"],
                "costo_parcial": agregado["costo_parcial"],
                "sin_tarifa_modelos": agregado["sin_tarifa_modelos"],
                "_disps_consumos": disps_consumos,
            })
        elif tipo == "arreglo":
            vueltas_vistas.add(tid)
            vueltas_items.append({
                "id": tid,
                "parent_id": parent_id,
                "paso_id": paso_id,
                "titulo": title,
                "motivo": "arreglo",
                "tokens": agregado["tokens"],
                "costo_usd": agregado["costo_usd"],
                "costo_rotulo": agregado["costo_rotulo"],
                "total_parcial": entrada_t["total_parcial"],
                "costo_parcial": agregado["costo_parcial"],
                "sin_tarifa_modelos": agregado["sin_tarifa_modelos"],
                "_disps_consumos": disps_consumos,
            })
        elif parent_id in pasos and not pasos[parent_id]["aceptado"]:
            hay_parado_o_relanzado = (
                len(disps) > 1
                or any(_es_dispatch_parado(w) for w in disps)
                or (t.get("status") == "failed" and bool(disps))
            )
            if hay_parado_o_relanzado and tid not in vueltas_vistas:
                vueltas_vistas.add(tid)
                vueltas_items.append({
                    "id": tid,
                    "parent_id": parent_id,
                    "titulo": title,
                    "motivo": "worker_parado_o_relanzado",
                    "tokens": agregado["tokens"],
                    "costo_usd": agregado["costo_usd"],
                    "costo_rotulo": agregado["costo_rotulo"],
                    "total_parcial": entrada_t["total_parcial"],
                    "costo_parcial": agregado["costo_parcial"],
                    "sin_tarifa_modelos": agregado["sin_tarifa_modelos"],
                    "_disps_consumos": disps_consumos,
                })
        elif tipo == "arreglo_sin_padre":
            vueltas_vistas.add(tid)
            arreglos_sin_padre.append({
                "id": tid,
                "parent_id": parent_id,
                "titulo": title,
                "motivo": "arreglo_sin_padre",
                "tokens": agregado["tokens"],
                "costo_usd": agregado["costo_usd"],
                "costo_rotulo": agregado["costo_rotulo"],
                "total_parcial": entrada_t["total_parcial"],
                "costo_parcial": agregado["costo_parcial"],
                "sin_tarifa_modelos": agregado["sin_tarifa_modelos"],
                "_disps_consumos": disps_consumos,
            })
        elif parent_id is None and tid not in pruebas_finales:
            cancelada = t.get("status") == "failed" and "cancelado" in str(t.get("result") or "").casefold()
            if not cancelada and t.get("status") != "completed":
                if (len(disps) > 1 or any(_es_dispatch_parado(w) for w in disps)) and tid not in vueltas_vistas:
                    vueltas_vistas.add(tid)
                    vueltas_items.append({
                        "id": tid,
                        "parent_id": None,
                        "titulo": title,
                        "motivo": "worker_parado_o_relanzado",
                        "tokens": agregado["tokens"],
                        "costo_usd": agregado["costo_usd"],
                        "costo_rotulo": agregado["costo_rotulo"],
                        "total_parcial": entrada_t["total_parcial"],
                        "costo_parcial": agregado["costo_parcial"],
                        "sin_tarifa_modelos": agregado["sin_tarifa_modelos"],
                        "_disps_consumos": disps_consumos,
                    })

    for pf_id, pf in pruebas_finales.items():
        if pf["estado"] != "fallida" or pf_id in vueltas_vistas:
            continue
        vueltas_vistas.add(pf_id)
        miembros = [consumo_por_task[mid] for mid in [pf_id, *pf["hijas_ids"]] if mid in consumo_por_task]
        disps_grupo = [c for m in miembros for c in m["_disps_consumos"]]
        agr_pf = _sumar_consumos(disps_grupo)
        vueltas_items.append({
            "id": pf_id,
            "parent_id": None,
            "titulo": pf["titulo"],
            "motivo": "prueba_final_fallida",
            "hijas_ids": list(pf["hijas_ids"]),
            "tokens": agr_pf["tokens"],
            "costo_usd": agr_pf["costo_usd"],
            "costo_rotulo": agr_pf["costo_rotulo"],
            "total_parcial": agr_pf["total_parcial"] or not disps_grupo,
            "costo_parcial": agr_pf["costo_parcial"],
            "sin_tarifa_modelos": agr_pf["sin_tarifa_modelos"],
            "_disps_consumos": disps_grupo,
        })

    todas_vueltas_disps = [c for v in (*vueltas_items, *arreglos_sin_padre) for c in v["_disps_consumos"]]
    suma_vueltas = _sumar_consumos(todas_vueltas_disps)
    suma_frutos = _sumar_consumos([c for v in frutos for c in v["_disps_consumos"]])
    for item in (*tareas_out, *vueltas_items, *arreglos_sin_padre, *frutos):
        item.pop("_disps_consumos", None)

    return {
        "pasos": list(pasos.values()),
        "tareas": tareas_out,
        "vueltas": {
            "cantidad": len(vueltas_items),
            "items": vueltas_items,
            "arreglos_sin_padre": arreglos_sin_padre,
            "frutos": frutos,
            "frutos_tokens": suma_frutos["tokens"],
            "frutos_costo_usd": suma_frutos["costo_usd"],
            "ids_desconocidos": ids_desconocidos,
            "total_vueltas_con_sin_padre": len(vueltas_items) + len(arreglos_sin_padre),
            "tokens": suma_vueltas["tokens"],
            "costo_usd": suma_vueltas["costo_usd"],
            "costo_rotulo": suma_vueltas["costo_rotulo"],
            "total_parcial": suma_vueltas["total_parcial"],
            "costo_parcial": suma_vueltas["costo_parcial"],
            "sin_tarifa_modelos": suma_vueltas["sin_tarifa_modelos"],
        },
    }


def _construir_indice_duenos(
    runs_info,
    mensajes_globales,
    tasks_por_run,
    workers_por_run,
    *,
    sup_terminal="",
    supervisor_run="",
    terminals_list=None,
    repo_worktrees=None,
    root_path=None,
):
    """Construye el mapa único de atribución de eventos antes de leer el stream."""
    altas_por_run = runs_info["altas_por_run"]
    cierres = runs_info["cierres"]
    root_res = _normalizar_ruta_local(root_path) if root_path is not None else None
    repo_wts = set(repo_worktrees or ())
    if root_res:
        repo_wts.add(root_res)

    orq_handles = set()
    worker_handles = set()
    term_owners = defaultdict(list)  # terminal -> [(ini_dt, fin_dt, owner_tuple)]
    worktrees_dedicados = {}         # wt_norm -> set of (run_id, owner_tuple)
    alta_handles_por_run = defaultdict(set)
    run_windows = {}                 # run_id -> (primera_alta_dt, cierre_dt)

    for run_id, altas in altas_por_run.items():
        primera_alta_dt, _ = parsear_fecha(altas[0][0].get("created_at"))
        cierre_msg = cierres.get(run_id)
        cierre_dt, _ = parsear_fecha(cierre_msg.get("created_at")) if cierre_msg else (None, None)
        run_windows[run_id] = (primera_alta_dt, cierre_dt)
        for idx, (alta_msg, _, _, wt_res) in enumerate(altas):
            h = alta_msg.get("from_handle")
            if isinstance(h, str) and h:
                orq_handles.add(h)
                alta_handles_por_run[run_id].add(h)
                ini_dt, _ = parsear_fecha(alta_msg.get("created_at"))
                if idx + 1 < len(altas):
                    fin_dt, _ = parsear_fecha(altas[idx + 1][0].get("created_at"))
                    if cierre_dt is not None and (fin_dt is None or fin_dt > cierre_dt):
                        fin_dt = cierre_dt
                else:
                    fin_dt = cierre_dt
                owner = ("orquestador", run_id, alta_msg.get("id"))
                term_owners[h].append((ini_dt, fin_dt, owner))
                if wt_res and wt_res != root_res:
                    repo_wts.add(wt_res)
                    worktrees_dedicados.setdefault(wt_res, set()).add((run_id, owner))

        tasks = tasks_por_run.get(run_id) or []
        workers = workers_por_run.get(run_id) or []
        tasks_by_id = {t["id"]: t for t in tasks if isinstance(t.get("id"), str)}
        mensajes_run = [m for m in mensajes_globales if m.get("run_id") == run_id]
        for w in workers:
            did = w.get("dispatchId")
            if not did:
                continue
            recurso = w.get("resource") or {}
            th = w.get("agentTerminalHandle") or recurso.get("terminalHandle")
            wt_raw = recurso.get("worktreeId") or ((w.get("projection") or {}).get("workspace") or {}).get("id")
            wt_norm = _normalizar_worktree_ruta(wt_raw)
            owner = ("dispatch", run_id, w.get("taskId"), did)
            if isinstance(th, str) and th:
                worker_handles.add(th)
                ini_dt, fin_dt = _rango_dispatch(w, tasks_by_id.get(w.get("taskId")), mensajes_run)
                if primera_alta_dt is not None and (ini_dt is None or ini_dt < primera_alta_dt):
                    ini_dt = primera_alta_dt
                if cierre_dt is not None and fin_dt is not None and fin_dt > cierre_dt:
                    fin_dt = cierre_dt
                term_owners[th].append((ini_dt, fin_dt, owner))
            if wt_norm and wt_norm != root_res:
                repo_wts.add(wt_norm)
                worktrees_dedicados.setdefault(wt_norm, set()).add((run_id, owner))

    sup_handles = identificar_sesiones_supervisor(
        mensajes_globales,
        sup_terminal=sup_terminal,
        supervisor_run=supervisor_run,
        orchestrator_handles=orq_handles,
        worker_handles=worker_handles,
    )

    # Consultas por mensaje al run o por terminal viva en worktree dedicado.
    conocidos_por_run = {
        run_id: alta_handles_por_run[run_id]
        | {
            w.get("agentTerminalHandle") or (w.get("resource") or {}).get("terminalHandle")
            for w in (workers_por_run.get(run_id) or [])
        }
        for run_id in altas_por_run
    }
    consultas_registradas = set()
    consulta_msgs = defaultdict(list)
    for msg in mensajes_globales:
        dest = str(msg.get("to_handle") or "")
        rem = msg.get("from_handle")
        if not dest.startswith("run:") or not isinstance(rem, str) or not rem.startswith("term_"):
            continue
        rid = dest.removeprefix("run:")
        if (
            rid in altas_por_run
            and rem not in conocidos_por_run.get(rid, ())
            and rem not in sup_handles
            and rem not in orq_handles
            and rem not in worker_handles
        ):
            if (rem, rid) not in consultas_registradas:
                consultas_registradas.add((rem, rid))
                r_ini, r_fin = run_windows.get(rid, (None, None))
                term_owners[rem].append((r_ini, r_fin, ("consulta", rid, rem)))
            m_dt, _ = parsear_fecha(msg.get("created_at"))
            if m_dt is not None:
                consulta_msgs[rem].append((m_dt, _orden_mensaje(msg), rid))

    for trow in terminals_list or ():
        th = trow.get("handle")
        wt_norm = _normalizar_worktree_ruta(trow.get("worktreePath"))
        if (
            isinstance(th, str)
            and th
            and wt_norm in worktrees_dedicados
            and th not in term_owners
            and th not in sup_handles
            and th not in orq_handles
        ):
            rids = {rid for rid, _ in worktrees_dedicados[wt_norm]}
            if len(rids) == 1:
                rid = next(iter(rids))
                r_ini, r_fin = run_windows.get(rid, (None, None))
                term_owners[th].append((r_ini, r_fin, ("consulta", rid, th)))

    # Si una terminal fue reutilizada, ordenamos por fin (sin fin, al final; a igual fin, por inicio)
    # y cada uso empieza como pronto en el fin del anterior, nunca después de su propio fin.
    for th, usos in term_owners.items():
        if all(u[2][0] == "consulta" for u in usos):
            continue
        if len(usos) == 1:
            u_ini, u_fin, u_own = usos[0]
            if u_fin is not None and u_ini is not None and u_ini > u_fin:
                term_owners[th] = [(u_fin, u_fin, u_own)]
            continue
        ordenados = sorted(
            enumerate(usos),
            key=lambda item: (item[1][1] is None, item[1][1] or _MAX_UTC, item[1][0] or _MIN_UTC, item[0]),
        )
        ajustados = []
        prev_fin = None
        for _, (u_ini, u_fin, u_own) in ordenados:
            if prev_fin is not None and (u_ini is None or u_ini < prev_fin):
                u_ini = prev_fin
            if u_fin is not None and u_ini is not None and u_ini > u_fin:
                u_ini = u_fin
            ajustados.append((u_ini, u_fin, u_own))
            if u_fin is not None and (prev_fin is None or u_fin > prev_fin):
                prev_fin = u_fin
        term_owners[th] = ajustados

    def _en_ventana_run(rid, ts):
        r_ini, r_fin = run_windows.get(rid, (None, None))
        return (r_ini is None or r_ini <= ts) and (r_fin is None or ts <= r_fin)

    def resolver_dueno(uso, ts):
        term = uso.get("terminal")
        wt_norm = _normalizar_worktree_ruta(uso.get("worktree"))
        sesion = uso.get("sesion")
        if term:
            if term in sup_handles:
                return ("supervisor", term)
            if term in term_owners:
                candidatos = [item for item in term_owners[term] if _en_ventana_run(item[2][1], ts)]
                if len(candidatos) > 1 and term in consulta_msgs:
                    rids_abiertos = {item[2][1] for item in candidatos}
                    prev_msgs = [
                        (m_dt, m_ord, m_rid)
                        for m_dt, m_ord, m_rid in consulta_msgs[term]
                        if m_rid in rids_abiertos and m_dt <= ts
                    ]
                    if prev_msgs:
                        _, _, elegido_rid = max(prev_msgs, key=lambda x: (x[0], x[1]))
                        return ("consulta", elegido_rid, term)
                owner = _elegir_intervalo(candidatos, ts)
                if owner is not None:
                    return owner
            elif wt_norm in worktrees_dedicados:
                rids = {rid for rid, _ in worktrees_dedicados[wt_norm] if _en_ventana_run(rid, ts)}
                if len(rids) == 1:
                    return ("consulta", next(iter(rids)), term)
            if isinstance(wt_norm, str) and wt_norm.startswith("/") and wt_norm not in repo_wts:
                return ("ajeno", "otro_repo", term)
            return ("sin_atribuir", term)

        if wt_norm in worktrees_dedicados:
            owners_wt = [own for rid, own in worktrees_dedicados[wt_norm] if _en_ventana_run(rid, ts)]
            if len(owners_wt) == 1:
                return owners_wt[0]
        if isinstance(wt_norm, str) and wt_norm.startswith("/") and wt_norm not in repo_wts:
            return ("ajeno", "otro_repo", sesion or "_sin_term_")
        return ("sin_atribuir", sesion or wt_norm or "_sin_term_")

    return {
        "resolver_dueno": resolver_dueno,
        "sup_handles": sup_handles,
        "orq_handles": orq_handles,
        "alta_handles_por_run": alta_handles_por_run,
    }


def _mensajes_de_run(run_id, mensajes_globales, senders, alta_handles, workers):
    worker_handles = {
        w.get("agentTerminalHandle") or (w.get("resource") or {}).get("terminalHandle")
        for w in (workers or [])
    } - {None, ""}
    dispatches = {f"dispatch:{w['dispatchId']}" for w in (workers or []) if w.get("dispatchId")}
    handles = set(alta_handles) | worker_handles | {f"run:{run_id}"}
    run_msgs = []
    for msg in mensajes_globales:
        mid = msg.get("id")
        sender_run = senders.get(mid) if isinstance(mid, str) else None
        if sender_run is not None:
            if sender_run == run_id:
                run_msgs.append(msg)
            continue
        if (
            msg.get("run_id") == run_id
            or msg.get("from_handle") in handles
            or msg.get("to_handle") in handles
            or msg.get("from_handle") in dispatches
            or msg.get("to_handle") in dispatches
        ):
            run_msgs.append(msg)
    preguntas_ids = {m["id"] for m in run_msgs if str(m.get("subject") or "").startswith("pregunta: ") and m.get("id")}
    vistos = {m.get("id") for m in run_msgs}
    for msg in mensajes_globales:
        mid = msg.get("id")
        if mid in vistos:
            continue
        subj = str(msg.get("subject") or "")
        if msg.get("thread_id") in preguntas_ids or (subj.startswith("decisión: ") and subj.removeprefix("decisión: ") in preguntas_ids):
            run_msgs.append(msg)
            vistos.add(mid)
    return run_msgs, preguntas_ids


_PASOS_VERIFICACION = ("concilio", "adversario", "revision", "fable", "prueba-final", "integridad")
_SEVERIDADES = ("critico", "importante", "menor")
_DESENLACES = ("aplicado", "riesgo", "descartado")
_REVISION_TITULO_RE = re.compile(r"^\s*(?:code[- ]review|revisi[oó]n)\b", re.IGNORECASE)
_EFFORTS = ("minimal", "low", "medium", "high", "xhigh", "max", "ultra")
_SUFIJO_NIVEL_RE = re.compile(r"(?:-(?:" + "|".join(_EFFORTS) + r"|tiered))+$")
_MOTIVOS_AGY_QUE_SE_MUESTRAN = (agy_uso.MOTIVO_FORMATO, agy_uso.MOTIVO_ILEGIBLE, agy_uso.MOTIVO_SIN_PEDIDOS)
NOTA_COSTO_POR_PASO = "el orquestador no se reparte por paso: su costo está en el total del run"
_HEADER_DECISION_FIELD_RE = re.compile(r"^(Estado|Fecha|Firmó|Revisión)\s*:(.*)$")
_SIN_VERIFICAR_VACIO = frozenset({"", "ninguno", "ninguna", "nada", "-", "—", "no", "no aplica"})


def _lista_de(valor, tipo):
    return isinstance(valor, list) and all(isinstance(x, tipo) for x in valor)


def _evento_valido(e):
    """Valida la forma mínima de un evento de hallazgos.jsonl (lo escribe `hallazgo`, pero el archivo es externo)."""
    texto = lambda k: isinstance(e.get(k), str) and bool(e[k])  # noqa: E731
    tipo = e.get("tipo")
    if tipo == "revision":
        return (texto("id") and texto("run") and texto("commit") and texto("autor")
                and e.get("paso") in _PASOS_VERIFICACION and isinstance(e.get("revisores"), list)
                and all(isinstance(r, dict) and isinstance(r.get("nombre"), str) and isinstance(r.get("clave"), str)
                        for r in e["revisores"]))
    if tipo == "hallazgo":
        return (texto("id") and texto("revision") and _lista_de(e.get("encontrado_por"), str)
                and e.get("severidad") in _SEVERIDADES and e.get("desenlace") in _DESENLACES)
    if tipo == "cambio":
        return (texto("hallazgo") and e.get("desenlace") in (None, *_DESENLACES)
                and _lista_de(e.get("tambien", []), str))
    if tipo == "escape":
        return (e.get("paso") in (None, *_PASOS_VERIFICACION)
                and ((isinstance(e.get("de"), str) and bool(e["de"])) or (texto("run") and e.get("paso") is not None)))
    return False


def _referencia_conocida(ref, revisiones):
    """`r_…/<revisor>` apunta a una revisión del registro y a uno de sus revisores."""
    rid, _, nombre = ref.partition("/")
    return rid in revisiones and any(r["nombre"] == nombre for r in revisiones[rid]["revisores"])


def leer_hallazgos(registro_path):
    """Lee hallazgos.jsonl y aplica los `cambio` en orden; salta y cuenta líneas corruptas.

    Devuelve {"revisiones": {id: ...}, "hallazgos": {id: ...}, "escapes": [...], "invalidas": n}; el
    desenlace y `tambien` de cada hallazgo ya incluyen sus cambios.
    """
    eventos, invalidas = [], 0
    if registro_path is not None:
        path = Path(registro_path)
        try:
            fh = path.open("rb")
        except FileNotFoundError:
            fh = None
        except OSError as error:
            raise MedidasError("leer registro de hallazgos", "findings_read_failed",
                               f"no se pudo leer {path}") from error
        if fh is not None:
            with fh:
                for linea_bytes in fh:
                    if not linea_bytes.strip():
                        continue
                    try:
                        dato = json.loads(linea_bytes.decode("utf-8"))
                    except (UnicodeDecodeError, ValueError):
                        invalidas += 1
                        continue
                    if isinstance(dato, dict) and _evento_valido(dato):
                        eventos.append(dato)
                    else:
                        invalidas += 1
    revisiones = {e["id"]: e for e in eventos if e["tipo"] == "revision"}
    hallazgos = {}
    for e in eventos:
        if e["tipo"] != "hallazgo":
            continue
        if e["revision"] in revisiones:
            hallazgos[e["id"]] = {**e, "tambien": []}
        else:
            invalidas += 1
    for e in eventos:
        if e["tipo"] != "cambio":
            continue
        h = hallazgos.get(e["hallazgo"])
        if h is None or not all(_referencia_conocida(t, revisiones) for t in e.get("tambien", [])):
            invalidas += 1
            continue
        if e.get("desenlace") is not None:
            h["desenlace"] = e["desenlace"]
            h["autor_desenlace"] = e.get("autor")
        h["tambien"].extend(e.get("tambien", []))
    escapes = [e for e in eventos if e["tipo"] == "escape"]
    integridad = {}
    if any(r["clave"].startswith("integridad:") for e in revisiones.values() for r in e["revisores"]):
        integridad = _consumos_integridad(Path(registro_path))
    return {"revisiones": revisiones, "hallazgos": hallazgos, "escapes": escapes, "invalidas": invalidas,
            "integridad": integridad}


def _consumos_integridad(registro_path):
    """{id de revisión: consumo} de integridad.jsonl, en la carpeta de control del repo del registro."""
    # La copia del plugin de Orca no trae control.py: ahí la revisión queda sin consumo, no en cero.
    try:
        import control
    except ModuleNotFoundError as error:
        if error.name != "control":
            raise
        return {}

    ruta = control.carpeta_control(registro_path.parent.parent) / "integridad.jsonl"
    try:
        lineas = ruta.read_bytes().splitlines()
    except FileNotFoundError:
        return {}
    except OSError as error:
        raise MedidasError("leer registro de integridad", "integrity_read_failed",
                           f"no se pudo leer {ruta}") from error
    consumos = {}
    for linea in lineas:
        # Acá solo se buscan consumos; el registro lo valida integridad al leer.
        try:
            evento = json.loads(linea.decode("utf-8"))
            if evento["evento"] == "revision":
                consumos[evento["id"]] = evento["consumo"]
        except (UnicodeDecodeError, ValueError, KeyError, TypeError):
            continue
    return consumos


def _recurso_integridad(consumo, clave):
    """El consumo de una revisión de integridad como recurso de un revisor, o None si no hay dato."""
    if not isinstance(consumo, dict):
        return None
    entrada, cache, salida = (consumo.get(k) for k in ("entrada", "cache", "salida"))
    # Una corrida que no llegó a Codex se anota en cero: eso es falta de dato, no consumo nulo.
    if any(type(n) is not int or n < 0 for n in (entrada, cache, salida)) or not entrada + salida:
        return None
    costo = genai.estimar_costo(MODELO_INTEGRIDAD, entrada, salida, cache)
    item = {"tokens": {"entrada_nueva": max(entrada - cache, 0), "cache_leida": min(cache, entrada),
                       "salida": salida},
            "costo_usd": costo, "tiene_tokens": True, "costo_parcial": bool(consumo.get("cortada")),
            "sin_tarifa_modelos": [] if costo is not None else [MODELO_INTEGRIDAD]}
    return {"consumo": item, "dedup": ("clave", clave), "modelo": MODELO_INTEGRIDAD, "effort": "high"}


def _paso_de_tarea(titulo, tipo):
    if tipo == "prueba_final":
        return "prueba-final"
    if tipo == "adversario":
        return "adversario"
    if tipo == "concilio":
        return "revision" if _REVISION_TITULO_RE.match(titulo) else "concilio"
    return None


def _clave_de(revision, nombre):
    return next((r["clave"] for r in revision["revisores"] if r["nombre"] == nombre), None)


def _claves_que_lo_encontraron(h, registro):
    revision = registro["revisiones"][h["revision"]]
    claves = {_clave_de(revision, n) for n in h["encontrado_por"]}
    for ref in h["tambien"]:
        rid, _, nombre = ref.partition("/")
        otra = registro["revisiones"].get(rid)
        if otra and otra["commit"] == revision["commit"]:  # únicos: solo entre revisores del mismo commit
            claves.add(_clave_de(otra, nombre))
    return claves - {None}


def _consumo_vacio():
    return _finalizar_bucket(_nuevo_bucket())


def _consumo_parcial(item):
    return bool(item.get("costo_parcial") or item.get("total_parcial") or item.get("sin_tarifa_modelos"))


def _fila_verificacion(paso, revisiones, registro, revisores_por_commit, resolver, escapes):
    """Una fila por paso de verificación a partir de sus revisiones registradas."""
    por_revision = defaultdict(list)
    for h in registro["hallazgos"].values():
        por_revision[h["revision"]].append(h)
    confirmados = dict.fromkeys(_SEVERIDADES, 0)
    total_hallazgos = sin_comparacion = 0
    unicos, hay_comparacion = 0, False
    filas_revisor, recursos = [], {}
    for rev in revisiones:
        propios = {c.removeprefix("terminal:") for r in rev["revisores"] if (c := r["clave"]).startswith("terminal:")}
        comparable = len(revisores_por_commit[rev["commit"]]) >= 2
        hay_comparacion = hay_comparacion or comparable
        revisores = {r["nombre"]: {"revision": rev["id"], "nombre": r["nombre"], "clave": r["clave"],
                                   "modelo": r.get("modelo"), "effort": r.get("effort"),
                                   "hallazgos": 0, "confirmados": 0, "unicos": 0 if comparable else None}
                     for r in rev["revisores"]}
        for h in por_revision[rev["id"]]:
            total_hallazgos += 1
            claves = _claves_que_lo_encontraron(h, registro)
            confirmado = (h["desenlace"] in ("aplicado", "riesgo") and rev["autor"] not in propios
                          and h.get("autor_desenlace") not in propios)
            if confirmado:
                confirmados[h["severidad"]] += 1
                if not comparable:
                    sin_comparacion += 1
                elif len(claves) == 1:
                    unicos += 1
            for rv in revisores.values():
                if rv["clave"] in claves:
                    rv["hallazgos"] += 1
                    if confirmado:
                        rv["confirmados"] += 1
                        if comparable and len(claves) == 1:
                            rv["unicos"] += 1
        for rv in revisores.values():
            r = resolver(rv["clave"])
            if r is not None:
                rv["modelo"] = rv["modelo"] or r["modelo"]
                rv["effort"] = rv["effort"] or r["effort"]
                rv.update({k: r["consumo"][k] for k in ("tokens", "costo_usd")})
                rv["cociente_parcial"] = _consumo_parcial(r["consumo"])
                recursos[r["dedup"]] = r.get("total", r["consumo"])  # la misma clave en dos revisiones suma una vez
            else:
                rv.update({"tokens": None, "costo_usd": None, "cociente_parcial": False})
                recursos[("sin_consumo", rv["clave"])] = None
            rv["cociente"] = rv["confirmados"] / rv["costo_usd"] if rv["costo_usd"] and rv["hallazgos"] else None
            filas_revisor.append(rv)
    sin_consumo = sorted(k[1] for k, v in recursos.items() if v is None)
    agr = _sumar_consumos([v for v in recursos.values() if v is not None])
    total_confirmados = sum(confirmados.values())
    costo = agr["costo_usd"]
    costo_parcial = agr["costo_parcial"] or bool(sin_consumo) or agr["total_parcial"]
    return {
        "paso": paso, "revisiones": len(revisiones), "hallazgos": total_hallazgos,
        "confirmados": confirmados, "total_confirmados": total_confirmados,
        "unicos": unicos if hay_comparacion else None, "sin_comparacion": sin_comparacion,
        "escapes": escapes, "revisores": filas_revisor,
        "tokens": agr["tokens"], "costo_usd": costo, "costo_rotulo": "lista",
        "costo_parcial": costo_parcial,
        "sin_tarifa_modelos": agr["sin_tarifa_modelos"], "claves_sin_consumo": sin_consumo,
        # Con 0 hallazgos el costo se ve pero no hay cociente que mostrar.
        "cociente": total_confirmados / costo if costo and total_hallazgos else None,
        "cociente_parcial": costo_parcial,
        "sin_datos_motivo": None,
    }


def construir_verificacion(run_id, registro, pasos_estructurales, resolver):
    """Tabla de verificación de un run: una fila por paso, con "sin datos: sin registro" donde falte."""
    revisiones_por_paso = defaultdict(list)
    for rev in registro["revisiones"].values():
        if rev["run"] == run_id:
            revisiones_por_paso[rev["paso"]].append(rev)
    escapes = defaultdict(int)
    desconocidos = 0
    for e in registro["escapes"]:
        origen = registro["revisiones"].get(e["de"]) if e.get("de") else None
        if e.get("de") and origen is None:
            desconocidos += 1
            continue
        run, paso = (origen["run"], origen["paso"]) if origen else (e["run"], e["paso"])
        if run == run_id:
            escapes[paso] += 1
    revisores_por_commit = defaultdict(set)
    for rev in registro["revisiones"].values():
        revisores_por_commit[rev["commit"]].update(r["clave"] for r in rev["revisores"])
    filas = []
    for paso in _PASOS_VERIFICACION:
        if paso in revisiones_por_paso:
            filas.append(_fila_verificacion(
                paso, revisiones_por_paso[paso], registro, revisores_por_commit, resolver, escapes[paso]))
        elif paso in pasos_estructurales or escapes[paso]:
            filas.append({"paso": paso, "revisiones": 0, "escapes": escapes[paso],
                          "sin_datos_motivo": "sin datos: sin registro"})
    avisos = [f"{desconocidos} escapes apuntan a una revisión desconocida"] if desconocidos else []
    return {"pasos": filas, "avisos": avisos}


def agregar_verificacion(verificaciones):
    """Suma las tablas de varios runs por paso (resumen por rango)."""
    por_paso = defaultdict(list)
    for v in verificaciones:
        for fila in v["pasos"]:
            por_paso[fila["paso"]].append(fila)
    out = []
    for paso in _PASOS_VERIFICACION:
        filas = por_paso.get(paso)
        if not filas:
            continue
        con = [f for f in filas if f["revisiones"]]
        escapes = sum(f["escapes"] for f in filas)
        if not con:
            out.append({"paso": paso, "revisiones": 0, "escapes": escapes, "runs_sin_registro": len(filas),
                        "sin_datos_motivo": "sin datos: sin registro"})
            continue
        agr = _sumar_consumos([{**f, "tiene_tokens": f["tokens"]["entrada_nueva"] is not None
                                or f["tokens"]["salida"] is not None} for f in con])
        comparables = [f["unicos"] for f in con if f["unicos"] is not None]
        confirmados = {s: sum(f["confirmados"][s] for f in con) for s in _SEVERIDADES}
        total = sum(confirmados.values())
        hallazgos = sum(f["hallazgos"] for f in con)
        costo_parcial = agr["costo_parcial"] or agr["total_parcial"] or any(f["costo_parcial"] for f in con)
        out.append({
            "paso": paso, "revisiones": sum(f["revisiones"] for f in con), "hallazgos": hallazgos,
            "confirmados": confirmados, "total_confirmados": total,
            "unicos": sum(comparables) if comparables else None,
            "sin_comparacion": sum(f["sin_comparacion"] for f in con), "escapes": escapes,
            "runs_sin_registro": len(filas) - len(con),
            "tokens": agr["tokens"], "costo_usd": agr["costo_usd"], "costo_rotulo": "lista",
            "costo_parcial": costo_parcial,
            "sin_tarifa_modelos": agr["sin_tarifa_modelos"],
            "cociente": total / agr["costo_usd"] if agr["costo_usd"] and hallazgos else None,
            "cociente_parcial": costo_parcial,
            "sin_datos_motivo": None,
        })
    return out


def _costo_por_paso(estructura, run_total, estado_run):
    """REQ-11: total del run ÷ pasos aceptados, con el costo directo de cada paso al lado."""
    directos = []
    for p in estructura["pasos"]:
        # los arreglos de un concilio del paso también son del paso
        hijas = [t for t in estructura["tareas"]
                 if t["parent_id"] == p["id"] or (t["tipo"] == "arreglo" and t.get("paso_id") == p["id"])]
        agr = _sumar_consumos([{**t, "tiene_tokens": t["tiene_telemetria"]} for t in hijas])
        directos.append({"id": p["id"], "titulo": p["titulo"], "aceptado": p["aceptado"],
                         "tokens": agr["tokens"], "costo_usd": agr["costo_usd"],
                         "costo_parcial": agr["costo_parcial"] or agr["total_parcial"]})
    aceptados = sum(1 for p in directos if p["aceptado"])
    motivo = None
    if estado_run == "abierto":
        motivo = "sin datos: intent sin cerrar"
    elif not aceptados:
        motivo = "sin datos: sin pasos aceptados"
    elif run_total["costo_usd"] is None:
        motivo = "sin datos: sin costo del run"
    return {
        "aceptados": aceptados, "pasos": directos, "nota": NOTA_COSTO_POR_PASO,
        "costo_por_paso_aceptado": None if motivo else run_total["costo_usd"] / aceptados,
        "costo_parcial": run_total["costo_parcial"] or run_total["total_parcial"], "sin_datos_motivo": motivo,
    }


def resumir_intents(filas):
    """REQ-11 por intent: la suma de sus runs; con algún run sin cerrar, "sin datos: intent sin cerrar"."""
    por_intent = defaultdict(list)
    for r in filas:
        por_intent[r["intent"]].append(r)
    out = []
    for intent, runs in por_intent.items():
        cerrado = all(r["estado"] != "abierto" for r in runs)
        aceptados = sum((r["costo_por_paso"] or {}).get("aceptados", 0) for r in runs)
        agr = _sumar_consumos([{"tokens": r["tokens"], "costo_usd": r["costo_usd"],
                                "costo_parcial": r["costo_parcial"], "sin_tarifa_modelos": r["sin_tarifa_modelos"],
                                "total_parcial": r["cobertura"]["total_parcial"],
                                "tiene_tokens": r["tokens"]["entrada_nueva"] is not None} for r in runs])
        motivo = None if cerrado else "sin datos: intent sin cerrar"
        por_paso = None
        if cerrado and aceptados and agr["costo_usd"] is not None:
            por_paso = agr["costo_usd"] / aceptados
        elif cerrado:
            motivo = "sin datos: sin pasos aceptados" if not aceptados else "sin datos: sin costo"
        out.append({
            "intent": intent, "runs": len(runs), "cerrado": cerrado, "pasos_aceptados": aceptados,
            "tokens": agr["tokens"] if cerrado else None, "costo_usd": agr["costo_usd"] if cerrado else None,
            "costo_parcial": agr["costo_parcial"] or agr["total_parcial"],
            "costo_por_paso": por_paso, "sin_datos_motivo": motivo,
        })
    return out


def resumir_turnos(filas):
    """Resumen de turnos del rango: cantidad, fríos y su costo (sin repetir un turno que ven dos runs)."""
    vistos = {}
    for r in filas:
        for t in r["turnos"]:
            vistos[(t["rol"], t["sesion_id"], t["prompt_id"])] = t
    frios = [t for t in vistos.values() if t["frio"]]
    costos = [t["costo_usd"] for t in frios if t["costo_usd"] is not None]
    return {
        "cantidad": len(vistos), "frios": len(frios),
        "costo_frios_usd": sum(costos) if costos else None,
        "costo_frios_parcial": len(costos) < len(frios),
    }


def modelos_worker_done(mensajes):
    """{dispatchId: modelo configurado} desde los `worker_done` con `workerSettings`."""
    modelos = {}
    for msg in mensajes:
        if msg.get("type") != "worker_done":
            continue
        # Los mensajes anteriores a workerSettings y los payloads inválidos dejan la etiqueta original.
        payload = _parsear_payload_dict(msg.get("payload"))
        dispatch_id = payload.get("dispatchId")
        settings = payload.get("workerSettings")
        if not isinstance(dispatch_id, str) or not dispatch_id or not isinstance(settings, dict):
            continue
        configured = settings.get("configured")
        model = configured.get("model") if isinstance(configured, dict) else None
        if isinstance(model, str) and model.strip():
            modelos[dispatch_id] = model.strip()
    return modelos


def _es_antigravity(w, modelos_wd):
    prov = (w.get("projection") or {}).get("provider") or {}
    modelo = prov.get("model") if prov else modelos_wd.get(w.get("dispatchId"))
    return prov.get("id") == "antigravity" or (not prov.get("id") and isinstance(modelo, str) and modelo.startswith("gemini-"))


def _modelo_base(modelo):
    """Nombre de la tabla de tarifas: sin el sufijo de effort ni de nivel (`-high`, `-tiered-xhigh`)."""
    return _SUFIJO_NIVEL_RE.sub("", modelo) if isinstance(modelo, str) else None


def _effort_de(modelo_configurado):
    ultimo = (modelo_configurado or "").rsplit("-", 1)[-1]
    return ultimo if ultimo in _EFFORTS else None


def _unir_agy(finalizados, workers_por_run, run_ids, modelos_wd, agy_dir):
    """Une al consumo el de los dispatches de Antigravity (sin telemetría propia), leído de sus bases.

    Agrega a `finalizados` un bucket por dispatch unido y devuelve {run_id: {"workers", "unidos",
    "dispatches": {id: {...}}, "avisos"}}. Lo que no se pudo leer queda "sin datos" con su motivo.
    """
    con_tokens = {k[0][3] for k, c in finalizados.items() if k[0][0] == "dispatch" and c["tiene_tokens"]}
    info = {rid: {"workers": 0, "unidos": 0, "dispatches": {}, "avisos": []} for rid in run_ids}
    candidatos = []
    for rid in run_ids:
        for w in workers_por_run.get(rid) or []:
            did = w.get("dispatchId")
            if did and did not in con_tokens and _es_antigravity(w, modelos_wd):
                info[rid]["workers"] += 1
                candidatos.append((rid, w))
    if not candidatos:
        return info
    leido = agy_uso.uso_por_dispatch({w["dispatchId"] for _, w in candidatos}, agy_dir)
    for rid, w in candidatos:
        did = w["dispatchId"]
        u = leido["por_dispatch"][did]
        effort = _effort_de(modelos_wd.get(did))
        info[rid]["dispatches"][did] = {"modelo": _modelo_base(u["modelo"]), "effort": effort,
                                        "pedidos": u["pedidos"], "motivo": u["motivo"]}
        if u["motivo"] is not None:
            continue
        bucket = _nuevo_bucket()
        # `entrada_total` incluye la caché: `_finalizar_bucket` la resta para dar la entrada nueva.
        _registrar_uso_en_bucket(bucket, "metrics", {
            "modelo": _modelo_base(u["modelo"]), "effort": effort, "tokens_entrada": u["entrada_total"],
            "tokens_cache": u["cache_leida"], "tokens_salida": u["salida"]})
        finalizados[(("dispatch", rid, w.get("taskId"), did), None)] = _finalizar_bucket(bucket)
        info[rid]["unidos"] += 1
    for datos in info.values():
        if datos["workers"]:
            datos["avisos"] = list(leido["avisos"])
            if not datos["unidos"]:
                datos["avisos"].append(
                    f"el run tiene {datos['workers']} workers de Antigravity y no se unió ninguno")
    return info


def _construir_reporte_run(
    run_id,
    runs_info,
    indice,
    mensajes_globales,
    tasks_por_run,
    workers_por_run,
    finalizados,
    otel_dates,
    *,
    ahora=None,
    registro_canales=None,
    lineas_registro_invalidas=0,
    lineas_telemetria_invalidas=0,
    incluir_particion=False,
    otel_dir_existe=True,
    turnos=(),
    registro=None,
    agy=None,
):
    """Reporte de un run. Claves nuevas (REQ-4, REQ-9 a REQ-12, REQ-14), que `metricas` muestra:

    - `verificacion`: {"pasos": [fila por paso de verificación], "avisos"}; ver `construir_verificacion`.
    - `costo_por_paso` (REQ-11) y `agy` ({"workers", "unidos", "dispatches", "avisos"}).

    - `subagentes`: lista de {clave ("agente:<id>"|"workflow:<id>"), dueno, modelo, effort, nombre,
      tokens, costo_usd, costo_rotulo, costo_parcial, sin_tarifa_modelos}; fuera de `sin_tarea`.
    - `modelos_por_agente`: {"orquestador"|"supervisor": {"modelos": [...], "efforts": [...]}}, hilo principal.
    - `turnos`: lista de {rol, sesion_id, prompt_id, inicio, modelo, effort, contexto, frio, tokens,
      costo_usd, costo_rotulo, costo_parcial, sin_tarifa_modelos, sin_datos_motivo}. Los del
      supervisor son los iniciados desde la primera alta del run (hasta el cierre, si lo hay).
    - `particion["subagentes"]` (con incluir_particion).
    """
    primera = runs_info["primera_alta"][run_id]
    ultima = runs_info["ultima_alta"][run_id]
    cierre_msg = runs_info["cierres"].get(run_id)
    altas = runs_info["altas_por_run"][run_id]
    alta_dt, alta_motivo = parsear_fecha(primera[0].get("created_at"))
    cierre_dt, _ = parsear_fecha(cierre_msg.get("created_at")) if cierre_msg else (None, None)

    if cierre_msg:
        estado_run = "abandonado" if str(cierre_msg.get("body") or "").startswith("resultado: abandonado") else "terminado"
    else:
        estado_run = "abierto"

    tasks = tasks_por_run.get(run_id)
    workers = workers_por_run.get(run_id)
    run_msgs, preguntas_ids = _mensajes_de_run(
        run_id, mensajes_globales, runs_info["senders"], indice["alta_handles_por_run"][run_id], workers
    )
    preguntas_res = analizar_preguntas(
        run_msgs,
        ahora=ahora,
        cierre=cierre_dt,
        registro_canales=registro_canales,
        lineas_registro_invalidas=lineas_registro_invalidas,
        preguntas_ids=preguntas_ids,
        orchestrator_handles=indice["orq_handles"],
    )

    anterior_colector = bool(
        otel_dates
        and (cierre_dt or alta_dt) is not None
        and (cierre_dt or alta_dt).date() < min(otel_dates)
    )
    if not otel_dir_existe:
        motivo_tel = "sin colector: no existe la carpeta de telemetría"
    elif anterior_colector:
        motivo_tel = "anterior al colector"
    else:
        motivo_tel = "sin telemetría"

    consumo_por_dispatch = {}
    orq_consumos = []
    consulta_consumos = []
    sin_atribuir_consumos = []
    sup_consumos = []
    ajenos_consumos = []

    sub_consumos = []
    subagentes = []
    modelos_hilo = {"orquestador": [], "supervisor": []}

    for (owner_key, agente), cons in finalizados.items():
        kind = owner_key[0]
        if agente is not None and kind in ("orquestador", "consulta") and owner_key[1] == run_id:
            sub_consumos.append(cons)
            subagentes.append({
                "clave": agente,
                "dueno": kind,
                "modelo": cons["modelo"],
                "effort": cons["effort"],
                "nombre": cons["nombre"],
                **{k: cons[k] for k in ("tokens", "costo_usd", "costo_rotulo", "costo_parcial", "sin_tarifa_modelos")},
            })
            continue
        if agente is None and kind in modelos_hilo and (kind == "supervisor" or owner_key[1] == run_id):
            modelos_hilo[kind].append(cons)
        if kind == "dispatch":
            if owner_key[1] == run_id:
                consumo_por_dispatch[owner_key[3]] = cons
            else:
                ajenos_consumos.append(cons)
        elif kind == "orquestador":
            if owner_key[1] == run_id:
                orq_consumos.append(cons)
            else:
                ajenos_consumos.append(cons)
        elif kind == "consulta":
            if owner_key[1] == run_id:
                consulta_consumos.append(cons)
            else:
                ajenos_consumos.append(cons)
        elif kind == "supervisor":
            sup_consumos.append(cons)
        elif kind == "sin_atribuir":
            sin_atribuir_consumos.append(cons)
        elif kind == "ajeno":
            ajenos_consumos.append(cons)

    registro = registro or leer_hallazgos(None)
    estructura = clasificar_tareas_y_vueltas(
        tasks, workers, consumo_por_dispatch, motivo_sin_telemetria=motivo_tel,
        ids_conocidos=frozenset({*registro["revisiones"], *registro["hallazgos"]}),
    )
    agy = agy or {"workers": 0, "unidos": 0, "dispatches": {}, "avisos": []}
    motivos_agy = set()
    for t in (estructura["tareas"] if estructura else ()):
        # Formato desconocido o base ilegible: el motivo exacto, no el genérico "sin telemetría".
        agy_t = [agy["dispatches"][d]["motivo"] for d in t["dispatches"] if d in agy["dispatches"]]
        propios = [m for m in agy_t if m in _MOTIVOS_AGY_QUE_SE_MUESTRAN]
        if propios and not t["tiene_telemetria"]:
            t["sin_datos_motivo"] = t["motivo_agy"] = propios[0].removeprefix("sin datos: ")
            motivos_agy.add(t["motivo_agy"])
    tareas_con_worker = [t for t in estructura["tareas"] if t["dispatches"]] if estructura else []
    tareas_consumos = [
        {
            "tokens": t["tokens"],
            "costo_usd": t["costo_usd"],
            "tiene_tokens": t["tiene_telemetria"],
            "total_parcial": t["total_parcial"],
            "costo_parcial": t["costo_parcial"],
            "sin_tarifa_modelos": t["sin_tarifa_modelos"],
        }
        for t in tareas_con_worker
    ]

    # Sesiones de orquestador del run sin telemetría también cuentan en cobertura.
    orq_por_alta = {}
    for alta_msg, _, _, _ in altas:
        aid = alta_msg.get("id")
        cons = finalizados.get((("orquestador", run_id, aid), None))
        orq_por_alta[aid] = cons["tiene_tokens"] if cons else False

    agentes_total = len(altas) + len(tareas_con_worker)
    agentes_con_datos = sum(1 for ok in orq_por_alta.values() if ok) + sum(
        1 for t in tareas_con_worker if t["tiene_telemetria"]
    )

    motivos = set()
    if tasks is None or workers is None:
        motivos.add("run_not_found")
    if agentes_con_datos < agentes_total or any(t["total_parcial"] for t in tareas_con_worker):
        motivos.add(motivo_tel)
    motivos |= motivos_agy

    agr_orq = _sumar_consumos(orq_consumos)
    agr_con = _sumar_consumos(consulta_consumos)
    sin_tarea = {
        "orquestador": {**agr_orq, "sin_datos_motivo": motivo_tel if agr_orq["tokens"]["entrada_nueva"] is None else None},
        "consulta": {**agr_con, "sin_datos_motivo": motivo_tel if agr_con["tokens"]["entrada_nueva"] is None else None},
    }

    run_items = [*tareas_consumos, *orq_consumos, *consulta_consumos, *sub_consumos]
    total_run = _sumar_consumos(run_items)

    if estructura:
        consumos_de = {}
        for t in estructura["tareas"]:
            item = {**{k: t[k] for k in ("tokens", "costo_usd", "total_parcial", "costo_parcial", "sin_tarifa_modelos")},
                    "tiene_tokens": t["tiene_telemetria"]}
            for d in t["dispatches"]:
                consumos_de[d] = (("tarea", t["id"]), item)
        subs_por_clave = {s["clave"]: s for s in subagentes}

        def resolver(clave):
            tipo, _, valor = clave.partition(":")
            if tipo == "integridad":
                return _recurso_integridad(registro.get("integridad", {}).get(valor), clave)
            if tipo == "dispatch" and valor in consumos_de:
                dedup, item = consumos_de[valor]
                cons = consumo_por_dispatch.get(valor)
                # el revisor cuesta lo de su dispatch; el paso suma la tarea una sola vez
                return {"consumo": cons or _consumo_vacio(), "total": item, "dedup": dedup,
                        "modelo": (cons or {}).get("modelo"), "effort": (cons or {}).get("effort")}
            if tipo in ("agente", "workflow") and clave in subs_por_clave:
                s = subs_por_clave[clave]
                item = {**{k: s[k] for k in ("tokens", "costo_usd", "costo_parcial", "sin_tarifa_modelos")},
                        "tiene_tokens": s["tokens"]["entrada_nueva"] is not None or s["tokens"]["salida"] is not None}
                return {"consumo": item, "dedup": ("clave", clave), "modelo": s["modelo"], "effort": s["effort"]}
            if tipo == "terminal":
                cons = finalizados.get((("consulta", run_id, valor), None))
                if cons is not None:
                    return {"consumo": cons, "dedup": ("clave", clave), "modelo": cons["modelo"], "effort": cons["effort"]}
            return None

        estructurales = {p for t in estructura["tareas"] if (p := _paso_de_tarea(t["titulo"], t["tipo"]))}
        if consulta_consumos:
            estructurales.add("fable")
        verificacion = construir_verificacion(run_id, registro, estructurales, resolver)
        costo_por_paso = _costo_por_paso(estructura, {**total_run}, estado_run)
    else:
        verificacion, costo_por_paso = None, None
    total_parcial = bool(motivos) or total_run["total_parcial"] or any(not ok for ok in orq_por_alta.values())

    reporte = {
        "run_id": run_id,
        "intent": ultima[2],
        "estado": estado_run,
        "primera_alta_at": alta_dt,
        "alta_motivo": alta_motivo,
        "cierre_at": cierre_dt,
        "preguntas": preguntas_res,
        "mayor_espera_s": preguntas_res["espera_mayor_s"],
        "mediana_espera_s": preguntas_res["espera_mediana_s"],
        "respuestas_pestana": preguntas_res["por_canal"]["pestaña"],
        "pasos": estructura["pasos"] if estructura else None,
        "tareas": estructura["tareas"] if estructura else None,
        "vueltas": estructura["vueltas"] if estructura else None,
        "sin_tarea": sin_tarea,
        "subagentes": sorted(subagentes, key=lambda x: (x["dueno"], x["clave"])),
        "modelos_por_agente": {
            rol: {
                "modelos": sorted({m for c in cons_rol for m in c["modelos_vistos"]}),
                "efforts": sorted({e for c in cons_rol for e in c["efforts_vistos"]}),
            }
            for rol, cons_rol in modelos_hilo.items()
        },
        "turnos": sorted(
            (
                t for dueno, t in turnos
                if (dueno[0] == "orquestador" and dueno[1] == run_id)
                or (dueno[0] == "supervisor" and alta_dt is not None and t["inicio"] >= alta_dt
                    and (cierre_dt is None or t["inicio"] <= cierre_dt))
            ),
            key=lambda t: t["inicio"],
        ),
        "verificacion": verificacion,
        "costo_por_paso": costo_por_paso,
        "agy": agy,
        "tokens": total_run["tokens"],
        "costo_usd": total_run["costo_usd"],
        "costo_rotulo": total_run["costo_rotulo"],
        "costo_parcial": total_run["costo_parcial"],
        "sin_tarifa_modelos": total_run["sin_tarifa_modelos"],
        "cobertura": {
            "agentes_con_datos": agentes_con_datos,
            "agentes_total": agentes_total,
            "total_parcial": total_parcial,
            "motivos": sorted(motivos),
            "lineas_telemetria_invalidas": lineas_telemetria_invalidas,
            "lineas_registro_invalidas": lineas_registro_invalidas,
            "lineas_hallazgos_invalidas": registro["invalidas"],
        },
    }

    if incluir_particion:
        agr_sa = _sumar_consumos(sin_atribuir_consumos)
        reporte["sin_atribuir_ventana"] = {
            **agr_sa,
            "alcance": "ventana",
            "rotulo": "sin atribuir de la ventana (no del run)",
            "sin_datos_motivo": motivo_tel if agr_sa["tokens"]["entrada_nueva"] is None else None,
        }
        part_tareas = _sumar_consumos(tareas_consumos)["tokens"]
        part_sin_tarea = _sumar_consumos([*orq_consumos, *consulta_consumos])["tokens"]
        part_sup = _sumar_consumos(sup_consumos)["tokens"]
        part_sin_atrib = _sumar_consumos(sin_atribuir_consumos)["tokens"]
        part_ajenos = _sumar_consumos(ajenos_consumos)["tokens"]
        part_total = _sumar_consumos(list(finalizados.values()))["tokens"]
        reporte["particion"] = {
            "tareas": part_tareas,
            "sin_tarea": part_sin_tarea,
            "subagentes": _sumar_consumos(sub_consumos)["tokens"],
            "supervisor": part_sup,
            "sin_atribuir": part_sin_atrib,
            "ajenos": part_ajenos,
            "total": part_total,
        }
    return reporte


def medir_run(
    run_id,
    *,
    mensajes_globales,
    tasks,
    workers,
    tasks_por_run=None,
    workers_por_run=None,
    otel_dir=None,
    repo_worktrees=None,
    root_path=None,
    sup_terminal="",
    supervisor_run="",
    terminals_list=None,
    registro_path=None,
    ahora=None,
    t_min=None,
    t_max=None,
    hallazgos_path=None,
    agy_dir=None,
):
    """Mide un run completo (preguntas, canales, tareas, vueltas, tokens, cobertura y partición)."""
    sup_messages = (
        [m for m in mensajes_globales if m.get("to_handle") == f"run:{supervisor_run}"]
        if supervisor_run
        else [m for m in mensajes_globales if not str(m.get("subject") or "").startswith("Re:")]
    )
    runs_info = identificar_runs(sup_messages)
    if run_id not in runs_info["primera_alta"]:
        raise MedidasError("buscar run", "run_not_found", f"no se encontró un alta válida para {run_id}")

    t_por_run = dict(tasks_por_run or {})
    w_por_run = dict(workers_por_run or {})
    t_por_run[run_id] = tasks
    w_por_run[run_id] = workers

    indice = _construir_indice_duenos(
        runs_info,
        mensajes_globales,
        t_por_run,
        w_por_run,
        sup_terminal=sup_terminal,
        supervisor_run=supervisor_run,
        terminals_list=terminals_list,
        repo_worktrees=repo_worktrees,
        root_path=root_path,
    )
    reg_canales, reg_inv = leer_registro_respuestas(registro_path)
    otel_path = Path(otel_dir) if otel_dir is not None else Path(DIR_OTEL_DEFECTO).expanduser()
    otel_dir_existe = otel_path.is_dir()
    buckets, tel_inv, otel_dates, turnos = _streaming_telemetria(otel_path, t_min, t_max, indice["resolver_dueno"])
    finalizados = {k: _finalizar_bucket(b) for k, b in buckets.items()}
    turnos_fin = [_finalizar_turno(k[0], t) for k, t in turnos.items()]
    agy = _unir_agy(finalizados, w_por_run, [run_id], modelos_worker_done(mensajes_globales), agy_dir)

    return _construir_reporte_run(
        run_id,
        runs_info,
        indice,
        mensajes_globales,
        t_por_run,
        w_por_run,
        finalizados,
        otel_dates,
        turnos=turnos_fin,
        ahora=ahora,
        registro_canales=reg_canales,
        lineas_registro_invalidas=reg_inv,
        lineas_telemetria_invalidas=tel_inv,
        incluir_particion=True,
        otel_dir_existe=otel_dir_existe,
        registro=leer_hallazgos(hallazgos_path),
        agy=agy[run_id],
    )


def medir_rango(
    *,
    desde,
    hasta,
    mensajes_globales,
    tasks_por_run,
    workers_por_run,
    otel_dir=None,
    repo_worktrees=None,
    root_path=None,
    sup_terminal="",
    supervisor_run="",
    terminals_list=None,
    registro_path=None,
    ahora=None,
    hallazgos_path=None,
    agy_dir=None,
):
    """Compara runs por su primera alta válida en [desde, hasta] más la línea supervisor."""
    desde_dt = _normalizar_ahora(desde)
    hasta_dt = _normalizar_ahora(hasta)
    sup_messages = (
        [m for m in mensajes_globales if m.get("to_handle") == f"run:{supervisor_run}"]
        if supervisor_run
        else [m for m in mensajes_globales if not str(m.get("subject") or "").startswith("Re:")]
    )
    runs_info = identificar_runs(sup_messages)

    runs_en_rango = []
    runs_fecha_ilegible = []
    stream_ini = desde_dt
    stream_fin = hasta_dt
    tiene_run_abierto = False
    for run_id, (alta_msg, _, _, _) in runs_info["primera_alta"].items():
        dt, motivo = parsear_fecha(alta_msg.get("created_at"))
        if dt is None:
            runs_fecha_ilegible.append({"run_id": run_id, "motivo": motivo or "fecha ilegible"})
            continue
        if desde_dt <= dt <= hasta_dt:
            runs_en_rango.append((dt, run_id))
            if dt < stream_ini:
                stream_ini = dt
            cierre_msg = runs_info["cierres"].get(run_id)
            if cierre_msg:
                c_dt, _ = parsear_fecha(cierre_msg.get("created_at"))
                if c_dt and c_dt > stream_fin:
                    stream_fin = c_dt
            else:
                tiene_run_abierto = True
    runs_en_rango.sort()
    seleccionados = [rid for _, rid in runs_en_rango]

    indice = _construir_indice_duenos(
        runs_info,
        mensajes_globales,
        tasks_por_run,
        workers_por_run,
        sup_terminal=sup_terminal,
        supervisor_run=supervisor_run,
        terminals_list=terminals_list,
        repo_worktrees=repo_worktrees,
        root_path=root_path,
    )
    reg_canales, reg_inv = leer_registro_respuestas(registro_path)
    otel_path = Path(otel_dir) if otel_dir is not None else Path(DIR_OTEL_DEFECTO).expanduser()
    otel_dir_existe = otel_path.is_dir()
    # Supervisor y sin atribuir quedan acotados a [desde, hasta]; un run con alta en el rango conserva todo su consumo.
    base_resolver = indice["resolver_dueno"]

    def resolver_con_rango(uso, ts):
        owner = base_resolver(uso, ts)
        if owner[0] in ("supervisor", "sin_atribuir") and not (desde_dt <= ts <= hasta_dt):
            return ("ajeno", "fuera_de_rango", owner)
        return owner

    buckets, tel_inv, otel_dates, turnos = _streaming_telemetria(
        otel_path, stream_ini, None if tiene_run_abierto else stream_fin, resolver_con_rango
    )
    finalizados = {k: _finalizar_bucket(b) for k, b in buckets.items()}
    turnos_fin = [_finalizar_turno(k[0], t) for k, t in turnos.items()]
    agy = _unir_agy(finalizados, workers_por_run, seleccionados, modelos_worker_done(mensajes_globales), agy_dir)
    registro = leer_hallazgos(hallazgos_path)

    filas = [
        _construir_reporte_run(
            rid,
            runs_info,
            indice,
            mensajes_globales,
            tasks_por_run,
            workers_por_run,
            finalizados,
            otel_dates,
            turnos=turnos_fin,
            ahora=ahora,
            registro_canales=reg_canales,
            lineas_registro_invalidas=reg_inv,
            lineas_telemetria_invalidas=tel_inv,
            incluir_particion=False,
            otel_dir_existe=otel_dir_existe,
            registro=registro,
            agy=agy[rid],
        )
        for rid in seleccionados
    ]

    sup_items = [cons for k, cons in finalizados.items() if k[0][0] == "supervisor"]
    sin_atrib_items = [cons for k, cons in finalizados.items() if k[0][0] == "sin_atribuir"]
    supervisor_res = _sumar_consumos(sup_items)
    sin_atrib_res = _sumar_consumos(sin_atrib_items)

    return {
        "desde": desde_dt,
        "hasta": hasta_dt,
        "runs": filas,
        "verificacion": agregar_verificacion([r["verificacion"] for r in filas if r["verificacion"]]),
        "intents": resumir_intents(filas),
        "turnos": resumir_turnos(filas),
        "runs_fecha_ilegible": runs_fecha_ilegible,
        "supervisor": {
            "sesiones": sorted(indice["sup_handles"]),
            **supervisor_res,
        },
        "sin_atribuir": sin_atrib_res,
        "motivo_sin_telemetria": (
            "sin colector: no existe la carpeta de telemetría" if not otel_dir_existe else "sin telemetría"
        ),
        "lineas_telemetria_invalidas": tel_inv,
        "lineas_registro_invalidas": reg_inv,
        "lineas_hallazgos_invalidas": registro["invalidas"],
    }


def parsear_cabecera_decision(texto):
    """Extrae `(indice_linea, campos)` de la línea `Estado:`, conservando ` · ` dentro de Estado."""
    for idx, linea in enumerate(texto.splitlines()):
        if linea.lstrip().startswith("## "):
            break
        if "Estado:" not in linea:
            continue
        campos = {}
        clave_actual = None
        for parte in linea.split(" · "):
            m = _HEADER_DECISION_FIELD_RE.match(parte.strip())
            if m:
                clave_actual = m.group(1)
                campos[clave_actual] = m.group(2).strip()
            elif clave_actual is not None:
                campos[clave_actual] = f"{campos[clave_actual]} · {parte.strip()}".strip()
        return idx, campos
    return None, {}


def extraer_secciones_md(texto):
    """Devuelve `(titulo_h1, {titulo_h2_lower: cuerpo})` de un markdown."""
    titulo = ""
    for linea in texto.splitlines():
        if linea.startswith("# "):
            titulo = linea[2:].strip()
            break
    secciones = {}
    actual = None
    buf = []
    for linea in texto.splitlines():
        if linea.startswith("## "):
            if actual is not None:
                secciones[actual] = "\n".join(buf).strip()
            actual = linea[3:].strip().casefold()
            buf = []
        elif actual is not None:
            buf.append(linea)
    if actual is not None:
        secciones[actual] = "\n".join(buf).strip()
    return titulo, secciones


def buscar_feature_dir(root, slug, project_name, *, permitir_archivo=True):
    """Devuelve `(feature_dir, feature_rel, intent_rel)` o `(None, None, None)`."""
    activa = Path(root) / "intent" / slug
    if activa.is_dir():
        return activa, f"intent/{slug}", f"intent/{slug}/intent.md"
    if permitir_archivo:
        archivada = Path(root) / "intent" / "archivo" / slug
        if archivada.is_dir():
            return archivada, f"intent/archivo/{slug}", f"intent/{slug}/intent.md"
    if slug == project_name and (Path(root) / "intent" / "intent.md").is_file():
        return Path(root) / "intent", "intent", "intent/intent.md"
    return None, None, None


def leer_decisiones_feature(feature_dir, slug):
    """Lee las decisiones `<n>-*.md` dentro de `<feature_dir>/decisiones/`."""
    dec_dir = Path(feature_dir) / "decisiones"
    if not dec_dir.is_dir():
        return []
    items = []
    for path in sorted(dec_dir.iterdir()):
        if not path.is_file() or path.suffix != ".md":
            continue
        m_num = re.match(r"^(\d+)(?:-|\.)", path.name)
        if not m_num:
            continue
        n_str = m_num.group(1)
        try:
            texto = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as error:
            raise MedidasError("leer decisión", type(error).__name__, f"no se pudo leer {path}") from error
        _, campos = parsear_cabecera_decision(texto)
        titulo_h1, secciones = extraer_secciones_md(texto)
        sin_ver = None
        for linea in texto.splitlines():
            m_sv = re.match(r"^Sin verificar:\s*(.*)$", linea.strip(), re.IGNORECASE)
            if m_sv:
                val = m_sv.group(1).strip()
                if val.casefold() not in _SIN_VERIFICAR_VACIO and not (val.startswith("<") and val.endswith(">")):
                    sin_ver = val
                break
        opciones = []
        for linea in secciones.get("opciones", "").splitlines():
            m_opt = re.match(r"^[-*]\s+\*\*(.+?)\*\*(.*)$", linea.strip())
            if m_opt:
                extra = m_opt.group(2).strip()
                opciones.append(m_opt.group(1).rstrip(".: ") + (f" {extra}" if extra else ""))
        elegida_raw = secciones.get("elegida y por qué", "")
        elegida_lines = [
            l.strip() for l in elegida_raw.splitlines()
            if l.strip() and not l.strip().casefold().startswith("sin verificar:")
        ]
        items.append({
            "n": n_str,
            "n_int": int(n_str),
            "path": path,
            "titulo": titulo_h1 or path.stem,
            "estado": campos.get("Estado", ""),
            "firmo": campos.get("Firmó", ""),
            "sin_verificar": sin_ver,
            "como_revertir": secciones.get("cómo revertirla", "").strip(),
            "elegida": " ".join(elegida_lines),
            "opciones": opciones,
            "sobre": f"decision:{slug}/{n_str}",
        })
    return sorted(items, key=lambda d: (d["n_int"], d["path"].name))


def leer_inicio_segundo_plano(niveles_path):
    """Lee `niveles.jsonl` y devuelve `(primer_segundo_plano_dt, lineas_invalidas, motivo)`."""
    if niveles_path is None:
        return None, 0, "sin archivo de niveles"
    path = Path(niveles_path)
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None, 0, "sin cambios a segundo-plano"
    except (OSError, UnicodeDecodeError) as error:
        return None, 0, f"no se pudo leer niveles.jsonl ({type(error).__name__})"
    primer_dt = None
    invalidas = 0
    for linea in raw.splitlines():
        if not linea.strip():
            continue
        try:
            dato = json.loads(linea)
        except ValueError:
            invalidas += 1
            continue
        if not isinstance(dato, dict) or dato.get("nuevo") not in ("foco", "segundo-plano"):
            invalidas += 1
            continue
        dt, _ = parsear_fecha(dato.get("fecha"))
        if dt is None:
            invalidas += 1
            continue
        if dato.get("nuevo") == "segundo-plano" and (primer_dt is None or dt < primer_dt):
            primer_dt = dt
    if primer_dt is None:
        return None, invalidas, "el proyecto nunca pasó a segundo-plano"
    return primer_dt, invalidas, None


def leer_rutas_firmadas(firmas_path):
    """Lee `firmas.jsonl` y devuelve `(set_rutas, lineas_invalidas, motivo)`."""
    if firmas_path is None:
        return set(), 0, None
    path = Path(firmas_path)
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return set(), 0, None
    except (OSError, UnicodeDecodeError) as error:
        return set(), 0, f"no se pudo leer firmas.jsonl ({type(error).__name__})"
    rutas = set()
    invalidas = 0
    for linea in raw.splitlines():
        if not linea.strip():
            continue
        try:
            dato = json.loads(linea)
        except ValueError:
            invalidas += 1
            continue
        if not isinstance(dato, dict):
            invalidas += 1
            continue
        if dato.get("tipo") == "firma" and isinstance(dato.get("ruta"), str) and dato["ruta"]:
            rutas.add(dato["ruta"])
    return rutas, invalidas, None


def _sin_tildes(texto):
    return "".join(c for c in unicodedata.normalize("NFD", texto.casefold()) if not unicodedata.combining(c))


def clase_de_regresion(asunto):
    """`critica`, `importante` o None. Lo comparten `firma` y `metricas` para que no discrepen."""
    if not asunto.startswith("pregunta: "):
        return None
    texto = " ".join(_sin_tildes(asunto.removeprefix("pregunta: ")).split())
    encontrada = _ASUNTO_REGRESION_RE.match(texto)
    return encontrada[1] if encontrada else None


def preguntas_de_regresion(sup_messages):
    """Preguntas de regresión por slug, sin las reemplazadas aunque cambien de clase."""
    preguntas = [m for m in sorted(sup_messages, key=estado.order) if clase_de_regresion(m["subject"])]
    reemplazadas = estado._replaced_ids(preguntas)
    cuentas = {}
    for msg in preguntas:
        if msg["id"].casefold() in reemplazadas:
            continue
        resto = msg["subject"].removeprefix("pregunta: ").partition(":")[2]
        slug = resto.split("·")[0].strip() or "sin slug"
        cuenta = cuentas.setdefault(slug, {"slug": slug, "critica": 0, "importante": 0})
        cuenta[clase_de_regresion(msg["subject"])] += 1
    return [cuentas[slug] for slug in sorted(cuentas)]


def _git(root, *args, codigos=(0,)):
    """git en `root`; el error nombra el subcomando, no la ruta. `codigos=None` acepta cualquiera."""
    operacion = f"git {args[0]}"
    try:
        # `estado.run` decodifica estricto, y un solo mensaje viejo en otra codificación tiraría la cuenta.
        result = estado.subprocess.run(["git", "-C", str(root), *args], capture_output=True,
                                       encoding="utf-8", errors="replace", timeout=30)
    except (OSError, estado.subprocess.TimeoutExpired) as error:
        raise MedidasError(operacion, type(error).__name__, "no se pudo ejecutar git") from error
    if codigos is not None and result.returncode not in codigos:
        raise MedidasError(operacion, "git_failed", "no se pudo consultar el repositorio")
    return result


def _rama_principal(root):
    # La misma definición que usa `freno`. En `aislado`, otra forma de `config` se toma como escritura.
    result = _git(root, "config", "--get", "supervisar.principal", codigos=(0, 1))
    if result.returncode == 0:
        return result.stdout.strip()
    result = _git(root, "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD", codigos=None)
    return result.stdout.strip().removeprefix("origin/") if result.returncode == 0 else ""


def _leer_reflog(root, rama):
    """`(previo, nuevo, fecha, mensaje)` por entrada, de la más vieja a la más nueva."""
    # `git reflog` no da el SHA previo, y sin él no se ve un hueco dejado por el vencimiento.
    ruta = Path(_git(
        root, "rev-parse", "--path-format=absolute", "--git-path", f"logs/refs/heads/{rama}",
    ).stdout.strip())
    try:
        lineas = ruta.read_text(encoding="utf-8", errors="replace").split("\n")
    except FileNotFoundError:
        return []
    except OSError as error:
        raise MedidasError("leer reflog", type(error).__name__, f"no se pudo leer el reflog de {rama}") from error
    entradas = []
    for linea in filter(None, lineas):
        cabecera, _, mensaje = linea.partition("\t")
        campos = cabecera.split()
        try:
            fecha = datetime.fromtimestamp(int(campos[-2]), timezone.utc)
            entradas.append((campos[0], campos[1], fecha, mensaje))
        except (IndexError, ValueError, OverflowError, OSError) as error:
            raise MedidasError("leer reflog", "reflog_invalido", f"el reflog de {rama} tiene una línea inválida") from error
    return entradas


def _clasificar_entrada(mensaje, remotos):
    """`(integra, tipo, rama)`; si no integra, `tipo` dice por dónde entró. El texto no decide nada más."""
    accion = mensaje.partition(":")[0]
    remota = (False, "por un merge de una rama remota", None)
    if accion.startswith("merge "):
        ref = accion.removeprefix("merge ")
        # Traer lo integrado afuera es un `pull` aunque se escriba como `merge`.
        if (ref == "FETCH_HEAD" or "@{u" in ref or ref.startswith("refs/remotes/")
                or ref.split("/")[0] in remotos):
            return remota
        ref = ref.removeprefix("refs/heads/")
        sin_nombre = " " in ref or _SHA_RE.fullmatch(ref) or any(c in ref for c in "~^@")
        return True, "merge", None if sin_nombre else ref
    if accion == "commit (merge)":
        encontrado = _MERGE_CON_CONFLICTO_RE.search(mensaje)
        if encontrado and (encontrado[1] or encontrado[3]):
            return remota
        return True, "merge", encontrado[2] if encontrado else None
    if accion in ("commit", "commit (initial)", "commit (cherry-pick)", "cherry-pick"):
        return True, "commit", None
    nombre = accion if accion.startswith("commit") else (accion.split() or ["una entrada sin mensaje"])[0]
    return False, f"por {nombre}", None


def _entradas_de_la_principal(reflog, remotos):
    entradas = []
    anterior = None
    for previo, nuevo, fecha, mensaje in reflog:
        previo = None if _SHA_NULO_RE.fullmatch(previo) else previo
        if previo is not None and previo != anterior:
            tipo = ("en un hueco del reflog" if anterior
                    else "en un estado anterior a la primera entrada del reflog")
            entradas.append({"previo": anterior, "nuevo": previo, "fecha": fecha,
                             "integra": False, "tipo": tipo, "rama": None})
        integra, tipo, rama = _clasificar_entrada(mensaje, remotos)
        entradas.append({"previo": previo, "nuevo": nuevo, "fecha": fecha,
                         "integra": integra, "tipo": tipo, "rama": rama})
        anterior = nuevo
    return entradas


def _causas_declaradas(valor):
    """Los SHA del comienzo del valor; si no empieza con uno, el valor entero para mostrarlo sin resolver."""
    encontrada = _CAUSA_RE.match(valor)
    if not encontrada:
        return [valor]
    otras = _OTRA_CAUSA_RE.finditer(valor, encontrada.end())
    return [encontrada[1], *(otra[1] or otra[2] for otra in otras)]


def _commits_con_arreglos(root, *rango):
    """`(sha, padres, fixes, severidades)` de cada commit del rango, del más viejo al más nuevo."""
    campos = _git(
        root, "log", "-z", "--reverse", "--no-show-signature", "--format=%H%x00%P%x00%B", *rango, "--",
    ).stdout.split("\0")
    commits = []
    for i in range(0, len(campos) - 2, 3):
        fixes, severidades = [], []
        for clave, valor in _TRAILER_RE.findall(campos[i + 2]):
            valor = valor.strip()
            if not valor:
                continue
            if clave.lower() == "fixes":
                fixes.extend(_causas_declaradas(valor))
            else:
                severidades.append(valor)
        commits.append((campos[i], campos[i + 1].split(), fixes, severidades))
    return commits


def _resolver_causa(root, valor):
    encontrada = _CAUSA_RE.match(valor)
    if not encontrada:
        return None
    result = _git(root, "rev-parse", "--verify", "--quiet", f"{encontrada[1]}^{{commit}}", codigos=None)
    return result.stdout.strip() if result.returncode == 0 else None


def _es_ancestro(root, commit, de):
    if de is None:
        return False
    return _git(root, "merge-base", "--is-ancestor", commit, de, codigos=(0, 1)).returncode == 0


def _gravedad(valores):
    """La más alta de las declaradas; si no hay ninguna conocida, los textos que no se entienden."""
    # «Severity: crítica» concuerda con «regresión» y vale lo mismo que «crítico».
    normalizadas = [(_sin_tildes(v).strip(), v) for v in valores]
    normalizadas = [("critico" if n == "critica" else n, v) for n, v in normalizadas]
    mayor = next((s for s in _SEVERIDADES if any(n == s for n, _ in normalizadas)), None)
    return mayor, [] if mayor else list(dict.fromkeys(v for _, v in normalizadas))


def _origen_de_la_causa(root, causa, entrada, entrada_causa, rama_principal, altas, rutas_firmadas):
    """Qué trajo la causa de un arreglo; None si entraron juntos y `motivo` si no se puede saber."""
    if causa is None:
        return {"motivo": "la causa no existe en este repo, o su SHA es ambiguo"}
    if not entrada["integra"]:
        return {"motivo": f"el arreglo entró {entrada['tipo']}: no se sabe qué había antes"}
    if not _es_ancestro(root, causa, entrada["previo"]):
        if _es_ancestro(root, causa, entrada["nuevo"]):
            return None
        return {"motivo": "la causa no está en la principal"}
    origen = entrada_causa[causa]
    if not origen["integra"]:
        return {"motivo": f"la causa entró {origen['tipo']}: no se sabe qué feature la trajo"}
    if origen["tipo"] == "commit":
        return {"feature": None, "delegada": False, "origen": f"commit directo en `{rama_principal}`"}
    rama = origen["rama"]
    if rama is None:
        return {"motivo": "el merge que trajo la causa no nombra una rama"}
    if altas is None:
        return {"motivo": f"sin buzón del supervisor para buscar el alta de la rama `{rama}`"}
    # El alta más reciente que ya existía al integrar: la rama puede reusarse después.
    previas = [
        (msg, intent) for msg, data, intent in altas
        if data["rama"] == rama and (parsear_fecha(msg.get("created_at"))[0] or _MAX_UTC) <= origen["fecha"]
    ]
    if not previas:
        return {"motivo": f"la rama `{rama}` no tiene un alta anterior a su integración: no se sabe qué feature es"}
    if rutas_firmadas is None:
        return {"motivo": "no se pudo leer firmas.jsonl para saber si la feature es delegada"}
    feature = max(previas, key=lambda previa: _orden_mensaje(previa[0]))[1]
    return {"feature": feature, "delegada": feature in rutas_firmadas, "origen": f"rama `{rama}`"}


def contar_regresiones(root, sup_messages, rutas_firmadas, *, desde=None, hasta=None):
    """Regresiones que entraron a la principal según su reflog (REQ-1, 2 y 5).

    `sup_messages` es el buzón del supervisor (None si no hay) y `rutas_firmadas` las de
    `firmas.jsonl` (None si no se pudo leer). El rango filtra por cuándo entró el arreglo.
    Si falla la lectura del repo, `motivo` y `error` lo dicen en vez de propagarlo.
    """
    try:
        return _contar(root, sup_messages, rutas_firmadas, desde, hasta)
    except (MedidasError, estado.ReadError) as error:
        # Es un dato aparte (REQ-3): no puede tirar las medidas del piloto ni las de otro proyecto.
        return {
            **_cuenta_vacia(),
            "motivo": f"no se pudo contar: {error} ({error.operation}, {error.code})",
            "error": {"operation": error.operation, "code": error.code},
        }


def _cuenta_vacia():
    return {"rama": None, "desde_reflog": None, "motivo": None, "error": None, "total": 0, "delegadas": 0,
            "por_feature": {}, "regresiones": [], "sin_resolver": []}


def _contar(root, sup_messages, rutas_firmadas, desde, hasta):
    res = _cuenta_vacia()
    rama = _rama_principal(root)
    if not rama:
        res["motivo"] = "no se pudo determinar la rama principal (supervisar.principal u origin/HEAD)"
        return res
    res["rama"] = rama
    reflog = _leer_reflog(root, rama)
    if not reflog:
        res["motivo"] = f"sin reflog de `{rama}`"
        return res
    res["desde_reflog"] = reflog[0][2]
    entradas = _entradas_de_la_principal(reflog, set(_git(root, "remote").stdout.split()))
    altas = None if sup_messages is None else [
        alta[:3] for del_run in identificar_runs(sup_messages)["altas_por_run"].values() for alta in del_run
    ]

    # Una sola lectura: el reflog ya no vence, y una llamada por entrada crecería sin límite.
    historia = {commit[0]: commit[1:] for commit in _commits_con_arreglos(root, "--reflog", rama)}
    entrada_de = {}  # commit -> la primera entrada que lo trajo
    for entrada in entradas:
        pendientes = [entrada["nuevo"]]
        while pendientes:
            sha = pendientes.pop()
            # Si ya se vio, sus ancestros también: los trajo una entrada anterior.
            if sha in historia and sha not in entrada_de:
                entrada_de[sha] = entrada
                pendientes.extend(historia[sha][0])
    # Lo que salió por `reset` o `amend` sigue en el reflog, pero ya no es un arreglo.
    vigentes = set(_git(root, "rev-list", f"refs/heads/{rama}").stdout.split())
    arreglos = [
        (entrada_de[sha], sha, padres, fixes, severidades)
        for sha, (padres, fixes, severidades) in historia.items()
        if fixes and sha in entrada_de and sha in vigentes
    ]

    hallados = {}  # (causa, entrada del arreglo) -> regresión o pendiente
    repetidos = []
    for entrada, sha, padres, fixes, severidades in arreglos:
        fecha = entrada["fecha"]
        if (desde and fecha < desde) or (hasta and fecha > hasta):
            continue
        ya_traidas = set()
        if len(padres) > 1:
            ya_traidas = {
                _resolver_causa(root, valor) or valor
                for otro, _, otros_fixes, _ in _commits_con_arreglos(root, f"{padres[0]}..{sha}")
                if otro != sha for valor in otros_fixes
            }
        for valor in fixes:
            causa = _resolver_causa(root, valor)
            clave = (causa or valor, id(entrada))
            if (causa or valor) in ya_traidas:
                repetidos.append((clave, sha, severidades))
                continue
            if sha in hallados.get(clave, {}).get("arreglos", ()):
                continue
            if clave not in hallados:
                origen = _origen_de_la_causa(root, causa, entrada, entrada_de, rama, altas, rutas_firmadas)
                if origen is None:
                    continue
                hallados[clave] = {"causa": causa or valor, "integrada_at": fecha,
                                   "arreglos": [], "severidades": [], **origen}
            hallados[clave]["arreglos"].append(sha)
            hallados[clave]["severidades"].extend(severidades)
    # Un merge que repite el trailer de lo que trae no suma: solo completa la cuenta que ya exista.
    for clave, sha, severidades in repetidos:
        if clave in hallados:
            hallados[clave]["arreglos"].append(sha)
            hallados[clave]["severidades"].extend(severidades)

    for item in hallados.values():
        item["gravedad"], item["gravedad_desconocida"] = _gravedad(item.pop("severidades"))
        res["sin_resolver" if "motivo" in item else "regresiones"].append(item)
    delegadas = [item["feature"] for item in res["regresiones"] if item["delegada"]]
    res["total"] = len(res["regresiones"])
    res["delegadas"] = len(delegadas)
    res["por_feature"] = {feature: delegadas.count(feature) for feature in sorted(set(delegadas))}
    return res


def medir_piloto(
    proyectos,
    *,
    mensajes_globales,
    workers_por_run=None,
    ahora=None,
):
    """Calcula las tres medidas del piloto (REQ-11) por feature delegada cerrada (una vez por intent)."""
    ahora_dt = _normalizar_ahora(ahora)
    w_por_run = workers_por_run or {}
    features = []
    proyectos_res = []
    lineas_niveles_inv = 0
    lineas_firmas_inv = 0
    lineas_registro_inv = 0
    inicios_validos = []
    regresiones = []

    for proy in proyectos:
        sup_dir = Path(proy["common"]) / "supervisar"
        piloto_inicio, niv_inv, niv_motivo = leer_inicio_segundo_plano(
            estado.control_dir(proy["common"]) / "niveles.jsonl"
        )
        lineas_niveles_inv += niv_inv
        rutas_firmadas, fir_inv, fir_motivo = leer_rutas_firmadas(sup_dir / "firmas.jsonl")
        lineas_firmas_inv += fir_inv
        reg_canales, reg_inv = leer_registro_respuestas(sup_dir / "respuestas.jsonl")
        lineas_registro_inv += reg_inv

        sup_run = proy.get("supervisor_run")
        if piloto_inicio is not None:
            inicios_validos.append(piloto_inicio)

        sup_messages = (
            [m for m in mensajes_globales if m.get("to_handle") == f"run:{sup_run}"] if sup_run else None
        )
        regresiones.append({
            "proyecto": proy["nombre"],
            **contar_regresiones(proy["root"], sup_messages, None if fir_motivo else rutas_firmadas),
            "firmas_motivo": fir_motivo,
            "preguntas": None if sup_messages is None else preguntas_de_regresion(sup_messages),
        })

        if piloto_inicio is None or not sup_run or fir_motivo:
            proyectos_res.append({
                "nombre": proy["nombre"],
                "root": str(proy["root"]),
                "piloto_inicio": piloto_inicio,
                "cierres": 0,
                "motivo": niv_motivo or proy.get("run_motivo") or fir_motivo,
            })
            continue

        runs_info = identificar_runs(sup_messages)
        orq_handles = {
            a[0].get("from_handle")
            for altas in runs_info["altas_por_run"].values()
            for a in altas
            if a[0].get("from_handle")
        }

        cierres_por_intent = {}
        for msg in sorted(sup_messages, key=_orden_mensaje):
            subj = str(msg.get("subject") or "")
            if not subj.startswith("cierre: "):
                continue
            intent_rel = subj.removeprefix("cierre: ").strip()
            body = str(msg.get("body") or "").strip()
            if not body.startswith("resultado: terminado · "):
                continue
            if intent_rel not in rutas_firmadas:
                continue
            cierre_dt, _ = parsear_fecha(msg.get("created_at"))
            if cierre_dt is None or cierre_dt < piloto_inicio:
                continue
            prev_dt = cierres_por_intent.get(intent_rel)
            if prev_dt is None or cierre_dt > prev_dt:
                cierres_por_intent[intent_rel] = cierre_dt

        cierres_proy = 0
        for intent_rel in sorted(cierres_por_intent):
            cierre_dt = cierres_por_intent[intent_rel]
            slug = (
                proy["nombre"]
                if intent_rel == "intent/intent.md"
                else str(PurePosixPath(intent_rel).parent.relative_to("intent"))
            )
            run_ids = [
                rid for rid, altas in runs_info["altas_por_run"].items()
                if any(a[2] == intent_rel for a in altas)
            ]

            if not run_ids:
                fuera_de_tanda = None
                en_tanda = None
                frenos_cantidad = None
                frenos_esperas = []
                frenos_ilegibles = 0
                preguntas_motivo = "sin alta del run en el inbox"
            else:
                msgs_vistos = {}
                preguntas_ids = set()
                for rid in run_ids:
                    alta_handles = {
                        a[0].get("from_handle")
                        for a in runs_info["altas_por_run"][rid]
                        if a[0].get("from_handle")
                    }
                    r_msgs, r_qids = _mensajes_de_run(
                        rid, mensajes_globales, runs_info["senders"], alta_handles, w_por_run.get(rid)
                    )
                    for m in r_msgs:
                        if m.get("id"):
                            msgs_vistos[m["id"]] = m
                    preguntas_ids |= r_qids

                fuera_de_tanda = 0
                en_tanda = 0
                frenos_esperas = []
                frenos_ilegibles = 0
                preguntas_motivo = None
                if preguntas_ids:
                    preg_res = analizar_preguntas(
                        list(msgs_vistos.values()),
                        ahora=ahora_dt,
                        cierre=cierre_dt,
                        registro_canales=reg_canales,
                        lineas_registro_invalidas=reg_inv,
                        preguntas_ids=preguntas_ids,
                        orchestrator_handles=orq_handles,
                    )
                    for q in preg_res["preguntas"]:
                        raw_m = msgs_vistos.get(q["id"])
                        if q["asunto"].startswith("freno:"):
                            if q["espera_s"] is not None:
                                frenos_esperas.append(q["espera_s"])
                            else:
                                frenos_ilegibles += 1
                        elif raw_m is not None and estado.question_batch(raw_m.get("body") or "") is not None:
                            en_tanda += 1
                        elif clase_de_regresion(str((raw_m or {}).get("subject") or "")) is None:
                            fuera_de_tanda += 1
                frenos_cantidad = len(frenos_esperas) + frenos_ilegibles

            f_dir, _, _ = buscar_feature_dir(proy["root"], slug, proy["nombre"], permitir_archivo=True)
            if f_dir is None:
                dec_orq = None
                dec_rev = None
                dec_motivo = "carpeta del intent no encontrada"
            else:
                decs = leer_decisiones_feature(f_dir, slug)
                orq_decs = [d for d in decs if d["firmo"] == "orquestador"]
                dec_orq = len(orq_decs)
                dec_rev = sum(1 for d in orq_decs if d["estado"].casefold().startswith("revertida por denis"))
                dec_motivo = None

            cierres_proy += 1
            features.append({
                "proyecto": proy["nombre"],
                "slug": slug,
                "intent": intent_rel,
                "cierre_at": cierre_dt,
                "runs": run_ids,
                "en_tanda": en_tanda,
                "fuera_de_tanda": fuera_de_tanda,
                "frenos_cantidad": frenos_cantidad,
                "frenos_espera_mayor_s": max(frenos_esperas) if frenos_esperas else None,
                "frenos_ilegibles": frenos_ilegibles,
                "preguntas_sin_datos_motivo": preguntas_motivo,
                "decisiones_orquestador": dec_orq,
                "decisiones_revertidas": dec_rev,
                "decisiones_sin_datos_motivo": dec_motivo,
            })

        proyectos_res.append({
            "nombre": proy["nombre"],
            "root": str(proy["root"]),
            "piloto_inicio": piloto_inicio,
            "cierres": cierres_proy,
            "motivo": None,
        })

    piloto_inicio_global = min(inicios_validos) if inicios_validos else None
    dias = (ahora_dt - piloto_inicio_global).total_seconds() / 86400.0 if piloto_inicio_global is not None else None
    cierres_total = len(features)
    cumple_umbral = bool(piloto_inicio_global is not None and (dias >= 14.0 or cierres_total >= 5))

    sin_inicio_motivo = "ningún proyecto entró en segundo-plano" if piloto_inicio_global is None else "sin features delegadas cerradas"
    if cierres_total == 0:
        pft = {
            "total": None,
            "promedio": None,
            "maximo": None,
            "cumple_meta": None,
            "parcial": False,
            "sin_datos_motivo": sin_inicio_motivo,
        }
        dr = {
            "revertidas": None,
            "total_orquestador": None,
            "proporcion": None,
            "cumple_meta": None,
            "parcial": False,
            "sin_datos_motivo": sin_inicio_motivo,
        }
    else:
        con_preg = [f for f in features if f["preguntas_sin_datos_motivo"] is None]
        parcial_preg = len(con_preg) < cierres_total
        if not con_preg:
            pft = {
                "total": None,
                "promedio": None,
                "maximo": None,
                "cumple_meta": None,
                "parcial": False,
                "sin_datos_motivo": "sin alta del run en el inbox",
            }
        else:
            total_pft = sum(f["fuera_de_tanda"] for f in con_preg)
            max_pft = max(f["fuera_de_tanda"] for f in con_preg)
            pft = {
                "total": total_pft,
                "promedio": total_pft / len(con_preg),
                "maximo": max_pft,
                "cumple_meta": False if max_pft > 3 else (None if parcial_preg else True),
                "parcial": parcial_preg,
                "sin_datos_motivo": None,
            }
        con_dec = [f for f in features if f["decisiones_sin_datos_motivo"] is None]
        parcial_dec = len(con_dec) < cierres_total
        total_orq = sum(f["decisiones_orquestador"] for f in con_dec)
        total_rev = sum(f["decisiones_revertidas"] for f in con_dec)
        if total_orq == 0:
            dr = {
                "revertidas": None,
                "total_orquestador": 0,
                "proporcion": None,
                "cumple_meta": None,
                "parcial": parcial_dec,
                "sin_datos_motivo": "sin decisiones firmadas por orquestador",
            }
        else:
            dr = {
                "revertidas": total_rev,
                "total_orquestador": total_orq,
                "proporcion": total_rev / total_orq,
                "cumple_meta": (total_rev * 5) < total_orq,
                "parcial": parcial_dec,
                "sin_datos_motivo": None,
            }

    todas_esperas_freno = [f["frenos_espera_mayor_s"] for f in features if f["frenos_espera_mayor_s"] is not None]
    hay_frenos_ilegibles = any(f["frenos_ilegibles"] for f in features)
    hay_sin_alta = any(f["preguntas_sin_datos_motivo"] is not None for f in features)
    if todas_esperas_freno:
        espera_mayor_freno_s = max(todas_esperas_freno)
        if hay_frenos_ilegibles and hay_sin_alta:
            espera_mayor_freno_motivo = "parcial: hay cierres sin alta y frenos con fecha ilegible"
        elif hay_frenos_ilegibles:
            espera_mayor_freno_motivo = "parcial: hay frenos con fecha ilegible"
        elif hay_sin_alta:
            espera_mayor_freno_motivo = "parcial: hay cierres sin alta del run en el inbox"
        else:
            espera_mayor_freno_motivo = None
    elif hay_frenos_ilegibles:
        espera_mayor_freno_s = None
        espera_mayor_freno_motivo = "fecha ilegible"
    elif cierres_total == 0:
        espera_mayor_freno_s = None
        espera_mayor_freno_motivo = sin_inicio_motivo
    elif hay_sin_alta:
        espera_mayor_freno_s = None
        espera_mayor_freno_motivo = "sin alta del run en el inbox"
    else:
        espera_mayor_freno_s = None
        espera_mayor_freno_motivo = "sin preguntas de freno"

    return {
        "piloto_inicio": piloto_inicio_global,
        "ahora": ahora_dt,
        "dias": dias,
        "cierres": cierres_total,
        "cumple_umbral": cumple_umbral,
        "proyectos": proyectos_res,
        "features": features,
        "regresiones": regresiones,
        "preguntas_fuera_tanda": pft,
        "decisiones_revertidas": dr,
        "espera_mayor_freno_s": espera_mayor_freno_s,
        "espera_mayor_freno_motivo": espera_mayor_freno_motivo,
        "lineas_niveles_invalidas": lineas_niveles_inv,
        "lineas_firmas_invalidas": lineas_firmas_inv,
        "lineas_registro_invalidas": lineas_registro_inv,
    }

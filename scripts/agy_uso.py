#!/usr/bin/env python3
"""Consumo de tokens de Antigravity (agy) por dispatch de Orca, leído de sus bases SQLite."""

import json
import logging
from pathlib import Path
import re
import sqlite3
import sys

BASES_DIR = Path.home() / ".gemini" / "antigravity-cli" / "conversations"
LOGGER = logging.getLogger("supervisar.agy_uso")

_CTX_RE = re.compile(r"ctx_[0-9a-f]{12}")
_STEP_PREAMBULO = 14
_MODELO_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")
_MARCA = "--dispatch-id "
MOTIVO_NO_ENCONTRADO = "sin datos: no encontrado en agy"
MOTIVO_FORMATO = "sin datos: formato de agy desconocido"
MOTIVO_ILEGIBLE = "sin datos: base de agy ilegible"
MOTIVO_SIN_PEDIDOS = "sin datos: sin pedidos en agy"

# Solo el id sale de SQL: el texto de la conversación nunca llega a Python.
_SQL_DISPATCHES = (
    # blobs: offsets en bytes; con CAST a texto instr y substr cuentan distinto si hay UTF-8 raro
    f"SELECT idx, substr(step_payload, instr(step_payload, CAST('{_MARCA}' AS BLOB)) + {len(_MARCA)}, 16)"
    f" FROM steps WHERE step_type = {_STEP_PREAMBULO}"
    f" AND instr(step_payload, CAST('{_MARCA}' AS BLOB)) > 0 ORDER BY idx"
)


def _log(level, operation, outcome, code, **extra):
    LOGGER.log(
        level,
        json.dumps(
            {"event": "agy_uso", "operation": operation, "outcome": outcome, "code": code, **extra},
            sort_keys=True,
        ),
    )


def _varint(buf, pos):
    valor = shift = 0
    while True:
        if pos >= len(buf) or shift > 63:
            raise ValueError("varint truncado")
        b = buf[pos]
        pos += 1
        valor |= (b & 0x7F) << shift
        if not b & 0x80:
            return valor, pos
        shift += 7


def _campos(buf):
    """{numero: [valor, ...]}: enteros para varint, bytes para el resto."""
    out, pos = {}, 0
    while pos < len(buf):
        clave, pos = _varint(buf, pos)
        num, tipo = clave >> 3, clave & 7
        if tipo == 0:
            valor, pos = _varint(buf, pos)
        elif tipo == 2:
            largo, pos = _varint(buf, pos)
            if pos + largo > len(buf):
                raise ValueError("bloque truncado")
            valor, pos = bytes(buf[pos : pos + largo]), pos + largo
        elif tipo in (1, 5):
            largo = 8 if tipo == 1 else 4
            if pos + largo > len(buf):
                raise ValueError("campo fijo truncado")
            valor, pos = bytes(buf[pos : pos + largo]), pos + largo
        else:
            raise ValueError("tipo de campo desconocido")
        out.setdefault(num, []).append(valor)
    return out


def _entero(campos, num):
    valor = campos.get(num, [0])[0]
    if not isinstance(valor, int):
        raise ValueError("tipo de campo inesperado")
    return valor


def _bloque(campos, num):
    """El primer bloque del campo `num` decodificado, o {} si falta; ValueError si no es un bloque."""
    if num not in campos:
        return {}
    if not isinstance(campos[num][0], bytes):
        raise ValueError("tipo de campo inesperado")
    return _campos(campos[num][0])


def _pedido(blob):
    """(primer paso o None, entrada nueva, caché leída, caché escrita, salida, formato ok, modelo)."""
    if not isinstance(blob, bytes):
        raise ValueError("el pedido no es un blob")
    top = _campos(blob)
    nivel1 = _bloque(top, 1)
    tokens = _bloque(nivel1, 4)
    pasos = []
    for v in top.get(2, []):
        if isinstance(v, int):
            pasos.append(v)
        else:  # lista empaquetada
            pos = 0
            while pos < len(v):
                n, pos = _varint(v, pos)
                pasos.append(n)
    salida = _entero(tokens, 3)
    # Sin el bloque de tokens (1.4) no hay medida (REQ-6); dentro del bloque, protobuf omite los campos en 0.
    cierra = 4 in nivel1 and _entero(tokens, 9) + _entero(tokens, 10) == salida
    crudo = nivel1.get(19, [None])[0]
    modelo = crudo.decode("utf-8", "replace") if isinstance(crudo, bytes) else None
    if modelo is not None and not _MODELO_RE.fullmatch(modelo):
        modelo = None
    return (
        min(pasos) if pasos else None,
        _entero(tokens, 2), _entero(tokens, 5), _entero(tokens, 4), salida, cierra, modelo,
    )


def _leer_base(path, pedidos):
    """Acumula por dispatch de una base: {id: acumulador, o None si no se pudo leer}.

    Levanta sqlite3.Error o ValueError si la base no se puede abrir ni listar sus dispatches.
    """
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        preambulos = [(idx, i.decode("ascii", "replace")) for idx, i in con.execute(_SQL_DISPATCHES)
                      if isinstance(i, bytes)]
        preambulos = [(idx, i) for idx, i in preambulos if _CTX_RE.fullmatch(i)]
        ids = {i for _, i in preambulos}
        if not ids & pedidos:
            return {}
        try:
            filas = con.execute("SELECT idx, data FROM gen_metadata ORDER BY idx").fetchall()
            decodificadas = [_pedido(d) for _, d in filas]
        except (sqlite3.Error, ValueError):
            return {i: None for i in ids}  # sus dispatches existen pero no se pudieron leer
        acc = {}
        anterior = preambulos[0][1]
        for primero, nueva, leida, escrita, salida, cierra, modelo in decodificadas:
            if primero is not None:
                # sin preámbulo previo al paso, el pedido va con el primer dispatch
                anterior = next((i for idx, i in reversed(preambulos) if idx <= primero), preambulos[0][1])
            a = acc.setdefault(anterior, {"pedidos": 0, "nueva": 0, "leida": 0, "escrita": 0,
                                          "salida": 0, "cierra": True, "modelo": None})
            a["pedidos"] += 1
            a["nueva"] += nueva
            a["leida"] += leida
            a["escrita"] += escrita
            a["salida"] += salida
            a["cierra"] = a["cierra"] and cierra
            a["modelo"] = a["modelo"] or modelo
        for i in ids:
            acc.setdefault(i, {"pedidos": 0, "nueva": 0, "leida": 0, "escrita": 0,
                               "salida": 0, "cierra": True, "modelo": None})
        return acc
    finally:
        con.close()


def _vacio(motivo, pedidos=0):
    return {"modelo": None, "pedidos": pedidos, "entrada_total": None, "entrada_nueva": None,
            "cache_leida": None, "cache_escrita": None, "salida": None, "motivo": motivo}


def uso_por_dispatch(dispatch_ids, bases_dir=None) -> dict:
    """Devuelve {"por_dispatch": {ctx_id: {...}}, "avisos": [str, ...]}."""
    pedidos = set(dispatch_ids)
    total = {}
    ilegibles = 0
    for path in sorted(Path(bases_dir or BASES_DIR).glob("*.db")):
        try:
            acc = _leer_base(path, pedidos)
        except (sqlite3.Error, ValueError) as exc:
            ilegibles += 1
            _log(logging.WARNING, "leer_base", "degraded", type(exc).__name__)
            continue
        if any(a is None for a in acc.values()):
            ilegibles += 1
        for i, a in acc.items():
            if i not in pedidos:
                continue
            if a is None:
                total[i] = None  # una base ilegible con el dispatch lo deja ilegible, venga antes o después
            elif i not in total:
                total[i] = a
            elif total[i] is not None:
                t = total[i]
                for k in ("pedidos", "nueva", "leida", "escrita", "salida"):
                    t[k] += a[k]
                t["cierra"] = t["cierra"] and a["cierra"]
                t["modelo"] = t["modelo"] or a["modelo"]
    por_dispatch = {}
    for i in pedidos:
        a = total.get(i, False)
        if a is False:
            por_dispatch[i] = _vacio(MOTIVO_NO_ENCONTRADO)
        elif a is None:
            por_dispatch[i] = _vacio(MOTIVO_ILEGIBLE)
        elif not a["pedidos"]:
            por_dispatch[i] = _vacio(MOTIVO_SIN_PEDIDOS)
        elif not a["cierra"]:
            por_dispatch[i] = _vacio(MOTIVO_FORMATO, a["pedidos"])
        else:
            por_dispatch[i] = {
                "modelo": a["modelo"], "pedidos": a["pedidos"],
                "entrada_total": a["nueva"] + a["leida"] + a["escrita"],
                "entrada_nueva": a["nueva"], "cache_leida": a["leida"],
                "cache_escrita": a["escrita"], "salida": a["salida"], "motivo": None,
            }
    avisos = []
    if ilegibles:
        avisos.append(f"{ilegibles} bases de agy ilegibles")
    if any(v["motivo"] == MOTIVO_FORMATO for v in por_dispatch.values()):
        avisos.append("formato de agy desconocido en algún dispatch")
    return {"por_dispatch": por_dispatch, "avisos": avisos}


if __name__ == "__main__":
    print(json.dumps(uso_por_dispatch(sys.argv[1:]), indent=2, sort_keys=True))

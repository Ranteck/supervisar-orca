#!/usr/bin/env python3
"""Convenciones gen_ai.*, lista permitida de telemetría y extracción de uso."""

import datetime
import math
import re

PROVEEDOR_ANTHROPIC = "anthropic"
PROVEEDOR_OPENAI = "openai"
PROVEEDOR_CLAUDE_CODE = "claude-code"
PROVEEDOR_CODEX = "codex"
PREFIJO_CODEX = "codex."
PREFIJOS_BODY_LOG = ("claude_code.", PREFIJO_CODEX)
PROVEEDORES = frozenset({
    PROVEEDOR_ANTHROPIC,
    PROVEEDOR_OPENAI,
    PROVEEDOR_CLAUDE_CODE,
    PROVEEDOR_CODEX,
})

SERVICIOS_CLAUDE_CODE = frozenset({
    "claude-code",
    "claude-code-desktop",
})
SERVICIOS_CODEX = frozenset({
    "codex",
    "codex-cli",
    "codex_cli",
    "codex_cli_rs",
    "codex_exec",
})

GEN_AI_SYSTEM = "gen_ai.system"
GEN_AI_PROVIDER_NAME = "gen_ai.provider.name"
GEN_AI_OPERATION_NAME = "gen_ai.operation.name"
GEN_AI_REQUEST_MODEL = "gen_ai.request.model"
GEN_AI_RESPONSE_MODEL = "gen_ai.response.model"
GEN_AI_RESPONSE_ID = "gen_ai.response.id"
GEN_AI_RESPONSE_FINISH_REASONS = "gen_ai.response.finish_reasons"
GEN_AI_CONVERSATION_ID = "gen_ai.conversation.id"
GEN_AI_USAGE_INPUT_TOKENS = "gen_ai.usage.input_tokens"
GEN_AI_USAGE_OUTPUT_TOKENS = "gen_ai.usage.output_tokens"
GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS = "gen_ai.usage.cache_read.input_tokens"
GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS = "gen_ai.usage.cache_write.input_tokens"
GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS = "gen_ai.usage.cache_creation.input_tokens"
GEN_AI_USAGE_COST = "gen_ai.usage.cost"
GEN_AI_TOOL_CALL_ID = "gen_ai.tool.call.id"
GEN_AI_AGENT_NAME = "gen_ai.agent.name"
GEN_AI_AGENT_ID = "gen_ai.agent.id"
GEN_AI_REQUEST_ATTEMPT = "gen_ai.request.attempt"

GEN_AI_OPERACION_CHAT = "chat"
GEN_AI_OPERACION_HERRAMIENTA = "execute_tool"
GEN_AI_OPERACION_AGENTE = "invoke_agent"

ATRIBUTOS_ORCA_RECURSO = frozenset({
    "orca.terminal.handle",
    "orca.worktree.id",
    "orca.run.id",
})

ATRIBUTOS_ORCA_TRAZA = frozenset({
    "orca.intent.slug",
    "orca.outcome",
    "orca.span.kind",
    "orca.fase",
    "orca.commit",
    "orca.record.id",
    "orca.bounded",
    "orca.attribution",
    "orca.task.id",
    "orca.task.tipo",
    "orca.vuelta",
    "orca.vuelta.motivo",
})

ATRIBUTOS_ORCA = ATRIBUTOS_ORCA_RECURSO | ATRIBUTOS_ORCA_TRAZA

_VALOR_IDENTIFICADOR_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$")

# Fuente oficial: https://developers.openai.com/api/docs/pricing (y https://openai.com/api/pricing)
# Tarifas Standard en USD por 1M tokens: (entrada, caché, salida).
# El contexto corto (hasta 272K) da un piso: los contextos más largos tienen tarifas mayores.
TARIFAS_VERSION = "2026-12-22"
TARIFAS_FECHA = "2026-12-22"
TARIFAS_USD_POR_MILLON = {
    "gpt-6.2-sol": (2.00, 0.10, 10.00),
    "gpt-6.3-astra": (8.00, 0.40, 40.00),
    # Fuente: https://ai.google.dev/gemini-api/docs/pricing (2026-12-17). Clave: modelo base,
    # sin el sufijo de effort (-high, -medium).
    "gemini-4-hydrogen": (1.50, 0.075, 7.50),
    # Fuente: https://aistudio.google.com/docs/pricing (2026-12-22), tarifa Standard.
    "gemini-helium": (1.50, 0.075, 7.50),
}

ATRIBUTOS_GEN_AI = frozenset({
    GEN_AI_SYSTEM,
    GEN_AI_PROVIDER_NAME,
    GEN_AI_OPERATION_NAME,
    GEN_AI_REQUEST_MODEL,
    GEN_AI_RESPONSE_MODEL,
    GEN_AI_RESPONSE_ID,
    GEN_AI_RESPONSE_FINISH_REASONS,
    GEN_AI_CONVERSATION_ID,
    GEN_AI_USAGE_INPUT_TOKENS,
    GEN_AI_USAGE_OUTPUT_TOKENS,
    GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
    GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
    GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS,
    GEN_AI_USAGE_COST,
    GEN_AI_TOOL_CALL_ID,
    GEN_AI_AGENT_NAME,
    GEN_AI_AGENT_ID,
})

# Claves de recurso permitidas desde Claude Code 2.1.346 y Codex 0.177.4.
# Excluye host.name/host.id/os.*/user.*/organization.* para no filtrar identidad ni máquina.
ATRIBUTOS_RECURSO = ATRIBUTOS_ORCA_RECURSO | frozenset({
    "service.name",
    "service.version",
    "app.version",
    "app.entrypoint",
    "originator",
    "session_source",
})

# Lista permitida de atributos de telemetría basada en Claude Code 2.1.346 y Codex 0.177.4.
# Descarta email, cuentas, organización, prompts, respuestas, argumentos/salidas de herramientas y errores crudos.
ATRIBUTOS_TELEMETRIA = ATRIBUTOS_RECURSO | ATRIBUTOS_ORCA_TRAZA | ATRIBUTOS_GEN_AI | frozenset({
    # Identificadores de sesión, turno y correlación (sin identidad de usuario ni cuenta)
    "session.id",
    "ccr.session.id",
    "conversation.id",
    "parent.conversation.id",
    "turn.id",
    "parent.turn.id",
    "root.turn.id",
    "prompt.id",
    "request_id",
    "client_request_id",
    "workflow.run_id",
    # Nombres de eventos, spans, herramientas y agentes
    "event.name",
    "event.timestamp",
    "event.sequence",
    "event.kind",
    "span.type",
    "tool_name",
    "tool_name_safe",
    "tool",
    "tool_namespace",
    "tool_origin",
    "tool_source",
    "tool_use_id",
    "call_id",
    "agent.name",
    "agent_name",
    "agent_id",
    "parent_agent_id",
    "agent.type",
    "agent_type",
    "agent.source",
    "is_built_in",
    "is_async",
    "query_source",
    "query_source_safe",
    "llm_request.context",
    "provider_name",
    "start_type",
    "type",
    # Decisiones, estado y configuración acotada
    "decision",
    "decision_type",
    "decision_source",
    "source",
    "permission_mode",
    "classifier_verdict",
    "success",
    "status",
    "status_code",
    "http.response.status_code",
    "outcome",
    "error_class",
    "error_type",
    "stop_reason",
    "response.has_tool_call",
    "server_fallback_hop",
    "speed",
    "effort",
    "reasoning_effort",
    "model_reasoning_effort",
    "reasoning_summary",
    "service_tier",
    "turn.interrupted",
    "total_tool_uses",
    "interaction.sequence",
    "parent.source",
    "approval_policy",
    "sandbox_policy",
    # Modelo
    "model",
    "final_model",
    "model_swapped",
    "slug",
    # Tokens (Claude Code y Codex)
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_creation_tokens",
    "cache_creation_5m_tokens",
    "cache_creation_1h_tokens",
    "result_tokens",
    "total_tokens",
    "pre_tokens",
    "post_tokens",
    "input_token_count",
    "output_token_count",
    "cached_token_count",
    "cache_write_token_count",
    "reasoning_token_count",
    "tool_token_count",
    "codex.usage.reasoning_output_tokens",
    "codex.usage.total_tokens",
    # Costo
    "cost_usd",
    "cost_usd_micros",
    "usage.estimated_usd",
    # Duración y latencia
    "duration_ms",
    "interaction.duration_ms",
    "ttft_ms",
    "first_content_ms",
    "total_duration_ms",
    "total_retry_duration_ms",
    "initial_duration_ms",
    "escalated_duration_ms",
    # Intentos
    "attempt",
    "total_attempts",
    # Tamaños numéricos sin contenido
    "prompt_length",
    "user_prompt_length",
    "response_length",
    "tool_input_size_bytes",
    "tool_result_size_bytes",
})

PERMITIDOS = {
    "recurso": ATRIBUTOS_RECURSO,
    "resource": ATRIBUTOS_RECURSO,
    "logs": ATRIBUTOS_TELEMETRIA,
    "metrics": ATRIBUTOS_TELEMETRIA,
    "traces": ATRIBUTOS_TELEMETRIA,
}

_SENALES_VALIDAS = frozenset(PERMITIDOS)

_EVENTOS_NO_LLM = frozenset({
    "claude_code.interaction",
    "claude_code.user_prompt",
    "claude_code.assistant_response",
    "claude_code.tool_result",
    "claude_code.tool_decision",
    "claude_code.tool",
    "claude_code.tool.blocked_on_user",
    "claude_code.tool.execution",
    "claude_code.hook",
    "claude_code.hook_registered",
    "claude_code.hook_execution_start",
    "claude_code.hook_execution_complete",
    "claude_code.hook_plugin_metrics",
    "claude_code.compaction",
    "claude_code.retention_sweep",
    "claude_code.permission_mode_changed",
    "claude_code.auth",
    "claude_code.mcp_server_connection",
    "claude_code.plugin_installed",
    "claude_code.plugin_loaded",
    "claude_code.skill_activated",
    "claude_code.at_mention",
    "claude_code.feedback_survey",
    "claude_code.managed_settings_resolved",
    "claude_code.safety_event",
    "claude_code.session.count",
    "claude_code.lines_of_code.count",
    "claude_code.pull_request.count",
    "claude_code.commit.count",
    "claude_code.code_edit_tool.decision",
    "claude_code.active_time.total",
    "codex.conversation_starts",
    "codex.user_prompt",
    "codex.tool_decision",
    "codex.tool_result",
    "codex.sandbox_outcome",
    "codex.agent_response",
    "codex.auth_recovery",
    "codex.startup_phase",
    "codex.plugin_install_elicitation_sent",
    "codex.plugin_install_suggestion",
    "codex.tool.call",
    "codex.tool.call.duration_ms",
    "codex.exec_command.calls",
    "codex.exec_command.duration_total_ms",
    "codex.hooks.run",
    "codex.hooks.run.duration_ms",
    "codex.startup.phase.duration_ms",
})

# El colector guarda solo estas métricas de Codex; el resto es ruido o repite sus cifras (turn.v2).
# Sin su costo informado: puede cubrir solo una parte y reemplazaría la estimación por tokens.
METRICA_TOKENS_CODEX = "codex.turn.token_usage"
METRICA_TURNO_CODEX = "codex.turn.e2e_duration_ms"
METRICAS_CODEX = frozenset({METRICA_TOKENS_CODEX, METRICA_TURNO_CODEX})

# Más amplia que la anterior: lee líneas ya guardadas, cuando el colector conservaba todas.
_METRICAS_LATENCIA_CODEX = frozenset({
    "codex.api_request.duration_ms",
    METRICA_TURNO_CODEX,
    "codex.turn.ttft.duration_ms",
    "codex.turn.ttfm.duration_ms",
    "codex.sse_event.duration_ms",
    "codex.websocket.request.duration_ms",
    "codex.websocket.event.duration_ms",
})


def _valor_primitivo(valor):
    if isinstance(valor, bool):
        return valor
    if isinstance(valor, int):
        return valor
    if isinstance(valor, float):
        return valor if math.isfinite(valor) else None
    if isinstance(valor, str):
        return valor
    return None


def _valor_seguro(valor):
    primitivo = _valor_primitivo(valor)
    if primitivo is not None:
        return primitivo
    if isinstance(valor, list):
        items = [_valor_primitivo(item) for item in valor]
        if all(item is not None for item in items):
            return items
    return None


def _clave_permitida(clave, permitidas):
    return isinstance(clave, str) and clave in permitidas


def permitir(senal, nombre, atributos):
    """Filtra atributos según la señal aplicando la lista permitida."""
    if senal not in _SENALES_VALIDAS:
        raise ValueError(f"Señal desconocida: {senal!r}")
    if nombre is not None and not isinstance(nombre, str):
        raise TypeError("nombre debe ser str o None")
    if atributos is None:
        return {}
    if not isinstance(atributos, dict):
        raise TypeError("atributos debe ser un dict")
    permitidas = PERMITIDOS[senal]
    resultado = {}
    for clave, valor in atributos.items():
        if not _clave_permitida(clave, permitidas):
            continue
        limpio = _valor_seguro(valor)
        if clave == "event.name" and (not isinstance(limpio, str) or not _VALOR_IDENTIFICADOR_RE.fullmatch(limpio)):
            continue
        if limpio is not None:
            resultado[clave] = limpio
    return resultado


def _numero_entero(valor):
    if isinstance(valor, bool):
        return None
    if isinstance(valor, int):
        return valor
    if isinstance(valor, float) and math.isfinite(valor) and valor.is_integer():
        return int(valor)
    if isinstance(valor, str):
        texto = valor.strip()
        if re.fullmatch(r"[+-]?\d+", texto):
            return int(texto)
    return None


def _numero_float(valor):
    if isinstance(valor, bool):
        return None
    if isinstance(valor, (int, float)):
        f = float(valor)
        return f if math.isfinite(f) else None
    if isinstance(valor, str):
        try:
            f = float(valor.strip())
        except ValueError:
            return None
        return f if math.isfinite(f) else None
    return None


def _texto(valor):
    return valor if isinstance(valor, str) and valor != "" else None


def _identificar_agente(servicio, nombre, atributos):
    if servicio in SERVICIOS_CLAUDE_CODE or (nombre and nombre.startswith("claude_code.")):
        return PROVEEDOR_CLAUDE_CODE
    if servicio in SERVICIOS_CODEX or (nombre and nombre.startswith("codex.")):
        return PROVEEDOR_CODEX
    proveedor = _texto(atributos.get(GEN_AI_PROVIDER_NAME)) or _texto(atributos.get(GEN_AI_SYSTEM))
    if proveedor == PROVEEDOR_ANTHROPIC:
        return PROVEEDOR_CLAUDE_CODE
    if proveedor == PROVEEDOR_OPENAI:
        return PROVEEDOR_CODEX
    return _texto(servicio) or proveedor


def _tokens_entrada(senal, nombre, atributos, valor):
    if senal == "metrics" and nombre == "claude_code.token.usage":
        if atributos.get("type") in ("input", "cacheRead", "cacheCreation"):
            return _numero_entero(valor)
        return None
    # Claude Code separa input_tokens de caché; sumarlos alinea con GenAI semconv.
    claves_claude = ("input_tokens", "cache_read_tokens", "cache_creation_tokens")
    if any(clave in atributos for clave in claves_claude):
        partes = [_numero_entero(atributos.get(clave)) for clave in claves_claude]
        validas = [p for p in partes if p is not None]
        return sum(validas) if validas else None
    for clave in ("input_token_count", GEN_AI_USAGE_INPUT_TOKENS):
        if clave in atributos:
            return _numero_entero(atributos.get(clave))
    return None


def _tokens_cache(senal, nombre, atributos, valor):
    if senal == "metrics" and nombre == "claude_code.token.usage":
        if atributos.get("type") == "cacheRead":
            return _numero_entero(valor)
        return None
    for clave in ("cached_token_count", "cache_read_tokens", GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS):
        if clave in atributos:
            return _numero_entero(atributos.get(clave))
    return None


def _tokens_salida(senal, nombre, atributos, valor):
    if senal == "metrics" and nombre == "claude_code.token.usage":
        if atributos.get("type") == "output":
            return _numero_entero(valor)
        return None
    for clave in ("output_tokens", "output_token_count", GEN_AI_USAGE_OUTPUT_TOKENS):
        if clave in atributos:
            return _numero_entero(atributos.get(clave))
    return None


def _costo_usd(senal, nombre, atributos, valor):
    if senal == "metrics" and nombre == "claude_code.cost.usage":
        return _numero_float(valor)
    if "cost_usd" in atributos:
        return _numero_float(atributos.get("cost_usd"))
    if "cost_usd_micros" in atributos:
        micro = _numero_float(atributos.get("cost_usd_micros"))
        return micro / 1_000_000.0 if micro is not None else None
    if "usage.estimated_usd" in atributos:
        return _numero_float(atributos.get("usage.estimated_usd"))
    return None


def _latencia_ms(senal, nombre, atributos, valor, inicio=None, fin=None):
    if senal == "metrics" and nombre in _METRICAS_LATENCIA_CODEX:
        return _numero_float(valor)
    for clave in ("duration_ms", "total_retry_duration_ms", "interaction.duration_ms"):
        if clave in atributos:
            return _numero_float(atributos.get(clave))
    if senal == "traces" and isinstance(inicio, str) and isinstance(fin, str):
        try:
            dt_ini = datetime.datetime.fromisoformat(inicio.replace("Z", "+00:00"))
            dt_fin = datetime.datetime.fromisoformat(fin.replace("Z", "+00:00"))
        except ValueError:
            return None
        delta_ms = (dt_fin - dt_ini).total_seconds() * 1000.0
        return delta_ms if delta_ms >= 0 else None
    return None


def _reintento(nombre, atributos):
    intentos = _numero_entero(atributos.get("attempt"))
    if intentos is not None and intentos >= 1:
        return intentos > 1
    totales = _numero_entero(atributos.get("total_attempts"))
    if totales is not None and totales >= 1:
        return totales > 1
    if nombre == "claude_code.api_retries_exhausted":
        return True
    return None


def estimar_costo(modelo, tokens_in, tokens_out, tokens_cache=None):
    """Estima el costo en USD según la tabla versionada, o None si falta tarifa o tokens."""
    if not isinstance(modelo, str) or modelo not in TARIFAS_USD_POR_MILLON:
        return None
    t_in = _numero_entero(tokens_in)
    t_out = _numero_entero(tokens_out)
    if t_in is None or t_out is None or t_in < 0 or t_out < 0:
        return None
    t_cache = _numero_entero(tokens_cache)
    if t_cache is None or not 0 <= t_cache <= t_in:
        # Sin un desglose válido, se usa la tarifa de entrada para el total.
        t_cache = 0
    precio_in, precio_cache, precio_out = TARIFAS_USD_POR_MILLON[modelo]
    return ((t_in - t_cache) * precio_in + t_cache * precio_cache + t_out * precio_out) / 1_000_000.0


def uso(linea):
    """Extrae el resumen de uso de una línea del colector, o None si no aplica."""
    if not isinstance(linea, dict):
        return None
    senal = linea.get("senal")
    nombre = _texto(linea.get("nombre")) or ""
    servicio = _texto(linea.get("servicio"))
    recurso = linea.get("recurso") if isinstance(linea.get("recurso"), dict) else {}
    atributos = linea.get("atributos") if isinstance(linea.get("atributos"), dict) else {}
    valor = linea.get("valor")

    agente = _identificar_agente(servicio, nombre, atributos)
    tokens_in = _tokens_entrada(senal, nombre, atributos, valor)
    tokens_cache = _tokens_cache(senal, nombre, atributos, valor)
    if tokens_in is None or (tokens_cache is not None and not 0 <= tokens_cache <= tokens_in):
        tokens_cache = None
    tokens_out = _tokens_salida(senal, nombre, atributos, valor)
    costo = _costo_usd(senal, nombre, atributos, valor)
    if nombre in _EVENTOS_NO_LLM and tokens_in is None and tokens_out is None and costo is None:
        return None

    latencia = _latencia_ms(
        senal, nombre, atributos, valor, linea.get("inicio"), linea.get("fin")
    )
    reintento = _reintento(nombre, atributos)
    if all(item is None for item in (tokens_in, tokens_out, costo, latencia, reintento)):
        return None

    sesion = (
        _texto(atributos.get("session.id"))
        or _texto(atributos.get("conversation.id"))
        or _texto(atributos.get(GEN_AI_CONVERSATION_ID))
        or _texto(atributos.get("ccr.session.id"))
    )
    modelo = (
        _texto(atributos.get("model"))
        or _texto(atributos.get(GEN_AI_RESPONSE_MODEL))
        or _texto(atributos.get(GEN_AI_REQUEST_MODEL))
        or _texto(atributos.get("final_model"))
        or _texto(atributos.get("slug"))
    )
    sesion_turno = _texto(atributos.get("session.id"))
    prompt_turno = _texto(atributos.get("prompt.id"))
    extra = {
        clave: valor_attr
        for clave, valor_attr in (
            ("agente_id", _texto(atributos.get("agent_id"))),
            ("origen", _texto(atributos.get("query_source"))),
            ("workflow_id", _texto(atributos.get("workflow.run_id"))),
            # Un turno es el par session.id + prompt.id: uno solo no lo identifica.
            *(
                (("sesion_id", sesion_turno), ("prompt_id", prompt_turno))
                if sesion_turno and prompt_turno else ()
            ),
            ("nombre_agente", _texto(atributos.get("agent.name"))),
            ("effort", next(
                (t for t in (_texto(atributos.get(k)) for k in ("effort", "reasoning_effort", "model_reasoning_effort")) if t),
                None,
            )),
        )
        if valor_attr
    }
    return {
        **extra,
        "agente": agente,
        "sesion": sesion,
        "terminal": _texto(recurso.get("orca.terminal.handle")) or _texto(atributos.get("orca.terminal.handle")),
        "worktree": _texto(recurso.get("orca.worktree.id")) or _texto(atributos.get("orca.worktree.id")),
        "modelo": modelo,
        "tokens_entrada": tokens_in,
        "tokens_cache": tokens_cache,
        "tokens_salida": tokens_out,
        "costo_usd": costo,
        "latencia_ms": latencia,
        "reintento": reintento,
    }

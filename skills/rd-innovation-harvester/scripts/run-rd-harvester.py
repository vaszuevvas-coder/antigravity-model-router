"""
Autonomous multi-phase R&D Innovation Harvester workflow for `run_workflow`.
Inventories the codebase, runs multi-wave web research across core/MCP/GPU/UI/DX tracks,
verifies every proposal against real files and AGENTS.md Non-Goals, applies the
Skeptical Architect anti-hype filter, saves phase checkpoints, and writes a Russian
engineering report to disk.
"""

import datetime
import errno
import json
import os
import re
import time
import uuid
from pathlib import Path


DEFAULT_TRACKS = [
    {
        "id": "core_routing_economy",
        "title": "Ядро, роутинг и экономия токенов",
        "research_focus": (
            "LLM model routing, prompt cache alignment, context compaction, "
            "adaptive tool pruning, token ROI telemetry, multi-tier orchestration (2025-2026)"
        ),
        "repo_areas": ["core/"],
    },
    {
        "id": "mcp_agent_protocols",
        "title": "Агентные протоколы, хуки и MCP",
        "research_focus": (
            "Model Context Protocol (MCP) 2025-2026 patterns, coding agent hooks, "
            "swarm coordination, deterministic guardrails, subagent handoffs"
        ),
        "repo_areas": ["core/", "hooks/", ".agents/"],
    },
    {
        "id": "local_ram_gpu_indexing",
        "title": "Локальный RAM/GPU-индекс, поиск и эмбеддинги",
        "research_focus": (
            "In-RAM code indexing, hybrid BM25 + vector + RRF retrieval, Ollama local LLM "
            "distillation, AST program slicing, repo graph compression (2025-2026)"
        ),
        "repo_areas": ["core/"],
    },
    {
        "id": "panel_ui_ux",
        "title": "Интерфейс боковой панели и визуальная телеметрия",
        "research_focus": (
            "IDE side-panel UX for AI agent telemetry, dependency graph visualization, "
            "low-noise status HUD, progressive disclosure controls, accessibility"
        ),
        "repo_areas": ["sidecars/panel/"],
    },
    {
        "id": "skills_dx_automation",
        "title": "Скиллы, верификация и DX-автоматизация",
        "research_focus": (
            "Autonomous coding skill evaluation, delta debugging, AST codemods, "
            "CLI-anything harnesses, verification gates and regression automation"
        ),
        "repo_areas": ["skills/", "scripts/"],
    },
]

DEPTH_PROFILES = {
    "deep": {"track_count": 5, "max_ideas_per_track": 6, "wave2_enabled": True, "double_critique": True},
    "balanced": {"track_count": 4, "max_ideas_per_track": 5, "wave2_enabled": False, "double_critique": True},
    "express": {"track_count": 2, "max_ideas_per_track": 3, "wave2_enabled": False, "double_critique": False},
}

SKIP_WALK_DIRS = {
    ".git",
    "node_modules",
    ".cache",
    "tests",
    "dist",
    "build",
    "releases",
    "backups",
    "checkpoints",
    ".shadow",
}


def resolve_depth(raw_depth):
    val = str(raw_depth or "deep").strip().lower()
    return val if val in DEPTH_PROFILES else "deep"


def normalize_repo_areas(raw_areas):
    if isinstance(raw_areas, str):
        areas = [part.strip() for part in raw_areas.split(",") if part.strip()]
    elif isinstance(raw_areas, (list, tuple, set)):
        areas = [str(part).strip() for part in raw_areas if str(part).strip()]
    else:
        areas = []
    return areas or ["core/", "sidecars/panel/", "skills/"]


def normalize_tracks(raw_tracks, track_count):
    if isinstance(raw_tracks, list) and raw_tracks:
        normalized = []
        used_ids = set()
        for idx, item in enumerate(raw_tracks):
            if isinstance(item, dict) and item.get("id") is not None and str(item.get("id")).strip():
                base_id = str(item["id"]).strip()
                track_id = base_id
                if track_id in used_ids:
                    track_id = f"{base_id}_{idx + 1}"
                    extra = 2
                    while track_id in used_ids:
                        track_id = f"{base_id}_{idx + 1}_{extra}"
                        extra += 1
                used_ids.add(track_id)
                normalized.append(
                    {
                        "id": track_id,
                        "title": str(item.get("title") or track_id),
                        "research_focus": str(item.get("research_focus") or item.get("title") or track_id),
                        "repo_areas": normalize_repo_areas(item.get("repo_areas")),
                    }
                )
            elif isinstance(item, str) and item.strip():
                slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", item.strip()).strip("_") or f"track_{idx + 1}"
                track_id = slug
                if track_id in used_ids:
                    track_id = f"{slug}_{idx + 1}"
                    extra = 2
                    while track_id in used_ids:
                        track_id = f"{slug}_{idx + 1}_{extra}"
                        extra += 1
                used_ids.add(track_id)
                normalized.append(
                    {
                        "id": track_id,
                        "title": item.strip(),
                        "research_focus": item.strip(),
                        "repo_areas": ["core/", "sidecars/panel/", "skills/"],
                    }
                )
        if normalized:
            return normalized[: max(1, track_count)]
    return DEFAULT_TRACKS[: max(1, track_count)]


def deduplicate_wave1_ideas(wave1_results, tracks=None):
    all_ideas = []
    seen_ids = set()
    for track_idx, w_res in enumerate(wave1_results or []):
        if not isinstance(w_res, dict) or not isinstance(w_res.get("ideas"), list):
            continue
        raw_track = w_res.get("track")
        if isinstance(raw_track, str) and raw_track.strip():
            track_prefix = raw_track.strip()
        elif isinstance(tracks, list) and track_idx < len(tracks) and isinstance(tracks[track_idx], dict):
            track_prefix = str(tracks[track_idx].get("id") or f"track_{track_idx + 1}").strip() or f"track_{track_idx + 1}"
        else:
            track_prefix = f"track_{track_idx + 1}"
        for idea_idx, item in enumerate(w_res["ideas"]):
            if not isinstance(item, dict):
                continue
            idea = dict(item)
            raw_id = idea.get("id")
            base_id = raw_id.strip() if isinstance(raw_id, str) and raw_id.strip() else f"{track_prefix}-{idea_idx + 1}"
            unique_id = base_id
            if unique_id in seen_ids:
                suffix = 2
                while f"{base_id}_{suffix}" in seen_ids:
                    suffix += 1
                unique_id = f"{base_id}_{suffix}"
            seen_ids.add(unique_id)
            idea["id"] = unique_id
            all_ideas.append(idea)
    return all_ideas


def read_text_utf8(path_obj, max_chars=24000):
    try:
        with open(path_obj, "r", encoding="utf-8", errors="replace") as f:
            return f.read(max_chars)
    except OSError:
        return ""


def extract_non_goals(agents_md_text):
    if not agents_md_text:
        return []
    match = re.search(
        r"^##\s*(?:Отклонённые решения|Non-Goals)[^\n]*\n([\s\S]*?)(?:\n##\s+|\Z)",
        agents_md_text,
        flags=re.MULTILINE | re.IGNORECASE,
    )
    if not match:
        return []
    items = []
    for line in match.group(1).splitlines():
        stripped = line.strip()
        if stripped.startswith("- ") or stripped.startswith("* "):
            items.append(stripped[2:].strip())
    return items


def collect_repo_manifest(root_dir):
    root = Path(root_dir)
    groups = {
        "core": [],
        "sidecars": [],
        "skills": [],
        "scripts": [],
        "hooks": [],
        "agents": [],
        "rules": [],
        "root": [],
    }
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_WALK_DIRS)
        rel_dir = Path(dirpath).relative_to(root).as_posix()
        for fname in sorted(filenames):
            rel_path = fname if rel_dir == "." else f"{rel_dir}/{fname}"
            if rel_path.startswith("core/"):
                groups["core"].append(rel_path)
            elif rel_path.startswith("sidecars/"):
                groups["sidecars"].append(rel_path)
            elif rel_path.startswith("skills/"):
                groups["skills"].append(rel_path)
            elif rel_path.startswith("scripts/"):
                groups["scripts"].append(rel_path)
            elif rel_path.startswith("hooks/"):
                groups["hooks"].append(rel_path)
            elif rel_path.startswith("agents/"):
                groups["agents"].append(rel_path)
            elif rel_path.startswith("rules/") or rel_path.startswith(".agents/"):
                groups["rules"].append(rel_path)
            elif "/" not in rel_path:
                groups["root"].append(rel_path)

    pkg = {}
    pkg_text = read_text_utf8(root / "package.json", max_chars=8000)
    if pkg_text:
        try:
            pkg = json.loads(pkg_text)
        except json.JSONDecodeError:
            pkg = {}

    plugin_meta = {}
    for candidate in ("plugin.json", ".gemini-plugin/plugin.json", "manifest.json"):
        cand_text = read_text_utf8(root / candidate, max_chars=8000)
        if cand_text:
            try:
                plugin_meta = json.loads(cand_text)
                break
            except json.JSONDecodeError:
                pass

    agents_text = read_text_utf8(root / "AGENTS.md", max_chars=24000)
    non_goals = extract_non_goals(agents_text)

    return {
        "repo_name": root.name,
        "name": pkg.get("name") or plugin_meta.get("name") or root.name,
        "version": pkg.get("version") or plugin_meta.get("version") or "unknown",
        "description": pkg.get("description") or plugin_meta.get("description") or "",
        "file_counts": {k: len(v) for k, v in groups.items()},
        "files": {
            "core": groups["core"][:120],
            "sidecars": groups["sidecars"][:120],
            "skills": groups["skills"][:160],
            "scripts": groups["scripts"][:60],
            "hooks": groups["hooks"][:40],
            "agents": groups["agents"][:40],
            "rules": groups["rules"][:40],
            "root": groups["root"][:40],
        },
        "non_goals": non_goals,
    }


def atomic_write_text(path_obj, text):
    target = Path(path_obj)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.parent / f".{target.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        retryable_errnos = {errno.EACCES, errno.EPERM, errno.EBUSY}
        for attempt in range(6):
            try:
                os.replace(tmp_path, target)
                return
            except OSError as exc:
                win_err = getattr(exc, "winerror", None)
                is_retryable = isinstance(exc, PermissionError) or exc.errno in retryable_errnos or win_err in (5, 32)
                if not is_retryable or attempt == 5:
                    raise
                time.sleep(0.05 * (2 ** attempt))
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def save_checkpoint(checkpoint_dir, name, data):
    path_obj = Path(checkpoint_dir) / f"{name}.json"
    atomic_write_text(path_obj, json.dumps(data, ensure_ascii=False, indent=2))
    return str(path_obj)


def write_progressive_report(output_path, md_text):
    atomic_write_text(output_path, md_text)
    return str(output_path)


def resolve_report_paths(target_dir, checkpoint_dir, date_slug, ts_slug, explicit_output_path=None):
    reports_dir = Path(target_dir) / "docs" / "rd-reports"
    if explicit_output_path and str(explicit_output_path).strip():
        final_path = Path(str(explicit_output_path).strip())
    else:
        base_path = reports_dir / f"{date_slug}-rd-innovations.md"
        if not base_path.exists():
            final_path = base_path
        else:
            cand = reports_dir / f"{date_slug}-rd-innovations-{ts_slug}.md"
            if cand.exists():
                cand = reports_dir / f"{date_slug}-rd-innovations-{ts_slug}-{uuid.uuid4().hex[:6]}.md"
            final_path = cand
    draft_path = Path(checkpoint_dir) / "draft-report.md"
    return str(final_path), str(draft_path)


def safe_int(val, default=0):
    try:
        if val is None or isinstance(val, bool):
            return default
        return int(float(val))
    except (TypeError, ValueError):
        return default


def parse_agent_dict(res):
    if isinstance(res, dict):
        return res
    if isinstance(res, str):
        raw = res.strip()
        if raw.startswith("```"):
            raw = re.sub(r"^```(?:json)?\s*", "", raw, flags=re.IGNORECASE)
            raw = re.sub(r"\s*```$", "", raw).strip()
        if raw:
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    return parsed
            except (ValueError, TypeError):
                return None
    return None


def validate_agent_output(data, schema):
    """Validate parsed agent dict against schema required keys and field types."""
    if not isinstance(data, dict):
        return False, f"Expected object, got {type(data).__name__}"
    if not isinstance(schema, dict):
        return True, ""

    def _matches_type(val, expected_type):
        if expected_type == "object":
            return isinstance(val, dict)
        if expected_type == "array":
            return isinstance(val, list)
        if expected_type == "string":
            return isinstance(val, str)
        if expected_type == "integer":
            return isinstance(val, int) and not isinstance(val, bool)
        if expected_type == "number":
            return isinstance(val, (int, float)) and not isinstance(val, bool)
        if expected_type == "boolean":
            return isinstance(val, bool)
        return True

    def _check_object(obj, obj_schema, path):
        required = obj_schema.get("required")
        if isinstance(required, list):
            for req_key in required:
                if req_key not in obj:
                    return False, f"Missing required field '{path}.{req_key}'"
        props = obj_schema.get("properties")
        if isinstance(props, dict):
            for key, prop_schema in props.items():
                if key not in obj or not isinstance(prop_schema, dict):
                    continue
                val = obj[key]
                expected_type = prop_schema.get("type")
                if expected_type and not _matches_type(val, expected_type):
                    return False, f"Field '{path}.{key}' expected {expected_type}, got {type(val).__name__}"
                if expected_type == "string":
                    min_len = prop_schema.get("minLength")
                    if isinstance(min_len, int) and len(val.strip()) < min_len:
                        return False, f"Field '{path}.{key}' must not be empty"
                    if key == "markdown" and isinstance(required, list) and "markdown" in required and not val.strip():
                        return False, f"Field '{path}.{key}' must not be empty"
                elif expected_type == "array":
                    item_schema = prop_schema.get("items")
                    if isinstance(item_schema, dict):
                        item_type = item_schema.get("type")
                        if item_type:
                            for idx, elem in enumerate(val):
                                if not _matches_type(elem, item_type):
                                    return (
                                        False,
                                        f"Field '{path}.{key}[{idx}]' expected {item_type}, got {type(elem).__name__}",
                                    )
                elif expected_type == "object":
                    ok, err = _check_object(val, prop_schema, f"{path}.{key}")
                    if not ok:
                        return False, err
        return True, ""

    return _check_object(data, schema, "$")


async def safe_run_agent(prompt, schema, role, model="inherit", fallback=None):
    last_err = None
    for attempt in range(2):
        attempt_model = "flash" if (attempt == 1 and model == "inherit") else model
        attempt_prompt = (
            prompt
            if attempt == 0
            else (
                f"{prompt}\n\nIMPORTANT: Return ONLY valid JSON matching the required schema via `finish`. "
                "Do NOT defer with `plan_execute_protocol` or `enter_plan_mode`."
            )
        )
        try:
            res = await agent(
                attempt_prompt,
                schema=schema,
                role=role if attempt == 0 else f"{role} (retry)",
                type_name="self",
                workspace="inherit",
                model=attempt_model,
            )
            parsed = parse_agent_dict(res)
            if isinstance(parsed, dict):
                valid, schema_err = validate_agent_output(parsed, schema)
                if valid:
                    return parsed
                last_err = ValueError(f"Schema validation failed: {schema_err}")
                log(f"Warning: agent '{role}' attempt {attempt + 1} failed schema validation: {schema_err}")
            else:
                last_err = ValueError(f"Non-dict agent output ({type(res).__name__})")
                log(f"Warning: agent '{role}' attempt {attempt + 1} returned non-dict ({type(res).__name__})")
        except Exception as exc:
            last_err = exc
            log(f"Warning: agent '{role}' attempt {attempt + 1} failed: {exc}")
    fb = dict(fallback) if isinstance(fallback, dict) else {"error": str(last_err or "agent_failed")}
    fb["_failed"] = True
    fb["_error"] = str(last_err or "agent_failed")
    return fb


def chunk_list(items, parts):
    if not items:
        return []
    n_parts = max(1, min(parts, len(items)))
    buckets = [[] for _ in range(n_parts)]
    for idx, item in enumerate(items):
        buckets[idx % n_parts].append(item)
    return [b for b in buckets if b]


INVENTORY_SCHEMA = {
    "type": "object",
    "required": ["subsystem", "existing_capabilities", "key_files", "pain_points"],
    "properties": {
        "subsystem": {"type": "string"},
        "existing_capabilities": {"type": "array", "items": {"type": "string"}},
        "key_files": {"type": "array", "items": {"type": "string"}},
        "pain_points": {"type": "array", "items": {"type": "string"}},
    },
}

IDEA_ITEM_SCHEMA = {
    "type": "object",
    "required": [
        "id",
        "track",
        "title",
        "problem",
        "proposal",
        "target_files",
        "sources",
        "novelty_1_to_5",
        "effort",
    ],
    "properties": {
        "id": {"type": "string"},
        "track": {"type": "string"},
        "title": {"type": "string"},
        "problem": {"type": "string"},
        "proposal": {"type": "string"},
        "target_files": {"type": "array", "items": {"type": "string"}},
        "sources": {"type": "array", "items": {"type": "string"}},
        "novelty_1_to_5": {"type": "integer"},
        "effort": {"type": "string", "enum": ["S", "M", "L", "XL"]},
    },
}

WAVE1_SCHEMA = {
    "type": "object",
    "required": ["track", "search_queries", "ideas"],
    "properties": {
        "track": {"type": "string"},
        "search_queries": {"type": "array", "items": {"type": "string"}},
        "ideas": {"type": "array", "items": IDEA_ITEM_SCHEMA},
    },
}

WAVE2_SCHEMA = {
    "type": "object",
    "required": ["deepened_ideas", "cross_track_synergies"],
    "properties": {
        "deepened_ideas": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["id", "benchmarks_and_evidence", "edge_cases", "integration_sketch", "sources"],
                "properties": {
                    "id": {"type": "string"},
                    "benchmarks_and_evidence": {"type": "string"},
                    "edge_cases": {"type": "array", "items": {"type": "string"}},
                    "integration_sketch": {"type": "string"},
                    "sources": {"type": "array", "items": {"type": "string"}},
                },
            },
        },
        "cross_track_synergies": {"type": "array", "items": {"type": "string"}},
    },
}

REALITY_CHECK_SCHEMA = {
    "type": "object",
    "required": ["verdicts"],
    "properties": {
        "verdicts": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["id", "verdict", "existing_overlap", "non_goal_conflict", "verified_files", "blast_radius", "evidence"],
                "properties": {
                    "id": {"type": "string"},
                    "verdict": {"type": "string", "enum": ["keep", "merge", "reject"]},
                    "existing_overlap": {"type": "string"},
                    "non_goal_conflict": {"type": "boolean"},
                    "verified_files": {"type": "array", "items": {"type": "string"}},
                    "blast_radius": {"type": "string", "enum": ["low", "medium", "high"]},
                    "evidence": {"type": "string"},
                },
            },
        }
    },
}

SKEPTIC_FILTER_SCHEMA = {
    "type": "object",
    "required": ["accepted", "rejected", "summary_stats"],
    "properties": {
        "accepted": {
            "type": "array",
            "items": {
                "type": "object",
                "required": [
                    "id",
                    "category",
                    "title",
                    "impact",
                    "effort",
                    "risk",
                    "target_files",
                    "pain_solved",
                    "existing_analog_check",
                    "hidden_cost",
                    "counter_argument",
                    "verification_plan",
                    "sources",
                ],
                "properties": {
                    "id": {"type": "string"},
                    "category": {"type": "string", "enum": ["Quick Wins", "Core Architecture", "UI/UX", "Innovative Bets"]},
                    "title": {"type": "string"},
                    "impact": {"type": "string", "enum": ["High", "Medium", "Low"]},
                    "effort": {"type": "string", "enum": ["S", "M", "L", "XL"]},
                    "risk": {"type": "string", "enum": ["Low", "Medium", "High"]},
                    "target_files": {"type": "array", "items": {"type": "string"}},
                    "pain_solved": {"type": "string"},
                    "existing_analog_check": {"type": "string"},
                    "hidden_cost": {"type": "string"},
                    "counter_argument": {"type": "string"},
                    "verification_plan": {"type": "string"},
                    "sources": {"type": "array", "items": {"type": "string"}},
                },
            },
        },
        "rejected": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["id", "title", "reason"],
                "properties": {
                    "id": {"type": "string"},
                    "title": {"type": "string"},
                    "reason": {"type": "string"},
                },
            },
        },
        "summary_stats": {"type": "string"},
    },
}

REPORT_SCHEMA = {
    "type": "object",
    "required": ["markdown", "top_highlights"],
    "properties": {
        "markdown": {"type": "string", "minLength": 1},
        "top_highlights": {"type": "array", "items": {"type": "string"}},
    },
}


# ---------------------------------------------------------------------------
# Initialization
# ---------------------------------------------------------------------------
target_dir = args.get("target_dir") or (WORKSPACES[0] if WORKSPACES else os.getcwd())
depth = resolve_depth(args.get("depth"))
profile = DEPTH_PROFILES[depth]
focus_text = str(args.get("focus") or "").strip()
max_ideas_per_track = max(1, min(10, int(args.get("max_ideas_per_track") or profile["max_ideas_per_track"])))
tracks = normalize_tracks(args.get("tracks"), profile["track_count"])

now_utc = datetime.datetime.now()
date_slug = now_utc.strftime("%Y-%m-%d")
ts_slug = now_utc.strftime("%Y%m%d-%H%M%S")

manifest = collect_repo_manifest(target_dir)
default_ckpt_dir = str(Path.home() / ".cache" / "rd-harvester" / f"{manifest['repo_name']}-{ts_slug}")
checkpoint_dir = str(args.get("checkpoint_dir") or default_ckpt_dir)
output_path, draft_report_path = resolve_report_paths(
    target_dir,
    checkpoint_dir,
    date_slug,
    ts_slug,
    explicit_output_path=args.get("output_path"),
)

save_checkpoint(checkpoint_dir, "phase0_manifest", manifest)
log(
    f"R&D Harvester started | repo={manifest['name']} v{manifest['version']} | "
    f"depth={depth} | tracks={len(tracks)} | focus={focus_text or 'all'}"
)
log(f"Checkpoints: {checkpoint_dir} | Draft: {draft_report_path} | Report target: {output_path}")

write_progressive_report(
    draft_report_path,
    f"# R&D-отчёт (черновик в процессе генерации)\n\n"
    f"- Дата: {date_slug}\n"
    f"- Режим: `{depth}`\n"
    f"- Проект: `{manifest['name']}` (`v{manifest['version']}`)\n"
    f"- Фокус: {focus_text or 'полный обзор'}\n\n"
    f"Статус: выполняется Фаза 1 (инвентаризация репозитория)...\n",
)


# ---------------------------------------------------------------------------
# Phase 1: Repo Inventory
# ---------------------------------------------------------------------------
phase("Phase 1: Repo Inventory")

INVENTORY_TARGETS = [
    {
        "subsystem": "core_and_hooks",
        "label": "Core router, RAM/GPU MCP, hooks",
        "files": manifest["files"]["core"][:80],
        "extra": manifest["files"]["hooks"][:20] + manifest["files"]["agents"][:20] + manifest["files"]["rules"][:20] + manifest["files"]["root"][:20],
    },
    {
        "subsystem": "sidecars_panel_ui",
        "label": "Sidecar panel server & UI",
        "files": manifest["files"]["sidecars"][:80],
        "extra": [],
    },
    {
        "subsystem": "skills_and_automation",
        "label": "Skills, scripts & verification",
        "files": [f for f in manifest["files"]["skills"] if f.endswith("SKILL.md") or f.endswith(".mjs") or f.endswith(".py")][:80],
        "extra": manifest["files"]["scripts"][:40],
    },
]


def build_inventory_prompt(item):
    files_list = "\n".join(f"- {p}" for p in (item["files"] + item["extra"])[:90])
    return f"""STRICTLY READ-ONLY INVENTORY TASK in `{target_dir}`.
Do NOT edit any files, do NOT run mutating commands, do NOT call `ask_question`.

Inventory subsystem `{item['subsystem']}` ({item['label']}).
Representative files:
{files_list}

Use `ram_search` / `ram_slice` / `read_file` selectively (do NOT read huge files in full) to produce a crisp capability map:
1. `existing_capabilities`: 6-12 concrete capabilities already implemented (so later phases NEVER propose duplicates).
2. `key_files`: exact relative paths of the main entrypoints/modules.
3. `pain_points`: 3-6 real gaps, UX rough edges, or scalability bottlenecks observed in code/comments.

Return JSON matching schema via `finish`."""


inventory_results = await parallel(
    INVENTORY_TARGETS,
    lambda item: safe_run_agent(
        build_inventory_prompt(item),
        schema=INVENTORY_SCHEMA,
        role=f"Inventory {item['subsystem']}",
        model="flash_lite",
        fallback={"subsystem": item["subsystem"], "existing_capabilities": [], "key_files": [], "pain_points": []},
    ),
)

save_checkpoint(checkpoint_dir, "phase1_inventory", inventory_results)
log(f"Phase 1 complete: inventoried {len(inventory_results)} subsystems")


# ---------------------------------------------------------------------------
# Phase 2: Web Research Wave 1
# ---------------------------------------------------------------------------
phase("Phase 2: Web Research Wave 1")

inventory_compact = json.dumps(inventory_results, ensure_ascii=False)[:12000]
non_goals_compact = "\n".join(f"- {ng}" for ng in manifest["non_goals"]) or "- (none listed)"


def build_wave1_prompt(track):
    focus_clause = f"\nUser special focus: {focus_text}" if focus_text else ""
    return f"""STRICTLY READ-ONLY R&D WEB RESEARCH (Wave 1) for `{manifest['name']}` v{manifest['version']} in `{target_dir}`.
Do NOT edit any files, do NOT run mutating commands, do NOT call `ask_question`.

Track ID: `{track['id']}` — {track['title']}
Research focus: {track['research_focus']}
Target repo areas: {', '.join(track['repo_areas'])}{focus_clause}

Existing capabilities (DO NOT re-invent what already exists):
{inventory_compact}

AGENTS.md Non-Goals (STRICTLY FORBIDDEN to propose):
{non_goals_compact}

Real repo files sample:
{json.dumps(manifest['files'], ensure_ascii=False)[:6000]}

Task:
1. Run 2-4 targeted `search_web` queries for current 2025-2026 techniques, papers, OSS patterns, or UX practices relevant to this track.
2. Verify against the repo sample/RAM tools that each idea is genuinely missing and fits the architecture.
3. Propose up to {max_ideas_per_track} high-signal ideas. Use IDs `{track['id']}-1`, `{track['id']}-2`, etc.
4. Every `target_files` entry MUST name real existing files (or exact proposed new file paths inside `core/`, `sidecars/panel/`, `skills/`).
5. Include concrete `sources` (URLs/titles found via `search_web`).

Return JSON via `finish`."""


wave1_results = await parallel(
    tracks,
    lambda tr: safe_run_agent(
        build_wave1_prompt(tr),
        schema=WAVE1_SCHEMA,
        role=f"Wave1 {tr['id']}",
        model="flash",
        fallback={"track": tr["id"], "search_queries": [], "ideas": []},
    ),
)

all_ideas = deduplicate_wave1_ideas(wave1_results, tracks)

save_checkpoint(checkpoint_dir, "phase2_wave1", {"tracks": wave1_results, "total_ideas": len(all_ideas)})
log(f"Phase 2 complete: collected {len(all_ideas)} raw ideas across {len(tracks)} tracks")

write_progressive_report(
    draft_report_path,
    f"# R&D-отчёт (черновик после Фазы 2)\n\n"
    f"- Собрано первичных идей: **{len(all_ideas)}**\n"
    f"- Треки: {', '.join(t['id'] for t in tracks)}\n\n"
    f"Следующий шаг: {'углублённый веб-поиск (Волна 2)' if profile['wave2_enabled'] else 'проверка по коду и критика'}.\n",
)


# ---------------------------------------------------------------------------
# Phase 3: Deep-Dive Wave 2 (only in `deep` mode)
# ---------------------------------------------------------------------------
wave2_results = []
if profile["wave2_enabled"] and all_ideas:
    phase("Phase 3: Deep-Dive Wave 2")
    sorted_ideas = sorted(
        all_ideas,
        key=lambda x: safe_int(x.get("novelty_1_to_5"), 0),
        reverse=True,
    )
    top_candidates = sorted_ideas[: min(15, len(sorted_ideas))]
    wave2_buckets = chunk_list(top_candidates, 3)

    def build_wave2_prompt(bucket_idx, bucket):
        return f"""STRICTLY READ-ONLY DEEP-DIVE WEB RESEARCH (Wave 2, batch {bucket_idx + 1}) for `{manifest['name']}` in `{target_dir}`.
Do NOT edit any files, do NOT run mutating commands, do NOT call `ask_question`.

Top candidate ideas from Wave 1:
{json.dumps(bucket, ensure_ascii=False)}

Task:
For each idea ID:
1. Run additional `search_web` queries to find concrete implementation details, benchmarks, failure modes, or edge cases (Windows/Node.js ESM/Ollama/MCP specifics).
2. Sketch exact integration hooks without inventing fake modules.
3. Note any cross-track synergies between these ideas and other parts of the plugin.

Return JSON matching schema via `finish`."""

    wave2_results = await parallel(
        list(enumerate(wave2_buckets)),
        lambda pair: safe_run_agent(
            build_wave2_prompt(pair[0], pair[1]),
            schema=WAVE2_SCHEMA,
            role=f"Wave2 DeepDive #{pair[0] + 1}",
            model="flash",
            fallback={"deepened_ideas": [], "cross_track_synergies": []},
        ),
    )
    save_checkpoint(checkpoint_dir, "phase3_wave2", wave2_results)
    log(
        f"Phase 3 complete: deepened "
        f"{sum(len(r['deepened_ideas']) for r in wave2_results if isinstance(r, dict) and isinstance(r.get('deepened_ideas'), list))} ideas"
    )


# ---------------------------------------------------------------------------
# Phase 4: Double Critique & Codebase Verification
# ---------------------------------------------------------------------------
phase("Phase 4: Codebase Verification & Skeptical Critique")

reality_parts = 2 if len(all_ideas) > 4 and depth != "express" else 1
idea_chunks = chunk_list(all_ideas, reality_parts)
wave2_compact = json.dumps(wave2_results, ensure_ascii=False)[:10000] if wave2_results else "[]"


def build_reality_prompt(idx, chunk):
    return f"""STRICTLY READ-ONLY CODEBASE REALITY CHECK (batch {idx + 1}) in `{target_dir}`.
Do NOT edit any files, do NOT run mutating commands, do NOT call `ask_question`.

Candidate ideas to verify against REAL repository files:
{json.dumps(chunk, ensure_ascii=False)}

Wave 2 deep-dive notes:
{wave2_compact}

AGENTS.md Non-Goals:
{non_goals_compact}

For EACH idea ID:
1. Search the codebase using `ram_search` / `ram_slice` / `read_file` to verify whether a working equivalent ALREADY exists in `core/`, `sidecars/panel/`, or `skills/`.
2. Verify whether proposed `target_files` actually exist and whether the proposal violates any `Non-Goal`.
3. Set `verdict`: `"reject"` if duplicate, Non-Goal violation, or impossible without breaking invariants; `"merge"` if it should fold into an existing module/idea; `"keep"` only if genuinely new and grounded.
4. Cite exact file paths and symbol names in `evidence`.

Return JSON via `finish`."""


def partition_reality_check_ideas(all_ideas, reality_results, double_critique=True):
    """Fail-closed partitioning of Phase 4A RealityCheck verdicts."""
    def _is_non_goal_conflict(val):
        return (val is True) or (isinstance(val, str) and val.strip().lower() == "true")

    def _normalize_verdict(val):
        return val.strip().lower() if isinstance(val, str) else ""

    def _is_blocking_verdict(item):
        return _normalize_verdict(item.get("verdict")) not in ("keep", "merge") or _is_non_goal_conflict(item.get("non_goal_conflict"))

    verdict_map = {}
    failed_chunks = 0
    for rr in reality_results or []:
        if not isinstance(rr, dict) or rr.get("_failed"):
            failed_chunks += 1
            continue
        verdicts = rr.get("verdicts")
        if not isinstance(verdicts, list):
            failed_chunks += 1
            continue
        for v in verdicts:
            if not isinstance(v, dict):
                continue
            raw_vid = v.get("id")
            if not isinstance(raw_vid, str) or not raw_vid.strip():
                continue
            vid = raw_vid.strip()
            existing = verdict_map.get(vid)
            # Fail-closed precedence: never let a later verdict overwrite an earlier reject/invalid/conflict verdict
            if existing is None or (not _is_blocking_verdict(existing) and _is_blocking_verdict(v)):
                verdict_map[vid] = v

    surviving_ideas = []
    pre_rejected = []
    unverified_ids = []
    for idea in all_ideas or []:
        if not isinstance(idea, dict):
            continue
        raw_iid = idea.get("id")
        if isinstance(raw_iid, str) and raw_iid.strip():
            iid = raw_iid.strip()
            v = verdict_map.get(iid)
        else:
            iid = raw_iid
            v = None
        if v is None:
            unverified_ids.append(iid)
            if not double_critique:
                pre_rejected.append({
                    "id": iid,
                    "title": idea.get("title", ""),
                    "reason": "Unverified: Phase 4A RealityCheck failed or omitted verdict (excluded in express mode)",
                    "reality_check_failed": True,
                })
            else:
                enriched = dict(idea)
                enriched["reality_check_failed"] = True
                surviving_ideas.append(enriched)
            continue

        norm_verdict = _normalize_verdict(v.get("verdict"))
        has_conflict = _is_non_goal_conflict(v.get("non_goal_conflict"))
        if norm_verdict == "reject" or has_conflict:
            pre_rejected.append({
                "id": iid,
                "title": idea.get("title", ""),
                "reason": v.get("evidence") or "Rejected in Reality Check",
            })
        elif norm_verdict in ("keep", "merge"):
            enriched = dict(idea)
            normalized_v = dict(v)
            normalized_v["verdict"] = norm_verdict
            normalized_v["non_goal_conflict"] = False
            enriched["reality_check"] = normalized_v
            enriched["reality_check_failed"] = False
            surviving_ideas.append(enriched)
        else:
            unverified_ids.append(iid)
            pre_rejected.append({
                "id": iid,
                "title": idea.get("title", ""),
                "reason": (
                    f"Invalid RealityCheck verdict ({v.get('verdict')!r}): "
                    f"{v.get('evidence') or 'fail-closed rejection'}"
                ),
                "reality_check_failed": True,
            })

    return surviving_ideas, pre_rejected, {
        "failed_chunks": failed_chunks,
        "unverified_ids": unverified_ids,
    }


reality_results = await parallel(
    list(enumerate(idea_chunks)),
    lambda pair: safe_run_agent(
        build_reality_prompt(pair[0], pair[1]),
        schema=REALITY_CHECK_SCHEMA,
        role=f"RealityCheck #{pair[0] + 1}",
        model="inherit",
        fallback={"verdicts": [], "_failed": True},
    ),
)

surviving_ideas, pre_rejected, reality_meta = partition_reality_check_ideas(
    all_ideas,
    reality_results,
    double_critique=profile["double_critique"],
)

log(
    f"Phase 4A complete: {len(surviving_ideas)} survived reality check, "
    f"{len(pre_rejected)} rejected (failed_chunks={reality_meta['failed_chunks']}, "
    f"unverified={len(reality_meta['unverified_ids'])})"
)

if profile["double_critique"] and surviving_ideas:
    skeptic_prompt = f"""STRICTLY READ-ONLY SKEPTICAL ARCHITECT CRITIQUE in `{target_dir}`.
Do NOT edit any files, do NOT run mutating commands, do NOT call `ask_question`.

Apply the `AGENTS.md` Skeptical Architect anti-hype filter to these surviving ideas:
{json.dumps(surviving_ideas, ensure_ascii=False)}

Wave 2 evidence & synergies:
{wave2_compact}

Pre-rejected count: {len(pre_rejected)}

Rules:
1. Ruthlessly cut 50-75% of weak, over-engineered, high-maintenance, or marginal-ROI ideas into `rejected`. Any item with `reality_check_failed: true` MUST be verified against real files or rejected.
2. For every `accepted` idea, answer ALL 4 Skeptical Architect questions factually:
   - `pain_solved`: real concrete bottleneck in this repo;
   - `existing_analog_check`: why existing `core/`/`skills/` modules don't already cover it;
   - `hidden_cost`: VRAM, latency, token overhead, Windows/ESM maintenance cost;
   - `counter_argument`: strongest honest argument NOT to build this.
3. Assign each accepted idea to one of: `"Quick Wins"`, `"Core Architecture"`, `"UI/UX"`, `"Innovative Bets"`.
4. Include concrete `verification_plan` (tests/commands) and `sources`.

Return JSON via `finish`."""

    verified_for_fallback = [it for it in surviving_ideas if not it.get("reality_check_failed")]
    fallback_rejected = [
        {
            "id": it.get("id", ""),
            "title": it.get("title", ""),
            "reason": "Unverified: Phase 4A RealityCheck failed and Phase 4B critique fell back",
        }
        for it in surviving_ideas
        if it.get("reality_check_failed")
    ]
    fallback_accepted = [
        {
            "id": it.get("id", ""),
            "category": "Core Architecture",
            "title": it.get("title", ""),
            "impact": "Medium",
            "effort": it.get("effort", "M"),
            "risk": "Medium",
            "target_files": it.get("target_files") if isinstance(it.get("target_files"), list) else [],
            "pain_solved": it.get("problem", ""),
            "existing_analog_check": (it.get("reality_check") or {}).get("existing_overlap", "Checked") if isinstance(it.get("reality_check"), dict) else "Checked",
            "hidden_cost": "Requires verification during implementation",
            "counter_argument": "Phase 4B critique fallback — uncritiqued surviving idea",
            "verification_plan": "Run targeted unit tests + node install.js",
            "sources": it.get("sources") if isinstance(it.get("sources"), list) else [],
        }
        for it in verified_for_fallback
    ]
    critique_res = await safe_run_agent(
        skeptic_prompt,
        schema=SKEPTIC_FILTER_SCHEMA,
        role="Skeptical Architect Filter",
        model="inherit",
        fallback={"accepted": fallback_accepted, "rejected": fallback_rejected, "summary_stats": "Critique fallback (kept verified surviving ideas only)"},
    )
else:
    critique_res = {
        "accepted": [
            {
                "id": it.get("id", ""),
                "category": "Core Architecture",
                "title": it.get("title", ""),
                "impact": "Medium",
                "effort": it.get("effort", "M"),
                "risk": "Medium",
                "target_files": it.get("target_files") if isinstance(it.get("target_files"), list) else [],
                "pain_solved": it.get("problem", ""),
                "existing_analog_check": (it.get("reality_check") or {}).get("existing_overlap", "Checked") if isinstance(it.get("reality_check"), dict) else "Checked",
                "hidden_cost": "Requires verification during implementation",
                "counter_argument": "Needs full double-critique pass in balanced/deep mode",
                "verification_plan": "Run targeted unit tests + node install.js",
                "sources": it.get("sources") if isinstance(it.get("sources"), list) else [],
            }
            for it in surviving_ideas
        ],
        "rejected": [],
        "summary_stats": f"Express pass: {len(surviving_ideas)} kept without Phase 4B filter",
    }

raw_rejected = critique_res.get("rejected") if isinstance(critique_res, dict) else []
raw_accepted = critique_res.get("accepted") if isinstance(critique_res, dict) else []
all_rejected = pre_rejected + (list(raw_rejected) if isinstance(raw_rejected, list) else [])
critique_bundle = {
    "reality_checks": reality_results,
    "accepted": list(raw_accepted) if isinstance(raw_accepted, list) else [],
    "rejected": all_rejected,
    "summary_stats": str(critique_res.get("summary_stats", "")) if isinstance(critique_res, dict) else "",
}
save_checkpoint(checkpoint_dir, "phase4_critique", critique_bundle)
log(f"Phase 4B complete: {len(critique_bundle['accepted'])} accepted, {len(all_rejected)} rejected total")


# ---------------------------------------------------------------------------
# Phase 5: Final Report Synthesis
# ---------------------------------------------------------------------------
phase("Phase 5: Final Report Synthesis")

report_prompt = f"""STRICTLY READ-ONLY REPORT SYNTHESIS TASK.
Do NOT edit any source files, do NOT run mutating commands, do NOT call `ask_question`.
Write the final comprehensive R&D document in clean, technical Russian Markdown.

Metadata:
- Date: {date_slug}
- Project: {manifest['name']} v{manifest['version']}
- Depth profile: {depth}
- User focus: {focus_text or 'полный обзор всех подсистем'}
- Raw ideas collected: {len(all_ideas)}
- Accepted after double critique: {len(critique_bundle['accepted'])}
- Rejected total: {len(all_rejected)}
- Output path (the script will save your markdown here): {output_path}

Phase 1 Capability Map:
{json.dumps(inventory_results, ensure_ascii=False)[:9000]}

Wave 2 Synergies & Deep-Dive:
{wave2_compact[:7000]}

Accepted Ideas (Shortlist):
{json.dumps(critique_bundle['accepted'], ensure_ascii=False)}

Rejected Ideas Registry:
{json.dumps(all_rejected, ensure_ascii=False)[:8000]}

Required Markdown structure:
1. `# R&D-отчёт: Инновации и улучшения для {manifest['name']} ({date_slug})`
2. `## 1. Сводка прогона` (режим, фокус, воронка отбора: собрано -> проверено по коду -> принято -> отсеяно).
3. `## 2. Текущая карта возможностей (из Фазы 1)` (кратко по подсистемам, без воды).
4. `## 3. Сводная матрица приоритетов` (Markdown-таблица: ID | Категория | Идея | Эффект | Объём | Риск | Ключевые файлы).
5. `## 4. Детальные инженерные карточки принятых идей`, сгруппированные по 4 разделам:
   - `### Quick Wins`
   - `### Core Architecture`
   - `### UI/UX`
   - `### Innovative Bets`
   Для каждой идеи: проблема, решение, точные файлы и узлы интеграции, ответы на 4 вопроса скептичного архитектора (боль / аналог / скрытая цена / аргумент против), как проверить, ссылки на источники.
6. `## 5. Отсеянные идеи и причины отказа` (таблица или список ID + причина, чтобы не тратить время повторно).

Return JSON with `markdown` (full Russian Markdown document) and `top_highlights` (3-5 concise bullets) via `finish`."""

fallback_report_md = (
    f"# R&D-отчёт ({date_slug})\n\n"
    f"Синтез завершился с fallback. Принятых идей: {len(critique_bundle['accepted'])}.\n\n"
    f"```json\n{json.dumps(critique_bundle['accepted'], ensure_ascii=False, indent=2)}\n```\n"
)

final_res = await safe_run_agent(
    report_prompt,
    schema=REPORT_SCHEMA,
    role="Synthesize R&D Report",
    model="inherit",
    fallback={
        "markdown": fallback_report_md,
        "top_highlights": [f"Принято идей: {len(critique_bundle['accepted'])}"],
    },
)

final_md = str((final_res.get("markdown") if isinstance(final_res, dict) else "") or "").strip()
if not final_md:
    final_md = fallback_report_md.strip()

raw_highlights = final_res.get("top_highlights") if isinstance(final_res, dict) else []
top_highlights = list(raw_highlights) if isinstance(raw_highlights, list) else []

write_progressive_report(output_path, final_md + "\n")
save_checkpoint(
    checkpoint_dir,
    "phase5_summary",
    {
        "output_path": output_path,
        "checkpoint_dir": checkpoint_dir,
        "raw_ideas": len(all_ideas),
        "accepted": len(critique_bundle["accepted"]),
        "rejected": len(all_rejected),
        "top_highlights": top_highlights,
    },
)

log(f"R&D report saved to: {output_path}")
for h in top_highlights:
    log(f"Highlight: {h}")

print(
    json.dumps(
        {
            "status": "ok",
            "depth": depth,
            "output_path": output_path,
            "checkpoint_dir": checkpoint_dir,
            "raw_ideas": len(all_ideas),
            "accepted": len(critique_bundle["accepted"]),
            "rejected": len(all_rejected),
            "top_highlights": top_highlights,
        },
        ensure_ascii=False,
        indent=2,
    )
)

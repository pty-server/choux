#!/usr/bin/env python3
"""Route Codex permission requests through Choux when Ptys is available."""

import json
import math
import os
import re
import subprocess
import sys
import time
from typing import Any


DEFAULT_TIMEOUT_SECONDS = 60
SUBPROCESS_GRACE_SECONDS = 2
MAX_BLOCK_LENGTH = 4_000
MAX_FIELD_LENGTH = 500
MAX_DIFF_LENGTH = 24_000
MIN_DIFF_LENGTH = 1_000
MAX_EVENT_BYTES = 60_000
MAX_IDENTIFIER_LENGTH = 512
MAX_NAME_LENGTH = 200
MAX_NAMES_BYTES = 4_000
NOTICE_BYTES = 9_000
DELETE_TITLE = "Delete a file"
NOT_SHOWN_TITLE = "Not shown"
INCOMPLETE = " Not everything is shown"
TRUNCATED = "\n\n[truncated]"

# Codex sends the canonical payload name, not the matcher alias: `apply_patch` rather
# than Write/Edit, `spawn_agent` rather than Agent.
FIELD_LABELS = (
    ("command", "Command"),
    ("path", "Path"),
    ("file_path", "File"),
    ("url", "URL"),
    ("query", "Query"),
    ("pattern", "Pattern"),
    ("task_name", "Task"),
    ("objective", "Objective"),
    ("description", "Description"),
    ("message", "Message"),
)


def normal_flow() -> None:
    """Leave stdout empty so Codex uses its usual approval prompt."""
    raise SystemExit(0)


def timeout_seconds() -> int:
    """Raising this past the Codex hook timeout only makes Codex give up first, so
    the hook configuration has to grow with it."""
    try:
        configured = int(os.environ.get("CHOUX_QUESTION_TIMEOUT_SECONDS", ""))
    except ValueError:
        return DEFAULT_TIMEOUT_SECONDS
    return configured if configured > 0 else DEFAULT_TIMEOUT_SECONDS


def tmux_endpoint() -> str | None:
    if not os.environ.get("TMUX"):
        return None
    try:
        output = subprocess.run(
            ["tmux", "show-environment", "PTYS_EVENT_ENDPOINT"],
            check=False, capture_output=True, text=True, timeout=2,
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    return output.split("=", 1)[1] if output.startswith("PTYS_EVENT_ENDPOINT=") else None


def endpoint_candidates() -> list[str]:
    """A tmux pane outlives the server that spawned it, so the inherited endpoint
    can point at a dead URL. Tmux tracks the live value - prefer it inside tmux."""
    ordered = [tmux_endpoint(), os.environ.get("PTYS_EVENT_ENDPOINT")]
    return list(dict.fromkeys(value for value in ordered if value))


def as_text(value: Any) -> str:
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True)
    except (TypeError, ValueError):
        return repr(value)


def clipped(value: str, limit: int = MAX_BLOCK_LENGTH) -> str:
    if len(value) <= limit:
        return value
    return f"{value[:limit]}{TRUNCATED}"


def cut_badges(limit: int, *texts: str) -> list[str]:
    missing = sum(max(0, len(text) - limit) for text in texts)
    return [f"{missing:,} characters not shown"] if missing else []


def json_bytes(value: Any) -> int:
    return len(json.dumps(value, ensure_ascii=False).encode("utf-8", "surrogatepass"))


def allow_option() -> dict[str, Any]:
    return {"id": "allow", "label": "Allow"}


def deny_option() -> dict[str, Any]:
    return {"id": "deny", "label": "Deny", "description": "A note becomes the reason Codex is given"}


def question(title: str, message: str, blocks: list[dict[str, Any]]) -> dict[str, Any]:
    """Codex accepts only a one-shot allow or deny from this hook, so no persistent
    "don't ask again" option may be offered here."""
    return {
        "type": "choux.question",
        "data": {
            "title": title,
            "message": message,
            "options": [allow_option(), deny_option()],
            "notes": True,
            **({"blocks": blocks} if blocks else {}),
        },
    }


def command_block(command: str, badges: list[str]) -> dict[str, Any]:
    shown = [*badges, *cut_badges(MAX_BLOCK_LENGTH, command)]
    return {"kind": "command", "command": clipped(command), **({"badges": shown} if shown else {})}


def command_question(command: str, tool_input: dict[str, Any]) -> dict[str, Any]:
    """Codex reports the turn's `cwd`, which need not be the command's effective
    workdir, so the block carries no working directory."""
    asked = question("Run a command", "Codex wants to run a command.", [command_block(command, [])])
    return with_blocks(asked, argument_blocks(without_command(tool_input)))


def patch_sections(patch: str) -> tuple[list[dict[str, Any]], list[str]]:
    """Split Codex's apply_patch envelope into file sections, and the text outside of
    them, without applying it."""
    headers = (
        ("*** Update File: ", "update"),
        ("*** Add File: ", "add"),
        ("*** Delete File: ", "delete"),
    )
    sections: list[dict[str, Any]] = []
    outside: list[str] = []
    current: dict[str, Any] | None = None
    for line in (raw.removesuffix("\r") for raw in patch.split("\n")):
        updating = current is not None and current["action"] == "update"
        marker = line.rstrip() if updating else line.strip()
        matched = next(((prefix, action) for prefix, action in headers if marker.startswith(prefix)), None)
        if matched is not None:
            if current is not None:
                sections.append(current)
            prefix, action = matched
            current = {"action": action, "path": marker[len(prefix):].strip(), "lines": []}
        elif current is not None and marker.startswith("*** Move to: "):
            current["move_to"] = marker.removeprefix("*** Move to: ").strip()
        elif current is not None and marker == "*** End Patch":
            sections.append(current)
            current = None
        elif current is not None and marker == "*** End of File":
            continue
        elif current is not None:
            current["lines"].append(line)
        elif marker and marker not in ("*** Begin Patch", "*** End Patch"):
            outside.append(marker)
    if current is not None:
        sections.append(current)
    return sections, outside


def diff_sides(lines: list[str], action: str) -> tuple[str, str]:
    before: list[str] = []
    after: list[str] = []
    follows_change = False
    for line in lines:
        starts_hunk = line.startswith("@@")
        if starts_hunk:
            location = [line] if line.strip("@ ") else []
            heading = [*(["⋯"] if follows_change else []), *location]
            before.extend(heading)
            after.extend(heading)
        elif line.startswith("+"):
            after.append(line[1:])
        elif line.startswith("-"):
            before.append(line[1:])
        elif line.startswith(" "):
            before.append(line[1:])
            after.append(line[1:])
        elif action == "add":
            after.append(line)
        elif action == "delete":
            before.append(line)
        else:
            before.append(line)
            after.append(line)
        follows_change = not starts_hunk
    return "\n".join(before), "\n".join(after)


def file_fields(title: str, path: str, label: str | None = None, value: str = "") -> dict[str, Any]:
    fields = [{"label": "File", "value": path}]
    if label is not None:
        fields.append({"label": label, "value": value})
    return {"kind": "fields", "title": title, "fields": fields}


def section_blocks(section: dict[str, Any]) -> list[dict[str, Any]]:
    path = section.get("move_to") or section["path"]
    moved = f"moved from {section['path']}" if section.get("move_to") else None
    named = path if moved is None else f"{path} ({moved})"
    before, after = diff_sides(section["lines"], section["action"])
    blocks = [file_fields(DELETE_TITLE, section["path"])] if section["action"] == "delete" else []
    if before or after:
        block: dict[str, Any] = {"kind": "diff", "path": path, "before": before, "after": after}
        if moved is not None:
            block["badges"] = [moved]
        blocks.append(block)
    elif section["action"] == "add":
        blocks.append(file_fields("Write a file", named, "Content", "One blank line" if section["lines"] else "Empty"))
    elif section["action"] == "update":
        blocks.append(file_fields("Change a file", named, "Change", "Only blank lines" if section["lines"] else "None listed"))
    return blocks


def is_deletion(block: dict[str, Any]) -> bool:
    return block.get("title") == DELETE_TITLE


def file_name(block: dict[str, Any]) -> str:
    path = block["path"] if block["kind"] == "diff" else block["fields"][0]["value"]
    moved = [badge for badge in block.get("badges", []) if badge.startswith("moved from ")]
    return abbreviated(f"{path} ({moved[0]})" if moved else path)


def argument_name(key: str) -> str:
    return abbreviated(key if key.strip() and key.isprintable() else json.dumps(key))


def abbreviated(name: str) -> str:
    if len(name) <= MAX_NAME_LENGTH:
        return name
    return f"{name[:MAX_NAME_LENGTH // 2]}⋯{name[-(MAX_NAME_LENGTH // 2):]}"


def listed_names(names: list[str], noun: str = "file") -> str:
    listed: list[str] = []
    available = MAX_NAMES_BYTES
    for name in names:
        available -= json_bytes(name)
        if available < 0:
            break
        listed.append(name)
    unnamed = len(names) - len(listed)
    if unnamed:
        listed.append(f"{unnamed} more {noun if unnamed == 1 else f'{noun}s'}, too many to name")
    return "\n".join(listed)


def omitted_block(omitted: list[dict[str, Any]]) -> dict[str, Any]:
    groups = (
        ("Deleted files", [file_name(block) for block in omitted if is_deletion(block)]),
        ("Added or changed files", [file_name(block) for block in omitted if not is_deletion(block)]),
    )
    return {
        "kind": "fields",
        "title": NOT_SHOWN_TITLE,
        "fields": [{"label": label, "value": listed_names(names)} for label, names in groups if names],
    }


def blocks_that_fit(blocks: list[dict[str, Any]], available: int) -> list[dict[str, Any]]:
    kept: set[int] = set()
    for index in sorted(range(len(blocks)), key=lambda position: not is_deletion(blocks[position])):
        needed = json_bytes(blocks[index]) + len(", ")
        if needed <= available:
            available -= needed
            kept.add(index)
    omitted = [block for index, block in enumerate(blocks) if index not in kept]
    return [*(blocks[index] for index in sorted(kept)), omitted_block(omitted)]


def incomplete_notice(total: int, omitted: int, cut: int) -> str:
    changes = f"of {total} file {'change' if total == 1 else 'changes'}"
    counts = []
    if omitted:
        counts.append(f"{omitted} {changes} {'is' if omitted == 1 else 'are'} left out")
    if cut:
        counts.append(f"{cut} {'' if omitted else f'{changes} '}{'is' if cut == 1 else 'are'} cut short")
    return f"{INCOMPLETE}: {', '.join(counts)}." if counts else ""


def fitted(prepared: dict[str, Any], max_bytes: int) -> dict[str, Any]:
    data = prepared["data"]
    blocks = data["blocks"]
    if any(block["kind"] == "command" for block in blocks):
        return prepared
    diffs = [(block, block["before"], block["after"], block.get("badges", [])) for block in blocks if block["kind"] == "diff"]
    limit = MAX_DIFF_LENGTH
    while True:
        for block, before, after, badges in diffs:
            block["before"] = clipped(before, limit)
            block["after"] = clipped(after, limit)
            shown = [*badges, *cut_badges(limit, before, after)]
            if shown:
                block["badges"] = shown
        if limit <= MIN_DIFF_LENGTH or json_bytes(prepared) <= max_bytes:
            break
        limit //= 2
    shortened = {id(block) for block, before, after, _ in diffs if cut_badges(limit, before, after)}
    kept = blocks
    if json_bytes(prepared) > max_bytes:
        overhead = json_bytes({**prepared, "data": {**data, "blocks": []}})
        data["blocks"] = blocks_that_fit(blocks, max_bytes - overhead - NOTICE_BYTES)
        kept = data["blocks"][:-1]
    cut = sum(id(block) in shortened for block in kept)
    data["message"] += incomplete_notice(len(blocks), len(blocks) - len(kept), cut)
    return prepared


def patch_question(patch: str, tool_input: dict[str, Any], origin: dict[str, Any]) -> dict[str, Any]:
    sections, outside = patch_sections(patch)
    changes = [block for section in sections for block in section_blocks(section)]
    text_outside = clipped("\n".join(outside), MAX_FIELD_LENGTH) if changes else ""
    details = [{"kind": "fields", "fields": [{"label": "Outside the file changes", "value": text_outside}]}] if text_outside else []
    details.extend(argument_blocks(without_command(tool_input)))
    built = question("Apply a patch", "Codex wants to change files.", changes or [command_block(patch, ["patch"])])
    built["data"]["origin"] = origin
    return with_blocks(fitted(built, MAX_EVENT_BYTES - json_bytes(details) - len(INCOMPLETE)), details)


def listed_arguments(tool_input: dict[str, Any]) -> dict[str, str]:
    return {key: label for key, label in FIELD_LABELS if isinstance(tool_input.get(key), str) and tool_input[key].strip()}


def without_command(tool_input: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in tool_input.items() if key != "command"}


def argument_blocks(tool_input: dict[str, Any]) -> list[dict[str, Any]]:
    listed = listed_arguments(tool_input)
    fields = [{"label": label, "value": clipped(tool_input[key].strip(), MAX_FIELD_LENGTH)} for key, label in listed.items()]
    omitted = [argument_name(key) for key in tool_input if key not in listed]
    blocks: list[dict[str, Any]] = [{"kind": "fields", "fields": fields}] if fields else []
    if omitted:
        blocks.append({"kind": "fields", "title": NOT_SHOWN_TITLE, "fields": [{"label": "Arguments", "value": listed_names(omitted, "argument")}]})
    return blocks


def is_incomplete(block: dict[str, Any]) -> bool:
    return block.get("title") == NOT_SHOWN_TITLE or any(field["value"].endswith(TRUNCATED) for field in block["fields"])


def with_blocks(prepared: dict[str, Any], added: list[dict[str, Any]]) -> dict[str, Any]:
    if not added:
        return prepared
    data = prepared["data"]
    data["blocks"] = [*data.get("blocks", []), *added]
    if INCOMPLETE not in data["message"] and any(is_incomplete(block) for block in added):
        data["message"] += f"{INCOMPLETE}."
    return prepared


def generic_question(tool_name: object, tool_input: object) -> dict[str, Any]:
    title = "Codex permission request"
    message = f"Codex requests permission to use {tool_name or 'a tool'}."
    if isinstance(tool_input, dict) and listed_arguments(tool_input):
        return with_blocks(question(title, message, []), argument_blocks(tool_input))

    detail = as_text(tool_input)
    if not detail or detail in ("null", "{}"):
        return question(title, message, [])
    shown = clipped(detail)
    summary = message if shown == detail else f"{message}{INCOMPLETE}."
    return question(title, "\n".join([summary, "", "Request:", shown]), [])


def identifier(value: object) -> str | None:
    usable = isinstance(value, str) and 0 < len(value) <= MAX_IDENTIFIER_LENGTH and value.isprintable()
    return value if usable else None


def tmux_server() -> str | None:
    socket_and_pid = re.fullmatch(r"(.+,[0-9]+),[^,]*", os.environ.get("TMUX", ""))
    return None if socket_and_pid is None else identifier(socket_and_pid[1])


def origin_for(request: dict[str, Any], asked_at: int) -> dict[str, Any]:
    """Codex's PermissionRequest carries no tool-use id, so none is invented here.
    The session id with the turn or the time asked still lets Choux withdraw the
    question when the turn or the run ends."""
    origin: dict[str, Any] = {"agent": "codex", "at": asked_at}
    for key, value in (
        ("agentSessionId", request.get("session_id")),
        ("tool", request.get("tool_name")),
        ("turnId", identifier(request.get("turn_id"))),
        ("pane", identifier(os.environ.get("TMUX_PANE"))),
        ("tmuxServer", tmux_server()),
    ):
        if isinstance(value, str) and value:
            origin[key] = value
    if request.get("agent_id") is not None:
        origin["subagentId"] = identifier(request["agent_id"]) or ""
    return origin


def question_for(request: dict[str, Any], asked_at: int) -> dict[str, Any]:
    tool_name = request.get("tool_name")
    tool_input = request.get("tool_input")
    command = tool_input.get("command") if isinstance(tool_input, dict) else None
    usable = isinstance(command, str) and command.strip()

    origin = origin_for(request, asked_at)
    if tool_name == "apply_patch" and usable:
        return patch_question(command.strip(), tool_input, origin)
    if tool_name == "Bash" and usable:
        built = command_question(command.strip(), tool_input)
    else:
        built = generic_question(tool_name, tool_input)
    built["data"]["origin"] = origin
    return built


def codex_decision(decision: dict[str, Any]) -> None:
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": decision}}))
    raise SystemExit(0)


def decide(stdout: str) -> None:
    """`ptys event --request` prints the reply event's `data`, not the whole envelope.
    Anything but the exact `allow` answer leaves Codex to approve the request itself."""
    try:
        response = json.loads(stdout)
    except json.JSONDecodeError:
        return
    if not isinstance(response, dict) or response.get("cancelled") is True:
        return
    answer = response.get("answer")
    note = response.get("note")
    if answer == "allow":
        codex_decision({"behavior": "allow"})
    if answer == "deny":
        codex_decision({"behavior": "deny", **({"message": note} if isinstance(note, str) and note.strip() else {})})


def ask(payload: dict[str, Any], endpoint: str, timeout: int) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["ptys", "event", "--request", "--timeout", str(timeout), json.dumps(payload, ensure_ascii=False)],
        check=False, capture_output=True, text=True, timeout=timeout + SUBPROCESS_GRACE_SECONDS,
        env={**os.environ, "PTYS_EVENT_ENDPOINT": endpoint},
    )


def main() -> None:
    asked_at = int(time.time() * 1000)
    candidates = endpoint_candidates()
    if not candidates:
        normal_flow()
    try:
        request = json.load(sys.stdin)
    except (json.JSONDecodeError, OSError):
        normal_flow()
    if not isinstance(request, dict):
        normal_flow()
    payload = question_for(request, asked_at)

    # A dead endpoint fails fast, but the budget is shared so two attempts can never
    # outlast the hook timeout Codex is holding open for this process.
    deadline = time.monotonic() + timeout_seconds()
    for endpoint in candidates:
        # Rounded up: flooring spent the whole budget of a one-second timeout before
        # the first attempt, and silently shaved a second off every longer one.
        remaining = math.ceil(deadline - time.monotonic())
        if remaining < 1:
            break
        try:
            result = ask(payload, endpoint, remaining)
        except (OSError, subprocess.SubprocessError):
            continue
        if result.returncode != 0:
            continue
        decide(result.stdout)
        break
    normal_flow()


if __name__ == "__main__":
    main()

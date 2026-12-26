#!/usr/bin/env python3
"""Route Claude Code permission requests through Choux when Ptys is available."""

import json
import os
import re
import subprocess
import sys
import time
from typing import Any


DEFAULT_TIMEOUT_SECONDS = 60
MAX_MESSAGE_LENGTH = 1_500
CONTENT_PREVIEW_LENGTH = 1_000
MAX_DIFF_LENGTH = 24_000
MIN_DIFF_LENGTH = 1_000
MAX_EVENT_BYTES = 60_000
MAX_IDENTIFIER_LENGTH = 512
MIN_ARGUMENT_LENGTH = 100
ARGUMENT_TITLES = ("Arguments", "Other arguments")
TRUNCATED = "\n\n[truncated]"
SHOWN_ARGUMENTS = {
    "Bash": {"command": str, "dangerouslyDisableSandbox": bool},
    "Edit": {"file_path": str, "old_string": str, "new_string": str, "replace_all": bool},
    "Write": {"file_path": str, "content": str},
    "Read": {"file_path": str, "offset": int, "limit": int, "pages": str},
    "WebFetch": {"url": str, "prompt": str},
}
SCOPES = {
    "localSettings": " for this project",
    "projectSettings": " for this project",
    "userSettings": " for every project",
    "session": " for this session",
    "cliArg": " for this run",
}


def normal_flow() -> None:
    """Leave stdout empty so Claude Code shows its usual approval dialog."""
    raise SystemExit(0)


def event_endpoint() -> str:
    """A tmux pane outlives the server that spawned it, so the inherited endpoint
    can point at a dead URL. Tmux tracks the live value - prefer it inside tmux."""
    if os.environ.get("TMUX"):
        try:
            output = subprocess.run(
                ["tmux", "show-environment", "PTYS_EVENT_ENDPOINT"],
                check=False, capture_output=True, text=True, timeout=2,
            ).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            output = ""
        if output.startswith("PTYS_EVENT_ENDPOINT="):
            return output.split("=", 1)[1]
    return os.environ.get("PTYS_EVENT_ENDPOINT", "")


def as_text(value: Any) -> str:
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True)
    except (TypeError, ValueError):
        return repr(value)


def clipped(value: str, limit: int = MAX_MESSAGE_LENGTH) -> str:
    if len(value) <= limit:
        return value
    return f"{value[:limit]}{TRUNCATED}"


def preview(value: str) -> str:
    if len(value) <= CONTENT_PREVIEW_LENGTH:
        return value
    return f"{value[:CONTENT_PREVIEW_LENGTH]}\n\n[preview truncated]"


def diff_preview(value: str, limit: int) -> str:
    if len(value) <= limit:
        return value
    return f"{value[:limit]}\n\n[preview truncated]"


def cut_badges(limit: int, *texts: str) -> list[str]:
    missing = sum(max(0, len(text) - limit) for text in texts)
    return [f"{missing:,} characters not shown"] if missing else []


def event_bytes(question: dict[str, Any]) -> int:
    return len(json.dumps(question, ensure_ascii=False).encode("utf-8", "surrogatepass"))


def file_change_details(tool_name: object, details: object) -> list[str] | None:
    if tool_name not in ("Write", "Edit") or not isinstance(details, dict):
        return None
    file_path = details.get("file_path")
    if not isinstance(file_path, str) or not file_path:
        return None

    parts = ["", "File:", file_path]
    if tool_name == "Write":
        content = details.get("content")
        if isinstance(content, str):
            lines = content.count("\n") + (1 if content else 0)
            parts.extend(["", f"New content ({len(content)} characters, {lines} lines):", preview(content)])
        return parts

    old_string = details.get("old_string")
    new_string = details.get("new_string")
    if isinstance(old_string, str):
        parts.extend(["", f"Replace ({len(old_string)} characters):", preview(old_string)])
    if isinstance(new_string, str):
        parts.extend(["", f"With ({len(new_string)} characters):", preview(new_string)])
    return parts


def rules_summary(update: dict[str, Any]) -> str | None:
    labels = [
        f"{rule.get('toolName')}({rule.get('ruleContent')})" if rule.get("ruleContent") else str(rule.get("toolName"))
        for rule in update.get("rules", [])
        if isinstance(rule, dict) and isinstance(rule.get("toolName"), str)
    ]
    return None if not labels else ", ".join(labels)


def suggestion_option(update: dict[str, Any], option_id: str) -> dict[str, Any] | None:
    scope = SCOPES.get(update.get("destination"), "")
    if update.get("type") == "addRules":
        summary = rules_summary(update)
        if summary is None:
            return None
        return {"id": option_id, "label": "Yes, don't ask again", "description": clipped(f"Adds {summary}{scope}")}
    if update.get("type") == "setMode" and isinstance(update.get("mode"), str):
        mode = update["mode"]
        label = "Yes, all edits" if mode == "acceptEdits" else f"Yes, switch to {mode}"
        return {"id": option_id, "label": f"{label}{scope}", "description": "Later requests of this kind are not asked about"}
    return None


def suggested_options(request: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    """Claude Code's own permission suggestions, already shaped like `updatedPermissions`.
    They split compound commands per segment, so they beat anything derived here."""
    suggestions = request.get("permission_suggestions")
    if not isinstance(suggestions, list):
        return [], {}

    options: list[dict[str, Any]] = []
    updates: dict[str, list[dict[str, Any]]] = {}
    seen: dict[tuple[str, str], str] = {}
    for index, update in enumerate(suggestions):
        if not isinstance(update, dict):
            continue
        option = suggestion_option(update, f"suggestion-{index}")
        if option is None:
            continue
        # Claude Code repeats a group per command segment; one option applies them all.
        key = (option["label"], option["description"])
        if key in seen:
            updates[seen[key]].append(update)
            continue
        seen[key] = option["id"]
        options.append(option)
        updates[option["id"]] = [update]
    return options, updates


def identifier(value: object) -> str | None:
    usable = isinstance(value, str) and 0 < len(value) <= MAX_IDENTIFIER_LENGTH and value.isprintable()
    return value if usable else None


def tmux_server() -> str | None:
    socket_and_pid = re.fullmatch(r"(.+,[0-9]+),[^,]*", os.environ.get("TMUX", ""))
    return None if socket_and_pid is None else identifier(socket_and_pid[1])


def origin_for(request: dict[str, Any], asked_at: int) -> dict[str, Any]:
    """Names the run, turn and subagent that ask, so Choux can withdraw the question once
    that turn or run ends - the request was answered in Claude Code's own dialog instead."""
    origin: dict[str, Any] = {"agent": "claude-code", "at": asked_at}
    for key, value in (
        ("agentSessionId", request.get("session_id")),
        ("tool", request.get("tool_name")),
        ("toolUseId", request.get("tool_use_id")),
        ("turnId", identifier(request.get("prompt_id"))),
        ("pane", identifier(os.environ.get("TMUX_PANE"))),
        ("tmuxServer", tmux_server()),
    ):
        if isinstance(value, str) and value:
            origin[key] = value
    if request.get("agent_id") is not None:
        origin["subagentId"] = identifier(request["agent_id"]) or ""
    return origin


def allow_option() -> dict[str, Any]:
    return {"id": "allow", "label": "Yes"}


def deny_option() -> dict[str, Any]:
    return {"id": "deny", "label": "No", "description": "A note becomes the reason Claude Code is given"}


def command_question(command: str, description: str | None, tool_input: dict[str, Any], cwd: object, suggestions: list[dict[str, Any]]) -> dict[str, Any]:
    options = [allow_option(), *suggestions, deny_option()]

    block: dict[str, Any] = {"kind": "command", "command": clipped(command)}
    if isinstance(cwd, str) and cwd:
        block["cwd"] = cwd
    badges = []
    if tool_input.get("dangerouslyDisableSandbox") is True:
        badges.append("sandbox disabled")
    badges.extend(cut_badges(MAX_MESSAGE_LENGTH, command))
    if badges:
        block["badges"] = badges

    return {
        "type": "choux.question",
        "data": {
            "title": "Run a command",
            "message": description or "Claude Code wants to run a command.",
            "options": options,
            "blocks": [block],
        },
    }


def fields_question(title: str, message: str, fields: list[tuple[str, object]], suggestions: list[dict[str, Any]]) -> dict[str, Any]:
    listed = [{"label": label, "value": clipped(value.strip())} for label, value in fields if isinstance(value, str) and value.strip()]
    return {
        "type": "choux.question",
        "data": {
            "title": title,
            "message": message,
            "options": [allow_option(), *suggestions, deny_option()],
            "blocks": [{"kind": "fields", "fields": listed}],
        },
    }


def line_range(tool_input: dict[str, Any]) -> str | None:
    offset = tool_input.get("offset")
    limit = tool_input.get("limit")
    start = offset if isinstance(offset, int) and offset > 0 else 1
    if not isinstance(limit, int) or limit <= 0:
        return None if start == 1 else f"from line {start}"
    return f"lines {start}-{start + limit - 1}"


def read_question(tool_input: dict[str, Any], suggestions: list[dict[str, Any]]) -> dict[str, Any]:
    return fields_question(
        "Read a file",
        "Claude Code wants to read a file.",
        [("File", tool_input.get("file_path")), ("Range", line_range(tool_input)), ("Pages", tool_input.get("pages"))],
        suggestions,
    )


def fetch_question(tool_input: dict[str, Any], suggestions: list[dict[str, Any]]) -> dict[str, Any]:
    return fields_question(
        "Fetch a web page",
        "Claude Code wants to fetch a URL.",
        [("URL", tool_input.get("url")), ("Asking", tool_input.get("prompt"))],
        suggestions,
    )


def diff_question(title: str, message: str, path: str, before: object, after: object, badges: list[str], suggestions: list[dict[str, Any]]) -> dict[str, Any]:
    block: dict[str, Any] = {
        "kind": "diff",
        "path": path,
        "before": before if isinstance(before, str) else "",
        "after": after if isinstance(after, str) else "",
    }
    if badges:
        block["badges"] = badges
    return {
        "type": "choux.question",
        "data": {
            "title": title,
            "message": message,
            "options": [allow_option(), *suggestions, deny_option()],
            "blocks": [block],
        },
    }


def fit_diffs(question: dict[str, Any]) -> None:
    diffs = [(block, block["before"], block["after"], block.get("badges", [])) for block in question["data"].get("blocks", []) if block["kind"] == "diff"]
    if not diffs:
        return
    limit = MAX_DIFF_LENGTH
    while True:
        for block, before, after, badges in diffs:
            block["before"] = diff_preview(before, limit)
            block["after"] = diff_preview(after, limit)
            shown = [*badges, *cut_badges(limit, before, after)]
            if shown:
                block["badges"] = shown
        if limit <= MIN_DIFF_LENGTH or event_bytes(question) <= MAX_EVENT_BYTES:
            return
        limit //= 2


def fit_arguments(question: dict[str, Any]) -> None:
    listed = [
        (field, field["value"])
        for block in question["data"].get("blocks", []) if block.get("title") in ARGUMENT_TITLES
        for field in block["fields"]
    ]
    limit = MAX_MESSAGE_LENGTH
    while listed and limit > MIN_ARGUMENT_LENGTH and event_bytes(question) > MAX_EVENT_BYTES:
        limit //= 2
        for field, value in listed:
            field["value"] = clipped(value, limit)


def announce_cuts(question: dict[str, Any]) -> None:
    data = question["data"]
    texts = [
        data["message"],
        *(option.get("description", "") for option in data["options"]),
        *(field["value"] for block in data.get("blocks", []) for field in block.get("fields", [])),
    ]
    if any(text.endswith(TRUNCATED) for text in texts):
        summary, separator, rest = data["message"].partition("\n")
        data["message"] = f"{summary} Not everything is shown.{separator}{rest}"


def edit_question(tool_input: dict[str, Any], description: str | None, suggestions: list[dict[str, Any]]) -> dict[str, Any]:
    return diff_question(
        "Change a file",
        description or "Claude Code wants to change a file.",
        tool_input["file_path"],
        tool_input.get("old_string"),
        tool_input.get("new_string"),
        ["every occurrence"] if tool_input.get("replace_all") is True else [],
        suggestions,
    )


def write_question(tool_input: dict[str, Any], description: str | None, suggestions: list[dict[str, Any]]) -> dict[str, Any]:
    content = tool_input.get("content")
    if content == "":
        return fields_question(
            "Write a file",
            description or "Claude Code wants to write a file.",
            [("File", tool_input["file_path"]), ("Content", "Empty")],
            suggestions,
        )
    lines = len(content.splitlines()) if isinstance(content, str) else 0
    return diff_question(
        "Write a file",
        description or "Claude Code wants to write a file.",
        tool_input["file_path"],
        "",
        content,
        [f"{lines} lines"] if lines else [],
        suggestions,
    )


def humanized(key: str) -> str:
    spaced = re.sub(r"(?<=[a-z0-9])([A-Z])", r" \1", key.replace("_", " ")).strip()
    return spaced[0].upper() + spaced[1:].lower() if spaced else key


def argument_fields(tool_input: dict[str, Any], shown: dict[str, type]) -> list[dict[str, str]]:
    fields: dict[str, str] = {}
    for key, value in tool_input.items():
        if key in shown and isinstance(value, shown[key]):
            continue
        label = humanized(key) or json.dumps(key)
        copies = (f"{label} ({copy})" for copy in range(2, len(tool_input) + 2))
        unique = next(name for name in (label, *copies) if name not in fields)
        fields[unique] = clipped(as_text(value).strip() or json.dumps(value))
    return [{"label": label, "value": value} for label, value in fields.items()]


def add_other_arguments(question: dict[str, Any], tool_name: str, tool_input: dict[str, Any], description: str | None) -> None:
    describes = tool_name in ("Bash", "Edit", "Write") and description is not None
    shown = {**SHOWN_ARGUMENTS[tool_name], **({"description": str} if describes else {})}
    fields = argument_fields(tool_input, shown)
    if fields:
        question["data"]["blocks"].append({"kind": "fields", "title": "Other arguments", "fields": fields})


def mcp_question(tool_name: str, tool_input: dict[str, Any], cwd: object, suggestions: list[dict[str, Any]]) -> dict[str, Any] | None:
    """An MCP tool has no shape this hook can know, so its arguments are listed as
    they arrive - with a `command` argument hoisted into a command block."""
    parts = tool_name.split("__", 2)
    if len(parts) != 3 or not parts[1] or not parts[2]:
        return None
    server, tool = parts[1], parts[2]

    blocks: list[dict[str, Any]] = []
    command = tool_input.get("command")
    if isinstance(command, str) and command.strip():
        cut = cut_badges(MAX_MESSAGE_LENGTH, command.strip())
        working = tool_input.get("cwd") if isinstance(tool_input.get("cwd"), str) else cwd
        blocks.append({
            "kind": "command",
            "command": clipped(command.strip()),
            **({"cwd": working} if isinstance(working, str) and working else {}),
            **({"badges": cut} if cut else {}),
        })

    hoisted = {"command": str, "cwd": str} if blocks else {}
    fields = argument_fields(tool_input, hoisted)
    if fields:
        blocks.append({"kind": "fields", "title": "Arguments", "fields": fields})

    return {
        "type": "choux.question",
        "data": {
            "title": "Run an MCP tool",
            "message": f"Claude Code wants to run {tool} on the {server} MCP server.",
            "options": [allow_option(), *suggestions, deny_option()],
            **({"blocks": blocks} if blocks else {}),
        },
    }


def ask_question(tool_input: dict[str, Any]) -> tuple[dict[str, Any], str, dict[str, str]] | None:
    """Claude Code's own multiple-choice prompt. Only one single-answer question maps
    onto a Choux question - anything else keeps the terminal dialog."""
    questions = tool_input.get("questions")
    if not isinstance(questions, list) or len(questions) != 1:
        return None
    asked = questions[0]
    if not isinstance(asked, dict) or asked.get("multiSelect") is True:
        return None
    text = asked.get("question")
    choices = asked.get("options")
    if not isinstance(text, str) or not text.strip() or not isinstance(choices, list) or not choices:
        return None

    options: list[dict[str, Any]] = []
    labels: dict[str, str] = {}
    for index, choice in enumerate(choices):
        label = choice.get("label") if isinstance(choice, dict) else None
        if not isinstance(label, str) or not label.strip():
            return None
        label = label.strip()
        option_id = f"choice-{index}"
        description = choice.get("description")
        choice_preview = choice.get("preview")
        options.append({
            "id": option_id,
            "label": label,
            **({"description": clipped(description.strip())} if isinstance(description, str) and description.strip() else {}),
            **({"preview": preview(choice_preview)} if isinstance(choice_preview, str) and choice_preview.strip() else {}),
        })
        labels[option_id] = label

    options.append({"id": "other", "label": "Other", "description": "A note becomes the answer"})
    options.append(deny_option())
    header = asked.get("header")
    question = {
        "type": "choux.question",
        "data": {
            "title": header.strip() if isinstance(header, str) and header.strip() else "Claude Code question",
            "message": clipped(text.strip()),
            "options": options,
        },
    }
    return question, text, labels


def generic_question(tool_name: object, description: str | None, details: object, suggestions: list[dict[str, Any]]) -> dict[str, Any]:
    parts = [f"Claude Code requests permission to use {tool_name or 'a tool'}."]
    if description:
        parts.extend(["", description])

    file_details = file_change_details(tool_name, details)
    if file_details is not None:
        parts.extend(file_details)
    else:
        detail = as_text(details)
        if detail and detail not in ("null", "{}"):
            parts.extend(["", "Request:", clipped(detail)])

    return {
        "type": "choux.question",
        "data": {
            "title": "Claude Code permission request",
            "message": "\n".join(parts),
            "options": [allow_option(), *suggestions, deny_option()],
        },
    }


def question_for(request: dict[str, Any], asked_at: int) -> tuple[dict[str, Any], dict[str, list[dict[str, Any]]], tuple[str, dict[str, str]] | None]:
    tool_name = request.get("tool_name")
    tool_input = request.get("tool_input")
    raw_description = tool_input.get("description") if isinstance(tool_input, dict) else None
    description = raw_description.strip() if isinstance(raw_description, str) and raw_description.strip() else None
    suggestions, updates = suggested_options(request)

    details = (
        {key: value for key, value in tool_input.items() if key != "description"}
        if isinstance(tool_input, dict) and description is not None
        else tool_input
    )
    command = details.get("command") if isinstance(details, dict) else None
    if tool_name == "AskUserQuestion":
        asked = ask_question(tool_input) if isinstance(tool_input, dict) else None
        if asked is None:
            normal_flow()
        question, text, labels = asked
        question["data"]["origin"] = origin_for(request, asked_at)
        return question, {}, (text, labels)
    if not isinstance(tool_input, dict):
        question = generic_question(tool_name, description, details, suggestions)
    elif tool_name == "Bash" and isinstance(command, str) and command.strip():
        question = command_question(command.strip(), description, tool_input, request.get("cwd"), suggestions)
    elif tool_name == "Edit" and isinstance(tool_input.get("file_path"), str):
        question = edit_question(tool_input, description, suggestions)
    elif tool_name == "Write" and isinstance(tool_input.get("file_path"), str):
        question = write_question(tool_input, description, suggestions)
    elif tool_name == "Read" and isinstance(tool_input.get("file_path"), str):
        question = read_question(tool_input, suggestions)
    elif tool_name == "WebFetch" and isinstance(tool_input.get("url"), str):
        question = fetch_question(tool_input, suggestions)
    else:
        served = mcp_question(tool_name, tool_input, request.get("cwd"), suggestions) if isinstance(tool_name, str) and tool_name.startswith("mcp__") else None
        question = served if served is not None else generic_question(tool_name, description, details, suggestions)
    if "blocks" in question["data"] and tool_name in SHOWN_ARGUMENTS:
        add_other_arguments(question, tool_name, tool_input, description)
    question["data"]["origin"] = origin_for(request, asked_at)
    fit_diffs(question)
    fit_arguments(question)
    announce_cuts(question)
    return question, updates, None


def ask_decision(tool_input: dict[str, Any], ask: tuple[str, dict[str, str]], answer: str, note: object) -> dict[str, Any] | None:
    """Claude Code reads the picked answer back out of the tool input it re-runs with."""
    text, labels = ask
    written = note.strip() if isinstance(note, str) and note.strip() else None
    if answer == "deny":
        return {"behavior": "deny", **({"message": written} if written else {})}
    chosen = labels.get(answer) or (written if answer == "other" else None)
    if chosen is None:
        return None
    updated: dict[str, Any] = {**tool_input, "answers": {text: chosen}}
    if written and answer != "other":
        updated["annotations"] = {text: {"notes": written}}
    return {"behavior": "allow", "updatedInput": updated}


def claude_decision(decision: dict[str, Any]) -> None:
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": decision}}))
    raise SystemExit(0)


def allow_decision(updates: list[dict[str, Any]] | None) -> dict[str, Any]:
    return {"behavior": "allow", **({} if updates is None else {"updatedPermissions": updates})}


def main() -> None:
    asked_at = int(time.time() * 1000)
    endpoint = event_endpoint()
    if not endpoint:
        normal_flow()
    try:
        request = json.load(sys.stdin)
    except (json.JSONDecodeError, OSError):
        normal_flow()
    if not isinstance(request, dict):
        normal_flow()
    question, updates, ask = question_for(request, asked_at)
    try:
        result = subprocess.run(
            ["ptys", "event", "--request", "--timeout", str(DEFAULT_TIMEOUT_SECONDS), json.dumps(question, ensure_ascii=False)],
            check=False, capture_output=True, text=True, timeout=DEFAULT_TIMEOUT_SECONDS + 2,
            env={**os.environ, "PTYS_EVENT_ENDPOINT": endpoint},
        )
    except (OSError, subprocess.SubprocessError):
        normal_flow()
    if result.returncode != 0:
        normal_flow()
    try:
        response = json.loads(result.stdout)
    except json.JSONDecodeError:
        normal_flow()
    if not isinstance(response, dict) or response.get("cancelled") is True:
        normal_flow()
    answer = response.get("answer")
    note = response.get("note")
    if ask is not None and isinstance(answer, str):
        decision = ask_decision(request["tool_input"], ask, answer, note)
        if decision is None:
            normal_flow()
        claude_decision(decision)
    if answer == "allow":
        claude_decision(allow_decision(None))
    if isinstance(answer, str) and answer in updates:
        claude_decision(allow_decision(updates[answer]))
    if answer == "deny":
        claude_decision({"behavior": "deny", **({"message": note} if isinstance(note, str) and note.strip() else {})})
    normal_flow()


if __name__ == "__main__":
    main()

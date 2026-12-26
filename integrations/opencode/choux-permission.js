const DEFAULT_TIMEOUT_SECONDS = 60;
const MAX_TEXT_LENGTH = 24_000;
const MIN_TEXT_LENGTH = 750;
const MAX_EVENT_BYTES = 60_000;
const MAX_TRACKED_CALLS = 256;
const MAX_NAME_LENGTH = 200;
const MAX_NAMES_BYTES = 4_000;
const NOTICE_BYTES = 21_000;
const DELETE_TITLE = "Delete a file";
const MAX_IDENTIFIER_LENGTH = 512;

const TOOL_NAMES = {
  bash: "Bash",
  edit: "Edit",
  write: "Write",
  read: "Read",
  glob: "Glob",
  grep: "Grep",
  task: "Task",
  skill: "Skill",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  external_directory: "ExternalDirectory",
};

function identifier(value) {
  const usable = typeof value === "string" && value.length > 0 && value.length <= MAX_IDENTIFIER_LENGTH;
  return usable ? value : undefined;
}

function tmuxServer() {
  return identifier(/^(.+,[0-9]+),[^,]*$/.exec(process.env.TMUX ?? "")?.[1]);
}

function lookup(table, key) {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonBlank(value) {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function shortened(text, limit) {
  if (text.length <= limit) return { text, missing: 0 };
  const kept = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
  const missing = text.length - kept.length;
  return { text: `${kept}\n\n[${cutBadges(missing)[0]}]`, missing };
}

function cutBadges(missing) {
  return missing > 0 ? [`${missing.toLocaleString("en-US")} characters not shown`] : [];
}

function jsonBytes(value) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function asText(value) {
  if (typeof value === "string") return value.trim() ? value : JSON.stringify(value);
  return JSON.stringify(value, null, 2);
}

function permissionType(permission) {
  const type = permission.permission ?? permission.type;
  return typeof type === "string" ? type : "";
}

function patternsOf(permission) {
  const raw = permission.patterns ?? permission.pattern;
  return Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
}

function callIdOf(permission) {
  const callId = permission.tool?.callID ?? permission.callID;
  return typeof callId === "string" && callId ? callId : undefined;
}

function listed(entries) {
  const labels = new Set();
  return entries
    .filter(([, value]) => nonBlank(value) !== undefined)
    .map(([label, value]) => {
      const wanted = nonBlank(label) ?? JSON.stringify(label);
      let unique = wanted;
      for (let copy = 2; labels.has(unique); copy += 1) unique = `${wanted} (${copy})`;
      labels.add(unique);
      return [unique, value];
    });
}

function fieldsSections(name, entries, limit, title, part = "detail") {
  const cut = [];
  const fields = listed(entries).map(([label, value]) => {
    const { text, missing } = shortened(value, limit);
    if (missing > 0) cut.push(label);
    return { label, value: text };
  });
  return fields.length > 0 ? [{ part, name, cut, block: { kind: "fields", ...(title === undefined ? {} : { title }), fields } }] : [];
}

function commandSection(name, command, limit, { badges = [], ...extras } = {}, part = "detail") {
  const { text, missing } = shortened(command, limit);
  const shown = [...new Set([...badges, ...cutBadges(missing)])];
  return {
    part,
    name,
    cut: missing > 0 ? [name] : [],
    block: { kind: "command", command: text, ...extras, ...(shown.length > 0 ? { badges: shown } : {}) },
  };
}

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const FILE_HEADER = /^(Index:|diff|---|\+\+\+) (.*)$/;
const IGNORED_HEADER = /^(={3,}|index .*|)$/;
const LINE_SIDES = { "-": "before", "+": "after", " ": "both", "": "both" };

function parsedPatch(patch) {
  const files = [];
  let file;
  let before = 0;
  let after = 0;
  const startFile = () => {
    file = { headers: new Map(), lines: [], unterminated: new Set() };
    files.push(file);
  };

  for (const line of patch.split("\n")) {
    if (line.startsWith("\\")) {
      const last = file?.lines.at(-1);
      if (last === undefined) return undefined;
      file.unterminated.add(last.side);
      continue;
    }
    if (before > 0 || after > 0) {
      const side = LINE_SIDES[line.slice(0, 1)];
      if (side === undefined) return undefined;
      if (side !== "after") before -= 1;
      if (side !== "before") after -= 1;
      if (before < 0 || after < 0) return undefined;
      file.lines.push({ side, text: line.slice(1) });
      continue;
    }
    const hunk = HUNK_HEADER.exec(line);
    if (hunk !== null) {
      if (file === undefined) startFile();
      if (file.lines.length > 0) file.lines.push({ side: "gap", text: "⋯" });
      before = Number(hunk[1] ?? 1);
      after = Number(hunk[2] ?? 1);
      continue;
    }
    const header = FILE_HEADER.exec(line);
    if (header !== null) {
      const [, kind, path] = header;
      if (file === undefined || file.lines.length > 0 || file.headers.has(kind)) startFile();
      file.headers.set(kind, path.split("\t")[0]);
    } else if (!IGNORED_HEADER.test(line)) return undefined;
  }
  return before > 0 || after > 0 ? undefined : files;
}

function patchedPath({ headers }) {
  return [headers.get("+++"), headers.get("---"), headers.get("Index:")].find((path) => path !== undefined && path !== "/dev/null");
}

function patchedStatus({ headers }) {
  if (headers.get("---") === "/dev/null") return "added";
  return headers.get("+++") === "/dev/null" ? "deleted" : undefined;
}

function fullPath(path, base) {
  const usesBackslashes = /^([A-Za-z]:|\\\\)/.test(base);
  const slashed = usesBackslashes ? path.replaceAll("\\", "/") : path;
  const absolute = /^([^/]+:)?[/~]/.test(slashed) ? slashed : `${usesBackslashes ? base.replaceAll("\\", "/") : base}/${slashed}`;
  const parts = [];
  for (const part of absolute.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

function isSamePath(one, other, bases) {
  return one === other || bases.some((base) => fullPath(one, base) === fullPath(other, base));
}

function movedSource(path, { headers }, { patterns, bases, patternsByPath }) {
  const source = headers.get("---") ?? headers.get("Index:") ?? path;
  if (isSamePath(source, path, bases)) return undefined;
  const exact = bases.map((base, index) => patternsByPath[index].get(fullPath(source, base))).find((pattern) => pattern !== undefined);
  if (exact !== undefined || namesPattern(source, path)) return exact;
  return patterns.find((pattern) => namesPattern(source, pattern));
}

function countedLines(count, change) {
  return Number.isInteger(count) && count > 0 ? [`${count} ${count === 1 ? "line" : "lines"} ${change}`] : [];
}

function listedChange(file, request) {
  const counted = [...countedLines(file.additions, "added"), ...countedLines(file.deletions, "removed")];
  const hasPreview = typeof file.patch === "string" && (file.patch.trim() !== "" || counted.length === 0);
  const parsed = hasPreview ? parsedPatch(file.patch) : [];
  const path = nonBlank(file.relativePath) ?? nonBlank(file.file) ?? nonBlank(file.filePath) ?? "unnamed file";
  const single = parsed !== undefined && parsed.length <= 1 ? parsed[0] ?? { headers: new Map(), lines: [] } : undefined;
  const movedFrom = nonBlank(file.movePath) === undefined
    ? single && movedSource(path, single, request)
    : nonBlank(file.filePath);
  const status = lookup({ add: "added", delete: "deleted" }, file.type) ?? file.status ?? (single && patchedStatus(single));
  const missingPreview = hasPreview ? undefined : ["OpenCode sent no preview", ...counted].join(", ");
  return { path, status, movedFrom, raw: file.patch, parsed: single, missingPreview };
}

function changesIn(request) {
  const { metadata, patterns } = request;
  const files = Array.isArray(metadata.files) && metadata.files.every(isRecord) ? metadata.files : [];
  const raw = nonBlank(metadata.diff);
  if (files.length > 0 && (raw === undefined || files.every(({ patch }) => typeof patch === "string"))) {
    return files.map((file) => listedChange(file, request));
  }
  if (raw === undefined) return [];
  const path = nonBlank(metadata.filepath) ?? patterns.join(", ");
  const parsed = parsedPatch(raw);
  if (parsed === undefined || parsed.length === 0) return [{ path, raw }];
  if (parsed.length === 1) return [{ path, raw, status: patchedStatus(parsed[0]), parsed: parsed[0] }];
  return parsed.map((file) => ({ path: patchedPath(file) ?? path, raw, status: patchedStatus(file), parsed: file }));
}

function finalNewlineBadges({ lines, unterminated = new Set() }) {
  if (unterminated.has("before") === unterminated.has("after")) return [];
  if (unterminated.has("after")) return ["no newline at end"];
  return lines.some(({ side }) => side === "after" || side === "both") ? ["adds newline at end"] : [];
}

function fittingLines(lines, limit) {
  const shown = [];
  let room = limit;
  for (const line of lines) {
    if (line.text.length > room) break;
    shown.push(line);
    room -= line.text.length + 1;
  }
  if (shown.length === lines.length) return { shown, missing: 0 };
  const cutLine = lines[shown.length];
  const part = shortened(cutLine.text, Math.max(room, 0));
  const missing = lines.slice(shown.length + 1).reduce((total, { text }) => total + text.length + 1, part.missing);
  shown.push({ side: cutLine.side, text: part.text }, { side: "gap", text: "[the rest of this change is not shown]" });
  return { shown, missing };
}

function changeSections({ path, status, movedFrom, raw, parsed, missingPreview }, limit) {
  const deleted = status === "deleted";
  const moved = movedFrom === undefined ? [] : [`moved from ${movedFrom}`];
  const name = [path, ...moved.map((origin) => `(${origin})`)].join(" ");
  const part = deleted ? "deletedContent" : "file";
  const deletion = deleted ? fieldsSections(name, [["File", path]], limit, DELETE_TITLE, "deletion") : [];
  if (missingPreview !== undefined) {
    const notice = fieldsSections(name, [["File", name], ["Change", missingPreview]], limit, "Change a file", part);
    return [...deletion, ...notice.map((section) => ({ ...section, cut: [name] }))];
  }
  if (parsed === undefined) return [...deletion, commandSection(name, raw, limit, { badges: ["patch", path] }, part)];

  const { shown, missing } = fittingLines(parsed.lines, limit);
  const before = shown.filter(({ side }) => side !== "after").map(({ text }) => text).join("\n");
  const after = shown.filter(({ side }) => side !== "before").map(({ text }) => text).join("\n");
  const badges = [...(status === "added" ? ["new file"] : []), ...moved, ...finalNewlineBadges(parsed), ...cutBadges(missing)];
  if (before === "" && after === "") {
    if (deleted) return deletion;
    const content = parsed.lines.length > 0 ? "Only blank lines" : "No text to show";
    const change = [["File", name], ["Change", status === "added" ? `${content}, new file` : content]];
    return fieldsSections(name, change, limit, "Change a file", part);
  }
  const block = { kind: "diff", path, before, after, ...(badges.length > 0 ? { badges } : {}) };
  return [...deletion, { part, name, cut: missing > 0 ? [name] : [], block }];
}

const OWN_TOOLS = { edit: ["edit", "write", "patch", "apply_patch", "multiedit"] };

const FIELD_QUESTIONS = {
  read: { title: "Read a file", message: "OpenCode wants to read a file.", patterns: "File", labels: { server: "Server", uri: "Resource" } },
  webfetch: { title: "Fetch a web page", message: "OpenCode wants to fetch a URL.", patterns: "URL", labels: { url: "URL", format: "Format" } },
  task: {
    title: "Start a subagent",
    message: "OpenCode wants to start a subagent.",
    patterns: "Agent",
    labels: { subagent_type: "Agent", agent: "Agent", description: "Task", prompt: "Prompt" },
  },
  external_directory: {
    title: "Work outside the project",
    message: "OpenCode wants to touch a path outside the project directory.",
    patterns: "Patterns",
    labels: { filepath: "Path", parentDir: "Directory", command: "Command" },
  },
};

function entriesOf(record, hidden = []) {
  return Object.entries(record)
    .filter(([key, value]) => !hidden.includes(key) && value !== undefined && value !== null)
    .map(([key, value]) => [key, asText(value)]);
}

function withoutRepeats(entries) {
  return entries.filter(([key, value], index) => (
    entries.findIndex(([otherKey, otherValue]) => otherKey === key && otherValue === value) === index
  ));
}

function requestOf(permission, call, { directory: cwd, worktree }) {
  const type = permissionType(permission);
  const metadata = isRecord(permission.metadata) ? permission.metadata : {};
  const patterns = patternsOf(permission).filter((pattern) => typeof pattern === "string");
  const ownCall = call !== undefined && (lookup(OWN_TOOLS, type) ?? [type]).includes(call.tool);
  const args = ownCall ? call.args : {};
  const bases = [cwd ?? "", worktree].filter((base) => typeof base === "string");
  const patternsByPath = bases.map((base) => new Map(patterns.map((pattern) => [fullPath(pattern, base), pattern])));
  const changes = type === "edit" ? changesIn({ metadata, patterns, bases, patternsByPath }) : [];
  const reasons = [metadata.reason, permission.message].filter((reason) => nonBlank(reason) !== undefined);
  const { input, ...described } = metadata;
  const hidden = [
    ...(nonBlank(metadata.reason) === undefined ? [] : ["reason"]),
    ...(JSON.stringify(metadata.patterns) === JSON.stringify(patterns) ? ["patterns"] : []),
  ];
  return {
    type,
    cwd,
    changes,
    unshown: patternsBeyond(changes, { patterns, bases }),
    args,
    metadata,
    patterns,
    reason: ["Reason", [...new Set(reasons)].join("\n")],
    details: withoutRepeats([
      ...entriesOf(args),
      ...(isRecord(input) ? [...entriesOf(input), ...entriesOf(described, hidden)] : entriesOf(metadata, hidden)),
    ]),
    requestedBy: ownCall ? undefined : call,
  };
}

function namesPattern(value, pattern) {
  return typeof value === "string" && (value === pattern || value.endsWith(`/${pattern}`));
}

function requestedBySections(call, cwd, limit) {
  if (call === undefined) return [];
  const { tool = "another tool", args } = call;
  const title = `Requested by ${tool}`;
  const key = ["command", "code"].find((candidate) => nonBlank(args[candidate]) !== undefined);
  if (key === undefined) return fieldsSections(title, entriesOf(args), limit, title);
  return [
    commandSection(title, args[key], limit, { badges: [title], ...(key === "command" ? { cwd: workingDirectory(args, cwd) } : {}) }),
    ...fieldsSections(`${title}, other arguments`, entriesOf(args, [key]), limit, title),
  ];
}

function workingDirectory({ workdir }, cwd) {
  if (nonBlank(workdir) === undefined) return cwd;
  return /^([^/\\]+:)?[/\\~]/.test(workdir) ? workdir : `${cwd}/${workdir}`;
}

function commandQuestion({ args, metadata, details, patterns, cwd, reason }, limit) {
  const known = nonBlank(metadata.command) ?? nonBlank(args.command);
  const command = known ?? patterns.join("\n");
  if (!command.trim()) return undefined;
  const directory = workingDirectory(args, cwd);
  return {
    title: "Run a command",
    message: "OpenCode wants to run a command.",
    sections: [
      commandSection("Command", command, limit, directory ? { cwd: directory } : {}),
      ...fieldsSections("Command details", [
        reason,
        ["Incomplete", known === undefined ? "OpenCode named only these parts of the command" : undefined],
        ["Also checked", patterns.filter((pattern) => !command.includes(pattern)).join("\n")],
        ...details.filter(([key, value]) => value !== known && (key !== "workdir" || value !== nonBlank(args.workdir))),
      ], limit),
    ],
  };
}

function deletionsFirst(changes) {
  const isDeletion = ({ status }) => status === "deleted";
  return [...changes.filter(isDeletion), ...changes.filter((change) => !isDeletion(change))];
}

function patternsBeyond(changes, { patterns, bases }) {
  const shownPaths = changes.flatMap(({ path, movedFrom }) => (movedFrom === undefined ? [path] : [path, movedFrom]));
  const resolved = bases.map((base) => ({ base, paths: new Set(shownPaths.map((path) => fullPath(path, base))) }));
  return patterns.filter((pattern) => !resolved.some(({ base, paths }) => paths.has(fullPath(pattern, base))));
}

function editQuestion({ metadata, details, patterns, reason, changes, unshown }, limit) {
  const previewed = changes.length > 0;
  const entries = previewed
    ? [reason, ["Also covers", unshown.join("\n")], ...entriesOf(metadata, ["filepath", "diff", "files", "filediff", "reason"])]
    : [["File", nonBlank(metadata.filepath) ?? patterns.join("\n")], reason, ["Preview", "OpenCode sent no diff"], ...details.filter(([key]) => key !== "filepath")];
  return {
    title: "Change a file",
    message: changes.length > 1 ? `OpenCode wants to change ${changes.length} files.` : "OpenCode wants to change a file.",
    fileCount: changes.length,
    sections: [...fieldsSections("Change details", entries, limit), ...deletionsFirst(changes).flatMap((change) => changeSections(change, limit))],
  };
}

function fieldQuestion({ type, patterns, details, reason, requestedBy }, limit) {
  const { title, message, patterns: patternsLabel, labels } = lookup(FIELD_QUESTIONS, type) ?? {
    title: "OpenCode permission request",
    message: `OpenCode requests permission to ${type || "perform an action"}.`,
    patterns: "Request",
    labels: {},
  };
  const values = details.map(([, value]) => value);
  const unnamed = patterns.filter((pattern) => !values.includes(pattern));
  const isShownBelow = ([key, value]) => key === "command" && value === requestedBy?.args.command;
  return {
    title,
    message,
    sections: fieldsSections("Request", [
      [patternsLabel, unnamed.join("\n")],
      ...details.filter((detail) => !isShownBelow(detail)).map(([key, value]) => [lookup(labels, key) ?? key, value]),
      reason,
    ], limit),
  };
}

function questionBody(request, limit) {
  const build = lookup({ bash: commandQuestion, edit: editQuestion }, request.type) ?? fieldQuestion;
  const body = build(request, limit);
  if (body === undefined) return undefined;
  return { ...body, sections: [...body.sections, ...requestedBySections(request.requestedBy, request.cwd, limit)] };
}

function optionsFor(permission, limit) {
  const options = [{ id: "allow", label: "Yes" }];
  const cut = [];
  if (Array.isArray(permission.always) && permission.always.length > 0) {
    const description = permission.always.includes("*")
      ? `Allows every ${permissionType(permission) || "such"} request from now on`
      : `Allows ${permission.always.join(", ")} from now on`;
    const { text, missing } = shortened(description, limit);
    if (missing > 0) cut.push("Yes, don't ask again");
    options.push({ id: "always", label: "Yes, don't ask again", description: text });
  }
  options.push({ id: "deny", label: "No", description: "A note becomes the reason OpenCode is given" });
  return { options, cut };
}

function abbreviated(name) {
  if (name.length <= MAX_NAME_LENGTH) return name;
  return `${name.slice(0, MAX_NAME_LENGTH / 2)}⋯${name.slice(-MAX_NAME_LENGTH / 2)}`;
}

function listedNames(names, noun) {
  const shown = [];
  let room = MAX_NAMES_BYTES;
  for (const name of [...new Set(names)].map(abbreviated)) {
    room -= jsonBytes(name);
    if (room < 0) break;
    shown.push(name);
  }
  const unnamed = new Set(names).size - shown.length;
  return [...shown, ...(unnamed > 0 ? [`${unnamed} more ${noun}${unnamed === 1 ? "" : "s"}, too many to name`] : [])].join("\n");
}

function notShownBlocks({ sections, cut, leftOut, fileCount }) {
  const namesOf = (part) => leftOut.filter((section) => section.part === part).map(({ name }) => name);
  const noun = fileCount === undefined ? "text" : "file";
  const fields = [
    ["Deleted files", namesOf("deletion")],
    ["Contents of deleted files", namesOf("deletedContent")],
    ["Added or changed files", namesOf("file")],
    ["Other details", namesOf("detail")],
    ["Cut short", [...cut, ...sections.flatMap((section) => section.cut)]],
  ].filter(([, names]) => names.length > 0);
  if (fields.length === 0) return [];
  return [{ kind: "fields", title: "Not shown", fields: fields.map(([label, names]) => ({ label, value: listedNames(names, noun) })) }];
}

function incompleteNotice({ sections, cut, leftOut, fileCount }) {
  const isWholeFile = ({ part }) => part === "deletion" || part === "file";
  const omitted = leftOut.filter(isWholeFile).length;
  const shortenedFiles = sections.filter((section) => section.part !== "detail" && section.cut.length > 0).length
    + leftOut.filter(({ part, name }) => part === "deletedContent" && sections.some((kept) => kept.part === "deletion" && kept.name === name)).length;
  const changes = `of ${fileCount} file ${fileCount === 1 ? "change" : "changes"}`;
  const counts = [
    ...(omitted > 0 ? [`${omitted} ${changes} ${omitted === 1 ? "is" : "are"} left out`] : []),
    ...(shortenedFiles > 0 ? [`${shortenedFiles} ${omitted > 0 ? "" : `${changes} `}${shortenedFiles === 1 ? "is" : "are"} cut short`] : []),
  ];
  if (counts.length > 0) return ` Not everything is shown: ${counts.join(", ")}.`;
  const incomplete = leftOut.length > 0 || cut.length > 0 || sections.some((section) => section.cut.length > 0);
  return incomplete ? " Not everything is shown." : "";
}

function assembled(parts) {
  const { title, message, options, origin, sections } = parts;
  const blocks = [...sections.map(({ block }) => block), ...notShownBlocks(parts)];
  return {
    type: "choux.question",
    data: { title, message: `${message}${incompleteNotice(parts)}`, options, origin, ...(blocks.length > 0 ? { blocks } : {}) },
  };
}

function withSectionsThatFit(parts) {
  let room = MAX_EVENT_BYTES - NOTICE_BYTES - jsonBytes(assembled({ ...parts, sections: [], cut: [] }));
  const kept = new Set();
  for (const wanted of ["deletion", "detail", "deletedContent", "file"]) {
    for (const section of parts.sections.filter(({ part }) => part === wanted)) {
      const needed = jsonBytes(section.block) + 1;
      if (needed > room) continue;
      room -= needed;
      kept.add(section);
    }
  }
  return {
    ...parts,
    sections: parts.sections.filter((section) => kept.has(section)),
    leftOut: parts.sections.filter((section) => !kept.has(section)),
  };
}

function questionFor(permission, call, project, askedAt) {
  const request = requestOf(permission, call, project);
  const origin = originFor(permission, askedAt);
  const fits = (parts) => jsonBytes(assembled(parts)) <= MAX_EVENT_BYTES;
  const prepared = (limit) => ({ ...questionBody(request, limit), ...optionsFor(permission, limit), origin, leftOut: [] });

  if (questionBody(request, MIN_TEXT_LENGTH) === undefined) return undefined;
  let limit = MAX_TEXT_LENGTH;
  let parts = prepared(limit);
  while (!fits(parts) && limit > MIN_TEXT_LENGTH) {
    limit /= 2;
    parts = prepared(limit);
  }
  if (fits(parts)) return assembled(parts);
  if (!parts.fileCount) return undefined;
  const reduced = withSectionsThatFit(parts);
  return reduced.sections.length > 0 && fits(reduced) ? assembled(reduced) : undefined;
}

/** Lets Choux withdraw the question when the state reporter says this same request was
 * settled - it was answered in OpenCode's own dialog instead. */
function originFor(permission, askedAt) {
  const origin = {
    agent: "opencode",
    at: askedAt,
    permissionId: identifier(permission.id),
    pane: identifier(process.env.TMUX_PANE),
    tmuxServer: tmuxServer(),
  };
  if (typeof permission.sessionID === "string" && permission.sessionID) origin.agentSessionId = permission.sessionID;
  const tool = lookup(TOOL_NAMES, permissionType(permission));
  if (tool !== undefined) origin.tool = tool;
  const callId = callIdOf(permission);
  if (callId !== undefined) origin.toolUseId = callId;
  return origin;
}

async function readTmuxEndpoint() {
  try {
    const child = Bun.spawn(["tmux", "show-environment", "PTYS_EVENT_ENDPOINT"], { stdout: "pipe", stderr: "ignore" });
    if (await child.exited !== 0) return undefined;
    const line = (await new Response(child.stdout).text()).trim();
    return line.startsWith("PTYS_EVENT_ENDPOINT=") ? line.slice("PTYS_EVENT_ENDPOINT=".length) : undefined;
  } catch {
    return undefined;
  }
}

/** A tmux pane outlives the server that spawned it, so the inherited endpoint can
 * point at a dead URL. Tmux tracks the live value - prefer it inside tmux. */
async function eventEndpoint() {
  const tracked = process.env.TMUX ? await readTmuxEndpoint() : undefined;
  const inherited = process.env.PTYS_EVENT_ENDPOINT;
  return tracked ?? (inherited ? inherited : undefined);
}

async function findPtys() {
  try {
    const direct = Bun.which("ptys");
    if (direct) return direct;
    const lookup = Bun.spawn(["sh", "-lc", "command -v ptys"], { stdout: "pipe", stderr: "ignore" });
    if (await lookup.exited !== 0) return undefined;
    return (await new Response(lookup.stdout).text()).trim() || undefined;
  } catch {
    return undefined;
  }
}

async function askChoux(permission, call, project, isUnanswered) {
  const askedAt = Date.now();
  const question = questionFor(permission, call, project, askedAt);
  if (question === undefined) return undefined;
  const endpoint = await eventEndpoint();
  if (endpoint === undefined) return undefined;
  const ptys = await findPtys();
  if (!ptys || !isUnanswered()) return undefined;

  let child;
  try {
    child = Bun.spawn([ptys, "event", "--request", "--timeout", String(DEFAULT_TIMEOUT_SECONDS), JSON.stringify(question)], {
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, PTYS_EVENT_ENDPOINT: endpoint },
    });
  } catch {
    return undefined;
  }
  const timedOut = await Promise.race([
    child.exited.then((exitCode) => exitCode !== 0),
    new Promise((resolve) => setTimeout(() => resolve(true), (DEFAULT_TIMEOUT_SECONDS + 2) * 1_000)),
  ]);
  if (timedOut) {
    child.kill();
    return undefined;
  }
  try {
    const response = JSON.parse(await new Response(child.stdout).text());
    if (response?.cancelled === true) return undefined;
    const reply = lookup({ allow: "once", always: "always", deny: "reject" }, response?.answer);
    if (reply === undefined) return undefined;
    const note = typeof response.note === "string" && response.note.trim() ? response.note.trim() : undefined;
    return { reply, message: reply === "reject" ? note : undefined };
  } catch {
    return undefined;
  }
}

async function replyToOpenCode(client, permission, answer) {
  try {
    if (client.permission?.reply) {
      await client.permission.reply({ requestID: permission.id, reply: answer.reply, ...(answer.message === undefined ? {} : { message: answer.message }) });
    } else {
      await client.postSessionIdPermissionsPermissionId({
        path: { id: permission.sessionID, permissionID: permission.id },
        body: { response: answer.reply },
      });
    }
  } catch {
    // Leave OpenCode's original dialog available when its reply fails.
  }
}

export const ChouxPermission = async ({ client, directory, worktree }) => {
  const calls = new Map();
  const unanswered = new Set();
  const callKey = (sessionId, callId) => `${sessionId}\n${callId}`;

  const permissionAsked = async (permission) => {
    const isUnanswered = () => unanswered.has(permission.id);
    unanswered.add(permission.id);
    try {
      const call = calls.get(callKey(permission.sessionID, callIdOf(permission)));
      const answer = await askChoux(permission, call, { directory, worktree }, isUnanswered);
      if (answer !== undefined && isUnanswered()) await replyToOpenCode(client, permission, answer);
    } finally {
      unanswered.delete(permission.id);
    }
  };

  return {
    event: async ({ event }) => {
      try {
        if (event.type === "permission.replied") unanswered.delete(event.properties.requestID ?? event.properties.permissionID);
        else if (event.type === "permission.asked") await permissionAsked(event.properties);
      } catch {
        return;
      }
    },
    "tool.execute.before": async ({ tool, sessionID, callID }, output) => {
      calls.set(callKey(sessionID, callID), { tool, args: isRecord(output?.args) ? output.args : {} });
      if (calls.size > MAX_TRACKED_CALLS) calls.delete(calls.keys().next().value);
    },
    "tool.execute.after": async ({ sessionID, callID }) => {
      calls.delete(callKey(sessionID, callID));
    },
  };
};

export default ChouxPermission;

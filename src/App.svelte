<script lang="ts">
  import { PROTOCOL_VERSION, type DirectoryListing, type Session, type WorkspaceKind } from "@pty-server/protocol";
  import { createApiClient, describeConnectionFailure, serverApiConfig } from "./kernel/transport/api";
  import { createServerRegistry } from "./kernel/servers/serverRegistry.svelte";
  import { gateSessionRequest, gateWorkspaceRequest } from "./kernel/servers/creationRequests";
  import { openHomeProject } from "./kernel/servers/localAutostart";
  import { restartSession } from "./kernel/servers/sessionRestart";
  import Shell from "./kernel/ui/Shell.svelte";
  import AttachPane from "./kernel/ui/AttachPane.svelte";
  import NewSessionDialog from "./features/sessions/NewSessionDialog.svelte";
  import RenameSessionDialog from "./features/sessions/RenameSessionDialog.svelte";
  import AddWorkspaceDialog from "./features/sessions/AddWorkspaceDialog.svelte";
  import { measureViewport } from "./kernel/ui/viewport";
  import { tokenStore } from "./kernel/storage/serverConfigStore";
  import { serverUsesToken } from "./kernel/storage/serverConfigStore";
  import { initializeTokenStore, isTauriRuntime } from "./kernel/storage/tokenStore";
  import { getLocalServerBridge, type LocalServerTool } from "./kernel/platform/localServer";
  import { getWslBridge, type WslBridge } from "./kernel/platform/wsl";
  import { discoverWslServers } from "./kernel/servers/wslDiscovery";
  import { listenForSessionDeepLinks, serverForDeepLink, type SessionDeepLink } from "./kernel/platform/deepLink";
  import { DEFAULT_INSTANCE, nativeServerUrl, serverAddressKey, transportKind, type ServerTransport } from "./registry/serverTransport";
  import { defaultWslDistro, wslHost, wslTransport, type WslProbe, type WslServerTools, type WslStatus, type WslTransport } from "./registry/wsl";
  import { writeClipboardText } from "./kernel/platform/clipboard";
  import { openExternalUrl } from "./kernel/platform/openUrl";
  import { provideServerRegistry } from "./registry/context";
  import LocalServerDialog from "./features/servers/LocalServerDialog.svelte";
  import WslServerDialog from "./features/servers/WslServerDialog.svelte";
  import { ptysReleaseWatch } from "./features/servers/ptysReleaseWatch.svelte";
  import { appUpdateWatch } from "./kernel/platform/appUpdateWatch.svelte";
  import SettingsPage from "./features/settings/SettingsPage.svelte";
  import { getTerminalSettings, saveTerminalSettings } from "./kernel/storage/terminalThemeStore";
  import { getGlobalShortcutSettings, saveGlobalShortcutSettings } from "./kernel/storage/globalShortcutStore";
  import { applyGlobalShortcut, globalShortcutSupported } from "./kernel/platform/globalShortcut";
  import { defaultGlobalShortcutSettings, type GlobalShortcutSettings } from "./registry/globalShortcut";
  import { getEventSettings, saveEventSettings } from "./kernel/storage/eventSettingsStore";
  import { getUpdateChannel, saveUpdateChannel } from "./kernel/storage/updateChannelStore";
  import type { UpdateChannel } from "./registry/appUpdate";
  import { defaultEventSettings, type EventSettings } from "./registry/eventSettings";
  import { revealAndFocusCurrentWindow } from "./kernel/platform/windowAttention";
  import { suppressNativeContextMenu } from "./kernel/platform/nativeContextMenu";
  import { createAttentionRouter, type PaneNotice, type SessionToOpen } from "./kernel/servers/attentionRouter";
  import { canAttach, credentialFor, credentialKey, type ResolvedCredential } from "./kernel/servers/serverCredential";
  import { getKeybindingOverrides, saveKeybindingOverrides } from "./kernel/storage/keybindingStore";
  import { isMacPlatform } from "./kernel/extensibility/keydispatch";
  import { keybindingsByAccelerator, resolveKeybindings, type KeybindingOverrides } from "./registry/keybindings";
  import { getSessionProfiles, saveSessionProfiles } from "./kernel/storage/sessionProfileStore";
  import { randomId } from "./kernel/storage/db";
  import {
    cloneSessionProfiles,
    defaultSessionProfiles,
    findSessionProfile,
    normalizeSessionProfiles,
    profileLaunchInput,
    resolveDefaultProfile,
    type SessionProfiles,
  } from "./registry/sessionProfiles";
  import { getLastOpenSession, saveLastOpenSession } from "./kernel/storage/lastSessionStore";
  import { defaultTerminalSettings, type TerminalSettings } from "./registry/terminalTheme";
  import { onMount } from "svelte";

  const registry = createServerRegistry({
    questionsEnabled: () => eventSettings.handleQuestions,
    onAttentionChange: () => attention.requestsChanged(),
    onQuestionDeclined: (question) => attention.questionDeclined(question),
  });
  provideServerRegistry(registry);
  const attention = createAttentionRouter({
    registry,
    follows: () => eventSettings.followAttention,
    shownSession: () => (selectedServerId && focusedSessionId ? { serverId: selectedServerId, sessionId: focusedSessionId } : undefined),
    showSession,
    callUser: () => {
      if (eventSettings.revealWindow) void revealAndFocusCurrentWindow();
    },
    showNotice: (notice) => (paneNotice = notice),
  });

  let defaultServerId = $derived(registry.defaultServerId);
  let conn = $derived(selectedServerId ? registry.get(selectedServerId) : undefined);
  let workspaces = $derived(conn?.workspaces ?? []);
  let selectedWorkspace = $derived(workspaces.find((workspace) => workspace.id === selectedWorkspaceId));
  let sessions = $derived(conn?.sessions ?? []);
  let terminalTitles = $derived(conn?.terminalTitles ?? {});
  let focusedSessionWorkspaceId = $derived(sessions.find((session) => session.id === focusedSessionId)?.workspaceId ?? selectedWorkspaceId);
  let serverInfo = $derived(conn?.info);
  let tokenStorageError = $derived(conn?.storageError);
  let resolvedCredential = $state<ResolvedCredential | undefined>(undefined);
  let resolvedToken = $derived(credentialFor(resolvedCredential, conn?.config));
  let hasServers = $derived(registry.servers.length > 0);
  type ErrorSource = "initialization" | "token" | "last-session" | "session-create" | "session-remove" | "session-control" | "session-move" | "workspace-close" | "deep-link" | "local-discovery";

  let error = $state("");
  let errorSource = $state<ErrorSource | undefined>(undefined);
  let focusedSessionId = $state<string | undefined>(undefined);
  let paneNotice = $state.raw<PaneNotice | undefined>(undefined);
  let shownPaneNotice = $derived(
    paneNotice?.serverId === selectedServerId && paneNotice?.sessionId === focusedSessionId ? paneNotice : undefined,
  );
  let focusedDims = $state<{ cols: number; rows: number } | undefined>(undefined);
  let focusedConnectionState = $state<"attaching" | "online" | "reconnecting" | "offline" | "exited" | undefined>(undefined);
  let attachProtocolMismatch = $state<number | undefined>(undefined);
  let selectedServerId = $state<string | undefined>(undefined);
  let selectedWorkspaceId = $state<string | undefined>(undefined);
  let showNewSessionDialog = $state(false);
  let newSessionError = $state("");
  let sessionToRename = $state<Session | undefined>(undefined);
  let showAddWorkspaceDialog = $state(false);
  let addWorkspaceError = $state("");
  let showLocalServerDialog = $state(false);
  let localServerBusy = $state(false);
  let localServerMessage = $state("");
  let localServerTool = $state<LocalServerTool>({ available: false, npmAvailable: false });
  let wslBridge = $state<WslBridge>();
  let wslStatus = $state<WslStatus>();
  let showWslDialog = $state(false);
  let wslDistro = $state<string>();
  let wslUser = $state("");
  let wslProbe = $state<WslProbe>();
  let wslBusy = $state(false);
  let wslMessage = $state("");
  let wslTools = $derived<WslServerTools | undefined>(wslBridge && wslStatus?.supported ? {
    distros: wslStatus.distros,
    detect: (distro, user) => wslBridge!.probe(distro, user),
    start: (transport) => wslBridge!.start(wslHost(transport.distro, transport), transport.instance),
    refresh: async () => { await refreshWslStatus(wslBridge!); },
  } : undefined);
  let settingsOpen = $state(false);
  let terminalSettings = $state<TerminalSettings>({
    ...defaultTerminalSettings,
    theme: { ...defaultTerminalSettings.theme },
  });
  let globalShortcut = $state<GlobalShortcutSettings>({ ...defaultGlobalShortcutSettings });
  let eventSettings = $state<EventSettings>({ ...defaultEventSettings });
  let keybindingOverrides = $state<KeybindingOverrides>({});
  let sessionProfiles = $state<SessionProfiles>(cloneSessionProfiles(defaultSessionProfiles));
  let resolvedKeybindings = $derived(resolveKeybindings(keybindingOverrides, isMacPlatform()));
  let restoredLastSession = $state(false);
  let layoutRevision = $state(0);

  let mainContainer: HTMLDivElement | undefined = $state(undefined);

  function showError(message: string, source: ErrorSource) {
    error = message;
    errorSource = source;
  }

  function clearError(source: ErrorSource | undefined = undefined) {
    if (source !== undefined && errorSource !== source) return;
    error = "";
    errorSource = undefined;
  }

  onMount(() => {
    let disposed = false;
    let unlisten = () => {};
    const restoreNativeContextMenu = suppressNativeContextMenu();
    const stopPtysReleaseWatch = ptysReleaseWatch.start();
    // Started only once the saved channel is known, so the first check cannot
    // ask the stable endpoint on behalf of someone following release candidates.
    let stopAppUpdateWatch = () => {};

    void (async () => {
      try {
        await initializeTokenStore();
        terminalSettings = await getTerminalSettings();
        globalShortcut = await getGlobalShortcutSettings();
        if (globalShortcut.enabled) void applyGlobalShortcut(globalShortcut);
        eventSettings = await getEventSettings();
        appUpdateWatch.restoreChannel(await getUpdateChannel());
        if (!disposed) stopAppUpdateWatch = appUpdateWatch.start();
        keybindingOverrides = await getKeybindingOverrides();
        sessionProfiles = await getSessionProfiles();
        await registry.load();
        const wsl = await getWslBridge();
        if (wsl && await wsl.supported()) void startWslDiscovery(wsl);
        else await discoverLocalServers();
        const lastSession = await getLastOpenSession();
        if (!disposed && lastSession && registry.get(lastSession.serverId)) {
          selectedServerId = lastSession.serverId;
          selectedWorkspaceId = lastSession.workspaceId;
          focusedSessionId = lastSession.sessionId;
        }
        restoredLastSession = true;
        if (!disposed) unlisten = await listenForSessionDeepLinks(handleSessionDeepLink);
      } catch (err) {
        showError(err instanceof Error ? err.message : "Unable to initialize native token storage.", "initialization");
      }
    })();

    return () => {
      disposed = true;
      unlisten();
      restoreNativeContextMenu();
      stopPtysReleaseWatch();
      stopAppUpdateWatch();
    };
  });

  $effect(() => {
    const config = conn?.config;
    if (!config) {
      resolvedCredential = undefined;
      clearError("token");
      return;
    }
    let cancelled = false;
    if (!serverUsesToken(config)) {
      resolvedCredential = undefined;
      clearError("token");
      return;
    }
    const key = credentialKey(config);
    tokenStore.get(config.tokenRef).then((token) => {
      if (!cancelled) {
        resolvedCredential = { key, token };
        clearError("token");
      }
    }).catch((err) => {
      if (!cancelled) showError(err instanceof Error ? err.message : "Native token storage is unavailable.", "token");
    });
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    if (selectedServerId === undefined && defaultServerId !== undefined) {
      selectedServerId = defaultServerId;
    }
  });

  $effect(() => {
    if (conn?.status !== "online" || workspaces.length === 0) return;
    if (selectedWorkspaceId !== undefined && workspaces.some((workspace) => workspace.id === selectedWorkspaceId)) return;
    selectedWorkspaceId = workspaces[0].id;
  });

  $effect(() => {
    void focusedSessionId;
    focusedDims = undefined;
    focusedConnectionState = undefined;
    attachProtocolMismatch = undefined;
  });

  $effect(() => {
    if (!restoredLastSession || !selectedServerId || !focusedSessionId) return;
    void saveLastOpenSession({
      serverId: selectedServerId,
      sessionId: focusedSessionId,
      ...(focusedSessionWorkspaceId ? { workspaceId: focusedSessionWorkspaceId } : {}),
    }).catch((err) => {
      showError(err instanceof Error ? err.message : "Unable to save the last open session.", "last-session");
    });
  });

  $effect(() => {
    if (tokenStorageError) showError(tokenStorageError, "token");
    else clearError("token");
  });

  let newSessionDialogGeneration = 0;

  function handleCreate(input: {
    workspaceId?: string;
    cwd?: string;
    cmd?: string;
    args?: string[];
    env?: Record<string, string>;
    name?: string;
    serverId: string;
  }, dialogGeneration: number | undefined = undefined) {
    const targetConn = registry.get(input.serverId);
    if (!targetConn || !mainContainer) return;
    const { cols, rows } = measureViewport(mainContainer);
    const reportCreateError = (message: string) => {
      const fromOpenDialog = showNewSessionDialog && dialogGeneration === newSessionDialogGeneration;
      if (fromOpenDialog) newSessionError = message;
      else showError(message, "session-create");
    };
    const gated = gateSessionRequest({
      workspaceId: input.workspaceId,
      cwd: input.cwd,
      cmd: input.cmd,
      args: input.args,
      env: input.env,
      cols,
      rows,
      name: input.name,
    }, targetConn.info);
    if ("refusal" in gated) {
      reportCreateError(gated.refusal);
      return;
    }
    getServerToken(targetConn.config).then((token) => {
      if (serverUsesToken(targetConn.config) && !token) {
        reportCreateError("No saved token for the selected server.");
        return undefined;
      }
      return apiFor(targetConn.config, token).createSession(gated.body).then((session) => {
        attention.open({ serverId: input.serverId, sessionId: session.id, workspaceId: session.workspaceId });
        showNewSessionDialog = false;
        newSessionError = "";
        clearError("session-create");
        registry.refresh(input.serverId);
      });
    }).catch((err) => {
      reportCreateError(err instanceof Error ? err.message : String(err));
    });
  }

  function startDefaultSession(serverId: string, workspaceId: string | undefined) {
    // No default profile means no cmd at all, so the server picks its default shell.
    const profile = resolveDefaultProfile(sessionProfiles);
    handleCreate({ workspaceId, serverId, ...(profile ? profileLaunchInput(profile) : {}) });
  }

  function handleStartDefaultSession() {
    if (!selectedServerId) return;
    startDefaultSession(selectedServerId, selectedWorkspaceId);
  }

  function handleLaunchProfile(profileId: string) {
    if (!selectedServerId) return;
    const profile = findSessionProfile(sessionProfiles, profileId);
    if (!profile) return;
    handleCreate({ workspaceId: selectedWorkspaceId, serverId: selectedServerId, ...profileLaunchInput(profile) });
  }

  async function handleRenameSession(sessionId: string, name: string): Promise<void> {
    if (!selectedServerId) throw new Error("No server selected.");
    const targetConn = registry.get(selectedServerId);
    if (!targetConn) throw new Error("Selected server is unavailable.");
    const token = await getServerToken(targetConn.config);
    if (serverUsesToken(targetConn.config) && !token) throw new Error("No saved token for the selected server.");
    await apiFor(targetConn.config, token).updateSession(sessionId, name);
    registry.refresh(selectedServerId);
  }

  async function handleRemoveSessions(sessions: Session[]): Promise<void> {
    const serverId = selectedServerId;
    if (!serverId || sessions.length === 0) return;
    const targetConn = registry.get(serverId);
    if (!targetConn) return;
    try {
      const token = await getServerToken(targetConn.config);
      if (serverUsesToken(targetConn.config) && !token) throw new Error("No saved token for the selected server.");
      const api = apiFor(targetConn.config, token);
      const results = await Promise.allSettled(sessions.map((session) => api.deleteSession(session.id)));
      const removedIds = new Set(sessions.filter((_, index) => results[index].status === "fulfilled").map((session) => session.id));
      if (focusedSessionId !== undefined && removedIds.has(focusedSessionId)) focusedSessionId = undefined;
      registry.refresh(serverId);
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err), "session-remove");
    }
  }

  async function handleSignalSession(session: Session, signal: string): Promise<void> {
    const serverId = selectedServerId;
    const targetConn = serverId ? registry.get(serverId) : undefined;
    if (!serverId || !targetConn) return;
    try {
      const token = await getServerToken(targetConn.config);
      if (serverUsesToken(targetConn.config) && !token) throw new Error("No saved token for the selected server.");
      await apiFor(targetConn.config, token).signalSession(session.id, signal);
      registry.refresh(serverId);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err), "session-control");
    }
  }

  async function handleRestartSession(session: Session): Promise<Session | undefined> {
    const serverId = selectedServerId;
    const targetConn = serverId ? registry.get(serverId) : undefined;
    if (!serverId || !targetConn) return undefined;
    try {
      const token = await getServerToken(targetConn.config);
      if (serverUsesToken(targetConn.config) && !token) throw new Error("No saved token for the selected server.");
      const api = apiFor(targetConn.config, token);
      const replacement = await restartSession(session, {
        getSession: async (id) => (await api.getSessions(session.workspaceId)).find((candidate) => candidate.id === id),
        signal: api.signalSession,
        createSession: async (body) => {
          const gated = gateSessionRequest(body, targetConn.info);
          if ("refusal" in gated) throw new Error(gated.refusal);
          return api.createSession(gated.body);
        },
        deleteSession: api.deleteSession,
        wait: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      });
      if (focusedSessionId === session.id) attention.open({ serverId, sessionId: replacement.id, workspaceId: replacement.workspaceId });
      return replacement;
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err), "session-control");
      return undefined;
    } finally {
      registry.refresh(serverId);
    }
  }

  async function handleMoveSession(session: Session, workspaceId: string): Promise<void> {
    const serverId = selectedServerId;
    const targetConn = serverId ? registry.get(serverId) : undefined;
    if (!serverId || !targetConn) return;
    try {
      const token = await getServerToken(targetConn.config);
      if (serverUsesToken(targetConn.config) && !token) throw new Error("No saved token for the selected server.");
      const moved = await apiFor(targetConn.config, token).moveSession(session.id, workspaceId);
      if (selectedServerId === serverId && focusedSessionId === moved.id) selectedWorkspaceId = moved.workspaceId;
      clearError("session-move");
      registry.refresh(serverId);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err), "session-move");
    }
  }

  function openAddWorkspaceDialog() {
    addWorkspaceError = "";
    showAddWorkspaceDialog = true;
  }

  function handleFocusedDims(dims: { cols: number; rows: number }) {
    focusedDims = dims;
  }

  function handleFocusedConnectionState(state: "attaching" | "online" | "reconnecting" | "offline" | "exited") {
    focusedConnectionState = state;
    if (state === "exited" && selectedServerId) registry.refresh(selectedServerId);
  }

  function handleAttachProtocolMismatch(serverProtocol: number) {
    attachProtocolMismatch = serverProtocol;
  }

  function handleSessionDeepLink(link: SessionDeepLink) {
    const target = serverForDeepLink(registry.servers, link);
    if (!target) {
      showError("This link refers to a server that is not configured in Choux.", "deep-link");
      return;
    }
    attention.open({ serverId: target.config.id, sessionId: link.sessionId });
  }

  function showSession({ serverId, sessionId, workspaceId }: SessionToOpen) {
    selectedServerId = serverId;
    selectedWorkspaceId = workspaceId ?? registry.get(serverId)?.sessions.find((session) => session.id === sessionId)?.workspaceId;
    focusedSessionId = sessionId;
  }

  function selectWorkspace(serverId: string, workspaceId: string) {
    if (selectedServerId !== serverId) {
      attention.userNavigated();
      focusedSessionId = undefined;
    }
    selectedServerId = serverId;
    selectedWorkspaceId = workspaceId;
  }

  async function handleAddWorkspace(request: { path: string; kind: WorkspaceKind; name?: string }, serverId: string) {
    const targetConn = registry.get(serverId);
    if (!targetConn) return;
    const gated = gateWorkspaceRequest(request, targetConn.info);
    if ("refusal" in gated) {
      addWorkspaceError = gated.refusal;
      return;
    }
    try {
      const token = await getServerToken(targetConn.config);
      if (serverUsesToken(targetConn.config) && !token) {
        addWorkspaceError = "No saved token for the selected server.";
        return;
      }
      const workspace = await apiFor(targetConn.config, token).createWorkspace(gated.body);
      selectWorkspace(serverId, workspace.id);
      showAddWorkspaceDialog = false;
      addWorkspaceError = "";
      registry.refresh(serverId);
    } catch (err) {
      addWorkspaceError = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleCloseWorkspace(serverId: string, workspaceId: string): Promise<void> {
    const targetConn = registry.get(serverId);
    if (!targetConn) return;
    try {
      const token = await getServerToken(targetConn.config);
      if (serverUsesToken(targetConn.config) && !token) throw new Error("No saved token for the selected server.");
      await apiFor(targetConn.config, token).deleteWorkspace(workspaceId);
      if (selectedServerId === serverId && sessions.some((session) => session.id === focusedSessionId && session.workspaceId === workspaceId)) {
        focusedSessionId = undefined;
      }
      registry.refresh(serverId);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err), "workspace-close");
    }
  }

  async function browseDirectories(
    serverId: string,
    path: string | undefined = undefined,
    q: string | undefined = undefined,
    cursor: string | undefined = undefined,
    workspaceId: string | undefined = undefined,
  ): Promise<DirectoryListing> {
    const targetConn = registry.get(serverId);
    if (!targetConn) throw new Error("Selected server is unavailable.");
    const token = await getServerToken(targetConn.config);
    if (serverUsesToken(targetConn.config) && !token) throw new Error("No saved token for the selected server.");
    return apiFor(targetConn.config, token).listDirectories(path, q, cursor, workspaceId);
  }

  function apiFor(config: import("./kernel/storage/serverConfigStore").ServerConfig, token: string | undefined) {
    return createApiClient(serverApiConfig(config, token));
  }

  async function getServerToken(config: import("./kernel/storage/serverConfigStore").ServerConfig): Promise<string | undefined> {
    if (!serverUsesToken(config)) return undefined;
    return tokenStore.get(config.tokenRef);
  }

  async function discoverLocalServers(): Promise<string[]> {
    const bridge = await getLocalServerBridge();
    if (!bridge) return [];
    localServerTool = await bridge.tool();
    const candidates = await bridge.candidates();
    if (candidates.length === 0) {
      showLocalServerDialog = true;
      return [];
    }

    const connectedServerIds: string[] = [];
    for (const candidate of candidates) {
      const transport: ServerTransport = { kind: "local", instance: candidate.instance };
      const url = nativeServerUrl(transport);
      try {
        const info = await createApiClient({ baseUrl: url, native: transport }).getInfo();
        const connection = await registry.ensureServer({
          url,
          transport,
          label: `Local ${candidate.instance}`,
          auth: "none",
          serverId: info.serverId,
        });
        connectedServerIds.push(connection.config.id);
      } catch (err) {
        localServerMessage = `Could not connect to local ptys instance ${candidate.instance}. ${describeConnectionFailure(err)}`;
      }
    }
    if (connectedServerIds.length > 0) {
      showLocalServerDialog = false;
      localServerMessage = "";
      // Local discovery also mirrors its failure into the app-wide alert.
      // Clear only that alert on recovery, leaving unrelated errors visible.
      clearError("local-discovery");
      return connectedServerIds;
    }
    if (localServerMessage) {
      showError(localServerMessage, "local-discovery");
    }
    return [];
  }

  async function retryLocalServers(): Promise<void> {
    localServerBusy = true;
    localServerMessage = "";
    try { await discoverLocalServers(); } catch (err) { localServerMessage = err instanceof Error ? err.message : String(err); }
    finally { localServerBusy = false; }
  }

  async function installLocalServer(): Promise<void> {
    const bridge = await getLocalServerBridge();
    if (!bridge) return;
    localServerBusy = true;
    localServerMessage = "";
    try {
      const result = await bridge.install();
      if (!result.ok) localServerMessage = result.message ?? "npm could not install ptys.";
      else await discoverLocalServers();
    } catch (err) { localServerMessage = err instanceof Error ? err.message : String(err); }
    finally { localServerTool = await bridge.tool(); localServerBusy = false; }
  }

  async function startLocalServer(): Promise<void> {
    const bridge = await getLocalServerBridge();
    if (!bridge) return;
    localServerBusy = true;
    localServerMessage = "";
    try {
      const knownInstances = new Set((await bridge.candidates()).map((candidate) => candidate.instance));
      const result = await bridge.start();
      if (!result.ok) { localServerMessage = result.message ?? "ptys could not start the local daemon."; return; }
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const connectedServerIds = await discoverLocalServers();
        const startedServerId = connectedServerIds.find((id) => {
          const config = registry.get(id)?.config;
          return config?.transport?.kind === "local" && !knownInstances.has(config.transport.instance);
        });
        if (startedServerId) {
          await openServerHomeProject(startedServerId, bridge.home);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      localServerMessage = "ptys started, but Choux could not connect yet. Retry in a moment.";
    } catch (err) { localServerMessage = err instanceof Error ? err.message : String(err); }
    finally { localServerBusy = false; }
  }

  async function openServerHomeProject(serverId: string, home: () => Promise<string | undefined>): Promise<void> {
    const config = registry.get(serverId)?.config;
    if (!config) return;
    const api = apiFor(config, undefined);
    try {
      await openHomeProject({
        getInfo: api.getInfo,
        home,
        createWorkspace: api.createWorkspace,
        startSession: (workspaceId) => startDefaultSession(serverId, workspaceId),
      });
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err), "session-create");
    }
  }

  const SERVER_INFO_WAIT_ATTEMPTS = 60;
  const SERVER_INFO_WAIT_MS = 250;

  async function waitForServerInfo(serverId: string): Promise<boolean> {
    for (let attempt = 0; attempt < SERVER_INFO_WAIT_ATTEMPTS; attempt += 1) {
      if (registry.get(serverId)?.info !== undefined) return true;
      await new Promise((resolve) => setTimeout(resolve, SERVER_INFO_WAIT_MS));
    }
    return false;
  }

  async function ensureWslServer(transport: WslTransport): Promise<string> {
    const connection = await registry.ensureServer({ url: nativeServerUrl(transport), transport, auth: "none" });
    return connection.config.id;
  }

  function selectWslDistro(name: string | undefined): void {
    wslDistro = name;
    wslUser = "";
    wslProbe = undefined;
    wslMessage = "";
  }

  async function refreshWslStatus(bridge: WslBridge): Promise<WslStatus> {
    const status = await bridge.status();
    wslStatus = status;
    if (!status.distros.some((distro) => distro.name === wslDistro)) selectWslDistro(defaultWslDistro(status.distros)?.name);
    return status;
  }

  async function startWslDiscovery(bridge: WslBridge): Promise<void> {
    wslBridge = bridge;
    try {
      const status = await refreshWslStatus(bridge);
      const found = await discoverWslServers(status, { bridge, ensureServer: ensureWslServer });
      const configured = registry.servers.some((conn) => transportKind(conn.config.transport) === "wsl");
      if (found.length === 0 && !configured) showWslDialog = true;
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err), "local-discovery");
    }
  }

  async function runWslStep(step: (bridge: WslBridge) => Promise<void>): Promise<void> {
    const bridge = wslBridge;
    if (!bridge || wslBusy) return;
    wslBusy = true;
    wslMessage = "";
    try { await step(bridge); } catch (err) { wslMessage = err instanceof Error ? err.message : String(err); }
    finally { wslBusy = false; }
  }

  async function checkWslDistro(bridge: WslBridge): Promise<void> {
    const distro = wslDistro;
    if (distro === undefined) return;
    wslProbe = undefined;
    const probe = await bridge.probe(distro, wslUser.trim() || undefined);
    if (wslDistro !== distro) return;
    wslProbe = probe;
    wslUser = probe.user;
    await refreshWslStatus(bridge);
  }

  async function installWslPtys(bridge: WslBridge): Promise<void> {
    const distro = wslDistro;
    const probe = wslProbe;
    if (distro === undefined || probe === undefined) return;
    await bridge.install(wslHost(distro, probe));
    await checkWslDistro(bridge);
  }

  async function startWslPtys(bridge: WslBridge): Promise<void> {
    const distro = wslDistro;
    const probe = wslProbe;
    if (distro === undefined || probe === undefined) return;
    const host = wslHost(distro, probe);
    await bridge.start(host, DEFAULT_INSTANCE);
    await refreshWslStatus(bridge);
    const serverId = await ensureWslServer(wslTransport(host, DEFAULT_INSTANCE));
    showWslDialog = false;
    if (await waitForServerInfo(serverId)) {
      await openServerHomeProject(serverId, () => bridge.home(host));
      return;
    }
    const failure = registry.get(serverId)?.connectionError;
    showError(`ptys started in ${distro}, but Choux could not connect to it yet.${failure ? ` ${failure}` : ""}`, "local-discovery");
  }

  async function handleSaveTerminalSettings(settings: TerminalSettings): Promise<void> {
    await saveTerminalSettings(settings);
    terminalSettings = { ...settings, theme: { ...settings.theme } };
  }

  async function handleSuspendGlobalShortcut(suspended: boolean): Promise<void> {
    await applyGlobalShortcut(suspended ? { ...globalShortcut, enabled: false } : globalShortcut);
  }

  async function handleSaveGlobalShortcut(settings: GlobalShortcutSettings): Promise<string | undefined> {
    const failure = await applyGlobalShortcut(settings);
    if (failure) return failure;
    await saveGlobalShortcutSettings(settings);
    globalShortcut = { ...settings };
    return undefined;
  }

  async function handleSaveEventSettings(settings: EventSettings): Promise<void> {
    await saveEventSettings(settings);
    eventSettings = { ...settings };
  }

  async function handleSelectUpdateChannel(channel: UpdateChannel): Promise<void> {
    await saveUpdateChannel(channel);
    appUpdateWatch.setChannel(channel);
  }

  async function handleSaveKeybindings(overrides: KeybindingOverrides): Promise<void> {
    await saveKeybindingOverrides(overrides);
    keybindingOverrides = { ...overrides };
  }

  async function handleSaveSessionProfiles(profiles: SessionProfiles): Promise<void> {
    await saveSessionProfiles(profiles);
    sessionProfiles = normalizeSessionProfiles(profiles);
  }
</script>

<main>
  <Shell
    {workspaces}
    {sessions}
    {selectedServerId}
    {selectedWorkspaceId}
    {focusedSessionId}
    {focusedDims}
    {terminalTitles}
    {focusedConnectionState}
    clientProtocolVersion={PROTOCOL_VERSION}
    serverProtocolVersion={attachProtocolMismatch ?? serverInfo?.protocol}
    onSelectWorkspace={selectWorkspace}
    onSelectSession={(session) => {
      if (selectedServerId) attention.open({ serverId: selectedServerId, sessionId: session.id, workspaceId: session.workspaceId });
    }}
    onOpenTmuxWindow={async (session, window) => {
      if (!selectedServerId) return false;
      return attention.openWindow({ serverId: selectedServerId, sessionId: session.id, workspaceId: session.workspaceId }, window);
    }}
    paneNotice={shownPaneNotice}
    onRenameSession={(session) => sessionToRename = session}
    onRemoveSession={(session) => void handleRemoveSessions([session])}
    onRemoveSessions={(sessions) => void handleRemoveSessions(sessions)}
    onStopSession={(session) => void handleSignalSession(session, "SIGTERM")}
    onForceKillSession={(session) => void handleSignalSession(session, "SIGKILL")}
    onRestartSession={handleRestartSession}
    onMoveSession={(session, workspaceId) => void handleMoveSession(session, workspaceId)}
    onStartDefaultSession={handleStartDefaultSession}
    onNewSession={() => { newSessionError = ""; newSessionDialogGeneration += 1; showNewSessionDialog = true; }}
    onAddWorkspace={openAddWorkspaceDialog}
    onCloseWorkspace={(serverId, workspaceId) => void handleCloseWorkspace(serverId, workspaceId)}
    sessionProfiles={sessionProfiles.profiles}
    onLaunchProfile={handleLaunchProfile}
    {settingsOpen}
    onToggleSettings={() => settingsOpen = !settingsOpen}
    onLayoutChange={() => layoutRevision += 1}
    keybindings={keybindingsByAccelerator(resolvedKeybindings)}
    nativeTransports={isTauriRuntime()}
    wsl={wslTools}
  >
    {#snippet pane()}
      {#if settingsOpen}
        <SettingsPage
          settings={terminalSettings}
          onSave={handleSaveTerminalSettings}
          onClose={() => settingsOpen = false}
          {globalShortcut}
          globalShortcutSupported={globalShortcutSupported()}
          onSaveGlobalShortcut={handleSaveGlobalShortcut}
          onSuspendGlobalShortcut={handleSuspendGlobalShortcut}
          {eventSettings}
          onSaveEventSettings={handleSaveEventSettings}
          {keybindingOverrides}
          isMac={isMacPlatform()}
          onSaveKeybindings={handleSaveKeybindings}
          {sessionProfiles}
          onSaveSessionProfiles={handleSaveSessionProfiles}
          newProfileId={randomId}
          copyText={writeClipboardText}
          openUrl={openExternalUrl}
          appUpdate={appUpdateWatch}
          onCheckForUpdates={() => void appUpdateWatch.checkNow()}
          onInstallUpdate={() => void appUpdateWatch.install()}
          onSelectUpdateChannel={(channel) => void handleSelectUpdateChannel(channel)}
        />
      {:else}
        <div class="attach-container" bind:this={mainContainer}>
          {#if focusedSessionId && conn && canAttach(resolvedCredential, conn.config)}
            {#key `${focusedSessionId} ${conn.config.id} ${serverAddressKey(conn.config)}`}
              <AttachPane
                baseUrl={conn.config.url}
                native={conn.config.transport}
                token={resolvedToken}
                sessionId={focusedSessionId}
                serverId={conn.config.id}
                theme={terminalSettings.theme}
                fontSize={terminalSettings.fontSize}
                copyOnSelect={terminalSettings.copyOnSelect}
                {layoutRevision}
                onDims={handleFocusedDims}
                onConnectionState={handleFocusedConnectionState}
                onProtocolMismatch={handleAttachProtocolMismatch}
              />
            {/key}
          {:else if !hasServers}
            <div class="empty-pane">No servers configured. Open the server manager (top-right) to add one.</div>
          {:else}
            <div class="empty-pane">Select a session</div>
          {/if}
        </div>
      {/if}
    {/snippet}
  </Shell>
  {#if error}
    <div class="error" role="alert">
      <span>{error}</span>
      <button type="button" aria-label="Dismiss error" onclick={() => clearError()}>×</button>
    </div>
  {/if}
  <NewSessionDialog
    open={showNewSessionDialog}
    workspace={selectedWorkspace}
    serverId={selectedServerId}
    onClose={() => showNewSessionDialog = false}
    onCreate={(input) => handleCreate(input, newSessionDialogGeneration)}
    onBrowse={browseDirectories}
    error={newSessionError}
    profiles={sessionProfiles.profiles}
  />
  <RenameSessionDialog
    open={sessionToRename !== undefined}
    session={sessionToRename}
    onRename={handleRenameSession}
    onClose={() => sessionToRename = undefined}
  />
  <AddWorkspaceDialog
    open={showAddWorkspaceDialog}
    onCreate={handleAddWorkspace}
    onBrowse={browseDirectories}
    onClose={() => showAddWorkspaceDialog = false}
    error={addWorkspaceError}
  />
  <LocalServerDialog
    open={showLocalServerDialog}
    toolAvailable={localServerTool.available}
    npmAvailable={localServerTool.npmAvailable}
    busy={localServerBusy}
    message={localServerMessage || localServerTool.message}
    onInstall={() => void installLocalServer()}
    onStart={() => void startLocalServer()}
    onRetry={() => void retryLocalServers()}
    onClose={() => showLocalServerDialog = false}
  />
  <WslServerDialog
    open={showWslDialog}
    status={wslStatus}
    distro={wslDistro}
    user={wslUser}
    probe={wslProbe}
    busy={wslBusy}
    message={wslMessage}
    onSelectDistro={selectWslDistro}
    onUserInput={(user) => { wslUser = user; wslProbe = undefined; }}
    onCheck={() => void runWslStep(checkWslDistro)}
    onInstall={() => void runWslStep(installWslPtys)}
    onStart={() => void runWslStep(startWslPtys)}
    onRetry={() => void runWslStep(async (bridge) => { await refreshWslStatus(bridge); })}
    onClose={() => showWslDialog = false}
  />
</main>

<style>
  main {
    display: flex;
    flex-direction: column;
    height: 100%;
  }

  .error {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    color: #e05252;
    padding: var(--sp-2) var(--sp-3);
    background: var(--bg-elevated);
    border-bottom: 1px solid var(--border);
  }

  .error button {
    flex: none;
    border: 0;
    padding: 0 var(--sp-1);
    color: inherit;
    background: transparent;
    cursor: pointer;
    font-size: 1.1rem;
    line-height: 1;
  }

  .error button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .attach-container {
    width: 100%;
    height: 100%;
    min-height: 0;
    overflow: hidden;
  }

  .empty-pane {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
    color: var(--fg-dim);
    font-size: 0.9rem;
  }
</style>

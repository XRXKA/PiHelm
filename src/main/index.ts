import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { app, BrowserWindow, shell } from "electron";
import { is } from "@electron-toolkit/utils";
import { ipcChannels } from "../shared/ipc";
import { APP_ID, APP_NAME, resolveAppUserDataDir } from "./appIdentity";
import { acquireVersionSingleInstance } from "./singleInstance";
import { SettingsStore } from "./settings/SettingsStore";
import { WorkspaceStore } from "./workspaces/WorkspaceStore";
import { WorkspaceProvisioner } from "./workspaces/WorkspaceProvisioner";
import { GitReviewService } from "./git/GitReviewService";
import { GitRefsWatcher } from "./git/GitRefsWatcher";
import { DocxParserCache } from "./documents/DocxParser";
import { WorkspaceFileService } from "./documents/WorkspaceFileService";
import { WorkspaceSearchService } from "./documents/WorkspaceSearchService";
import { resolveDefaultLogRoot, TerminalManager } from "./terminal/TerminalManager";
import { SessionStore } from "./sessions/SessionStore";
import { PiLocator } from "./pi/PiLocator";
import { PiRuntimeManager } from "./pi/PiRuntimeManager";
import { registerIpcHandlers } from "./ipc/registerIpc";

const isE2E = process.env.PIHELM_E2E === "1";

// Configure isolated PiHelm identity and userData BEFORE ready.
app.setName(APP_NAME);
if (process.platform === "win32") {
	app.setAppUserModelId(APP_ID);
}

if (isE2E) {
	const e2eHome = process.env.PIHELM_E2E_HOME_DIR?.trim();
	if (e2eHome && isAbsolute(e2eHome)) {
		app.setPath("home", e2eHome);
	}
	app.commandLine.appendSwitch("disable-background-timer-throttling");
	app.commandLine.appendSwitch("disable-renderer-backgrounding");
	app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
	app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
}

const userDataDir = resolveAppUserDataDir({
	appData: app.getPath("appData"),
	isPackaged: app.isPackaged,
});
app.setPath("userData", userDataDir);

let mainWindow: BrowserWindow | null = null;
let runtimeManager: PiRuntimeManager | null = null;
let terminalManager: TerminalManager | null = null;
let gitRefsWatcher: GitRefsWatcher | null = null;
let quitting = false;

const lock = acquireVersionSingleInstance(userDataDir, app.getVersion(), () => {
	if (mainWindow && !mainWindow.isDestroyed()) {
		if (mainWindow.isMinimized()) mainWindow.restore();
		mainWindow.focus();
	}
});

if (!lock.isPrimary) {
	app.exit(0);
}

function createWindow(): BrowserWindow {
	const win = new BrowserWindow({
		width: 1280,
		height: 820,
		minWidth: 920,
		minHeight: 600,
		title: APP_NAME,
		backgroundColor: "#0f1115",
		show: false,
		...(isE2E ? { x: -10000, y: -10000 } : {}),
		webPreferences: {
			preload: join(__dirname, "../preload/index.js"),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
		},
	});

	win.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:\/\//i.test(url)) {
			void shell.openExternal(url);
		}
		return { action: "deny" };
	});

	win.once("ready-to-show", () => {
		if (isE2E) {
			win.showInactive();
		} else {
			win.show();
		}
	});

	if (is.dev && process.env.ELECTRON_RENDERER_URL) {
		void win.loadURL(process.env.ELECTRON_RENDERER_URL);
	} else {
		void win.loadFile(join(__dirname, "../renderer/index.html"));
	}

	return win;
}

async function bootstrap(): Promise<void> {
	const settingsStore = new SettingsStore(userDataDir);
	const workspaceStore = new WorkspaceStore(userDataDir);
	const workspaceProvisioner = new WorkspaceProvisioner(userDataDir, workspaceStore);
	const gitReviewService = new GitReviewService(workspaceStore);
	const sessionStore = new SessionStore(userDataDir);
	const docxCache = new DocxParserCache();
	const workspaceFileService = new WorkspaceFileService(workspaceStore, docxCache);
	const workspaceSearchService = new WorkspaceSearchService(workspaceFileService, sessionStore);
	const piLocator = new PiLocator();

	await Promise.all([
		settingsStore.load(),
		workspaceStore.load(),
		workspaceProvisioner.load(),
		sessionStore.load(),
	]);
	await workspaceProvisioner.reconcileJournalOnStartup();

	gitRefsWatcher = new GitRefsWatcher((workspaceId) => {
		gitReviewService.invalidateWorkspace(workspaceId);
		workspaceSearchService.invalidateWorkspace(workspaceId);
		if (mainWindow && !mainWindow.isDestroyed()) {
			mainWindow.webContents.send(ipcChannels.eventGitChanged, { workspaceId });
		}
	});
	for (const ws of workspaceStore.list()) {
		if (ws.isGitRepo) gitRefsWatcher.watch(ws.workspaceId, ws.rootPath);
	}

	const mockDeviceCandidates = [
		join(app.getAppPath(), "e2e/mock-device-cli.cjs"),
		join(__dirname, "../../e2e/mock-device-cli.cjs"),
	];
	const mockDeviceScriptPath = mockDeviceCandidates.find((p) => existsSync(p)) ?? mockDeviceCandidates[0];
	const terminalExtensionCandidates = [
		...(process.resourcesPath ? [join(process.resourcesPath, "extensions/pihelm-shared-terminal.ts")] : []),
		join(app.getAppPath(), "resources/extensions/pihelm-shared-terminal.ts"),
		join(__dirname, "../../resources/extensions/pihelm-shared-terminal.ts"),
	];
	const terminalExtensionPath = terminalExtensionCandidates.find((p) => existsSync(p));
	terminalManager = new TerminalManager({
		logRoot: resolveDefaultLogRoot(userDataDir),
		mockDeviceScriptPath,
		retentionDays: settingsStore.get().logRetentionDays,
		isRuntimeAlive: (runtime) => runtimeManager?.isCurrentIdentity(runtime) ?? false,
		getTaskForSession: (sessionId) => {
			const task = sessionStore.getTaskBySessionId(sessionId);
			return task ? { taskId: task.taskId, accessMode: task.accessMode } : undefined;
		},
		callbacks: {
			onOutput: (evt) => {
				if (mainWindow && !mainWindow.isDestroyed()) {
					mainWindow.webContents.send(ipcChannels.eventTerminalOutput, evt);
				}
			},
			onState: (snap) => {
				if (mainWindow && !mainWindow.isDestroyed()) {
					mainWindow.webContents.send(ipcChannels.eventTerminalState, snap);
				}
			},
			onExit: (evt) => {
				if (mainWindow && !mainWindow.isDestroyed()) {
					mainWindow.webContents.send(ipcChannels.eventTerminalExit, evt);
				}
			},
			onClosed: (evt) => {
				if (mainWindow && !mainWindow.isDestroyed()) {
					mainWindow.webContents.send(ipcChannels.eventTerminalClosed, evt);
				}
			},
		},
	});

	runtimeManager = new PiRuntimeManager(
		workspaceStore,
		sessionStore,
		piLocator,
		() => settingsStore.get().customPiPath,
		{
			onEvent: (env) => {
				if (mainWindow && !mainWindow.isDestroyed()) {
					mainWindow.webContents.send(ipcChannels.eventRuntime, env);
				}
			},
			onState: (state) => {
				if (mainWindow && !mainWindow.isDestroyed()) {
					mainWindow.webContents.send(ipcChannels.eventRuntimeState, state);
				}
			},
			onUiRequest: (req) => {
				if (mainWindow && !mainWindow.isDestroyed()) {
					mainWindow.webContents.send(ipcChannels.eventUiRequest, req);
				}
			},
			onTerminalRequest: (identity, req) => terminalManager!.handleProtocolRequest(identity, req),
			onRuntimeAborted: (identity) => {
				terminalManager?.cancelRuntimeDrafts(identity, "agent_aborted");
			},
			onRuntimeEnded: (identity, reason) => {
				terminalManager?.revokeRuntimeGrants(identity, reason);
			},
			onSessionMetadataChanged: () => {
				if (mainWindow && !mainWindow.isDestroyed()) {
					mainWindow.webContents.send(ipcChannels.eventSessionsChanged, sessionStore.listAll());
				}
			},
		},
		terminalExtensionPath,
	);

	registerIpcHandlers({
		getWindow: () => mainWindow,
		userDataDir,
		settingsStore,
		workspaceStore,
		workspaceProvisioner,
		gitReviewService,
		gitRefsWatcher,
		workspaceFileService,
		workspaceSearchService,
		terminalManager,
		sessionStore,
		piLocator,
		runtimeManager,
	});

	mainWindow = createWindow();
	mainWindow.on("closed", () => {
		mainWindow = null;
	});
}

void app.whenReady().then(bootstrap);

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") {
		app.quit();
	}
});

app.on("before-quit", (event) => {
	if (quitting) return;
	quitting = true;
	gitRefsWatcher?.dispose();
	gitRefsWatcher = null;
	if (runtimeManager || terminalManager) {
		event.preventDefault();
		void Promise.all([
			runtimeManager?.disposeAll() ?? Promise.resolve(),
			terminalManager?.disposeAll() ?? Promise.resolve(),
		]).finally(() => {
			lock.dispose();
			app.quit();
		});
	} else {
		lock.dispose();
	}
});

app.on("will-quit", () => {
	gitRefsWatcher?.dispose();
	lock.dispose();
});

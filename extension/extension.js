// extension.js
const vscode = require("vscode");
const axios = require("axios");
const os = require("os");
const path = require("path");

// --------- state ----------
const state = {
  timer: undefined,
  lastActivityMs: Date.now(),
  startedMs: undefined,
  bufferedMinutes: 0,
  lastKnownFile: "unknown",
  linesAdded: 0,
  linesRemoved: 0,
  activeTerminalCount: vscode.window.terminals.length,
  lastTerminalCommand: "unknown",
  lastCommandTimestamp: null,
  isPaused: false,
  pauseTimeoutMs: 2 * 60 * 1000,
  // ── Terminal analytics (matches backend schema exactly) ──
  totalCommands: 0,
  terminalErrorCount: 0,
  successfulCommands: 0,
  failedCommands: 0,
  buildRuns: 0,
  testRuns: 0,
  successfulBuilds: 0,
  failedBuilds: 0,
  debuggingSessions: 0,
  commandUsage: { git: 0, npm: 0, node: 0, python: 0, docker: 0, gcc: 0, java: 0, pip: 0, misc: 0 },
  gitActivity: { commits: 0, pushes: 0, pulls: 0, checkouts: 0, merges: 0, clones: 0 },
  repeatedFailedCommands: [],
  // Internal: track repeated failures
  _failureMap: new Map(),
};

// Track previous line counts per file
const lineCounts = new Map();
const diagnosticState = new Map();
let telemetryInitialized = false;

// --------- config helpers ----------
function getCfg() {
  const cfg = vscode.workspace.getConfiguration("codetrackr");
  return {
    apiBase: cfg.get("apiBase") || "http://127.0.0.1:5050",
    userId: cfg.get("userId") || safeUsername(),
    apiKey: cfg.get("apiKey") || "",
    // flush every 30 seconds
    flushIntervalSeconds: 30,
    // minimum 0.1 minute (6 seconds) of coding before flush
    minFlushMinutes: 0.1,
  };
}      
        
function safeUsername() {
  try {
    return os.userInfo().username || "unknown";
  } catch {
    return "unknown";
  }
}

// --------- helpers ----------
function getFileMeta(filePath) {
  if (!filePath) return {};
  const ext = path.extname(filePath).toLowerCase();
  const projectName =
    vscode.workspace.name ||
    path.basename(vscode.workspace.rootPath || path.dirname(filePath));
  const language =
    vscode.window.activeTextEditor?.document?.languageId || "unknown";
  return { fileType: ext, projectName, language };
}

function markActivity(fileNameMaybe) {
  const wasIdleOrPaused = state.isPaused;
  
  state.lastActivityMs = Date.now();
  
  // Resume tracking if it was paused
  if (state.isPaused) {
    state.isPaused = false;
    // Start a new tracking session
    state.startedMs = Date.now();
    state.bufferedMinutes = 0;
    console.log("CodeTrackr: Activity resumed after idle period");
    vscode.window.setStatusBarMessage("CodeTrackr: Tracking resumed ▶️", 2000);
  }
  
  if (fileNameMaybe) {
    state.lastKnownFile = fileNameMaybe;
  } else {
    const active = vscode.window.activeTextEditor?.document?.fileName;
    if (active) state.lastKnownFile = active;
  }
}

// Initialize or update line count for a document
function initLineCountForDocument(doc) {
  if (!doc || !doc.fileName) return;
  try {
    lineCounts.set(doc.fileName, doc.lineCount);
  } catch {
    // ignore
  }
}

// ── Git subcommand detection ────────────────────────────────────────────────
const GIT_ACTIONS = new Set(["commit", "push", "pull", "checkout", "merge", "clone"]);
const BUILD_PATTERNS = ["npm run build", "pnpm build", "yarn build", "gcc", "g++", "clang", "javac", "mvn package", "cargo build", "go build"];
const TEST_PATTERNS  = ["npm test", "pnpm test", "yarn test", "jest", "pytest", "mvn test", "go test", "cargo test"];
const DEBUG_PATTERNS = ["--inspect", "debugpy", "-m pdb", "gdb", "node inspect"];

function detectGitAction(commandLine) {
  const trimmed = commandLine.trim().toLowerCase();
  const parts = trimmed.split(/\s+/);
  if (parts[0] !== "git" || parts.length < 2) return null;
  return GIT_ACTIONS.has(parts[1]) ? parts[1] : null;
}

function classifyCommandCategory(commandLine) {
  const base = commandLine.trim().toLowerCase().split(/\s+/)[0];
  if (base === "git")                         return "git";
  if (["npm", "pnpm", "yarn"].includes(base)) return "npm";
  if (base === "node")                        return "node";
  if (["python", "python3"].includes(base))   return "python";
  if (base === "docker")                      return "docker";
  if (["gcc", "g++", "clang", "clang++"].includes(base)) return "gcc";
  if (["java", "javac"].includes(base))       return "java";
  if (["pip", "pip3"].includes(base))         return "pip";
  return "misc";
}

function startsWithAny(str, patterns) {
  const s = str.trim().toLowerCase();
  return patterns.some(p => s.startsWith(p.toLowerCase()));
}

function trackFailure(sanitized) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const rec = state._failureMap.get(sanitized) || { command: sanitized, timestamps: [] };
  rec.timestamps = rec.timestamps.filter(ts => now - ts <= windowMs);
  rec.timestamps.push(now);
  state._failureMap.set(sanitized, rec);
}

function collectRepeatedFailures() {
  const out = [];
  state._failureMap.forEach(rec => {
    if (rec.timestamps.length >= 2) out.push({ command: rec.command, count: rec.timestamps.length });
  });
  return out.sort((a, b) => b.count - a.count).slice(0, 5);
}

// In-flight map for pairing start→end events to get exit codes
const inFlight = new WeakMap();

function recomputeErrorCount() {
  let total = 0;
  for (const messages of diagnosticState.values()) {
    total += messages.size;
  }
  state.errorCount = total;
}

function trackDiagnosticsForUri(uri) {
  const currentDiagnostics = vscode.languages
    .getDiagnostics(uri)
    .filter((diagnostic) => diagnostic.severity === vscode.DiagnosticSeverity.Error);

  const uriKey = uri.toString();
  const previousMessages = diagnosticState.get(uriKey) || new Set();
  const currentMessages = new Set();

  currentDiagnostics.forEach((diagnostic) => {
    const diagnosticKey = `${diagnostic.source || "unknown"}|${diagnostic.message}|${diagnostic.range.start.line}|${diagnostic.range.start.character}`;
    currentMessages.add(diagnosticKey);

    if (!previousMessages.has(diagnosticKey)) {
      const source = diagnostic.source || "unknown";
      console.log(`❌ Error detected: ${source} - ${diagnostic.message.substring(0, 50)}`);
    }
  });

  previousMessages.forEach((diagnosticKey) => {
    if (!currentMessages.has(diagnosticKey)) {
      console.log(`✅ Error resolved in ${uri.fsPath}`);
    }
  });

  if (currentMessages.size > 0) {
    diagnosticState.set(uriKey, currentMessages);
  } else {
    diagnosticState.delete(uriKey);
  }

  recomputeErrorCount();
}

function initializeTelemetry(context) {
  if (telemetryInitialized) return;
  telemetryInitialized = true;

  state.activeTerminalCount = vscode.window.terminals.length;

  try {
    const existingDiagnostics = vscode.languages.getDiagnostics();
    existingDiagnostics.forEach(([uri]) => trackDiagnosticsForUri(uri));
  } catch {
    // ignore
  }

  context.subscriptions.push(
    vscode.languages.onDidChangeDiagnostics((event) => {
      event.uris.forEach((uri) => trackDiagnosticsForUri(uri));
    })
  );

  context.subscriptions.push(
    vscode.window.onDidOpenTerminal(() => {
      state.activeTerminalCount += 1;
      console.log(`CodeTrackr: Terminal opened (active=${state.activeTerminalCount})`);
    }),
    vscode.window.onDidCloseTerminal(() => {
      state.activeTerminalCount = Math.max(0, state.activeTerminalCount - 1);
      console.log(`CodeTrackr: Terminal closed (active=${state.activeTerminalCount})`);
    })
  );

  if (typeof vscode.window.onDidStartTerminalShellExecution === "function") {
    context.subscriptions.push(
      vscode.window.onDidStartTerminalShellExecution((event) => {
        const commandLine = event?.execution?.commandLine?.value?.trim() || "";
        if (!commandLine) return;

        // Store start metadata for exit-code pairing
        inFlight.set(event.execution, { command: commandLine, startTime: Date.now() });

        state.lastTerminalCommand = commandLine;
        state.lastCommandTimestamp = new Date().toISOString();
        console.log(`🖥️  Terminal command: ${commandLine}`);
        
        // Wake up tracking if paused! Terminal usage is activity.
        markActivity();
      }),
      vscode.window.onDidEndTerminalShellExecution((event) => {
        const meta = inFlight.get(event.execution);
        const commandLine = meta?.command || event?.execution?.commandLine?.value?.trim() || "";
        if (!commandLine) return;

        const exitCode = event.exitCode ?? 0;
        const category  = classifyCommandCategory(commandLine);
        const gitAction = detectGitAction(commandLine);
        const isBuild   = startsWithAny(commandLine, BUILD_PATTERNS);
        const isTest    = startsWithAny(commandLine, TEST_PATTERNS);
        const isDebug   = DEBUG_PATTERNS.some(p => commandLine.toLowerCase().includes(p));

        state.totalCommands += 1;
        if (category in state.commandUsage) state.commandUsage[category] += 1;

        if (exitCode === 0) {
          state.successfulCommands += 1;
        } else {
          state.failedCommands     += 1;
          state.terminalErrorCount += 1;
          trackFailure(commandLine.slice(0, 60));
        }

        if (isBuild) {
          state.buildRuns += 1;
          if (exitCode === 0) state.successfulBuilds += 1;
          else                state.failedBuilds     += 1;
        }
        if (isTest)  state.testRuns         += 1;
        if (isDebug) state.debuggingSessions += 1;

        if (gitAction) {
          switch (gitAction) {
            case "commit":   state.gitActivity.commits   += 1; break;
            case "push":     state.gitActivity.pushes    += 1; break;
            case "pull":     state.gitActivity.pulls     += 1; break;
            case "checkout": state.gitActivity.checkouts += 1; break;
            case "merge":    state.gitActivity.merges    += 1; break;
            case "clone":    state.gitActivity.clones    += 1; break;
          }
        }

        console.log(`✅ Cmd done [exit=${exitCode}] cat=${category}${gitAction ? ` git=${gitAction}` : ""}: ${commandLine.slice(0,50)}`);
      })
    );
  }
}

function getFlushAnalysis() {
  const successRate     = state.totalCommands > 0 ? Math.round((state.successfulCommands / state.totalCommands) * 100) : 0;
  const buildSuccessRate = state.buildRuns > 0    ? Math.round((state.successfulBuilds   / state.buildRuns)    * 100) : 0;

  return {
    // Top-level fields (match backend Activity.terminalAnalytics schema)
    totalCommands:     state.totalCommands,
    terminalErrorCount: state.terminalErrorCount,
    successfulCommands: state.successfulCommands,
    failedCommands:    state.failedCommands,
    successRate,
    buildRuns:         state.buildRuns,
    testRuns:          state.testRuns,
    successfulBuilds:  state.successfulBuilds,
    failedBuilds:      state.failedBuilds,
    buildSuccessRate,
    debuggingSessions: state.debuggingSessions,
    commandUsage:      { ...state.commandUsage },
    gitActivity:       { ...state.gitActivity },
    repeatedFailedCommands: collectRepeatedFailures(),
    lastCommand:          state.lastTerminalCommand,
    lastCommandTimestamp: state.lastCommandTimestamp,
  };
}

function resetTerminalState() {
  state.totalCommands      = 0;
  state.terminalErrorCount = 0;
  state.successfulCommands = 0;
  state.failedCommands     = 0;
  state.buildRuns          = 0;
  state.testRuns           = 0;
  state.successfulBuilds   = 0;
  state.failedBuilds       = 0;
  state.debuggingSessions  = 0;
  state.commandUsage       = { git: 0, npm: 0, node: 0, python: 0, docker: 0, gcc: 0, java: 0, pip: 0, misc: 0 };
  state.gitActivity        = { commits: 0, pushes: 0, pulls: 0, checkouts: 0, merges: 0, clones: 0 };
  state.repeatedFailedCommands = [];
  state._failureMap.clear();
}

// --------- backend calls ----------
async function sendActivity(minutes, fileOpened) {
  const { apiBase } = getCfg();

  const fullPath =
    fileOpened ||
    vscode.window.activeTextEditor?.document?.fileName ||
    "unknown";
  const { fileType, projectName, language } = getFileMeta(fullPath);

  const payload = {
    timestamp: new Date().toISOString(),
    fileName: path.basename(fullPath),
    fileType,
    projectName,
    language,
    duration: Number((minutes * 60).toFixed(0)),
    linesAdded: state.linesAdded,
    linesRemoved: state.linesRemoved,
    terminalAnalytics: getFlushAnalysis(),  // ← send as terminalAnalytics (not analysis)
  };

  const headers = {
    "Content-Type": "application/json"
  };

  console.log("CodeTrackr: Preparing to send payload:", JSON.stringify(payload, null, 2));
  console.log("CodeTrackr: Using API base:", apiBase);
  console.log("CodeTrackr: Authentication disabled (testing mode)");

  try {
    const res = await axios.post(`${apiBase}/api/extension/track`, payload, {
      headers,
    });
    console.log("✅ Flushed:", {
      response: res.data,
      analysis: getFlushAnalysis(),
    });
    vscode.window.setStatusBarMessage("CodeTrackr: Activity tracked ✅", 2000);
    // Reset terminal counters after a successful flush
    resetTerminalState();
  } catch (err) {
    const errorMsg = err?.response?.data?.message || err?.message || err;
    const statusCode = err?.response?.status || 'Unknown';
    console.error("❌ Upload failed:", errorMsg);
    console.error("❌ Status code:", statusCode);
    console.error("❌ Full error:", err?.response?.data || err);
    
    if (err?.response?.status === 400) {
      vscode.window.showErrorMessage(
        `CodeTrackr: ${errorMsg}`,
        "OK"
      );
    } else if (err.code === 'ECONNREFUSED') {
      vscode.window.showErrorMessage(
        "CodeTrackr: Cannot connect to server. Make sure backend is running on " + apiBase,
        "OK"
      );
    } else {
      vscode.window.setStatusBarMessage(`CodeTrackr: flush failed (${statusCode}) 🔁`, 3000);
    }
  } finally {
    // Reset line counters after flush
    state.linesAdded = 0;
    state.linesRemoved = 0;
  }
}

function minutesSince(ms) {
  return (Date.now() - ms) / 60000;
}

// --------- flush handler ----------
async function flushIfNeeded(force = false) {
  if (!state.startedMs) return;

  const elapsedFromStartMin = minutesSince(state.startedMs);
  const idleMin = minutesSince(state.lastActivityMs);
  
  // Don't flush if user has been idle for more than 2 minutes (unless forced)
  if (!force && idleMin >= 2) {
    console.log("CodeTrackr: Skipping flush - user idle for", idleMin.toFixed(2), "minutes");
    return;
  }
  
  const totalBuffered = state.bufferedMinutes + elapsedFromStartMin;
  const { minFlushMinutes } = getCfg();

  if (!force && totalBuffered < minFlushMinutes) return;

  const fileOpened =
    vscode.window.activeTextEditor?.document?.fileName ||
    state.lastKnownFile ||
    "unknown";

  try {
    await sendActivity(totalBuffered, fileOpened);
    state.startedMs = Date.now();
    state.bufferedMinutes = 0;
  } catch {
    state.bufferedMinutes = totalBuffered;
    state.startedMs = Date.now();
  }
}

// --------- core functions ----------
function start(context) {
  if (state.timer) {
    vscode.window.setStatusBarMessage("CodeTrackr: already running ⏱️", 2000);
    return;
  }

  const { flushIntervalSeconds } = getCfg();
  state.startedMs = Date.now();
  markActivity();

  vscode.workspace.textDocuments.forEach(initLineCountForDocument);

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((doc) => {
      initLineCountForDocument(doc);
      markActivity(doc.fileName);
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      initLineCountForDocument(doc);
      markActivity(doc.fileName);
    }),
    vscode.window.onDidChangeActiveTextEditor((ed) => {
      if (ed?.document) {
        initLineCountForDocument(ed.document);
        markActivity(ed.document.fileName);
      }
    })
  );

  // Track line changes accurately using document.lineCount diffs
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      try {
        const doc = event.document;
        const file = doc.fileName;
        const prev = lineCounts.get(file) ?? doc.lineCount;
        const now = doc.lineCount;
        const delta = now - prev;

        if (delta > 0) state.linesAdded += delta;
        else if (delta < 0) state.linesRemoved += Math.abs(delta);

        lineCounts.set(file, now);
      } catch {
        // fallback for safety
        for (const c of event.contentChanges || []) {
          const newLines = (c.text.match(/\n/g) || []).length;
          const removedLines = c.range
            ? c.range.end.line - c.range.start.line
            : 0;
          const net = newLines - removedLines;
          if (net > 0) state.linesAdded += net;
          else if (net < 0) state.linesRemoved += Math.abs(net);
        }
      }
      markActivity(event.document.fileName);
    })
  );

  // Auto flush every 30 seconds
  state.timer = setInterval(() => {
    const idleMin = minutesSince(state.lastActivityMs);
    
    // If we are not paused but have been idle for 2+ minutes, pause tracking.
    if (!state.isPaused && idleMin >= 2) {
      console.log(`CodeTrackr: Idle for ${idleMin.toFixed(2)} minutes. Pausing tracking.`);
      
      // Flush any *active* time that was buffered before the idle period started.
      if (state.startedMs) {
        const activeDurationMs = state.lastActivityMs - state.startedMs;
        const activeDurationMin = activeDurationMs / 60000;

        if (activeDurationMin > getCfg().minFlushMinutes) {
          console.log(`CodeTrackr: Flushing ${activeDurationMin.toFixed(2)} minutes of active time before pausing.`);
          // We send the active duration, not the total elapsed time.
          sendActivity(activeDurationMin, state.lastKnownFile).catch(() => {});
        }
      }
      
      // Now, officially pause.
      state.isPaused = true;
      state.startedMs = undefined;
      state.bufferedMinutes = 0;
      vscode.window.setStatusBarMessage("CodeTrackr: Paused (idle) ⏸️", 4000);
      return;
    }

    // If we are paused, do nothing.
    if (state.isPaused) {
      return;
    }
    
    // If we are not paused and not idle, proceed with a normal flush.
    flushIfNeeded(false).catch(() => {});
  }, flushIntervalSeconds * 1000);

  vscode.window.setStatusBarMessage("CodeTrackr: started ⏳", 3000);
}

function stop() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = undefined;
  }
  state.startedMs = undefined;
  state.bufferedMinutes = 0;
  state.isPaused = false;
  vscode.window.setStatusBarMessage("CodeTrackr: stopped 🛑", 2000);
}

async function flushNow() {
  await flushIfNeeded(true);
}

// --------- API Key Setup ----------
async function promptForApiKey() {
  const apiKey = await vscode.window.showInputBox({
    prompt: "Enter your CodeTrackr API Key",
    placeHolder: "Paste your API key from CodeTrackr dashboard",
    ignoreFocusOut: true,
    password: true,
  });

  if (apiKey && apiKey.trim()) {
    const trimmedKey = apiKey.trim();
    
    // Validate API key format (should be 64 character hex string)
    if (trimmedKey.length !== 64 || !/^[a-f0-9]+$/i.test(trimmedKey)) {
      vscode.window.showWarningMessage(
        "CodeTrackr: API key format looks incorrect. It should be a 64-character hexadecimal string. Do you want to save it anyway?",
        "Save Anyway",
        "Cancel"
      ).then(async (choice) => {
        if (choice === "Save Anyway") {
          await saveAndVerifyApiKey(trimmedKey);
        }
      });
      return;
    }
    
    await saveAndVerifyApiKey(trimmedKey);
  }
}

async function saveAndVerifyApiKey(apiKey) {
  const config = vscode.workspace.getConfiguration("codetrackr");
  await config.update("apiKey", apiKey, vscode.ConfigurationTarget.Global);
  
  console.log("CodeTrackr: API key saved, verifying...");
  
  // Verify the API key
  const verified = await verifyApiKey(apiKey);
  if (verified) {
    vscode.window.showInformationMessage(
      `CodeTrackr: API key configured successfully! Welcome, ${verified.user.name}! 🎉`
    );
    // Start tracking if not already started
    if (!state.timer) {
      const context = globalContext;
      if (context) start(context);
    }
  }
}

async function verifyApiKey(apiKey) {
  try {
    const { apiBase } = getCfg();
    console.log(`CodeTrackr: Verifying API key with ${apiBase}`);
    
    const res = await axios.get(`${apiBase}/api/extension/verify`, {
      headers: { "x-api-key": apiKey.trim() },
      timeout: 10000 // 10 second timeout
    });
    
    console.log("✅ API key verified successfully");
    return res.data;
  } catch (err) {
    console.error("❌ API key verification failed:", err.message);
    
    if (err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT') {
      vscode.window.showErrorMessage(
        "CodeTrackr: Cannot connect to backend server. Make sure it's running on " + getCfg().apiBase,
        "OK"
      );
    } else if (err.response?.status === 401) {
      vscode.window.showErrorMessage(
        "CodeTrackr: Invalid API key. Please check and try again.",
        "Get New Key"
      ).then((selection) => {
        if (selection === "Get New Key") {
          vscode.env.openExternal(vscode.Uri.parse("https://code-trackr-frontend.vercel.app/profile"));
        }
      });
    } else {
      vscode.window.showErrorMessage(
        `CodeTrackr: Verification failed - ${err.message}`,
        "OK"
      );
    }
    return null;
  }
}

async function showApiKeyInfo() {
  await vscode.window.showInformationMessage(
    "CodeTrackr: Authentication is disabled for testing. Activity tracking runs without API keys."
  );
}

// Store context globally for access in promptForApiKey
let globalContext = null;

// --------- VS Code hooks ----------
function activate(context) {
  console.log("💻 CodeTrackr extension activated");
  globalContext = context;

  initializeTelemetry(context);

  // Register commands
  const cmdStart = vscode.commands.registerCommand("codetrackr.start", () =>
    start(context)
  );
  const cmdStop = vscode.commands.registerCommand("codetrackr.stop", () =>
    stop()
  );
  const cmdFlush = vscode.commands.registerCommand("codetrackr.flushNow", () =>
    flushNow()
  );
  const cmdSetupApiKey = vscode.commands.registerCommand("codetrackr.setupApiKey", () =>
    vscode.window.showInformationMessage(
      "CodeTrackr: API key setup is disabled because authentication is turned off for testing."
    )
  );
  const cmdShowInfo = vscode.commands.registerCommand("codetrackr.showInfo", () =>
    showApiKeyInfo()
  );

  context.subscriptions.push(cmdStart, cmdStop, cmdFlush, cmdSetupApiKey, cmdShowInfo);

  vscode.window.setStatusBarMessage(
    "CodeTrackr: Auth disabled (testing mode)",
    4000
  );
  start(context);
}

function deactivate() {
  stop();
}

module.exports = { activate, deactivate };

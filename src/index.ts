#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";
import {
  findBoardReference,
  findBoardReferenceByFqbn,
  listBoardReferences,
  type BoardReference
} from "./boardReference.js";
import {
  arduinoUserDir,
  captureMonitor,
  type MonitorCapture,
  resolveSketchPath,
  runArduinoCli,
  runCommand,
  tryParseJson,
  type ArduinoCliConfig,
  type CommandResult
} from "./arduinoCli.js";
import { PortOperationCoordinator } from "./portCoordinator.js";
import { MAX_RECORD_MS, SerialSessionManager } from "./serialSessions.js";
import {
  backupFirmware,
  checkBackupGate,
  findBuiltImage,
  prepareUploadRecord,
  waitForPortWithUsb,
  boardProperties,
  portUsbIdentity,
  restoreFirmware,
  setUploadRecordBootMarker,
  writeUploadRecord,
  type BoardIdentity,
  type FirmwareDeps,
  type UploadImage
} from "./firmware.js";
import { runSafetyPreflight, type BatterySpec, type PowerSpec, type WiringSignal } from "./safety.js";
import {
  OUTPUT_KINDS,
  checkBaud,
  checkOutputsGate,
  loadProjectConfig,
  resolveTargets,
  type GateResult,
  type ProjectConfig,
  type ResolvedTargets
} from "./projectConfig.js";
import { coreCommandArgs, resolveBoardUrls } from "./coreInstall.js";
import { captureWithReset, classifyReadyFailure, shouldResetAfterUpload, type ResetMode } from "./resetCapture.js";
import {
  findBootMarker,
  parseDiagnostics,
  parseMemoryUse,
  serialLines,
  tail,
  type Diagnostic,
  type MemoryUse
} from "./output.js";

// An optional extension setting left blank can arrive as its unfilled "${user_config...}" template: treat as unset.
const envSetting = (name: string): string | undefined => {
  const value = process.env[name]?.trim();
  return value && !value.includes("${") ? value : undefined;
};
const cliPathFromEnv = envSetting("ARDUINO_CLI_PATH");
const sketchRootFromEnv = envSetting("ARDUINO_SKETCH_ROOT");

const arduinoConfig: ArduinoCliConfig = {
  cliPath: cliPathFromEnv && cliPathFromEnv.length > 0 ? cliPathFromEnv : "arduino-cli",
  sketchRoot: sketchRootFromEnv && sketchRootFromEnv.length > 0 ? sketchRootFromEnv : undefined
};

const portCoordinator = new PortOperationCoordinator();
const serialSessionManager = new SerialSessionManager(portCoordinator);

const commandResultSchema = z.object({
  ok: z.boolean(),
  command: z.string(),
  args: z.array(z.string()),
  code: z.number().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  timedOut: z.boolean(),
  durationMs: z.number()
});

const toolOutputShape = {
  ok: z.boolean(),
  status: z.enum(["ok", "warning", "error"]).optional(),
  command: z.string().optional(),
  data: z.unknown().optional(),
  raw: commandResultSchema.optional(),
  rawTail: z
    .object({
      stdout: z.string().optional(),
      stderr: z.string().optional()
    })
    .optional(),
  stage: z.string().optional(),
  errorCode: z.string().optional(),
  retryable: z.boolean().optional(),
  reasonCodes: z.array(z.string()).optional(),
  nextActions: z.array(z.string()).optional(),
  note: z.string().optional(),
  error: z.string().optional()
};

const toolOutputSchema = z.object(toolOutputShape);
type ToolOutput = z.infer<typeof toolOutputSchema>;

const RAW_TAIL_CHARS = 3000;

/** Keep raw CLI output short: the model reads every byte. Parsed JSON already lives in data. */
function compactRaw(raw: CommandResult): CommandResult {
  const isJsonCommand = raw.args.includes("--format") && raw.args.includes("json");
  return {
    ...raw,
    command: path.basename(raw.command),
    stdout:
      raw.ok && isJsonCommand && tryParseJson<unknown>(raw.stdout) !== null
        ? "(JSON output parsed into data)"
        : tail(raw.stdout, RAW_TAIL_CHARS),
    stderr: tail(raw.stderr, RAW_TAIL_CHARS)
  };
}

function toToolResult(payload: ToolOutput, isError = false) {
  const compacted: ToolOutput = payload.raw ? { ...payload, raw: compactRaw(payload.raw) } : payload;
  return {
    isError,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(compacted)
      }
    ],
    structuredContent: compacted
  };
}

function toUnhandledError(error: unknown) {
  return toToolResult(
    {
      ok: false,
      error: error instanceof Error ? error.message : "Unhandled tool error."
    },
    true
  );
}

interface InstallGuide {
  docsUrl: string;
  recommended: string[];
  alternatives: string[];
  notes?: string[];
}

interface EnvVarGuide {
  windowsPowerShell: {
    temporary: string;
    persistentCurrentUser: string;
  };
  macOrLinuxBash: {
    temporary: string;
    persistentProfile: string;
  };
}

function getArduinoCliInstallGuide(platform: NodeJS.Platform): InstallGuide {
  const docsUrl = "https://docs.arduino.cc/arduino-cli/installation/";

  if (platform === "win32") {
    return {
      docsUrl,
      recommended: [
        "winget install ArduinoSA.CLI",
        "Download the official Windows x64 Arduino CLI package (.exe or .msi) from the installation page.",
        "Install and ensure `arduino-cli` is on PATH, or set `ARDUINO_CLI_PATH` to the binary location."
      ],
      alternatives: [
        "choco install arduino-cli",
        "Use Git Bash and run the official install script: curl -fsSL https://raw.githubusercontent.com/arduino/arduino-cli/master/install.sh | sh"
      ],
      notes: [
        "The install script requires `sh`, which is not present in default Windows PowerShell."
      ]
    };
  }

  if (platform === "darwin") {
    return {
      docsUrl,
      recommended: ["brew update", "brew install arduino-cli"],
      alternatives: [
        "curl -fsSL https://raw.githubusercontent.com/arduino/arduino-cli/master/install.sh | sh"
      ]
    };
  }

  if (platform === "linux") {
    return {
      docsUrl,
      recommended: ["brew update", "brew install arduino-cli"],
      alternatives: [
        "curl -fsSL https://raw.githubusercontent.com/arduino/arduino-cli/master/install.sh | sh"
      ],
      notes: [
        "On Linux, either Homebrew or the official install script works. Ensure the installed binary path is on PATH."
      ]
    };
  }

  return {
    docsUrl,
    recommended: [
      "Use the official Arduino CLI installation page to download the matching platform binary."
    ],
    alternatives: [],
    notes: ["Set `ARDUINO_CLI_PATH` if the binary is not available on PATH."]
  };
}

function getEnvVarGuide(): EnvVarGuide {
  return {
    windowsPowerShell: {
      temporary: "$env:ARDUINO_CLI_PATH='C:\\path\\to\\arduino-cli.exe'",
      persistentCurrentUser:
        "[Environment]::SetEnvironmentVariable('ARDUINO_CLI_PATH','C:\\path\\to\\arduino-cli.exe','User')"
    },
    macOrLinuxBash: {
      temporary: "export ARDUINO_CLI_PATH=/absolute/path/to/arduino-cli",
      persistentProfile: "echo 'export ARDUINO_CLI_PATH=/absolute/path/to/arduino-cli' >> ~/.bashrc"
    }
  };
}

function parseArduinoCliVersion(rawOutput: string): string | null {
  const match = rawOutput.match(/\b(\d+\.\d+\.\d+(?:[-+.\w]*)?)\b/);
  return match ? match[1] : null;
}

function isLikelyMissingCli(raw: CommandResult): boolean {
  if (raw.ok) {
    return false;
  }
  const combined = `${raw.stderr}\n${raw.stdout}`.toLowerCase();
  return (
    raw.code === null &&
    (combined.includes("enoent") ||
      combined.includes("not recognized") ||
      combined.includes("no such file") ||
      combined.includes("cannot find"))
  );
}

function withCliHint(baseMessage: string, raw: CommandResult): string {
  if (!isLikelyMissingCli(raw)) {
    return baseMessage;
  }

  return `${baseMessage} Arduino CLI appears missing. Run \`arduino_cli_doctor\`, then \`install_arduino_cli\` (method=auto), set \`ARDUINO_CLI_PATH\` if needed, then retry. Do not use fallback hardware scans before CLI is installed.`;
}

type InstallMethod = "auto" | "winget" | "choco" | "brew" | "script";

interface InstallStrategy {
  method: Exclude<InstallMethod, "auto">;
  command: string;
  args: string[];
  requires?: string;
}

interface InstallAttempt {
  method: string;
  command: string;
  args: string[];
  skipped?: boolean;
  skipReason?: string;
  result?: CommandResult;
}

function summarizeCommandResult(result: CommandResult) {
  return {
    ok: result.ok,
    command: result.command,
    args: result.args,
    code: result.code,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
    stdoutTail: result.stdout.trim().slice(-5000),
    stderrTail: result.stderr.trim().slice(-5000)
  };
}

async function isCommandAvailable(commandName: string): Promise<boolean> {
  const checker = process.platform === "win32" ? "where" : "which";
  const result = await runCommand(checker, [commandName], 10_000);
  return result.ok;
}

function buildInstallStrategies(platform: NodeJS.Platform, method: InstallMethod): InstallStrategy[] {
  const all: InstallStrategy[] = [];

  if (platform === "win32") {
    all.push({
      method: "winget",
      command: "winget",
      args: ["install", "--id", "ArduinoSA.CLI", "-e", "--accept-source-agreements", "--accept-package-agreements"],
      requires: "winget"
    });
    all.push({
      method: "choco",
      command: "choco",
      args: ["install", "arduino-cli", "-y"],
      requires: "choco"
    });
  } else if (platform === "darwin" || platform === "linux") {
    all.push({
      method: "brew",
      command: "brew",
      args: ["install", "arduino-cli"],
      requires: "brew"
    });
    all.push({
      method: "script",
      command: "sh",
      args: ["-c", "curl -fsSL https://raw.githubusercontent.com/arduino/arduino-cli/master/install.sh | sh"],
      requires: "sh"
    });
  }

  if (method === "auto") {
    return all;
  }
  return all.filter((strategy) => strategy.method === method);
}

async function findArduinoCliExecutable(): Promise<string | null> {
  const directCandidates = [arduinoConfig.cliPath, "arduino-cli"];
  for (const candidate of directCandidates) {
    const res = await runCommand(candidate, ["version"], 10_000);
    if (res.ok) {
      return candidate;
    }
  }

  const locator = process.platform === "win32" ? "where" : "which";
  const located = await runCommand(locator, ["arduino-cli"], 10_000);
  if (located.ok) {
    const firstPath = located.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (firstPath) {
      return firstPath;
    }
  }

  const candidates: string[] = [];
  if (process.platform === "win32") {
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "arduino-cli.exe"));
    }
    if (process.env.ProgramData) {
      candidates.push(path.join(process.env.ProgramData, "chocolatey", "bin", "arduino-cli.exe"));
    }
    candidates.push("C:\\Program Files\\Arduino CLI\\arduino-cli.exe");
  } else {
    candidates.push("/usr/local/bin/arduino-cli");
    candidates.push("/opt/homebrew/bin/arduino-cli");
    candidates.push("/home/linuxbrew/.linuxbrew/bin/arduino-cli");
    if (process.env.HOME) {
      candidates.push(path.join(process.env.HOME, "bin", "arduino-cli"));
    }
  }

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }
    const res = await runCommand(candidate, ["version"], 10_000);
    if (res.ok) {
      return candidate;
    }
  }

  return null;
}

function fqbnToCoreId(fqbn: string): string | null {
  const parts = fqbn.split(":").map((p) => p.trim()).filter((p) => p.length > 0);
  if (parts.length < 2) {
    return null;
  }
  return `${parts[0]}:${parts[1]}`;
}

function extractCoreIdFromEntry(entry: JsonRecord): string | null {
  const direct = asString(entry.id) ?? asString(entry.ID) ?? asString(entry.core_id) ?? asString(entry.core);
  if (direct) {
    return direct;
  }

  const pkg = asString(entry.package);
  const arch = asString(entry.architecture);
  if (pkg && arch) {
    return `${pkg}:${arch}`;
  }

  return null;
}

function extractInstalledCoreIds(payload: unknown): Set<string> {
  const out = new Set<string>();

  const collect = (value: unknown) => {
    const records = asArray(value).map(asRecord).filter((r): r is JsonRecord => r !== null);
    for (const record of records) {
      const coreId = extractCoreIdFromEntry(record);
      if (coreId) {
        out.add(coreId);
      }
    }
  };

  if (Array.isArray(payload)) {
    collect(payload);
    return out;
  }

  const root = asRecord(payload);
  if (!root) {
    return out;
  }

  collect(root.installed);
  collect(root.platforms);
  collect(root.cores);
  collect(root.data);

  if (out.size === 0) {
    collect([root]);
  }

  return out;
}

interface EnsureCoreResult {
  ok: boolean;
  coreId: string;
  installed: boolean;
  alreadyInstalled: boolean;
  autoInstallRequested: boolean;
  autoInstallAttempted: boolean;
  boardUrls: string[];
  listBeforeRaw?: CommandResult;
  updateIndexRaw?: CommandResult;
  installRaw?: CommandResult;
  listAfterRaw?: CommandResult;
  error?: string;
}

async function ensureCoreInstalled(coreId: string, autoInstall = true, boardUrls: string[] = []): Promise<EnsureCoreResult> {
  const cmd = coreCommandArgs(coreId, boardUrls);
  const listBeforeRaw = await runArduinoCli(arduinoConfig, cmd.list, 120_000);
  if (!listBeforeRaw.ok) {
    return {
      ok: false,
      coreId,
      installed: false,
      alreadyInstalled: false,
      autoInstallRequested: autoInstall,
      autoInstallAttempted: false,
      boardUrls,
      listBeforeRaw,
      error: "Failed to list installed Arduino cores."
    };
  }

  const beforeParsed = tryParseJson<unknown>(listBeforeRaw.stdout);
  const installedBefore = extractInstalledCoreIds(beforeParsed).has(coreId);
  if (installedBefore) {
    return {
      ok: true,
      coreId,
      installed: true,
      alreadyInstalled: true,
      autoInstallRequested: autoInstall,
      autoInstallAttempted: false,
      boardUrls,
      listBeforeRaw
    };
  }

  if (!autoInstall) {
    return {
      ok: false,
      coreId,
      installed: false,
      alreadyInstalled: false,
      autoInstallRequested: false,
      autoInstallAttempted: false,
      boardUrls,
      listBeforeRaw,
      error: `Required core "${coreId}" is not installed.`
    };
  }

  const updateIndexRaw = await runArduinoCli(arduinoConfig, cmd.updateIndex, 240_000);
  const installRaw = await runArduinoCli(arduinoConfig, cmd.install, 600_000);
  const listAfterRaw = await runArduinoCli(arduinoConfig, cmd.list, 120_000);

  const afterParsed = tryParseJson<unknown>(listAfterRaw.stdout);
  const installedAfter = listAfterRaw.ok && extractInstalledCoreIds(afterParsed).has(coreId);
  const ok = installRaw.ok && installedAfter;

  return {
    ok,
    coreId,
    installed: installedAfter,
    alreadyInstalled: false,
    autoInstallRequested: true,
    autoInstallAttempted: true,
    boardUrls,
    listBeforeRaw,
    updateIndexRaw,
    installRaw,
    listAfterRaw,
    error: ok ? undefined : `Failed to install core "${coreId}".`
  };
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as JsonRecord;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

interface DetectedBoardCandidate {
  name?: string;
  fqbn?: string;
}

interface NormalizedPortEntry {
  address?: string;
  protocol?: string;
  label?: string;
  hardwareId?: string;
  properties: JsonRecord[];
  detectedBoardCandidates: DetectedBoardCandidate[];
}

function normalizeBoardListEntries(payload: unknown): JsonRecord[] {
  if (Array.isArray(payload)) {
    return payload.map(asRecord).filter((entry): entry is JsonRecord => entry !== null);
  }

  const root = asRecord(payload);
  if (!root) {
    return [];
  }

  const detectedPorts = asArray(root.detected_ports);
  if (detectedPorts.length > 0) {
    return detectedPorts.map(asRecord).filter((entry): entry is JsonRecord => entry !== null);
  }

  const ports = asArray(root.ports);
  if (ports.length > 0) {
    return ports.map(asRecord).filter((entry): entry is JsonRecord => entry !== null);
  }

  return [];
}

function normalizePortEntry(entry: JsonRecord): NormalizedPortEntry {
  const port = asRecord(entry.port) ?? entry;

  const candidates: DetectedBoardCandidate[] = [];
  const matchingBoards = asArray(entry.matching_boards);
  const listedBoards = asArray(entry.boards);
  const allBoards = [...matchingBoards, ...listedBoards];

  for (const rawBoard of allBoards) {
    const board = asRecord(rawBoard);
    if (!board) {
      continue;
    }
    const name = asString(board.name);
    const fqbn = asString(board.fqbn);
    if (name || fqbn) {
      candidates.push({ name, fqbn });
    }
  }

  const entryFqbn = asString(entry.fqbn);
  const entryName = asString(entry.name);
  if (entryFqbn || entryName) {
    candidates.push({ name: entryName, fqbn: entryFqbn });
  }

  const dedupedCandidates: DetectedBoardCandidate[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = `${candidate.fqbn ?? ""}|${candidate.name ?? ""}`.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    dedupedCandidates.push(candidate);
  }

  const properties = asArray(port.properties)
    .map(asRecord)
    .filter((prop): prop is JsonRecord => prop !== null);

  return {
    address: asString(port.address) ?? asString(entry.address),
    protocol: asString(port.protocol) ?? asString(entry.protocol),
    label: asString(port.label) ?? asString(entry.label),
    hardwareId: asString(port.hardware_id) ?? asString(entry.hardware_id),
    properties,
    detectedBoardCandidates: dedupedCandidates
  };
}

interface SafetyContextInput {
  board?: string;
  fqbn?: string;
  wiring?: WiringSignal[];
  power?: PowerSpec;
  battery?: BatterySpec;
}

interface ResolvedBoardForSafety {
  board: BoardReference | null;
  source: "board" | "fqbn" | "port_inference" | "none";
  confidenceType: "measured" | "inferred" | "heuristic";
  note?: string;
}

async function inferBoardReferenceFromPort(port: string): Promise<BoardReference | null> {
  const raw = await runArduinoCli(arduinoConfig, ["board", "list", "--format", "json"]);
  if (!raw.ok) {
    return null;
  }

  const parsed = tryParseJson<unknown>(raw.stdout);
  const entries = normalizeBoardListEntries(parsed).map(normalizePortEntry);
  const target = entries.find(
    (entry) => entry.address && entry.address.trim().toLowerCase() === port.trim().toLowerCase()
  );
  if (!target) {
    return null;
  }

  for (const candidate of target.detectedBoardCandidates) {
    if (candidate.fqbn) {
      const byFqbn = findBoardReferenceByFqbn(candidate.fqbn);
      if (byFqbn) {
        return byFqbn;
      }
    }
    if (candidate.name) {
      const byName = findBoardReference(candidate.name);
      if (byName.length > 0) {
        return byName[0];
      }
    }
  }

  return null;
}

async function resolveBoardForSafety(context: SafetyContextInput, fallbackPort?: string): Promise<ResolvedBoardForSafety> {
  if (context.board) {
    const byBoard = findBoardReference(context.board);
    if (byBoard.length > 0) {
      return {
        board: byBoard[0],
        source: "board",
        confidenceType: "heuristic"
      };
    }
  }

  const effectiveFqbn = context.fqbn;
  if (effectiveFqbn) {
    const byFqbn = findBoardReferenceByFqbn(effectiveFqbn);
    if (byFqbn) {
      return {
        board: byFqbn,
        source: "fqbn",
        confidenceType: "measured"
      };
    }
  }

  if (fallbackPort) {
    const byPort = await inferBoardReferenceFromPort(fallbackPort);
    if (byPort) {
      return {
        board: byPort,
        source: "port_inference",
        confidenceType: "inferred",
        note: "Board inferred from arduino-cli detected port metadata."
      };
    }
  }

  return {
    board: null,
    source: "none",
    confidenceType: "heuristic"
  };
}

function toPortBusyResult(port: string, stage: string, heldBy: ReturnType<PortOperationCoordinator["get"]>) {
  return toToolResult(
    {
      ok: false,
      status: "error",
      command: stage,
      stage,
      errorCode: "PORT_BUSY",
      retryable: true,
      reasonCodes: ["PORT_BUSY"],
      error: `Port ${port} is busy.`,
      data: {
        port,
        lock: heldBy
      },
      nextActions: [
        "Close any active serial sessions using serial_close_session.",
        "Retry after current operation on this port completes."
      ]
    },
    true
  );
}

function acquirePortLockOrError(port: string, owner: string, stage: string) {
  const lockResult = portCoordinator.acquire(port, owner, stage);
  if (!lockResult.ok) {
    return {
      ok: false as const,
      toolResult: toPortBusyResult(port, stage, lockResult.heldBy ?? null)
    };
  }
  return {
    ok: true as const
  };
}

async function runSafetyGate(
  context: SafetyContextInput,
  fallbackPort: string | undefined,
  unsafeSkipPreflight: boolean
) {
  if (unsafeSkipPreflight) {
    return {
      ok: true,
      skipped: true,
      reasonCodes: ["SAFETY_PREFLIGHT_SKIPPED"]
    };
  }

  const resolved = await resolveBoardForSafety(context, fallbackPort);
  if (!resolved.board) {
    return {
      ok: false,
      errorCode: "BOARD_UNKNOWN",
      reasonCodes: ["BOARD_UNKNOWN"],
      error:
        "Safety preflight could not resolve board reference. Provide safetyContext.board, safetyContext.fqbn, or upload fqbn."
    };
  }

  const safety = runSafetyPreflight({
    board: resolved.board,
    wiring: context.wiring,
    power: context.power,
    battery: context.battery
  });

  if (safety.status === "blocked") {
    return {
      ok: false,
      errorCode: "SAFETY_PREFLIGHT_BLOCKED",
      reasonCodes: safety.reasonCodes,
      error: "Safety preflight blocked this operation due to electrical risk findings.",
      safety,
      confidenceType: resolved.confidenceType,
      source: resolved.source,
      note: resolved.note
    };
  }

  return {
    ok: true,
    skipped: false,
    safety,
    confidenceType: resolved.confidenceType,
    source: resolved.source,
    note: resolved.note
  };
}

// ---- project settings (tools/board.env) and working rules ---------------------------------

const projectDirSchema = z
  .string()
  .optional()
  .describe(
    "Project folder holding tools/board.env. Default: found by walking up from sketchPath, else from the folder Claude was started in."
  );
const outputsSchema = z
  .enum(OUTPUT_KINDS)
  .optional()
  .describe(
    "What the board's outputs drive, as confirmed by the user. Overrides OUTPUTS in tools/board.env. Never guess this."
  );
const confirmMainsSchema = z
  .boolean()
  .optional()
  .describe("Required when outputs switch mains/heaters/motors: true only after the user approved THIS upload.");

const firmwareDeps: FirmwareDeps = { run: runCommand, cliPath: arduinoConfig.cliPath };

/** Backup folder: explicit argument, else BACKUP_DIR / <project>/backups from board.env. Kept inside ARDUINO_SKETCH_ROOT. */
function backupDirFor(arg: string | undefined, config: ProjectConfig | null): string | undefined {
  const dir = arg ?? config?.backupDir;
  return dir ? resolveSketchPath(dir, arduinoConfig.sketchRoot) : undefined;
}

const backupOverrideSchema = z
  .boolean()
  .optional()
  .describe(
    "Only when BACKUP_BEFORE_UPLOAD=1 in board.env: true skips the check that the flash content is saved and uploads anyway. Pass it only after the user explicitly approved uploading without a backup."
  );

/** What the upload tools need to write the upload record after a successful upload. */
interface UploadRecordTarget {
  backupDir: string;
  board: BoardIdentity;
  image: UploadImage;
  sketchPath: string;
}

/**
 * The upload record is also written when the backup check is off (BACKUP_BEFORE_UPLOAD not set, or
 * backupOverrideApproved): the next gated upload can then tell what is on the board. Best effort: if the image
 * or the board identity cannot be found there is no record, and the upload goes on.
 */
async function recordTargetFor(
  config: ProjectConfig | null,
  fqbn: string | undefined,
  port: string,
  sketchPath: string
): Promise<UploadRecordTarget | undefined> {
  try {
    const prepared = await prepareUploadRecord(firmwareDeps, {
      backupDir: config ? backupDirFor(undefined, config) : undefined,
      fqbn,
      port,
      sketchPath
    });
    return "target" in prepared
      ? { backupDir: prepared.target.backupDir, board: prepared.target.board, image: prepared.target.image, sketchPath }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * BACKUP_BEFORE_UPLOAD gate of the upload tools. Needs the compiled image (compile first). Returns a refusal
 * to send back, or a summary for the result (null when the project does not require backups). The gate
 * compares the part of the flash that the upload overwrites with the last upload and the newest backup,
 * and makes a new backup when neither matches (see checkBackupGate).
 */
async function backupGateForUpload(
  command: string,
  config: ProjectConfig | null,
  fqbn: string | undefined,
  port: string,
  overrideApproved: boolean,
  sketchPath: string
): Promise<{ refusal: ReturnType<typeof toToolResult> } | { summary: unknown; record?: UploadRecordTarget }> {
  if (!config?.backupBeforeUpload) {
    return { summary: null, record: await recordTargetFor(config, fqbn, port, sketchPath) };
  }
  if (overrideApproved) {
    return { summary: { required: true, overriddenByUser: true }, record: await recordTargetFor(config, fqbn, port, sketchPath) };
  }
  const backupDir = backupDirFor(undefined, config)!;
  const refuse = (errorCode: string | undefined, error: string | undefined, steps?: unknown) => ({
    refusal: toToolResult(
      {
        ok: false,
        status: "error" as const,
        command,
        stage: "backup_check",
        errorCode,
        error,
        data: steps ? { steps } : undefined,
        nextActions: [
          "Check the cable and the port, then retry: the upload checks that the flash of the board is saved before it overwrites it.",
          "Run backup_firmware for this board, then retry the upload.",
          "Pass backupOverrideApproved=true only if the user explicitly approves uploading without a backup."
        ]
      },
      true
    )
  });
  if (!fqbn) {
    return refuse("BACKUP_REQUIRED", "BACKUP_BEFORE_UPLOAD is set, but without an FQBN no backup can be checked. Nothing was uploaded.");
  }
  const built = await findBuiltImage(firmwareDeps, sketchPath, fqbn);
  if ("error" in built) {
    return refuse("FLASH_CHECK_FAILED", `BACKUP_BEFORE_UPLOAD is set, but the image to upload was not found: ${built.error} Nothing was uploaded.`);
  }
  const gate = await checkBackupGate(firmwareDeps, { fqbn, port, backupDir, image: built.image });
  if (!gate.ok) {
    return refuse(gate.errorCode, gate.error, gate.steps);
  }
  return {
    summary: {
      required: true,
      comparison: gate.comparison,
      matched: gate.matched,
      lastUpload: gate.lastUpload,
      newBackup: gate.newBackup,
      region: gate.region,
      resets: gate.resets,
      note: gate.note
    },
    record: gate.board ? { backupDir, board: gate.board, image: built.image, sketchPath } : undefined
  };
}

/** After a successful upload: keep the image and a record of it, so the next upload can tell what is on the board. */
function recordUpload(target: UploadRecordTarget | undefined): { recordPath?: string; error?: string } | null {
  if (!target) {
    return null;
  }
  try {
    const written = writeUploadRecord({}, { backupDir: target.backupDir, board: target.board, image: target.image, sketchPath: target.sketchPath });
    return { recordPath: written.recordPath };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function configSummary(config: ProjectConfig | null) {
  if (!config) {
    return null;
  }
  return {
    boardEnv: config.boardEnvPath,
    board: config.boardComment,
    outputs: config.outputs ?? null,
    problems: config.problems.length > 0 ? config.problems : undefined
  };
}

/** Short form of a passed safety gate for upload results (the full report is in safety_preflight). */
function safetySummary(gate: Awaited<ReturnType<typeof runSafetyGate>>) {
  if (!gate.ok) {
    return null;
  }
  if (gate.skipped || !("safety" in gate) || !gate.safety) {
    return { skipped: true };
  }
  return {
    status: gate.safety.status,
    board: gate.safety.boardId,
    source: gate.source,
    findings: gate.safety.findings.map((finding) => `${finding.severity}: ${finding.code}`)
  };
}

function settingsMissingResult(command: string, resolved: ResolvedTargets) {
  return toToolResult(
    {
      ok: false,
      status: "error",
      command,
      stage: "settings",
      errorCode: "SETTINGS_MISSING",
      error: `Missing: ${resolved.missing.join(", ")}.`,
      data: { project: configSummary(resolved.config) },
      nextActions: resolved.config
        ? [`Add the missing keys to ${resolved.config.boardEnvPath}, or pass them as arguments.`]
        : [
            "No tools/board.env was found. Pass the values as arguments, or ask the user which board this is and create tools/board.env in the project.",
            "Never guess the board."
          ]
    },
    true
  );
}

function gateFailedResult(command: string, stage: string, gate: GateResult, data?: unknown) {
  return toToolResult(
    {
      ok: false,
      status: "error",
      command,
      stage,
      errorCode: gate.errorCode,
      reasonCodes: gate.errorCode ? [gate.errorCode] : undefined,
      error: gate.error,
      data,
      nextActions: gate.nextActions
    },
    true
  );
}

const SERVER_INSTRUCTIONS = `Arduino boards via arduino-cli.

Project settings: projects keep their board in tools/board.env (SKETCH_DIR, FQBN, PORT, BAUD, LIBS, CORE, OUTPUTS). Tools fill sketchPath/fqbn/port/baud from it when omitted; call get_project_config first to see what applies. If there is no board.env, ask the user which board it is. Never guess the board or the FQBN (a Nano clone usually needs arduino:avr:nano:cpu=atmega328old).

Safety:
- Before any upload it must be known what the board's outputs drive (OUTPUTS=leds|low-voltage|mains). If unknown, ask the user; upload tools refuse until then. For mains, heaters or motors, get the user's explicit go-ahead for every single upload (confirmMains=true).
- Never open a serial port at 1200 baud yourself: it resets ATmega32U4 boards into the bootloader. Only the upload, backup_firmware and restore_firmware code does that, for boards that need it (Pro Micro).
- Never change fuses or burn bootloaders. Do not call install_arduino_cli unless the user asks.
- If a port is busy outside this server, ask the user to close the Arduino IDE Serial Monitor.

Verifying code: sketches should print a boot marker at the end of setup(), e.g. Serial.println("BOOT <name> v3"); bump it on every change. "Upload OK" does not prove the new code runs: after uploading, open a serial session at the sketch's baud rate and serial_expect the new marker (opening the port resets most AVR boards). An old marker means old code. Report only what the serial output proves.

Uploading: upload_sketch and upload_and_wait_ready compile the current source first, so a separate compile_sketch call is not needed; compile=false re-uploads the last build and is flagged UPLOAD_WITHOUT_COMPILE.

Logging: to watch a sketch for a while (e.g. 5 minutes of sensor readings), open a session and call serial_record with durationMs and, for analysis, saveTo; don't chain serial_expect timeouts. If a session ends unexpectedly (SESSION_DISCONNECTED), the error says whether the port is still present; serial_read still returns what arrived before it ended.`;

const server = new McpServer(
  {
    name: "arduino-mcp-server",
    version: "0.2.9-local"
  },
  { instructions: SERVER_INSTRUCTIONS }
);

server.registerTool(
  "get_project_config",
  {
    title: "Get Project Config",
    description:
      "Show the project settings from tools/board.env (board, FQBN, port, baud, libraries, what the outputs drive) that other tools use as defaults.",
    inputSchema: {
      projectDir: projectDirSchema,
      sketchPath: z.string().optional().describe("Optional sketch path to find the project from.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async ({ projectDir, sketchPath }) => {
    try {
      const config = loadProjectConfig({ projectDir, sketchPath });
      if (!config) {
        return toToolResult(
          {
            ok: false,
            status: "warning",
            command: "get_project_config",
            errorCode: "NO_BOARD_ENV",
            error: "No tools/board.env found.",
            data: { searched: { sketchPath: sketchPath ?? null, projectDir: projectDir ?? null, cwd: process.cwd() } },
            nextActions: [
              "Ask the user which board, port and baud rate to use and what the outputs drive, then create <project>/tools/board.env."
            ]
          },
          false
        );
      }
      const missing = (["sketchPath", "fqbn", "port", "baud", "outputs"] as const).filter((key) => !config[key]);
      return toToolResult({
        ok: true,
        status: missing.length > 0 || config.problems.length > 0 ? "warning" : "ok",
        command: "get_project_config",
        data: { ...config, missing },
        note: missing.length > 0 ? `Not set in board.env: ${missing.join(", ")}.` : undefined
      });
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "list_connected_boards",
  {
    title: "List Connected Boards",
    description: "List connected boards and serial ports detected by arduino-cli.",
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async () => {
    try {
      const raw = await runArduinoCli(arduinoConfig, ["board", "list", "--format", "json"]);
      const parsed = tryParseJson<unknown>(raw.stdout);
      return toToolResult(
        {
          ok: raw.ok,
          command: "board list",
          data: parsed,
          raw,
          error: raw.ok ? undefined : withCliHint("arduino-cli board list failed.", raw)
        },
        !raw.ok
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "arduino_cli_doctor",
  {
    title: "Arduino CLI Doctor",
    description:
      "Check whether arduino-cli is available and return OS-specific installation instructions if missing.",
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async () => {
    try {
      const raw = await runArduinoCli(arduinoConfig, ["version"], 15_000);
      const guide = getArduinoCliInstallGuide(process.platform);
      const envVarGuide = getEnvVarGuide();
      const rawVersionOutput = raw.stdout.trim() || raw.stderr.trim() || null;
      const parsedVersion = rawVersionOutput ? parseArduinoCliVersion(rawVersionOutput) : null;
      const installed = raw.ok;

      return toToolResult({
        ok: installed,
        command: "version",
        data: {
          cliPath: arduinoConfig.cliPath,
          userDirectory: arduinoUserDir() ?? "arduino-cli default (ARDUINO_USER_DIR not set)",
          platform: process.platform,
          arch: process.arch,
          requiredDependency: {
            name: "arduino-cli",
            required: true,
            installed
          },
          installed,
          version: installed ? parsedVersion : null,
          rawVersionOutput,
          // Install guidance only matters when the CLI is missing; keep the healthy answer short.
          ...(installed
            ? {
                nextRecommendedToolCall: "get_project_config",
                agentRequiredWorkflow: [
                  "Call get_project_config to read tools/board.env, or detect_hardware when there is none.",
                  "Use compile_sketch and upload_sketch for build/deploy."
                ]
              }
            : {
                installGuide: guide,
                envVarGuide,
                agentRequiredWorkflow: [
                  "Stop workflows that depend on arduino-cli.",
                  "Call install_arduino_cli (method=auto).",
                  "If install tool fails, install arduino-cli using installGuide.",
                  "If binary is not on PATH, set ARDUINO_CLI_PATH using envVarGuide.",
                  "Restart the MCP server session if environment changed.",
                  "Re-run arduino_cli_doctor and require installed=true.",
                  "Then run detect_hardware."
                ],
                strictPolicy: {
                  noFallbackHardwareScanWithoutCli: true,
                  reason:
                    "Board/FQBN resolution and Arduino workflows must come from arduino-cli for reliable behavior."
                },
                postInstallChecks: [
                  "arduino-cli version",
                  "arduino-cli core update-index",
                  "arduino-cli board list --format json"
                ],
                nextRecommendedToolCall: "detect_hardware"
              })
        },
        raw: installed ? undefined : raw,
        note: installed
          ? "Arduino CLI is available."
          : "Arduino CLI is not available. Install it, set ARDUINO_CLI_PATH if needed, and re-run this tool.",
        error: installed ? undefined : withCliHint("arduino-cli version check failed.", raw)
      });
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "install_arduino_cli",
  {
    title: "Install Arduino CLI",
    description:
      "Attempt to install arduino-cli for the current OS using available package managers, then verify and configure CLI path.",
    inputSchema: {
      method: z
        .enum(["auto", "winget", "choco", "brew", "script"])
        .optional()
        .describe("Install method. Default `auto` tries OS-relevant methods in order."),
      setCliPathInProcess: z
        .boolean()
        .optional()
        .describe("If true (default), set ARDUINO_CLI_PATH in this MCP process after install.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  async ({ method = "auto", setCliPathInProcess = true }) => {
    try {
      const selectedMethod = method as InstallMethod;
      const strategies = buildInstallStrategies(process.platform, selectedMethod);
      if (strategies.length === 0) {
        return toToolResult(
          {
            ok: false,
            command: "install_arduino_cli",
            data: {
              platform: process.platform,
              selectedMethod
            },
            error: "No supported install strategy for this platform/method."
          },
          true
        );
      }

      const attempts: InstallAttempt[] = [];
      let lastResult: CommandResult | undefined;
      let installAttempted = false;

      for (const strategy of strategies) {
        if (strategy.requires) {
          const available = await isCommandAvailable(strategy.requires);
          if (!available) {
            attempts.push({
              method: strategy.method,
              command: strategy.command,
              args: strategy.args,
              skipped: true,
              skipReason: `Required command not found: ${strategy.requires}`
            });
            continue;
          }
        }

        installAttempted = true;
        const result = await runCommand(strategy.command, strategy.args, 600_000);
        attempts.push({
          method: strategy.method,
          command: strategy.command,
          args: strategy.args,
          result
        });
        lastResult = result;

        if (result.ok) {
          break;
        }
      }

      const resolvedCliPath = await findArduinoCliExecutable();
      if (resolvedCliPath && setCliPathInProcess) {
        arduinoConfig.cliPath = resolvedCliPath;
        process.env.ARDUINO_CLI_PATH = resolvedCliPath;
      }

      const verify = await runArduinoCli(arduinoConfig, ["version"], 20_000);
      const installed = verify.ok;
      const versionOutput = verify.stdout.trim() || verify.stderr.trim() || null;
      const parsedVersion = versionOutput ? parseArduinoCliVersion(versionOutput) : null;

      const attemptSummaries = attempts.map((attempt) => ({
        method: attempt.method,
        command: attempt.command,
        args: attempt.args,
        skipped: attempt.skipped ?? false,
        skipReason: attempt.skipReason,
        result: attempt.result ? summarizeCommandResult(attempt.result) : undefined
      }));

      return toToolResult(
        {
          ok: installed,
          command: "install_arduino_cli",
          data: {
            platform: process.platform,
            selectedMethod,
            installAttempted,
            attempts: attemptSummaries,
            resolvedCliPath,
            cliPathInUse: arduinoConfig.cliPath,
            setCliPathInProcess,
            installed,
            version: installed ? parsedVersion : null,
            versionOutput
          },
          raw: verify,
          note: installed
            ? "Arduino CLI installation verified. You can run detect_hardware now."
            : "Installation was not verified. Review attempts and run arduino_cli_doctor.",
          error:
            installed || !lastResult
              ? undefined
              : withCliHint(
                  "Failed to install or verify arduino-cli automatically.",
                  verify.ok ? lastResult : verify
                )
        },
        !installed
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "list_supported_boards",
  {
    title: "List Supported Boards",
    description: "List supported/installable boards from the local arduino-cli index.",
    inputSchema: {
      search: z.string().optional().describe("Optional case-insensitive filter for name/FQBN.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async ({ search }) => {
    try {
      const raw = await runArduinoCli(arduinoConfig, ["board", "listall", "--format", "json"], 120_000);
      const parsed = tryParseJson<unknown[]>(raw.stdout);

      let filtered: unknown = parsed;
      if (search && Array.isArray(parsed)) {
        const q = search.toLowerCase();
        filtered = parsed.filter((entry) => JSON.stringify(entry).toLowerCase().includes(q));
      }

      return toToolResult(
        {
          ok: raw.ok,
          command: "board listall",
          data: {
            search: search ?? null,
            count: Array.isArray(filtered) ? filtered.length : null,
            boards: filtered
          },
          raw,
          error: raw.ok ? undefined : withCliHint("arduino-cli board listall failed.", raw)
        },
        !raw.ok
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "install_libraries",
  {
    title: "Install Libraries",
    description:
      "Install Arduino libraries with `arduino-cli lib install`. libraries defaults to LIBS in tools/board.env. " +
      "Installs into ARDUINO_USER_DIR when that is set (see arduino_cli_doctor userDirectory).",
    inputSchema: {
      libraries: z
        .array(z.string().min(1))
        .optional()
        .describe("Library Manager names, e.g. [\"DHTlib\", \"Adafruit NeoPixel\"]. Default: LIBS."),
      projectDir: projectDirSchema,
      sketchPath: z.string().optional().describe("Optional sketch path to find the project from.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  async ({ libraries, projectDir, sketchPath }) => {
    try {
      const config = libraries && libraries.length > 0 ? null : loadProjectConfig({ projectDir, sketchPath });
      const names = libraries && libraries.length > 0 ? libraries : config?.libs ?? [];
      if (names.length === 0) {
        return toToolResult(
          {
            ok: false,
            command: "install_libraries",
            error: "No libraries given and no LIBS in tools/board.env."
          },
          true
        );
      }
      const results: Array<{ library: string; ok: boolean; output: string }> = [];
      for (const name of names) {
        const raw = await runArduinoCli(arduinoConfig, ["lib", "install", name], 180_000);
        results.push({ library: name, ok: raw.ok, output: (raw.stdout + "\n" + raw.stderr).trim().slice(-400) });
      }
      const failed = results.filter((r) => !r.ok).map((r) => r.library);
      return toToolResult(
        {
          ok: failed.length === 0,
          command: "lib install",
          data: { userDirectory: arduinoUserDir() ?? "arduino-cli default", results },
          error: failed.length > 0 ? `Failed to install: ${failed.join(", ")}` : undefined
        },
        failed.length > 0
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "ensure_core_installed",
  {
    title: "Ensure Core Installed",
    description:
      "Ensure the Arduino core required by a board FQBN is installed. Can auto-install via `arduino-cli core install`. Third-party cores (e.g. esp8266) need a package index URL: it is taken from boardUrls, else from BOARD_URLS in the project's tools/board.env, and passed as --additional-urls. fqbn/coreId default to FQBN/CORE from board.env.",
    inputSchema: {
      projectDir: projectDirSchema,
      fqbn: z.string().optional().describe("Board FQBN, e.g. arduino:avr:uno. Default: FQBN from tools/board.env."),
      coreId: z.string().optional().describe("Core ID, e.g. arduino:avr. Default: CORE from tools/board.env, else derived from the FQBN."),
      boardUrls: z
        .array(z.string())
        .optional()
        .describe("Board package index URLs (--additional-urls). Default: BOARD_URLS from tools/board.env."),
      autoInstall: z.boolean().optional().describe("If true (default), install missing core automatically.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ projectDir, fqbn: fqbnArg, coreId: coreIdArg, boardUrls: boardUrlsArg, autoInstall = true }) => {
    try {
      const config = loadProjectConfig({ projectDir });
      const fqbn = fqbnArg ?? (coreIdArg ? undefined : config?.fqbn);
      const coreId = coreIdArg ?? (fqbnArg ? undefined : config?.core);
      const resolvedCoreId = coreId ?? (fqbn ? fqbnToCoreId(fqbn) : null);
      const urlChoice = resolveBoardUrls(boardUrlsArg, config?.boardUrls);
      if (!resolvedCoreId) {
        return toToolResult(
          {
            ok: false,
            command: "ensure_core_installed",
            data: {
              fqbn: fqbn ?? null,
              coreId: coreId ?? null
            },
            error: "Provide either a valid `coreId` or `fqbn` (or a projectDir whose tools/board.env has CORE or FQBN)."
          },
          true
        );
      }

      const ensure = await ensureCoreInstalled(resolvedCoreId, autoInstall, urlChoice.urls);
      const primaryRaw = ensure.installRaw ?? ensure.listBeforeRaw;
      const primaryErrorRaw = ensure.installRaw ?? ensure.listBeforeRaw ?? ensure.listAfterRaw;

      return toToolResult(
        {
          ok: ensure.ok,
          command: "ensure core",
          data: {
            fqbn: fqbn ?? null,
            coreId: ensure.coreId,
            installed: ensure.installed,
            alreadyInstalled: ensure.alreadyInstalled,
            autoInstallRequested: ensure.autoInstallRequested,
            autoInstallAttempted: ensure.autoInstallAttempted,
            boardUrls: ensure.boardUrls,
            boardUrlsSource: urlChoice.source,
            commands: {
              listBefore: ensure.listBeforeRaw ? summarizeCommandResult(ensure.listBeforeRaw) : null,
              updateIndex: ensure.updateIndexRaw ? summarizeCommandResult(ensure.updateIndexRaw) : null,
              install: ensure.installRaw ? summarizeCommandResult(ensure.installRaw) : null,
              listAfter: ensure.listAfterRaw ? summarizeCommandResult(ensure.listAfterRaw) : null
            }
          },
          raw: primaryRaw,
          error:
            ensure.ok || !primaryErrorRaw
              ? undefined
              : withCliHint(ensure.error ?? "Failed to ensure required core installation.", primaryErrorRaw)
        },
        !ensure.ok
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "detect_hardware",
  {
    title: "Detect Hardware",
    description:
      "Detect connected Arduino-compatible hardware, infer board/FQBN candidates, and generate next compile/upload commands.",
    inputSchema: {
      port: z.string().optional().describe("Optional exact port filter, e.g. COM6 or /dev/ttyACM0."),
      includeBoardDetails: z
        .boolean()
        .optional()
        .describe("If true, query `arduino-cli board details` for selected FQBN candidates.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async ({ port, includeBoardDetails = false }) => {
    try {
      const raw = await runArduinoCli(arduinoConfig, ["board", "list", "--format", "json"]);
      const parsed = tryParseJson<unknown>(raw.stdout);

      if (!raw.ok) {
      return toToolResult(
        {
          ok: false,
          command: "board list",
          raw,
          error: withCliHint("arduino-cli board list failed.", raw)
        },
        true
      );
      }

      const entries = normalizeBoardListEntries(parsed);
      const normalized = entries.map(normalizePortEntry);

      const filtered = port
        ? normalized.filter(
            (entry) => entry.address && entry.address.toLowerCase() === port.trim().toLowerCase()
          )
        : normalized;

      const boardDetailsCache = new Map<string, unknown>();

      const ports = [];
      for (const entry of filtered) {
        const selectedCandidateWithFqbn = entry.detectedBoardCandidates.find((candidate) => candidate.fqbn);
        const selectedBoardName = selectedCandidateWithFqbn?.name ?? entry.detectedBoardCandidates[0]?.name;
        const selectedFqbn = selectedCandidateWithFqbn?.fqbn;

        const referenceQuery = selectedFqbn ?? selectedBoardName;
        const referenceMatches = referenceQuery ? findBoardReference(referenceQuery) : [];
        const referenceSuggestions = referenceMatches.map((match) => ({
          id: match.id,
          displayName: match.displayName,
          fqbnCandidates: match.fqbnCandidates
        }));

        const inferredFqbn = selectedFqbn ?? referenceMatches[0]?.fqbnCandidates?.[0];
        const hasKnownReference = referenceSuggestions.length > 0;
        const requiresUserBoardConfirmation = !inferredFqbn || !hasKnownReference;

        let boardDetails: unknown = undefined;
        if (includeBoardDetails && inferredFqbn) {
          if (boardDetailsCache.has(inferredFqbn)) {
            boardDetails = boardDetailsCache.get(inferredFqbn);
          } else {
            const detailsRaw = await runArduinoCli(
              arduinoConfig,
              ["board", "details", "--fqbn", inferredFqbn, "--format", "json"],
              120_000
            );
            const detailsParsed = tryParseJson<unknown>(detailsRaw.stdout);
            boardDetails = detailsRaw.ok
              ? { ok: true, details: detailsParsed }
              : {
                  ok: false,
                  error: detailsRaw.stderr || "Failed to fetch board details."
                };
            boardDetailsCache.set(inferredFqbn, boardDetails);
          }
        }

        const address = entry.address ?? null;
        const detectedHints = entry.detectedBoardCandidates
          .map((candidate) => candidate.fqbn ?? candidate.name)
          .filter((value): value is string => Boolean(value));

        ports.push({
          address,
          protocol: entry.protocol ?? null,
          label: entry.label ?? null,
          hardwareId: entry.hardwareId ?? null,
          properties: entry.properties,
          detectedBoardCandidates: entry.detectedBoardCandidates,
          selectedBoardName: selectedBoardName ?? null,
          selectedFqbn: inferredFqbn ?? null,
          detectionConfidence: requiresUserBoardConfirmation ? "low" : "high",
          requiresUserBoardConfirmation,
          referenceSuggestions,
          boardDetails,
          agentAction: requiresUserBoardConfirmation
            ? {
                type: "ask_user",
                reason: !inferredFqbn
                  ? "Board type could not be inferred from detected port data."
                  : "Board seems non-standard or not in local standard board references.",
                question:
                  address
                    ? `I detected a device on ${address}. Which board model are you using (for example: Arduino Uno R3, Nano, Mega 2560, ESP32 Dev Module)?`
                    : "I detected a serial device but cannot identify the board model. Which board are you using?",
                requestedFields: ["boardModel", "fqbnIfKnown"],
                hintsFromDetection: detectedHints,
                ifUserUnsureThen: [
                  "Try unplug/replug and run detect_hardware again to isolate the target port.",
                  "Run list_supported_boards with a search string based on likely board family.",
                  "Attempt upload with a likely FQBN and check for a successful handshake."
                ]
              }
            : {
                type: "continue",
                reason: "Board and FQBN have sufficient confidence for compile/upload workflow."
              },
          nextCommands:
            address && inferredFqbn
              ? {
                  compile: `arduino-cli compile --fqbn ${inferredFqbn} <sketchPath>`,
                  upload: `arduino-cli upload -p ${address} --fqbn ${inferredFqbn} <sketchPath>`
                }
              : null,
          nextToolCalls:
            address && inferredFqbn
              ? {
                  compile_sketch: {
                    sketchPath: "<sketchPath>",
                    fqbn: inferredFqbn,
                    autoInstallCore: true
                  },
                  upload_sketch: {
                    sketchPath: "<sketchPath>",
                    port: address,
                    fqbn: inferredFqbn,
                    autoInstallCore: true
                  }
                }
              : null
        });
      }

      const summary = {
        requestedPort: port ?? null,
        includeBoardDetails,
        totalDetectedPorts: ports.length,
        portsWithBoardCandidate: ports.filter(
          (entry) => Array.isArray(entry.detectedBoardCandidates) && entry.detectedBoardCandidates.length > 0
        ).length,
        portsReadyForCompileUpload: ports.filter((entry) => entry.address && entry.selectedFqbn).length,
        unresolvedPorts: ports.filter((entry) => entry.requiresUserBoardConfirmation).length,
        requiresUserInput: ports.some((entry) => entry.requiresUserBoardConfirmation),
        nextAgentStep: ports.some((entry) => entry.requiresUserBoardConfirmation)
          ? "Ask user to confirm board model/FQBN for unresolved ports before compile/upload."
          : "Proceed to compile_sketch and upload_sketch."
      };

      return toToolResult({
        ok: true,
        command: includeBoardDetails ? "board list + board details" : "board list",
        data: {
          summary,
          ports
        },
        raw
      });
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "list_serial_ports",
  {
    title: "List Serial Ports",
    description:
      "List serial ports and any detected board metadata using arduino-cli. Works on Windows/macOS/Linux.",
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async () => {
    try {
      const raw = await runArduinoCli(arduinoConfig, ["board", "list", "--format", "json"]);
      const parsed = tryParseJson<unknown>(raw.stdout);
      return toToolResult(
        {
          ok: raw.ok,
          command: "board list",
          data: parsed,
          raw,
          error: raw.ok ? undefined : withCliHint("arduino-cli board list failed.", raw)
        },
        !raw.ok
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

interface CompileStep {
  raw: CommandResult;
  errors: Diagnostic[];
  warnings: Diagnostic[];
  memory: MemoryUse | null;
}

/** Run arduino-cli compile and parse its output. Shared by compile_sketch and the upload tools. */
async function runCompileStep(opts: {
  sketchPath: string;
  fqbn: string;
  buildPath?: string;
  exportBinaries?: boolean;
  clean?: boolean;
  warnings?: string;
  verbose?: boolean;
}): Promise<CompileStep> {
  const args = ["compile", opts.sketchPath, "--fqbn", opts.fqbn];
  if (opts.buildPath) {
    args.push("--build-path", resolveSketchPath(opts.buildPath, arduinoConfig.sketchRoot));
  }
  if (opts.exportBinaries) {
    args.push("--export-binaries");
  }
  if (opts.clean) {
    args.push("--clean");
  }
  if (opts.warnings) {
    args.push("--warnings", opts.warnings);
  }
  if (opts.verbose) {
    args.push("--verbose");
  }
  const raw = await runArduinoCli(arduinoConfig, args, 300_000);
  const diagnostics = parseDiagnostics(raw.stderr);
  return {
    raw,
    errors: diagnostics.filter((d) => d.severity === "error"),
    warnings: diagnostics.filter((d) => d.severity === "warning"),
    memory: parseMemoryUse(raw.stdout)
  };
}

function compileFailureMessage(step: CompileStep): string {
  const first = step.errors[0];
  return first
    ? `Sketch compilation failed with ${step.errors.length} error(s); first: ${first.file.split("/").pop()}:${first.line}: ${first.message}`
    : withCliHint("Sketch compilation failed.", step.raw);
}

const compileBeforeUploadSchema = z
  .boolean()
  .optional()
  .describe(
    "Compile the current source before uploading (default true), so the board never gets an older build. Set false only to re-upload the last build on purpose."
  );

/**
 * Compile step of the upload tools. Returns a tool result to send back when the upload must not go
 * ahead (no FQBN, or compile errors), otherwise the compile output.
 */
async function compileBeforeUpload(
  command: string,
  sketchPath: string,
  fqbn: string | undefined
): Promise<{ step: CompileStep } | { refusal: ReturnType<typeof toToolResult> }> {
  if (!fqbn) {
    return {
      refusal: toToolResult(
        {
          ok: false,
          status: "error",
          command,
          stage: "compile",
          errorCode: "COMPILE_NEEDS_FQBN",
          error:
            "Compiling before upload needs an FQBN: pass fqbn or set FQBN in tools/board.env. Nothing was uploaded.",
          nextActions: ["Pass compile=false only if you really want to upload the last build without recompiling."]
        },
        true
      )
    };
  }
  const step = await runCompileStep({ sketchPath, fqbn });
  if (!step.raw.ok) {
    return {
      refusal: toToolResult(
        {
          ok: false,
          status: "error",
          command,
          stage: "compile",
          errorCode: "COMPILE_FAILED",
          data: { sketchPath, fqbn, errors: step.errors, warnings: step.warnings },
          raw: step.raw,
          error: `${compileFailureMessage(step).replace(/\.?$/, ".")} Nothing was uploaded.`
        },
        true
      )
    };
  }
  return { step };
}

function compileSummary(step: CompileStep | null) {
  return step
    ? { compiled: true, memory: step.memory, warningCount: step.warnings.length, durationMs: step.raw.durationMs }
    : { compiled: false };
}

server.registerTool(
  "compile_sketch",
  {
    title: "Compile Sketch",
    description:
      "Compile an Arduino sketch with a specific board FQBN. sketchPath and fqbn default to SKETCH_DIR and FQBN in tools/board.env.",
    inputSchema: {
      projectDir: projectDirSchema,
      sketchPath: z.string().optional().describe("Path to sketch folder or .ino file. Default: SKETCH_DIR."),
      fqbn: z.string().optional().describe("Board FQBN, e.g. arduino:avr:uno. Default: FQBN."),
      exportBinaries: z.boolean().optional().describe("If true, export binaries into sketch folder."),
      clean: z.boolean().optional().describe("If true, clean build cache before compile."),
      buildPath: z.string().optional().describe("Optional build output directory."),
      warnings: z.enum(["none", "default", "more", "all"]).optional(),
      verbose: z
        .boolean()
        .optional()
        .describe("If true, pass --verbose: shows every build command. Use when a build fails without compiler messages."),
      autoInstallCore: z
        .boolean()
        .optional()
        .describe("If true (default), auto-install missing board core before compile.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ projectDir, sketchPath: sketchPathArg, fqbn: fqbnArg, exportBinaries, clean, buildPath, warnings, verbose, autoInstallCore = true }) => {
    try {
      const targets = resolveTargets({ projectDir, sketchPath: sketchPathArg, fqbn: fqbnArg }, ["sketchPath", "fqbn"]);
      if (targets.missing.length > 0) {
        return settingsMissingResult("compile", targets);
      }
      const sketchPath = targets.sketchPath!;
      const fqbn = targets.fqbn!;
      const resolvedSketchPath = resolveSketchPath(sketchPath, arduinoConfig.sketchRoot);
      const coreId = fqbnToCoreId(fqbn);
      const coreEnsure = coreId
        ? await ensureCoreInstalled(coreId, autoInstallCore, resolveBoardUrls(undefined, targets.config?.boardUrls).urls)
        : null;
      if (coreEnsure && !coreEnsure.ok) {
        const rawForError = coreEnsure.installRaw ?? coreEnsure.listBeforeRaw ?? coreEnsure.listAfterRaw;
        return toToolResult(
          {
            ok: false,
            command: "compile",
            data: {
              sketchPath: resolvedSketchPath,
              fqbn,
              coreId,
              autoInstallCore,
              coreEnsure: {
                installed: coreEnsure.installed,
                alreadyInstalled: coreEnsure.alreadyInstalled,
                autoInstallAttempted: coreEnsure.autoInstallAttempted,
                boardUrls: coreEnsure.boardUrls
              }
            },
            raw: rawForError,
            error:
              rawForError
                ? withCliHint(
                    coreEnsure.error ?? `Required core "${coreId}" is not installed and could not be ensured.`,
                    rawForError
                  )
                : coreEnsure.error ?? `Required core "${coreId}" is not installed and could not be ensured.`
          },
          true
        );
      }

      const step = await runCompileStep({ sketchPath: resolvedSketchPath, fqbn, buildPath, exportBinaries, clean, warnings, verbose });
      const raw = step.raw;
      // A build that fails without any compiler message: rerun once with --verbose and keep the tail,
      // so the failing build command is visible without a second tool call.
      let verboseTail: string | undefined;
      if (!raw.ok && step.errors.length === 0 && !verbose) {
        const again = await runCompileStep({ sketchPath: resolvedSketchPath, fqbn, buildPath, exportBinaries, clean: false, warnings, verbose: true });
        verboseTail = `${again.raw.stdout}\n${again.raw.stderr}`.trim().split("\n").slice(-60).join("\n");
      }
      return toToolResult(
        {
          ok: raw.ok,
          status: raw.ok ? (step.warnings.length > 0 ? "warning" : "ok") : "error",
          command: "compile",
          data: {
            sketchPath: resolvedSketchPath,
            fqbn,
            memory: step.memory,
            errors: step.errors,
            warnings: step.warnings,
            project: configSummary(targets.config),
            ...(verboseTail ? { verboseTail } : {}),
            coreId,
            coreEnsure: coreEnsure
              ? {
                  installed: coreEnsure.installed,
                  alreadyInstalled: coreEnsure.alreadyInstalled,
                  autoInstallAttempted: coreEnsure.autoInstallAttempted
                }
              : null
          },
          raw,
          error: raw.ok ? undefined : compileFailureMessage(step)
        },
        !raw.ok
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "upload_sketch",
  {
    title: "Upload Sketch",
    description:
      "Compile the current source and upload it to a connected board/port (compile=false re-uploads the last build instead). sketchPath, port and fqbn default to tools/board.env. Refuses until it is known what the board's outputs drive (OUTPUTS); mains needs confirmMains for every upload.",
    inputSchema: {
      projectDir: projectDirSchema,
      sketchPath: z.string().optional().describe("Path to sketch folder or .ino file. Default: SKETCH_DIR."),
      port: z.string().optional().describe("Serial port path, e.g. COM6 or /dev/ttyACM0. Default: PORT."),
      fqbn: z.string().optional().describe("Board FQBN. Default: FQBN."),
      outputs: outputsSchema,
      confirmMains: confirmMainsSchema,
      compile: compileBeforeUploadSchema,
      backupOverrideApproved: backupOverrideSchema,
      verify: z.boolean().optional().describe("Verify uploaded binary when supported."),
      autoInstallCore: z
        .boolean()
        .optional()
        .describe("If true (default), auto-install missing board core when fqbn is provided."),
      unsafeSkipPreflight: z
        .boolean()
        .optional()
        .describe("If true, bypasses safety_preflight checks. Use only when user explicitly accepts risk."),
      safetyContext: z
        .object({
          board: z.string().optional().describe("Board name/id for safety checks."),
          fqbn: z.string().optional().describe("Board FQBN for safety checks."),
          wiring: z
            .array(
              z.object({
                pin: z.string(),
                direction: z.enum(["input", "output", "bidirectional"]).optional(),
                signalType: z.enum(["digital", "analog", "i2c", "spi", "uart", "power", "ground", "other"]).optional(),
                voltage: z.number().optional(),
                currentMa: z.number().optional(),
                notes: z.string().optional()
              })
            )
            .optional(),
          power: z
            .object({
              supplyVoltage: z.number().optional(),
              totalCurrentMa: z.number().optional(),
              supplyThrough: z.enum(["usb", "vin", "5v_pin", "3v3_pin", "gpio_pin", "unknown"]).optional()
            })
            .optional(),
          battery: z
            .object({
              capacityMah: z.number().positive().optional().describe("Battery capacity in mAh."),
              chargeCurrentMa: z
                .number()
                .nonnegative()
                .optional()
                .describe("Charge current in mA. Defaults to the board's known onboard charge IC current when omitted."),
              chemistry: z.enum(["lipo", "li-ion", "other"]).optional(),
              connecting: z
                .boolean()
                .optional()
                .describe("Set true when this preflight covers a battery-connection/first-power-on step."),
              polarityConfirmed: z
                .boolean()
                .optional()
                .describe("Explicit confirmation BAT+/BAT- polarity was verified against board docs. Never assume from wire color.")
            })
            .optional()
            .describe("Optional battery context for charge-rate (C-rate) and polarity guardrails.")
        })
        .optional()
        .describe("Optional electrical context for preflight checks.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({
    projectDir,
    sketchPath: sketchPathArg,
    port: portArg,
    fqbn: fqbnArg,
    outputs,
    confirmMains = false,
    compile = true,
    backupOverrideApproved = false,
    verify,
    autoInstallCore = true,
    unsafeSkipPreflight = false,
    safetyContext
  }) => {
    try {
      const targets = resolveTargets(
        { projectDir, sketchPath: sketchPathArg, port: portArg, fqbn: fqbnArg },
        ["sketchPath", "port"]
      );
      if (targets.missing.length > 0) {
        return settingsMissingResult("upload", targets);
      }
      const sketchPath = targets.sketchPath!;
      const port = targets.port!;
      const fqbn = targets.fqbn;
      const outputsGate = checkOutputsGate(outputs ?? targets.config?.outputs, confirmMains);
      if (!outputsGate.ok) {
        return gateFailedResult("upload", "outputs_check", outputsGate, { project: configSummary(targets.config) });
      }

      const lockOwner = `upload_sketch:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
      const lock = acquirePortLockOrError(port, lockOwner, "upload_sketch");
      if (!lock.ok) {
        return lock.toolResult;
      }

      try {
        const safetyGate = await runSafetyGate(
          {
            board: safetyContext?.board,
            fqbn: safetyContext?.fqbn ?? fqbn,
            wiring: safetyContext?.wiring,
            power: safetyContext?.power,
            battery: safetyContext?.battery
          },
          port,
          unsafeSkipPreflight
        );

        if (!safetyGate.ok) {
          return toToolResult(
            {
              ok: false,
              status: "error",
              command: "upload",
              stage: "preflight",
              errorCode: safetyGate.errorCode,
              reasonCodes: safetyGate.reasonCodes,
              error: safetyGate.error,
              data: {
                port,
                fqbn: fqbn ?? null,
                safetyContext: safetyContext ?? null,
                safetyResult: "safety" in safetyGate ? safetyGate.safety : null,
                confidenceType: "confidenceType" in safetyGate ? safetyGate.confidenceType : null,
                source: "source" in safetyGate ? safetyGate.source : null
              },
              nextActions: [
                "Run safety_preflight with board/fqbn and wiring/power details to resolve findings.",
                "Only use unsafeSkipPreflight=true when user explicitly accepts electrical risk."
              ]
            },
            true
          );
        }

        const resolvedSketchPath = resolveSketchPath(sketchPath, arduinoConfig.sketchRoot);
        const coreId = fqbn ? fqbnToCoreId(fqbn) : null;
        const coreEnsure = coreId
        ? await ensureCoreInstalled(coreId, autoInstallCore, resolveBoardUrls(undefined, targets.config?.boardUrls).urls)
        : null;
        if (coreEnsure && !coreEnsure.ok) {
          const rawForError = coreEnsure.installRaw ?? coreEnsure.listBeforeRaw ?? coreEnsure.listAfterRaw;
          return toToolResult(
            {
              ok: false,
              status: "error",
              command: "upload",
              stage: "core_install",
              errorCode: "CORE_INSTALL_FAILED",
              data: {
                sketchPath: resolvedSketchPath,
                port,
                fqbn: fqbn ?? null,
                coreId,
                autoInstallCore,
                coreEnsure: {
                  installed: coreEnsure.installed,
                  alreadyInstalled: coreEnsure.alreadyInstalled,
                  autoInstallAttempted: coreEnsure.autoInstallAttempted,
                  boardUrls: coreEnsure.boardUrls
                }
              },
              raw: rawForError,
              error:
                rawForError
                  ? withCliHint(
                      coreEnsure.error ?? `Required core "${coreId}" is not installed and could not be ensured.`,
                      rawForError
                    )
                  : coreEnsure.error ?? `Required core "${coreId}" is not installed and could not be ensured.`
            },
            true
          );
        }

        let compileStep: CompileStep | null = null;
        if (compile) {
          const compiled = await compileBeforeUpload("upload", resolvedSketchPath, fqbn);
          if ("refusal" in compiled) {
            return compiled.refusal;
          }
          compileStep = compiled.step;
        }

        // After the compile: the backup check compares the flash with the image that is about to be written.
        const backupGate = await backupGateForUpload("upload", targets.config, fqbn, port, backupOverrideApproved, resolvedSketchPath);
        if ("refusal" in backupGate) {
          return backupGate.refusal;
        }

        const args = ["upload", resolvedSketchPath, "-p", port];
        if (fqbn) {
          args.push("--fqbn", fqbn);
        }
        if (verify) {
          args.push("--verify");
        }

        const raw = await runArduinoCli(arduinoConfig, args, 300_000);
        const uploadRecord = raw.ok && "record" in backupGate ? recordUpload(backupGate.record) : null;
        const reasonCodes = [
          ...(safetyGate.skipped ? ["SAFETY_PREFLIGHT_SKIPPED"] : safetyGate.safety?.reasonCodes ?? []),
          ...(compile ? [] : ["UPLOAD_WITHOUT_COMPILE"])
        ];
        return toToolResult(
          {
            ok: raw.ok,
            status: raw.ok
              ? safetyGate.skipped || !compile
                ? "warning"
                : safetyGate.safety?.status === "pass_with_warnings"
                  ? "warning"
                  : "ok"
              : "error",
            command: "upload",
            stage: "upload",
            errorCode: raw.ok ? undefined : "UPLOAD_FAILED",
            reasonCodes: reasonCodes.length > 0 ? reasonCodes : undefined,
            data: {
              sketchPath: resolvedSketchPath,
              port,
              fqbn: fqbn ?? null,
              project: configSummary(targets.config),
              outputs: outputs ?? targets.config?.outputs ?? null,
              compile: compileSummary(compileStep),
              backup: backupGate.summary,
              uploadRecord,
              coreId,
              safety: safetySummary(safetyGate),
              coreEnsure: coreEnsure
                ? {
                    installed: coreEnsure.installed,
                    alreadyInstalled: coreEnsure.alreadyInstalled,
                    autoInstallAttempted: coreEnsure.autoInstallAttempted
                  }
                : null
            },
            nextActions: raw.ok
              ? [
                  ...(compile
                    ? []
                    : ["compile=false uploaded the last build, which may be older than the source."]),
                  "Upload OK does not prove the new code runs: open serial_open_session at the sketch's baud rate and serial_expect the new boot marker."
                ]
              : ["Verify board port/FQBN and retry upload.", "Run detect_hardware if port mapping changed."],
            raw,
            error: raw.ok ? undefined : withCliHint("Sketch upload failed.", raw)
          },
          !raw.ok
        );
      } finally {
        portCoordinator.release(port, lockOwner);
      }
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "upload_and_wait_ready",
  {
    title: "Upload And Wait Ready",
    description:
      "Compile the current source, upload it and wait for a serial readiness pattern, handling post-upload reset/re-enumeration windows (compile=false re-uploads the last build instead). sketchPath, port, fqbn and readyBaudRate default to tools/board.env. Same OUTPUTS rule as upload_sketch.",
    inputSchema: {
      projectDir: projectDirSchema,
      sketchPath: z.string().optional().describe("Path to sketch folder or .ino file. Default: SKETCH_DIR."),
      port: z.string().optional().describe("Serial port path, e.g. COM6 or /dev/ttyACM0. Default: PORT."),
      fqbn: z.string().optional().describe("Board FQBN. Default: FQBN."),
      outputs: outputsSchema,
      confirmMains: confirmMainsSchema,
      compile: compileBeforeUploadSchema,
      backupOverrideApproved: backupOverrideSchema,
      verify: z.boolean().optional().describe("Verify uploaded binary when supported."),
      autoInstallCore: z
        .boolean()
        .optional()
        .describe("If true (default), auto-install missing board core when fqbn is provided."),
      readyPattern: z.string().optional().describe("Optional serial text pattern to wait for after upload."),
      readyTimeoutMs: z
        .number()
        .int()
        .min(500)
        .max(120_000)
        .optional()
        .describe("How long to wait for readyPattern."),
      readyBaudRate: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Baud rate for readiness check. Default: BAUD from tools/board.env, else 115200."),
      readyCaseSensitive: z.boolean().optional().describe("If true, readiness matching is case-sensitive."),
      resetAfterUpload: z
        .enum(["auto", "dtr-rts", "none"])
        .optional()
        .describe(
          "How to see a boot marker printed once in setup(). auto (default): ESP8266 boards, which boot before a monitor can open, are captured with the port opened first and the board then reset through DTR/RTS (needs python3 with pyserial, as installed with esptool); other boards (AVR resets when the port opens) use the plain monitor. dtr-rts forces the reset, none forces the plain monitor."
        ),
      unsafeSkipPreflight: z
        .boolean()
        .optional()
        .describe("If true, bypasses safety_preflight checks. Use only when user explicitly accepts risk."),
      safetyContext: z
        .object({
          board: z.string().optional(),
          fqbn: z.string().optional(),
          wiring: z
            .array(
              z.object({
                pin: z.string(),
                direction: z.enum(["input", "output", "bidirectional"]).optional(),
                signalType: z.enum(["digital", "analog", "i2c", "spi", "uart", "power", "ground", "other"]).optional(),
                voltage: z.number().optional(),
                currentMa: z.number().optional(),
                notes: z.string().optional()
              })
            )
            .optional(),
          power: z
            .object({
              supplyVoltage: z.number().optional(),
              totalCurrentMa: z.number().optional(),
              supplyThrough: z.enum(["usb", "vin", "5v_pin", "3v3_pin", "gpio_pin", "unknown"]).optional()
            })
            .optional(),
          battery: z
            .object({
              capacityMah: z.number().positive().optional(),
              chargeCurrentMa: z.number().nonnegative().optional(),
              chemistry: z.enum(["lipo", "li-ion", "other"]).optional(),
              connecting: z.boolean().optional(),
              polarityConfirmed: z.boolean().optional()
            })
            .optional()
        })
        .optional()
    },
    outputSchema: toolOutputShape,
    annotations: {
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  async ({
    projectDir,
    sketchPath: sketchPathArg,
    port: portArg,
    fqbn: fqbnArg,
    outputs,
    confirmMains = false,
    compile = true,
    backupOverrideApproved = false,
    verify,
    autoInstallCore = true,
    readyPattern,
    readyTimeoutMs = 20_000,
    readyBaudRate: readyBaudRateArg,
    readyCaseSensitive = false,
    resetAfterUpload = "auto",
    unsafeSkipPreflight = false,
    safetyContext
  }) => {
    try {
      const targets = resolveTargets(
        { projectDir, sketchPath: sketchPathArg, port: portArg, fqbn: fqbnArg, baud: readyBaudRateArg },
        ["sketchPath", "port"]
      );
      if (targets.missing.length > 0) {
        return settingsMissingResult("upload_and_wait_ready", targets);
      }
      const sketchPath = targets.sketchPath!;
      const port = targets.port!;
      const fqbn = targets.fqbn;
      const readyBaudRate = targets.baud ?? 115200;
      const outputsGate = checkOutputsGate(outputs ?? targets.config?.outputs, confirmMains);
      if (!outputsGate.ok) {
        return gateFailedResult("upload_and_wait_ready", "outputs_check", outputsGate, {
          project: configSummary(targets.config)
        });
      }
      const baudGate = checkBaud(readyBaudRate);
      if (readyPattern && !baudGate.ok) {
        return gateFailedResult("upload_and_wait_ready", "baud_check", baudGate);
      }

      const lockOwner = `upload_and_wait_ready:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
      const lock = acquirePortLockOrError(port, lockOwner, "upload_and_wait_ready");
      if (!lock.ok) {
        return lock.toolResult;
      }

      try {
        const safetyGate = await runSafetyGate(
          {
            board: safetyContext?.board,
            fqbn: safetyContext?.fqbn ?? fqbn,
            wiring: safetyContext?.wiring,
            power: safetyContext?.power,
            battery: safetyContext?.battery
          },
          port,
          unsafeSkipPreflight
        );

        if (!safetyGate.ok) {
          return toToolResult(
            {
              ok: false,
              status: "error",
              command: "upload_and_wait_ready",
              stage: "preflight",
              errorCode: safetyGate.errorCode,
              reasonCodes: safetyGate.reasonCodes,
              error: safetyGate.error
            },
            true
          );
        }

        const resolvedSketchPath = resolveSketchPath(sketchPath, arduinoConfig.sketchRoot);
        const coreId = fqbn ? fqbnToCoreId(fqbn) : null;
        const coreEnsure = coreId
        ? await ensureCoreInstalled(coreId, autoInstallCore, resolveBoardUrls(undefined, targets.config?.boardUrls).urls)
        : null;
        if (coreEnsure && !coreEnsure.ok) {
          const rawForError = coreEnsure.installRaw ?? coreEnsure.listBeforeRaw ?? coreEnsure.listAfterRaw;
          return toToolResult(
            {
              ok: false,
              status: "error",
              command: "upload_and_wait_ready",
              stage: "core_install",
              errorCode: "CORE_INSTALL_FAILED",
              raw: rawForError,
              error:
                rawForError
                  ? withCliHint(
                      coreEnsure.error ?? `Required core "${coreId}" is not installed and could not be ensured.`,
                      rawForError
                    )
                  : coreEnsure.error ?? `Required core "${coreId}" is not installed and could not be ensured.`
            },
            true
          );
        }

        let compileStep: CompileStep | null = null;
        if (compile) {
          const compiled = await compileBeforeUpload("upload_and_wait_ready", resolvedSketchPath, fqbn);
          if ("refusal" in compiled) {
            return compiled.refusal;
          }
          compileStep = compiled.step;
        }

        // After the compile: the backup check compares the flash with the image that is about to be written.
        const backupGate = await backupGateForUpload("upload_and_wait_ready", targets.config, fqbn, port, backupOverrideApproved, resolvedSketchPath);
        if ("refusal" in backupGate) {
          return backupGate.refusal;
        }

        const uploadArgs = ["upload", resolvedSketchPath, "-p", port];
        if (fqbn) {
          uploadArgs.push("--fqbn", fqbn);
        }
        if (verify) {
          uploadArgs.push("--verify");
        }

        // 1200 baud boards (Pro Micro): arduino-cli resets the board into its bootloader itself; afterwards the
        // program port can have another name, so remember the USB ID and look for it after the upload.
        let touchBoardUsb: Awaited<ReturnType<typeof portUsbIdentity>> = null;
        if (fqbn && fqbn.split(":")[1] === "avr") {
          const props = await boardProperties(firmwareDeps, fqbn);
          if (props?.["upload.use_1200bps_touch"] === "true") {
            touchBoardUsb = await portUsbIdentity(firmwareDeps, port);
          }
        }

        const uploadRaw = await runArduinoCli(arduinoConfig, uploadArgs, 300_000);
        if (!uploadRaw.ok) {
          return toToolResult(
            {
              ok: false,
              status: "error",
              command: "upload_and_wait_ready",
              stage: "upload",
              errorCode: "UPLOAD_FAILED",
              raw: uploadRaw,
              error: withCliHint("Sketch upload failed.", uploadRaw)
            },
            true
          );
        }

        const uploadRecord = "record" in backupGate ? recordUpload(backupGate.record) : null;
        let programPortAfter: string | null = null;
        if (touchBoardUsb) {
          programPortAfter = await waitForPortWithUsb(firmwareDeps, touchBoardUsb, 15_000);
        }
        const monitorPort = programPortAfter ?? port;
        let readyMatched = true;
        let capture: MonitorCapture | null = null;
        let resetRequested = false;
        let resetDone = false;
        let resetNote: string | null = null;
        let captureMethod: string | null = null;
        if (readyPattern && readyPattern.trim().length > 0) {
          const captureTimeoutMs = Math.min(Math.max(readyTimeoutMs, 500), 120_000);
          const mode: ResetMode = resetAfterUpload;
          if (shouldResetAfterUpload(mode, fqbn)) {
            resetRequested = true;
            const outcome = await captureWithReset(process.env.ARDUINO_PYTHON_PATH?.trim() || "python3", monitorPort, readyBaudRate, {
              timeoutMs: captureTimeoutMs,
              pattern: readyPattern,
              caseSensitive: readyCaseSensitive,
              reset: true
            });
            if (outcome.kind === "ok") {
              capture = outcome.capture;
              resetDone = outcome.resetDone;
              resetNote = outcome.resetError;
              captureMethod = "port opened first, then DTR/RTS reset (pyserial)";
            } else {
              resetNote = outcome.reason;
              captureMethod = `plain monitor after upload (DTR/RTS helper unavailable: ${outcome.reason})`;
              resetRequested = false;
            }
          } else {
            captureMethod = "plain monitor after upload";
          }
          if (!capture) {
            capture = await captureMonitor(arduinoConfig.cliPath, monitorPort, readyBaudRate, {
              timeoutMs: captureTimeoutMs,
              pattern: readyPattern,
              caseSensitive: readyCaseSensitive
            });
          }
          readyMatched = capture.matched;
        }
        const seenBootMarker = capture ? findBootMarker(capture.text) : null;
        if (uploadRecord?.recordPath && seenBootMarker) {
          setUploadRecordBootMarker(uploadRecord.recordPath, seenBootMarker);
        }
        const readyFailure = readyPattern
          ? classifyReadyFailure({ matched: readyMatched, resetRequested, resetDone, fqbn })
          : null;
        const uploadMemory = compileStep?.memory ?? parseMemoryUse(uploadRaw.stdout);
        const reasonCodes = [
          ...(safetyGate.skipped ? ["SAFETY_PREFLIGHT_SKIPPED"] : safetyGate.safety?.reasonCodes ?? []),
          ...(compile ? [] : ["UPLOAD_WITHOUT_COMPILE"])
        ];

        return toToolResult(
          {
            ok: readyMatched,
            status: readyMatched ? (compile ? "ok" : "warning") : "error",
            command: "upload_and_wait_ready",
            stage: readyPattern ? "wait_ready" : "upload",
            errorCode: readyFailure?.errorCode,
            reasonCodes: reasonCodes.length > 0 ? reasonCodes : undefined,
            data: {
              sketchPath: resolvedSketchPath,
              port,
              fqbn: fqbn ?? null,
              project: configSummary(targets.config),
              compile: compileSummary(compileStep),
              backup: backupGate.summary,
              uploadRecord,
              programPortAfter: touchBoardUsb ? programPortAfter ?? "not found within 15 s (check list_connected_boards; recovery: connect RST to GND two times quickly)" : undefined,
              readyPattern: readyPattern ?? null,
              readyBaudRate,
              readyMatched,
              captureMethod,
              resetDone: resetRequested ? resetDone : null,
              resetNote,
              waitedMs: capture?.durationMs ?? null,
              monitorStarts: capture?.attempts ?? null,
              bootMarker: seenBootMarker,
              serialLines: capture ? serialLines(capture.text).slice(-40) : [],
              memory: uploadMemory ?? undefined,
              safety: safetySummary(safetyGate)
            },
            rawTail: capture?.stderr ? { stderr: tail(capture.stderr, 1000) } : undefined,
            nextActions: readyMatched
              ? compile
                ? undefined
                : ["compile=false uploaded the last build, which may be older than the source."]
              : [
                  "Check that the sketch prints the pattern at this baud rate (Serial.begin), and that no other program holds the port.",
                  "An old boot marker in serialLines means the old code is still running.",
                  ...(readyFailure?.errorCode === "READY_BOOTED_BEFORE_MONITOR"
                    ? ["Retry with resetAfterUpload=\"dtr-rts\" (needs python3 with pyserial)."]
                    : [])
                ],
            error: readyMatched
              ? undefined
              : readyFailure && readyFailure.errorCode !== "READY_PATTERN_TIMEOUT"
                ? readyFailure.message
                : capture && capture.text.length === 0
                  ? "Upload succeeded but no serial output arrived before the timeout."
                  : "Upload succeeded but readiness pattern was not observed before timeout."
          },
          !readyMatched
        );
      } finally {
        portCoordinator.release(port, lockOwner);
      }
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

function firmwareResult(command: string, result: Awaited<ReturnType<typeof backupFirmware>>, extra?: { nextActions?: string[] }) {
  return toToolResult(
    {
      ok: result.ok,
      status: result.ok ? (result.verified === false ? "warning" : "ok") : "error",
      command,
      errorCode: result.errorCode,
      reasonCodes: result.errorCode ? [result.errorCode] : undefined,
      error: result.error,
      note: result.notes.length > 0 ? result.notes.join(" ") : undefined,
      data: {
        imagePath: result.imagePath ?? null,
        sidecarPath: result.sidecarPath ?? null,
        verified: result.verified,
        sidecar: result.sidecar ?? null,
        bootloader: result.bootloader,
        programPortAfter: result.programPortAfter,
        resets: result.resets,
        steps: result.steps
      },
      nextActions: result.ok ? extra?.nextActions : undefined
    },
    !result.ok
  );
}

server.registerTool(
  "backup_firmware",
  {
    title: "Backup Firmware",
    description:
      "Read a board's whole flash to a file restore_firmware can write back, with a JSON sidecar (fqbn, port, USB VID/PID, chip/flash id, MAC for ESP, flash size, sha256, tool and version, date, label). AVR (arduino:avr): avrdude from the installed core, settings from the board's properties, Intel HEX. ESP8266/ESP32: esptool (core, else PATH, else python3 -m esptool), flash-id then the whole flash to .bin. Writes nothing to the board (ESP boards reset). Saves to backupDir, else BACKUP_DIR in tools/board.env, else <project>/backups/, with a .gitignore there: ESP images usually contain the Wi-Fi name and password. port and fqbn default to tools/board.env; check which board is on a port before using it.",
    inputSchema: {
      projectDir: projectDirSchema,
      port: z.string().optional().describe("Serial port path. Default: PORT."),
      fqbn: z
        .string()
        .optional()
        .describe("Board FQBN, e.g. arduino:avr:nano:cpu=atmega328old or esp8266:esp8266:nodemcuv2. Default: FQBN."),
      label: z.string().max(80).optional().describe("Short name for the backup, used in the file name and sidecar."),
      backupDir: z.string().optional().describe("Absolute folder for the backup. Default: BACKUP_DIR, else <project>/backups."),
      readBaud: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("ESP only: serial speed for reading the flash. Default 115200 (4 MB takes about 6 minutes); faster speeds failed with serial noise on a CH340 board.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  async ({ projectDir, port: portArg, fqbn: fqbnArg, label, backupDir: backupDirArg, readBaud }) => {
    try {
      const targets = resolveTargets({ projectDir, port: portArg, fqbn: fqbnArg }, ["port", "fqbn"]);
      if (targets.missing.length > 0) {
        return settingsMissingResult("backup_firmware", targets);
      }
      const port = targets.port!;
      const backupDir = backupDirFor(backupDirArg, targets.config);
      if (!backupDir) {
        return toToolResult(
          {
            ok: false,
            status: "error",
            command: "backup_firmware",
            errorCode: "BACKUP_DIR_UNKNOWN",
            error: "No project (tools/board.env) and no backupDir given: pass backupDir."
          },
          true
        );
      }
      const lockOwner = `backup_firmware:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
      const lock = acquirePortLockOrError(port, lockOwner, "backup_firmware");
      if (!lock.ok) {
        return lock.toolResult;
      }
      try {
        const result = await backupFirmware(firmwareDeps, { fqbn: targets.fqbn!, port, backupDir, label, readBaud });
        return firmwareResult("backup_firmware", result);
      } finally {
        portCoordinator.release(port, lockOwner);
      }
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "restore_firmware",
  {
    title: "Restore Firmware",
    description:
      "Write a backup made by backup_firmware back to a board, then verify it (avrdude verify / esptool hash check). Same gates as upload_sketch: OUTPUTS must be known, mains needs confirmMains for every restore, safety preflight. Refuses when the backup's board family, MCU or flash size does not match the connected board, or the image no longer matches its sha256. port and fqbn default to tools/board.env.",
    inputSchema: {
      projectDir: projectDirSchema,
      backup: z.string().describe("Path to the backup's .json sidecar (or its image file next to it)."),
      port: z.string().optional().describe("Serial port path. Default: PORT."),
      fqbn: z.string().optional().describe("FQBN of the connected board. Default: FQBN."),
      outputs: outputsSchema,
      confirmMains: confirmMainsSchema,
      writeBaud: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("ESP only: serial speed for writing. Default 115200 (4 MB takes several minutes); faster speeds failed with serial noise on a CH340 board."),
      unsafeSkipPreflight: z
        .boolean()
        .optional()
        .describe("If true, bypasses safety_preflight checks. Use only when user explicitly accepts risk."),
      safetyContext: z
        .object({
          board: z.string().optional(),
          fqbn: z.string().optional()
        })
        .optional()
        .describe("Optional board name/FQBN for the safety preflight.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  async ({ projectDir, backup, port: portArg, fqbn: fqbnArg, outputs, confirmMains = false, writeBaud, unsafeSkipPreflight = false, safetyContext }) => {
    try {
      const targets = resolveTargets({ projectDir, port: portArg, fqbn: fqbnArg }, ["port", "fqbn"]);
      if (targets.missing.length > 0) {
        return settingsMissingResult("restore_firmware", targets);
      }
      const port = targets.port!;
      const fqbn = targets.fqbn!;
      const outputsGate = checkOutputsGate(outputs ?? targets.config?.outputs, confirmMains);
      if (!outputsGate.ok) {
        return gateFailedResult("restore_firmware", "outputs_check", outputsGate, { project: configSummary(targets.config) });
      }
      const resolvedBackup = resolveSketchPath(backup, arduinoConfig.sketchRoot);
      const sidecarPath = resolvedBackup.endsWith(".json") ? resolvedBackup : resolvedBackup.replace(/\.[^./]+$/, ".json");

      const lockOwner = `restore_firmware:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
      const lock = acquirePortLockOrError(port, lockOwner, "restore_firmware");
      if (!lock.ok) {
        return lock.toolResult;
      }
      try {
        const safetyGate = await runSafetyGate(
          { board: safetyContext?.board, fqbn: safetyContext?.fqbn ?? fqbn },
          port,
          unsafeSkipPreflight
        );
        if (!safetyGate.ok) {
          return toToolResult(
            {
              ok: false,
              status: "error",
              command: "restore_firmware",
              stage: "preflight",
              errorCode: safetyGate.errorCode,
              reasonCodes: safetyGate.reasonCodes,
              error: safetyGate.error
            },
            true
          );
        }
        const result = await restoreFirmware(firmwareDeps, { sidecarPath, fqbn, port, writeBaud });
        return firmwareResult("restore_firmware", result, {
          nextActions: [
            "Writing OK does not prove the program runs: open a serial session at its baud rate and check its output (boot marker)."
          ]
        });
      } finally {
        portCoordinator.release(port, lockOwner);
      }
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "read_serial_snapshot",
  {
    title: "Read Serial Snapshot",
    description:
      "Capture serial output for a bounded duration from a given port. port and baudRate default to PORT and BAUD in tools/board.env.",
    inputSchema: {
      projectDir: projectDirSchema,
      port: z.string().optional().describe("Serial port path, e.g. COM6 or /dev/ttyACM0. Default: PORT."),
      baudRate: z.number().int().positive().optional().describe("Baud rate. Default: BAUD, else 9600."),
      durationMs: z.number().int().min(500).max(60_000).optional().describe("Capture duration in ms.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async ({ projectDir, port: portArg, baudRate: baudArg, durationMs = 4000 }) => {
    try {
      const targets = resolveTargets({ projectDir, port: portArg, baud: baudArg }, ["port"]);
      if (targets.missing.length > 0) {
        return settingsMissingResult("monitor", targets);
      }
      const port = targets.port!;
      const baudRate = targets.baud ?? 9600;
      const baudGate = checkBaud(baudRate);
      if (!baudGate.ok) {
        return gateFailedResult("monitor", "baud_check", baudGate);
      }
      const lockOwner = `read_serial_snapshot:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
      const lock = acquirePortLockOrError(port, lockOwner, "read_serial_snapshot");
      if (!lock.ok) {
        return lock.toolResult;
      }

      try {
        const boundedDurationMs = Math.min(Math.max(durationMs, 500), 60_000);
        const capture = await captureMonitor(arduinoConfig.cliPath, port, baudRate, { timeoutMs: boundedDurationMs });
        // No output plus monitor errors means the port could not be read (missing, held elsewhere).
        const ok = capture.text.length > 0 || capture.stderr.length === 0;
        return toToolResult(
          {
            ok,
            status: ok ? (capture.text.length > 0 ? "ok" : "warning") : "error",
            command: "monitor",
            stage: "serial_monitor_snapshot",
            errorCode: ok ? undefined : "SERIAL_MONITOR_FAILED",
            data: {
              port,
              baudRate,
              durationMs: capture.durationMs,
              monitorStarts: capture.attempts,
              bootMarker: findBootMarker(capture.text),
              lines: serialLines(capture.text).slice(-200)
            },
            note: capture.text.length === 0 ? "No serial output arrived during the capture." : undefined,
            rawTail: capture.stderr ? { stderr: tail(capture.stderr, 1000) } : undefined,
            error: ok ? undefined : `Serial monitor failed: ${tail(capture.stderr, 300)}`
          },
          !ok
        );
      } finally {
        portCoordinator.release(port, lockOwner);
      }
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "safety_preflight",
  {
    title: "Safety Preflight",
    description:
      "Run electrical preflight checks (voltage/current/pin risks) before upload or serial write operations.",
    inputSchema: {
      board: z.string().optional().describe("Board name/id (preferred when known)."),
      fqbn: z.string().optional().describe("Board FQBN when known."),
      port: z.string().optional().describe("Optional port for automatic board inference."),
      wiring: z
        .array(
          z.object({
            pin: z.string(),
            direction: z.enum(["input", "output", "bidirectional"]).optional(),
            signalType: z.enum(["digital", "analog", "i2c", "spi", "uart", "power", "ground", "other"]).optional(),
            voltage: z.number().optional(),
            currentMa: z.number().optional(),
            notes: z.string().optional()
          })
        )
        .optional(),
      power: z
        .object({
          supplyVoltage: z.number().optional(),
          totalCurrentMa: z.number().optional(),
          supplyThrough: z.enum(["usb", "vin", "5v_pin", "3v3_pin", "gpio_pin", "unknown"]).optional()
        })
        .optional(),
      battery: z
        .object({
          capacityMah: z.number().positive().optional().describe("Battery capacity in mAh."),
          chargeCurrentMa: z
            .number()
            .nonnegative()
            .optional()
            .describe(
              "Charge current in mA. Defaults to the board's known onboard charge IC fast-charge current when omitted."
            ),
          chemistry: z.enum(["lipo", "li-ion", "other"]).optional(),
          connecting: z
            .boolean()
            .optional()
            .describe("Set true when this preflight covers a battery-connection/first-power-on step."),
          polarityConfirmed: z
            .boolean()
            .optional()
            .describe(
              "Explicit confirmation that BAT+/BAT- polarity was verified against the board's documentation. Never assume from wire color."
            )
        })
        .optional()
        .describe("Optional battery context for charge-rate (C-rate) and polarity guardrails.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async ({ board, fqbn, port, wiring, power, battery }) => {
    try {
      const resolved = await resolveBoardForSafety(
        {
          board,
          fqbn,
          wiring,
          power,
          battery
        },
        port
      );
      if (!resolved.board) {
        return toToolResult(
          {
            ok: false,
            status: "error",
            command: "safety_preflight",
            stage: "resolve_board",
            errorCode: "BOARD_UNKNOWN",
            reasonCodes: ["BOARD_UNKNOWN"],
            error:
              "Could not resolve board reference for safety checks. Provide board or fqbn, or pass port for inference.",
            data: {
              board: board ?? null,
              fqbn: fqbn ?? null,
              port: port ?? null
            },
            nextActions: [
              "Run detect_hardware and pass selected board/fqbn.",
              "Use search_board_reference to find a matching board id."
            ]
          },
          true
        );
      }

      const preflight = runSafetyPreflight({
        board: resolved.board,
        wiring,
        power,
        battery
      });

      return toToolResult(
        {
          ok: preflight.status !== "blocked",
          status:
            preflight.status === "blocked"
              ? "error"
              : preflight.status === "pass_with_warnings"
                ? "warning"
                : "ok",
          command: "safety_preflight",
          stage: "electrical_preflight",
          errorCode: preflight.status === "blocked" ? "SAFETY_PREFLIGHT_BLOCKED" : undefined,
          reasonCodes: preflight.reasonCodes,
          data: {
            source: resolved.source,
            confidenceType: resolved.confidenceType,
            note: resolved.note ?? null,
            preflight
          },
          nextActions: preflight.nextActions,
          error:
            preflight.status === "blocked"
              ? "Safety preflight blocked operation due to electrical risk findings."
              : undefined
        },
        preflight.status === "blocked"
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "serial_open_session",
  {
    title: "Serial Open Session",
    description:
      "Open a stateful serial monitor session with port lock ownership. port and baudRate default to PORT and BAUD in tools/board.env.",
    inputSchema: {
      projectDir: projectDirSchema,
      port: z.string().optional().describe("Serial port path, e.g. COM6 or /dev/ttyACM0. Default: PORT."),
      baudRate: z.number().int().positive().optional().describe("Baud rate. Default: BAUD, else 9600."),
      ttlMs: z.number().int().min(5_000).max(600_000).optional().describe("Session lease TTL in ms."),
      maxBufferBytes: z
        .number()
        .int()
        .min(4096)
        .max(2_097_152)
        .optional()
        .describe("Max in-memory receive buffer.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  async ({ projectDir, port: portArg, baudRate: baudArg, ttlMs = 120_000, maxBufferBytes = 262_144 }) => {
    try {
      const targets = resolveTargets({ projectDir, port: portArg, baud: baudArg }, ["port"]);
      if (targets.missing.length > 0) {
        return settingsMissingResult("serial_open_session", targets);
      }
      const port = targets.port!;
      const baudRate = targets.baud ?? 9600;
      const baudGate = checkBaud(baudRate);
      if (!baudGate.ok) {
        return gateFailedResult("serial_open_session", "baud_check", baudGate);
      }
      const result = await serialSessionManager.openSession({
        cliPath: arduinoConfig.cliPath,
        port,
        baudRate,
        ttlMs,
        maxBufferBytes
      });
      return toToolResult(
        {
          ok: result.ok,
          status: result.ok ? "ok" : "error",
          command: "serial_open_session",
          stage: "serial_session_open",
          errorCode: result.errorCode,
          retryable: result.retryable,
          reasonCodes: result.errorCode ? [result.errorCode] : undefined,
          data: {
            session: result.session ?? null,
            lockHeldBy: result.lockHeldBy ?? null
          },
          error: result.error
        },
        !result.ok
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "serial_list_sessions",
  {
    title: "Serial List Sessions",
    description: "List active serial sessions and current port lock state.",
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async () => {
    try {
      const sessions = serialSessionManager.listSessions();
      return toToolResult({
        ok: true,
        status: "ok",
        command: "serial_list_sessions",
        data: {
          count: sessions.length,
          sessions,
          locks: portCoordinator.list()
        }
      });
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "serial_read",
  {
    title: "Serial Read",
    description:
      "Read buffered bytes from a serial session. Also works for up to 10 minutes after the session ended (closed, expired or board disconnected), returning what arrived before it ended.",
    inputSchema: {
      sessionId: z.string(),
      fromOffset: z.number().int().min(0).optional().describe("Read offset cursor. Defaults to current buffer start."),
      maxBytes: z.number().int().min(1).max(1_048_576).optional().describe("Maximum bytes to return."),
      encoding: z.enum(["utf8", "base64"]).optional().describe("Output encoding. Default: utf8.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async ({ sessionId, fromOffset, maxBytes = 8192, encoding = "utf8" }) => {
    try {
      const result = serialSessionManager.readSession(sessionId, fromOffset ?? null, maxBytes, encoding);
      return toToolResult(
        {
          ok: result.ok,
          status: result.ok ? (result.endedNote ? "warning" : "ok") : "error",
          note: result.endedNote,
          command: "serial_read",
          stage: "serial_session_read",
          errorCode: result.errorCode,
          reasonCodes: result.errorCode ? [result.errorCode] : undefined,
          data: result.ok
            ? {
                session: result.session,
                chunk: {
                  data: result.data,
                  encoding: result.encoding,
                  bytesRead: result.bytesRead,
                  startOffset: result.startOffset,
                  nextOffset: result.nextOffset,
                  truncated: result.truncated
                }
              }
            : {
                session: result.session ?? null
              },
          error: result.error
        },
        !result.ok
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "serial_expect",
  {
    title: "Serial Expect",
    description: "Wait for a string pattern in a serial session buffer with timeout.",
    inputSchema: {
      sessionId: z.string(),
      pattern: z.string().min(1),
      timeoutMs: z.number().int().min(200).max(120_000).optional(),
      caseSensitive: z.boolean().optional(),
      fromOffset: z.number().int().min(0).optional().describe("Optional explicit cursor offset.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async ({ sessionId, pattern, timeoutMs = 10_000, caseSensitive = false, fromOffset }) => {
    try {
      const result = await serialSessionManager.expectInSession(
        sessionId,
        pattern,
        timeoutMs,
        caseSensitive,
        fromOffset ?? null
      );
      return toToolResult(
        {
          ok: result.ok,
          status: result.ok ? "ok" : "error",
          command: "serial_expect",
          stage: "serial_session_expect",
          errorCode: result.errorCode,
          reasonCodes: result.errorCode ? [result.errorCode] : undefined,
          data: {
            session: result.session ?? null,
            matched: result.matched ?? false,
            pattern: result.pattern ?? pattern,
            matchIndex: result.matchIndex ?? null,
            fromOffset: result.fromOffset ?? null,
            timeoutMs: result.timeoutMs ?? timeoutMs
          },
          error: result.error
        },
        !result.ok
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "serial_record",
  {
    title: "Serial Record",
    description:
      `Record everything an open serial session receives for durationMs (up to ${MAX_RECORD_MS / 60_000} min), keeping the session alive meanwhile, and return the lines. Use it for logging runs instead of chaining serial_expect timeouts. saveTo writes every line to a file for analysis. Long recordings may be moved to the background by the client; the result arrives when it finishes.`,
    inputSchema: {
      sessionId: z.string(),
      durationMs: z
        .number()
        .int()
        .min(1_000)
        .max(MAX_RECORD_MS)
        .optional()
        .describe("How long to record. Default 60000."),
      includeBuffered: z
        .boolean()
        .optional()
        .describe(
          "Also include data already buffered before this call, e.g. the boot output right after serial_open_session. Default false: only data arriving during the recording."
        ),
      fromOffset: z.number().int().min(0).optional().describe("Explicit start offset; overrides includeBuffered."),
      saveTo: z
        .string()
        .refine((p) => path.isAbsolute(p), "saveTo must be an absolute path.")
        .optional()
        .describe("Absolute path of a text file to write every recorded line to."),
      overwrite: z.boolean().optional().describe("Allow saveTo to replace an existing file. Default false."),
      maxLines: z
        .number()
        .int()
        .min(1)
        .max(5_000)
        .optional()
        .describe("Most recent lines to return in the result (default 400); saveTo always gets all of them.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async ({ sessionId, durationMs = 60_000, includeBuffered = false, fromOffset, saveTo, overwrite = false, maxLines = 400 }) => {
    try {
      if (saveTo && !overwrite && fs.existsSync(saveTo)) {
        return toToolResult(
          {
            ok: false,
            status: "error",
            command: "serial_record",
            stage: "validate",
            errorCode: "SAVE_TARGET_EXISTS",
            error: `${saveTo} already exists. Pass overwrite=true to replace it, or choose another path. Nothing was recorded.`
          },
          true
        );
      }

      const startOffset =
        fromOffset ?? (includeBuffered ? serialSessionManager.getSessionSummary(sessionId)?.bufferStartOffset ?? null : null);
      const result = await serialSessionManager.recordSession(sessionId, durationMs, startOffset);
      if (result.text === undefined) {
        return toToolResult(
          {
            ok: false,
            status: "error",
            command: "serial_record",
            stage: "serial_session_record",
            errorCode: result.errorCode,
            reasonCodes: result.errorCode ? [result.errorCode] : undefined,
            data: { session: result.session ?? null },
            error: result.error
          },
          true
        );
      }

      const lines = serialLines(result.text);
      let savedTo: string | null = null;
      if (saveTo) {
        fs.mkdirSync(path.dirname(saveTo), { recursive: true });
        fs.writeFileSync(saveTo, lines.length > 0 ? `${lines.join("\n")}\n` : "");
        savedTo = saveTo;
      }
      const returned = lines.slice(-maxLines);
      const notes: string[] = [];
      if (result.bytes === 0) {
        notes.push("No serial data arrived: check the baud rate and that the sketch prints.");
      }
      if (result.truncated) {
        notes.push("The buffer had already dropped part of the requested data: open the session with a larger maxBufferBytes.");
      }
      if (returned.length < lines.length) {
        notes.push(
          `Returned the last ${returned.length} of ${lines.length} lines${savedTo ? `; all lines are in ${savedTo}` : " (use saveTo to keep them all)"}.`
        );
      }

      return toToolResult(
        {
          ok: result.ok,
          status: !result.ok ? "error" : notes.length > 0 ? "warning" : "ok",
          command: "serial_record",
          stage: "serial_session_record",
          errorCode: result.errorCode,
          reasonCodes: result.errorCode ? [result.errorCode] : undefined,
          note: notes.length > 0 ? notes.join(" ") : undefined,
          data: {
            session: result.session ?? null,
            requestedMs: result.requestedMs,
            durationMs: result.durationMs,
            endedEarly: result.endedEarly,
            bytes: result.bytes,
            startOffset: result.startOffset,
            nextOffset: result.nextOffset,
            truncated: result.truncated,
            lineCount: lines.length,
            omittedLines: lines.length - returned.length,
            bootMarker: findBootMarker(result.text),
            savedTo,
            lines: returned
          },
          error: result.error
        },
        !result.ok
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "serial_write",
  {
    title: "Serial Write",
    description: "Write bytes to an open serial session. Safety preflight is enforced unless explicitly skipped.",
    inputSchema: {
      sessionId: z.string(),
      data: z.string().describe("Payload to send."),
      encoding: z.enum(["utf8", "base64"]).optional().describe("Payload encoding. Default: utf8."),
      lineEnding: z.enum(["none", "lf", "crlf"]).optional().describe("Optional line ending append."),
      unsafeSkipPreflight: z
        .boolean()
        .optional()
        .describe("If true, bypasses safety_preflight checks. Use only with explicit user acceptance."),
      safetyContext: z
        .object({
          board: z.string().optional(),
          fqbn: z.string().optional(),
          wiring: z
            .array(
              z.object({
                pin: z.string(),
                direction: z.enum(["input", "output", "bidirectional"]).optional(),
                signalType: z.enum(["digital", "analog", "i2c", "spi", "uart", "power", "ground", "other"]).optional(),
                voltage: z.number().optional(),
                currentMa: z.number().optional(),
                notes: z.string().optional()
              })
            )
            .optional(),
          power: z
            .object({
              supplyVoltage: z.number().optional(),
              totalCurrentMa: z.number().optional(),
              supplyThrough: z.enum(["usb", "vin", "5v_pin", "3v3_pin", "gpio_pin", "unknown"]).optional()
            })
            .optional(),
          battery: z
            .object({
              capacityMah: z.number().positive().optional(),
              chargeCurrentMa: z.number().nonnegative().optional(),
              chemistry: z.enum(["lipo", "li-ion", "other"]).optional(),
              connecting: z.boolean().optional(),
              polarityConfirmed: z.boolean().optional()
            })
            .optional()
        })
        .optional()
    },
    outputSchema: toolOutputShape,
    annotations: {
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  async ({ sessionId, data, encoding = "utf8", lineEnding = "none", unsafeSkipPreflight = false, safetyContext }) => {
    try {
      const session = serialSessionManager.getSessionSummary(sessionId);
      if (!session) {
        return toToolResult(
          {
            ok: false,
            status: "error",
            command: "serial_write",
            stage: "resolve_session",
            errorCode: "SESSION_NOT_FOUND",
            reasonCodes: ["SESSION_NOT_FOUND"],
            error: `No serial session found for id ${sessionId}.`
          },
          true
        );
      }

      const safetyGate = await runSafetyGate(
        {
          board: safetyContext?.board,
          fqbn: safetyContext?.fqbn,
          wiring: safetyContext?.wiring,
          power: safetyContext?.power,
          battery: safetyContext?.battery
        },
        session.port,
        unsafeSkipPreflight
      );

      if (!safetyGate.ok) {
        return toToolResult(
          {
            ok: false,
            status: "error",
            command: "serial_write",
            stage: "preflight",
            errorCode: safetyGate.errorCode,
            reasonCodes: safetyGate.reasonCodes,
            error: safetyGate.error,
            data: {
              session,
              safetyContext: safetyContext ?? null
            },
            nextActions: [
              "Run safety_preflight with board/fqbn and wiring/power details.",
              "Use unsafeSkipPreflight=true only with explicit user risk acceptance."
            ]
          },
          true
        );
      }

      let payload: Buffer;
      try {
        payload = encoding === "base64" ? Buffer.from(data, "base64") : Buffer.from(data, "utf8");
      } catch (error) {
        return toToolResult(
          {
            ok: false,
            status: "error",
            command: "serial_write",
            stage: "decode_payload",
            errorCode: "INVALID_PAYLOAD_ENCODING",
            reasonCodes: ["INVALID_PAYLOAD_ENCODING"],
            error: error instanceof Error ? error.message : "Failed to decode payload."
          },
          true
        );
      }

      if (lineEnding === "lf") {
        payload = Buffer.concat([payload, Buffer.from("\n")]);
      } else if (lineEnding === "crlf") {
        payload = Buffer.concat([payload, Buffer.from("\r\n")]);
      }

      const result = serialSessionManager.writeSession(sessionId, payload);
      return toToolResult(
        {
          ok: result.ok,
          status: result.ok
            ? safetyGate.skipped
              ? "warning"
              : safetyGate.safety?.status === "pass_with_warnings"
                ? "warning"
                : "ok"
            : "error",
          command: "serial_write",
          stage: "serial_session_write",
          errorCode: result.errorCode,
          reasonCodes: safetyGate.skipped
            ? ["SAFETY_PREFLIGHT_SKIPPED"]
            : safetyGate.safety?.reasonCodes ?? undefined,
          data: {
            session: result.session ?? session,
            writtenBytes: result.writtenBytes ?? 0,
            safety: safetyGate.skipped
              ? { skipped: true }
              : {
                  source: safetyGate.source,
                  confidenceType: safetyGate.confidenceType,
                  preflight: safetyGate.safety
                }
          },
          error: result.error
        },
        !result.ok
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "serial_close_session",
  {
    title: "Serial Close Session",
    description: "Close a serial session and release its port lock.",
    inputSchema: {
      sessionId: z.string()
    },
    outputSchema: toolOutputShape,
    annotations: {
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  async ({ sessionId }) => {
    try {
      const result = serialSessionManager.closeSession(sessionId);
      return toToolResult(
        {
          ok: result.ok,
          status: result.ok ? "ok" : "error",
          command: "serial_close_session",
          stage: "serial_session_close",
          errorCode: result.errorCode,
          reasonCodes: result.errorCode ? [result.errorCode] : undefined,
          data: {
            session: result.session ?? null
          },
          error: result.error
        },
        !result.ok
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "get_board_details",
  {
    title: "Get Board Details",
    description:
      "Get detailed board metadata from arduino-cli for a specific FQBN, including menu options such as cpu=. fqbn defaults to FQBN in tools/board.env.",
    inputSchema: {
      projectDir: projectDirSchema,
      fqbn: z.string().optional().describe("Board FQBN, e.g. arduino:avr:uno. Default: FQBN.")
    },
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async ({ projectDir, fqbn: fqbnArg }) => {
    try {
      const targets = resolveTargets({ projectDir, fqbn: fqbnArg }, ["fqbn"]);
      if (targets.missing.length > 0) {
        return settingsMissingResult("board details", targets);
      }
      const fqbn = targets.fqbn!;
      const raw = await runArduinoCli(arduinoConfig, ["board", "details", "--fqbn", fqbn, "--format", "json"]);
      const parsed = tryParseJson<unknown>(raw.stdout);
      return toToolResult(
        {
          ok: raw.ok,
          command: "board details",
          data: {
            fqbn,
            details: parsed
          },
          raw,
          error: raw.ok ? undefined : withCliHint("arduino-cli board details failed.", raw)
        },
        !raw.ok
      );
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "list_board_reference",
  {
    title: "List Board Reference",
    description: "List local board reference entries with pin/spec metadata.",
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async () => {
    try {
      const boards = listBoardReferences();
      return toToolResult({
        ok: true,
        data: {
          count: boards.length,
          boards
        }
      });
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerTool(
  "search_board_reference",
  {
    title: "Search Board Reference",
    description: "Search local board reference by board name, alias, id, or FQBN.",
    inputSchema: {
      query: z.string().min(1)
    },
    outputSchema: toolOutputShape,
    annotations: {
      readOnlyHint: true,
      openWorldHint: false
    }
  },
  async ({ query }) => {
    try {
      const boards = findBoardReference(query);
      return toToolResult({
        ok: true,
        data: {
          query,
          count: boards.length,
          boards
        }
      });
    } catch (error) {
      return toUnhandledError(error);
    }
  }
);

server.registerResource(
  "arduino-board-reference",
  "arduino://boards/reference",
  {
    title: "Arduino Board Reference",
    description: "Static board pin/reference metadata for supported boards in this server.",
    mimeType: "application/json"
  },
  async (uri) => {
    const boards = listBoardReferences();
    return {
      contents: [
        {
          uri: uri.toString(),
          mimeType: "application/json",
          text: JSON.stringify(
            {
              version: "2026-02-28",
              count: boards.length,
              boards
            },
            null,
            2
          )
        }
      ]
    };
  }
);

server.registerPrompt(
  "arduino-cli-bootstrap-policy",
  {
    title: "Arduino CLI Bootstrap Policy",
    description: "Strict setup policy for agents when Arduino CLI is missing.",
    argsSchema: {
      platform: z.string().optional().describe("Optional platform hint, e.g. win32, darwin, linux.")
    }
  },
  async ({ platform }) => {
    const detectedPlatform = platform?.trim() || process.platform;
    const guide = getArduinoCliInstallGuide(process.platform);
    const envVarGuide = getEnvVarGuide();

    return {
      description: "Agent policy for bootstrapping Arduino CLI dependency.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "Follow this strict policy:",
              "1) Run arduino_cli_doctor first.",
              "2) If installed=false, run install_arduino_cli with method=auto.",
              "3) If install_arduino_cli fails, then use manual install instructions.",
              "4) If binary is not on PATH, set ARDUINO_CLI_PATH.",
              "5) Re-run arduino_cli_doctor until installed=true.",
              "6) Only then run detect_hardware/compile/upload.",
              "7) Do not run fallback non-arduino-cli hardware scans.",
              "",
              `Platform hint: ${detectedPlatform}`,
              `Install guide: ${JSON.stringify(guide, null, 2)}`,
              `Env var guide: ${JSON.stringify(envVarGuide, null, 2)}`
            ].join("\n")
          }
        }
      ]
    };
  }
);

server.registerPrompt(
  "arduino-setup-assistant",
  {
    title: "Arduino Setup Assistant",
    description: "Prompt template for wiring/setup guidance based on board + sensor.",
    argsSchema: {
      board: z.string().describe("Board model, e.g. Arduino Uno R3."),
      sensor: z.string().describe("Sensor/module model, e.g. HC-SR04 or DHT22."),
      userGoal: z.string().optional().describe("What the user wants to achieve with the setup.")
    }
  },
  async ({ board, sensor, userGoal }) => {
    return {
      description: "Generate safe wiring + upload guidance for the user setup.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `I have board: ${board}`,
              `I have sensor/module: ${sensor}`,
              userGoal ? `Goal: ${userGoal}` : "Goal: basic sensor readout.",
              "Provide:",
              "1) Required wiring connections with exact pin mapping.",
              "2) Voltage safety notes (3.3V vs 5V).",
              "3) Minimal Arduino sketch.",
              "4) Compile and upload steps using arduino-cli."
            ].join("\n")
          }
        }
      ]
    };
  }
);

async function main() {
  process.on("SIGINT", () => {
    serialSessionManager.dispose();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    serialSessionManager.dispose();
    process.exit(0);
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("arduino-mcp-server running on stdio");
}

main().catch((error) => {
  console.error("Fatal error in main():", error);
  process.exit(1);
});

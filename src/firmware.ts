// Firmware backup and restore: read a board's whole flash to a file that can be written back,
// with a JSON sidecar that identifies the board it came from.
//
//   AVR (arduino:avr:*)   avrdude from the installed core, settings from the board's properties,
//                         Intel HEX image.
//   ESP8266 / ESP32       esptool (core-shipped, else on PATH, else `python3 -m esptool`), whole flash
//                         (size from flash-id) to a raw .bin.
//
// Everything that runs a program goes through FirmwareDeps.run, so tests can use canned output.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandResult } from "./arduinoCli.js";

export type Runner = (command: string, args: string[], timeoutMs: number) => Promise<CommandResult>;

export interface FirmwareDeps {
  run: Runner;
  cliPath: string;
  /** For tests: file existence checks used when looking for core-shipped tools. */
  fileExists?: (file: string) => boolean;
  /** For tests: the PATH used to look for an esptool executable. */
  pathEnv?: string;
  now?: () => Date;
  /** Python with pyserial, for the 1200 baud touch (default: ARDUINO_PYTHON_PATH, else python3). */
  python?: string;
  /** For tests: replaces the real wait between port polls. */
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for the bootloader port (default 10 s) and for the program port to come back (default 15 s). */
  bootloaderWaitMs?: number;
  programPortWaitMs?: number;
  pollMs?: number;
}

export type FirmwareFamily = "avr" | "esp8266" | "esp32";

export interface UsbIdentity {
  vid: string | null;
  pid: string | null;
  serialNumber: string | null;
}

export interface FirmwareSidecar {
  formatVersion: 1;
  createdAt: string;
  label: string | null;
  family: FirmwareFamily;
  fqbn: string;
  port: string;
  usb: UsbIdentity | null;
  mcu?: string;
  deviceSignature?: string;
  chip?: string;
  mac?: string;
  flashId?: { manufacturer?: string; device?: string };
  flashSizeBytes: number | null;
  image: { file: string; format: "ihex" | "bin"; bytes: number; sha256: string };
  tool: { name: "avrdude" | "esptool"; command: string; source: string; version: string | null };
  readBaud?: number;
  /** Boards that reset into their bootloader with a 1200 baud touch (Pro Micro): where the bootloader appeared. */
  bootloader?: { port: string; usb: UsbIdentity | null };
  /** The program-mode port name is not stable on this board (it can change after a reset); do not match on it. */
  portUnstable?: boolean;
}

export interface StepLog {
  step: string;
  command: string;
  args: string[];
  ok: boolean;
  durationMs: number;
  outputTail: string;
}

export interface FirmwareOpResult {
  /** 1200 baud boards: where the bootloader appeared, where the program port is after the operation, how many resets. */
  bootloader?: { port: string; usb: UsbIdentity | null };
  programPortAfter?: string;
  resets?: number;
  ok: boolean;
  errorCode?: string;
  error?: string;
  imagePath?: string;
  sidecarPath?: string;
  sidecar?: FirmwareSidecar;
  verified?: boolean;
  notes: string[];
  steps: StepLog[];
}

// ------------------------------------------------------------------ pure helpers

export function familyFromFqbn(fqbn: string | undefined): FirmwareFamily | null {
  const arch = fqbn?.split(":")[1];
  if (arch === "avr") return "avr";
  if (arch === "esp8266") return "esp8266";
  if (arch === "esp32") return "esp32";
  return null;
}

export function chipFamily(chip: string | undefined): FirmwareFamily | null {
  if (!chip) return null;
  if (/esp8266/i.test(chip)) return "esp8266";
  if (/esp32/i.test(chip)) return "esp32";
  return null;
}

/** Parse `arduino-cli board details --show-properties` output (key=value lines). */
export function parseProperties(text: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) {
      props[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
  }
  return props;
}

/** A tools.<tool>.<key> property with {path} and other {placeholders} filled in; undefined if unresolved. */
export function toolProperty(props: Record<string, string>, tool: string, key: string): string | undefined {
  let value = props[`tools.${tool}.${key}`];
  if (value === undefined) return undefined;
  const toolPath = props[`tools.${tool}.path`] ?? props[`runtime.tools.${tool}.path`];
  for (let i = 0; i < 5 && value.includes("{"); i++) {
    value = value.replace(/\{([^{}]+)\}/g, (whole, name: string) =>
      name === "path" ? toolPath ?? whole : props[`tools.${tool}.${name}`] ?? props[name] ?? whole
    );
  }
  return value.includes("{") ? undefined : value;
}

export interface AvrdudePlan {
  cmd: string;
  config: string;
  mcu: string;
  protocol: string;
  speed: string | null;
  version: string | null;
  /** The board enters its bootloader with a 1200 baud touch and appears on another port (Leonardo/Micro/Pro Micro). */
  touch1200: boolean;
  /** Size of the application section (upload.maximum_size); the bootloader sits above it. */
  maxAppBytes: number | null;
}

/** How to talk to an AVR board's bootloader, from its board properties. Nothing is hard-coded. */
export function avrdudePlan(props: Record<string, string>): { plan: AvrdudePlan } | { error: string } {
  const uploadTool = props["upload.tool.default"] ?? props["upload.tool"];
  if (uploadTool && uploadTool !== "avrdude") {
    return { error: `This board uploads with "${uploadTool}", not avrdude; firmware backup supports avrdude boards only.` };
  }
  const cmd = toolProperty(props, "avrdude", "cmd.path");
  const config = toolProperty(props, "avrdude", "config.path");
  const mcu = props["build.mcu"];
  const protocol = props["upload.protocol"];
  const missing = [
    !cmd && "tools.avrdude.cmd.path",
    !config && "tools.avrdude.config.path",
    !mcu && "build.mcu",
    !protocol && "upload.protocol"
  ].filter(Boolean);
  if (missing.length > 0) {
    return { error: `Board properties lack ${missing.join(", ")}; cannot build the avrdude command.` };
  }
  const toolPath = props["tools.avrdude.path"] ?? props["runtime.tools.avrdude.path"];
  return {
    plan: {
      cmd: cmd!,
      config: config!,
      mcu: mcu!,
      protocol: protocol!,
      speed: props["upload.speed"] ?? null,
      version: toolPath ? path.basename(toolPath) : null,
      touch1200: props["upload.use_1200bps_touch"] === "true",
      maxAppBytes: Number(props["upload.maximum_size"]) > 0 ? Number(props["upload.maximum_size"]) : null
    }
  };
}

export function avrdudeArgs(plan: AvrdudePlan, port: string, op: "read" | "write" | "verify", file: string): string[] {
  const base = [`-C${plan.config}`, `-p${plan.mcu}`, `-c${plan.protocol}`, `-P${port}`];
  if (plan.speed) base.push(`-b${plan.speed}`);
  // Verify: compare the flash with the file; nothing is written.
  if (op === "verify") return [...base, `-Uflash:v:${file}:i`];
  // Writing: -D as in the core's upload pattern (the bootloader erases page by page); verify stays on.
  // Reading: -v so avrdude 8 prints the device signature (the chip id recorded in the sidecar).
  return op === "read" ? [...base, "-v", `-Uflash:r:${file}:i`] : [...base, "-D", `-Uflash:w:${file}:i`];
}

/** Flash size of common AVR MCUs (for restore checks); null when unknown. */
const AVR_FLASH_BYTES: Record<string, number> = {
  atmega8: 8192,
  atmega168: 16384,
  atmega168p: 16384,
  atmega328: 32768,
  atmega328p: 32768,
  atmega328pb: 32768,
  atmega32u4: 32768,
  atmega644p: 65536,
  atmega1280: 131072,
  atmega1284p: 131072,
  atmega2560: 262144,
  attiny85: 8192
};

export function avrFlashBytes(mcu: string | undefined): number | null {
  return mcu ? AVR_FLASH_BYTES[mcu.toLowerCase()] ?? null : null;
}

export interface HexStats {
  valid: boolean;
  dataBytes: number;
  highestAddress: number;
  allErased: boolean; // every data byte is 0xFF
  allZero: boolean;
  problem?: string;
}

/** Check an Intel HEX file: record checksums, how much data it holds, and whether that data is blank. */
export function intelHexStats(text: string): HexStats {
  let base = 0;
  let dataBytes = 0;
  let highest = -1;
  let anyNotFF = false;
  let anyNotZero = false;
  let sawEof = false;
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (!/^:[0-9A-Fa-f]{10,}$/.test(line) || line.length % 2 === 0) {
      return { valid: false, dataBytes, highestAddress: highest, allErased: false, allZero: false, problem: `line ${index + 1} is not an Intel HEX record` };
    }
    const bytes = Buffer.from(line.slice(1), "hex");
    const sum = bytes.reduce((acc, b) => (acc + b) & 0xff, 0);
    const len = bytes[0];
    if (sum !== 0 || bytes.length !== len + 5) {
      return { valid: false, dataBytes, highestAddress: highest, allErased: false, allZero: false, problem: `bad checksum or length on line ${index + 1}` };
    }
    const addr = (bytes[1] << 8) | bytes[2];
    const type = bytes[3];
    const data = bytes.subarray(4, 4 + len);
    if (type === 0x00) {
      dataBytes += len;
      highest = Math.max(highest, base + addr + len - 1);
      for (const b of data) {
        if (b !== 0xff) anyNotFF = true;
        if (b !== 0x00) anyNotZero = true;
      }
    } else if (type === 0x01) {
      sawEof = true;
      break;
    } else if (type === 0x02) {
      base = ((data[0] << 8) | data[1]) << 4;
    } else if (type === 0x04) {
      base = ((data[0] << 8) | data[1]) << 16;
    }
  }
  if (!sawEof) {
    return { valid: false, dataBytes, highestAddress: highest, allErased: false, allZero: false, problem: "no end-of-file record (truncated read?)" };
  }
  return { valid: true, dataBytes, highestAddress: highest, allErased: dataBytes > 0 && !anyNotFF, allZero: dataBytes > 0 && !anyNotZero };
}

/**
 * An Intel HEX file with only the data below `limit` (addresses >= limit are dropped, records that cross the limit
 * are cut). Used to write the application section of a Caterina board without touching its bootloader.
 */
export function intelHexBelow(text: string, limit: number): { hex: string; droppedBytes: number } {
  const out: string[] = [];
  let base = 0;
  let dropped = 0;
  const record = (bytes: number[]) => {
    const sum = (0x100 - (bytes.reduce((acc, b) => acc + b, 0) & 0xff)) & 0xff;
    return `:${[...bytes, sum].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith(":")) continue;
    const bytes = Buffer.from(line.slice(1), "hex");
    const len = bytes[0];
    const addr = (bytes[1] << 8) | bytes[2];
    const type = bytes[3];
    if (type === 0x00) {
      const start = base + addr;
      const keep = Math.max(0, Math.min(len, limit - start));
      dropped += len - keep;
      if (keep > 0) {
        const kept = [...bytes.subarray(4, 4 + keep)];
        out.push(record([keep, (addr >> 8) & 0xff, addr & 0xff, 0x00, ...kept]));
      }
    } else if (type === 0x01) {
      break;
    } else {
      if (type === 0x02) base = ((bytes[4] << 8) | bytes[5]) << 4;
      if (type === 0x04) base = ((bytes[4] << 8) | bytes[5]) << 16;
      out.push(line.toUpperCase());
    }
  }
  out.push(":00000001FF");
  return { hex: `${out.join("\n")}\n`, droppedBytes: dropped };
}

export function parseAvrSignature(output: string): string | undefined {
  const match = output.match(/Device signature\s*=\s*((?:0x)?[0-9A-Fa-f]{2}(?:\s*(?:0x)?[0-9A-Fa-f]{2})+)/);
  return match ? match[1].replace(/0x/gi, "").replace(/\s+/g, " ").trim().toUpperCase() : undefined;
}

export interface EsptoolVersion {
  major: number;
  minor: number;
  patch: number;
  text: string;
}

export function parseEsptoolVersion(output: string): EsptoolVersion | null {
  const match = output.match(/v?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0), text: match[0].replace(/^v/, "") };
}

/** esptool v5 uses dashed command names; older versions use underscores. */
export function esptoolCommands(major: number) {
  const name = (base: string) => (major >= 5 ? base.replace(/_/g, "-") : base);
  return {
    flashId: name("flash_id"),
    readFlash: name("read_flash"),
    writeFlash: name("write_flash"),
    verifyFlash: name("verify_flash"),
    readMac: name("read_mac")
  };
}

export interface FlashIdInfo {
  chip?: string;
  mac?: string;
  manufacturer?: string;
  device?: string;
  flashSizeBytes?: number;
}

/** Parse esptool flash_id / flash-id output (v4 "Chip is X", v5 "Chip type: X"). */
export function parseFlashId(output: string): FlashIdInfo {
  const info: FlashIdInfo = {};
  // A whole line "Chip is X" (v4) or "Chip type: X" (v5), not "Detecting chip type... X".
  const chip = output.match(/^\s*Chip (?:is\s+|type:\s*)([^\r\n]+)/im);
  if (chip) info.chip = chip[1].trim();
  const mac = output.match(/MAC:\s*((?:[0-9a-f]{2}:){5}[0-9a-f]{2})/i);
  if (mac) info.mac = mac[1].toLowerCase();
  const manufacturer = output.match(/Manufacturer:\s*([0-9a-fx]+)/i);
  if (manufacturer) info.manufacturer = manufacturer[1];
  const device = output.match(/Device:\s*([0-9a-fx]+)/i);
  if (device) info.device = device[1];
  const size = output.match(/Detected flash size:\s*(\d+)\s*(KB|MB)/i);
  if (size) info.flashSizeBytes = Number(size[1]) * (size[2].toUpperCase() === "MB" ? 1024 * 1024 : 1024);
  return info;
}

export interface EsptoolCandidate {
  command: string;
  prefixArgs: string[];
  source: string;
}

/** Where to look for esptool, in order: the installed core, an executable on PATH, the Python module. */
export function esptoolCandidates(
  props: Record<string, string> | null,
  pathEnv: string,
  fileExists: (file: string) => boolean
): EsptoolCandidate[] {
  const candidates: EsptoolCandidate[] = [];
  if (props) {
    const platform = props["runtime.platform.path"];
    const python = props["runtime.tools.python3.path"];
    const esp8266Script = platform ? path.join(platform, "tools", "esptool", "esptool.py") : null;
    if (esp8266Script && fileExists(esp8266Script)) {
      const pythonBin = python && fileExists(path.join(python, "python3")) ? path.join(python, "python3") : "python3";
      candidates.push({ command: pythonBin, prefixArgs: [esp8266Script], source: "esp8266 core" });
    }
    const esp32Tool = props["runtime.tools.esptool_py.path"] ?? props["tools.esptool_py.path"];
    if (esp32Tool) {
      for (const name of ["esptool", "esptool.py"]) {
        const file = path.join(esp32Tool, name);
        if (fileExists(file)) {
          candidates.push({ command: file, prefixArgs: [], source: "esp32 core" });
          break;
        }
      }
    }
  }
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const name of ["esptool", "esptool.py"]) {
      const file = path.join(dir, name);
      if (fileExists(file) && !candidates.some((c) => c.command === file)) {
        candidates.push({ command: file, prefixArgs: [], source: "PATH" });
      }
    }
  }
  candidates.push({ command: "python3", prefixArgs: ["-m", "esptool"], source: "python3 -m esptool" });
  return candidates;
}

export function backupBaseName(label: string | undefined, family: FirmwareFamily, date: Date): string {
  const slug = (label ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
  return `${slug || family}-${stamp}`;
}

export interface BoardIdentity {
  family: FirmwareFamily;
  fqbn: string;
  port: string;
  usb: UsbIdentity | null;
  mac?: string;
  /** 1200 baud boards: the program-mode port name can change after a reset, so it is not part of the identity. */
  portUnstable?: boolean;
}

export type MatchStrength = "mac" | "fqbn+port+usb";

/** The fields of a sidecar or an upload record that say which board it belongs to. */
export interface BoardTagged {
  family: FirmwareFamily;
  fqbn: string;
  port: string;
  usb: UsbIdentity | null;
  mac?: string;
  portUnstable?: boolean;
}

/**
 * Whether a backup belongs to the connected board. ESP boards match on their MAC address. AVR boards
 * have no unique ID readable through the bootloader, so they match on FQBN + port + USB VID/PID, which
 * any board of the same type on the same port and USB chip also passes.
 */
export function sidecarMatchesBoard(sidecar: BoardTagged, board: BoardIdentity): { match: boolean; strength?: MatchStrength } {
  if (sidecar.family !== board.family) return { match: false };
  if (board.family === "avr") {
    const usbMatch =
      !!sidecar.usb?.vid &&
      !!board.usb?.vid &&
      sidecar.usb.vid.toLowerCase() === board.usb.vid.toLowerCase() &&
      (sidecar.usb.pid ?? "").toLowerCase() === (board.usb.pid ?? "").toLowerCase();
    const samePort = sidecar.port === board.port || (!!sidecar.portUnstable && !!board.portUnstable);
    return sidecar.fqbn === board.fqbn && samePort && usbMatch
      ? { match: true, strength: "fqbn+port+usb" }
      : { match: false };
  }
  return sidecar.mac && board.mac && sidecar.mac.toLowerCase() === board.mac.toLowerCase()
    ? { match: true, strength: "mac" }
    : { match: false };
}

export function readSidecar(file: string): FirmwareSidecar | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as FirmwareSidecar;
    return parsed && parsed.formatVersion === 1 && parsed.image?.file ? parsed : null;
  } catch {
    return null;
  }
}

/** Newest backup in dir that matches the board, or null. */
export function findMatchingBackup(
  dir: string,
  board: BoardIdentity
): { sidecarPath: string; sidecar: FirmwareSidecar; strength: MatchStrength } | null {
  if (!fs.existsSync(dir)) return null;
  const found = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => ({ sidecarPath: path.join(dir, name), sidecar: readSidecar(path.join(dir, name)) }))
    .filter((entry): entry is { sidecarPath: string; sidecar: FirmwareSidecar } => entry.sidecar !== null)
    .filter((entry) => fs.existsSync(path.join(dir, entry.sidecar.image.file)))
    .sort((a, b) => b.sidecar.createdAt.localeCompare(a.sidecar.createdAt));
  for (const entry of found) {
    const result = sidecarMatchesBoard(entry.sidecar, board);
    if (result.match) return { ...entry, strength: result.strength! };
  }
  return null;
}

export interface RestoreTarget {
  family: FirmwareFamily | null;
  mcu?: string;
  flashSizeBytes?: number | null;
}

/** Reasons a backup must not be written to the connected board (empty list = compatible). */
export function restoreProblems(sidecar: FirmwareSidecar, target: RestoreTarget): string[] {
  const problems: string[] = [];
  if (sidecar.family !== target.family) {
    problems.push(`The backup is for a ${sidecar.family} board, the connected board is ${target.family ?? "an unsupported type"}.`);
    return problems;
  }
  if (sidecar.family === "avr" && sidecar.mcu && target.mcu && sidecar.mcu !== target.mcu) {
    problems.push(`The backup is for ${sidecar.mcu}, the connected board's FQBN is ${target.mcu}.`);
  }
  if (sidecar.family !== "avr" && !target.flashSizeBytes) {
    problems.push("Could not detect the connected board's flash size.");
  }
  if (sidecar.flashSizeBytes && target.flashSizeBytes && sidecar.flashSizeBytes !== target.flashSizeBytes) {
    problems.push(`The backup holds ${sidecar.flashSizeBytes} bytes of flash, the connected board has ${target.flashSizeBytes}.`);
  }
  return problems;
}

/**
 * Serial speed for reading ESP flash. 460800 failed with "Invalid head of packet (0x0D): Possible serial noise"
 * on a CH340 NodeMCU (2026-11-27); 115200 read the whole 4 MB reliably (about 6 min).
 */
export const DEFAULT_ESP_READ_BAUD = 115_200;
/** Serial speed for writing ESP flash in restore_firmware: same reasoning as reading. */
export const DEFAULT_ESP_WRITE_BAUD = 115_200;

export const AVR_WEAK_MATCH_NOTE =
  "AVR boards have no unique ID readable through the bootloader, so the match uses FQBN + port + USB VID/PID: any board of the same type on the same port with the same USB chip counts as backed up.";

// ------------------------------------------------------------------ running the tools

function tailOf(raw: CommandResult, chars = 1500): string {
  const text = `${raw.stdout}\n${raw.stderr}`.trim();
  return text.length > chars ? `…${text.slice(-chars)}` : text;
}

function sha256File(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

async function logged(deps: FirmwareDeps, steps: StepLog[], step: string, command: string, args: string[], timeoutMs: number) {
  const raw = await deps.run(command, args, timeoutMs);
  steps.push({ step, command, args, ok: raw.ok, durationMs: raw.durationMs, outputTail: tailOf(raw, 600) });
  return raw;
}

export async function boardProperties(deps: FirmwareDeps, fqbn: string): Promise<Record<string, string> | null> {
  const raw = await deps.run(deps.cliPath, ["board", "details", "-b", fqbn, "--show-properties=expanded"], 60_000);
  return raw.ok ? parseProperties(raw.stdout) : null;
}

/** USB identity of a port from `arduino-cli board list`; null when the port is not connected. */
export async function portUsbIdentity(deps: FirmwareDeps, port: string): Promise<UsbIdentity | null> {
  const raw = await deps.run(deps.cliPath, ["board", "list", "--format", "json"], 60_000);
  if (!raw.ok) return null;
  try {
    const parsed = JSON.parse(raw.stdout) as { detected_ports?: Array<{ port?: { address?: string; properties?: Record<string, string> } }> };
    const entry = (parsed.detected_ports ?? []).find((e) => e.port?.address === port);
    if (!entry) return null;
    const props = entry.port?.properties ?? {};
    return { vid: props.vid ?? null, pid: props.pid ?? null, serialNumber: props.serialNumber || null };
  } catch {
    return null;
  }
}

export interface ResolvedEsptool extends EsptoolCandidate {
  version: EsptoolVersion | null;
}

export async function resolveEsptool(deps: FirmwareDeps, props: Record<string, string> | null): Promise<ResolvedEsptool | null> {
  const exists = deps.fileExists ?? ((file: string) => fs.existsSync(file));
  for (const candidate of esptoolCandidates(props, deps.pathEnv ?? process.env.PATH ?? "", exists)) {
    const raw = await deps.run(candidate.command, [...candidate.prefixArgs, "version"], 30_000);
    if (raw.ok) {
      return { ...candidate, version: parseEsptoolVersion(`${raw.stdout}\n${raw.stderr}`) };
    }
  }
  return null;
}

// ------------------------------------------------------------------ 1200 baud boards (Pro Micro)

/**
 * ATmega32U4 boards with native USB (Leonardo, Micro, Pro Micro; Caterina bootloader, avrdude protocol
 * avr109) enter their bootloader when the program port is opened at 1200 baud and closed. The bootloader
 * appears as a new port (or the same name again) and runs for about 8 s, so avrdude starts at once.
 * This is the same thing arduino-cli does before an upload (upload.use_1200bps_touch, upload.wait_for_upload_port).
 * Nothing else may open the port at 1200 baud.
 */
export const RECOVERY_TEXT =
  "Recovery: connect RST to GND two times quickly (the bootloader then runs for about 8 s), then upload or restore again (build plan rev 8, Addendum B.3).";

export interface PortEntry {
  address: string;
  usb: UsbIdentity | null;
}

/** Serial ports from `arduino-cli board list`; null when the list cannot be read. */
export async function listPorts(deps: FirmwareDeps): Promise<PortEntry[] | null> {
  const raw = await deps.run(deps.cliPath, ["board", "list", "--format", "json"], 60_000);
  if (!raw.ok) return null;
  try {
    const parsed = JSON.parse(raw.stdout) as {
      detected_ports?: Array<{ port?: { address?: string; protocol?: string; properties?: Record<string, string> } }>;
    };
    return (parsed.detected_ports ?? [])
      .filter((e) => e.port?.address && (e.port.protocol ?? "serial") === "serial")
      .map((e) => {
        const props = e.port?.properties ?? {};
        return {
          address: e.port!.address!,
          usb: props.vid ? { vid: props.vid, pid: props.pid ?? null, serialNumber: props.serialNumber || null } : null
        };
      });
  } catch {
    return null;
  }
}

function sameUsbId(a: UsbIdentity | null, b: UsbIdentity | null): boolean {
  return (
    !!a?.vid &&
    !!b?.vid &&
    a.vid.toLowerCase() === b.vid.toLowerCase() &&
    (a.pid ?? "").toLowerCase() === (b.pid ?? "").toLowerCase()
  );
}

const TOUCH_1200_SCRIPT = `
import sys, time
sys.path = [p for p in sys.path if p not in ("", ".")]
try:
    import serial
except Exception as e:
    print("pyserial not available: %s" % e)
    sys.exit(3)
try:
    ser = serial.Serial(sys.argv[1], 1200)
    ser.dtr = False
    time.sleep(0.1)
    ser.close()
except Exception as e:
    print("1200 baud touch failed: %s" % e)
    sys.exit(2)
time.sleep(0.4)
print("ok")
`;

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** After an upload to a 1200 baud board: the port that shows this USB ID (the program port can have another name). */
export async function waitForPortWithUsb(deps: FirmwareDeps, usb: UsbIdentity | null, timeoutMs = 15_000): Promise<string | null> {
  if (!usb?.vid) return null;
  const sleep = deps.sleep ?? realSleep;
  const poll = deps.pollMs ?? 250;
  let elapsed = 0;
  const started = Date.now();
  while (elapsed <= timeoutMs) {
    const now = await listPorts(deps);
    const hit = now?.find((p) => sameUsbId(p.usb, usb));
    if (hit) return hit.address;
    await sleep(poll);
    elapsed = Math.max(elapsed + poll, Date.now() - started);
  }
  return null;
}

export interface BootloaderRun<T> {
  ok: boolean;
  errorCode?: string;
  error?: string;
  /** What the operation returned; undefined when the operation did not run. */
  value?: T;
  programPort: string;
  programUsb: UsbIdentity | null;
  bootloader?: { port: string; usb: UsbIdentity | null };
  /** Where the program port is after the operation (it can have another name). */
  programPortAfter?: string;
  resets: number;
}

/**
 * One bootloader entry for one operation: 1200 baud touch on the program port, wait for the bootloader port
 * (up to 10 s), run `operation(bootloaderPort)` at once, then wait for the program port to come back
 * (up to 15 s). If the bootloader port does not appear, the operation does not run.
 */
export async function runWithBootloader<T>(
  deps: FirmwareDeps,
  steps: StepLog[],
  programPort: string,
  operation: (bootloaderPort: string) => Promise<T>
): Promise<BootloaderRun<T>> {
  const sleep = deps.sleep ?? realSleep;
  const poll = deps.pollMs ?? 250;
  const out = (extra: Partial<BootloaderRun<T>>): BootloaderRun<T> => ({ ok: false, programPort, programUsb, resets, ...extra });
  let resets = 0;
  let programUsb: UsbIdentity | null = null;

  const before = await listPorts(deps);
  if (!before) return out({ errorCode: "PORT_LIST_FAILED", error: "arduino-cli board list failed, so the bootloader port cannot be found. Nothing was written." });
  const programEntry = before.find((p) => p.address === programPort);
  if (!programEntry) {
    return out({ errorCode: "PORT_NOT_FOUND", error: `Port ${programPort} is not connected (arduino-cli board list). Check the cable and list_connected_boards.` });
  }
  programUsb = programEntry.usb;

  // 1. The touch.
  const python = deps.python ?? (process.env.ARDUINO_PYTHON_PATH?.trim() || "python3");
  const touchRaw = await logged(deps, steps, "1200 baud touch", python, ["-c", TOUCH_1200_SCRIPT, programPort], 30_000);
  resets = 1;
  if (!touchRaw.ok) {
    return out({ errorCode: "TOUCH_FAILED", error: `The 1200 baud touch on ${programPort} failed: ${tailOf(touchRaw, 300)} Nothing was written.` });
  }

  // 2. The bootloader port: a new port, or the program port again (it went away and came back, or shows another USB ID).
  const waitMs = deps.bootloaderWaitMs ?? 10_000;
  let elapsed = 0;
  const started = Date.now();
  let wentAway = false;
  let found: PortEntry | null = null;
  while (elapsed <= waitMs && !found) {
    const now = await listPorts(deps);
    if (now) {
      const added = now.filter((p) => !before.some((b) => b.address === p.address));
      const same = now.find((p) => p.address === programPort);
      if (added.length > 0) {
        found = added.find((p) => !programUsb?.vid || p.usb?.vid?.toLowerCase() === programUsb.vid.toLowerCase()) ?? added[0];
      } else if (!same) {
        wentAway = true;
      } else if (wentAway || (programUsb?.vid && same.usb && !sameUsbId(same.usb, programUsb))) {
        found = same;
      }
    }
    if (!found) {
      await sleep(poll);
      elapsed = Math.max(elapsed + poll, Date.now() - started);
    }
  }
  if (!found) {
    return out({
      errorCode: "BOOTLOADER_PORT_NOT_FOUND",
      error: `After the 1200 baud touch no bootloader port appeared within ${Math.round(waitMs / 1000)} s (program port ${programPort}). Nothing was written. ${RECOVERY_TEXT}`
    });
  }
  const bootloader = { port: found.address, usb: found.usb };

  // 3. The operation, at once.
  const value = await operation(found.address);

  // 4. The program port comes back.
  const returnMs = deps.programPortWaitMs ?? 15_000;
  elapsed = 0;
  const startedReturn = Date.now();
  let back: PortEntry | null = null;
  let gone = false;
  // When the bootloader and the program show the same USB ID (or none), only "the bootloader port went away"
  // or "another port name" tells that the program is back.
  const indistinct = sameUsbId(bootloader.usb, programUsb) || !programUsb?.vid;
  while (elapsed <= returnMs && !back) {
    const now = await listPorts(deps);
    if (now) {
      const candidates = now.filter((p) => !programUsb?.vid || sameUsbId(p.usb, programUsb));
      if (!now.some((p) => p.address === bootloader.port)) gone = true;
      back = candidates.find((p) => !indistinct || gone || p.address !== bootloader.port) ?? null;
    }
    if (!back) {
      await sleep(poll);
      elapsed = Math.max(elapsed + poll, Date.now() - startedReturn);
    }
  }
  if (!back) {
    return {
      ok: false,
      errorCode: "PROGRAM_PORT_NOT_BACK",
      error: `The program port did not come back within ${Math.round(returnMs / 1000)} s after the operation (bootloader port ${bootloader.port}, program port was ${programPort}). ${RECOVERY_TEXT}`,
      value,
      programPort,
      programUsb,
      bootloader,
      resets
    };
  }
  return { ok: true, value, programPort, programUsb, bootloader, programPortAfter: back.address, resets };
}

function ensureBackupDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const ignore = path.join(dir, ".gitignore");
  if (!fs.existsSync(ignore)) {
    // ESP images usually hold the saved Wi-Fi name and password in plain text: never commit backups.
    fs.writeFileSync(ignore, "*\n");
  } else {
    // An older or hand-written .gitignore must also cover the upload records in uploads/ (they hold images too).
    const lines = fs.readFileSync(ignore, "utf8").split(/\r?\n/).map((line) => line.trim());
    if (!lines.some((line) => line === "*" || line === "uploads" || line === "uploads/")) {
      fs.appendFileSync(ignore, `${fs.readFileSync(ignore, "utf8").endsWith("\n") ? "" : "\n"}uploads/\n`);
    }
  }
}

function fail(errorCode: string, error: string, steps: StepLog[], notes: string[] = []): FirmwareOpResult {
  return { ok: false, errorCode, error, steps, notes };
}

export interface BackupInput {
  fqbn: string;
  port: string;
  backupDir: string;
  label?: string;
  readBaud?: number;
}

export async function backupFirmware(deps: FirmwareDeps, input: BackupInput): Promise<FirmwareOpResult> {
  const steps: StepLog[] = [];
  const family = familyFromFqbn(input.fqbn);
  if (!family) {
    return fail("UNSUPPORTED_BOARD", `Firmware backup supports arduino:avr, esp8266 and esp32 boards, not ${input.fqbn}.`, steps);
  }
  const usb = await portUsbIdentity(deps, input.port);
  if (!usb) {
    return fail("PORT_NOT_FOUND", `Port ${input.port} is not connected (arduino-cli board list). Check the cable and list_connected_boards.`, steps);
  }
  const date = (deps.now ?? (() => new Date()))();
  const base = backupBaseName(input.label, family, date);
  ensureBackupDir(input.backupDir);

  if (family === "avr") {
    const props = await boardProperties(deps, input.fqbn);
    if (!props) {
      return fail("BOARD_DETAILS_FAILED", `arduino-cli board details failed for ${input.fqbn}: is its core installed?`, steps);
    }
    const planned = avrdudePlan(props);
    if ("error" in planned) {
      return fail("UNSUPPORTED_BOARD", planned.error, steps);
    }
    const plan = planned.plan;
    const imagePath = path.join(input.backupDir, `${base}.hex`);
    let raw: CommandResult;
    let touchRun: BootloaderRun<CommandResult> | null = null;
    if (plan.touch1200) {
      // Pro Micro: bootloader entry, then avrdude on the bootloader port.
      touchRun = await runWithBootloader(deps, steps, input.port, (blPort) =>
        logged(deps, steps, "avrdude read flash", plan.cmd, avrdudeArgs(plan, blPort, "read", imagePath), 180_000)
      );
      if (!touchRun.value) {
        return { ...fail(touchRun.errorCode ?? "BOOTLOADER_FAILED", touchRun.error ?? "The bootloader could not be entered.", steps), resets: touchRun.resets };
      }
      raw = touchRun.value;
    } else {
      raw = await logged(deps, steps, "avrdude read flash", plan.cmd, avrdudeArgs(plan, input.port, "read", imagePath), 180_000);
    }
    if (!raw.ok || !fs.existsSync(imagePath)) {
      fs.rmSync(imagePath, { force: true });
      return { ...fail("FLASH_READ_FAILED", `avrdude could not read the flash: ${tailOf(raw, 400)}${touchRun?.error ? ` ${touchRun.error}` : ""}`, steps), resets: touchRun?.resets };
    }
    const stats = intelHexStats(fs.readFileSync(imagePath, "utf8"));
    if (!stats.valid || stats.dataBytes === 0 || stats.allErased || stats.allZero) {
      fs.rmSync(imagePath, { force: true });
      const why = !stats.valid
        ? `the HEX file is damaged (${stats.problem})`
        : stats.dataBytes === 0
          ? "it holds no data"
          : stats.allErased
            ? "every byte is 0xFF: the flash is empty, or read-protected by lock bits"
            : "every byte is 0x00: the flash is read-protected by lock bits";
      return { ...fail("FLASH_UNREADABLE", `The flash read back unusable data, so no backup was saved: ${why}.`, steps), resets: touchRun?.resets };
    }
    const sidecar: FirmwareSidecar = {
      formatVersion: 1,
      createdAt: date.toISOString(),
      label: input.label ?? null,
      family,
      fqbn: input.fqbn,
      port: input.port,
      usb: touchRun?.programUsb ?? usb,
      mcu: plan.mcu,
      deviceSignature: parseAvrSignature(`${raw.stdout}\n${raw.stderr}`),
      flashSizeBytes: avrFlashBytes(plan.mcu),
      image: { file: path.basename(imagePath), format: "ihex", bytes: fs.statSync(imagePath).size, sha256: sha256File(imagePath) },
      tool: { name: "avrdude", command: plan.cmd, source: "installed core", version: plan.version },
      ...(touchRun?.bootloader ? { bootloader: touchRun.bootloader, portUnstable: true } : {})
    };
    const sidecarPath = path.join(input.backupDir, `${base}.json`);
    fs.writeFileSync(sidecarPath, `${JSON.stringify(sidecar, null, 2)}\n`);
    const notes = [`${stats.dataBytes} bytes of flash data read (highest address 0x${stats.highestAddress.toString(16)}).`];
    if (touchRun && !touchRun.ok) {
      // The backup is saved, but the board is not back: report it as an error.
      return {
        ok: false,
        errorCode: touchRun.errorCode,
        error: `${touchRun.error} (The backup itself was saved: ${imagePath}.)`,
        imagePath,
        sidecarPath,
        sidecar,
        bootloader: touchRun.bootloader,
        resets: touchRun.resets,
        steps,
        notes
      };
    }
    return {
      ok: true,
      imagePath,
      sidecarPath,
      sidecar,
      steps,
      notes,
      ...(touchRun ? { bootloader: touchRun.bootloader, programPortAfter: touchRun.programPortAfter, resets: touchRun.resets } : {})
    };
  }

  // ESP8266 / ESP32
  const props = await boardProperties(deps, input.fqbn); // null when the ESP core is not installed: fine
  const esptool = await resolveEsptool(deps, props);
  if (!esptool) {
    return fail("ESPTOOL_NOT_FOUND", "No esptool found (installed core, PATH, or python3 -m esptool).", steps);
  }
  const cmds = esptoolCommands(esptool.version?.major ?? 4);
  const idRaw = await logged(deps, steps, "esptool flash id", esptool.command, [...esptool.prefixArgs, "--port", input.port, cmds.flashId], 120_000);
  if (!idRaw.ok) {
    return fail("FLASH_ID_FAILED", `esptool ${cmds.flashId} failed: ${tailOf(idRaw, 400)}`, steps);
  }
  const info = parseFlashId(`${idRaw.stdout}\n${idRaw.stderr}`);
  const detected = chipFamily(info.chip);
  if (detected !== family) {
    return fail("CHIP_MISMATCH", `The board on ${input.port} reports chip "${info.chip ?? "unknown"}", but the FQBN ${input.fqbn} is ${family}. Nothing was read.`, steps);
  }
  if (!info.flashSizeBytes) {
    return fail("FLASH_SIZE_UNKNOWN", `esptool ${cmds.flashId} did not report the flash size, so the whole flash cannot be read.`, steps);
  }
  const readBaud = input.readBaud ?? DEFAULT_ESP_READ_BAUD;
  const imagePath = path.join(input.backupDir, `${base}.bin`);
  const readRaw = await logged(
    deps,
    steps,
    "esptool read flash",
    esptool.command,
    [...esptool.prefixArgs, "--port", input.port, "--baud", String(readBaud), cmds.readFlash, "0", String(info.flashSizeBytes), imagePath],
    20 * 60_000
  );
  if (!readRaw.ok || !fs.existsSync(imagePath)) {
    fs.rmSync(imagePath, { force: true });
    return fail("FLASH_READ_FAILED", `esptool ${cmds.readFlash} failed: ${tailOf(readRaw, 400)} (check the cable; a lower readBaud such as 57600 may help).`, steps);
  }
  const bytes = fs.statSync(imagePath).size;
  if (bytes !== info.flashSizeBytes) {
    fs.rmSync(imagePath, { force: true });
    return fail("FLASH_READ_INCOMPLETE", `Read ${bytes} bytes but the flash holds ${info.flashSizeBytes}; no backup was saved.`, steps);
  }
  const sidecar: FirmwareSidecar = {
    formatVersion: 1,
    createdAt: date.toISOString(),
    label: input.label ?? null,
    family,
    fqbn: input.fqbn,
    port: input.port,
    usb,
    chip: info.chip,
    mac: info.mac,
    flashId: { manufacturer: info.manufacturer, device: info.device },
    flashSizeBytes: info.flashSizeBytes,
    image: { file: path.basename(imagePath), format: "bin", bytes, sha256: sha256File(imagePath) },
    tool: { name: "esptool", command: [esptool.command, ...esptool.prefixArgs].join(" "), source: esptool.source, version: esptool.version?.text ?? null },
    readBaud
  };
  const sidecarPath = path.join(input.backupDir, `${base}.json`);
  fs.writeFileSync(sidecarPath, `${JSON.stringify(sidecar, null, 2)}\n`);
  return {
    ok: true,
    imagePath,
    sidecarPath,
    sidecar,
    steps,
    notes: ["ESP flash images usually contain the saved Wi-Fi name and password in plain text: keep the file private (the backup folder has a .gitignore)."]
  };
}

export interface RestoreInput {
  sidecarPath: string;
  fqbn: string;
  port: string;
  writeBaud?: number;
}

export async function restoreFirmware(deps: FirmwareDeps, input: RestoreInput): Promise<FirmwareOpResult> {
  const steps: StepLog[] = [];
  const sidecar = readSidecar(input.sidecarPath);
  if (!sidecar) {
    return fail("BACKUP_NOT_FOUND", `${input.sidecarPath} is not a firmware backup sidecar.`, steps);
  }
  const imagePath = path.join(path.dirname(input.sidecarPath), sidecar.image.file);
  if (!fs.existsSync(imagePath)) {
    return fail("BACKUP_NOT_FOUND", `The image ${imagePath} named in the sidecar is missing.`, steps);
  }
  if (sha256File(imagePath) !== sidecar.image.sha256) {
    return fail("IMAGE_CHANGED", `${imagePath} no longer matches the sha256 in its sidecar; refusing to write it.`, steps);
  }
  const family = familyFromFqbn(input.fqbn);
  const usb = await portUsbIdentity(deps, input.port);
  if (!usb) {
    return fail("PORT_NOT_FOUND", `Port ${input.port} is not connected (arduino-cli board list).`, steps);
  }
  const notes: string[] = [];

  if (family === "avr") {
    const props = await boardProperties(deps, input.fqbn);
    const planned = props ? avrdudePlan(props) : { error: `arduino-cli board details failed for ${input.fqbn}.` };
    if ("error" in planned) {
      return fail("UNSUPPORTED_BOARD", planned.error, steps);
    }
    const problems = restoreProblems(sidecar, { family, mcu: planned.plan.mcu, flashSizeBytes: avrFlashBytes(planned.plan.mcu) });
    if (problems.length > 0) {
      return fail("BACKUP_MISMATCH", `${problems.join(" ")} Nothing was written.`, steps);
    }
    let raw: CommandResult;
    let touchRun: BootloaderRun<CommandResult> | null = null;
    if (planned.plan.touch1200) {
      // A backup of a Caterina board holds the whole flash, bootloader included. The bootloader is never written:
      // only the application section (below upload.maximum_size) goes back.
      let writeFile = imagePath;
      let tempDir: string | null = null;
      if (planned.plan.maxAppBytes) {
        const cut = intelHexBelow(fs.readFileSync(imagePath, "utf8"), planned.plan.maxAppBytes);
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "flash-restore-"));
        writeFile = path.join(tempDir, "application-only.hex");
        fs.writeFileSync(writeFile, cut.hex);
        if (cut.droppedBytes > 0) {
          notes.push(`The bootloader area (from 0x${planned.plan.maxAppBytes.toString(16)}, ${cut.droppedBytes} bytes in the backup) was not written; only the application section was restored.`);
        }
      }
      try {
        touchRun = await runWithBootloader(deps, steps, input.port, (blPort) =>
          logged(deps, steps, "avrdude write flash", planned.plan.cmd, avrdudeArgs(planned.plan, blPort, "write", writeFile), 300_000)
        );
      } finally {
        if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
      }
      if (!touchRun.value) {
        return { ...fail(touchRun.errorCode ?? "BOOTLOADER_FAILED", touchRun.error ?? "The bootloader could not be entered.", steps), resets: touchRun.resets };
      }
      raw = touchRun.value;
    } else {
      raw = await logged(deps, steps, "avrdude write flash", planned.plan.cmd, avrdudeArgs(planned.plan, input.port, "write", imagePath), 300_000);
    }
    if (!raw.ok) {
      return { ...fail("FLASH_WRITE_FAILED", `avrdude failed: ${tailOf(raw, 400)}${touchRun?.error ? ` ${touchRun.error}` : ""}`, steps), resets: touchRun?.resets };
    }
    const verified = /verified/i.test(`${raw.stdout}\n${raw.stderr}`);
    if (!verified) notes.push("avrdude finished, but its output did not confirm verification.");
    const touchInfo = touchRun ? { bootloader: touchRun.bootloader, programPortAfter: touchRun.programPortAfter, resets: touchRun.resets } : {};
    if (touchRun && !touchRun.ok) {
      return { ok: false, errorCode: touchRun.errorCode, error: touchRun.error, imagePath, sidecarPath: input.sidecarPath, sidecar, verified, steps, notes, ...touchInfo };
    }
    return { ok: true, imagePath, sidecarPath: input.sidecarPath, sidecar, verified, steps, notes, ...touchInfo };
  }

  if (family === "esp8266" || family === "esp32") {
    const props = await boardProperties(deps, input.fqbn);
    const esptool = await resolveEsptool(deps, props);
    if (!esptool) {
      return fail("ESPTOOL_NOT_FOUND", "No esptool found (installed core, PATH, or python3 -m esptool).", steps);
    }
    const cmds = esptoolCommands(esptool.version?.major ?? 4);
    const idRaw = await logged(deps, steps, "esptool flash id", esptool.command, [...esptool.prefixArgs, "--port", input.port, cmds.flashId], 120_000);
    if (!idRaw.ok) {
      return fail("FLASH_ID_FAILED", `esptool ${cmds.flashId} failed: ${tailOf(idRaw, 400)}`, steps);
    }
    const info = parseFlashId(`${idRaw.stdout}\n${idRaw.stderr}`);
    const problems = restoreProblems(sidecar, { family: chipFamily(info.chip), flashSizeBytes: info.flashSizeBytes });
    if (problems.length > 0) {
      return fail("BACKUP_MISMATCH", `${problems.join(" ")} Nothing was written.`, steps);
    }
    if (sidecar.mac && info.mac && sidecar.mac !== info.mac) {
      notes.push(`The backup came from the board with MAC ${sidecar.mac}; this one is ${info.mac}.`);
    }
    const raw = await logged(
      deps,
      steps,
      "esptool write flash",
      esptool.command,
      [...esptool.prefixArgs, "--port", input.port, "--baud", String(input.writeBaud ?? DEFAULT_ESP_WRITE_BAUD), cmds.writeFlash, "0", imagePath],
      20 * 60_000
    );
    if (!raw.ok) {
      return fail("FLASH_WRITE_FAILED", `esptool ${cmds.writeFlash} failed: ${tailOf(raw, 400)}`, steps);
    }
    const verified = /Hash of data verified/i.test(`${raw.stdout}\n${raw.stderr}`);
    if (!verified) notes.push("esptool finished, but its output did not confirm the hash check.");
    return { ok: true, imagePath, sidecarPath: input.sidecarPath, sidecar, verified, steps, notes };
  }

  return fail("UNSUPPORTED_BOARD", `Firmware restore supports arduino:avr, esp8266 and esp32 boards, not ${input.fqbn}.`, steps);
}

// ------------------------------------------------------------------ upload gate

/** An ESP image is written in whole flash sectors, so this is the unit of "what an upload overwrites". */
export const ESP_SECTOR_BYTES = 4096;

export function espRegionBytes(imageBytes: number): number {
  return Math.ceil(imageBytes / ESP_SECTOR_BYTES) * ESP_SECTOR_BYTES;
}

/** The compiled image an upload is about to write. */
export interface UploadImage {
  path: string;
  format: "ihex" | "bin";
}

export type GateComparison = "backup" | "last-upload" | "new-backup";

export interface UploadRecord extends BoardTagged {
  formatVersion: 1;
  createdAt: string;
  sketchPath: string | null;
  bootMarker: string | null;
  image: { file: string; format: "ihex" | "bin"; bytes: number; sha256: string };
}

export function uploadsDir(backupDir: string): string {
  return path.join(backupDir, "uploads");
}

export function readUploadRecord(file: string): UploadRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as UploadRecord;
    return parsed && parsed.formatVersion === 1 && parsed.image?.file && parsed.family ? parsed : null;
  } catch {
    return null;
  }
}

/** Newest upload record of this board in <backupDir>/uploads whose image file is still there. */
export function findLastUpload(
  backupDir: string,
  board: BoardIdentity
): { recordPath: string; record: UploadRecord } | null {
  const dir = uploadsDir(backupDir);
  if (!fs.existsSync(dir)) return null;
  const found = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => ({ recordPath: path.join(dir, name), record: readUploadRecord(path.join(dir, name)) }))
    .filter((entry): entry is { recordPath: string; record: UploadRecord } => entry.record !== null)
    .filter((entry) => fs.existsSync(path.join(dir, entry.record.image.file)))
    .sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt));
  return found.find((entry) => sidecarMatchesBoard(entry.record, board).match) ?? null;
}

export interface WriteUploadRecordInput {
  backupDir: string;
  board: BoardIdentity;
  sketchPath?: string;
  image: UploadImage;
  bootMarker?: string | null;
}

/** After a successful upload: keep a copy of the image and a record of which board got it. */
export function writeUploadRecord(deps: Pick<FirmwareDeps, "now">, input: WriteUploadRecordInput): { recordPath: string; record: UploadRecord } {
  const date = (deps.now ?? (() => new Date()))();
  ensureBackupDir(input.backupDir);
  const dir = uploadsDir(input.backupDir);
  fs.mkdirSync(dir, { recursive: true });
  const base = backupBaseName(`upload ${input.board.family}`, input.board.family, date);
  const imageFile = `${base}.${input.image.format === "ihex" ? "hex" : "bin"}`;
  fs.copyFileSync(input.image.path, path.join(dir, imageFile));
  const record: UploadRecord = {
    formatVersion: 1,
    createdAt: date.toISOString(),
    family: input.board.family,
    fqbn: input.board.fqbn,
    port: input.board.port,
    usb: input.board.usb,
    ...(input.board.mac ? { mac: input.board.mac } : {}),
    ...(input.board.portUnstable ? { portUnstable: true } : {}),
    sketchPath: input.sketchPath ?? null,
    bootMarker: input.bootMarker ?? null,
    image: {
      file: imageFile,
      format: input.image.format,
      bytes: fs.statSync(path.join(dir, imageFile)).size,
      sha256: sha256File(path.join(dir, imageFile))
    }
  };
  const recordPath = path.join(dir, `${base}.json`);
  fs.writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  return { recordPath, record };
}

/** Add the boot marker that was seen after the upload to its record. */
export function setUploadRecordBootMarker(recordPath: string, bootMarker: string): void {
  const record = readUploadRecord(recordPath);
  if (record) {
    fs.writeFileSync(recordPath, `${JSON.stringify({ ...record, bootMarker }, null, 2)}\n`);
  }
}

/** The compiled image of a sketch: build.path and build.project_name from `arduino-cli compile --show-properties`. */
export async function findBuiltImage(
  deps: FirmwareDeps,
  sketchPath: string,
  fqbn: string
): Promise<{ image: UploadImage } | { error: string }> {
  const family = familyFromFqbn(fqbn);
  if (!family) return { error: `No image rules for ${fqbn}.` };
  const raw = await deps.run(deps.cliPath, ["compile", sketchPath, "--fqbn", fqbn, "--show-properties"], 120_000);
  if (!raw.ok) return { error: `arduino-cli compile --show-properties failed: ${tailOf(raw, 300)}` };
  const props = parseProperties(raw.stdout);
  const buildPath = props["build.path"];
  const project = props["build.project_name"];
  if (!buildPath || !project) return { error: "arduino-cli did not report build.path / build.project_name." };
  const format = family === "avr" ? "ihex" : "bin";
  const file = path.join(buildPath, `${project}.${format === "ihex" ? "hex" : "bin"}`);
  if (!fs.existsSync(file)) return { error: `The built image ${file} does not exist (compile first).` };
  return { image: { path: file, format } };
}

/**
 * ESP8266 core menu "wipe": none = only the sketch is written, sdk = also the Wi-Fi settings, all = the whole flash.
 * Anything but none overwrites more than the program region, so the gate then needs the full flash saved.
 */
export function espWipeOption(fqbn: string | undefined): string | null {
  const match = fqbn?.match(/(?:^|[:,])wipe=([^,:]+)/);
  return match ? match[1] : null;
}

export function erasesMoreThanSketch(fqbn: string | undefined): boolean {
  const wipe = espWipeOption(fqbn);
  return wipe !== null && wipe.toLowerCase() !== "none";
}

/** Which board is on a port: USB identity, and for ESP the MAC. Null with a reason when it cannot be told. */
export async function identifyBoard(
  deps: FirmwareDeps,
  fqbn: string,
  port: string
): Promise<{ board: BoardIdentity } | { error: string }> {
  const family = familyFromFqbn(fqbn);
  if (!family) return { error: `No board identity for ${fqbn}.` };
  const usb = await portUsbIdentity(deps, port);
  if (family === "avr") {
    const props = await boardProperties(deps, fqbn);
    return { board: { family, fqbn, port, usb, ...(props?.["upload.use_1200bps_touch"] === "true" ? { portUnstable: true } : {}) } };
  }
  const esptool = await resolveEsptool(deps, await boardProperties(deps, fqbn));
  if (!esptool) return { error: "No esptool found, so the MAC address of the board cannot be read." };
  const cmds = esptoolCommands(esptool.version?.major ?? 4);
  const raw = await deps.run(esptool.command, [...esptool.prefixArgs, "--port", port, cmds.readMac], 60_000);
  const mac = raw.ok ? parseFlashId(`${raw.stdout}\n${raw.stderr}`).mac : undefined;
  if (!mac) return { error: `The MAC address of the board on ${port} could not be read.` };
  return { board: { family, fqbn, port, usb, mac } };
}

/**
 * Everything writeUploadRecord needs, found before an upload: the built image and the board identity.
 * Used by the upload tools when the backup check is off (BACKUP_BEFORE_UPLOAD not set, or the override), so
 * the next checked upload still knows what is on the board. Best effort: a reason is returned instead of a target.
 */
export async function prepareUploadRecord(
  deps: FirmwareDeps,
  input: { backupDir: string | undefined; fqbn: string | undefined; port: string; sketchPath: string }
): Promise<{ target: WriteUploadRecordInput } | { reason: string }> {
  if (!input.backupDir) return { reason: "no backup folder (no project settings)" };
  if (!input.fqbn) return { reason: "no FQBN" };
  const built = await findBuiltImage(deps, input.sketchPath, input.fqbn);
  if ("error" in built) return { reason: built.error };
  const identified = await identifyBoard(deps, input.fqbn, input.port);
  if ("error" in identified) return { reason: identified.error };
  return { target: { backupDir: input.backupDir, board: identified.board, image: built.image, sketchPath: input.sketchPath } };
}

export interface BackupGateResult {
  ok: boolean;
  errorCode?: string;
  error?: string;
  /** Which comparison let the upload through. */
  comparison?: GateComparison;
  /** The backup that matched (comparison "backup"). */
  matched?: { sidecarPath: string; strength: MatchStrength; createdAt: string };
  /** The upload record that matched (comparison "last-upload"). */
  lastUpload?: { recordPath: string; createdAt: string; bootMarker: string | null };
  /** The backup made by the gate (comparison "new-backup"). */
  newBackup?: { sidecarPath: string; imagePath: string; bytes: number; sha256: string };
  /** What was compared: ESP bytes from offset 0, or the AVR address range of the new image. */
  region?: { offset: number; bytes: number };
  /** The board, for the upload record. */
  board?: BoardIdentity;
  note?: string;
  /** 1200 baud boards: how many bootloader entries (resets) the check needed. */
  resets?: number;
  steps?: StepLog[];
}

type VerifyOutcome = { outcome: "match" | "mismatch" | "error"; detail: string };

export function classifyEsptoolVerify(raw: CommandResult): VerifyOutcome {
  const text = `${raw.stdout}\n${raw.stderr}`;
  if (raw.ok && /digest matched/i.test(text)) return { outcome: "match", detail: "digest matched" };
  if (/digest mismatch|verify failed|verification failed/i.test(text)) return { outcome: "mismatch", detail: "digest mismatch" };
  return { outcome: "error", detail: tailOf(raw, 300) };
}

export function classifyAvrdudeVerify(raw: CommandResult): VerifyOutcome {
  const text = `${raw.stdout}\n${raw.stderr}`;
  if (raw.ok && /verified/i.test(text)) return { outcome: "match", detail: "verified" };
  if (/verification error|mismatch/i.test(text)) return { outcome: "mismatch", detail: "verification mismatch" };
  return { outcome: "error", detail: tailOf(raw, 300) };
}

function withTempFile<T>(bytes: Buffer, name: string, fn: (file: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flash-verify-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return fn(file).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function readPrefix(file: string, bytes: number): Buffer | null {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const got = fs.readSync(fd, buffer, 0, bytes, 0);
    return got === bytes ? buffer : null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * BACKUP_BEFORE_UPLOAD: an upload may overwrite the flash only if what is on the board now can be restored.
 * That is the case when the part of the flash that the upload overwrites (the "region") is the same as
 *   1. the image of the last upload this server made to this board, or
 *   2. the newest backup of this board.
 * Otherwise a new backup is made first (autoBackup, the default); if that is not possible, nothing is uploaded.
 * If a comparison cannot be done, nothing is uploaded.
 *
 * ESP: region = the new image rounded up to whole 4096-byte sectors, from offset 0; compared with esptool
 * verify_flash (on-chip MD5). Other flash areas (Wi-Fi settings, file system, EEPROM emulation) change while
 * the program runs and are not compared. AVR: region = the address range of the new image; compared with
 * avrdude verify.
 */
export async function checkBackupGate(
  deps: FirmwareDeps,
  input: { fqbn: string | undefined; port: string; backupDir: string; image: UploadImage; autoBackup?: boolean; label?: string }
): Promise<BackupGateResult> {
  const steps: StepLog[] = [];
  const family = familyFromFqbn(input.fqbn);
  if (!family || !input.fqbn) {
    return {
      ok: false,
      errorCode: "BACKUP_REQUIRED",
      error: `BACKUP_BEFORE_UPLOAD is set, but backup_firmware does not support ${input.fqbn ?? "a board without FQBN"}, so no backup can be checked. Nothing was uploaded.`
    };
  }
  const fqbn = input.fqbn;
  let resets = 0; // 1200 baud boards: bootloader entries (resets) of this check
  const checkFailed = (error: string): BackupGateResult => ({
    ok: false,
    errorCode: "FLASH_CHECK_FAILED",
    error: `BACKUP_BEFORE_UPLOAD is set, but the flash of the board on ${input.port} could not be compared with its backup: ${error} Nothing was uploaded.`,
    ...(resets > 0 ? { resets } : {}),
    steps
  });

  // What the upload will write.
  if (!fs.existsSync(input.image.path)) {
    return checkFailed(`the image ${input.image.path} does not exist.`);
  }
  let imageBytes = 0;
  let newHighestAddress = -1;
  if (input.image.format === "bin") {
    imageBytes = fs.statSync(input.image.path).size;
    if (imageBytes === 0) return checkFailed("the image is empty.");
  } else {
    const stats = intelHexStats(fs.readFileSync(input.image.path, "utf8"));
    if (!stats.valid || stats.dataBytes === 0) return checkFailed(`the HEX image is unusable (${stats.problem ?? "no data"}).`);
    newHighestAddress = stats.highestAddress;
    imageBytes = stats.highestAddress + 1;
  }
  // ESP8266 menu "wipe" other than "only sketch": the upload erases more than the program region, so the
  // whole flash must be saved (compared with a full backup, or saved by a new backup).
  const fullWipe = family !== "avr" && erasesMoreThanSketch(input.fqbn);
  const regionBytes = family === "avr" ? imageBytes : espRegionBytes(imageBytes);
  let region = { offset: 0, bytes: regionBytes };

  // Which board.
  const usb = await portUsbIdentity(deps, input.port);
  let mac: string | undefined;
  let esptool: ResolvedEsptool | null = null;
  let esptoolCmds: ReturnType<typeof esptoolCommands> | null = null;
  let avrPlan: AvrdudePlan | null = null;
  if (family !== "avr") {
    esptool = await resolveEsptool(deps, await boardProperties(deps, fqbn));
    if (esptool) {
      esptoolCmds = esptoolCommands(esptool.version?.major ?? 4);
      const raw = await deps.run(esptool.command, [...esptool.prefixArgs, "--port", input.port, esptoolCmds.readMac], 60_000);
      mac = raw.ok ? parseFlashId(`${raw.stdout}\n${raw.stderr}`).mac : undefined;
    }
    if (!mac || !esptool || !esptoolCmds) {
      return {
        ok: false,
        errorCode: "BACKUP_REQUIRED",
        error: `BACKUP_BEFORE_UPLOAD is set, but the MAC address of the board on ${input.port} could not be read to find its backup. Nothing was uploaded.`
      };
    }
  } else {
    const props = await boardProperties(deps, fqbn);
    const planned = props ? avrdudePlan(props) : { error: `arduino-cli board details failed for ${fqbn}.` };
    if ("error" in planned) return checkFailed(planned.error);
    avrPlan = planned.plan;
  }
  const board: BoardIdentity = { family, fqbn, port: input.port, usb, mac, ...(avrPlan?.touch1200 ? { portUnstable: true } : {}) };
  const weakNote = family === "avr" ? AVR_WEAK_MATCH_NOTE : undefined;

  const verify = async (bytes: Buffer, name: string): Promise<VerifyOutcome> =>
    withTempFile(bytes, name, async (file) => {
      if (family === "avr") {
        if (avrPlan!.touch1200) {
          // Pro Micro: bootloader entry, then avrdude verify on the bootloader port.
          const run = await runWithBootloader(deps, steps, input.port, (blPort) =>
            logged(deps, steps, "avrdude verify flash", avrPlan!.cmd, avrdudeArgs(avrPlan!, blPort, "verify", file), 180_000)
          );
          resets += run.resets;
          if (!run.value) return { outcome: "error", detail: run.error ?? "the bootloader could not be entered." };
          if (!run.ok) return { outcome: "error", detail: run.error ?? "the program port did not come back." };
          return classifyAvrdudeVerify(run.value);
        }
        const raw = await logged(deps, steps, "avrdude verify flash", avrPlan!.cmd, avrdudeArgs(avrPlan!, input.port, "verify", file), 180_000);
        return classifyAvrdudeVerify(raw);
      }
      const raw = await logged(
        deps,
        steps,
        "esptool verify flash",
        esptool!.command,
        [...esptool!.prefixArgs, "--port", input.port, esptoolCmds!.verifyFlash, "0", file],
        120_000
      );
      return classifyEsptoolVerify(raw);
    });

  // 1. The last upload of this server to this board.
  const last = fullWipe ? null : findLastUpload(input.backupDir, board); // a program record never covers the whole flash
  if (last) {
    const imageFile = path.join(uploadsDir(input.backupDir), last.record.image.file);
    if (sha256File(imageFile) === last.record.image.sha256) {
      let candidate: Buffer | null = null; // exactly the region, or null when the record does not cover it
      const recorded = fs.readFileSync(imageFile);
      if (family === "avr") {
        const old = intelHexStats(recorded.toString("utf8"));
        if (old.valid && newHighestAddress <= old.highestAddress) candidate = recorded;
      } else {
        const padded = Buffer.alloc(espRegionBytes(recorded.length), 0xff); // the rest of the last sector is erased flash
        recorded.copy(padded);
        if (regionBytes <= padded.length) candidate = padded.subarray(0, regionBytes);
      }
      if (candidate) {
        const result = await verify(candidate, family === "avr" ? "last-upload.hex" : "last-upload.bin");
        if (result.outcome === "error") return checkFailed(`${result.detail}`);
        if (result.outcome === "match") {
          return {
            ok: true,
            comparison: "last-upload",
            resets,
            lastUpload: { recordPath: last.recordPath, createdAt: last.record.createdAt, bootMarker: last.record.bootMarker },
            region,
            board,
            note: weakNote,
            steps
          };
        }
      }
    }
  }

  // 2. The newest backup of this board.
  const backup = findMatchingBackup(input.backupDir, board);
  if (backup) {
    const imageFile = path.join(path.dirname(backup.sidecarPath), backup.sidecar.image.file);
    if (sha256File(imageFile) === backup.sidecar.image.sha256) {
      let candidate: Buffer | null = null;
      if (family === "avr") {
        const stats = intelHexStats(fs.readFileSync(imageFile, "utf8"));
        if (stats.valid && newHighestAddress <= stats.highestAddress) candidate = fs.readFileSync(imageFile);
      } else if (fullWipe) {
        // the whole flash: the backup must hold all of it
        const whole = fs.readFileSync(imageFile);
        if (backup.sidecar.flashSizeBytes && whole.length === backup.sidecar.flashSizeBytes) {
          candidate = whole;
          region = { offset: 0, bytes: whole.length };
        }
      } else {
        candidate = readPrefix(imageFile, regionBytes);
      }
      if (candidate) {
        const result = await verify(candidate, family === "avr" ? "backup.hex" : "backup.bin");
        if (result.outcome === "error") return checkFailed(`${result.detail}`);
        if (result.outcome === "match") {
          return {
            ok: true,
            comparison: "backup",
            resets,
            matched: { sidecarPath: backup.sidecarPath, strength: backup.strength, createdAt: backup.sidecar.createdAt },
            region,
            board,
            note: weakNote,
            steps
          };
        }
      }
    }
  }

  // 3. Neither holds what is on the board now: save it first.
  const reason =
    "the flash of the board matches neither its last upload nor its newest backup" +
    (backup || last ? "" : " (there is no backup and no upload record of this board)");
  if (input.autoBackup === false) {
    return {
      ok: false,
      errorCode: "BACKUP_REQUIRED",
      error: `BACKUP_BEFORE_UPLOAD is set and ${reason}. Nothing was uploaded.`,
      steps
    };
  }
  const made = await backupFirmware(deps, { fqbn, port: input.port, backupDir: input.backupDir, label: input.label ?? "before upload" });
  steps.push(...made.steps);
  if (!made.ok || !made.sidecar || !made.imagePath || !made.sidecarPath) {
    return {
      ok: false,
      errorCode: "BACKUP_REQUIRED",
      error: `BACKUP_BEFORE_UPLOAD is set, ${reason}, and the automatic backup failed (${made.errorCode}: ${made.error}). Nothing was uploaded.`,
      steps
    };
  }
  return {
    ok: true,
    comparison: "new-backup",
    resets: resets + (made.resets ?? 0),
    newBackup: { sidecarPath: made.sidecarPath, imagePath: made.imagePath, bytes: made.sidecar.image.bytes, sha256: made.sidecar.image.sha256 },
    region: fullWipe && made.sidecar.flashSizeBytes ? { offset: 0, bytes: made.sidecar.flashSizeBytes } : region,
    board,
    note: weakNote,
    steps
  };
}

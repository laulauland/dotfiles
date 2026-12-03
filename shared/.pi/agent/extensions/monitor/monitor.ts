import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";

export interface MonitorStartParams {
  name?: string;
  command: string;
  cwd: string;
  filter?: string;
  regex?: boolean;
  includeStderr?: boolean;
  notifyOnExit?: boolean;
  maxEvents?: number;
  timeoutSeconds?: number;
}

export interface MonitorRecord {
  id: string;
  name: string;
  command: string;
  cwd: string;
  filter: string | null;
  regex: boolean;
  includeStderr: boolean;
  notifyOnExit: boolean;
  maxEvents: number;
  timeoutSeconds: number | null;
  startTime: number;
  matchedEvents: number;
  suppressedEvents: number;
  totalLines: number;
  lastLine?: string;
  lastMatch?: string;
  exited?: {
    code: number | null;
    signal: NodeJS.Signals | null;
    at: number;
    timedOut: boolean;
  };
}

type Source = "stdout" | "stderr";

interface MonitorEvent {
  source: Source;
  line: string;
  matchedEvents: number;
  totalLines: number;
}

interface RunningMonitor extends MonitorRecord {
  process: ChildProcessWithoutNullStreams;
  matcher: (line: string) => boolean;
  pendingEvents: MonitorEvent[];
  pendingFlush: ReturnType<typeof setTimeout> | null;
  timeout: ReturnType<typeof setTimeout> | null;
  /** Last lines of all output (stderr always included), for the exit message. */
  tail: string[];
  capNotified: boolean;
  timedOut: boolean;
  closed: boolean;
}

export interface MonitorToolParams {
  action: "start" | "list" | "status" | "stop";
  id?: string;
  name?: string;
  command?: string;
  cwd?: string;
  filter?: string;
  regex?: boolean;
  includeStderr?: boolean;
  notifyOnExit?: boolean;
  maxEvents?: number;
  timeoutSeconds?: number;
}

const EVENT_BATCH_MS = 250;
const KILL_GRACE_MS = 3000;
const MAX_LINE_LENGTH = 4000;
const MAX_PARTIAL_LINE_LENGTH = 64 * 1024;
const TAIL_LINES = 10;
const TAIL_LINE_LENGTH = 500;

const monitors = new Map<string, RunningMonitor>();
const suppressedMonitorIds = new Set<string>();
const changeListeners = new Set<() => void>();

function emitMonitorChange(): void {
  for (const listener of changeListeners) {
    try {
      listener();
    } catch {
      // Ignore stale UI listeners; monitor notifications are best-effort.
    }
  }
}

export function onMonitorChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

function makeId(): string {
  return randomBytes(4).toString("hex");
}

function truncateLine(line: string, maxLength = MAX_LINE_LENGTH): string {
  if (line.length <= maxLength) return line;
  return `${line.slice(0, maxLength)}… [truncated ${line.length - maxLength} chars]`;
}

// CSI sequences, OSC sequences, and two-byte escapes.
const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

function stripAnsi(line: string): string {
  return line.includes("\x1b") ? line.replace(ANSI_PATTERN, "") : line;
}

function compileMatcher(filter: string | undefined, regex: boolean): (line: string) => boolean {
  if (!filter || filter.length === 0) return () => true;
  if (!regex) return (line) => line.includes(filter);
  const expression = new RegExp(filter);
  return (line) => expression.test(line);
}

function publicRecord(monitor: RunningMonitor): MonitorRecord {
  const {
    process: _process,
    matcher: _matcher,
    pendingEvents: _pendingEvents,
    pendingFlush: _pendingFlush,
    timeout: _timeout,
    tail: _tail,
    capNotified: _capNotified,
    timedOut: _timedOut,
    closed: _closed,
    ...record
  } = monitor;
  return record;
}

function resolveTarget(params: { id?: string; name?: string }): RunningMonitor | null {
  if (params.id?.trim()) return monitors.get(params.id.trim()) ?? null;
  if (!params.name?.trim()) return null;
  const matches = [...monitors.values()].filter((monitor) => monitor.name === params.name!.trim());
  return matches.length === 1 ? matches[0] : null;
}

function safeSendMessage(
  pi: ExtensionAPI,
  message: Parameters<ExtensionAPI["sendMessage"]>[0],
  options: Parameters<ExtensionAPI["sendMessage"]>[1],
): void {
  try {
    pi.sendMessage(message, options);
  } catch {
    // The parent Pi runtime may have exited/reloaded while the monitor process was closing.
  }
}

function isMonitorActive(monitor: RunningMonitor): boolean {
  return monitors.get(monitor.id) === monitor;
}

/**
 * The command runs in its own process group, so a signal reaches each stage
 * of a pipeline (`tail -f x | grep y`), not only the shell.
 */
function signalMonitor(monitor: RunningMonitor, signal: NodeJS.Signals): void {
  const pid = monitor.process.pid;
  try {
    if (pid) process.kill(-pid, signal);
    else monitor.process.kill(signal);
  } catch {
    try {
      monitor.process.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

function terminateMonitor(monitor: RunningMonitor): void {
  if (monitor.timeout) clearTimeout(monitor.timeout);
  monitor.timeout = null;
  if (monitor.closed) return;
  signalMonitor(monitor, "SIGTERM");
  const escalation = setTimeout(() => {
    if (!monitor.closed) signalMonitor(monitor, "SIGKILL");
  }, KILL_GRACE_MS);
  escalation.unref?.();
}

function clearPendingWake(monitor: RunningMonitor): void {
  if (monitor.pendingFlush) clearTimeout(monitor.pendingFlush);
  monitor.pendingFlush = null;
  monitor.pendingEvents = [];
}

function formatMonitorEventBatch(monitor: RunningMonitor, events: MonitorEvent[]): string {
  if (events.length === 1) {
    const event = events[0];
    if (!event) return `Monitor "${monitor.name}" matched output.`;
    return `Monitor "${monitor.name}" matched ${event.source}:\n\n${event.line}`;
  }

  const lines = events.map((event) => `[${event.source}] ${event.line}`);
  return `Monitor "${monitor.name}" matched ${events.length} lines:\n\n${lines.join("\n")}`;
}

function flushPendingEvents(monitor: RunningMonitor, pi: ExtensionAPI): void {
  if (monitor.pendingFlush) clearTimeout(monitor.pendingFlush);
  monitor.pendingFlush = null;

  if (!isMonitorActive(monitor)) {
    clearPendingWake(monitor);
    return;
  }

  const events = monitor.pendingEvents;
  monitor.pendingEvents = [];
  if (events.length === 0) return;

  let content = formatMonitorEventBatch(monitor, events);
  const capReached = monitor.matchedEvents >= monitor.maxEvents && !monitor.capNotified;
  if (capReached) {
    monitor.capNotified = true;
    content +=
      `\n\nMonitor "${monitor.name}" reached maxEvents (${monitor.maxEvents}). ` +
      "Further matches are not delivered. The command continues to run. " +
      "Stop it, or start a new monitor with a narrower filter.";
  }

  const lastEvent = events.at(-1);
  safeSendMessage(
    pi,
    {
      customType: "monitor_event",
      content,
      display: false,
      details: {
        id: monitor.id,
        name: monitor.name,
        command: monitor.command,
        cwd: monitor.cwd,
        source: lastEvent?.source ?? "output",
        line: lastEvent?.line ?? "",
        events,
        eventCount: events.length,
        matchedEvents: monitor.matchedEvents,
        totalLines: monitor.totalLines,
        capReached,
      },
    },
    { triggerTurn: true, deliverAs: "steer" },
  );
}

function schedulePendingEventFlush(monitor: RunningMonitor, pi: ExtensionAPI): void {
  if (monitor.pendingFlush) return;
  monitor.pendingFlush = setTimeout(() => flushPendingEvents(monitor, pi), EVENT_BATCH_MS);
}

function handleLine(
  monitor: RunningMonitor,
  rawLine: string,
  source: Source,
  monitored: boolean,
  pi: ExtensionAPI,
): void {
  if (!isMonitorActive(monitor)) return;

  const clean = stripAnsi(rawLine);
  if (clean.trim().length === 0) return;

  monitor.tail.push(truncateLine(clean, TAIL_LINE_LENGTH));
  if (monitor.tail.length > TAIL_LINES) monitor.tail.shift();
  if (!monitored) return;

  const line = truncateLine(clean);
  monitor.totalLines += 1;
  monitor.lastLine = line;
  // Match the full line, so that a long line cannot hide a match behind the cut.
  if (!monitor.matcher(clean)) return;
  if (monitor.matchedEvents >= monitor.maxEvents) {
    monitor.suppressedEvents += 1;
    return;
  }

  monitor.matchedEvents += 1;
  monitor.lastMatch = line;
  monitor.pendingEvents.push({
    source,
    line,
    matchedEvents: monitor.matchedEvents,
    totalLines: monitor.totalLines,
  });
  schedulePendingEventFlush(monitor, pi);
  emitMonitorChange();
}

function describeExit(monitor: RunningMonitor, code: number | null, signal: NodeJS.Signals | null): string {
  const status = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
  let text = monitor.timedOut
    ? `Monitor "${monitor.name}" reached its timeout of ${monitor.timeoutSeconds} s and was stopped (${status}).`
    : `Monitor "${monitor.name}" exited with ${status}.`;
  text += ` ${monitor.matchedEvents} matches in ${monitor.totalLines} lines.`;
  if (monitor.suppressedEvents > 0) text += ` ${monitor.suppressedEvents} more matches were not delivered (maxEvents).`;
  if (monitor.tail.length > 0) text += `\n\nLast output:\n${monitor.tail.join("\n")}`;
  return text;
}

export function startMonitor(params: MonitorStartParams, pi: ExtensionAPI): MonitorRecord {
  const id = makeId();
  suppressedMonitorIds.delete(id);
  const requestedName = params.name?.trim() || `monitor-${id}`;
  const nameTaken = [...monitors.values()].some((monitor) => monitor.name === requestedName);
  const name = nameTaken ? `${requestedName}-${id}` : requestedName;
  const regex = params.regex ?? false;
  const includeStderr = params.includeStderr ?? true;
  const notifyOnExit = params.notifyOnExit ?? true;
  const maxEvents = Math.max(1, Math.min(Math.floor(params.maxEvents ?? 100), 1000));
  const timeoutSeconds =
    typeof params.timeoutSeconds === "number" && params.timeoutSeconds > 0 ? params.timeoutSeconds : null;
  const matcher = compileMatcher(params.filter, regex);
  const child = spawn(params.command, {
    cwd: params.cwd,
    shell: true,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });
  // Decode in the stream, so that a multi-byte character split across chunks stays whole.
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  const monitor: RunningMonitor = {
    id,
    name,
    command: params.command,
    cwd: params.cwd,
    filter: params.filter ?? null,
    regex,
    includeStderr,
    notifyOnExit,
    maxEvents,
    timeoutSeconds,
    startTime: Date.now(),
    matchedEvents: 0,
    suppressedEvents: 0,
    totalLines: 0,
    process: child,
    matcher,
    pendingEvents: [],
    pendingFlush: null,
    timeout: null,
    tail: [],
    capNotified: false,
    timedOut: false,
    closed: false,
  };
  monitors.set(id, monitor);
  emitMonitorChange();

  if (timeoutSeconds !== null) {
    monitor.timeout = setTimeout(() => {
      if (!isMonitorActive(monitor)) return;
      monitor.timedOut = true;
      terminateMonitor(monitor);
    }, timeoutSeconds * 1000);
    monitor.timeout.unref?.();
  }

  const buffers: Record<Source, string> = { stdout: "", stderr: "" };
  const onChunk = (source: Source, monitored: boolean) => (chunk: string) => {
    buffers[source] += chunk;
    // A lone \r also ends a line, so that each progress-bar update is one short line.
    const lines = buffers[source].split(/\r\n|\n|\r/);
    buffers[source] = lines.pop() ?? "";
    for (const rawLine of lines) handleLine(monitor, rawLine, source, monitored, pi);
    if (buffers[source].length > MAX_PARTIAL_LINE_LENGTH) {
      handleLine(monitor, buffers[source], source, monitored, pi);
      buffers[source] = "";
    }
  };
  child.stdout.on("data", onChunk("stdout", true));
  child.stderr.on("data", onChunk("stderr", includeStderr));

  child.on("close", (code, signal) => {
    monitor.closed = true;
    if (monitor.timeout) clearTimeout(monitor.timeout);
    monitor.timeout = null;
    if (!isMonitorActive(monitor)) return;

    if (buffers.stdout) handleLine(monitor, buffers.stdout, "stdout", true, pi);
    if (buffers.stderr) handleLine(monitor, buffers.stderr, "stderr", includeStderr, pi);
    flushPendingEvents(monitor, pi);
    monitor.exited = { code, signal, at: Date.now(), timedOut: monitor.timedOut };
    monitors.delete(id);
    emitMonitorChange();
    // A timeout always reports: without it, silence looks the same as "still running".
    if (notifyOnExit || monitor.timedOut) {
      safeSendMessage(
        pi,
        {
          customType: "monitor_exit",
          content: describeExit(monitor, code, signal),
          display: true,
          details: { ...publicRecord(monitor), tail: monitor.tail },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
    }
  });
  child.on("error", (error) => {
    monitor.closed = true;
    if (monitor.timeout) clearTimeout(monitor.timeout);
    monitor.timeout = null;
    if (!isMonitorActive(monitor)) return;

    clearPendingWake(monitor);
    monitor.exited = { code: 1, signal: null, at: Date.now(), timedOut: false };
    monitors.delete(id);
    emitMonitorChange();
    safeSendMessage(
      pi,
      {
        customType: "monitor_exit",
        content: `Monitor "${monitor.name}" failed to start: ${error.message}`,
        display: true,
        details: { ...publicRecord(monitor), error: error.message },
      },
      { triggerTurn: true, deliverAs: "steer" },
    );
  });

  return publicRecord(monitor);
}

export function listMonitors(): MonitorRecord[] {
  return [...monitors.values()].map(publicRecord);
}

export function getMonitor(params: { id?: string; name?: string }): MonitorRecord | null {
  const monitor = resolveTarget(params);
  return monitor ? publicRecord(monitor) : null;
}

export function isSuppressedMonitorId(id: string): boolean {
  return suppressedMonitorIds.has(id);
}

export function stopMonitor(params: { id?: string; name?: string }): MonitorRecord | null {
  const monitor = resolveTarget(params);
  if (!monitor) return null;
  const record = publicRecord(monitor);
  monitors.delete(monitor.id);
  suppressedMonitorIds.add(monitor.id);
  clearPendingWake(monitor);
  terminateMonitor(monitor);
  emitMonitorChange();
  return record;
}

export function stopAllMonitors(): void {
  for (const monitor of monitors.values()) {
    suppressedMonitorIds.add(monitor.id);
    clearPendingWake(monitor);
    terminateMonitor(monitor);
  }
  monitors.clear();
  emitMonitorChange();
}

// The process groups are detached, so they do not die with Pi. Kill them on exit.
// The global slot keeps one listener across extension reloads.
const EXIT_HOOK = Symbol.for("pi-monitor.exit-hook");
const globals = globalThis as { [EXIT_HOOK]?: { run: () => void } };
const killAllNow = () => {
  for (const monitor of monitors.values()) signalMonitor(monitor, "SIGKILL");
};
if (globals[EXIT_HOOK]) {
  globals[EXIT_HOOK].run = killAllNow;
} else {
  const hook = { run: killAllNow };
  globals[EXIT_HOOK] = hook;
  process.on("exit", () => hook.run());
}

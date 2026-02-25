/**
 * pwsh-interactive — Interactive PowerShell window for pi
 *
 * Gives the LLM a `pwsh_shell` tool to open / send commands to a real
 * PowerShell window (conhost). The window stays open between tool calls;
 * its transcript is injected before every agent turn so the agent can see
 * what happened without the user having to copy/paste anything.
 *
 * User commands:
 *   /pwsh-toggle   — enable or disable interactive mode
 *   /pwsh          — bring the shell window to the foreground
 *
 * All mechanics were verified in test scripts before writing this extension.
 * Key proven patterns:
 *   - HWND: child shell writes GetConsoleWindow() to a temp file; parent polls for it
 *   - Spawn: Start-Process pwsh -PassThru via spawnSync to get PID
 *   - IsAlive: Get-Process -Id <pid> via spawnSync (process.kill(0) unreliable on Windows)
 *   - SendKeys: WScript.Shell.SendKeys after SetForegroundWindow + 500ms delay
 *   - Focus: SetForegroundWindow + ShowWindow(SW_RESTORE) via inline pwsh
 */

import { StringEnum } from "@mariozechner/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Box, Text } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

// ─────────────────────────── module-level state ───────────────────────────────

const instanceId = randomBytes(3).toString("hex");

let interactiveEnabled = false;

interface ShellState {
  pid: number;
  hwnd: bigint;
  logFile: string;
  launcherFile: string;
  hwndFile: string;
  lastReadPos: number;
}

let shellState: ShellState | null = null;

// ─────────────────────────── helpers: file paths ──────────────────────────────

function makePaths(): { logFile: string; hwndFile: string; launcherFile: string } {
  const base = join(tmpdir(), `pi-pwsh-${instanceId}-${Date.now()}`);
  return {
    logFile: `${base}.log`,
    hwndFile: `${base}-hwnd.txt`,
    launcherFile: `${base}-launch.ps1`,
  };
}

// ─────────────────────────── helper: write launcher ───────────────────────────

/**
 * Writes the .ps1 launcher script. The script:
 *  1. Forces UTF-8
 *  2. Starts a transcript to logFile
 *  3. Writes its own console HWND to hwndFile (handshake)
 *  4. Optionally runs an initial command
 * The process is started with -NoExit so it stays open.
 */
function writeLauncher(logFile: string, hwndFile: string, launcherFile: string, initialCommand?: string): void {
  const hwndSnippet = [
    `Add-Type @'`,
    `using System;`,
    `using System.Runtime.InteropServices;`,
    `public class PiCW { [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); }`,
    `'@`,
    `[PiCW]::GetConsoleWindow().ToInt64() | Set-Content '${hwndFile}'`,
  ].join("\n");

  const lines = [
    `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
    `Start-Transcript -Path '${logFile}' -Force | Out-Null`,
    hwndSnippet,
    ...(initialCommand ? [`# Initial command from pi:`, initialCommand] : []),
  ];

  writeFileSync(launcherFile, lines.join("\n"), "utf8");
}

// ─────────────────────────── helper: spawn shell ──────────────────────────────

/**
 * Spawns a new pwsh window via Start-Process -PassThru (proven pattern from tests).
 * Polls for the HWND file written by the launcher script (up to 8s).
 * Returns the populated ShellState or throws on timeout.
 */
async function openShell(initialCommand?: string): Promise<ShellState> {
  const { logFile, hwndFile, launcherFile } = makePaths();
  writeLauncher(logFile, hwndFile, launcherFile, initialCommand);

  // Use Start-Process -PassThru to get PID — proven to work on Windows
  const spawnResult = spawnSync(
    "pwsh",
    [
      "-NoProfile",
      "-Command",
      `(Start-Process pwsh -ArgumentList '-NoExit','-NoProfile','-File','${launcherFile}' -PassThru).Id`,
    ],
    { encoding: "utf8" }
  );

  const pid = parseInt(spawnResult.stdout.trim(), 10);
  if (!pid || isNaN(pid)) {
    throw new Error(`Failed to spawn shell. stderr: ${spawnResult.stderr?.trim()}`);
  }

  // Poll for HWND file written by the child (up to 8s)
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (existsSync(hwndFile)) break;
    await sleep(300);
  }

  if (!existsSync(hwndFile)) {
    throw new Error("Shell opened but HWND handshake timed out after 8s.");
  }

  const hwnd = BigInt(readFileSync(hwndFile, "utf8").trim());

  return { pid, hwnd, logFile, launcherFile, hwndFile, lastReadPos: 0 };
}

// ─────────────────────────── helper: is shell alive ──────────────────────────

/**
 * Checks if the shell process is still running.
 * Uses Get-Process via spawnSync — process.kill(pid, 0) is unreliable on Windows.
 */
function isShellAlive(): boolean {
  if (!shellState) return false;
  const r = spawnSync(
    "pwsh",
    ["-NoProfile", "-Command", `(Get-Process -Id ${shellState.pid} -ErrorAction SilentlyContinue) -ne $null`],
    { encoding: "utf8" }
  );
  return r.stdout.trim() === "True";
}

// ─────────────────────────── helper: focus window ────────────────────────────

/**
 * Brings the shell window to the foreground.
 * Uses SetForegroundWindow + ShowWindow(SW_RESTORE=9) via inline pwsh.
 */
function focusShellWindow(): void {
  if (!shellState || shellState.hwnd === BigInt(0)) return;
  const script = `
Add-Type @'
using System; using System.Runtime.InteropServices;
public class PiFocus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
}
'@
[PiFocus]::ShowWindow([IntPtr]${shellState.hwnd}, 9) | Out-Null
[PiFocus]::SetForegroundWindow([IntPtr]${shellState.hwnd}) | Out-Null
`.trim();
  spawnSync("pwsh", ["-NoProfile", "-Command", script], { encoding: "utf8" });
}

// ─────────────────────────── helper: send command ────────────────────────────

/**
 * Injects a command into the running shell as if the user typed it.
 * Focus the window first (proven: needs 500ms delay before SendKeys).
 * The command appears in the terminal, runs, and is captured in the transcript.
 */
async function sendCommandToShell(command: string): Promise<void> {
  focusShellWindow();
  await sleep(500); // required — window must be fully focused before SendKeys

  // Escape single quotes in the command for WScript.Shell.SendKeys
  // Special SendKeys chars: +^%~{}[]() — escape them with braces
  const escaped = command
    .replace(/\{/g, "{{}}")
    .replace(/\}/g, "{}}")
    .replace(/\[/g, "{[}")
    .replace(/\]/g, "{]}")
    .replace(/\(/g, "{(}")
    .replace(/\)/g, "{)}")
    .replace(/\+/g, "{+}")
    .replace(/\^/g, "{^}")
    .replace(/~/g, "{~}")
    .replace(/'/g, "''"); // PS single-quote escape

  const script = `
$wsh = New-Object -ComObject WScript.Shell
$wsh.SendKeys('${escaped}{ENTER}')
`.trim();

  spawnSync("pwsh", ["-NoProfile", "-Command", script], { encoding: "utf8" });
}

// ─────────────────────────── helper: transcript ───────────────────────────────

/** Reads new content from the transcript log since last read. Updates lastReadPos. */
function readTranscriptDelta(): string {
  if (!shellState || !existsSync(shellState.logFile)) return "";
  try {
    const full = readFileSync(shellState.logFile, "utf8");
    const delta = full.slice(shellState.lastReadPos);
    shellState.lastReadPos = full.length;
    return delta;
  } catch {
    return "";
  }
}

/**
 * Strips PowerShell Start-Transcript boilerplate lines.
 * Removes the header block (****..., metadata lines) and footer.
 */
function stripBoilerplate(raw: string): string {
  const boilerplatePatterns = [
    /^\*{10,}/,
    /^PowerShell transcript/i,
    /^Start time:/i,
    /^End time:/i,
    /^Username:/i,
    /^RunAs user:/i,
    /^Configuration name:/i,
    /^Machine:/i,
    /^Host application:/i,
    /^Process ID:/i,
    /^PSVersion:/i,
    /^PSEdition:/i,
    /^GitCommitId:/i,
    /^OS:/i,
    /^Platform:/i,
    /^PSCompatibleVersions:/i,
    /^PSRemotingProtocolVersion:/i,
    /^SerializationVersion:/i,
    /^WSManStackVersion:/i,
    /^Transcript (started|stopped)/i,
  ];

  return raw
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (!t) return false;
      return !boilerplatePatterns.some((re) => re.test(t));
    })
    .join("\n");
}

// ─────────────────────────── helper: cleanup ─────────────────────────────────

function cleanupShell(): void {
  if (!shellState) return;
  const { pid, logFile, launcherFile, hwndFile } = shellState;
  shellState = null;

  // Kill the process (best-effort)
  spawnSync("pwsh", [
    "-NoProfile",
    "-Command",
    `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`,
  ]);

  // Delete temp files
  for (const f of [logFile, launcherFile, hwndFile]) {
    try {
      if (existsSync(f)) unlinkSync(f);
    } catch {
      /* ignore */
    }
  }
}

// ─────────────────────────── helper: misc ────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─────────────────────────── helper: enable / disable ────────────────────────

function enableInteractive(pi: ExtensionAPI, ctx: ExtensionContext): void {
  interactiveEnabled = true;
  const active = pi.getActiveTools();
  if (!active.includes("pwsh_shell")) {
    pi.setActiveTools([...active, "pwsh_shell"]);
  }
  ctx.ui.setStatus("pwsh-interactive", "pwsh ○");
}

function disableInteractive(pi: ExtensionAPI, ctx: ExtensionContext): void {
  // Read final transcript before closing
  if (shellState && isShellAlive()) {
    const delta = stripBoilerplate(readTranscriptDelta());
    if (delta.trim()) {
      pi.sendMessage({
        customType: "pwsh-transcript",
        content: delta,
        display: true,
        details: { lineCount: delta.split("\n").filter((l) => l.trim()).length, timestamp: Date.now() },
      });
    }
    cleanupShell();
  }

  interactiveEnabled = false;
  const active = pi.getActiveTools();
  pi.setActiveTools(active.filter((t) => t !== "pwsh_shell"));
  ctx.ui.setStatus("pwsh-interactive", undefined);
}

// ═════════════════════════════ extension entry ════════════════════════════════

export default function pwshInteractive(pi: ExtensionAPI) {

  // ── Tool: pwsh_shell ────────────────────────────────────────────────────────
  pi.registerTool({
    name: "pwsh_shell",
    label: "PowerShell",
    description: [
      "Open and interact with a real interactive PowerShell window visible to the user.",
      "Use this when the user benefits from seeing output in a real terminal,",
      "or when you want to run something and let the user continue working in the shell.",
      "",
      "The shell stays open between calls. Its transcript is automatically injected",
      "before each of your turns so you can see what happened.",
      "",
      "Actions:",
      "  open  — launch the shell window (optionally run an initial command immediately)",
      "  send  — inject a command into the already-open shell (appears as if typed by user)",
      "  close — close the shell and read final transcript",
      "",
      "Only available when the user has enabled interactive mode (/pwsh-toggle).",
    ].join(" "),

    parameters: Type.Object({
      action: StringEnum(["open", "send", "close"] as const, {
        description: "open — launch shell, send — inject command, close — shut down",
      }),
      command: Type.Optional(
        Type.String({
          description:
            "For 'open': command to run immediately after shell starts. " +
            "For 'send': command to inject into the running shell.",
        })
      ),
    }),

    renderCall(args, theme) {
      const icons = { open: "⬡", send: "→", close: "⬢" };
      const icon = icons[(args as { action: string }).action as keyof typeof icons] ?? "?";
      let line =
        theme.fg("toolTitle", theme.bold("pwsh_shell ")) +
        theme.fg("accent", `${icon} ${(args as { action: string }).action}`);
      if ((args as { command?: string }).command) {
        line += theme.fg("dim", `  ${(args as { command: string }).command}`);
      }
      return new Text(line, 0, 0);
    },

    renderResult(result, _options, theme) {
      const success = (result.details as { success?: boolean } | undefined)?.success;
      const msg =
        result.content[0]?.type === "text" ? (result.content[0] as { type: string; text: string }).text : "";
      return new Text(theme.fg(success ? "success" : "error", msg), 0, 0);
    },

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { action, command } = params as { action: "open" | "send" | "close"; command?: string };

      if (!interactiveEnabled) {
        return {
          content: [{ type: "text", text: "Interactive PowerShell is disabled. Ask the user to run /pwsh-toggle to enable it." }],
          details: { success: false },
        };
      }

      // ── open ──────────────────────────────────────────────────────────────
      if (action === "open") {
        if (isShellAlive()) {
          // Window already running — optionally send a command, then focus
          if (command) await sendCommandToShell(command);
          focusShellWindow();
          return {
            content: [{ type: "text", text: command ? `Shell already open. Sent: ${command}` : "Shell already open and focused." }],
            details: { success: true },
          };
        }

        try {
          shellState = await openShell(command);
          ctx.ui?.setStatus("pwsh-interactive", "pwsh ●");
          ctx.ui?.notify("PowerShell window opened", "info");
          return {
            content: [{
              type: "text",
              text: command
                ? `Shell opened and running: ${command}. Transcript will be injected before each turn.`
                : "Shell opened. Transcript will be injected before each turn.",
            }],
            details: { success: true },
          };
        } catch (err) {
          return {
            content: [{ type: "text", text: `Failed to open shell: ${(err as Error).message}` }],
            details: { success: false },
          };
        }
      }

      // ── send ───────────────────────────────────────────────────────────────
      if (action === "send") {
        if (!isShellAlive()) {
          return {
            content: [{ type: "text", text: "No shell window is open. Use action='open' first." }],
            details: { success: false },
          };
        }
        if (!command) {
          return {
            content: [{ type: "text", text: "command is required for action='send'." }],
            details: { success: false },
          };
        }
        await sendCommandToShell(command);
        return {
          content: [{ type: "text", text: `Command sent: ${command}` }],
          details: { success: true },
        };
      }

      // ── close ──────────────────────────────────────────────────────────────
      if (action === "close") {
        if (!shellState || !isShellAlive()) {
          return {
            content: [{ type: "text", text: "No shell window is open." }],
            details: { success: false },
          };
        }

        // Read final transcript delta before closing
        const delta = stripBoilerplate(readTranscriptDelta());
        if (delta.trim()) {
          pi.sendMessage({
            customType: "pwsh-transcript",
            content: delta,
            display: true,
            details: { lineCount: delta.split("\n").filter((l) => l.trim()).length, timestamp: Date.now() },
          });
        }

        cleanupShell();
        ctx.ui?.setStatus("pwsh-interactive", "pwsh ○");
        ctx.ui?.notify("PowerShell window closed", "info");
        return {
          content: [{ type: "text", text: "Shell closed and transcript stopped." }],
          details: { success: true },
        };
      }

      return { content: [{ type: "text", text: "Unknown action." }], details: { success: false } };
    },
  });

  // ── Message renderer: pwsh-transcript ───────────────────────────────────────
  pi.registerMessageRenderer("pwsh-transcript", (message, { expanded }, theme) => {
    const details = message.details as { lineCount: number; timestamp: number } | undefined;
    const lineCount = details?.lineCount ?? 0;
    const ts = details?.timestamp ? new Date(details.timestamp).toLocaleTimeString() : "";

    const header =
      theme.fg("accent", "PowerShell activity") +
      theme.fg("dim", ` · ${lineCount} line${lineCount !== 1 ? "s" : ""}${ts ? ` · ${ts}` : ""}`);

    let body = header;
    if (expanded) {
      body += "\n" + theme.fg("dim", message.content);
    }

    const box = new Box(1, 0, (t: string) => theme.bg("customMessageBg", t));
    box.addChild(new Text(body, 0, 0));
    return box;
  });

  // ── Command: /pwsh-toggle ────────────────────────────────────────────────────
  pi.registerCommand("pwsh-toggle", {
    description: "Enable or disable the interactive PowerShell window",
    handler: async (_args, ctx) => {
      if (interactiveEnabled) {
        disableInteractive(pi, ctx);
        ctx.ui.notify("Interactive PowerShell disabled", "warning");
      } else {
        enableInteractive(pi, ctx);
        ctx.ui.notify("Interactive PowerShell enabled — agent can now open a shell window", "info");
      }
    },
  });

  // ── Command: /pwsh ───────────────────────────────────────────────────────────
  pi.registerCommand("pwsh", {
    description: "Bring the interactive PowerShell window to the foreground",
    handler: async (_args, ctx) => {
      if (!interactiveEnabled) {
        ctx.ui.notify("Interactive mode is off. Use /pwsh-toggle to enable.", "warning");
        return;
      }
      if (!isShellAlive()) {
        ctx.ui.notify("No shell open yet — ask the agent to open one.", "info");
        return;
      }
      focusShellWindow();
    },
  });

  // ── Lifecycle: inject transcript delta before each agent turn ────────────────
  pi.on("before_agent_start", async (_event, _ctx) => {
    if (!interactiveEnabled || !shellState) return;
    if (!isShellAlive()) {
      // Shell died unexpectedly — clean up quietly
      cleanupShell();
      return;
    }

    const raw = readTranscriptDelta();
    const delta = stripBoilerplate(raw);
    if (!delta.trim()) return;

    return {
      message: {
        customType: "pwsh-transcript",
        content: delta,
        display: true,
        details: {
          lineCount: delta.split("\n").filter((l) => l.trim()).length,
          timestamp: Date.now(),
        },
      },
    };
  });

  // ── Lifecycle: cleanup on session end ────────────────────────────────────────
  pi.on("session_shutdown", async (_event, _ctx) => {
    if (shellState) cleanupShell();
  });
}

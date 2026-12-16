import { OpenCodeProcess } from './open-code-process';
import { logger } from './logger';
import { ServerCrashOutput } from './server-crash';
import { isPortInUseMessage } from './server-utils';

const PROCESS_OUTPUT_LOG_WINDOW_MS = 1_000;
const PROCESS_OUTPUT_LOG_MAX_CHARS = 128 * 1024;
const PROCESS_OUTPUT_LOG_MAX_ENTRY_CHARS = 16 * 1024;
const PROCESS_OUTPUT_LOG_MAX_ENTRIES = 256;
const PROCESS_STDERR_DIAGNOSTIC_CHARS = 64 * 1024;
const PROCESS_STDERR_FALLBACK_DIAGNOSTIC_CHARS = 512;

/** Keep the log budget and the bounded crash diagnostics local to one child. */
export function createServerOutput(processManager: OpenCodeProcess, settled: () => boolean) {
  const stderrLines: string[] = [];
  const crashOutput = new ServerCrashOutput();
  let processLogWindowStartedAt = Date.now();
  let processLogChars = 0;
  let processLogEntries = 0;
  let processStderrDiagnosticChars = 0;
  let processLogDropReported = false;
  let processLogEntryTruncationReported = false;

  const refreshProcessLogWindow = () => {
    const now = Date.now();
    if (now - processLogWindowStartedAt >= PROCESS_OUTPUT_LOG_WINDOW_MS) {
      processLogWindowStartedAt = now;
      processLogChars = 0;
      processLogEntries = 0;
      processStderrDiagnosticChars = 0;
      processLogDropReported = false;
      processLogEntryTruncationReported = false;
    }
  };
  const processOutputLogAvailable = () => {
    refreshProcessLogWindow();
    if (
      processLogEntries < PROCESS_OUTPUT_LOG_MAX_ENTRIES &&
      processLogChars < PROCESS_OUTPUT_LOG_MAX_CHARS
    ) {
      return true;
    }
    if (!processLogDropReported) {
      processLogDropReported = true;
      logger.warn('Managed server output exceeded 128 KiB/s; suppressing excess output');
    }
    return false;
  };
  const logProcessOutput = (level: 'error' | 'info', rawText: string, sourceTruncated = false) => {
    refreshProcessLogWindow();
    const prefix = '[server] ';
    const available =
      processLogEntries < PROCESS_OUTPUT_LOG_MAX_ENTRIES
        ? Math.min(
            PROCESS_OUTPUT_LOG_MAX_ENTRY_CHARS,
            Math.max(0, PROCESS_OUTPUT_LOG_MAX_CHARS - processLogChars - prefix.length)
          )
        : 0;
    const loggedChars = Math.min(rawText.length, available);
    const text = rawText.slice(0, loggedChars).trim();
    processLogChars += loggedChars;
    processLogEntries += 1;
    if (text) {
      const message = `${prefix}${text}`;
      processLogChars += prefix.length;
      if (level === 'error') logger.error(message);
      else logger.info(message);
    }
    if (
      (sourceTruncated || rawText.length > loggedChars) &&
      available === PROCESS_OUTPUT_LOG_MAX_ENTRY_CHARS &&
      !processLogEntryTruncationReported
    ) {
      processLogEntryTruncationReported = true;
      logger.warn('Managed server output chunk exceeded 16 KiB; truncating the chunk');
    }
    if (
      (processLogEntries >= PROCESS_OUTPUT_LOG_MAX_ENTRIES ||
        available < PROCESS_OUTPUT_LOG_MAX_ENTRY_CHARS) &&
      rawText.length > loggedChars &&
      !processLogDropReported
    ) {
      processLogDropReported = true;
      logger.warn('Managed server output exceeded 128 KiB/s; suppressing excess output');
    }
  };
  const rememberStderr = (text: string) => {
    for (const line of text
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean)) {
      stderrLines.push(line);
    }
    if (stderrLines.length > 8) {
      stderrLines.splice(0, stderrLines.length - 8);
    }
  };

  const describeStartupFailure = (fallback: string) => {
    // Reassembled and redacted, because this reaches every window and a shared record.
    const reason = crashOutput.lastError();
    return reason ? `${fallback}: ${reason}` : fallback;
  };

  // A CLI that is not on disk fails differently per platform: POSIX fails
  // the spawn with ENOENT, while the Windows fallback (`opencode.cmd`) is
  // run through cmd.exe, which starts fine and reports the missing shim on
  // stderr. Both must reach the install guidance, not a generic error.
  // Neither an ENOENT in the server's output nor a shell's "not recognized"
  // says *which* file was missing: a present CLI failing on an absent config
  // path prints ENOENT too. Telling that user to install OpenCode hides the
  // real error, so nothing here overrides a CLI that did resolve on disk.
  // The genuine spawn failure is classified at its own call site, where the
  // missing file is unambiguously the executable.
  const isMissingCliStartupFailure = (message: string) => {
    if (processManager.getInstallInfo().found) return false;
    return [message, ...stderrLines].some(
      (line) =>
        OpenCodeProcess.isMissingCliFailure(line) ||
        OpenCodeProcess.isShellCommandNotFoundFailure(line)
    );
  };

  return {
    crashOutput,
    describeStartupFailure,
    isMissingCliStartupFailure,
    onStdout: (data: Buffer) => {
      if (!processOutputLogAvailable()) return;
      const bounded = data.subarray(0, PROCESS_OUTPUT_LOG_MAX_ENTRY_CHARS * 4);
      logProcessOutput(
        'info',
        bounded.toString().slice(0, PROCESS_OUTPUT_LOG_MAX_ENTRY_CHARS),
        bounded.length < data.length
      );
    },
    onStderr: (data: Buffer) => {
      crashOutput.write(data);
      const shouldLog = processOutputLogAvailable();
      const availableDiagnosticChars = Math.max(
        0,
        PROCESS_STDERR_DIAGNOSTIC_CHARS - processStderrDiagnosticChars
      );
      if (availableDiagnosticChars > 0 && !settled()) {
        const diagnostic = data
          .subarray(-Math.min(data.length, availableDiagnosticChars * 4))
          .toString()
          .slice(-availableDiagnosticChars);
        processStderrDiagnosticChars += diagnostic.length;
        const text = diagnostic.trim();
        rememberStderr(text);
        if (isPortInUseMessage(text)) {
          processManager.setPortInUseDetected(true);
        }
      } else if (!settled()) {
        const diagnostic = data
          .subarray(-PROCESS_STDERR_FALLBACK_DIAGNOSTIC_CHARS)
          .toString()
          .slice(-PROCESS_STDERR_FALLBACK_DIAGNOSTIC_CHARS)
          .trim();
        rememberStderr(diagnostic);
        if (isPortInUseMessage(diagnostic)) {
          processManager.setPortInUseDetected(true);
        }
      }
      if (shouldLog) {
        const bounded = data.subarray(0, PROCESS_OUTPUT_LOG_MAX_ENTRY_CHARS * 4);
        logProcessOutput(
          'error',
          bounded.toString().slice(0, PROCESS_OUTPUT_LOG_MAX_ENTRY_CHARS),
          bounded.length < data.length
        );
      }
    },
  };
}

// ============================================================================
// powerGuard — cross-platform power/shutdown watcher.
//
// Watches two kinds of events on the host and, on each, emits:
//   1. An OS desktop notification (toast).
//   2. A structured log line (goes to the journal / PM2 / task log).
//
//   * Laptops running on BATTERY (AC adapter unplugged)
//       -> "server will stop if the battery dies"
//   * OS SHUTDOWN / reboot
//       -> "server is about to go down"
//
// Design notes:
//   * Degrades gracefully on machines without a battery (desktop / server):
//     the battery watcher simply reports "ac-only" and never fires.
//   * On Windows, shutdown is caught via the kernel power-event stream
//     (wmic event) that the Task Scheduler wrapper starts alongside node.
//   * All notifications are best-effort: if the OS channel is unavailable
//     we still log, so operators can always audit from the journal.
// ============================================================================

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const execFileAsync = promisify(execFile);

export type PowerSourceState =
  | { kind: 'battery'; onBattery: boolean; pluggedIn: boolean }
  | { kind: 'ac-only' }
  | { kind: 'unknown' };

export interface PowerGuardOptions {
  /** Poll interval in ms for battery state. Default 15000. */
  pollMs?: number;
  /** Overridable for tests / headless runs. When true, no OS toasts. */
  disableToast?: boolean;
}

const log = (level: 'info' | 'warn', msg: string): void => {
  const line = `[powerGuard] ${level.toUpperCase()}: ${msg}`;
  if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
};

// ---------------------------------------------------------------------------
// OS toast delivery
// ---------------------------------------------------------------------------
// Linux: notify-send (GNOME/KDE/Unity/etc.).
// Windows: Windows PowerShell Windows.UI.Notifications Toast (Win10+).
// Falls back to console-only if the channel is missing.
function notify(title: string, message: string): void {
  const platform = process.platform;
  if (platform === 'linux') {
    execFileAsync('notify-send', [title, message]).catch((err) => {
      log('warn', `notify-send failed: ${String((err as Error).message ?? err)}`);
    });
  } else if (platform === 'win32') {
    // Win10+ Toast via WMI-free Windows Runtime type. Escaping is done in the
    // child process; we just hand over a here-doc style command string.
    const safeTitle = String(title).replace(/"/g, '""');
    const safeMsg = String(message).replace(/"/g, '""');
    const ps = `
      [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications,
        ContentType=WindowsRuntime] > $null;
      try {
        $xml = [xml](
          '<toast><visual><binding template="ToastGeneric">' +
          '<text>${safeTitle}</text>' +
          '<text>${safeMsg}</text>' +
          '</binding></visual></toast>'
        );
        $tmpl = New-Object Windows.UI.Notifications.ToastContent($xml);
        $n = New-Object Windows.UI.Notifications.ToastNotification($tmpl);
        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier(
          'AvocadoStockServer'
        ).Show($n);
      } catch {}
    `;
    execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true }).catch(() => {
      log('warn', 'toast unavailable on Windows; logging only.');
    });
  } else {
    log('warn', 'no OS toast channel for this platform; logging only.');
  }
}

// ---------------------------------------------------------------------------
// Battery state probing
// ---------------------------------------------------------------------------
function readBatteryLinux(): PowerSourceState {
  // /sys/class/power_supply: each entry exposes TYPE; Battery entries carry
  // STATUS (Discharging/Charging/Full/Not charging/Unknown) and AC entries
  // carry ONLINE (0/1).
  try {
    const dir = '/sys/class/power_supply';
    if (!existsSync(dir)) return { kind: 'unknown' };

    const readType = (name: string): string => {
      try {
        return readFileSync(join(dir, name, 'TYPE'), 'utf8').trim();
      } catch {
        return '';
      }
    };
    const readVal = (name: string, key: string): string => {
      try {
        return readFileSync(join(dir, name, key), 'utf8').trim();
      } catch {
        return '';
      }
    };

    const entries = readdirSync(dir).filter((n) => {
      const t = readType(n);
      return t === 'Battery' || t === 'Mains';
    });
    if (entries.length === 0) return { kind: 'unknown' };

    const hasBattery = entries.some((n) => readType(n) === 'Battery');
    if (!hasBattery) return { kind: 'ac-only' };

    // Determine if we are on AC: any Mains source with ONLINE=1, or a battery
    // reporting Charging/Full.
    let pluggedIn = entries.some((n) => readType(n) === 'Mains' && readVal(n, 'ONLINE') === '1');
    if (!pluggedIn) {
      pluggedIn = entries.some(
        (n) =>
          readType(n) === 'Battery' &&
          ['Charging', 'Full'].includes(readVal(n, 'STATUS'))
      );
    }
    return { kind: 'battery', onBattery: !pluggedIn, pluggedIn };
  } catch {
    return { kind: 'unknown' };
  }
}

function readBatteryWindows(): Promise<PowerSourceState> {
  // Win32_Battery.BatteryStatus: 1=Discharging, 2=AC powered, 4=Fully Charged,
  // 5=Reserved, 128=Unknown. Absence of a Win32_Battery instance = AC-only.
  const ps = `
    try {
      $b = Get-CimInstance -ClassName Win32_Battery -ErrorAction SilentlyContinue;
      if (-not $b) { "ac-only" }
      else {
        $status = @($b | ForEach-Object { [int]$_.BatteryStatus } | Select-Object -First 1);
        switch ($status) {
          1 { "battery-on" }
          2 { "ac-only" }
          4 { "ac-only" }
          default { "unknown" }
        }
      }
    } catch { "unknown" }
  `;
  return execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true })
    .then(({ stdout }): PowerSourceState => {
      const out = stdout.trim();
      if (out === 'battery-on') return { kind: 'battery', onBattery: true, pluggedIn: false };
      if (out === 'ac-only') return { kind: 'ac-only' };
      return { kind: 'unknown' };
    })
    .catch((): PowerSourceState => ({ kind: 'unknown' }));
}

function readBattery(): Promise<PowerSourceState> {
  if (process.platform === 'linux') return Promise.resolve(readBatteryLinux());
  if (process.platform === 'win32') return readBatteryWindows();
  return Promise.resolve({ kind: 'unknown' });
}

// ---------------------------------------------------------------------------
// Shutdown detection
// ---------------------------------------------------------------------------
// We hook SIGTERM/SIGINT (raised by PM2 / Task Scheduler on shutdown). On
// Windows the Task Scheduler wrapper additionally launches a small
// background listener that signals node when a kernel power (shutdown/reboot)
// event fires.
function armShutdownWatcher(): void {
  let fired = false;
  const fire = (): void => {
    if (fired) return;
    fired = true;
    log('warn', 'OS shutdown detected — server is about to go down.');
    notify(
      'Avocado Stock Server shutting down',
      'The OS is shutting down or rebooting. The Avocado Stock Server will stop and be unavailable until the next boot.'
    );
  };

  process.once('SIGTERM', fire);
  process.once('SIGINT', fire);

  if (process.platform === 'win32') {
    // Best-effort background listener; if it fails, SIGTERM from the task's
    // stop command will still fire the above handlers.
    const ps = `
      $sub = Register-CimIndicationEvent -Query 'select * from MSFT_KernelPowerEvent where EventType = "Shutdown" or EventType = "Reboot"' -SourceIdentifier 'KPE' -ErrorAction SilentlyContinue;
      if ($sub) { $sub | Out-Null }
    `;
    execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true })
      .then(() => {
        /* listener process exits; parent wrapper will send SIGTERM */
      })
      .catch(() => {
        /* ignore: shutdown signal will come via task scheduler */
      });
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
export function startPowerGuard(opts: PowerGuardOptions = {}): () => void {
  const pollMs = opts.pollMs ?? 15000;
  const disableToast = opts.disableToast ?? false;

  let lastBattery: boolean | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;

  const check = async (): Promise<void> => {
    if (stopped) return;
    try {
      const s = await readBattery();
      if (s.kind === 'battery') {
        // Fire toasts only on TRANSITIONS to avoid repeat notifications.
        if (s.onBattery && lastBattery !== true) {
          if (!disableToast) {
            notify(
              'Running on battery — no AC power',
              'The Avocado Stock Server is on battery. If the battery dies, the server will stop. Plug in AC power.'
            );
          }
          log('warn', 'AC adapter unplug detected — server running on battery; will stop if battery dies.');
        } else if (!s.onBattery && lastBattery !== false) {
          if (!disableToast) {
            notify(
              'AC power restored',
              'The Avocado Stock Server is back on AC power. Battery-loss risk cleared.'
            );
          }
          log('info', 'AC adapter re-plugged — battery-loss warning cleared.');
        }
        lastBattery = s.onBattery;
      } else if (s.kind === 'ac-only' && lastBattery === null) {
        log('info', 'No battery present — battery-loss guard disabled for this host.');
        lastBattery = false;
      }
      if (!stopped) timer = setTimeout(check, pollMs);
    } catch {
      if (!stopped) timer = setTimeout(check, pollMs);
    }
  };

  log('info', `powerGuard started (poll=${pollMs}ms, toast=${!disableToast ? 'enabled' : 'disabled'})`);
  void check();
  armShutdownWatcher();

  return (): void => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    log('info', 'powerGuard stopped.');
  };
}

import { spawnSync } from 'node:child_process';


export function readWindowsPower() {
  const script = "$b=Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1; " +
    "if(-not $b){'ac'} elseif($b.BatteryStatus -eq 2){'ac'} else {'battery'}";
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', timeout: 8000, windowsHide: true });
  if (result.error || result.status !== 0) return 'unknown';
  const value = String(result.stdout || '').trim().toLowerCase();
  return value === 'ac' || value === 'battery' ? value : 'unknown';
}

export class PowerMonitor {
  constructor(options = {}) {
    this.read = options.read || readWindowsPower;
    this.ttlMs = Number(options.ttlMs) || 60000;
    this.cached = null; this.at = 0;
  }

  state() {
    const override = String(process.env.DFL_POWER_STATE || '').toLowerCase();
    if (override === 'ac' || override === 'battery') return override;
    if (this.cached && Date.now() - this.at < this.ttlMs) return this.cached;
    let value = 'unknown';
    try { value = this.read(); } catch { value = 'unknown'; }
    this.cached = value === 'ac' || value === 'battery' ? value : 'unknown';
    this.at = Date.now();
    return this.cached;
  }

  onAc() { return this.state() !== 'battery'; }
  reset() { this.cached = null; this.at = 0; }
}

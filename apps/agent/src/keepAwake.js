/**
 * 夜间防休眠：通过 Windows SetThreadExecutionState(ES_SYSTEM_REQUIRED | ES_CONTINUOUS) 阻止系统自动睡眠。
 * 仅影响系统睡眠，不改变显示器关闭策略；Agent 退出或 stopKeepAwake 时自动释放。
 */
import { spawn } from 'node:child_process';

let child = null;
let startedAt = 0;

export function startKeepAwake(log = () => {}) {
  if (process.platform !== 'win32') return false;
  if (child) return true;
  const script =
    "Add-Type -Namespace StreamX -Name Power -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'; " +
    'while ($true) { [void][StreamX.Power]::SetThreadExecutionState(0x80000001); Start-Sleep -Seconds 45 }';
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  try {
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: 'ignore',
    });
    startedAt = Date.now();
    child.on('exit', () => {
      child = null;
      startedAt = 0;
    });
    child.on('error', () => {
      child = null;
      startedAt = 0;
    });
    child.unref?.();
    log('已启用夜间防休眠（SetThreadExecutionState ES_SYSTEM_REQUIRED|ES_CONTINUOUS）');
    return true;
  } catch (error) {
    log(`夜间防休眠启动失败：${error?.message || error}`);
    child = null;
    return false;
  }
}

export function stopKeepAwake() {
  if (child) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    child = null;
    startedAt = 0;
  }
}

export function keepAwakeStatus() {
  return { active: Boolean(child), startedAt: startedAt ? new Date(startedAt).toISOString() : null };
}

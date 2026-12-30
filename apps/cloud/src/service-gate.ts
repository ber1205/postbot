/**
 * StreamX 全局 fail-closed 开关。
 * 只读 CONTROL_KV；租约缺失/过期、paused=1、KV 读失败都返回 503。
 * 检查必须在 ensureSchema / D1 / DO / R2 之前。
 */
const PAUSED_KEY = 'service:paused';
const LEASE_KEY = 'service:lease_until';

export interface ServiceGateResult {
  ok: boolean;
  reason?: string;
  message?: string;
  leaseUntil?: number;
}

export async function checkServiceGate(env: { CONTROL_KV?: KVNamespace }, now = Date.now()): Promise<ServiceGateResult> {
  const kv = env.CONTROL_KV;
  if (!kv) return { ok: false, reason: 'kv_unavailable', message: '服务暂停：控制 KV 未绑定' };
  try {
    const paused = await kv.get(PAUSED_KEY);
    if (paused === '1' || paused === 'true' || paused === 'paused') {
      return { ok: false, reason: 'paused', message: '服务已暂停：写入预算/账户阈值或人工保护触发' };
    }
    const lease = Number((await kv.get(LEASE_KEY)) || 0);
    if (!Number.isFinite(lease) || lease <= now) {
      return { ok: false, reason: 'lease_expired', message: '服务已暂停：外部 watchdog 租约已过期' };
    }
    return { ok: true, leaseUntil: lease };
  } catch {
    return { ok: false, reason: 'kv_error', message: '服务已暂停：无法验证 watchdog 租约' };
  }
}

export function serviceUnavailable(gate: ServiceGateResult): Response {
  return new Response(
    JSON.stringify({ ok: false, code: 'E_SERVICE_PAUSED', error: 'service_paused', reason: gate.reason || 'paused', message: gate.message || '服务暂时停止' }),
    {
      status: 503,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': '60',
      },
    },
  );
}

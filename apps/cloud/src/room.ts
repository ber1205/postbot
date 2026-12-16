/**
 * 每个租户一个 Durable Object Room：
 * - 控制台通过 WebSocket 接收实时变更通知（可休眠 WebSocket）
 * - Agent 领取任务时通过 /wait 长轮询（最长 25s），避免高频请求消耗免费额度
 */
interface Waiter {
  ownerId: string;
  deviceId: string;
  resolve: (value: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class Room {
  state: any;
  env: any;
  waiters: Waiter[] = [];

  constructor(state: any, env: any) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/ws') {
      const upgrade = request.headers.get('Upgrade');
      if (upgrade !== 'websocket') {
        return new Response('expected websocket', { status: 426 });
      }
      const ownerId = url.searchParams.get('ownerId') || 'default';
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.state.acceptWebSocket(server, [ownerId]);
      try {
        server.send(JSON.stringify({ type: 'HELLO', at: Date.now(), ownerId }));
      } catch {
        // ignore
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    if (path === '/notify' && request.method === 'POST') {
      const body: any = await request.json().catch(() => ({}));
      const ownerId = String(body.ownerId || 'default');
      const deviceId = body.deviceId ? String(body.deviceId) : null;
      const payload = JSON.stringify({
        type: body.type || 'CHANGE',
        deviceId,
        at: Date.now(),
        data: body.data || null,
      });

      const sockets = this.state.getWebSockets(ownerId);
      for (const ws of sockets) {
        try {
          ws.send(payload);
        } catch {
          // 连接已失效，忽略
        }
      }

      // 唤醒等待该设备（或全体）的长轮询
      const remaining: Waiter[] = [];
      for (const waiter of this.waiters) {
        if (waiter.ownerId !== ownerId) {
          remaining.push(waiter);
          continue;
        }
        if (!deviceId || !waiter.deviceId || waiter.deviceId === deviceId || deviceId === '*') {
          clearTimeout(waiter.timer);
          waiter.resolve(true);
        } else {
          remaining.push(waiter);
        }
      }
      this.waiters = remaining;
      return new Response(JSON.stringify({ ok: true, sockets: sockets.length }), {
        headers: { 'content-type': 'application/json' },
      });
    }

    if (path === '/wait') {
      const body: any = await request.json().catch(() => ({}));
      const ownerId = String(body.ownerId || 'default');
      const deviceId = String(body.deviceId || '');
      const timeoutMs = Math.min(25000, Math.max(0, Number(body.timeoutMs) || 0));
      const result = await new Promise<boolean>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          this.waiters = this.waiters.filter((w) => w.timer !== timer);
          resolve(false);
        }, timeoutMs);
        const waiter: Waiter = {
          ownerId,
          deviceId,
          timer,
          resolve: (value: boolean) => {
            if (settled) return;
            settled = true;
            resolve(value);
          },
        };
        this.waiters.push(waiter);
      });
      return new Response(JSON.stringify({ notified: result }), {
        headers: { 'content-type': 'application/json' },
      });
    }

    if (path === '/stats') {
      return new Response(
        JSON.stringify({ waiters: this.waiters.length, sockets: this.state.getWebSockets().length }),
        { headers: { 'content-type': 'application/json' } }
      );
    }

    return new Response('not found', { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== 'string') return;
    try {
      const data = JSON.parse(message);
      if (data?.type === 'PING') {
        ws.send(JSON.stringify({ type: 'PONG', at: Date.now() }));
      }
    } catch {
      // ignore
    }
  }

  async webSocketClose(ws: WebSocket) {
    try {
      ws.close(1000, 'closed');
    } catch {
      // ignore
    }
  }

  async webSocketError(ws: WebSocket) {
    try {
      ws.close(1011, 'error');
    } catch {
      // ignore
    }
  }
}

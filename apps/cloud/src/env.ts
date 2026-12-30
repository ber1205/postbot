export interface Env {
  DB: D1Database;
  /** 外部 watchdog 写入的 service:paused / service:lease_until；不依赖 D1。 */
  CONTROL_KV: KVNamespace;
  ROOM: DurableObjectNamespace;
  ASSETS?: Fetcher;
  RELAY?: R2Bucket;
  PUBLIC_ORIGIN?: string;
  ENVIRONMENT?: string;
  /** 实时推送开关：默认 off，仅显式设为 on 时启用 WebSocket/房间唤醒 */
  REALTIME?: string;
}

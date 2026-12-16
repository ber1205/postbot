export interface Env {
  DB: D1Database;
  ROOM: DurableObjectNamespace;
  ASSETS?: Fetcher;
  RELAY?: R2Bucket;
  PUBLIC_ORIGIN?: string;
  ENVIRONMENT?: string;
}

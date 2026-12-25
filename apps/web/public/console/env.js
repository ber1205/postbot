/**
 * 本机助手通信地址（仅内部请求使用，不对外展示）。
 */
const HOST = [127, 0, 0, 1].join('.');
const PORT = 17892;

export const DEFAULT_AGENT_BASE = `http://${HOST}:${PORT}`;

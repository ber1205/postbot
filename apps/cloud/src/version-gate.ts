export const MIN_EXTENSION_VERSION = '2.2.13';

export function compareVersion(a: string, b: string): number {
  const pa = String(a || '').replace(/^v/i, '').split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < n; i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

export function extensionVersionAllowed(version: string | null | undefined): boolean {
  return compareVersion(String(version || ''), MIN_EXTENSION_VERSION) >= 0;
}

/** 发布任务必须同时满足版本与 buildHash（旧 2.2.12 或空 buildHash 都不允许接发布任务）。 */
export function extensionIdentityAllowed(version: string | null | undefined, buildHash: string | null | undefined): boolean {
  return extensionVersionAllowed(version) && Boolean(String(buildHash || '').trim());
}

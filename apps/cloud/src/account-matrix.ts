/**
 * 账号矩阵（截图 31 席位 / 26 去重）与线上账号对账。
 * 规则来自《StreamX 任务驱动发布与自动启动治理 · 最佳修复方案 v1.6》：
 * - 普通账号 / FB 共享账号：每剧 2 条不同短片；共享 X：每剧 1 条
 * - 矩阵为唯一口径；对账只读线上 accounts 表，不自动删改账号
 */
import { ensureSchema, newIdSafe } from './schema';
import { nowIso } from './util';
import { isValidFacebookPageRow } from './fb-target';

export type MatrixSeatSeed = {
  language: string;
  platform: string;
  matrixLabel: string;
  accountKey: string;
  clipsPerDrama: number;
  screenshotRed?: boolean;
  aliases?: string[];
  note?: string;
};

// v1.4 FIX-05：X @AVIPOISON 已改名为 LIKEUdrama（同一账号），4 语种共用；旧键作为别名保留用于对账提示
const X_SEAT = {
  platform: 'x',
  matrixLabel: 'LIKEUdrama',
  accountKey: 'x:likeudrama',
  clipsPerDrama: 1,
  aliases: ['@AVIPOISON', '@Avipoison', 'AVIPOISON', 'x:avipoison'],
};

export const MATRIX_SEED: MatrixSeatSeed[] = [
  // ---- ja（9 席位）----
  { language: 'ja', ...X_SEAT },
  { language: 'ja', platform: 'instagram', matrixLabel: 'LIKEUdrama', accountKey: 'ig:likeudrama', clipsPerDrama: 2 },
  { language: 'ja', platform: 'facebook', matrixLabel: 'TH', accountKey: 'fb:th', clipsPerDrama: 2 },
  { language: 'ja', platform: 'facebook', matrixLabel: 'LIKEUdrama', accountKey: 'fb:likeudrama', clipsPerDrama: 2 },
  { language: 'ja', platform: 'youtube', matrixLabel: 'LIKEUjp', accountKey: 'yt:likeujp', clipsPerDrama: 2 },
  { language: 'ja', platform: 'tiktok', matrixLabel: 'LIKEUdrama', accountKey: 'tt:likeudrama', clipsPerDrama: 2 },
  { language: 'ja', platform: 'tiktok', matrixLabel: 'LIKEUchannel', accountKey: 'tt:likeuchannel', clipsPerDrama: 2 },
  { language: 'ja', platform: 'tiktok', matrixLabel: 'LIKEUjp', accountKey: 'tt:likeujp', clipsPerDrama: 2 },
  { language: 'ja', platform: 'tiktok', matrixLabel: 'LIKEU_jp', accountKey: 'tt:likeu_jp', clipsPerDrama: 2 },
  // ---- es（8 席位，TikTok 4 席位均对应真实在线账号）----
  { language: 'es', ...X_SEAT },
  // v1.4 FIX-05：Instagram 仅 LIKEU_es 一个账号（原 hotokiss / Tipsy Barbie 为同一账号）
  { language: 'es', platform: 'instagram', matrixLabel: 'LIKEU_es', accountKey: 'ig:likeu_es', clipsPerDrama: 2, aliases: ['hotokiss', 'Tipsy Barbie', 'tipsy-barbie'] },
  { language: 'es', platform: 'facebook', matrixLabel: 'LIKEUdrama', accountKey: 'fb:likeudrama', clipsPerDrama: 2 },
  { language: 'es', platform: 'youtube', matrixLabel: 'LIKEUdrama', accountKey: 'yt:likeudrama', clipsPerDrama: 2 },
  { language: 'es', platform: 'tiktok', matrixLabel: 'LIKEUes', accountKey: 'tt:likeues', clipsPerDrama: 2, screenshotRed: true },
  { language: 'es', platform: 'tiktok', matrixLabel: 'LIKEU_es', accountKey: 'tt:likeu_es', clipsPerDrama: 2, screenshotRed: true },
  { language: 'es', platform: 'tiktok', matrixLabel: 'LIKEU.es', accountKey: 'tt:likeu.es', clipsPerDrama: 2, screenshotRed: true },
  { language: 'es', platform: 'tiktok', matrixLabel: 'LIKEU_vn', accountKey: 'tt:likeu_vn', clipsPerDrama: 2, screenshotRed: true },
  // ---- ar（7 席位，TikTok 4 席位截图标红）----
  { language: 'ar', ...X_SEAT },
  { language: 'ar', platform: 'instagram', matrixLabel: 'LIKEU_ar', accountKey: 'ig:likeu_ar', clipsPerDrama: 2 },
  { language: 'ar', platform: 'youtube', matrixLabel: 'LIKEUar', accountKey: 'yt:likeuar', clipsPerDrama: 2 },
  { language: 'ar', platform: 'tiktok', matrixLabel: 'LIKEU_sa', accountKey: 'tt:likeu_sa', clipsPerDrama: 2, screenshotRed: true },
  { language: 'ar', platform: 'tiktok', matrixLabel: 'LIKEU_ae', accountKey: 'tt:likeu_ae', clipsPerDrama: 2, screenshotRed: true },
  { language: 'ar', platform: 'tiktok', matrixLabel: 'LIKEU_ar', accountKey: 'tt:likeu_ar', clipsPerDrama: 2, screenshotRed: true },
  { language: 'ar', platform: 'tiktok', matrixLabel: 'LIKEU_Arab', accountKey: 'tt:likeu_arab', clipsPerDrama: 2, screenshotRed: true, aliases: ['عربي', 'arabic'] },
  // ---- th（7 席位，LIKEUvogue 截图标红）----
  { language: 'th', ...X_SEAT },
  { language: 'th', platform: 'facebook', matrixLabel: 'TH', accountKey: 'fb:th', clipsPerDrama: 2 },
  { language: 'th', platform: 'youtube', matrixLabel: 'LIKEUth', accountKey: 'yt:likeuth', clipsPerDrama: 2 },
  { language: 'th', platform: 'tiktok', matrixLabel: 'ierDrama.th', accountKey: 'tt:ierdrama.th', clipsPerDrama: 2 },
  { language: 'th', platform: 'tiktok', matrixLabel: 'LIKEUstudio', accountKey: 'tt:likeustudio', clipsPerDrama: 2 },
  { language: 'th', platform: 'tiktok', matrixLabel: 'LIKEUdramas', accountKey: 'tt:likeudramas', clipsPerDrama: 2 },
  { language: 'th', platform: 'tiktok', matrixLabel: 'LIKEUvogue', accountKey: 'tt:likeuvogue', clipsPerDrama: 2, screenshotRed: true },
];

export const MATRIX_LANGUAGES = ['ja', 'es', 'ar', 'th'];

// 用户于 2026-12-26 对账时确认的映射（线上 account_id -> 矩阵账号键）
// 这些账号的显示名与截图形状不同，但已由用户逐一确认是同一账号，对账时直接按置信度 100 处理。
export const CONFIRMED_MAPPINGS: Record<string, string> = {
  // v1.4 FIX-05 已确认：
  acc_6e22c66c9bbe41a1be39: 'x:likeudrama', // X: 原 @AVIPOISON 改名为 LIKEUdrama（同一账号，4 语种共用）
  acc_f7f1c9661e2e4f139e48: 'ig:likeu_es', // es IG: LIKEU_es（线上显示名 hotokiss / 旧矩阵 Tipsy Barbie 均为同一账号）
  acc_af6f309794fd431a81ba: 'fb:th', // FB: TH公共主页
  acc_7989c7da777644b9a2d2: 'fb:likeudrama', // FB: LIKEUdrama公共主页
  acc_20bce0cd9a824797a192: 'yt:likeuar', // ar YouTube: LIKEUar = LIKEU بالعربي 🔮
  acc_ac7238b1e34d48bdae88: 'yt:likeuth', // th YouTube: LIKEUth = LIKEU ภาษาไทย🎬
  acc_bf2fb7a624974124a26d: 'tt:likeu_arab', // ar TikTok: LIKEU_Arab = LIKEU بالعربي🎬 (kona1367)
  acc_c16679257d004cc2aaab: 'tt:likeudramas', // th TikTok: LIKEUdramas = hgz41030366
  // es TikTok 4 个真实在线账号（避免 LIKEUes / LIKEU_es / LIKEU.es 归一化碰撞）
  acc_eb19b1511ad9473cbb90: 'tt:likeues', // likeues
  acc_0f6a83034337440e92fd: 'tt:likeu_es', // likeu_es
  acc_f5ce1db934014ff7b4e6: 'tt:likeu.es', // likeu.es
  acc_a3e4e552428648ef98e4: 'tt:likeu_vn', // LIKEU_vn
};

function norm(value: any): string {
  return String(value || '')
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function rawLower(value: any): string {
  return String(value || '').trim().toLowerCase();
}

function parseLanguages(row: any): string[] {
  try {
    const parsed = JSON.parse(String(row?.languages_json || '[]'));
    return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}

export async function seedMatrix(env: any, ownerId: string): Promise<any> {
  await ensureSchema(env);
  const ts = nowIso();
  const existing = (await env.DB.prepare(`SELECT * FROM account_matrix_slots WHERE owner_id = ?`).bind(ownerId).all<any>()).results || [];
  const byKey = new Map<string, any>();
  for (const row of existing) byKey.set(`${row.language}|${row.platform}|${row.matrix_label}`.toLowerCase(), row);
  const seedKeys = new Set(MATRIX_SEED.map((s) => `${s.language}|${s.platform}|${s.matrixLabel}`.toLowerCase()));
  let removed = 0;
  // v1.4 FIX-05：清理已废弃的旧 seed 行（旧 Tipsy Barbie / LetStar.Indonesia / LIKEU.vn / 旧 @AVipoison 标签），可收敛
  for (const row of existing) {
    const k = `${row.language}|${row.platform}|${row.matrix_label}`.toLowerCase();
    if (seedKeys.has(k)) continue;
    await env.DB.prepare(`DELETE FROM account_matrix_slots WHERE id = ? AND owner_id = ?`).bind(row.id, ownerId).run();
    byKey.delete(k);
    removed += 1;
  }
  let inserted = 0;
  let updated = 0;
  for (const seat of MATRIX_SEED) {
    const k = `${seat.language}|${seat.platform}|${seat.matrixLabel}`.toLowerCase();
    const row = byKey.get(k);
    if (!row) {
      await env.DB.prepare(
        `INSERT INTO account_matrix_slots (id, owner_id, language, platform, matrix_label, account_id, account_key, clips_per_drama, state, screenshot_red, account_label, account_status, review_note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'UNBOUND', ?, NULL, NULL, NULL, ?, ?)`
      )
        .bind(newIdSafe('seat'), ownerId, seat.language, seat.platform, seat.matrixLabel, seat.accountKey, seat.clipsPerDrama, seat.screenshotRed ? 1 : 0, ts, ts)
        .run();
      inserted += 1;
    } else if (row.account_key !== seat.accountKey || Number(row.clips_per_drama) !== seat.clipsPerDrama || Number(row.screenshot_red || 0) !== (seat.screenshotRed ? 1 : 0)) {
      await env.DB.prepare(
        `UPDATE account_matrix_slots SET account_key = ?, clips_per_drama = ?, screenshot_red = ?, updated_at = ? WHERE id = ? AND owner_id = ?`
      )
        .bind(seat.accountKey, seat.clipsPerDrama, seat.screenshotRed ? 1 : 0, ts, row.id, ownerId)
        .run();
      updated += 1;
    }
  }
  return { inserted, updated, removed, seats: MATRIX_SEED.length };
}

type SeatRow = any;

type MatrixAccount = {
  accountKey: string;
  platform: string;
  labels: string[];
  languages: Set<string>;
  clipsPerDrama: number;
  screenshotRed: boolean;
  aliases: string[];
};

function buildMatrixAccounts(seats: MatrixSeatSeed[]): MatrixAccount[] {
  const map = new Map<string, MatrixAccount>();
  for (const seat of seats) {
    let acc = map.get(seat.accountKey);
    if (!acc) {
      acc = {
        accountKey: seat.accountKey,
        platform: seat.platform,
        labels: [],
        languages: new Set<string>(),
        clipsPerDrama: seat.clipsPerDrama,
        screenshotRed: false,
        aliases: [],
      };
      map.set(seat.accountKey, acc);
    }
    if (!acc.labels.includes(seat.matrixLabel)) acc.labels.push(seat.matrixLabel);
    acc.languages.add(seat.language);
    if (seat.screenshotRed) acc.screenshotRed = true;
    for (const a of seat.aliases || []) if (!acc.aliases.includes(a)) acc.aliases.push(a);
  }
  return [...map.values()];
}

function candidateScore(account: any, acc: MatrixAccount): { score: number; reason: string } {
  const accountNames = [account.label, account.target_name, account.target_id].filter(Boolean);
  const labelsLower = acc.labels.map(rawLower);
  const labelsNorm = acc.labels.map(norm);
  const keyNorm = norm(acc.accountKey.split(':').slice(1).join(''));
  const keyRaw = acc.accountKey.split(':').slice(1).join('').toLowerCase();
  let best = { score: 0, reason: '' };
  for (const name of accountNames) {
    const rl = rawLower(name);
    const n = norm(name);
    // v1.4 FIX-05：rawLower 精确匹配优先（LIKEUes / LIKEU_es / LIKEU.es 归一化后同为 likeues，不能用 norm 决定归属）
    if (labelsLower.includes(rl) || (rl && keyRaw === rl)) return { score: 100, reason: 'exact' };
    if (labelsNorm.includes(n) || (keyNorm && keyNorm === n)) {
      best = { score: 95, reason: 'normalized-exact' };
    } else if (best.score < 90 && n && labelsNorm.some((l) => l.length >= 4 && (n.includes(l) || l.includes(n)))) {
      best = { score: 90, reason: 'name-contains' };
    } else if (best.score < 85) {
      for (const alias of acc.aliases) {
        const an = norm(alias);
        if (an && n.includes(an)) best = { score: 85, reason: `alias:${alias}` };
      }
    }
  }
  return best;
}

export async function computeReconcile(env: any, ownerId: string): Promise<any> {
  await seedMatrix(env, ownerId);
  const seatRows: SeatRow[] = (await env.DB.prepare(`SELECT * FROM account_matrix_slots WHERE owner_id = ?`).bind(ownerId).all<any>()).results || [];
  const accounts = (await env.DB.prepare(`SELECT * FROM accounts WHERE owner_id = ? AND enabled = 1`).bind(ownerId).all<any>()).results || [];

  const bySeatKey = new Map<string, SeatRow>();
  for (const row of seatRows) bySeatKey.set(`${row.language}|${row.platform}|${row.matrix_label}`.toLowerCase(), row);
  const seeds: MatrixSeatSeed[] = MATRIX_SEED.map((s) => ({ ...s }));
  const matrixAccounts = buildMatrixAccounts(seeds);

  // Online accounts with parsed languages
  const online = accounts.map((a: any) => ({
    row: a,
    id: String(a.id),
    platform: String(a.platform || ''),
    label: String(a.label || ''),
    targetName: String(a.target_name || ''),
    status: String(a.status || 'UNKNOWN'),
    languages: parseLanguages(a),
  })).filter((a: any) => MATRIX_LANGUAGES.some((l) => a.languages.includes(l)) || ['x', 'instagram', 'facebook', 'youtube', 'tiktok'].includes(a.platform));

  // assignment: onlineAccountId -> {accountKey, confidence, reason}
  const assigned = new Map<string, { accountKey: string; confidence: number; reason: string }>();
  const assignedKeys = new Set<string>();

  const eligible = (account: any, acc: MatrixAccount) => {
    if (account.platform !== acc.platform) return false;
    for (const l of account.languages) if (acc.languages.has(l)) return true;
    return false;
  };

  // Pass 0: user-confirmed mappings from Phase 0 reconciliation
  for (const account of online) {
    const confirmedKey = CONFIRMED_MAPPINGS[account.id];
    if (!confirmedKey || assignedKeys.has(confirmedKey)) continue;
    const acc = matrixAccounts.find((m) => m.accountKey === confirmedKey);
    if (!acc || acc.platform !== account.platform) continue;
    assigned.set(account.id, { accountKey: confirmedKey, confidence: 100, reason: 'user-confirmed' });
    assignedKeys.add(confirmedKey);
  }

  // Pass 1: name-based scores
  const proposals: Array<{ accountId: string; accountKey: string; score: number; reason: string }> = [];
  for (const account of online) {
    for (const acc of matrixAccounts) {
      if (!eligible(account, acc)) continue;
      const { score, reason } = candidateScore(account.row, acc);
      if (score >= 85) proposals.push({ accountId: account.id, accountKey: acc.accountKey, score, reason });
    }
  }
  proposals.sort((a, b) => b.score - a.score || a.accountId.localeCompare(b.accountId) || a.accountKey.localeCompare(b.accountKey));
  for (const p of proposals) {
    if (assigned.has(p.accountId)) continue;
    if (assignedKeys.has(p.accountKey)) continue;
    assigned.set(p.accountId, { accountKey: p.accountKey, confidence: p.score, reason: p.reason });
    assignedKeys.add(p.accountKey);
  }

  // Pass 2: single remaining candidate for the same platform + language (non-red preferred)
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const account of online) {
      if (assigned.has(account.id)) continue;
      const candidates = matrixAccounts.filter((acc) => {
        if (assignedKeys.has(acc.accountKey)) return false;
        if (account.platform !== acc.platform) return false;
        for (const l of account.languages) if (acc.languages.has(l)) return true;
        return false;
      });
      if (candidates.length === 0) continue;
      const nonRed = candidates.filter((c) => !c.screenshotRed);
      let pick: MatrixAccount | null = null;
      let reason = '';
      let score = 0;
      if (candidates.length === 1) {
        pick = candidates[0];
        score = 70;
        reason = 'single-remaining-candidate';
      } else if (nonRed.length === 1) {
        pick = nonRed[0];
        score = 60;
        reason = 'remaining-non-red-candidate';
      }
      if (!pick) continue;
      assigned.set(account.id, { accountKey: pick.accountKey, confidence: score, reason });
      assignedKeys.add(pick.accountKey);
      progressed = true;
    }
  }

  const accountById = new Map(online.map((a: any) => [a.id, a]));
  const accountByKey = new Map<string, any>();
  for (const [accountId, info] of assigned.entries()) {
    accountByKey.set(info.accountKey, { ...accountById.get(accountId), confidence: info.confidence, reason: info.reason });
  }

  // Build per-seat rows and persisted updates
  const ts = nowIso();
  const seatsOut: any[] = [];
  for (const row of seatRows) {
    const seed = bySeatKey.get(`${row.language}|${row.platform}|${row.matrix_label}`.toLowerCase());
    const acc = accountByKey.get(row.account_key);
    let state = 'UNBOUND';
    let note = '';
    if (acc) {
      const accountLangs = acc.languages;
      const matrixLangs = new Set(matrixAccounts.find((m) => m.accountKey === row.account_key)?.languages || []);
      const extraLangs = accountLangs.filter((l: string) => !matrixLangs.has(l));
      const missingLangs = [...matrixLangs].filter((l) => !accountLangs.includes(l));
      if (acc.status === 'CHECK_FAILED') {
        state = 'CHECK_FAILED';
        note = `检测失败：${acc.row.last_error || '未知原因'}`;
      } else if (acc.platform === 'facebook' && !isValidFacebookPageRow(acc.row)) {
        state = 'CHECK_FAILED';
        note = `Facebook 目标不是合法公共主页（type=${acc.row.target_type || ''} id=${acc.row.target_id || ''}），需重新绑定公共主页`;
      } else if (acc.confidence < 90) {
        state = 'PENDING_REVIEW';
        note = `映射待确认（${acc.label || acc.targetName}，置信度 ${acc.confidence}，${acc.reason}）`;
      } else {
        // 已绑定且映射确认即视为 ACTIVE；账号实时在线状态单独记录在 account_status
        state = 'ACTIVE';
        if (acc.status !== 'ONLINE') {
          note = `账号当前 ${acc.status}（Agent 未运行，Phase 0 已停用自启）`;
        }
      }
      if (extraLangs.length) note = `${note ? note + '；' : ''}线上语种多于矩阵：${extraLangs.join(',')}`;
      if (missingLangs.length) note = `${note ? note + '；' : ''}线上缺少矩阵语种：${missingLangs.join(',')}`;
      if (Number(row.screenshot_red || 0) === 1) note = `${note ? note + '；' : ''}截图标红（已纳入矩阵，建议复检）`;
    } else if (seed && seed.screenshotRed) {
      note = '截图标红，线上未绑定';
    } else {
      note = '线上未绑定';
    }
    seatsOut.push({
      id: row.id,
      language: row.language,
      platform: row.platform,
      matrixLabel: row.matrix_label,
      accountKey: row.account_key,
      clipsPerDrama: Number(row.clips_per_drama) || 2,
      screenshotRed: Number(row.screenshot_red || 0) === 1,
      state,
      accountId: acc ? acc.id : null,
      accountLabel: acc ? acc.label || acc.targetName || '' : null,
      accountStatus: acc ? acc.status : null,
      confidence: acc ? acc.confidence : null,
      note,
    });
    await env.DB.prepare(
      `UPDATE account_matrix_slots SET account_id = ?, state = ?, account_label = ?, account_status = ?, review_note = ?, updated_at = ? WHERE id = ? AND owner_id = ?`
    )
      .bind(acc ? acc.id : null, state, acc ? acc.label || acc.targetName || '' : null, acc ? acc.status : null, note || null, ts, row.id, ownerId)
      .run();
  }

  // Sort seats by language order then platform order
  const langOrder = MATRIX_LANGUAGES;
  const platformOrder = ['x', 'instagram', 'facebook', 'youtube', 'tiktok'];
  seatsOut.sort((a, b) => langOrder.indexOf(a.language) - langOrder.indexOf(b.language) || platformOrder.indexOf(a.platform) - platformOrder.indexOf(b.platform) || a.matrixLabel.localeCompare(b.matrixLabel));

  const uniqueKeys = new Set(seatRows.map((r) => r.account_key));
  const states: Record<string, number> = { ACTIVE: 0, CHECK_FAILED: 0, UNBOUND: 0, PENDING_REVIEW: 0 };
  for (const s of seatsOut) states[s.state] = (states[s.state] || 0) + 1;

  const byLanguage: Record<string, number> = {};
  for (const s of seatsOut) byLanguage[s.language] = (byLanguage[s.language] || 0) + 1;

  const checkFailedMap = new Map<string, any>();
  for (const s of seatsOut) {
    if (s.state !== 'CHECK_FAILED' || !s.accountId) continue;
    let item = checkFailedMap.get(s.accountId);
    if (!item) {
      const acc = accountById.get(s.accountId);
      item = {
        accountId: s.accountId,
        platform: s.platform,
        accountLabel: s.accountLabel,
        status: 'CHECK_FAILED',
        lastError: acc?.row?.last_error || '',
        languages: acc?.languages || [],
        seats: [],
      };
      checkFailedMap.set(s.accountId, item);
    }
    item.seats.push({ language: s.language, matrixLabel: s.matrixLabel });
  }
  const checkFailed = [...checkFailedMap.values()];

  const redAccounts = seatsOut.filter((s) => s.screenshotRed).map((s) => ({
    language: s.language,
    platform: s.platform,
    matrixLabel: s.matrixLabel,
    state: s.state,
    accountId: s.accountId,
    accountLabel: s.accountLabel,
  }));
  const missing = seatsOut.filter((s) => !s.accountId).map((s) => ({ language: s.language, platform: s.platform, matrixLabel: s.matrixLabel, screenshotRed: s.screenshotRed }));
  const missingByLanguage: Record<string, number> = {};
  for (const m of missing) missingByLanguage[m.language] = (missingByLanguage[m.language] || 0) + 1;
  const pendingReview = seatsOut.filter((s) => s.state === 'PENDING_REVIEW').map((s) => ({
    language: s.language,
    platform: s.platform,
    matrixLabel: s.matrixLabel,
    accountId: s.accountId,
    accountLabel: s.accountLabel,
    confidence: s.confidence,
    note: s.note,
  }));
  const unmappedOnline = online.filter((a: any) => !assigned.has(a.id)).map((a: any) => ({
    accountId: a.id,
    platform: a.platform,
    label: a.label,
    targetName: a.targetName,
    languages: a.languages,
    status: a.status,
  }));
  const extraLanguages = seatsOut.filter((s) => s.accountId && /语种多于矩阵/.test(s.note)).map((s) => ({
    language: s.language,
    platform: s.platform,
    matrixLabel: s.matrixLabel,
    accountId: s.accountId,
    accountLabel: s.accountLabel,
    note: s.note,
  }));

  const onlineCount = online.length;
  const onlineActive = online.filter((a: any) => a.status === 'ONLINE').length;
  const onlineFailed = online.filter((a: any) => a.status === 'CHECK_FAILED').length;

  return {
    generatedAt: ts,
    matrix: {
      seats: seatRows.length,
      uniqueAccounts: uniqueKeys.size,
      byLanguage,
      redCount: redAccounts.length,
      clipsPerDramaRule: { normalAndFacebook: 2, sharedX: 1 },
    },
    online: { total: onlineCount, online: onlineActive, checkFailed: onlineFailed },
    states,
    byLanguageSeats: seatsOut,
    checkFailed,
    redAccounts,
    missing,
    missingByLanguage,
    pendingReview,
    unmappedOnline,
    extraLanguages,
  };
}

export async function getMatrixView(env: any, ownerId: string): Promise<any> {
  await seedMatrix(env, ownerId);
  const rows = (await env.DB.prepare(
    `SELECT s.*, a.target_type AS a_target_type, a.target_id AS a_target_id, a.target_name AS a_target_name,
            a.status AS a_account_status, a.label AS a_account_label, a.languages_json AS a_languages_json
     FROM account_matrix_slots s LEFT JOIN accounts a ON a.id = s.account_id
     WHERE s.owner_id = ? ORDER BY s.language, s.platform, s.matrix_label`
  ).bind(ownerId).all<any>()).results || [];
  const states: Record<string, number> = { ACTIVE: 0, CHECK_FAILED: 0, UNBOUND: 0, PENDING_REVIEW: 0 };
  const byLanguage: Record<string, number> = {};
  for (const r of rows) {
    states[r.state] = (states[r.state] || 0) + 1;
    byLanguage[r.language] = (byLanguage[r.language] || 0) + 1;
  }
  return {
    matrix: { seats: rows.length, uniqueAccounts: new Set(rows.map((r) => r.account_key)).size, byLanguage },
    states,
    slots: rows.map((r) => ({
      id: r.id,
      language: r.language,
      platform: r.platform,
      matrixLabel: r.matrix_label,
      accountKey: r.account_key,
      clipsPerDrama: Number(r.clips_per_drama) || 2,
      screenshotRed: Number(r.screenshot_red || 0) === 1,
      state: r.state,
      accountId: r.account_id,
      accountLabel: r.account_label || r.a_account_label || null,
      accountStatus: r.a_account_status || r.account_status,
      targetType: r.a_target_type || '',
      targetId: r.a_target_id || '',
      targetName: r.a_target_name || '',
      fbTargetValid: r.platform === 'facebook' && r.account_id ? isValidFacebookPageRow({ target_type: r.a_target_type, target_id: r.a_target_id }) : null,
      reviewNote: r.review_note,
      updatedAt: r.updated_at,
    })),
  };
}

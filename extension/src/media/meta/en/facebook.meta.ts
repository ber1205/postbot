/**
 * Facebook 登录态检测与可发布身份枚举（自包含）
 * - 只使用可见登录表单与导航壳判断登录态
 * - 打开账号切换菜单，枚举个人主页（type=account）与可管理的公共主页（type=page）
 */
export async function facebookMeta(ctx: any): Promise<any> {
  // v1.4 FIX-04 版本标记（构建产物可检索）：严格主页 ID / 拒绝 me 与 photo / 菜单范围扫描
  const v14Markers = ['FB_META_2210_NO_ME_PHOTO', 'FB_META_2210_PAGE_ID_STRICT', 'FB_META_2210_MENU_SCOPE'];
  const logs: string[] = [`markers=${v14Markers.join(',')}`];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const visible = (el: Element | null) => {
    if (!el) return false;
    const r = (el as HTMLElement).getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const visibleInput = (selector: string) =>
    Array.from(document.querySelectorAll(selector)).some((el) => visible(el));
  const appRoot = () =>
    document.querySelector(
      '[aria-label="Your profile"], [aria-label="你的个人主页"], div[role="navigation"], div[role="feed"], div[role="main"]'
    ) as HTMLElement | null;
  const loginForm = () =>
    location.pathname.includes('/login') ||
    visibleInput('input[name="email"]') ||
    visibleInput('input[name="pass"]') ||
    visibleInput('input[type="password"]') ||
    Boolean(document.querySelector('#login_form, [data-testid="royal_login_form"]')) ||
    /登录|登錄|log in|sign up|注册|註冊/i.test(document.title || '');

  const RESERVED_PATHS = new Set([
    'login', 'login.php', 'logout', 'logout.php', 'settings', 'friends', 'messages',
    'notifications', 'watch', 'marketplace', 'groups', 'gaming', 'video', 'reels',
    'pages', 'bookmarks', 'memories', 'events', 'stories', 'feed', 'home.php',
    'photo.php', 'photos', 'about', 'help', 'privacy', 'policies', 'ads', 'business',
    'share', 'sharer', 'share.php', 'dialog', 'plugins', 'search', 'hashtag', 'profile.php',
    'people', 'places', 'saved', 'offers', 'fundraisers', 'live', 'p', 'permalink.php',
    'story.php', 'checkpoint', 'recover', 'r.php', 'reg', 'signup', 'mobile', 'lite',
    // R2：过滤导航/跳转/消息类链接，避免把 "l.php"（Messenger 跳转）等误当成公共主页 ID
    'l.php', 'l', 'm', 'wap', 'messenger', 'messenger_ads', 'inbox', 'home', 'create',
    'profile', 'account', 'accounts', 'jobs', 'weather', 'recent', 'feeds', 'filters',
    'nearby', 'campus', 'games', 'find-friends', 'page', 'pages', 'p', 'r', 'rsrc.php',
    'ajax', 'connect', 'bootloader.php', 'q', 'c', 's', 'e', 'a', 'b', 'tm',
    // v1.4 FIX-04：me / photo / reel 不是公共主页唯一 ID，必须拒绝（避免 target_id=me/photo）
    'me', 'photo', 'reel',
  ]);

  /** 从 href 解析可发布身份 id：profile.php?id=123 保留完整形式，其余取第一段路径 */
  const idFromHref = (href: string): string => {
    try {
      const u = new URL(href, location.origin);
      if (!/(^|\.)facebook\.com$/i.test(u.hostname)) return '';
      if (u.pathname === '/profile.php') {
        const id = u.searchParams.get('id') || '';
        return /^\d+$/.test(id) ? `profile.php?id=${id}` : '';
      }
      const seg = u.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
      // v1.4 FIX-04：/pages/<名称>/<数字ID> 或 /pages/<slug> 也视为公共主页链接
      if (seg[0] && seg[0].toLowerCase() === 'pages') {
        const last = seg[seg.length - 1] || '';
        if (/^\d{5,}$/.test(last)) return last;
        const slug = seg[1] || '';
        if (seg.length >= 2 && /^[A-Za-z0-9._-]{2,80}$/.test(slug) && !RESERVED_PATHS.has(slug.toLowerCase())) return slug;
        return '';
      }
      if (seg.length !== 1) return '';
      const first = seg[0];
      const low = first.toLowerCase();
      if (!first || RESERVED_PATHS.has(low)) return '';
      if (low.endsWith('.php')) return '';
      if (!/^[A-Za-z0-9._-]{2,80}$/.test(first)) return '';
      return first;
    } catch {
      return '';
    }
  };

  const nameOfAnchor = (a: HTMLAnchorElement): string => {
    const img = a.querySelector('img[alt]') as HTMLImageElement | null;
    const raw = (img?.alt || a.getAttribute('aria-label') || a.textContent || '').trim();
    return raw.replace(/\s+/g, ' ').slice(0, 80);
  };

  try {
    logs.push(`url=${location.href}`);
    for (let i = 0; i < 20; i += 1) {
      if (loginForm()) {
        return { status: 'NEEDS_LOGIN', logs, errorMessage: '检测到 Facebook 登录表单' };
      }
      if (appRoot()) break;
      await sleep(500);
    }

    if (!appRoot()) {
      return {
        status: 'INCONCLUSIVE',
        logs,
        errorCode: 'E_CHECK_INCONCLUSIVE',
        errorMessage: '页面未出现 Facebook 导航壳，可能仍在加载',
      };
    }

    const profileBtn = document.querySelector(
      '[aria-label="Your profile"], [aria-label="你的个人主页"], [aria-label="您的个人主页"]'
    ) as HTMLElement | null;
    const avatar = (
      profileBtn?.querySelector('img') ||
      document.querySelector('div[role="navigation"] img[alt]')
    ) as HTMLImageElement | null;
    const displayName = (avatar?.alt || '').trim().slice(0, 80);

    const targets: Array<{ type: string; id?: string; name: string; avatar?: string }> = [];
    const seen = new Set<string>();
    const addTarget = (t: { type: string; id?: string; name: string; avatar?: string }) => {
      const id = (t.id || '').trim();
      const name = (t.name || '').trim();
      const key = `${t.type}:${id || name.toLowerCase()}`;
      if (!id && !name) return;
      if (seen.has(key)) return;
      seen.add(key);
      targets.push({ ...t, id: id || undefined, name: name || id || 'Facebook 身份' });
    };

    // 个人主页始终作为可选项
    addTarget({ type: 'account', name: displayName || 'Facebook 个人主页', avatar: avatar?.src });

    // v1.4 FIX-04：若当前已处于公共主页视角（顶栏含 "<主页名>的时间线" 链接），直接解析主页 slug 并尝试补全数字 ID
    try {
      const pageLink = document.querySelector(
        'a[aria-label$="的时间线"], a[aria-label$="Timeline"], a[aria-label$="timeline"]'
      ) as HTMLAnchorElement | null;
      const pageSlug = idFromHref(pageLink?.href || '');
      if (pageSlug && !RESERVED_PATHS.has(pageSlug.toLowerCase())) {
        let pageId = pageSlug;
        try {
          const html = await (await fetch(`${location.origin}/${encodeURIComponent(pageSlug)}`, { credentials: 'include' })).text();
          const m =
            html.match(/PAGE_MESSAGING_MAILBOX_ID\\?":\\?"(\d{6,})/) ||
            html.match(/\\?"pageID\\?":\\?"(\d{6,})/) ||
            html.match(/\\?"page_id\\?":\\?"(\d{6,})/);
          if (m) pageId = m[1];
        } catch {
          // 保留 slug 作为合法主页标识
        }
        addTarget({ type: 'page', id: pageId, name: displayName || pageSlug, avatar: avatar?.src });
        logs.push(`currentPage=${pageSlug}->${pageId}`);
      }
    } catch (error: any) {
      logs.push(`currentPageErr=${String(error?.message || error)}`);
    }

    /** 打开身份切换菜单并扫描公共主页条目 */
    try {
      const clickable = (profileBtn?.closest('[role="button"], a') || profileBtn) as HTMLElement | null;
      if (clickable && visible(clickable)) {
        clickable.click();
        await sleep(1500);
      }
      const scopeNodes = Array.from(
        document.querySelectorAll(
          '[role="menu"] a[href], [role="dialog"] a[href], [aria-label*="profile" i] a[href], [aria-label*="账号"] a[href], [aria-label*="账户"] a[href], [data-pagelet*="Profile"] a[href], [data-pagelet*="Account"] a[href], [aria-label*="Profiles" i] a[href], [aria-label*="主页" i] a[href]'
        )
      ) as HTMLAnchorElement[];
      // v1.4 FIX-04：菜单打不开时不再回退到“全页所有带头像链接”（实测会把 Reel/导航链接误判为主页），
      // 仅信任作用域明确的菜单/对话框链接；当前主页已由上方 currentPage 解析补充
      const anchors = scopeNodes;
      for (const a of anchors) {
        if (!visible(a)) continue;
        const href = a.getAttribute('href') || '';
        const id = idFromHref(href);
        if (!id) continue;
        // v1.4 FIX-04：再次硬过滤保留值，避免把 me/photo 写入 page 目标
        if (RESERVED_PATHS.has(id.toLowerCase())) continue;
        const name = nameOfAnchor(a);
        if (!name) continue;
        // 当前个人主页链接（名称与头像一致或位于个人主页区域）不重复加为 page
        if (displayName && name.toLowerCase() === displayName.toLowerCase()) {
          addTarget({ type: 'account', id, name: displayName, avatar: avatar?.src });
          continue;
        }
        const containerText = (a.parentElement?.parentElement?.textContent || '').toLowerCase();
        const looksPage =
          /(page|主页|專頁|专页|粉丝页)/i.test(containerText) ||
          Boolean(a.querySelector('img[alt]')) ||
          /^[A-Za-z0-9._-]+$/.test(id);
        if (!looksPage) continue;
        const img = a.querySelector('img') as HTMLImageElement | null;
        addTarget({ type: 'page', id, name, avatar: img?.src || undefined });
      }
      // 关闭菜单，避免遮挡后续操作
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      (document.body as HTMLElement | null)?.click();
      await sleep(300);
    } catch (error: any) {
      logs.push(`switcher=${String(error?.message || error)}`);
    }

    // 去重排序：account 在前，page 在后
    targets.sort((a, b) => (a.type === 'account' ? -1 : 0) - (b.type === 'account' ? -1 : 0));
    const limited = targets.slice(0, 20);
    logs.push(`targets=${limited.map((t) => `${t.type}:${t.name}${t.id ? `(${t.id})` : ''}`).join(',')}`);

    return {
      status: 'ONLINE',
      displayName: displayName || limited[0]?.name || 'Facebook 账号',
      targets: limited,
      logs,
    };
  } catch (error: any) {
    return {
      status: 'INCONCLUSIVE',
      logs,
      errorCode: 'E_META_ERROR',
      errorMessage: String(error?.message || error),
    };
  }
}

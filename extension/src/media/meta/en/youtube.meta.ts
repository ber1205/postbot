/**
 * YouTube 登录态检测（自包含）
 * 使用确定性信号：登录域/登录表单/Studio 应用壳/YouTube 账号菜单中的当前频道。
 * 支持同一 Google 账号下存在多个品牌频道、但个人账号“没有频道”的情况。
 */
export async function youtubeMeta(ctx: any): Promise<any> {
  const logs: string[] = [];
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
      'ytcp-app, ytcp-navigation-drawer, ytcp-account-section, #channel-name, ytcp-upload-dialog'
    ) as HTMLElement | null;
  const loginForm = () =>
    visibleInput('input[type="password"]') ||
    visibleInput('input[type="email"]') ||
    location.pathname.includes('/signin');
  const hasAvatar = () =>
    Boolean(document.querySelector('ytd-topbar-menu-button-renderer #avatar-btn, #avatar-btn'));
  // 当前激活账号/频道信息：YouTube 首页（www.youtube.com）同样会渲染该菜单头部
  const readActiveHeader = () => {
    const root = document.querySelector('ytd-active-account-header-renderer');
    const scope: ParentNode = root || document;
    const name = (scope.querySelector('#account-name')?.textContent || '').trim();
    const handle = (scope.querySelector('#channel-handle')?.textContent || '').trim();
    const text = (root?.textContent || '').replace(/\s+/g, ' ').trim();
    return { name, handle, text };
  };
  const listUsableChannels = () =>
    Array.from(document.querySelectorAll('ytd-account-item-renderer'))
      .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
      .filter((text) => text && !/没有频道|No channel/i.test(text))
      .slice(0, 20);
  const signInVisible = () =>
    Array.from(
      document.querySelectorAll(
        'a[href*="accounts.google.com"], ytd-button-renderer, tp-yt-paper-button, button'
      )
    ).some((el) => visible(el) && /^(sign in|登录|登入)$/i.test((el.textContent || '').trim()));

  const host = location.hostname.toLowerCase();
  const isStudio = host === 'studio.youtube.com';
  const isYouTubeWeb = /(^|\.)youtube\.com$/.test(host) && !isStudio;
  const noChannelText = /创建频道|建立频道|Create a channel|Start a channel/i;

  try {
    logs.push(`url=${location.href}`);
    for (let i = 0; i < 20; i += 1) {
      if (location.hostname.includes('accounts.google.com')) {
        return {
          status: 'NEEDS_LOGIN',
          logs,
          errorMessage: '需要登录 YouTube：请登录 Google 账号并选择已开通 YouTube 频道的账号/品牌频道',
        };
      }
      if (loginForm()) {
        return { status: 'NEEDS_LOGIN', logs, errorMessage: '检测到登录表单' };
      }
      // 只有 Studio 才代表可直接发布的频道环境；www.youtube.com 首页仅用于判定当前频道
      if (isStudio) {
        if (appRoot()) break;
      } else if (isYouTubeWeb) {
        const header = readActiveHeader();
        // 已切到具体品牌频道（有 @handle）→ 返回 ONLINE 并提示执行器跳转 Studio 复核
        if (header.handle && header.handle.startsWith('@')) {
          const name = header.name || header.handle;
          logs.push(`activeChannel=${name} handle=${header.handle}`);
          return {
            status: 'ONLINE',
            needsStudio: true,
            displayName: name,
            targets: [{ type: 'channel', id: header.handle, name }],
            logs,
          };
        }
        const signedIn = hasAvatar() || Boolean(header.name);
        if (signedIn && (i >= 3 || document.readyState === 'complete')) {
          const channels = listUsableChannels();
          const textHit = noChannelText.test((document.body?.innerText || '').slice(0, 5000));
          const activeNoChannel = /没有频道|No channel/i.test(header.text);
          if (activeNoChannel || textHit || !header.handle) {
            const countText = channels.length ? `（当前 Google 账号下检测到 ${channels.length} 个可用频道）` : '';
            return {
              status: 'NEEDS_LOGIN',
              logs,
              errorCode: 'E_NO_CHANNEL',
              errorMessage:
                `已登录 Google，但当前选中的是“没有频道”的个人账号。请点击右上角头像，切换到要绑定的 YouTube 品牌频道${countText}；切换后会自动进入 YouTube Studio 完成识别`,
              channels,
            };
          }
        }
        if (i >= 6 && document.readyState === 'complete' && !hasAvatar()) {
          if (signInVisible()) {
            return { status: 'NEEDS_LOGIN', logs, errorMessage: '页面出现登录入口，账号未登录' };
          }
          return {
            status: 'NEEDS_LOGIN',
            logs,
            errorMessage: `未登录或未进入 YouTube Studio（当前页面 ${location.host}）`,
          };
        }
      }
      await sleep(500);
    }

    const root = isStudio ? appRoot() : null;
    if (!root) {
      if (isYouTubeWeb) {
        const header = readActiveHeader();
        if (header.handle && header.handle.startsWith('@')) {
          const name = header.name || header.handle;
          return {
            status: 'ONLINE',
            needsStudio: true,
            displayName: name,
            targets: [{ type: 'channel', id: header.handle, name }],
            logs,
          };
        }
        return {
          status: 'NEEDS_LOGIN',
          logs,
          errorMessage: `未登录：Studio 被重定向到 ${location.host}`,
        };
      }
      return {
        status: 'INCONCLUSIVE',
        logs,
        errorCode: 'E_CHECK_INCONCLUSIVE',
        errorMessage: '页面未出现 Studio 应用壳，可能仍在加载或被拦截',
      };
    }

    const nameEl = document.querySelector(
      '#channel-name, ytcp-account-section #channel-name, #entity-name'
    );
    let displayName = (nameEl?.textContent || '').trim();
    if (!displayName) {
      const title = (document.title || '').replace(/\s*-\s*YouTube Studio.*$/i, '').trim();
      if (title && title.toLowerCase() !== 'youtube studio') displayName = title;
    }
    const avatarImg = document.querySelector('ytcp-account-section img, #avatar img') as
      | HTMLImageElement
      | null;
    const channelLink = document.querySelector('a[href*="/channel/"]') as HTMLAnchorElement | null;
    const match = channelLink?.href?.match(/\/channel\/([\w-]+)/);

    logs.push(`displayName=${displayName || '(empty)'}`);
    return {
      status: 'ONLINE',
      displayName: displayName || 'YouTube 账号',
      targets: [
        {
          type: 'channel',
          id: match?.[1],
          name: displayName || 'YouTube 频道',
          avatar: avatarImg?.src,
        },
      ],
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

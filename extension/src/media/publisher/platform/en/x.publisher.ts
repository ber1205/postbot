/**
 * X / Twitter 发布器。
 *
 * 注意：该函数会被 chrome.scripting.executeScript 序列化后注入页面，
 * 因此必须完全自包含，不能引用模块外部变量。
 */
export async function xPublish(ctx: any): Promise<any> {
  const logs: string[] = [];
  const log = (message: string) => {
    logs.push(`${new Date().toISOString()} ${message}`);
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const result = (status: string, extra: Record<string, any> = {}) => ({
    ok: status === 'SUCCESS',
    status,
    logs,
    ...extra,
  });

  const selectors = ctx.selectors?.selectors || {};
  const texts = ctx.selectors?.texts || {};
  const limits = ctx.selectors?.limits || {};
  const maxVideoBytes = Number(limits.maxVideoBytes) || 512 * 1024 * 1024;
  const maxTextLength = Number(limits.maxTextLength) || 280;

  const visible = (el: Element | null): boolean => {
    if (!el) return false;
    const rect = (el as HTMLElement).getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const query = (selectorKey: string, anyVisibility = false): HTMLElement | null => {
    const selector = selectors[selectorKey];
    if (!selector) return null;
    try {
      const nodes = Array.from(document.querySelectorAll(selector));
      if (anyVisibility) return (nodes[0] as HTMLElement) || null;
      return (nodes.find((node) => visible(node)) as HTMLElement) || null;
    } catch {
      return null;
    }
  };

  const waitFor = async (
    getter: () => HTMLElement | null,
    timeoutMs: number,
    label: string
  ): Promise<HTMLElement> => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const el = getter();
      if (el) return el;
      await sleep(400);
    }
    throw Object.assign(new Error(`E_SELECTOR:${label}`), { code: 'E_SELECTOR' });
  };

  const buttonByText = (candidates: string[]): HTMLElement | null => {
    const nodes = Array.from(
      document.querySelectorAll('button, [role="button"]')
    ) as HTMLElement[];
    return (
      nodes.find((el) => {
        if (!visible(el)) return false;
        const text = (el.textContent || '').trim().toLowerCase();
        return candidates.some((candidate) => text === candidate.toLowerCase());
      }) ||
      nodes.find((el) => {
        if (!visible(el)) return false;
        const text = (el.textContent || '').trim().toLowerCase();
        return candidates.some((candidate) => text.includes(candidate.toLowerCase()));
      }) ||
      null
    );
  };

  const click = async (el: HTMLElement | null, label: string): Promise<void> => {
    if (!el) throw Object.assign(new Error(`E_SELECTOR:${label}`), { code: 'E_SELECTOR' });
    el.scrollIntoView({ block: 'center' });
    el.click();
    await sleep(600);
  };

  const fillEditable = async (el: HTMLElement, value: string): Promise<void> => {
    el.focus();
    if (el.isContentEditable) {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      selection?.removeAllRanges();
      selection?.addRange(range);
      try {
        document.execCommand('insertText', false, value);
      } catch {
        // ignore
      }
      if ((el.textContent || '').trim() !== value.trim()) {
        el.textContent = value;
        el.dispatchEvent(
          new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' })
        );
      }
    } else if ('value' in el) {
      (el as HTMLInputElement).value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(300);
    log(`已填写文案，长度 ${value.length}`);
  };

  const currentHandle = (): string => {
    const profileLink = document.querySelector(
      selectors.profileLink || "a[data-testid='AppTabBar_Profile_Link']"
    ) as HTMLAnchorElement | null;
    const fromHref = profileLink?.getAttribute('href')?.replace(/^\//, '').split('/')[0] || '';
    if (fromHref) return fromHref.replace(/^@/, '').toLowerCase();
    const switcher = document.querySelector(
      selectors.accountSwitcher || "[data-testid='SideNav_AccountSwitcher_Button']"
    );
    const match = (switcher?.textContent || '').match(/@([A-Za-z0-9_]{1,15})/);
    return match ? match[1].toLowerCase() : '';
  };

  const detectBlocking = (): { status: string; code: string; message: string } | null => {
    const path = location.pathname || '';
    if (location.hostname.includes('x.com') && (path.startsWith('/login') || path.includes('/i/flow/login'))) {
      return { status: 'NEEDS_LOGIN', code: 'E_ACCOUNT_OFFLINE', message: 'X 未登录' };
    }
    const loginInput = query('loginForm');
    if (loginInput) {
      return { status: 'NEEDS_LOGIN', code: 'E_ACCOUNT_OFFLINE', message: 'X 登录表单可见，未登录' };
    }
    const bodyText = (document.body?.innerText || '').toLowerCase();
    if (
      bodyText.includes('verify your identity') ||
      bodyText.includes('需要验证') ||
      bodyText.includes('unusual login activity') ||
      bodyText.includes('确认你的身份')
    ) {
      return { status: 'NEEDS_MANUAL', code: 'E_CAPTCHA', message: 'X 要求人工验证身份' };
    }
    if (bodyText.includes('something went wrong') && bodyText.includes('try again')) {
      return { status: 'NEEDS_MANUAL', code: 'E_PLATFORM_ERROR', message: 'X 页面提示错误，请人工处理' };
    }
    return null;
  };

  try {
    log(`开始执行 X 发布，任务 ${ctx.jobId || ctx.id || ''}`);
    await sleep(1500);

    const blocking = detectBlocking();
    if (blocking) {
      return result(blocking.status, { errorCode: blocking.code, errorMessage: blocking.message });
    }

    const expectedHandle = String(
      ctx.expectedIdentity?.handle || ctx.expectedIdentity?.targetId || ''
    )
      .replace(/^@/, '')
      .toLowerCase();
    if (expectedHandle) {
      const actual = currentHandle();
      if (!actual) {
        log('未能读取当前 X 账号 handle，跳过身份强校验');
      } else if (actual !== expectedHandle) {
        return result('NEEDS_MANUAL', {
          errorCode: 'E_IDENTITY_MISMATCH',
          errorMessage: `当前 X 账号 @${actual} 与目标 @${expectedHandle} 不一致`,
        });
      } else {
        log(`身份校验通过：@${actual}`);
      }
    }

    // 若当前不在发帖页，跳转到 compose 页
    if (!location.pathname.startsWith('/compose/post')) {
      const target = ctx.selectors?.urls?.publish || 'https://x.com/compose/post';
      log(`导航到发帖页：${target}`);
      location.href = target;
      await sleep(3000);
    }

    const textarea = await waitFor(() => query('tweetTextarea'), 45000, 'tweetTextarea');

    const xText = String((ctx.options as any)?.xText || '').trim();
    const rawText = xText || [ctx.title, ctx.description].filter(Boolean).join('\n\n').trim();
    const tags = Array.isArray(ctx.options?.tags) ? ctx.options.tags : [];
    const tagText = tags
      .map((tag: string) => `#${String(tag).replace(/^#/, '').trim()}`)
      .filter((t: string) => t.length > 1)
      .join(' ');
    let fullText = [rawText, tagText].filter(Boolean).join('\n\n').trim();
    if (fullText.length > maxTextLength) {
      fullText = xText && !tagText ? (xText.length > maxTextLength ? xText.slice(0, maxTextLength) : xText) : fullText.slice(0, maxTextLength);
    }
    if (fullText) await fillEditable(textarea, fullText);

    log('定位 X 视频文件输入框');
    const fileInput = await waitFor(() => query('fileInput', true), 20000, 'fileInput') as HTMLInputElement;

    log('开始拉取本地视频');
    const ext = (globalThis as any).chrome;
    let blob: Blob;
    if (ext?.runtime?.connect) {
      // 通过扩展后台代取视频（不受页面 CSP/混合内容影响，统一走云端 https 中转地址）
      blob = await new Promise<Blob>((resolve, reject) => {
        const port = ext.runtime.connect({ name: 'streamx-media' });
        const parts: Uint8Array[] = [];
        let total = 0;
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            port.disconnect();
          } catch {
            /* ignore */
          }
          fn();
        };
        const timer = setTimeout(
          () =>
            finish(() =>
              reject(Object.assign(new Error('E_MEDIA_TIMEOUT'), { code: 'E_MEDIA_TIMEOUT' }))
            ),
          300000
        );
        port.onMessage.addListener((msg: any) => {
          if (settled || !msg) return;
          if (msg.type === 'CHUNK') {
            const bin = atob(msg.data);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
            parts.push(arr);
            total += arr.length;
          } else if (msg.type === 'DONE') {
            finish(() => {
              const out = new Uint8Array(total);
              let off = 0;
              for (const p of parts) {
                out.set(p, off);
                off += p.length;
              }
              resolve(new Blob([out], { type: 'video/mp4' }));
            });
          } else if (msg.type === 'ERROR') {
            finish(() =>
              reject(
                Object.assign(new Error(msg.message || 'E_VIDEO_FETCH'), { code: 'E_VIDEO_FETCH' })
              )
            );
          }
        });
        port.onDisconnect.addListener(() =>
          finish(() =>
            reject(Object.assign(new Error('E_VIDEO_FETCH:PORT_CLOSED'), { code: 'E_VIDEO_FETCH' }))
          )
        );
        port.postMessage({ type: 'FETCH', url: ctx.videoUrl, timeoutMs: 300000, retries: 1 });
      });
    } else {
      const response = await fetch(ctx.videoUrl);
      if (!response.ok) {
        throw Object.assign(new Error(`E_VIDEO_FETCH:${response.status}`), { code: 'E_VIDEO_FETCH' });
      }
      blob = await response.blob();
    }
    if (blob.size > maxVideoBytes) {
      return result('FAILED', {
        errorCode: 'E_FILE_TOO_LARGE',
        errorMessage: `视频大小 ${(blob.size / 1024 / 1024).toFixed(1)}MB 超过 X 允许的 512MB`,
      });
    }
    const fileName = ctx.content?.filename || ctx.fileName || `${ctx.title || 'video'}.mp4`;
    const mime = ctx.content?.mime || ctx.mediaType || blob.type || 'video/mp4';
    const videoFile = new File([blob], fileName, { type: mime });
    log(`视频已获取，大小 ${(videoFile.size / 1024 / 1024).toFixed(1)} MB`);

    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(videoFile);
    try {
      fileInput.files = dataTransfer.files;
    } catch {
      Object.defineProperty(fileInput, 'files', { value: dataTransfer.files, configurable: true });
    }
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    log('已提交视频到 X 上传队列');

    // 等待视频上传/处理完成：以附件区域出现 Ready/就绪 且 无 Processing/上传中 为准；
    // 不能用“页面无 progressbar”判断——X 页面常驻倒计时/装饰进度环，会误判为一直上传中
    const uploadStart = Date.now();
    const uploadTimeout = Math.min(Number(ctx.timeoutMs) || 15 * 60 * 1000, 15 * 60 * 1000);
    let uploaded = false;
    let lastUploadState = '';
    while (Date.now() - uploadStart < uploadTimeout) {
      const tweetBtn = (query('tweetButton') || query('tweetButtonInline')) as HTMLButtonElement | null;
      const attachText =
        (document.querySelector("[data-testid='attachments']") as HTMLElement | null)?.innerText || '';
      const bodyText = document.body?.innerText || '';
      const ready = /Ready|Uploaded|就绪|上传完成|已完成/i.test(attachText || bodyText);
      const processing = /Processing|Uploading|正在处理|正在上传|上传中/i.test(attachText || bodyText);
      const state = `${ready ? 'ready' : 'wait'}|${processing ? 'processing' : 'idle'}|${
        tweetBtn ? (tweetBtn.disabled ? 'disabled' : 'enabled') : 'none'
      }`;
      if (state !== lastUploadState) {
        lastUploadState = state;
        log(`上传状态：${state}`);
      }
      if (ready && !processing && tweetBtn && !tweetBtn.disabled) {
        uploaded = true;
        break;
      }
      await sleep(1500);
    }
    if (!uploaded) {
      return result('NEEDS_MANUAL', {
        errorCode: 'E_UPLOAD_TIMEOUT',
        errorMessage: '等待 X 视频上传超时，请人工检查页面',
      });
    }
    log('视频上传完成，准备提交');

    const autoPublish = ctx.options?.autoPublish !== false;
    if (!autoPublish) {
      return result('SUCCESS', {
        resultUrl: location.href,
        message: '已填写并上传视频但未提交，请在页面确认',
      });
    }

    const tweetBtn =
      query('tweetButton') ||
      query('tweetButtonInline') ||
      buttonByText(texts.post || ['Post', '发帖']);
    await click(tweetBtn, 'tweetButton');
    log('已点击发帖');
    await sleep(4000);

    // 验证发布成功：toast / 页面跳转 / 发帖框关闭
    const verifyStart = Date.now();
    let succeeded = false;
    let errorMessage = '';
    while (Date.now() - verifyStart < 30000) {
      const toast = query('toast');
      const toastText = (toast?.textContent || '').toLowerCase();
      if (
        ['your post was sent', '已发送', '已发布', 'view'].some((keyword) =>
          toastText.includes(keyword.toLowerCase())
        )
      ) {
        succeeded = true;
        break;
      }
      const textareaEl = query('tweetTextarea');
      if (!textareaEl && !location.pathname.startsWith('/compose/post')) {
        succeeded = true;
        break;
      }
      if (location.pathname.startsWith('/home') || /\/status\/\d+/.test(location.pathname)) {
        succeeded = true;
        break;
      }
      const bodyText = (document.body?.innerText || '').toLowerCase();
      if (
        bodyText.includes('daily limit') ||
        bodyText.includes('超出了每日') ||
        bodyText.includes("something went wrong")
      ) {
        errorMessage = 'X 返回限制或错误提示';
        break;
      }
      await sleep(800);
    }

    if (succeeded) {
      log('已验证发帖成功');
      return result('SUCCESS', { resultUrl: location.href, message: 'X 发帖成功' });
    }
    if (errorMessage) {
      return result('FAILED', { errorCode: 'E_PLATFORM_ERROR', errorMessage });
    }
    return result('UNVERIFIED', {
      resultUrl: location.href,
      message: '已点击发帖但未能确认结果，请人工核对，勿自动重发',
    });
  } catch (error: any) {
    log(`执行失败：${error?.message || error}`);
    const code = error?.code || 'E_PUBLISHER';
    return result(code === 'E_SELECTOR' ? 'NEEDS_MANUAL' : 'FAILED', {
      errorCode: code,
      errorMessage: String(error?.message || error),
    });
  }
}

/** 发布后回读：在 X 主页/时间线确认刚发布的帖子真实存在（正文匹配），回读一致才算成功 */
export async function xVerify(ctx: any): Promise<any> {
  const logs: string[] = [];
  const log = (m: string) => logs.push(`${new Date().toISOString()} ${m}`);
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const out = (status: string, extra: Record<string, any> = {}) => ({ status, logs, ...extra });
  const norm = (s: any) => String(s || '').replace(/\s+/g, '');
  const rawText = String(ctx?.options?.xText || ctx?.title || ctx?.description || '');
  const needles = [norm(rawText).slice(0, 12), norm(ctx?.title).slice(0, 12)].filter((s) => s.length >= 4);
  try {
    log(`开始回读 X 时间线：${location.href}`);
    const start = Date.now();
    let sawTimeline = false;
    while (Date.now() < start + 45000) {
      if (/\/i\/flow\/login|\/login/i.test(location.pathname) || document.querySelector('input[name="text"][autocomplete="username"]')) {
        log('回读时发现登录页/会话失效');
        return out('NEEDS_LOGIN', { errorCode: 'E_ACCOUNT_OFFLINE', errorMessage: 'X 未登录或会话已失效，无法回读确认' });
      }
      const articles = Array.from(document.querySelectorAll('article[data-testid="tweet"], article')) as HTMLElement[];
      if (articles.length) sawTimeline = true;
      for (const el of articles) {
        const text = norm(el.innerText);
        if (!text || !needles.some((n) => text.includes(n))) continue;
        const link = el.querySelector('a[href*="/status/"]') as HTMLAnchorElement | null;
        const url = link ? new URL(link.getAttribute('href') || '', location.origin).href.split('?')[0] : location.href.split('?')[0];
        log(`回读匹配到已发布帖子：${url}`);
        return out('SUCCESS', { resultUrl: url, message: '发布成功，回读确认 X 时间线已出现该帖子' });
      }
      await sleep(1200);
    }
    if (sawTimeline) {
      return out('NEEDS_MANUAL', {
        errorCode: 'E_READBACK_MISMATCH',
        errorMessage: 'X 回读未在时间线找到匹配帖子，未确认发布成功，请人工核对（素材未清理）',
        message: '回读未匹配',
      });
    }
    return out('UNVERIFIED', {
      errorCode: 'E_READBACK_UNCONFIRMED',
      errorMessage: 'X 回读页面未加载出时间线，请人工核对',
      message: '回读页面未就绪',
    });
  } catch (error: any) {
    return out('UNVERIFIED', {
      errorCode: 'E_READBACK_ERROR',
      errorMessage: `X 回读异常：${String(error?.message || error).slice(0, 160)}`,
    });
  }
}

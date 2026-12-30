/**
 * Facebook 发布器（自包含，供 executeScript 注入）
 * 入口为 facebook.com 首页；若绑定目标是公共主页，执行器会直接打开该主页，
 * 发布器先校验页面身份，再使用主页身份发布。
 * 成功判定必须出现明确成功文案，否则返回 UNVERIFIED 并保留页面供人工核对。
 */
export async function facebookPublish(ctx: any): Promise<any> {
  const logs: string[] = [];
  const log = (m: string) => logs.push(`${new Date().toISOString()} ${m}`);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const out = (status: string, extra: Record<string, any> = {}) => ({
    ok: status === 'SUCCESS',
    status,
    logs,
    ...extra,
  });
  const sel = ctx.selectors?.selectors || {};
  const texts = ctx.selectors?.texts || {};

  const visible = (el: Element | null) => {
    if (!el) return false;
    const r = (el as HTMLElement).getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  /** 定位创建帖子弹窗（避免误命中页面通知/评论区的 contenteditable 与文件输入） */
  const composerDialog = (): HTMLElement | null => {
    const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]')) as HTMLElement[];
    return (
      dialogs.find((d) => {
        if (!visible(d)) return false;
        const hasEditor = !!d.querySelector("div[contenteditable='true'][role='textbox'], div[contenteditable='true']");
        return hasEditor || /创建帖子|Create post/i.test(d.innerText || '');
      }) ||
      dialogs.find((d) => visible(d)) ||
      null
    );
  };
  const query = (key: string): HTMLElement | null => {
    const s = sel[key];
    if (!s) return null;
    try {
      const list = Array.from(document.querySelectorAll(s));
      const dialog = key === 'textbox' || key === 'post' ? composerDialog() : null;
      if (dialog) {
        const inDialog = list.filter((el) => dialog.contains(el) && visible(el));
        if (inDialog.length) return inDialog[0] as HTMLElement;
      }
      if (key === 'textbox' || key === 'post') return null;
      return (list.find((el) => visible(el)) as HTMLElement) || null;
    } catch {
      return null;
    }
  };
  const anyFileInput = (): HTMLInputElement | null => {
    const selector = sel.fileInput || 'input[type=file]';
    try {
      const all = Array.from(document.querySelectorAll("input[type='file']")) as HTMLInputElement[];
      const dialog = composerDialog();
      const inDialog = dialog ? all.filter((el) => dialog.contains(el)) : [];
      const dlVideo = inDialog.find((el) => /video|mp4/i.test(el.accept || ''));
      if (dlVideo) return dlVideo;
      if (inDialog.length) return inDialog[0];
      const list = Array.from(document.querySelectorAll(selector)) as HTMLInputElement[];
      return list.find((el) => /video|mp4/i.test(el.accept || '')) || list[0] || all[0] || null;
    } catch {
      return null;
    }
  };
  const waitFor = async <T,>(getter: () => T | null, ms: number, label: string): Promise<T> => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      const el = getter();
      if (el) return el;
      await sleep(500);
    }
    throw Object.assign(new Error(`E_SELECTOR:${label}`), { code: 'E_SELECTOR' });
  };
  const byText = (candidates: string[], root?: HTMLElement | null) => {
    const scope: ParentNode = root || document;
    const nodes = Array.from(
      scope.querySelectorAll('div[role="button"], button, [role="button"]')
    ) as HTMLElement[];
    // 图标按钮（如「照片/视频」）文字为空，需要同时匹配 aria-label
    const hayOf = (el: HTMLElement) =>
      `${(el.textContent || '').trim()} ${(el.getAttribute('aria-label') || '').trim()}`.trim().toLowerCase();
    return (
      nodes.find(
        (el) => visible(el) && candidates.some((t) => hayOf(el) === t.toLowerCase())
      ) ||
      nodes.find(
        (el) => visible(el) && candidates.some((t) => hayOf(el).includes(t.toLowerCase()))
      ) ||
      null
    );
  };
  const click = async (el: HTMLElement | null, label: string) => {
    if (!el) throw Object.assign(new Error(`E_SELECTOR:${label}`), { code: 'E_SELECTOR' });
    el.scrollIntoView({ block: 'center' });
    const inner = el.tagName !== 'BUTTON' ? (el.querySelector('button') as HTMLElement | null) : null;
    (inner || el).click();
    await sleep(1000);
  };
  const readFilled = (el: HTMLElement): string => {
    const raw = 'value' in el
      ? String((el as HTMLInputElement).value || '')
      : String((el as HTMLElement).innerText || el.textContent || '');
    return raw.replace(/\u00a0/g, ' ').trim();
  };
  const fill = async (el: HTMLElement, value: string): Promise<string> => {
    const expected = String(value || '');
    let actual = '';
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      el.focus();
      if ((el as HTMLElement).isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        let cdpInserted = false;
        try {
          const ext = (globalThis as any).chrome;
          if (ext?.runtime?.sendMessage) {
            const res: any = await new Promise((resolve) => {
              const timer = setTimeout(() => resolve({ ok: false, error: 'cdp-timeout' }), 8000);
              try {
                ext.runtime.sendMessage({ type: 'STREAMX_CDP_INSERT_TEXT', text: expected }, (resp: any) => {
                  clearTimeout(timer);
                  resolve(resp || { ok: false, error: 'cdp-empty' });
                });
              } catch (error: any) {
                clearTimeout(timer);
                resolve({ ok: false, error: String(error?.message || error) });
              }
            });
            cdpInserted = Boolean(res?.ok);
            log(`CDP Input.insertText：${cdpInserted ? '成功' : `失败(${String(res?.error || '').slice(0, 80)})`}`);
          }
        } catch {
          /* fall back */
        }
        if (!cdpInserted) {
          try {
            document.execCommand('insertText', false, expected);
          } catch {
            /* ignore */
          }
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: expected }));
        }
      } else if ('value' in el) {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, expected);
        else (el as HTMLInputElement).value = expected;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: expected }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(500);
      actual = readFilled(el);
      log(`正文写入第 ${attempt} 次：实际 ${actual.length} / 预期 ${expected.length}`);
      if (!expected || (actual.length >= Math.floor(expected.length * 0.95) && actual.includes(expected.slice(0, 24)))) break;
    }
    return actual;
  };
  const fetchViaBackground = (url: string): Promise<Blob> => {
    const ext = (globalThis as any).chrome;
    return new Promise<Blob>((resolve, reject) => {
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
        () => finish(() => reject(Object.assign(new Error('E_MEDIA_TIMEOUT'), { code: 'E_MEDIA_TIMEOUT' }))),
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
          finish(() => reject(Object.assign(new Error(msg.message || 'E_VIDEO_FETCH'), { code: 'E_VIDEO_FETCH' })));
        }
      });
      port.onDisconnect.addListener(() =>
        finish(() => reject(Object.assign(new Error('E_VIDEO_FETCH:PORT_CLOSED'), { code: 'E_VIDEO_FETCH' })))
      );
      port.postMessage({ type: 'FETCH', url, timeoutMs: 300000, retries: 1 });
    });
  };
  const toFile = async (url: string, name: string, type: string) => {
    let lastError: any = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 300000);
      try {
        let blob: Blob;
        const ext = (globalThis as any).chrome;
        if (ext?.runtime?.connect) {
          // 通过扩展后台代取视频，避免 Facebook 页面 CSP/混合内容阻止本地媒体请求
          blob = await fetchViaBackground(url);
        } else {
          const res = await fetch(url, { signal: controller.signal });
          if (!res.ok) throw Object.assign(new Error(`E_VIDEO_FETCH:${res.status}`), { code: 'E_VIDEO_FETCH' });
          blob = await res.blob();
        }
        clearTimeout(timer);
        return new File([blob], name, { type: blob.type || type });
      } catch (error: any) {
        clearTimeout(timer);
        lastError = error?.name === 'AbortError' ? Object.assign(new Error('E_MEDIA_TIMEOUT'), { code: 'E_MEDIA_TIMEOUT' }) : error;
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 800));
      }
    }
    throw lastError;
  };
  const assign = (input: HTMLInputElement, file: File) => {
    const dt = new DataTransfer();
    dt.items.add(file);
    try {
      input.files = dt.files;
    } catch {
      Object.defineProperty(input, 'files', { value: dt.files, configurable: true });
    }
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };

  /** 收集页面提示文本（toast / aria-live 区域） */
  const toastTexts = (): string[] => {
    const s = sel.toast || "div[role='alert'], div[aria-live='polite']";
    try {
      return Array.from(document.querySelectorAll(s))
        .filter((el) => visible(el))
        .map((el) => ((el as HTMLElement).innerText || el.textContent || '').trim())
        .filter((t) => t && t.length <= 300);
    } catch {
      return [];
    }
  };
  const SUCCESS_RE =
    /(your post is now live|post (is )?(now )?published|published|发布成功|已发布|帖子已发布|โพสต์แล้ว|เผยแพร่แล้ว)/i;
  const PROGRESS_RE =
    /(发布中|正在发布|上传中|正在上传|处理中|publishing|uploading|processing|\d+%|being uploaded)/i;
  const ERROR_RE =
    /(couldn'?t|could not|unable to|failed|something went wrong|出错|失败|无法|ไม่สำเร็จ)/i;

  /** 是否存在上传/发布进度提示 */
  const hasProgress = (): boolean => {
    try {
      const bars = Array.from(
        document.querySelectorAll("[role='progressbar'], progress, [aria-valuenow]")
      );
      if (bars.some((el) => visible(el))) return true;
    } catch {
      /* ignore */
    }
    return toastTexts().some((t) => PROGRESS_RE.test(t));
  };
  const findPost = (): HTMLElement | null =>
    query('post') || byText(texts.post || ['Post', '发布'], composerDialog());
  const isDisabled = (el: HTMLElement | null): boolean => {
    if (!el) return true;
    if (el.getAttribute('aria-disabled') === 'true') return true;
    if ((el as HTMLButtonElement).disabled === true) return true;
    if (el.hasAttribute('disabled')) return true;
    return false;
  };
  const isCreatePage = () => location.pathname.includes('/post/create');

  try {
    log(`Facebook 发布开始 ${ctx.jobId}`);
    await sleep(1500);

    if (location.pathname.includes('/login') || query('login')) {
      return out('NEEDS_LOGIN', { errorCode: 'E_ACCOUNT_OFFLINE', errorMessage: 'Facebook 未登录' });
    }

    // P3：公共主页目标身份校验（执行器应已打开该主页地址）
    const target = ctx.target || {};
    const targetType = String(target.type || '').toLowerCase();
    const targetId = String(target.id || '').trim();
    const targetName = String(target.name || '').trim();
    if (targetType === 'page' && targetId) {
      log(`目标公共主页：${targetName || '(未命名)'} (${targetId})`);
      let matched = false;
      let lastHay = '';
      const start = Date.now();
      while (Date.now() - start < 20000) {
        const title = document.title || '';
        const og = (document.querySelector('meta[property="og:title"]') as HTMLMetaElement | null)?.content || '';
        const headings = Array.from(document.querySelectorAll('h1, h2, [role="heading"]'))
          .slice(0, 10)
          .map((el) => (el.textContent || '').trim())
          .join(' ');
        const hay = `${title} ${og} ${headings} ${location.href}`;
        lastHay = `${title} | ${location.href}`;
        const urlHit = location.href.includes(targetId);
        const nameHit = !!targetName && hay.includes(targetName);
        if (urlHit || nameHit) {
          matched = true;
          break;
        }
        await sleep(500);
      }
      if (!matched) {
        log(`页面身份不匹配：${lastHay.slice(0, 160)}`);
        return out('NEEDS_MANUAL', {
          errorCode: 'E_TARGET_MISMATCH',
          errorMessage: `未能确认当前页面为公共主页 ${targetName || targetId}（${lastHay.slice(0, 100)}）`,
          resultUrl: location.href,
        });
      }
      log(`已确认目标主页身份：${location.href}`);
    }

    // 打开主页的「创建帖子」弹窗（点“照片/视频”容易命中评论框附件，改用文字入口）
    let input = anyFileInput();
    if (!input) {
      const existingDialog = composerDialog();
      const hasEditor = !!existingDialog?.querySelector("div[contenteditable='true']");
      if (!hasEditor) {
        const triggers = [
          '分享新鲜事',
          '分享想法...',
          '分享想法',
          "What's on your mind",
          'Create post',
          '创建帖子',
          ...(texts.photoVideo || ['Photo/video', 'Photo/Video', '照片/视频']),
        ];
        const trigger = byText(triggers);
        if (trigger) {
          await click(trigger, 'composer');
          log('已打开创建帖子弹窗');
          await sleep(1800);
        } else {
          log('未找到创建帖入口按钮，等待页面已有编辑区');
        }
      }
      input = await waitFor(anyFileInput, 30000, 'fileInput');
    }

    const video = await toFile(ctx.videoUrl, `${ctx.title || 'video'}.mp4`, 'video/mp4');
    log(`视频已获取 ${(video.size / 1024 / 1024).toFixed(1)} MB`);
    assign(input as HTMLInputElement, video);

    const textbox = await waitFor(() => query('textbox'), 300000, 'textbox');
    log('已进入编辑区（上传可能仍在进行）');
    const text = [ctx.title, ctx.description].filter(Boolean).join('\n').slice(0, 5000);
    const expectedCaption = text.trim();
    let actualCaption = '';
    if (expectedCaption) actualCaption = await fill(textbox, expectedCaption);
    const captionOk =
      !expectedCaption ||
      (actualCaption.length >= Math.floor(expectedCaption.length * 0.95) &&
        actualCaption.includes(expectedCaption.slice(0, 24)));
    log(`分享前 Facebook 文案校验：实际 ${actualCaption.length} / 预期 ${expectedCaption.length}（${captionOk ? '通过' : '不通过'}）`);
    if (!captionOk) {
      return out('NEEDS_MANUAL', {
        errorCode: 'E_CAPTION_NOT_FILLED',
        errorMessage: `Facebook 正文未可靠写入（实际 ${actualCaption.length}/${expectedCaption.length}）：${actualCaption.slice(0, 300)}`,
      });
    }

    if (ctx.coverUrl) {
      log('Facebook 封面由平台自动截取，跳过自定义封面');
    }

    // 等待上传/处理真正完成：发布按钮可用且没有进度提示连续出现
    const uploadDeadline = Date.now() + 10 * 60 * 1000;
    let quiet = 0;
    let ready = false;
    while (Date.now() < uploadDeadline) {
      const btn = findPost();
      const progress = hasProgress();
      if (btn && !isDisabled(btn) && !progress) quiet += 1;
      else quiet = 0;
      if (quiet >= 3) {
        ready = true;
        break;
      }
      await sleep(2000);
    }
    if (!ready) {
      log('警告：未确认视频上传完成，仍尝试点击发布（结果以页面提示为准）');
    } else {
      log('视频上传/处理已完成，准备发布');
    }

    const post = findPost();
    await click(post, 'post');
    log('已点击发布');
    await sleep(800);

    // 发布后等待明确的成功/失败提示（最多 120 秒），不再仅凭 toast 存在判成功
    const resultDeadline = Date.now() + 120000;
    const seen = new Set<string>();
    let leftAt = 0;
    while (Date.now() < resultDeadline) {
      const textsNow = toastTexts();
      for (const t of textsNow) {
        if (!seen.has(t)) {
          seen.add(t);
          log(`页面提示：${t.slice(0, 160)}`);
        }
      }
      const success = textsNow.find((t) => SUCCESS_RE.test(t));
      if (success) {
        const url = isCreatePage() ? '' : location.href;
        log(`检测到发布成功提示：${success.slice(0, 120)}`);
        return out('SUCCESS', { resultUrl: url || undefined, message: '发布成功' });
      }
      const failure = textsNow.find((t) => ERROR_RE.test(t));
      if (failure) {
        return out('FAILED', {
          errorCode: 'E_PLATFORM_ERROR',
          errorMessage: failure.slice(0, 300),
          resultUrl: isCreatePage() ? undefined : location.href,
        });
      }
      if (!isCreatePage()) {
        const snippet = String(ctx.title || '').trim().slice(0, 24);
        if (snippet && (document.body.innerText || '').includes(snippet)) {
          log(`离开发布页且在主页看到刚发布的帖子：${location.href}`);
          return out('SUCCESS', { resultUrl: location.href, message: '发布成功' });
        }
        if (!leftAt) {
          leftAt = Date.now();
          log(`已离开发布页：${location.href}`);
        }
        // 离开发布页后再多等 6 秒看成功提示，仍无明确提示则保持待核对
        if (Date.now() - leftAt > 6000) {
          return out('UNVERIFIED', {
            resultUrl: location.pathname === '/' ? undefined : location.href,
            message: '已离开发布页，但未捕获明确成功提示，请人工确认',
          });
        }
      } else {
        leftAt = 0;
      }
      await sleep(700);
    }
    return out('UNVERIFIED', {
      resultUrl: isCreatePage() ? undefined : location.href,
      message: '已提交发布，但未检测到明确成功提示，请在 Facebook 确认',
    });
  } catch (error: any) {
    log(`执行失败：${error?.message || error}`);
    const code = error?.code || 'E_PUBLISHER';
    return out(code === 'E_SELECTOR' ? 'NEEDS_MANUAL' : 'FAILED', {
      errorCode: code,
      errorMessage: String(error?.message || error),
    });
  }
}

/** 发布后回读：在账号主页/时间线确认刚发布的帖子真实存在（标题匹配），回读一致才算成功 */
/** 发布前基线：记录页面当前帖子链接与文本指纹，发布后按“新增”判断，避免只靠标题文本匹配。 */
export async function facebookSnapshot(_ctx: any): Promise<any> {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const norm = (s: any) => String(s || '').replace(/\s+/g, '');
  const articleLinks = (el: Element) =>
    Array.from(el.querySelectorAll('a[href*="/videos/"], a[href*="/reel/"], a[href*="/posts/"], a[href*="/permalink/"], a[href*="/watch/"]'))
      .map((a) => String((a as HTMLAnchorElement).href || '').split('?')[0])
      .filter(Boolean);
  const pageLinks = () =>
    Array.from(document.querySelectorAll('a[href*="/videos/"], a[href*="/reel/"], a[href*="/posts/"], a[href*="/permalink/"], a[href*="/watch/"]'))
      .map((a) => String((a as HTMLAnchorElement).href || '').split('?')[0])
      .filter(Boolean);
  const tryPublicView = async () => {
    const target = Array.from(document.querySelectorAll('a, button, div[role="button"]')).find((el) => {
      const t = `${(el.textContent || '').trim()} ${el.getAttribute('aria-label') || ''}`;
      return /(访客|公开视图|以访客身份查看|view as visitor|switch to visitor|view as public)/i.test(t);
    }) as HTMLElement | undefined;
    if (!target) return false;
    target.click();
    await sleep(1500);
    return true;
  };
  const read = () => {
    const posts = Array.from(
      document.querySelectorAll(
        'div[role="article"], [data-pagelet*="Timeline"] div[role="article"], [data-pagelet*="Profile"] div[role="article"], [data-pagelet*="Reels"] div[role="article"]'
      )
    ).filter((el) => {
      const r = (el as HTMLElement).getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    return {
      posts,
      links: [...new Set([...posts.flatMap((el) => articleLinks(el)), ...pageLinks()])],
      texts: [...new Set(posts.map((el) => norm((el as HTMLElement).innerText).slice(0, 220)).filter(Boolean))],
    };
  };
  try {
    if (/\/login|checkpoint|recover/i.test(location.pathname) || document.querySelector('input[name="email"], input[name="pass"], #login_form')) {
      return { ok: false, login: true, links: [], texts: [], sawFeed: false, href: location.href, at: new Date().toISOString() };
    }
    await tryPublicView();
    const start = Date.now();
    let snap = read();
    while (Date.now() < start + 20000 && !snap.posts.length && !snap.links.length) {
      window.scrollTo(0, document.body.scrollHeight);
      await sleep(1000);
      snap = read();
    }
    return {
      ok: true,
      login: false,
      links: snap.links,
      postCount: snap.links.length,
      sawFeed: snap.posts.length > 0,
      href: location.href,
      at: new Date().toISOString(),
    };
  } catch (error: any) {
    return { ok: false, links: [], texts: [], sawFeed: false, href: location.href, error: String(error?.message || error).slice(0, 160), at: new Date().toISOString() };
  }
}

export async function facebookVerify(ctx: any): Promise<any> {
  const logs: string[] = [];
  const log = (m: string) => logs.push(`${new Date().toISOString()} ${m}`);
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const out = (status: string, extra: Record<string, any> = {}) => ({ status, logs, ...extra });
  const baselineLinks = ctx?.baseline && ctx.baseline.ok !== false && Array.isArray(ctx.baseline.links)
    ? new Set(ctx.baseline.links.map((u: any) => String(u).split('?')[0]))
    : null;
  const baselinePostCount = Number(ctx?.baseline?.postCount ?? (baselineLinks ? baselineLinks.size : 0)) || 0;
  const expectedCaption = [ctx?.title, ctx?.description].filter(Boolean).join('\n').trim();
  const validateFbCaption = async (url: string): Promise<{ ok: boolean | null; detail: string }> => {
    if (!expectedCaption) return { ok: true, detail: 'no-caption-expected' };
    try {
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) return { ok: null, detail: `fetch-${res.status}` };
      const html = await res.text();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const desc =
        doc.querySelector('meta[property="og:description"]')?.getAttribute('content') ||
        doc.querySelector('meta[name="description"]')?.getAttribute('content') ||
        '';
      const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
      const needle = norm(expectedCaption).slice(0, 30);
      if (!desc) return { ok: null, detail: 'no-og-description' };
      const normalized = norm(desc);
      const htmlNorm = norm(html);
      const inDescription = normalized.includes(needle);
      const inHtml = htmlNorm.includes(needle);
      if (inDescription || inHtml) {
        return { ok: true, detail: `${inDescription ? 'og-description' : 'html-json'} / ${normalized.slice(0, 120)}` };
      }
      return { ok: false, detail: `caption-not-found / ${normalized.slice(0, 120)}` };
    } catch (error: any) {
      return { ok: null, detail: String(error?.message || error).slice(0, 120) };
    }
  };
  try {
    log(`开始回读 Facebook 页面：${location.href}（基线链接数=${baselineLinks ? baselinePostCount : '无'}）`);
    if (!baselineLinks) {
      log('无发布前基线，不能仅靠标题文本证明新增帖子；返回 UNVERIFIED 等待人工确认');
      return out('UNVERIFIED', {
        errorCode: 'E_READBACK_NO_BASELINE',
        errorMessage: '缺少发布前 Reels/帖子列表基线，无法确认新发布链接；请人工核对并确认',
        message: '回读未确认（缺少基线）',
        readbackMode: 'baseline-missing',
        baselineCount: null,
      });
    }
    const pub = Array.from(document.querySelectorAll('a, button, div[role="button"]')).find((el) => {
      const t = `${(el.textContent || '').trim()} ${el.getAttribute('aria-label') || ''}`;
      return /(访客|公开视图|以访客身份查看|view as visitor|switch to visitor|view as public)/i.test(t);
    }) as HTMLElement | undefined;
    if (pub) {
      pub.click();
      await sleep(1500);
      log('已切换 Facebook 公开访客视图');
    }
    const start = Date.now();
    let sawFeed = false;
    let currentCount = 0;
    while (Date.now() < start + 120000) {
      if (/\/login|checkpoint|recover/i.test(location.pathname) || document.querySelector('input[name="email"], input[name="pass"], #login_form')) {
        log('回读时发现登录页/会话失效');
        return out('NEEDS_LOGIN', { errorCode: 'E_ACCOUNT_OFFLINE', errorMessage: 'Facebook 未登录或会话已失效，无法回读确认' });
      }
      const posts = Array.from(
        document.querySelectorAll(
          'div[role="article"], [data-pagelet*="Timeline"] div[role="article"], [data-pagelet*="Profile"] div[role="article"], [data-pagelet*="Reels"] div[role="article"]'
        )
      ).filter((el) => {
        const r = (el as HTMLElement).getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (posts.length) sawFeed = true;
      const allLinks = new Set<string>();
      // 先扫描页面级 Reels/视频网格；后台时间线只有 article 时，网格链接不 inside article。
      const gridLinks = Array.from(
        document.querySelectorAll('a[href*="/videos/"], a[href*="/reel/"], a[href*="/posts/"], a[href*="/permalink/"], a[href*="/watch/"]')
      ).map((a) => String((a as HTMLAnchorElement).href || '').split('?')[0]).filter(Boolean);
      if (gridLinks.length) sawFeed = true;
      for (const u of gridLinks) allLinks.add(u);
      const freshGrid = gridLinks.find((url) => !baselineLinks.has(url));
      if (freshGrid) {
        log(`回读按基线发现新增 Facebook 网格内容：${freshGrid}（当前链接数 ${allLinks.size}，基线 ${baselineLinks.size}）`);
        const captionCheck = await validateFbCaption(freshGrid);
        log(`发布后 Facebook 文案验证：${captionCheck.ok === null ? '不可用' : captionCheck.ok ? '通过' : '不通过'}（${captionCheck.detail}）`);
        if (captionCheck.ok !== true) {
          return out('NEEDS_MANUAL', {
            resultUrl: freshGrid,
            errorCode: 'E_CAPTION_MISSING_AFTER_PUBLISH',
            errorMessage: '回读发现新 Facebook 内容，但成片页面文案与分享前不一致；请人工核对',
            readbackMode: 'baseline+caption',
            baselineCount: baselineLinks.size,
            postCount: allLinks.size,
            captionVerification: captionCheck.detail,
          });
        }
        return out('SUCCESS', {
          resultUrl: freshGrid,
          readbackMode: 'baseline+caption',
          baselineCount: baselineLinks.size,
          postCount: allLinks.size,
          captionVerified: captionCheck.ok === true,
          captionVerification: captionCheck.detail,
          message: '发布成功，回读按基线确认新增 Facebook 内容',
        });
      }
      for (const el of posts) {
        const links = Array.from(
          el.querySelectorAll('a[href*="/videos/"], a[href*="/reel/"], a[href*="/posts/"], a[href*="/permalink/"], a[href*="/watch/"]')
        ).map((a) => String((a as HTMLAnchorElement).href || '').split('?')[0]).filter(Boolean);
        links.forEach((u) => allLinks.add(u));
        const fresh = links.find((url) => !baselineLinks.has(url));
        if (fresh) {
          log(`回读按基线发现新增 Facebook 帖子：${fresh}（当前链接数 ${allLinks.size}，基线 ${baselineLinks.size}）`);
          return out('SUCCESS', {
            resultUrl: fresh,
            readbackMode: 'baseline',
            baselineCount: baselineLinks.size,
            postCount: allLinks.size,
            message: '发布成功，回读按基线确认新增 Facebook 内容',
          });
        }
      }
      currentCount = allLinks.size;
      await sleep(1200);
    }
    if (sawFeed) {
      return out('UNVERIFIED', {
        errorCode: 'E_READBACK_NO_NEW',
        errorMessage: `Facebook 回读在 120 秒内未发现基线之外的新帖（当前链接数 ${currentCount}，基线 ${baselineLinks.size}），无法确认；请人工确认后补记`,
        message: '回读未确认（UNVERIFIED）',
        readbackMode: 'baseline',
        baselineCount: baselineLinks.size,
        postCount: currentCount,
      });
    }
    return out('UNVERIFIED', {
      errorCode: 'E_READBACK_UNCONFIRMED',
      errorMessage: 'Facebook 回读页面未加载出帖子列表，请人工核对',
      message: '回读页面未就绪',
      readbackMode: 'baseline',
      baselineCount: baselineLinks.size,
    });
  } catch (error: any) {
    return out('UNVERIFIED', {
      errorCode: 'E_READBACK_ERROR',
      errorMessage: `Facebook 回读异常：${String(error?.message || error).slice(0, 160)}`,
    });
  }
}

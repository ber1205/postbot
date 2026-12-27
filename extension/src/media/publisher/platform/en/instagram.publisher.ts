/**
 * Instagram 发布器（自包含，供 executeScript 注入）
 * 入口为 instagram.com 首页，走「新建 -> 选择视频 -> 裁剪 -> 编辑 -> 分享」流程。
 */
export async function instagramPublish(ctx: any): Promise<any> {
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
  const query = (key: string): HTMLElement | null => {
    const s = sel[key];
    if (!s) return null;
    try {
      const list = Array.from(document.querySelectorAll(s));
      return (list.find((el) => visible(el)) as HTMLElement) || null;
    } catch {
      return null;
    }
  };
  /** 按文档顺序选择真正支持视频的输入框（不带 video 的图片控件会导致选了视频无反应） */
  const anyFileInput = (): HTMLInputElement | null => {
    const selector = sel.fileInput || 'input[type=file]';
    try {
      const list = Array.from(document.querySelectorAll(selector)) as HTMLInputElement[];
      return list.find((el) => (el.accept || '').includes('video')) || null;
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
  const byText = (candidates: string[]) => {
    const dialog = document.querySelector('[role="dialog"]');
    const all = Array.from(
      document.querySelectorAll('div[role="button"], button, [role="button"], a')
    ) as HTMLElement[];
    const nodes = dialog
      ? [...Array.from(dialog.querySelectorAll('div[role="button"], button, [role="button"], a')) as HTMLElement[], ...all]
      : all;
    const labelOf = (el: HTMLElement) => `${(el.textContent || '').trim()} ${(el.getAttribute('aria-label') || '').trim()}`;
    return (
      nodes.find((el) => {
        if (!visible(el)) return false;
        const text = (el.textContent || '').trim().toLowerCase();
        return candidates.some((t) => text === t.toLowerCase());
      }) ||
      nodes.find((el) => {
        if (!visible(el)) return false;
        const hay = labelOf(el).toLowerCase();
        return candidates.some((t) => hay.includes(t.toLowerCase()));
      }) ||
      null
    );
  };
  const click = async (el: HTMLElement | null, label: string) => {
    if (!el) throw Object.assign(new Error(`E_SELECTOR:${label}`), { code: 'E_SELECTOR' });
    el.scrollIntoView({ block: 'center' });
    el.click();
    await sleep(1000);
  };
  const fill = async (el: HTMLElement, value: string) => {
    el.focus();
    if (el.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      try {
        document.execCommand('insertText', false, value);
      } catch {
        /* ignore */
      }
      if (!(el.textContent || '').includes(value.slice(0, 16))) {
        el.textContent = value;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }));
      }
    } else if ('value' in el) {
      (el as HTMLTextAreaElement).value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(400);
    log(`已填写文案，长度 ${value.length}`);
  };
  /** 页面内直接拉取本机/云端大文件容易受页面 CSP 与网络波动影响，优先由扩展后台代取 */
  const toFile = async (url: string, name: string, type: string): Promise<File> => {
    const ext = (globalThis as any).chrome;
    if (ext?.runtime?.connect) {
      return new Promise<File>((resolve, reject) => {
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
              resolve(new File([out], name, { type }));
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
        port.postMessage({ type: 'FETCH', url, timeoutMs: 300000, retries: 1 });
      });
    }
    const res = await fetch(url);
    if (!res.ok) throw Object.assign(new Error(`E_VIDEO_FETCH:${res.status}`), { code: 'E_VIDEO_FETCH' });
    const blob = await res.blob();
    return new File([blob], name, { type: blob.type || type });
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

  try {
    log(`Instagram 发布开始 ${ctx.jobId}`);
    await sleep(1500);

    if (location.pathname.includes('/accounts/login') || document.querySelector("input[name='username']")) {
      return out('NEEDS_LOGIN', { errorCode: 'E_ACCOUNT_OFFLINE', errorMessage: 'Instagram 未登录' });
    }

    let input = anyFileInput();
    if (!input) {
      // 2026 版中文界面入口：侧栏为图标按钮（aria-label 帖子/新帖子/New post/Create），无文字 Create
      const iconLabels = [
        'New post',
        'Create',
        'Posts',
        '新帖子',
        '帖子',
        '创建',
      ];
      const iconSvg = Array.from(document.querySelectorAll('svg[aria-label]')).find((svg) =>
        iconLabels.includes((svg.getAttribute('aria-label') || '').trim())
      );
      const createBtn =
        (iconSvg?.closest('div[role="button"], a, button') as HTMLElement) ||
        (document.querySelector('a[href="/create/select/"]') as HTMLElement) ||
        byText(texts.create || ['Create', '新建', '创建', '新帖子']);
      if (createBtn) {
        await click(createBtn, 'create');
        log('已打开新建发布弹窗');
      }
      input = await waitFor(anyFileInput, 30000, 'fileInput');
    }

    const video = await toFile(ctx.videoUrl, `${ctx.title || 'video'}.mp4`, 'video/mp4');
    log(`视频已获取 ${(video.size / 1024 / 1024).toFixed(1)} MB`);
    // 拉取视频耗时较长，弹窗可能已重渲染导致旧 input 脱离文档，注入前必须重新获取
    const liveInput = anyFileInput();
    if (liveInput) {
      input = liveInput;
      log(`已确认弹窗内文件输入框（accept=${(liveInput.accept || '*').slice(0, 30)}）`);
    } else {
      log('警告：未找到弹窗内文件输入框，沿用先前定位到的控件');
    }
    assign(input as HTMLInputElement, video);
    log('已注入视频文件，等待进入裁剪/编辑步骤');

    // 上传后流程：可能先弹出 Reels 说明（点确定），再经过 裁剪 -> 编辑 -> 配文（持续点 继续/下一步）
    for (let step = 0; step < 6; step += 1) {
      await sleep(2500);
      if (query('caption')) break;
      // 关闭 Reels 说明弹窗
      const okBtn = byText(['OK', '确定', '好的', '继续']);
      if (okBtn && /确定|OK|好的/i.test(`${okBtn.textContent || ''} ${okBtn.getAttribute('aria-label') || ''}`)) {
        await click(okBtn, 'reelsNoticeOk');
        log('已关闭 Reels 提示弹窗');
        continue;
      }
      const next = byText([...(texts.next || ['Next', '下一步', '继续']), '继续', 'Continue']);
      if (next) {
        await click(next, `next-${step + 1}`);
        log(`已点击下一步/继续 ${step + 1}`);
      }
    }

    const caption = await waitFor(() => query('caption'), 120000, 'caption');
    const text = [ctx.title, ctx.description, ...(ctx.options?.tags || []).map((t: string) => `#${t}`)]
      .filter(Boolean)
      .join('\n')
      .slice(0, 2200);
    if (text) await fill(caption, text);

    const share = byText(texts.share || ['Share', '分享']);
    await click(share, 'share');
    log('已点击分享');
    const deadline = Date.now() + 150000;
    let lastNote = 0;
    const successRe =
      /已分享|分享了\s*Reels|你的\s*Reels\s*已分享|已发布|Your (post|reels?|video) (has been )?shared|Post shared/i;
    let success = false;
    let goneCount = 0;
    while (Date.now() < deadline) {
      const bodyNow = document.body?.innerText || '';
      if (
        successRe.test(bodyNow) ||
        (texts.success || []).some((t: string) => bodyNow.toLowerCase().includes(String(t).toLowerCase()))
      ) {
        success = true;
        log('检测到 Instagram 分享成功提示');
        break;
      }
      if (!document.querySelector('div[role="dialog"]')) {
        goneCount += 1;
        if (goneCount >= 3) {
          success = true;
          log('分享弹窗已关闭，视为发布完成');
          break;
        }
      } else {
        goneCount = 0;
        if (Date.now() - lastNote > 20000) {
          lastNote = Date.now();
          log('等待 Instagram 分享完成提示…');
        }
      }
      await sleep(1200);
    }
    if (success) return out('SUCCESS', { resultUrl: location.href });
    return out('UNVERIFIED', { resultUrl: location.href, message: '已提交，请在 Instagram 主页确认' });
  } catch (error: any) {
    log(`执行失败：${error?.message || error}`);
    const code = error?.code || 'E_PUBLISHER';
    return out(code === 'E_SELECTOR' ? 'NEEDS_MANUAL' : 'FAILED', {
      errorCode: code,
      errorMessage: String(error?.message || error),
    });
  }
}

/** 发布后回读：在 Instagram 主页网格确认刚发布的 Reels/帖子真实存在（文案匹配），回读一致才算成功 */
export async function instagramVerify(ctx: any): Promise<any> {
  const logs: string[] = [];
  const log = (m: string) => logs.push(`${new Date().toISOString()} ${m}`);
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const out = (status: string, extra: Record<string, any> = {}) => ({ status, logs, ...extra });
  const norm = (s: any) => String(s || '').replace(/\s+/g, '');
  const needles = [norm(ctx?.title).slice(0, 12), norm(ctx?.description).slice(0, 12)].filter((s) => s.length >= 4);
  try {
    log(`开始回读 Instagram 主页：${location.href}`);
    const start = Date.now();
    let sawGrid = false;
    while (Date.now() < start + 45000) {
      if (/\/accounts\/login|\/challenge/i.test(location.pathname) || document.querySelector('input[name="username"]')) {
        log('回读时发现登录页/会话失效');
        return out('NEEDS_LOGIN', { errorCode: 'E_ACCOUNT_OFFLINE', errorMessage: 'Instagram 未登录或会话已失效，无法回读确认' });
      }
      const links = Array.from(document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"], a[href*="/reels/"]')) as HTMLAnchorElement[];
      if (links.length) sawGrid = true;
      for (const a of links) {
        const img = a.querySelector('img') as HTMLImageElement | null;
        const text = norm(`${a.innerText || ''} ${img?.alt || ''} ${a.getAttribute('aria-label') || ''}`);
        const parent = a.parentElement;
        const extra = parent ? norm(parent.innerText || '') : '';
        const hay = text + extra;
        if (!hay || !needles.some((n) => hay.includes(n))) continue;
        const url = a.href.split('?')[0];
        log(`回读匹配到已发布内容：${url}`);
        return out('SUCCESS', { resultUrl: url, message: '发布成功，回读确认 Instagram 主页已出现该内容' });
      }
      await sleep(1500);
    }
    if (sawGrid) {
      return out('NEEDS_MANUAL', {
        errorCode: 'E_READBACK_MISMATCH',
        errorMessage: 'Instagram 回读未在主页找到匹配内容，未确认发布成功，请人工核对（素材未清理）',
        message: '回读未匹配',
      });
    }
    return out('UNVERIFIED', {
      errorCode: 'E_READBACK_UNCONFIRMED',
      errorMessage: 'Instagram 回读页面未加载出内容网格，请人工核对',
      message: '回读页面未就绪',
    });
  } catch (error: any) {
    return out('UNVERIFIED', {
      errorCode: 'E_READBACK_ERROR',
      errorMessage: `Instagram 回读异常：${String(error?.message || error).slice(0, 160)}`,
    });
  }
}

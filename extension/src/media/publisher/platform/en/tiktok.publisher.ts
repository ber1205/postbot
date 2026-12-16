/**
 * TikTok Studio 发布器（自包含，供 executeScript 注入）
 * 兼容隐藏/零尺寸的 input[type=file]；发布后必须看到明确结果，否则返回 UNVERIFIED。
 */
export async function tiktokPublish(ctx: any): Promise<any> {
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
  /** 上传控件通常是隐藏的零尺寸 input，不能要求可见性 */
  const findFileInput = (): HTMLInputElement | null => {
    const s = sel.fileInput || 'input[type=file]';
    try {
      const list = Array.from(document.querySelectorAll(s)) as HTMLInputElement[];
      const video = list.find((el) => (el.accept || '').includes('video'));
      if (video) return video;
      const nonImage = list.find((el) => !(el.accept || '').includes('image'));
      return nonImage || list[0] || null;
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
    const nodes = Array.from(
      document.querySelectorAll('button, [role="button"], .TUXButton')
    ) as HTMLElement[];
    return (
      nodes.find(
        (el) =>
          visible(el) &&
          candidates.some((t) => (el.textContent || '').trim().toLowerCase() === t.toLowerCase())
      ) ||
      nodes.find(
        (el) =>
          visible(el) &&
          candidates.some((t) => (el.textContent || '').trim().toLowerCase().includes(t.toLowerCase()))
      ) ||
      null
    );
  };
  const click = async (el: HTMLElement | null, label: string) => {
    if (!el) throw Object.assign(new Error(`E_SELECTOR:${label}`), { code: 'E_SELECTOR' });
    el.scrollIntoView({ block: 'center' });
    el.click();
    await sleep(900);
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
      if ((el.textContent || '').trim() !== value.trim()) {
        el.textContent = value;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }));
      }
    } else if ('value' in el) {
      (el as HTMLInputElement).value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(400);
    log(`已填写文案，长度 ${value.length}`);
  };
  const toFile = async (url: string, name: string, type: string) => {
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

  const toastTexts = (): string[] => {
    const s = sel.toast || "[data-e2e='toast'], .TUXToast, .tux-toast";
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
    /(your video (is|was) (being )?uploaded|video (has been )?(posted|published)|post(ed)? successfully|published|发布成功|已发布|上传成功|โพสต์แล้ว|เผยแพร่แล้ว)/i;
  const PROGRESS_RE = /(uploading|processing|publishing|上传中|正在上传|处理中|发布中|\d+%)/i;
  const ERROR_RE = /(couldn'?t|could not|unable to|failed|error|出错|失败|无法|ไม่สำเร็จ)/i;

  const findAction = (kind: 'post' | 'draft'): HTMLElement | null => {
    if (kind === 'post') return query('post') || byText(texts.post || ['Post', '发布']);
    return query('draft') || byText(texts.draft || ['Save draft', 'Draft', '存草稿', '保存草稿']);
  };
  const isDisabled = (el: HTMLElement | null): boolean => {
    if (!el) return true;
    if (el.getAttribute('aria-disabled') === 'true') return true;
    if ((el as HTMLButtonElement).disabled === true) return true;
    if (el.hasAttribute('disabled')) return true;
    return false;
  };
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

  try {
    log(`TikTok 发布开始 ${ctx.jobId}`);
    await sleep(1500);
    log(`当前页面：${location.pathname}${location.search}`.slice(0, 200));

    if (
      location.pathname.includes('/login') ||
      document.querySelector('input[type="password"]')
    ) {
      return out('NEEDS_LOGIN', { errorCode: 'E_ACCOUNT_OFFLINE', errorMessage: 'TikTok 未登录' });
    }
    if (query('captcha')) {
      return out('NEEDS_MANUAL', { errorCode: 'E_CAPTCHA', errorMessage: '触发 TikTok 验证码' });
    }

    // 等待上传控件或 Studio 页面出现；若被重定向到非 Studio 页面，说明登录态或入口异常
    let input = findFileInput();
    if (!input) {
      const start = Date.now();
      while (Date.now() - start < 15000 && !input) {
        await sleep(500);
        input = findFileInput();
      }
    }
    if (!input) {
      const path = location.pathname;
      if (!path.includes('tiktokstudio')) {
        return out('NEEDS_LOGIN', {
          errorCode: 'E_ACCOUNT_OFFLINE',
          errorMessage: `TikTok Studio 页面被重定向到 ${path}，可能登录态失效`,
          resultUrl: location.href,
        });
      }
      input = await waitFor(findFileInput, 45000, 'fileInput');
    }
    log('已找到上传控件');

    const video = await toFile(ctx.videoUrl, `${ctx.title || 'video'}.mp4`, 'video/mp4');
    log(`视频已获取 ${(video.size / 1024 / 1024).toFixed(1)} MB`);
    assign(input, video);

    const caption = await waitFor(() => query('caption'), 300000, 'caption');
    log('已进入编辑区（上传可能仍在进行）');
    const text = [ctx.title, ctx.description, ...(ctx.options?.tags || []).map((t: string) => `#${t}`)]
      .filter(Boolean)
      .join('\n')
      .slice(0, 2200);
    if (text) await fill(caption, text);

    const action: 'post' | 'draft' = ctx.options?.autoPublish ? 'post' : 'draft';

    // 等待上传完成：操作按钮可用且没有进度提示连续出现
    const uploadDeadline = Date.now() + 10 * 60 * 1000;
    let quiet = 0;
    let ready = false;
    while (Date.now() < uploadDeadline) {
      const btn = findAction(action);
      const progress = hasProgress();
      if (btn && !isDisabled(btn) && !progress) quiet += 1;
      else quiet = 0;
      if (quiet >= 3) {
        ready = true;
        break;
      }
      await sleep(2000);
    }
    if (!ready) log('警告：未确认视频上传完成，仍尝试提交（结果以页面提示为准）');
    else log('视频上传/处理已完成，准备提交');

    const btn = findAction(action);
    await click(btn, action);
    log(action === 'post' ? '已点击发布' : '已点击保存草稿');
    await sleep(800);

    const resultDeadline = Date.now() + 120000;
    const seen = new Set<string>();
    let leftUploadAt = 0;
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
        log(`检测到成功提示：${success.slice(0, 120)}`);
        return out('SUCCESS', { resultUrl: location.href, message: action === 'post' ? '发布成功' : '已保存草稿' });
      }
      const failure = textsNow.find((t) => ERROR_RE.test(t));
      if (failure) {
        return out('FAILED', {
          errorCode: 'E_PLATFORM_ERROR',
          errorMessage: failure.slice(0, 300),
          resultUrl: location.href,
        });
      }
      // 离开上传页（例如跳转到内容管理页）视为已提交，但需等待提示
      const leftUpload = !location.pathname.includes('/upload');
      if (leftUpload) {
        if (!leftUploadAt) {
          leftUploadAt = Date.now();
          log(`已离开上传页：${location.href}`);
        }
        if (Date.now() - leftUploadAt > 6000) {
          return out('UNVERIFIED', {
            resultUrl: location.href,
            message: '已离开发布页，但未捕获明确成功提示，请在 TikTok 内容管理确认',
          });
        }
      } else {
        leftUploadAt = 0;
      }
      await sleep(700);
    }
    return out('UNVERIFIED', {
      resultUrl: location.href,
      message: action === 'post' ? '已提交发布，但未检测到明确成功提示，请在 TikTok 内容管理确认' : '已提交保存草稿，请人工确认',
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

/**
 * Facebook 发布器（自包含，供 executeScript 注入）
 * 入口为 facebook.com 首页，使用当前页面/主页身份的视频发布弹窗。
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
  const anyFileInput = (): HTMLInputElement | null => {
    const selector = sel.fileInput || 'input[type=file]';
    try {
      const list = Array.from(document.querySelectorAll(selector)) as HTMLInputElement[];
      return list.find((el) => (el.accept || '').includes('video')) || list[0] || null;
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
      document.querySelectorAll('div[role="button"], button, [role="button"]')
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
      if (!(el.textContent || '').includes(value.slice(0, 20))) {
        el.textContent = value;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }));
      }
    } else if ('value' in el) {
      (el as HTMLInputElement).value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(400);
    log(`已填写正文，长度 ${value.length}`);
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

  try {
    log(`Facebook 发布开始 ${ctx.jobId}`);
    await sleep(1500);

    if (location.pathname.includes('/login') || query('login')) {
      return out('NEEDS_LOGIN', { errorCode: 'E_ACCOUNT_OFFLINE', errorMessage: 'Facebook 未登录' });
    }

    let input = anyFileInput();
    if (!input) {
      const trigger = byText(texts.photoVideo || ['Photo/video', 'Photo/Video', '照片/视频']);
      await click(trigger, 'photoVideo');
      log('已打开视频发布弹窗');
      input = await waitFor(anyFileInput, 30000, 'fileInput');
    }

    const video = await toFile(ctx.videoUrl, `${ctx.title || 'video'}.mp4`, 'video/mp4');
    log(`视频已获取 ${(video.size / 1024 / 1024).toFixed(1)} MB`);
    assign(input as HTMLInputElement, video);

    const textbox = await waitFor(() => query('textbox'), 300000, 'textbox');
    log('视频处理完成，进入编辑区');
    const text = [ctx.title, ctx.description].filter(Boolean).join('\n').slice(0, 5000);
    if (text) await fill(textbox, text);

    if (ctx.coverUrl) {
      log('Facebook 封面由平台自动截取，跳过自定义封面');
    }

    const post = query('post') || byText(texts.post || ['Post', '发布']);
    await click(post, 'post');
    log('已点击发布');
    await sleep(8000);

    const toast = query('toast');
    if (toast) {
      log(`页面提示：${(toast.textContent || '').slice(0, 120)}`);
      return out('SUCCESS', { resultUrl: location.href });
    }
    return out('UNVERIFIED', { resultUrl: location.href, message: '已提交，请在 Facebook 主页确认' });
  } catch (error: any) {
    log(`执行失败：${error?.message || error}`);
    const code = error?.code || 'E_PUBLISHER';
    return out(code === 'E_SELECTOR' ? 'NEEDS_MANUAL' : 'FAILED', {
      errorCode: code,
      errorMessage: String(error?.message || error),
    });
  }
}

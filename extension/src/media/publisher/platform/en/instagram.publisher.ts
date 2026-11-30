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
      document.querySelectorAll('div[role="button"], button, [role="button"], a')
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
      el.textContent = value;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }));
    } else if ('value' in el) {
      (el as HTMLTextAreaElement).value = value;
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

  try {
    log(`Instagram 发布开始 ${ctx.jobId}`);
    await sleep(1500);

    if (location.pathname.includes('/accounts/login') || document.querySelector("input[name='username']")) {
      return out('NEEDS_LOGIN', { errorCode: 'E_ACCOUNT_OFFLINE', errorMessage: 'Instagram 未登录' });
    }

    let input = anyFileInput();
    if (!input) {
      const createBtn =
        (document.querySelector('svg[aria-label="New post"]')?.closest('div[role="button"]') as HTMLElement) ||
        (document.querySelector('a[href="/create/select/"]') as HTMLElement) ||
        byText(texts.create || ['Create', '新建']);
      if (createBtn) {
        await click(createBtn, 'create');
        log('已打开新建发布弹窗');
        const menuPost = byText(['Post', '帖子']);
        if (menuPost && document.querySelectorAll('input[type=file]').length === 0) {
          await click(menuPost, 'menuPost');
        }
      }
      input = await waitFor(anyFileInput, 30000, 'fileInput');
    }

    const video = await toFile(ctx.videoUrl, `${ctx.title || 'video'}.mp4`, 'video/mp4');
    log(`视频已获取 ${(video.size / 1024 / 1024).toFixed(1)} MB`);
    assign(input as HTMLInputElement, video);

    // 裁剪 -> 编辑，最多点击两次 Next
    for (let step = 0; step < 2; step += 1) {
      await sleep(2500);
      const caption = query('caption');
      if (caption) break;
      const next = byText(texts.next || ['Next', '下一步']);
      if (next) {
        await click(next, `next-${step + 1}`);
        log(`已点击下一步 ${step + 1}`);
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
    await sleep(8000);

    const dialogGone = !document.querySelector('div[role="dialog"]');
    const bodyText = (document.body?.innerText || '').toLowerCase();
    if (dialogGone || (texts.success || []).some((t: string) => bodyText.includes(t.toLowerCase()))) {
      return out('SUCCESS', { resultUrl: location.href });
    }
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

/**
 * TikTok Studio 发布器（自包含，供 executeScript 注入）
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
  const waitFor = async (getter: () => HTMLElement | null, ms: number, label: string) => {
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

  try {
    log(`TikTok 发布开始 ${ctx.jobId}`);
    await sleep(1500);

    if (location.pathname.includes('/login') || document.querySelector('input[type="password"]')) {
      return out('NEEDS_LOGIN', { errorCode: 'E_ACCOUNT_OFFLINE', errorMessage: 'TikTok 未登录' });
    }
    if (query('captcha')) {
      return out('NEEDS_MANUAL', { errorCode: 'E_CAPTCHA', errorMessage: '触发 TikTok 验证码' });
    }

    const input = (await waitFor(
      () => query('fileInput') as HTMLInputElement | null,
      60000,
      'fileInput'
    )) as HTMLInputElement;
    const video = await toFile(ctx.videoUrl, `${ctx.title || 'video'}.mp4`, 'video/mp4');
    log(`视频已获取 ${(video.size / 1024 / 1024).toFixed(1)} MB`);
    assign(input, video);

    const caption = await waitFor(() => query('caption'), 300000, 'caption');
    log('上传完成，进入编辑区');
    const text = [ctx.title, ctx.description, ...(ctx.options?.tags || []).map((t: string) => `#${t}`)]
      .filter(Boolean)
      .join('\n')
      .slice(0, 2200);
    if (text) await fill(caption, text);

    if (ctx.options?.autoPublish) {
      const post = query('post') || byText(texts.post || ['Post', '发布']);
      await click(post, 'post');
      log('已点击发布');
      await sleep(8000);
      const toast = query('toast');
      if (toast) {
        log(`页面提示：${(toast.textContent || '').slice(0, 120)}`);
        return out('SUCCESS', { resultUrl: location.href });
      }
      return out('UNVERIFIED', { resultUrl: location.href, message: '已提交，请在 TikTok 内容管理确认' });
    }

    const draft = query('draft') || byText(texts.draft || ['Save draft', '存草稿']);
    await click(draft, 'draft');
    log('已保存草稿');
    await sleep(3000);
    return out('SUCCESS', { resultUrl: location.href, message: '已保存为草稿' });
  } catch (error: any) {
    log(`执行失败：${error?.message || error}`);
    const code = error?.code || 'E_PUBLISHER';
    return out(code === 'E_SELECTOR' ? 'NEEDS_MANUAL' : 'FAILED', {
      errorCode: code,
      errorMessage: String(error?.message || error),
    });
  }
}

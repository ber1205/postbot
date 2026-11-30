/**
 * YouTube Studio 发布器（Phase 0）
 *
 * 注意：该函数会被 chrome.scripting.executeScript 序列化后注入页面，
 * 因此必须完全自包含，不能引用模块外部变量。
 */
export async function youtubePublish(ctx: any): Promise<any> {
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

  const visible = (el: Element | null): boolean => {
    if (!el) return false;
    const rect = (el as HTMLElement).getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const query = (selectorKey: string): HTMLElement | null => {
    const selector = selectors[selectorKey];
    if (!selector) return null;
    try {
      const nodes = Array.from(document.querySelectorAll(selector));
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
      document.querySelectorAll('button, ytcp-button, tp-yt-paper-button, [role="button"]')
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
    await sleep(800);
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
    log(`已填写字段，长度 ${value.length}`);
  };

  const toFile = async (url: string, fileName: string, fallbackType: string): Promise<File> => {
    const response = await fetch(url);
    if (!response.ok) {
      throw Object.assign(new Error(`E_VIDEO_FETCH:${response.status}`), { code: 'E_VIDEO_FETCH' });
    }
    const blob = await response.blob();
    return new File([blob], fileName, { type: blob.type || fallbackType });
  };

  const assignFile = (input: HTMLInputElement, file: File): void => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    try {
      input.files = dataTransfer.files;
    } catch {
      Object.defineProperty(input, 'files', { value: dataTransfer.files, configurable: true });
    }
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const detectBlocking = (): string | null => {
    const bodyText = (document.body?.innerText || '').toLowerCase();
    if (location.hostname.includes('accounts.google.com')) return 'E_ACCOUNT_OFFLINE';
    if (bodyText.includes('verify it') || bodyText.includes('验证') || bodyText.includes('unusual traffic')) {
      return 'E_CAPTCHA';
    }
    return null;
  };

  try {
    log(`开始执行 YouTube 发布，任务 ${ctx.jobId}`);

    await sleep(1500);
    const blocking = detectBlocking();
    if (blocking === 'E_ACCOUNT_OFFLINE') {
      return result('NEEDS_LOGIN', { errorCode: 'E_ACCOUNT_OFFLINE', errorMessage: 'YouTube 未登录' });
    }
    if (blocking === 'E_CAPTCHA') {
      return result('NEEDS_MANUAL', { errorCode: 'E_CAPTCHA', errorMessage: '需要人工处理验证码' });
    }

    const fileInput = await waitFor(
      () =>
        (Array.from(document.querySelectorAll(selectors.fileInput || 'input[type=file]')) as HTMLElement[])
          .filter((el) => visible(el) || (el as HTMLInputElement).type === 'file')
          .map((el) => el as HTMLInputElement)[0] || null,
      60000,
      'fileInput'
    );

    log('找到文件输入框，开始拉取本地视频');
    const videoFile = await toFile(ctx.videoUrl, `${ctx.title || 'video'}.mp4`, 'video/mp4');
    log(`视频已获取，大小 ${(videoFile.size / 1024 / 1024).toFixed(1)} MB`);
    assignFile(fileInput as HTMLInputElement, videoFile);

    // 等待详情表单出现（标题输入框）
    const titleEl = await waitFor(() => query('title'), 180000, 'title');
    log('详情表单已出现');

    if (ctx.title) await fillEditable(titleEl, String(ctx.title).slice(0, 100));
    const descEl = query('description');
    if (descEl && ctx.description) await fillEditable(descEl, String(ctx.description).slice(0, 5000));

    if (ctx.coverUrl) {
      try {
        const coverInput = query('coverInput') as HTMLInputElement | null;
        if (coverInput) {
          const coverFile = await toFile(ctx.coverUrl, 'cover.jpg', 'image/jpeg');
          assignFile(coverInput, coverFile);
          log('封面上传已触发');
        }
      } catch (error: any) {
        log(`封面上传失败（忽略）：${error?.message || error}`);
      }
    }

    const autoPublish = Boolean(ctx.options?.autoPublish);
    if (!autoPublish) {
      const saveBtn = query('save') || buttonByText(texts.save || ['Save', '保存']);
      await click(saveBtn, 'save');
      log('已点击保存（存草稿）');
      await sleep(3000);
      return result('SUCCESS', { resultUrl: location.href, message: '已保存为草稿' });
    }

    for (let step = 0; step < 3; step += 1) {
      const nextBtn = query('next') || buttonByText(texts.next || ['Next', '下一步']);
      if (nextBtn) {
        await click(nextBtn, `next-${step + 1}`);
        log(`已点击下一步 ${step + 1}`);
        await sleep(1500);
      }
    }

    const publicRadio = query('visibilityPublic');
    if (publicRadio) {
      await click(publicRadio, 'visibilityPublic');
      log('已选择公开可见');
    }

    const publishBtn = query('publish') || buttonByText(texts.publish || ['Publish', '发布']);
    await click(publishBtn, 'publish');
    log('已点击发布');
    await sleep(5000);

    const toast = query('toast');
    if (toast && visible(toast)) log(`页面提示：${(toast.textContent || '').trim().slice(0, 120)}`);

    return result('UNVERIFIED', {
      resultUrl: location.href,
      message: '已提交发布，请在 YouTube Studio 确认状态',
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

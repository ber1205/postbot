/**
 * YouTube Studio 发布器（自包含，供 executeScript 注入）
 * 发布步骤拆分为“提交”和“核验”两个独立注入函数：
 * - youtubePublish 上传并点击发布/保存后立即返回（不等待跨页面导航，避免返回值丢失）
 * - youtubeVerify 在 Studio 内容管理页按标题查找视频并读取真实状态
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

  const isDisabled = (el: HTMLElement | null): boolean => {
    if (!el) return true;
    if (el.getAttribute('aria-disabled') === 'true') return true;
    if ((el as HTMLButtonElement).disabled === true) return true;
    if (el.hasAttribute('disabled')) return true;
    return false;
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

  /** 选择“公开”可见性并校验选中状态；找不到或未选中则返回 false */
  const selectPublic = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const radio =
        query('visibilityPublic') ||
        (Array.from(
          document.querySelectorAll('tp-yt-paper-radio-button, ytcp-radio-button, [role="radio"]')
        ).find((el) => {
          const text = (el.textContent || '').trim().toLowerCase();
          if (!visible(el)) return false;
          if (/不公开|私享|unlisted|private/.test(text)) return false;
          return /\bpublic\b/i.test(text) || /公开/.test(text);
        }) as HTMLElement | null) ||
        null;
      if (radio) {
        const clickable =
          (radio.querySelector('#radioLabel, #radio-container, [role="radio"]') as HTMLElement | null) ||
          radio;
        const isChecked = () =>
          radio.getAttribute('aria-checked') === 'true' ||
          radio.hasAttribute('checked') ||
          !!radio.querySelector('[aria-checked="true"], [checked]');
        if (!isChecked()) {
          clickable.scrollIntoView({ block: 'center' });
          clickable.click();
          await sleep(600);
        }
        if (isChecked()) {
          await sleep(400);
          return true;
        }
      }
      await sleep(500);
    }
    return false;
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

    const title = String(ctx.title || '').slice(0, 100);
    if (title) await fillEditable(titleEl, title);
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
      await sleep(1500);
      return result('UNVERIFIED', {
        resultUrl: location.href,
        message: '已点击保存草稿，等待核验',
        stage: 'saved',
      });
    }

    // 逐步点击“下一步”，直到出现发布按钮（最多 5 步），避免固定点 3 次
    let reachedPublish = false;
    for (let step = 0; step < 5; step += 1) {
      const publishBtn = query('publish') || buttonByText(texts.publish || ['Publish', '发布']);
      if (publishBtn && !isDisabled(publishBtn)) {
        reachedPublish = true;
        break;
      }
      const nextBtn = query('next') || buttonByText(texts.next || ['Next', '下一步']);
      if (!nextBtn || isDisabled(nextBtn)) break;
      await click(nextBtn, `next-${step + 1}`);
      log(`已点击下一步 ${step + 1}`);
      await sleep(1500);
    }
    if (!reachedPublish) {
      const publishBtn = query('publish') || buttonByText(texts.publish || ['Publish', '发布']);
      if (publishBtn && !isDisabled(publishBtn)) reachedPublish = true;
    }
    if (!reachedPublish) {
      return result('NEEDS_MANUAL', {
        errorCode: 'E_SELECTOR:publish',
        errorMessage: '未能进入最终发布步骤（找不到可用的发布按钮）',
        resultUrl: location.href,
      });
    }

    const publicSelected = await selectPublic();
    if (!publicSelected) {
      // 找不到或未选中公开选项时不盲目发布，避免以错误的可见性提交
      return result('NEEDS_MANUAL', {
        errorCode: 'E_SELECTOR:visibilityPublic',
        errorMessage: '未能选择“公开”可见性，请人工确认后再发布',
        resultUrl: location.href,
      });
    }
    log('已选择公开可见');

    const publishBtn = query('publish') || buttonByText(texts.publish || ['Publish', '发布']);
    await click(publishBtn, 'publish');
    log('已点击发布，交由执行器核验结果');

    // 不在这里等待跨页面导航，立即返回，防止 executeScript 上下文销毁导致结果丢失
    return result('UNVERIFIED', {
      resultUrl: location.href,
      message: '已点击发布，等待核验',
      stage: 'published',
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

/**
 * YouTube 发布后核验（自包含）
 * 注入到 Studio 内容管理页，按视频标题查找并返回真实状态。
 */
export async function youtubeVerify(ctx: any): Promise<any> {
  const logs: string[] = [];
  const log = (message: string) => logs.push(`${new Date().toISOString()} ${message}`);
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const out = (status: string, extra: Record<string, any> = {}) => ({
    ok: status === 'SUCCESS',
    status,
    logs,
    ...extra,
  });
  const title = String(ctx.title || '').trim().toLowerCase();
  const normalize = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

  try {
    log(`开始核验 YouTube 发布结果，任务 ${ctx.jobId}，页面 ${location.pathname}`);
    if (location.hostname.includes('accounts.google.com')) {
      return out('NEEDS_LOGIN', { errorCode: 'E_ACCOUNT_OFFLINE', errorMessage: '核验时跳转到 Google 登录页' });
    }
    const deadline = Date.now() + 45000;
    let row: HTMLElement | null = null;
    while (Date.now() < deadline) {
      const rows = Array.from(
        document.querySelectorAll('ytcp-video-row, tr, [role="row"]')
      ) as HTMLElement[];
      row =
        rows.find((r) => {
          const text = normalize(r.innerText || '');
          return !!title && text.includes(title);
        }) || null;
      if (row) break;
      await sleep(1000);
    }
    if (!row) {
      log(`未在内容列表找到标题匹配的视频：${title || '(空标题)'}`);
      return out('UNVERIFIED', {
        resultUrl: location.href,
        message: '未在 YouTube Studio 内容列表找到该视频，请人工确认',
      });
    }
    const text = normalize(row.innerText || '');
    log(`已找到视频行：${text.slice(0, 200)}`);
    let videoId = '';
    const link = row.querySelector('a#video-title-link, a[href*="/video/"]') as HTMLAnchorElement | null;
    const href = link?.getAttribute('href') || '';
    const m = href.match(/\/video\/([\w-]+)/);
    if (m) videoId = m[1];
    let visibility = '未知';
    if (/unlisted|不公开/.test(text)) visibility = '不公开列出';
    else if (/\bprivate\b|私享/.test(text)) visibility = '私享';
    else if (/draft|草稿/.test(text)) visibility = '草稿';
    else if (/scheduled|已排期|定时发布/.test(text)) visibility = '已排期';
    else if (/\bpublic\b/.test(text) || /公开/.test(text)) visibility = '公开';
    let processing = false;
    if (/processing|处理中|uploading|上传中/.test(text)) processing = true;
    const resultUrl = videoId ? `https://youtu.be/${videoId}` : location.href;
    if (processing) {
      log(`视频存在但仍在处理中，可见性=${visibility}`);
      return out('UNVERIFIED', {
        resultUrl,
        message: `视频已上传但仍在处理中（可见性：${visibility}）`,
      });
    }
    return out('SUCCESS', {
      resultUrl,
      message: `已在内容管理找到视频（可见性：${visibility}）`,
      visibility,
    });
  } catch (error: any) {
    log(`核验失败：${error?.message || error}`);
    return out('UNVERIFIED', {
      resultUrl: location.href,
      message: `核验异常：${String(error?.message || error).slice(0, 160)}`,
    });
  }
}

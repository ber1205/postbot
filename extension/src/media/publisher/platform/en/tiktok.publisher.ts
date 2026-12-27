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
    await sleep(200);
    if (el.isContentEditable) {
      // TikTok 编辑器是 Draft.js 受控组件：多行 execCommand('insertText') 只会保留最后一行；
      // 必须先用 Range 全选并等待 Draft 同步选区，再通过 paste 事件一次性粘贴完整文案。
      const selectAll = async () => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        await sleep(450);
      };
      const readText = () => (el.textContent || '').replace(/\s+/g, ' ').trim();
      const firstLine = (value.split('\n')[0] || '').replace(/\s+/g, ' ').trim().slice(0, 12);
      const lastLine = (value.split('\n').filter((l) => l.trim()).pop() || '').replace(/\s+/g, ' ').trim().slice(-16);
      let ok = false;
      try {
        await selectAll();
        const dt = new DataTransfer();
        dt.setData('text/plain', value);
        const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
        el.dispatchEvent(ev);
        await sleep(900);
        const now = readText();
        ok = (!firstLine || now.includes(firstLine)) && (!lastLine || now.includes(lastLine));
        log(`已通过粘贴填写文案，编辑器当前长度 ${(el.textContent || '').length}，校验=${ok ? '通过' : '未通过'}`);
      } catch (e) {
        log(`粘贴填写失败：${String(e)}`);
      }
      if (!ok) {
        // 兜底：清空后逐行输入，每行之间用 Enter 换行
        try {
          await selectAll();
          const lines = value.split('\n');
          for (let i = 0; i < lines.length; i += 1) {
            if (i > 0) {
              document.execCommand('insertLineBreak', false);
              await sleep(60);
            }
            if (lines[i]) document.execCommand('insertText', false, lines[i]);
            await sleep(60);
          }
          await sleep(500);
          log(`逐行兜底填写完成，编辑器当前长度 ${(el.textContent || '').length}`);
        } catch (e) {
          log(`逐行兜底填写失败：${String(e)}`);
        }
      }
    } else if ('value' in el) {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el as HTMLInputElement, value);
      else (el as HTMLInputElement).value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    await sleep(400);
    log(`已填写文案，长度 ${value.length}`);
  };
  /** TikTok 页面 CSP 会拦截外部 fetch，优先由扩展后台代取视频并按分片回传 */
  const toFile = async (url: string, name: string, type: string): Promise<File> => {
    const ext = (globalThis as any).chrome;
    if (ext?.runtime?.connect) {
      log(`通过扩展后台拉取视频 runtime=${typeof ext.runtime.connect}`);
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
              log(`扩展后台已回传视频 ${(total / 1024 / 1024).toFixed(1)} MB`);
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
    const body = document.body?.innerText || '';
    if (/\d+(\.\d+)?\s*MB\s*\/\s*\d+(\.\d+)?\s*MB|还剩\s*\d+\s*秒/.test(body)) return true;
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

    // 处理上次未保存草稿提示与页面错误态，避免上传时与旧草稿冲突导致整页报错
    const clickableButtons = () =>
      Array.from(document.querySelectorAll('button, [role="button"], .TUXButton')) as HTMLElement[];
    const clickButtonByRegex = async (re: RegExp, label: string) => {
      const matches = clickableButtons().filter(
        (el) => visible(el) && re.test((el.textContent || '').trim())
      );
      if (!matches.length) return false;
      // 页面顶部也有“放弃”按钮；优先点击弹窗里的主按钮（TUXButton--primary / Dialog 内）
      const score = (el: HTMLElement): number => {
        let s = 0;
        if (/TUXButton--primary/i.test(String(el.className || ''))) s += 5;
        if (el.closest('[role="dialog"], .TUXModal, [class*="Modal"], [class*="Dialog"]')) s += 3;
        if (el.tagName === 'BUTTON') s += 1;
        const rect = el.getBoundingClientRect();
        if (rect.y > 180) s += 1;
        return s;
      };
      matches.sort((a, b) => score(b) - score(a));
      const btn = matches[0];
      btn.scrollIntoView({ block: 'center' });
      btn.click();
      log(label);
      await sleep(1500);
      return true;
    };
    const recoverPageState = async () => {
      for (let i = 0; i < 6; i += 1) {
        const text = document.body?.innerText || '';
        const draftPrompt =
          /过往编辑的视频未保存|未保存的视频|放弃此次发布|暂时不要|unsaved video|Discard this post|Continue editing/i.test(
            text
          );
        if (draftPrompt) {
          const clicked = await clickButtonByRegex(
            /^(放弃|丢弃|不保存|确认放弃|Discard|Leave)$/i,
            `已处理未保存草稿提示（第 ${i + 1} 步）`
          );
          if (!clicked) break;
          await sleep(1500);
          continue;
        }
        const errorPage = /出错了|请重试|Something went wrong|Try again/i.test(text) && !findFileInput();
        if (errorPage) {
          const clicked = await clickButtonByRegex(/^(重试|Retry|Try again)$/i, '页面报错，已点击重试');
          await sleep(2500);
          if (!clicked) break;
          continue;
        }
        break;
      }
    };
    await recoverPageState();

    // 等待上传控件或 Studio 页面出现；若被重定向到非 Studio 页面，说明登录态或入口异常
    let input = findFileInput();
    if (!input) {
      const start = Date.now();
      while (Date.now() - start < 15000 && !input) {
        await sleep(500);
        input = findFileInput();
        if (!input) await recoverPageState();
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
      if (/出错了|请重试|Something went wrong/i.test(document.body?.innerText || '')) {
        return out('FAILED', {
          errorCode: 'E_PAGE_RELOAD',
          errorMessage: 'TikTok Studio 页面异常，重新加载后重试',
        });
      }
      input = await waitFor(findFileInput, 45000, 'fileInput');
    }
    log('已找到上传控件，开始拉取视频');

    const video = await toFile(ctx.videoUrl, `${ctx.title || 'video'}.mp4`, 'video/mp4');
    log(`视频已获取 ${(video.size / 1024 / 1024).toFixed(1)} MB`);
    assign(input, video);

    // 等待进入编辑区；若页面整页报错则尽快结束并保留现场，避免空等 5 分钟
    let caption: HTMLElement | null = null;
    const captionDeadline = Date.now() + 120000;
    while (Date.now() < captionDeadline) {
      caption = query('caption');
      if (caption) break;
      const pageText = document.body?.innerText || '';
      if (/出错了|请重试|Something went wrong/i.test(pageText)) {
        return out('NEEDS_MANUAL', {
          errorCode: 'E_PLATFORM_ERROR',
          errorMessage: 'TikTok Studio 上传后页面报错（出错了/请重试），请查看保留的页面后重试',
          resultUrl: location.href,
        });
      }
      await sleep(700);
    }
    if (!caption) {
      return out('NEEDS_MANUAL', {
        errorCode: 'E_SELECTOR',
        errorMessage: 'E_SELECTOR:caption（上传后未进入编辑区）',
        resultUrl: location.href,
      });
    }
    log('已进入编辑区（上传可能仍在进行）');
    const text = [ctx.title, ctx.description, ...(ctx.options?.tags || []).map((t: string) => `#${t}`)]
      .filter(Boolean)
      .join('\n')
      .slice(0, 2200);

    const action: 'post' | 'draft' = ctx.options?.autoPublish ? 'post' : 'draft';

    // 等待上传完成：操作按钮可用且没有进度提示连续出现；页面报错时立即交由执行器重载重试
    const uploadDeadline = Date.now() + 10 * 60 * 1000;
    let quiet = 0;
    let ready = false;
    let lastNote = 0;
    while (Date.now() < uploadDeadline) {
      const pageNow = document.body?.innerText || '';
      if (/出错了|请重试|Something went wrong|Try again/i.test(pageNow)) {
        return out('FAILED', {
          errorCode: 'E_PAGE_RELOAD',
          errorMessage: 'TikTok Studio 上传后页面报错（出错了/请重试），重新加载后重试',
          resultUrl: location.href,
        });
      }
      const btn = findAction(action);
      const progress = hasProgress();
      if (btn && !isDisabled(btn) && !progress) quiet += 1;
      else quiet = 0;
      if (Date.now() - lastNote > 20000) {
        lastNote = Date.now();
        log(
          `上传等待：按钮=${btn ? `可用:${isDisabled(btn) ? '否' : '是'}` : '未找到'} 进度提示=${
            progress ? '有' : '无'
          }`
        );
      }
      if (quiet >= 3) {
        ready = true;
        break;
      }
      await sleep(2000);
    }
    if (!ready) log('警告：未确认视频上传完成，仍尝试提交（结果以页面提示为准）');
    else log('视频上传/处理已完成，准备提交');

    if (text) {
      const captionNow = query('caption') || caption;
      await fill(captionNow, text);
    }
    const btn = findAction(action);
    await click(btn, action);
    log(action === 'post' ? '已点击发布' : '已点击保存草稿');
    await sleep(800);

    // TikTok 在视频仍在检查时会弹二次确认框“继续发布？…取消 / 立即发布”，需确认才会真正发布
    if (action === 'post') {
      for (let i = 0; i < 12; i += 1) {
        if (!location.pathname.includes('/upload')) break;
        const confirmBtn = clickableButtons().find(
          (el) => visible(el) && /^(立即发布|立即發布|Publish now)$/i.test((el.textContent || '').trim())
        );
        if (confirmBtn) {
          confirmBtn.click();
          log('已确认“立即发布”（视频检查尚未完成提示）');
          break;
        }
        await sleep(700);
      }
      await sleep(700);
    }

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

/**
 * R6：发布后核验——在 TikTok Studio 内容管理页按标题/文案片段查找视频
 */
export async function tiktokVerify(ctx: any): Promise<any> {
  const logs: string[] = [];
  const out = (status: string, extra: any = {}) => ({
    status,
    resultUrl: extra.resultUrl || location.href,
    message: extra.message || '',
    errorCode: extra.errorCode,
    errorMessage: extra.errorMessage,
    logs,
    ...extra,
  });
  const log = (m: string) => logs.push(`${new Date().toISOString()} ${m}`);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const title = String(ctx?.title || '').trim();
  const needle = title.replace(/\s+/g, '').slice(0, 12);
  try {
    log(`开始核验 TikTok 内容，当前页面：${location.href}`);
    const start = Date.now();
    let sawLogin = false;
    while (Date.now() - start < 45000) {
      if (
        /login|signin/i.test(location.href) ||
        document.querySelector('input[name="username"], #login-form, [data-e2e="login"]')
      ) {
        sawLogin = true;
      }

      if (needle) {
        // 1）优先按视频链接 + 所在行文本匹配
        const links = Array.from(
          document.querySelectorAll('a[href*="/video/"], a[href*="/photo/"]')
        ) as HTMLAnchorElement[];
        for (const a of links) {
          const rowText = (a.closest('tr, [role="row"], li')?.textContent || a.textContent || '')
            .replace(/\s+/g, '');
          if (rowText.includes(needle)) {
            const url = a.href.split('?')[0];
            log(`在内容列表中找到匹配视频：${url}`);
            return out('SUCCESS', {
              resultUrl: url,
              message: '核验成功：TikTok 内容列表已找到该视频',
            });
          }
        }

        // 2）行文本兜底
        const rows = Array.from(
          document.querySelectorAll('tr, [role="row"], [data-e2e*="content"], [class*="content-item"]')
        )
          .map((el) => (el.textContent || '').replace(/\s+/g, ''))
          .filter(Boolean);
        if (rows.some((t) => t.includes(needle))) {
          log('在内容列表行文本中匹配到标题');
          return out('SUCCESS', { message: '核验成功：TikTok 内容列表已出现该视频' });
        }
      }
      await sleep(1200);
    }

    if (sawLogin) {
      return out('NEEDS_LOGIN', {
        errorCode: 'E_ACCOUNT_OFFLINE',
        errorMessage: 'TikTok 未登录或会话已失效，请重新登录后核验',
      });
    }
    return out('UNVERIFIED', { message: '未在 TikTok 内容管理中确认到该视频，请人工核对' });
  } catch (error: any) {
    log(`核验失败：${error?.message || error}`);
    return out('UNVERIFIED', { message: 'TikTok 核验异常，请人工核对' });
  }
}

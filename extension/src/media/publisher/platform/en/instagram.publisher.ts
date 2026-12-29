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
  const normLabel = (el: Element) =>
    `${(el as HTMLElement).textContent || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`
      .replace(/\s+/g, ' ')
      .trim();
  const isSelected = (el: Element | null): boolean => {
    if (!el) return false;
    const attrs = ['aria-checked', 'aria-pressed', 'aria-selected', 'aria-current'];
    if (attrs.some((a) => el.getAttribute(a) === 'true')) return true;
    const clsOf = (node: Element | null) => String((node as HTMLElement | null)?.className || '');
    if (/(selected|active|checked)/i.test(clsOf(el))) return true;
    // React / Instagram 常把选中态放在父级或兄弟 input 上，逐层向上核对
    let cur: Element | null = el;
    for (let depth = 0; depth < 3 && cur; depth += 1) {
      if (attrs.some((a) => cur?.getAttribute(a) === 'true')) return true;
      if (/(selected|active|checked)/i.test(clsOf(cur))) return true;
      const input = cur.querySelector('input') as HTMLInputElement | null;
      if (input?.checked) return true;
      cur = cur.parentElement;
    }
    const labelInput = el.closest('label')?.querySelector('input') as HTMLInputElement | null;
    return Boolean(labelInput?.checked);
  };
  const cropNodes = (): HTMLElement[] => {
    // 裁剪按钮/菜单可能挂在 dialog 外层的底部操作栏，不能只查 dialog。
    const roots = [document.querySelector('[role="dialog"]'), document].filter(Boolean) as ParentNode[];
    const seen = new Set<Element>();
    for (const root of roots) {
      for (const el of Array.from(root.querySelectorAll('button, [role="button"], [role="radio"], label, [aria-label]'))) {
        if (visible(el)) seen.add(el);
      }
    }
    return [...seen] as HTMLElement[];
  };
  const findSelectCrop = (): HTMLElement | null => {
    const candidates = cropNodes().filter((el) => {
      const clickable = el.tagName === 'BUTTON' || el.getAttribute('role') === 'button';
      const label = normLabel(el).toLowerCase();
      return clickable && (/选择[“"'']?裁剪/.test(label) || /select crop/i.test(label));
    });
    // 优先外层 role=button（React 点击处理常在外层），不是里面的 svg/button。
    return candidates.find((el) => el.getAttribute('role') === 'button') || candidates[0] || null;
  };
  const findCropHeading = (): HTMLElement | null =>
    cropNodes().find((el) => {
      const label = normLabel(el).toLowerCase();
      return /^(裁剪|裁切|crop)$/.test(label) && (el.getAttribute('role') === 'heading' || el.getAttribute('role') === 'dialog' || el.tagName === 'BUTTON');
    }) || null;
  const findOriginalCrop = (): { found: boolean; original: HTMLElement | null; labels: string[] } => {
    const nodes = cropNodes();
    const selectorOriginal = query('original');
    const configured = Array.isArray(texts.original) ? texts.original : [];
    const originalLabels = [...new Set(['original', '原版', '原始', '原始尺寸', '原始大小', 'original size', ...configured.map((s: any) => String(s).toLowerCase())])]
      .filter((w) => w && w !== 'fit');
    const aspectPattern = /^(original|原版|原始|原始尺寸|原始大小|original size|1:1|4:5|9:16|16:9|crop|裁剪|裁切)$/i;
    const labels = nodes
      .map((el) => normLabel(el).toLowerCase())
      .filter((label) => label && (aspectPattern.test(label) || /original|原版|原始/.test(label)));
    const original =
      selectorOriginal ||
      nodes.find((el) => {
        const label = normLabel(el).toLowerCase();
        return label && originalLabels.some((w) => label === w || label === `${w} `);
      }) ||
      nodes.find((el) => {
        const label = normLabel(el).toLowerCase();
        if (/audio|sound|music|原声|音频/.test(label)) return false;
        return label && originalLabels.some((w) => label.startsWith(`${w} `) || label.endsWith(` ${w}`));
      }) ||
      null;
    // 严格要求存在 Original/原版 控件；不再用几何比例或“任意裁剪项”替代选择。
    return { found: Boolean(original), original, labels };
  };
  const readCropPreview = async (): Promise<{ width: number; height: number; aspect: string }> => {
    const dialog = document.querySelector('[role="dialog"]');
    const v = (dialog?.querySelector('video') || null) as HTMLVideoElement | null;
    if (!v) return { width: 0, height: 0, aspect: '' };
    if (v.videoWidth > 0 && v.videoHeight > 0) {
      return { width: v.videoWidth, height: v.videoHeight, aspect: `${v.videoWidth}:${v.videoHeight}` };
    }
    const r = v.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      return { width: Math.round(r.width), height: Math.round(r.height), aspect: `${Math.round(r.width)}:${Math.round(r.height)}` };
    }
    return { width: 0, height: 0, aspect: '' };
  };
  const readSourceMedia = async (file?: File): Promise<{ width: number; height: number; aspect: string }> => {
    if (file) {
      try {
        const url = URL.createObjectURL(file);
        const v = document.createElement('video');
        v.preload = 'metadata';
        v.muted = true;
        v.src = url;
        const dims = await new Promise<{ width: number; height: number }>((resolve) => {
          let settled = false;
          const done = (width: number, height: number) => {
            if (settled) return;
            settled = true;
            resolve({ width, height });
          };
          v.onloadedmetadata = () => done(v.videoWidth || 0, v.videoHeight || 0);
          v.onerror = () => done(0, 0);
          setTimeout(() => done(v.videoWidth || 0, v.videoHeight || 0), 5000);
        });
        URL.revokeObjectURL(url);
        if (dims.width && dims.height) return { ...dims, aspect: `${dims.width}:${dims.height}` };
      } catch {
        /* fall through to page video */
      }
    }
    const start = Date.now();
    while (Date.now() - start < 12000) {
      const video = document.querySelector('video') as HTMLVideoElement | null;
      if (video && video.videoWidth > 0 && video.videoHeight > 0) {
        return { width: video.videoWidth, height: video.videoHeight, aspect: `${video.videoWidth}:${video.videoHeight}` };
      }
      await sleep(400);
    }
    return { width: 0, height: 0, aspect: '' };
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
    const sourceMedia = await readSourceMedia(video);
    log(`源视频文件尺寸：${sourceMedia.width || '?'}×${sourceMedia.height || '?'}`);
    const pagePreview = await readSourceMedia();
    if (pagePreview.width && pagePreview.width !== sourceMedia.width) {
      log(`页面预览尺寸：${pagePreview.width}×${pagePreview.height}（可能是平台裁剪预览，不能当源尺寸）`);
    }

    // 必须先打开裁剪并明确选择 Original/原版，不能盲点 Next。
    // 若找不到裁剪或没有 Original 选项，失败关闭，避免静默输出方形/非原版。
    let cropInfo: any = null;
    let cropPanelOpened = false;
    let cropMenuOpened = false;
    const cropDeadline = Date.now() + 30000;
    while (Date.now() < cropDeadline) {
      if (query('caption')) break;
      const notice = byText(['OK', '确定', '好的']);
      if (notice) {
        await click(notice, 'reelsNoticeOk');
        log('已关闭 Reels 提示弹窗');
        continue;
      }
      const found = findOriginalCrop();
      if (found.original) {
        cropInfo = found;
        break;
      }
      // 若当前平台 UI 没有 Original 文案，但裁剪预览的几何比例与源片一致，
      // 可证明平台默认保留了原版；这比盲点 Next 更可靠。
      const preview = await readCropPreview();
      if (sourceMedia.width && sourceMedia.height && preview.width && preview.height) {
        const srcRatio = sourceMedia.width / sourceMedia.height;
        const prevRatio = preview.width / preview.height;
        if (Math.abs(srcRatio - prevRatio) <= 0.015) {
          cropInfo = {
            found: true,
            original: null,
            labels: [`${preview.width}×${preview.height}`],
            via: 'preview-aspect',
            preview,
          };
          log(`裁剪预览保持原版比例：${preview.width}×${preview.height}（源 ${sourceMedia.width}×${sourceMedia.height}）`);
          break;
        }
      }
      // 流程：先点“选择裁剪”打开比例菜单；若还不在裁剪面板，先点裁剪切页/面板入口。
      if (!cropMenuOpened) {
        const selectCrop = findSelectCrop();
        if (selectCrop) {
          await click(selectCrop, 'selectCrop');
          cropMenuOpened = true;
          log('已点击“选择裁剪”，等待比例/原版选项');
          await sleep(1200);
          continue;
        }
      }
      if (!cropPanelOpened) {
        const heading = findCropHeading();
        if (heading) {
          await click(heading, 'openCrop');
          cropPanelOpened = true;
          log('已进入裁剪页，等待“选择裁剪”/原版选项');
          await sleep(1200);
          continue;
        }
      }
      if (found.found) {
        cropInfo = found;
        break;
      }
      await sleep(700);
    }
    const baseMedia = {
      sourceWidth: sourceMedia.width,
      sourceHeight: sourceMedia.height,
      sourceAspect: sourceMedia.aspect,
      targetAspect: sourceMedia.aspect || '',
      finalWidth: 0,
      finalHeight: 0,
      finalAspect: '',
      cropMode: 'original',
      cropSelected: false,
      cropVerified: false,
      selectedLabel: '',
      cropScreenshot: false,
      at: new Date().toISOString(),
    };
    if (!cropInfo || !cropInfo.original) {
      return out('NEEDS_MANUAL', {
        errorCode: 'E_ASPECT_NOT_ORIGINAL',
        errorMessage: `裁剪页未找到 Original/原版/原始/原始尺寸选项（可见候选：${(cropInfo?.labels || []).slice(0, 8).join(' / ') || '无'}）；已停止，拒绝使用任意 Next 接受默认方形裁剪`,
        media: { ...baseMedia, cropMode: cropInfo ? 'original-missing' : 'crop-not-found' },
      });
    }
    await click(cropInfo.original, 'originalCrop');
    await sleep(900);
    if (!isSelected(cropInfo.original)) {
      const alt =
        (cropInfo.original.closest('[role="radio"], label, button') as HTMLElement | null) ||
        cropInfo.original.parentElement ||
        null;
      if (alt && alt !== cropInfo.original) {
        await click(alt, 'originalCropRetry');
        await sleep(700);
      }
    }
    if (!isSelected(cropInfo.original)) {
      return out('NEEDS_MANUAL', {
        errorCode: 'E_ASPECT_NOT_VERIFIED',
        errorMessage: '已点击 Original，但未能确认选中态；停止，避免继续到方形/非原版裁剪',
        media: { ...baseMedia, cropMode: 'original-unverified', selectedLabel: normLabel(cropInfo.original) },
      });
    }
    const selectedLabel = normLabel(cropInfo.original);
    log(`已选择 Original/原版裁剪并确认选中态：${selectedLabel}`);
    const preview = await readCropPreview();
    const srcRatio = sourceMedia.width > 0 && sourceMedia.height > 0 ? sourceMedia.width / sourceMedia.height : 0;
    const previewRatio = preview.width > 0 && preview.height > 0 ? preview.width / preview.height : 0;
    if (srcRatio > 0 && previewRatio > 0 && Math.abs(previewRatio - srcRatio) / srcRatio > 0.02) {
      return out('NEEDS_MANUAL', {
        errorCode: 'E_ASPECT_NOT_ORIGINAL',
        errorMessage: `已点击 Original 但裁剪预览比例 ${preview.aspect} 与源片 ${sourceMedia.aspect} 不一致，疑似未保持原版比例`,
        media: {
          ...baseMedia,
          cropSelected: true,
          cropVerified: false,
          finalWidth: preview.width,
          finalHeight: preview.height,
          finalAspect: preview.aspect,
          selectedLabel,
          cropMode: 'original-ratio-mismatch',
        },
      });
    }
    const cropSelected = true;
    const media: any = {
      ...baseMedia,
      cropSelected: true,
      cropVerified: true,
      finalWidth: preview.width || sourceMedia.width,
      finalHeight: preview.height || sourceMedia.height,
      finalAspect: preview.aspect || sourceMedia.aspect || 'original',
      selectedLabel,
      cropEvidence: 'original-ui',
    };
    // 裁剪页证据截图：由扩展后台抓取当前可见页并写入 evidence（失败不阻断，但记录到 media/log）
    try {
      const ext = (globalThis as any).chrome;
      if (ext?.runtime?.sendMessage) {
        const shot: any = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ ok: false, error: 'evidence-timeout' }), 9000);
          try {
            ext.runtime.sendMessage(
              { type: 'STREAMX_CROP_EVIDENCE', jobId: ctx.jobId, platform: 'instagram' },
              (resp: any) => {
                clearTimeout(timer);
                resolve(resp || { ok: false, error: 'empty-response' });
              }
            );
          } catch (error: any) {
            clearTimeout(timer);
            resolve({ ok: false, error: String(error?.message || error) });
          }
        });
        media.cropScreenshot = Boolean(shot?.ok);
        media.cropScreenshotAt = new Date().toISOString();
        if (shot?.ok) log('已保存 Instagram Original 裁剪页证据截图');
        else log(`裁剪页证据截图未保存：${String(shot?.error || 'unknown').slice(0, 120)}`);
      }
    } catch (error: any) {
      log(`裁剪页证据截图请求异常：${String(error?.message || error).slice(0, 120)}`);
    }
    log(`裁剪校验通过：源 ${sourceMedia.width}×${sourceMedia.height} (${sourceMedia.aspect}) → 目标 ${baseMedia.targetAspect} → 最终 ${media.finalWidth}×${media.finalHeight} (${media.finalAspect})`);

    // 裁剪已确认后，再走编辑/配文步骤。
    for (let step = 0; step < 6; step += 1) {
      await sleep(2000);
      if (query('caption')) break;
      const notice = byText(['OK', '确定', '好的']);
      if (notice) {
        await click(notice, 'reelsNoticeOk');
        log('已关闭 Reels 提示弹窗');
        continue;
      }
      const next = byText([...(texts.next || ['Next', '下一步', '继续']), '继续', 'Continue']);
      if (next) {
        if (!cropSelected) {
          return out('NEEDS_MANUAL', {
            errorCode: 'E_ASPECT_NOT_SELECTED',
            errorMessage: '裁剪未确认，拒绝点击 Next',
            media,
          });
        }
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
    if (success) return out('SUCCESS', { resultUrl: location.href, media, message: '发布成功，等待漫画/主页回读确认' });
    return out('UNVERIFIED', { resultUrl: location.href, media, message: '已提交，等待主页回读确认' });
  } catch (error: any) {
    log(`执行失败：${error?.message || error}`);
    const code = error?.code || 'E_PUBLISHER';
    return out(code === 'E_SELECTOR' ? 'NEEDS_MANUAL' : 'FAILED', {
      errorCode: code,
      errorMessage: String(error?.message || error),
    });
  }
}

/** 发布前基线：记录主页当前已存在的帖子/Reels 链接，供发布后只认“新增链接”。 */
export async function instagramSnapshot(_ctx: any): Promise<any> {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const read = () =>
    Array.from(document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"], a[href*="/reels/"]'))
      .map((a) => String((a as HTMLAnchorElement).href || '').split('?')[0])
      .filter(Boolean);
  try {
    if (/\/accounts\/login|\/challenge/i.test(location.pathname) || document.querySelector('input[name="username"]')) {
      return { ok: false, login: true, links: [], href: location.href, sawGrid: false, at: new Date().toISOString() };
    }
    const start = Date.now();
    let links: string[] = [];
    while (Date.now() < start + 20000) {
      links = read();
      if (links.length) break;
      window.scrollTo(0, document.body.scrollHeight);
      await sleep(1000);
    }
    const uniqueLinks = [...new Set(links)];
    return {
      ok: true,
      login: false,
      links: uniqueLinks,
      postCount: uniqueLinks.length,
      href: location.href,
      sawGrid: uniqueLinks.length > 0,
      at: new Date().toISOString(),
    };
  } catch (error: any) {
    return { ok: false, links: [], href: location.href, error: String(error?.message || error).slice(0, 160), at: new Date().toISOString() };
  }
}

/** 发布后回读：只认基线中不存在的新帖子链接；无基线时返回 UNVERIFIED（不再用标题前 12 字做假阳性判定）。 */
export async function instagramVerify(ctx: any): Promise<any> {
  const logs: string[] = [];
  const log = (m: string) => logs.push(`${new Date().toISOString()} ${m}`);
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const out = (status: string, extra: Record<string, any> = {}) => ({ status, logs, ...extra });
  const baseline = ctx?.baseline && Array.isArray(ctx.baseline.links) && ctx.baseline.ok !== false
    ? new Set(ctx.baseline.links.map((u: any) => String(u).split('?')[0]))
    : null;
  const media = ctx?.media || null;
  const baselinePostCount = Number(ctx?.baseline?.postCount ?? (baseline ? baseline.size : 0)) || 0;
  try {
    log(`开始回读 Instagram 主页：${location.href}（基线帖子数=${baseline ? baselinePostCount : '无'}）`);
    if (!baseline) {
      log('无发布前基线，无法区分旧帖与刚发布的新帖；返回 UNVERIFIED 等待人工确认');
      return out('UNVERIFIED', {
        errorCode: 'E_READBACK_NO_BASELINE',
        errorMessage: '缺少发布前主页基线，不能仅靠标题文本证明是刚发布的新帖；请人工核对并确认链接',
        message: '回读未确认（缺少基线）',
        media,
        readbackMode: 'baseline-missing',
        baselineCount: null,
      });
    }
    const start = Date.now();
    let sawGrid = false;
    let currentCount = 0;
    while (Date.now() < start + 120000) {
      if (/\/accounts\/login|\/challenge/i.test(location.pathname) || document.querySelector('input[name="username"]')) {
        log('回读时发现登录页/会话失效');
        return out('NEEDS_LOGIN', { errorCode: 'E_ACCOUNT_OFFLINE', errorMessage: 'Instagram 未登录或会话已失效，无法回读确认' });
      }
      const links = Array.from(document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"], a[href*="/reels/"]')) as HTMLAnchorElement[];
      if (links.length) sawGrid = true;
      const unique = [...new Set(links.map((a) => String(a.href || '').split('?')[0]).filter(Boolean))];
      currentCount = unique.length;
      for (const url of unique) {
        if (baseline.has(url)) continue;
        log(`回读按基线发现新增 Instagram 内容：${url}（当前链接数 ${currentCount}，基线 ${baseline.size}）`);
        return out('SUCCESS', {
          resultUrl: url,
          media,
          readbackMode: 'baseline',
          baselineCount: baseline.size,
          postCount: currentCount,
          message: '发布成功，回读按基线确认新增内容',
        });
      }
      await sleep(1500);
    }
    if (sawGrid) {
      return out('UNVERIFIED', {
        errorCode: 'E_READBACK_NO_NEW',
        errorMessage: `Instagram 回读在 120 秒内未发现基线之外的新帖（当前链接数 ${currentCount}，基线 ${baseline.size}），无法确认；请人工确认后补记`,
        message: '回读未确认（UNVERIFIED）',
        media,
        readbackMode: 'baseline',
        baselineCount: baseline.size,
        postCount: currentCount,
      });
    }
    return out('UNVERIFIED', {
      errorCode: 'E_READBACK_UNCONFIRMED',
      errorMessage: 'Instagram 回读页面未加载出内容网格，请人工核对',
      message: '回读页面未就绪',
      media,
      readbackMode: 'baseline',
      baselineCount: baseline.size,
    });
  } catch (error: any) {
    return out('UNVERIFIED', {
      errorCode: 'E_READBACK_ERROR',
      errorMessage: `Instagram 回读异常：${String(error?.message || error).slice(0, 160)}`,
    });
  }
}

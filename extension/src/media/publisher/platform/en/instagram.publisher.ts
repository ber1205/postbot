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
  const pickCaption = (): HTMLElement | null => {
    const dialog = document.querySelector('[role="dialog"]');
    const root: ParentNode = dialog || document;
    const candidates = Array.from(root.querySelectorAll("[contenteditable='true'], textarea")) as HTMLElement[];
    const visible = candidates.filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && !(el as HTMLTextAreaElement).disabled;
    });
    const score = (el: HTMLElement) => {
      const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('data-placeholder') || ''}`.toLowerCase();
      let s = 0;
      if (/caption|describe|write|说明|描述|配文|文字说明/.test(label)) s += 100;
      if (/comment|评论|search|搜索|location|位置/.test(label)) s -= 100;
      if (el.tagName === 'TEXTAREA') s += 20;
      if (el.getAttribute('aria-label')) s += 10;
      const r = el.getBoundingClientRect();
      s += Math.min(30, Math.round(r.width / 20));
      s += Math.min(30, Math.round(r.top / 40));
      return s;
    };
    return visible.sort((a, b) => score(b) - score(a))[0] || query('caption');
  };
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
    // 2026-12 实测：React 的点击处理在内部 <button>，外层 role=button 的 click 无效果。
    return candidates.find((el) => el.tagName === 'BUTTON') || candidates.find((el) => el.getAttribute('role') === 'button') || candidates[0] || null;
  };
  const findCropFrameControl = (): HTMLElement | null => {
    const candidates = cropNodes().filter((el) => {
      const clickable = el.tagName === 'BUTTON' || el.getAttribute('role') === 'button';
      const label = normLabel(el).toLowerCase();
      if (!clickable) return false;
      if (/继续|返回|打开媒体库|continue|back|media library/.test(label)) return false;
      return /原始|原版|展开|适应|全屏|完整|original|expand|fit|full/.test(label);
    });
    return candidates.find((el) => el.tagName === 'BUTTON') || candidates.find((el) => el.getAttribute('role') === 'button') || candidates[0] || null;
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
  type CropCandidate = {
    source: string;
    width: number;
    height: number;
    ratio: number;
    area: number;
    overflow: string;
    position: string;
    aria: string;
    cls: string;
  };
  const readCropGeometry = async (): Promise<{
    width: number;
    height: number;
    aspect: string;
    videoWidth: number;
    videoHeight: number;
    candidates: CropCandidate[];
    frame: CropCandidate | null;
  }> => {
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement | null;
    const v = (dialog?.querySelector('video') || null) as HTMLVideoElement | null;
    if (!v) return { width: 0, height: 0, aspect: '', videoWidth: 0, videoHeight: 0, candidates: [], frame: null };
    const vr = v.getBoundingClientRect();
    const candidates: CropCandidate[] = [];
    const seen = new Set<Element>();
    const add = (el: Element | null, source: string) => {
      if (!el || seen.has(el)) return;
      const r = el.getBoundingClientRect();
      if (r.width < 30 || r.height < 30) return;
      const cs = getComputedStyle(el);
      const area = r.width * r.height;
      // 排除整页/整个 dialog 的背景，只保留与裁剪预览同量级的区域。
      if (vr.width > 0 && vr.height > 0 && (area > vr.width * vr.height * 1.8 || area < vr.width * vr.height * 0.18)) return;
      seen.add(el);
      candidates.push({
        source,
        width: Math.round(r.width),
        height: Math.round(r.height),
        ratio: r.width / r.height,
        area,
        overflow: `${cs.overflowX || ''}/${cs.overflowY || ''}`,
        position: cs.position || '',
        aria: String((el as HTMLElement).getAttribute?.('aria-label') || ''),
        cls: String((el as HTMLElement).className || '').slice(0, 100),
      });
    };
    let el = v.parentElement;
    while (el && el !== dialog) {
      add(el, 'ancestor');
      el = el.parentElement;
    }
    dialog.querySelectorAll('[data-creation-media-press]').forEach((node) => add(node, 'press'));
    // 真实裁剪框通常是 video 的 overflow:hidden 祖先，或 press 遮罩；不能读 videoWidth（它恒等于源片）。
    const hiddenAncestors = candidates.filter((c) => /hidden|clip/.test(c.overflow)).sort((a, b) => a.area - b.area);
    const press = candidates.filter((c) => c.source === 'press').sort((a, b) => a.area - b.area);
    const frame = press[0] || hiddenAncestors[0] || candidates[0] || null;
    return {
      width: frame?.width || 0,
      height: frame?.height || 0,
      aspect: frame ? `${frame.width}:${frame.height}` : '',
      videoWidth: Math.round(vr.width || 0),
      videoHeight: Math.round(vr.height || 0),
      candidates,
      frame,
    };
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
    // React 的 click 处理器常挂在内部 <button>；外层 role=button/文本 div 的 click 可能无效。
    const inner = el.tagName !== 'BUTTON' ? (el.querySelector('button') as HTMLElement | null) : null;
    (inner || el).click();
    await sleep(1000);
  };
  const readFilled = (el: HTMLElement): string => {
    const raw = 'value' in el
      ? String((el as HTMLTextAreaElement).value || '')
      : String((el as HTMLElement).innerText || el.textContent || '');
    return raw.replace(/\u00a0/g, ' ').trim();
  };
  const fill = async (el: HTMLElement, value: string): Promise<string> => {
    const expected = String(value || '');
    let actual = '';
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      el.focus();
      if ((el as HTMLTextAreaElement).isContentEditable) {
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
          /* fall back to execCommand */
        }
        if (!cdpInserted) {
          try {
            document.execCommand('delete', false);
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
        else (el as HTMLTextAreaElement).value = expected;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: expected }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(500);
      actual = readFilled(el);
      log(`文案写入第 ${attempt} 次：实际 ${actual.length} / 预期 ${expected.length}`);
      if (!expected || (actual.length >= Math.floor(expected.length * 0.95) && actual.includes(expected.slice(0, 24)))) break;
    }
    return actual;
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

    // v2.3 FIX-23.4：不再用 videoWidth（恒等于源片）做 preview-aspect 放行。
    // 必须先点击真实裁剪控件，再读取裁剪框/遮罩几何，与源片比例相差 ≤1% 才继续。
    let cropInfo: any = null;
    let cropPanelOpened = false;
    let lastGeometry: any = null;
    let controlClicked = false;
    let noticeClicks = 0;
    const triedControls = new Set<string>();
    const cropDeadline = Date.now() + 40000;
    while (Date.now() < cropDeadline) {
      if (query('caption')) break;
      const notice = byText(['OK', '确定', '好的']);
      if (notice && noticeClicks < 4) {
        noticeClicks += 1;
        await click(notice, 'reelsNoticeOk');
        log(`已关闭 Reels 提示弹窗（${noticeClicks}/4）`);
        continue;
      }
      const found = findOriginalCrop();
      if (found.original) {
        cropInfo = { ...found, via: 'original-ui' };
        break;
      }
      const geom = await readCropGeometry();
      lastGeometry = geom;
      const srcRatio = sourceMedia.width > 0 && sourceMedia.height > 0 ? sourceMedia.width / sourceMedia.height : 0;
      const frameRatio = geom.frame && geom.frame.width > 0 ? geom.frame.ratio : 0;
      if (controlClicked && geom.frame && srcRatio > 0 && Math.abs(frameRatio - srcRatio) / srcRatio <= 0.01) {
        cropInfo = {
          found: true,
          original: null,
          via: 'crop-frame',
          frame: geom.frame,
          geometry: geom,
          selectedLabel: `裁剪框 ${geom.frame.width}×${geom.frame.height}`,
        };
        log(`裁剪框保持原版比例：${geom.frame.width}×${geom.frame.height}（源 ${sourceMedia.width}×${sourceMedia.height}，候选 ${geom.candidates.length}）`);
        break;
      }
      const controls = Array.from(new Set([
        findCropFrameControl(),
        findSelectCrop(),
      ].filter(Boolean))) as HTMLElement[];
      for (const control of controls) {
        const label = normLabel(control) || String(control.getAttribute('aria-label') || '');
        if (!label || triedControls.has(label)) continue;
        triedControls.add(label);
        controlClicked = true;
        await click(control, 'cropOriginalIcon');
        log(`已点击裁剪原版/展开控件：${label.slice(0, 80)}；等待真实裁剪框变化`);
        await sleep(1300);
        break;
      }
      if (cropInfo) break;
      if (!cropPanelOpened && !controls.length) {
        const heading = findCropHeading();
        if (heading) {
          await click(heading, 'openCrop');
          cropPanelOpened = true;
          log('已进入裁剪页，等待裁剪控件');
          await sleep(1200);
          continue;
        }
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
    const srcRatio = sourceMedia.width > 0 && sourceMedia.height > 0 ? sourceMedia.width / sourceMedia.height : 0;
    const cropCandidates = (cropInfo?.geometry?.candidates || lastGeometry?.candidates || []).slice(0, 16);
    if (!cropInfo) {
      return out('NEEDS_MANUAL', {
        errorCode: 'E_ASPECT_NOT_ORIGINAL',
        errorMessage: `未找到可验证的原版裁剪框（候选：${cropCandidates.slice(0, 6).map((c: any) => `${c.source}:${c.width}×${c.height}`).join(' / ') || '无'}）；已停止，拒绝盲点 Next 输出方形`,
        media: { ...baseMedia, cropMode: 'crop-frame-not-found', cropCandidates },
      });
    }
    let cropFrame: any = null;
    let cropEvidence = 'crop-frame';
    if (cropInfo.via === 'original-ui') {
      if (!cropInfo.original) return out('NEEDS_MANUAL', { errorCode: 'E_ASPECT_NOT_ORIGINAL', errorMessage: '裁剪控件无效', media: baseMedia });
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
          media: { ...baseMedia, cropMode: 'original-unverified', selectedLabel: normLabel(cropInfo.original), cropCandidates },
        });
      }
      const geom = await readCropGeometry();
      cropFrame = geom.frame;
      cropEvidence = 'original-ui';
      log(`已选择 Original/原版裁剪并确认选中态：${normLabel(cropInfo.original)}；裁剪框 ${cropFrame?.width || '?'}×${cropFrame?.height || '?'}`);
    } else {
      cropFrame = cropInfo.frame;
    }
    if (!cropFrame || !cropFrame.width || !cropFrame.height) {
      return out('NEEDS_MANUAL', {
        errorCode: 'E_ASPECT_NOT_ORIGINAL',
        errorMessage: '找不到真实裁剪框，拒绝继续（不能把 videoWidth 当目标比例）',
        media: { ...baseMedia, cropMode: 'crop-frame-missing', cropCandidates },
      });
    }
    if (srcRatio > 0 && Math.abs(cropFrame.ratio - srcRatio) / srcRatio > 0.01) {
      return out('NEEDS_MANUAL', {
        errorCode: 'E_ASPECT_NOT_ORIGINAL',
        errorMessage: `真实裁剪框比例 ${cropFrame.width}×${cropFrame.height} 与源片 ${sourceMedia.aspect} 不一致；拒绝执行 Next`,
        media: {
          ...baseMedia,
          cropSelected: true,
          cropVerified: false,
          finalWidth: cropFrame.width,
          finalHeight: cropFrame.height,
          finalAspect: `${cropFrame.width}:${cropFrame.height}`,
          cropMode: 'crop-frame-ratio-mismatch',
          cropCandidates,
        },
      });
    }
    const selectedLabel = cropInfo.selectedLabel || (cropInfo.original ? normLabel(cropInfo.original) : `裁剪框 ${cropFrame.width}×${cropFrame.height}`);
    const cropSelected = true;
    const media: any = {
      ...baseMedia,
      cropSelected: true,
      cropVerified: true,
      finalWidth: cropFrame.width,
      finalHeight: cropFrame.height,
      finalAspect: `${cropFrame.width}:${cropFrame.height}`,
      cropRect: { width: cropFrame.width, height: cropFrame.height, ratio: cropFrame.ratio },
      cropCandidates,
      selectedLabel,
      cropEvidence,
    };
    // 裁剪页证据截图：由扩展后台抓取当前可见页并写入 evidence（失败不阻断，但记录到 media/log）
    try {
      const ext = (globalThis as any).chrome;
      if (ext?.runtime?.sendMessage) {
        const shot: any = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ ok: false, error: 'evidence-timeout' }), 15000);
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

    const caption = await waitFor(() => pickCaption(), 120000, 'caption');
    try {
      const editable = Array.from(document.querySelectorAll("[contenteditable='true'], textarea"))
        .filter((el) => visible(el))
        .map((el) => `${el.tagName}[aria=${el.getAttribute('aria-label') || ''}|ph=${el.getAttribute('placeholder') || ''}|text=${String(el.textContent || (el as HTMLTextAreaElement).value || '').slice(0, 80).replace(/\n/g, ' ')}]`);
      log(`caption 目标：${caption.tagName} aria=${caption.getAttribute('aria-label') || ''} placeholder=${caption.getAttribute('placeholder') || ''} role=${caption.getAttribute('role') || ''} text=${String(caption.textContent || '').slice(0, 120).replace(/\n/g, ' ')}`);
      log(`可见可编辑元素：${editable.slice(0, 8).join(' || ')}`);
    } catch {
      /* diagnostic only */
    }
    const text = [ctx.title, ctx.description, ...(ctx.options?.tags || []).map((t: string) => `#${t}`)]
      .filter(Boolean)
      .join('\n')
      .slice(0, 2200);
    const expectedCaption = text.trim();
    let actualCaption = '';
    if (expectedCaption) actualCaption = await fill(caption, expectedCaption);
    const captionOk =
      !expectedCaption ||
      (actualCaption.length >= Math.floor(expectedCaption.length * 0.95) &&
        actualCaption.includes(expectedCaption.slice(0, 24)));
    media.captionExpectedLength = expectedCaption.length;
    media.captionActualLength = actualCaption.length;
    media.captionVerified = captionOk;
    log(`分享前文案校验：实际 ${actualCaption.length} / 预期 ${expectedCaption.length}（${captionOk ? '通过' : '不通过'}）`);
    if (!captionOk) {
      const clipped = actualCaption.slice(0, 300);
      return out('NEEDS_MANUAL', {
        errorCode: 'E_CAPTION_NOT_FILLED',
        errorMessage: `分享前文案未可靠写入（实际 ${actualCaption.length}/${expectedCaption.length}）：${clipped || '空'}`,
        media,
      });
    }

    const share = byText(texts.share || ['Share', '分享']);
    if (!share) {
      return out('NEEDS_MANUAL', {
        errorCode: 'E_SHARE_NOT_FOUND',
        errorMessage: '未找到 Instagram 分享按钮，拒绝在文案未确认时提交',
        media,
      });
    }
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
    const finalUrl = location.href;
    const onPostPage = /\/(?:p|reel)\//.test(location.pathname);
    const captionSeen = !expectedCaption || ((document.body?.innerText || '').includes(expectedCaption.slice(0, 24)) || (document.body?.innerText || '').includes(expectedCaption.slice(-24)));
    media.captionAfterPublish = captionSeen;
    media.captionAfterPublishChecked = onPostPage;
    if (success && expectedCaption && onPostPage && !captionSeen) {
      return out('NEEDS_MANUAL', {
        resultUrl: finalUrl,
        errorCode: 'E_CAPTION_MISSING_AFTER_PUBLISH',
        errorMessage: '成片页面未读到分享前确认的文案，停止自动判定成功',
        media,
      });
    }
    if (success) return out('SUCCESS', { resultUrl: finalUrl, media, message: '发布成功，等待主页回读确认' });
    return out('UNVERIFIED', { resultUrl: finalUrl, media, message: '已提交，等待主页回读确认' });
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
  const expectedCaption = [ctx?.title, ctx?.description, ...(ctx?.options?.tags || []).map((t: string) => `#${t}`)]
    .filter(Boolean)
    .join('\n')
    .trim();
  const validatePostCaption = async (url: string): Promise<{ ok: boolean | null; detail: string }> => {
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
      // Reels 的 og:description 常是点赞/评论统计，caption 位于页面 JSON；两者都没有才判定缺失。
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
        const captionCheck = await validatePostCaption(url);
        log(`发布后文案验证：${captionCheck.ok === null ? '不可用' : captionCheck.ok ? '通过' : '不通过'}（${captionCheck.detail}）`);
        if (captionCheck.ok !== true) {
          return out('NEEDS_MANUAL', {
            resultUrl: url,
            media,
            errorCode: 'E_CAPTION_MISSING_AFTER_PUBLISH',
            errorMessage: '回读发现新帖，但成片页面文案与分享前内容不一致；请人工核对',
            readbackMode: 'baseline+caption',
            baselineCount: baseline.size,
            postCount: currentCount,
            captionVerification: captionCheck.detail,
          });
        }
        return out('SUCCESS', {
          resultUrl: url,
          media,
          readbackMode: 'baseline+caption',
          baselineCount: baseline.size,
          postCount: currentCount,
          captionVerified: captionCheck.ok === true,
          captionVerification: captionCheck.detail,
          message: '发布成功，回读按基线确认新增内容且文案一致',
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

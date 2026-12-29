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

  /** 自定义元素内部按钮的尺寸可能为 0，需同时检查 shadow host 祖先是否可见 */
  const styleVisible = (el: Element | null): boolean => {
    if (!el) return false;
    let cur: any = el;
    for (let i = 0; i < 8 && cur; i += 1) {
      if (cur.nodeType === 1) {
        try {
          const cs = getComputedStyle(cur);
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') {
            return false;
          }
          if (parseFloat(cs.opacity || '1') === 0) return false;
        } catch {
          /* ignore */
        }
        if (cur.hasAttribute && (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true')) {
          return false;
        }
      }
      cur = cur.parentElement || (cur.getRootNode && (cur.getRootNode() as any)?.host) || null;
    }
    return true;
  };

  const visibleDeep = (el: Element | null): boolean => {
    if (!el || !styleVisible(el)) return false;
    let cur: any = el;
    for (let i = 0; i < 5 && cur; i += 1) {
      if (cur.getBoundingClientRect) {
        const rect = cur.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) return true;
      }
      cur = cur.parentElement || (cur.getRootNode && (cur.getRootNode() as any)?.host) || null;
    }
    return false;
  };

  /** 跨 open shadow root 收集节点：YouTube Studio 大量使用自定义元素 */
  const deepQueryAll = (selector: string): HTMLElement[] => {
    const out: HTMLElement[] = [];
    const visited = new Set<any>();
    const walk = (root: any) => {
      if (!root || visited.has(root)) return;
      visited.add(root);
      try {
        root.querySelectorAll(selector).forEach((el: HTMLElement) => out.push(el));
      } catch {
        /* ignore */
      }
      try {
        root.querySelectorAll('*').forEach((el: any) => {
          if (el && el.shadowRoot) walk(el.shadowRoot);
        });
      } catch {
        /* ignore */
      }
    };
    walk(document);
    return out;
  };

  const query = (selectorKey: string): HTMLElement | null => {
    const raw = selectors[selectorKey];
    if (!raw) return null;
    const list: string[] = Array.isArray(raw) ? raw : [String(raw)];
    for (const selector of list) {
      const nodes = deepQueryAll(selector);
      if (!nodes.length) continue;
      const hit = nodes.find((node) => visibleDeep(node));
      if (hit) return hit;
      log(`候选选择器命中 ${nodes.length} 个节点但均不可见：${selector}`);
    }
    return null;
  };

  /** 语义兜底：按容器 id / aria-label / placeholder 查找标题或描述输入框 */
  const findEditableByKind = (kind: 'title' | 'description'): HTMLElement | null => {
    const hint = kind === 'title' ? /标题|\btitle\b/i : /说明|描述|description/i;
    const containerId = kind === 'title' ? 'title-textarea' : 'description-textarea';
    const nodes = deepQueryAll('[contenteditable="true"], textarea, [role="textbox"]');
    const inContainer = nodes.find(
      (el) =>
        el.closest(`#${containerId}`) ||
        (el.id === 'textbox' && !!el.closest(`#${containerId}`))
    );
    if (inContainer) return inContainer;
    return (
      nodes.find((el) => {
        const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''} ${
          el.getAttribute('name') || ''
        }`;
        return hint.test(label) && visible(el);
      }) || null
    );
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
    const nodes = deepQueryAll(
      'button, ytcp-button, tp-yt-paper-button, tp-yt-paper-radio-button, [role="button"], [role="radio"]'
    ) as HTMLElement[];
    const hay = (el: HTMLElement) =>
      `${(el.textContent || '').trim()} ${(el.getAttribute('aria-label') || '').trim()} ${
        (el.getAttribute('title') || '').trim()
      }`
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
    // 只匹配最内层/最贴近文本的可见节点，避免点到外层容器
    const usable = nodes.filter((el) => visibleDeep(el) && hay(el).length > 0);
    const exact = usable.filter((el) =>
      candidates.some((candidate) => hay(el) === candidate.toLowerCase())
    );
    if (exact.length) {
      exact.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length);
      return exact[0];
    }
    const partial = usable.filter((el) =>
      candidates.some((candidate) => {
        const h = hay(el);
        return h.includes(candidate.toLowerCase()) && h.length <= candidate.length + 12;
      })
    );
    if (partial.length) {
      partial.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length);
      return partial[0];
    }
    return null;
  };

  const isDisabled = (el: HTMLElement | null): boolean => {
    if (!el) return true;
    let cur: any = el;
    for (let i = 0; i < 4 && cur; i += 1) {
      if (cur.getAttribute && cur.getAttribute('aria-disabled') === 'true') return true;
      if (cur.disabled === true) return true;
      if (cur.hasAttribute && cur.hasAttribute('disabled')) return true;
      cur = cur.parentElement || (cur.getRootNode && (cur.getRootNode() as any)?.host) || null;
    }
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

  /** YouTube 页面 CSP 严格，优先由扩展后台代取视频并按分片回传 */
  const toFile = async (url: string, fileName: string, fallbackType: string): Promise<File> => {
    const ext = (globalThis as any).chrome;
    if (ext?.runtime?.connect) {
      log('通过扩展后台拉取视频');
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
              resolve(new File([out], fileName, { type: fallbackType }));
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

  /** 版权/禁播/受限提示：上传向导或Studio内容页出现时立即转人工，不再继续发布。 */
  const detectCopyright = (): string | null => {
    const raw = (document.body?.innerText || '').replace(/\s+/g, ' ');
    if (/已禁播|版权持有者设定的限制|此视频包含已声明版权的内容|已声明版权的内容|版权声明|content id claims?|copyright claim|视频受限/i.test(raw)) {
      return 'YouTube 检测到版权声明/禁播/受限提示，需人工处理后再继续';
    }
    return null;
  };

  const detectBlocking = (): string | null => {
    const bodyText = (document.body?.innerText || '').toLowerCase();
    if (location.hostname.includes('accounts.google.com')) return 'E_ACCOUNT_OFFLINE';
    if (bodyText.includes('verify it') || bodyText.includes('验证') || bodyText.includes('unusual traffic')) {
      return 'E_CAPTCHA';
    }
    return null;
  };

  /** 频道当日上传额度用完时 Studio 会停在详情页并提示“已达到每日上传数上限”，无法继续下一步 */
  const detectUploadLimit = (): string | null => {
    const raw = (document.body?.innerText || '').replace(/\s+/g, ' ');
    const lower = raw.toLowerCase();
    if (/每日上传数上限|已达到每日上传|达到每日上传上限|上传额度已用完|上传数量已达上限/.test(raw)) {
      return 'YouTube 已提示：已达到每日上传数上限，需完成一次性验证或等待 24 小时后再上传';
    }
    if (/daily upload limit|upload limit reached|reached your daily upload|upload limit has been reached/.test(lower)) {
      return 'YouTube 已提示：已达到每日上传数上限（daily upload limit），需完成验证或等待 24 小时后再上传';
    }
    return null;
  };

  /** 选择“公开”可见性并校验选中状态；找不到或未选中则返回 false */
  const selectPublic = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const radio =
        query('visibilityPublic') ||
        (deepQueryAll('tp-yt-paper-radio-button, ytcp-radio-button, [role="radio"]').find((el) => {
          const text = (el.textContent || '').trim().toLowerCase();
          if (!visibleDeep(el)) return false;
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

  /** 判断页面是否仍在上传/处理（新版 Studio 底部状态条） */
  const uploadBusy = (): string | null => {
    const nodes = deepQueryAll('span, ytcp-ve, div, tp-yt-paper-item, ytcp-uploads-progress');
    for (const el of nodes) {
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!t || t.length > 90) continue;
      // 仅认“起始即状态”的文案，避免把已完成步骤容器（含“处理完毕/版权检查”）误判为处理中
      if (/处理完毕|上传完毕|视频上传完毕|已完成版权|版权检查完毕/.test(t)) continue;
      if (
        !/^(正在上传|上传中|正在处理|处理中|正在检查|检查中|还剩\s*\d|Uploading|Processing|Checking)/i.test(t) &&
        !/已完成\s*\d+%|还剩\s*\d+\s*秒/.test(t)
      ) {
        continue;
      }
      if (!visibleDeep(el)) continue;
      return t;
    }
    return null;
  };

  /** 视频元素步骤：若未选择受众，默认选“不是面向儿童的”以满足必填项 */
  const ensureNotKids = async (): Promise<void> => {
    const radios = deepQueryAll('tp-yt-paper-radio-button, ytcp-radio-button, [role="radio"]').filter(
      (el) => visibleDeep(el)
    ) as HTMLElement[];
    const isChecked = (el: HTMLElement) =>
      el.getAttribute('aria-checked') === 'true' ||
      el.hasAttribute('checked') ||
      !!el.querySelector('[aria-checked="true"], [checked], input:checked');
    const kids = radios.filter((el) => {
      const t = (el.textContent || '').trim();
      return /面向儿童|made for kids/i.test(t) && !/不是面向儿童|not made for kids/i.test(t);
    });
    if (!kids.length) return;
    const notKids = radios.find((el) => /不是面向儿童|not made for kids/i.test(el.textContent || ''));
    // 已选“是”或已选“不是”都不再重复点击，避免反复重渲染影响上传
    if (kids.some(isChecked) || (notKids && isChecked(notKids))) return;
    if (notKids) {
      await click(notKids, 'notKids');
      log('已选择“不是面向儿童的”受众');
      await sleep(600);
    }
  };

  /** 选择“排期/定时发布”并填写日期、时间；任一步无法确认都返回失败，避免误立即发布 */
  const selectSchedule = async (iso: string, tz: string): Promise<{ ok: boolean; code?: string; message?: string }> => {
    const radios = deepQueryAll('tp-yt-paper-radio-button, ytcp-radio-button, [role="radio"]') as HTMLElement[];
    const schedRadio =
      (query('visibilitySchedule') as HTMLElement | null) ||
      radios.find((el) => {
        if (!visibleDeep(el)) return false;
        const t = (el.textContent || '').trim().toLowerCase();
        if (/unlisted|private|不公开|私享/.test(t)) return false;
        return /schedule|排期|定时/.test(t);
      }) ||
      null;
    if (!schedRadio) return { ok: false, code: 'E_SCHEDULE_UI', message: '未找到“排期/定时发布”选项，请人工确认' };
    const schedClickable =
      (schedRadio.querySelector('#radioLabel, #radio-container, [role="radio"]') as HTMLElement | null) || schedRadio;
    const schedChecked = () =>
      schedRadio.getAttribute('aria-checked') === 'true' ||
      schedRadio.hasAttribute('checked') ||
      !!schedRadio.querySelector('[aria-checked="true"], [checked]');
    if (!schedChecked()) {
      schedClickable.scrollIntoView({ block: 'center' });
      schedClickable.click();
      await sleep(900);
    }
    if (!schedChecked()) return { ok: false, code: 'E_SCHEDULE_UI', message: '“排期/定时发布”选项未能选中' };

    let parts: Record<string, string> = {};
    try {
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz || 'Asia/Shanghai',
        hour12: false,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
        .formatToParts(new Date(iso))
        .forEach((p) => {
          parts[p.type] = p.value;
        });
    } catch {
      return { ok: false, code: 'E_SCHEDULE_UI', message: '无法计算排期时间' };
    }
    const yyyy = parts.year;
    const mm = parts.month;
    const dd = parts.day;
    let hour24 = Number(parts.hour);
    if (hour24 === 24) hour24 = 0;
    const hh = String(hour24).padStart(2, '0');
    const mi = parts.minute;

    const isEditableInput = (el: HTMLElement): boolean => {
      if (!visible(el)) return false;
      const input = el as HTMLInputElement;
      const type = (input.type || 'text').toLowerCase();
      if (['radio', 'checkbox', 'file', 'hidden', 'submit', 'button', 'search'].includes(type)) return false;
      if (el.closest('#title-textarea, #description-textarea, #tags-container')) return false;
      const hint = `${el.id} ${el.getAttribute('name') || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''}`;
      if (/标题|\btitle\b|说明|描述|description/i.test(hint)) return false;
      return true;
    };
    const attrText = (el: HTMLElement) =>
      `${el.id} ${el.getAttribute('name') || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''}`;

    const allInputs = deepQueryAll('input, textarea').filter(isEditableInput) as HTMLInputElement[];
    let dateInput =
      (query('scheduleDate') as HTMLInputElement | null) ||
      allInputs.find((el) => /date|日期|mm\/dd|dd\/mm|yyyy/i.test(attrText(el))) ||
      null;
    let timeInput =
      (query('scheduleTime') as HTMLInputElement | null) ||
      allInputs.find((el) => /time|时间|hh|am\/pm/i.test(attrText(el))) ||
      null;
    if (!dateInput || !timeInput) {
      const picker = deepQueryAll('ytcp-datetime-picker, ytcp-scheduling-options, [class*="datetime-picker"]').find((el) => visible(el));
      if (picker) {
        const inner = Array.from(picker.querySelectorAll('input')).filter((el) => isEditableInput(el as HTMLElement)) as HTMLInputElement[];
        if (inner.length >= 2) {
          dateInput = dateInput || inner[0];
          timeInput = timeInput || inner[1];
        }
      }
    }
    if (!dateInput || !timeInput) {
      return { ok: false, code: 'E_SCHEDULE_SELECTOR', message: '未找到排期日期/时间输入框，请人工确认' };
    }

    const dateHint = attrText(dateInput).toLowerCase();
    let dateValue: string;
    if (/mm\/dd|month\/day/.test(dateHint)) dateValue = `${mm}/${dd}/${yyyy}`;
    else if (/dd\/mm/.test(dateHint)) dateValue = `${dd}/${mm}/${yyyy}`;
    else if (/yyyy[-/.]mm|yyyy/.test(dateHint)) dateValue = `${yyyy}-${mm}-${dd}`;
    else if (/^zh|^ja/i.test(navigator.language)) dateValue = `${yyyy}/${mm}/${dd}`;
    else dateValue = `${mm}/${dd}/${yyyy}`;

    const timeHint = attrText(timeInput).toLowerCase();
    let timeValue: string;
    if (/am|pm|上午|下午/i.test(timeHint) || (!/(24)/.test(timeHint) && /^en/i.test(navigator.language))) {
      const ampm = hour24 >= 12 ? 'PM' : 'AM';
      const h12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
      timeValue = `${String(h12).padStart(2, '0')}:${mi} ${ampm}`;
    } else {
      timeValue = `${hh}:${mi}`;
    }

    const setInputValue = async (el: HTMLInputElement, value: string): Promise<void> => {
      el.focus();
      el.scrollIntoView({ block: 'center' });
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(350);
    };
    await setInputValue(dateInput, dateValue);
    await setInputValue(timeInput, timeValue);
    // 点击空白处提交选择器
    const bodyEl = document.body as HTMLElement;
    bodyEl.click();
    await sleep(600);
    const dateNow = String(dateInput.value || '').trim();
    const timeNow = String(timeInput.value || '').trim();
    if (!dateNow || !timeNow) {
      return { ok: false, code: 'E_SCHEDULE_UI', message: `排期日期/时间未能写入（date="${dateNow}" time="${timeNow}"）` };
    }
    log(`排期已填写：${dateNow} ${timeNow}（时区 ${tz || 'Asia/Shanghai'}）`);
    return { ok: true };
  };

  try {
    log(`开始执行 YouTube 发布，任务 ${ctx.jobId}`);

    await sleep(1500);
    const limitAtStart = detectUploadLimit();
    if (limitAtStart) {
      log(`检测到上传额度限制：${limitAtStart}`);
      return result('FAILED', { errorCode: 'E_UPLOAD_LIMIT', errorMessage: limitAtStart });
    }
    const copyrightAtStart = detectCopyright();
    if (copyrightAtStart) {
      log(`检测到版权/禁播提示：${copyrightAtStart}`);
      return result('NEEDS_MANUAL', { errorCode: 'E_COPYRIGHT_CLAIM', errorMessage: copyrightAtStart });
    }
    const blocking = detectBlocking();
    if (blocking === 'E_ACCOUNT_OFFLINE') {
      return result('NEEDS_LOGIN', { errorCode: 'E_ACCOUNT_OFFLINE', errorMessage: 'YouTube 未登录' });
    }
    if (blocking === 'E_CAPTCHA') {
      return result('NEEDS_MANUAL', { errorCode: 'E_CAPTCHA', errorMessage: '需要人工处理验证码' });
    }

    const fileInput = await waitFor(
      () =>
        (deepQueryAll(selectors.fileInput || 'input[type=file]') as HTMLElement[])
          .filter((el) => visible(el) || (el as HTMLInputElement).type === 'file')
          .map((el) => el as HTMLInputElement)[0] || null,
      60000,
      'fileInput'
    );

    // 上传限额预检：注入文件前再确认一次 Studio 是否已弹出每日上限提示/额度横幅，命中则立即终止，不拉取、不上传
    await sleep(1200);
    const limitBeforeUpload = detectUploadLimit();
    if (limitBeforeUpload) {
      log(`上传前额度预检命中：${limitBeforeUpload}`);
      return result('FAILED', { errorCode: 'E_UPLOAD_LIMIT', errorMessage: limitBeforeUpload });
    }
    log('找到文件输入框，开始拉取本地视频');
    const videoFile = await toFile(ctx.videoUrl, `${ctx.title || 'video'}.mp4`, 'video/mp4');
    log(`视频已获取，大小 ${(videoFile.size / 1024 / 1024).toFixed(1)} MB`);
    assignFile(fileInput as HTMLInputElement, videoFile);

    // 等待详情表单出现（标题输入框）：45 秒内命中，避免长时间占用租约
    log(`等待详情表单，当前页面：${location.href.slice(0, 160)}`);
    const titleEl = await waitFor(
      () => query('title') || findEditableByKind('title'),
      45000,
      'title'
    );
    log('详情表单已出现');

    const title = String(ctx.title || '').slice(0, 100);
    if (title) await fillEditable(titleEl, title);
    const descEl = query('description') || findEditableByKind('description');
    if (descEl && ctx.description) await fillEditable(descEl, String(ctx.description).slice(0, 5000));
    else if (!descEl && ctx.description) log('提示：未找到描述输入框，仅填写标题');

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

    // 逐步点击“继续/下一步”，上传/处理未完成时先等待，直到进入“公开范围”步骤
    const nextTexts = [...(texts.next || ['Next', '下一步']), '继续', 'Continue'];
    const publishTexts = ['发布', 'Publish'];
    let onVisibilityStep = false;
    let stepsClicked = 0;
    let lastWaitNote = 0;
    const stepDeadline = Date.now() + 14 * 60 * 1000;
    while (Date.now() < stepDeadline) {
      const limitNow = detectUploadLimit();
      if (limitNow) {
        log(`检测到上传额度限制，提前结束：${limitNow}`);
        return result('FAILED', { errorCode: 'E_UPLOAD_LIMIT', errorMessage: limitNow });
      }
      const copyrightNow = detectCopyright();
      if (copyrightNow) {
        log(`检测到版权/禁播提示，提前结束：${copyrightNow}`);
        return result('NEEDS_MANUAL', { errorCode: 'E_COPYRIGHT_CLAIM', errorMessage: copyrightNow });
      }
      await ensureNotKids();
      const visRadios = deepQueryAll(
        'tp-yt-paper-radio-button, ytcp-radio-button, [role="radio"]'
      ).filter(
        (el) =>
          visibleDeep(el) &&
          /公开|私享|不公开|private|unlisted|schedule|排期|定时/i.test(el.textContent || '')
      );
      if (visRadios.length) {
        onVisibilityStep = true;
        log('已进入公开范围步骤');
        break;
      }
      const busy = uploadBusy();
      if (busy) {
        log(`等待上传/处理完成：${busy.slice(0, 56)}`);
        await sleep(3000);
        continue;
      }
      if (stepsClicked >= 8) break;
      const nextBtn = buttonByText(nextTexts);
      if (!nextBtn || isDisabled(nextBtn)) {
        if (Date.now() - lastWaitNote > 15000) {
          lastWaitNote = Date.now();
          log(
            nextBtn
              ? `继续按钮暂不可用，等待上传/检查完成（已点击 ${stepsClicked} 步）`
              : `未找到继续/下一步按钮，等待页面就绪（已点击 ${stepsClicked} 步）`
          );
        }
        await sleep(2000);
        continue;
      }
      await click(nextBtn, `next-${stepsClicked + 1}`);
      stepsClicked += 1;
      const label = `${nextBtn.textContent || ''} ${nextBtn.getAttribute('aria-label') || ''}`.trim();
      log(`已点击继续/下一步 ${stepsClicked}（${label.slice(0, 20)}）`);
      await sleep(2500);
    }
    if (!onVisibilityStep) {
      return result('NEEDS_MANUAL', {
        errorCode: 'E_SELECTOR:visibility',
        errorMessage: '未能进入公开范围步骤（上传处理超时或向导按钮不可用）',
        resultUrl: location.href,
      });
    }

    /** 等待上传/处理结束且目标按钮可用（避免上传未完成时点击“保存”导致草稿/内容丢失） */
    const waitActionButton = async (
      candidates: string[],
      timeoutMs: number,
      label: string
    ): Promise<HTMLElement | null> => {
      const deadline = Date.now() + timeoutMs;
      let lastNote = 0;
      while (Date.now() < deadline) {
        const busy = uploadBusy();
        const btn = buttonByText(candidates);
        if (btn && visibleDeep(btn) && !isDisabled(btn) && !busy) return btn;
        if (Date.now() - lastNote > 12000) {
          lastNote = Date.now();
          const cur = btn
            ? `${btn.textContent || ''} ${btn.getAttribute('aria-label') || ''}`
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 20)
            : '未出现';
          log(`等待${label}按钮：当前=${cur}${busy ? `，状态=${busy.slice(0, 28)}` : ''}`);
        }
        await sleep(2500);
      }
      return null;
    };

    const scheduleAtRaw = String(ctx.options?.publishAt || ctx.publishAt || '');
    const scheduleRequested = Boolean(
      (ctx.options?.nativeSchedule || ctx.nativeSchedule) && scheduleAtRaw && !Number.isNaN(Date.parse(scheduleAtRaw))
    );
    if (scheduleRequested) {
      const scheduled = await selectSchedule(scheduleAtRaw, String(ctx.options?.timezone || ctx.timezone || 'Asia/Shanghai'));
      if (!scheduled.ok) {
        return result('NEEDS_MANUAL', {
          errorCode: scheduled.code || 'E_SCHEDULE_UI',
          errorMessage: scheduled.message || '设置原生定时失败，请人工确认后再发布',
          resultUrl: location.href,
        });
      }
      log('已设置原生定时发布');
      const scheduleBtn = await waitActionButton(
        ['安排时间', 'Schedule', '排期', '定时发布', '发布', 'Publish'],
        6 * 60 * 1000,
        '排期发布'
      );
      if (!scheduleBtn) {
        return result('NEEDS_MANUAL', {
          errorCode: 'E_SELECTOR:schedule',
          errorMessage: '已填写排期时间，但未等到可用的“安排时间/定时发布”按钮',
          resultUrl: location.href,
        });
      }
      await click(scheduleBtn, 'schedule');
      log('已点击排期发布，交由执行器核验结果');
      return result('UNVERIFIED', {
        resultUrl: location.href,
        message: `已提交排期发布（计划发布时间 ${scheduleAtRaw}）`,
        stage: 'scheduled',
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

    const publishBtn = await waitActionButton(publishTexts, 8 * 60 * 1000, '发布');
    if (!publishBtn) {
      return result('NEEDS_MANUAL', {
        errorCode: 'E_SELECTOR:publish',
        errorMessage: '已选择公开可见，但上传/处理完成前未出现可用的“发布”按钮，未提交',
        resultUrl: location.href,
      });
    }
    const pubLabel = `${publishBtn.textContent || ''} ${publishBtn.getAttribute('aria-label') || ''}`.trim();
    await click(publishBtn, 'publish');
    log(`已点击发布按钮（${pubLabel.slice(0, 20)}），交由执行器核验结果`);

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
  const deepQueryAll = (selector: string): Element[] => {
    const result: Element[] = [];
    const seen = new Set<Element>();
    const walk = (root: Document | ShadowRoot | Element) => {
      try {
        root.querySelectorAll(selector).forEach((el) => {
          if (!seen.has(el)) {
            seen.add(el);
            result.push(el);
          }
        });
      } catch {
        /* ignore */
      }
      try {
        root.querySelectorAll('*').forEach((el) => {
          if ((el as HTMLElement).shadowRoot) walk((el as HTMLElement).shadowRoot as ShadowRoot);
        });
      } catch {
        /* ignore */
      }
    };
    walk(document);
    return result;
  };
  const isDraftRow = (el: HTMLElement): boolean =>
    /草稿|draft|正在上传|上传已中断|待处理|uploading|即将开始检查/.test(normalize(el.innerText || ''));
  const isScheduledRow = (el: HTMLElement): boolean =>
    /scheduled|已排期|定时发布/.test(normalize(el.innerText || ''));
  const nativeRequested = Boolean(ctx.nativeSchedule);
  const findRow = (): HTMLElement | null => {
    const rows = deepQueryAll('ytcp-video-row, tr, [role="row"]') as HTMLElement[];
    const matched = rows.filter((r) => {
      const t = normalize(r.innerText || '');
      return !!title && t.includes(title);
    });
    if (!matched.length) return null;
    // 同名旧草稿/上传中断的条目可能排在新发布的视频前面，优先选择已发布/已排期的行
    const ready = matched.filter((r) => !isDraftRow(r));
    const pool = ready.length ? ready : matched;
    if (nativeRequested) {
      // 原生排期：优先匹配“已排期”行，避免把同名旧公开视频误当成排期结果
      return pool.find((r) => isScheduledRow(r)) || pool[0];
    }
    if (isScheduledRow(pool[0]) && pool.some((r) => !isScheduledRow(r))) {
      return pool.find((r) => !isScheduledRow(r)) as HTMLElement;
    }
    return pool[0];
  };

  try {
    log(`开始核验 YouTube 发布结果，任务 ${ctx.jobId}，页面 ${location.pathname}`);
    if (location.hostname.includes('accounts.google.com')) {
      return out('NEEDS_LOGIN', { errorCode: 'E_ACCOUNT_OFFLINE', errorMessage: '核验时跳转到 Google 登录页' });
    }
    const deadline = Date.now() + 90000;
    let row: HTMLElement | null = null;
    let text = '';
    let shortTabClicked = false;
    let firstLoopAt = Date.now();
    while (Date.now() < deadline) {
      row = findRow();
      if (row && !isDraftRow(row)) {
        text = normalize(row.innerText || '');
        if (!/processing|处理中|uploading|上传中/.test(text)) break;
      } else if (!shortTabClicked && Date.now() - firstLoopAt > 8000) {
        // 竖屏短视频在 Studio 中归入 Shorts 标签，普通视频列表默认不展示
        const tab = deepQueryAll('tp-yt-paper-tab, ytcp-tab, [role="tab"]').find(
          (el) => /^shorts$/i.test(((el.textContent || '').trim()))
        ) as HTMLElement | undefined;
        if (tab) {
          tab.click();
          shortTabClicked = true;
          log('视频列表未找到已发布行，切换 Shorts 标签核验');
          await sleep(4000);
          continue;
        }
      }
      await sleep(1200);
    }
    if (!row) {
      log(`未在内容列表找到标题匹配的视频：${title || '(空标题)'}`);
      return out('UNVERIFIED', {
        resultUrl: location.href,
        message: '未在 YouTube Studio 内容列表找到该视频，请人工确认',
      });
    }
    text = normalize(row.innerText || '');
    log(`已找到视频行：${text.slice(0, 200)}`);
    let videoId = '';
    let isShort = false;
    const link = row.querySelector(
      'a#video-title-link, a[href*="/video/"], a[href*="/shorts/"]'
    ) as HTMLAnchorElement | null;
    const href = link?.getAttribute('href') || '';
    const m = href.match(/\/(video|shorts)\/([\w-]+)/);
    if (m) {
      videoId = m[2];
      isShort = m[1] === 'shorts';
    }
    let visibility = '未知';
    if (/unlisted|不公开/.test(text)) visibility = '不公开列出';
    else if (/\bprivate\b|私享/.test(text)) visibility = '私享';
    else if (/draft|草稿/.test(text)) visibility = '草稿';
    else if (/scheduled|已排期|定时发布/.test(text)) visibility = '已排期';
    else if (/\bpublic\b/.test(text) || /公开/.test(text)) visibility = '公开';
    const processing = /processing|处理中|uploading|上传中/.test(text);
    const resultUrl = videoId
      ? isShort
        ? `https://www.youtube.com/shorts/${videoId}`
        : `https://youtu.be/${videoId}`
      : location.href;
    if (/已禁播|版权受限|版权声明|content id claims?|copyright claim|视频受限/i.test(text)) {
      log(`核验发现版权/禁播/受限状态：${text.slice(0, 200)}`);
      return out('NEEDS_MANUAL', {
        errorCode: 'E_COPYRIGHT_BLOCKED',
        errorMessage: '视频已上传但被版权声明/禁播/限制播放，需人工处理',
        resultUrl,
        visibility,
      });
    }
    if (processing) {
      log(`视频存在但仍在处理中，可见性=${visibility}`);
      return out('UNVERIFIED', {
        resultUrl,
        message: `视频已上传但仍在处理中（可见性：${visibility}）`,
      });
    }
    if (nativeRequested && visibility !== '已排期') {
      log(`原生排期未回读确认：可见性=${visibility}`);
      return out('NEEDS_MANUAL', {
        errorCode: 'E_SCHEDULE_NOT_VERIFIED',
        errorMessage: `原生排期未回读确认（平台状态：${visibility}），视频可能未按排期设置，请人工核对`,
        resultUrl,
        visibility,
      });
    }
    if (visibility === '私享' || visibility === '草稿' || visibility === '未知') {
      log(`视频未公开发布：可见性=${visibility}`);
      const code = visibility === '私享' ? 'E_PRIVATE_VIDEO' : visibility === '草稿' ? 'E_DRAFT_NOT_PUBLISHED' : 'E_NOT_PUBLIC';
      return out('NEEDS_MANUAL', {
        errorCode: code,
        errorMessage: `视频已保存但未公开发布（可见性：${visibility}）`,
        resultUrl,
        visibility,
      });
    }
    return out('SUCCESS', {
      resultUrl,
      message: `已在内容管理找到视频（可见性：${visibility}）`,
      visibility,
      scheduleVerified: nativeRequested && visibility === '已排期',
    });
  } catch (error: any) {
    log(`核验失败：${error?.message || error}`);
    return out('UNVERIFIED', {
      resultUrl: location.href,
      message: `核验异常：${String(error?.message || error).slice(0, 160)}`,
    });
  }
}

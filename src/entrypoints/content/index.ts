import { installGlobalRuntimeErrorListeners } from '@/utils/runtimeErrors';
import {
  detectOtpInputGroups,
  discoverOtpCandidates,
  measureOtpGroup,
  MFA_METHOD_SELECTOR,
  type DetectedOtpGroup as OtpGroup
} from '@/utils/otpInputDom';
import { readQrElementSource, readQrImageSource, readPageQrSources } from '@/utils/qrImage';
import { withQrTimeout, type NormalizedPoint } from '@/utils/qrScan';

interface ContentSecret {
  id?: string;
  type?: 'totp' | 'hotp';
  period?: number;
  secret?: string;
  site: string;
  name?: string;
  digits?: number;
}

interface GroupButtonEntry {
  group: OtpGroup;
  button: HTMLDivElement;
}

interface GenerateCodeResponse {
  code: string;
  remainingSeconds: number;
}

interface QrScanCandidate {
  id: string;
  label: string;
  rect: { x: number; y: number; width: number; height: number };
}

installGlobalRuntimeErrorListeners('content', window, {
  ignoreExternalScriptErrors: true
});

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: true,
  matchAboutBlank: true,
  runAt: 'document_start',
  main(ctx) {
    const groupButtons = new Map<HTMLInputElement, GroupButtonEntry>();
    let currentSecrets: ContentSecret[] = [];
    let currentUrl = window.location.href;
    let domObserver: MutationObserver | null = null;
    let layoutObserver: MutationObserver | null = null;
    let detectedGroups: OtpGroup[] = [];
    let detectionEvents: AbortController | undefined;
    let detectionFrame: number | undefined;
    let rescanInputs = false;
    let fetchRevision = 0;
    let needsRefresh = true;
    let qrOverlay: HTMLDivElement | null = null;
    let qrOverlayCleanup: (() => void) | null = null;

    function injectStyles() {
      if (document.getElementById('openpass-content-styles')) {
        return;
      }
      const style = document.createElement('style');
      style.id = 'openpass-content-styles';
      style.textContent = CONTENT_STYLES;
      (document.head || document.documentElement).appendChild(style);
    }

    function closeSelector() {
      const selector = document.querySelector<HTMLDivElement>('.openpass-selector');
      if (!selector) {
        return;
      }

      clearSelectorInterval(selector);
      selector.remove();
    }

    function removeAllButtons() {
      closeSelector();
      Array.from(groupButtons.keys()).forEach((anchor) => {
        removeGroupButton(anchor);
      });
    }

    async function fetchSecrets() {
      needsRefresh = true;
      if (document.hidden) return;
      const revision = ++fetchRevision;
      try {
        const result = await chrome.runtime.sendMessage({ action: 'getSecrets' });
        if (revision !== fetchRevision) return;
        needsRefresh = false;
        currentSecrets = Array.isArray(result?.secrets) ? result.secrets : [];
        if (currentSecrets.length && !document.hidden) startDetection();
        else {
          stopDetection();
          removeAllButtons();
        }
      } catch (error) {
        if ((error as Error).message?.includes('Extension context invalidated')) {
          console.warn('OpenPass: 扩展上下文已失效，请刷新页面');
          return;
        }

        throw error;
      }
    }

    function onUrlChange() {
      if (currentUrl === window.location.href) {
        return;
      }

      currentUrl = window.location.href;
      fetchRevision++;
      currentSecrets = [];
      stopDetection();
      removeAllButtons();
      void fetchSecrets().catch(console.error);
    }

    function scheduleDetection(scanInputs = true) {
      if (document.hidden || !currentSecrets.length) return;
      rescanInputs ||= scanInputs;
      if (detectionFrame !== undefined) return;
      detectionFrame = requestAnimationFrame(() => {
        detectionFrame = undefined;
        const scan = rescanInputs;
        rescanInputs = false;
        if (window.location.href !== currentUrl) onUrlChange();
        else {
          if (scan) discoverInputGroups();
          updateGroupButtons();
        }
      });
    }

    function hasInput(node: Node) {
      return node instanceof Element && (node.matches('input') || !!node.querySelector('input'));
    }

    function startDetection() {
      scheduleDetection();
      if (domObserver) return;
      domObserver = new MutationObserver(mutations => {
        if (rescanInputs) return;
        const inputsChanged = mutations.some(mutation => mutation.type === 'attributes'
          ? hasInput(mutation.target)
          : Array.from(mutation.addedNodes).some(hasInput) || Array.from(mutation.removedNodes).some(hasInput));
        if (inputsChanged) scheduleDetection();
        else if (groupButtons.size) scheduleDetection(false);
      });
      // At document_start the parser may not have created the form or even <html> yet.
      domObserver.observe(document, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ['type', 'autocomplete', 'name', 'id', 'maxlength', 'inputmode', 'pattern',
          'placeholder', 'aria-label', 'aria-labelledby', 'aria-describedby', 'disabled', 'readonly']
      });
      detectionEvents = new AbortController();
      const signal = detectionEvents.signal;
      document.addEventListener('change', ({ target }) => {
        if (target instanceof HTMLSelectElement && target.matches(MFA_METHOD_SELECTOR)) scheduleDetection();
      }, { signal, capture: true });
      window.addEventListener('resize', () => scheduleDetection(false), { signal, passive: true });
      window.addEventListener('scroll', () => {
        if (groupButtons.size) scheduleDetection(false);
      }, { capture: true, passive: true, signal });
    }

    function stopDetection() {
      domObserver?.disconnect();
      domObserver = null;
      layoutObserver?.disconnect();
      layoutObserver = null;
      detectedGroups = [];
      detectionEvents?.abort();
      detectionEvents = undefined;
      if (detectionFrame !== undefined) {
        cancelAnimationFrame(detectionFrame);
        detectionFrame = undefined;
      }
      rescanInputs = false;
    }

    function handleVisibilityChange() {
      if (document.hidden) {
        if (needsRefresh) fetchRevision++;
        stopDetection();
        closeSelector();
      } else if (currentUrl !== window.location.href) {
        onUrlChange();
      } else if (needsRefresh) {
        void fetchSecrets().catch(console.error);
      } else if (currentSecrets.length) {
        startDetection();
      }
    }

    function closeQrOverlay() {
      qrOverlayCleanup?.();
      qrOverlayCleanup = null;
      qrOverlay?.remove();
      qrOverlay = null;
    }

    function createQrOverlay(message: string) {
      injectStyles();
      closeQrOverlay();
      const overlay = document.createElement('div');
      overlay.className = 'openpass-qr-overlay';

      const hint = document.createElement('div');
      hint.className = 'openpass-qr-hint';
      hint.textContent = `${message}（Esc 取消）`;
      overlay.appendChild(hint);

      const onKeydown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') closeQrOverlay();
      };
      qrOverlayCleanup = () => document.removeEventListener('keydown', onKeydown);
      document.addEventListener('keydown', onKeydown);
      document.body.appendChild(overlay);
      qrOverlay = overlay;
      return overlay;
    }

    function showQrCandidates(candidates: QrScanCandidate[]) {
      const overlay = createQrOverlay(`识别到 ${candidates.length} 个二维码，请选择要添加的账户`);
      for (const candidate of candidates) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'openpass-qr-candidate';
        button.style.left = `${candidate.rect.x * 100}%`;
        button.style.top = `${candidate.rect.y * 100}%`;
        button.style.width = `${candidate.rect.width * 100}%`;
        button.style.height = `${candidate.rect.height * 100}%`;
        button.title = candidate.label;
        button.addEventListener('click', () => {
          closeQrOverlay();
          void chrome.runtime.sendMessage({
            action: 'selectQrCandidate',
            id: candidate.id
          }).then(result => {
            if (result?.error) showToast(result.error, 'error');
          }).catch((error) => showToast((error as Error).message, 'error'));
        });
        overlay.appendChild(button);
      }
    }

    function startQrSelection(message: string) {
      const overlay = createQrOverlay(message);
      overlay.classList.add('openpass-qr-selecting');
      const selection = document.createElement('div');
      selection.className = 'openpass-qr-selection';
      overlay.appendChild(selection);

      let start: { x: number; y: number; pointerId: number; element: Element | null } | null = null;

      function elementAt(x: number, y: number) {
        overlay.style.pointerEvents = 'none';
        const hit = document.elementFromPoint(x, y);
        overlay.style.pointerEvents = '';
        if (!hit || hit === document.body || hit === document.documentElement) return null;
        return hit.closest('img, canvas, svg') || hit;
      }

      function dragBounds(x: number, y: number) {
        return start && new DOMRect(Math.min(start.x, x), Math.min(start.y, y), Math.abs(x - start.x), Math.abs(y - start.y));
      }

      function highlight(bounds?: DOMRect | null) {
        selection.style.display = bounds?.width && bounds.height ? 'block' : 'none';
        if (!bounds) return;
        Object.assign(selection.style, { left: `${bounds.left}px`, top: `${bounds.top}px`, width: `${bounds.width}px`, height: `${bounds.height}px` });
      }

      async function scan(bounds: DOMRect, element: Element | null, target?: NormalizedPoint) {
        // The picker was removed in the previous frame. Wait for that paint while reading the image.
        const pagePaint = withQrTimeout(new Promise<void>(resolve => requestAnimationFrame(() => resolve())), 200).catch(() => {});
        const progress = bounds.top > 72 || bounds.bottom < innerHeight - 72
          ? showToast('正在识别二维码…', 'default', 8000) : null;
        if (progress) {
          progress.style.pointerEvents = 'none';
          if (bounds.top <= 72) Object.assign(progress.style, { top: 'auto', bottom: '20px' });
        }
        try {
          const source = element instanceof HTMLImageElement || element instanceof HTMLCanvasElement || element instanceof SVGSVGElement
            ? await readQrElementSource(element) : null;
          await pagePaint;
          const result = await withQrTimeout(chrome.runtime.sendMessage({
            action: 'scanQrSelection',
            dataUrl: source?.dataUrl,
            target,
            rect: source?.rect ?? {
              x: bounds.left / innerWidth, y: bounds.top / innerHeight,
              width: bounds.width / innerWidth, height: bounds.height / innerHeight
            }
          }), 7000);
          if (result?.error) showToast(result.error, 'error');
        } finally { progress?.remove(); }
      }

      overlay.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || start) return;
        event.preventDefault();
        start = { x: event.clientX, y: event.clientY, pointerId: event.pointerId, element: elementAt(event.clientX, event.clientY) };
        overlay.setPointerCapture(event.pointerId);
      });
      overlay.addEventListener('pointermove', (event) => {
        const bounds = dragBounds(event.clientX, event.clientY);
        if (bounds && (bounds.width >= 6 || bounds.height >= 6)) highlight(bounds);
        else highlight(elementAt(event.clientX, event.clientY)?.getBoundingClientRect());
      });
      overlay.addEventListener('pointerleave', () => { if (!start) highlight(); });
      overlay.addEventListener('pointercancel', () => { start = null; highlight(); });
      overlay.addEventListener('pointerup', (event) => {
        if (start?.pointerId !== event.pointerId) return;
        const dragged = dragBounds(event.clientX, event.clientY)!;
        const element = dragged.width < 6 && dragged.height < 6 ? start.element : null;
        const bounds = element?.getBoundingClientRect() ?? dragged;
        start = null;
        if (bounds.width < (element ? 1 : 24) || bounds.height < (element ? 1 : 24)) { highlight(); return; }
        const target = element ? { x: (event.clientX - bounds.left) / bounds.width, y: (event.clientY - bounds.top) / bounds.height } : undefined;
        requestAnimationFrame(() => {
          if (qrOverlay !== overlay) return;
          closeQrOverlay();
          void scan(bounds, element, target).catch((error) => showToast((error as Error).message, 'error'));
        });
      });
      overlay.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); });
    }

    function positionGroupButton(group: OtpGroup, button: HTMLDivElement, rect: DOMRect) {
      let compact = false;
      let x = Math.max(4, rect.right - 30);
      let y = rect.top + rect.height / 2;
      if (group.isMulti) {
        const size = 28;
        const gap = 6;
        const maxLeft = document.documentElement.clientWidth - size - 4;
        if (rect.left >= size + gap + 4) x = rect.left - size - gap;
        else if (rect.right + gap <= maxLeft) x = rect.right + gap;
        else {
          // 两侧都放不下时移到整组上方或下方，避免挤进第一格。
          compact = true;
          const smallSize = 22;
          x = Math.max(4, Math.min(rect.right - smallSize, maxLeft + size - smallSize));
          y = rect.top >= smallSize + gap + 4
            ? rect.top - gap - smallSize / 2
            : rect.bottom + gap + smallSize / 2;
        }
      }
      button.classList.toggle('openpass-compact', compact);
      const top = `${y}px`;
      const left = `${x}px`;
      if (button.style.top !== top) button.style.top = top;
      if (button.style.left !== left) button.style.left = left;
    }

    function describeGroup(group: OtpGroup) {
      const count = currentSecrets.length;
      return group.isMulti
        ? `OpenPass - 点击填充验证码 (${count} 个密钥，${group.inputs.length} 位)`
        : `OpenPass - 点击填充验证码 (${count} 个密钥)`;
    }

    function createGroupButton(group: OtpGroup, rect: DOMRect) {
      if (groupButtons.has(group.anchor)) {
        return;
      }

      if (currentSecrets.length === 0) {
        return;
      }

      injectStyles();
      const button = document.createElement('div');
      button.className = `openpass-float-btn openpass-has-secret${
        group.isMulti ? ' openpass-group' : ''
      }`;
      button.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
          <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
        </svg>
      `;
      button.title = describeGroup(group);
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const current = groupButtons.get(group.anchor)?.group;
        if (!current) return;
        const [liveGroup] = detectOtpInputGroups(current.inputs.filter(isVisibleInput));
        if (liveGroup?.anchor === current.anchor && liveGroup.isMulti === current.isMulti) {
          void fillCode(liveGroup.inputs, button);
        } else scheduleDetection();
      });

      document.body.appendChild(button);
      positionGroupButton(group, button, rect);
      groupButtons.set(group.anchor, { group, button });
    }

    function isEditableInput(input: HTMLInputElement) {
      return input.type !== 'hidden' && !input.matches(':disabled') && !input.readOnly;
    }

    function isVisibleInput(input: HTMLInputElement) {
      return input.isConnected && isEditableInput(input) && input.offsetParent !== null;
    }

    function discoverInputGroups() {
      detectedGroups = discoverOtpCandidates(
        Array.from(document.querySelectorAll<HTMLInputElement>('input')).filter(isEditableInput)
      );
      layoutObserver?.disconnect();
      if (!detectedGroups.length) return;

      // Styles and visibility only affect known code fields and their ancestors.
      layoutObserver ??= new MutationObserver(() => scheduleDetection(false));
      const ancestors = new Set<Element>();
      for (const group of detectedGroups) {
        for (const input of group.inputs) {
          for (let element: Element | null = input; element && !ancestors.has(element); element = element.parentElement) {
            ancestors.add(element);
          }
        }
      }
      for (const element of ancestors) {
        layoutObserver.observe(element, { attributes: true, attributeFilter: ['hidden', 'open', 'class', 'style'] });
      }
    }

    function updateGroupButtons() {
      if (!document.body) return;
      // Read geometry before inserting or moving any button.
      const visibleGroups = detectedGroups.filter(group => group.inputs.every(isVisibleInput))
        .map(group => ({ group, rect: measureOtpGroup(group) }));
      const liveAnchors = new Set<HTMLInputElement>();

      for (const { group, rect } of visibleGroups) {
        if (!rect) continue;
        liveAnchors.add(group.anchor);
        const existing = groupButtons.get(group.anchor);
        if (existing?.button.isConnected) {
          // DOM 可能增删了分位输入框，同步最新列表
          existing.group = group;
          existing.button.classList.toggle('openpass-group', group.isMulti);
          const title = describeGroup(group);
          if (existing.button.title !== title) existing.button.title = title;
          positionGroupButton(existing.group, existing.button, rect);
          continue;
        }
        if (existing) removeGroupButton(group.anchor);
        createGroupButton(group, rect);
      }

      cleanupStaleGroups(liveAnchors);
    }

    function cleanupStaleGroups(liveAnchors: Set<HTMLInputElement>) {
      groupButtons.forEach((entry, anchor) => {
        const inputsLive = entry.group.inputs.some((input) => document.body.contains(input));
        if (!liveAnchors.has(anchor) || !document.body.contains(anchor) || !inputsLive) {
          removeGroupButton(anchor);
        }
      });
    }

    async function safeSendMessage(
      message: Record<string, unknown>
    ): Promise<GenerateCodeResponse | null> {
      try {
        const response = await chrome.runtime.sendMessage(message);
        if (chrome.runtime.lastError) {
          throw new Error(chrome.runtime.lastError.message);
        }
        if (response?.error) throw new Error(response.error);

        return response as GenerateCodeResponse;
      } catch (error) {
        if ((error as Error).message?.includes('Extension context invalidated')) {
          showToast('扩展已更新，请刷新页面', 'warning');
          return null;
        }

        throw error;
      }
    }

    function formatCode(code: string) {
      if (code.length === 6) {
        return `${code.slice(0, 3)} ${code.slice(3)}`;
      }

      if (code.length === 8) {
        return `${code.slice(0, 4)} ${code.slice(4)}`;
      }

      return code;
    }

    /** 用原生 setter 写入 value，兼容 React/Vue 受控输入 */
    function setNativeValue(input: HTMLInputElement, value: string) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) {
        setter.call(input, value);
      } else {
        input.value = value;
      }
    }

    function fireInputEvents(input: HTMLInputElement) {
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function clearSelectorInterval(selector: HTMLDivElement) {
      if (!selector.dataset.intervalId) {
        return;
      }

      window.clearInterval(Number.parseInt(selector.dataset.intervalId, 10));
      delete selector.dataset.intervalId;
    }

    async function previewCodes(matches: ContentSecret[]) {
      const result = await chrome.runtime.sendMessage({
        action: 'previewPageCodes',
        ids: matches.flatMap(entry => entry.id ? [entry.id] : [])
      }).catch(() => undefined);
      const codes: { id: string; code: string; expiresAt: number | null }[] = result?.codes ?? [];
      const now = Date.now();
      return new Map(codes.map(({ id, code, expiresAt }) => [id, {
        code, remainingSeconds: expiresAt === null ? 0 : Math.max(0, Math.ceil((expiresAt - now) / 1000))
      }]));
    }

    function startCountdown(selector: HTMLDivElement, matches: ContentSecret[]) {
      const countdownElements = selector.querySelectorAll<HTMLElement>('.openpass-countdown');
      if (!selector.isConnected || document.hidden || !matches.some(match => match.type !== 'hotp')) return;

      const intervalId = window.setInterval(async () => {
        if (!document.body.contains(selector)) {
          window.clearInterval(intervalId);
          return;
        }

        const expired: number[] = [];

        countdownElements.forEach((element, index) => {
          if (element.dataset.type === 'hotp') return;
          let remaining = Number.parseInt(element.dataset.remaining || '0', 10) - 1;
          if (remaining <= 0) {
            remaining = 0;
            expired.push(index);
          }

          element.dataset.remaining = remaining.toString();
          element.textContent = `${remaining}s`;
          element.classList.toggle('openpass-countdown-warning', remaining <= 10 && remaining > 5);
          element.classList.toggle('openpass-countdown-urgent', remaining <= 5);
        });

        if (!expired.length) return;

        window.clearInterval(intervalId);
        const refreshed = await previewCodes(expired.map(index => matches[index]));
        if (!selector.isConnected) return;

        const codeValues = selector.querySelectorAll<HTMLElement>('.openpass-code-value');
        for (const index of expired) {
          const response = refreshed.get(matches[index].id ?? '');
          if (response) {
            codeValues[index].textContent = formatCode(response.code);
            countdownElements[index].dataset.remaining = response.remainingSeconds.toString();
            countdownElements[index].textContent = `${response.remainingSeconds}s`;
            countdownElements[index].classList.remove(
              'openpass-countdown-warning',
              'openpass-countdown-urgent'
            );
          } else codeValues[index].textContent = '------';
        }

        startCountdown(selector, matches);
      }, 1000);

      selector.dataset.intervalId = intervalId.toString();
    }

    async function doFillCode(
      inputs: HTMLInputElement[],
      button: HTMLDivElement,
      secret: ContentSecret
    ) {
      try {
        const response = await safeSendMessage({
          action: 'consumeCode',
          id: secret.id
        });

        if (!response?.code) {
          return;
        }

        if (inputs.length === 1) {
          setNativeValue(inputs[0], response.code);
          fireInputEvents(inputs[0]);
        } else {
          // 多输入组：按 DOM 顺序逐位写入
          const code = response.code;
          for (let i = 0; i < inputs.length; i += 1) {
            const input = inputs[i];
            input.focus();
            setNativeValue(input, code[i] ?? '');
            fireInputEvents(input);
          }
        }

        button.classList.add('openpass-success');
        window.setTimeout(() => button.classList.remove('openpass-success'), 1000);
        showToast('验证码已填充', 'success');
      } catch (error) {
        console.error('OpenPass: 填充失败', error);
        showToast('填充失败', 'error');
      }
    }

    async function showSecretSelector(
      inputs: HTMLInputElement[],
      button: HTMLDivElement,
      matches: ContentSecret[]
    ) {
      closeSelector();

      const selector = document.createElement('div');
      selector.className = 'openpass-selector';

      let html = '<div class="openpass-selector-header">选择要填充的密钥</div>';
      html += '<div class="openpass-selector-list">';

      const codesData = await previewCodes(matches);
      if (!button.isConnected || document.hidden) return;

      matches.forEach((secret, index) => {
        const codeData = codesData.get(secret.id ?? '');
        const code = codeData?.code || '------';
        const remaining = codeData?.remainingSeconds ?? 0;
        const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));
        const name = escapeHtml(secret.name || secret.site);

        html += `
          <div class="openpass-selector-item" data-index="${index}">
            <div class="openpass-selector-info">
              <div class="openpass-selector-name">${name}</div>
              <div class="openpass-selector-site">${escapeHtml(secret.site)}</div>
            </div>
            <div class="openpass-selector-code">
              <span class="openpass-code-value">${formatCode(code)}</span>
              <span class="openpass-countdown" data-type="${secret.type || 'totp'}" data-remaining="${remaining}">${secret.type === 'hotp' ? 'HOTP' : `${remaining}s`}</span>
            </div>
          </div>
        `;
      });

      html += '</div>';
      selector.innerHTML = html;

      const rect = button.getBoundingClientRect();
      selector.style.top = `${rect.bottom + 8}px`;
      selector.style.left = `${Math.max(4, Math.min(rect.right - 280, window.innerWidth - 284))}px`;
      document.body.appendChild(selector);

      startCountdown(selector, matches);

      selector.querySelectorAll<HTMLElement>('.openpass-selector-item').forEach((item, index) => {
        item.addEventListener('click', async (event) => {
          event.stopPropagation();
          clearSelectorInterval(selector);
          await doFillCode(inputs, button, matches[index]);
          selector.remove();
        });
      });

      const closeHandler = (event: MouseEvent) => {
        const target = event.target;
        if (target instanceof Node && !selector.contains(target)) {
          clearSelectorInterval(selector);
          selector.remove();
          document.removeEventListener('click', closeHandler);
        }
      };

      window.setTimeout(() => document.addEventListener('click', closeHandler), 0);
    }

    async function fillCode(inputs: HTMLInputElement[], button: HTMLDivElement) {
      const matches = currentSecrets;

      if (matches.length === 0) {
        showToast('未找到当前网站的密钥', 'error');
        return;
      }

      if (matches.length > 1) {
        await showSecretSelector(inputs, button, matches);
        return;
      }

      await doFillCode(inputs, button, matches[0]);
    }

    function removeGroupButton(anchor: HTMLInputElement) {
      const entry = groupButtons.get(anchor);
      if (!entry) {
        return;
      }

      entry.button.remove();
      groupButtons.delete(anchor);
    }

    function showToast(message: string, type = 'default', duration = 2000) {
      injectStyles();
      const oldToast = document.querySelector('.openpass-toast');
      oldToast?.remove();

      const toast = document.createElement('div');
      toast.className = `openpass-toast openpass-toast-${type}`;
      toast.textContent = message;
      toast.setAttribute('role', 'status');
      document.body.appendChild(toast);

      requestAnimationFrame(() => {
        toast.classList.add('openpass-toast-show');
      });

      window.setTimeout(() => {
        toast.classList.remove('openpass-toast-show');
        window.setTimeout(() => toast.remove(), 300);
      }, duration);
      return toast;
    }

    function init() {
      void fetchSecrets().catch(console.error);

      chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (request.action === 'vaultChanged') {
          void fetchSecrets().catch(console.error);
          return;
        }
        if (!document.body) return;

        if (request.action === 'getPageQrSources' && sender.id === chrome.runtime.id) {
          void readPageQrSources().then(sendResponse, () => sendResponse([]));
          return true;
        }
        if (request.action === 'getQrImage' && sender.id === chrome.runtime.id && typeof request.srcUrl === 'string') {
          void readQrImageSource(request.srcUrl).then(sendResponse, () => sendResponse(null));
          return true;
        }
        if (request.action === 'showQrCandidates' && Array.isArray(request.candidates)) {
          showQrCandidates(request.candidates as QrScanCandidate[]);
        } else if (request.action === 'startQrSelection') {
          startQrSelection(String(request.message || '将鼠标移到二维码上并点击，也可拖动框选'));
          sendResponse({ success: true });
        } else if (request.action === 'showQrDraftReady' && sender.id === chrome.runtime.id) {
          showToast(String(request.message), 'success');
          sendResponse({ success: true });
        }
      });

      ctx.addEventListener(window, 'popstate', onUrlChange);
      ctx.addEventListener(window, 'hashchange', onUrlChange);
      window.navigation?.addEventListener('currententrychange', onUrlChange, { signal: ctx.signal });
      if (document.readyState === 'loading') {
        // A field's label or submit control may be parsed after its first scan.
        ctx.addEventListener(document, 'DOMContentLoaded', () => scheduleDetection(), { once: true });
      }
      ctx.addEventListener(document, 'focusin', (event) => {
        const input = event.target;
        if (window.location.href !== currentUrl) onUrlChange();
        else if (input instanceof HTMLInputElement &&
            !detectedGroups.some(group => group.inputs.includes(input))) scheduleDetection();
      });
      ctx.addEventListener(document, 'visibilitychange', handleVisibilityChange);
      ctx.onInvalidated(() => {
        fetchRevision++;
        stopDetection();
        removeAllButtons();
        closeQrOverlay();
      });
    }

    init();
  }
});

const CONTENT_STYLES = String.raw`
.openpass-qr-overlay {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  background: rgba(15, 23, 42, 0.34);
  cursor: default;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
}
.openpass-qr-overlay.openpass-qr-selecting { background: transparent; cursor: crosshair; touch-action: none; }
.openpass-qr-hint {
  position: fixed;
  top: 20px;
  left: 50%;
  transform: translateX(-50%);
  max-width: min(560px, calc(100vw - 32px));
  padding: 10px 16px;
  border-radius: 999px;
  background: #111827;
  color: #fff;
  font-size: 13px;
  font-weight: 600;
  text-align: center;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
  pointer-events: none;
}
.openpass-qr-candidate {
  position: fixed;
  min-width: 36px;
  min-height: 36px;
  border: 3px solid #6366f1;
  border-radius: 8px;
  background: rgba(99, 102, 241, 0.18);
  box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.9), 0 8px 24px rgba(0, 0, 0, 0.25);
  cursor: pointer;
}
.openpass-qr-candidate:hover,
.openpass-qr-candidate:focus-visible {
  background: rgba(16, 185, 129, 0.28);
  border-color: #10b981;
  outline: none;
}
.openpass-qr-selection {
  display: none;
  position: fixed;
  border: 2px solid #818cf8;
  background: rgba(255, 255, 255, 0.12);
  box-sizing: border-box;
  box-shadow: 0 0 0 9999px rgba(15, 23, 42, 0.24);
  pointer-events: none;
}

/* 浮动填充按钮 */
.openpass-float-btn {
  position: fixed;
  transform: translateY(-50%);
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: #4f46e5;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  opacity: 0.9;
  box-shadow: 0 2px 8px rgba(79, 70, 229, 0.35);
  transition: background 0.2s, opacity 0.2s, transform 0.15s;
  z-index: 2147483646;
}
.openpass-float-btn.openpass-compact { width: 22px; height: 22px; border-radius: 6px; }
.openpass-float-btn:hover { background: #4338ca; opacity: 1; transform: translateY(-50%) scale(1.08); }
.openpass-float-btn:active { transform: translateY(-50%) scale(0.95); }
.openpass-float-btn svg { width: 16px; height: 16px; pointer-events: none; }
.openpass-float-btn.openpass-success { background: #10b981; }
/* 密钥选择弹层 */
.openpass-selector {
  position: fixed;
  box-sizing: border-box;
  width: min(280px, calc(100vw - 8px));
  max-height: 320px;
  overflow-y: auto;
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 12px;
  box-shadow: 0 10px 30px rgba(15, 23, 42, 0.18);
  z-index: 2147483647;
  color: #1e293b;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
}
.openpass-selector-header {
  padding: 12px 14px;
  font-size: 13px;
  font-weight: 600;
  border-bottom: 1px solid #f1f5f9;
}
.openpass-selector-list { padding: 6px; }
.openpass-selector-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  cursor: pointer;
}
.openpass-selector-item:hover { background: #f8fafc; }
.openpass-selector-info { flex: 1; min-width: 0; }
.openpass-selector-name {
  font-size: 13px;
  font-weight: 600;
  color: #1e293b;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.openpass-selector-site {
  font-size: 11px;
  color: #94a3b8;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.openpass-selector-code { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; }
.openpass-code-value {
  font-size: 15px;
  font-weight: 700;
  font-family: 'SF Mono', Consolas, Monaco, monospace;
  color: #4f46e5;
  letter-spacing: 1px;
}
.openpass-countdown {
  font-size: 11px;
  font-weight: 600;
  color: #4f46e5;
  background: #eef2ff;
  padding: 1px 7px;
  border-radius: 999px;
}
.openpass-countdown.openpass-countdown-warning { color: #d97706; background: #fef3c7; }
.openpass-countdown.openpass-countdown-urgent { color: #dc2626; background: #fee2e2; }

/* Toast */
.openpass-toast {
  position: fixed;
  top: 20px;
  left: 50%;
  transform: translateX(-50%) translateY(-20px);
  padding: 10px 18px;
  background: #1e293b;
  color: #fff;
  border-radius: 8px;
  font-size: 13px;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
  z-index: 2147483647;
  opacity: 0;
  transition: all 0.3s ease;
}
.openpass-toast.openpass-toast-show { opacity: 1; transform: translateX(-50%) translateY(0); }
.openpass-toast.openpass-toast-success { background: #10b981; }
.openpass-toast.openpass-toast-error { background: #ef4444; }
.openpass-toast.openpass-toast-warning { background: #f59e0b; color: #1e293b; }
.openpass-toast.openpass-toast-default { background: #1e293b; }
`;

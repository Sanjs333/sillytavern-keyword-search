// 和 style.css 的全屏条件保持一致，悬浮球仍可拖动。
export const isCompactWindow = () => window.matchMedia('(pointer: coarse), (max-width: 600px)').matches;

// 浮窗直接挂在 body 上，只在自身范围内接收指针事件。
export function positionFloatingWindow(element, handle, initialPosition) {
    const controller = new AbortController();
    const { signal } = controller;
    const visualViewport = window.visualViewport;
    const isFullscreen = () => element.classList.contains('kwsearch-window') && isCompactWindow();
    let position;
    let drag;
    let ignoreClick = false;
    let ignoreClickTimer;

    function sync() {
        if (!element.isConnected || element.hidden) return;
        const viewport = {
            left: visualViewport?.offsetLeft ?? 0,
            top: visualViewport?.offsetTop ?? 0,
            width: visualViewport?.width ?? document.documentElement.clientWidth,
            height: visualViewport?.height ?? document.documentElement.clientHeight,
        };
        element.style.setProperty('--kw-viewport-width', `${viewport.width}px`);
        element.style.setProperty('--kw-viewport-height', `${viewport.height}px`);
        if (isFullscreen()) {
            endDrag();
            element.style.left = `${viewport.left}px`;
            element.style.top = `${viewport.top}px`;
            return;
        }
        const width = element.offsetWidth;
        const height = element.offsetHeight;
        const { x, y } = position ?? initialPosition(viewport, width, height);
        const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
        element.style.left = `${clamp(x, viewport.left, viewport.left + viewport.width - width)}px`;
        element.style.top = `${clamp(y, viewport.top, viewport.top + viewport.height - height)}px`;
    }

    function endDrag() {
        if (!drag) return;
        const { moved, listeners } = drag;
        drag = null;
        listeners.abort();
        if (moved) {
            ignoreClick = true;
            // 只吞掉这次拖动结束时浏览器合成的 click，不影响下一次点按。
            ignoreClickTimer = setTimeout(() => { ignoreClick = false; }, 0);
        }
        element.classList.remove('kwsearch-dragging');
    }

    function onMove(event) {
        if (drag?.id !== event.pointerId) return;
        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) < 5) return;
        drag.moved = true;
        element.classList.add('kwsearch-dragging');
        position = { x: drag.left + dx, y: drag.top + dy };
        sync();
    }

    function onEnd(event) {
        if (drag?.id !== event.pointerId) return;
        if (drag.moved) {
            const { left, top } = element.getBoundingClientRect();
            position = { x: left, y: top };
        }
        endDrag();
    }

    handle.addEventListener('pointerdown', event => {
        if (!event.isPrimary || event.button !== 0 || isFullscreen()) return;
        endDrag();
        clearTimeout(ignoreClickTimer);
        ignoreClick = false;
        if (handle !== element && event.target.closest('button, input, a, select')) return;
        const { left, top } = element.getBoundingClientRect();
        const listeners = new AbortController();
        drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left, top, moved: false, listeners };
        const options = { signal: listeners.signal, capture: true };
        window.addEventListener('pointermove', onMove, options);
        window.addEventListener('pointerup', onEnd, options);
        window.addEventListener('pointercancel', onEnd, options);
        window.addEventListener('blur', endDrag, { signal: listeners.signal });
    }, { signal });
    handle.addEventListener('click', event => {
        if (!ignoreClick || event.detail === 0) return;
        ignoreClick = false;
        event.preventDefault();
        event.stopImmediatePropagation();
    }, { capture: true, signal });

    const observer = new ResizeObserver(sync);
    observer.observe(element);
    window.addEventListener('resize', sync, { signal });
    visualViewport?.addEventListener('resize', sync, { signal });
    visualViewport?.addEventListener('scroll', sync, { signal });
    return {
        sync,
        endDrag,
        dispose() {
            endDrag();
            clearTimeout(ignoreClickTimer);
            observer.disconnect();
            controller.abort();
        },
    };
}

export const centerFloatingWindow = ({ left, top, width, height }, w, h) => ({
    x: left + (width - w) / 2,
    y: top + (height - h) / 2,
});

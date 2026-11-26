// 编辑框绘制匹配背景；渲染过的聊天使用 Range。两者都不改正文。
const HIGHLIGHT_NAME = 'kwsearch-jump-hit';
let clearCurrent = null;

export function clearJumpHighlight() {
    const clear = clearCurrent;
    clearCurrent = null;
    clear?.();
}

// 以原编辑框的字体、内边距和折行方式测量匹配位置，不包裹或替换原生 textarea。
function measureField(field, value, firstIndex, spans) {
    const style = getComputedStyle(field);
    const mirror = document.createElement('div');
    Object.assign(mirror.style, {
        position: 'fixed', top: '0', left: '-10000px', visibility: 'hidden',
        boxSizing: 'border-box', width: `${field.clientWidth}px`, border: '0',
    });
    for (const prop of ['font', 'fontKerning', 'fontFeatureSettings', 'fontVariationSettings', 'lineHeight', 'letterSpacing', 'wordSpacing', 'textIndent', 'textAlign', 'textTransform', 'tabSize', 'direction', 'padding', 'whiteSpace', 'overflowWrap', 'wordBreak']) {
        mirror.style[prop] = style[prop];
    }
    if (field.wrap === 'off') mirror.style.whiteSpace = 'pre';
    const text = document.createTextNode(`${value}\u200b`);
    mirror.append(text);
    document.body.append(mirror);
    try {
        const range = document.createRange();
        const bounds = mirror.getBoundingClientRect();
        const relative = ({ top, left, width, height }) => ({ top: top - bounds.top, left: left - bounds.left, width, height });
        const boxes = [];
        let firstBox;
        for (const [start, end] of spans) {
            range.setStart(text, start);
            range.setEnd(text, end);
            for (const rect of range.getClientRects()) {
                if (!rect.width || !rect.height) continue;
                const box = relative(rect);
                boxes.push(box);
                if (start === firstIndex) firstBox ??= box;
            }
        }
        const point = firstIndex == null ? null : firstBox ?? (() => {
            range.setStart(text, firstIndex);
            range.collapse(true);
            return relative(range.getBoundingClientRect());
        })();
        return { point, boxes, background: style.background };
    } finally { mirror.remove(); }
}

function matchingSpans(value, regex) {
    const spans = [];
    for (const match of value.matchAll(new RegExp(regex.source, regex.flags))) {
        const end = match.index + match[0].length;
        if (end === match.index) continue;
        const previous = spans.at(-1);
        if (previous?.[1] === match.index) previous[1] = end;
        else spans.push([match.index, end]);
    }
    return spans;
}

function paintField(field, boxes, background) {
    const { scrollTop, scrollLeft, clientWidth, clientHeight } = field;
    const layers = [];
    for (const { left, top, width, height } of boxes) {
        const x = Math.max(0, left - scrollLeft);
        const y = Math.max(0, top - scrollTop);
        const w = Math.min(clientWidth, left - scrollLeft + width) - x;
        const h = Math.min(clientHeight, top - scrollTop + height) - y;
        if (w <= 0 || h <= 0) continue;
        layers.push(`linear-gradient(var(--kw-jump-paint), var(--kw-jump-paint)) ${x}px ${y}px / ${w}px ${h}px no-repeat padding-box`);
    }
    field.classList.toggle('kwsearch-field-painted', layers.length > 0);
    const property = '--kwsearch-field-background';
    if (layers.length) field.style.setProperty(property, [...layers, background || 'none'].join(', '));
    else field.style.removeProperty(property);
}

function scrollParents(el) {
    const parents = [];
    const root = document.scrollingElement;
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
        if (parent !== root && /^(auto|scroll|overlay|hidden)$/.test(getComputedStyle(parent).overflowY)) parents.push(parent);
    }
    if (root) parents.push(root);
    return parents;
}

// 由内向外处理滚动容器，中心按容器与当前可视视口的交集计算。
export function centerJumpTarget(target, matchBounds) {
    const viewport = window.visualViewport;
    const viewportTop = viewport?.offsetTop ?? 0;
    const viewportBottom = viewportTop + (viewport?.height ?? document.documentElement.clientHeight);
    for (const parent of scrollParents(target)) {
        if (parent.scrollHeight <= parent.clientHeight) continue;
        let top = viewportTop, bottom = viewportBottom;
        if (parent !== document.scrollingElement) {
            const rect = parent.getBoundingClientRect();
            const contentTop = rect.top + parent.clientTop;
            top = Math.max(top, contentTop);
            bottom = Math.min(bottom, contentTop + parent.clientHeight);
            if (bottom <= top) { // 内层暂时完全被卷出屏幕，先在内层定位。
                top = contentTop;
                bottom = top + parent.clientHeight;
            }
        }
        const box = target.getBoundingClientRect();
        const point = matchBounds?.(box, bottom - top) ?? box;
        parent.scrollTo({ top: parent.scrollTop + point.top + point.height / 2 - (top + bottom) / 2, behavior: 'instant' });
    }
}

// 原生抽屉展开和移动端视口变化可能比首次定位晚一帧或一个过渡；用户开始操作后不再抢滚动。
function settleJumpLayout(target, center, signal) {
    if (signal.aborted) return;
    const listeners = new AbortController();
    const options = { capture: true, passive: true, signal: listeners.signal };
    const observer = new ResizeObserver(() => { if (target.isConnected) center(); });
    const stop = () => {
        observer.disconnect();
        listeners.abort();
        clearTimeout(timer);
    };
    const timer = setTimeout(stop, 400);
    observer.observe(target);
    for (const parent of scrollParents(target)) observer.observe(parent);
    window.visualViewport?.addEventListener('resize', center, options);
    for (const event of ['pointerdown', 'wheel', 'keydown']) window.addEventListener(event, stop, options);
    signal.addEventListener('abort', stop, { once: true, signal: listeners.signal });
}

export function highlightField(field, regex, { focus = true } = {}) {
    regex.lastIndex = 0;
    const match = regex.exec(field.value);
    if (!match || typeof field.setSelectionRange !== 'function') return false;
    clearJumpHighlight();
    const textarea = field instanceof HTMLTextAreaElement;
    // 移动端仅绘制 textarea 匹配，避免自动聚焦触发键盘或浏览器的二次滚动。
    if (focus || !textarea) {
        field.focus({ preventScroll: true });
        field.setSelectionRange(match.index, match.index + match[0].length);
    }
    field.classList.add('kwsearch-field-hit');
    const listeners = new AbortController();
    const { signal } = listeners;
    let layout, observer, timer;
    const cleanup = () => {
        clearTimeout(timer);
        observer?.disconnect();
        listeners.abort();
        field.classList.remove('kwsearch-field-hit', 'kwsearch-field-painted');
        field.style.removeProperty('--kwsearch-field-background');
        if (clearCurrent === cleanup) clearCurrent = null;
    };
    clearCurrent = cleanup;
    field.addEventListener('blur', cleanup, { signal });
    if (document.activeElement !== field) timer = setTimeout(cleanup, 15000);
    if (!textarea) {
        const center = () => centerJumpTarget(field);
        center();
        settleJumpLayout(field, center, signal);
        return true;
    }

    let value, spans;
    const paint = () => paintField(field, layout.boxes, layout.background);
    const measure = () => {
        if (!field.isConnected || !field.clientWidth || !field.clientHeight) { cleanup(); return; }
        if (value !== field.value) {
            value = field.value;
            spans = matchingSpans(value, regex);
        }
        field.classList.remove('kwsearch-field-painted');
        layout = measureField(field, value, value === initialValue ? match.index : null, spans);
    };
    const initialValue = field.value;
    const center = () => {
        const point = layout?.point;
        if (!point || !field.isConnected) return;
        const height = Math.min(field.clientHeight, window.visualViewport?.height ?? document.documentElement.clientHeight);
        field.scrollTo({
            top: point.top + point.height / 2 - height / 2,
            left: field.scrollWidth > field.clientWidth ? point.left + point.width / 2 - field.clientWidth / 2 : field.scrollLeft,
            behavior: 'instant',
        });
        // 外层居中编辑框。编辑框比可见区更高时，优先让命中文本可见并居中。
        centerJumpTarget(field, (box, visibleHeight) => box.height <= visibleHeight ? box : {
            top: box.top + field.clientTop + point.top - field.scrollTop,
            height: point.height,
        });
        paint();
    };
    const update = () => { measure(); if (!signal.aborted) paint(); };
    measure();
    if (signal.aborted) return true;
    center();
    field.addEventListener('input', update, { signal });
    field.addEventListener('scroll', paint, { passive: true, signal });
    observer = new ResizeObserver(update);
    observer.observe(field);
    document.fonts?.addEventListener('loadingdone', update, { signal });
    settleJumpLayout(field, center, signal);
    return true;
}

// 保留行/段落边界，也允许匹配跨 Markdown 的行内标签（如 strong、em）。
function renderedText(root) {
    const block = 'p, div, blockquote, pre, li, td, th, h1, h2, h3, h4, h5, h6';
    const nodes = [];
    let text = '', lastBlock = null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
            if (node.nodeType === Node.TEXT_NODE) return node.data ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
            const style = getComputedStyle(node);
            if (node.matches('script, style, textarea, [hidden]') || style.display === 'none' || style.visibility === 'hidden') return NodeFilter.FILTER_REJECT;
            return node.matches('br') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        },
    });
    for (let node; (node = walker.nextNode());) {
        if (node.nodeType === Node.ELEMENT_NODE) { text += '\n'; continue; }
        const current = node.parentElement.closest(block);
        if (text && !text.endsWith('\n') && lastBlock !== current) text += '\n';
        nodes.push({ node, start: text.length, end: text.length + node.length });
        text += node.data;
        lastBlock = current;
    }
    return { text, nodes };
}

export function highlightMessage(message, regex) {
    const body = message.querySelector('.mes_text');
    if (!body?.getClientRects().length) return false;
    const { text, nodes } = renderedText(body);
    const ranges = [];
    let i = 0, match;
    regex.lastIndex = 0;
    while (ranges.length < 500 && (match = regex.exec(text))) {
        if (!match[0]) { regex.lastIndex++; continue; }
        while (i < nodes.length && nodes[i].end <= match.index) i++;
        const start = nodes[i];
        let j = i;
        const endIndex = match.index + match[0].length;
        while (j < nodes.length && nodes[j].end < endIndex) j++;
        const end = nodes[j];
        if (!start || !end || start.start > match.index || end.start >= endIndex) continue;
        const range = document.createRange();
        range.setStart(start.node, match.index - start.start);
        range.setEnd(end.node, endIndex - end.start);
        if (range.getClientRects().length) ranges.push(range);
    }
    const first = ranges[0];
    if (!first) return false;
    clearJumpHighlight();
    let remove;
    if (globalThis.CSS?.highlights && typeof Highlight === 'function') {
        const mark = new Highlight(...ranges);
        CSS.highlights.set(HIGHLIGHT_NAME, mark);
        remove = () => { if (CSS.highlights.get(HIGHLIGHT_NAME) === mark) CSS.highlights.delete(HIGHLIGHT_NAME); };
    } else {
        // 旧浏览器用原生选区兜底，仍不插入任何标签。
        const selection = document.getSelection();
        if (!selection) return false;
        selection.removeAllRanges();
        selection.addRange(first);
        message.classList.add('kwsearch-message-hit');
        remove = () => {
            message.classList.remove('kwsearch-message-hit');
            if (selection.rangeCount && selection.getRangeAt(0) === first) selection.removeAllRanges();
        };
    }
    const listeners = new AbortController();
    const center = () => centerJumpTarget(message, () => first.getClientRects()[0]);
    center();
    settleJumpLayout(message, center, listeners.signal);
    clearCurrent = () => { clearTimeout(timer); listeners.abort(); remove(); };
    const timer = setTimeout(clearJumpHighlight, 15000);
    return true;
}

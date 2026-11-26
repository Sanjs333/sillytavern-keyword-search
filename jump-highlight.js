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
        for (const [start, end] of spans) {
            range.setStart(text, start);
            range.setEnd(text, end);
            for (const rect of range.getClientRects()) {
                if (rect.width && rect.height) boxes.push(relative(rect));
            }
        }
        const point = firstIndex == null ? null : (() => {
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
        layers.push(`linear-gradient(#e9af3275, #e9af3275) ${x}px ${y}px / ${w}px ${h}px no-repeat padding-box`);
    }
    field.classList.toggle('kwsearch-field-painted', layers.length > 0);
    const property = '--kwsearch-field-background';
    if (layers.length) field.style.setProperty(property, [...layers, background || 'none'].join(', '));
    else field.style.removeProperty(property);
}

function scrollContainer(el) {
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
        if (parent.scrollHeight > parent.clientHeight && /auto|scroll|overlay/.test(getComputedStyle(parent).overflowY)) return parent;
    }
    return null;
}

function centerPoint(container, top, height) {
    if (!container) return;
    const bounds = container.getBoundingClientRect();
    container.scrollTop += top + height / 2 - bounds.top - container.clientTop - container.clientHeight / 2;
}

export function highlightField(field, regex) {
    regex.lastIndex = 0;
    const match = regex.exec(field.value);
    if (!match || typeof field.setSelectionRange !== 'function') return false;
    clearJumpHighlight();
    field.focus({ preventScroll: true });
    field.setSelectionRange(match.index, match.index + match[0].length);
    field.classList.add('kwsearch-field-hit');
    const listeners = new AbortController();
    const { signal } = listeners;
    let layout, observer;
    const cleanup = () => {
        observer?.disconnect();
        listeners.abort();
        field.classList.remove('kwsearch-field-hit', 'kwsearch-field-painted');
        field.style.removeProperty('--kwsearch-field-background');
        if (clearCurrent === cleanup) clearCurrent = null;
    };
    clearCurrent = cleanup;
    field.addEventListener('blur', cleanup, { signal });
    if (!(field instanceof HTMLTextAreaElement)) return true;

    let value, spans;
    const paint = () => paintField(field, layout.boxes, layout.background);
    const measure = (firstIndex) => {
        if (!field.isConnected || !field.clientWidth || !field.clientHeight) { cleanup(); return; }
        if (value !== field.value) {
            value = field.value;
            spans = matchingSpans(value, regex);
        }
        field.classList.remove('kwsearch-field-painted');
        layout = measureField(field, value, firstIndex, spans);
        return layout.point;
    };
    const point = measure(match.index);
    if (!point) return true;
    field.scrollTop = point.top - (field.clientHeight - point.height) / 2;
    if (field.wrap === 'off') field.scrollLeft = point.left - field.clientWidth / 2;
    const top = field.getBoundingClientRect().top + field.clientTop + point.top - field.scrollTop;
    centerPoint(scrollContainer(field), top, point.height);
    paint();

    const update = () => { measure(); if (!signal.aborted) paint(); };
    field.addEventListener('input', update, { signal });
    field.addEventListener('scroll', paint, { passive: true, signal });
    observer = new ResizeObserver(update);
    observer.observe(field);
    document.fonts?.addEventListener('loadingdone', update, { signal });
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
        remove = () => {
            if (selection.rangeCount && selection.getRangeAt(0) === first) selection.removeAllRanges();
        };
    }
    const point = first.getClientRects()[0];
    centerPoint(scrollContainer(message), point.top, point.height);
    clearCurrent = () => { clearTimeout(timer); remove(); };
    const timer = setTimeout(clearJumpHighlight, 15000);
    return true;
}

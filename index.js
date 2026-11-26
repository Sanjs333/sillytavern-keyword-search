import { createPresetStore, replaceText } from "./safe-data.js";
import { createRegexStore, REGEX_SCOPES } from "./regex-data.js";
import { centerJumpTarget, clearJumpHighlight, highlightField, highlightMessage } from "./jump-highlight.js";
import { centerFloatingWindow, isCompactWindow, positionFloatingWindow } from "./floating-window.js";

/* 酒馆第三方扩展：关键词搜索
 * 搜索范围：当前预设 / 世界书 / 当前角色卡 / 当前聊天 / 全部角色卡 / 全部聊天
 * 数据访问统一走 SillyTavern.getContext()，跨版本相对稳定。
 */

const EXT_ID = 'keyword-search';
const ctx = () => SillyTavern.getContext();
const presetStore = createPresetStore({ getContext: ctx });
const regexStore = createRegexStore({ getContext: ctx, presetStore });

/* ============================================================
 * 持久化存储（历史记录 / 上次搜索状态，存进酒馆扩展设置）
 * ========================================================== */

const HISTORY_MAX = 10;

function getStore() {
    const c = ctx();
    const root = c.extensionSettings || c.extension_settings;
    if (!root) return null;
    if (!root[EXT_ID]) root[EXT_ID] = {};
    return root[EXT_ID];
}

function saveStore() {
    try {
        const save = ctx().saveSettingsDebounced;
        if (typeof save === 'function') save();
    } catch (e) { /* ignore */ }
}

function getHistory() {
    const s = getStore();
    return (s && Array.isArray(s.history)) ? s.history : [];
}

function addHistory(q) {
    const s = getStore();
    if (!s) return;
    let h = Array.isArray(s.history) ? s.history.filter(x => x !== q) : [];
    h.unshift(q);
    s.history = h.slice(0, HISTORY_MAX);
    saveStore();
}

function removeHistory(q) {
    const s = getStore();
    if (!s) return;
    s.history = (s.history || []).filter(x => x !== q);
    saveStore();
}

function clearHistory() {
    const s = getStore();
    if (!s) return;
    s.history = [];
    saveStore();
}

function saveLastState(query, scopes, opts) {
    kwLastState = { query, scopes, opts };
    const s = getStore();
    if (!s) return;
    s.last = kwLastState;
    saveStore();
}

function getLastState() {
    const s = getStore();
    return s?.last ?? kwLastState;
}

// 上次搜索结果（仅本会话内存，不持久化——结果可能过时且体积大）
let kwLastState = null;
let kwLastResult = null;

/* ============================================================
 * 数据访问层（多路探测 + 降级）
 * 字段名各版本偶有差异，跑不出来时按 F12 里 SillyTavern.getContext()
 * 看到的真实字段名微调下面几行即可。
 * ========================================================== */

// 当前对话补全预设的条目（Prompt Manager 的 prompts 数组）
function getPresetPrompts() {
    const c = ctx();
    const oai = c.chatCompletionSettings || (typeof window !== 'undefined' && window.oai_settings) || c.oai_settings;
    if (oai && Array.isArray(oai.prompts)) return oai.prompts;
    console.warn(`[${EXT_ID}] 没找到预设 prompts，请检查 getContext().chatCompletionSettings`);
    return [];
}

// 取对话补全预设管理器
function getOpenAIPresetManager() {
    const c = ctx();
    if (typeof c.getPresetManager !== 'function') return null;
    try { return c.getPresetManager('openai') || c.getPresetManager(); }
    catch (e) { try { return c.getPresetManager(); } catch (e2) { return null; } }
}

// 全部预设的条目（只读，不切换预设）
function getAllPresetItems() {
    const pm = getOpenAIPresetManager();
    if (!pm || typeof pm.getAllPresets !== 'function' || typeof pm.getCompletionPresetByName !== 'function') {
        console.warn(`[${EXT_ID}] 预设管理器不可用，无法搜索全部预设`);
        return [];
    }
    const names = pm.getAllPresets() || [];
    const out = [];
    for (const name of names) {
        let preset;
        try { preset = pm.getCompletionPresetByName(name); } catch (e) { preset = null; }
        const prompts = (preset && Array.isArray(preset.prompts)) ? preset.prompts : [];
        for (const [idx, p] of prompts.entries()) {
            if (!p || p.marker || !p.content) continue;
            out.push({
                title: `${name} · ${p.name || p.identifier || '(未命名条目)'}`,
                content: `${p.content}`,
                jump: { type: 'presetAll', preset: name, identifier: p.identifier, name: p.name, idx },
            });
        }
    }
    return out;
}

// 全部世界书条目（遍历所有 lorebook）
async function getWorldInfoEntries() {
    const c = ctx();
    const names = getAllWorldNames();
    const loader = c.loadWorldInfo || (typeof window !== 'undefined' && window.loadWorldInfo);
    const out = [];
    if (!loader || !names.length) {
        if (!loader) console.warn(`[${EXT_ID}] 没找到 loadWorldInfo，世界书搜索不可用`);
        return out;
    }
    for (const name of names) {
        const items = await getWorldInfoEntriesForBook(name);
        out.push(...items);
    }
    return out;
}

function getAllWorldNames() {
    const c = ctx();
    return (typeof c.getWorldInfoNames === 'function' ? c.getWorldInfoNames() : null)
        || c.world_names || (typeof window !== 'undefined' && window.world_names) || [];
}

// 读取单本世界书的条目
async function getWorldInfoEntriesForBook(name) {
    const c = ctx();
    const loader = c.loadWorldInfo || (typeof window !== 'undefined' && window.loadWorldInfo);
    const out = [];
    if (!loader || !name) return out;
    try {
        const data = await loader(name);
        const entries = (data && data.entries) ? data.entries : {};
        for (const uid of Object.keys(entries)) {
            const e = entries[uid];
            const keys = [].concat(e.key || [], e.keysecondary || []);
            const title = e.comment || (keys.length ? keys.join(', ') : `#${uid}`);
            out.push({ title: `${name} · ${title}`, content: `${e.content || ''}`, jump: { type: 'wi', book: name, uid } });
        }
    } catch (err) {
        console.warn(`[${EXT_ID}] 世界书读取失败: ${name}`, err);
    }
    return out;
}

// 世界书编辑器里当前打开的书名（用作「指定世界书」的默认选项）
function getCurrentWorldBookName() {
    const sel = document.getElementById('world_editor_select');
    if (sel && sel.selectedIndex >= 0) {
        const opt = sel.options[sel.selectedIndex];
        const txt = opt ? `${opt.textContent}`.trim() : '';
        if (txt && !/^-{2,}|请选择|^none$/i.test(txt)) return txt;
    }
    return null;
}

// 当前角色打开原生编辑框，其余角色只读查看，不切换聊天。
function characterToItems(ch) {
    if (!ch) return [];
    const d = ch.data || {};
    const fields = [
        ['description', '描述 description', ch.description ?? d.description],
        ['personality', '性格 personality', ch.personality ?? d.personality],
        ['scenario', '场景 scenario', ch.scenario ?? d.scenario],
        ['first_mes', '开场白 first_mes', ch.first_mes ?? d.first_mes],
        ['mes_example', '对话示例 mes_example', ch.mes_example ?? d.mes_example],
        ['creator_notes', '创作笔记 creator_notes', d.creator_notes],
        ['system_prompt', '系统提示 system_prompt', d.system_prompt],
        ['post_history', '历史后指令 post_history', d.post_history_instructions],
    ];
    const out = fields
        .filter(([, , v]) => v && `${v}`.trim())
        .map(([field, label, v]) => ({
            title: `${ch.name} · ${label}`, content: `${v}`,
            jump: { type: 'char', avatar: ch.avatar, field },
        }));
    // 备用开场白（alternate greetings）
    const alts = Array.isArray(d.alternate_greetings) ? d.alternate_greetings : [];
    alts.forEach((g, i) => {
        if (g && `${g}`.trim()) out.push({
            title: `${ch.name} · 备用开场白 #${i + 1}`, content: `${g}`,
            jump: { type: 'char', avatar: ch.avatar, field: 'altgreet', index: i },
        });
    });
    return out;
}

// 当前角色卡
function getCharacterFields() {
    const c = ctx();
    return characterToItems(c.characters?.[c.characterId]);
}

// 该角色绑定的世界书条目（内嵌 character_book + data.extensions.world + charLore 附加书）
async function getCharBoundWorldItems(ch) {
    if (!ch) return [];
    const c = ctx();
    const out = [];
    const bookNames = new Set();
    const d = ch.data || {};
    if (d.extensions && d.extensions.world) bookNames.add(d.extensions.world);
    try {
        const wiMod = await import('/scripts/world-info.js');
        const fileName = `${ch.avatar || ''}`.replace(/\.[^.]+$/, '');
        const lore = (wiMod && wiMod.world_info && Array.isArray(wiMod.world_info.charLore))
            ? wiMod.world_info.charLore.find(x => x.name === fileName) : null;
        if (lore && Array.isArray(lore.extraBooks)) lore.extraBooks.forEach(n => bookNames.add(n));
    } catch (e) { console.warn(`[${EXT_ID}] 读取 charLore 失败`, e); }
    // 命名世界书（可跳转）
    const loader = c.loadWorldInfo || (typeof window !== 'undefined' && window.loadWorldInfo);
    if (loader) {
        for (const name of bookNames) {
            try {
                const data = await loader(name);
                const entries = (data && data.entries) ? data.entries : {};
                for (const uid of Object.keys(entries)) {
                    const e = entries[uid];
                    const keys = [].concat(e.key || [], e.keysecondary || []);
                    const title = e.comment || (keys.length ? keys.join(', ') : `#${uid}`);
                    out.push({ title: `${name} · ${title}`, content: `${e.content || ''}`, jump: { type: 'wi', book: name, uid } });
                }
            } catch (e) { console.warn(`[${EXT_ID}] 角色世界书读取失败: ${name}`, e); }
        }
    }
    // 内嵌世界书没有独立编辑器，不自动导入或修改角色卡。
    for (const [key, e] of Object.entries(d.character_book?.entries || {})) {
        if (!e) continue;
        const keys = [].concat(e.keys || e.key || []);
        const title = e.comment || (keys.length ? keys.join(', ') : '(内嵌条目)');
        out.push({ title: `内嵌 · ${title}`, content: `${e.content || ''}`, jump: { type: 'embeddedWorld', avatar: ch.avatar, key } });
    }
    return out;
}

// 单人聊天首项是元数据，群聊正文从第一项开始。
async function readChatArchive({ avatar, name, file, group }, headers = ctx().getRequestHeaders?.() || {}) {
    const response = await fetch(group ? '/api/chats/group/get' : '/api/chats/get', {
        method: 'POST', headers, cache: 'no-cache',
        body: JSON.stringify(group ? { id: file } : { ch_name: name, file_name: file, avatar_url: avatar }),
    });
    if (!response.ok) throw new Error('无法读取该聊天存档');
    const data = await response.json();
    return Array.isArray(data) ? data.slice(group ? 0 : 1) : [];
}

function archiveText(messages) {
    return messages.map(m => m?.mes || '').filter(Boolean).join('\n');
}

// 该角色的全部聊天存档（按消息，点击可跳到具体楼层；非当前存档会先打开）
async function getCharacterChatItems(ch) {
    if (!ch || !ch.avatar) return [];
    const c = ctx();
    const headers = typeof c.getRequestHeaders === 'function' ? c.getRequestHeaders() : {};
    const out = [];
    try {
        const listResp = await fetch('/api/characters/chats', { method: 'POST', headers, body: JSON.stringify({ avatar_url: ch.avatar }) });
        if (listResp.ok) {
            const data = await listResp.json();
            const files = (data && data.error) ? [] : Object.values(data);
            await Promise.all(files.map(async (f) => {
                const fileName = `${f.file_name}`.replace(/\.jsonl$/, '');
                try {
                    const archive = { avatar: ch.avatar, name: ch.name, file: fileName };
                    const messages = await readChatArchive(archive, headers);
                    messages.forEach((m, i) => {
                        const mes = `${m?.mes || ''}`;
                        if (!mes.trim()) return;
                        const who = m.is_user ? (c.name1 || 'You') : (m.name || ch.name);
                        out.push({ title: `${fileName} · #${i} ${who}`, content: mes, jump: { type: 'chatfile', ...archive, mesid: i } });
                    });
                } catch (e) { console.warn(`[${EXT_ID}] 取该角色聊天失败`, fileName, e); }
            }));
        }
    } catch (e) { console.warn(`[${EXT_ID}] 列该角色聊天失败`, e); }
    return out;
}

// 全部角色卡（浅加载的角色需先 unshallow 才有正文）
async function getAllCharacterFields(onProgress) {
    const c = ctx();
    const chars = c.characters || [];
    const out = [];
    for (let i = 0; i < chars.length; i++) {
        try {
            if (chars[i] && chars[i].shallow && typeof c.unshallowCharacter === 'function') {
                await c.unshallowCharacter(i);
            }
        } catch (e) {
            console.warn(`[${EXT_ID}] 角色卡加载失败 #${i}`, e);
        }
        out.push(...characterToItems(c.characters[i]));
        onProgress && onProgress(i + 1, chars.length);
    }
    return out;
}

function getChatLocation(c = ctx()) {
    return {
        file: c.getCurrentChatId?.(),
        avatar: c.characters?.[c.characterId]?.avatar,
        group: c.groupId || null,
    };
}

// 当前聊天记录
function getChatMessages() {
    const c = ctx();
    const chat = c.chat || [];
    const location = getChatLocation(c);
    return chat.map((m, i) => ({
        title: `#${i} ${m.is_user ? (c.name1 || 'You') : (m.name || 'Char')}`,
        content: `${m.mes || ''}`,
        jump: { type: 'chat', mesid: i, location },
    }));
}

// 全部聊天记录（遍历所有角色 + 群组，逐文件从后端拉取）
async function getAllChatItems(onProgress) {
    const c = ctx();
    const headers = typeof c.getRequestHeaders === 'function' ? c.getRequestHeaders() : {};
    const chars = c.characters || [];
    const groups = c.groups || [];
    const total = chars.length + groups.length;
    let done = 0;
    const out = [];

    // 角色聊天
    for (const ch of chars) {
        if (ch && ch.avatar) {
            try {
                const listResp = await fetch('/api/characters/chats', {
                    method: 'POST', headers,
                    body: JSON.stringify({ avatar_url: ch.avatar }),
                });
                if (listResp.ok) {
                    const data = await listResp.json();
                    const files = (data && data.error) ? [] : Object.values(data);
                    // 同一角色的多个聊天文件并行拉取
                    await Promise.all(files.map(async (f) => {
                        const fileName = `${f.file_name}`.replace(/\.jsonl$/, '');
                        try {
                            const jump = { type: 'chatArchive', avatar: ch.avatar, name: ch.name, file: fileName };
                            const text = archiveText(await readChatArchive(jump, headers));
                            if (text.trim()) out.push({ title: `${ch.name} · ${fileName}`, content: text, jump });
                        } catch (e) { console.warn(`[${EXT_ID}] 取聊天失败`, ch.name, fileName, e); }
                    }));
                }
            } catch (e) { console.warn(`[${EXT_ID}] 列聊天失败`, ch.name, e); }
        }
        onProgress && onProgress(++done, total);
    }

    // 群组聊天
    for (const g of groups) {
        const files = Array.isArray(g.chats) ? g.chats : [];
        await Promise.all(files.map(async (fileName) => {
            try {
                const jump = { type: 'chatArchive', file: fileName, group: true };
                const text = archiveText(await readChatArchive(jump, headers));
                if (text.trim()) out.push({ title: `[群] ${g.name} · ${fileName}`, content: text, jump });
            } catch (e) { console.warn(`[${EXT_ID}] 取群聊失败`, g.name, fileName, e); }
        }));
        onProgress && onProgress(++done, total);
    }
    return out;
}

/* ============================================================
 * 搜索引擎
 * ========================================================== */

function buildRegex(query, { caseSensitive, regex }) {
    const flags = caseSensitive ? 'g' : 'gi';
    if (regex) return new RegExp(query, flags);
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped, flags);
}

function scan(items, query, opts) {
    let re;
    try { re = buildRegex(query, opts); }
    catch (e) { throw new Error('正则表达式无效: ' + e.message); }

    const results = [];
    let total = 0;
    for (const item of items) {
        const text = item.content || '';
        re.lastIndex = 0;
        let m, count = 0;
        const snippets = [];
        while ((m = re.exec(text)) !== null) {
            count++;
            if (m.index === re.lastIndex) re.lastIndex++; // 防零宽匹配死循环
            if (snippets.length < 3) {
                const s = Math.max(0, m.index - 40);
                const e = Math.min(text.length, m.index + m[0].length + 40);
                snippets.push({
                    before: text.slice(s, m.index),
                    match: m[0],
                    after: text.slice(m.index + m[0].length, e),
                    truncStart: s > 0,
                    truncEnd: e < text.length,
                });
            }
        }
        if (count > 0) {
            total += count;
            results.push({ title: item.title, count, snippets, jump: item.jump });
        }
    }
    results.sort((a, b) => b.count - a.count);
    return { results, total };
}

async function runSearch(query, scopes, opts, onProgress) {
    const groups = [];
    if (scopes.preset) {
        const preset = getOpenAIPresetManager()?.getSelectedPresetName?.();
        const items = getPresetPrompts()
            .map((p, i) => ({ p, i }))
            .filter(({ p }) => p && !p.marker && p.content)
            .map(({ p, i }) => ({ title: p.name || p.identifier || '(未命名条目)', content: `${p.content}`, jump: { type: 'preset', preset, identifier: p.identifier, name: p.name, idx: i } }));
        groups.push({ label: '当前预设', icon: 'fa-sliders', cat: 'preset', ...scan(items, query, opts) });
    }
    const regexGroups = await regexStore.collect(scopes);
    for (const group of regexGroups) {
        const items = group.items.map(target => ({ title: target.title + (target.disabled ? ' · 已停用' : ''), content: target.text, jump: { type: 'regexReplacement', target } }));
        groups.push({ label: `${group.label} · ${group.ownerLabel} · 替换为`, icon: group.icon, cat: 'regex', ...scan(items, query, opts) });
    }
    if (scopes.world) {
        onProgress && onProgress('读取世界书…');
        const items = await getWorldInfoEntries();
        groups.push({ label: '世界书', icon: 'fa-book', cat: 'wi', ...scan(items, query, opts) });
    }
    if (scopes.worldOne && scopes.worldOneBook) {
        onProgress && onProgress('读取指定世界书…');
        const items = await getWorldInfoEntriesForBook(scopes.worldOneBook);
        groups.push({ label: `指定世界书：${scopes.worldOneBook}`, icon: 'fa-book-bookmark', cat: 'wi', ...scan(items, query, opts) });
    }
    if (scopes.char) {
        const cc = ctx();
        const ch = (cc.characters || [])[cc.characterId];
        groups.push({ label: '当前角色卡', icon: 'fa-user', cat: 'char', ...scan(getCharacterFields(), query, opts) });
        onProgress && onProgress('读取角色世界书…');
        const wItems = await getCharBoundWorldItems(ch);
        if (wItems.length) groups.push({ label: '角色世界书', icon: 'fa-book', cat: 'wi', ...scan(wItems, query, opts) });
        onProgress && onProgress('扫描该角色聊天…');
        const cItems = await getCharacterChatItems(ch);
        if (cItems.length) groups.push({ label: '该角色聊天', icon: 'fa-comments', cat: 'chat', ...scan(cItems, query, opts) });
    }
    if (scopes.charAll) {
        const items = await getAllCharacterFields((d, t) => onProgress && onProgress(`加载角色卡 ${d}/${t}`));
        groups.push({ label: '全部角色卡', icon: 'fa-users', cat: 'char', ...scan(items, query, opts) });
    }
    if (scopes.chat) {
        groups.push({ label: '当前聊天', icon: 'fa-comment', cat: 'chat', ...scan(getChatMessages(), query, opts) });
    }
    if (scopes.chatAll) {
        const items = await getAllChatItems((d, t) => onProgress && onProgress(`扫描聊天 ${d}/${t}`));
        groups.push({ label: '全部聊天', icon: 'fa-comments', cat: 'chat', ...scan(items, query, opts) });
    }
    if (scopes.presetAll) {
        onProgress && onProgress('读取全部预设…');
        groups.push({ label: '全部预设', icon: 'fa-layer-group', cat: 'preset', ...scan(getAllPresetItems(), query, opts) });
    }
    return groups;
}

/* ============================================================
 * UI
 * ========================================================== */

function esc(s) {
    return `${s}`.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/* ---------- UI ---------- */

// 四个定位角框住三行文本，单独标亮命中的一行。与普通放大镜区分。
const SEARCH_ICON = `<svg class="kwsearch-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
  <path d="M8 3.5H4.5V7M16 3.5h3.5V7M4.5 17v3.5H8m11.5-3.5v3.5H16M8 8h8M8 16h6"/>
  <rect x="6.5" y="10" width="11" height="4" rx="1" fill="currentColor" stroke="none"/>
</svg>`;

const COLOR_MODES = [
    { id: 'follow', label: '跟随', name: '跟随酒馆主题', icon: 'fa-circle-half-stroke' },
    { id: 'day', label: '日间', name: '日间模式', icon: 'fa-sun' },
    { id: 'night', label: '夜间', name: '夜间模式', icon: 'fa-moon' },
];
let sessionColorMode;

function emptyResult(icon, title, hint) {
    return `<div class="kwsearch-empty">
      <span class="kwsearch-ic" aria-hidden="true"><i class="fa-solid ${icon}"></i></span>
      <div><strong>${esc(title)}</strong><div>${esc(hint)}</div></div>
    </div>`;
}

const PANEL_HTML = `
<div class="kwsearch-panel">
  <header class="kwsearch-head">
    <div class="kwsearch-heading">
      <span class="kwsearch-ic" aria-hidden="true">${SEARCH_ICON}</span>
      <h2 class="kwsearch-title">关键词搜索</h2>
    </div>
    <div class="kwsearch-actions">
      <button type="button" class="kws-btn kws-mode">
        <i aria-hidden="true"></i><span></span>
      </button>
      <button type="button" class="kws-btn kws-icon-btn kws-minimize" title="最小化" aria-label="最小化"><i class="fa-solid fa-minus" aria-hidden="true"></i></button>
      <button type="button" class="kws-btn kws-icon-btn kws-close" title="关闭" aria-label="关闭"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
    </div>
  </header>
  <div class="kwsearch-query" role="search" aria-label="关键词搜索">
    <div class="kws-input-wrap">
      <input type="text" class="kws-input" aria-label="关键词" placeholder="输入关键词…" autocomplete="off" enterkeyhint="search" />
      <button type="button" class="kws-btn kws-icon-btn kws-query-clear" aria-label="清除关键词" title="清除关键词" hidden><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
    </div>
    <button type="button" class="kws-btn kws-primary kws-go"><i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i> 搜索</button>
    <button type="button" class="kws-btn kws-replace-toggle" aria-expanded="false"><i class="fa-solid fa-right-left" aria-hidden="true"></i> 替换</button>
  </div>
  <div class="kwsearch-content kwsearch-workspace">
    <div class="kwsearch-history" hidden></div>
    <div class="kwsearch-match" role="group" aria-label="匹配选项">
      <label><input type="checkbox" class="kws-case"> 区分大小写</label>
      <label><input type="checkbox" class="kws-regex"> 正则匹配</label>
      <button type="button" class="kws-btn kws-help" title="正则匹配说明" aria-label="正则匹配说明" aria-expanded="false">?</button>
    </div>
    <div class="kwsearch-helpbox" hidden>正则匹配：把关键词当成正则表达式。例如 <code>女(性|权)</code> 同时匹配「女性」和「女权」，<code>\\d+</code> 匹配任意数字。不勾选时，按普通文字搜索。</div>
    <section class="kwsearch-scope-section" aria-label="搜索范围">
      <div class="kwsearch-scope-head">
        <span class="kwsearch-section-title"><i class="fa-solid fa-layer-group" aria-hidden="true"></i>搜索范围</span>
        <button type="button" class="kws-btn kws-more-scopes" aria-expanded="false">更多范围 <span class="kws-scope-count" hidden></span><i class="fa-solid fa-chevron-down" aria-hidden="true"></i></button>
      </div>
      <div class="kwsearch-scopes">
        <label><input type="checkbox" data-scope="preset" checked> 当前预设</label>
        <label><input type="checkbox" data-scope="world" checked> 全部世界书</label>
        <label><input type="checkbox" data-scope="worldOne"> 指定世界书</label>
        <label><input type="checkbox" data-scope="char"> 当前角色卡</label>
        <label><input type="checkbox" data-scope="chat"> 当前聊天</label>
      </div>
      <div class="kwsearch-worldpick" hidden>
        <button type="button" class="kws-btn kws-world-pick" aria-label="选择世界书" aria-expanded="false">
          <i class="fa-solid fa-book" aria-hidden="true"></i><span class="kws-world-label"></span><i class="fa-solid fa-chevron-down" aria-hidden="true"></i>
        </button>
        <div class="kws-world-dropdown" role="group" aria-label="世界书列表" hidden>
          <input type="search" class="kws-world-filter" aria-label="搜索世界书名称" placeholder="搜索世界书名称…" autocomplete="off" />
          <div class="kws-world-options"></div>
          <div class="kws-world-empty" role="status" hidden></div>
        </div>
      </div>
      <div class="kwsearch-more-scopes" hidden>
        <div class="kwregex-heading"><span>全局搜索</span><span class="kwsearch-hint">角色与聊天需扫描磁盘</span></div>
        <div class="kwsearch-scopes">
          <label><input type="checkbox" data-scope="presetAll"> 全部预设</label>
          <label><input type="checkbox" data-scope="charAll"> 全部角色卡</label>
          <label><input type="checkbox" data-scope="chatAll"> 全部聊天</label>
        </div>
        <section class="kwsearch-regex-scopes" aria-label="正则脚本搜索范围">
          <div class="kwregex-heading"><span>正则脚本</span><span class="kwsearch-hint">仅搜索「替换为」内容</span></div>
          <div class="kwregex-options">
            <label class="kwregex-option"><input type="checkbox" data-scope="regexGlobal"><span><b>全局</b><small>全局脚本</small></span></label>
            <label class="kwregex-option"><input type="checkbox" data-scope="regexPreset"><span><b>预设</b><small>当前预设绑定</small></span></label>
            <label class="kwregex-option"><input type="checkbox" data-scope="regexCharacter"><span><b>角色卡</b><small>当前角色绑定</small></span></label>
          </div>
        </section>
      </div>
    </section>
    <div class="kwsearch-replace" hidden>
      <input type="text" class="kws-replace" aria-label="替换为" placeholder="替换为…（留空＝删除该词）" />
      <button type="button" class="kws-btn kws-replace-go">查找可替换项</button>
      <div class="kws-replace-hint"><i class="fa-solid fa-circle-info" aria-hidden="true"></i> 先预览匹配项，再勾选要修改的条目。</div>
    </div>
    <div class="kwsearch-output">
      <div class="kwsearch-summary" role="status"></div>
      <div class="kwsearch-tabs" role="group" aria-label="结果分类"></div>
      <div class="kwsearch-results"></div>
      <div class="kwsearch-idle">${emptyResult('fa-magnifying-glass', '输入关键词开始搜索', '勾选范围后，点击「搜索」或按 Enter。')}</div>
    </div>
  </div>
  <footer class="kwsearch-footer kwrl-actions"></footer>
</div>`;

function getColorMode() {
    const saved = getStore()?.theme;
    if (COLOR_MODES.some(mode => mode.id === saved)) return saved;
    return sessionColorMode ?? 'follow';
}

function nextColorMode(mode) {
    const index = COLOR_MODES.findIndex(entry => entry.id === mode);
    return COLOR_MODES[(index + 1) % COLOR_MODES.length];
}

function applyColorMode(panel, mode) {
    panel.dataset.mode = mode;
    const toggle = panel.querySelector('.kws-mode');
    if (!toggle) return;
    const current = COLOR_MODES.find(entry => entry.id === mode);
    toggle.querySelector('i').className = `fa-solid ${current.icon}`;
    toggle.querySelector('span').textContent = current.label;
    toggle.title = `当前：${current.name}。切换到${nextColorMode(mode).name}`;
    toggle.setAttribute('aria-label', toggle.title);
}

function syncColorMode() {
    const mode = getColorMode();
    document.querySelectorAll('.kwsearch-panel, .kwsearch-ball').forEach(panel => applyColorMode(panel, mode));
}

function setColorMode(mode) {
    sessionColorMode = mode;
    const store = getStore();
    if (store) {
        store.theme = mode;
        saveStore();
    }
    syncColorMode();
}

let kwDisclosureId = 0;
function bindDisclosure(button, section, onToggle) {
    section.id ||= `kwsearch-disclosure-${++kwDisclosureId}`;
    button.setAttribute('aria-controls', section.id);
    const sync = () => button.setAttribute('aria-expanded', String(!section.hidden));
    button.addEventListener('click', () => {
        section.hidden = !section.hidden;
        sync();
        onToggle?.(!section.hidden);
    });
    sync();
}

const KW_CATS = [['preset', '预设条目'], ['char', '角色卡'], ['wi', '世界书'], ['chat', '聊天记录'], ['regex', '正则替换内容']];

function applyTab(panel, cat) {
    panel.querySelectorAll('.kwsearch-group').forEach(g => {
        g.style.display = (cat === 'all' || g.dataset.cat === cat) ? '' : 'none';
    });
    panel.querySelectorAll('.kws-tab').forEach(t => t.setAttribute('aria-pressed', String(t.dataset.cat === cat)));
}

function setResultSummary(summary, { icon, title, detail, stats }) {
    const description = esc(detail);
    summary.innerHTML = `<span class="kws-summary-icon" aria-hidden="true"><i class="fa-solid ${icon}"></i></span>
      <span class="kws-summary-copy"><strong>${esc(title)}</strong><span class="kws-summary-detail" title="${description}">${description}</span></span>
      <span class="kwsearch-badge">${esc(stats)}</span>`;
}

// 只滚动插件内容，不改变酒馆页面或浮窗的位置。
function revealInWorkspace(section, previewHeight = 0) {
    const workspace = section.closest('.kwsearch-workspace');
    if (!workspace?.clientHeight) return;
    const viewport = workspace.getBoundingClientRect();
    const target = section.getBoundingClientRect();
    const gap = 10;
    const visibleHeight = Math.min(target.height + previewHeight, viewport.height - gap * 2);
    if (target.top < viewport.top + gap || target.top + visibleHeight > viewport.bottom - gap) {
        workspace.scrollTop += target.top - viewport.top - gap;
    }
}

function renderResults(panel, result) {
    resetResults(panel);
    panel._kwLastSearch = result;
    const { groups, query } = result;
    const summary = panel.querySelector('.kwsearch-summary');
    const tabsBox = panel.querySelector('.kwsearch-tabs');
    const box = panel.querySelector('.kwsearch-results');
    const grand = groups.reduce((a, g) => a + g.total, 0);
    const hits = groups.reduce((a, g) => a + g.results.length, 0);
    setResultSummary(summary, { icon: 'fa-list-ul', title: '搜索结果', detail: `“${query}”`, stats: `${grand} 处匹配 · ${hits} 个条目` });

    // 只显示有结果的分组
    const shown = groups.filter(g => g.results.length > 0);

    // 分类标签卡：仅出现有结果的类别
    const present = KW_CATS.filter(([k]) => shown.some(g => g.cat === k));
    if (present.length > 0) {
        let th = `<button type="button" class="kws-btn kws-tab" data-cat="all">全部 <span class="kws-tab-n">${hits}</span></button>`;
        for (const [k, name] of present) {
            const n = shown.filter(g => g.cat === k).reduce((a, g) => a + g.results.length, 0);
            th += `<button type="button" class="kws-btn kws-tab" data-cat="${k}">${name} <span class="kws-tab-n">${n}</span></button>`;
        }
        tabsBox.innerHTML = th;
    } else {
        tabsBox.innerHTML = '';
    }

    const jumps = [];
    const current = getChatLocation();
    const currentPreset = getOpenAIPresetManager()?.getSelectedPresetName?.();
    let html = '';
    for (const g of shown) {
        html += `<div class="kwsearch-group" data-cat="${g.cat}">
          <div class="kwsearch-group-head"><i class="fa-solid ${g.icon}" aria-hidden="true"></i>
            <span class="kwsearch-group-name" title="${esc(g.label)}">${esc(g.label)}</span><span class="kwsearch-badge">${g.total} 次 / ${g.results.length} 条</span></div>`;
        for (const r of g.results) {
            let attr = '', icon = '';
            if (r.jump) {
                const { type, avatar, preset } = r.jump;
                const preview = ['embeddedWorld', 'chatArchive', 'regexReplacement'].includes(type)
                    || (type === 'char' && (current.group || avatar !== current.avatar))
                    || ((type === 'presetAll' || type === 'preset') && preset !== currentPreset);
                attr = ` data-jump="${jumps.length}" role="button" tabindex="0" title="${preview ? '查看全文' : '定位到命中位置'}"`;
                icon = ` <i class="fa-solid ${preview ? 'fa-file-lines' : 'fa-arrow-right-to-bracket'} kwsearch-jump-icon" aria-hidden="true"></i>`;
                jumps.push({ ...r.jump, title: r.title });
            }
            html += `<div class="kwsearch-item${r.jump ? ' kwsearch-clickable' : ''}"${attr}>
              <div class="kwsearch-item-head">
                <span class="kwsearch-title" title="${esc(r.title)}">${esc(r.title)}${icon}</span>
                <span class="kwsearch-count">×${r.count}</span>
              </div>`;
            for (const s of r.snippets) {
                html += `<div class="kwsearch-snip">${s.truncStart ? '…' : ''}${esc(s.before)}<mark>${esc(s.match)}</mark>${esc(s.after)}${s.truncEnd ? '…' : ''}</div>`;
            }
            if (r.count > r.snippets.length) {
                html += `<div class="kwsearch-more">还有 ${r.count - r.snippets.length} 处未显示</div>`;
            }
            html += `</div>`;
        }
        html += `</div>`;
    }
    if (!shown.length) html = emptyResult('fa-circle-info', '没有找到匹配的内容', '试试缩短关键词或扩大搜索范围。');
    box.innerHTML = html;
    panel._kwJumps = jumps;
    applyTab(panel, 'all');
}

function readSearchState(panel) {
    const scopes = {};
    panel.querySelectorAll('[data-scope]').forEach(cb => { scopes[cb.dataset.scope] = cb.checked; });
    scopes.worldOneBook = panel.querySelector('.kws-world-pick').value;
    return {
        query: panel.querySelector('.kws-input').value.trim(),
        scopes,
        opts: {
            caseSensitive: panel.querySelector('.kws-case').checked,
            regex: panel.querySelector('.kws-regex').checked,
        },
    };
}

function syncQueryControls(panel) {
    const value = panel.querySelector('.kws-input').value;
    panel.querySelector('.kws-query-clear').hidden = !value;
    const disabled = !value.trim() || !!panel._kwTask || !!panel._kwReplacing;
    panel.querySelectorAll('.kws-go, .kws-replace-go').forEach(btn => { btn.disabled = disabled; });
}

function resetResults(panel) {
    panel.querySelectorAll('.kwsearch-summary, .kwsearch-tabs, .kwsearch-results, .kwrl-actions').forEach(el => el.replaceChildren());
    panel._kwJumps = [];
    if (panel._kwPreviewHandler) {
        panel.querySelector('.kws-replace').removeEventListener('input', panel._kwPreviewHandler);
        panel._kwPreviewHandler = null;
    }
}

function clearQuery(panel) {
    const input = panel.querySelector('.kws-input');
    input.value = '';
    panel._kwTask = null; // 不让在途搜索或替换预览重新填回已经清除的结果。
    panel._kwLastSearch = kwLastResult = null;
    resetResults(panel);
    panel.querySelector('.kwsearch-workspace').scrollTop = 0;
    const { scopes, opts } = readSearchState(panel);
    saveLastState('', scopes, opts);
    syncQueryControls(panel);
    input.focus({ preventScroll: true });
}

// 搜索和替换预览共用结果区；清除或关闭后，不再渲染旧请求。
function beginPanelTask(panel) {
    const token = Symbol();
    panel._kwTask = token;
    syncQueryControls(panel);
    return {
        active: () => panel.isConnected && panel._kwTask === token,
        finish: () => {
            if (panel._kwTask !== token) return;
            panel._kwTask = null;
            syncQueryControls(panel);
        },
    };
}

/* ---------- 查找替换（仅当前预设 / 当前聊天 / 当前角色卡，可勾选目标） ---------- */
function countMatches(text, query, opts) {
    try { return (`${text}`.match(buildRegex(query, opts)) || []).length; }
    catch (e) { return 0; }
}

// 角色卡可替换字段（普通字段写文本框触发保存；备用开场白走 merge-attributes）
function collectCharReplaceTargets(ch) {
    if (!ch) return [];
    const d = ch.data || {};
    const T = [];
    const addField = (label, selector, value, apply) => {
        if (value == null || value === '') return;
        T.push({ kind: 'field', label, selector, value: `${value}`, apply });
    };
    addField('角色描述', '#description_textarea', ch.description != null ? ch.description : d.description, v => { ch.description = v; if (ch.data) ch.data.description = v; });
    addField('开场白', '#firstmessage_textarea', ch.first_mes != null ? ch.first_mes : d.first_mes, v => { ch.first_mes = v; if (ch.data) ch.data.first_mes = v; });
    addField('性格', '#personality_textarea', ch.personality != null ? ch.personality : d.personality, v => { ch.personality = v; if (ch.data) ch.data.personality = v; });
    addField('场景', '#scenario_pole', ch.scenario != null ? ch.scenario : d.scenario, v => { ch.scenario = v; if (ch.data) ch.data.scenario = v; });
    addField('对话示例', '#mes_example_textarea', ch.mes_example != null ? ch.mes_example : d.mes_example, v => { ch.mes_example = v; if (ch.data) ch.data.mes_example = v; });
    addField('作者注释', '#creator_notes_textarea', d.creator_notes != null ? d.creator_notes : ch.creatorcomment, v => { if (ch.data) ch.data.creator_notes = v; ch.creatorcomment = v; });
    addField('主提示词', '#system_prompt_textarea', d.system_prompt, v => { if (ch.data) ch.data.system_prompt = v; });
    // 备用开场白
    const alts = Array.isArray(d.alternate_greetings) ? d.alternate_greetings : [];
    alts.forEach((g, i) => {
        if (g == null || `${g}` === '') return;
        T.push({
            kind: 'altgreet', label: `备用开场白 #${i + 1}`, index: i, value: `${g}`,
            apply: v => { if (ch.data && Array.isArray(ch.data.alternate_greetings)) ch.data.alternate_greetings[i] = v; },
        });
    });
    return T;
}

// 取第一处匹配的高亮片段
function makeSnippet(text, query, opts) {
    const raw = `${text}`;
    try {
        const re = buildRegex(query, opts); re.lastIndex = 0;
        const m = re.exec(raw);
        if (!m) return esc(raw.slice(0, 90));
        const i = m.index, len = m[0].length || query.length;
        const s = Math.max(0, i - 30), e = Math.min(raw.length, i + len + 50);
        return (s > 0 ? '…' : '') + esc(raw.slice(s, i)) + '<mark>' + esc(m[0]) + '</mark>' + esc(raw.slice(i + len, e)) + (e < raw.length ? '…' : '');
    } catch (e) { return esc(raw.slice(0, 90)); }
}

// 确认框沿用主面板的日夜模式。buttons: [{text, value, primary, danger}]
let kwConfirmCounter = 0;
function kwThemedConfirm(title, htmlBody, buttons) {
    const c = ctx();
    return new Promise((resolve) => {
        let settled = false, choice;
        const token = String(++kwConfirmCounter);
        const finish = (value) => {
            if (settled) return;
            settled = true;
            document.removeEventListener('click', onClick);
            resolve(value);
        };
        const onClick = (event) => {
            const button = event.target.closest?.('.kwc-btn');
            const wrap = button?.closest('.kwc-panel');
            if (!wrap || wrap.dataset.confirmToken !== token || choice) return;
            choice = buttons[Number(button.dataset.i)];
            if (!choice) return;
            event.preventDefault();
            closePanel(wrap).then(closed => finish(closed ? choice.value : undefined));
        };
        const btnHtml = buttons.map((b, i) => `<button type="button" class="kws-btn kwc-btn${b.danger ? ' kws-danger' : b.primary ? ' kws-primary' : ''}" data-i="${i}">${esc(b.text)}</button>`).join('');
        const html = `<div class="kwsearch-panel kwc-panel" data-mode="${getColorMode()}" data-confirm-token="${token}">
          <header class="kwsearch-head"><div class="kwsearch-heading">
            <span class="kwsearch-ic" aria-hidden="true"><i class="fa-solid fa-triangle-exclamation"></i></span>
            <h2 class="kwsearch-title" title="${esc(title)}">${esc(title)}</h2>
          </div></header>
          <div class="kwsearch-content"><div class="kwc-body">${htmlBody}</div></div>
          <div class="kwsearch-footer">${btnHtml}</div>
        </div>`;
        // Bind before showing the popup: an immediate click must not get lost,
        // and a slowly mounted popup must not miss a one-shot 60ms timer.
        document.addEventListener('click', onClick);
        try {
            Promise.resolve(c.callGenericPopup(html, c.POPUP_TYPE.TEXT, '', { transparent: true, okButton: '确定' }))
                .then(() => finish(choice?.value)).catch(() => finish(undefined));
        } catch (error) { finish(undefined); }
    });
}

// 收集可替换目标（每个预设条目 / 每条消息 / 每个角色卡字段为一项）
const REPLACE_SRC_LABEL = { preset: '预设', wi: '世界书', chat: '聊天', char: '角色卡', charbook: '角色内嵌世界书', regex: '正则' };
const REGEX_SRC_LABEL = { global: '全局正则', preset: '预设正则', character: '角色卡正则' };

// 角色绑定的世界书可替换目标：命名书（saveWorldInfo）+ 内嵌 character_book（merge-attributes）
async function collectCharBoundWorldTargets(ch) {
    const result = { wi: [], charbook: [] };
    if (!ch) return result;
    const c = ctx();
    const d = ch.data || {};
    const bookNames = new Set();
    if (d.extensions && d.extensions.world) bookNames.add(d.extensions.world);
    try {
        const wiMod = await import('/scripts/world-info.js');
        const fileName = `${ch.avatar || ''}`.replace(/\.[^.]+$/, '');
        const lore = (wiMod && wiMod.world_info && Array.isArray(wiMod.world_info.charLore))
            ? wiMod.world_info.charLore.find(x => x.name === fileName) : null;
        if (lore && Array.isArray(lore.extraBooks)) lore.extraBooks.forEach(n => bookNames.add(n));
    } catch (e) { /* ignore */ }
    const loader = c.loadWorldInfo || (typeof window !== 'undefined' && window.loadWorldInfo);
    if (loader) {
        for (const name of bookNames) {
            try {
                const data = await loader(name);
                const entries = (data && data.entries) ? data.entries : {};
                for (const uid of Object.keys(entries)) {
                    const e = entries[uid];
                    const keys = [].concat(e.key || [], e.keysecondary || []);
                    const title = e.comment || (keys.length ? keys.join(', ') : `#${uid}`);
                    result.wi.push({ book: name, uid, value: `${e.content || ''}`, title: `${name} · ${title}` });
                }
            } catch (e) { /* ignore */ }
        }
    }
    const emb = d.character_book && d.character_book.entries;
    if (emb) {
        const isArr = Array.isArray(emb);
        const keys = isArr ? emb.map((_, i) => i) : Object.keys(emb);
        for (const k of keys) {
            const e = emb[k];
            if (!e) continue;
            const kk = [].concat(e.keys || e.key || []);
            const title = e.comment || (kk.length ? kk.join(', ') : `内嵌#${k}`);
            result.charbook.push({ key: k, value: `${e.content || ''}`, title: `内嵌 · ${title}` });
        }
    }
    return result;
}

async function buildReplaceTargets(query, opts, scopes) {
    const c = ctx();
    const targets = [];
    if (scopes.preset) {
        const presetBinding = presetStore.capture();
        getPresetPrompts().forEach((p, presetIndex) => {
            if (!p || p.marker || !p.content) return;
            const cnt = countMatches(p.content, query, opts);
            if (cnt) targets.push({ source: 'preset', key: p.identifier, presetIndex, presetBinding, title: p.name || p.identifier || '(未命名条目)', count: cnt, text: `${p.content}` });
        });
    }
    if (scopes.world) {
        const items = await getWorldInfoEntries();
        items.forEach(it => {
            const cnt = countMatches(it.content, query, opts);
            if (cnt) targets.push({ source: 'wi', book: it.jump.book, uid: it.jump.uid, title: it.title, count: cnt, text: `${it.content}` });
        });
    }
    if (scopes.worldOne && scopes.worldOneBook) {
        const items = await getWorldInfoEntriesForBook(scopes.worldOneBook);
        items.forEach(it => {
            const cnt = countMatches(it.content, query, opts);
            if (cnt) targets.push({ source: 'wi', book: it.jump.book, uid: it.jump.uid, title: it.title, count: cnt, text: `${it.content}` });
        });
    }
    if (scopes.chat) {
        (c.chat || []).forEach((m, i) => {
            if (!m || typeof m.mes !== 'string') return;
            const cnt = countMatches(m.mes, query, opts);
            if (cnt) targets.push({ source: 'chat', key: i, title: `#${i} ${m.is_user ? (c.name1 || 'You') : (m.name || '')}`.trim(), count: cnt, text: m.mes });
        });
    }
    if (scopes.char) {
        const ch = (c.characters || [])[c.characterId];
        if (ch) {
            collectCharReplaceTargets(ch).forEach(t => {
                const cnt = countMatches(t.value, query, opts);
                if (cnt) targets.push({ source: 'char', key: t.label, title: t.label, count: cnt, text: t.value, _t: t });
            });
            // 角色绑定的世界书（命名书 + 内嵌 character_book）
            const bound = await collectCharBoundWorldTargets(ch);
            bound.wi.forEach(w => {
                const cnt = countMatches(w.value, query, opts);
                if (cnt) targets.push({ source: 'wi', book: w.book, uid: w.uid, title: w.title, count: cnt, text: w.value });
            });
            bound.charbook.forEach(b => {
                const cnt = countMatches(b.value, query, opts);
                if (cnt) targets.push({ source: 'charbook', cbkey: b.key, title: b.title, count: cnt, text: b.value });
            });
        }
    }
    for (const group of await regexStore.collect(scopes)) {
        for (const target of group.items) {
            const count = countMatches(target.text, query, opts);
            if (count) targets.push({ ...target, count });
        }
    }
    // 去重 wi（世界书范围与角色绑定书可能重叠）
    const seen = new Set();
    return targets.filter(t => {
        if (t.source !== 'wi') return true;
        const k = `${t.book}\u0000${t.uid}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
    });
}

// 浮窗打开时仍可切换聊天和角色，不能把旧预览写进新选中的对象。
function checkReplaceContext(chosen, preview) {
    const c = ctx();
    if (chosen.some(t => t.source === 'chat')) {
        const current = getChatLocation(c);
        const { file, group, avatar } = preview.location;
        if (current.file !== file || current.group !== group || current.avatar !== avatar ||
            c.chat !== preview.chat || chosen.some(t => t.source === 'chat' && c.chat?.[t.key]?.mes !== t.text)) {
            throw new Error('当前聊天或消息内容已变化，请重新查找可替换项。');
        }
    }
    if (chosen.some(t => t.source === 'char' || t.source === 'charbook') &&
        c.characters?.[c.characterId] !== preview.character) {
        throw new Error('当前角色已变化，请重新查找可替换项。');
    }
    return c;
}

// 执行替换（按来源分组保存）
async function applyReplaceTargets(chosen, query, replacement, opts, preview) {
    let done = 0, charSkipped = 0, presetDirty = false, chatDirty = false, altDirty = false, charbookDirty = false;
    const worldEdits = {};
    const safeResult = await regexStore.replaceTargets(chosen.filter(t => t.source === 'regex'), chosen.filter(t => t.source === 'preset'), query, replacement, opts);
    done += safeResult.done;
    presetDirty = safeResult.presetDirty;
    let c;
    try { c = checkReplaceContext(chosen, preview); }
    catch (error) { error.completed = done; throw error; }
    for (const t of chosen) {
        if (t.source === 'preset' || t.source === 'regex') {
            continue; // Already staged and safely saved above.
        } else if (t.source === 'chat') {
            const m = (c.chat || [])[t.key];
            if (m && typeof m.mes === 'string') {
                const cnt = countMatches(m.mes, query, opts);
                if (cnt) {
                    m.mes = m.mes.replace(buildRegex(query, opts), replacement);
                    if (Array.isArray(m.swipes) && typeof m.swipe_id === 'number' && m.swipes[m.swipe_id] != null) m.swipes[m.swipe_id] = m.mes;
                    done += cnt; chatDirty = true;
                    if (typeof c.updateMessageBlock === 'function') { try { c.updateMessageBlock(t.key, m); } catch (e) { /* ignore */ } }
                }
            }
        } else if (t.source === 'wi') {
            if (!worldEdits[t.book]) worldEdits[t.book] = [];
            worldEdits[t.book].push(t.uid);
        } else if (t.source === 'charbook') {
            const ch = (c.characters || [])[c.characterId];
            const emb = ch && ch.data && ch.data.character_book && ch.data.character_book.entries;
            const e = emb ? emb[t.cbkey] : null;
            if (e && typeof e.content === 'string') {
                const cnt = countMatches(e.content, query, opts);
                if (cnt) { e.content = e.content.replace(buildRegex(query, opts), replacement); done += cnt; charbookDirty = true; }
            }
        } else if (t.source === 'char') {
            const ct = t._t;
            const cnt = countMatches(ct.value, query, opts);
            if (!cnt) continue;
            const nv = `${ct.value}`.replace(buildRegex(query, opts), replacement);
            if (ct.kind === 'altgreet') {
                if (typeof ct.apply === 'function') ct.apply(nv);
                altDirty = true;
                done += cnt;
            } else {
                const el = document.querySelector(ct.selector);
                if (!el) { charSkipped += cnt; continue; }
                if (typeof ct.apply === 'function') ct.apply(nv);
                el.value = nv;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                done += cnt;
            }
        }
    }
    if (chatDirty) { try { if (typeof c.saveChat === 'function') await c.saveChat(); } catch (e) { console.warn(`[${EXT_ID}] 保存聊天失败`, e); } }
    if (presetDirty) {
        try { const oai = await import('/scripts/openai.js'); if (oai && oai.promptManager && typeof oai.promptManager.render === 'function') oai.promptManager.render(); } catch (e) { /* ignore */ }
    }
    if (altDirty) {
        const ch = (c.characters || [])[c.characterId];
        try {
            const headers = typeof c.getRequestHeaders === 'function' ? c.getRequestHeaders() : {};
            const arr = (ch && ch.data && Array.isArray(ch.data.alternate_greetings)) ? ch.data.alternate_greetings : [];
            const resp = await fetch('/api/characters/merge-attributes', {
                method: 'POST', headers,
                body: JSON.stringify({ avatar: ch.avatar, data: { alternate_greetings: arr } }),
            });
            if (!resp.ok) console.warn(`[${EXT_ID}] 保存备用开场白失败`, resp.status);
        } catch (e) { console.warn(`[${EXT_ID}] 保存备用开场白出错`, e); }
    }
    if (charbookDirty) {
        const ch = (c.characters || [])[c.characterId];
        try {
            const headers = typeof c.getRequestHeaders === 'function' ? c.getRequestHeaders() : {};
            const resp = await fetch('/api/characters/merge-attributes', {
                method: 'POST', headers,
                body: JSON.stringify({ avatar: ch.avatar, data: { character_book: ch.data.character_book } }),
            });
            if (!resp.ok) console.warn(`[${EXT_ID}] 保存内嵌世界书失败`, resp.status);
        } catch (e) { console.warn(`[${EXT_ID}] 保存内嵌世界书出错`, e); }
    }
    // 世界书：逐本加载 → 替换选中条目 → 保存
    const books = Object.keys(worldEdits);
    if (books.length) {
        const loader = c.loadWorldInfo || (typeof window !== 'undefined' && window.loadWorldInfo);
        const saver = c.saveWorldInfo || (typeof window !== 'undefined' && window.saveWorldInfo);
        for (const book of books) {
            try {
                if (!loader || !saver) { console.warn(`[${EXT_ID}] 缺少 loadWorldInfo/saveWorldInfo，无法保存世界书`); break; }
                const data = await loader(book);
                const entries = (data && data.entries) ? data.entries : {};
                let changed = false;
                for (const uid of worldEdits[book]) {
                    const e = entries[uid];
                    if (!e || typeof e.content !== 'string') continue;
                    const cnt = countMatches(e.content, query, opts);
                    if (cnt) { e.content = e.content.replace(buildRegex(query, opts), replacement); done += cnt; changed = true; }
                }
                if (changed) await saver(book, data, true);
            } catch (e) { console.warn(`[${EXT_ID}] 保存世界书失败: ${book}`, e); }
        }
    }
    return { done, charSkipped };
}

// 点「查找可替换项」：收集目标并渲染勾选列表
async function startReplaceFlow(panel) {
    if (panel._kwTask || panel._kwReplacing) return;
    const { query, scopes, opts } = readSearchState(panel);
    if (!query) return;
    if (!scopes.preset && !scopes.world && !(scopes.worldOne && scopes.worldOneBook) && !scopes.chat && !scopes.char && !REGEX_SCOPES.some(s => scopes[s.key])) {
        kwToast('请先勾选当前数据范围或正则脚本范围', 'info');
        return;
    }
    try { buildRegex(query, opts); } catch (error) { kwToast('正则表达式无效：' + error.message, 'warning'); return; }
    resetResults(panel);
    const summary = panel.querySelector('.kwsearch-summary');
    const task = beginPanelTask(panel);
    summary.textContent = '正在查找可替换项…';
    revealInWorkspace(summary);
    const c = ctx();
    const preview = { location: getChatLocation(c), chat: c.chat, character: c.characters?.[c.characterId] };
    try {
        const targets = await buildReplaceTargets(query, opts, scopes);
        if (!task.active()) return;
        if (!targets.length) { summary.textContent = '这些范围里没有可替换的匹配'; return; }
        const replacement = panel.querySelector('.kws-replace').value;
        renderReplaceList(panel, targets, { query, replacement, opts, preview });
    } catch (error) {
        if (!task.active()) return;
        console.warn(`[${EXT_ID}] 收集替换目标失败`, error);
        summary.textContent = error.message || '收集替换目标失败';
    } finally {
        if (task.active()) revealInWorkspace(summary, 120);
        task.finish();
    }
}

function renderReplaceList(panel, targets, { query, replacement, opts, preview }) {
    const summary = panel.querySelector('.kwsearch-summary');
    const tabs = panel.querySelector('.kwsearch-tabs');
    const box = panel.querySelector('.kwsearch-results');
    const actions = panel.querySelector('.kwrl-actions');
    const totalHits = targets.reduce((a, t) => a + t.count, 0);
    setResultSummary(summary, { icon: 'fa-right-left', title: '替换预览', detail: '勾选需要修改的条目', stats: `${totalHits} 处匹配 · ${targets.length} 个条目` });
    tabs.innerHTML = '';

    let html = `<div class="kwsearch-replist">
      <div class="kwrl-head">
        <label class="kwrl-all"><input type="checkbox" class="kwrl-allcb" checked> 全选</label>
        <button type="button" class="kws-btn kwrl-backup" title="下载所选目标的原始内容备份"><i class="fa-solid fa-download" aria-hidden="true"></i> 备份原文</button>
        <button type="button" class="kws-btn kwrl-cancel" title="返回搜索结果"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i> 返回</button>
      </div>
      <div class="kwrl-items">`;
    targets.forEach((t, idx) => {
        const sourceLabel = t.source === 'regex' ? REGEX_SRC_LABEL[t.regexScope] : REPLACE_SRC_LABEL[t.source];
        const owner = t.source === 'regex' ? `<span class="kwrl-owner">${esc(t.ownerLabel)}${t.disabled ? ' · 已停用' : ''}</span>` : '';
        html += `<label class="kwrl-item" ${t.source === 'regex' ? `data-regex-region="${t.regexScope}"` : ''}>
          <input type="checkbox" class="kwrl-cb" data-idx="${idx}" checked>
          <span class="kwrl-body">
            <span class="kwrl-meta"><span class="kwrl-src kwrl-src-${t.source}">${sourceLabel}</span> <span class="kwrl-title" title="${esc(t.title)}">${esc(t.title)}</span> <span class="kwrl-cnt">×${t.count}</span></span>
            ${owner}
            <span class="kwrl-snip">${t.source === 'regex' ? '<span class="kwrl-preview-label">原内容</span>' : ''}${makeSnippet(t.text, query, opts)}</span>
            ${t.source === 'regex' ? `<span class="kwrl-after"><span class="kwrl-preview-label">替换后</span><span data-preview-idx="${idx}"></span></span>` : ''}
          </span>
        </label>`;
    });
    box.innerHTML = html + '</div></div>';
    actions.innerHTML = `<button type="button" class="kws-btn kws-danger kwrl-go">替换所选（<span class="kwrl-n">${targets.length}</span>）</button>`;

    const allcb = box.querySelector('.kwrl-allcb');
    const cbs = Array.from(box.querySelectorAll('.kwrl-cb'));
    const button = actions.querySelector('.kwrl-go');
    const nSpan = button.querySelector('.kwrl-n');
    const upd = () => {
        const n = cbs.filter(c => c.checked).length;
        nSpan.textContent = n;
        allcb.checked = n === cbs.length;
        allcb.indeterminate = n > 0 && n < cbs.length;
    };
    allcb.addEventListener('change', () => { cbs.forEach(c => { c.checked = allcb.checked; }); upd(); });
    cbs.forEach(c => c.addEventListener('change', upd));
    box.querySelector('.kwrl-cancel').addEventListener('click', () => {
        if (panel._kwLastSearch) {
            renderResults(panel, panel._kwLastSearch);
            revealInWorkspace(summary, 108);
        } else resetResults(panel);
    });
    const replacementInput = panel.querySelector('.kws-replace');
    const updatePreviews = () => {
        const value = replacementInput ? replacementInput.value : replacement;
        box.querySelectorAll('[data-preview-idx]').forEach(element => {
            const target = targets[Number(element.dataset.previewIdx)];
            try {
                const next = replaceText(target.text, query, value, opts).value;
                const match = buildRegex(query, opts).exec(target.text);
                const start = Math.max(0, (match?.index || 0) - 30);
                const end = Math.min(next.length, start + 340);
                element.textContent = next ? (start ? '…' : '') + next.slice(start, end) + (end < next.length ? '…' : '') : '（替换后为空）';
            } catch (error) { element.textContent = error.message; }
        });
    };
    panel._kwPreviewHandler = updatePreviews;
    replacementInput?.addEventListener('input', updatePreviews);
    updatePreviews();
    box.querySelector('.kwrl-backup').addEventListener('click', () => {
        const selected = cbs.filter(cb => cb.checked).map(cb => targets[Number(cb.dataset.idx)]);
        if (!selected.length) { kwToast('请先勾选需要备份的目标', 'info'); return; }
        const data = { format: 'keyword-search-original-content', version: 1, createdAt: new Date().toISOString(), items: selected.map(target => ({
            source: target.source, region: target.regexScope, owner: target.ownerLabel || target.presetBinding?.name,
            key: target.key, title: target.title, text: target.text, script: target.originalScript,
        })) };
        const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
        const link = document.createElement('a');
        link.href = url; link.download = 'keyword-search-original-content-' + Date.now() + '.json';
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    button.addEventListener('click', async () => {
        if (panel._kwReplacing) return;
        const chosen = cbs.filter(c => c.checked).map(c => targets[+c.dataset.idx]);
        if (!chosen.length) { kwToast('请至少勾选一项', 'info'); return; }
        if (panel.querySelector('.kws-input').value.trim() !== query ||
            panel.querySelector('.kws-case').checked !== opts.caseSensitive || panel.querySelector('.kws-regex').checked !== opts.regex) {
            kwToast('查找内容或匹配模式已变化，请重新查找可替换项。', 'warning'); return;
        }
        const liveRepl = replacementInput ? replacementInput.value : replacement;
        const hits = chosen.reduce((a, t) => a + t.count, 0);
        const regions = [...new Set(chosen.map(t => t.source === 'regex' ? REGEX_SRC_LABEL[t.regexScope] : REPLACE_SRC_LABEL[t.source]))];
        const msg = `将把「<b>${esc(query)}</b>」替换为「<b>${esc(liveRepl) || '（空，即删除该词）'}</b>」<br><br>`
            + `来源：<b>${regions.map(esc).join(' / ')}</b><br>所选 <b>${chosen.length}</b> 项，共 <b>${hits}</b> 处。<br><br>`
            + `<b>会直接修改并保存，无法自动撤销，建议先备份原文。</b><br>正则脚本仅修改「替换为」字段。确定替换？`;
        panel._kwReplacing = true; button.disabled = true;
        syncQueryControls(panel);
        let refresh = false;
        try {
            checkReplaceContext(chosen, preview);
            const ok = await kwThemedConfirm('确认替换', msg, [
                { text: '取消', value: false },
                { text: '替换所选', value: true, primary: true, danger: true },
            ]);
            if (!ok) return;
            checkReplaceContext(chosen, preview);
            const r = await applyReplaceTargets(chosen, query, liveRepl, opts, preview);
            let tip = `已替换 ${r.done} 处`;
            if (r.charSkipped) tip += `；角色卡 ${r.charSkipped} 处在未打开的高级定义里已跳过（先打开一次角色「高级定义」再替换）`;
            kwToast(tip, r.charSkipped ? 'warning' : 'success');
            refresh = panel.isConnected && panel.querySelector('.kws-input').value.trim() === query;
        } catch (e) {
            console.warn(`[${EXT_ID}] 替换保存失败`, e);
            const partial = e.completed ? `已有 ${e.completed} 处完成保存；其余来源未全部保存。` : '';
            kwToast(partial + (e.message || '替换保存失败，请保留预览并重新查找。'), 'warning');
        } finally {
            panel._kwReplacing = false; button.disabled = false;
            syncQueryControls(panel);
            if (refresh) doSearch(panel);
        }
    });
    upd();
}


async function doSearch(panel) {
    if (panel._kwTask || panel._kwReplacing) return;
    const { query, scopes, opts } = readSearchState(panel);
    if (!query) return;
    resetResults(panel);
    const summary = panel.querySelector('.kwsearch-summary');
    const task = beginPanelTask(panel);
    summary.textContent = '搜索中…';
    revealInWorkspace(summary);
    try {
        const groups = await runSearch(query, scopes, opts, stage => {
            if (task.active()) summary.textContent = `搜索中… ${stage}`;
        });
        if (!task.active()) return;
        const result = { groups, query, opts };
        renderResults(panel, result);
        kwLastResult = result;
        addHistory(query);
        saveLastState(query, scopes, opts);
        renderHistory(panel);
    } catch (error) {
        if (task.active()) summary.innerHTML = `<span class="kwsearch-error">${esc(error.message)}</span>`;
    } finally {
        if (task.active()) revealInWorkspace(summary, 108);
        task.finish();
    }
}

// 渲染最近搜索记录
function renderHistory(panel) {
    const box = panel.querySelector('.kwsearch-history');
    if (!box) return;
    const h = getHistory();
    box.hidden = !h.length;
    if (!h.length) { box.replaceChildren(); return; }
    let html = '<span class="kws-hist-label">最近</span><div class="kws-hist-list" role="group" aria-label="最近搜索，可横向滚动">';
    for (const q of h) {
        html += `<span class="kws-hist-chip" data-q="${esc(q)}"><button type="button" class="kws-hist-q" title="${esc(q)}">${esc(q)}</button><button type="button" class="kws-hist-del" aria-label="删除记录：${esc(q)}" title="删除"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button></span>`;
    }
    html += '</div><button type="button" class="kws-hist-clear" aria-label="清空历史记录" title="清空全部">清空</button>';
    box.innerHTML = html;
}

// 恢复勾选状态
function applyScopes(panel, scopes, opts) {
    if (scopes) {
        panel.querySelectorAll('[data-scope]').forEach(cb => {
            if (Object.prototype.hasOwnProperty.call(scopes, cb.dataset.scope)) cb.checked = !!scopes[cb.dataset.scope];
        });
    }
    if (opts) {
        const cs = panel.querySelector('.kws-case'); if (cs) cs.checked = !!opts.caseSensitive;
        const rg = panel.querySelector('.kws-regex'); if (rg) rg.checked = !!opts.regex;
    }
}

/* ---------- 跳转到关键词所在位置 ---------- */

function kwToast(msg, type) {
    try {
        if (typeof toastr !== 'undefined') (toastr[type] || toastr.info)(msg);
        else console.log(`[${EXT_ID}] ${msg}`);
    } catch (e) { /* ignore */ }
}

function waitFor(getter, timeout = 4000, interval = 80) {
    return new Promise((resolve) => {
        const start = Date.now();
        const tick = () => {
            let v;
            try { v = getter(); } catch (e) { v = null; }
            if (v) return resolve(v);
            if (Date.now() - start >= timeout) return resolve(null);
            setTimeout(tick, interval);
        };
        tick();
    });
}

function flash(el) {
    if (!el) return;
    el.classList.add('kwsearch-flash');
    setTimeout(() => el.classList.remove('kwsearch-flash'), 2000);
}

let kwSearchWindow;
let kwViewer;
let kwWindowTitleId = 0;
const kwFloatingWindows = new WeakMap();

function closeOnEscape(event, close) {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    close();
}

function mountFloatingPanel(panel) {
    const header = panel.querySelector('.kwsearch-head');
    const title = header.querySelector('.kwsearch-title');
    title.id = `kwsearch-window-title-${++kwWindowTitleId}`;
    panel.classList.add('kwsearch-window');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-labelledby', title.id);
    panel.addEventListener('keydown', event => closeOnEscape(event, () => closePanel(panel)));
    const movement = positionFloatingWindow(panel, header, centerFloatingWindow);
    kwFloatingWindows.set(panel, movement);
    document.body.append(panel);
    movement.sync();
    return movement;
}

function closePanel(panel) {
    if (panel === kwSearchWindow?.panel) {
        kwSearchWindow.close();
        return Promise.resolve(true);
    }
    const movement = kwFloatingWindows.get(panel);
    if (movement) {
        movement.dispose();
        kwFloatingWindows.delete(panel);
        panel.remove();
        if (panel === kwViewer) kwViewer = null;
        return Promise.resolve(true);
    }
    const dialog = panel.closest('dialog');
    const button = dialog?.querySelector('.popup-button-ok, .popup-button-close');
    if (button) button.click();
    else if (dialog?.open) dialog.close();
    return dialog ? waitFor(() => !dialog.open) : Promise.resolve(true);
}

async function jumpTo(jump, panel) {
    if (panel._kwJumping || !panel._kwLastSearch) return;
    panel._kwJumping = true;
    const { query, opts } = panel._kwLastSearch;
    const match = { query, opts, panel }; // 始终用这条结果的搜索条件，不能用输入框里正在编辑的内容。
    try {
        if (panel !== kwSearchWindow?.panel) return;
        kwSearchWindow.minimize(false);
        clearJumpHighlight();
        await doJump(jump, match);
    } catch (error) {
        console.warn(`[${EXT_ID}] 跳转失败`, jump, error);
        kwToast('未能自动定位，请手动查找该条目', 'warning');
    } finally { panel._kwJumping = false; }
}

async function doJump(jump, match) {
    switch (jump.type) {
        case 'chat': return jumpChat(jump, match);
        case 'chatfile': return jumpChatFile(jump, match);
        case 'chatArchive': return showChatArchive(jump, match);
        case 'wi': return jumpWorldInfo(jump, match);
        case 'embeddedWorld': return showEmbeddedWorld(jump, match);
        case 'preset':
        case 'presetAll': return jumpPresetGlobal(jump, match);
        case 'regexReplacement': return showRegexReplacementViewer(jump, match);
        case 'char': return jumpChar(jump, match);
    }
}

function isVisible(el) {
    return !!el?.getClientRects().length && el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility === 'visible';
}

function revealMatchInField(field, match) {
    if (!match.panel.isConnected || !match.panel.hidden) return;
    flash(field);
    if (!highlightField(field, buildRegex(match.query, match.opts), { focus: !isCompactWindow() })) {
        centerJumpTarget(field);
        kwToast('已定位，但正文已无匹配。请重新搜索。', 'info');
    }
}

// 只补到目标所在楼层，避免为一次跳转渲染整个长聊天。
async function ensureMessageRendered(mesid, isCurrent) {
    const chat = document.getElementById('chat');
    if (!chat || !isCurrent()) return null;
    const getMessage = () => chat.querySelector(`.mes[mesid="${mesid}"]`);
    if (getMessage()) return getMessage();
    try {
        const host = await import('/script.js');
        if (!isCurrent()) return null;
        const first = Number(chat.querySelector('.mes[mesid]')?.getAttribute('mesid') ?? ctx().chat?.length);
        if (first > mesid) await host.showMoreMessages?.(first - mesid);
    } catch (error) { console.warn(`[${EXT_ID}] 加载旧消息失败，改用按钮`, error); }
    for (let i = 0; isCurrent() && i < 40 && !getMessage(); i++) {
        const btn = document.getElementById('show_more_messages');
        if (!btn) break;
        const first = chat.querySelector('.mes[mesid]');
        btn.click();
        if (!await waitFor(() => getMessage() || !isCurrent() || chat.querySelector('.mes[mesid]') !== first, 700)) break;
    }
    return isCurrent() ? getMessage() : null;
}

async function jumpChat({ mesid, title, location }, match) {
    const isCurrent = () => {
        const now = getChatLocation();
        return now.file === location.file && now.group === location.group && (now.group || now.avatar === location.avatar);
    };
    if (!isCurrent()) {
        kwToast('当前聊天已切换，请重新搜索后再定位', 'warning');
        return;
    }
    const message = await ensureMessageRendered(mesid, isCurrent);
    if (!match.panel.isConnected || !match.panel.hidden) return;
    if (!isCurrent()) { kwToast('当前聊天已切换，请重新搜索后再定位', 'warning'); return; }
    const editor = message?.querySelector('.edit_textarea');
    const raw = ctx().chat?.[mesid]?.mes;
    const regex = buildRegex(match.query, match.opts);
    if (isVisible(editor) && regex.test(editor.value)) {
        revealMatchInField(editor, match);
        return;
    }
    if (isVisible(message)) {
        flash(message);
        if (highlightMessage(message, regex)) return;
        centerJumpTarget(message);
    }
    // Markdown、宏或输出正则可能让原文命中不在渲染结果里；不进入编辑模式、不改原文。
    regex.lastIndex = 0;
    if (typeof raw === 'string' && regex.test(raw)) {
        return showTextViewer({ title, source: '聊天消息原文', text: raw, match });
    }
    kwToast('该消息已不在当前聊天，或正文已无匹配。请重新搜索。', 'info');
}

async function jumpChatFile(jump, match) {
    const { avatar, file, mesid, title } = jump;
    const c = ctx();
    const now = getChatLocation(c);
    if (now.avatar !== avatar || now.group || (now.file !== file && typeof c.openCharacterChat !== 'function')) {
        const messages = await readChatArchive(jump);
        return showTextViewer({ title, source: '聊天存档 · 消息原文', text: messages[mesid]?.mes, match });
    }
    if (now.file !== file) await c.openCharacterChat(file);
    return jumpChat({ mesid, title, location: { file, avatar, group: null } }, match);
}

async function showChatArchive(jump, match) {
    const messages = await readChatArchive(jump);
    return showTextViewer({ title: jump.title, source: '聊天存档', text: archiveText(messages), match });
}

async function showEmbeddedWorld(jump, match) {
    const ch = ctx().characters?.find(ch => ch?.avatar === jump.avatar);
    const entry = ch?.data?.character_book?.entries?.[jump.key];
    return showTextViewer({ title: jump.title, source: '角色内嵌世界书', text: entry?.content, match });
}

// 翻页用酒馆当前排序和每页数量，不改排序/分页设置。
async function worldEntryOnPage(pagination, world, data, uid, findEntry) {
    if (!pagination?.data('pagination')?.initialized) return null;
    const hasUid = entries => entries?.some(entry => String(entry?.uid) === uid);
    if (hasUid(pagination.pagination('getCurrentPageData'))) return waitFor(findEntry);
    const perPage = Number(pagination.find('.J-paginationjs-size-select').val());
    const currentPage = pagination.pagination('getCurrentPageNum');
    const pageCount = pagination.pagination('getTotalPage');
    let page = 0;
    if (Number.isFinite(perPage) && perPage > 0 && typeof world?.sortWorldInfoEntries === 'function') {
        const entries = Object.values(data.entries).filter(e => e && typeof e === 'object' && !Array.isArray(e));
        const sorted = world.sortWorldInfoEntries(entries);
        const index = sorted.findIndex(entry => String(entry.uid) === uid);
        if (index >= 0) page = Math.floor(index / perPage) + 1;
    }
    // Pagination.js 的自定义回调可检查页面数据而无需创建一整页编辑器。
    const contains = n => {
        let found = false;
        pagination.pagination('go', [n, entries => { found = hasUid(entries); }]);
        return found;
    };
    if (page < 1 || page > pageCount || !contains(page)) {
        page = 0;
        for (let n = 1; n <= pageCount; n++) {
            if (n !== currentPage && contains(n)) { page = n; break; }
        }
    }
    pagination.pagination(page || currentPage);
    return page ? waitFor(findEntry) : null;
}

async function jumpWorldInfo(jump, match) {
    const { book, title } = jump;
    const $ = window.jQuery;
    const c = ctx();
    const world = await import('/scripts/world-info.js').catch(() => null);
    const data = await (c.loadWorldInfo || world?.loadWorldInfo)?.(book);
    const savedEntry = data?.entries?.[jump.uid];
    if (!savedEntry) { kwToast('世界书条目已不存在，请重新搜索', 'warning'); return; }
    const preview = () => showTextViewer({ title, source: '世界书条目原文', text: savedEntry.content, match });
    const uid = String(savedEntry.uid ?? jump.uid);
    const editor = document.getElementById('world_editor_select');
    const list = document.getElementById('world_popup_entries_list');
    if (!$ || !editor || !list || !getAllWorldNames().includes(book)) return preview();
    const isSelected = () => editor.selectedOptions[0]?.textContent === book;
    const findEntry = () => isSelected() && Array.from(list.children).find(el => el.getAttribute('uid') === uid);
    const pagination = $('#world_info_pagination');
    const previousPage = pagination.children('.paginationjs')[0];
    const previousEntry = list.firstElementChild;
    let entry = findEntry();
    const filter = document.getElementById('world_info_search');
    if (!isSelected() || (!entry && (filter?.value || !list.children.length))) {
        if (typeof world?.openWorldInfoEditor === 'function') world.openWorldInfoEditor(book);
        else {
            if (!isVisible(document.getElementById('WorldInfo'))) document.getElementById('WIDrawerIcon')?.click();
            const option = Array.from(editor.options).find(option => option.textContent === book);
            if (!option) return preview();
            $(editor).val(option.value).trigger('change');
        }
        // 选书下拉会先更新；等新列表挂载，不能拿到前一本书同 UID 的条目。
        if (!await waitFor(() => isSelected() && list.children.length &&
            (previousPage ? pagination.children('.paginationjs')[0] !== previousPage : list.firstElementChild !== previousEntry))) return preview();
        entry = findEntry();
    } else if (!isVisible(document.getElementById('WorldInfo'))) {
        document.getElementById('WIDrawerIcon')?.click();
    }
    if (!entry) {
        try { entry = await worldEntryOnPage(pagination, world, data, uid, findEntry); }
        catch (error) { console.warn(`[${EXT_ID}] 世界书翻页失败，使用原文预览`, error); }
    }
    if (!entry) return preview();
    const selector = 'textarea[name="content"], textarea.world_entry_content';
    const toggle = entry.querySelector('.inline-drawer-toggle');
    if (!isVisible(entry.querySelector(selector)) && toggle && !toggle.classList.contains('up')) toggle.click();
    const field = await waitFor(() => {
        if (findEntry() !== entry || $(entry).find('.inline-drawer-content:animated').length) return null;
        const el = entry.querySelector(selector);
        return isVisible(el) ? el : null;
    });
    if (!field) return preview();
    revealMatchInField(field, match);
}

// 在提示词管理器列表里按 identifier 精确找条目（避开选择器转义问题）
function findPresetItem(identifier) {
    const list = document.getElementById('completion_prompt_manager_list');
    if (!list) return null;
    return Array.from(list.querySelectorAll('[data-pm-identifier]'))
        .find(el => el.getAttribute('data-pm-identifier') === identifier) || null;
}

function findMatchingPrompt(prompts, jump, match) {
    const { identifier, idx } = jump;
    const candidates = prompts.filter(p => p && !p.marker && p.identifier === identifier);
    const regex = buildRegex(match.query, match.opts);
    const matches = p => p?.content && (regex.lastIndex = 0, regex.test(p.content));
    const atIndex = prompts[idx];
    if (candidates.includes(atIndex) && atIndex.name === jump.name && matches(atIndex)) return atIndex;
    return candidates.find(p => p.name === jump.name && matches(p)) || candidates.find(matches)
        || (candidates.includes(atIndex) ? atIndex : candidates.find(p => p.name === jump.name) || candidates[0]);
}

const PRESET_CONTENT = '#completion_prompt_manager_popup_entry_form_prompt';
async function jumpPreset(jump, match) {
    const prompts = getPresetPrompts();
    const target = findMatchingPrompt(prompts, jump, match);
    if (!target) { kwToast('该预设条目已不存在，请重新搜索', 'warning'); return; }
    const icon = document.getElementById('leftNavDrawerIcon');
    if (icon?.classList.contains('closedIcon')) icon.click();
    const getField = () => {
        const el = document.querySelector(PRESET_CONTENT);
        return isVisible(el) && !window.jQuery(el).parents('.drawer-content:animated').length ? el : null;
    };
    // 直接载入命中的条目对象，避免 identifier 重复时打开另一条。
    try {
        const { promptManager: pm } = await import('/scripts/openai.js');
        if (pm?.loadPromptIntoEditForm && pm?.showPopup) {
            pm.clearEditForm?.();
            pm.clearInspectForm?.();
            pm.loadPromptIntoEditForm(target);
            pm.showPopup();
            const field = await waitFor(getField);
            if (field) return revealMatchInField(field, match);
        }
    } catch (error) { console.warn(`[${EXT_ID}] 打开预设编辑表单失败`, error); }
    const unique = prompts.filter(p => p?.identifier === target.identifier).length === 1;
    const edit = unique && findPresetItem(target.identifier)?.querySelector('.prompt-manager-edit-action');
    if (edit) {
        edit.click();
        const field = await waitFor(getField);
        if (field) return revealMatchInField(field, match);
    }
    return showTextViewer({ title: jump.title, source: '提示词原文', text: target.content, match });
}

// 高亮的是原始文本，不解释 HTML、宏或 Markdown。
function highlightHtml(raw, { query, opts }) {
    const text = `${raw ?? ''}`;
    const regex = buildRegex(query, opts);
    let out = '', last = 0, hit, count = 0;
    while (count < 8000 && (hit = regex.exec(text))) {
        const mark = hit[0] ? `<mark>${esc(hit[0])}</mark>` : '<mark class="kwsearch-zero-hit" aria-label="零宽匹配"></mark>';
        out += esc(text.slice(last, hit.index)) + mark;
        last = regex.lastIndex;
        if (!hit[0]) regex.lastIndex++;
        count++;
    }
    return out + esc(text.slice(last));
}

// 不能直接打开原生编辑框的结果共用只读查看器，自动滚到第一处高亮。
function showTextViewer({ title, source, text, match, onEdit }) {
    if (!match.panel.isConnected || !match.panel.hidden) return; // 跳转加载期间已关闭或恢复搜索，不再弹出旧预览。
    if (text == null) { kwToast('该条目已不存在，请重新搜索', 'warning'); return; }
    if (kwViewer) closePanel(kwViewer);
    const wrapper = document.createElement('div');
    wrapper.innerHTML = `<div class="kwsearch-panel kwv-panel" data-mode="${getColorMode()}">
      <header class="kwsearch-head">
        <div class="kwsearch-heading">
          <span class="kwsearch-ic" aria-hidden="true"><i class="fa-solid fa-file-lines"></i></span>
          <div class="kwv-heading">
            <span class="kwv-preset" title="${esc(source)}">${esc(source)} · 只读预览</span>
            <h2 class="kwsearch-title" title="${esc(title)}">${esc(title)}</h2>
          </div>
        </div>
        <button type="button" class="kws-btn kws-icon-btn kwv-close" title="关闭" aria-label="关闭"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
      </header>
      <div class="kwsearch-content kwv-body" tabindex="0">${text ? highlightHtml(text, match) : '<span class="kwv-empty">（该条目无内容）</span>'}</div>
      ${onEdit ? `<div class="kwsearch-footer"><button type="button" class="kws-btn kws-primary kwv-switch"><i class="fa-solid fa-right-left" aria-hidden="true"></i> 切换到此预设并编辑</button></div>` : ''}
    </div>`;
    const viewer = wrapper.firstElementChild;
    viewer.querySelector('.kwv-close').addEventListener('click', () => closePanel(viewer));
    viewer.querySelector('.kwv-switch')?.addEventListener('click', async () => {
        try { if (await closePanel(viewer)) await onEdit(); }
        catch (error) {
            console.warn(`[${EXT_ID}] 转到原生编辑器失败`, error);
            kwToast('无法打开目标编辑器，请重新搜索', 'warning');
        }
    }, { once: true });
    kwViewer = viewer;
    mountFloatingPanel(viewer);
    const body = viewer.querySelector('.kwv-body');
    const first = body.querySelector('mark');
    if (first) centerJumpTarget(first);
    viewer.querySelector('.kwv-close').focus({ preventScroll: true });
}

async function jumpPresetGlobal(jump, match) {
    const pm = getOpenAIPresetManager();
    const current = pm?.getSelectedPresetName?.();
    if (jump.preset === current && (current != null || jump.type === 'preset')) return jumpPreset(jump, match);
    const preset = pm?.getCompletionPresetByName?.(jump.preset);
    const target = findMatchingPrompt(Array.isArray(preset?.prompts) ? preset.prompts : [], jump, match);
    return showTextViewer({
        title: jump.name || jump.identifier || jump.title, source: jump.preset, text: target?.content, match,
        onEdit: () => switchPresetThenJump(jump, match),
    });
}

// 询问是否保存当前预设 → 切换 → 定位（真正会改动当前预设的路径）
async function switchPresetThenJump(jump, match) {
    const pm = getOpenAIPresetManager();
    if (!pm) { kwToast('未找到预设管理器', 'warning'); return; }
    const curName = (typeof pm.getSelectedPresetName === 'function') ? pm.getSelectedPresetName() : null;
    if (jump.preset === curName) return jumpPreset(jump, match);

    let choice = null;
    try {
        const msg = `切换到预设「<b>${esc(jump.preset)}</b>」才能在编辑器中打开这条。<br><br>`
            + `当前预设「<b>${esc(curName || '未知')}</b>」<b>未保存的修改将会丢失</b>。要先保存吗？`;
        choice = await kwThemedConfirm('切换预设', msg, [
            { text: '取消', value: 0 },
            { text: '不保存，直接切换', value: 1 },
            { text: '保存当前并切换', value: 2, primary: true },
        ]);
    } catch (e) { console.warn(`[${EXT_ID}] 预设切换确认弹窗失败`, e); return; }
    if (!choice) return; // 0/undefined 取消
    if (choice === 2) {
        try { await presetStore.saveCurrent(); }
        catch (e) { console.warn(`[${EXT_ID}] 保存当前预设失败`, e); kwToast('保存当前预设失败，已取消切换', 'warning'); return; }
    }
    try {
        const val = pm.findPreset(jump.preset);
        if (val === undefined || val === null) { kwToast('未找到目标预设', 'warning'); return; }
        await pm.selectPreset(val);
    } catch (e) { console.warn(`[${EXT_ID}] 切换预设失败`, e); kwToast('切换预设失败', 'warning'); return; }
    if (!await waitFor(() => pm.getSelectedPresetName?.() === jump.preset, 6000)) {
        kwToast('未能切换到目标预设', 'warning');
        return;
    }
    return jumpPreset(jump, match);
}

const CHAR_MAIN_FIELDS = { description: '#description_textarea', first_mes: '#firstmessage_textarea' };
const CHAR_ADV_FIELDS = {
    personality: '#personality_textarea',
    scenario: '#scenario_pole, #scenario',
    mes_example: '#mes_example_textarea',
    creator_notes: '#creator_notes_textarea',
    system_prompt: '#system_prompt_textarea',
    post_history: '#post_history_instructions_textarea, #post_history_instructions',
};

function expandFieldDrawers(field) {
    const drawers = [];
    for (let el = field?.closest('.inline-drawer-content'); el; el = el.parentElement?.closest('.inline-drawer-content')) drawers.unshift(el);
    for (const content of drawers) {
        if (getComputedStyle(content).display !== 'none') continue;
        content.parentElement.querySelector(':scope > .inline-drawer-toggle, :scope > .inline-drawer-header .inline-drawer-toggle')?.click();
    }
}

async function jumpChar(jump, match) {
    const { avatar, field, index, title } = jump;
    const c = ctx();
    const ch = c.characters?.find(ch => ch?.avatar === avatar);
    const item = characterToItems(ch).find(item => item.jump.field === field && item.jump.index === index);
    const preview = () => showTextViewer({ title, source: '角色卡字段', text: item?.content, match });
    if (!item || avatar !== getChatLocation(c).avatar || c.groupId) return preview();
    const main = CHAR_MAIN_FIELDS[field] || field === 'altgreet';
    const card = document.getElementById('avatar_url_pole');
    if (card && card.value !== avatar) await c.selectCharacterById?.(c.characterId);
    if (card && card.value !== avatar) return preview();
    if (main) {
        const drawer = document.getElementById('right-nav-panel');
        if (!isVisible(drawer)) document.getElementById('rightNavDrawerIcon')?.click();
        if (!isVisible(document.querySelector('#character_name_pole'))) {
            await c.selectCharacterById?.(c.characterId);
        }
        if (isVisible(document.getElementById('creators_note_desc_hidden'))) {
            document.getElementById('spoiler_free_desc_button')?.click();
        }
        if (field === 'altgreet') document.querySelector('.open_alternate_greetings')?.click();
    } else if (!isVisible(document.getElementById('character_popup'))) {
        document.getElementById('advanced_div')?.click();
    }
    const selector = field === 'altgreet'
        ? `dialog[open] .alternate_greeting[data-index="${index}"] .alternate_greeting_text`
        : CHAR_MAIN_FIELDS[field] || CHAR_ADV_FIELDS[field];
    if (!selector) return preview();
    expandFieldDrawers(document.querySelector(selector));
    const el = await waitFor(() => {
        const field = document.querySelector(selector);
        return isVisible(field) && !window.jQuery(field).parents('.inline-drawer-content:animated').length ? field : null;
    });
    if (!el || getChatLocation().avatar !== avatar) return preview();
    revealMatchInField(el, match);
}

function showRegexReplacementViewer({ title, target }, match) {
    try {
        const script = regexStore.readTarget(target);
        const source = `${REGEX_SRC_LABEL[target.regexScope]} · ${target.ownerLabel} · 替换为`;
        return showTextViewer({ title, source, text: script.replaceString, match });
    } catch (error) { kwToast(error.message || '正则来源已变化，请重新搜索。', 'warning'); }
}

// 用面板内的按钮和搜索框选择世界书，筛选不会改变已选书名。
function bindWorldPicker(panel, savedBook) {
    const worldAll = panel.querySelector('[data-scope="world"]');
    const worldOne = panel.querySelector('[data-scope="worldOne"]');
    const row = panel.querySelector('.kwsearch-worldpick');
    const picker = row.querySelector('.kws-world-pick');
    const label = row.querySelector('.kws-world-label');
    const dropdown = row.querySelector('.kws-world-dropdown');
    const filter = row.querySelector('.kws-world-filter');
    const list = row.querySelector('.kws-world-options');
    const empty = row.querySelector('.kws-world-empty');
    dropdown.id = `kwsearch-disclosure-${++kwDisclosureId}`;
    picker.setAttribute('aria-controls', dropdown.id);
    let names = [], opened;

    const select = (name) => {
        picker.value = name;
        picker.title = name;
        label.textContent = name || '没有可选的世界书';
        picker.setAttribute('aria-label', name ? `选择世界书：${name}` : '选择世界书');
    };
    const refresh = () => {
        names = getAllWorldNames();
        const previous = picker.value || savedBook;
        const current = getCurrentWorldBookName();
        select(names.includes(previous) ? previous : names.includes(current) ? current : names[0] ?? '');
    };
    const render = () => {
        const query = filter.value.trim().toLowerCase();
        const options = names.filter(name => name.toLowerCase().includes(query)).map(name => {
            const option = document.createElement('button');
            option.type = 'button';
            option.className = 'kws-btn kws-world-option';
            option.value = name;
            option.textContent = name;
            option.setAttribute('aria-pressed', String(name === picker.value));
            option.tabIndex = -1;
            return option;
        });
        const tabStop = options.find(option => option.value === picker.value) ?? options[0];
        if (tabStop) tabStop.tabIndex = 0;
        list.replaceChildren(...options);
        list.scrollTop = 0;
        empty.hidden = options.length > 0;
        empty.textContent = empty.hidden ? '' : names.length ? '没有匹配的世界书' : '没有可选的世界书';
    };
    const close = () => {
        opened?.abort();
        opened = null;
        dropdown.hidden = true;
        picker.setAttribute('aria-expanded', 'false');
    };
    const open = (focusFilter) => {
        refresh();
        filter.value = '';
        render();
        dropdown.hidden = false;
        picker.setAttribute('aria-expanded', 'true');
        revealInWorkspace(row);
        if (focusFilter) filter.focus({ preventScroll: true });
        opened = new AbortController();
        const { signal } = opened;
        document.addEventListener('click', event => {
            if (!row.contains(event.target)) close();
        }, { signal });
        window.visualViewport?.addEventListener('resize', () => {
            if (document.activeElement === filter) revealInWorkspace(filter, 30);
        }, { signal });
    };
    const returnToPicker = () => {
        close();
        revealInWorkspace(picker);
        picker.focus({ preventScroll: true });
    };
    const choose = (option) => {
        select(option.value);
        savedBook = option.value;
        returnToPicker();
    };
    picker.addEventListener('click', event => {
        if (opened) close();
        else open(!isCompactWindow() || event.detail === 0);
    });
    filter.addEventListener('input', render);
    list.addEventListener('click', event => {
        const option = event.target.closest('.kws-world-option');
        if (option) choose(option);
    });
    row.addEventListener('keydown', event => {
        if (event.isComposing) return;
        if (event.key === 'Escape' && opened) {
            closeOnEscape(event, returnToPicker);
        } else if (event.key === 'Enter' && event.target === filter) {
            event.preventDefault();
            const option = list.querySelector('.kws-world-option');
            if (option) choose(option);
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (!opened) open(false);
            const options = Array.from(list.children);
            const current = options.indexOf(event.target);
            const next = event.key === 'ArrowDown' ? current + 1 : current < 0 ? options.length - 1 : current - 1;
            const option = options[next];
            if (option) {
                options.forEach(el => { el.tabIndex = el === option ? 0 : -1; });
                option.focus();
            } else if (current <= 0) filter.focus({ preventScroll: true });
        }
    });
    const sync = () => {
        row.hidden = !worldOne.checked;
        if (worldOne.checked) {
            worldAll.checked = false;
            refresh();
        } else close();
    };
    worldOne.addEventListener('change', sync);
    worldAll.addEventListener('change', () => {
        if (worldAll.checked) worldOne.checked = false;
        sync();
    });
    sync();
    return close;
}

function buildPanel(prefill) {
    const tmp = document.createElement('div');
    tmp.innerHTML = PANEL_HTML.trim();
    const panel = tmp.firstElementChild;
    const input = panel.querySelector('.kws-input');
    panel.querySelector('.kws-go').addEventListener('click', () => doSearch(panel));
    input.addEventListener('input', () => syncQueryControls(panel));
    input.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); doSearch(panel); }
    });
    panel.querySelector('.kws-query-clear').addEventListener('click', () => clearQuery(panel));
    // 结果支持点击或按 Enter / 空格跳转。
    const results = panel.querySelector('.kwsearch-results');
    const openResult = e => {
        const item = e.target.closest('.kwsearch-item[data-jump]');
        if (!item) return;
        const jump = panel._kwJumps?.[Number(item.dataset.jump)];
        if (jump) { e.preventDefault(); jumpTo(jump, panel); }
    };
    results.addEventListener('click', openResult);
    results.addEventListener('keydown', e => {
        if (!e.repeat && (e.key === 'Enter' || e.key === ' ')) openResult(e);
    });
    // 历史记录点击（事件委托）
    panel.querySelector('.kwsearch-history').addEventListener('click', (e) => {
        const del = e.target.closest('.kws-hist-del');
        if (del) {
            e.stopPropagation();
            const chip = del.closest('.kws-hist-chip');
            if (chip) { removeHistory(chip.dataset.q); renderHistory(panel); }
            return;
        }
        if (e.target.closest('.kws-hist-clear')) { clearHistory(); renderHistory(panel); return; }
        const chip = e.target.closest('.kws-hist-q')?.closest('.kws-hist-chip');
        if (chip) {
            input.value = chip.dataset.q;
            syncQueryControls(panel);
            doSearch(panel);
        }
    });

    // 恢复上次搜索界面
    const last = getLastState();
    if (last) applyScopes(panel, last.scopes, last.opts);
    const more = panel.querySelector('.kwsearch-more-scopes');
    const moreToggle = panel.querySelector('.kws-more-scopes');
    const moreCount = panel.querySelector('.kws-scope-count');
    const syncScopeCount = () => {
        const count = more.querySelectorAll('[data-scope]:checked:not(:disabled)').length;
        moreCount.hidden = count === 0;
        moreCount.textContent = `${count}`;
        moreToggle.setAttribute('aria-label', count ? `更多范围，已选 ${count} 项` : '更多范围');
    };
    bindDisclosure(moreToggle, more);
    more.addEventListener('change', syncScopeCount);
    syncScopeCount();
    regexStore.availability().then(available => {
        for (const definition of REGEX_SCOPES) {
            const cb = more.querySelector(`[data-scope="${definition.key}"]`);
            if (!available[definition.key]) {
                cb.checked = false; cb.disabled = true;
                cb.closest('label').title = '此酒馆版本缺少该来源的安全读写接口';
            }
        }
        syncScopeCount();
    }).catch(() => {});
    input.value = prefill || last?.query || '';
    syncQueryControls(panel);
    renderHistory(panel);
    if (!prefill && kwLastResult) renderResults(panel, kwLastResult);

    // 日夜模式切换不重建界面，保留搜索结果、滚动位置和输入。
    applyColorMode(panel, getColorMode());
    panel.querySelector('.kws-mode').addEventListener('click', () => {
        setColorMode(nextColorMode(panel.dataset.mode).id);
    });

    panel.querySelector('.kws-close').addEventListener('click', () => closePanel(panel));

    bindDisclosure(panel.querySelector('.kws-help'), panel.querySelector('.kwsearch-helpbox'));
    bindDisclosure(panel.querySelector('.kws-replace-toggle'), panel.querySelector('.kwsearch-replace'), open => {
        if (open) {
            const field = panel.querySelector('.kws-replace');
            revealInWorkspace(field, 24);
            if (!isCompactWindow()) field.focus({ preventScroll: true });
        }
    });
    panel.querySelector('.kws-replace-go').addEventListener('click', () => startReplaceFlow(panel));
    panel.querySelector('.kws-replace').addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); startReplaceFlow(panel); }
    });

    const closeWorldPicker = bindWorldPicker(panel, last?.scopes?.worldOneBook);

    // 分类标签卡筛选
    panel.querySelector('.kwsearch-tabs').addEventListener('click', (e) => {
        const t = e.target.closest('.kws-tab');
        if (t) applyTab(panel, t.dataset.cat);
    });

    return { panel, closeWorldPicker };
}

function openSearchWindow(prefill) {
    if (!kwSearchWindow) {
        const { panel, closeWorldPicker } = buildPanel(prefill);
        const movement = mountFloatingPanel(panel);
        const ball = document.createElement('button');
        ball.type = 'button';
        ball.className = 'kwsearch-ball';
        ball.title = '恢复关键词搜索（可拖动）';
        ball.setAttribute('aria-label', '恢复关键词搜索');
        ball.innerHTML = SEARCH_ICON;
        const ballMovement = positionFloatingWindow(ball, ball, ({ left, top, width }, w) => ({
            x: left + width - w - 16,
            y: top + 120,
        }));
        const minimizeButton = panel.querySelector('.kws-minimize');
        const input = panel.querySelector('.kws-input');
        const restore = () => {
            clearJumpHighlight();
            if (kwViewer) closePanel(kwViewer);
            ballMovement.endDrag();
            ball.remove();
            panel.hidden = false;
            movement.sync();
            const focus = isCompactWindow() ? minimizeButton : input;
            focus.focus({ preventScroll: true });
        };
        const minimize = (focusBall = true) => {
            if (panel.hidden) return;
            movement.endDrag();
            closeWorldPicker();
            panel.hidden = true;
            ball.dataset.mode = panel.dataset.mode;
            document.body.append(ball);
            ballMovement.sync();
            if (focusBall) ball.focus({ preventScroll: true });
        };
        const close = () => {
            clearJumpHighlight();
            if (kwViewer) closePanel(kwViewer);
            closeWorldPicker();
            movement.dispose();
            ballMovement.dispose();
            kwFloatingWindows.delete(panel);
            panel.remove();
            ball.remove();
            kwSearchWindow = null;
        };
        minimizeButton.addEventListener('click', () => minimize());
        ball.addEventListener('click', restore);
        ball.addEventListener('keydown', event => closeOnEscape(event, close));
        kwSearchWindow = { panel, restore, minimize, close };
    }
    const { panel, restore } = kwSearchWindow;
    restore();
    if (prefill) {
        if (panel._kwReplacing) return;
        panel._kwTask = null;
        panel.querySelector('.kws-input').value = prefill;
        doSearch(panel);
    }
}

// 在魔棒（扩展）菜单里加一个入口
function addLauncher() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu || document.getElementById('kwsearch-launcher')) return;
    const item = document.createElement('div');
    item.id = 'kwsearch-launcher';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.tabIndex = 0;
    item.innerHTML = `<div class="extensionsMenuExtensionButton">${SEARCH_ICON}</div><span>关键词搜索</span>`;
    item.addEventListener('click', () => openSearchWindow());
    menu.appendChild(item);
}

// 斜杠命令 /kwsearch [关键词]
function registerSlash() {
    const c = ctx();
    // 新版 API
    try {
        if (c.SlashCommandParser && c.SlashCommand && typeof c.SlashCommand.fromProps === 'function') {
            c.SlashCommandParser.addCommandObject(c.SlashCommand.fromProps({
                name: 'kwsearch',
                callback: (_args, value) => { openSearchWindow(value ? `${value}`.trim() : ''); return ''; },
                helpString: '打开关键词搜索面板，可附带关键词',
            }));
            return;
        }
    } catch (e) {
        console.warn(`[${EXT_ID}] 新版斜杠命令注册失败`, e);
    }
    // 旧版兜底
    try {
        if (typeof c.registerSlashCommand === 'function') {
            c.registerSlashCommand('kwsearch', (_, value) => { openSearchWindow(value ? `${value}`.trim() : ''); return ''; }, [], '打开关键词搜索面板', true, true);
        }
    } catch (e) {
        console.warn(`[${EXT_ID}] 旧版斜杠命令注册失败`, e);
    }
}

function init() {
    registerSlash();
    // 魔棒菜单可能晚于扩展加载，轮询挂入口
    let n = 0;
    const t = setInterval(() => {
        addLauncher();
        if (document.getElementById('kwsearch-launcher') || ++n > 60) clearInterval(t);
    }, 500);
}

jQuery(() => init());

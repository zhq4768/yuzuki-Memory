import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Run the installed plugin modules on fictional chats only. No network or files for chat storage.
const read = name => readFileSync(new URL('../config/' + name + '.js', import.meta.url), 'utf8');
const makeChat = (size, hidden = 0) => Array.from({ length: size }, (_, n) => ({
    is_user: n % 2 === 1, mes: 'fake-floor-' + n, extra: {}, is_system: n < hidden,
    ...(n < hidden ? { is_yzm_hidden_floor: true } : {}),
}));
const visible = rows => rows.flatMap((row, i) => row.is_system ? [] : [i]);
const seq = (from, to) => Array.from({ length: to - from }, (_, n) => from + n);

function host(chat, { parent = 'parent', enabled = true, keep = 15, first = false, summary = false } = {}) {
    const events = new Map(), timers = new Map(), saves = [], changes = [], warnings = [];
    let id = 0;
    const on = (key, cb) => events.set(key, [...(events.get(key) || []), cb]);
    const context = {
        chat, characterId: 0, characters: [{avatar: 'fixture.png'}], chatId: 'branch',
        chatMetadata: { main_chat: parent }, eventSource: { on },
        eventTypes: { CHAT_CHANGED: 'chat_changed', GENERATION_STARTED: 'generation_started' },
        saveChat() { saves.push(context.chatId); },
    };
    const memory = { readyPromise: Promise.resolve(), GlobalSettings: {
        get(key) {
            return key.endsWith('plugin_settings')
                ? { hideFloorsEnabled: enabled, hiddenFloorCount: keep, keepFirstFloorVisible: first }
                : { hideSummaryFloors: summary };
        },
    } };
    const window = {
        YuzukiMemory: memory, addEventListener: on, dispatchEvent() {},
        setTimeout(cb, delay) { timers.set(++id, {cb, delay}); return id; },
        clearTimeout(key) { timers.delete(key); }, setInterval() {}, clearInterval() {},
    };
    const sandbox = vm.createContext({
        window, console: { log() {}, info() {}, warn(...a) { warnings.push(a); }, error(...a) { warnings.push(a); } },
        SillyTavern: { getContext: () => ({ ...context }) }, structuredClone,
        CustomEvent: class {}, localStorage: {getItem: () => null, setItem() {}, removeItem() {}},
        document: { addEventListener() {}, querySelectorAll(q) {
            return [{setAttribute: (key, val) => changes.push([q, key, val])}];
        }},
    });
    for (const name of ['storage', 'floor-hider', 'request-probe']) {
        vm.runInContext(read(name), sandbox, {filename: name + '.js'});
    }
    memory.Storage.bindSessionChange(() => {});
    return {
        context, memory, saves, changes, warnings, window,
        async emit(key, ...args) { for (const cb of events.get(key) || []) await cb(...args); },
        flush() { for (const [k, t] of [...timers]) if (t.delay === 0 && timers.delete(k)) t.cb(); },
        ready(sessionId = memory.Storage.getCurrentSessionId()) {
            return this.emit('yzm-memory-session-ready', {detail: {sessionId}});
        },
        async transport(key, messages) {
            const body = {[key]: messages};
            const options = { method: 'POST', body: JSON.stringify(body) };
            const [, result] = await memory.RequestProbe.processFetchArgs(['/v1/chat/completions', options]);
            assert.notEqual(result, options, 'request probe must actually run');
            assert.deepEqual(warnings, []);
            return JSON.parse(result.body)[key];
        },
        async sent(key, rows) {
            const entries = await this.transport(key, [{role: 'system', content: 'fixed'}, ...rows.map(m =>
                ({role: m.is_user ? 'user' : 'assistant', content: m.mes}))]);
            return entries.map(m => m.content);
        },
    };
}

for (const [length, hidden] of [[4, 4], [5, 4], [13, 12], [15, 14], [16, 14], [29, 14]]) {
    test('open inherited prefix ' + hidden + '/' + length + ', then assemble and filter history', async () => {
        const original = makeChat(29, 14);
        const chat = structuredClone(original.slice(0, length));
        for (const m of chat.slice(hidden)) { m.is_system = false; delete m.is_yzm_hidden_floor; }
        const h = host(chat);
        await h.ready();
        const expected = seq(Math.max(0, length - 15), length);
        assert.deepEqual(visible(chat), expected);
        for (const n of expected) assert.ok(!('is_yzm_hidden_floor' in chat[n]));
        const updates = hidden - Math.max(0, length - 15);
        assert.equal(h.changes.length, updates);
        assert.ok(h.changes.every(([, k, v]) => k === 'is_system' && v === 'false'));
        await h.ready();
        assert.equal(h.changes.length, updates);
        assert.deepEqual(h.saves, []);
        assert.deepEqual(original, makeChat(29, 14));
        assert.deepEqual(chat.map(m => m.mes), original.slice(0,length).map(m => m.mes));
        await h.emit('generation_started', 'normal');
        for (const key of ['messages', 'chat', 'prompt', 'contents']) {
            const sent = await h.sent(key, chat.filter(m => !m.is_system));
            assert.deepEqual(sent, ['fixed', ...expected.map(i => chat[i].mes)]);
        }
    });
}

test('initial mount, same-ID reload, prompt fallback and 16th floor', async () => {
    const h = host(makeChat(5, 4));
    await h.memory.readyPromise;
    h.flush();
    assert.equal(visible(h.context.chat).length, 5);
    h.context.chat = makeChat(13, 12);
    await h.emit('chat_changed');
    h.flush();
    assert.equal(visible(h.context.chat).length, 13);
    h.context.chat = makeChat(15, 14);
    await h.emit('generation_after_commands');
    assert.equal(visible(h.context.chat).length, 15);
    assert.deepEqual(h.saves, []);
    h.context.chat.push(makeChat(16)[15]);
    await h.emit('message_sent');
    assert.deepEqual(visible(h.context.chat), seq(1, 16));
    assert.equal(h.context.chat[0].is_yzm_hidden_floor, true);
    assert.deepEqual(h.saves, ['branch']);
});

test('a system or tool entry cannot be matched to hidden dialogue with the same text', async () => {
    const chat = makeChat(2,1);
    const h = host(chat, {parent: ''});
    await h.emit('generation_started', 'normal');
    for (const entry of [{role:'system'}, {role:'tool'}, {role:'function'},
        {role:'assistant',is_system_prompt:true}, {role:'assistant',name:'system'}]) {
        const body = [{...entry, is_user:false, content:chat[0].mes}, {role:'user',content:chat[1].mes}];
        assert.deepEqual(await h.transport('messages',body), body);
    }
    assert.deepEqual(await h.sent('messages',chat), ['fixed', chat[1].mes]);
});

test('the request pass uses the same floor count as the chat pass', async () => {
    for (const flags of [{extra:{isSmallSys:true}}, {extra:{type:'narrator'}},
        {isYuzukiStoryDirector:true}, {is_system_prompt:true}]) {
        const chat = makeChat(3);
        Object.assign(chat[1], flags, {is_user:false});
        chat[2].is_user = true;
        const h = host(chat, {keep:2});
        await h.emit('generation_started', 'normal');
        await h.emit('message_sent');
        assert.deepEqual(await h.sent('messages',chat), ['fixed', ...chat.map(m => m.mes)]);
    }
});

test('an explicitly unhidden, matching floor cannot be dropped by its stale plugin flag', async () => {
    const chat = makeChat(2);
    chat[0].is_yzm_hidden_floor = true;
    const h = host(chat);
    await h.emit('generation_started', 'normal');
    const messages = [{role:'assistant',is_system:false,content:chat[0].mes,is_yzm_hidden_floor:true},
        {role:'user',content:chat[1].mes}];
    const sent = await h.transport('messages',messages);
    assert.deepEqual(sent.map(m => m.content), chat.map(m => m.mes));
    assert.ok(sent.every(m => !('is_yzm_hidden_floor' in m)));
    messages[0].is_system = true;
    assert.deepEqual(await h.transport('messages',messages), [messages[1]]);
});

test('switching, late session events and return to parent', async () => {
    const h = host(makeChat(29, 14), { parent: '' });
    await h.memory.readyPromise;
    const old = h.memory.Storage.getCurrentSessionId();
    const oldChat = h.context.chat;
    Object.assign(h.context, {chatId: 'child', chatMetadata: {main_chat: 'branch'}, chat: makeChat(5,4)});
    await h.emit('chat_changed');
    h.flush();
    assert.equal(h.memory.Storage.isSessionSwitching(), true);
    await h.ready();
    assert.deepEqual(visible(h.context.chat), [4]);
    h.memory.Storage.endSessionSwitch();
    await h.ready(old);
    assert.deepEqual(visible(h.context.chat), [4]);
    await h.ready();
    assert.deepEqual(visible(h.context.chat), seq(0,5));
    Object.assign(h.context, {chatId: 'branch', chatMetadata: {}, chat: oldChat});
    await h.emit('chat_changed');
    h.flush();
    h.memory.Storage.endSessionSwitch();
    await h.ready();
    assert.deepEqual(oldChat, makeChat(29,14));
    assert.deepEqual(h.saves, []);
});

test('rapid A-B-A reload releases the provisional guard but never a real switch', async () => {
    const h = host(makeChat(5));
    await h.memory.readyPromise;
    Object.assign(h.context, {chatId: 'B', chat: makeChat(4, 4)});
    await h.emit('chat_changed');
    Object.assign(h.context, {chatId: 'branch', chat: makeChat(5, 4)});
    await h.emit('chat_changed');
    h.flush();
    assert.equal(h.memory.Storage.isSessionSwitching(), false);
    assert.deepEqual(visible(h.context.chat), seq(0,5));
    Object.assign(h.context, {chatId: 'C', chat: makeChat(5, 4)});
    await h.emit('chat_changed');
    h.flush();
    await h.emit('chat_changed');
    h.flush();
    assert.equal(h.memory.Storage.isSessionSwitching(), true);
    assert.deepEqual(visible(h.context.chat), [4]);
    h.memory.Storage.endSessionSwitch();
    await h.ready();
    assert.deepEqual(visible(h.context.chat), seq(0,5));
    assert.deepEqual(h.saves, []);
});

test('only accept fallback branch metadata for the active document', async () => {
    const h = host(makeChat(4,4));
    h.context.chatMetadata = {};
    h.window.chat_metadata = {file_name: 'other', main_chat: 'parent'};
    await h.ready();
    assert.deepEqual(visible(h.context.chat), []);
    h.window.chat_metadata.file_name = h.context.chatId;
    await h.ready();
    assert.deepEqual(visible(h.context.chat), seq(0,4));
});

test('tool, comment, injected and system records do not displace real dialogue', async () => {
    const chat = makeChat(16, 16);
    const extra = [{role:'tool'}, {extra:{type:'comment'}}, {isYuzukiStoryDirector:true}, {is_system_prompt:true}];
    for (const flags of extra) chat.push({...makeChat(1,1)[0], ...flags});
    const copy = structuredClone(chat);
    const h = host(chat);
    await h.ready();
    await h.emit('message_sent');
    assert.deepEqual(visible(chat), seq(1,16));
    assert.deepEqual(chat.slice(16), copy.slice(16));
    assert.deepEqual(h.saves, []);
});

test('skip non-branches, disabled hiding, summary mode, and zero keep', async () => {
    for (const options of [{parent: ''}, {parent: 'branch'}, {enabled: false}, {enabled: false, summary: true}, {keep: 0}]) {
        const chat = makeChat(4, 4);
        const h = host(chat, options);
        await h.ready();
        assert.deepEqual(chat, makeChat(4, 4));
        assert.deepEqual(h.saves, []);
    }
});

test('respect pinned first, untouched manual hides and system/tool/injected records', async () => {
    const chat = makeChat(20,20);
    const h = host(chat, {first: true, keep: 3});
    await h.ready();
    assert.deepEqual(visible(chat), [0,17,18,19]);
    const mixed = makeChat(8,8);
    delete mixed[0].is_yzm_hidden_floor;
    mixed[1].role = 'system';
    mixed[2].role = 'tool';
    mixed[3].isGaigaiData = true;
    mixed[4].extra.type = 'comment';
    mixed[5].is_system_prompt = true;
    mixed[6].extra.tool_invocations = [{}];
    const copy = structuredClone(mixed);
    const h2 = host(mixed, {first: true});
    await h2.ready();
    await h2.emit('message_sent');
    assert.deepEqual(mixed.slice(0,7), copy.slice(0,7));
    assert.deepEqual(visible(mixed), [7]);
});

test('future manual hides cannot be claimed by either hiding mode and leaked in a branch', async () => {
    for (const mode of ['context','summary']) {
        const chat = makeChat(8);
        chat[1].is_system = true;
        chat[2].role = 'system';
        chat[3].isYuzukiVector = true;
        const h = host(chat, {keep: 2, parent: '', enabled: mode === 'context', summary: mode === 'summary'});
        await h.memory.FloorHider.applyConfiguredHiding({summaryPointer: 5, delayFloors: 0});
        assert.equal(chat[0].is_yzm_hidden_floor, true);
        for (const i of [1,2,3]) assert.equal(chat[i].is_yzm_hidden_floor, undefined);
    }
});

test('cut a parent twice and move the child window without changing its ancestors', async () => {
    const parent = host(makeChat(26), {parent: '', keep: 6});
    await parent.emit('message_sent');
    assert.deepEqual(visible(parent.context.chat), seq(20, 26));
    const child = host(structuredClone(parent.context.chat.slice(0, 14)), {keep: 6});
    await child.ready();
    assert.deepEqual(visible(child.context.chat), seq(8, 14));
    const leaf = host(structuredClone(child.context.chat.slice(0, 5)), {keep: 6});
    await leaf.ready();
    assert.deepEqual(visible(leaf.context.chat), seq(0, 5));
    await child.memory.FloorHider.applyContextLimitHiding({keepFloors: 10});
    assert.deepEqual(visible(child.context.chat), seq(4, 14));
    assert.deepEqual(visible(parent.context.chat), seq(20, 26));
    assert.deepEqual(child.saves, []);
    assert.deepEqual(leaf.saves, []);
});

(function () {
    'use strict';

    const YuzukiMemory = window.YuzukiMemory = window.YuzukiMemory || {};
    const PLUGIN_SETTINGS_KEY = 'yzm_memory_global_plugin_settings';
    const AUTO_SUMMARY_SETTINGS_KEY = 'yzm_memory_global_auto_summary_settings';
    const DEFAULT_SETTINGS = {
        injectMemoryTable: true,
        smartCalculationLinkage: false,
        hideFloorsEnabled: false,
        hiddenFloorCount: 50,
        keepFirstFloorVisible: false,
    };
    const DEFAULT_AUTO_SUMMARY_SETTINGS = {
        summaryDelay: 2,
        hideSummaryFloors: false,
    };
    const INSTALL_ID = `floor-hider-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    let running = false;
    let hookRetryTimer = null;

    function normalizeNumber(value, fallback = 0) {
        const number = Number(value);
        if (!Number.isFinite(number)) return fallback;
        return Math.max(0, Math.round(number));
    }

    function loadSettings() {
        try {
            const source = YuzukiMemory.GlobalSettings?.get?.(PLUGIN_SETTINGS_KEY, {})
                ?? JSON.parse(localStorage.getItem(PLUGIN_SETTINGS_KEY) || '{}');
            return {
                injectMemoryTable: typeof source.injectMemoryTable === 'boolean' ? source.injectMemoryTable : DEFAULT_SETTINGS.injectMemoryTable,
                smartCalculationLinkage: typeof source.smartCalculationLinkage === 'boolean' ? source.smartCalculationLinkage : DEFAULT_SETTINGS.smartCalculationLinkage,
                hideFloorsEnabled: typeof source.hideFloorsEnabled === 'boolean' ? source.hideFloorsEnabled : DEFAULT_SETTINGS.hideFloorsEnabled,
                hiddenFloorCount: normalizeNumber(source.hiddenFloorCount, DEFAULT_SETTINGS.hiddenFloorCount),
                keepFirstFloorVisible: typeof source.keepFirstFloorVisible === 'boolean'
                    ? source.keepFirstFloorVisible
                    : DEFAULT_SETTINGS.keepFirstFloorVisible,
            };
        } catch (_error) {
            return { ...DEFAULT_SETTINGS };
        }
    }

    function loadAutoSummarySettings() {
        try {
            const source = YuzukiMemory.GlobalSettings?.get?.(AUTO_SUMMARY_SETTINGS_KEY, {})
                ?? JSON.parse(localStorage.getItem(AUTO_SUMMARY_SETTINGS_KEY) || '{}');
            return {
                summaryDelay: normalizeNumber(source.summaryDelay, DEFAULT_AUTO_SUMMARY_SETTINGS.summaryDelay),
                hideSummaryFloors: typeof source.hideSummaryFloors === 'boolean'
                    ? source.hideSummaryFloors
                    : DEFAULT_AUTO_SUMMARY_SETTINGS.hideSummaryFloors,
            };
        } catch (_error) {
            return { ...DEFAULT_AUTO_SUMMARY_SETTINGS };
        }
    }

    function getContext() {
        try {
            return typeof SillyTavern !== 'undefined' && typeof SillyTavern.getContext === 'function'
                ? SillyTavern.getContext()
                : null;
        } catch (_error) {
            return null;
        }
    }

    function getHiddenMessageIndices(chat) {
        const hidden = new Set();
        if (!Array.isArray(chat)) return hidden;
        chat.forEach((message, index) => {
            if (message?.is_system === true && message?.is_yzm_hidden_floor === true) hidden.add(index);
        });
        return hidden;
    }

    function isDialogueMessage(message) {
        if (!message) return false;
        if (message.role === 'system') return false;
        if (message.isGaigaiPrompt || message.isGaigaiData || message.isGaigaiVector) return false;
        if (message.isYuzukiVector) return false;
        return true;
    }

    // Only claim actual dialogue. Never adopt a pre-existing /hide or a host system entry.
    function canManageFloor(message) {
        if (!isDialogueMessage(message) || message.is_system_prompt || message.extra?.type
            || message.extra?.isSmallSys || message.extra?.tool_invocations?.length
            || message.isYuzukiTimedPrompt || (message.isYuzukiStoryDirector && !message.is_user && message.role !== 'user')
            || message.yzmMemoryInternal || message.yzmMemoryInjectionType
            || message.gaigaiPhoneSignal || message.isPhoneMessage || message.isMusicMessage
            || message.isVirtualPhoneApiCall) return false;
        const role = String(message.role || '').toLowerCase();
        return role ? ['user', 'assistant', 'human', 'model', 'ai'].includes(role) : typeof message.is_user === 'boolean';
    }

    function getHideRangeEnd(chat, keepFloors) {
        let remaining = keepFloors;
        for (let index = chat.length - 1; index >= 0; index -= 1) {
            if (!canManageFloor(chat[index])) continue;
            if (remaining <= 0) return index;
            remaining -= 1;
        }
        return -1;
    }

    function collectIndicesToHide(chat, keepFloors, options = {}) {
        const hideRangeEnd = getHideRangeEnd(chat, keepFloors);

        const rangeStart = options.keepFirstFloorVisible === true ? 1 : 0;
        if (hideRangeEnd < rangeStart) return [];
        const alreadyHidden = getHiddenMessageIndices(chat);
        let lastHiddenBoundary = -1;
        for (let index = hideRangeEnd; index >= rangeStart; index -= 1) {
            if (alreadyHidden.has(index)) {
                lastHiddenBoundary = index;
                break;
            }
        }

        const shouldHide = [];
        if (lastHiddenBoundary >= 0) {
            const oldRangeEnd = lastHiddenBoundary;
            const oldRangeSize = oldRangeEnd - rangeStart + 1;
            let oldRangeHiddenCount = 0;
            for (let index = rangeStart; index <= oldRangeEnd; index += 1) {
                if (alreadyHidden.has(index)) oldRangeHiddenCount += 1;
            }

            if (oldRangeHiddenCount / oldRangeSize < 0.5) {
                for (let index = rangeStart; index <= oldRangeEnd; index += 1) {
                    if (!alreadyHidden.has(index)) shouldHide.push(index);
                }
            }

            for (let index = lastHiddenBoundary + 1; index <= hideRangeEnd; index += 1) {
                if (!alreadyHidden.has(index)) shouldHide.push(index);
            }
            return shouldHide;
        }

        const totalSize = hideRangeEnd - rangeStart + 1;
        let totalHiddenCount = 0;
        for (let index = rangeStart; index <= hideRangeEnd; index += 1) {
            if (alreadyHidden.has(index)) totalHiddenCount += 1;
        }

        if (totalHiddenCount / totalSize >= 0.5) return [];
        for (let index = rangeStart; index <= hideRangeEnd; index += 1) {
            if (!alreadyHidden.has(index)) shouldHide.push(index);
        }
        return shouldHide;
    }

    function collectSummaryIndicesToHide(chat, summaryPointer, options = {}) {
        if (!Array.isArray(chat)) return [];
        const rangeEnd = Math.min(chat.length, normalizeNumber(summaryPointer, 0)) - 1;
        if (rangeEnd < 0) return [];

        const rangeStart = options.keepFirstFloorVisible === true ? 1 : 0;
        if (rangeEnd < rangeStart) return [];
        const alreadyHidden = getHiddenMessageIndices(chat);
        let lastHiddenBoundary = -1;
        for (let index = rangeEnd; index >= rangeStart; index -= 1) {
            if (alreadyHidden.has(index)) {
                lastHiddenBoundary = index;
                break;
            }
        }

        const shouldHide = [];
        if (lastHiddenBoundary >= 0) {
            const oldRangeEnd = lastHiddenBoundary;
            const oldRangeSize = oldRangeEnd - rangeStart + 1;
            let oldRangeHiddenCount = 0;
            for (let index = rangeStart; index <= oldRangeEnd; index += 1) {
                if (alreadyHidden.has(index)) oldRangeHiddenCount += 1;
            }

            if (oldRangeHiddenCount / oldRangeSize < 0.5) {
                for (let index = rangeStart; index <= oldRangeEnd; index += 1) {
                    if (!alreadyHidden.has(index)) shouldHide.push(index);
                }
            }

            for (let index = lastHiddenBoundary + 1; index <= rangeEnd; index += 1) {
                if (!alreadyHidden.has(index)) shouldHide.push(index);
            }
            return shouldHide;
        }

        const totalSize = rangeEnd - rangeStart + 1;
        let totalHiddenCount = 0;
        for (let index = rangeStart; index <= rangeEnd; index += 1) {
            if (alreadyHidden.has(index)) totalHiddenCount += 1;
        }

        if (totalHiddenCount / totalSize >= 0.5) return [];
        for (let index = rangeStart; index <= rangeEnd; index += 1) {
            if (!alreadyHidden.has(index)) shouldHide.push(index);
        }
        return shouldHide;
    }

    async function saveChat(context, target = YuzukiMemory.Storage?.captureChatSaveTarget?.(context)) {
        const storage = YuzukiMemory.Storage;
        if (storage?.captureChatSaveTarget && storage?.saveChatForTarget) {
            const saved = await storage.saveChatForTarget(target);
            if (!saved) throw new Error('当前聊天正在切换或保存目标已变化，已跳过楼层保存。');
            return;
        }
        if (typeof context?.saveChat === 'function') {
            await context.saveChat();
            return;
        }
        if (typeof window.saveChatConditional === 'function') {
            await window.saveChatConditional();
            return;
        }
        if (typeof window.saveChat === 'function') {
            await window.saveChat();
        }
    }

    function updateMessageDom(index, hidden = true) {
        const selector = `#chat .mes[mesid="${index}"], #chat .mes[data-mesid="${index}"]`;
        document.querySelectorAll(selector).forEach((node) => {
            node.setAttribute('is_system', String(hidden));
        });
    }

    // Branches copy their parent's flags, even when the cut falls inside a hidden
    // prefix. Restore the child's retained window before the host filters is_system.
    // Do not initiate a full chat save on load. The next normal save persists it.
    function restoreBranchWindow(context, settings, expectedSessionId) {
        const storage = YuzukiMemory.Storage;
        if (!settings.hideFloorsEnabled || storage?.isSessionSwitching?.()) return;
        const chat = context?.chat;
        const metadata = context?.chatMetadata;
        const current = String(context?.chatId || metadata?.file_name || chat?.file_name || '').trim();
        const globalMeta = window.chat_metadata;
        const compatibleGlobal = globalMeta?.file_name === current || (!metadata && !globalMeta?.file_name)
            ? globalMeta : null;
        const parent = String(metadata?.main_chat ?? compatibleGlobal?.main_chat ?? '').trim();
        if (!parent || !current || parent === current || !Array.isArray(chat) || !chat.length) return;
        if (expectedSessionId && expectedSessionId !== storage?.getCurrentSessionId?.()) return;
        const target = storage?.captureChatSaveTarget?.(context);
        if (target && !storage.isChatSaveTargetCurrent(target)) return;

        const end = getHideRangeEnd(chat, settings.hiddenFloorCount);
        const restore = (index) => {
            const message = chat[index];
            if (message?.is_system !== true || message.is_yzm_hidden_floor !== true || !canManageFloor(message)) return;
            message.is_system = false;
            delete message.is_yzm_hidden_floor;
            updateMessageDom(index, false);
        };
        if (settings.keepFirstFloorVisible && end >= 0) restore(0);
        for (let index = end + 1; index < chat.length; index += 1) restore(index);
    }

    function restoreCurrentBranch(expectedSessionId) {
        if (YuzukiMemory.FloorHider?.activeInstallId !== INSTALL_ID) return;
        restoreBranchWindow(getContext(), loadSettings(), expectedSessionId);
    }

    async function ensureFirstFloorVisible(options = {}) {
        if (YuzukiMemory.Storage?.isSessionSwitching?.()) return { success: false, skipped: true, reason: 'session_switching' };
        const context = options.context || getContext();
        const chat = options.chat || context?.chat;
        const firstMessage = Array.isArray(chat) ? chat[0] : null;
        if (!canManageFloor(firstMessage) || firstMessage.is_yzm_hidden_floor !== true) {
            return { success: true, count: 0, indices: [] };
        }

        firstMessage.is_system = false;
        delete firstMessage.is_yzm_hidden_floor;
        updateMessageDom(0, false);
        try {
            await saveChat(context);
            console.log('[yuzuki-Memory] 首楼常驻：已恢复第 0 楼显示。');
            return { success: true, count: 1, indices: [0] };
        } catch (error) {
            console.warn('[yuzuki-Memory] 恢复第 0 楼显示失败。', error);
            return { success: false, error: String(error?.message || error || '恢复第 0 楼显示失败') };
        }
    }

    function getSummaryPointer(options = {}) {
        if (Object.prototype.hasOwnProperty.call(options, 'summaryPointer')) {
            return normalizeNumber(options.summaryPointer, 0);
        }
        const fallback = {
            defaultRevision: 1,
            tables: [],
            activeTableId: '',
            activeRecordIds: {},
            records: {},
            promptPresetId: '',
            settings: {},
        };
        const state = YuzukiMemory.Storage?.loadState?.(fallback);
        const pointers = state?.settings?.manualPointers && typeof state.settings.manualPointers === 'object'
            ? state.settings.manualPointers
            : {};
        return normalizeNumber(pointers.summary ?? pointers.lastSummaryIndex ?? pointers.historySummary ?? pointers.bigSummary, 0);
    }

    async function hideIndices(chat, indices, label, options = {}) {
        if (!indices.length) return { success: true, count: 0, indices: [] };
        const context = options.context || getContext();
        const target = options.saveTarget || YuzukiMemory.Storage?.captureChatSaveTarget?.(context);
        if (YuzukiMemory.Storage?.isSessionSwitching?.()
            || (target && !YuzukiMemory.Storage.isChatSaveTargetCurrent(target))) {
            return { success: false, skipped: true, reason: 'session_changed' };
        }
        const changed = indices.filter(index => canManageFloor(chat[index]) && chat[index].is_system !== true);
        if (!changed.length) return { success: true, count: 0, indices: [] };
        changed.forEach((index) => {
            chat[index].is_system = true;
            chat[index].is_yzm_hidden_floor = true;
            updateMessageDom(index);
        });
        const count = changed.length;
        await saveChat(context, target);
        console.log(`[yuzuki-Memory] ${label}：隐藏 ${count} 条。`);
        return { success: true, count, indices: changed };
    }

    async function applyContextLimitHiding(options = {}) {
        if (YuzukiMemory.Storage?.isSessionSwitching?.()) return { success: false, skipped: true, reason: 'session_switching' };
        if (running) return { success: false, skipped: true, reason: 'running' };
        const settings = loadSettings();
        if (!options.force && !settings.hideFloorsEnabled) return { success: false, skipped: true, reason: 'disabled' };

        const keepFloors = normalizeNumber(options.keepFloors ?? settings.hiddenFloorCount, DEFAULT_SETTINGS.hiddenFloorCount);
        const context = getContext();
        const chat = context?.chat;
        if (!Array.isArray(chat) || !chat.length) return { success: false, skipped: true, reason: 'no_chat' };
        const saveTarget = YuzukiMemory.Storage?.captureChatSaveTarget?.(context);

        const keepFirstFloorVisible = options.keepFirstFloorVisible ?? settings.keepFirstFloorVisible;
        restoreBranchWindow(context, { ...settings, hiddenFloorCount: keepFloors, keepFirstFloorVisible });
        if (keepFirstFloorVisible) await ensureFirstFloorVisible({ context, chat });
        const indices = collectIndicesToHide(chat, keepFloors, { keepFirstFloorVisible });
        if (!indices.length) return { success: true, count: 0, indices: [] };

        running = true;
        try {
            const result = await hideIndices(chat, indices, `隐藏楼层完成，保留 ${keepFloors} 层`, { context, saveTarget });
            return result;
        } catch (error) {
            console.warn('[yuzuki-Memory] 隐藏楼层失败。', error);
            return { success: false, error: String(error?.message || error || '隐藏楼层失败') };
        } finally {
            running = false;
        }
    }

    async function applySummaryPointerHiding(options = {}) {
        if (YuzukiMemory.Storage?.isSessionSwitching?.()) return { success: false, skipped: true, reason: 'session_switching' };
        if (running) return { success: false, skipped: true, reason: 'running' };
        const settings = loadAutoSummarySettings();
        if (!options.force && !settings.hideSummaryFloors) return { success: false, skipped: true, reason: 'disabled' };

        const context = getContext();
        const chat = context?.chat;
        if (!Array.isArray(chat) || !chat.length) return { success: false, skipped: true, reason: 'no_chat' };
        const saveTarget = YuzukiMemory.Storage?.captureChatSaveTarget?.(context);

        const pluginSettings = loadSettings();
        const keepFirstFloorVisible = options.keepFirstFloorVisible ?? pluginSettings.keepFirstFloorVisible;
        if (keepFirstFloorVisible) await ensureFirstFloorVisible({ context, chat });
        const summaryPointer = getSummaryPointer(options);
        if (summaryPointer <= 0) return { success: true, count: 0, indices: [] };
        if (summaryPointer > chat.length) {
            console.info('[yuzuki-Memory] 总结后隐藏跳过：总结指针超过当前聊天长度，可能是清空/删减聊天后的旧指针。', {
                summaryPointer,
                chatLength: chat.length,
            });
            return { success: false, skipped: true, reason: 'stale_summary_pointer', summaryPointer, chatLength: chat.length };
        }
        const delayFloors = normalizeNumber(options.delayFloors ?? settings.summaryDelay, DEFAULT_AUTO_SUMMARY_SETTINGS.summaryDelay);
        const dialogueCount = chat.reduce((count, message) => count + (isDialogueMessage(message) ? 1 : 0), 0);
        if (dialogueCount < summaryPointer + delayFloors) {
            console.info('[yuzuki-Memory] 总结后隐藏等待延迟楼层。', {
                summaryPointer,
                dialogueCount,
                delayFloors,
            });
            return {
                success: false,
                skipped: true,
                reason: 'summary_delay',
                summaryPointer,
                dialogueCount,
                delayFloors,
            };
        }
        const indices = collectSummaryIndicesToHide(chat, summaryPointer, { keepFirstFloorVisible });
        if (!indices.length) return { success: true, count: 0, indices: [] };

        running = true;
        try {
            return await hideIndices(chat, indices, `总结后隐藏完成，指针 ${summaryPointer}`, { context, saveTarget });
        } catch (error) {
            console.warn('[yuzuki-Memory] 总结后隐藏失败。', error);
            return { success: false, error: String(error?.message || error || '总结后隐藏失败') };
        } finally {
            running = false;
        }
    }

    async function applyConfiguredHiding(options = {}) {
        const settings = loadSettings();
        if (settings.hideFloorsEnabled || options.mode === 'context') {
            return applyContextLimitHiding(options);
        }
        const autoSettings = loadAutoSummarySettings();
        if (autoSettings.hideSummaryFloors || options.mode === 'summary') {
            return applySummaryPointerHiding(options);
        }
        return { success: false, skipped: true, reason: 'disabled' };
    }

    function isDryRunEvent(args = []) {
        return args.some((arg) => arg?.dry_run === true || arg?.dryRun === true || arg?.isDryRun === true);
    }

    async function handleBeforePromptBuild(...args) {
        if (YuzukiMemory.FloorHider?.activeInstallId !== INSTALL_ID || isDryRunEvent(args)) return;
        // Hidden flags are applied in memory before saveChat resolves, so the native prompt builder sees them immediately.
        await applyConfiguredHiding();
    }

    function installPreGenerationHidingHooks() {
        if (YuzukiMemory.FloorHider?.activeInstallId !== INSTALL_ID) return false;
        if (YuzukiMemory.FloorHider?.preGenerationHooksInstallId === INSTALL_ID) return true;
        const context = getContext() || {};
        const eventSource = context.eventSource || window.eventSource;
        const eventTypes = context.eventTypes || context.event_types || window.event_types || {};
        if (!eventSource || typeof eventSource.on !== 'function') {
            if (!hookRetryTimer) {
                hookRetryTimer = window.setTimeout(() => {
                    hookRetryTimer = null;
                    installPreGenerationHidingHooks();
                }, 1000);
            }
            return false;
        }

        const eventNames = new Set([
            eventTypes.MESSAGE_SENT || 'message_sent',
            eventTypes.GENERATION_AFTER_COMMANDS || 'generation_after_commands',
            eventTypes.GENERATE_BEFORE_COMBINE_PROMPTS || 'generate_before_combine_prompts',
        ].filter(Boolean));
        eventNames.forEach((eventName) => eventSource.on(eventName, handleBeforePromptBuild));
        // A normal switch finishes asynchronously. Initial and same-ID reloads
        // do not always emit the plugin's session-ready event.
        window.addEventListener?.('yzm-memory-session-ready', event => restoreCurrentBranch(event.detail?.sessionId));
        eventSource.on(eventTypes.CHAT_CHANGED || 'chat_changed', () => {
            const sessionId = YuzukiMemory.Storage?.getCurrentSessionId?.();
            window.setTimeout(() => restoreCurrentBranch(sessionId), 0);
        });
        (YuzukiMemory.readyPromise || Promise.resolve()).then(() => restoreCurrentBranch());
        YuzukiMemory.FloorHider.preGenerationHooksInstalled = true;
        YuzukiMemory.FloorHider.preGenerationHooksInstallId = INSTALL_ID;
        YuzukiMemory.FloorHider.preGenerationHookNames = [...eventNames];
        return true;
    }

    YuzukiMemory.FloorHider = Object.assign(YuzukiMemory.FloorHider || {}, {
        activeInstallId: INSTALL_ID,
        canManageFloor,
        loadSettings,
        loadAutoSummarySettings,
        collectIndicesToHide,
        collectSummaryIndicesToHide,
        ensureFirstFloorVisible,
        applyContextLimitHiding,
        applySummaryPointerHiding,
        applyConfiguredHiding,
        installPreGenerationHidingHooks,
    });
    installPreGenerationHidingHooks();
})();

const COMPANION = 'https://companion-rust.facepunch.com';
const LOGIN_RETURN = '/app?returnUrl=rust-plus://rust-auth-session';
const KEY = /^[A-Za-z0-9_-]{43}$/;
const settings = fetch(chrome.runtime.getURL('config.json')).then(response => response.json());
let work = Promise.resolve();
function enqueue(action) {
    const next = work.then(action);
    work = next.catch(() => {});
    return next;
}

async function pending() {
    return (await chrome.storage.session.get('pending')).pending;
}

async function cleanup(attempt, error) {
    await chrome.storage.session.remove('pending');
    await chrome.alarms.clear('rustplus-expiry');
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [1] });
    if (error && attempt) {
        await chrome.tabs.sendMessage(attempt.sourceTabId, { type: 'inq-rustplus:error', message: error }).catch(() => {});
    }
    if (attempt?.authTabId != null) await chrome.tabs.remove(attempt.authTabId).catch(() => {});
}

async function checkSource(sender) {
    const { botOrigin } = await settings;
    const origin = new URL(botOrigin);
    const local = origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
    if ((!local && origin.protocol !== 'https:') || origin.origin !== botOrigin) throw new Error('Invalid bot address.');
    const source = new URL(sender.url);
    if (!sender.tab || sender.frameId !== 0 || source.origin !== botOrigin || source.pathname !== '/rust/login/local'
        || source.searchParams.size !== 1 || !KEY.test(source.searchParams.get('state') ?? '') || source.hash) {
        throw new Error('Open the local sign-in link from Discord.');
    }
    return source;
}

function sameAttempt(attempt, sender, source) {
    return Boolean(attempt && attempt.expiresAt > Date.now() && attempt.sourceTabId === sender.tab.id
        && attempt.endpoint === source.origin + '/rust/login/local-result?state=' + source.searchParams.get('state'));
}

async function start(message, sender, source) {
    const endpoint = new URL(message.endpoint);
    if (endpoint.origin !== source.origin || endpoint.pathname !== '/rust/login/local-result'
        || endpoint.username || endpoint.password || endpoint.hash || endpoint.searchParams.size !== 1
        || !KEY.test(endpoint.searchParams.get('state') ?? '') || endpoint.searchParams.get('state') !== source.searchParams.get('state')
        || !KEY.test(message.uploadKey) || !Number.isSafeInteger(message.expiresAt)
        || message.expiresAt <= Date.now() || message.expiresAt > Date.now() + 15 * 60_000) {
        throw new Error('This sign-in link has expired. Start a new /rust login.');
    }
    const previous = await pending();
    if (sameAttempt(previous, sender, source)) return { started: true };
    if (previous && previous.expiresAt > Date.now() && previous.sourceTabId !== sender.tab.id) {
        throw new Error('Finish or cancel your other Rust+ sign-in first.');
    }
    if (previous) await cleanup(previous);
    const tab = await chrome.tabs.create({ url: 'about:blank', active: true });
    const attempt = { sourceTabId: sender.tab.id, authTabId: tab.id, endpoint: endpoint.href,
        uploadKey: message.uploadKey, expiresAt: message.expiresAt };
    try {
        await chrome.storage.session.set({ pending: attempt });
        await chrome.alarms.create('rustplus-expiry', { when: attempt.expiresAt });
        const userAgent = navigator.userAgent;
        // Facepunch's native-app endpoint selects its handoff by platform. Steam uses the real browser headers.
        const rules = /Windows/i.test(userAgent) ? [{
            id: 1, priority: 1,
            action: { type: 'modifyHeaders', requestHeaders: [
                { header: 'User-Agent', operation: 'set', value: userAgent.replace(/\([^)]*Windows[^)]*\)/i, '(X11; Linux x86_64)') },
                { header: 'sec-ch-ua-platform', operation: 'set', value: '"Linux"' },
            ] },
            condition: { regexFilter: '^https://companion-rust\\.facepunch\\.com/app(?:\\?|$)', tabIds: [tab.id], resourceTypes: ['main_frame'] },
        }] : [];
        await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [1], addRules: rules });
        const login = new URL('/login', COMPANION);
        login.searchParams.set('returnUrl', LOGIN_RETURN);
        await chrome.tabs.update(tab.id, { url: login.href });
        return { started: true };
    } catch {
        await cleanup(attempt);
        throw new Error('Could not open local Steam sign-in. Try again from the bot page.');
    }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
    enqueue(async () => {
        if (message?.type === 'inq-rustplus:failed') {
            const attempt = await pending();
            if (attempt?.authTabId === sender.tab?.id && sender.frameId === 0 && new URL(sender.url).origin === COMPANION) {
                await cleanup(attempt, 'Facepunch could not complete sign-in. Start a new /rust login.');
            }
            return {};
        }
        const source = await checkSource(sender);
        if (message?.type === 'inq-rustplus:hello') return { ready: true, started: sameAttempt(await pending(), sender, source) };
        if (message?.type === 'inq-rustplus:settings') {
            await chrome.tabs.create({ url: 'chrome://extensions', active: true });
            return {};
        }
        if (message?.type === 'inq-rustplus:start') return start(message, sender, source);
        if (message?.type === 'inq-rustplus:cancel') {
            const attempt = await pending();
            if (attempt?.sourceTabId === sender.tab.id) await cleanup(attempt);
        }
        return {};
    }).then(respond, error => respond({ error: error.message }));
    return true;
});

async function capture(details, target) {
    const attempt = await pending();
    if (!attempt || details.tabId !== attempt.authTabId || details.type !== 'main_frame') return;
    if (attempt.expiresAt <= Date.now()) return cleanup(attempt, 'Sign-in expired. Start a new /rust login.');
    const page = new URL(details.url);
    if (page.origin !== COMPANION || page.pathname !== '/app' || typeof target !== 'string' || !target.startsWith('rust-plus:')) return;
    const url = new URL(target);
    if (url.protocol !== 'rust-plus:' || url.hostname !== 'rust-auth-session' || url.port || url.username || url.password) return;
    const values = Object.fromEntries([...url.searchParams].map(([key, value]) => [key.toLowerCase(), value]));
    const authToken = values.token ?? values.authtoken;
    const steamId = values.steamid;
    if (typeof authToken !== 'string' || authToken.length > 12_000 || !authToken || !/^7656119\d{10}$/.test(steamId ?? '')) {
        return cleanup(attempt, 'Facepunch returned an incomplete authorization. Start a new /rust login.');
    }
    try {
        await chrome.tabs.update(attempt.authTabId, { url: chrome.runtime.getURL('complete.html') });
        const response = await fetch(attempt.endpoint, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + attempt.uploadKey },
            body: JSON.stringify({ authToken, steamId }), redirect: 'error', credentials: 'omit', cache: 'no-store',
            signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error();
        await chrome.tabs.update(attempt.sourceTabId, { active: true }).catch(() => {});
        await cleanup(attempt);
    } catch {
        await cleanup(attempt, 'Could not deliver your Rust+ authorization. Start a new /rust login.');
    }
}

const responseFilter = { urls: [COMPANION + '/app*'], types: ['main_frame'] };
chrome.webRequest.onHeadersReceived.addListener(details => {
    const target = details.responseHeaders?.find(header => header.name.toLowerCase() === 'location')?.value;
    if (details.statusCode >= 300 && details.statusCode < 400 && target) {
        void enqueue(() => capture(details, target)).catch(() => {});
    }
}, responseFilter, ['responseHeaders']);
chrome.webRequest.onBeforeRedirect.addListener(details => {
    void enqueue(() => capture(details, details.redirectUrl)).catch(() => {});
}, responseFilter);
chrome.tabs.onRemoved.addListener(tabId => {
    void enqueue(async () => {
        const attempt = await pending();
        if (attempt && [attempt.sourceTabId, attempt.authTabId].includes(tabId)) {
            await cleanup(attempt, 'Local sign-in was closed. Start again from the bot page.');
        }
    }).catch(() => {});
});
chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === 'rustplus-expiry') void enqueue(async () => {
        const attempt = await pending();
        if (attempt) await cleanup(attempt, 'Sign-in expired. Start a new /rust login.');
    }).catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
    void (async () => {
        const { botOrigin } = await settings;
        const origin = new URL(botOrigin);
        const tabs = await chrome.tabs.query({ url: [origin.protocol + '//' + origin.hostname + '/rust/login/*'] });
        for (const tab of tabs) {
            const url = new URL(tab.url);
            if (url.origin === botOrigin && url.pathname === '/rust/login/local') {
                await chrome.tabs.reload(tab.id).catch(() => {});
            }
        }
    })().catch(() => {});
});

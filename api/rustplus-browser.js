import { chromium } from 'playwright-chromium';
import { parseRustPlusAuthToken } from './rustplus-pairing.js';
import { RustPlusError } from './rustplus.js';

const COMPANION = 'https://companion-rust.facepunch.com';
const LOGIN_URL = COMPANION + '/login';
const LOGIN_RETURN = '/app?returnUrl=rust-plus://rust-auth-session';
const LOGIN_HOSTS = new Set(['companion-rust.facepunch.com', 'steamcommunity.com', 'store.steampowered.com', 'login.steampowered.com']);
const DONE = '<!doctype html><meta charset="utf-8"><title>Steam linked</title><p>Steam sign-in received. Return to Discord.</p>';

function loginStage(value) {
    try {
        const url = new URL(value);
        if (url.origin === COMPANION) {
            return { '/login': 'facepunch_login', '/signin-steam': 'facepunch_callback',
                '/app': 'facepunch_app', '/login-failed': 'facepunch_failed' }[url.pathname] || 'unknown';
        }
        if (!['steamcommunity.com', 'login.steampowered.com', 'store.steampowered.com', 'api.steampowered.com'].includes(url.hostname)) return 'unknown';
        if (url.pathname === '/openid/login') return 'steam_openid';
        if (url.pathname === '/jwt/finalizelogin') return 'steam_finalize';
        if (url.pathname === '/login/settoken') return 'steam_transfer';
        if (/^\/IAuthenticationService\/BeginAuthSessionViaQR\/v1\/?$/.test(url.pathname)) return 'steam_qr_begin';
        if (/^\/IAuthenticationService\/PollAuthSessionStatus\/v1\/?$/.test(url.pathname)) return 'steam_qr_poll';
        return /^\/login(?:\/|$)/.test(url.pathname) ? 'steam_login' : 'unknown';
    } catch {
        return 'unknown';
    }
}

function loginAddress(value) {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password && !url.port && LOGIN_HOSTS.has(url.hostname);
    } catch {
        return false;
    }
}

function credential(payload) {
    const token = payload?.Token ?? payload?.token ?? payload?.AuthToken;
    const steamId = String(payload?.SteamId ?? payload?.steamId ?? '');
    try {
        const { authToken } = parseRustPlusAuthToken(token, steamId);
        return { authToken, steamId };
    } catch {
        return null;
    }
}

function controlLayout() {
    return JSON.stringify([...document.querySelectorAll('a, button, input, select, textarea, label, [role="button"], [role="link"], [onclick]')].flatMap(element => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (!rect.width || !rect.height || style.visibility === 'hidden' || style.pointerEvents === 'none') return [];
        // Read control labels and geometry only. Input values can contain credentials.
        return [[element.tagName, element.id, element.getAttribute('type'), element.getAttribute('href'),
            element.getAttribute('aria-label'), Boolean(element.disabled),
            element.tagName === 'INPUT' ? '' : element.textContent.trim().slice(0, 120),
            rect.x, rect.y, rect.width, rect.height]];
    }));
}

function navigationInterrupted(error) {
    return /Execution context was destroyed|Cannot find context with specified id/.test(error?.message ?? '');
}

export class RustPlusLoginBrowser {
    constructor({ launchBrowser = (options) => chromium.launch(options), executablePath = process.env.RUSTPLUS_BROWSER_EXECUTABLE,
        sandbox = process.env.RUSTPLUS_BROWSER_SANDBOX !== 'false' } = {}) {
        this.launchBrowser = launchBrowser;
        this.executablePath = executablePath;
        this.sandbox = sandbox;
        this.result = null;
        this.error = null;
        this.closed = false;
        this.frameVersion = 0;
        this.clickableFrame = 0;
        this.frameLayout = null;
        this.frameTimeouts = 0;
        this.viewRevision = 0;
    }

    get stage() {
        return loginStage(this.page?.url?.());
    }

    async start() {
        if (this.started) return this.started;
        if (this.closed) throw new RustPlusError('login_required', 'Start a new /rust login.');
        this.started = this.#open();
        return this.started;
    }

    async #open() {
        try {
            const browser = await this.launchBrowser({ headless: true, chromiumSandbox: this.sandbox, executablePath: this.executablePath });
            this.browser = browser;
            if (this.closed) { await browser.close(); return; }
            browser.on('disconnected', () => {
                if (!this.closed && !this.result) this.#fail('The Steam sign-in browser closed. Start a new /rust login.');
            });
            // A separate context per login keeps Steam sessions and the companion grant private to its owner.
            this.context = await browser.newContext({
                viewport: { width: 1000, height: 800 }, acceptDownloads: false, serviceWorkers: 'block',
            });
            this.page = await this.context.newPage();
            this.page.on('framenavigated', frame => {
                if (frame !== this.page.mainFrame()) return;
                this.viewRevision++;
                this.clickableFrame = 0;
            });
            this.page.on('domcontentloaded', () => { void this.#inspectPage().catch(() => {}); });
            this.page.on('popup', page => { void page.close().catch(() => {}); });
            this.page.on('crash', () => this.#fail('The Steam sign-in browser stopped. Start a new /rust login.'));
            await this.page.exposeBinding('rustPlusLoginResult', (source, message) => {
                if (this.closed || this.result || source.page !== this.page || source.frame !== this.page.mainFrame()) return;
                if (new URL(source.frame.url()).origin !== COMPANION || typeof message !== 'string' || message.length > 12_000) return;
                try {
                    const result = credential(JSON.parse(message));
                    if (result) this.#complete(result);
                } catch {
                    // Ignore unrelated bridge messages and malformed payloads.
                }
            });
            await this.page.addInitScript(({ origin }) => {
                if (location.origin === origin && window === window.top) {
                    window.ReactNativeWebView = { postMessage: message => window.rustPlusLoginResult(message) };
                }
            }, { origin: COMPANION });
            await this.page.route('**/*', route => this.#route(route));
            if (this.closed) return;
            await this.page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        } catch {
            if (!this.closed && !this.result) this.#fail('Could not open Steam sign-in. Try /rust login again.');
        }
    }

    async #inspectPage() {
        if (this.closed) return;
        const stage = loginStage(this.page.url());
        if (stage === 'facepunch_app') {
            const headings = await this.page.locator('h1, h2').allTextContents();
            if (headings.some(text => /^Login Failed$/i.test(text.trim()))) {
                this.#fail('Facepunch could not finish Steam sign-in. Start a new /rust login.');
            }
        }
    }

    async #route(route) {
        try {
            const request = route.request();
            if (!request.isNavigationRequest() || request.frame() !== this.page.mainFrame()) return await route.continue();
            if (!loginAddress(request.url())) {
                await route.abort();
                this.#fail('Steam sign-in left the supported login pages. Start a new /rust login.');
                return;
            }
            const url = new URL(request.url());
            if (url.origin === COMPANION && url.pathname === '/login-failed') {
                await route.abort();
                this.#fail('Facepunch declined Steam sign-in. Start a new /rust login.');
                return;
            }
            if (url.origin === COMPANION && url.pathname === '/login' && request.method() === 'POST') {
                // Start on the third-party warning. Set the app callback only after the player submits its form.
                const form = new URLSearchParams(request.postData());
                form.set('returnUrl', LOGIN_RETURN);
                return await route.continue({ postData: form.toString() });
            }
            if (url.origin !== COMPANION || url.pathname !== '/app') return await route.continue();
            // Capture the token before Chromium hands the app redirect to the operating system.
            // Keep Steam's real browser identity. Only Facepunch's native-app endpoint needs this platform override.
            const headers = { ...request.headers() };
            if (headers['user-agent']?.includes('Windows')) {
                headers['user-agent'] = headers['user-agent'].replace(/\([^)]*Windows[^)]*\)/, '(X11; Linux x86_64)');
                headers['sec-ch-ua-platform'] = '"Linux"';
            }
            const response = await route.fetch({ maxRedirects: 0, timeout: 20_000, headers });
            const location = response.headers().location;
            if (location?.startsWith('rust-plus:')) {
                const target = new URL(location);
                const result = target.protocol === 'rust-plus:' && target.hostname === 'rust-auth-session'
                    && !target.username && !target.password && !target.port
                    ? credential(Object.fromEntries(target.searchParams)) : null;
                await route.fulfill({ status: 200, contentType: 'text/html', headers: { 'cache-control': 'no-store' }, body: DONE });
                if (result) this.#complete(result);
                else this.#fail('Facepunch returned an invalid Steam sign-in. Start a new /rust login.');
            } else {
                await route.fulfill({ response });
                if (response.status() >= 400) {
                    this.#fail('Facepunch could not finish Steam sign-in. Start a new /rust login.');
                }
            }
        } catch {
            await route.abort().catch(() => {});
            if (!this.closed && !this.result) this.#fail('Steam sign-in was interrupted. Start a new /rust login.');
        }
    }

    #complete(result) {
        if (this.closed || this.result) return;
        this.result = result;
        void this.close();
    }

    #fail(message) {
        this.error ??= message;
        void this.close();
    }

    async screenshot() {
        if (this.closed || this.result || this.error || this.clicking) return null;
        const revision = this.viewRevision;
        try {
            await this.#inspectPage().catch(() => {});
            if (this.closed) return null;
            const layout = await this.page.evaluate(controlLayout);
            const image = await this.page.screenshot({ type: 'png', timeout: 10_000 });
            this.frameTimeouts = 0;
            if (this.closed || revision !== this.viewRevision || this.clicking) return null;
            if (layout !== await this.page.evaluate(controlLayout)) {
                this.clickableFrame = 0;
                return null;
            }
            if (this.closed || revision !== this.viewRevision || this.clicking) return null;
            // A refresh in transit must not invalidate the same controls already displayed.
            if (!this.clickableFrame || layout !== this.frameLayout) {
                this.clickableFrame = ++this.frameVersion;
                this.frameLayout = layout;
            }
            return { image, version: this.clickableFrame };
        } catch (error) {
            this.clickableFrame = 0;
            // The old document can disappear before framenavigated reports the new one.
            if (navigationInterrupted(error)) { this.viewRevision++; return null; }
            if (revision !== this.viewRevision) return null;
            if (error?.name === 'TimeoutError' && ++this.frameTimeouts < 3) return null;
            if (!this.closed && !this.result) this.#fail('Could not display Steam sign-in. Start a new /rust login.');
            return null;
        }
    }

    async click(x, y, version) {
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x >= 1000 || y < 0 || y >= 800) {
            throw new RustPlusError('setup', 'Choose a position inside the sign-in page.');
        }
        if (this.closed || this.result || this.error) return { accepted: false };
        if (!Number.isSafeInteger(version) || version !== this.clickableFrame || version <= 0 || this.clicking) {
            return { accepted: false };
        }
        this.clicking = true;
        const revision = this.viewRevision;
        try {
            const layout = await this.page.evaluate(controlLayout);
            if (this.closed || this.result || this.error || revision !== this.viewRevision) return { accepted: false };
            if (layout !== this.frameLayout) {
                this.clickableFrame = 0;
                return { accepted: false };
            }
            this.clickableFrame = 0;
            this.viewRevision++;
            await this.page.mouse.click(x, y);
            return { accepted: true };
        } catch (error) {
            this.clickableFrame = 0;
            if (navigationInterrupted(error)) { this.viewRevision++; return { accepted: false }; }
            if (!this.closed && !this.result) this.#fail('Steam sign-in was interrupted. Start a new /rust login.');
            return { accepted: false };
        } finally {
            this.clicking = false;
        }
    }

    async close() {
        this.closed = true;
        if (this.browser) this.closing ??= this.browser.close().catch(() => {});
        await this.closing;
    }
}

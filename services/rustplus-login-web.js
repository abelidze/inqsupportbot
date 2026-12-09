import { createHash, randomBytes } from 'node:crypto';
import { extensionArchive } from './rustplus-extension.js';

const START = '/rust/login';
const routes = new Set([START, ...['session', 'frame', 'status', 'click', 'cancel', 'local-start', 'local', 'local-details',
    'local-result', 'local-confirm', 'extension.zip'].map(path => START + '/' + path)]);
const apiRoutes = new Set(['status', 'click', 'local-details', 'local-result', 'local-confirm'].map(path => START + '/' + path));
const randomValue = /^[A-Za-z0-9_-]{43}$/;
const style = 'html{color-scheme:dark}body{font:1rem/1.5 Inter,system-ui,sans-serif;margin:3rem auto;padding:0 1rem;max-width:1000px;background:#17191d;color:#eee}h1{font-size:1.6rem}button{font:inherit;padding:.6rem 1rem;cursor:pointer}img{display:block;width:100%;height:auto;margin:1rem 0;border:1px solid #555}img[hidden]{display:none}p{max-width:48rem}#status{min-height:1.5rem}';
const script = `
const screen = document.getElementById('screen');
const status = document.getElementById('status');
const cancel = document.getElementById('cancel');
let stopped = false, busy = false, pointerDown = false, imageUrl, frameVersion = 0, actionVersion = 0;
let timer, controller, polling = Promise.resolve();
async function request(action, body, signal) {
    const response = await fetch('/rust/login/' + action + location.search, {
        cache: 'no-store', signal,
        ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error('Sign-in ended. Return to Discord and run /rust login again.');
    return response;
}
function schedule(delay = document.hidden ? 1500 : 500) {
    clearTimeout(timer);
    if (!stopped && !busy && !pointerDown) timer = setTimeout(() => { polling = poll(); }, delay);
}
function interruptPoll() {
    actionVersion++;
    clearTimeout(timer);
    controller?.abort();
}
function finish() {
    stopped = true;
    interruptPoll();
    screen.hidden = true;
    cancel.hidden = true;
    frameVersion = 0;
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = undefined;
}
async function poll() {
    const action = actionVersion;
    controller = new AbortController();
    const signal = controller.signal;
    try {
        if (stopped || busy || pointerDown) return;
        const result = await (await request('status', undefined, signal)).json();
        if (stopped || action !== actionVersion) return;
        if (result.status === 'connected') {
            status.textContent = 'Rust+ connected. Close this tab and use /rust pair in Discord.';
            stopped = true;
        } else if (result.status === 'failed') {
            const message = result.message || 'Sign-in could not finish. Return to Discord and run /rust login again.';
            throw new Error(message);
        } else if (result.status === 'registering') {
            status.textContent = 'Connecting your Rust+ account and registering push notifications...';
            screen.hidden = true;
        } else {
            const response = await request('frame', undefined, signal);
            if (response.status !== 204) {
                const next = URL.createObjectURL(await response.blob());
                const version = Number(response.headers.get('X-RustPlus-Frame'));
                const decoded = new Image();
                decoded.src = next;
                try { await decoded.decode(); }
                catch { URL.revokeObjectURL(next); throw new Error('Could not display sign-in. Return to Discord and run /rust login again.'); }
                if (stopped || action !== actionVersion || !Number.isSafeInteger(version) || version < 1) {
                    URL.revokeObjectURL(next);
                    return;
                }
                const previous = imageUrl;
                imageUrl = next;
                screen.src = next;
                if (previous) URL.revokeObjectURL(previous);
                frameVersion = version;
                screen.style.pointerEvents = '';
                screen.hidden = false;
                if (result.stage === 'steam_openid' || result.stage === 'steam_login') {
                    status.textContent = 'Scan and approve the QR code in Steam mobile. When Steam shows your account, click Sign in once and wait for the page to update.';
                } else if (result.stage === 'facepunch_app' || result.stage === 'facepunch_callback') {
                    status.textContent = 'Completing sign-in with Facepunch...';
                } else {
                    status.textContent = 'Read the Facepunch notice and click Login with Steam below. Then scan the Steam QR code using Steam mobile.';
                }
            }
        }
    } catch (error) {
        if (!signal.aborted && action === actionVersion) {
            status.textContent = error.message;
            stopped = true;
        }
    } finally {
        controller = undefined;
        if (stopped) finish();
        else schedule();
    }
}
screen.addEventListener('pointerdown', event => {
    if (event.button !== 0 || stopped || busy || !frameVersion) return;
    pointerDown = true;
    interruptPoll();
});
function releasePointer() {
    if (!pointerDown) return;
    pointerDown = false;
    void polling.then(() => schedule(0));
}
window.addEventListener('pointerup', releasePointer);
window.addEventListener('pointercancel', releasePointer);
screen.addEventListener('click', async event => {
    if (stopped || busy || !frameVersion) return;
    busy = true;
    pointerDown = false;
    const version = frameVersion;
    frameVersion = 0;
    interruptPoll();
    screen.style.pointerEvents = 'none';
    status.textContent = 'Waiting for the sign-in page to update...';
    const bounds = screen.getBoundingClientRect();
    try {
        await polling;
        if (stopped) return;
        const result = await (await request('click', { x: Math.floor((event.clientX - bounds.left) * 1000 / bounds.width),
            y: Math.floor((event.clientY - bounds.top) * 800 / bounds.height), version })).json();
        if (!stopped && !result.accepted) status.textContent = 'The sign-in page changed. Waiting for its current view...';
    } catch (error) { if (!stopped) status.textContent = error.message; }
    finally { busy = false; schedule(0); }
});
cancel.addEventListener('click', async () => {
    finish();
    try { await request('cancel', {}); } catch {}
    status.textContent = 'Sign-in canceled. You can start again with /rust login.';
});
window.addEventListener('pagehide', finish);
polling = poll();
`;
const localScript = `
const status = document.getElementById('status');
const install = document.getElementById('install');
const start = document.getElementById('start');
const confirm = document.getElementById('confirm');
const account = document.getElementById('account');
const cancel = document.getElementById('cancel');
let ready = false, started = false, stopped = false, busy = false, revision = 0, timer;
async function request(action, body) {
    const response = await fetch('/rust/login/' + action + location.search, {
        cache: 'no-store', ...(body === undefined ? {} : {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }),
    });
    if (!response.ok) throw new Error('Sign-in ended. Return to Discord and run /rust login again.');
    return response.status === 204 ? null : response.json();
}
function finish(message) {
    stopped = true;
    revision++;
    clearTimeout(timer);
    status.textContent = message;
    install.hidden = start.hidden = confirm.hidden = cancel.hidden = true;
}
function show(result) {
    if (result.status === 'connected') finish('Rust+ connected. Return to Discord and use /rust pair.');
    else if (result.status === 'failed') finish(result.message || 'Sign-in failed. Start a new /rust login.');
    else if (result.status === 'confirm') {
        if (!/^\\d{17}$/.test(result.steamId)) throw new Error('The Steam account could not be displayed. Start a new /rust login.');
        status.textContent = 'Check this is your Steam account, then link it to your Discord account.';
        account.textContent = result.steamId;
        account.href = 'https://steamcommunity.com/profiles/' + result.steamId;
        account.hidden = false;
        confirm.hidden = false;
        install.hidden = start.hidden = true;
        started = true;
    } else if (result.status === 'registering') {
        status.textContent = 'Connecting your Rust+ account and registering notifications...';
        install.hidden = start.hidden = confirm.hidden = true;
        started = true;
    }
}
async function poll() {
    const current = revision;
    try {
        if (stopped || busy) return;
        if (!ready) window.postMessage({ type: 'inq-rustplus:hello' }, location.origin);
        const result = await request('status');
        if (!stopped && current === revision) show(result);
    } catch (error) { if (!stopped && current === revision) finish(error.message); }
    finally {
        clearTimeout(timer);
        if (!stopped && !busy) timer = setTimeout(poll, 1000);
    }
}
window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin || stopped || !event.data) return;
    if (event.data.type === 'inq-rustplus:ready') {
        ready = true;
        install.hidden = true;
        if (!started) {
            start.hidden = false;
            status.textContent = 'The extension is ready. Continue to Facepunch and Steam in a new tab.';
        }
    } else if (started && event.data.type === 'inq-rustplus:started') {
        status.textContent = 'Complete sign-in in the Facepunch tab, then return here to confirm your Steam account.';
    } else if (started && event.data.type === 'inq-rustplus:error') {
        finish(typeof event.data.message === 'string' ? event.data.message.slice(0, 300) : 'Local sign-in failed. Start a new /rust login.');
    }
});
start.addEventListener('click', async () => {
    if (!ready || started || stopped || busy) return;
    busy = true;
    revision++;
    clearTimeout(timer);
    start.disabled = true;
    try {
        const details = await request('local-details');
        if (stopped) return;
        started = true;
        start.hidden = true;
        status.textContent = 'Opening Facepunch sign-in...';
        window.postMessage({ type: 'inq-rustplus:start', ...details }, location.origin);
    } catch (error) { if (!stopped) finish(error.message); }
    finally { busy = false; if (!stopped) { clearTimeout(timer); timer = setTimeout(poll, 0); } }
});
confirm.addEventListener('click', async () => {
    if (stopped || busy) return;
    busy = true;
    revision++;
    clearTimeout(timer);
    confirm.disabled = true;
    status.textContent = 'Connecting your Rust+ account...';
    try {
        const result = await request('local-confirm', {});
        if (!stopped) show(result);
    } catch (error) { if (!stopped) finish(error.message); }
    finally { busy = false; if (!stopped) { clearTimeout(timer); timer = setTimeout(poll, 0); } }
});
cancel.addEventListener('click', async () => {
    finish('Sign-in canceled. You can start again with /rust login.');
    window.postMessage({ type: 'inq-rustplus:cancel' }, location.origin);
    try { await request('cancel', {}); } catch {}
});
window.addEventListener('pagehide', () => { stopped = true; revision++; clearTimeout(timer); });
poll();
`;
const hash = value => createHash('sha256').update(value).digest('base64');

function page(res, status, title, description, content = '') {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${style}</style><main><h1>${title}</h1><p>${description}</p>${content}</main></html>`);
}

const retry = res => page(res, 400, 'Start a new Rust+ sign-in', 'Return to Discord and run /rust login again.');
function redirect(res, target) { res.writeHead(303, { Location: target }); res.end(); }
function json(res, status, value) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); }
async function readJson(req, limit) {
    if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new Error('Expected JSON.');
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += Buffer.byteLength(chunk);
        if (size > limit) throw new Error('Request too large.');
        chunks.push(Buffer.from(chunk));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export class RustPlusLoginWeb {
    constructor({ manager, publicUrl }) {
        const url = new URL(publicUrl);
        const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        if ((!local && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
            throw new Error('Use a public HTTPS origin or localhost HTTP for Rust+ sign-in.');
        }
        this.manager = manager;
        this.origin = url.origin;
        this.secure = !local;
        this.cookieName = this.secure ? '__Host-rustplus-browser' : 'rustplus-browser';
    }

    handle(req, res) {
        let url;
        try { url = new URL(req.url, this.origin); } catch { return false; }
        if (url.origin !== this.origin) return false;
        if (!routes.has(url.pathname)) return false;
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'sha256-${hash(style)}'; script-src 'sha256-${hash(script)}' 'sha256-${hash(localScript)}'; img-src 'self' blob:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        void this.#route(url, req, res).catch(() => {
            if (!res.headersSent) {
                if (apiRoutes.has(url.pathname)) json(res, 400, { error: 'Sign-in ended. Start a new /rust login.' });
                else retry(res);
            }
            else res.end();
        });
        return true;
    }

    async #route(url, req, res) {
        const { pathname: path, searchParams: query } = url;
        if (path === START + '/extension.zip') {
            if (req.method !== 'GET' || query.size) throw new Error('Invalid download request.');
            this.archive ??= extensionArchive(this.origin);
            const archive = await this.archive;
            res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="rustplus-local-signin.zip"' });
            return res.end(archive);
        }
        if (req.url.length > 1024 || query.size !== 1) throw new Error('Invalid login request.');
        const start = path === START || path === START + '/local-start';
        const localStart = path === START + '/local-start';
        const key = query.get(start ? 'ticket' : 'state');
        if (!randomValue.test(key ?? '')) throw new Error('Invalid login request.');
        if (path === START + '/local-result') {
            if (req.method !== 'POST') return json(res, 405, { error: 'Use POST.' });
            const origin = req.headers.origin;
            if (origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) throw new Error('Invalid origin.');
            const auth = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
            if (!auth) throw new Error('Missing authorization.');
            this.manager.submitLocalLogin(key, auth[1], await readJson(req, 12_000));
            return json(res, 200, { accepted: true });
        }
        const values = (req.headers.cookie || '').split(';').map(v => v.trim()).filter(v => v.startsWith(this.cookieName + '='));
        const value = values.length === 1 ? values[0].slice(this.cookieName.length + 1) : '';
        const browser = randomValue.test(value) ? value : null;
        const post = req.method === 'POST';
        const action = path === START + '/click' || path === START + '/cancel' || path === START + '/local-confirm';
        if ((action && !post) || (!action && !start && req.method !== 'GET') || (start && !post && req.method !== 'GET')) {
            if (apiRoutes.has(path)) return json(res, 405, { error: 'Unsupported request.' });
            return page(res, 405, 'Unsupported request', 'Open the sign-in link from Discord.');
        }
        if (post) {
            const origin = req.headers.origin;
            const same = origin === this.origin || ((!origin || origin === 'null') && req.headers['sec-fetch-site'] === 'same-origin');
            if (!same || !browser) throw new Error('Invalid login origin.');
        }
        if (start && !post) {
            const id = browser || randomBytes(32).toString('base64url');
            res.setHeader('Set-Cookie', `${this.cookieName}=${id}; Max-Age=600; Path=/; HttpOnly;${this.secure ? ' Secure;' : ''} SameSite=Lax`);
            if (localStart) return page(res, 200, 'Sign in on your computer',
                'Use your own Chrome browser to approve Rust+ access with Facepunch and Steam. The extension sends your Rust+ authorization to this bot, and you confirm which Steam account to link to Discord.',
                '<form method="post"><button type="submit">Continue with local sign-in</button></form>');
            return page(res, 200, 'Connect Rust+ to Discord',
                'This opens a temporary browser on the bot host. Read the Facepunch consent notice, then scan the Steam QR code with the Steam mobile app. The bot saves your Rust+ credential for your Discord user, reusable in guilds where you have bot access, and closes the temporary Steam browser session after sign-in.',
                '<form method="post"><button type="submit">Start Steam sign-in</button></form>');
        }
        if (!browser) throw new Error('Missing login cookie.');
        if (start) {
            if (localStart) {
                const { state } = await this.manager.startLocalLogin(key, browser);
                return redirect(res, START + '/local?state=' + state);
            }
            const { state } = await this.manager.startHostedLogin(key, browser);
            return redirect(res, START + '/session?state=' + state);
        }
        if (path === START + '/session') {
            await this.manager.loginStatus(key, browser);
            return page(res, 200, 'Sign in to Rust+',
                'Use the Steam mobile app to scan the QR code in the temporary browser below. Steam will ask you to approve a browser session on the bot host.',
                '<p id="status" role="status">Opening sign-in...</p><img id="screen" width="1000" height="800" alt="Live Facepunch consent and Steam QR sign-in. Click Login with Steam, then scan the QR code using Steam mobile." hidden><button id="cancel" type="button">Cancel sign-in</button><script>' + script + '</script>');
        }
        if (path === START + '/local') {
            await this.manager.loginStatus(key, browser);
            return page(res, 200, 'Sign in on your computer',
                'Complete the Facepunch and Steam prompts in Chrome, then confirm your Steam account here.',
                '<div id="install"><p>Install the extension once in Chrome.</p><ol><li><a href="/rust/login/extension.zip" download>Download the extension</a> and extract the ZIP.</li><li>Open <code>chrome://extensions</code> and enable <strong>Developer mode</strong>.</li><li>Choose <strong>Load unpacked</strong> and select the extracted folder containing <code>manifest.json</code>.</li><li>Return to this tab. It will detect the extension automatically. Refresh this page if it keeps waiting.</li></ol></div>' +
                '<p id="status" role="status">Checking for the extension...</p><a id="account" target="_blank" rel="noopener noreferrer" hidden></a><p><button id="start" type="button" hidden>Sign in with Steam</button> <button id="confirm" type="button" hidden>Link this Steam account</button> <button id="cancel" type="button">Cancel sign-in</button></p><script>' + localScript + '</script>');
        }
        if (path === START + '/local-details') return json(res, 200, this.manager.localLoginDetails(key, browser));
        if (path === START + '/local-confirm') {
            await readJson(req, 256);
            return json(res, 200, await this.manager.confirmLocalLogin(key, browser));
        }
        if (path === START + '/status') {
            const status = await this.manager.loginStatus(key, browser);
            return json(res, 200, status);
        }
        if (path === START + '/frame') {
            const frame = await this.manager.loginFrame(key, browser);
            res.writeHead(frame ? 200 : 204, frame ? { 'Content-Type': 'image/png', 'X-RustPlus-Frame': String(frame.version) } : {});
            return res.end(frame?.image);
        }
        if (path === START + '/cancel') {
            await this.manager.cancelHostedLogin(key, browser);
        } else {
            const { x, y, version } = await readJson(req, 256);
            const result = await this.manager.clickLogin(key, browser, x, y, version);
            return json(res, 200, result);
        }
        res.writeHead(204);
        res.end();
    }
}

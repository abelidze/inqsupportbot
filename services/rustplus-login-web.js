import { createHash, randomBytes } from 'node:crypto';
import { extensionArchive } from './rustplus-extension.js';
import { languageScript } from './rustplus-login-i18n.js';

const START = '/rust/login';
const routes = new Set([START, ...['session', 'frame', 'status', 'click', 'cancel', 'local-start', 'local', 'local-details',
    'local-result', 'local-confirm', 'hosted-warning', 'hosted-start', 'extension.zip'].map(path => START + '/' + path)]);
const apiRoutes = new Set(['status', 'click', 'local-details', 'local-result', 'local-confirm', 'hosted-warning', 'hosted-start'].map(path => START + '/' + path));
const randomValue = /^[A-Za-z0-9_-]{43}$/;
const style = `
:root{color-scheme:dark;--bg:#180e12;--panel:#23161c;--line:#50313e;--muted:#c5adb7;--ink:#fff2f5;--accent:#ee647c}
*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;padding:24px 16px;background:radial-gradient(ellipse at 50% 0,#582039 0,transparent 65%),var(--bg);color:var(--ink);font:15px/1.6 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;min-height:100vh}
.brand{max-width:680px;margin:0 auto 16px;display:flex;align-items:center;gap:12px;font-weight:700;letter-spacing:.04em}.brand-logo{flex-shrink:0;filter:drop-shadow(0 3px 8px #a1274140)}.brand small{margin-left:auto;color:var(--muted);font-weight:400;letter-spacing:0}
main{max-width:680px;margin:auto;padding:24px;background:var(--panel);border:1px solid var(--line);border-radius:20px;box-shadow:0 24px 70px #0004}.wide{max-width:1066px}.eyebrow{color:var(--accent);font-size:11px;font-weight:750;letter-spacing:.14em;text-transform:uppercase;margin:0 0 8px}h1{font-size:clamp(25px,4vw,34px);letter-spacing:-.035em;line-height:1.2;margin:0 0 12px}h2{font-size:18px;line-height:1.4;margin:0 0 10px}p{margin:0 0 16px}.intro,.muted{color:var(--muted)}.intro{max-width:55ch}a{color:var(--accent);text-underline-offset:3px}a:hover{color:#ffb7c9}button,.button{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;border:1px solid transparent;border-radius:9px;padding:10px 17px;font:inherit;font-weight:650;line-height:1.4;background:var(--accent);color:#240d16;text-decoration:none;cursor:pointer;transition:background .15s,border-color .15s}button:hover,.button:hover{background:#ff8ba0;color:#240d16}button:disabled{background:#4b3440;color:#bea8b2;cursor:not-allowed}.secondary{background:transparent;color:var(--ink);border-color:#704657}.secondary:hover{background:#3c2330;color:var(--ink);border-color:#b78095}.quiet{background:transparent;color:var(--muted);font-weight:500}.quiet:hover{background:#3c2330;color:var(--ink)}:focus-visible{outline:3px solid #ffd3df;outline-offset:4px}
.steps{list-style:none;padding:0;margin:18px 0 12px;counter-reset:steps}.steps li{counter-increment:steps;display:flex;gap:15px;padding:0 0 14px}.steps li:last-child{padding-bottom:0}.steps li:before{content:counter(steps);flex:0 0 30px;height:30px;display:grid;place-items:center;background:#422330;border:1px solid #754254;border-radius:50%;font-size:13px;font-weight:700}.steps strong{display:block;font-size:15px;margin:1px 0 4px}.steps p{margin:0 0 10px;color:var(--muted);font-size:14px}.steps .button{font-size:14px}.steps .inline{display:inline}code{font-family:ui-monospace,Consolas,monospace;font-size:.9em;padding:3px 6px;background:#1c1016;border:1px solid var(--line);border-radius:5px}.address{display:flex;align-items:center;flex-wrap:wrap;gap:10px}.address button{padding:6px 11px;min-height:36px;font-size:13px}.note{background:#351e29;border:1px solid #623648;border-radius:10px;padding:12px 15px;color:#eac3d2;font-size:13px}.fallback{margin-top:16px;padding-top:14px;border-top:1px solid var(--line)}.fallback button{width:100%}
.status{display:flex;align-items:flex-start;gap:10px;margin:14px 0 0;color:#e8cad6;font-size:14px}.status:before{content:"";width:7px;height:7px;flex-shrink:0;background:#e68ca6;border-radius:50%;margin-top:8px}#status{margin:0}.actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:12px}.warning{border:1px solid #8b6041;background:#30281e;border-radius:13px;padding:22px;margin-top:24px}.warning h2{color:#ffcc94}.warning p{color:#e1cab3}.warning .timer{font-size:13px;color:#d1b493;margin:15px 0}.account{display:block;overflow-wrap:anywhere;padding:14px 17px;margin-top:18px;border:1px solid var(--line);border-radius:9px;background:#1c1016;font-family:ui-monospace,monospace}#screen{display:block;width:100%;height:auto;border:1px solid var(--line);border-radius:10px;margin-top:12px}.footer{max-width:680px;margin:18px auto 0;text-align:center;font-size:12px;color:#b696a4}
@media(max-width:560px){body{padding:20px 12px}.brand{margin:0 8px 18px}.brand small{font-size:11px}main{padding:24px 20px;border-radius:15px}.steps li{gap:12px}.warning{padding:18px}.actions>*{flex:1}h1{font-size:27px}}@media(prefers-reduced-motion:reduce){*{transition:none!important}}
`;
const bootScript = languageScript + `document.getElementById('begin').requestSubmit();`;
const script = languageScript + `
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
            status.textContent = t('Rust+ connected. Close this tab and use /rust pair in Discord.');
            stopped = true;
        } else if (result.status === 'failed') {
            const message = result.message || 'Sign-in could not finish. Return to Discord and run /rust login again.';
            throw new Error(message);
        } else if (result.status === 'registering') {
            status.textContent = t('Connecting your Rust+ account and registering push notifications...');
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
                    status.textContent = t('Scan and approve the QR code in Steam mobile. When Steam shows your account, click Sign in once and wait for the page to update.');
                } else if (result.stage === 'facepunch_app' || result.stage === 'facepunch_callback') {
                    status.textContent = t('Completing sign-in with Facepunch...');
                } else {
                    status.textContent = t('Read the Facepunch notice and click Login with Steam below. Then scan the Steam QR code using Steam mobile.');
                }
            }
        }
    } catch (error) {
        if (!signal.aborted && action === actionVersion) {
            status.textContent = t(error.message);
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
    status.textContent = t('Waiting for the sign-in page to update...');
    const bounds = screen.getBoundingClientRect();
    try {
        await polling;
        if (stopped) return;
        const result = await (await request('click', { x: Math.floor((event.clientX - bounds.left) * 1000 / bounds.width),
            y: Math.floor((event.clientY - bounds.top) * 800 / bounds.height), version })).json();
        if (!stopped && !result.accepted) status.textContent = t('The sign-in page changed. Waiting for its current view...');
    } catch (error) { if (!stopped) status.textContent = t(error.message); }
    finally { busy = false; schedule(0); }
});
cancel.addEventListener('click', async () => {
    finish();
    try { await request('cancel', {}); } catch {}
    status.textContent = t('Sign-in canceled. You can start again with /rust login.');
});
window.addEventListener('pagehide', finish);
polling = poll();
`;
const localScript = languageScript + `
const status = document.getElementById('status');
const install = document.getElementById('install');
const confirm = document.getElementById('confirm');
const account = document.getElementById('account');
const cancel = document.getElementById('cancel');
const warning = document.getElementById('warning');
const proceed = document.getElementById('continue');
const countdown = document.getElementById('countdown');
let ready = false, started = false, stopped = false, busy = false, phase, revision = 0, timer, countdownTimer, hostedAt = 0;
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
    clearTimeout(countdownTimer);
    status.textContent = t(message);
    install.hidden = warning.hidden = confirm.hidden = cancel.hidden = true;
}
function show(result) {
    phase = result.status;
    if (result.status === 'connected') finish('Rust+ connected. Return to Discord and use /rust pair.');
    else if (result.status === 'failed') finish(result.message || 'Sign-in failed. Start a new /rust login.');
    else if (result.status === 'confirm') {
        if (!/^\\d{17}$/.test(result.steamId)) throw new Error('The Steam account could not be displayed. Start a new /rust login.');
        status.textContent = t('Check this is your Steam account, then link it to your Discord account.');
        account.textContent = result.steamId;
        account.href = 'https://steamcommunity.com/profiles/' + result.steamId;
        account.hidden = false;
        confirm.hidden = false;
        install.hidden = warning.hidden = true;
        clearTimeout(countdownTimer);
        started = true;
    } else if (result.status === 'registering' || result.status === 'opening') {
        status.textContent = t(result.status === 'opening' ? 'Opening a temporary browser on the bot server...' : 'Connecting your Rust+ account and registering notifications...');
        install.hidden = warning.hidden = confirm.hidden = true;
        started = true;
    } else if (result.status === 'waiting') {
        stopped = true;
        location.replace('/rust/login/session' + location.search);
    } else if (result.status === 'local' && !ready && warning.hidden) {
        install.hidden = false;
        status.textContent = t('Waiting for the extension. Sign-in starts automatically.');
    }
}
async function startLocal() {
    if (!ready || started || stopped || busy || phase !== 'local') return;
    busy = true;
    revision++;
    clearTimeout(timer);
    clearTimeout(countdownTimer);
    hostedAt = 0;
    install.hidden = warning.hidden = true;
    status.textContent = t('Opening Facepunch and Steam in your browser...');
    try {
        const details = await request('local-details');
        if (stopped) return;
        started = true;
        window.postMessage({ type: 'inq-rustplus:start', ...details }, location.origin);
    } catch (error) { if (!stopped) finish(error.message); }
    finally { busy = false; if (!stopped) { clearTimeout(timer); timer = setTimeout(poll, 0); } }
}
async function poll() {
    const current = revision;
    try {
        if (stopped || busy) return;
        if (!ready) window.postMessage({ type: 'inq-rustplus:hello' }, location.origin);
        const result = await request('status');
        if (!stopped && current === revision) {
            show(result);
            await startLocal();
        }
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
        install.hidden = warning.hidden = true;
        clearTimeout(countdownTimer);
        hostedAt = 0;
        if (event.data.started && !started) {
            started = true;
            status.textContent = t('Complete sign-in in the Facepunch tab, then return here to confirm your Steam account.');
        }
        void startLocal();
    } else if (started && event.data.type === 'inq-rustplus:started') {
        status.textContent = t('Complete sign-in in the Facepunch tab, then return here to confirm your Steam account.');
    } else if (started && event.data.type === 'inq-rustplus:error') {
        finish(typeof event.data.message === 'string' ? event.data.message.slice(0, 300) : 'Local sign-in failed. Start a new /rust login.');
    }
});
function tick() {
    const seconds = Math.max(0, Math.ceil((hostedAt - Date.now()) / 1000));
    proceed.disabled = seconds > 0;
    countdown.textContent = t(seconds ? t('You can continue in {seconds} seconds.').replace('{seconds}', seconds) : 'You can continue if you understand the risks.');
    if (seconds) countdownTimer = setTimeout(tick, 250);
}
document.getElementById('fallback').addEventListener('click', async () => {
    if (ready || started || stopped || busy) return;
    busy = true;
    revision++;
    clearTimeout(timer);
    install.hidden = true;
    warning.hidden = false;
    proceed.disabled = true;
    countdown.textContent = t('Preparing the countdown...');
    status.textContent = t('Review the warning before continuing.');
    try {
        const { delayMs } = await request('hosted-warning', {});
        if (stopped) return;
        hostedAt = Date.now() + Math.max(5000, delayMs);
        tick();
    } catch (error) { if (!stopped) finish(error.message); }
    finally { busy = false; if (!stopped) { clearTimeout(timer); timer = setTimeout(poll, 0); } }
});
document.getElementById('back').addEventListener('click', () => {
    if (stopped || busy) return;
    clearTimeout(countdownTimer);
    hostedAt = 0;
    warning.hidden = true;
    install.hidden = false;
    status.textContent = t('Waiting for the extension. Sign-in starts automatically.');
});
proceed.addEventListener('click', async () => {
    if (stopped || busy || ready || started || !hostedAt || Date.now() < hostedAt) return;
    busy = true;
    revision++;
    clearTimeout(timer);
    clearTimeout(countdownTimer);
    proceed.disabled = true;
    status.textContent = t('Opening a temporary browser on the bot server...');
    try {
        await request('hosted-start', {});
        if (stopped) return;
        stopped = true;
        location.replace('/rust/login/session' + location.search);
    } catch (error) { if (!stopped) finish(error.message); }
    finally { busy = false; }
});
async function chromeSettings(event) {
    event.preventDefault();
    if (ready) {
        window.postMessage({ type: 'inq-rustplus:settings' }, location.origin);
        return;
    }
    const help = document.getElementById('settings-help');
    try {
        await navigator.clipboard.writeText('chrome://extensions');
        help.textContent = t('Copied. Paste into Chrome’s address bar and press Enter.');
    } catch {
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.selectAllChildren(document.getElementById('extensions-address'));
        help.textContent = t('Copy the selected address, paste it into Chrome’s address bar, and press Enter.');
    }
}
document.getElementById('extensions-link').addEventListener('click', chromeSettings);
document.getElementById('copy-address').addEventListener('click', chromeSettings);
confirm.addEventListener('click', async () => {
    if (stopped || busy) return;
    busy = true;
    revision++;
    clearTimeout(timer);
    confirm.disabled = true;
    status.textContent = t('Connecting your Rust+ account...');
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
window.addEventListener('pagehide', () => { stopped = true; revision++; clearTimeout(timer); clearTimeout(countdownTimer); });
poll();
`;
const hash = value => createHash('sha256').update(value).digest('base64');

function page(res, status, title, description, content = '', wide = false) {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
    if (!content.includes('<script>')) content += '<script>' + languageScript + '</script>';
    const scriptAt = content.indexOf('<script>');
    const scripts = content.slice(scriptAt);
    content = content.slice(0, scriptAt);
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${style}</style></head><body><header class="brand"><svg class="brand-logo" width="42" height="42" viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M24 2 44 13v22L24 46 4 35V13Z" fill="#8f2947" stroke="#ee647c" stroke-width="2"/><path d="m13 27 10-15h9l-7 11h10L20 38l4-11Z" fill="#fff2f5"/><path d="M36 9v8m-4-4h8" stroke="#ffb7c9" stroke-width="2.5" stroke-linecap="round"/></svg><span>RUST+</span><small>Discord account link</small></header><main${wide ? ' class="wide"' : ''}><h1>${title}</h1><p class="intro">${description}</p>${content}</main><footer class="footer">Your sign-in link is private and expires after 10 minutes.</footer>${scripts}</body></html>`);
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
        res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'sha256-${hash(style)}'; script-src 'sha256-${hash(script)}' 'sha256-${hash(localScript)}' 'sha256-${hash(bootScript)}' 'sha256-${hash(languageScript)}'; img-src 'self' blob:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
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
        const action = ['click', 'cancel', 'local-confirm', 'hosted-warning', 'hosted-start'].some(action => path === START + '/' + action);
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
            return page(res, 200, 'Connect Rust+ to Discord', 'Preparing your private sign-in page...',
                '<form id="begin" method="post"><noscript><p>Enable JavaScript to use sign-in, then open your Discord link again.</p></noscript></form><script>' + bootScript + '</script>');
        }
        if (!browser) throw new Error('Missing login cookie.');
        if (start) {
            const { state } = await this.manager.startLocalLogin(key, browser);
            return redirect(res, START + '/local?state=' + state);
        }
        if (path === START + '/session') {
            await this.manager.loginStatus(key, browser);
            return page(res, 200, 'Sign in through the bot',
                'Follow the Facepunch prompts below. Scan the Steam QR code with your mobile app and review the sign-in location before approving.',
                '<div class="status"><p id="status" role="status">Opening sign-in...</p></div><img id="screen" width="1000" height="800" alt="Live Facepunch and Steam sign-in. Click the controls here and scan the QR code with Steam mobile." hidden><div class="actions"><button id="cancel" class="secondary" type="button">Cancel sign-in</button></div><script>' + script + '</script>', true);
        }
        if (path === START + '/local') {
            await this.manager.loginStatus(key, browser);
            return page(res, 200, 'Sign in to Rust+',
                'Link Steam to Discord. Install the extension once to sign in from your browser.',
                '<section id="install" hidden aria-label="Chrome extension setup"><ol class="steps">' +
                '<li><div><strong>Get the extension</strong><p>Download and extract the ZIP.</p><a class="button" href="/rust/login/extension.zip" download>Download extension <span aria-hidden="true">↓</span></a></div></li>' +
                '<li><div><strong>Open extensions</strong><p>Paste this address into Chrome and enable <b>Developer mode</b>.</p><div class="address"><a id="extensions-link" href="chrome://extensions" title="Copy the Chrome extensions address"><code id="extensions-address">chrome://extensions</code></a><button id="copy-address" class="secondary" type="button">Copy address</button></div><p id="settings-help" role="status">Click the address to copy it.</p></div></li>' +
                '<li><div><strong>Load the extension</strong><p>Click <b>Load unpacked</b>, select the extracted folder, then return here.</p></div></li></ol>' +
                '' +
                '<div class="fallback"><button id="fallback" class="secondary" type="button">Sign-in without extension</button></div></section>' +
                '<section id="warning" class="warning" aria-labelledby="warning-title" hidden><h2 id="warning-title">Before you continue</h2><p>This method may be unstable and unsafe. Steam runs in a temporary browser on the bot server, so you must trust the bot host with that sign-in session.</p><p>The server’s location may trigger Steam Guard warnings or cause sign-in to fail. Only approve a request you recognize.</p><p id="countdown" class="timer" role="status"></p><div class="actions"><button id="continue" type="button" disabled>Continue anyway</button><button id="back" class="secondary" type="button">Back to setup</button></div></section>' +
                '<div class="status"><p id="status" role="status">Checking for the extension...</p></div><a id="account" class="account" target="_blank" rel="noopener noreferrer" hidden></a><div class="actions"><button id="confirm" type="button" hidden>Link this Steam account</button><button id="cancel" class="quiet" type="button">Cancel sign-in</button></div><script>' + localScript + '</script>');
        }
        if (path === START + '/hosted-warning' || path === START + '/hosted-start') {
            await readJson(req, 256);
            if (path === START + '/hosted-warning') return json(res, 200, this.manager.prepareHostedLogin(key, browser));
            await this.manager.startHostedLogin(key, browser);
            return json(res, 200, { url: START + '/session?state=' + key });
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

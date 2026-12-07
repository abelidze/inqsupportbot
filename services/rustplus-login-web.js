import { createHash, randomBytes } from 'node:crypto';

const START = '/rust/login';
const routes = new Set([START, START + '/session', START + '/frame', START + '/status', START + '/click', START + '/cancel']);
const randomValue = /^[A-Za-z0-9_-]{43}$/;
const style = 'html{color-scheme:dark}body{font:1rem/1.5 Inter,system-ui,sans-serif;margin:3rem auto;padding:0 1rem;max-width:1000px;background:#17191d;color:#eee}h1{font-size:1.6rem}button{font:inherit;padding:.6rem 1rem;cursor:pointer}img{display:block;width:100%;height:auto;margin:1rem 0;border:1px solid #555}img[hidden]{display:none}p{max-width:48rem}#status{min-height:1.5rem}';
const script = `
const screen = document.getElementById('screen');
const status = document.getElementById('status');
const cancel = document.getElementById('cancel');
let stopped = false, busy = false, imageUrl, frameVersion = 0, actionVersion = 0;
async function request(action, body) {
    const response = await fetch('/rust/login/' + action + location.search, body === undefined
        ? { cache: 'no-store' }
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error('Sign-in ended. Return to Discord and run /rust login again.');
    return response;
}
async function poll() {
    const action = actionVersion;
    try {
        if (busy) return;
        const result = await (await request('status')).json();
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
            const response = await request('frame');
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
        if (action === actionVersion) {
            status.textContent = error.message;
            stopped = true;
        }
    } finally {
        if (stopped) { screen.hidden = true; cancel.hidden = true; }
        else setTimeout(poll, 1500);
    }
}
screen.addEventListener('click', async event => {
    if (stopped || busy || !frameVersion) return;
    busy = true;
    const version = frameVersion;
    frameVersion = 0;
    actionVersion++;
    screen.style.pointerEvents = 'none';
    status.textContent = 'Waiting for the sign-in page to update...';
    const bounds = screen.getBoundingClientRect();
    try {
        const result = await (await request('click', { x: Math.floor((event.clientX - bounds.left) * 1000 / bounds.width),
            y: Math.floor((event.clientY - bounds.top) * 800 / bounds.height), version })).json();
        if (!result.accepted) status.textContent = 'The sign-in page changed. Waiting for its current view...';
    } catch (error) { status.textContent = error.message; }
    finally { busy = false; }
});
cancel.addEventListener('click', async () => {
    stopped = true;
    screen.hidden = true;
    cancel.hidden = true;
    try { await request('cancel', {}); } catch {}
    status.textContent = 'Sign-in canceled. You can start again with /rust login.';
});
poll();
`;
const hash = value => createHash('sha256').update(value).digest('base64');

function page(res, status, title, description, content = '') {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${style}</style><main><h1>${title}</h1><p>${description}</p>${content}</main></html>`);
}

const retry = res => page(res, 400, 'Start a new Rust+ sign-in', 'Return to Discord and run /rust login again.');
function redirect(res, target) { res.writeHead(303, { Location: target }); res.end(); }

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
        res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'sha256-${hash(style)}'; script-src 'sha256-${hash(script)}'; img-src 'self' blob:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        void this.#route(url, req, res).catch(() => {
            if (!res.headersSent) retry(res);
            else res.end();
        });
        return true;
    }

    async #route(url, req, res) {
        const { pathname: path, searchParams: query } = url;
        if (req.url.length > 1024 || query.size !== 1) return retry(res);
        const start = path === START;
        const key = query.get(start ? 'ticket' : 'state');
        if (!randomValue.test(key ?? '')) return retry(res);
        const values = (req.headers.cookie || '').split(';').map(v => v.trim()).filter(v => v.startsWith(this.cookieName + '='));
        const value = values.length === 1 ? values[0].slice(this.cookieName.length + 1) : '';
        const browser = randomValue.test(value) ? value : null;
        const post = req.method === 'POST';
        const action = path === START + '/click' || path === START + '/cancel';
        if ((action && !post) || (!action && !start && req.method !== 'GET') || (start && !post && req.method !== 'GET')) {
            return page(res, 405, 'Unsupported request', 'Open the sign-in link from Discord.');
        }
        if (post) {
            const origin = req.headers.origin;
            const same = origin === this.origin || ((!origin || origin === 'null') && req.headers['sec-fetch-site'] === 'same-origin');
            if (!same || !browser) return retry(res);
        }
        if (start && !post) {
            const id = browser || randomBytes(32).toString('base64url');
            res.setHeader('Set-Cookie', `${this.cookieName}=${id}; Max-Age=600; Path=/; HttpOnly;${this.secure ? ' Secure;' : ''} SameSite=Lax`);
            return page(res, 200, 'Connect Rust+ to Discord',
                'This opens a temporary browser on the bot host. Read the Facepunch consent notice, then scan the Steam QR code with the Steam mobile app. The bot saves your Rust+ credential for your Discord user, reusable in guilds where you have bot access, and closes the temporary Steam browser session after sign-in.',
                '<form method="post"><button type="submit">Start Steam sign-in</button></form>');
        }
        if (!browser) return retry(res);
        if (start) {
            const { state } = await this.manager.startHostedLogin(key, browser);
            return redirect(res, START + '/session?state=' + state);
        }
        if (path === START + '/session') {
            await this.manager.loginStatus(key, browser);
            return page(res, 200, 'Sign in to Rust+',
                'Use the Steam mobile app to scan the QR code in the temporary browser below. Steam will ask you to approve a browser session on the bot host.',
                '<p id="status" role="status">Opening sign-in...</p><img id="screen" width="1000" height="800" alt="Live Facepunch consent and Steam QR sign-in. Click Login with Steam, then scan the QR code using Steam mobile." hidden><button id="cancel" type="button">Cancel sign-in</button><script>' + script + '</script>');
        }
        if (path === START + '/status') {
            const status = await this.manager.loginStatus(key, browser);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify(status));
        }
        if (path === START + '/frame') {
            const frame = await this.manager.loginFrame(key, browser);
            res.writeHead(frame ? 200 : 204, frame ? { 'Content-Type': 'image/png', 'X-RustPlus-Frame': String(frame.version) } : {});
            return res.end(frame?.image);
        }
        if (path === START + '/cancel') {
            await this.manager.cancelHostedLogin(key, browser);
        } else {
            if (!req.headers['content-type']?.startsWith('application/json')) return retry(res);
            let body = '';
            for await (const chunk of req) {
                body += chunk;
                if (body.length > 256) return retry(res);
            }
            const { x, y, version } = JSON.parse(body);
            const result = await this.manager.clickLogin(key, browser, x, y, version);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify(result));
        }
        res.writeHead(204);
        res.end();
    }
}

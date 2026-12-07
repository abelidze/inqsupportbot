import { isIP } from 'node:net';
import { RustPlusError } from './rustplus.js';
import itemCatalog from '../assets/rust-items/items.json' with { type: 'json' };

const MAX_ENTITY_ID = (1n << 64n) - 1n;
export const RUST_COMMANDS = new Set(['time', 'pop', 'online', 'upkeep', 'connect', 'timer', 'help']);
const ITEM_ICONS = new Set(itemCatalog.filter(([, , , icon = true]) => icon).map(([id]) => id));
export const ENTITY_TYPES = { switch: 1, alarm: 2, storage: 3 };

export function supportsDeviceAlerts(device) {
    return device?.kind === 'alarm' || device?.kind === 'storage';
}

export function validateAlertRoleIds(value) {
    if (!Array.isArray(value) || value.length > 25 || value.some(id => typeof id !== 'string' || !/^\d{17,20}$/.test(id))) {
        throw new RustPlusError('roles', 'Select up to 25 Discord roles for alerts.');
    }
    return [...new Set(value)];
}

export function parseGameAddress(value) {
    if (typeof value !== 'string') return null;
    const match = /^(\[[\da-f:.]+\]|[a-z\d.-]+):(\d{1,5})$/i.exec(value.trim().replace(/^connect +/i, ''));
    if (!match) return null;
    const host = match[1].toLowerCase();
    const port = Number(match[2]);
    if (port < 1 || port > 65535 || host.length > 253) return null;
    if (host.startsWith('[')) {
        if (isIP(host.slice(1, -1)) !== 6) return null;
    } else if (/^[\d.]+$/.test(host)) {
        if (isIP(host) !== 4) return null;
    } else if (!host.split('.').every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) {
        return null;
    }
    return `${host}:${port}`;
}

export function parseRustPlusAuthToken(authToken, expectedSteamId) {
    const invalid = () => new RustPlusError('login_required', 'Facepunch did not return a valid Rust+ sign-in. Start /rust login again.');
    if (typeof authToken !== 'string' || authToken.length > 8192 || !/^[A-Za-z0-9_+/=-]+\.[A-Za-z0-9_+/=-]+$/.test(authToken)) throw invalid();
    let claims;
    try {
        claims = JSON.parse(Buffer.from(authToken.split('.')[0], 'base64url').toString('utf8'));
    } catch {
        throw invalid();
    }
    // These claims are used for local checks. Facepunch validates the signature.
    const steamId = claims?.steamId;
    const expiresAt = Math.floor(Number(claims?.exp));
    if (typeof steamId !== 'string' || !/^\d{17}$/.test(steamId) || !Number.isSafeInteger(expiresAt) || expiresAt <= 0
        || (expectedSteamId !== undefined && steamId !== expectedSteamId)) throw invalid();
    if (expiresAt <= Date.now() / 1000) {
        throw new RustPlusError('login_required', 'Rust+ sign-in expired. Use /rust login again.');
    }
    return { authToken, expiresAt, steamId };
}

export function updateRustPlusDevice(device, changes, devices) {
    const name = (changes.name ?? device.name).trim();
    const alias = (changes.alias ?? device.alias).trim().toLowerCase();
    const action = changes.action ?? device.action;
    if (!name || name.length > 80) throw new RustPlusError('name', 'Use a device name between 1 and 80 characters.');
    if (alias && (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(alias) || RUST_COMMANDS.has(alias)
        || devices.some((other) => other.id !== device.id && other.alias === alias))) {
        throw new RustPlusError('alias', 'Choose a unique command name of up to 32 letters, digits, underscores or hyphens. Built-in names are reserved.');
    }
    if (action !== 'status' && (action !== 'toggle' || device.kind !== 'switch')) {
        throw new RustPlusError('action', 'Only a Smart Switch supports a toggle command.');
    }
    const favorite = changes.favorite ?? device.favorite ?? false;
    const notifications = changes.notifications ?? device.notifications;
    if (typeof favorite !== 'boolean' || typeof notifications !== 'boolean') {
        throw new RustPlusError('setup', 'Device preferences must be enabled or disabled.');
    }
    if (Object.hasOwn(changes, 'notifications') && !supportsDeviceAlerts(device)) {
        throw new RustPlusError('notifications', 'This device does not support alerts.');
    }
    const image = Object.hasOwn(changes, 'image') ? changes.image : device.image;
    let imageUrl = null;
    if (image) {
        try {
            const url = new URL(image);
            if (typeof image !== 'string' || image.length > 2048 || url.protocol !== 'https:' || url.username || url.password) throw new Error();
            imageUrl = url.href;
        } catch {
            throw new RustPlusError('image', 'Use an HTTPS image URL, or leave it blank for the default image.');
        }
    }
    let iconItemId = Object.hasOwn(changes, 'iconItemId') ? changes.iconItemId : device.iconItemId ?? null;
    if (iconItemId !== null && (!Number.isInteger(iconItemId) || !ITEM_ICONS.has(iconItemId))) {
        throw new RustPlusError('image', 'Choose an available Rust item icon from the icon picker.');
    }
    if (Object.hasOwn(changes, 'iconItemId') && iconItemId !== null) imageUrl = null;
    else if (Object.hasOwn(changes, 'image') && imageUrl) iconItemId = null;
    const roles = Object.hasOwn(changes, 'alertRoleIds') ? changes.alertRoleIds : device.alertRoleIds ?? null;
    const alertRoleIds = roles === null ? null : validateAlertRoleIds(roles);
    if (!supportsDeviceAlerts(device) && alertRoleIds !== null) {
        throw new RustPlusError('roles', 'Only devices that support alerts can have their own alert roles.');
    }
    return { ...device, name, alias, action, favorite, notifications, image: imageUrl, iconItemId, alertRoleIds };
}

export function parseEntityId(value) {
    if (typeof value === 'number' && !Number.isSafeInteger(value)) {
        return null;
    }
    const text = value?.toString();
    if (!/^\d{1,20}$/.test(text)) {
        return null;
    }
    const id = BigInt(text);
    return id > 0n && id <= MAX_ENTITY_ID ? id.toString() : null;
}

export function parsePairingNotification(data) {
    if (Array.isArray(data?.appData)) {
        const channel = data.appData.find((item) => item.key === 'channelId')?.value;
        if (channel !== 'pairing') return null;
        try {
            data = JSON.parse(data.appData.find((item) => item.key === 'body')?.value);
        } catch {
            return null;
        }
    }
    return data?.type === 'server' || data?.type === 'entity' ? data : null;
}

import { fileURLToPath } from 'node:url';
import Jimp from 'jimp';
import catalog from '../assets/rust-items/items.json' with { type: 'json' };

const itemsById = new Map(catalog.map(([id, name, description, icon = true], index) => [id, { name, description, icon: icon ? index : -1 }]));
const tileSize = 32;
const cellWidth = 190;
const cellHeight = 38;
const quantity = new Intl.NumberFormat('en-US');
let graphics;

function loadGraphics() {
    graphics ??= Promise.all([
        Jimp.read(fileURLToPath(new URL('../assets/rust-items/icons.png', import.meta.url))),
        Jimp.loadFont(Jimp.FONT_SANS_16_WHITE),
    ]);
    return graphics;
}

export function hasItemIcon(id) {
    return Number.isInteger(id) && (itemsById.get(id)?.icon ?? -1) >= 0;
}

export function searchItemIcons(query = '', page = 0) {
    const words = String(query).trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = [...itemsById].filter(([id, item]) => item.icon >= 0
        && words.every(word => `${item.name} ${id}`.toLowerCase().includes(word)));
    const pages = Math.max(1, Math.ceil(matches.length / 25));
    page = Number.isSafeInteger(page) ? Math.max(0, Math.min(page, pages - 1)) : 0;
    return { items: matches.slice(page * 25, (page + 1) * 25).map(([id, item]) => ({ id, name: item.name })),
        page, pages, total: matches.length };
}

function iconTile(atlas, id) {
    const index = itemsById.get(id).icon;
    const x = index * tileSize % atlas.bitmap.width;
    const y = Math.floor(index * tileSize / atlas.bitmap.width) * tileSize;
    return new Jimp(tileSize, tileSize, 0).blit(atlas, 0, 0, x, y, tileSize, tileSize);
}

export async function itemIconImage(id) {
    if (!hasItemIcon(id)) return null;
    const [atlas] = await loadGraphics();
    return iconTile(atlas, id).resize(64, 64, Jimp.RESIZE_BILINEAR).getBufferAsync(Jimp.MIME_PNG);
}

export async function itemIconPickerImage(items) {
    const visible = items.slice(0, 25);
    if (!visible.length) return null;
    const [atlas, font] = await loadGraphics();
    const columns = Math.min(visible.length, 5);
    const size = 88;
    const image = new Jimp(columns * size, Math.ceil(visible.length / columns) * size, 0x292b2fff);
    visible.forEach((item, index) => {
        const x = index % columns * size;
        const y = Math.floor(index / columns) * size;
        if (hasItemIcon(item.id)) image.blit(iconTile(atlas, item.id).resize(48, 48, Jimp.RESIZE_BILINEAR), x + 20, y + 4);
        const number = String(index + 1);
        image.print(font, x + (size - Jimp.measureText(font, number)) / 2, y + 56, number);
    });
    return image.getBufferAsync(Jimp.MIME_PNG);
}

function itemLabel(item) {
    const name = itemsById.get(item.itemId)?.name || `Item #${item.itemId}`;
    return item.itemIsBlueprint ? name + ' (Blueprint)' : name;
}

export function inventoryLines(items, describe = false) {
    return items.map((item) => {
        const line = `${itemLabel(item)} × ${quantity.format(item.quantity)}`;
        const description = describe && itemsById.get(item.itemId)?.description;
        return description ? line + ' — ' + description : line;
    });
}

// A local sprite sheet keeps the widget usable without a game install or an item API on the bot host.
export async function inventoryImage(items) {
    const [atlas, font] = await loadGraphics();
    const columns = Math.min(items.length, 2);
    const image = new Jimp(columns * cellWidth, Math.ceil(items.length / columns) * cellHeight, 0x292b2fff);
    const cell = new Jimp(cellWidth - 2, cellHeight - 2, 0x35373aff);
    items.forEach((item, i) => {
        const x = i % columns * cellWidth;
        const y = Math.floor(i / columns) * cellHeight;
        image.blit(cell, x, y);
        const index = itemsById.get(item.itemId)?.icon ?? -1;
        if (index === -1) {
            image.print(font, x + 13, y + 12, '?');
        } else {
            const sx = index * tileSize % atlas.bitmap.width;
            const sy = Math.floor(index * tileSize / atlas.bitmap.width) * tileSize;
            image.blit(atlas, x + 5, y + 4, sx, sy, tileSize, tileSize);
        }
        let name = itemLabel(item);
        const maxWidth = cellWidth - 52;
        if (Jimp.measureText(font, name) > maxWidth) {
            while (name && Jimp.measureText(font, name + '...') > maxWidth) name = name.slice(0, -1);
            name += '...';
        }
        image.print(font, x + 43, y, name);
        image.print(font, x + 43, y + 19, '× ' + quantity.format(item.quantity));
    });
    return image.getBufferAsync(Jimp.MIME_PNG);
}

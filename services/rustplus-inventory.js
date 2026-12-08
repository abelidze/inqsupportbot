import { fileURLToPath } from 'node:url';
import Jimp from 'jimp';
import catalog from '../assets/items.json' with { type: 'json' };

const itemsById = new Map(catalog.map(([id, name, description, icon = true], index) => [id, { name, description, icon: icon ? index : -1 }]));
const atlasColumns = 40;
const quantity = new Intl.NumberFormat('en-US');
let graphicsPromise;

function loadGraphics() {
    graphicsPromise ??= Promise.all([
        Jimp.read(fileURLToPath(new URL('../assets/icons.png', import.meta.url))),
        Jimp.loadFont(Jimp.FONT_SANS_32_WHITE),
    ]).then(([atlas, font]) => ({ atlas, font, tileSize: atlas.bitmap.width / atlasColumns }));
    return graphicsPromise;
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

function iconTile({ atlas, tileSize }, id) {
    const index = itemsById.get(id)?.icon ?? -1;
    if (index < 0) return null;
    const x = index % atlasColumns * tileSize;
    const y = Math.floor(index / atlasColumns) * tileSize;
    const tile = new Jimp(tileSize, tileSize, 0);
    // Copy RGBA pixels as-is so translucent edges work on every Discord theme.
    const rowBytes = tileSize * 4;
    for (let row = 0; row < tileSize; row++) {
        const start = atlas.getPixelIndex(x, y + row);
        atlas.bitmap.data.copy(tile.bitmap.data, row * rowBytes, start, start + rowBytes);
    }
    return tile;
}

export async function itemIconImage(id) {
    if (!hasItemIcon(id)) return null;
    const graphics = await loadGraphics();
    return iconTile(graphics, id).getBufferAsync(Jimp.MIME_PNG);
}

export async function itemIconPickerImage(items) {
    const visible = items.slice(0, 25);
    if (!visible.length) return null;
    const graphics = await loadGraphics();
    const { font, tileSize } = graphics;
    const columns = Math.min(visible.length, 5);
    const cellWidth = tileSize + 32;
    const cellHeight = tileSize + 46;
    const image = new Jimp(columns * cellWidth, Math.ceil(visible.length / columns) * cellHeight, 0x292b2fff);
    visible.forEach((item, index) => {
        const x = index % columns * cellWidth;
        const y = Math.floor(index / columns) * cellHeight;
        const icon = iconTile(graphics, item.id);
        if (icon) image.composite(icon, x + 16, y + 4);
        const number = String(index + 1);
        image.print(font, x + (cellWidth - Jimp.measureText(font, number)) / 2, y + tileSize + 4, number);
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
    if (!items.length) return null;
    const graphics = await loadGraphics();
    const { tileSize, font } = graphics;
    const cellWidth = tileSize + 320;
    const cellHeight = tileSize + 8;
    const textLeft = tileSize + 14;
    const columns = Math.min(items.length, 2);
    const image = new Jimp(columns * cellWidth, Math.ceil(items.length / columns) * cellHeight, 0x292b2fff);
    const cell = new Jimp(cellWidth - 2, cellHeight - 2, 0x35373aff);
    items.forEach((item, i) => {
        const x = i % columns * cellWidth;
        const y = Math.floor(i / columns) * cellHeight;
        image.blit(cell, x, y);
        const icon = iconTile(graphics, item.itemId);
        if (icon) image.composite(icon, x + 4, y + 4);
        else image.print(font, x + 4 + (tileSize - Jimp.measureText(font, '?')) / 2, y + (cellHeight - font.common.lineHeight) / 2, '?');
        let name = itemLabel(item);
        const maxWidth = cellWidth - textLeft - 8;
        if (Jimp.measureText(font, name) > maxWidth) {
            while (name && Jimp.measureText(font, name + '...') > maxWidth) name = name.slice(0, -1);
            name += '...';
        }
        image.print(font, x + textLeft, y + 2, name);
        image.print(font, x + textLeft, y + 42, '× ' + quantity.format(item.quantity));
    });
    return image.getBufferAsync(Jimp.MIME_PNG);
}

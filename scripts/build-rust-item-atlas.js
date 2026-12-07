// Usage: node scripts/build-rust-item-atlas.js "<Rust installation>/Bundles/items"
// The game ships its item definitions and artwork together. Keep their order in sync with the atlas.
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Jimp from 'jimp';

const source = process.argv[2];
if (!source) throw new Error('Supply the Rust Bundles/items directory.');
const directory = fileURLToPath(new URL('../assets/rust-items/', import.meta.url));
const files = await readdir(source);
const definitions = [];
for (const file of files.filter((name) => name.endsWith('.json')).sort()) {
    const item = JSON.parse(await readFile(path.join(source, file), 'utf8'));
    const description = (item.Description || '').replace(/\s+/gu, ' ').trim();
    const summary = description.length > 145 ? description.slice(0, 142).replace(/\s+\S*$/u, '') + '…' : description;
    definitions.push({ id: item.itemid, name: item.Name, description: summary, icon: item.shortname + '.png' });
}
const tileSize = 32;
const columns = 40;
const atlas = new Jimp(columns * tileSize, Math.ceil(definitions.length / columns) * tileSize, 0);
const catalog = [];
for (const [i, item] of definitions.entries()) {
    const hasIcon = files.includes(item.icon);
    if (hasIcon) {
        const icon = await Jimp.read(path.join(source, item.icon));
        icon.contain(tileSize, tileSize, Jimp.RESIZE_BILINEAR);
        atlas.blit(icon, (i % columns) * tileSize, Math.floor(i / columns) * tileSize);
    }
    const entry = [item.id, item.name, item.description];
    if (!hasIcon) entry.push(false);
    catalog.push(JSON.stringify(entry));
}
await mkdir(directory, { recursive: true });
await atlas.deflateLevel(9).writeAsync(path.join(directory, 'icons.png'));
await writeFile(path.join(directory, 'items.json'), '[\n' + catalog.join(',\n') + '\n]\n');

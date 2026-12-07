// Rust+ exposes the seed and size for procedural maps, but custom map names
// cannot identify a RustMaps map. Never link those to an unrelated vanilla map.
export function rustMapsUrl(info) {
    if (typeof info?.map !== 'string' || info.map.trim().toLowerCase() !== 'procedural map') return null;
    const { seed, mapSize } = info;
    if (!Number.isInteger(seed) || seed <= 0 || seed > 0xffffffff
        || !Number.isInteger(mapSize) || mapSize < 1000 || mapSize > 6000) return null;
    return `https://rustmaps.com/map/${mapSize}_${seed}`;
}

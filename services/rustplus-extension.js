import { readFile } from 'node:fs/promises';
import { buffer } from 'node:stream/consumers';
import yazl from 'yazl';

const directory = new URL('../extensions/rustplus-login/', import.meta.url);
const files = ['manifest.json', 'config.json', 'worker.js', 'bridge.js', 'companion.js', 'complete.html', 'complete.js',
    '_locales/en/messages.json', '_locales/ru/messages.json'];

export async function extensionArchive(origin) {
    const url = new URL(origin);
    const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((!local && url.protocol !== 'https:') || url.origin !== origin) throw new Error('Invalid bot origin.');
    const archive = new yazl.ZipFile();
    const output = buffer(archive.outputStream);
    archive.on('error', error => archive.outputStream.destroy(error));
    try {
        for (const name of files) {
            let contents = await readFile(new URL(name, directory));
            if (name === 'config.json') contents = Buffer.from(JSON.stringify({ botOrigin: origin }, null, 2));
            if (name === 'manifest.json') {
                const manifest = JSON.parse(contents);
                // Chrome match patterns omit ports. The worker also checks the exact origin.
                const match = url.protocol + '//' + url.hostname + '/*';
                manifest.host_permissions = ['https://companion-rust.facepunch.com/*', match];
                for (const script of manifest.content_scripts ?? []) {
                    if (script.js.includes('bridge.js')) script.matches = [match.replace('/*', '/rust/login/*')];
                }
                contents = Buffer.from(JSON.stringify(manifest, null, 2));
            }
            archive.addBuffer(contents, name);
        }
        archive.end();
    } catch (error) {
        archive.outputStream.destroy(error);
    }
    return output;
}

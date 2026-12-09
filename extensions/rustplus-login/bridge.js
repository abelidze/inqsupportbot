(() => {
    if (window !== window.top) return;
    const send = message => window.postMessage(message, location.origin);
    window.addEventListener('message', async event => {
        if (event.source !== window || event.origin !== location.origin) return;
        const message = event.data;
        if (!['inq-rustplus:hello', 'inq-rustplus:start', 'inq-rustplus:cancel', 'inq-rustplus:settings'].includes(message?.type)) return;
        try {
            const response = await chrome.runtime.sendMessage(message);
            if (response?.ready) send({ type: 'inq-rustplus:ready', started: Boolean(response.started) });
            else if (response?.started) send({ type: 'inq-rustplus:started' });
            if (response?.error) send({ type: 'inq-rustplus:error', message: response.error });
        } catch {
            if (message.type !== 'inq-rustplus:hello') {
                send({ type: 'inq-rustplus:error', message: 'Reload this page to reconnect the sign-in extension.' });
            }
        }
    });
    chrome.runtime.onMessage.addListener(message => {
        if (message?.type === 'inq-rustplus:error') send(message);
    });
})();

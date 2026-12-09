(() => {
    if (window !== window.top) return;
    if (location.pathname === '/login-failed'
        || location.pathname === '/app' && [...document.querySelectorAll('h1, h2')].some(node => /^Login Failed$/i.test(node.textContent.trim()))) {
        chrome.runtime.sendMessage({ type: 'inq-rustplus:failed' }).catch(() => {});
    }
})();

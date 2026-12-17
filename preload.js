// Privileged app code runs only in Electron's isolated preload context.
window.addEventListener('DOMContentLoaded', () => require('./renderer.js'));

// ============================================================
// electron/main.js — Envoltorio de escritorio para Local Photos.
//
// Qué hace:
//   1. Arranca el servidor Express existente (server.js) DENTRO de este
//      mismo proceso de Electron (no abre ninguna consola negra).
//   2. Espera a que el servidor responda en http://localhost:PORT.
//   3. Abre una ventana de aplicación limpia (sin barra de navegador)
//      que muestra la interfaz web tal cual — se ve como una app, con la
//      misma estética "estilo navegador" de la app actual.
//
// Empaquetado con electron-builder -> instalador .exe para cualquier PC.
// Ver HANDOFF_CLAUDE.md para los pasos y los cambios de código requeridos.
// ============================================================

const { app, BrowserWindow, shell } = require('electron');
const path = require('path');
const http = require('http');

// Puerto interno. Si querés evitar choques con otra cosa en 8080, cambialo acá
// y en el resto será transparente (la ventana usa este mismo valor).
const PORT = process.env.LP_PORT || 8080;
process.env.PORT = PORT;

// Una sola instancia: si el usuario abre el .exe dos veces, enfocamos la
// ventana existente en vez de levantar un segundo servidor sobre el mismo puerto.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
} else {
    let mainWindow = null;

    app.on('second-instance', () => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        }
    });

    // Arranca el servidor Express en este proceso. server.js hace app.listen(PORT).
    // (En el paquete, __dirname de server.js apunta dentro de app.asar; Electron
    //  parcha fs para poder LEER de ahí, así que servir la UI estática funciona.
    //  OJO: escribir db.json NO puede ir dentro del asar — ver HANDOFF_CLAUDE.md,
    //  hay que mover db.json a app.getPath('userData').)
    let serverReady = null;
    let activePort = PORT;

    function startServer() {
        try {
            const srv = require(path.join(__dirname, '..', 'server.js'));
            serverModule = srv;
            serverReady = srv && srv.serverReady ? srv.serverReady : Promise.resolve({ port: PORT });
        } catch (e) {
            console.error('No se pudo iniciar el servidor interno:', e);
            serverReady = Promise.reject(e);
        }
        return serverReady;
    }

    // Poll hasta que /api/health confirme que el servidor que responde es Local Photos.
    function waitForServer(port, timeoutMs = 20000) {
        const start = Date.now();
        const healthUrl = `http://127.0.0.1:${port}/api/health`;
        return new Promise((resolve, reject) => {
            (function ping() {
                const req = http.get(healthUrl, res => {
                    let body = '';
                    res.on('data', chunk => { body += chunk; });
                    res.on('end', () => {
                        try {
                            const data = JSON.parse(body);
                            if (res.statusCode === 200 && data && data.app === 'local-photos') {
                                return resolve();
                            }
                        } catch (e) { /* reintentar */ }
                        if (Date.now() - start > timeoutMs) return reject(new Error('health mismatch'));
                        setTimeout(ping, 300);
                    });
                });
                req.on('error', () => {
                    if (Date.now() - start > timeoutMs) return reject(new Error('timeout'));
                    setTimeout(ping, 300);
                });
                req.setTimeout(1500, () => { req.destroy(); });
            })();
        });
    }

    function createWindow() {
        mainWindow = new BrowserWindow({
            width: 1400,
            height: 900,
            minWidth: 900,
            minHeight: 600,
            backgroundColor: '#ffffff',
            autoHideMenuBar: true,       // sin barra de menú (File/Edit/…): se ve como app, no como navegador
            icon: path.join(__dirname, 'icon.png'), // ver HANDOFF: icono 256x256 (o .ico en build)
            title: 'Local Photos',
            show: false,
            webPreferences: {
                contextIsolation: true,
                nodeIntegration: false   // la UI es una web normal; no necesita Node en el render
            }
        });

        mainWindow.once('ready-to-show', () => mainWindow.show());

        // Los enlaces externos (p. ej. tiles/atribución de OpenStreetMap) se abren en
        // el navegador del sistema, no dentro de la app.
        mainWindow.webContents.setWindowOpenHandler(({ url }) => {
            shell.openExternal(url);
            return { action: 'deny' };
        });

        Promise.resolve(serverReady)
            .then(info => {
                activePort = (info && info.port) ? info.port : PORT;
                return waitForServer(activePort);
            })
            .then(() => mainWindow.loadURL(`http://127.0.0.1:${activePort}`))
            .catch(() => mainWindow.loadURL('data:text/html,<h2 style="font-family:sans-serif;padding:40px">No se pudo iniciar Local Photos. Cerrá y volvé a abrir la aplicación.</h2>'));
    }

    let quitFlushed = false;
    let serverModule = null;
    app.on('before-quit', (e) => {
        if (quitFlushed) return;
        quitFlushed = true;
        try {
            if (serverModule && serverModule.faceEngine && typeof serverModule.faceEngine.shutdown === 'function') {
                serverModule.faceEngine.shutdown();
            }
        } catch (err) {}
        try {
            const db = require(path.join(__dirname, '..', 'database.js'));
            if (db && typeof db.saveAll === 'function') {
                e.preventDefault();
                Promise.resolve(db.saveAll())
                    .catch(() => {})
                    .finally(() => app.quit());
            }
        } catch (err) { /* salir igual si database aún no cargó */ }
    });

    app.whenReady().then(() => {
        startServer();
        createWindow();
        app.on('activate', () => {
            if (BrowserWindow.getAllWindows().length === 0) createWindow();
        });
    });

    app.on('window-all-closed', () => {
        // En Windows/Linux, cerrar la ventana cierra la app (y con ella el servidor).
        if (process.platform !== 'darwin') app.quit();
    });
}

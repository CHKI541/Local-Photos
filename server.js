const express = require('express');
const path = require('path');
const fs = require('fs');
const https = require('https');
const sharp = require('sharp');
sharp.cache(false); // evita bloqueos EBUSY/EPERM en Windows y reduce uso de RAM
sharp.concurrency(2); // evita que ráfagas de miniaturas saturen todos los núcleos de CPU
const archiver = require('archiver');
const { spawn, execFile } = require('child_process');

let APP_VERSION = '2.4.4';
try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    if (pkg && pkg.version) APP_VERSION = pkg.version;
} catch (e) {}

let FFMPEG_BIN = 'ffmpeg';
try {
    const ffmpegStatic = require('ffmpeg-static');
    if (ffmpegStatic && typeof ffmpegStatic === 'string') {
        FFMPEG_BIN = ffmpegStatic.replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);
    }
} catch (e) {
    // fallback al ejecutable en PATH si no estuviera el paquete
}

const db = require('./database');
const scanner = require('./scanner');
const mediaActions = require('./mediaActions');
const faceClustering = require('./faceClustering');
const { createFaceEngine } = require('./faceEngine');
const { CACHE_DIR, TRASH_DIR, THUMBNAIL_SIZES, thumbnailCachePath, faceCachePath, isPathUnderFolder } = require('./paths');
const { mimeFor } = require('./mediaTypes');
const { displayDimensions } = require('./exifUtils');
const { mapWithConcurrency } = require('./concurrency');

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 8080;

[CACHE_DIR, TRASH_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// --- Seguridad ---
// El servidor original usaba cors() abierto a cualquier origen. Como este servidor
// puede leer y listar todas tus fotos, y además puede lanzar aplicaciones del sistema
// (abrir fotos con la app por defecto), eso significaba que CUALQUIER página web que
// visitaras mientras la app estuviera corriendo podía hacerle peticiones desde el
// navegador (un patrón de ataque conocido contra servidores locales). Como el propio
// frontend se sirve desde este mismo servidor, no hace falta CORS para que la app
// funcione: las peticiones de la app a sí misma siempre son "mismo origen". Este
// middleware sencillamente rechaza peticiones que cambian datos (todo menos GET/HEAD)
// si vienen con un header Origin que no coincide con este servidor.
function originGuard(req, res, next) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const origin = req.headers.origin;
    if (!origin) return next();
    try {
        if (new URL(origin).host === req.headers.host) return next();
    } catch (e) {
        // Origin mal formado: lo tratamos igual que un origen no permitido
    }
    return res.status(403).json({ error: 'Origen no permitido' });
}

app.use(originGuard);
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Streaming con soporte de Range (necesario para poder reproducir y buscar dentro
// de videos; sin esto el navegador tiene que descargar el archivo entero antes de
// poder reproducirlo, y no puede saltar a un punto concreto).
function streamFile(req, res, filePath, extraHeaders = {}) {
    try {
        const stat = fs.statSync(filePath);
        const contentType = mimeFor(path.extname(filePath));
        Object.entries(extraHeaders).forEach(([k, v]) => res.setHeader(k, v));
        res.setHeader('Content-Type', contentType);
        res.setHeader('Accept-Ranges', 'bytes');

        const range = req.headers.range;
        let stream;
        if (range) {
            const match = /bytes=(\d*)-(\d*)/.exec(range);
            let start = match && match[1] !== '' ? parseInt(match[1], 10) : 0;
            let end = match && match[2] !== '' ? parseInt(match[2], 10) : stat.size - 1;
            if (Number.isNaN(start) || start < 0) start = 0;
            if (Number.isNaN(end) || end >= stat.size) end = stat.size - 1;
            if (start > end || start >= stat.size) {
                res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
                return;
            }
            res.status(206);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
            res.setHeader('Content-Length', end - start + 1);
            stream = fs.createReadStream(filePath, { start, end });
        } else {
            res.setHeader('Content-Length', stat.size);
            stream = fs.createReadStream(filePath);
        }

        stream.on('error', (err) => {
            console.error('Error en stream de archivo:', filePath, err.message);
            if (!res.headersSent) res.status(500).end('Error al leer archivo');
            else res.end();
        });
        res.on('close', () => {
            if (!stream.destroyed) stream.destroy();
        });
        stream.pipe(res);
    } catch (e) {
        if (!res.headersSent) {
            console.error('Error enviando archivo:', filePath, e.message);
            res.status(500).send('Error al enviar archivo');
        }
    }
}

// ============================== Salud / Config / Escaneo ==============================

app.get('/api/health', (req, res) => {
    res.json({ ok: true, app: 'local-photos', version: APP_VERSION });
});

app.get('/api/config', (req, res) => {
    res.json({ ...db.config, version: APP_VERSION });
});

app.post('/api/config', async (req, res) => {
    const { folders, clusterThreshold, faceRecognitionEnabled, faceScanMode, trashRetentionDays, showHebrewDate, sortByHebrewDate, memoriesHebrewDate, scanOnStartup } = req.body || {};
    const patch = {};
    if (folders !== undefined) {
        if (!Array.isArray(folders)) return res.status(400).json({ error: 'folders debe ser un array' });
        patch.folders = folders.map(f => path.normalize(String(f).trim())).filter(f => f.length > 0);
    }
    if (clusterThreshold !== undefined) patch.clusterThreshold = clusterThreshold;
    if (faceRecognitionEnabled !== undefined) patch.faceRecognitionEnabled = faceRecognitionEnabled;
    if (faceScanMode !== undefined) patch.faceScanMode = faceScanMode;
    if (trashRetentionDays !== undefined) patch.trashRetentionDays = trashRetentionDays;
    if (showHebrewDate !== undefined) patch.showHebrewDate = showHebrewDate;
    if (sortByHebrewDate !== undefined) patch.sortByHebrewDate = sortByHebrewDate;
    if (memoriesHebrewDate !== undefined) patch.memoriesHebrewDate = memoriesHebrewDate;
    if (scanOnStartup !== undefined) patch.scanOnStartup = scanOnStartup;
    await db.saveConfig(patch);
    faceEngine.applyConfig();
    res.json({ success: true, config: { ...db.config, version: APP_VERSION } });
});

app.post('/api/browse-folder', async (req, res) => {
    // 1) Si corre dentro de Electron, usar el diálogo nativo (más rápido, siempre al frente y multiplataforma).
    if (process.versions && process.versions.electron) {
        try {
            const { dialog, BrowserWindow } = require('electron');
            const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0] || undefined;
            const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
            return res.json({ folderPath: result.canceled ? '' : (result.filePaths[0] || '') });
        } catch (err) {
            console.error('[server] Error al abrir diálogo de Electron:', err.message);
            return res.status(500).json({ error: 'No se pudo abrir el explorador' });
        }
    }

    // 2) Fallback cuando corre fuera de Electron (node server.js).
    if (process.platform === 'win32') {
        // IMPORTANTE: se fuerza la salida de PowerShell a UTF-8 antes de escribir la ruta.
        // Sin esto, PowerShell emite en la página de códigos de la consola (no UTF-8) y las
        // rutas con caracteres no-ASCII (hebreo, árabe, tildes, etc.) llegaban a Node como
        // signos de pregunta "?". Además se usa un Form TopMost como dueño para que el
        // diálogo no quede escondido detrás del navegador.
        const psScript = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $top = New-Object System.Windows.Forms.Form; $top.TopMost = $true; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.ShowNewFolderButton = $true; if ($f.ShowDialog($top) -eq "OK") { [Console]::Out.Write($f.SelectedPath) }; $top.Dispose()';
        return execFile('powershell.exe', ['-NoProfile', '-Sta', '-Command', psScript], { encoding: 'utf8', windowsHide: true }, (error, stdout) => {
            if (error) {
                console.error('[server] Error al abrir el explorador de carpetas:', error.message);
                return res.status(500).json({ error: 'No se pudo abrir el explorador' });
            }
            res.json({ folderPath: (stdout || '').trim() });
        });
    }

    if (process.platform === 'darwin') {
        return execFile('osascript', ['-e', 'POSIX path of (choose folder)'], { encoding: 'utf8' }, (error, stdout) => {
            if (error) {
                // Cancelar devuelve código != 0 en osascript
                if (error.message && error.message.includes('-128')) return res.json({ folderPath: '' });
                console.error('[server] Error al abrir selector macOS:', error.message);
                return res.status(500).json({ error: 'No se pudo abrir el explorador' });
            }
            res.json({ folderPath: (stdout || '').trim() });
        });
    }

    // Linux: intentar zenity y luego kdialog
    execFile('zenity', ['--file-selection', '--directory'], { encoding: 'utf8' }, (err, stdout) => {
        if (!err) return res.json({ folderPath: (stdout || '').trim() });
        if (err.code !== 'ENOENT') return res.json({ folderPath: '' }); // usuario canceló
        execFile('kdialog', ['--getexistingdirectory'], { encoding: 'utf8' }, (err2, stdout2) => {
            if (!err2) return res.json({ folderPath: (stdout2 || '').trim() });
            if (err2.code !== 'ENOENT') return res.json({ folderPath: '' });
            res.status(500).json({ error: 'No se pudo abrir el explorador' });
        });
    });
});

app.get('/api/scan/status', (req, res) => {
    res.json({
        scanning: scanner.getIsScanning(),
        totalPhotos: db.photos.filter(p => !p.trashedAt).length,
        details: scanner.getScanState()
    });
});

app.post('/api/scan/start', (req, res) => {
    if (scanner.getIsScanning()) return res.json({ status: 'already_scanning' });
    scanner.startScan()
        .then(() => console.log('[server] Escaneo completado'))
        .catch(err => console.error('[server] Error en escaneo:', err))
        .finally(() => faceEngine.wake());
    res.json({ status: 'started' });
});

// ============================== Fotos ==============================

let activeSortedCacheRev = -1;
let activeSortedCacheList = [];
let foldersSummaryCacheRev = -1;
let foldersSummaryCacheList = [];

function getActivePhotosSorted() {
    const rev = db.getPhotosRevision();
    if (rev !== activeSortedCacheRev) {
        activeSortedCacheList = db.photos
            .filter(p => !p.trashedAt)
            .map(p => ({ p, t: new Date(p.dateTaken).getTime() || 0 }))
            .sort((a, b) => b.t - a.t)
            .map(x => x.p);
        activeSortedCacheRev = rev;
    }
    return activeSortedCacheList;
}

app.get('/api/folders-summary', (req, res) => {
    const rev = db.getPhotosRevision();
    if (rev !== foldersSummaryCacheRev) {
        const sorted = getActivePhotosSorted();
        const folderMap = new Map();
        for (let i = 0; i < sorted.length; i++) {
            const p = sorted[i];
            const sepIdx = Math.max(p.path.lastIndexOf('/'), p.path.lastIndexOf('\\'));
            const folder = sepIdx > 0 ? p.path.substring(0, sepIdx) : (sepIdx === 0 ? '/' : p.path);
            let entry = folderMap.get(folder);
            if (!entry) {
                entry = { path: folder, count: 0, coverId: p.id };
                folderMap.set(folder, entry);
            }
            entry.count++;
        }
        foldersSummaryCacheList = Array.from(folderMap.values()).sort((a, b) => b.count - a.count);
        foldersSummaryCacheRev = rev;
    }
    res.json(foldersSummaryCacheList);
});

app.get('/api/photos', (req, res) => {
    const { folder, personId, search, view, albumId, hasGps } = req.query;
    const isTrash = view === 'trash';
    let list = isTrash ? db.photos.filter(p => p.trashedAt) : getActivePhotosSorted();
    const alreadySortedActive = !isTrash;

    if (!isTrash) {
        if (view === 'favorites') list = list.filter(p => p.favorite);
        else if (view === 'videos') list = list.filter(p => p.isVideo);
    }

    if (hasGps === '1' || hasGps === 'true') {
        list = list.filter(p =>
            typeof p.latitude === 'number' && typeof p.longitude === 'number' &&
            (p.latitude !== 0 || p.longitude !== 0)
        );
    }

    if (albumId) {
        const album = db.getAlbum(albumId);
        const idSet = new Set(album ? album.photoIds : []);
        list = list.filter(p => idSet.has(p.id));
    }

    if (folder) list = list.filter(p => isPathUnderFolder(p.path, folder));

    if (personId) {
        const ids = new Set(db.faces.filter(f => f.clusterId === personId).map(f => f.photoId));
        list = list.filter(p => ids.has(p.id));
    }

    if (search) {
        const q = search.toLowerCase();
        const byPerson = new Set();
        for (const f of db.faces) {
            const name = f.name || (f.clusterId ? db.getClusterName(f.clusterId) : null);
            if (name && name !== 'Sin nombre' && name.toLowerCase().includes(q)) {
                byPerson.add(f.photoId);
            }
        }
        list = list.filter(p => p.filename.toLowerCase().includes(q) || p.path.toLowerCase().includes(q) || byPerson.has(p.id));
    }

    // Ordenar por fecha (más nuevo primero). Para la vista activa normal se reutiliza el
    // listado ya ordenado y cacheado por revisión de BD; en papelera se ordena por trashedAt.
    const sortKey = view === 'trash' ? 'trashedAt' : 'dateTaken';
    if (!alreadySortedActive) {
        list = list
            .map(p => ({ p, t: new Date(p[sortKey]).getTime() || 0 }))
            .sort((a, b) => b.t - a.t)
            .map(x => x.p);
    }

    res.json(list);
});

app.get('/api/storage', async (req, res) => {
    const active = db.photos.filter(p => !p.trashedAt);
    const trashed = db.photos.filter(p => p.trashedAt);

    let disk = null;
    const firstFolder = db.config.folders[0];
    try {
        if (firstFolder && typeof fs.promises.statfs === 'function') {
            const info = await fs.promises.statfs(firstFolder);
            disk = { totalBytes: info.blocks * info.bsize, freeBytes: info.bfree * info.bsize };
        }
    } catch (e) {
        disk = null; // fs.statfs no disponible en este Node/SO, o la carpeta no existe todavía
    }

    res.json({
        totalPhotos: active.length,
        totalVideos: active.filter(p => p.isVideo).length,
        totalBytes: active.reduce((sum, p) => sum + (p.size || 0), 0),
        trashCount: trashed.length,
        trashBytes: trashed.reduce((sum, p) => sum + (p.size || 0), 0),
        disk,
        folders: db.config.folders.map(f => ({ path: f, exists: fs.existsSync(f) }))
    });
});

app.get('/api/photo/:id', (req, res) => {
    const photo = db.getPhotoById(req.params.id);
    if (!photo || !fs.existsSync(photo.path)) return res.status(404).json({ error: 'Foto no encontrada' });
    streamFile(req, res, photo.path);
});

app.post('/api/photo/:id/open', (req, res) => {
    const photo = db.getPhotoById(req.params.id);
    if (!photo || !fs.existsSync(photo.path)) return res.status(404).json({ error: 'Foto no encontrada' });

    let command, args;
    if (process.platform === 'win32') { command = 'explorer.exe'; args = [photo.path]; }
    else if (process.platform === 'darwin') { command = 'open'; args = [photo.path]; }
    else { command = 'xdg-open'; args = [photo.path]; }

    try {
        const child = spawn(command, args, { detached: true, stdio: 'ignore' });
        // Importante: sin este listener, si el comando no existe en el sistema
        // (por ejemplo, esta app corriendo en un SO sin xdg-open configurado), el
        // evento 'error' del proceso hijo queda sin manejar y Node lo trata como una
        // excepción no capturada que TUMBA TODO EL SERVIDOR, no solo esta petición.
        child.on('error', (err) => {
            console.error('No se pudo abrir el archivo con la aplicación del sistema:', err.message);
        });
        child.unref();
        res.json({ success: true });
    } catch (e) {
        console.error('Error al abrir archivo:', e.message);
        res.status(500).json({ error: 'No se pudo abrir el archivo' });
    }
});

// ============================== Miniaturas ==============================

const thumbInProgress = new Map();
const MAX_CONCURRENT_THUMBS = 4;
let activeThumbTasks = 0;
const thumbWaitQueue = [];

function runThumbTask(fn) {
    return new Promise((resolve, reject) => {
        const execute = () => {
            activeThumbTasks++;
            Promise.resolve()
                .then(fn)
                .then(resolve, reject)
                .finally(() => {
                    activeThumbTasks--;
                    const next = thumbWaitQueue.shift();
                    if (next) next();
                });
        };
        if (activeThumbTasks < MAX_CONCURRENT_THUMBS) execute();
        else thumbWaitQueue.push(execute);
    });
}

async function fileExistsAsync(filePath) {
    try {
        await fs.promises.access(filePath, fs.constants.R_OK);
        return true;
    } catch (e) {
        return false;
    }
}

async function generateThumbnail(photo, size) {
    const cachePath = thumbnailCachePath(photo.id, size);
    // .rotate() sin argumentos = auto-orientar según la etiqueta EXIF. Sin esto, las
    // fotos verticales de celular salen giradas 90° en la miniatura.
    const img = sharp(photo.path, { failOn: 'none' }).rotate();
    const metadata = await img.metadata();

    if (!photo.width || !photo.height) {
        const dims = displayDimensions(metadata.width, metadata.height, metadata.orientation);
        db.updatePhotoDimensions(photo.id, dims.width, dims.height);
    }

    await img
        .resize(size, size, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: size > 400 ? 85 : 80 })
        .toFile(cachePath);
    return cachePath;
}

async function generateVideoThumbnail(photo, size = 400) {
    const key = `video_${photo.id}`;
    if (thumbInProgress.has(key)) {
        try { await thumbInProgress.get(key); } catch (e) {}
        const cp = thumbnailCachePath(photo.id, size);
        return fs.existsSync(cp) ? cp : null;
    }

    const extractFrameWithFfmpeg = (seekSec, tmpFramePath) => new Promise((resolve, reject) => {
        execFile(
            FFMPEG_BIN,
            ['-ss', seekSec, '-i', photo.path, '-vframes', '1', '-q:v', '2', tmpFramePath, '-y'],
            { windowsHide: true, timeout: 20000 },
            (err, _stdout, stderr) => {
                if (!photo.duration && stderr) {
                    const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
                    if (m) {
                        const seconds = parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
                        if (Number.isFinite(seconds) && seconds > 0) db.setPhotoDuration(photo.id, seconds);
                    }
                }
                if (err) reject(err);
                else resolve();
            }
        );
    });

    const saveFrameThumbs = async (tmpFramePath) => {
        if (!photo.width || !photo.height) {
            try {
                const meta = await sharp(tmpFramePath, { failOn: 'none' }).metadata();
                if (meta.width && meta.height) db.updatePhotoDimensions(photo.id, meta.width, meta.height);
            } catch (e) {}
        }
        await Promise.all(THUMBNAIL_SIZES.map(sz =>
            sharp(tmpFramePath, { failOn: 'none' })
                .resize(sz, sz, { fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 82 })
                .toFile(thumbnailCachePath(photo.id, sz))
        ));
        db.setVideoThumbGenerated(photo.id, true);
        try { fs.unlinkSync(tmpFramePath); } catch (e) {}
        return thumbnailCachePath(photo.id, size);
    };

    const promise = (async () => {
        const tmpFramePath = path.join(CACHE_DIR, `tmp_vidframe_${photo.id}_${Date.now()}.jpg`);
        try {
            const seekSec = (photo.duration && photo.duration > 1.5) ? '00:00:01' : '00:00:00';
            await extractFrameWithFfmpeg(seekSec, tmpFramePath);
            if (fs.existsSync(tmpFramePath)) return await saveFrameThumbs(tmpFramePath);
        } catch (e1) {
            try {
                await extractFrameWithFfmpeg('00:00:00', tmpFramePath);
                if (fs.existsSync(tmpFramePath)) return await saveFrameThumbs(tmpFramePath);
            } catch (e2) {
                console.warn(`[server] No se pudo generar miniatura para el video ${photo.filename}:`, e2.message);
            }
        }
        try { if (fs.existsSync(tmpFramePath)) fs.unlinkSync(tmpFramePath); } catch (e) {}
        return null;
    })();

    thumbInProgress.set(key, promise);
    try {
        return await promise;
    } finally {
        thumbInProgress.delete(key);
    }
}

app.get('/api/thumbnail', async (req, res) => {
    const { id } = req.query;
    if (!id) return res.status(400).send('ID requerido');

    let size = parseInt(req.query.size, 10);
    if (!THUMBNAIL_SIZES.includes(size)) size = 400; // lista blanca: evita tamaños arbitrarios vía query param

    const photo = db.getPhotoById(id);
    if (!photo) return res.status(404).send('Foto no encontrada');

    const cachePath = thumbnailCachePath(id, size);
    if (await fileExistsAsync(cachePath)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        return streamFile(req, res, cachePath);
    }

    if (!(await fileExistsAsync(photo.path))) {
        return res.status(404).send('Foto no encontrada');
    }

    faceEngine.notifyUserActivity(2500);

    if (photo.isVideo) {
        const generatedPath = await generateVideoThumbnail(photo, size);
        if (generatedPath && await fileExistsAsync(generatedPath)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            return streamFile(req, res, generatedPath);
        }
        return res.status(404).send('Miniatura de video aún no generada');
    }

    const key = `${id}_${size}`;
    if (thumbInProgress.has(key)) {
        try { await thumbInProgress.get(key); } catch (e) {}
        if (await fileExistsAsync(cachePath)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            return streamFile(req, res, cachePath);
        }
        return streamFile(req, res, photo.path);
    }

    const promise = runThumbTask(() => generateThumbnail(photo, size));
    thumbInProgress.set(key, promise);
    try {
        await promise;
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        streamFile(req, res, cachePath);
    } catch (e) {
        console.error('Error generando miniatura:', photo.filename, e.message);
        streamFile(req, res, photo.path);
    } finally {
        thumbInProgress.delete(key);
    }
});

// Recibe una miniatura ya capturada por el navegador para un video (ver
// public/video-scanner.js: captura un frame con <video>+<canvas>, algo que sharp no
// puede hacer del lado del servidor sin depender de ffmpeg).
app.post('/api/thumbnail/:id', async (req, res) => {
    const photo = db.getPhotoById(req.params.id);
    if (!photo) return res.status(404).json({ error: 'Foto no encontrada' });

    const { imageBase64, duration, width, height } = req.body || {};

    if (typeof duration === 'number' && duration > 0) db.setPhotoDuration(photo.id, duration);
    if (width && height && (!photo.width || !photo.height)) db.updatePhotoDimensions(photo.id, width, height);

    if (!imageBase64 || typeof imageBase64 !== 'string') {
        // El navegador no pudo generar un frame (p. ej. MKV/AVI/WMV). Intentar primero
        // con ffmpeg del lado del servidor antes de rendirse y marcar como omitido.
        if (photo.isVideo && fs.existsSync(photo.path)) {
            const generatedPath = await generateVideoThumbnail(photo, 400);
            if (generatedPath) return res.json({ success: true, generatedByFfmpeg: true });
        }
        db.setVideoThumbGenerated(photo.id, true);
        return res.json({ success: true, skipped: true });
    }

    try {
        const base64Data = imageBase64.replace(/^data:image\/\w+;base64,/, '');
        const buffer = Buffer.from(base64Data, 'base64');
        if (buffer.length > 5 * 1024 * 1024) return res.status(413).json({ error: 'Imagen demasiado grande' });

        await Promise.all(THUMBNAIL_SIZES.map(size =>
            sharp(buffer)
                .resize(size, size, { fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 82 })
                .toFile(thumbnailCachePath(photo.id, size))
        ));

        db.setVideoThumbGenerated(photo.id, true);
        res.json({ success: true });
    } catch (e) {
        console.error('Error guardando miniatura de video:', e.message);
        res.status(500).json({ error: 'Error procesando miniatura' });
    }
});

app.get('/api/videos/unthumbed', (req, res) => {
    const limit = Math.min(200, parseInt(req.query.limit, 10) || 20);
    const pending = [];
    for (const p of db.photos) {
        if (pending.length >= limit) break;
        if (!p.trashedAt && p.isVideo && !p.videoThumbGenerated) pending.push({ id: p.id });
    }
    res.json({ videos: pending });
});

// ============================== Favoritos / Papelera / Álbumes (acciones) ==============================

app.post('/api/photos/batch', async (req, res) => {
    const { ids, action, albumId } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'ids debe ser un array no vacío' });
    if (!action) return res.status(400).json({ error: 'action requerida' });

    try {
        switch (action) {
            case 'favorite':
                return res.json({ success: true, count: db.toggleFavorite(ids, true) });
            case 'unfavorite':
                return res.json({ success: true, count: db.toggleFavorite(ids, false) });
            case 'trash':
                return res.json({ success: true, ...(await mediaActions.trashPhotos(ids)) });
            case 'restore':
                return res.json({ success: true, ...(await mediaActions.restorePhotos(ids)) });
            case 'deleteForever':
                return res.json({ success: true, ...(await mediaActions.deletePhotosForever(ids)) });
            case 'addToAlbum': {
                if (!albumId) return res.status(400).json({ error: 'albumId requerido' });
                const album = db.addPhotosToAlbum(albumId, ids);
                if (!album) return res.status(404).json({ error: 'Álbum no encontrado' });
                return res.json({ success: true, album });
            }
            case 'removeFromAlbum': {
                if (!albumId) return res.status(400).json({ error: 'albumId requerido' });
                const album = db.removePhotosFromAlbum(albumId, ids);
                if (!album) return res.status(404).json({ error: 'Álbum no encontrado' });
                return res.json({ success: true, album });
            }
            case 'changeDate': {
                const { dateTaken } = req.body || {};
                if (!dateTaken) return res.status(400).json({ error: 'dateTaken requerida' });
                const parsed = new Date(dateTaken);
                if (Number.isNaN(parsed.getTime())) return res.status(400).json({ error: 'Fecha inválida' });
                return res.json({ success: true, count: db.updatePhotoDates(ids, parsed.toISOString()) });
            }
            default:
                return res.status(400).json({ error: `Acción desconocida: ${action}` });
        }
    } catch (e) {
        console.error('Error en acción por lotes:', action, e.message);
        res.status(500).json({ error: 'Error al procesar la acción' });
    }
});

app.post('/api/photos/:id/date', (req, res) => {
    const { dateTaken } = req.body || {};
    if (!dateTaken) return res.status(400).json({ error: 'dateTaken requerida' });
    const parsed = new Date(dateTaken);
    if (Number.isNaN(parsed.getTime())) return res.status(400).json({ error: 'Fecha inválida' });
    const success = db.updatePhotoDate(req.params.id, parsed.toISOString());
    if (!success) return res.status(404).json({ error: 'Foto no encontrada' });
    res.json({ success: true });
});

app.post('/api/trash/empty', async (req, res) => {
    try {
        res.json({ success: true, ...(await mediaActions.emptyTrash()) });
    } catch (e) {
        console.error('Error vaciando la papelera:', e.message);
        res.status(500).json({ error: 'Error al vaciar la papelera' });
    }
});

app.get('/api/download/zip', async (req, res) => {
    const idsParam = req.query.ids;
    if (!idsParam) return res.status(400).json({ error: 'ids requerido' });
    const ids = String(idsParam).split(',').map(s => s.trim()).filter(Boolean);
    const photos = ids.map(id => db.getPhotoById(id)).filter(p => p && fs.existsSync(p.path));
    if (photos.length === 0) return res.status(404).json({ error: 'No se encontraron fotos' });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="fotos-${Date.now()}.zip"`);

    const archive = (typeof archiver === 'function')
        ? archiver('zip', { zlib: { level: 6 } })
        : new archiver.ZipArchive({ zlib: { level: 6 } });
    archive.on('error', (err) => {
        console.error('Error creando zip:', err.message);
        if (!res.headersSent) res.status(500).end();
        else res.end();
    });
    res.on('close', () => {
        if (!res.writableEnded) {
            try { archive.abort(); } catch (e) {}
        }
    });
    archive.pipe(res);

    const usedNames = new Set();
    for (const photo of photos) {
        let name = photo.filename;
        let n = 1;
        while (usedNames.has(name)) {
            const ext = path.extname(photo.filename);
            name = `${path.basename(photo.filename, ext)} (${n})${ext}`;
            n++;
        }
        usedNames.add(name);
        archive.file(photo.path, { name });
    }
    try {
        await archive.finalize();
    } catch (err) {
        if (!res.headersSent) res.status(500).end();
    }
});

// ============================== Álbumes ==============================

app.get('/api/albums', (req, res) => {
    const list = db.albums.map(a => {
        const activeIds = a.photoIds.filter(pid => {
            const p = db.getPhotoById(pid);
            return p && !p.trashedAt;
        });
        const coverPhoto = a.coverPhotoId ? db.getPhotoById(a.coverPhotoId) : null;
        const coverPhotoId = (coverPhoto && !coverPhoto.trashedAt) ? coverPhoto.id : (activeIds[0] || null);
        return { ...a, photoCount: activeIds.length, coverPhotoId };
    });
    list.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    res.json(list);
});

app.post('/api/albums', (req, res) => {
    const album = db.createAlbum(req.body && req.body.name);
    res.json({ success: true, album });
});

app.get('/api/albums/:id', (req, res) => {
    const album = db.getAlbum(req.params.id);
    if (!album) return res.status(404).json({ error: 'Álbum no encontrado' });
    res.json(album);
});

app.put('/api/albums/:id', async (req, res) => {
    let album = db.getAlbum(req.params.id);
    if (!album) return res.status(404).json({ error: 'Álbum no encontrado' });
    const { name, coverPhotoId } = req.body || {};
    if (name !== undefined) album = db.renameAlbum(req.params.id, name);
    if (coverPhotoId !== undefined) album = db.setAlbumCover(req.params.id, coverPhotoId);
    res.json({ success: true, album });
});

app.delete('/api/albums/:id', async (req, res) => {
    const existed = await db.deleteAlbum(req.params.id);
    if (!existed) return res.status(404).json({ error: 'Álbum no encontrado' });
    res.json({ success: true });
});

app.post('/api/albums/:id/photos', (req, res) => {
    const { photoIds } = req.body || {};
    if (!Array.isArray(photoIds)) return res.status(400).json({ error: 'photoIds debe ser un array' });
    const album = db.addPhotosToAlbum(req.params.id, photoIds);
    if (!album) return res.status(404).json({ error: 'Álbum no encontrado' });
    res.json({ success: true, album });
});

app.delete('/api/albums/:id/photos', (req, res) => {
    const { photoIds } = req.body || {};
    if (!Array.isArray(photoIds)) return res.status(400).json({ error: 'photoIds debe ser un array' });
    const album = db.removePhotosFromAlbum(req.params.id, photoIds);
    if (!album) return res.status(404).json({ error: 'Álbum no encontrado' });
    res.json({ success: true, album });
});

// ============================== Caras / Personas ==============================

let clusterQueue = Promise.resolve();

function runSerializedClustering(opts) {
    const resultPromise = clusterQueue.then(
        () => faceClustering.clusterUnassigned(opts),
        () => faceClustering.clusterUnassigned(opts)
    );
    clusterQueue = resultPromise.catch(() => {});
    return resultPromise;
}

const faceEngine = createFaceEngine({
    scanner,
    runClustering: runSerializedClustering
});

app.get('/api/faces/status', (req, res) => {
    res.json(faceEngine.getStatus());
});

app.post('/api/faces/activity', (req, res) => {
    const busyMs = req.body && req.body.busyMs !== undefined ? req.body.busyMs : 3500;
    faceEngine.notifyUserActivity(busyMs);
    res.json({ success: true });
});

app.post('/api/faces/pause', (req, res) => {
    faceEngine.pause();
    res.json({ success: true, status: faceEngine.getStatus() });
});

app.post('/api/faces/resume', (req, res) => {
    faceEngine.resume();
    res.json({ success: true, status: faceEngine.getStatus() });
});

app.post('/api/faces/rescan', async (req, res) => {
    try {
        const onlyLegacy = Boolean(req.body && req.body.onlyLegacy);
        const preserveNames = !(req.body && req.body.preserveNames === false);
        const marked = await faceEngine.triggerRescan({ onlyLegacy, preserveNames });
        res.json({ success: true, marked });
    } catch (e) {
        console.error('[server] Error iniciando re-escaneo facial:', e.message);
        res.status(500).json({ error: 'No se pudo iniciar el re-escaneo facial' });
    }
});

app.get('/api/photos/unscanned', (req, res) => {
    const limit = Math.min(200, parseInt(req.query.limit, 10) || 50);
    const pending = [];
    let scannedCount = 0;
    let totalEligible = 0;

    for (const p of db.photos) {
        if (!p.trashedAt && !p.isVideo) {
            totalEligible++;
            if (p.facesScanned) {
                scannedCount++;
            } else if (pending.length < limit) {
                pending.push({ id: p.id });
            }
        }
    }

    res.json({
        photos: pending,
        totalEligible,
        scannedCount,
        unscannedCount: totalEligible - scannedCount,
        remainingAtLeast: pending.length >= limit
    });
});

app.get('/api/photos/:id/faces', (req, res) => {
    const photo = db.getPhotoById(req.params.id);
    if (!photo) return res.status(404).json({ error: 'Foto no encontrada' });
    res.json(db.getFacesForPhoto(photo.id));
});

app.post('/api/photos/:id/faces', (req, res) => {
    const photoId = req.params.id;
    const photo = db.getPhotoById(photoId);
    if (!photo) return res.status(404).json({ error: 'Foto no encontrada' });
    const { faces } = req.body || {};
    if (!Array.isArray(faces)) return res.status(400).json({ error: 'faces debe ser un array' });

    // Limpiar recortes de caras anteriores antes de reemplazarlos
    const oldFaces = db.getFacesForPhoto(photoId);
    oldFaces.forEach(old => {
        fs.promises.unlink(faceCachePath(old.id)).catch(() => {});
    });

    db.clearFacesForPhoto(photoId);
    let registered = 0;
    const ts = Date.now();
    faces.forEach((f, i) => {
        if (!f || !f.box || !Array.isArray(f.descriptor)) return;
        const dim = f.descriptor.length;
        if (dim !== 128 && dim !== 512) return;
        const emb = Float32Array.from(f.descriptor);
        const added = db.addFace({
            id: `${photoId}_f${i}_${ts}`,
            photoId,
            photoPath: photo.path,
            box: f.box,
            clusterId: null,
            name: null,
            dim,
            modelVersion: dim === 512 ? 'onnx_v2' : 'faceapi_v1',
            quality: typeof f.quality === 'number' ? f.quality : 0.6
        }, emb);
        if (added) registered++;
    });
    db.setPhotoFacesScanned(photoId, true);
    res.json({ success: true, facesRegistered: registered });
});

app.get('/api/people', (req, res) => {
    // v2.3.4 / v2.4.0: orden por PARECIDO (coseno 512-d en ONNX, Euclidiano en legacy 128-d)
    res.json(faceClustering.getOrderedPeople());
});

app.get('/api/people/suggestions', (req, res) => {
    try {
        const limit = Math.min(25, Math.max(1, parseInt(req.query.limit, 10) || 8));
        res.json(faceClustering.getMergeSuggestions(limit));
    } catch (e) {
        console.error('[server] Error calculando sugerencias de personas:', e.message);
        res.status(500).json({ error: 'Error calculando sugerencias' });
    }
});

app.post('/api/people/not-same', async (req, res) => {
    const { clusterIdA, clusterIdB } = req.body || {};
    if (!clusterIdA || !clusterIdB || clusterIdA === clusterIdB) {
        return res.status(400).json({ error: 'Se requieren clusterIdA y clusterIdB distintos' });
    }
    const added = await db.addCannotLink(clusterIdA, clusterIdB);
    res.json({ success: true, added });
});

app.get('/api/people/:id', (req, res) => {
    const id = req.params.id;
    res.json({ id, name: db.getClusterName(id) || 'Sin nombre' });
});

app.post('/api/people/:id/name', async (req, res) => {
    const { name } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Nombre requerido' });
    await db.updateClusterName(req.params.id, String(name).trim());
    res.json({ success: true });
});

app.post('/api/people/:id/remove-photos', async (req, res) => {
    const clusterId = req.params.id;
    const { photoIds } = req.body || {};
    if (!Array.isArray(photoIds) || photoIds.length === 0) {
        return res.status(400).json({ error: 'photoIds debe ser un array no vacío' });
    }
    const pidSet = new Set(photoIds);
    const faceIds = db.faces
        .filter(f => f.clusterId === clusterId && pidSet.has(f.photoId))
        .map(f => f.id);
    const result = await db.removeFacesFromCluster(clusterId, faceIds);
    res.json({ success: true, ...result });
});

app.post('/api/faces/:faceId/unassign', async (req, res) => {
    const face = db.getFaceById(req.params.faceId);
    if (!face) return res.status(404).json({ error: 'Cara no encontrada' });
    if (!face.clusterId) return res.json({ success: true, removed: 0, newClusterId: null });
    const result = await db.removeFacesFromCluster(face.clusterId, [face.id]);
    res.json({ success: true, ...result });
});

app.post('/api/people/merge', async (req, res) => {
    const { clusterIds } = req.body || {};
    if (!Array.isArray(clusterIds) || clusterIds.length < 2) {
        return res.status(400).json({ error: 'Se requieren al menos 2 clusterIds para agrupar' });
    }

    const matchingClusters = db.clusters.filter(c => clusterIds.includes(c.id));
    const faceCounts = {};
    db.faces.forEach(f => { if (f.clusterId) faceCounts[f.clusterId] = (faceCounts[f.clusterId] || 0) + 1; });

    const sortedClusters = [...matchingClusters].sort((a, b) => {
        const aHasName = a.name && a.name !== 'Sin nombre';
        const bHasName = b.name && b.name !== 'Sin nombre';
        if (aHasName && !bHasName) return -1;
        if (!aHasName && bHasName) return 1;
        return (faceCounts[b.id] || 0) - (faceCounts[a.id] || 0);
    });

    let targetClusterId = sortedClusters.length > 0 ? sortedClusters[0].id : clusterIds[0];
    let targetName = (sortedClusters.length > 0 && sortedClusters[0].name && sortedClusters[0].name !== 'Sin nombre')
        ? sortedClusters[0].name
        : null;

    if (!targetName) {
        const namedFace = db.faces.find(f => clusterIds.includes(f.clusterId) && f.name && f.name !== 'Sin nombre');
        if (namedFace) targetName = namedFace.name;
    }

    await db.mergeClusters(clusterIds, targetClusterId, targetName);

    res.json({ success: true, targetClusterId, targetName: targetName || 'Sin nombre' });
});

const faceThumbInProgress = new Map();

app.get('/api/face-image/:faceId', async (req, res) => {
    const face = db.getFaceById(req.params.faceId);
    if (!face) return res.status(404).send('Cara no encontrada');

    const cachePath = faceCachePath(face.id);
    if (await fileExistsAsync(cachePath)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        return streamFile(req, res, cachePath);
    }

    const photo = db.getPhotoById(face.photoId);
    if (!photo || !(await fileExistsAsync(photo.path))) return res.status(404).send('Foto original no encontrada');

    const generateCrop = async () => {
        const metadata = await sharp(photo.path, { failOn: 'none' }).metadata();
        const { width: w, height: h } = displayDimensions(metadata.width, metadata.height, metadata.orientation);
        if (!photo.width || !photo.height) db.updatePhotoDimensions(photo.id, w, h);

        const bx = Math.max(0, Math.floor(face.box.x * w));
        const by = Math.max(0, Math.floor(face.box.y * h));
        const bw = Math.max(1, Math.min(w - Math.min(bx, Math.max(0, w - 1)), Math.floor(face.box.width * w)));
        const bh = Math.max(1, Math.min(h - Math.min(by, Math.max(0, h - 1)), Math.floor(face.box.height * h)));

        const mx = Math.floor(bw * 0.25), my = Math.floor(bh * 0.25);
        const cx = Math.min(Math.max(0, bx - mx), Math.max(0, w - 1));
        const cy = Math.min(Math.max(0, by - my), Math.max(0, h - 1));
        const cw = Math.max(1, Math.min(w - cx, bw + mx * 2));
        const ch = Math.max(1, Math.min(h - cy, bh + my * 2));

        // Si la imagen tiene rotación EXIF (>1), materializar la rotación en un buffer primero:
        // en algunos pipelines de libvips, encadenar .rotate().extract() aplica extract ANTES de rotar.
        if (metadata.orientation && metadata.orientation > 1) {
            const oriented = await sharp(photo.path, { failOn: 'none' }).rotate().toBuffer();
            await sharp(oriented)
                .extract({ left: cx, top: cy, width: cw, height: ch })
                .resize(120, 120)
                .jpeg({ quality: 88 })
                .toFile(cachePath);
        } else {
            await sharp(photo.path, { failOn: 'none' })
                .extract({ left: cx, top: cy, width: cw, height: ch })
                .resize(120, 120)
                .jpeg({ quality: 88 })
                .toFile(cachePath);
        }
    };

    try {
        if (faceThumbInProgress.has(face.id)) {
            await faceThumbInProgress.get(face.id);
        } else {
            const p = runThumbTask(generateCrop);
            faceThumbInProgress.set(face.id, p);
            try {
                await p;
            } finally {
                faceThumbInProgress.delete(face.id);
            }
        }
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        streamFile(req, res, cachePath);
    } catch (e) {
        console.error('Error recortando cara:', e.message);
        res.status(500).send('Error procesando recorte');
    }
});

app.post('/api/faces/cluster', async (req, res) => {
    try {
        // v2.3.3 / v2.4.0: clustering incremental 2-etapas serializado (preserva merges manuales)
        const result = await runSerializedClustering({ flush: true });
        res.json(result);
    } catch (e) {
        console.error('Error en clustering de caras:', e.message);
        res.status(500).json({ error: 'Error al agrupar caras' });
    }
});

// --- Auto-updater variables and routes ---
let updateStatus = { status: 'idle', progress: 0, error: null };
const ALLOWED_UPDATE_HOSTS = new Set([
    'github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
    'github-releases.githubusercontent.com'
]);

function isAllowedUpdateUrl(rawUrl) {
    try {
        const u = new URL(rawUrl);
        return u.protocol === 'https:' && ALLOWED_UPDATE_HOSTS.has(u.hostname);
    } catch (e) {
        return false;
    }
}

function downloadFile(url, destPath, onProgress, onSuccess, onError, redirectsLeft = 5) {
    if (!isAllowedUpdateUrl(url)) {
        return onError(new Error('URL de actualización no permitida'));
    }
    const parsedUrl = new URL(url);
    const options = {
        hostname: parsedUrl.hostname,
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'GET',
        headers: {
            'User-Agent': 'Local-Photos-App',
            'Accept': 'application/octet-stream'
        },
        rejectUnauthorized: false // Techloq bypass
    };

    let finished = false;
    const fail = (err) => {
        if (finished) return;
        finished = true;
        fs.unlink(destPath, () => {});
        onError(err);
    };

    const request = https.get(options, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            if (redirectsLeft <= 0) return fail(new Error('Demasiadas redirecciones'));
            const nextUrl = new URL(res.headers.location, url).toString();
            return downloadFile(nextUrl, destPath, onProgress, onSuccess, onError, redirectsLeft - 1);
        }
        if (res.statusCode !== 200) {
            res.resume();
            return fail(new Error(`GitHub server returned status code ${res.statusCode}`));
        }

        const totalBytes = parseInt(res.headers['content-length'], 10) || 0;
        let downloadedBytes = 0;
        const fileStream = fs.createWriteStream(destPath);

        res.on('error', fail);
        fileStream.on('error', fail);
        res.on('data', (chunk) => {
            downloadedBytes += chunk.length;
            if (totalBytes > 0 && onProgress) {
                onProgress(downloadedBytes / totalBytes);
            }
        });
        fileStream.on('finish', () => {
            fileStream.close((closeErr) => {
                if (closeErr) return fail(closeErr);
                if (finished) return;
                finished = true;
                onSuccess();
            });
        });

        res.pipe(fileStream);
    });

    request.setTimeout(30000, () => {
        request.destroy(new Error('Tiempo de espera agotado descargando actualización'));
    });
    request.on('error', fail);
    request.end();
}

function isNewerVersion(latest, current) {
    if (!latest || !current) return false;
    const l = latest.split('.').map(n => parseInt(n, 10) || 0);
    const c = current.split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(l.length, c.length); i++) {
        const lNum = l[i] || 0;
        const cNum = c[i] || 0;
        if (lNum > cNum) return true;
        if (lNum < cNum) return false;
    }
    return false;
}

app.get('/api/check-update', (req, res) => {
    const currentVersion = APP_VERSION;

    const options = {
        hostname: 'api.github.com',
        path: '/repos/CHKI541/Local-Photos/releases/latest',
        method: 'GET',
        headers: {
            'User-Agent': 'Local-Photos-App',
            'Accept': 'application/vnd.github.v3+json'
        },
        rejectUnauthorized: false // Techloq bypass
    };

    const request = https.get(options, (response) => {
        let data = '';
        response.on('data', chunk => { data += chunk; });
        response.on('end', () => {
            if (response.statusCode === 200) {
                try {
                    const release = JSON.parse(data);
                    const rawTag = release.tag_name || '';
                    const latestVersion = rawTag.replace(/^v\.?/i, '');
                    const hasUpdate = isNewerVersion(latestVersion, currentVersion);

                    let downloadUrl = null;
                    if (release.assets && Array.isArray(release.assets)) {
                        const exeAsset = release.assets.find(a => a.name && a.name.toLowerCase().endsWith('.exe'));
                        if (exeAsset) {
                            downloadUrl = exeAsset.browser_download_url;
                        }
                    }

                    return res.json({
                        success: true,
                        currentVersion,
                        latestVersion: latestVersion || currentVersion,
                        hasUpdate,
                        downloadUrl,
                        releaseUrl: release.html_url || 'https://github.com/CHKI541/Local-Photos/releases',
                        name: release.name || rawTag
                    });
                } catch (err) {
                    return res.status(500).json({ error: 'Error procesando respuesta de GitHub' });
                }
            } else if (response.statusCode === 404) {
                return res.json({
                    success: true,
                    currentVersion,
                    latestVersion: currentVersion,
                    hasUpdate: false,
                    noReleases: true
                });
            } else {
                return res.status(500).json({ error: `GitHub API respondió con código ${response.statusCode}` });
            }
        });
    });

    request.setTimeout(15000, () => {
        request.destroy(new Error('Tiempo de espera agotado consultando GitHub'));
    });
    request.on('error', (err) => {
        console.error('[server] Error consultando actualizaciones en GitHub:', err.message);
        if (!res.headersSent) res.status(500).json({ error: err.message });
    });

    request.end();
});

app.get('/api/update/status', (req, res) => {
    res.json(updateStatus);
});

app.post('/api/update/start', (req, res) => {
    const { downloadUrl } = req.body || {};
    if (!downloadUrl) {
        return res.status(400).json({ error: 'Falta la URL de descarga' });
    }
    if (!isAllowedUpdateUrl(downloadUrl)) {
        return res.status(400).json({ error: 'URL de descarga no permitida' });
    }

    if (updateStatus.status === 'downloading') {
        return res.json({ success: true, message: 'Descarga ya en curso' });
    }

    updateStatus = { status: 'downloading', progress: 0, error: null };

    const os = require('os');
    const tempDest = path.join(os.tmpdir(), `LocalPhotosSetup_vLatest.exe`);

    console.log(`[server] Iniciando descarga de actualización desde: ${downloadUrl}`);
    console.log(`[server] Guardando en destino temporal: ${tempDest}`);

    downloadFile(downloadUrl, tempDest,
        (progress) => {
            updateStatus.progress = Math.round(progress * 100);
        },
        () => {
            console.log('[server] Descarga completada con éxito. Listo para instalar.');
            updateStatus.status = 'ready';
            updateStatus.progress = 100;

            setTimeout(() => {
                try {
                    console.log('[server] Ejecutando instalador y cerrando aplicación...');
                    const child = spawn(tempDest, [], {
                        detached: true,
                        stdio: 'ignore'
                    });
                    child.on('error', (err) => {
                        console.error('[server] Error al iniciar instalador:', err.message);
                        updateStatus.status = 'error';
                        updateStatus.error = err.message;
                    });
                    child.unref();

                    let electronApp = null;
                    try {
                        const electron = require('electron');
                        if (electron && electron.app) {
                            electronApp = electron.app;
                        }
                    } catch (e) {}

                    if (electronApp) {
                        electronApp.quit();
                    } else {
                        process.exit(0);
                    }
                } catch (err) {
                    console.error('[server] Error al ejecutar instalador:', err.message);
                    updateStatus.status = 'error';
                    updateStatus.error = err.message;
                }
            }, 1500);
        },
        (err) => {
            console.error('[server] Error descargando archivo:', err.message);
            updateStatus.status = 'error';
            updateStatus.error = err.message;
        }
    );

    res.json({ success: true, message: 'Descarga de actualización iniciada' });
});

// Middleware de manejo de errores (JSON mal formado, errores inesperados)
app.use((err, req, res, _next) => {
    if (err && err.type === 'entity.parse.failed') {
        return res.status(400).json({ error: 'JSON inválido' });
    }
    console.error('[server] Error no manejado:', err && err.message ? err.message : err);
    if (!res.headersSent) res.status(500).json({ error: 'Error interno del servidor' });
});

// ============================== Tareas de fondo ==============================

async function populateMissingDimensions() {
    const pending = db.photos.filter(p => !p.trashedAt && !p.isVideo && (!p.width || !p.height) && fs.existsSync(p.path));
    if (pending.length === 0) return;

    console.log(`[server] Completando dimensiones faltantes de ${pending.length} foto(s)...`);
    let count = 0;
    await mapWithConcurrency(pending, 6, async (photo) => {
        const metadata = await sharp(photo.path, { failOn: 'none' }).metadata();
        const { width, height } = displayDimensions(metadata.width, metadata.height, metadata.orientation);
        db.updatePhotoDimensions(photo.id, width, height);
        count++;
    });
    console.log(`[server] Completado: dimensiones de ${count} foto(s) actualizadas.`);
}

function startBackgroundTasks() {
    populateMissingDimensions().catch(err => console.error('[server] Error poblando dimensiones:', err.message));

    mediaActions.purgeExpiredTrash().catch(err => console.error('[server] Error purgando la papelera:', err.message));
    const purgeTimer = setInterval(() => {
        mediaActions.purgeExpiredTrash().catch(err => console.error('[server] Error purgando la papelera:', err.message));
    }, 24 * 60 * 60 * 1000);
    if (typeof purgeTimer.unref === 'function') purgeTimer.unref();

    // Escaneo al abrir: SOLO si el usuario lo activó explícitamente (scanOnStartup).
    // Por defecto está apagado, así la app abre al instante usando el índice ya
    // guardado en db.json, sin volver a recorrer las carpetas cada vez. Las fotos
    // nuevas se suman con el botón "Guardar y escanear" o activando esta opción.
    if (db.config.scanOnStartup && db.config.folders.length > 0 && !scanner.getIsScanning()) {
        console.log('[server] scanOnStartup activo: iniciando escaneo automático...');
        scanner.startScan()
            .catch(err => console.error('[server] Error en escaneo automático:', err.message))
            .finally(() => faceEngine.wake());
    } else {
        console.log('[server] Escaneo al abrir desactivado (scanOnStartup=false): usando el índice guardado.');
    }

    // Iniciar el motor facial ONNX en segundo plano (con auto-pausa e idle shutdown)
    faceEngine.start();
}

const isElectron = Boolean(process.versions && process.versions.electron);

const serverReady = new Promise((resolve, reject) => {
    function listenOn(portToTry, allowFallback) {
        const srv = app.listen(portToTry, '127.0.0.1', () => {
            const addr = srv.address();
            const boundPort = (addr && typeof addr === 'object') ? addr.port : portToTry;
            console.log('======================================================');
            console.log('   Servidor LocalPhotos corriendo con éxito!');
            console.log(`   Accede en tu navegador: http://127.0.0.1:${boundPort}`);
            console.log('======================================================');
            startBackgroundTasks();
            resolve({ port: boundPort, server: srv });
        });
        srv.on('error', (err) => {
            if (err && err.code === 'EADDRINUSE' && allowFallback) {
                console.warn(`[server] El puerto ${portToTry} está ocupado; usando un puerto libre automático...`);
                listenOn(0, false);
                return;
            }
            console.error(`[server] No se pudo iniciar el servidor en el puerto ${portToTry}:`, err.message);
            if (require.main === module) process.exit(1);
            reject(err);
        });
    }
    listenOn(PORT, isElectron);
});

async function gracefulShutdown(signal) {
    console.log(`[server] Recibido ${signal}, guardando base de datos antes de salir...`);
    try { faceEngine.shutdown(); } catch (e) {}
    try {
        await db.saveAll();
    } catch (e) {}
    process.exit(0);
}
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

module.exports = { app, serverReady, faceEngine };

// Controlador del motor de reconocimiento facial en segundo plano ("modo invisible").
// Lanza faceWorker.js (ONNX Runtime + SCRFD-2.5G + EdgeFace-XS) con prioridad baja,
// auto-pausa durante escaneo de carpetas o actividad intensa del usuario, recicla el
// worker periódicamente para RAM plana, y apaga el worker tras inactividad (0 MB en reposo).

const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const db = require('./database');
const { faceCachePath, thumbnailCachePath, resolveUnpackedPath } = require('./paths');

const MODELS_DIR = resolveUnpackedPath(path.join(__dirname, 'models'));
const WORKER_SCRIPT = resolveUnpackedPath(path.join(__dirname, 'faceWorker.js'));

const RECYCLE_AFTER_PHOTOS = 1500;
const IDLE_KILL_MS = 20000;
const CLUSTER_EVERY_FACES = 120;
const MAX_CONSECUTIVE_CRASHES = 4;
const PHOTO_TIMEOUT_MS = 20000;
const AUTO_RECOVER_DELAY_MS = 30000;
const MAX_AUTO_RECOVERS = 3;

const SLEEP_MS_BY_MODE = {
    eco: 35,
    balanced: 8,
    fast: 0
};

function detectOnnxAvailability() {
    try {
        require.resolve('onnxruntime-node');
    } catch (e) {
        return { available: false, reason: 'onnxruntime-node not installed' };
    }
    const det = path.join(MODELS_DIR, 'scrfd_2.5g_kps.onnx');
    const rec = path.join(MODELS_DIR, 'edgeface_xs_gamma_06.onnx');
    if (!fs.existsSync(det) || !fs.existsSync(rec)) {
        return { available: false, reason: 'ONNX model files missing in models/' };
    }
    if (!fs.existsSync(WORKER_SCRIPT)) {
        return { available: false, reason: 'faceWorker.js missing' };
    }
    return { available: true, modelLabel: 'SCRFD-2.5G + EdgeFace-XS' };
}

function boxIoU(b1, b2) {
    if (!b1 || !b2) return 0;
    const x1 = Math.max(b1.x, b2.x);
    const y1 = Math.max(b1.y, b2.y);
    const x2 = Math.min(b1.x + b1.width, b2.x + b2.width);
    const y2 = Math.min(b1.y + b1.height, b2.y + b2.height);
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    if (inter <= 0) return 0;
    const union = (b1.width * b1.height) + (b2.width * b2.height) - inter;
    return union > 0 ? inter / union : 0;
}

function createFaceEngine({ scanner, runClustering }) {
    const avail = detectOnnxAvailability();
    const engine = avail.available ? 'onnx' : 'browser-fallback';
    const modelLabel = avail.modelLabel || 'face-api.js (fallback)';

    let started = false;
    let shuttingDown = false;
    let userPaused = false;
    let state = avail.available ? 'idle' : 'fallback';
    let worker = null;
    let workerMode = null;
    let workerReady = false;
    let workerInitPromise = null;
    let workerPhotosProcessed = 0;
    let consecutiveCrashes = 0;
    let autoRecoverAttempts = 0;
    let nextReqId = 1;
    const pendingReqs = new Map();
    const photoFailCounts = new Map();
    let lastWorkerStderr = '';

    let userBusyUntil = 0;
    let loopRunning = false;
    let wakeResolver = null;
    let facesSinceCluster = 0;
    let needsFlush = false;
    let idleSince = 0;
    let queueDirty = false;
    let pendingQueue = [];
    let pendingQueueIdx = 0;

    // Telemetría en vivo para cabecera y tarjeta de Personas
    let currentPhotoName = null;
    let skippedErrorCount = 0;
    let sessionProcessed = 0;
    let legacyBatchTotal = 0;

    // Cache de conteos para /api/faces/status (evita recorrer 40k+ fotos en cada poll)
    const STATUS_COUNTS_TTL_MS = 1500;
    let cachedCounts = null;
    let cachedCountsAt = 0;
    let cachedCountsRev = -1;

    // Estadísticas de velocidad
    const recentTimes = [];
    let lastError = null;

    function wake() {
        if (wakeResolver) {
            const fn = wakeResolver;
            wakeResolver = null;
            fn();
        }
    }

    function sleepInterruptible(ms) {
        if (ms <= 0 || shuttingDown) return Promise.resolve();
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                if (wakeResolver === done) wakeResolver = null;
                resolve();
            }, ms);
            const done = () => {
                clearTimeout(timer);
                resolve();
            };
            wakeResolver = done;
        });
    }

    function rejectAllPending(err) {
        for (const [, p] of pendingReqs.entries()) {
            p.reject(err);
        }
        pendingReqs.clear();
    }

    function killWorker(reason) {
        if (!worker) return;
        const w = worker;
        worker = null;
        workerReady = false;
        workerInitPromise = null;
        workerPhotosProcessed = 0;
        rejectAllPending(new Error(reason || 'worker stopped'));
        try {
            if (w.connected) w.send({ type: 'shutdown' });
        } catch (e) {}
        setTimeout(() => {
            try { if (!w.killed) w.kill('SIGTERM'); } catch (e) {}
        }, 400).unref?.();
    }

    function ensureWorker() {
        if (shuttingDown) return Promise.reject(new Error('shutting down'));
        const desiredMode = db.config.faceScanMode || 'balanced';
        if (worker && workerReady && workerMode === desiredMode) {
            return Promise.resolve();
        }
        if (workerInitPromise && workerMode === desiredMode) {
            return workerInitPromise;
        }
        if (worker && workerMode !== desiredMode) {
            killWorker('mode changed');
        }

        workerMode = desiredMode;
        workerReady = false;
        lastWorkerStderr = '';

        workerInitPromise = new Promise((resolve, reject) => {
            let settled = false;
            const child = fork(WORKER_SCRIPT, [], {
                stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
                windowsHide: true,
                env: {
                    ...process.env,
                    NODE_NO_WARNINGS: '1',
                    ...(process.versions && process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {})
                }
            });
            worker = child;

            if (child.stdout) {
                child.stdout.on('data', (chunk) => {
                    try { if (process.stdout && process.stdout.writable) process.stdout.write(chunk); } catch (e) {}
                });
            }
            if (child.stderr) {
                child.stderr.on('data', (chunk) => {
                    const txt = chunk ? chunk.toString('utf8') : '';
                    if (txt && lastWorkerStderr.length < 1200) {
                        lastWorkerStderr = (lastWorkerStderr + txt).slice(0, 1200);
                    }
                    try { if (process.stderr && process.stderr.writable) process.stderr.write(chunk); } catch (e) {}
                });
            }

            const formatWorkerStderr = (raw) => {
                if (!raw) return '';
                const m = raw.match(/Error:[^\r\n]+/);
                if (m) return m[0].trim().slice(0, 220);
                return raw.trim().replace(/\s+/g, ' ').slice(0, 220);
            };

            const initTimeout = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    killWorker('worker init timeout');
                    reject(new Error('Tiempo de espera agotado iniciando worker ONNX'));
                }
            }, 30000);
            if (typeof initTimeout.unref === 'function') initTimeout.unref();

            child.on('message', (msg) => {
                if (!msg || !msg.type) return;
                if (msg.type === 'ready') {
                    clearTimeout(initTimeout);
                    if (worker === child) {
                        workerReady = true;
                        // NO reiniciar consecutiveCrashes aquí: solo cuando una foto termina bien,
                        // para evitar bucles infinitos ante una foto corrupta que tumbe el worker.
                    }
                    if (!settled) { settled = true; resolve(msg.info); }
                } else if (msg.type === 'result') {
                    const p = pendingReqs.get(msg.reqId);
                    if (p) {
                        pendingReqs.delete(msg.reqId);
                        p.resolve(msg);
                    }
                } else if (msg.type === 'error') {
                    if (msg.stage === 'init') {
                        clearTimeout(initTimeout);
                        if (!settled) {
                            settled = true;
                            killWorker('init error');
                            reject(new Error(msg.message || 'ONNX init error'));
                        }
                        return;
                    }
                    const p = pendingReqs.get(msg.reqId);
                    if (p) {
                        pendingReqs.delete(msg.reqId);
                        p.reject(new Error(msg.message || 'worker error'));
                    }
                }
            });

            child.on('exit', (code, signal) => {
                clearTimeout(initTimeout);
                const wasCurrent = worker === child;
                const stderrTail = formatWorkerStderr(lastWorkerStderr);
                if (wasCurrent) {
                    worker = null;
                    workerReady = false;
                    workerInitPromise = null;
                    const msg = stderrTail
                        ? `worker exited (code=${code}, signal=${signal}): ${stderrTail}`
                        : `worker exited (code=${code}, signal=${signal})`;
                    rejectAllPending(new Error(msg));
                    if (!shuttingDown && !userPaused && (state === 'scanning' || state === 'starting')) {
                        consecutiveCrashes++;
                        lastError = msg;
                    }
                }
                if (!settled) {
                    settled = true;
                    const initMsg = stderrTail
                        ? `Worker ONNX salió durante init (code=${code}): ${stderrTail}`
                        : `Worker ONNX salió durante init (code=${code})`;
                    reject(new Error(initMsg));
                }
            });

            child.on('error', (err) => {
                clearTimeout(initTimeout);
                if (!settled) {
                    settled = true;
                    reject(err);
                }
            });

            child.send({ type: 'init', mode: desiredMode, modelsDir: MODELS_DIR });
        });

        return workerInitPromise;
    }

    async function sendProcessRequest(photo) {
        if (!worker || !workerReady) throw new Error('worker not ready');
        const thumb1600 = thumbnailCachePath(photo.id, 1600);
        let hasThumb1600 = false;
        try {
            await fs.promises.access(thumb1600, fs.constants.R_OK);
            hasThumb1600 = true;
        } catch (e) {}

        return new Promise((resolve, reject) => {
            if (!worker || !workerReady) return reject(new Error('worker not ready'));
            const reqId = nextReqId++;
            const timer = setTimeout(() => {
                if (pendingReqs.has(reqId)) {
                    pendingReqs.delete(reqId);
                    const err = new Error('timeout processing photo');
                    err.isTimeout = true;
                    consecutiveCrashes++;
                    lastError = `Tiempo de espera agotado analizando ${photo.filename || photo.id}`;
                    killWorker('photo timeout');
                    reject(err);
                }
            }, PHOTO_TIMEOUT_MS);
            if (typeof timer.unref === 'function') timer.unref();

            pendingReqs.set(reqId, {
                resolve: (val) => { clearTimeout(timer); resolve(val); },
                reject: (err) => { clearTimeout(timer); reject(err); }
            });

            worker.send({
                type: 'process',
                reqId,
                photoId: photo.id,
                filePath: photo.path,
                thumb1600Path: hasThumb1600 ? thumb1600 : null,
                origWidth: photo.width || 0,
                origHeight: photo.height || 0
            });
        });
    }

    function decodeEmbeddingBase64(b64) {
        const buf = Buffer.from(b64, 'base64');
        const count = buf.length / 4;
        const vec = new Float32Array(count);
        for (let i = 0; i < count; i++) vec[i] = buf.readFloatLE(i * 4);
        return vec;
    }

    function invalidateStatusCounts() {
        cachedCountsAt = 0;
    }

    function getStatusCountsCached() {
        const now = Date.now();
        const rev = db.getFacesRevision();
        if (cachedCounts && rev === cachedCountsRev && (now - cachedCountsAt) < STATUS_COUNTS_TTL_MS) {
            return cachedCounts;
        }
        cachedCounts = db.getFaceStatusCounts();
        cachedCountsAt = now;
        cachedCountsRev = rev;
        return cachedCounts;
    }

    function rebuildPendingQueue() {
        const list = [];
        for (const p of db.photos) {
            if (!p.trashedAt && !p.isVideo && !p.facesScanned) {
                const t = p.dateTaken ? new Date(p.dateTaken).getTime() : 0;
                const priority = p.faceRescanPreserveNames === true ? 1 : 0;
                list.push({ p, priority, t: Number.isFinite(t) ? t : 0 });
            }
        }
        // Primero las actualizaciones pedidas por el usuario (legacy), luego más recientes primero
        list.sort((a, b) => (b.priority - a.priority) || (b.t - a.t));
        pendingQueue = list.map(x => x.p);
        pendingQueueIdx = 0;
        queueDirty = false;
    }

    function getNextPendingPhoto() {
        if (queueDirty || pendingQueueIdx >= pendingQueue.length) {
            rebuildPendingQueue();
        }
        while (pendingQueueIdx < pendingQueue.length) {
            const p = pendingQueue[pendingQueueIdx++];
            if (!p || p.trashedAt || p.isVideo || p.facesScanned) continue;
            return p;
        }
        pendingQueue = [];
        pendingQueueIdx = 0;
        return null;
    }

    function savePhotoFacesWithMigration(photo, detectedFaces) {
        const preserve = !!photo.faceRescanPreserveNames;
        const prevFaces = db.getFacesForPhoto(photo.id).map(f => ({
            id: f.id,
            box: f.box,
            clusterId: f.clusterId,
            name: f.name
        }));

        // Limpiar miniaturas de cara anteriores
        for (const old of prevFaces) {
            fs.promises.unlink(faceCachePath(old.id)).catch(() => {});
        }
        db.clearFacesForPhoto(photo.id);

        // Emparejar 1-a-1 por mayor IoU (> 0.40) si venimos de re-escaneo con preservación de nombres
        const matchedOldByNew = new Map();
        if (preserve && prevFaces.length > 0 && detectedFaces.length > 0) {
            const pairs = [];
            for (let ni = 0; ni < detectedFaces.length; ni++) {
                for (let oi = 0; oi < prevFaces.length; oi++) {
                    const iou = boxIoU(detectedFaces[ni].box, prevFaces[oi].box);
                    if (iou > 0.40) pairs.push({ ni, oi, iou });
                }
            }
            pairs.sort((a, b) => b.iou - a.iou);
            const usedNew = new Set();
            const usedOld = new Set();
            for (const pair of pairs) {
                if (usedNew.has(pair.ni) || usedOld.has(pair.oi)) continue;
                usedNew.add(pair.ni);
                usedOld.add(pair.oi);
                matchedOldByNew.set(pair.ni, prevFaces[pair.oi]);
            }
        }

        let addedCount = 0;
        const ts = Date.now();
        for (let i = 0; i < detectedFaces.length; i++) {
            const f = detectedFaces[i];
            const emb = decodeEmbeddingBase64(f.embeddingB64);
            let inheritClusterId = null;
            let inheritName = null;

            const oldMatch = matchedOldByNew.get(i);
            if (oldMatch && oldMatch.clusterId) {
                const cleanName = (oldMatch.name && oldMatch.name !== 'Sin nombre') ? oldMatch.name : null;
                if (cleanName) {
                    inheritClusterId = oldMatch.clusterId;
                    inheritName = cleanName;
                    db.ensureCluster(oldMatch.clusterId, cleanName);
                }
            }

            const ok = db.addFace({
                id: `${photo.id}_f${i}_${ts}`,
                photoId: photo.id,
                photoPath: photo.path,
                box: f.box,
                clusterId: inheritClusterId,
                name: inheritName,
                dim: emb.length,
                modelVersion: 'onnx_v2',
                detScore: f.detScore,
                quality: f.quality,
                sharpness: f.sharpness,
                poseScore: f.poseScore,
                sizeScore: f.sizeScore
            }, emb);
            if (ok) addedCount++;
        }

        db.setPhotoFacesScanned(photo.id, true);
        return addedCount;
    }

    async function flushPendingState() {
        if (facesSinceCluster > 0) {
            facesSinceCluster = 0;
            needsFlush = false;
            const prevState = state;
            state = 'clustering';
            currentPhotoName = null;
            try { await runClustering({ flush: true }); } catch (e) { console.error('[faceEngine] Error en clustering final:', e.message); }
            finally { if (state === 'clustering') state = prevState; }
            invalidateStatusCounts();
            return;
        }
        if (needsFlush) {
            needsFlush = false;
            try { await db.saveAll(); } catch (e) { console.error('[faceEngine] Error guardando estado facial:', e.message); }
            invalidateStatusCounts();
        }
    }

    async function mainLoop() {
        if (loopRunning) return;
        loopRunning = true;

        while (!shuttingDown && engine === 'onnx') {
            try {
                if (db.config.faceRecognitionEnabled === false) {
                    state = 'disabled';
                    currentPhotoName = null;
                    if (worker) killWorker('disabled');
                    await flushPendingState();
                    await sleepInterruptible(5000);
                    continue;
                }

                if (userPaused) {
                    state = 'paused_user';
                    currentPhotoName = null;
                    if (worker) killWorker('user paused');
                    await flushPendingState();
                    await sleepInterruptible(5000);
                    continue;
                }

                if (scanner && typeof scanner.getIsScanning === 'function' && scanner.getIsScanning()) {
                    state = 'paused_scan';
                    currentPhotoName = null;
                    queueDirty = true;
                    await flushPendingState();
                    await sleepInterruptible(1500);
                    continue;
                }

                const busyLeft = userBusyUntil - Date.now();
                if (busyLeft > 0) {
                    state = 'paused_busy';
                    currentPhotoName = null;
                    await sleepInterruptible(Math.min(2000, busyLeft + 50));
                    continue;
                }

                if (consecutiveCrashes >= MAX_CONSECUTIVE_CRASHES) {
                    state = 'error';
                    currentPhotoName = null;
                    await flushPendingState();
                    if (autoRecoverAttempts < MAX_AUTO_RECOVERS) {
                        await sleepInterruptible(AUTO_RECOVER_DELAY_MS);
                        if (!shuttingDown && !userPaused && db.config.faceRecognitionEnabled !== false && consecutiveCrashes >= MAX_CONSECUTIVE_CRASHES) {
                            autoRecoverAttempts++;
                            consecutiveCrashes = 0;
                            console.log(`[faceEngine] Reintento automático ${autoRecoverAttempts}/${MAX_AUTO_RECOVERS} tras error del worker...`);
                        }
                    } else {
                        await sleepInterruptible(15000);
                    }
                    continue;
                }

                let photo = getNextPendingPhoto();
                if (!photo) {
                    await flushPendingState();
                    state = 'idle';
                    currentPhotoName = null;
                    if (!idleSince) idleSince = Date.now();
                    if (worker && Date.now() - idleSince >= IDLE_KILL_MS) {
                        killWorker('idle timeout');
                    }
                    await sleepInterruptible(3000);
                    continue;
                }

                idleSince = 0;
                if (!worker || !workerReady) {
                    state = 'starting';
                    currentPhotoName = null;
                }
                await ensureWorker();
                state = 'scanning';

                while (photo && !shuttingDown) {
                    if (db.config.faceRecognitionEnabled === false) { state = 'disabled'; currentPhotoName = null; break; }
                    if (userPaused) { state = 'paused_user'; currentPhotoName = null; break; }
                    if (scanner && scanner.getIsScanning()) { state = 'paused_scan'; currentPhotoName = null; queueDirty = true; break; }
                    if (Date.now() < userBusyUntil) { state = 'paused_busy'; currentPhotoName = null; break; }
                    if ((db.config.faceScanMode || 'balanced') !== workerMode) break;

                    state = 'scanning';
                    currentPhotoName = photo.filename || path.basename(photo.path || '') || null;

                    try {
                        const res = await sendProcessRequest(photo);
                        if (res && res.skipped && photo.faceRescanPreserveNames) {
                            // No borrar caras previas de una foto offline/inaccesible durante actualización
                            db.markPhotoFaceUpgradeSkipped(photo.id);
                        } else {
                            const added = savePhotoFacesWithMigration(photo, res.faces || []);
                            facesSinceCluster += added;
                        }
                        photoFailCounts.delete(photo.id);
                        consecutiveCrashes = 0;
                        autoRecoverAttempts = 0;
                        lastError = null;
                        sessionProcessed++;
                        needsFlush = true;
                        workerPhotosProcessed++;

                        if (typeof res.elapsedMs === 'number' && !res.skipped) {
                            recentTimes.push(res.elapsedMs);
                            if (recentTimes.length > 30) recentTimes.shift();
                        }
                    } catch (err) {
                        console.warn(`[faceEngine] Error procesando ${photo.filename || photo.id}:`, err.message);
                        const workerDiedOrTimedOut = !worker || !workerReady || Boolean(err && err.isTimeout);
                        if (workerDiedOrTimedOut) {
                            const attempts = (photoFailCounts.get(photo.id) || 0) + 1;
                            photoFailCounts.set(photo.id, attempts);
                            if (attempts >= 2) {
                                // Evitar bucle infinito con una foto corrupta que tumba o cuelga el worker
                                console.warn(`[faceEngine] Omitiendo definitivamente ${photo.filename || photo.id} tras ${attempts} fallos del worker.`);
                                if (photo.faceRescanPreserveNames) {
                                    db.markPhotoFaceUpgradeSkipped(photo.id);
                                } else {
                                    db.setPhotoFacesScanned(photo.id, true);
                                }
                                photoFailCounts.delete(photo.id);
                                skippedErrorCount++;
                                needsFlush = true;
                            }
                            queueDirty = true;
                            currentPhotoName = null;
                            break;
                        }
                        if (photo.faceRescanPreserveNames) {
                            db.markPhotoFaceUpgradeSkipped(photo.id);
                        } else {
                            db.setPhotoFacesScanned(photo.id, true);
                        }
                        skippedErrorCount++;
                        needsFlush = true;
                    }

                    if (facesSinceCluster >= CLUSTER_EVERY_FACES) {
                        facesSinceCluster = 0;
                        const prevState = state;
                        state = 'clustering';
                        currentPhotoName = null;
                        try { await runClustering({ flush: false }); } catch (e) { console.error('[faceEngine] Error en clustering:', e.message); }
                        finally { if (state === 'clustering') state = prevState; }
                    }

                    if (workerPhotosProcessed >= RECYCLE_AFTER_PHOTOS) {
                        console.log(`[faceEngine] Reciclando worker ONNX tras ${workerPhotosProcessed} fotos para mantener RAM plana.`);
                        killWorker('recycle');
                        break;
                    }

                    const delay = SLEEP_MS_BY_MODE[db.config.faceScanMode || 'balanced'] || 0;
                    if (delay > 0) await sleepInterruptible(delay);

                    if (queueDirty) break;
                    photo = getNextPendingPhoto();
                }

                // Si agotamos la cola en este ciclo, hacer flush final enseguida
                if (!photo && !shuttingDown) {
                    await flushPendingState();
                }
            } catch (err) {
                lastError = err.message;
                currentPhotoName = null;
                console.error('[faceEngine] Error en bucle principal:', err.message);
                await sleepInterruptible(5000);
            }
        }

        loopRunning = false;
    }

    function start() {
        if (started || engine !== 'onnx' || shuttingDown) return;
        started = true;
        console.log(`[faceEngine] Motor IA activo: ${modelLabel} (modo: ${db.config.faceScanMode || 'balanced'})`);
        setTimeout(() => {
            if (!shuttingDown) mainLoop();
        }, 2000).unref?.();
    }

    function applyConfig() {
        consecutiveCrashes = 0;
        autoRecoverAttempts = 0;
        if (db.config.faceRecognitionEnabled === false) {
            state = 'disabled';
            currentPhotoName = null;
            killWorker('disabled by user');
        } else if (worker && workerMode !== (db.config.faceScanMode || 'balanced')) {
            killWorker('scan mode changed');
        }
        invalidateStatusCounts();
        wake();
    }

    function pause() {
        userPaused = true;
        state = 'paused_user';
        currentPhotoName = null;
        killWorker('user paused');
        invalidateStatusCounts();
        wake();
    }

    function resume() {
        userPaused = false;
        consecutiveCrashes = 0;
        autoRecoverAttempts = 0;
        lastError = null;
        idleSince = 0;
        queueDirty = true;
        invalidateStatusCounts();
        wake();
    }

    function notifyUserActivity(busyMs = 3500) {
        const clamped = Math.max(500, Math.min(15000, parseInt(busyMs, 10) || 3500));
        const until = Date.now() + clamped;
        if (until > userBusyUntil) userBusyUntil = until;
    }

    async function triggerRescan({ onlyLegacy = false, preserveNames = true } = {}) {
        const marked = await db.markPhotosForFaceRescan({ onlyLegacy, preserveNames });
        userPaused = false;
        consecutiveCrashes = 0;
        autoRecoverAttempts = 0;
        lastError = null;
        idleSince = 0;
        queueDirty = true;
        pendingQueue = [];
        pendingQueueIdx = 0;
        if (onlyLegacy && marked > 0) legacyBatchTotal = marked;
        invalidateStatusCounts();
        wake();
        return marked;
    }

    function getStatus() {
        const counts = getStatusCountsCached();
        if (counts.legacyQueuedCount > legacyBatchTotal) {
            legacyBatchTotal = counts.legacyQueuedCount;
        } else if (counts.legacyQueuedCount === 0) {
            legacyBatchTotal = 0;
        }

        const mode = db.config.faceScanMode || 'balanced';
        const effectiveState = db.config.faceRecognitionEnabled === false
            ? 'disabled'
            : (userPaused ? 'paused_user' : state);

        let photosPerSec = 0;
        if (recentTimes.length > 0 && (effectiveState === 'scanning' || effectiveState === 'clustering')) {
            const avgMs = recentTimes.reduce((s, v) => s + v, 0) / recentTimes.length;
            const sleepMs = SLEEP_MS_BY_MODE[mode] || 0;
            const effMs = avgMs + sleepMs;
            if (effMs > 0) photosPerSec = Math.round((1000 / effMs) * 10) / 10;
        }
        const etaSeconds = (photosPerSec > 0 && counts.unscannedCount > 0)
            ? Math.round(counts.unscannedCount / photosPerSec)
            : null;

        return {
            engine,
            modelLabel,
            state: effectiveState,
            mode,
            scanning: effectiveState === 'scanning' || effectiveState === 'starting' || effectiveState === 'clustering',
            paused: effectiveState === 'paused_scan' || effectiveState === 'paused_busy' || effectiveState === 'paused_user',
            userPaused,
            totalEligible: counts.totalEligible,
            scannedCount: counts.scannedCount,
            unscannedCount: counts.unscannedCount,
            legacyCount: counts.legacyCount,
            legacyQueuedCount: counts.legacyQueuedCount,
            legacyBatchTotal,
            photosPerSec,
            etaSeconds,
            currentPhotoName,
            skippedErrorCount,
            sessionProcessed,
            clustersVersion: db.getFacesRevision(),
            workerActive: Boolean(worker && workerReady),
            lastError
        };
    }

    function shutdown() {
        shuttingDown = true;
        currentPhotoName = null;
        wake();
        killWorker('shutdown');
    }

    return {
        engine,
        start,
        wake,
        pause,
        resume,
        applyConfig,
        notifyUserActivity,
        triggerRescan,
        getStatus,
        shutdown
    };
}

module.exports = { createFaceEngine, detectOnnxAvailability };

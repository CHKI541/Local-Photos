// ============================================================
// face-scanner.js — Monitor del motor IA facial (v2.4.0) + fallback navegador.
//
// Cuando el backend tiene el motor nativo ONNX (SCRFD-2.5G + EdgeFace-XS), este
// archivo NO carga face-api.js ni ocupa el hilo principal: solo consulta
// /api/faces/status para actualizar la píldora de progreso y avisa al servidor
// cuando el usuario está scrolleando rápido o reproduciendo un video ("modo invisible").
//
// Si el motor ONNX no estuviera disponible en algún entorno, carga face-api.js de
// forma diferida y ejecuta el escaneo local de respaldo en el navegador.
// ============================================================

const FACE_MODELS_URL = 'models';
const FACE_BATCH_SIZE = 40;
const YIELD_MS = 120;

let faceApiReady = false;
let faceApiLoadAttempted = false;
let faceApiScriptPromise = null;
let faceScannerStarted = false;
let lastActivitySentAt = 0;

window.notifyFaceEngineBusy = function (busyMs = 3500) {
    if (!window.scanStatus || window.scanStatus.faceEngine !== 'onnx') return;
    if (!window.scanStatus.faceScanning) return;
    const now = Date.now();
    if (now - lastActivitySentAt < 2500) return;
    lastActivitySentAt = now;
    try {
        fetch('/api/faces/activity', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ busyMs })
        }).catch(() => {});
    } catch (e) {}
};

function setupUserActivityHints() {
    let lastScrollY = 0;
    let lastScrollTime = 0;
    window.addEventListener('scroll', () => {
        const now = Date.now();
        const dy = Math.abs(window.scrollY - lastScrollY);
        const dt = now - lastScrollTime;
        lastScrollY = window.scrollY;
        lastScrollTime = now;
        if (dt > 0 && dy / dt > 1.2) {
            window.notifyFaceEngineBusy(3000);
        }
    }, { passive: true, capture: true });
}

function loadFaceApiScript() {
    if (typeof faceapi !== 'undefined') return Promise.resolve(true);
    if (faceApiScriptPromise) return faceApiScriptPromise;
    faceApiScriptPromise = new Promise((resolve) => {
        const script = document.createElement('script');
        script.src = 'face-api.js';
        script.async = true;
        script.onload = () => resolve(typeof faceapi !== 'undefined');
        script.onerror = () => resolve(false);
        document.head.appendChild(script);
    });
    return faceApiScriptPromise;
}

async function ensureFaceApiLoaded() {
    if (faceApiReady) return true;
    if (faceApiLoadAttempted) return faceApiReady;
    faceApiLoadAttempted = true;

    const loaded = await loadFaceApiScript();
    if (!loaded || typeof faceapi === 'undefined') {
        console.warn('[face-scanner] face-api.js no está disponible. El reconocimiento facial se mantendrá desactivado.');
        return false;
    }

    try {
        await Promise.all([
            faceapi.nets.tinyFaceDetector.loadFromUri(FACE_MODELS_URL),
            faceapi.nets.faceLandmark68Net.loadFromUri(FACE_MODELS_URL),
            faceapi.nets.faceRecognitionNet.loadFromUri(FACE_MODELS_URL)
        ]);
        faceApiReady = true;
        console.log('[face-scanner] Modelos fallback cargados en el navegador.');
        return true;
    } catch (e) {
        faceApiLoadAttempted = false;
        console.warn('[face-scanner] No se pudieron cargar los modelos de reconocimiento facial:', e.message);
        return false;
    }
}

function loadImageElement(url) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('No se pudo cargar la imagen'));
        img.src = url;
    });
}

async function detectFacesForPhoto(photoId) {
    const img = await loadImageElement(`/api/thumbnail?id=${photoId}&size=400`);
    if (!img.naturalWidth || !img.naturalHeight) return [];

    try {
        const detections = await faceapi
            .detectAllFaces(img, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 }))
            .withFaceLandmarks()
            .withFaceDescriptors();

        return detections
            .filter(d => d.detection.box.width >= 40 && d.detection.box.height >= 40)
            .map(d => ({
                box: {
                    x: Math.max(0, d.detection.box.x / img.naturalWidth),
                    y: Math.max(0, d.detection.box.y / img.naturalHeight),
                    width: Math.min(1, d.detection.box.width / img.naturalWidth),
                    height: Math.min(1, d.detection.box.height / img.naturalHeight)
                },
                descriptor: Array.from(d.descriptor)
            }));
    } finally {
        img.src = '';
    }
}

async function processOnePhoto(photoId) {
    try {
        const faces = await detectFacesForPhoto(photoId);
        await API.post(`/api/photos/${photoId}/faces`, { faces });
        return faces.length;
    } catch (e) {
        console.warn(`[face-scanner] No se pudo analizar la foto ${photoId}, se omite:`, e.message);
        try { await API.post(`/api/photos/${photoId}/faces`, { faces: [] }); } catch (e2) {}
        return 0;
    }
}

let onnxMonitorWake = null;

function sleepOnnxMonitor(ms) {
    if (ms <= 0) return Promise.resolve();
    return new Promise(resolve => {
        const timer = setTimeout(() => {
            if (onnxMonitorWake === done) onnxMonitorWake = null;
            resolve();
        }, ms);
        const done = () => {
            clearTimeout(timer);
            resolve();
        };
        onnxMonitorWake = done;
    });
}

window.pollFaceStatusNow = function () {
    if (onnxMonitorWake) {
        const fn = onnxMonitorWake;
        onnxMonitorWake = null;
        fn();
    }
};

async function runOnnxStatusMonitor() {
    let wasActive = false;
    while (true) {
        try {
            const st = await API.get('/api/faces/status');
            if (!window.scanStatus) window.scanStatus = {};
            window.scanStatus.faceEngine = st.engine;
            window.scanStatus.faceModelLabel = st.modelLabel;
            window.scanStatus.faceState = st.state;
            window.scanStatus.faceMode = st.mode;
            window.scanStatus.faceScanning = Boolean(st.scanning || st.paused);
            window.scanStatus.facePaused = Boolean(st.paused);
            window.scanStatus.faceUserPaused = Boolean(st.userPaused);
            window.scanStatus.faceTotalCount = st.totalEligible || 0;
            window.scanStatus.faceScannedCount = st.scannedCount || 0;
            window.scanStatus.faceUnscannedCount = st.unscannedCount || 0;
            window.scanStatus.faceLegacyCount = st.legacyCount || 0;
            window.scanStatus.faceLegacyQueuedCount = st.legacyQueuedCount || 0;
            window.scanStatus.faceLegacyBatchTotal = st.legacyBatchTotal || 0;
            window.scanStatus.facePhotosPerSec = st.photosPerSec || 0;
            window.scanStatus.faceEtaSeconds = st.etaSeconds !== undefined ? st.etaSeconds : null;
            window.scanStatus.faceCurrentPhotoName = st.currentPhotoName || null;
            window.scanStatus.faceSkippedErrorCount = st.skippedErrorCount || 0;
            window.scanStatus.faceClustersVersion = st.clustersVersion || 0;
            window.scanStatus.faceLastError = st.lastError || null;
            window._facesCountFetched = true;

            if (typeof updateFacesIndicator === 'function') updateFacesIndicator(st);
            if (typeof updateFaceEngineStatusUI === 'function') updateFaceEngineStatusUI(st);
            if (typeof updatePeopleScanStatusUI === 'function') updatePeopleScanStatusUI(st);

            // Al terminar un ciclo de escaneo facial, refrescar Personas suavemente si está abierta
            const nowActive = Boolean(st.scanning);
            const peoplePage = document.getElementById('page-people');
            const onPeople = Boolean(peoplePage && peoplePage.classList.contains('active'));
            if (wasActive && !nowActive && st.unscannedCount === 0 && onPeople) {
                if (typeof refreshPeopleGridSoft === 'function') refreshPeopleGridSoft();
                else if (typeof loadPeople === 'function') loadPeople();
            }
            wasActive = nowActive;

            let delay = 8000;
            if (document.hidden) {
                delay = 15000;
            } else if (nowActive || st.paused) {
                delay = onPeople && nowActive ? 1500 : 2000;
            }
            await sleepOnnxMonitor(delay);
        } catch (e) {
            await sleepOnnxMonitor(document.hidden ? 15000 : 8000);
        }
    }
}

async function runBrowserFallbackLoop() {
    while (true) {
        try {
            const config = await API.get('/api/config');
            if (config.faceRecognitionEnabled === false) {
                window.scanStatus.faceScanning = false;
                if (typeof updateFacesIndicator === 'function') updateFacesIndicator();
                await sleep(10000);
                continue;
            }

            const ready = await ensureFaceApiLoaded();
            if (!ready) {
                window.scanStatus.faceScanning = false;
                if (typeof updateFacesIndicator === 'function') updateFacesIndicator();
                await sleep(30000);
                continue;
            }

            const unscannedRes = await API.get(`/api/photos/unscanned?limit=${FACE_BATCH_SIZE}`);
            const photos = unscannedRes.photos || [];
            const totalEligible = unscannedRes.totalEligible || 0;
            const scannedCount = unscannedRes.scannedCount || 0;

            if (!photos || photos.length === 0) {
                window.scanStatus.faceScanning = false;
                window.scanStatus.faceScannedCount = scannedCount;
                window.scanStatus.faceTotalCount = totalEligible;
                if (typeof updateFacesIndicator === 'function') updateFacesIndicator();
                await sleep(15000);
                continue;
            }

            window.scanStatus.faceScanning = true;
            window.scanStatus.faceTotalCount = totalEligible;
            window.scanStatus.faceScannedCount = scannedCount;
            if (typeof updateFacesIndicator === 'function') updateFacesIndicator();

            let facesFoundThisBatch = 0;
            for (const p of photos) {
                if (window.appConfig && window.appConfig.faceRecognitionEnabled === false) {
                    window.scanStatus.faceScanning = false;
                    if (typeof updateFacesIndicator === 'function') updateFacesIndicator();
                    break;
                }
                facesFoundThisBatch += await processOnePhoto(p.id);
                window.scanStatus.faceScannedCount++;
                if (typeof updateFacesIndicator === 'function') updateFacesIndicator();
                await sleep(document.hidden ? YIELD_MS * 4 : YIELD_MS);
            }

            // Reagrupar SOLO si este lote realmente aportó caras nuevas.
            if (facesFoundThisBatch > 0) {
                try { await API.post('/api/faces/cluster', {}); } catch (e) {}
            }
        } catch (e) {
            console.warn('[face-scanner] Error en el ciclo fallback de reconocimiento facial:', e.message);
            await sleep(10000);
        }
    }
}

async function initFaceScanner() {
    setupUserActivityHints();
    try {
        const st = await API.get('/api/faces/status');
        if (!window.scanStatus) window.scanStatus = {};
        window.scanStatus.faceEngine = st.engine;
        window.scanStatus.faceModelLabel = st.modelLabel;
        if (st && st.engine === 'onnx') {
            runOnnxStatusMonitor();
            return;
        }
    } catch (e) {
        // Si falló el endpoint de estado, esperar un poco y caer a fallback
    }
    runBrowserFallbackLoop();
}

document.addEventListener('DOMContentLoaded', () => {
    if (faceScannerStarted) return;
    faceScannerStarted = true;
    setTimeout(() => { initFaceScanner(); }, 2500);
});

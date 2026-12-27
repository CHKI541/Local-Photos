const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const { APP_DATA_DIR } = require('./paths');
const embeddingsStore = require('./embeddingsStore');

const DB_PATH = path.join(APP_DATA_DIR, 'db.json');
const DB_TMP_PATH = path.join(APP_DATA_DIR, 'db.json.tmp');
const VALID_SCAN_MODES = new Set(['eco', 'balanced', 'fast']);

try {
    fs.mkdirSync(APP_DATA_DIR, { recursive: true });
} catch (e) {
    console.error('[database] No se pudo crear la carpeta de datos de usuario:', e.message);
}

const LEGACY_DB = path.join(__dirname, 'db.json');
try {
    if (!fs.existsSync(DB_PATH) && fs.existsSync(LEGACY_DB)) {
        fs.copyFileSync(LEGACY_DB, DB_PATH);
        console.log('[database] Se migró la base de datos existente a la carpeta de datos de usuario:', DB_PATH);
    }
} catch (e) {
    console.error('[database] Error migrando db.json previo:', e.message);
}

function defaultDb() {
    return {
        config: {
            folders: [],
            clusterThreshold: 0.44,
            faceRecognitionEnabled: true,
            faceScanMode: 'balanced',    // 'eco' | 'balanced' | 'fast'
            trashRetentionDays: 30,
            showHebrewDate: false,       // mostrar la fecha hebrea en el visor de imágenes
            sortByHebrewDate: false,     // agrupar/encabezar la línea de tiempo por fecha hebrea
            memoriesHebrewDate: false,   // "Recuerdos" comparando por fecha hebrea en vez de gregoriana
            scanOnStartup: false         // re-escanear las carpetas al abrir la app (apagado: abre al instante con lo ya indexado)
        },
        photos: [],
        faces: [],
        clusters: [],
        albums: [],
        cannotLink: []
    };
}

let db = defaultDb();

// --- Índices en memoria ---
// db.photos/db.faces son arrays (para poder recorrerlos, filtrarlos y para que el
// JSON en disco sea legible). Pero buscar por id/ruta con .find()/.filter() en un
// array de decenas de miles de fotos, UNA VEZ POR CADA FOTO durante un escaneo,
// es O(n²) y es la causa más probable de que la app "se trabe" con bibliotecas grandes.
// Estos Map se mantienen sincronizados con los arrays en cada método de escritura,
// y permiten búsquedas O(1).
let photosById = new Map();
let photosByPath = new Map();
let facesByPhotoId = new Map();
let facesById = new Map();
let clusterNameById = new Map();
let photosRev = 1;
let facesRev = 1;

function bumpPhotosRev() { photosRev++; }
function bumpFacesRev() { facesRev++; }

function rebuildIndices() {
    photosById = new Map(db.photos.map(p => [p.id, p]));
    photosByPath = new Map(db.photos.map(p => [p.path, p]));
    facesByPhotoId = new Map();
    facesById = new Map(db.faces.map(f => [f.id, f]));
    clusterNameById = new Map();
    for (const c of db.clusters) {
        if (c && c.id) clusterNameById.set(c.id, c.name || null);
    }
    for (const f of db.faces) {
        if (!facesByPhotoId.has(f.photoId)) facesByPhotoId.set(f.photoId, []);
        facesByPhotoId.get(f.photoId).push(f);
    }
    photosRev++;
    facesRev++;
}

function indexAddPhoto(p) {
    photosById.set(p.id, p);
    photosByPath.set(p.path, p);
}
function indexRemovePhoto(p) {
    photosById.delete(p.id);
    photosByPath.delete(p.path);
}
function indexAddFace(f) {
    facesById.set(f.id, f);
    if (!facesByPhotoId.has(f.photoId)) facesByPhotoId.set(f.photoId, []);
    facesByPhotoId.get(f.photoId).push(f);
}

// Rellena campos que puedan faltar (bases de datos viejas o parcialmente escritas)
// para que el resto de la app nunca tenga que hacer chequeos defensivos de "undefined".
function ensureShape() {
    if (!db || typeof db !== 'object') db = defaultDb();
    if (!db.config || typeof db.config !== 'object') db.config = {};
    if (!Array.isArray(db.config.folders)) db.config.folders = [];
    if (typeof db.config.clusterThreshold !== 'number' || Number.isNaN(db.config.clusterThreshold)) db.config.clusterThreshold = 0.44;
    if (typeof db.config.faceRecognitionEnabled !== 'boolean') db.config.faceRecognitionEnabled = true;
    if (!VALID_SCAN_MODES.has(db.config.faceScanMode)) db.config.faceScanMode = 'balanced';
    if (typeof db.config.trashRetentionDays !== 'number' || Number.isNaN(db.config.trashRetentionDays)) db.config.trashRetentionDays = 30;
    if (typeof db.config.showHebrewDate !== 'boolean') db.config.showHebrewDate = false;
    if (typeof db.config.sortByHebrewDate !== 'boolean') db.config.sortByHebrewDate = false;
    if (typeof db.config.memoriesHebrewDate !== 'boolean') db.config.memoriesHebrewDate = false;
    if (typeof db.config.scanOnStartup !== 'boolean') db.config.scanOnStartup = false;
    if (!Array.isArray(db.photos)) db.photos = [];
    if (!Array.isArray(db.faces)) db.faces = [];
    if (!Array.isArray(db.clusters)) db.clusters = [];
    if (!Array.isArray(db.albums)) db.albums = [];
    if (!Array.isArray(db.cannotLink)) db.cannotLink = [];

    for (const p of db.photos) {
        if (typeof p.favorite !== 'boolean') p.favorite = false;
        if (p.trashedAt === undefined) p.trashedAt = null;
        if (p.originalPath === undefined) p.originalPath = null;
        if (typeof p.isVideo !== 'boolean') p.isVideo = false;
        if (p.duration === undefined) p.duration = null;
        if (p.mtimeMs === undefined) p.mtimeMs = null;
        if (typeof p.videoThumbGenerated !== 'boolean') p.videoThumbGenerated = false;
    }
}

function load() {
    embeddingsStore.load();

    if (fs.existsSync(DB_PATH)) {
        try {
            const raw = fs.readFileSync(DB_PATH, 'utf8');
            if (raw.trim().length === 0) throw new Error('El archivo db.json está vacío');
            db = JSON.parse(raw);
            ensureShape();
            console.log(`[database] Base de datos cargada: ${db.photos.length} fotos, ${db.albums.length} álbumes.`);
        } catch (e) {
            console.error('[database] ERROR: db.json no se pudo leer o es inválido:', e.message);
            // Muy importante: NUNCA descartar en silencio un archivo dañado.
            // Guardamos una copia para poder intentar recuperarlo a mano más tarde,
            // y arrancamos con una base vacía para que la app siga funcionando.
            try {
                const backupPath = path.join(APP_DATA_DIR, `db.json.corrupto-${Date.now()}.bak`);
                fs.copyFileSync(DB_PATH, backupPath);
                console.error(`[database] Se guardó una copia del archivo dañado en: ${backupPath}`);
                console.error('[database] Tus fotos en disco NO se han tocado. Solo se perdió el índice (nombres de personas, álbumes, favoritos). Vuelve a escanear tus carpetas para reconstruirlo.');
            } catch (backupErr) {
                console.error('[database] No se pudo respaldar el archivo dañado:', backupErr.message);
            }
            db = defaultDb();
        }
    } else {
        db = defaultDb();
        saveSync();
    }

    // Migración transparente: extraer descriptores en línea de db.json -> embeddings.bin
    let migrated = 0;
    const validFaceIds = new Set();
    for (const f of db.faces) {
        if (!f || !f.id) continue;
        validFaceIds.add(f.id);
        if (Array.isArray(f.descriptor) && f.descriptor.length > 0) {
            embeddingsStore.set(f.id, Float32Array.from(f.descriptor));
            f.dim = f.descriptor.length;
            if (!f.modelVersion) f.modelVersion = f.dim === 512 ? 'onnx_v2' : 'faceapi_v1';
            delete f.descriptor;
            migrated++;
        } else if (!f.modelVersion && embeddingsStore.has(f.id)) {
            const vec = embeddingsStore.get(f.id);
            if (vec) {
                f.dim = vec.length;
                f.modelVersion = vec.length === 512 ? 'onnx_v2' : 'faceapi_v1';
            }
        }
    }
    const pruned = embeddingsStore.pruneToValidIds(validFaceIds);
    if (migrated > 0 || pruned > 0) {
        console.log(`[database] Migración embeddings.bin: ${migrated} caras migradas, ${pruned} huérfanas limpiadas.`);
        embeddingsStore.saveSync();
        if (migrated > 0) saveSync();
    }

    rebuildIndices();
}

// Escritura sincrónica atómica (solo se usa una vez, al arrancar, si no existe db.json).
function saveSync() {
    try {
        fs.mkdirSync(APP_DATA_DIR, { recursive: true });
        fs.writeFileSync(DB_TMP_PATH, JSON.stringify(db), 'utf8');
        fs.renameSync(DB_TMP_PATH, DB_PATH);
    } catch (e) {
        console.error('[database] Error al crear la base de datos inicial:', e.message);
    }
}

// --- Escritura asíncrona coalescida, con throttle y reintento en Windows ---
// Nunca hay más de una escritura en curso a la vez. Si llegan muchas llamadas
// mientras una escritura está en vuelo, se fusionan en UNA sola escritura posterior
// (evita la tormenta de cientos de serializaciones completas durante un escaneo).
let isWriting = false;
let writeQueued = false;
let lastSaveTime = 0;
let throttleTimer = null;
let pendingWaiters = [];
const THROTTLE_MS = 12000;

async function renameWithRetry(tmpPath, destPath, retries = 4) {
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            await fsp.rename(tmpPath, destPath);
            return;
        } catch (e) {
            if ((e.code === 'EPERM' || e.code === 'EBUSY') && attempt < retries) {
                await new Promise(resolve => setTimeout(resolve, 100));
                continue;
            }
            throw e;
        }
    }
}

async function doWrite() {
    try {
        await fsp.mkdir(APP_DATA_DIR, { recursive: true });
        const json = JSON.stringify(db);
        await fsp.writeFile(DB_TMP_PATH, json, 'utf8');
        await renameWithRetry(DB_TMP_PATH, DB_PATH);
        lastSaveTime = Date.now();
    } catch (e) {
        console.error('[database] Error al guardar la base de datos:', e.message);
    }
}

async function runWriteLoop() {
    if (isWriting) return;
    isWriting = true;
    try {
        while (writeQueued) {
            writeQueued = false;
            const waiters = pendingWaiters;
            pendingWaiters = [];
            await doWrite();
            for (const resolve of waiters) resolve();
        }
    } finally {
        isWriting = false;
        if (writeQueued) {
            runWriteLoop();
        }
    }
}

function enqueueWrite(trackPromise = false) {
    writeQueued = true;
    let p = Promise.resolve();
    if (trackPromise) {
        p = new Promise(resolve => pendingWaiters.push(resolve));
    }
    if (!isWriting) {
        runWriteLoop();
    }
    return p;
}

// force=true -> guarda ya (y devuelve una Promise que resuelve cuando termina).
// force=false -> guarda como máximo una vez cada 2s, para no saturar el disco
// mientras se procesan miles de fotos durante un escaneo.
function save(force = false) {
    if (force) {
        if (throttleTimer) { clearTimeout(throttleTimer); throttleTimer = null; }
        return enqueueWrite(true);
    }
    const elapsed = Date.now() - lastSaveTime;
    if (!isWriting && !writeQueued && elapsed >= THROTTLE_MS) {
        return enqueueWrite(false);
    }
    if (!throttleTimer) {
        const delay = Math.max(250, THROTTLE_MS - Math.max(0, elapsed));
        throttleTimer = setTimeout(() => {
            throttleTimer = null;
            enqueueWrite(false);
        }, delay);
    }
    return Promise.resolve();
}

load();

module.exports = {
    get config() { return db.config; },
    get photos() { return db.photos; },
    get faces() { return db.faces; },
    get clusters() { return db.clusters; },
    get albums() { return db.albums; },
    get cannotLink() { return db.cannotLink; },

    getPhotosRevision() { return photosRev; },
    getFacesRevision() { return facesRev; },
    bumpFacesRevision() { bumpFacesRev(); },

    saveConfig(patch) {
        if (Array.isArray(patch.folders)) db.config.folders = patch.folders;
        if (patch.clusterThreshold !== undefined) {
            const v = parseFloat(patch.clusterThreshold);
            if (!Number.isNaN(v)) { db.config.clusterThreshold = Math.max(0.2, Math.min(0.8, v)); bumpFacesRev(); }
        }
        if (patch.faceRecognitionEnabled !== undefined) db.config.faceRecognitionEnabled = !!patch.faceRecognitionEnabled;
        if (patch.faceScanMode !== undefined && VALID_SCAN_MODES.has(patch.faceScanMode)) {
            db.config.faceScanMode = patch.faceScanMode;
        }
        if (patch.trashRetentionDays !== undefined) {
            const v = parseInt(patch.trashRetentionDays, 10);
            if (!Number.isNaN(v)) db.config.trashRetentionDays = Math.max(1, Math.min(365, v));
        }
        if (patch.showHebrewDate !== undefined) db.config.showHebrewDate = !!patch.showHebrewDate;
        if (patch.sortByHebrewDate !== undefined) db.config.sortByHebrewDate = !!patch.sortByHebrewDate;
        if (patch.memoriesHebrewDate !== undefined) db.config.memoriesHebrewDate = !!patch.memoriesHebrewDate;
        if (patch.scanOnStartup !== undefined) db.config.scanOnStartup = !!patch.scanOnStartup;
        return save(true);
    },

    // --- Búsquedas O(1) ---
    getPhotoById(id) {
        return photosById.get(id) || null;
    },
    getPhotoByPath(p) {
        return photosByPath.get(p) || null;
    },

    addPhoto(photo) {
        const existing = photosByPath.get(photo.path);
        if (!existing) {
            db.photos.push(photo);
            indexAddPhoto(photo);
            bumpPhotosRev();
            bumpFacesRev();
            save();
            return true;
        } else {
            // Conservar campos "curados" por el usuario (favorito, papelera) al reescanear
            Object.assign(existing, photo, {
                favorite: existing.favorite,
                trashedAt: existing.trashedAt,
                originalPath: existing.originalPath
            });
            bumpPhotosRev();
            save();
            return false;
        }
    },

    removePhoto(photoPath) {
        const p = photosByPath.get(photoPath);
        if (!p) return Promise.resolve();
        const idSet = new Set([p.id]);
        const oldFaces = facesByPhotoId.get(p.id) || [];
        const oldFaceIds = oldFaces.map(f => f.id);
        db.photos = db.photos.filter(x => x !== p);
        oldFaces.forEach(f => facesById.delete(f.id));
        embeddingsStore.deleteMany(oldFaceIds);
        db.faces = db.faces.filter(f => f.photoId !== p.id);
        db.albums.forEach(a => {
            a.photoIds = a.photoIds.filter(id => !idSet.has(id));
            if (a.coverPhotoId && idSet.has(a.coverPhotoId)) a.coverPhotoId = a.photoIds[0] || null;
        });
        indexRemovePhoto(p);
        facesByPhotoId.delete(p.id);
        bumpPhotosRev();
        bumpFacesRev();
        return Promise.all([save(true), embeddingsStore.save(true)]);
    },

    // Igual que removePhoto pero para muchas rutas a la vez con un único guardado final.
    // Evita re-escribir todo el archivo N veces cuando el escaneo detecta N archivos borrados.
    removePhotosBatch(photoPaths) {
        if (!photoPaths || photoPaths.length === 0) return Promise.resolve();
        const pathSet = new Set(photoPaths);
        const toRemove = db.photos.filter(p => pathSet.has(p.path));
        if (toRemove.length === 0) return Promise.resolve();
        const idSet = new Set(toRemove.map(p => p.id));
        const removedFaceIds = [];
        toRemove.forEach(p => {
            (facesByPhotoId.get(p.id) || []).forEach(f => {
                facesById.delete(f.id);
                removedFaceIds.push(f.id);
            });
            indexRemovePhoto(p);
            facesByPhotoId.delete(p.id);
        });
        embeddingsStore.deleteMany(removedFaceIds);
        db.photos = db.photos.filter(p => !idSet.has(p.id));
        db.faces = db.faces.filter(f => !idSet.has(f.photoId));
        db.albums.forEach(a => {
            a.photoIds = a.photoIds.filter(id => !idSet.has(id));
            if (a.coverPhotoId && idSet.has(a.coverPhotoId)) a.coverPhotoId = a.photoIds[0] || null;
        });
        bumpPhotosRev();
        bumpFacesRev();
        return Promise.all([save(true), embeddingsStore.save(true)]);
    },

    toggleFavorite(ids, favorite) {
        let count = 0;
        ids.forEach(id => {
            const p = photosById.get(id);
            if (p) { p.favorite = favorite; count++; }
        });
        if (count > 0) bumpPhotosRev();
        save(true);
        return count;
    },

    updatePhotoDate(id, dateTaken) {
        const p = photosById.get(id);
        if (!p) return false;
        p.dateTaken = dateTaken;
        bumpPhotosRev();
        save(true);
        return true;
    },

    updatePhotoDates(ids, dateTaken) {
        let count = 0;
        ids.forEach(id => {
            const p = photosById.get(id);
            if (p) { p.dateTaken = dateTaken; count++; }
        });
        if (count > 0) bumpPhotosRev();
        save(true);
        return count;
    },

    // items: [{ id, trashPath }]
    markPhotosTrashed(items) {
        items.forEach(info => {
            const p = photosById.get(info.id);
            if (!p) return;
            photosByPath.delete(p.path);
            p.originalPath = p.path;
            p.path = info.trashPath;
            p.trashedAt = new Date().toISOString();
            photosByPath.set(p.path, p);
        });
        bumpPhotosRev();
        bumpFacesRev();
        return save(true);
    },

    // items: [{ id, restoredPath }]
    markPhotosRestored(items) {
        items.forEach(info => {
            const p = photosById.get(info.id);
            if (!p) return;
            photosByPath.delete(p.path);
            p.path = info.restoredPath;
            p.originalPath = null;
            p.trashedAt = null;
            photosByPath.set(p.path, p);
        });
        bumpPhotosRev();
        bumpFacesRev();
        return save(true);
    },

    deletePhotosPermanently(ids) {
        const idSet = new Set(ids);
        const toRemove = db.photos.filter(p => idSet.has(p.id));
        const removedFaceIds = [];
        toRemove.forEach(p => {
            (facesByPhotoId.get(p.id) || []).forEach(f => {
                facesById.delete(f.id);
                removedFaceIds.push(f.id);
            });
            indexRemovePhoto(p);
            facesByPhotoId.delete(p.id);
        });
        embeddingsStore.deleteMany(removedFaceIds);
        db.photos = db.photos.filter(p => !idSet.has(p.id));
        db.faces = db.faces.filter(f => !idSet.has(f.photoId));
        db.albums.forEach(a => {
            a.photoIds = a.photoIds.filter(id => !idSet.has(id));
            if (a.coverPhotoId && idSet.has(a.coverPhotoId)) a.coverPhotoId = a.photoIds[0] || null;
        });
        bumpPhotosRev();
        bumpFacesRev();
        return Promise.all([save(true), embeddingsStore.save(true)]);
    },

    getExpiredTrash(retentionDaysOverride) {
        const days = retentionDaysOverride !== undefined ? retentionDaysOverride : db.config.trashRetentionDays;
        const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
        return db.photos.filter(p => p.trashedAt && new Date(p.trashedAt).getTime() < cutoff);
    },

    addFace(face, embedding) {
        const siblings = facesByPhotoId.get(face.photoId) || [];
        const b2 = face.box;
        const exists = siblings.some(f => {
            const b1 = f.box;
            if (!b1 || !b2) return false;
            const x1 = Math.max(b1.x, b2.x);
            const y1 = Math.max(b1.y, b2.y);
            const x2 = Math.min(b1.x + b1.width, b2.x + b2.width);
            const y2 = Math.min(b1.y + b1.height, b2.y + b2.height);
            const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
            if (inter <= 0) return false;
            const union = (b1.width * b1.height) + (b2.width * b2.height) - inter;
            return union > 0 && (inter / union) > 0.5;
        });
        if (!exists) {
            const record = { ...face };
            const vec = embedding || (Array.isArray(record.descriptor) ? record.descriptor : null);
            delete record.descriptor;
            if (vec && vec.length > 0) {
                const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
                embeddingsStore.set(record.id, f32);
                record.dim = f32.length;
                if (!record.modelVersion) record.modelVersion = f32.length === 512 ? 'onnx_v2' : 'faceapi_v1';
                embeddingsStore.save();
            }
            db.faces.push(record);
            indexAddFace(record);
            bumpFacesRev();
            save();
            return true;
        }
        return false;
    },

    getFaceEmbedding(faceId) {
        return embeddingsStore.get(faceId);
    },

    getFacesForPhoto(photoId) {
        const list = facesByPhotoId.get(photoId) || [];
        return list.map(f => ({ ...f, name: f.name || (f.clusterId ? this.getClusterName(f.clusterId) : null) }));
    },

    getFaceById(faceId) {
        return facesById.get(faceId) || null;
    },

    clearFacesForPhoto(photoId) {
        const old = facesByPhotoId.get(photoId) || [];
        if (old.length === 0) return;
        const oldIds = old.map(f => f.id);
        old.forEach(f => facesById.delete(f.id));
        embeddingsStore.deleteMany(oldIds);
        db.faces = db.faces.filter(f => f.photoId !== photoId);
        facesByPhotoId.delete(photoId);
        bumpFacesRev();
        embeddingsStore.save();
        save();
    },

    setPhotoFacesScanned(photoId, scanned) {
        const photo = photosById.get(photoId);
        if (photo) {
            photo.facesScanned = scanned;
            if (scanned) {
                if (photo.faceRescanPreserveNames !== undefined) delete photo.faceRescanPreserveNames;
                if (photo.faceUpgradeSkipped !== undefined) delete photo.faceUpgradeSkipped;
            }
            save();
        }
    },

    markPhotoFaceUpgradeSkipped(photoId) {
        const photo = photosById.get(photoId);
        if (photo) {
            photo.facesScanned = true;
            photo.faceUpgradeSkipped = true;
            if (photo.faceRescanPreserveNames !== undefined) delete photo.faceRescanPreserveNames;
            save();
        }
    },

    markPhotosForFaceRescan({ onlyLegacy = false, preserveNames = true } = {}) {
        let marked = 0;
        for (const p of db.photos) {
            if (p.trashedAt || p.isVideo) continue;
            if (onlyLegacy) {
                const faces = facesByPhotoId.get(p.id) || [];
                const hasLegacy = faces.some(f => f.modelVersion !== 'onnx_v2' && f.dim !== 512);
                if (!hasLegacy) continue;
            } else if (p.faceUpgradeSkipped !== undefined) {
                delete p.faceUpgradeSkipped;
            }
            p.facesScanned = false;
            p.faceRescanPreserveNames = !!preserveNames;
            marked++;
        }
        if (marked > 0) bumpFacesRev();
        return save(true).then(() => marked);
    },

    getFaceStatusCounts() {
        let totalEligible = 0;
        let scannedCount = 0;
        let legacyCount = 0;
        let legacyQueuedCount = 0;
        for (const p of db.photos) {
            if (p.trashedAt || p.isVideo) continue;
            totalEligible++;
            if (p.facesScanned) scannedCount++;
            const faces = facesByPhotoId.get(p.id);
            if (!faces || faces.length === 0) continue;
            const hasLegacy = faces.some(f => f.modelVersion !== 'onnx_v2' && f.dim !== 512);
            if (!hasLegacy) continue;
            if (!p.facesScanned) legacyQueuedCount++;
            else if (!p.faceUpgradeSkipped) legacyCount++;
        }
        return {
            totalEligible,
            scannedCount,
            unscannedCount: totalEligible - scannedCount,
            legacyCount,
            legacyQueuedCount
        };
    },

    getLegacyFacesCount() {
        return this.getFaceStatusCounts().legacyCount;
    },

    getLegacyQueuedCount() {
        return this.getFaceStatusCounts().legacyQueuedCount;
    },

    updatePhotoDimensions(photoId, width, height) {
        const photo = photosById.get(photoId);
        if (photo) {
            photo.width = width;
            photo.height = height;
            save();
        }
    },

    setPhotoDuration(photoId, duration) {
        const photo = photosById.get(photoId);
        if (photo) {
            photo.duration = duration;
            save();
        }
    },

    setVideoThumbGenerated(photoId, generated) {
        const photo = photosById.get(photoId);
        if (photo) {
            photo.videoThumbGenerated = generated;
            save();
        }
    },

    updateFaceCluster(faceId, clusterId) {
        const face = facesById.get(faceId);
        if (face) {
            face.clusterId = clusterId;
            bumpFacesRev();
            save();
        }
    },

    ensureCluster(clusterId, name) {
        if (!clusterId || !name || name === 'Sin nombre') return;
        if (clusterNameById.has(clusterId)) return;
        db.clusters.push({ id: clusterId, name });
        clusterNameById.set(clusterId, name);
    },

    updateClusterName(clusterId, name) {
        let cluster = db.clusters.find(c => c.id === clusterId);
        if (!cluster) {
            cluster = { id: clusterId, name: name };
            db.clusters.push(cluster);
        } else {
            cluster.name = name;
        }
        clusterNameById.set(clusterId, name);

        db.faces.forEach(f => {
            if (f.clusterId === clusterId) {
                f.name = name;
            }
        });
        bumpFacesRev();
        return save(true);
    },

    addCannotLink(idA, idB) {
        if (!idA || !idB || idA === idB) return Promise.resolve(false);
        const a = idA < idB ? String(idA) : String(idB);
        const b = idA < idB ? String(idB) : String(idA);
        const exists = db.cannotLink.some(pair => Array.isArray(pair) && pair[0] === a && pair[1] === b);
        if (exists) return Promise.resolve(false);
        db.cannotLink.push([a, b]);
        bumpFacesRev();
        return save(true).then(() => true);
    },

    isCannotLink(idA, idB) {
        if (!idA || !idB || idA === idB) return false;
        const a = idA < idB ? String(idA) : String(idB);
        const b = idA < idB ? String(idB) : String(idA);
        return db.cannotLink.some(pair => Array.isArray(pair) && pair[0] === a && pair[1] === b);
    },

    getCannotLinkPairs() {
        return db.cannotLink;
    },

    removeFacesFromCluster(clusterId, faceIds) {
        if (!Array.isArray(faceIds) || faceIds.length === 0) return Promise.resolve({ removed: 0, newClusterId: null });
        const targetSet = new Set(faceIds);
        const moved = [];
        for (const f of db.faces) {
            if (!targetSet.has(f.id)) continue;
            if (clusterId && f.clusterId !== clusterId) continue;
            moved.push(f);
        }
        if (moved.length === 0) return Promise.resolve({ removed: 0, newClusterId: null });

        const newClusterId = `person_split_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        const prevIds = new Set();
        for (const f of moved) {
            if (f.clusterId) {
                prevIds.add(f.clusterId);
                if (!Array.isArray(f.excludedClusters)) f.excludedClusters = [];
                if (!f.excludedClusters.includes(f.clusterId)) f.excludedClusters.push(f.clusterId);
            }
            f.clusterId = newClusterId;
            f.name = null;
        }

        // Registrar cannotLink entre el nuevo grupo separado y cada grupo original
        for (const oldId of prevIds) {
            const a = oldId < newClusterId ? oldId : newClusterId;
            const b = oldId < newClusterId ? newClusterId : oldId;
            if (!db.cannotLink.some(p => p[0] === a && p[1] === b)) {
                db.cannotLink.push([a, b]);
            }
            // Limpiar metadata de cluster si quedó vacío
            const stillHasFaces = db.faces.some(f => f.clusterId === oldId);
            if (!stillHasFaces) {
                db.clusters = db.clusters.filter(c => c.id !== oldId);
                clusterNameById.delete(oldId);
            }
        }

        bumpFacesRev();
        return save(true).then(() => ({ removed: moved.length, newClusterId }));
    },

    mergeClusters(clusterIds, targetClusterId, targetName) {
        const idSet = new Set(clusterIds);
        const cleanName = (targetName && targetName !== 'Sin nombre') ? String(targetName).trim() : null;

        db.faces.forEach(f => {
            if (idSet.has(f.clusterId)) {
                f.clusterId = targetClusterId;
                f.name = cleanName;
            }
            if (Array.isArray(f.excludedClusters) && f.excludedClusters.length > 0) {
                f.excludedClusters = f.excludedClusters.filter(cid => cid !== targetClusterId && !idSet.has(cid));
                if (f.excludedClusters.length === 0) delete f.excludedClusters;
            }
        });

        db.clusters = db.clusters.filter(c => !idSet.has(c.id));
        for (const oldId of idSet) clusterNameById.delete(oldId);
        if (cleanName) {
            db.clusters.push({ id: targetClusterId, name: cleanName });
            clusterNameById.set(targetClusterId, cleanName);
        }

        // Remapear cannotLink para que los pares apuntando a clusters fusionados sigan válidos
        const remapped = [];
        const seen = new Set();
        for (const pair of db.cannotLink) {
            if (!Array.isArray(pair) || pair.length !== 2) continue;
            const x = idSet.has(pair[0]) ? targetClusterId : pair[0];
            const y = idSet.has(pair[1]) ? targetClusterId : pair[1];
            if (x === y) continue;
            const a = x < y ? x : y;
            const b = x < y ? y : x;
            const key = `${a}|${b}`;
            if (!seen.has(key)) {
                seen.add(key);
                remapped.push([a, b]);
            }
        }
        db.cannotLink = remapped;

        bumpFacesRev();
        return save(true);
    },

    getClusterName(clusterId) {
        return clusterNameById.get(clusterId) || null;
    },

    // --- Álbumes ---
    createAlbum(name) {
        const album = {
            id: `album_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
            name: (name || 'Álbum sin título').trim(),
            photoIds: [],
            coverPhotoId: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };
        db.albums.push(album);
        save(true);
        return album;
    },

    getAlbum(id) {
        return db.albums.find(a => a.id === id) || null;
    },

    renameAlbum(id, name) {
        const album = db.albums.find(a => a.id === id);
        if (!album) return null;
        album.name = (name || '').trim() || album.name;
        album.updatedAt = new Date().toISOString();
        save(true);
        return album;
    },

    deleteAlbum(id) {
        const existed = db.albums.some(a => a.id === id);
        db.albums = db.albums.filter(a => a.id !== id);
        return save(true).then(() => existed);
    },

    addPhotosToAlbum(id, photoIds) {
        const album = db.albums.find(a => a.id === id);
        if (!album) return null;
        const existing = new Set(album.photoIds);
        photoIds.forEach(pid => existing.add(pid));
        album.photoIds = Array.from(existing);
        if (!album.coverPhotoId && album.photoIds.length > 0) album.coverPhotoId = album.photoIds[0];
        album.updatedAt = new Date().toISOString();
        save(true);
        return album;
    },

    removePhotosFromAlbum(id, photoIds) {
        const album = db.albums.find(a => a.id === id);
        if (!album) return null;
        const toRemove = new Set(photoIds);
        album.photoIds = album.photoIds.filter(pid => !toRemove.has(pid));
        if (album.coverPhotoId && toRemove.has(album.coverPhotoId)) {
            album.coverPhotoId = album.photoIds[0] || null;
        }
        album.updatedAt = new Date().toISOString();
        save(true);
        return album;
    },

    setAlbumCover(id, photoId) {
        const album = db.albums.find(a => a.id === id);
        if (!album) return null;
        album.coverPhotoId = photoId;
        save(true);
        return album;
    },

    saveDeferred() {
        return save(false);
    },

    saveAll() {
        return Promise.all([save(true), embeddingsStore.save(true)]);
    }
};

// Almacén binario de embeddings faciales (Float32) fuera de db.json.
// Formato:
//   Header (16 bytes): magic 'LPEM' (4B) | version uint32LE (1) | count uint32LE | reserved uint32LE (0)
//   Por registro:      idLen uint16LE | idUtf8 (idLen bytes) | dim uint16LE | Float32LE[dim]

const os = require('os');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { APP_DATA_DIR, EMBEDDINGS_PATH } = require('./paths');

const TMP_PATH = `${EMBEDDINGS_PATH}.tmp`;
const MAGIC = 'LPEM';
const FORMAT_VERSION = 1;
const HEADER_SIZE = 16;
const IS_LE = os.endianness() === 'LE';

let store = new Map(); // faceId -> Float32Array
let dirty = false;

let isWriting = false;
let writeQueued = false;
let lastSaveTime = 0;
let throttleTimer = null;
let pendingWaiters = [];
const THROTTLE_MS = 25000;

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

function serializeBuffer() {
    let totalSize = HEADER_SIZE;
    const entries = [];
    for (const [id, vec] of store.entries()) {
        if (!vec || typeof vec.length !== 'number' || vec.length === 0) continue;
        const idBuf = Buffer.from(String(id), 'utf8');
        if (idBuf.length > 65535 || vec.length > 65535) continue;
        totalSize += 2 + idBuf.length + 2 + vec.length * 4;
        entries.push([idBuf, vec]);
    }

    const buf = Buffer.allocUnsafe(totalSize);
    buf.write(MAGIC, 0, 4, 'ascii');
    buf.writeUInt32LE(FORMAT_VERSION, 4);
    buf.writeUInt32LE(entries.length, 8);
    buf.writeUInt32LE(0, 12);

    let offset = HEADER_SIZE;
    for (let i = 0; i < entries.length; i++) {
        const [idBuf, vec] = entries[i];
        const dim = vec.length;
        buf.writeUInt16LE(idBuf.length, offset);
        offset += 2;
        idBuf.copy(buf, offset);
        offset += idBuf.length;
        buf.writeUInt16LE(dim, offset);
        offset += 2;
        if (IS_LE && vec instanceof Float32Array) {
            Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).copy(buf, offset);
            offset += vec.byteLength;
        } else {
            for (let k = 0; k < dim; k++) {
                buf.writeFloatLE(vec[k], offset);
                offset += 4;
            }
        }
    }
    return buf;
}

function parseBuffer(buf) {
    const map = new Map();
    if (!buf || buf.length < HEADER_SIZE) return map;
    if (buf.toString('ascii', 0, 4) !== MAGIC) {
        throw new Error('Header inválido en embeddings.bin');
    }
    const version = buf.readUInt32LE(4);
    if (version !== FORMAT_VERSION) {
        throw new Error(`Versión no soportada en embeddings.bin: ${version}`);
    }
    const count = buf.readUInt32LE(8);
    let offset = HEADER_SIZE;
    for (let i = 0; i < count; i++) {
        if (offset + 4 > buf.length) break;
        const idLen = buf.readUInt16LE(offset);
        offset += 2;
        if (offset + idLen + 2 > buf.length) break;
        const id = buf.toString('utf8', offset, offset + idLen);
        offset += idLen;
        const dim = buf.readUInt16LE(offset);
        offset += 2;
        const byteLen = dim * 4;
        if (offset + byteLen > buf.length) break;
        const vec = new Float32Array(dim);
        if (IS_LE) {
            buf.copy(Buffer.from(vec.buffer), 0, offset, offset + byteLen);
        } else {
            for (let k = 0; k < dim; k++) {
                vec[k] = buf.readFloatLE(offset + k * 4);
            }
        }
        offset += byteLen;
        map.set(id, vec);
    }
    return map;
}

function load() {
    store = new Map();
    if (!fs.existsSync(EMBEDDINGS_PATH)) {
        dirty = false;
        return 0;
    }
    try {
        const buf = fs.readFileSync(EMBEDDINGS_PATH);
        store = parseBuffer(buf);
        dirty = false;
        console.log(`[embeddings] Cargados ${store.size} embeddings desde embeddings.bin.`);
    } catch (e) {
        console.error('[embeddings] ERROR leyendo embeddings.bin:', e.message);
        try {
            const backup = path.join(APP_DATA_DIR, `embeddings.bin.corrupto-${Date.now()}.bak`);
            fs.copyFileSync(EMBEDDINGS_PATH, backup);
            console.error(`[embeddings] Respaldo guardado en: ${backup}`);
        } catch (be) {}
        store = new Map();
        dirty = false;
    }
    return store.size;
}

function saveSync() {
    try {
        fs.mkdirSync(APP_DATA_DIR, { recursive: true });
        const buf = serializeBuffer();
        fs.writeFileSync(TMP_PATH, buf);
        fs.renameSync(TMP_PATH, EMBEDDINGS_PATH);
        lastSaveTime = Date.now();
        dirty = false;
    } catch (e) {
        console.error('[embeddings] Error guardando embeddings.bin (sync):', e.message);
    }
}

async function doWrite() {
    if (!dirty && fs.existsSync(EMBEDDINGS_PATH)) return;
    try {
        await fsp.mkdir(APP_DATA_DIR, { recursive: true });
        dirty = false;
        const buf = serializeBuffer();
        await fsp.writeFile(TMP_PATH, buf);
        await renameWithRetry(TMP_PATH, EMBEDDINGS_PATH);
        lastSaveTime = Date.now();
    } catch (e) {
        dirty = true;
        console.error('[embeddings] Error guardando embeddings.bin:', e.message);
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
        if (writeQueued) runWriteLoop();
    }
}

function enqueueWrite(trackPromise = false) {
    writeQueued = true;
    let p = Promise.resolve();
    if (trackPromise) p = new Promise(resolve => pendingWaiters.push(resolve));
    if (!isWriting) runWriteLoop();
    return p;
}

function save(force = false) {
    if (force) {
        if (throttleTimer) { clearTimeout(throttleTimer); throttleTimer = null; }
        if (!dirty && !isWriting && !writeQueued && fs.existsSync(EMBEDDINGS_PATH)) {
            return Promise.resolve();
        }
        return enqueueWrite(true);
    }
    if (!dirty) return Promise.resolve();
    const elapsed = Date.now() - lastSaveTime;
    if (!isWriting && !writeQueued && elapsed >= THROTTLE_MS) {
        return enqueueWrite(false);
    }
    if (!throttleTimer) {
        const delay = Math.max(300, THROTTLE_MS - Math.max(0, elapsed));
        throttleTimer = setTimeout(() => {
            throttleTimer = null;
            if (dirty) enqueueWrite(false);
        }, delay);
    }
    return Promise.resolve();
}

function get(faceId) {
    return store.get(faceId) || null;
}

function has(faceId) {
    return store.has(faceId);
}

function set(faceId, vec) {
    if (!faceId || !vec) return false;
    const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
    store.set(faceId, f32);
    dirty = true;
    return true;
}

function del(faceId) {
    if (store.delete(faceId)) {
        dirty = true;
        return true;
    }
    return false;
}

function deleteMany(ids) {
    if (!ids) return 0;
    let removed = 0;
    for (const id of ids) {
        if (store.delete(id)) removed++;
    }
    if (removed > 0) dirty = true;
    return removed;
}

function pruneToValidIds(validIdSet) {
    let removed = 0;
    for (const id of store.keys()) {
        if (!validIdSet.has(id)) {
            store.delete(id);
            removed++;
        }
    }
    if (removed > 0) dirty = true;
    return removed;
}

function size() {
    return store.size;
}

module.exports = {
    load,
    get,
    has,
    set,
    delete: del,
    deleteMany,
    pruneToValidIds,
    size,
    save,
    saveSync
};

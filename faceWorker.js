// Worker hijo dedicado para reconocimiento facial ONNX (SCRFD-2.5G-KPS + EdgeFace-XS).
// Corre con prioridad baja del SO, hilos limitados y sharp.cache(false) para no pesar a la PC.

const os = require('os');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
sharp.cache(false);
sharp.concurrency(1);

const ort = require('onnxruntime-node');
const {
    estimateSimilarityTransform,
    warpAffineBilinearRGB,
    cropFallbackRGB,
    computeFaceQuality,
    l2Normalize
} = require('./faceAlign');

const MODE_CONFIG = {
    eco: {
        detInputSize: 480,
        priorityKey: 'PRIORITY_LOW',
        threads: () => 1
    },
    balanced: {
        detInputSize: 640,
        priorityKey: 'PRIORITY_BELOW_NORMAL',
        threads: () => Math.min(2, Math.max(1, Math.floor(os.cpus().length / 2)))
    },
    fast: {
        detInputSize: 640,
        priorityKey: 'PRIORITY_BELOW_NORMAL',
        threads: () => Math.min(4, Math.max(2, Math.floor(os.cpus().length * 0.6)))
    }
};

const FEAT_STRIDES = [8, 16, 32];
const NUM_ANCHORS = 2;
const DET_CONF_THRESHOLD = 0.50;
const NMS_THRESHOLD = 0.40;
const MAX_FACES_PER_PHOTO = 25;

let detSession = null;
let recSession = null;
let detInputName = 'input';
let recInputName = 'input';
let activeMode = 'balanced';
let activeDetSize = 640;
let activeModelsDir = path.join(__dirname, 'models');

let detTensorBuf = null;
let recTensorBuf = new Float32Array(3 * 112 * 112);
const anchorCache = new Map();

function applyPriority(priorityKey) {
    try {
        const prios = os.constants && os.constants.priority;
        if (!prios) return;
        const val = prios[priorityKey] !== undefined ? prios[priorityKey] : prios.PRIORITY_BELOW_NORMAL;
        if (typeof val === 'number') os.setPriority(0, val);
    } catch (e) {
        // No todos los entornos permiten cambiar prioridad; ignorar silenciosamente
    }
}

function getAnchors(size) {
    let cached = anchorCache.get(size);
    if (cached) return cached;

    let total = 0;
    for (const stride of FEAT_STRIDES) {
        const fm = Math.ceil(size / stride);
        total += fm * fm * NUM_ANCHORS;
    }

    const cx = new Float32Array(total);
    const cy = new Float32Array(total);
    const st = new Float32Array(total);
    let idx = 0;
    for (const stride of FEAT_STRIDES) {
        const fm = Math.ceil(size / stride);
        for (let y = 0; y < fm; y++) {
            const py = y * stride;
            for (let x = 0; x < fm; x++) {
                const px = x * stride;
                for (let a = 0; a < NUM_ANCHORS; a++) {
                    cx[idx] = px;
                    cy[idx] = py;
                    st[idx] = stride;
                    idx++;
                }
            }
        }
    }

    cached = { cx, cy, st, total };
    anchorCache.set(size, cached);
    return cached;
}

async function initSessions(mode, modelsDir) {
    const safeMode = MODE_CONFIG[mode] ? mode : 'balanced';
    const cfg = MODE_CONFIG[safeMode];
    activeMode = safeMode;
    activeDetSize = cfg.detInputSize;
    if (modelsDir) activeModelsDir = modelsDir;

    applyPriority(cfg.priorityKey);

    const threads = cfg.threads();
    const sessionOpts = {
        executionProviders: ['cpu'],
        graphOptimizationLevel: 'all',
        intraOpNumThreads: threads,
        interOpNumThreads: 1,
        enableMemPattern: true,
        enableCpuMemArena: true
    };

    const detPath = path.join(activeModelsDir, 'scrfd_2.5g_kps.onnx');
    const recPath = path.join(activeModelsDir, 'edgeface_xs_gamma_06.onnx');

    detSession = null;
    recSession = null;

    detSession = await ort.InferenceSession.create(detPath, sessionOpts);
    recSession = await ort.InferenceSession.create(recPath, sessionOpts);

    detInputName = detSession.inputNames[0] || 'input';
    recInputName = recSession.inputNames[0] || 'input';

    detTensorBuf = new Float32Array(3 * activeDetSize * activeDetSize);
    getAnchors(activeDetSize);

    return {
        mode: activeMode,
        detInputSize: activeDetSize,
        threads
    };
}

function nms(dets, threshold) {
    const order = dets.map((_, i) => i).sort((a, b) => dets[b].score - dets[a].score);
    const areas = dets.map(d => (d.x2 - d.x1 + 1) * (d.y2 - d.y1 + 1));
    const suppressed = new Uint8Array(dets.length);
    const keep = [];

    for (let i = 0; i < order.length; i++) {
        const idx = order[i];
        if (suppressed[idx]) continue;
        keep.push(idx);
        const a = dets[idx];
        for (let j = i + 1; j < order.length; j++) {
            const jdx = order[j];
            if (suppressed[jdx]) continue;
            const b = dets[jdx];
            const xx1 = Math.max(a.x1, b.x1);
            const yy1 = Math.max(a.y1, b.y1);
            const xx2 = Math.min(a.x2, b.x2);
            const yy2 = Math.min(a.y2, b.y2);
            const w = Math.max(0, xx2 - xx1 + 1);
            const h = Math.max(0, yy2 - yy1 + 1);
            const inter = w * h;
            if (inter <= 0) continue;
            const iou = inter / (areas[idx] + areas[jdx] - inter);
            if (iou > threshold) suppressed[jdx] = 1;
        }
    }
    return keep;
}

function fillScrfdTensor(rgbBuf, imgW, imgH, detSize) {
    const plane = detSize * detSize;
    const plane2 = plane * 2;
    const padVal = -127.5 / 128.0; // (0 - 127.5) / 128.0
    const scale = 1.0 / 128.0;

    let src = 0;
    for (let y = 0; y < imgH; y++) {
        const rowStart = y * detSize;
        let dst = rowStart;
        for (let x = 0; x < imgW; x++) {
            detTensorBuf[dst] = (rgbBuf[src] - 127.5) * scale;
            detTensorBuf[dst + plane] = (rgbBuf[src + 1] - 127.5) * scale;
            detTensorBuf[dst + plane2] = (rgbBuf[src + 2] - 127.5) * scale;
            src += 3;
            dst++;
        }
        if (imgW < detSize) {
            const rowEnd = rowStart + detSize;
            detTensorBuf.fill(padVal, dst, rowEnd);
            detTensorBuf.fill(padVal, dst + plane, rowEnd + plane);
            detTensorBuf.fill(padVal, dst + plane2, rowEnd + plane2);
        }
    }
    if (imgH < detSize) {
        const padStart = imgH * detSize;
        detTensorBuf.fill(padVal, padStart, plane);
        detTensorBuf.fill(padVal, padStart + plane, plane2);
        detTensorBuf.fill(padVal, padStart + plane2, plane + plane2);
    }
}

function fillEdgeFaceTensor(alignedRgb112) {
    const plane = 112 * 112;
    const scale = 1.0 / 127.5;
    let src = 0;
    for (let i = 0; i < plane; i++) {
        recTensorBuf[i] = (alignedRgb112[src] - 127.5) * scale;
        recTensorBuf[i + plane] = (alignedRgb112[src + 1] - 127.5) * scale;
        recTensorBuf[i + plane * 2] = (alignedRgb112[src + 2] - 127.5) * scale;
        src += 3;
    }
}

function decodeScrfdOutputs(outputs, detSize, imgW, imgH) {
    const values = Object.values(outputs);
    let locTensor = null;
    let confTensor = null;
    let kpsTensor = null;

    if (values.length === 3) {
        for (const t of values) {
            const dims = t.dims;
            const lastDim = dims[dims.length - 1];
            if (lastDim === 4) locTensor = t;
            else if (lastDim === 1) confTensor = t;
            else if (lastDim === 10) kpsTensor = t;
        }
    }

    const candidates = [];

    if (locTensor && confTensor && kpsTensor) {
        const { cx, cy, st, total } = getAnchors(detSize);
        const loc = locTensor.data;
        const conf = confTensor.data;
        const kps = kpsTensor.data;
        const n = Math.min(total, conf.length);

        for (let i = 0; i < n; i++) {
            const score = conf[i];
            if (score < DET_CONF_THRESHOLD) continue;
            const s = st[i];
            const ax = cx[i];
            const ay = cy[i];

            const lOff = i * 4;
            const x1 = ax - loc[lOff] * s;
            const y1 = ay - loc[lOff + 1] * s;
            const x2 = ax + loc[lOff + 2] * s;
            const y2 = ay + loc[lOff + 3] * s;

            const kOff = i * 10;
            const landmarks = [
                [ax + kps[kOff] * s, ay + kps[kOff + 1] * s],
                [ax + kps[kOff + 2] * s, ay + kps[kOff + 3] * s],
                [ax + kps[kOff + 4] * s, ay + kps[kOff + 5] * s],
                [ax + kps[kOff + 6] * s, ay + kps[kOff + 7] * s],
                [ax + kps[kOff + 8] * s, ay + kps[kOff + 9] * s]
            ];

            candidates.push({
                x1: Math.max(0, Math.min(imgW, x1)),
                y1: Math.max(0, Math.min(imgH, y1)),
                x2: Math.max(0, Math.min(imgW, x2)),
                y2: Math.max(0, Math.min(imgH, y2)),
                score,
                landmarks
            });
        }
    } else if (values.length === 9) {
        // Fallback para exports SCRFD de 9 tensores (3 scores + 3 bboxes + 3 kps por stride)
        const scoresList = [];
        const bboxesList = [];
        const kpsList = [];
        for (const t of values) {
            const lastDim = t.dims[t.dims.length - 1];
            if (lastDim === 1) scoresList.push(t);
            else if (lastDim === 4) bboxesList.push(t);
            else if (lastDim === 10) kpsList.push(t);
        }
        const sortByCountDesc = (a, b) => b.data.length / b.dims[b.dims.length - 1] - a.data.length / a.dims[a.dims.length - 1];
        scoresList.sort(sortByCountDesc);
        bboxesList.sort(sortByCountDesc);
        kpsList.sort(sortByCountDesc);

        for (let l = 0; l < FEAT_STRIDES.length && l < scoresList.length; l++) {
            const stride = FEAT_STRIDES[l];
            const fm = Math.ceil(detSize / stride);
            const conf = scoresList[l].data;
            const loc = bboxesList[l].data;
            const kps = kpsList[l].data;
            let i = 0;
            for (let y = 0; y < fm; y++) {
                const ay = y * stride;
                for (let x = 0; x < fm; x++) {
                    const ax = x * stride;
                    for (let a = 0; a < NUM_ANCHORS; a++) {
                        if (i >= conf.length) break;
                        const score = conf[i];
                        if (score >= DET_CONF_THRESHOLD) {
                            const lOff = i * 4;
                            const kOff = i * 10;
                            candidates.push({
                                x1: Math.max(0, Math.min(imgW, ax - loc[lOff] * stride)),
                                y1: Math.max(0, Math.min(imgH, ay - loc[lOff + 1] * stride)),
                                x2: Math.max(0, Math.min(imgW, ax + loc[lOff + 2] * stride)),
                                y2: Math.max(0, Math.min(imgH, ay + loc[lOff + 3] * stride)),
                                score,
                                landmarks: [
                                    [ax + kps[kOff] * stride, ay + kps[kOff + 1] * stride],
                                    [ax + kps[kOff + 2] * stride, ay + kps[kOff + 3] * stride],
                                    [ax + kps[kOff + 4] * stride, ay + kps[kOff + 5] * stride],
                                    [ax + kps[kOff + 6] * stride, ay + kps[kOff + 7] * stride],
                                    [ax + kps[kOff + 8] * stride, ay + kps[kOff + 9] * stride]
                                ]
                            });
                        }
                        i++;
                    }
                }
            }
        }
    } else {
        throw new Error(`Formato de salida SCRFD inesperado (${values.length} tensores)`);
    }

    if (candidates.length === 0) return [];
    const keptIdx = nms(candidates, NMS_THRESHOLD);
    const kept = keptIdx.map(idx => candidates[idx]);
    kept.sort((a, b) => {
        const areaA = (a.x2 - a.x1) * (a.y2 - a.y1);
        const areaB = (b.x2 - b.x1) * (b.y2 - b.y1);
        return (areaB * b.score) - (areaA * a.score);
    });
    return kept.slice(0, MAX_FACES_PER_PHOTO);
}

async function decodeImageBuffer(srcPath, maxSize, needsRotate) {
    let pipe = sharp(srcPath, { failOn: 'none', limitInputPixels: 100000000 });
    if (needsRotate) pipe = pipe.rotate();
    const { data, info } = await pipe
        .resize(maxSize, maxSize, { fit: 'inside', withoutEnlargement: true })
        .removeAlpha()
        .toColorspace('srgb')
        .raw()
        .toBuffer({ resolveWithObject: true });
    // Fotos antiguas en blanco y negro (1 canal): expandir a RGB de 3 canales para ONNX
    if (info.channels === 1) {
        const pxCount = info.width * info.height;
        const rgb = Buffer.allocUnsafe(pxCount * 3);
        for (let i = 0; i < pxCount; i++) {
            const v = data[i];
            const dst = i * 3;
            rgb[dst] = v;
            rgb[dst + 1] = v;
            rgb[dst + 2] = v;
        }
        return { data: rgb, width: info.width, height: info.height, channels: 3 };
    }
    return { data, width: info.width, height: info.height, channels: info.channels };
}

async function processPhoto(msg) {
    const startMs = Date.now();
    const { filePath, thumb1600Path, origWidth, origHeight } = msg;

    const useThumb = Boolean(thumb1600Path && fs.existsSync(thumb1600Path));
    const srcPath = useThumb ? thumb1600Path : filePath;
    if (!srcPath || !fs.existsSync(srcPath)) {
        return { faces: [], elapsedMs: Date.now() - startMs, skipped: true };
    }
    try {
        if (fs.statSync(srcPath).size === 0) {
            return { faces: [], elapsedMs: Date.now() - startMs, skipped: true };
        }
    } catch (e) {
        return { faces: [], elapsedMs: Date.now() - startMs, skipped: true };
    }

    const detSize = activeDetSize;
    const detImg = await decodeImageBuffer(srcPath, detSize, !useThumb);
    const imgW = detImg.width;
    const imgH = detImg.height;
    if (imgW < 24 || imgH < 24 || detImg.channels !== 3) {
        return { faces: [], elapsedMs: Date.now() - startMs };
    }

    fillScrfdTensor(detImg.data, imgW, imgH, detSize);
    const detTensor = new ort.Tensor('float32', detTensorBuf, [1, 3, detSize, detSize]);
    const detOutputs = await detSession.run({ [detInputName]: detTensor });
    const detections = decodeScrfdOutputs(detOutputs, detSize, imgW, imgH);

    if (detections.length === 0) {
        return { faces: [], elapsedMs: Date.now() - startMs };
    }

    // Upgrade de recorte HD si hay caras pequeñas en una foto grande (mejora fotos grupales)
    const baseW = (origWidth && origWidth > 0) ? origWidth : imgW;
    const baseH = (origHeight && origHeight > 0) ? origHeight : imgH;
    const hasSmallFace = detections.some(d => Math.min(d.x2 - d.x1, d.y2 - d.y1) < 90);
    let alignImg = detImg;
    if (hasSmallFace && Math.max(baseW, baseH) > detSize * 1.35) {
        try {
            const hd = await decodeImageBuffer(srcPath, 1600, !useThumb);
            if (hd.channels === 3 && hd.width > imgW) {
                alignImg = hd;
            }
        } catch (e) {
            // Si falla la decodificación HD, seguimos con detImg
        }
    }

    const sxAlign = alignImg.width / imgW;
    const syAlign = alignImg.height / imgH;
    const sxOrig = baseW / imgW;
    const syOrig = baseH / imgH;
    const minAllowedFacePx = Math.max(baseW, baseH) < 300 ? 16 : 28;

    const faces = [];
    for (const det of detections) {
        const bw = det.x2 - det.x1;
        const bh = det.y2 - det.y1;
        if (bw < 8 || bh < 8) continue;

        const origBoxW = bw * sxOrig;
        const origBoxH = bh * syOrig;
        if (Math.min(origBoxW, origBoxH) < minAllowedFacePx) continue;

        const lmAlign = det.landmarks.map(([lx, ly]) => [lx * sxAlign, ly * syAlign]);
        const eyeDist = Math.hypot(lmAlign[1][0] - lmAlign[0][0], lmAlign[1][1] - lmAlign[0][1]);
        if (eyeDist < 4) continue;

        const xf = estimateSimilarityTransform(lmAlign);
        const aligned112 = xf
            ? warpAffineBilinearRGB(alignImg.data, alignImg.width, alignImg.height, xf.M_inv, 112)
            : cropFallbackRGB(alignImg.data, alignImg.width, alignImg.height, {
                x1: det.x1 * sxAlign,
                y1: det.y1 * syAlign,
                x2: det.x2 * sxAlign,
                y2: det.y2 * syAlign
            }, 112);

        const q = computeFaceQuality(aligned112, det.landmarks, origBoxW, origBoxH, det.score);
        if (q.quality < 0.18 && q.sharpness < 0.12) continue;

        fillEdgeFaceTensor(aligned112);
        const recTensor = new ort.Tensor('float32', recTensorBuf, [1, 3, 112, 112]);
        const recOutputs = await recSession.run({ [recInputName]: recTensor });
        const embTensor = Object.values(recOutputs)[0];
        const normEmb = l2Normalize(embTensor.data);
        const embB64 = Buffer.from(normEmb.buffer, normEmb.byteOffset, normEmb.byteLength).toString('base64');

        const nx = Math.max(0, Math.min(1, det.x1 / imgW));
        const ny = Math.max(0, Math.min(1, det.y1 / imgH));
        const nw = Math.max(0, Math.min(1 - nx, bw / imgW));
        const nh = Math.max(0, Math.min(1 - ny, bh / imgH));

        faces.push({
            box: { x: nx, y: ny, width: nw, height: nh },
            detScore: Math.round(det.score * 1000) / 1000,
            quality: q.quality,
            sharpness: q.sharpness,
            poseScore: q.poseScore,
            sizeScore: q.sizeScore,
            embeddingB64: embB64
        });
    }

    return {
        faces,
        elapsedMs: Date.now() - startMs,
        usedHdCrop: alignImg !== detImg
    };
}

function sendMsg(payload) {
    if (typeof process.send === 'function') {
        try { process.send(payload); } catch (e) {}
    }
}

let currentReqId = null;

process.on('uncaughtException', (err) => {
    const reqId = currentReqId;
    currentReqId = null;
    sendMsg({ type: 'error', reqId, message: (err && err.message) ? err.message : String(err) });
});

process.on('unhandledRejection', (err) => {
    const reqId = currentReqId;
    currentReqId = null;
    sendMsg({ type: 'error', reqId, message: (err && err.message) ? err.message : String(err) });
});

process.on('message', async (msg) => {
    if (!msg || !msg.type) return;
    if (msg.type === 'init') {
        try {
            const info = await initSessions(msg.mode, msg.modelsDir);
            sendMsg({ type: 'ready', info });
        } catch (err) {
            sendMsg({ type: 'error', stage: 'init', message: err.message });
        }
    } else if (msg.type === 'reconfigure') {
        try {
            const info = await initSessions(msg.mode, msg.modelsDir || activeModelsDir);
            sendMsg({ type: 'reconfigured', info });
        } catch (err) {
            sendMsg({ type: 'error', reqId: msg.reqId, message: err.message });
        }
    } else if (msg.type === 'process') {
        currentReqId = msg.reqId;
        try {
            if (!detSession || !recSession) {
                throw new Error('ONNX sessions not initialized');
            }
            const res = await processPhoto(msg);
            sendMsg({ type: 'result', reqId: msg.reqId, ...res });
        } catch (err) {
            sendMsg({ type: 'error', reqId: msg.reqId, message: err.message });
        } finally {
            if (currentReqId === msg.reqId) currentReqId = null;
        }
    } else if (msg.type === 'shutdown') {
        detSession = null;
        recSession = null;
        process.exit(0);
    }
});

// Evitar salida silenciosa si el padre muere
process.on('disconnect', () => {
    process.exit(0);
});

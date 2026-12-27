// Alineación facial 5-puntos (Umeyama 1991) + warping bilineal RGB + quality-gating.
// JS puro sin OpenCV ni dependencias nativas.

const ARCFACE_REF_112 = [
    [38.2946, 51.6963], // ojo izq
    [73.5318, 51.5014], // ojo der
    [56.0252, 71.7366], // nariz
    [41.5493, 92.3655], // comisura izq
    [70.7299, 92.2041]  // comisura der
];

function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

// SVD exacta para matriz real 2×2: A = U * diag(s1, s2) * V^T (con s1 >= s2 >= 0)
function svd2x2(a, b, c, d) {
    // A^T * A = [[p, q], [q, r]]
    const p = a * a + c * c;
    const q = a * b + c * d;
    const r = b * b + d * d;

    const theta = 0.5 * Math.atan2(2 * q, p - r);
    const cv = Math.cos(theta);
    const sv = Math.sin(theta);

    // V = [[cv, -sv], [sv, cv]]
    const b00 = a * cv + b * sv;
    const b01 = -a * sv + b * cv;
    const b10 = c * cv + d * sv;
    const b11 = -c * sv + d * cv;

    const s0 = Math.hypot(b00, b10);
    const s1 = Math.hypot(b01, b11);

    let u00, u10, u01, u11;
    if (s0 > 1e-12) {
        u00 = b00 / s0;
        u10 = b10 / s0;
    } else {
        u00 = 1;
        u10 = 0;
    }

    if (s1 > 1e-12) {
        u01 = b01 / s1;
        u11 = b11 / s1;
    } else {
        u01 = -u10;
        u11 = u00;
    }

    return {
        U: [[u00, u01], [u10, u11]],
        S: [s0, s1],
        Vt: [[cv, sv], [-sv, cv]]
    };
}

/**
 * Estima la transformación de similitud 2D (rotación + escala uniforme + traslación)
 * que mapea los 5 landmarks origen sobre `dst5` (por defecto ArcFace 112x112).
 * Devuelve `{ M, M_inv }` como arrays [a, b, tx, c, d, ty], o null si es degenerado.
 */
function estimateSimilarityTransform(src5, dst5 = ARCFACE_REF_112) {
    if (!Array.isArray(src5) || src5.length !== 5 || !Array.isArray(dst5) || dst5.length !== 5) {
        return null;
    }

    let smx = 0, smy = 0, dmx = 0, dmy = 0;
    for (let i = 0; i < 5; i++) {
        smx += src5[i][0];
        smy += src5[i][1];
        dmx += dst5[i][0];
        dmy += dst5[i][1];
    }
    smx /= 5; smy /= 5; dmx /= 5; dmy /= 5;

    let cov00 = 0, cov01 = 0, cov10 = 0, cov11 = 0;
    let srcVar = 0;
    for (let i = 0; i < 5; i++) {
        const sx = src5[i][0] - smx;
        const sy = src5[i][1] - smy;
        const dx = dst5[i][0] - dmx;
        const dy = dst5[i][1] - dmy;
        cov00 += dx * sx;
        cov01 += dx * sy;
        cov10 += dy * sx;
        cov11 += dy * sy;
        srcVar += sx * sx + sy * sy;
    }
    cov00 /= 5; cov01 /= 5; cov10 /= 5; cov11 /= 5;
    srcVar /= 5;

    if (!Number.isFinite(srcVar) || srcVar < 1e-6) return null;

    const detCov = cov00 * cov11 - cov01 * cov10;
    const dSign = detCov < 0 ? -1 : 1;

    const { U, S, Vt } = svd2x2(cov00, cov01, cov10, cov11);
    const maxS = Math.max(S[0], S[1]);
    if (!Number.isFinite(maxS) || maxS < 1e-9) return null;

    // R = U * diag(1, dSign) * Vt
    const u00 = U[0][0], u01 = U[0][1] * dSign;
    const u10 = U[1][0], u11 = U[1][1] * dSign;
    let r00 = u00 * Vt[0][0] + u01 * Vt[1][0];
    let r01 = u00 * Vt[0][1] + u01 * Vt[1][1];
    let r10 = u10 * Vt[0][0] + u11 * Vt[1][0];
    let r11 = u10 * Vt[0][1] + u11 * Vt[1][1];

    // Si det(R) < 0, evitar reflexión
    if (r00 * r11 - r01 * r10 < 0) {
        const u01f = -U[0][1], u11f = -U[1][1];
        r00 = U[0][0] * Vt[0][0] + u01f * Vt[1][0];
        r01 = U[0][0] * Vt[0][1] + u01f * Vt[1][1];
        r10 = U[1][0] * Vt[0][0] + u11f * Vt[1][0];
        r11 = U[1][0] * Vt[0][1] + u11f * Vt[1][1];
    }

    const scale = (S[0] + S[1] * dSign) / srcVar;
    if (!Number.isFinite(scale) || scale <= 1e-6) return null;

    const a = r00 * scale;
    const b = r01 * scale;
    const c = r10 * scale;
    const d = r11 * scale;
    const tx = dmx - (a * smx + b * smy);
    const ty = dmy - (c * smx + d * smy);

    const detM = a * d - b * c;
    if (!Number.isFinite(detM) || Math.abs(detM) < 1e-12) return null;

    const invA = d / detM;
    const invB = -b / detM;
    const invC = -c / detM;
    const invD = a / detM;
    const invTx = -(invA * tx + invB * ty);
    const invTy = -(invC * tx + invD * ty);

    return {
        M: [a, b, tx, c, d, ty],
        M_inv: [invA, invB, invTx, invC, invD, invTy]
    };
}

function warpAffineBilinearRGB(rgbBuf, srcW, srcH, M_inv, outSize = 112) {
    const out = new Uint8Array(outSize * outSize * 3);
    const [ia, ib, itx, ic, id, ity] = M_inv;
    const maxX = srcW - 1;
    const maxY = srcH - 1;
    let dstIdx = 0;

    for (let y = 0; y < outSize; y++) {
        const baseSx = ib * y + itx;
        const baseSy = id * y + ity;
        for (let x = 0; x < outSize; x++) {
            let sx = ia * x + baseSx;
            let sy = ic * x + baseSy;
            if (sx < 0) sx = 0;
            else if (sx > maxX) sx = maxX;
            if (sy < 0) sy = 0;
            else if (sy > maxY) sy = maxY;

            const x0 = sx | 0;
            const y0 = sy | 0;
            const x1 = x0 < maxX ? x0 + 1 : x0;
            const y1 = y0 < maxY ? y0 + 1 : y0;
            const fx = sx - x0;
            const fy = sy - y0;
            const w00 = (1 - fx) * (1 - fy);
            const w10 = fx * (1 - fy);
            const w01 = (1 - fx) * fy;
            const w11 = fx * fy;

            const i00 = (y0 * srcW + x0) * 3;
            const i10 = (y0 * srcW + x1) * 3;
            const i01 = (y1 * srcW + x0) * 3;
            const i11 = (y1 * srcW + x1) * 3;

            out[dstIdx++] = Math.round(rgbBuf[i00] * w00 + rgbBuf[i10] * w10 + rgbBuf[i01] * w01 + rgbBuf[i11] * w11);
            out[dstIdx++] = Math.round(rgbBuf[i00 + 1] * w00 + rgbBuf[i10 + 1] * w10 + rgbBuf[i01 + 1] * w01 + rgbBuf[i11 + 1] * w11);
            out[dstIdx++] = Math.round(rgbBuf[i00 + 2] * w00 + rgbBuf[i10 + 2] * w10 + rgbBuf[i01 + 2] * w01 + rgbBuf[i11 + 2] * w11);
        }
    }
    return out;
}

function cropFallbackRGB(rgbBuf, srcW, srcH, boxPx, outSize = 112) {
    const bw = Math.max(1, boxPx.x2 - boxPx.x1);
    const bh = Math.max(1, boxPx.y2 - boxPx.y1);
    const scaleX = bw / outSize;
    const scaleY = bh / outSize;
    const M_inv = [scaleX, 0, boxPx.x1, 0, scaleY, boxPx.y1];
    return warpAffineBilinearRGB(rgbBuf, srcW, srcH, M_inv, outSize);
}

/**
 * Calcula métricas de calidad del rostro para quality-gating y ponderación del centroide.
 * `alignedRgb112`: Uint8Array(112*112*3) RGB.
 * `landmarks5`: [[x,y] × 5] (en cualquier escala uniforme).
 */
function computeFaceQuality(alignedRgb112, landmarks5, origBoxW, origBoxH, detScore) {
    // 1. Nitidez: varianza del operador Laplaciano sobre la región central en luminancia
    const size = 112;
    const xStart = 16, xEnd = 96;
    const yStart = 20, yEnd = 100;
    const lum = new Float32Array(size * size);
    for (let y = yStart - 1; y <= yEnd; y++) {
        const row = y * size;
        for (let x = xStart - 1; x <= xEnd; x++) {
            const p = (row + x) * 3;
            lum[row + x] = 0.299 * alignedRgb112[p] + 0.587 * alignedRgb112[p + 1] + 0.114 * alignedRgb112[p + 2];
        }
    }
    let sum = 0;
    let sumSq = 0;
    let count = 0;
    for (let y = yStart; y < yEnd; y++) {
        const row = y * size;
        for (let x = xStart; x < xEnd; x++) {
            const i = row + x;
            const lap = 4 * lum[i] - lum[i - 1] - lum[i + 1] - lum[i - size] - lum[i + size];
            sum += lap;
            sumSq += lap * lap;
            count++;
        }
    }
    const mean = count > 0 ? sum / count : 0;
    const lapVar = count > 0 ? Math.max(0, sumSq / count - mean * mean) : 0;
    const sharpness = clamp((lapVar - 25) / 225, 0, 1);

    // 2. Frontalidad / Pose a partir de los 5 puntos (ojos y nariz)
    let poseScore = 0.5;
    if (Array.isArray(landmarks5) && landmarks5.length === 5) {
        const [lx, ly] = landmarks5[0];
        const [rx, ry] = landmarks5[1];
        const [nx, ny] = landmarks5[2];
        const ex = rx - lx;
        const ey = ry - ly;
        const eyeDistSq = ex * ex + ey * ey;
        if (eyeDistSq > 1e-4) {
            const t = ((nx - lx) * ex + (ny - ly) * ey) / eyeDistSq;
            const yawScore = clamp(1 - Math.abs(t - 0.5) * 2.2, 0, 1);
            const roll = Math.abs(Math.atan2(ey, ex));
            const rollScore = clamp(1 - roll / 1.4, 0.2, 1);
            poseScore = yawScore * (0.7 + 0.3 * rollScore);
        } else {
            poseScore = 0;
        }
    }

    // 3. Tamaño en píxeles originales
    const minPx = Math.min(origBoxW || 0, origBoxH || 0);
    const sizeScore = clamp((minPx - 32) / 96, 0, 1);

    // 4. Confianza del detector
    const confScore = clamp(((detScore || 0) - 0.45) / 0.45, 0, 1);

    const rawQuality = 0.35 * sharpness + 0.30 * poseScore + 0.20 * sizeScore + 0.15 * confScore;
    // Un rostro totalmente borroso (sharpness ~ 0) no debe obtener calidad alta solo por ser grande y frontal.
    const blurFactor = sharpness < 0.15 ? (0.35 + (sharpness / 0.15) * 0.65) : 1;
    const quality = rawQuality * blurFactor;
    return {
        quality: Math.round(quality * 1000) / 1000,
        sharpness: Math.round(sharpness * 1000) / 1000,
        poseScore: Math.round(poseScore * 1000) / 1000,
        sizeScore: Math.round(sizeScore * 1000) / 1000,
        lapVar: Math.round(lapVar * 10) / 10
    };
}

function l2Normalize(vec) {
    const out = new Float32Array(vec.length);
    let normSq = 0;
    for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i];
    const norm = Math.sqrt(normSq);
    if (norm > 1e-12) {
        const inv = 1 / norm;
        for (let i = 0; i < vec.length; i++) out[i] = vec[i] * inv;
    }
    return out;
}

function cosineSimilarity(a, b) {
    const n = Math.min(a.length, b.length);
    let dot = 0;
    for (let i = 0; i < n; i++) dot += a[i] * b[i];
    return dot;
}

module.exports = {
    ARCFACE_REF_112,
    estimateSimilarityTransform,
    warpAffineBilinearRGB,
    cropFallbackRGB,
    computeFaceQuality,
    l2Normalize,
    cosineSimilarity
};

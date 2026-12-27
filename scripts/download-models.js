const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');

const MODELS_DIR = path.join(__dirname, '..', 'models');

const MODELS = [
    {
        filename: 'scrfd_2.5g_kps.onnx',
        sha256: 'f1a55fb4f7406ddcfdf8e781eae232a518d449329f60ae5e4f169fbadbf6e333',
        urls: [
            'https://huggingface.co/yakhyo/uniface-weights/resolve/main/scrfd_2.5g_kps.onnx',
            'https://github.com/yakhyo/scrfd-pytorch/releases/download/weights/scrfd_2.5g_kps.onnx'
        ]
    },
    {
        filename: 'edgeface_xs_gamma_06.onnx',
        sha256: '9206e2eb13a2761d7b5b76e13016d4b9acd3fa3535a9a09939f3adacd139a5ff',
        urls: [
            'https://huggingface.co/yakhyo/uniface-weights/resolve/main/edgeface_xs_gamma_06.onnx',
            'https://github.com/yakhyo/edgeface-onnx/releases/download/weights/edgeface_xs_gamma_06.onnx'
        ]
    }
];

function computeSha256(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('data', chunk => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
        stream.on('error', reject);
    });
}

function downloadWithRedirects(url, destPath, redirectsLeft = 6) {
    return new Promise((resolve, reject) => {
        const client = url.startsWith('https:') ? https : http;
        const req = client.get(url, { headers: { 'User-Agent': 'Local-Photos-ModelDownloader' } }, res => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                if (redirectsLeft <= 0) return reject(new Error('Too many redirects'));
                const nextUrl = new URL(res.headers.location, url).toString();
                return resolve(downloadWithRedirects(nextUrl, destPath, redirectsLeft - 1));
            }
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
            }
            const tmpPath = destPath + '.tmp';
            const out = fs.createWriteStream(tmpPath);
            res.on('error', err => { out.destroy(); fs.unlink(tmpPath, () => {}); reject(err); });
            out.on('error', err => { res.destroy(); fs.unlink(tmpPath, () => {}); reject(err); });
            out.on('finish', () => {
                out.close(closeErr => {
                    if (closeErr) {
                        fs.unlink(tmpPath, () => {});
                        return reject(closeErr);
                    }
                    fs.rename(tmpPath, destPath, renameErr => {
                        if (renameErr) return reject(renameErr);
                        resolve();
                    });
                });
            });
            res.pipe(out);
        });
        req.setTimeout(60000, () => req.destroy(new Error(`Timeout downloading ${url}`)));
        req.on('error', reject);
    });
}

async function ensureModel(model) {
    const destPath = path.join(MODELS_DIR, model.filename);
    if (fs.existsSync(destPath)) {
        const existingHash = await computeSha256(destPath);
        if (existingHash === model.sha256) {
            const sizeMb = (fs.statSync(destPath).size / (1024 * 1024)).toFixed(2);
            console.log(`[models] OK (already verified): ${model.filename} (${sizeMb} MB)`);
            return;
        }
        console.warn(`[models] Hash mismatch on existing ${model.filename}, re-downloading...`);
        fs.unlinkSync(destPath);
    }

    let lastErr = null;
    for (const url of model.urls) {
        try {
            console.log(`[models] Downloading ${model.filename} from ${url} ...`);
            await downloadWithRedirects(url, destPath);
            const actualHash = await computeSha256(destPath);
            if (actualHash !== model.sha256) {
                fs.unlinkSync(destPath);
                throw new Error(`SHA256 mismatch: expected ${model.sha256}, got ${actualHash}`);
            }
            const sizeMb = (fs.statSync(destPath).size / (1024 * 1024)).toFixed(2);
            console.log(`[models] Verified ${model.filename} (${sizeMb} MB) sha256=${actualHash.slice(0, 12)}...`);
            return;
        } catch (err) {
            lastErr = err;
            console.warn(`[models] Failed from ${url}: ${err.message}`);
        }
    }
    throw lastErr || new Error(`Failed to download ${model.filename}`);
}

async function main() {
    fs.mkdirSync(MODELS_DIR, { recursive: true });
    for (const model of MODELS) {
        await ensureModel(model);
    }
    console.log('[models] All ONNX models ready in', MODELS_DIR);
}

main().catch(err => {
    console.error('[models] ERROR:', err.message);
    process.exit(1);
});

// Formatos de IMAGEN soportados. La miniatura (grilla) y la vista previa del visor las
// genera SIEMPRE `sharp` del lado del servidor y se sirven como JPEG, así que alcanza con
// que sharp pueda DECODIFICAR el formato para que se vea bien en toda la app (no hace falta
// que el navegador lo muestre nativo). sharp decodifica jpg/png/webp/gif/tiff/heic/heif.
// Para formatos que sharp podría no decodificar en algún build (p. ej. avif/bmp), el
// endpoint de miniatura cae de forma automática a servir el archivo ORIGINAL, y el navegador
// (Chromium/Electron) los muestra nativo — así no quedan "rotos" ni obligan a traer códecs
// pesados. HEIC (fotos de iPhone) y TIFF entran acá: se ven como cualquier otra foto.
const IMAGE_EXTENSIONS = new Set([
    '.jpg', '.jpeg', '.png', '.webp', '.gif',
    '.tif', '.tiff', '.heic', '.heif', '.avif', '.bmp'
]);

// Formatos de VIDEO soportados. La miniatura la genera `ffmpeg` (ffmpeg-static) extrayendo un
// cuadro, y ffmpeg entiende prácticamente cualquier contenedor, así que TODOS estos muestran
// miniatura y fecha en la biblioteca. La REPRODUCCIÓN in-app depende del navegador: mp4/h264,
// webm y mov (h264) se reproducen dentro de la app; el resto (avi, mkv, wmv, flv, mpeg, ts…)
// no los decodifica el navegador, así que el visor ofrece "abrir con la app del sistema".
// Indexar de más NO pesa: no se traen códecs nuevos, solo se listan y se les saca miniatura.
const VIDEO_EXTENSIONS = new Set([
    '.mp4', '.m4v', '.mov', '.webm', '.avi', '.mkv', '.3gp', '.3g2',
    '.wmv', '.flv', '.mpg', '.mpeg', '.mts', '.m2ts', '.ts', '.ogv', '.vob', '.f4v', '.divx'
]);

const SUPPORTED_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS]);

const MIME_TYPES = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.tif': 'image/tiff',
    '.tiff': 'image/tiff',
    '.heic': 'image/heic',
    '.heif': 'image/heif',
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.avi': 'video/x-msvideo',
    '.mkv': 'video/x-matroska',
    '.3gp': 'video/3gpp',
    '.3g2': 'video/3gpp2',
    '.wmv': 'video/x-ms-wmv',
    '.flv': 'video/x-flv',
    '.mpg': 'video/mpeg',
    '.mpeg': 'video/mpeg',
    '.mts': 'video/mp2t',
    '.m2ts': 'video/mp2t',
    '.ts': 'video/mp2t',
    '.ogv': 'video/ogg',
    '.vob': 'video/mpeg',
    '.f4v': 'video/mp4',
    '.divx': 'video/x-msvideo'
};

function isVideoExt(ext) {
    return VIDEO_EXTENSIONS.has(ext.toLowerCase());
}

function mimeFor(ext) {
    return MIME_TYPES[ext.toLowerCase()] || 'application/octet-stream';
}

module.exports = { IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, SUPPORTED_EXTENSIONS, MIME_TYPES, isVideoExt, mimeFor };

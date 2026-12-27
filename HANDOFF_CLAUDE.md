# Handoff Claude ⇄ Antigravity — Local Photos

**Fecha:** 2026-08-04
**Autor de este documento:** Claude (Cowork), trabajando junto con Israel.
**Para:** Antigravity (o cualquier IA/dev que siga tocando el proyecto).

Este documento existe para que **no nos pisemos los cambios** entre asistentes y para
dejar listo el empaquetado a `.exe`. Léelo **entero** antes de editar el proyecto.

Ruta del proyecto: `C:\Users\israe\OneDrive\Documentos\Local Fotos`

---

## 🆕 ACTUALIZACIÓN (2026-08-05) — leer primero

Desde la versión anterior de este handoff pasó lo siguiente (todo **revisado y funcionando**):

- **Gemini** agregó 3 features (Shift+clic por rango, traducción del aviso de papelera, **editar fecha** de fotos/videos) y **empaquetó el `.exe`** siguiendo este handoff (ffmpeg-static, `db.json` en `~/.local-photos` con migración, Electron/electron-builder). Lo revisé: **está bien hecho y no rompió nada.** De paso Gemini mejoró `updateStorageInfo`.
- **Claude corrigió 2 bugs** que se habían colado antes (ver PARTE 2): `loadSettings()` mal llamada y el título de la pestaña.
- **Claude aplicó 4 "quick-wins"** de las propuestas (ver PARTE 8), todas de bajo riesgo y probadas en vivo.

👉 Antes de tocar `public/app.js`, `public/lightbox.js` o `public/face-scanner.js`, mirá la PARTE 3 y la PARTE 8 para no pisar estos aportes.

---

## 🆕 ACTUALIZACIÓN (2026-08-08) — v2.3.0 y v2.3.1 (leer antes de tocar `app.js`/`ui-helpers.js`)

Dos tandas nuevas, ambas **probadas en vivo** y ya escritas en disco. **No pisar.**

- **v2.3.0** (hecha en otra conversación — ver `INSTRUCCIONES_v2.3.0.md`): fechas hebreas en la
  **hora real de captura (UTC)** para no restar un día/año por zona horaria; mes hebreo estable
  (nombre, no número → sin `NaN`); panel de info visible en hebreo (RTL); y **"Escanear al abrir"**
  ahora es opcional (por defecto **apagado**, la app abre al instante con el índice guardado).
  Tocó: `ui-helpers.js`, `app.js`, `lightbox.js`, `style.css`, `index.html`, `i18n.js`,
  `server.js`, `database.js`. **La conversión de fecha hebrea quedó CORRECTA — no rehacerla.**

- **v2.3.1** (esta tanda — ver `INSTRUCCIONES_v2.3.1.md`): **(a)** arreglo de la **barra de tiempo
  del costado (scrubber)**: apretabas en un mes y saltaba a otro, porque medía las posiciones una
  sola vez (con alturas estimadas) y se desfasaban al hidratarse la grilla. Ahora salta a la
  posición **real y viva** del grupo del tooltip (`refreshYearNavMetrics`, checkpoints con `el`,
  scroll al elemento). **(b)** **botón de reescaneo manual** ⟳ en el header
  (`#btnHeaderRescan`, `wireHeaderRescan`, `updateRescanButton`).
  Tocó SOLO: `app.js` (scrubber + botón), `index.html`, `i18n.js`, `style.css`, `package.json` (→2.3.1).
  **No tocó nada de la fecha hebrea de la v2.3.0.**

👉 Si vas a editar `public/app.js`: las funciones del scrubber (`renderYearNav`,
`yearNavPositionFromClientY`, `updateYearNavScrubber`) y las del botón de
reescaneo (`wireHeaderRescan`, `updateRescanButton`) son de v2.3.1/v2.3.2 — conservalas. En
`public/ui-helpers.js`, toda la sección de fechas hebreas es de v2.3.0/v2.3.2 — conservala.

---

## 🆕 ACTUALIZACIÓN (2026-08-09) — v2.3.2 (rendimiento de arranque + más formatos)

Tanda nueva, **probada en vivo con las ~40.000 fotos reales**. Ver `INSTRUCCIONES_v2.3.2.md`. **No pisar.**

- **Arranque ~2 min → ~2-3 s** (`public/ui-helpers.js`): `hebrewParts` construía 2 formateadores
  `Intl` por foto (×40.000 = ~20 s de bloqueo). Ahora los formateadores se crean una sola vez y el
  resultado se cachea por día civil (~20.400 ms → ~50 ms). **La fecha da EXACTAMENTE lo mismo**
  (verificado vs `@hebcal`, 0 diferencias) — no rehacer esta caché ni volver a construir `Intl`
  por llamada.
- **Scrubber** (`public/app.js`): se quitó `refreshYearNavMetrics` (medía ~1.900 grupos por
  interacción → laggeaba). El salto sigue yendo a la posición viva del grupo del tooltip.
- **Más formatos** (`mediaTypes.js`): imágenes tiff/heic/heif/avif/bmp y videos
  wmv/flv/mpg/mpeg/mts/m2ts/ts/ogv/vob/f4v/divx/3g2, usando sharp/ffmpeg ya presentes (sin
  dependencias nuevas). Requiere **reescanear** para que entren los archivos nuevos.

👉 `mediaTypes.js` ahora tiene listas de extensiones ampliadas — no las recortes. La caché de
fechas de `ui-helpers.js` es de v2.3.2 — conservala.

---

## 🆕 ACTUALIZACIÓN (2026-08-10) — v2.3.3 (arreglo "Juntar personas")

Ver `INSTRUCCIONES_v2.3.3.md`. **Probado en vivo con las 1.774 caras reales. No pisar.**

- **Bug:** "cada varios merges de personas se deshacían los anteriores". Causa: `POST
  /api/faces/cluster` (en `server.js`) recalculaba TODOS los grupos desde cero en cada lote del
  escaneo de fondo y reescribía el `clusterId` de todas las caras, pisando las uniones manuales.
- **Arreglo:** ese endpoint ahora es **incremental** — solo ubica caras **sin grupo** y **nunca
  reasigna** caras ya agrupadas. Así las uniones manuales y los nombres son permanentes (y es más
  rápido). Verificado: 4 uniones seguidas + reagrupar entre cada una → las 4 se mantienen; 0 caras
  asignadas cambian.

👉 En `server.js`, el endpoint `POST /api/faces/cluster` es de v2.3.3 (reagrupado incremental) —
NO lo vuelvas a la versión que re-derivaba todos los clusters, o el bug de los merges regresa.

---

## 🆕 ACTUALIZACIÓN (2026-08-11) — v2.3.4 (Personas por parecido + barra flotante de merge)

Ver `INSTRUCCIONES_v2.3.4.md`. **Probado en vivo. No pisar.**

- **`GET /api/people`** (`server.js`): ahora ordena las personas por **parecido** (cadena del
  vecino más cercano sobre los centroides), arrancando por la de más fotos, para que los duplicados
  de la misma persona queden adyacentes. Tope de seguridad: > 2500 personas → cae a orden por
  cantidad. Es solo orden de visualización.
- **Barra flotante de merge** (`index.html` `#peopleMergeFab` + `app.js` + `style.css`): al entrar
  en modo selección de "Juntar personas" aparece una pastilla fija abajo (✕ · contador · Agrupar)
  sincronizada con el botón del encabezado, para confirmar sin volver al tope. El merge quedó
  unificado en `mergeSelectedPeople()` en `app.js`.

👉 No revertir el orden por parecido de `/api/people` ni quitar `#peopleMergeFab`/`mergeSelectedPeople`.

---

## 🆕 ACTUALIZACIÓN (2026-12-24) — Auditoría profunda y corrección de bugs

Se revisó toda la app (backend, frontend, Electron, i18n y empaquetado) conservando **intactas** todas las mejoras y marcadores de PARTE 3, PARTE 8 y v2.3.0–v2.3.4.

- **`database.js`**: crea `APP_DATA_DIR` antes de migrar/guardar; respaldo de `db.json` corrupto movido a `APP_DATA_DIR`; JSON compacto + coalescing real de escrituras (sin tormenta de writes) + reintentos en `rename` (`EPERM`/`EBUSY`); validación/clamping de `clusterThreshold` y `trashRetentionDays`; limpieza de álbumes (y `coverPhotoId`) en `removePhoto`/`removePhotosBatch`/`deletePhotosPermanently`; nuevo `mergeClusters()` (corrige el bug silencioso de `db.clusters = ...` sobre un getter); deduplicación de caras por IoU (`> 0.5`).
- **`paths.js`**: `isPathUnderFolder()` normaliza separadores y compara sin distinción de mayúsculas en rutas Windows manteniendo exactitud en POSIX y el límite de separador.
- **`scanner.js`**: validación real de fecha calendario UTC en `extractDateFromFilename`; validación numérica/no-cero de GPS; deduplicación de `allFiles`; limpieza de miniaturas cacheadas y reset de `videoThumbGenerated` al modificarse un archivo; **protección de carpetas offline** (no borra fotos del índice si un disco configurado no está conectado).
- **`server.js`**: `sharp.cache(false)`; **`archiver` v8 `ZipArchive` fix** (antes `/api/download/zip` devolvía 500 por `archiver is not a function`); `GET /api/health` y `version` en `GET /api/config`; manejo de `error`/`close` en `streamFile`; `browse-folder` con diálogo nativo de Electron y fallbacks Win/macOS/Linux; timeout + duración/dimensiones desde `ffmpeg` y fallback servidor en `POST /api/thumbnail/:id`; búsqueda por nombre de cluster (ignora `'Sin nombre'`); validación de `dateTaken`; abort de ZIP al desconectar cliente; `photoCount`/`coverPhotoId` activos en `GET /api/albums`; limpieza de cache de cara anterior en `POST /api/photos/:id/faces`; `GET /api/people` excluye papelera, cuenta fotos únicas y elige la cara más grande como portada (mantiene el orden por parecido v2.3.4); nuevo `GET /api/people/:id`; `POST /api/people/merge` usa `db.mergeClusters()`; recorte seguro de caras (`failOn:'none'`, orientación previa a `extract` si `orientation > 1`, clamp y deduplicación); mutex en `POST /api/faces/cluster` (mantiene clustering incremental v2.3.3); validación de URL HTTPS/GitHub + timeouts + `close` en auto-updater; middleware de errores Express; bind en `127.0.0.1`, exporta `serverReady` con puerto libre en Electron si 8080 está ocupado y cierre limpio con flush de DB.
- **`electron/main.js` / `package.json` / `start.bat`**: espera a `/api/health` (`app === 'local-photos'`), puerto dinámico seguro, flush de DB en `before-quit`; exclusiones de `.mp4`, `INSTRUCCIONES_*.md`, `README.md` y `start.bat` en `build.files`; título `Local Photos` en `start.bat`.
- **Frontend (`public/index.html`, `i18n.js`, `ui-helpers.js`, `style.css`, `app.js`, `lightbox.js`, `face-scanner.js`, `video-scanner.js`)**: iconos protegidos de `data-i18n` en 3 botones y badge `v2.3.4`; claves i18n faltantes en `es`/`en`/`he` y `replace` seguro; diálogos localizados; fix de especificidad del sidebar RTL móvil y tamaño de `.album-cover-empty`; re-observación de grupos sin hidratar al volver al timeline; selección Shift/Ctrl+A acotada al contenedor activo; `navRequestToken` anti-carrera; toggle favorito/desfavorito y descarga ZIP por `<a>`; ocultar editar fecha en papelera; ancla UTC del día local en Recuerdos hebreos; `GET /api/people/:id` en detalle de persona; filtro GPS/resize en Lugares; escape HTML y enlaces de release sin `.exe` en updater; guardas de `faceRecognitionEnabled` y carpetas vacías; guards de papelera y modales en Lightbox + GIF nativo + limpieza de `video.onerror` + `loadeddata` para `seekTime <= 0` en `video-scanner.js`.

---

## 🆕 ACTUALIZACIÓN (2026-12-27) — v2.4.0 Motor IA ONNX (`SCRFD-2.5G` + `EdgeFace-XS`)

Se reemplazó el viejo pipeline de navegador (`face-api.js` 2019 en el hilo de UI) por un motor nativo en segundo plano **100% offline, ultraliviano y mucho más preciso**. Todos los marcadores previos (PARTE 3, PARTE 8, v2.3.0–v2.3.4 y 2026-12-24) se conservaron intactos.

- **Modelos y empaquetado (`scripts/download-models.js`, `models/`, `package.json`)**: `onnxruntime-node@^1.31.1` + `models/scrfd_2.5g_kps.onnx` (3.16 MB, SHA256 verificado) + `models/edgeface_xs_gamma_06.onnx` (6.94 MB, SHA256 verificado). `build.asarUnpack` desempaqueta runtime/modelos/worker y `build.files` excluye binarios Linux/macOS/ARM64/DirectML para mantener liviano el instalador `.exe` de Windows.
- **Almacenamiento binario (`paths.js`, `embeddingsStore.js`, `database.js`)**: embeddings Float32 guardados en `~/.local-photos/embeddings.bin` (`LPEM` v1) con escritura atómica coalescida y migración automática desde descriptores en línea de `db.json` v1. Añade `faceScanMode`, `cannotLink`, `removeFacesFromCluster`, `markPhotosForFaceRescan` y `getLegacyFacesCount`.
- **Alineación y calidad (`faceAlign.js`)**: Umeyama 2D exacto (5 landmarks -> `112×112` ArcFace), warping bilineal RGB, quality-gating (nitidez Laplaciana + pose/frontalidad + tamaño + confianza), `l2Normalize` y `cosineSimilarity`.
- **Modo invisible (`faceWorker.js`, `faceEngine.js`)**: proceso hijo dedicado con `windowsHide: true` y `ELECTRON_RUN_AS_NODE=1` en Electron, prioridad baja del SO, `sharp.cache(false)`, `sharp.concurrency(1)`, perfiles `eco`/`balanced`/`fast`, upgrade de recorte HD para caras chicas en fotos grupales, auto-pausa durante escaneo de carpetas o actividad del usuario, apagado tras inactividad (0 MB RAM en reposo), reciclado cada 1.500 fotos y re-escaneo preservando `clusterId`/nombres por IoU (`> 0.40`).
- **Clustering 2-etapas y aprendizaje activo (`faceClustering.js`, `server.js`, `electron/main.js`)**: preserva estrictamente el clustering incremental **v2.3.3** (merges manuales permanentes) y el orden por parecido **v2.3.4** (ahora coseno 512-d, prefiriendo 512-d sobre legacy 128-d durante migraciones, y portada calidad × √área). Añade Chinese Whispers + pruning en caras nuevas, multi-prototipos (centroide ponderado + hasta 5 ejemplares diversos), bono temporal (±2 h), sugerencias "¿Son la misma persona?", `cannotLink` y separación de caras/fotos erróneas. Nuevos endpoints: `/api/faces/status`, `/api/faces/activity`, `/api/faces/rescan`, `/api/people/suggestions`, `/api/people/not-same`, `/api/people/:id/remove-photos`, `/api/faces/:faceId/unassign`. `electron/main.js` cierra el worker limpiamente en `before-quit`.
- **Frontend (`public/index.html`, `face-scanner.js`, `app.js`, `lightbox.js`, `i18n.js`, `style.css`)**: carga diferida de `face-api.js` solo como fallback; banner de actualización legacy y tarjeta "¿Son la misma persona?" en Personas; `#btnSelRemovePerson` en Detalle de Persona; botón desvincular (`×`) en chips de cara del Lightbox + aviso de reproducción de video; selector `Ahorro / Equilibrado / Rápido`, estado del motor y botón `Re-analizar rostros` en Configuración; paridad completa `es`/`en`/`he` y estilos compatibles con RTL.
- **v2.4.1 (2026-12-27)**: corrige el banner persistente de "Actualizar ahora" en Personas separando `legacyCount` (pendientes de encolar) de `legacyQueuedCount` (ya encoladas), prioriza las fotos legacy (`faceRescanPreserveNames`) al inicio de la cola de `faceEngine.js` con recarga inmediata (`queueDirty`), y evita que fotos omitidas/dañadas pierdan sus caras previas o mantengan el banner pegado (`faceUpgradeSkipped`). También corrige el regex del actualizador en `server.js` (`/^v\.?/i`) y añade `.github/workflows/release-win.yml`.
- **v2.4.2 (2026-12-27)**: optimizaciones de fluidez para bibliotecas de 40.000+ fotos sin perder ninguna función:
  - `embeddingsStore.js`: copia en bloque little-endian (`Buffer.copy`) en `serializeBuffer`/`parseBuffer` y throttle elevado (`25 s`).
  - `faceWorker.js`: `fillScrfdTensor` rellena únicamente las franjas de padding derecha e inferior en lugar de todo el tensor.
  - `database.js`: mapa O(1) `clusterNameById`, contadores de revisión (`photosRev`/`facesRev`), `getFaceStatusCounts()` en una sola pasada, `ensureCluster()`, `saveDeferred()` y throttle elevado (`12 s`).
  - `faceClustering.js`: `clusterUnassigned({ flush })` con `ensureCluster`/`bumpFacesRevision`/`saveDeferred` y cachés por revisión en `getOrderedPeople()` y `getMergeSuggestions()`.
  - `faceEngine.js`: `CLUSTER_EVERY_FACES = 120`, verificación asíncrona de `thumb1600`, cola ordenada reutilizable (`pendingQueue`), `runClustering({ flush: false })` intermedio con flush final en idle/pausa/apagado y caché de estado de 1.5 s.
  - `server.js`: `sharp.concurrency(2)`, semáforo `runThumbTask` (máx. 4 simultáneas), fast-path asíncrono de caché con `Cache-Control: immutable` sin tocar el archivo original en `/api/thumbnail` y `/api/face-image/:faceId`, `notifyUserActivity(2500)` en miniaturas no cacheadas, caché de `/api/photos` por `photosRev` + `?hasGps=1`, nuevo endpoint `/api/folders-summary` y `runSerializedClustering(opts)`.
  - Frontend (`public/app.js`, `public/face-scanner.js`, `public/style.css`): virtualización bidireccional `hydrateGroup`/`dehydrateGroup` (`rootMargin: 1800px`, guarda `h <= 0` al ocultar pestañas y `removeAttribute('src')`), `DocumentFragment`, índice O(1) por `WeakMap`, re-observación de todos los `.timeline-group` al volver al timeline cacheado, búsqueda binaria + `requestAnimationFrame` en la barra de años, `/api/folders-summary` en Álbumes, `decoding="async"` en avatares, `/api/photos?hasGps=1` en Lugares, contención CSS (`contain: layout style` / `content-visibility: auto`) y polling adaptativo (`setTimeout` 2.5 s escaneando / 10 s idle / 20 s oculto; 15 s oculto en `face-scanner.js`).
- **v2.4.3 (2026-12-27)**: evita bloqueos/bucles infinitos del escáner facial ONNX y reemplaza el banner estático por progreso en vivo cómodo y accionable:
  - `faceWorker.js`: `limitInputPixels: 100000000`, omisión de archivos de 0 bytes, expansión de imágenes en escala de grises (1 canal) a RGB de 3 canales y manejadores `uncaughtException`/`unhandledRejection` con `currentReqId`.
  - `faceEngine.js`: captura de `stderr` del worker, no reinicia `consecutiveCrashes` en `'ready'` (solo cuando una foto termina bien), mata el worker inmediatamente al vencer el timeout (`20 s`), omite fotos "veneno" tras 2 fallos/timeouts del worker, auto-recuperación (hasta 3 reintentos tras `30 s`), estados `'starting'` y `'clustering'`, `pause()` / `resume()`, y telemetría en vivo (`etaSeconds`, `currentPhotoName`, `skippedErrorCount`, `sessionProcessed`, `legacyBatchTotal`, `clustersVersion`).
  - `faceClustering.js` y `server.js`: `CW_MAX_BATCH = 800`, yield cada 50 iteraciones en Chinese Whispers y nuevos endpoints `POST /api/faces/pause` y `POST /api/faces/resume`.
  - Frontend (`public/index.html`, `public/app.js`, `public/face-scanner.js`, `public/i18n.js`, `public/style.css`): `#facesStatusIndicator` y `#scanStatusIndicator` clicables con porcentaje, estado de error/pausa y movimiento; nueva tarjeta `#peopleScanProgressCard` actualizada en vivo con barra de progreso, avance legacy + total biblioteca, archivo actual, velocidad/ETA, selector rápido `Ahorro/Equilibrado/Rápido`, botones `Pausar`/`Reanudar`/`Reintentar`, refresco suave automático o botón `Ver nuevas personas`, y paridad completa `es`/`en`/`he`.
- **v2.4.4 (2026-12-27)**: corrige el fallo de arranque del worker ONNX empaquetado en Windows (`app.asar.unpacked` en `ELECTRON_RUN_AS_NODE=1` no resolvía módulos dentro de `app.asar`): añade `detect-libc`, `semver` y `onnxruntime-common` a `build.asarUnpack` en `package.json`, conserva el inicio del `stderr` y extrae el titular `Error: ...` en `faceEngine.js`, y añade un smoke test real del worker empaquetado (`Local Photos.exe`) en `.github/workflows/release-win.yml` antes de publicar cada release.

---

## PARTE 0 — Reglas para no pisarnos (importante)

1. **Antes de reescribir un archivo completo, leé la PARTE 3** (lista de cambios de Claude
   que ya están en el código y deben conservarse). Si vas a editar `server.js`, `app.js`,
   `index.html`, `i18n.js`, `scanner.js`, `paths.js`, `lightbox.js`, `ui-helpers.js` o
   `face-scanner.js`, hacelo con **ediciones puntuales**, no regenerando el archivo desde cero.
2. Cuando termines una tanda de cambios, **actualizá este archivo** (o dejá uno nuevo
   `HANDOFF_ANTIGRAVITY.md`) listando qué tocaste, para que Claude tampoco te pise a vos.
3. El proyecto ya está **verificado y funcionando** al momento de escribir esto (ver PARTE 1).

---

## PARTE 1 — Estado actual verificado ✅

Levanté la app real y la recorrí con un navegador automatizado. **Todo esto funciona hoy:**

- **Rebranding a "Local Photos"** (marca del sidebar, título de pestaña, favicon de cámara indigo/cyan).
- **Rediseño visual** limpio (paleta indigo/cyan, sombras y bordes suaves).
- **Miniaturas de video con `ffmpeg`**: probado con `.mp4` **y `.mkv`** — ambos generan
  vista previa correctamente (frame extraído por ffmpeg) y se ven en la grilla con su badge ▶.
  ⚠️ **Depende de que `ffmpeg` esté disponible** — ver PARTE 4 (esto hay que resolverlo para el `.exe`).
- **Contador de caras global y persistente**: la píldora "Analizando caras (X/Y)" ahora muestra
  el total real de la biblioteca y sobrevive al reinicio (se recalcula desde `db.json`).
- **Widget de almacenamiento removido** del sidebar (queda solo "Configurar carpetas").
- **Botón "Explorar…"** en Configuración abre el diálogo nativo de Windows para elegir carpeta.
- **Modo 100% offline** (aporte previo de Claude): íconos, tipografías y Leaflet salen de
  `public/vendor/` — verifiqué **0 peticiones a internet** al abrir la app. (Los *tiles* del
  mapa de "Lugares" siguen necesitando internet; eso es inevitable en cualquier mapa.)

---

## PARTE 2 — Bugs que Antigravity introdujo y Claude ya corrigió 🔧

Estos dos ya están arreglados en el código (los escribí en disco). **No los reviertan.**

1. **`app.js` — Configuración estaba rota.** La función se renombró a `loadSettings()`, pero
   `navigateTo()` seguía llamando a `loadSettingsPage()` → `ReferenceError` al abrir Configuración,
   y `pendingFolders` quedaba vacío (riesgo de **borrar las carpetas configuradas** al guardar).
   - **Fix:** en `navigateTo`, la línea ahora dice `else if (pageName === 'settings') loadSettings();`
   - **Fix extra:** `loadSettings()` ahora llama a `applyThresholdDescription()` para localizar el
     texto de sensibilidad de agrupamiento.

2. **`i18n.js` — el título de la pestaña seguía diciendo "Google Fotos/Photos - Local".**
   `applyLanguageToDocument()` pisa `document.title` con la clave `page_title_html`, que no se
   había renombrado.
   - **Fix:** `page_title_html` = `'Local Photos'` en los 3 idiomas (es/en/he).

---

## PARTE 3 — ⚠️ Cambios de Claude que NO hay que pisar

Estos son aportes de una revisión previa que **ya están integrados y funcionando**. Si regenerás
un archivo desde una base vieja, los perdés (ya pasó una vez). Marcadores para detectar si siguen:

| Archivo | Qué hace | Marcador (grep) |
|---|---|---|
| `scanner.js` | Fecha de nombres tipo `20220803_...`, `PXL_...` (Android/Pixel/WhatsApp) | `(?<![0-9])(19\d{2}|20[0-3]\d)` |
| `paths.js` + `server.js` + `scanner.js` | `isPathUnderFolder()` (evita que `C:\Fotos` traiga fotos de `C:\FotosViejas`) | `isPathUnderFolder` |
| `server.js` | Orden de `/api/photos` calculando el timestamp una sola vez | `const sortKey` |
| `lightbox.js` | Muestra el bloque EXIF del visor (cámara/ISO/dimensiones/peso/ruta) | `lightboxExifBlock').style.display` |
| `ui-helpers.js` | `formatMonthYear` capitaliza la primera letra | `charAt(0).toUpperCase()` |
| `app.js` | **Barra lateral de años/meses calibrada** (usa `maxScroll`, Recuerdos antes de la barra, reajuste en resize, etiquetas por prominencia) | `maxScroll` |
| `app.js` | Fuga de memoria del observer de la grilla | `groupObserver.disconnect` |
| `app.js` | Guard de "Lugares" si Leaflet no cargó | `typeof L === 'undefined'` |
| `i18n.js` | Claves `places_map_unavailable_*` (aviso amable de Lugares sin internet) | `places_map_unavailable` |
| `face-scanner.js` | Reagrupa solo si el lote encontró caras nuevas (no en cada lote) | `facesFoundThisBatch` |
| `public/vendor/**` + `index.html` | **Modo offline**: fuentes/FontAwesome/Leaflet locales | `vendor/` en index.html, `0` refs a `cdnjs/unpkg/googleapis` |

> Si vas a editar `app.js`/`server.js`/`index.html`/`i18n.js`, editá **solo** las partes que
> necesitás y dejá lo de arriba intacto.

---

## PARTE 4 — Recomendaciones pendientes (aplicar antes o durante el empaquetado)

### 4.1 (IMPORTANTE) Videos portables: usar `ffmpeg-static` en vez del `ffmpeg` del sistema
Hoy `server.js` llama a `ffmpeg` asumiendo que está instalado en la PC. En una PC sin ffmpeg,
**los videos vuelven a no tener vista previa**, y un `.exe` para compartir no puede depender de eso.

**Solución:** bundlear el binario con el paquete npm `ffmpeg-static` y, de paso, usar `execFile`
(sin shell) para evitar problemas con rutas raras. En `server.js`:

```js
// arriba, junto a los require:
const ffmpegStatic = require('ffmpeg-static'); // ruta absoluta al binario incluido
// En un .exe empaquetado el binario queda fuera del asar:
const FFMPEG_BIN = ffmpegStatic
  ? ffmpegStatic.replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep)
  : 'ffmpeg';
```

Y dentro de `generateVideoThumbnail`, reemplazar el `exec('ffmpeg ...')` por `execFile`:

```js
const seekSeconds = (photo.duration && photo.duration > 1.5) ? '00:00:01' : '00:00:00';
await new Promise((resolve, reject) => {
  execFile(FFMPEG_BIN, ['-ss', seekSeconds, '-i', photo.path, '-vframes', '1', '-q:v', '2', tmpFramePath, '-y'],
    { windowsHide: true }, (err) => err ? reject(err) : resolve());
});
```
(igual para el fallback `00:00:00`). Instalar: `npm i ffmpeg-static`.

### 4.2 (CRÍTICO para el .exe) `db.json` debe ir a una carpeta escribible
En un `.exe`, el código queda dentro de `app.asar`, que es **de solo lectura**. Hoy `database.js`
guarda `db.json` en la carpeta del proyecto (`__dirname`) → **al empaquetar, fallarían todas las
escrituras** (favoritos, álbumes, caras, escaneo). El caché y la papelera ya viven en
`os.homedir()/.local-photos` (bien); `db.json` tiene que ir ahí también.

En `database.js`:
```js
const { APP_DATA_DIR } = require('./paths');   // ya existe y apunta a ~/.local-photos
const DB_PATH = path.join(APP_DATA_DIR, 'db.json');
const DB_TMP_PATH = path.join(APP_DATA_DIR, 'db.json.tmp');

// Migración de una sola vez: si aún no hay db.json nuevo pero sí el viejo en la
// carpeta del proyecto, copiarlo para no perder la biblioteca ya escaneada.
const LEGACY_DB = path.join(__dirname, 'db.json');
try {
  if (!fs.existsSync(DB_PATH) && fs.existsSync(LEGACY_DB)) fs.copyFileSync(LEGACY_DB, DB_PATH);
} catch (e) { /* no crítico */ }
```
> ⚠️ Sin la migración, el usuario "pierde" su biblioteca (la app arrancaría con `db.json` vacío
> en la ubicación nueva). Con la migración, se copia sola la primera vez.

---

## PARTE 5 — Empaquetado a `.exe` (recomendado: Electron)

**Objetivo:** un instalador para cualquier PC Windows, **sin ventana negra de consola**, que se
vea como una app (misma interfaz web, sin barra de navegador).

**Por qué Electron:** la app ya es un servidor Node + web; Electron la envuelve en una ventana
limpia y `electron-builder` genera un **instalador `.exe`** (compartible). Maneja el módulo nativo
`sharp` y permite incluir `ffmpeg-static`. Es la opción más profesional y robusta.

> No se puede compilar/probar el `.exe` de Windows desde el entorno de Claude (es Linux y `sharp`
> es nativo). **Antigravity debe hacer el build en la PC Windows del usuario**, siguiendo estos pasos.

### Paso 1 — Aplicar 4.1 y 4.2 (ffmpeg-static + db.json escribible). Sin eso, el .exe no anda bien.

### Paso 2 — Instalar dependencias de empaquetado
```bash
npm i ffmpeg-static
npm i -D electron electron-builder
```

### Paso 3 — Archivo nuevo `electron/main.js`
Ya está hecho (te lo dejo junto a este documento, en `electron/main.js`). Copialo a
`Local Fotos/electron/main.js`. Arranca `server.js` en el propio proceso de Electron, espera a que
el servidor responda y abre la ventana en `http://localhost:8080` sin barra de navegador.

### Paso 4 — Ajustes en `package.json`
Agregá/ajustá estas claves (respetando las dependencias que ya están):
```jsonc
{
  "main": "electron/main.js",
  "scripts": {
    "start": "node server.js",
    "electron": "electron .",
    "dist": "electron-builder --win"
  },
  "build": {
    "appId": "com.israel.localphotos",
    "productName": "Local Photos",
    "files": ["**/*", "!_backup*", "!_to_delete/**", "!_rev/**", "!CAMBIOS_REALIZADOS.md", "!HANDOFF_*.md", "!**/*.map"],
    "asarUnpack": [
      "**/node_modules/sharp/**",
      "**/node_modules/@img/**",
      "**/node_modules/ffmpeg-static/**"
    ],
    "win": { "target": "nsis", "icon": "build/icon.ico" },
    "nsis": { "oneClick": false, "allowToChangeInstallationDirectory": true, "perMachine": false }
  }
}
```
- `asarUnpack` es **obligatorio**: `sharp` (binario nativo, con sus paquetes `@img/sharp-win32-*`)
  y `ffmpeg-static` no pueden ejecutarse desde adentro del `.asar`.
- Poné un ícono en `build/icon.ico` (256×256). Podés reusar la cámara indigo/cyan del favicon.

### Paso 5 — Build
```bash
npm run dist
```
Genera el instalador en `dist/Local Photos Setup <versión>.exe`. Ese es el archivo para compartir.

### Gotchas / verificaciones
- **`public/vendor/`, `public/models/`, `public/face-api.js`** deben quedar dentro del paquete
  (el patrón `files: ["**/*"]` los incluye — no los excluyas).
- Si el puerto 8080 está ocupado, la ventana queda en blanco. Opcional: elegir un puerto libre
  dinámicamente (o cambiar `LP_PORT` en `electron/main.js`).
- El diálogo "Explorar…" usa PowerShell → solo Windows (perfecto para el `.exe`).
- Probar tras instalar: abrir la app, agregar una carpeta, escanear, ver fotos, ver una miniatura
  de video, abrir el visor (EXIF), y confirmar que `~/.local-photos/db.json` se crea/actualiza.

---

## PARTE 6 — Alternativa liviana (si no querés los ~150 MB de Electron)

**`pkg` + arranque oculto + navegador del sistema.** Empaqueta Node + el código en un
`LocalPhotos.exe` chico; un lanzador oculta la consola y abre el navegador por defecto en
`http://localhost:8080` (se ve "como Google Fotos" en tu navegador real).
- Instalar: `npm i -D @yao-pkg/pkg` (fork mantenido de `pkg`).
- Incluir como *assets* los binarios nativos de `sharp` (`node_modules/@img/**`) y `ffmpeg-static`,
  además de `public/**`, `models/**`, `vendor/**`.
- Para que no se vea la consola: compilar el lanzador en modo *GUI subsystem*, o usar un pequeño
  `LocalPhotos.vbs` que ejecute el `.exe` oculto (`WScript.Shell` con ventana 0).
- `db.json` igual debe ir a `~/.local-photos` (PARTE 4.2).
- Contras: `pkg` + módulos nativos es más frágil que Electron, y no da un instalador "de verdad"
  (compartís una carpeta/zip). Por eso **se recomienda Electron**.

---

## PARTE 7 — Checklist final (después del build)
- [ ] La app abre **sin ventana de consola negra**.
- [ ] Se ve la interfaz "Local Photos" (marca + título de pestaña correctos).
- [ ] Agregar carpeta (con "Explorar…") y escanear funciona.
- [ ] Las **miniaturas de video** se ven (probar con un `.mkv` o `.mov`, no solo `.mp4`).
- [ ] "Analizando caras (X/Y)" muestra el total real y persiste al reabrir.
- [ ] Íconos y tipografías se ven **sin internet** (modo offline).
- [ ] `~/.local-photos/db.json` se crea y guarda (favoritos/álbumes sobreviven al reinicio).
- [ ] El instalador `.exe` se puede copiar a otra PC y funciona sin instalar Node ni ffmpeg.

---

## PARTE 8 — Quick-wins aplicadas por Claude (2026-08-05) + propuestas

De `PROPUESTAS_Y_OPTIMIZACIONES.md`, Claude aplicó solo estas **quick-wins seguras** (probadas en vivo). **No pisarlas** (marcadores para grep):

| Archivo | Qué | Marcador |
|---|---|---|
| `public/app.js` | Modal de **ayuda de atajos** con tecla `?` (textos es/en/he embebidos) | `SHORTCUTS_STRINGS` |
| `public/app.js` | **Ctrl/Cmd + A** = seleccionar todo lo visible | `selectAllVisible` |
| `public/lightbox.js` | **Slideshow en orden aleatorio** (Fisher-Yates); la navegación manual sigue secuencial | `buildShuffledOrder` |
| `public/face-scanner.js` | **Filtro de calidad de caras** (descarta < 40px → menos personas falsas) | `box.width >= 40` |

Ya estaba implementado (no rehacer): scrubber de fechas, exportar ZIP, Recuerdos, scroll virtual, caché de miniaturas 2 niveles, lazy-load, clustering por centroides, merge de personas, alineación por landmarks (la hace face-api), y **encabezados de fecha sticky**.

**Excluido a pedido del usuario:** Recuerdos (ya existe) y Álbumes inteligentes automáticos.

**Propuestas NO aplicadas (recomendadas a futuro, requieren más trabajo/decisión):** valoración con estrellas, chips de filtro en header, panel de estadísticas, archivar/ocultar, split de caras, deduplicador por hash, vista calendario/heatmap, tags jerárquicos, editor no destructivo, QR en red local (⚠️ expone fotos en la LAN), PIN, HEIC (⚠️ `sharp` normalmente no trae HEIC compilado → daría error), WebP/AVIF y BlurHash (regeneran todo el caché), Service Worker, migración a SQLite. Si se toma alguna, hacerla como cambio aislado y probar.

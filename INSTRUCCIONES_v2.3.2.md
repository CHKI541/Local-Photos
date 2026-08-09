# Instrucciones para compilar Local Photos v2.3.2

**Autor:** Claude (Cowork). **Para:** Antigravity. **Fecha:** 2026-08-09.

Mejoras sobre la v2.3.1 (ya implementadas y probadas en vivo por Claude, con la biblioteca
real de ~40.000 fotos). Aplicá los archivos y **compilá la v2.3.2**. No rehagas nada desde
cero (ver HANDOFF_CLAUDE.md → "NO pisar").

---

## Qué se corrige / agrega en v2.3.2

### 1. Arranque lento (2 min congelado) → ~2-3 s — `public/ui-helpers.js`  ⭐ el arreglo importante

**Síntoma (reportado):** al abrir la app con la biblioteca grande, se quedaba ~2 minutos en
"טוען את התמונות שלך…/Cargando tus fotos…" sin poder tocar nada.

**Causa raíz:** para agrupar el timeline se calcula la fecha hebrea de **cada** foto, y
`hebrewParts` construía **dos** `new Intl.DateTimeFormat(...)` en CADA llamada. Construir un
formateador de `Intl` (con calendario hebreo) es carísimo. Con 40.000 fotos eran ~80.000
construcciones = **~20 segundos** de bloqueo del hilo principal solo para las etiquetas (más el
resto del render encima).

**Arreglo:** los formateadores se crean **una sola vez** (módulo) y el resultado se **cachea por
día civil** (todas las fotos de un mismo día dan la misma fecha hebrea porque anclamos al mediodía
UTC). Medido con las 40.883 fotos reales: el formateo pasó de **~20.400 ms → ~50 ms** (×400), y el
timeline completo ahora renderiza en **~2,7 s**. La conversión de fecha es **idéntica** a antes
(verificado día por día 2004-2026 contra la librería `@hebcal`: 0 diferencias).

### 2. Micro-lag del scrubber en bibliotecas grandes — `public/app.js`

La v2.3.1 volvía a medir la posición de TODOS los grupos al tocar/pasar por la barra
(`refreshYearNavMetrics`). Con ~1.900 grupos eso costaba ~400 ms por interacción. Se quitó: el
salto ya usa la posición **real y viva** del grupo del tooltip (scroll al elemento), que garantiza
por sí solo que "el mes del globito == el mes que aparece" sin necesidad de re-medir todo.
Verificado en vivo con 40.883 fotos: coincide en todas las posiciones, y la barra responde al
instante.

### 3. Más formatos de imagen y video — `mediaTypes.js`

Se ampliaron los formatos soportados **sin sumar dependencias ni peso** (se usan `sharp` y
`ffmpeg-static`, que ya estaban):

- **Imágenes:** además de jpg/png/webp/gif, ahora **tiff, tif, heic, heif, avif, bmp**. La
  miniatura y la vista previa del visor las genera `sharp` como JPEG (sharp decodifica
  tiff/heic/heif); para los que un build de sharp no decodifique (avif/bmp), el endpoint de
  miniatura ya **cae solo a servir el original** y Chromium lo muestra nativo. **HEIC (fotos de
  iPhone) y TIFF** ahora se ven como cualquier foto.
- **Video:** además de mp4/m4v/mov/webm/avi/mkv/3gp, ahora **3g2, wmv, flv, mpg, mpeg, mts,
  m2ts, ts, ogv, vob, f4v, divx**. La miniatura la saca `ffmpeg` (sirve para casi cualquier
  contenedor). La **reproducción in-app** sigue dependiendo del navegador (mp4/h264, webm y mov se
  reproducen dentro; el resto ofrece "abrir con la app del sistema", igual que hoy con .avi).
  No se transcodifica nada → no pesa ni se relentiza.

> ⚠️ **Importante para el usuario:** los formatos nuevos aparecen recién cuando se **vuelven a
> escanear** las carpetas (los archivos ya indexados no cambian). Después de instalar la v2.3.2,
> tocar el botón de **reescaneo ⟳** del header (o activar "Escanear al abrir") para que entren las
> fotos/videos en los formatos nuevos.

---

## Archivos de v2.3.2 (usar los que te paso)

| Archivo | Cambio |
|---|---|
| `package.json` | versión → **2.3.2** |
| `public/ui-helpers.js` | `hebrewParts`: formateadores `Intl` creados una sola vez + caché por día → arranque ~20 s → ~50 ms. Misma salida de fecha (verificado vs @hebcal). |
| `public/app.js` | se quitó `refreshYearNavMetrics` (medía ~1.900 grupos por interacción); el scrubber sigue saltando a la posición viva del grupo del tooltip. |
| `mediaTypes.js` | más extensiones de imagen (tiff/heic/heif/avif/bmp) y video (wmv/flv/mpg/mpeg/mts/m2ts/ts/ogv/vob/f4v/divx/3g2) + sus MIME. |

> No se tocó nada más. Todo lo de v2.3.1 (botón de reescaneo ⟳, arreglo del scrubber) y lo de
> v2.3.0 (fechas hebreas, "escanear al abrir") sigue igual. `index.html`, `i18n.js` y `style.css`
> quedan como en la v2.3.1.

---

## Compilar

```bash
npm install
npm run dist
```
Resultado: `dist\Local Photos Setup 2.3.2.exe`.

### Verificación
- [ ] Abrir la app con la biblioteca grande: entra en **pocos segundos**, no ~2 minutos.
- [ ] La barra del costado responde al instante y el mes del globito coincide con lo que aparece.
- [ ] Las fechas hebreas se ven igual que antes (correctas).
- [ ] Tras tocar **⟳ reescanear**, entran fotos **HEIC/TIFF** (se ven con miniatura y en el visor)
      y videos en formatos nuevos (con miniatura; los no reproducibles ofrecen "abrir con la app
      del sistema").

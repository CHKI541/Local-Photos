# Instrucciones para compilar Local Photos v2.3.1

**Autor:** Claude (Cowork). **Para:** Antigravity. **Fecha:** 2026-08-08.

Correcciones sobre la v2.3.0 (ya implementadas y probadas en vivo por Claude). Aplicá los
archivos que te paso y **compilá la v2.3.1**. No rehagas nada desde cero (ver HANDOFF_CLAUDE.md → "NO pisar").

> **Importante:** esta versión NO toca la conversión de fechas hebreas (gematría, zona horaria,
> etc.) que ya quedó perfecta en la v2.3.0. Solo arregla la **barra de tiempo del costado**
> (el "scrubber") y agrega el **botón de reescaneo manual** en el header.

---

## Qué se corrige / agrega en v2.3.1

### 1. La barra de tiempo del costado saltaba al mes equivocado (bug principal) — `public/app.js`

**Síntoma (reportado por el usuario):** "aprieto en un lugar de la barra del costado, me muestra
un mes en el globito, pero al soltar aparece OTRO mes" (se veía un desfase de hasta ~1 año, peor
cuanto más abajo/viejo).

**Causa raíz:** la barra medía la posición (en píxeles) de cada grupo **una sola vez**, al
construirse, cuando casi todos los grupos todavía son *placeholders* con altura **estimada** (la
cuadrícula se hidrata bajo demanda al hacer scroll). A medida que el usuario scrollea y los grupos
se hidratan a su **altura real**, esas posiciones quedan viejas. El globito (tooltip) usaba ese
mapeo viejo y el scroll usaba un cálculo **proporcional** aparte → ambos se desfasaban entre sí.
Medido en vivo: el desfase promedio era de ~1880 px (máx. ~2576 px) ya con pocas fotos; con una
biblioteca de 40.000 fotos el desfase es de un año o más.

**Arreglo:** al soltar en la barra, ahora se salta a la posición **REAL y viva** del grupo
elegido (el mismo cuyo mes muestra el globito), leyendo su posición del DOM en ese instante — no a
un píxel proporcional calculado con alturas viejas. Como el destino es el propio elemento del
grupo del tooltip, **el mes al que se llega es SIEMPRE el que anuncia el globito**. Además, al
entrar/empezar a arrastrar en la barra se vuelven a medir las posiciones reales
(`refreshYearNavMetrics`), así el globito es exacto desde el primer movimiento.

Verificado en vivo (español/inglés y en hebreo RTL): en todas las posiciones probadas, el mes del
globito coincide exactamente con el encabezado del grupo que aparece. 0 excepciones JS.

*(Nota: el arreglo es agnóstico del calendario — funciona igual con fechas gregorias o hebreas, y
en LTR y RTL.)*

### 2. Botón de reescaneo manual en el header — `public/index.html`, `public/app.js`, `public/i18n.js`, `public/style.css`

Se agregó un botón (ícono de flechas circulares ⟳) arriba en el header, al lado de los controles
de densidad/idioma. Sirve sobre todo cuando **"Escanear las carpetas al abrir la app"** está
apagado (lo normal desde la v2.3.0): permite buscar fotos nuevas al instante sin entrar a
Configuración. Dispara el mismo `POST /api/scan/start` que "Guardar y escanear ahora".

Comportamiento: al tocarlo muestra un aviso ("Escaneo iniciado…"), el ícono **gira** y el botón
queda **deshabilitado** mientras escanea; el sondeo de estado (`pollScanStatus`) lo reactiva solo
al terminar y refresca la vista con las fotos nuevas. Si ya hay un escaneo en curso, avisa en vez
de lanzar otro. Textos en **es / en / he**.

---

## Archivos de v2.3.1 (usar los que te paso)

| Archivo | Cambio |
|---|---|
| `package.json` | versión → **2.3.1** |
| `public/app.js` | scrubber salta a la posición real del grupo del tooltip (`refreshYearNavMetrics`, checkpoint con `el`, scroll al elemento vivo) + lógica del botón de reescaneo (`wireHeaderRescan`, `updateRescanButton`) |
| `public/index.html` | botón `#btnHeaderRescan` en `.header-actions` |
| `public/i18n.js` | claves `header_rescan_title`, `header_rescan_scanning`, `toast_scan_started`, `toast_scan_already`, `toast_scan_no_folders` (es/en/he) |
| `public/style.css` | estilo `:disabled` / `.is-scanning` del botón del header |

> No se tocó nada más. Todo lo de v2.3.0 (fechas hebreas, zona horaria, panel RTL, "escanear al
> abrir") y lo de v2.2.x sigue igual.

---

## Compilar

```bash
npm install
npm run dist
```
Resultado: `dist\Local Photos Setup 2.3.1.exe`.

### Verificación
- [ ] Con "ordenar por fecha hebrea" activo: apretar distintos puntos de la barra del costado; el
      mes que muestra el globito es el mismo que aparece arriba en la grilla (probar arriba, al
      medio y bien abajo, y también en hebreo RTL).
- [ ] Arrastrar la barra de punta a punta: el globito y las fotos que aparecen van siempre juntos,
      sin "saltar" a otro mes/año.
- [ ] En el header hay un botón ⟳ (flechas). Al tocarlo aparece "Escaneo iniciado…", el ícono gira
      y, al terminar, se ven las fotos nuevas (probar con "Escanear al abrir" apagado).
- [ ] El botón ⟳ muestra su texto/tooltip traducido en es/en/he.
- [ ] Nada de la fecha hebrea cambió respecto de la v2.3.0.

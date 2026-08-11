# Instrucciones para compilar Local Photos v2.3.4

**Autor:** Claude (Cowork). **Para:** Antigravity. **Fecha:** 2026-08-11.

Dos mejoras de la página "Personas" (אנשים), pedidas por el usuario. Ya implementadas y probadas
en vivo por Claude con los datos reales de caras. Aplicá los archivos y **compilá la v2.3.4**. No
rehagas nada desde cero (ver HANDOFF_CLAUDE.md → "NO pisar").

---

## Qué se agrega en v2.3.4

### 1. "Personas" ordenadas por PARECIDO — `server.js` (`GET /api/people`)

Antes la lista de personas salía ordenada por cantidad de fotos. Ahora sale ordenada por
**parecido de rostro**: se calcula el centroide (rostro promedio) de cada persona y se ordena la
lista con una "cadena del vecino más cercano", arrancando por la persona con más fotos. Así las
personas que la IA ve parecidas —que suelen ser **la misma persona partida en varios grupos**—
quedan **una al lado de la otra**, y es mucho más fácil encontrarlas y unirlas.

- Es solo **orden de visualización**: no cambia ningún dato ni agrupa nada solo.
- Si hay demasiadas personas (> 2500) o muy pocas (< 3), cae al orden por cantidad de fotos (para
  no hacer un cálculo O(k²) pesado en bibliotecas enormes).
- Verificado con las 383 personas reales: la distancia promedio entre personas vecinas baja
  respecto del orden por cantidad (vecinos más parecidos), y la primera persona sigue siendo la de
  más fotos.

### 2. Botón flotante para confirmar el merge sin volver arriba — `public/index.html`, `public/app.js`, `public/style.css`

Antes, al "Juntar personas" (מיזוג אנשים), el botón de confirmar estaba solo arriba en el
encabezado: si bajabas para seguir seleccionando, tenías que volver al tope para guardar. Ahora, al
entrar en modo selección aparece una **barra flotante fija abajo** (centrada, discreta) con:
**✕ cancelar · "N seleccionadas" · Agrupar seleccionadas**. Queda siempre a la vista aunque
scrollees, y hace exactamente lo mismo que el botón de arriba (los dos quedan sincronizados). Al
confirmar o cancelar, desaparece.

---

## Archivos de v2.3.4 (usar los que te paso)

| Archivo | Cambio |
|---|---|
| `package.json` | versión → **2.3.4** |
| `server.js` | `GET /api/people` ordena por parecido (cadena del vecino más cercano sobre centroides) con tope de seguridad. |
| `public/index.html` | barra flotante `#peopleMergeFab` dentro de la página Personas. |
| `public/app.js` | muestra/oculta la barra flotante con el modo selección, sincroniza contador y botón con el encabezado, y unifica el merge en `mergeSelectedPeople()`. |
| `public/style.css` | estilos de `.people-merge-fab` (pastilla flotante inferior). |

> No hizo falta tocar `i18n.js`: la barra flotante reutiliza las claves que ya existían
> (`people_confirm_merge`, `people_cancel`, `people_selected_count`).
> No se tocó nada más. Todo lo de v2.3.0–v2.3.3 sigue igual.

---

## Compilar

```bash
npm install
npm run dist
```
Resultado: `dist\Local Photos Setup 2.3.4.exe`.

### Verificación
- [ ] En "Personas", las personas parecidas aparecen cerca unas de otras (los duplicados de la
      misma persona quedan casi pegados → fáciles de unir).
- [ ] Tocar "Juntar personas", empezar a seleccionar y **bajar**: aparece la barra flotante abajo
      y desde ahí se puede confirmar el merge sin volver arriba.
- [ ] El contador de la barra flotante y el de arriba muestran lo mismo; "Agrupar" se habilita con
      2 o más seleccionadas.
- [ ] Cancelar (✕) en la barra flotante sale del modo selección.

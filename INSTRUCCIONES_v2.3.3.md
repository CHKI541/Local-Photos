# Instrucciones para compilar Local Photos v2.3.3

**Autor:** Claude (Cowork). **Para:** Antigravity. **Fecha:** 2026-08-10.

Corrige un bug de "Juntar personas" (מיזוג אנשים) reportado por los usuarios. Ya implementado y
probado en vivo por Claude con los datos reales de caras. Aplicá el archivo y **compilá la
v2.3.3**. No rehagas nada desde cero (ver HANDOFF_CLAUDE.md → "NO pisar").

---

## El bug (reportado)

> "אחרי כל כמה מיזוגים, היא מבטלת את המיזוגים הקודמים" — "cada varios merges, se deshacen los
> anteriores."

### Causa raíz exacta — `server.js`, endpoint `POST /api/faces/cluster`

Mientras el reconocimiento facial escanea en segundo plano, cada lote con caras nuevas llama a
`/api/faces/cluster` (ver `public/face-scanner.js`), que **recalculaba TODOS los grupos desde cero,
solo por parecido de rostro**, y al final reescribía el `clusterId` de **todas** las caras
(incluidas las ya asignadas). Como "juntar personas" solo cambiaba el `clusterId` de esas caras y
**no dejaba una marca durable** de la unión, el recálculo volvía a separar cualquier par de
rostros que el algoritmo no considerara suficientemente parecidos. Peor: por el remapeo uno-a-uno
de ids (`claimedClusterIds`), cuando un grupo unido a mano se re-dividía, **solo una parte quedaba
en la persona original y el resto se convertía en personas nuevas**. Por eso las uniones previas se
"deshacían solas" cada vez que el escaneo de fondo reagrupaba.

Reproducido con los datos reales (1.774 caras): al unir dos personas distintas y correr el
reagrupado, el grupo unido se partía en 2. Con 4 uniones seguidas, todas terminaban deshechas.

---

## El arreglo — `server.js` (`POST /api/faces/cluster`)

El reagrupado ahora es **incremental**: **solo ubica las caras que todavía no tienen grupo** (las
recién escaneadas) y **nunca cambia el `clusterId` de una cara ya asignada**. Construye los
centroides de los grupos existentes a partir de las caras ya asignadas (esos grupos quedan
"congelados": id y miembros intactos) y a cada cara nueva la mete en el grupo existente más cercano
dentro del umbral, o crea un grupo nuevo si no encaja.

Consecuencias:
- **Las uniones manuales (y los nombres) son permanentes** — ningún reagrupado posterior las pisa.
- Las caras nuevas se siguen agrupando solas, igual que antes.
- Es **más rápido**: en cada lote procesa solo lo nuevo, no vuelve a recorrer toda la biblioteca.

Verificado en vivo contra el servidor real con las 1.774 caras:
- Unir 2 personas claramente distintas + reagrupar → **la unión se mantiene** (antes se partía).
- 4 uniones seguidas, reagrupando entre cada una → **las 4 se mantienen**.
- Las caras "nuevas" se reasignan 8/8 (y 7/8 vuelven exactamente a su grupo original).
- **0** caras ya asignadas cambian de grupo tras el reagrupado.

> Nota para el usuario: las uniones que ya se habían deshecho por el bug **no se restauran solas**;
> alcanza con volver a unir esas personas UNA vez y, de ahora en más, quedan fijas.

---

## Archivos de v2.3.3 (usar los que te paso)

| Archivo | Cambio |
|---|---|
| `package.json` | versión → **2.3.3** |
| `server.js` | `POST /api/faces/cluster` reescrito: reagrupado incremental (solo caras sin grupo); nunca reasigna caras ya agrupadas → las uniones manuales no se deshacen. |

> No se tocó nada más. Todo lo de v2.3.0–v2.3.2 (fechas hebreas, scrubber, botón de reescaneo,
> arranque rápido, formatos) sigue igual.

---

## Compilar

```bash
npm install
npm run dist
```
Resultado: `dist\Local Photos Setup 2.3.3.exe`.

### Verificación
- [ ] En "Personas", juntar dos personas. Dejar que el escaneo de caras siga (o tocar "Agrupar
      rostros ahora") y confirmar que **la unión NO se deshace**.
- [ ] Repetir varias uniones seguidas: todas se mantienen.
- [ ] Las caras nuevas que aparecen al escanear se siguen agrupando en personas.

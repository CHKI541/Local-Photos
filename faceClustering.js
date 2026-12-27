// Motor de agrupamiento facial 2-etapas, multi-prototipos, orden por parecido y sugerencias.
// REGLA INVIOLABLE (v2.3.3): clusterUnassigned() JAMÁS reasigna una cara que ya tiene clusterId.

const db = require('./database');
const { l2Normalize, cosineSimilarity } = require('./faceAlign');

const TEMPORAL_WINDOW_MS = 2 * 60 * 60 * 1000; // ±2 horas
const TEMPORAL_BONUS = 0.035;
const MAX_EXEMPLARS = 5;
const CW_MAX_BATCH = 2000;
const CW_ITERATIONS = 8;

function thresholdToCosineSim(clusterThreshold) {
    const t = typeof clusterThreshold === 'number' && !Number.isNaN(clusterThreshold) ? clusterThreshold : 0.44;
    const raw = 0.56 - (t - 0.38) * (0.20 / 0.14);
    return Math.max(0.30, Math.min(0.68, raw));
}

function getCleanName(raw) {
    if (!raw || raw === 'Sin nombre') return null;
    const trimmed = String(raw).trim();
    return trimmed && trimmed !== 'Sin nombre' ? trimmed : null;
}

function hasTemporalProximity(photoTimeMs, sortedTimes) {
    if (!photoTimeMs || !sortedTimes || sortedTimes.length === 0) return false;
    let lo = 0;
    let hi = sortedTimes.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const t = sortedTimes[mid];
        const diff = Math.abs(t - photoTimeMs);
        if (diff <= TEMPORAL_WINDOW_MS) return true;
        if (t < photoTimeMs) lo = mid + 1;
        else hi = mid - 1;
    }
    return false;
}

function insertSortedTime(sortedTimes, ms) {
    if (!ms || !Number.isFinite(ms)) return;
    let lo = 0;
    let hi = sortedTimes.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (sortedTimes[mid] < ms) lo = mid + 1;
        else hi = mid;
    }
    sortedTimes.splice(lo, 0, ms);
}

function makeCannotLinkSet() {
    const set = new Set();
    const pairs = db.getCannotLinkPairs();
    for (const pair of pairs) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        const a = pair[0] < pair[1] ? pair[0] : pair[1];
        const b = pair[0] < pair[1] ? pair[1] : pair[0];
        set.add(`${a}|${b}`);
    }
    return set;
}

function isPairBlocked(set, idA, idB) {
    if (!idA || !idB || idA === idB) return false;
    const a = idA < idB ? idA : idB;
    const b = idA < idB ? idB : idA;
    return set.has(`${a}|${b}`);
}

function buildClusterModel512(id, name, entries) {
    // entries: [{ face, emb, timeMs }]
    const dim = 512;
    const sum = new Float64Array(dim);
    let weightTotal = 0;

    const goodEntries = entries.filter(e => (e.face.quality === undefined || e.face.quality >= 0.35));
    const centroidSource = goodEntries.length > 0 ? goodEntries : entries;

    for (const e of centroidSource) {
        const q = typeof e.face.quality === 'number' ? e.face.quality : 0.6;
        const w = 0.25 + 0.75 * Math.max(0, Math.min(1, q));
        for (let k = 0; k < dim; k++) sum[k] += e.emb[k] * w;
        weightTotal += w;
    }

    const centroid = l2Normalize(sum);

    // Ejemplares diversos de alta calidad (hasta 5)
    const exCandidates = entries
        .filter(e => (e.face.quality === undefined || e.face.quality >= 0.42))
        .sort((a, b) => (b.face.quality ?? 0.6) - (a.face.quality ?? 0.6));

    const exemplars = [];
    for (const c of exCandidates) {
        if (exemplars.length >= MAX_EXEMPLARS) break;
        if (exemplars.length === 0) {
            exemplars.push(c.emb);
            continue;
        }
        let maxSim = -1;
        for (const ex of exemplars) {
            const s = cosineSimilarity(c.emb, ex);
            if (s > maxSim) maxSim = s;
        }
        if (maxSim < 0.78) exemplars.push(c.emb);
    }

    const photoIds = new Set();
    const photoTimes = [];
    for (const e of entries) {
        photoIds.add(e.face.photoId);
        if (e.timeMs) photoTimes.push(e.timeMs);
    }
    photoTimes.sort((a, b) => a - b);

    return {
        id,
        name: getCleanName(name),
        sum,
        weightTotal,
        centroid,
        exemplars,
        count: entries.length,
        photoIds,
        photoTimes
    };
}

function addEntryToClusterModel512(model, face, emb, timeMs, updateStats = true) {
    model.photoIds.add(face.photoId);
    if (timeMs) insertSortedTime(model.photoTimes, timeMs);
    model.count++;
    if (!updateStats) return;

    const q = typeof face.quality === 'number' ? face.quality : 0.6;
    const w = 0.25 + 0.75 * Math.max(0, Math.min(1, q));
    for (let k = 0; k < 512; k++) model.sum[k] += emb[k] * w;
    model.weightTotal += w;
    model.centroid = l2Normalize(model.sum);

    if (q >= 0.42 && model.exemplars.length < MAX_EXEMPLARS) {
        let maxSim = -1;
        for (const ex of model.exemplars) {
            const s = cosineSimilarity(emb, ex);
            if (s > maxSim) maxSim = s;
        }
        if (maxSim < 0.78) model.exemplars.push(emb);
    }
}

function clusterMatchScore512(emb, model, photoTimeMs, simThreshold) {
    const simC = cosineSimilarity(emb, model.centroid);
    let base = simC;
    if (model.count >= 3 && model.exemplars.length > 0 && simC >= simThreshold - 0.08) {
        let simE = -1;
        for (let i = 0; i < model.exemplars.length; i++) {
            const s = cosineSimilarity(emb, model.exemplars[i]);
            if (s > simE) simE = s;
        }
        base = 0.55 * simC + 0.45 * simE;
    }
    if (base >= simThreshold - 0.06 && hasTemporalProximity(photoTimeMs, model.photoTimes)) {
        return base + TEMPORAL_BONUS;
    }
    return base;
}

function photoTimestampMap() {
    const map = new Map();
    for (const p of db.photos) {
        if (!p || p.trashedAt) continue;
        const ms = p.dateTaken ? new Date(p.dateTaken).getTime() : 0;
        map.set(p.id, Number.isFinite(ms) ? ms : 0);
    }
    return map;
}

function distSq128(d1, d2) {
    let s = 0;
    for (let i = 0; i < 128; i++) {
        const d = d1[i] - d2[i];
        s += d * d;
    }
    return s;
}

async function runChineseWhispersStage(items, simThreshold) {
    // items: [{ face, emb, timeMs, name }]
    const n = items.length;
    if (n === 0) return [];
    if (n === 1) return [items];

    const adj = Array.from({ length: n }, () => []);
    const edgeThreshold = simThreshold + 0.02;

    for (let i = 0; i < n; i++) {
        const a = items[i];
        for (let j = i + 1; j < n; j++) {
            const b = items[j];
            if (a.face.photoId === b.face.photoId) continue;
            if (a.name && b.name && a.name.toLowerCase() !== b.name.toLowerCase()) continue;
            const sim = cosineSimilarity(a.emb, b.emb);
            const closeInTime = a.timeMs && b.timeMs && Math.abs(a.timeMs - b.timeMs) <= TEMPORAL_WINDOW_MS;
            const effSim = sim + (closeInTime ? TEMPORAL_BONUS : 0);
            if (effSim >= edgeThreshold) {
                const weight = Math.max(0.01, effSim - simThreshold + 0.05);
                adj[i].push({ to: j, w: weight });
                adj[j].push({ to: i, w: weight });
            }
        }
        if (i % 200 === 0) await new Promise(resolve => setImmediate(resolve));
    }

    const labels = new Int32Array(n);
    const labelPhotos = new Array(n);
    for (let i = 0; i < n; i++) {
        labels[i] = i;
        labelPhotos[i] = new Set([items[i].face.photoId]);
    }

    // Orden determinista por grado descendente (mayor estabilidad que aleatorio)
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => adj[b].length - adj[a].length || a - b);

    for (let iter = 0; iter < CW_ITERATIONS; iter++) {
        let changed = false;
        for (let oi = 0; oi < n; oi++) {
            const u = order[oi];
            const neighbors = adj[u];
            if (neighbors.length === 0) continue;

            const scores = new Map();
            for (const e of neighbors) {
                const lbl = labels[e.to];
                scores.set(lbl, (scores.get(lbl) || 0) + e.w);
            }

            const curLbl = labels[u];
            const curPhoto = items[u].face.photoId;
            let bestLbl = curLbl;
            let bestScore = scores.get(curLbl) || 0;

            for (const [lbl, sc] of scores.entries()) {
                if (lbl === curLbl) continue;
                if (labelPhotos[lbl].has(curPhoto)) continue; // nunca 2 caras de la misma foto
                if (sc > bestScore + 1e-6) {
                    bestScore = sc;
                    bestLbl = lbl;
                }
            }

            if (bestLbl !== curLbl) {
                labelPhotos[curLbl].delete(curPhoto);
                labelPhotos[bestLbl].add(curPhoto);
                labels[u] = bestLbl;
                changed = true;
            }
        }
        if (!changed) break;
        await new Promise(resolve => setImmediate(resolve));
    }

    // Agrupar y validar coherencia media (Average-Linkage / centroid pruning)
    const rawGroups = new Map();
    for (let i = 0; i < n; i++) {
        const lbl = labels[i];
        if (!rawGroups.has(lbl)) rawGroups.set(lbl, []);
        rawGroups.get(lbl).push(items[i]);
    }

    const finalGroups = [];
    for (const grp of rawGroups.values()) {
        if (grp.length === 1) {
            finalGroups.push(grp);
            continue;
        }
        const sum = new Float64Array(512);
        for (const it of grp) {
            const w = 0.25 + 0.75 * (typeof it.face.quality === 'number' ? it.face.quality : 0.6);
            for (let k = 0; k < 512; k++) sum[k] += it.emb[k] * w;
        }
        const centroid = l2Normalize(sum);
        const kept = [];
        for (const it of grp) {
            if (cosineSimilarity(it.emb, centroid) >= simThreshold) {
                kept.push(it);
            } else {
                finalGroups.push([it]);
            }
        }
        if (kept.length > 0) finalGroups.push(kept);
    }

    return finalGroups;
}

function getMedianTime(entries) {
    const times = entries.map(e => e.timeMs).filter(t => t > 0).sort((a, b) => a - b);
    if (times.length === 0) return 0;
    return times[times.length >> 1];
}

async function clusterUnassigned({ flush = true } = {}) {
    const photoTimes = photoTimestampMap();
    const tVal = db.config.clusterThreshold !== undefined ? parseFloat(db.config.clusterThreshold) : 0.44;
    const simThreshold = thresholdToCosineSim(tVal);
    const epsSq = tVal * tVal;
    const cannotLinkSet = makeCannotLinkSet();

    const assigned512ByCluster = new Map();
    const assigned128ByCluster = new Map();
    const unassigned512Good = [];
    const unassigned512Low = [];
    const unassigned128 = [];
    const activeClusterIds = new Set();

    for (const f of db.faces) {
        if (!photoTimes.has(f.photoId)) continue;
        const emb = db.getFaceEmbedding(f.id);
        if (!emb) continue;
        const timeMs = photoTimes.get(f.photoId) || 0;
        const name = getCleanName(f.name);

        if (f.clusterId) {
            activeClusterIds.add(f.clusterId);
            if (emb.length === 512) {
                if (!assigned512ByCluster.has(f.clusterId)) assigned512ByCluster.set(f.clusterId, []);
                assigned512ByCluster.get(f.clusterId).push({ face: f, emb, timeMs });
            } else if (emb.length === 128) {
                if (!assigned128ByCluster.has(f.clusterId)) assigned128ByCluster.set(f.clusterId, []);
                assigned128ByCluster.get(f.clusterId).push({ face: f, emb, timeMs });
            }
            continue;
        }

        if (f.lowQuality) continue;

        if (emb.length === 512) {
            const q = typeof f.quality === 'number' ? f.quality : 0.6;
            if (q >= 0.38) unassigned512Good.push({ face: f, emb, timeMs, name });
            else unassigned512Low.push({ face: f, emb, timeMs, name });
        } else if (emb.length === 128) {
            unassigned128.push({ face: f, emb, timeMs, name });
        }
    }

    if (unassigned512Good.length === 0 && unassigned512Low.length === 0 && unassigned128.length === 0) {
        return { success: true, totalClusters: activeClusterIds.size, assignedCount: 0 };
    }

    let assignedCount = 0;
    let markedLowQuality = 0;
    let newClusterCounter = 0;

    // --- A) Caras nuevas 512-d (ONNX EdgeFace-XS): 2-etapas ---
    if (unassigned512Good.length > 0 || unassigned512Low.length > 0) {
        const clusters512 = [];
        for (const [cid, entries] of assigned512ByCluster.entries()) {
            const cname = db.getClusterName(cid) || (entries[0] && entries[0].face.name) || null;
            clusters512.push(buildClusterModel512(cid, cname, entries));
        }

        // Etapa 1: Chinese Whispers en lotes de hasta CW_MAX_BATCH caras nuevas de buena calidad
        for (let offset = 0; offset < unassigned512Good.length; offset += CW_MAX_BATCH) {
            const slice = unassigned512Good.slice(offset, offset + CW_MAX_BATCH);
            const miniClusters = await runChineseWhispersStage(slice, simThreshold);

            // Ordenar mini-clusters grandes primero para formar prototipos estables
            miniClusters.sort((a, b) => b.length - a.length);

            // Etapa 2: Emparejar cada mini-cluster contra clusters existentes congelados
            for (let mi = 0; mi < miniClusters.length; mi++) {
                const mc = miniClusters[mi];
                const mcPhotoIds = new Set(mc.map(e => e.face.photoId));
                const mcTime = getMedianTime(mc);
                const mcNames = new Set(mc.map(e => e.name).filter(Boolean).map(n => n.toLowerCase()));
                const mcFirstName = mc.find(e => e.name)?.name || null;

                const sum = new Float64Array(512);
                for (const e of mc) {
                    const w = 0.25 + 0.75 * (typeof e.face.quality === 'number' ? e.face.quality : 0.6);
                    for (let k = 0; k < 512; k++) sum[k] += e.emb[k] * w;
                }
                const mcCentroid = l2Normalize(sum);

                let best = null;
                let bestScore = -1;

                for (let c = 0; c < clusters512.length; c++) {
                    const cl = clusters512[c];
                    // Exclusión de misma foto
                    let overlaps = false;
                    for (const pid of mcPhotoIds) {
                        if (cl.photoIds.has(pid)) { overlaps = true; break; }
                    }
                    if (overlaps) continue;

                    // Exclusión por nombre en conflicto
                    if (cl.name && mcNames.size > 0 && !mcNames.has(cl.name.toLowerCase())) continue;

                    // Exclusión activa (usuario quitó esta cara de ese cluster)
                    let excluded = false;
                    for (const e of mc) {
                        if (Array.isArray(e.face.excludedClusters) && e.face.excludedClusters.includes(cl.id)) {
                            excluded = true;
                            break;
                        }
                    }
                    if (excluded) continue;

                    // Si el mini-cluster ya tiene un nombre distinto al del cluster
                    if (mcNames.size > 1) continue;

                    const score = clusterMatchScore512(mcCentroid, cl, mcTime, simThreshold);
                    if (score > bestScore) {
                        bestScore = score;
                        best = cl;
                    }
                }

                if (best && bestScore >= simThreshold) {
                    for (const e of mc) {
                        e.face.clusterId = best.id;
                        if (best.name) e.face.name = best.name;
                        addEntryToClusterModel512(best, e.face, e.emb, e.timeMs, true);
                        assignedCount++;
                    }
                    activeClusterIds.add(best.id);
                } else {
                    newClusterCounter++;
                    const newId = `person_${Date.now()}_${Math.random().toString(36).substring(2, 7)}_${newClusterCounter}`;
                    const model = buildClusterModel512(newId, mcFirstName, mc);
                    clusters512.push(model);
                    activeClusterIds.add(newId);
                    for (const e of mc) {
                        e.face.clusterId = newId;
                        if (mcFirstName) e.face.name = mcFirstName;
                        assignedCount++;
                    }
                    if (mcFirstName) db.ensureCluster(newId, mcFirstName);
                }

                if (mi % 100 === 0) await new Promise(resolve => setImmediate(resolve));
            }
        }

        // Caras de menor calidad: pueden unirse con umbral estricto SIN ensuciar centroide ni ejemplares
        const lowJoinThreshold = simThreshold + 0.04;
        for (let i = 0; i < unassigned512Low.length; i++) {
            const item = unassigned512Low[i];
            const f = item.face;
            let best = null;
            let bestScore = -1;

            for (let c = 0; c < clusters512.length; c++) {
                const cl = clusters512[c];
                if (cl.photoIds.has(f.photoId)) continue;
                if (item.name && cl.name && item.name.toLowerCase() !== cl.name.toLowerCase()) continue;
                if (Array.isArray(f.excludedClusters) && f.excludedClusters.includes(cl.id)) continue;

                const score = clusterMatchScore512(item.emb, cl, item.timeMs, lowJoinThreshold);
                if (score > bestScore) {
                    bestScore = score;
                    best = cl;
                }
            }

            if (best && bestScore >= lowJoinThreshold) {
                f.clusterId = best.id;
                if (best.name) f.name = best.name;
                addEntryToClusterModel512(best, f, item.emb, item.timeMs, false); // NO contamina el centroide
                activeClusterIds.add(best.id);
                assignedCount++;
            } else if ((f.detScore ?? 0) >= 0.72 && (f.sizeScore ?? 1) >= 0.25 && (f.quality ?? 0) >= 0.25) {
                newClusterCounter++;
                const newId = `person_${Date.now()}_${Math.random().toString(36).substring(2, 7)}_${newClusterCounter}`;
                const model = buildClusterModel512(newId, item.name, [item]);
                clusters512.push(model);
                f.clusterId = newId;
                if (item.name) {
                    f.name = item.name;
                    db.ensureCluster(newId, item.name);
                }
                activeClusterIds.add(newId);
                assignedCount++;
            } else {
                f.lowQuality = true;
                markedLowQuality++;
            }

            if (i % 200 === 0) await new Promise(resolve => setImmediate(resolve));
        }

        void cannotLinkSet;
    }

    // --- B) Caras legacy 128-d (face-api.js): clustering incremental Euclidiano v2.3.3 ---
    if (unassigned128.length > 0) {
        const clusters128 = [];
        for (const [cid, entries] of assigned128ByCluster.entries()) {
            const rawName = db.getClusterName(cid) || (entries[0] && entries[0].face.name) || null;
            const sum = new Float64Array(128);
            const photoIds = new Set();
            for (const e of entries) {
                for (let k = 0; k < 128; k++) sum[k] += e.emb[k];
                photoIds.add(e.face.photoId);
            }
            clusters128.push({ id: cid, descriptorSum: sum, count: entries.length, name: getCleanName(rawName), photoIds });
        }

        const centroidScratch = new Float32Array(128);
        for (let i = 0; i < unassigned128.length; i++) {
            const { face, emb, name: faceName } = unassigned128[i];
            let best = null;
            let minDistance = Infinity;
            for (let c = 0; c < clusters128.length; c++) {
                const cl = clusters128[c];
                if (cl.photoIds.has(face.photoId)) continue;
                if (faceName && cl.name && faceName.toLowerCase() !== cl.name.toLowerCase()) continue;
                if (Array.isArray(face.excludedClusters) && face.excludedClusters.includes(cl.id)) continue;

                for (let k = 0; k < 128; k++) centroidScratch[k] = cl.descriptorSum[k] / cl.count;
                const d = distSq128(emb, centroidScratch);
                if (d < minDistance) { minDistance = d; best = cl; }
            }

            if (best && minDistance < epsSq) {
                for (let k = 0; k < 128; k++) best.descriptorSum[k] += emb[k];
                best.count++;
                best.photoIds.add(face.photoId);
                face.clusterId = best.id;
                if (best.name) face.name = best.name;
                activeClusterIds.add(best.id);
                assignedCount++;
            } else {
                newClusterCounter++;
                const newId = `person_${Date.now()}_${Math.random().toString(36).substring(2, 7)}_${newClusterCounter}`;
                const sum = new Float64Array(128);
                for (let k = 0; k < 128; k++) sum[k] = emb[k];
                clusters128.push({ id: newId, descriptorSum: sum, count: 1, name: faceName, photoIds: new Set([face.photoId]) });
                face.clusterId = newId;
                activeClusterIds.add(newId);
                assignedCount++;
                if (faceName) db.ensureCluster(newId, faceName);
            }

            if (i % 250 === 0) await new Promise(resolve => setImmediate(resolve));
        }
    }

    if (assignedCount > 0 || markedLowQuality > 0) db.bumpFacesRevision();
    if (flush) await db.saveAll();
    else db.saveDeferred();

    return { success: true, totalClusters: activeClusterIds.size, assignedCount };
}

let peopleCacheRev = -1;
let peopleCacheList = [];
let suggestionsCacheRev = -1;
let suggestionsCacheLimit = -1;
let suggestionsCacheList = [];

function getOrderedPeople() {
    const rev = db.getFacesRevision();
    if (rev === peopleCacheRev) return peopleCacheList;

    const groups = {};
    const coverScores = {};
    const stats = {};
    const photoSets = {};

    for (const f of db.faces) {
        if (!f.clusterId) continue;
        const photo = db.getPhotoById(f.photoId);
        if (!photo || photo.trashedAt) continue;

        if (!groups[f.clusterId]) {
            groups[f.clusterId] = {
                id: f.clusterId,
                name: db.getClusterName(f.clusterId) || 'Sin nombre',
                facesCount: 0,
                coverFace: f
            };
            coverScores[f.clusterId] = -1;
            photoSets[f.clusterId] = new Set();
            stats[f.clusterId] = { sum512: null, count512: 0, sum128: null, count128: 0 };
        }

        photoSets[f.clusterId].add(f.photoId);
        groups[f.clusterId].facesCount = photoSets[f.clusterId].size;

        // Elegir portada por calidad × sqrt(área)
        const area = f.box ? Math.max(1e-6, f.box.width * f.box.height) : 1e-6;
        const q = typeof f.quality === 'number' ? f.quality : 0.5;
        const score = q * Math.sqrt(area);
        if (score > coverScores[f.clusterId]) {
            coverScores[f.clusterId] = score;
            groups[f.clusterId].coverFace = f;
        }

        const emb = db.getFaceEmbedding(f.id);
        if (emb && emb.length === 512) {
            const st = stats[f.clusterId];
            if (!st.sum512) st.sum512 = new Float64Array(512);
            const w = 0.25 + 0.75 * q;
            for (let k = 0; k < 512; k++) st.sum512[k] += emb[k] * w;
            st.count512 += w;
        } else if (emb && emb.length === 128) {
            const st = stats[f.clusterId];
            if (!st.sum128) st.sum128 = new Float64Array(128);
            for (let k = 0; k < 128; k++) st.sum128[k] += emb[k];
            st.count128 += 1;
        }
    }

    const list = Object.values(groups);
    const MAX_FOR_SIMILARITY = 2500;
    let result;

    if (list.length >= 3 && list.length <= MAX_FOR_SIMILARITY) {
        const grp512 = [];
        const grp128 = [];
        const noCentroid = [];

        for (const g of list) {
            const st = stats[g.id];
            if (st.count512 > 0) grp512.push(g);
            else if (st.count128 > 0) grp128.push(g);
            else noCentroid.push(g);
        }

        const orderChain = (items, isCosine) => {
            if (items.length < 2) return items;
            const cent = {};
            for (const g of items) {
                const st = stats[g.id];
                if (isCosine) {
                    cent[g.id] = l2Normalize(st.sum512);
                } else {
                    const c = new Float64Array(128);
                    for (let k = 0; k < 128; k++) c[k] = st.sum128[k] / st.count128;
                    cent[g.id] = c;
                }
            }
            const remaining = new Set(items.map(g => g.id));
            let startId = items[0].id;
            for (const g of items) if (g.facesCount > groups[startId].facesCount) startId = g.id;

            const ordered = [];
            let currentId = startId;
            while (currentId) {
                ordered.push(groups[currentId]);
                remaining.delete(currentId);
                let nextId = null;
                let bestVal = isCosine ? -Infinity : Infinity;
                const cc = cent[currentId];
                for (const id of remaining) {
                    if (isCosine) {
                        const sim = cosineSimilarity(cc, cent[id]);
                        if (sim > bestVal) { bestVal = sim; nextId = id; }
                    } else {
                        const d = distSq128(cc, cent[id]);
                        if (d < bestVal) { bestVal = d; nextId = id; }
                    }
                }
                currentId = nextId;
            }
            return ordered;
        };

        const ordered512 = orderChain(grp512, true);
        const ordered128 = orderChain(grp128, false);
        noCentroid.sort((a, b) => b.facesCount - a.facesCount);
        result = [...ordered512, ...ordered128, ...noCentroid];
    } else {
        result = list.sort((a, b) => b.facesCount - a.facesCount);
    }

    peopleCacheRev = rev;
    peopleCacheList = result;
    return result;
}

function getMergeSuggestions(limit = 8) {
    const rev = db.getFacesRevision();
    if (rev === suggestionsCacheRev && limit === suggestionsCacheLimit) {
        return suggestionsCacheList;
    }

    const tVal = db.config.clusterThreshold !== undefined ? parseFloat(db.config.clusterThreshold) : 0.44;
    const simThreshold = thresholdToCosineSim(tVal);
    const suggestSimMin = Math.max(0.32, simThreshold - 0.12);
    const suggestDistMax = tVal + 0.08;
    const cannotLinkSet = makeCannotLinkSet();

    const groups512 = new Map();
    const groups128 = new Map();
    const coverByCluster = new Map();
    const coverScoreByCluster = new Map();
    const photoSets = new Map();

    for (const f of db.faces) {
        if (!f.clusterId) continue;
        const photo = db.getPhotoById(f.photoId);
        if (!photo || photo.trashedAt) continue;
        const emb = db.getFaceEmbedding(f.id);
        if (!emb) continue;

        if (!photoSets.has(f.clusterId)) photoSets.set(f.clusterId, new Set());
        photoSets.get(f.clusterId).add(f.photoId);

        const area = f.box ? Math.max(1e-6, f.box.width * f.box.height) : 1e-6;
        const q = typeof f.quality === 'number' ? f.quality : 0.5;
        const sc = q * Math.sqrt(area);
        if (sc > (coverScoreByCluster.get(f.clusterId) ?? -1)) {
            coverScoreByCluster.set(f.clusterId, sc);
            coverByCluster.set(f.clusterId, f);
        }

        if (emb.length === 512) {
            if (!groups512.has(f.clusterId)) groups512.set(f.clusterId, []);
            groups512.get(f.clusterId).push({ face: f, emb, timeMs: 0 });
        } else if (emb.length === 128) {
            if (!groups128.has(f.clusterId)) groups128.set(f.clusterId, []);
            groups128.get(f.clusterId).push({ face: f, emb });
        }
    }

    const candidates = [];

    const models512 = [];
    for (const [cid, entries] of groups512.entries()) {
        if (models512.length >= 1500) break;
        const name = getCleanName(db.getClusterName(cid) || (entries[0] && entries[0].face.name));
        models512.push(buildClusterModel512(cid, name, entries));
    }

    for (let i = 0; i < models512.length; i++) {
        const A = models512[i];
        for (let j = i + 1; j < models512.length; j++) {
            const B = models512[j];
            if (isPairBlocked(cannotLinkSet, A.id, B.id)) continue;
            if (A.name && B.name && A.name.toLowerCase() !== B.name.toLowerCase()) continue;

            // Si comparten foto, son dos personas distintas en la misma toma
            let overlap = false;
            const smaller = A.photoIds.size <= B.photoIds.size ? A.photoIds : B.photoIds;
            const larger = A.photoIds.size <= B.photoIds.size ? B.photoIds : A.photoIds;
            for (const pid of smaller) {
                if (larger.has(pid)) { overlap = true; break; }
            }
            if (overlap) continue;

            const simC = cosineSimilarity(A.centroid, B.centroid);
            if (simC < suggestSimMin - 0.08) continue;

            let bestEx = simC;
            if (A.exemplars.length > 0 && B.exemplars.length > 0) {
                bestEx = -1;
                for (const exA of A.exemplars) {
                    for (const exB of B.exemplars) {
                        const s = cosineSimilarity(exA, exB);
                        if (s > bestEx) bestEx = s;
                    }
                }
            }
            const pairSim = 0.6 * simC + 0.4 * bestEx;
            if (pairSim >= suggestSimMin) {
                candidates.push({
                    idA: A.id,
                    idB: B.id,
                    nameA: A.name || 'Sin nombre',
                    nameB: B.name || 'Sin nombre',
                    similarity: Math.round(pairSim * 1000) / 1000,
                    confidencePct: Math.max(50, Math.min(99, Math.round(((pairSim - 0.20) / 0.55) * 100)))
                });
            }
        }
    }

    // Legacy 128-d suggestions
    const models128 = [];
    for (const [cid, entries] of groups128.entries()) {
        if (models128.length >= 1000) break;
        const name = getCleanName(db.getClusterName(cid) || (entries[0] && entries[0].face.name));
        const sum = new Float64Array(128);
        for (const e of entries) {
            for (let k = 0; k < 128; k++) sum[k] += e.emb[k];
        }
        const centroid = new Float32Array(128);
        for (let k = 0; k < 128; k++) centroid[k] = sum[k] / entries.length;
        models128.push({ id: cid, name, centroid, photoIds: photoSets.get(cid) || new Set() });
    }
    const maxDistSq = suggestDistMax * suggestDistMax;
    for (let i = 0; i < models128.length; i++) {
        const A = models128[i];
        for (let j = i + 1; j < models128.length; j++) {
            const B = models128[j];
            if (isPairBlocked(cannotLinkSet, A.id, B.id)) continue;
            if (A.name && B.name && A.name.toLowerCase() !== B.name.toLowerCase()) continue;
            let overlap = false;
            for (const pid of A.photoIds) {
                if (B.photoIds.has(pid)) { overlap = true; break; }
            }
            if (overlap) continue;
            const dSq = distSq128(A.centroid, B.centroid);
            if (dSq <= maxDistSq) {
                const dist = Math.sqrt(dSq);
                const simApprox = Math.max(0.3, Math.min(0.95, 1 - dist));
                candidates.push({
                    idA: A.id,
                    idB: B.id,
                    nameA: A.name || 'Sin nombre',
                    nameB: B.name || 'Sin nombre',
                    similarity: Math.round(simApprox * 1000) / 1000,
                    confidencePct: Math.max(50, Math.min(99, Math.round((1 - dist / 0.7) * 100)))
                });
            }
        }
    }

    candidates.sort((a, b) => b.similarity - a.similarity);

    // Deduplicar para que cada cluster aparezca en a lo sumo 1 sugerencia
    const used = new Set();
    const suggestions = [];
    for (const c of candidates) {
        if (used.has(c.idA) || used.has(c.idB)) continue;
        const covA = coverByCluster.get(c.idA);
        const covB = coverByCluster.get(c.idB);
        if (!covA || !covB) continue;
        used.add(c.idA);
        used.add(c.idB);
        suggestions.push({
            clusterA: {
                id: c.idA,
                name: c.nameA,
                facesCount: (photoSets.get(c.idA) || new Set()).size,
                coverFaceId: covA.id
            },
            clusterB: {
                id: c.idB,
                name: c.nameB,
                facesCount: (photoSets.get(c.idB) || new Set()).size,
                coverFaceId: covB.id
            },
            similarity: c.similarity,
            confidencePct: c.confidencePct
        });
        if (suggestions.length >= limit) break;
    }

    suggestionsCacheRev = rev;
    suggestionsCacheLimit = limit;
    suggestionsCacheList = suggestions;
    return suggestions;
}

module.exports = {
    thresholdToCosineSim,
    clusterUnassigned,
    getOrderedPeople,
    getMergeSuggestions
};

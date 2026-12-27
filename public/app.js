// ============================================================
// app.js — Lógica principal de la aplicación: navegación, cuadrícula
// de fotos/videos (con virtualización), selección múltiple, álbumes,
// personas, lugares y configuración.
//
// lightbox.js, face-scanner.js y video-scanner.js se cargan después
// de este archivo y usan las funciones/variables expuestas en window
// al final de este archivo (ver sección "API expuesta a otros scripts").
// ============================================================

// --- Estado global ---
let allPhotos = [];               // último fetch de /api/photos para el timeline principal
let timelineDirty = true;         // true = hay que reconstruir el timeline; false = reutilizar lo renderizado
let currentGridPhotos = [];       // fotos de la cuadrícula visible ahora mismo (para que el lightbox navegue)
let currentGridDensity = localStorage.getItem('gridDensity') || 'medium';
let selectedIds = new Set();
let selectionContext = 'normal';  // 'normal' | 'trash' | 'album'
let selectionAlbumId = null;
let currentAlbumId = null;
let currentPersonId = null;
let simpleGridContext = null;     // { type: 'favorites'|'videos'|'search', query? }
let activeGridContainerEl = null;
let placesMapInstance = null;

window.scanStatus = {
    scanning: false,
    faceScanning: false,
    faceScannedCount: 0,
    faceTotalCount: 0
};

const ROW_GAP = 4;
const DENSITY_HEIGHTS = { small: 110, medium: 180, large: 260 };

function getRowHeight() {
    return DENSITY_HEIGHTS[currentGridDensity] || 180;
}

// ============================== Utilidades de render ==============================

function renderEmptyState(icon, title, text) {
    return `
        <div class="empty-state">
            <i class="fa-solid ${icon}"></i>
            <h3>${escapeHtml(title || '')}</h3>
            ${text ? `<p>${escapeHtml(text)}</p>` : ''}
        </div>`;
}

function groupPhotosByDate(photos) {
    const groups = [];
    let currentLabel = null;
    let currentGroup = null;
    const useHebrew = !!(window.appConfig && window.appConfig.sortByHebrewDate);
    photos.forEach(photo => {
        // Si "ordenar por fecha hebrea" está activo, los encabezados de día se muestran en
        // fecha hebrea. El orden cronológico es el mismo; solo cambia la etiqueta/agrupación.
        const label = useHebrew ? formatHebrewDateLong(photo.dateTaken) : formatDateLong(photo.dateTaken);
        if (label !== currentLabel) {
            currentLabel = label;
            currentGroup = { label, year: new Date(photo.dateTaken).getUTCFullYear(), photos: [] };
            groups.push(currentGroup);
        }
        currentGroup.photos.push(photo);
    });
    return groups;
}

// Estima cuántas filas ocupará un grupo de fotos en una cuadrícula "justified"
// (flex-wrap) de un ancho de contenedor dado, replicando el mismo algoritmo
// voraz de ajuste de línea que usa flexbox. Como la altura de fila es fija
// (solo el ancho de cada item se estira con flex-grow), el número de filas
// estimado se traduce en una altura EXACTA. Esto permite reservar el alto
// correcto de un grupo antes de "hidratarlo" con las miniaturas reales.
function estimateGroupHeight(photos, containerWidth) {
    const rowHeight = getRowHeight();
    if (!photos || photos.length === 0) return 0;
    let rows = 1;
    let currentRowWidth = 0;
    for (const p of photos) {
        const aspect = (p.width && p.height) ? (p.width / p.height) : 1.333;
        const itemWidth = rowHeight * aspect;
        if (currentRowWidth === 0) {
            currentRowWidth = itemWidth;
        } else if (currentRowWidth + ROW_GAP + itemWidth > containerWidth) {
            rows++;
            currentRowWidth = itemWidth;
        } else {
            currentRowWidth += ROW_GAP + itemWidth;
        }
    }
    return rows * rowHeight + Math.max(0, rows - 1) * ROW_GAP;
}

function computeDaysLeft(trashedAt, retentionDays) {
    if (!trashedAt) return '';
    const days = retentionDays || 30;
    const trashedTime = new Date(trashedAt).getTime();
    const expiresAt = trashedTime + days * 24 * 60 * 60 * 1000;
    const daysLeft = Math.max(0, Math.ceil((expiresAt - Date.now()) / (24 * 60 * 60 * 1000)));
    return daysLeft <= 0 ? t('trash_days_left_today') : tn('trash_days_left', daysLeft);
}

// ============================== Construcción de un item de foto/video ==============================

const photoListIdxMaps = new WeakMap();

function getPhotoIndexInList(list, id) {
    if (!Array.isArray(list) || list.length === 0) return 0;
    let map = photoListIdxMaps.get(list);
    if (!map) {
        map = new Map();
        for (let i = 0; i < list.length; i++) map.set(list[i].id, i);
        photoListIdxMaps.set(list, map);
    }
    const idx = map.get(id);
    return idx === undefined ? 0 : idx;
}

function createPhotoItemElement(photo, options) {
    options = options || {};
    const div = document.createElement('div');
    div.className = 'photo-item';
    div.dataset.id = photo.id;
    if (photo.favorite) div.classList.add('is-favorite');
    if (photo.isVideo) div.classList.add('is-video');
    if (selectedIds.has(photo.id)) div.classList.add('selected');

    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = photo.filename || '';
    img.src = `/api/thumbnail?id=${photo.id}`;
    img.addEventListener('error', () => {
        if (img.dataset.detached) return;
        img.style.display = 'none';
        if (!div.querySelector('.video-no-thumb-icon')) {
            const icon = document.createElement('div');
            icon.className = 'video-no-thumb-icon';
            icon.innerHTML = `<i class="fa-regular ${photo.isVideo ? 'fa-circle-play' : 'fa-image'}"></i>`;
            div.appendChild(icon);
        }
    });
    div.appendChild(img);

    if (photo.isVideo) {
        const scrim = document.createElement('div');
        scrim.className = 'video-scrim';
        div.appendChild(scrim);
        const badge = document.createElement('div');
        badge.className = 'video-badge';
        badge.innerHTML = `<i class="fa-solid fa-play"></i><span>${photo.duration ? escapeHtml(formatDuration(photo.duration)) : ''}</span>`;
        div.appendChild(badge);
    }

    const favBadge = document.createElement('div');
    favBadge.className = 'favorite-badge';
    favBadge.innerHTML = '<i class="fa-solid fa-star"></i>';
    div.appendChild(favBadge);

    if (options.trashView) {
        const badge = document.createElement('div');
        badge.className = 'trash-days-badge';
        badge.textContent = computeDaysLeft(photo.trashedAt, options.trashRetentionDays);
        div.appendChild(badge);
    }

    const check = document.createElement('div');
    check.className = 'select-checkbox';
    check.innerHTML = '<i class="fa-solid fa-check"></i>';
    check.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleSelect(photo.id, div, options, e.shiftKey);
    });
    div.appendChild(check);

    div.addEventListener('click', (e) => {
        if (selectedIds.size > 0 || e.shiftKey) {
            toggleSelect(photo.id, div, options, e.shiftKey);
            return;
        }
        const list = options.photoListRef || currentGridPhotos;
        const idx = getPhotoIndexInList(list, photo.id);
        if (typeof window.openLightboxAt === 'function') {
            window.openLightboxAt(list, idx, options);
        }
    });

    return div;
}

// ============================== Motor de cuadrícula virtualizada ==============================

let groupObserver = null;

function getGroupObserver() {
    if (groupObserver) return groupObserver;
    const root = document.querySelector('.page-viewport');
    groupObserver = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) {
                hydrateGroup(entry.target);
            } else {
                dehydrateGroup(entry.target);
            }
        });
    }, { root: root || null, rootMargin: '1800px 0px 1800px 0px' });
    return groupObserver;
}

function hydrateGroup(wrapper) {
    if (!wrapper || wrapper.dataset.hydrated === '1') return;
    const placeholder = wrapper.querySelector('.timeline-group-placeholder');
    if (!placeholder) return;
    wrapper.dataset.hydrated = '1';
    const grid = document.createElement('div');
    grid.className = 'photos-grid';
    const photos = wrapper._photos || [];
    const options = wrapper._options || {};
    const frag = document.createDocumentFragment();
    for (let i = 0; i < photos.length; i++) {
        frag.appendChild(createPhotoItemElement(photos[i], options));
    }
    grid.appendChild(frag);
    placeholder.replaceWith(grid);
}

function dehydrateGroup(wrapper) {
    if (!wrapper || wrapper.dataset.hydrated !== '1') return;
    const grid = wrapper.querySelector('.photos-grid');
    if (!grid) return;
    // Al cambiar de pestaña la página pasa a display:none y IntersectionObserver dispara
    // !isIntersecting con offsetHeight === 0; nunca colapsar grupos ocultos a 0px.
    const h = grid.offsetHeight;
    if (h <= 0) return;
    grid.querySelectorAll('img').forEach(img => {
        img.dataset.detached = '1';
        img.removeAttribute('src');
    });
    const placeholder = document.createElement('div');
    placeholder.className = 'timeline-group-placeholder';
    placeholder.style.height = h + 'px';
    grid.replaceWith(placeholder);
    wrapper.dataset.hydrated = '0';
}

// Renderiza una cuadrícula de fotos, agrupada por fecha (o en un solo grupo si
// options.grouped === false). Usado por Timeline, Favoritos, Videos, Álbum,
// Persona, Búsqueda, Carpetas y Papelera: todas comparten el mismo motor de
// virtualización bidireccional para que ninguna vista se vuelva lenta con bibliotecas grandes.
function renderGroupedGrid(container, photos, options) {
    options = options || {};
    clearSelection();
    activeGridContainerEl = container;
    currentGridPhotos = photos;

    // Antes de reconstruir, se desconecta el observer de virtualización. Si no, los
    // "wrappers" de grupos de la vista anterior seguían observados (y por lo tanto
    // retenidos en memoria) aun después de sacarlos del DOM: en sesiones largas con
    // mucha navegación era una fuga de memoria que se iba acumulando. Los nuevos
    // wrappers se vuelven a observar unas líneas más abajo.
    if (groupObserver) groupObserver.disconnect();

    container.innerHTML = '';
    container.dataset.density = currentGridDensity;

    if (!photos || photos.length === 0) {
        container.innerHTML = renderEmptyState(
            options.emptyIcon || 'fa-image',
            options.emptyTitle || t('empty_generic_title'),
            options.emptyText || ''
        );
        if (typeof options.afterRender === 'function') options.afterRender([]);
        return;
    }

    const grouped = options.grouped !== false;
    const groups = grouped ? groupPhotosByDate(photos) : [{ label: null, year: null, photos }];
    const containerWidth = container.clientWidth || (container.parentElement && container.parentElement.clientWidth) || 1000;
    const observer = getGroupObserver();

    const wrappers = [];
    const frag = document.createDocumentFragment();
    groups.forEach(group => {
        const wrapper = document.createElement('div');
        wrapper.className = 'timeline-group';
        wrapper.dataset.hydrated = '0';
        if (group.year) wrapper.dataset.year = group.year;
        if (group.photos[0]) wrapper.dataset.repDate = group.photos[0].dateTaken;
        wrapper._photos = group.photos;
        wrapper._options = options;

        if (group.label) {
            const header = document.createElement('h3');
            header.className = 'timeline-group-header';
            header.textContent = group.label;
            wrapper.appendChild(header);
        }

        const placeholder = document.createElement('div');
        placeholder.className = 'timeline-group-placeholder';
        placeholder.style.height = estimateGroupHeight(group.photos, containerWidth) + 'px';
        wrapper.appendChild(placeholder);

        frag.appendChild(wrapper);
        wrappers.push(wrapper);
    });
    container.appendChild(frag);

    // Los primeros grupos (el primer pantallazo) se hidratan de inmediato para que
    // aparezcan al instante; todos los wrappers se observan para hidratar al acercarse
    // y deshidratar cuando quedan muy lejos del viewport (scroll fluido en 40k+ fotos).
    wrappers.slice(0, 2).forEach(hydrateGroup);
    wrappers.forEach(w => observer.observe(w));

    if (typeof options.afterRender === 'function') options.afterRender(wrappers);
}

// ============================== Selección múltiple ==============================

let lastSelectedPhotoId = null;

function toggleSelect(id, element, options, isShift) {
    options = options || {};
    const list = options.photoListRef || currentGridPhotos || [];

    if (isShift && lastSelectedPhotoId && lastSelectedPhotoId !== id && list.length > 0) {
        const idx1 = list.findIndex(p => p.id === lastSelectedPhotoId);
        const idx2 = list.findIndex(p => p.id === id);

        if (idx1 >= 0 && idx2 >= 0) {
            const start = Math.min(idx1, idx2);
            const end = Math.max(idx1, idx2);
            const scope = activeGridContainerEl || document;
            for (let i = start; i <= end; i++) {
                const pid = list[i].id;
                selectedIds.add(pid);
                const el = scope.querySelector(`.photo-item[data-id="${pid}"]`);
                if (el) el.classList.add('selected');
            }
            lastSelectedPhotoId = id;
            updateSelectionBar(options);
            return;
        }
    }

    if (selectedIds.has(id)) {
        selectedIds.delete(id);
        if (element) element.classList.remove('selected');
        if (lastSelectedPhotoId === id) lastSelectedPhotoId = null;
    } else {
        selectedIds.add(id);
        if (element) element.classList.add('selected');
        lastSelectedPhotoId = id;
    }
    updateSelectionBar(options);
}

function clearSelection() {
    lastSelectedPhotoId = null;
    if (selectedIds.size === 0) return;
    selectedIds.clear();
    document.querySelectorAll('.photo-item.selected').forEach(el => el.classList.remove('selected'));
    if (activeGridContainerEl) activeGridContainerEl.classList.remove('grid-selection-mode');
    document.getElementById('selectionActionBar').style.display = 'none';
    selectionContext = 'normal';
    selectionAlbumId = null;
    selectionPersonId = null;
}

let selectionPersonId = null;

function updateSelectionBar(options) {
    options = options || {};
    const bar = document.getElementById('selectionActionBar');
    if (selectedIds.size === 0) {
        clearSelection();
        return;
    }
    if (activeGridContainerEl) activeGridContainerEl.classList.add('grid-selection-mode');
    bar.style.display = 'flex';
    document.getElementById('selectionCountText').textContent = tn('selection_count', selectedIds.size);

    selectionAlbumId = null;
    selectionPersonId = null;
    if (options.trashView) selectionContext = 'trash';
    else if (options.removeFromAlbumId) { selectionContext = 'album'; selectionAlbumId = options.removeFromAlbumId; }
    else if (options.removeFromPersonId) { selectionContext = 'person'; selectionPersonId = options.removeFromPersonId; }
    else selectionContext = 'normal';

    const isTrash = selectionContext === 'trash';
    const isAlbum = selectionContext === 'album';
    const isPerson = selectionContext === 'person';
    document.getElementById('btnSelFavorite').style.display = isTrash ? 'none' : 'flex';
    const btnSelChangeDate = document.getElementById('btnSelChangeDate');
    if (btnSelChangeDate) btnSelChangeDate.style.display = isTrash ? 'none' : 'flex';
    document.getElementById('btnSelAddAlbum').style.display = isTrash ? 'none' : 'flex';
    document.getElementById('btnSelDownload').style.display = isTrash ? 'none' : 'flex';
    document.getElementById('btnSelTrash').style.display = isTrash ? 'none' : 'flex';
    document.getElementById('btnSelRestore').style.display = isTrash ? 'flex' : 'none';
    document.getElementById('btnSelDeleteForever').style.display = isTrash ? 'flex' : 'none';
    document.getElementById('btnSelRemoveAlbum').style.display = isAlbum ? 'flex' : 'none';
    const btnSelRemovePerson = document.getElementById('btnSelRemovePerson');
    if (btnSelRemovePerson) btnSelRemovePerson.style.display = isPerson ? 'flex' : 'none';
}

function selectedIdsArray() { return Array.from(selectedIds); }

// ============================== Navegación ==============================

let navRequestToken = 0;

const PAGE_ID_MAP = {
    timeline: 'page-timeline',
    favorites: 'page-simple-grid',
    videos: 'page-simple-grid',
    search: 'page-simple-grid',
    folder: 'page-simple-grid',
    albums: 'page-albums',
    'album-detail': 'page-album-detail',
    people: 'page-people',
    'person-detail': 'page-person-detail',
    places: 'page-places',
    trash: 'page-trash',
    settings: 'page-settings'
};

function navigateTo(pageName, params) {
    params = params || {};
    navRequestToken++;
    clearSelection();
    if (pageName !== 'people' && typeof peopleSelectionMode !== 'undefined' && peopleSelectionMode) {
        exitPeopleSelectionMode();
    }

    document.querySelectorAll('.app-page').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));

    const pageId = PAGE_ID_MAP[pageName];
    const pageEl = pageId && document.getElementById(pageId);
    if (pageEl) pageEl.classList.add('active');

    const navItem = document.querySelector(`.nav-item[data-page="${pageName}"]`);
    if (navItem) navItem.classList.add('active');

    if (pageName !== 'search') {
        const searchInput = document.getElementById('searchInput');
        const searchClear = document.getElementById('searchClear');
        if (searchInput && searchInput.value) { searchInput.value = ''; searchClear.style.display = 'none'; }
    }

    closeMobileSidebar();

    if (pageName === 'timeline') loadTimeline();
    else if (pageName === 'favorites') {
        simpleGridContext = { type: 'favorites' };
        loadSimpleGrid(t('nav_favorites'), { view: 'favorites' }, { emptyIcon: 'fa-star', emptyTitle: t('empty_favorites_title'), emptyText: t('empty_favorites_text') });
    }
    else if (pageName === 'videos') {
        simpleGridContext = { type: 'videos' };
        loadSimpleGrid(t('nav_videos'), { view: 'videos' }, { emptyIcon: 'fa-circle-play', emptyTitle: t('empty_videos_title'), emptyText: '' });
    }
    else if (pageName === 'search') {
        simpleGridContext = { type: 'search', query: params.query };
        loadSimpleGrid(t('search_results_title', { query: params.query }), { search: params.query }, { emptyIcon: 'fa-magnifying-glass', emptyTitle: t('empty_search_title'), emptyText: t('empty_search_text') });
    }
    else if (pageName === 'folder') {
        simpleGridContext = { type: 'folder', folder: params.folder };
        const folderName = params.folder.split(/[\\/]/).filter(Boolean).pop() || params.folder;
        loadSimpleGrid(folderName, { folder: params.folder }, { emptyIcon: 'fa-folder', emptyTitle: t('empty_folder_title') });
    }
    else if (pageName === 'albums') loadAlbums();
    else if (pageName === 'album-detail') loadAlbumDetail(params.albumId);
    else if (pageName === 'people') loadPeople();
    else if (pageName === 'person-detail') loadPersonDetail(params.personId);
    else if (pageName === 'places') loadPlaces();
    else if (pageName === 'trash') loadTrash();
    else if (pageName === 'settings') loadSettings();
}

function refreshActiveView() {
    // refreshActiveView se llama después de cambios reales (favoritos, papelera, fecha,
    // escaneo nuevo, densidad…), así que se marca el timeline como "sucio" para que se
    // reconstruya la próxima vez que se muestre (o ahora mismo si está activo).
    timelineDirty = true;
    const active = document.querySelector('.app-page.active');
    if (!active) return;
    if (active.id === 'page-timeline') loadTimeline();
    else if (active.id === 'page-simple-grid') reloadSimpleGrid();
    else if (active.id === 'page-trash') loadTrash();
    else if (active.id === 'page-album-detail') loadAlbumDetail(currentAlbumId);
    else if (active.id === 'page-person-detail') loadPersonDetail(currentPersonId);
    else if (active.id === 'page-people') loadPeople();
    else if (active.id === 'page-albums') loadAlbums();
    updateStorageInfo();
}

function closeMobileSidebar() {
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebarScrim').classList.remove('visible');
}

// ============================== Timeline (Fotos) ==============================

async function loadTimeline() {
    const reqToken = navRequestToken;
    const container = document.getElementById('timelineContainer');

    // Vuelta instantánea: si el timeline ya está renderizado y nada cambió (solo navegaste
    // a otra sección y volviste), NO se recarga — se reutiliza lo que ya está en pantalla.
    // Hay que volver a enganchar el IntersectionObserver a los grupos aún sin hidratar,
    // porque al visitar otra vista renderGroupedGrid desconectó el observer compartido.
    if (!timelineDirty && container.querySelector('.timeline-group')) {
        currentGridPhotos = allPhotos;
        activeGridContainerEl = container;
        const observer = getGroupObserver();
        observer.disconnect();
        container.querySelectorAll('.timeline-group').forEach(w => observer.observe(w));
        return;
    }

    container.innerHTML = `<div class="loading-spinner"><i class="fa-solid fa-circle-notch fa-spin fa-2x"></i><p>${escapeHtml(t('timeline_loading'))}</p></div>`;
    try {
        const photos = await API.get('/api/photos');
        if (reqToken !== navRequestToken) return;
        allPhotos = photos;
        timelineDirty = false;
        // La tira de "Recuerdos" se renderiza ANTES de construir la barra lateral de años:
        // va por encima del timeline y, si apareciera después, correría todo hacia abajo y
        // dejaría las posiciones de la barra desactualizadas (cada destino caería corrido por
        // la altura de la tira). Renderizándola primero, la barra mide posiciones definitivas.
        renderMemories(photos);
        renderGroupedGrid(container, photos, {
            emptyIcon: 'fa-image',
            emptyTitle: t('empty_timeline_title'),
            emptyText: t('empty_timeline_text'),
            afterRender: (wrappers) => renderYearNav(wrappers)
        });
    } catch (e) {
        if (reqToken !== navRequestToken) return;
        container.innerHTML = renderEmptyState('fa-triangle-exclamation', t('empty_timeline_error_title'), e.message);
    }
}

// Estado del "scrubber" de años (compartido entre renderYearNav, que lo llena
// con datos frescos cada vez que se carga el timeline, y wireYearNavInteraction,
// que engancha los listeners UNA SOLA VEZ y siempre lee el estado actual acá.
// Esto evita acumular listeners duplicados cada vez que se revisita "Fotos".
let yearNavState = null;
let yearNavDragging = false;
let yearNavHoverRaf = null;

function renderYearNav(wrappers) {
    const navContainer = document.getElementById('timelineScrollNav');
    navContainer.innerHTML = '';
    yearNavState = null;

    const pageViewport = document.querySelector('.page-viewport');
    const timelineContainer = document.getElementById('timelineContainer');
    if (!wrappers || wrappers.length === 0) return;

    const track = document.createElement('div');
    track.className = 'year-nav-track';
    navContainer.appendChild(track);

    const scrubber = document.createElement('div');
    scrubber.className = 'year-nav-scrubber';
    scrubber.innerHTML = '<div class="year-nav-tooltip"></div><div class="year-nav-handle"><i class="fa-solid fa-chevron-right"></i></div>';
    navContainer.appendChild(scrubber);

    // Un "checkpoint" por cada grupo (día), con su posición real dentro del
    // contenido scrolleable — es lo que permite que el espacio en la barra sea
    // proporcional a la cantidad real de fotos, en vez de una fila fija por año.
    const viewportRect = pageViewport.getBoundingClientRect();
    const checkpoints = wrappers
        .map(w => {
            const rect = w.getBoundingClientRect();
            const top = rect.top - viewportRect.top + pageViewport.scrollTop;
            const date = w.dataset.repDate ? new Date(w.dataset.repDate) : null;
            // Guardamos también el ELEMENTO del grupo: su posición real en el DOM es la única
            // fuente de verdad que nunca queda vieja. Las alturas medidas acá abajo se calculan
            // con los grupos aún SIN hidratar (placeholders con altura estimada); a medida que
            // el usuario hace scroll y los grupos se hidratan, esas alturas cambian y el mapeo
            // barra→scroll se desfasa. Al soltar en un mes, guardando el elemento podemos saltar
            // a su posición REAL del momento, así el mes del tooltip y el que aparece coinciden.
            return date ? { top, date, el: w } : null;
        })
        .filter(Boolean);
    if (checkpoints.length === 0) return;

    // El elemento que REALMENTE hace scroll es .page-viewport (no timelineContainer):
    // su rango real de scroll es scrollHeight - clientHeight, e incluye todo lo que
    // haya ARRIBA del timeline (la tira de "Recuerdos", el padding). Antes se usaba la
    // altura de timelineContainer como "total", lo que descalibraba la barra: cada
    // destino caía corrido (por la altura de la tira de Recuerdos) y el extremo inferior
    // podía quedar inalcanzable. Ahora el mapeo barra↔scroll es exacto en ambos extremos.
    const maxScroll = Math.max(1, pageViewport.scrollHeight - pageViewport.clientHeight);
    const navHeight = navContainer.clientHeight || 1;
    const toNavY = (scrollTopPx) => Math.max(0, Math.min(navHeight, (scrollTopPx / maxScroll) * navHeight));

    // Un checkpoint por mes (para las marcas), y el primero de cada año (para
    // las etiquetas grandes).
    // Si "ordenar por fecha hebrea" está activo, la barra lateral agrupa y etiqueta por
    // AÑO y MES del calendario hebreo (calculados con Intl), no por el gregoriano.
    const navHebrew = !!(window.appConfig && window.appConfig.sortByHebrewDate);
    const monthMarks = [];
    const yearLabels = [];
    let lastMonthKey = null;
    let lastYear = null;
    checkpoints.forEach(cp => {
        const y = navHebrew ? hebrewYearNum(cp.date) : cp.date.getUTCFullYear();
        const m = navHebrew ? hebrewMonthNum(cp.date) : cp.date.getUTCMonth();
        const monthKey = `${y}-${m}`;
        if (monthKey !== lastMonthKey) {
            lastMonthKey = monthKey;
            monthMarks.push({ top: cp.top, navY: toNavY(cp.top) });
        }
        if (y !== lastYear) {
            lastYear = y;
            // Se guarda la fecha para poder formatear el año hebreo (gematría) en la etiqueta.
            yearLabels.push({ top: cp.top, year: y, date: cp.date, navY: toNavY(cp.top) });
        }
    });

    // Si dos años quedan demasiado cerca como para mostrar ambas etiquetas sin
    // superponerse, se OMITE la que no entra — nunca se la desplaza de su
    // posición real. Si la moviéramos, quedaría dibujada en un punto que ya no
    // corresponde a su fecha real, y arrastrar hasta ahí te llevaría a otro año
    // (exactamente el bug reportado). Así, todo lo que se ve en la barra está
    // siempre en su posición proporcional real, sin importar cómo cambien las
    // fotos o los huecos entre años.
    const MIN_LABEL_GAP = 20;
    // Cada año "ocupa" en la barra desde su navY hasta el del año siguiente; ese span
    // es proporcional a cuántas fotos tiene. Antes las etiquetas se colocaban en orden
    // cronológico descartando la que quedaba pegada a la anterior — con lo cual un año
    // con MUCHAS fotos podía quedarse sin etiqueta solo porque un año chiquito y más
    // reciente caía justo antes. Ahora se eligen por prominencia (span) descendente,
    // respetando la separación mínima, así los años con más fotos SIEMPRE se etiquetan;
    // después se dibujan en orden cronológico.
    yearLabels.forEach((yl, i) => {
        const nextY = (i + 1 < yearLabels.length) ? yearLabels[i + 1].navY : navHeight;
        yl.span = Math.max(0, nextY - yl.navY);
    });
    const chosen = [];
    [...yearLabels].sort((a, b) => b.span - a.span).forEach(yl => {
        if (chosen.every(c => Math.abs(c.navY - yl.navY) >= MIN_LABEL_GAP)) chosen.push(yl);
    });
    chosen.sort((a, b) => a.navY - b.navY);
    const placedYearLabels = [];
    chosen.forEach(yl => {
        const el = document.createElement('div');
        el.className = 'year-nav-item';
        el.textContent = navHebrew ? formatHebrewYear(yl.date) : yl.year;
        el.style.top = yl.navY + 'px';
        track.appendChild(el);
        placedYearLabels.push({ top: yl.top, navY: yl.navY, el });
    });

    monthMarks.forEach(mm => {
        const tooCloseToLabel = placedYearLabels.some(yl => Math.abs(yl.navY - mm.navY) < 10);
        if (tooCloseToLabel) return;
        const dot = document.createElement('div');
        dot.className = 'year-nav-tick';
        dot.style.top = mm.navY + 'px';
        track.appendChild(dot);
    });

    yearNavState = {
        navContainer, track, scrubber,
        tooltipEl: scrubber.querySelector('.year-nav-tooltip'),
        handleEl: scrubber.querySelector('.year-nav-handle'),
        pageViewport, checkpoints, maxScroll, navHeight, placedYearLabels
    };

    updateYearNavCurrent();
}

function updateYearNavCurrent() {
    if (!yearNavState) return;
    const { pageViewport, placedYearLabels } = yearNavState;
    const scrollTop = pageViewport.scrollTop;
    let current = null;
    for (const yl of placedYearLabels) {
        if (yl.top <= scrollTop + 60) current = yl;
    }
    placedYearLabels.forEach(yl => yl.el.classList.toggle('current', yl === current));
}

function yearNavPositionFromClientY(clientY) {
    const rect = yearNavState.navContainer.getBoundingClientRect();
    const y = Math.max(0, Math.min(yearNavState.navHeight, clientY - rect.top));

    // La fecha del tooltip se elige por el checkpoint cuya posición EN LA BARRA está
    // más cerca del cursor (no por distancia de scroll). Como checkpoints está ordenado
    // por top ascendente, cpNavY es monótono no decreciente → búsqueda binaria O(log n).
    const cps = yearNavState.checkpoints;
    const navH = yearNavState.navHeight;
    const maxS = yearNavState.maxScroll;
    const cpNavYAt = (idx) => Math.min(navH, (cps[idx].top / maxS) * navH);

    let lo = 0;
    let hi = cps.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cpNavYAt(mid) < y) lo = mid + 1;
        else hi = mid;
    }
    let closestIdx = lo;
    if (lo > 0) {
        const dPrev = Math.abs(cpNavYAt(lo - 1) - y);
        const dCurr = Math.abs(cpNavYAt(lo) - y);
        if (dPrev <= dCurr) closestIdx = lo - 1;
    }
    const closest = cps[closestIdx];
    return { y, checkpoint: closest, date: closest.date };
}

let pendingYearNavClientY = 0;
let pendingYearNavScroll = false;

function scheduleYearNavScrubber(clientY, shouldScroll) {
    pendingYearNavClientY = clientY;
    pendingYearNavScroll = pendingYearNavScroll || shouldScroll;
    if (yearNavHoverRaf !== null) return;
    yearNavHoverRaf = requestAnimationFrame(() => {
        yearNavHoverRaf = null;
        const doScroll = pendingYearNavScroll;
        pendingYearNavScroll = false;
        updateYearNavScrubber(pendingYearNavClientY, doScroll);
    });
}

function updateYearNavScrubber(clientY, shouldScroll) {
    if (!yearNavState) return;
    const { y, checkpoint, date } = yearNavPositionFromClientY(clientY);
    yearNavState.handleEl.style.top = y + 'px';
    yearNavState.tooltipEl.style.top = y + 'px';
    yearNavState.tooltipEl.textContent = (window.appConfig && window.appConfig.sortByHebrewDate)
        ? formatHebrewMonthYear(date) : formatMonthYear(date);
    // Se salta a la posición REAL, VIVA del grupo elegido (el mismo cuyo mes muestra el
    // tooltip), no a un pixel proporcional calculado con alturas que quedaron viejas. Así el
    // mes al que se llega es SIEMPRE el que anuncia el tooltip.
    if (shouldScroll && checkpoint && checkpoint.el) {
        const vp = yearNavState.pageViewport;
        const vpTop = vp.getBoundingClientRect().top;
        const liveTop = checkpoint.el.getBoundingClientRect().top - vpTop + vp.scrollTop;
        vp.scrollTop = liveTop;
    }
}

function wireYearNavInteraction() {
    const navContainer = document.getElementById('timelineScrollNav');

    navContainer.addEventListener('mousemove', (e) => {
        if (!yearNavState || yearNavDragging) return;
        navContainer.classList.add('hovering');
        scheduleYearNavScrubber(e.clientY, false);
    });
    navContainer.addEventListener('mouseleave', () => {
        if (!yearNavDragging) navContainer.classList.remove('hovering');
    });
    navContainer.addEventListener('mousedown', (e) => {
        if (!yearNavState) return;
        yearNavDragging = true;
        navContainer.classList.add('scrubbing');
        updateYearNavScrubber(e.clientY, true);
        e.preventDefault();
    });
    navContainer.addEventListener('touchstart', (e) => {
        if (!yearNavState || !e.touches[0]) return;
        yearNavDragging = true;
        navContainer.classList.add('scrubbing');
        updateYearNavScrubber(e.touches[0].clientY, true);
    }, { passive: true });
    navContainer.addEventListener('touchmove', (e) => {
        if (!yearNavDragging || !e.touches[0]) return;
        scheduleYearNavScrubber(e.touches[0].clientY, true);
    }, { passive: true });
    navContainer.addEventListener('touchend', () => {
        yearNavDragging = false;
        navContainer.classList.remove('scrubbing', 'hovering');
    });

    // Se enganchan a window (no solo al contenedor) porque mientras se arrastra
    // el cursor casi siempre se sale de esta franja tan angosta.
    window.addEventListener('mousemove', (e) => {
        if (!yearNavDragging) return;
        scheduleYearNavScrubber(e.clientY, true);
    });
    window.addEventListener('mouseup', () => {
        if (!yearNavDragging) return;
        yearNavDragging = false;
        navContainer.classList.remove('scrubbing', 'hovering');
    });

    document.querySelector('.page-viewport').addEventListener('scroll', debounce(updateYearNavCurrent, 80));

    // Al cambiar el tamaño de la ventana cambian las alturas de los grupos y el rango
    // real de scroll, así que la barra hay que recalcularla; si no, sus posiciones (y por
    // lo tanto las fechas a las que salta) quedarían basadas en el tamaño anterior.
    window.addEventListener('resize', debounce(() => {
        const timelinePage = document.getElementById('page-timeline');
        if (!timelinePage || !timelinePage.classList.contains('active')) return;
        const wrappers = Array.from(document.getElementById('timelineContainer').querySelectorAll('.timeline-group'));
        if (wrappers.length) renderYearNav(wrappers);
    }, 150));
}

function renderMemories(photos) {
    const strip = document.getElementById('memoriesStrip');
    const scroller = document.getElementById('memoriesScroller');
    const useHebrew = !!(window.appConfig && window.appConfig.memoriesHebrewDate);

    // Según la opción, se comparan las fotos por el mismo día del calendario gregoriano o
    // del hebreo. yearOf() y currentYearVal se calculan en el calendario elegido para que
    // el "hace X años" también salga en años de ese calendario.
    let matches, yearOf, currentYearVal;
    if (useHebrew) {
        const now = new Date();
        const todayHeb = hebrewDayMonthKey(new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0)));
        currentYearVal = todayHeb ? parseInt(todayHeb.year, 10) : 0;
        matches = photos.filter(p => {
            if (p.isVideo) return false;
            const h = hebrewDayMonthKey(p.dateTaken);
            return h && todayHeb && h.key === todayHeb.key && parseInt(h.year, 10) < currentYearVal;
        });
        yearOf = (p) => { const h = hebrewDayMonthKey(p.dateTaken); return h ? parseInt(h.year, 10) : 0; };
    } else {
        const today = new Date();
        const todayMonth = today.getMonth();
        const todayDate = today.getDate();
        currentYearVal = today.getFullYear();
        matches = photos.filter(p => {
            if (p.isVideo) return false;
            // Comparamos por la fecha REAL de la foto (componentes UTC), igual que en todo
            // el resto de la app, para no desfasar "Recuerdos" por la zona horaria local.
            const d = new Date(p.dateTaken);
            return d.getUTCMonth() === todayMonth && d.getUTCDate() === todayDate && d.getUTCFullYear() < currentYearVal;
        });
        yearOf = (p) => new Date(p.dateTaken).getUTCFullYear();
    }

    if (matches.length === 0) {
        strip.style.display = 'none';
        return;
    }

    const byYear = new Map();
    matches.forEach(p => {
        const year = yearOf(p);
        if (!byYear.has(year)) byYear.set(year, []);
        byYear.get(year).push(p);
    });

    scroller.innerHTML = '';
    Array.from(byYear.keys()).sort((a, b) => b - a).forEach(year => {
        const yearPhotos = byYear.get(year);
        const cover = yearPhotos[0];
        const yearsAgo = currentYearVal - year;
        const card = document.createElement('div');
        card.className = 'memory-card';
        card.innerHTML = `
            <img src="/api/thumbnail?id=${cover.id}" loading="lazy" alt="">
            <div class="memory-card-label">${escapeHtml(tn('memories_years_ago', yearsAgo))}</div>`;
        card.addEventListener('click', () => {
            if (typeof window.openLightboxAt === 'function') window.openLightboxAt(yearPhotos, 0, {});
        });
        scroller.appendChild(card);
    });

    strip.style.display = 'block';
}

// ============================== Favoritos / Videos / Búsqueda / Carpeta ==============================

async function loadSimpleGrid(title, queryParams, gridOptions) {
    const reqToken = navRequestToken;
    document.getElementById('simpleGridTitle').textContent = title;
    const container = document.getElementById('simpleGridContainer');
    container.innerHTML = '<div class="loading-spinner"><i class="fa-solid fa-circle-notch fa-spin fa-2x"></i></div>';
    const qs = new URLSearchParams(queryParams).toString();
    try {
        const photos = await API.get(`/api/photos?${qs}`);
        if (reqToken !== navRequestToken) return;
        renderGroupedGrid(container, photos, gridOptions || {});
    } catch (e) {
        if (reqToken !== navRequestToken) return;
        container.innerHTML = renderEmptyState('fa-triangle-exclamation', t('empty_generic_error_title'), e.message);
    }
}

function reloadSimpleGrid() {
    if (!simpleGridContext) return;
    if (simpleGridContext.type === 'favorites') navigateTo('favorites');
    else if (simpleGridContext.type === 'videos') navigateTo('videos');
    else if (simpleGridContext.type === 'search') navigateTo('search', { query: simpleGridContext.query });
    else if (simpleGridContext.type === 'folder') navigateTo('folder', { folder: simpleGridContext.folder });
}

// ============================== Álbumes ==============================

async function loadAlbums() {
    const reqToken = navRequestToken;
    const userGrid = document.getElementById('userAlbumsGrid');
    const folderGrid = document.getElementById('albumsGrid');
    userGrid.innerHTML = '<div class="loading-spinner"><i class="fa-solid fa-circle-notch fa-spin"></i></div>';

    try {
        const albums = await API.get('/api/albums');
        if (reqToken !== navRequestToken) return;
        if (albums.length === 0) {
            userGrid.innerHTML = renderEmptyState('fa-folder-closed', t('empty_albums_title'), t('empty_albums_text'));
        } else {
            userGrid.innerHTML = albums.map(a => `
                <div class="album-card" data-album-id="${escapeHtml(a.id)}">
                    <div class="album-cover single-cover">
                        ${a.coverPhotoId ? `<img src="/api/thumbnail?id=${escapeHtml(a.coverPhotoId)}" loading="lazy" alt="">` : '<div class="album-cover-empty"><i class="fa-regular fa-image"></i></div>'}
                    </div>
                    <div class="album-card-title">${escapeHtml(a.name)}</div>
                    <div class="album-card-subtitle">${escapeHtml(tn('item_count', a.photoCount))}</div>
                </div>`).join('');
            userGrid.querySelectorAll('.album-card').forEach(card => {
                card.addEventListener('click', () => navigateTo('album-detail', { albumId: card.dataset.albumId }));
            });
        }
    } catch (e) {
        if (reqToken !== navRequestToken) return;
        userGrid.innerHTML = renderEmptyState('fa-triangle-exclamation', t('empty_albums_error_title'), e.message);
    }

    try {
        const folders = await API.get('/api/folders-summary');
        if (reqToken !== navRequestToken) return;
        folderGrid.innerHTML = folders.map(f => `
            <div class="album-card" data-folder="${escapeHtml(f.path)}">
                <div class="album-cover single-cover"><img src="/api/thumbnail?id=${escapeHtml(f.coverId)}" loading="lazy" decoding="async" alt=""></div>
                <div class="album-card-title">${escapeHtml(f.path.split(/[\\/]/).filter(Boolean).pop() || f.path)}</div>
                <div class="album-card-subtitle">${escapeHtml(tn('item_count', f.count))}</div>
            </div>`).join('');
        folderGrid.querySelectorAll('.album-card').forEach(card => {
            card.addEventListener('click', () => navigateTo('folder', { folder: card.dataset.folder }));
        });
    } catch (e) {
        if (reqToken !== navRequestToken) return;
        folderGrid.innerHTML = '';
    }
}

async function loadAlbumDetail(albumId) {
    const reqToken = navRequestToken;
    currentAlbumId = albumId;
    const container = document.getElementById('albumDetailContainer');
    const titleEl = document.getElementById('albumDetailTitle');
    titleEl.textContent = '';
    titleEl.dataset.originalName = '';
    container.innerHTML = '<div class="loading-spinner"><i class="fa-solid fa-circle-notch fa-spin"></i></div>';
    try {
        const album = await API.get(`/api/albums/${encodeURIComponent(albumId)}`);
        if (reqToken !== navRequestToken) return;
        titleEl.textContent = album.name;
        titleEl.dataset.originalName = album.name;
        const photos = await API.get(`/api/photos?albumId=${encodeURIComponent(albumId)}`);
        if (reqToken !== navRequestToken) return;
        renderGroupedGrid(container, photos, {
            removeFromAlbumId: albumId,
            emptyIcon: 'fa-folder-open',
            emptyTitle: t('empty_album_detail_title'),
            emptyText: t('empty_album_detail_text')
        });
    } catch (e) {
        if (reqToken !== navRequestToken) return;
        container.innerHTML = renderEmptyState('fa-triangle-exclamation', t('empty_album_detail_error_title'), e.message);
    }
}

async function renameCurrentAlbum(newName) {
    if (!currentAlbumId || !newName || !newName.trim()) return;
    const trimmed = newName.trim();
    try {
        await API.put(`/api/albums/${encodeURIComponent(currentAlbumId)}`, { name: trimmed });
        const titleEl = document.getElementById('albumDetailTitle');
        if (titleEl) titleEl.dataset.originalName = trimmed;
        Toast.success(t('toast_album_renamed'));
    } catch (e) {
        Toast.error(t('toast_album_rename_error', { error: e.message }));
    }
}

async function deleteCurrentAlbum() {
    if (!currentAlbumId) return;
    const ok = await confirmDialog({
        title: t('album_delete_confirm_title'),
        message: t('album_delete_confirm_message'),
        confirmLabel: t('album_delete_confirm_button'),
        cancelLabel: t('dialog_cancel'),
        danger: true
    });
    if (!ok) return;
    try {
        await API.del(`/api/albums/${currentAlbumId}`);
        Toast.success(t('toast_album_deleted'));
        navigateTo('albums');
    } catch (e) {
        Toast.error(t('toast_album_delete_error', { error: e.message }));
    }
}

async function albumPickerDialog(photoIds) {
    let albums = [];
    try {
        albums = await API.get('/api/albums');
    } catch (e) {
        Toast.error(t('toast_albums_load_error'));
        return;
    }

    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'confirm-overlay';
        const listHtml = albums.map(a => `
            <div class="album-picker-item" data-album-id="${escapeHtml(a.id)}">
                ${a.coverPhotoId ? `<img class="album-picker-thumb" src="/api/thumbnail?id=${escapeHtml(a.coverPhotoId)}" alt="">` : '<div class="album-picker-thumb"></div>'}
                <span class="album-picker-name">${escapeHtml(a.name)}</span>
                <span style="font-size:12px;color:var(--text-secondary);">${a.photoCount}</span>
            </div>`).join('');

        overlay.innerHTML = `
            <div class="confirm-box" role="dialog" aria-modal="true">
                <h3 class="confirm-title">${escapeHtml(t('album_picker_title'))}</h3>
                <div class="album-picker-list">${listHtml || `<p style="color:var(--text-secondary);font-size:13px;padding:12px 0;">${escapeHtml(t('album_picker_no_albums'))}</p>`}</div>
                <div class="album-picker-new" id="albumPickerNewBtn"><i class="fa-solid fa-plus"></i> ${escapeHtml(t('album_picker_create_new'))}</div>
                <div class="confirm-actions" style="margin-top:16px;"><button class="confirm-btn confirm-cancel">${escapeHtml(t('album_picker_close'))}</button></div>
            </div>`;
        document.body.appendChild(overlay);
        requestAnimationFrame(() => overlay.classList.add('confirm-visible'));

        function close(result) {
            overlay.classList.remove('confirm-visible');
            setTimeout(() => overlay.remove(), 200);
            resolve(result);
        }

        overlay.querySelectorAll('.album-picker-item').forEach(item => {
            item.addEventListener('click', async () => {
                const albumId = item.dataset.albumId;
                try {
                    await API.post(`/api/albums/${albumId}/photos`, { photoIds });
                    Toast.success(t('toast_added_to_album'));
                    close(true);
                } catch (e) {
                    Toast.error(t('toast_add_to_album_error', { error: e.message }));
                    close(false);
                }
            });
        });
        overlay.querySelector('#albumPickerNewBtn').addEventListener('click', async () => {
            const name = await promptDialog({ title: t('album_picker_new_title'), placeholder: t('album_picker_new_placeholder'), confirmLabel: t('album_picker_new_confirm') });
            if (!name) return;
            try {
                const { album } = await API.post('/api/albums', { name });
                await API.post(`/api/albums/${album.id}/photos`, { photoIds });
                Toast.success(t('toast_album_created_with_photos'));
                close(true);
            } catch (e) {
                Toast.error(t('toast_album_create_error', { error: e.message }));
                close(false);
            }
        });
        overlay.querySelector('.confirm-cancel').addEventListener('click', () => close(false));
        overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(false); });
    });
}

// ============================== Papelera ==============================

let trashRetentionDaysCache = 30;

async function loadTrash() {
    const reqToken = navRequestToken;
    const container = document.getElementById('trashGrid');
    container.innerHTML = '<div class="loading-spinner"><i class="fa-solid fa-circle-notch fa-spin fa-2x"></i></div>';
    try {
        const photos = await API.get('/api/photos?view=trash');
        if (reqToken !== navRequestToken) return;
        renderGroupedGrid(container, photos, {
            grouped: false,
            trashView: true,
            trashRetentionDays: trashRetentionDaysCache,
            emptyIcon: 'fa-trash-can',
            emptyTitle: t('empty_trash_title'),
            emptyText: ''
        });
    } catch (e) {
        if (reqToken !== navRequestToken) return;
        container.innerHTML = renderEmptyState('fa-triangle-exclamation', t('empty_trash_error_title'), e.message);
    }
}

// ============================== Barra de selección: acciones ==============================

function wireSelectionActionBar() {
    document.getElementById('btnSelectionCancel').addEventListener('click', clearSelection);

    document.getElementById('btnSelFavorite').addEventListener('click', async () => {
        const ids = selectedIdsArray();
        if (ids.length === 0) return;
        const selectedPhotos = currentGridPhotos.filter(p => ids.includes(p.id));
        const allFav = selectedPhotos.length > 0 && selectedPhotos.every(p => p.favorite);
        const action = allFav ? 'unfavorite' : 'favorite';
        clearSelection();
        try {
            await API.post('/api/photos/batch', { ids, action });
            Toast.success(tn(allFav ? 'toast_unfavorited' : 'toast_favorited', ids.length));
            refreshActiveView();
        } catch (e) {
            Toast.error(t('toast_favorite_error', { error: e.message }));
        }
    });

    const btnChangeDate = document.getElementById('btnSelChangeDate');
    if (btnChangeDate) {
        btnChangeDate.addEventListener('click', async () => {
            const ids = selectedIdsArray();
            if (ids.length === 0) return;
            const firstPhoto = currentGridPhotos.find(p => ids.includes(p.id));
            const newDate = await datePickerDialog({
                title: t('dialog_change_date_title'),
                message: t('dialog_change_date_prompt'),
                initialDate: firstPhoto ? firstPhoto.dateTaken : null
            });
            if (!newDate) return;
            try {
                await API.post('/api/photos/batch', { ids, action: 'changeDate', dateTaken: newDate });
                ids.forEach(id => {
                    const p = currentGridPhotos.find(x => x.id === id);
                    if (p) p.dateTaken = newDate;
                });
                Toast.success(tn('toast_date_updated', ids.length));
                clearSelection();
                refreshActiveView();
            } catch (e) {
                Toast.error(t('toast_date_update_error', { error: e.message }));
            }
        });
    }

    document.getElementById('btnSelAddAlbum').addEventListener('click', async () => {
        const ids = selectedIdsArray();
        clearSelection();
        await albumPickerDialog(ids);
        refreshActiveView();
    });

    document.getElementById('btnSelRemoveAlbum').addEventListener('click', async () => {
        const ids = selectedIdsArray();
        const albumId = selectionAlbumId;
        clearSelection();
        if (!albumId) return;
        try {
            await API.del(`/api/albums/${albumId}/photos`, { photoIds: ids });
            Toast.success(t('toast_removed_from_album'));
            refreshActiveView();
        } catch (e) {
            Toast.error(t('toast_remove_from_album_error', { error: e.message }));
        }
    });

    const btnSelRemovePerson = document.getElementById('btnSelRemovePerson');
    if (btnSelRemovePerson) {
        btnSelRemovePerson.addEventListener('click', async () => {
            const ids = selectedIdsArray();
            const personId = selectionPersonId;
            if (!personId || ids.length === 0) return;
            const ok = await confirmDialog({
                title: t('person_remove_confirm_title'),
                message: t('person_remove_confirm_message'),
                confirmLabel: t('person_remove_confirm_button'),
                cancelLabel: t('dialog_cancel'),
                danger: false
            });
            if (!ok) return;
            clearSelection();
            try {
                await API.post(`/api/people/${encodeURIComponent(personId)}/remove-photos`, { photoIds: ids });
                Toast.success(t('toast_person_face_removed'));
                refreshActiveView();
            } catch (e) {
                Toast.error(t('toast_person_face_remove_error', { error: e.message }));
            }
        });
    }

    document.getElementById('btnSelDownload').addEventListener('click', () => {
        const ids = selectedIdsArray();
        if (ids.length === 0) return;
        if (ids.length > 300) {
            Toast.error(t('toast_download_too_many'));
            return;
        }
        Toast.info(t('toast_download_preparing'));
        const a = document.createElement('a');
        a.href = `/api/download/zip?ids=${encodeURIComponent(ids.join(','))}`;
        a.download = '';
        document.body.appendChild(a);
        a.click();
        a.remove();
    });

    document.getElementById('btnSelTrash').addEventListener('click', async () => {
        const ids = selectedIdsArray();
        const count = ids.length;
        clearSelection();
        try {
            await API.post('/api/photos/batch', { ids, action: 'trash' });
            refreshActiveView();
            Toast.action(tn('toast_trashed', count), t('toast_undo'), async () => {
                try {
                    await API.post('/api/photos/batch', { ids, action: 'restore' });
                    Toast.success(t('toast_restored'));
                    refreshActiveView();
                } catch (e) {
                    Toast.error(t('toast_undo_error', { error: e.message }));
                }
            });
        } catch (e) {
            Toast.error(t('toast_trash_error', { error: e.message }));
        }
    });

    document.getElementById('btnSelRestore').addEventListener('click', async () => {
        const ids = selectedIdsArray();
        clearSelection();
        try {
            await API.post('/api/photos/batch', { ids, action: 'restore' });
            Toast.success(t('toast_restore_success'));
            refreshActiveView();
        } catch (e) {
            Toast.error(t('toast_restore_error', { error: e.message }));
        }
    });

    document.getElementById('btnSelDeleteForever').addEventListener('click', async () => {
        const ids = selectedIdsArray();
        const ok = await confirmDialog({
            title: tn('toast_delete_forever_confirm_title', ids.length),
            message: t('toast_delete_forever_confirm_message'),
            confirmLabel: t('toast_delete_forever_confirm_button'),
            cancelLabel: t('dialog_cancel'),
            danger: true
        });
        if (!ok) return;
        clearSelection();
        try {
            await API.post('/api/photos/batch', { ids, action: 'deleteForever' });
            Toast.success(t('toast_deleted_forever'));
            refreshActiveView();
        } catch (e) {
            Toast.error(t('toast_delete_error', { error: e.message }));
        }
    });
}

// ============================== Almacenamiento ==============================

function updateTrashNoticeText() {
    const trashText = document.getElementById('trashRetentionNoticeText');
    if (trashText) {
        trashText.textContent = t('trash_retention_notice', { days: trashRetentionDaysCache || 30 });
    }
}

async function updateStorageInfo() {
    try {
        const config = await API.get('/api/config');
        window.appConfig = Object.assign(window.appConfig || {}, config || {});
        trashRetentionDaysCache = config.trashRetentionDays || 30;
        updateTrashNoticeText();
    } catch (e) {}

    const bar = document.getElementById('storageBar');
    const text = document.getElementById('storageText');
    if (!bar || !text) return;

    try {
        const info = await API.get('/api/storage');
        if (info.disk && info.disk.totalBytes) {
            const usedByApp = info.totalBytes;
            const pct = Math.min(100, (usedByApp / info.disk.totalBytes) * 100);
            bar.style.width = pct.toFixed(1) + '%';
            text.textContent = t('storage_indexed_of', { used: formatBytes(usedByApp), free: formatBytes(info.disk.freeBytes), total: formatBytes(info.disk.totalBytes) });
        } else {
            bar.style.width = '100%';
            text.textContent = t('storage_no_disk_info', { count: info.totalPhotos, size: formatBytes(info.totalBytes) });
        }
    } catch (e) {}
}

// ============================== Personas ==============================

let peopleSelectionMode = false;
let selectedPeopleIds = new Set();
let currentPeopleSuggestions = [];
let lastLoadedPeopleRev = -1;
let lastSoftPeopleRefreshAt = 0;
let peopleSoftRefreshInFlight = false;
let pendingPeopleRefreshBanner = false;
let lastPeopleScanCardKey = '';

function formatEta(etaSeconds) {
    if (typeof etaSeconds !== 'number' || !Number.isFinite(etaSeconds) || etaSeconds <= 0) return '';
    if (etaSeconds < 60) return t('people_scan_eta_lt_min');
    const totalMin = Math.max(1, Math.round(etaSeconds / 60));
    if (totalMin < 60) return t('people_scan_eta_min', { min: totalMin });
    const hr = Math.floor(totalMin / 60);
    const min = totalMin % 60;
    return t('people_scan_eta_hr', { hr, min });
}

function fmtNum(n) {
    const val = Number(n) || 0;
    try { return val.toLocaleString(); } catch (e) { return String(val); }
}

function renderPeopleUpgradeBanner(legacyCount) {
    const banner = document.getElementById('peopleUpgradeBanner');
    if (!banner) return;
    if (legacyCount > 0) {
        banner.style.display = 'flex';
        banner.innerHTML = `
            <div class="people-banner-body">
                <i class="fa-solid fa-wand-magic-sparkles"></i>
                <span>${escapeHtml(tn('people_upgrade_banner_text', legacyCount))}</span>
            </div>
            <button type="button" class="settings-btn-primary" id="btnUpgradeLegacyFaces">
                ${escapeHtml(t('people_upgrade_banner_button'))}
            </button>`;
        const btn = document.getElementById('btnUpgradeLegacyFaces');
        if (btn) {
            btn.addEventListener('click', async () => {
                btn.disabled = true;
                try {
                    const res = await API.post('/api/faces/rescan', { onlyLegacy: true, preserveNames: true });
                    const marked = res.marked || legacyCount;
                    Toast.success(tn('toast_face_rescan_started', marked));
                    banner.style.display = 'none';
                    banner.innerHTML = '';
                    if (typeof window.pollFaceStatusNow === 'function') window.pollFaceStatusNow();
                } catch (e) {
                    btn.disabled = false;
                    Toast.error(t('toast_face_rescan_error', { error: e.message }));
                }
            });
        }
        return;
    }
    banner.style.display = 'none';
    banner.innerHTML = '';
}

function ensurePeopleScanCardStructure(card, st) {
    const isError = st.state === 'error';
    const isUserPaused = st.state === 'paused_user';
    const isPaused = Boolean(st.paused);
    const mode = st.mode || 'balanced';
    const btnKind = isError ? 'retry' : (isUserPaused ? 'resume' : 'pause');
    const cardKey = `${st.state}|${mode}|${btnKind}|${pendingPeopleRefreshBanner ? 1 : 0}`;
    if (cardKey === lastPeopleScanCardKey && card.firstElementChild) return;
    lastPeopleScanCardKey = cardKey;

    card.classList.toggle('is-paused', isPaused);
    card.classList.toggle('is-error', isError);

    let iconHtml = '<i class="fa-solid fa-circle-notch fa-spin"></i>';
    if (isError) iconHtml = '<i class="fa-solid fa-triangle-exclamation"></i>';
    else if (isPaused) iconHtml = '<i class="fa-solid fa-pause"></i>';

    const actionIcon = btnKind === 'retry' ? 'fa-rotate-right' : (btnKind === 'resume' ? 'fa-play' : 'fa-pause');
    const actionLabel = btnKind === 'retry'
        ? t('people_scan_btn_retry')
        : (btnKind === 'resume' ? t('people_scan_btn_resume') : t('people_scan_btn_pause'));
    const actionCls = btnKind === 'retry'
        ? 'people-scan-action-btn is-danger'
        : (btnKind === 'resume' ? 'people-scan-action-btn is-primary' : 'people-scan-action-btn');

    const newPeopleBtnHtml = pendingPeopleRefreshBanner
        ? `<button type="button" class="people-scan-action-btn is-primary" id="btnPeopleShowNew"><i class="fa-solid fa-arrows-rotate"></i> ${escapeHtml(t('people_scan_new_people_btn'))}</button>`
        : '';

    card.innerHTML = `
        <div class="people-scan-card-top">
            <div class="people-scan-card-heading">
                <div class="people-scan-card-icon">${iconHtml}</div>
                <div class="people-scan-card-titles">
                    <div class="people-scan-card-title" id="peopleScanCardTitle"></div>
                    <div class="people-scan-card-subtitle" id="peopleScanCardSubtitle"></div>
                </div>
            </div>
            <div class="people-scan-card-controls">
                ${newPeopleBtnHtml}
                <div class="people-scan-mode-chips" role="group">
                    <button type="button" class="people-scan-mode-chip ${mode === 'eco' ? 'active' : ''}" data-mode="eco">${escapeHtml(t('settings_face_mode_eco'))}</button>
                    <button type="button" class="people-scan-mode-chip ${mode === 'balanced' ? 'active' : ''}" data-mode="balanced">${escapeHtml(t('settings_face_mode_balanced'))}</button>
                    <button type="button" class="people-scan-mode-chip ${mode === 'fast' ? 'active' : ''}" data-mode="fast">${escapeHtml(t('settings_face_mode_fast'))}</button>
                </div>
                <button type="button" class="${actionCls}" id="btnPeopleScanToggle" data-action="${btnKind}">
                    <i class="fa-solid ${actionIcon}"></i> <span>${escapeHtml(actionLabel)}</span>
                </button>
            </div>
        </div>
        <div class="people-scan-bar-track">
            <div class="people-scan-bar-fill" id="peopleScanBarFill"></div>
        </div>
        <div class="people-scan-card-footer">
            <div class="people-scan-footer-left" id="peopleScanFooterLeft"></div>
            <div class="people-scan-footer-right" id="peopleScanFooterRight"></div>
        </div>`;

    card.querySelectorAll('.people-scan-mode-chip').forEach(btn => {
        btn.addEventListener('click', async () => {
            const newMode = btn.dataset.mode;
            try {
                await API.post('/api/config', { faceScanMode: newMode });
                if (window.appConfig) window.appConfig.faceScanMode = newMode;
                if (typeof setFaceScanModeUI === 'function') setFaceScanModeUI(newMode);
                if (typeof window.pollFaceStatusNow === 'function') window.pollFaceStatusNow();
            } catch (e) {
                Toast.error(e.message || String(e));
            }
        });
    });

    const toggleBtn = card.querySelector('#btnPeopleScanToggle');
    if (toggleBtn) {
        toggleBtn.addEventListener('click', async () => {
            toggleBtn.disabled = true;
            try {
                const action = toggleBtn.dataset.action;
                const endpoint = action === 'pause' ? '/api/faces/pause' : '/api/faces/resume';
                await API.post(endpoint, {});
                if (typeof window.pollFaceStatusNow === 'function') window.pollFaceStatusNow();
            } catch (e) {
                toggleBtn.disabled = false;
                Toast.error(e.message || String(e));
            }
        });
    }

    const showNewBtn = card.querySelector('#btnPeopleShowNew');
    if (showNewBtn) {
        showNewBtn.addEventListener('click', () => {
            pendingPeopleRefreshBanner = false;
            lastPeopleScanCardKey = '';
            refreshPeopleGridSoft();
        });
    }
}

function updatePeopleScanStatusUI(st) {
    const card = document.getElementById('peopleScanProgressCard');
    if (!card || !st) return;

    if (st.engine !== 'onnx' || st.state === 'disabled') {
        card.style.display = 'none';
        return;
    }

    // Mostrar si hay fotos pendientes, legacy en cola, error o estado activo/pausado
    const shouldShow = Boolean(
        st.unscannedCount > 0 ||
        st.legacyQueuedCount > 0 ||
        st.scanning ||
        st.paused ||
        st.state === 'error'
    );

    if (st.legacyCount > 0) {
        renderPeopleUpgradeBanner(st.legacyCount);
    } else {
        const upBanner = document.getElementById('peopleUpgradeBanner');
        if (upBanner && upBanner.style.display !== 'none') renderPeopleUpgradeBanner(0);
    }

    // Detectar nuevas personas agrupadas mientras estamos en Personas
    const peoplePage = document.getElementById('page-people');
    const onPeople = Boolean(peoplePage && peoplePage.classList.contains('active'));
    if (onPeople && !peopleSelectionMode && typeof st.clustersVersion === 'number' && st.clustersVersion > lastLoadedPeopleRev && lastLoadedPeopleRev >= 0) {
        const vp = document.querySelector('.page-viewport');
        const hasCards = Boolean(document.querySelector('#peopleGrid .person-card'));
        const nearTop = !vp || vp.scrollTop < 80;
        const canAutoRefresh = !hasCards || (nearTop && (Date.now() - lastSoftPeopleRefreshAt) >= 15000);
        if (canAutoRefresh) {
            pendingPeopleRefreshBanner = false;
            refreshPeopleGridSoft();
        } else {
            pendingPeopleRefreshBanner = true;
        }
    } else if (pendingPeopleRefreshBanner && !onPeople) {
        pendingPeopleRefreshBanner = false;
    }

    if (!shouldShow) {
        card.style.display = 'none';
        lastPeopleScanCardKey = '';
        return;
    }

    card.style.display = 'flex';
    ensurePeopleScanCardStructure(card, st);

    const total = st.totalEligible || 0;
    const done = st.scannedCount || 0;
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    const hasLegacyQueue = (st.legacyQueuedCount || 0) > 0;

    let titleText = t('people_scan_title_scanning');
    if (st.state === 'error') titleText = t('people_scan_title_error');
    else if (st.state === 'paused_user') titleText = t('people_scan_title_paused_user');
    else if (st.state === 'paused_busy') titleText = t('people_scan_title_paused_busy');
    else if (st.state === 'paused_scan') titleText = t('people_scan_title_paused_scan');
    else if (st.state === 'starting') titleText = t('people_scan_title_starting');
    else if (st.state === 'clustering') titleText = t('people_scan_title_clustering');
    else if (hasLegacyQueue) titleText = t('people_scan_title_legacy');

    const subtitleParts = [];
    if (hasLegacyQueue) {
        subtitleParts.push(tn('people_scan_legacy_left', st.legacyQueuedCount));
    }
    if (total > 0) {
        subtitleParts.push(t('people_scan_total_progress', { done: fmtNum(done), total: fmtNum(total), pct }));
    }

    const titleEl = card.querySelector('#peopleScanCardTitle');
    const subtitleEl = card.querySelector('#peopleScanCardSubtitle');
    const barEl = card.querySelector('#peopleScanBarFill');
    const leftEl = card.querySelector('#peopleScanFooterLeft');
    const rightEl = card.querySelector('#peopleScanFooterRight');

    if (titleEl) titleEl.textContent = titleText;
    if (subtitleEl) subtitleEl.textContent = subtitleParts.join(' · ');

    if (barEl) {
        const indeterminate = st.state === 'starting' || st.state === 'clustering';
        barEl.classList.toggle('is-indeterminate', indeterminate);
        if (!indeterminate) barEl.style.width = `${pct}%`;
    }

    if (leftEl) {
        const leftItems = [];
        if (st.state === 'error') {
            leftItems.push(`<span class="people-scan-error-detail">${escapeHtml(st.lastError || t('people_scan_auto_recover_hint'))}</span>`);
            if (st.lastError) leftItems.push(`<span>${escapeHtml(t('people_scan_auto_recover_hint'))}</span>`);
        } else if (st.currentPhotoName && st.state === 'scanning') {
            leftItems.push(`<span class="people-scan-current-file" title="${escapeHtml(st.currentPhotoName)}">${escapeHtml(t('people_scan_processing', { file: st.currentPhotoName }))}</span>`);
        }
        if ((st.skippedErrorCount || 0) > 0) {
            leftItems.push(`<span>${escapeHtml(tn('people_scan_skipped', st.skippedErrorCount))}</span>`);
        }
        leftEl.innerHTML = leftItems.join('');
    }

    if (rightEl) {
        const rightParts = [];
        if (st.photosPerSec > 0 && st.scanning) {
            rightParts.push(t('people_scan_speed', { speed: st.photosPerSec }));
        }
        const eta = formatEta(st.etaSeconds);
        if (eta && st.scanning) rightParts.push(eta);
        rightEl.textContent = rightParts.join(' · ');
    }
}
window.updatePeopleScanStatusUI = updatePeopleScanStatusUI;

function renderPeopleSuggestionsBanner() {
    const banner = document.getElementById('peopleSuggestionsBanner');
    if (!banner) return;
    if (!Array.isArray(currentPeopleSuggestions) || currentPeopleSuggestions.length === 0) {
        banner.style.display = 'none';
        banner.innerHTML = '';
        return;
    }
    const s = currentPeopleSuggestions[0];
    const nameA = s.clusterA.name === 'Sin nombre' ? t('unnamed_person') : s.clusterA.name;
    const nameB = s.clusterB.name === 'Sin nombre' ? t('unnamed_person') : s.clusterB.name;
    banner.style.display = 'flex';
    banner.innerHTML = `
        <div class="suggestion-avatars">
            <img src="/api/face-image/${escapeHtml(s.clusterA.coverFaceId)}" alt="${escapeHtml(nameA)}">
            <span class="suggestion-plus"><i class="fa-solid fa-question"></i></span>
            <img src="/api/face-image/${escapeHtml(s.clusterB.coverFaceId)}" alt="${escapeHtml(nameB)}">
        </div>
        <div class="suggestion-info">
            <div class="suggestion-title">${escapeHtml(t('people_suggestion_title'))}</div>
            <div class="suggestion-subtitle">
                ${escapeHtml(nameA)} (${s.clusterA.facesCount}) · ${escapeHtml(nameB)} (${s.clusterB.facesCount})
                ${currentPeopleSuggestions.length > 1 ? `<span class="suggestion-counter">1 / ${currentPeopleSuggestions.length}</span>` : ''}
            </div>
        </div>
        <div class="suggestion-actions">
            <button type="button" class="settings-btn-primary" id="btnSuggestionYes">
                <i class="fa-solid fa-check"></i> ${escapeHtml(t('people_suggestion_yes'))}
            </button>
            <button type="button" class="storage-btn storage-btn-inline" id="btnSuggestionNo">
                <i class="fa-solid fa-xmark"></i> ${escapeHtml(t('people_suggestion_no'))}
            </button>
        </div>`;

    const yesBtn = document.getElementById('btnSuggestionYes');
    const noBtn = document.getElementById('btnSuggestionNo');
    if (yesBtn) {
        yesBtn.addEventListener('click', async () => {
            yesBtn.disabled = true;
            if (noBtn) noBtn.disabled = true;
            try {
                await API.post('/api/people/merge', { clusterIds: [s.clusterA.id, s.clusterB.id] });
                Toast.success(t('toast_merge_success'));
                loadPeople();
            } catch (e) {
                Toast.error(t('toast_merge_error', { error: e.message }));
                yesBtn.disabled = false;
                if (noBtn) noBtn.disabled = false;
            }
        });
    }
    if (noBtn) {
        noBtn.addEventListener('click', async () => {
            noBtn.disabled = true;
            if (yesBtn) yesBtn.disabled = true;
            try {
                await API.post('/api/people/not-same', { clusterIdA: s.clusterA.id, clusterIdB: s.clusterB.id });
                currentPeopleSuggestions.shift();
                renderPeopleSuggestionsBanner();
            } catch (e) {
                Toast.error(e.message || String(e));
                noBtn.disabled = false;
                if (yesBtn) yesBtn.disabled = false;
            }
        });
    }
}

function renderPeopleGridCards(grid, people) {
    if (!people || people.length === 0) {
        grid.innerHTML = renderEmptyState('fa-face-smile', t('empty_people_title'), t('empty_people_text'));
        return;
    }
    grid.innerHTML = people.map(p => `
        <div class="person-card" data-cluster-id="${escapeHtml(p.id)}">
            <div class="person-avatar-wrap">
                <img class="person-avatar" src="/api/face-image/${escapeHtml(p.coverFace.id)}" loading="lazy" decoding="async" alt="${escapeHtml(p.name)}">
                <div class="person-select-check"><i class="fa-solid fa-check"></i></div>
            </div>
            <div class="person-name">${escapeHtml(p.name === 'Sin nombre' ? t('unnamed_person') : p.name)}</div>
            <div class="person-face-count">${escapeHtml(tn('photo_count', p.facesCount))}</div>
        </div>`).join('');

    grid.querySelectorAll('.person-card').forEach(card => {
        card.addEventListener('click', () => {
            const clusterId = card.dataset.clusterId;
            if (peopleSelectionMode) {
                togglePersonSelect(clusterId, card);
            } else {
                navigateTo('person-detail', { personId: clusterId });
            }
        });
    });
}

async function refreshPeopleGridSoft() {
    if (peopleSoftRefreshInFlight || peopleSelectionMode) return;
    const grid = document.getElementById('peopleGrid');
    const peoplePage = document.getElementById('page-people');
    if (!grid || !peoplePage || !peoplePage.classList.contains('active')) return;
    peopleSoftRefreshInFlight = true;
    lastSoftPeopleRefreshAt = Date.now();
    try {
        const [people, suggestions, faceStatus] = await Promise.all([
            API.get('/api/people'),
            API.get('/api/people/suggestions').catch(() => []),
            API.get('/api/faces/status').catch(() => null)
        ]);
        if (faceStatus && typeof faceStatus.clustersVersion === 'number') {
            lastLoadedPeopleRev = faceStatus.clustersVersion;
        }
        pendingPeopleRefreshBanner = false;
        currentPeopleSuggestions = Array.isArray(suggestions) ? suggestions : [];
        renderPeopleSuggestionsBanner();
        renderPeopleGridCards(grid, people);
        if (faceStatus) updatePeopleScanStatusUI(faceStatus);
    } catch (e) {
        // Silencioso en refresco suave
    } finally {
        peopleSoftRefreshInFlight = false;
    }
}
window.refreshPeopleGridSoft = refreshPeopleGridSoft;

async function loadPeople() {
    const reqToken = navRequestToken;
    const grid = document.getElementById('peopleGrid');
    grid.innerHTML = '<div class="loading-spinner"><i class="fa-solid fa-circle-notch fa-spin fa-2x"></i></div>';
    exitPeopleSelectionMode();
    pendingPeopleRefreshBanner = false;

    try {
        const [people, suggestions, faceStatus] = await Promise.all([
            API.get('/api/people'),
            API.get('/api/people/suggestions').catch(() => []),
            API.get('/api/faces/status').catch(() => null)
        ]);
        if (reqToken !== navRequestToken) return;

        if (faceStatus && typeof faceStatus.clustersVersion === 'number') {
            lastLoadedPeopleRev = faceStatus.clustersVersion;
        }
        lastSoftPeopleRefreshAt = Date.now();

        renderPeopleUpgradeBanner(
            faceStatus && faceStatus.engine === 'onnx' && faceStatus.legacyCount > 0 ? faceStatus.legacyCount : 0
        );
        if (faceStatus) updatePeopleScanStatusUI(faceStatus);

        currentPeopleSuggestions = Array.isArray(suggestions) ? suggestions : [];
        renderPeopleSuggestionsBanner();
        renderPeopleGridCards(grid, people);
    } catch (e) {
        if (reqToken !== navRequestToken) return;
        grid.innerHTML = renderEmptyState('fa-triangle-exclamation', t('empty_people_error_title'), e.message);
    }
}

function togglePersonSelect(clusterId, card) {
    if (selectedPeopleIds.has(clusterId)) {
        selectedPeopleIds.delete(clusterId);
        card.classList.remove('selected');
    } else {
        selectedPeopleIds.add(clusterId);
        card.classList.add('selected');
    }
    updateMergeSelectionUI();
}

// Mantiene sincronizados el contador y el botón de "Agrupar" tanto en el encabezado como en la
// barra flotante de abajo (así funcionan igual sin importar cuál use la persona).
function updateMergeSelectionUI() {
    const count = selectedPeopleIds.size;
    const countText = tn('people_selected_count', count);
    const disabled = count < 2;
    const headerCount = document.getElementById('selectedCountText');
    const fabCount = document.getElementById('fabSelectedCount');
    const headerBtn = document.getElementById('btnConfirmMerge');
    const fabBtn = document.getElementById('fabConfirmMerge');
    if (headerCount) headerCount.textContent = countText;
    if (fabCount) fabCount.textContent = countText;
    if (headerBtn) headerBtn.disabled = disabled;
    if (fabBtn) fabBtn.disabled = disabled;
}

async function mergeSelectedPeople() {
    const clusterIds = Array.from(selectedPeopleIds);
    if (clusterIds.length < 2) return;
    try {
        await API.post('/api/people/merge', { clusterIds });
        Toast.success(t('toast_merge_success'));
        loadPeople();
    } catch (e) {
        Toast.error(t('toast_merge_error', { error: e.message }));
    }
}

function enterPeopleSelectionMode() {
    peopleSelectionMode = true;
    selectedPeopleIds.clear();
    document.getElementById('peopleGrid').classList.add('grid-selection-mode');
    document.getElementById('peopleDefaultActions').style.display = 'none';
    document.getElementById('peopleSelectionActions').style.display = 'flex';
    const fab = document.getElementById('peopleMergeFab');
    if (fab) fab.style.display = 'flex';
    updateMergeSelectionUI();
}

function exitPeopleSelectionMode() {
    peopleSelectionMode = false;
    selectedPeopleIds.clear();
    const grid = document.getElementById('peopleGrid');
    grid.classList.remove('grid-selection-mode');
    grid.querySelectorAll('.person-card.selected').forEach(el => el.classList.remove('selected'));
    document.getElementById('peopleDefaultActions').style.display = 'flex';
    document.getElementById('peopleSelectionActions').style.display = 'none';
    const fab = document.getElementById('peopleMergeFab');
    if (fab) fab.style.display = 'none';
}

async function loadPersonDetail(personId) {
    const reqToken = navRequestToken;
    currentPersonId = personId;
    const container = document.getElementById('personPhotosGrid');
    const nameInput = document.getElementById('personNameInput');
    nameInput.value = '';
    container.innerHTML = '<div class="loading-spinner"><i class="fa-solid fa-circle-notch fa-spin"></i></div>';
    try {
        const [person, photos] = await Promise.all([
            API.get(`/api/people/${encodeURIComponent(personId)}`),
            API.get(`/api/photos?personId=${encodeURIComponent(personId)}`)
        ]);
        if (reqToken !== navRequestToken) return;
        if (person) nameInput.value = person.name === 'Sin nombre' ? '' : person.name;
        renderGroupedGrid(container, photos, {
            removeFromPersonId: personId,
            emptyIcon: 'fa-face-smile',
            emptyTitle: t('empty_person_detail_title')
        });
    } catch (e) {
        if (reqToken !== navRequestToken) return;
        container.innerHTML = renderEmptyState('fa-triangle-exclamation', t('empty_generic_error_title'), e.message);
    }
}

// ============================== Lugares ==============================

async function loadPlaces() {
    const reqToken = navRequestToken;
    const mapDiv = document.getElementById('placesMap');

    // El mapa (Leaflet) se carga desde un CDN. Si no hay internet o el CDN no
    // respondió, `L` no existe: sin esta guarda, entrar a "Lugares" lanzaba una
    // excepción no controlada (ReferenceError) y dejaba la sección rota. Ahora
    // avisa con elegancia en vez de romperse.
    if (typeof L === 'undefined') {
        mapDiv.innerHTML = renderEmptyState('fa-location-dot', t('places_map_unavailable_title'), t('places_map_unavailable_text'));
        return;
    }

    if (!placesMapInstance) {
        placesMapInstance = L.map(mapDiv).setView([20, 0], 2);
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '&copy; OpenStreetMap',
            maxZoom: 19
        }).addTo(placesMapInstance);
    }

    try {
        const withGps = await API.get('/api/photos?hasGps=1');
        if (reqToken !== navRequestToken) return;

        if (placesMapInstance._photoMarkers) {
            placesMapInstance._photoMarkers.forEach(m => placesMapInstance.removeLayer(m));
        }
        placesMapInstance._photoMarkers = [];

        const bounds = [];
        if (withGps.length > 0) {
            withGps.slice(0, 2000).forEach(photo => {
                const marker = L.marker([photo.latitude, photo.longitude]).addTo(placesMapInstance);
                const popupDiv = document.createElement('div');
                popupDiv.innerHTML = `<img src="/api/thumbnail?id=${photo.id}" alt="">`;
                popupDiv.querySelector('img').addEventListener('click', () => {
                    if (typeof window.openLightboxAt === 'function') window.openLightboxAt([photo], 0, {});
                });
                marker.bindPopup(popupDiv);
                placesMapInstance._photoMarkers.push(marker);
                bounds.push([photo.latitude, photo.longitude]);
            });
            if (bounds.length > 0) placesMapInstance.fitBounds(bounds, { padding: [40, 40], maxZoom: 12 });
        }

        setTimeout(() => placesMapInstance.invalidateSize(), 150);
    } catch (e) {
        if (reqToken !== navRequestToken) return;
        Toast.error(t('toast_places_load_error', { error: e.message }));
    }
}

// ============================== Configuración ==============================

let pendingFolders = [];
let pendingFaceScanMode = 'balanced';

function setFaceScanModeUI(mode) {
    const valid = ['eco', 'balanced', 'fast'].includes(mode) ? mode : 'balanced';
    pendingFaceScanMode = valid;
    document.querySelectorAll('#faceScanModeGroup .face-mode-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.mode === valid);
    });
}

function updateFaceEngineStatusUI(st) {
    const el = document.getElementById('faceEngineStatusText');
    if (!el || !st) return;
    const label = st.modelLabel || (st.engine === 'onnx' ? 'SCRFD-2.5G + EdgeFace-XS' : 'face-api.js');
    let extra = '';
    if (st.state === 'disabled') {
        extra = t('settings_face_status_disabled');
    } else if (st.state === 'error') {
        extra = t('settings_face_status_error');
    } else if (st.state === 'clustering') {
        extra = t('settings_face_status_clustering');
    } else if (st.state === 'starting') {
        extra = t('header_analyzing_faces_starting');
    } else if (st.state === 'paused_scan' || st.state === 'paused_busy' || st.state === 'paused_user') {
        extra = t('settings_face_status_paused');
    } else if (st.scanning && st.totalEligible > 0) {
        extra = st.photosPerSec > 0
            ? `${fmtNum(st.scannedCount)}/${fmtNum(st.totalEligible)} · ${st.photosPerSec} img/s`
            : `${fmtNum(st.scannedCount)}/${fmtNum(st.totalEligible)}`;
    } else if (st.totalEligible > 0 && st.unscannedCount === 0) {
        extra = t('settings_face_status_ready');
    } else {
        extra = t('settings_face_status_idle');
    }
    el.textContent = `${label} · ${extra}`;
}
window.updateFaceEngineStatusUI = updateFaceEngineStatusUI;

async function loadSettings() {
    try {
        const config = await API.get('/api/config');
        window.appConfig = Object.assign(window.appConfig || {}, config || {});
        if (config.version) {
            const badge = document.getElementById('appVersionBadge');
            if (badge) badge.textContent = `Local Photos v${config.version}`;
        }
        pendingFolders = [...(config.folders || [])];
        renderFoldersList();

        document.getElementById('faceRecognitionToggle').checked = config.faceRecognitionEnabled !== false;
        setFaceScanModeUI(config.faceScanMode || 'balanced');
        const thresh = config.clusterThreshold !== undefined ? config.clusterThreshold : 0.44;
        document.getElementById('clusterThresholdInput').value = thresh;
        updateThresholdText(thresh);
        applyThresholdDescription(); // localiza el texto de ayuda (Estricto/Permisivo) según el idioma

        API.get('/api/faces/status').then(updateFaceEngineStatusUI).catch(() => {});

        document.getElementById('trashRetentionInput').value = config.trashRetentionDays || 30;

        const shb = document.getElementById('showHebrewDateToggle');
        const sortHb = document.getElementById('sortByHebrewDateToggle');
        const memHb = document.getElementById('memoriesHebrewDateToggle');
        if (shb) shb.checked = config.showHebrewDate === true;
        if (sortHb) sortHb.checked = config.sortByHebrewDate === true;
        if (memHb) memHb.checked = config.memoriesHebrewDate === true;
        const scanStart = document.getElementById('scanOnStartupToggle');
        if (scanStart) scanStart.checked = config.scanOnStartup === true;
    } catch (e) {
        Toast.error(t('toast_settings_load_error', { error: e.message }));
    }
}

function applyThresholdDescription() {
    const el = document.getElementById('thresholdDescription');
    if (!el) return;
    el.innerHTML = t('settings_threshold_description', {
        strict: `<strong>${escapeHtml(t('settings_threshold_strict_word'))}</strong>`,
        permissive: `<strong>${escapeHtml(t('settings_threshold_permissive_word'))}</strong>`
    });
}

function renderFoldersList() {
    const list = document.getElementById('foldersList');
    if (pendingFolders.length === 0) {
        list.innerHTML = `<p class="empty-folders-text" data-i18n="settings_no_folders">${escapeHtml(t('settings_no_folders'))}</p>`;
        return;
    }

    const removeLabel = escapeHtml(t('settings_folder_remove'));
    list.innerHTML = pendingFolders.map((f, i) => `
        <div class="folder-row">
            <i class="fa-solid fa-hard-drive"></i>
            <span class="folder-row-path">${escapeHtml(f)}</span>
            <button class="folder-row-remove" data-index="${i}" title="${removeLabel}"><i class="fa-solid fa-xmark"></i></button>
        </div>`).join('');
    list.querySelectorAll('.folder-row-remove').forEach(btn => {
        btn.addEventListener('click', () => {
            pendingFolders.splice(parseInt(btn.dataset.index, 10), 1);
            renderFoldersList();
        });
    });
}

function updateThresholdText(value) {
    const v = parseFloat(value);
    let label = t('settings_threshold_balanced');
    if (v <= 0.41) label = t('settings_threshold_strict_full');
    else if (v >= 0.48) label = t('settings_threshold_permissive_full');
    document.getElementById('thresholdValueText').textContent = `${t('settings_threshold_current_prefix', { value: v.toFixed(2) })} — ${label}`;
}

function wireSettingsPage() {
    document.getElementById('btnAddFolder').addEventListener('click', () => {
        const input = document.getElementById('newFolderPathInput');
        const val = input.value.trim();
        if (!val) return;
        if (pendingFolders.includes(val)) {
            Toast.error(t('toast_folder_already_added'));
            return;
        }
        pendingFolders.push(val);
        input.value = '';
        renderFoldersList();
    });

    const btnBrowse = document.getElementById('btnBrowseFolder');
    if (btnBrowse) {
        btnBrowse.addEventListener('click', async () => {
            btnBrowse.disabled = true;
            try {
                const res = await API.post('/api/browse-folder', {});
                if (res && res.folderPath) {
                    document.getElementById('newFolderPathInput').value = res.folderPath;
                }
            } catch (e) {
                console.warn('[app] Error con el explorador nativo de carpetas:', e.message);
                Toast.error(t('toast_browse_folder_error'));
            } finally {
                btnBrowse.disabled = false;
            }
        });
    }

    document.getElementById('newFolderPathInput').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') document.getElementById('btnAddFolder').click();
    });

    document.getElementById('clusterThresholdInput').addEventListener('input', (e) => updateThresholdText(e.target.value));

    document.querySelectorAll('#faceScanModeGroup .face-mode-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const mode = btn.dataset.mode;
            setFaceScanModeUI(mode);
            try {
                await API.post('/api/config', { faceScanMode: mode });
                if (window.appConfig) window.appConfig.faceScanMode = mode;
                API.get('/api/faces/status').then(updateFaceEngineStatusUI).catch(() => {});
            } catch (e) {}
        });
    });

    const btnRescanFaces = document.getElementById('btnRescanFaces');
    if (btnRescanFaces) {
        btnRescanFaces.addEventListener('click', async () => {
            const ok = await confirmDialog({
                title: t('settings_face_rescan_confirm_title'),
                message: t('settings_face_rescan_confirm_message'),
                confirmLabel: t('settings_face_rescan_confirm_button'),
                cancelLabel: t('dialog_cancel'),
                danger: false
            });
            if (!ok) return;
            btnRescanFaces.disabled = true;
            try {
                const res = await API.post('/api/faces/rescan', { onlyLegacy: false, preserveNames: true });
                Toast.success(tn('toast_face_rescan_started', res.marked || 0));
                if (typeof updateFacesIndicator === 'function') updateFacesIndicator();
                API.get('/api/faces/status').then(updateFaceEngineStatusUI).catch(() => {});
            } catch (e) {
                Toast.error(t('toast_face_rescan_error', { error: e.message }));
            } finally {
                btnRescanFaces.disabled = false;
            }
        });
    }

    document.getElementById('btnSaveConfig').addEventListener('click', async () => {
        const btn = document.getElementById('btnSaveConfig');
        const original = btn.textContent;
        btn.disabled = true;
        btn.textContent = t('settings_save_button_loading');
        try {
            await API.post('/api/config', {
                folders: pendingFolders,
                clusterThreshold: parseFloat(document.getElementById('clusterThresholdInput').value),
                faceRecognitionEnabled: document.getElementById('faceRecognitionToggle').checked,
                faceScanMode: pendingFaceScanMode,
                trashRetentionDays: parseInt(document.getElementById('trashRetentionInput').value, 10) || 30,
                showHebrewDate: document.getElementById('showHebrewDateToggle').checked,
                sortByHebrewDate: document.getElementById('sortByHebrewDateToggle').checked,
                memoriesHebrewDate: document.getElementById('memoriesHebrewDateToggle').checked,
                scanOnStartup: document.getElementById('scanOnStartupToggle').checked
            });
            // Refrescar la config cacheada y forzar re-render del timeline (por si cambió
            // la opción de fecha hebrea en encabezados/recuerdos).
            await loadAppConfig();
            updateFacesIndicator();
            timelineDirty = true;
            await API.post('/api/scan/start', {});
            Toast.success(t('toast_settings_saved'));
            navigateTo('timeline');
            pollScanStatus();
        } catch (e) {
            Toast.error(t('toast_settings_save_error', { error: e.message }));
        } finally {
            btn.disabled = false;
            btn.textContent = original;
        }
    });

    const btnS = document.getElementById('btnSettings');
    if (btnS) btnS.addEventListener('click', () => navigateTo('settings'));
    const btnHS = document.getElementById('btnHeaderSettings');
    if (btnHS) btnHS.addEventListener('click', () => navigateTo('settings'));

    const btnCheckUpdate = document.getElementById('btnCheckUpdate');
    const updateNotice = document.getElementById('updateStatusNotice');
    const progressContainer = document.getElementById('updateProgressContainer');
    const progressBar = document.getElementById('updateProgressBar');
    const progressPercent = document.getElementById('updateProgressPercent');
    const progressLabel = document.getElementById('updateProgressLabel');

    let progressInterval = null;

    if (btnCheckUpdate) {
        btnCheckUpdate.addEventListener('click', async () => {
            btnCheckUpdate.disabled = true;
            btnCheckUpdate.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> ${escapeHtml(t('update_checking'))}`;
            if (updateNotice) {
                updateNotice.style.display = 'none';
                updateNotice.innerHTML = '';
            }
            if (progressContainer) progressContainer.style.display = 'none';

            try {
                const res = await API.get('/api/check-update');
                if (res && res.currentVersion) {
                    const badge = document.getElementById('appVersionBadge');
                    if (badge) badge.textContent = `Local Photos v${res.currentVersion}`;
                }

                if (res && res.hasUpdate && res.downloadUrl) {
                    if (updateNotice) {
                        updateNotice.style.display = 'block';
                        updateNotice.style.background = 'rgba(34, 197, 94, 0.12)';
                        updateNotice.style.borderColor = 'rgba(34, 197, 94, 0.3)';
                        updateNotice.style.color = '#15803d';
                        updateNotice.innerHTML = `
                            <strong style="display: block; margin-bottom: 8px;">${escapeHtml(t('update_available', { version: res.latestVersion }))}</strong>
                            <button id="btnStartDownloadUpdate" class="settings-btn-success" style="display: inline-flex; align-items: center; gap: 8px;">
                                <i class="fa-solid fa-download"></i> ${escapeHtml(t('update_btn_install'))}
                            </button>
                        `;

                        const dlBtn = document.getElementById('btnStartDownloadUpdate');
                        dlBtn.addEventListener('click', async () => {
                            try {
                                dlBtn.disabled = true;
                                if (progressContainer) {
                                    progressContainer.style.display = 'block';
                                    progressBar.style.width = '0%';
                                    progressPercent.textContent = '0%';
                                    progressLabel.textContent = t('update_downloading');
                                }

                                await API.post('/api/update/start', { downloadUrl: res.downloadUrl });

                                if (progressInterval) clearInterval(progressInterval);
                                progressInterval = setInterval(async () => {
                                    try {
                                        const status = await API.get('/api/update/status');
                                        if (status.status === 'downloading') {
                                            progressBar.style.width = `${status.progress}%`;
                                            progressPercent.textContent = `${status.progress}%`;
                                            progressLabel.textContent = t('update_status_downloading', { percent: status.progress });
                                        } else if (status.status === 'ready') {
                                            clearInterval(progressInterval);
                                            progressBar.style.width = '100%';
                                            progressPercent.textContent = '100%';
                                            progressLabel.textContent = t('update_status_ready');
                                            Toast.success(t('update_status_ready'));
                                        } else if (status.status === 'error') {
                                            clearInterval(progressInterval);
                                            dlBtn.disabled = false;
                                            if (progressContainer) progressContainer.style.display = 'none';
                                            Toast.error(t('update_error') + ': ' + status.error);
                                        }
                                    } catch (err) {
                                        console.error('Error polling update progress:', err);
                                    }
                                }, 500);

                            } catch (err) {
                                dlBtn.disabled = false;
                                if (progressContainer) progressContainer.style.display = 'none';
                                Toast.error(t('update_error') + ': ' + err.message);
                            }
                        });
                    }
                } else if (res && res.hasUpdate) {
                    if (updateNotice) {
                        const releaseUrl = res.releaseUrl || 'https://github.com/CHKI541/Local-Photos/releases';
                        updateNotice.style.display = 'block';
                        updateNotice.style.background = 'rgba(34, 197, 94, 0.12)';
                        updateNotice.style.borderColor = 'rgba(34, 197, 94, 0.3)';
                        updateNotice.style.color = '#15803d';
                        updateNotice.innerHTML = `
                            <strong style="display: block; margin-bottom: 6px;">${escapeHtml(t('update_available', { version: res.latestVersion }))}</strong>
                            <a href="${escapeHtml(releaseUrl)}" target="_blank" rel="noopener noreferrer" style="color: inherit; text-decoration: underline;">${escapeHtml(t('update_view_release'))}</a>
                        `;
                    }
                } else if (res && res.noReleases) {
                    if (updateNotice) {
                        updateNotice.style.display = 'block';
                        updateNotice.style.background = 'rgba(99, 102, 241, 0.08)';
                        updateNotice.style.borderColor = 'rgba(99, 102, 241, 0.2)';
                        updateNotice.style.color = 'var(--text-primary)';
                        updateNotice.textContent = t('update_no_releases');
                    }
                } else {
                    if (updateNotice) {
                        updateNotice.style.display = 'block';
                        updateNotice.style.background = 'rgba(99, 102, 241, 0.08)';
                        updateNotice.style.borderColor = 'rgba(99, 102, 241, 0.2)';
                        updateNotice.style.color = 'var(--text-primary)';
                        updateNotice.textContent = t('update_already_latest', { version: (res && res.latestVersion) || (window.appConfig && window.appConfig.version) || '' });
                    }
                }
            } catch (e) {
                if (updateNotice) {
                    updateNotice.style.display = 'block';
                    updateNotice.style.background = 'rgba(239, 68, 68, 0.1)';
                    updateNotice.style.borderColor = 'rgba(239, 68, 68, 0.3)';
                    updateNotice.style.color = '#b91c1c';
                    updateNotice.textContent = t('update_error');
                }
            } finally {
                btnCheckUpdate.disabled = false;
                btnCheckUpdate.innerHTML = `<i class="fa-solid fa-arrows-rotate"></i> <span>${escapeHtml(t('settings_check_update_button'))}</span>`;
            }
        });
    }
}

// ============================== Estado de escaneo (fotos + caras) ==============================

async function pollScanStatus() {
    try {
        const status = await API.get('/api/scan/status');
        window.scanStatus.scanning = status.scanning;

        const pill = document.getElementById('scanStatusIndicator');
        const pillText = document.getElementById('scanStatusText');
        const card = document.getElementById('timelineScanProgress');

        if (status.scanning) {
            const details = status.details || {};
            pill.style.display = 'flex';
            const pct = details.totalFiles > 0 ? Math.round((details.filesProcessed / details.totalFiles) * 100) : 0;
            pillText.textContent = details.currentAction === 'listing'
                ? t('header_scanning_listing')
                : (details.totalFiles > 0
                    ? `${t('header_scanning_pct', { pct })} (${fmtNum(details.filesProcessed)}/${fmtNum(details.totalFiles)})`
                    : t('header_scanning_pct', { pct }));

            if (card && document.getElementById('page-timeline').classList.contains('active')) {
                card.style.display = 'block';
                document.getElementById('progressPercentText').textContent = details.totalFiles > 0 ? `${pct}% · ${fmtNum(details.filesProcessed)}/${fmtNum(details.totalFiles)}` : t('header_scanning_listing');
                document.getElementById('progressBarInner').style.width = pct + '%';
                document.getElementById('progressCurrentFolder').textContent = details.currentFolder ? t('timeline_folder_prefix', { folder: details.currentFolder }) : t('timeline_folder_processing');
                document.getElementById('progressFileCount').textContent = t('timeline_unchanged_prefix', { count: details.filesUnchanged || 0 });
            }
        } else {
            pill.style.display = 'none';
            if (card) card.style.display = 'none';
        }
    } catch (e) {
        // si el servidor no responde, no interrumpimos la UI; se reintenta en el próximo ciclo
    }

    updateFacesIndicator();
    updateRescanButton();
    if (window.scanStatus.scanning && scanStatusPollTick) {
        scheduleNextScanPoll(2500);
    }
}

async function updateFacesIndicator(st) {
    const pill = document.getElementById('facesStatusIndicator');
    const text = document.getElementById('facesStatusText');
    if (!pill || !text) return;
    const icon = pill.querySelector('i');

    if (window.appConfig && window.appConfig.faceRecognitionEnabled === false) {
        window.scanStatus.faceScanning = false;
        pill.style.display = 'none';
        return;
    }

    if (st && typeof st.totalEligible === 'number') {
        window.scanStatus.faceEngine = st.engine;
        window.scanStatus.faceModelLabel = st.modelLabel;
        window.scanStatus.faceState = st.state;
        window.scanStatus.facePaused = Boolean(st.paused);
        window.scanStatus.faceScanning = Boolean(st.scanning || st.paused);
        window.scanStatus.faceTotalCount = st.totalEligible;
        window.scanStatus.faceScannedCount = st.scannedCount;
        window.scanStatus.faceUnscannedCount = st.unscannedCount;
        window._facesCountFetched = true;
    } else if (window.scanStatus.faceTotalCount === 0 && !window._facesCountFetched) {
        window._facesCountFetched = true;
        try {
            const fetched = await API.get('/api/faces/status');
            if (fetched && typeof fetched.totalEligible === 'number') {
                window.scanStatus.faceEngine = fetched.engine;
                window.scanStatus.faceModelLabel = fetched.modelLabel;
                window.scanStatus.faceState = fetched.state;
                window.scanStatus.facePaused = Boolean(fetched.paused);
                window.scanStatus.faceTotalCount = fetched.totalEligible;
                window.scanStatus.faceScannedCount = fetched.scannedCount;
                window.scanStatus.faceUnscannedCount = fetched.unscannedCount;
                if (fetched.unscannedCount > 0 || fetched.scanning || fetched.state === 'error') {
                    window.scanStatus.faceScanning = Boolean(fetched.scanning || fetched.paused);
                }
            }
        } catch (e) {}
    }

    const state = window.scanStatus.faceState || '';
    const total = window.scanStatus.faceTotalCount || 0;
    const done = window.scanStatus.faceScannedCount || 0;
    const unscanned = typeof window.scanStatus.faceUnscannedCount === 'number'
        ? window.scanStatus.faceUnscannedCount
        : Math.max(0, total - done);
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;

    const isError = state === 'error';
    const isPaused = Boolean(window.scanStatus.facePaused || state === 'paused_scan' || state === 'paused_busy' || state === 'paused_user');
    const isClustering = state === 'clustering';
    const isStarting = state === 'starting';
    const shouldShow = state !== 'disabled' && (isError || isClustering || isStarting || isPaused || window.scanStatus.faceScanning || (total > 0 && unscanned > 0));

    pill.classList.toggle('faces-indicator-error', isError);
    pill.classList.toggle('faces-indicator-paused', !isError && isPaused);
    pill.title = t('header_analyzing_faces_click_hint');

    if (!shouldShow) {
        pill.style.display = 'none';
        return;
    }

    pill.style.display = 'flex';
    if (isError) {
        if (icon) icon.className = 'fa-solid fa-triangle-exclamation';
        text.textContent = t('header_analyzing_faces_error');
    } else if (isClustering) {
        if (icon) icon.className = 'fa-solid fa-circle-notch fa-spin';
        text.textContent = t('header_analyzing_faces_clustering');
    } else if (isStarting) {
        if (icon) icon.className = 'fa-solid fa-circle-notch fa-spin';
        text.textContent = t('header_analyzing_faces_starting');
    } else if (isPaused) {
        if (icon) icon.className = 'fa-solid fa-pause';
        text.textContent = t('header_analyzing_faces_paused', { done: fmtNum(done), total: fmtNum(total) });
    } else {
        if (icon) icon.className = 'fa-solid fa-circle-notch fa-spin';
        text.textContent = t('header_analyzing_faces_pct', { pct, done: fmtNum(done), total: fmtNum(total) });
    }
}

let scanStatusPollTimer = null;
let scanStatusPollTick = null;
let scanStatusVisibilityWired = false;

function scheduleNextScanPoll(delayMs) {
    if (!scanStatusPollTick) return;
    if (scanStatusPollTimer) clearTimeout(scanStatusPollTimer);
    scanStatusPollTimer = setTimeout(scanStatusPollTick, delayMs);
}

function startScanStatusPolling() {
    scanStatusPollTick = async () => {
        scanStatusPollTimer = null;
        const wasScanning = window.scanStatus.scanning;
        await pollScanStatus();
        if (wasScanning && !window.scanStatus.scanning) {
            // el escaneo acababa de terminar: refrescamos la vista activa para mostrar lo nuevo
            refreshActiveView();
        }
        const delay = document.hidden ? 20000 : (window.scanStatus.scanning ? 2500 : 10000);
        scheduleNextScanPoll(delay);
    };
    scheduleNextScanPoll(window.scanStatus.scanning ? 2500 : 10000);
    if (!scanStatusVisibilityWired) {
        scanStatusVisibilityWired = true;
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && scanStatusPollTimer) {
                scheduleNextScanPoll(250);
            }
        });
    }
}

// Botón de reescaneo manual del header. Sirve sobre todo cuando "Escanear al abrir"
// está apagado: dispara el mismo escaneo que "Guardar y escanear ahora", sin salir de
// la vista actual. Mientras escanea, el ícono gira y el botón queda deshabilitado; el
// polling de estado lo vuelve a habilitar solo al terminar.
function updateRescanButton() {
    const btn = document.getElementById('btnHeaderRescan');
    if (!btn) return;
    const scanning = !!(window.scanStatus && window.scanStatus.scanning);
    btn.disabled = scanning;
    btn.classList.toggle('is-scanning', scanning);
    const icon = btn.querySelector('i');
    if (icon) icon.classList.toggle('fa-spin', scanning);
    btn.title = scanning ? t('header_rescan_scanning') : t('header_rescan_title');
}

function wireHeaderRescan() {
    const btn = document.getElementById('btnHeaderRescan');
    if (!btn) return;
    btn.addEventListener('click', async () => {
        if (window.scanStatus && window.scanStatus.scanning) {
            Toast.info(t('toast_scan_already'));
            return;
        }
        if (window.appConfig && Array.isArray(window.appConfig.folders) && window.appConfig.folders.length === 0) {
            Toast.info(t('toast_scan_no_folders'));
            return;
        }
        try {
            const res = await API.post('/api/scan/start', {});
            if (res && res.status === 'already_scanning') {
                Toast.info(t('toast_scan_already'));
            } else {
                Toast.success(t('toast_scan_started'));
                window.scanStatus.scanning = true;
                updateRescanButton();
            }
            pollScanStatus();
        } catch (e) {
            Toast.error(e.message || String(e));
        }
    });
}

// ============================== Densidad de la cuadrícula ==============================

function wireGridDensity() {
    document.querySelectorAll('.density-btn').forEach(btn => {
        if (btn.dataset.density === currentGridDensity) btn.classList.add('active');
        else btn.classList.remove('active');
        btn.addEventListener('click', () => {
            currentGridDensity = btn.dataset.density;
            localStorage.setItem('gridDensity', currentGridDensity);
            document.querySelectorAll('.density-btn').forEach(b => b.classList.toggle('active', b === btn));
            document.querySelectorAll('.timeline-container').forEach(c => { c.dataset.density = currentGridDensity; });
            refreshActiveView();
        });
    });
}

// ============================== Inicialización ==============================

function wireNavigation() {
    document.querySelectorAll('.nav-item').forEach(item => {
        item.addEventListener('click', (e) => {
            e.preventDefault();
            navigateTo(item.dataset.page);
        });
    });

    const facesPill = document.getElementById('facesStatusIndicator');
    if (facesPill) {
        facesPill.addEventListener('click', () => {
            const peoplePage = document.getElementById('page-people');
            if (peoplePage && peoplePage.classList.contains('active')) {
                const vp = document.querySelector('.page-viewport');
                if (vp) vp.scrollTop = 0;
                if (typeof window.pollFaceStatusNow === 'function') window.pollFaceStatusNow();
            } else {
                navigateTo('people');
            }
        });
    }

    const scanPill = document.getElementById('scanStatusIndicator');
    if (scanPill) {
        scanPill.addEventListener('click', () => navigateTo('timeline'));
    }
}

function wireSearch() {
    const input = document.getElementById('searchInput');
    const clearBtn = document.getElementById('searchClear');
    input.addEventListener('input', debounce(() => {
        const q = input.value.trim();
        clearBtn.style.display = q ? 'flex' : 'none';
        if (q.length === 0) {
            if (document.getElementById('page-simple-grid').classList.contains('active') && simpleGridContext && simpleGridContext.type === 'search') {
                navigateTo('timeline');
            }
            return;
        }
        navigateTo('search', { query: q });
    }, 350));
    clearBtn.addEventListener('click', () => {
        input.value = '';
        clearBtn.style.display = 'none';
        navigateTo('timeline');
    });
}

function wireMobileSidebar() {
    const sidebar = document.getElementById('sidebar');
    const scrim = document.getElementById('sidebarScrim');
    document.getElementById('btnOpenSidebar').addEventListener('click', () => {
        sidebar.classList.add('open');
        scrim.classList.add('visible');
    });
    document.getElementById('btnCloseSidebar').addEventListener('click', closeMobileSidebar);
    scrim.addEventListener('click', closeMobileSidebar);
}

function wirePeoplePage() {
    document.getElementById('btnClusterNow').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const original = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = `<i class="fa-solid fa-circle-notch fa-spin"></i> ${escapeHtml(t('people_cluster_now_loading'))}`;
        try {
            const result = await API.post('/api/faces/cluster', {});
            Toast.success(tn('toast_cluster_done', result.totalClusters));
            loadPeople();
        } catch (e2) {
            Toast.error(t('toast_cluster_error', { error: e2.message }));
        } finally {
            btn.disabled = false;
            btn.innerHTML = original;
        }
    });

    document.getElementById('btnGroupFaces').addEventListener('click', enterPeopleSelectionMode);
    document.getElementById('btnCancelMerge').addEventListener('click', exitPeopleSelectionMode);
    document.getElementById('btnConfirmMerge').addEventListener('click', mergeSelectedPeople);

    // Barra flotante inferior: mismos botones que arriba, para no tener que volver al tope.
    const fabConfirm = document.getElementById('fabConfirmMerge');
    const fabCancel = document.getElementById('fabCancelMerge');
    if (fabConfirm) fabConfirm.addEventListener('click', mergeSelectedPeople);
    if (fabCancel) fabCancel.addEventListener('click', exitPeopleSelectionMode);

    document.getElementById('btnBackToPeople').addEventListener('click', () => navigateTo('people'));

    document.getElementById('btnSavePersonName').addEventListener('click', async () => {
        const name = document.getElementById('personNameInput').value.trim();
        if (!name || !currentPersonId) return;
        try {
            await API.post(`/api/people/${encodeURIComponent(currentPersonId)}/name`, { name });
            Toast.success(t('toast_name_saved'));
        } catch (e) {
            Toast.error(t('toast_name_save_error', { error: e.message }));
        }
    });
    document.getElementById('personNameInput').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') document.getElementById('btnSavePersonName').click();
    });
}

function wireAlbumsPages() {
    document.getElementById('btnCreateAlbum').addEventListener('click', async () => {
        const name = await promptDialog({ title: t('album_picker_new_title'), placeholder: t('album_picker_new_placeholder'), confirmLabel: t('album_picker_new_confirm') });
        if (!name) return;
        try {
            const { album } = await API.post('/api/albums', { name });
            Toast.success(t('toast_album_created'));
            navigateTo('album-detail', { albumId: album.id });
        } catch (e) {
            Toast.error(t('toast_album_create_error', { error: e.message }));
        }
    });

    document.getElementById('btnBackFromAlbum').addEventListener('click', () => navigateTo('albums'));
    document.getElementById('btnDeleteAlbum').addEventListener('click', deleteCurrentAlbum);

    const titleEl = document.getElementById('albumDetailTitle');
    titleEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); titleEl.blur(); }
    });
    titleEl.addEventListener('blur', () => {
        const name = titleEl.textContent.trim();
        const orig = titleEl.dataset.originalName || '';
        if (!name) {
            titleEl.textContent = orig;
            return;
        }
        if (name !== orig) renameCurrentAlbum(name);
    });
}

function wireTrashPage() {
    document.getElementById('btnEmptyTrash').addEventListener('click', async () => {
        const ok = await confirmDialog({
            title: t('trash_empty_confirm_title'),
            message: t('trash_empty_confirm_message'),
            confirmLabel: t('trash_empty_confirm_button'),
            cancelLabel: t('dialog_cancel'),
            danger: true
        });
        if (!ok) return;
        try {
            const result = await API.post('/api/trash/empty', {});
            Toast.success(t('toast_trash_emptied', { count: result.deletedCount }));
            loadTrash();
        } catch (e) {
            Toast.error(t('toast_trash_empty_error', { error: e.message }));
        }
    });
}

// ============================== Ayuda de atajos de teclado (?) ==============================
// Autocontenido: sus textos van acá adentro (es/en/he) para no depender de i18n.js.
let shortcutsOverlayEl = null;
const SHORTCUTS_STRINGS = {
    es: { title: 'Atajos de teclado', grid: 'Cuadrícula', viewer: 'Visor de fotos', general: 'General', close: 'Cerrar',
          open: 'Abrir foto', range: 'Seleccionar un rango', selectall: 'Seleccionar todo lo visible', clearsel: 'Limpiar selección',
          navigate: 'Foto anterior / siguiente', favorite: 'Marcar favorito', trash: 'Mover a la papelera', info: 'Ver información',
          zoom: 'Acercar / alejar', zoomreset: 'Restablecer zoom', closeviewer: 'Cerrar el visor', help: 'Mostrar / ocultar esta ayuda' },
    en: { title: 'Keyboard shortcuts', grid: 'Grid', viewer: 'Photo viewer', general: 'General', close: 'Close',
          open: 'Open photo', range: 'Select a range', selectall: 'Select all visible', clearsel: 'Clear selection',
          navigate: 'Previous / next photo', favorite: 'Toggle favorite', trash: 'Move to trash', info: 'Show info',
          zoom: 'Zoom in / out', zoomreset: 'Reset zoom', closeviewer: 'Close viewer', help: 'Show / hide this help' },
    he: { title: 'קיצורי מקלדת', grid: 'רשת', viewer: 'מציג התמונות', general: 'כללי', close: 'סגירה',
          open: 'פתיחת תמונה', range: 'בחירת טווח', selectall: 'בחירת כל המוצג', clearsel: 'ניקוי הבחירה',
          navigate: 'תמונה קודמת / הבאה', favorite: 'סימון מועדף', trash: 'העברה לאשפה', info: 'הצגת מידע',
          zoom: 'הגדלה / הקטנה', zoomreset: 'איפוס זום', closeviewer: 'סגירת המציג', help: 'הצגה / הסתרה של עזרה זו' }
};
function toggleShortcutsHelp() { if (shortcutsOverlayEl) closeShortcutsHelp(); else showShortcutsHelp(); }
function closeShortcutsHelp() {
    if (!shortcutsOverlayEl) return;
    const el = shortcutsOverlayEl; shortcutsOverlayEl = null;
    el.classList.remove('confirm-visible');
    setTimeout(() => el.remove(), 200);
}
function showShortcutsHelp() {
    const lang = (typeof getCurrentLanguage === 'function' && getCurrentLanguage()) || 'es';
    const s = SHORTCUTS_STRINGS[lang] || SHORTCUTS_STRINGS.es;
    const sections = [
        { title: s.grid, items: [['Clic', s.open], ['Shift + Clic', s.range], ['Ctrl + A', s.selectall], ['Esc', s.clearsel]] },
        { title: s.viewer, items: [['← →', s.navigate], ['F', s.favorite], ['Supr', s.trash], ['I', s.info], ['+ / −', s.zoom], ['0', s.zoomreset], ['Esc', s.closeviewer]] },
        { title: s.general, items: [['?', s.help]] }
    ];
    const kbd = 'min-width:70px;text-align:center;font:12px/1.7 ui-monospace,monospace;background:var(--hover-bg,#eef0f4);border:1px solid var(--border-color,#d0d3d9);border-radius:6px;padding:2px 8px;color:var(--text-primary,#202124);';
    const body = sections.map(sec => `
        <div style="margin-bottom:14px;">
            <h4 style="margin:0 0 8px;font-size:12px;letter-spacing:.05em;text-transform:uppercase;color:var(--text-secondary,#5f6368);">${escapeHtml(sec.title)}</h4>
            ${sec.items.map(([k, d]) => `<div style="display:flex;align-items:center;gap:12px;padding:5px 0;"><kbd style="${kbd}">${escapeHtml(k)}</kbd><span style="font-size:14px;color:var(--text-primary,#202124);">${escapeHtml(d)}</span></div>`).join('')}
        </div>`).join('');
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    overlay.innerHTML = `
        <div class="confirm-box" role="dialog" aria-modal="true" style="max-width:460px;">
            <h3 class="confirm-title">${escapeHtml(s.title)}</h3>
            <div style="max-height:64vh;overflow:auto;text-align:start;">${body}</div>
            <div class="confirm-actions" style="margin-top:12px;"><button class="confirm-btn confirm-cancel">${escapeHtml(s.close)}</button></div>
        </div>`;
    document.body.appendChild(overlay);
    shortcutsOverlayEl = overlay;
    requestAnimationFrame(() => overlay.classList.add('confirm-visible'));
    overlay.querySelector('.confirm-cancel').addEventListener('click', closeShortcutsHelp);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) closeShortcutsHelp(); });
}

// Selecciona todas las fotos de la vista actual (respetando el contexto: papelera/álbum).
function selectAllVisible() {
    if (!currentGridPhotos || currentGridPhotos.length === 0) return;
    const scope = activeGridContainerEl || document;
    currentGridPhotos.forEach(p => {
        selectedIds.add(p.id);
        const el = scope.querySelector(`.photo-item[data-id="${p.id}"]`);
        if (el) el.classList.add('selected');
    });
    lastSelectedPhotoId = currentGridPhotos[currentGridPhotos.length - 1].id;
    const wrapper = activeGridContainerEl && activeGridContainerEl.querySelector('.timeline-group');
    updateSelectionBar((wrapper && wrapper._options) || {});
}

function wireGlobalKeyboard() {
    document.addEventListener('keydown', (e) => {
        const lightboxVisible = document.getElementById('lightbox').style.display !== 'none';
        const tag = document.activeElement && document.activeElement.tagName;
        const typing = tag === 'INPUT' || tag === 'TEXTAREA' || (document.activeElement && document.activeElement.isContentEditable);

        // Ayuda de atajos: "?" (Shift + /). Funciona en cualquier lado salvo escribiendo.
        if (e.key === '?' && !typing) { e.preventDefault(); toggleShortcutsHelp(); return; }

        // Ctrl/Cmd + A → seleccionar todo lo visible (solo en la cuadrícula).
        if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A') && !lightboxVisible && !typing) {
            if (currentGridPhotos && currentGridPhotos.length > 0) { e.preventDefault(); selectAllVisible(); }
            return;
        }

        if (e.key === 'Escape') {
            if (shortcutsOverlayEl) { closeShortcutsHelp(); return; }
            if (!lightboxVisible && selectedIds.size > 0) clearSelection();
        }
    });
}

function wireLangSwitcher() {
    const btn = document.getElementById('btnLangSwitch');
    const menu = document.getElementById('langMenu');

    menu.querySelectorAll('.lang-menu-item').forEach(item => {
        if (item.dataset.lang === getCurrentLanguage()) item.classList.add('active');
        item.addEventListener('click', () => {
            menu.classList.remove('open');
            setLanguage(item.dataset.lang);
        });
    });

    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        menu.classList.toggle('open');
    });

    document.addEventListener('click', (e) => {
        if (!menu.classList.contains('open')) return;
        if (!menu.contains(e.target) && e.target !== btn) menu.classList.remove('open');
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && menu.classList.contains('open')) menu.classList.remove('open');
    });
}

// Config del cliente (para las opciones de fecha hebrea). Se cachea en window.appConfig
// para que app.js y lightbox.js la lean sin volver a pedirla en cada render.
window.appConfig = { showHebrewDate: false, sortByHebrewDate: false, memoriesHebrewDate: false };
async function loadAppConfig() {
    try {
        const cfg = await API.get('/api/config');
        window.appConfig = Object.assign(window.appConfig, cfg || {});
    } catch (e) { /* si falla, quedan los valores por defecto */ }
}
window.loadAppConfig = loadAppConfig;

document.addEventListener('DOMContentLoaded', async () => {
    wireNavigation();
    wireSearch();
    wireMobileSidebar();
    wireGridDensity();
    wireSelectionActionBar();
    wireSettingsPage();
    wirePeoplePage();
    wireAlbumsPages();
    wireTrashPage();
    wireGlobalKeyboard();
    wireLangSwitcher();
    wireYearNavInteraction();
    wireHeaderRescan();

    // Se carga la config ANTES del primer render para que la agrupación por fecha hebrea
    // (si está activada) se aplique desde el arranque, sin un re-render visible.
    await loadAppConfig();

    navigateTo('timeline');
    updateStorageInfo();
    pollScanStatus();
    startScanStatusPolling();
});

// ============================== API expuesta a otros scripts ==============================
// lightbox.js, face-scanner.js y video-scanner.js (cargados después de este archivo)
// usan estas funciones/variables globales para integrarse con la app principal.

window.refreshActiveView = refreshActiveView;
window.markTimelineDirty = () => { timelineDirty = true; };
window.getSimpleGridType = () => (simpleGridContext ? simpleGridContext.type : null);
window.getCurrentGridPhotos = () => currentGridPhotos;
window.getSelectedIds = () => selectedIds;

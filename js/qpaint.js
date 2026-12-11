'use strict';

// ── What the questions put on the map ─────────────────────────────────────────
// Everything is painted on the two canvases of mapcanvas.js:
//   below the lines   one shade over every part of the map where the hider
//                     cannot be – outside the play area and wherever an answer
//                     rules them out – and the outline of each answer
//   above the lines   the places a question is about, where the question
//                     picked out with "Go to it" was asked from, the seekers'
//                     own pin and the hiding zone of the station that is
//                     being looked at
//
// The shade is put together on a canvas of its own (a mask) and laid over the
// map in one go, so that areas ruled out twice are not darker than others.

const Q_COLORS = {
    matching: '#f778ba',
    measuring: '#d29922',
    thermometer: '#f85149',
    radar: '#58a6ff',
    tentacles: '#a371f7',
    photos: '#8b949e',
};
const QP_SHADE = '#0d1117';
const QP_SHADE_ALPHA = 0.55;
const QP_PLACE_COLOR = '#1f9aa8';
const QP_PIN_COLOR = '#f85149';
// Up to this many circles are drawn as true circles on the globe; more than
// that (every park of a city) as plain discs, which is quicker
const QP_TRUE_CIRCLES_MAX = 80;

// Metres → world units (mapgeom.js) at a latitude
const qpWorldLen = (metres, lat) => metres / (2 * Math.PI * 6378137 * Math.cos(lat * GEO_RAD));

const qpClosed = (ring) => {
    const a = ring[0];
    const b = ring[ring.length - 1];
    return a[0] === b[0] && a[1] === b[1] ? ring : [...ring, a];
};

// ── From a region (qengine.js) to something that can be painted ───────────────
// → { allowed, kind: 'rings', rings, outline }           filled even-odd
//   { allowed, kind: 'union', rings, discs, lines, width, areas, outline }
//     everything in any of: rings (all running the same way), discs
//     [{ x, y, r }], within width / 2 of lines, and inside areas
function qpPrepare(region, lat) {
    if (!region) return null;
    if (region.rings) {
        const rings = region.rings.filter((ring) => ring.length >= 3);
        if (!rings.length) return null;
        return {
            allowed: region.allowed,
            kind: 'rings',
            rings: rings.map(worldPath),
            outline: rings.map((ring) => worldPath(qpClosed(ring))),
        };
    }
    const shape = {
        allowed: region.allowed,
        kind: 'union',
        rings: [],
        discs: [],
        lines: [],
        width: 0,
        areas: [],
        outline: [],
    };
    if (region.discs) {
        const { sites, r } = region.discs;
        if (sites.length <= QP_TRUE_CIRCLES_MAX) {
            const circles = sites.map((site) => geoCircle(site.lat, site.lng, r, 72));
            shape.rings = circles.map(worldRing);
            shape.outline = circles.map((ring) => worldPath(qpClosed(ring)));
        } else {
            shape.discs = sites.map((site) => ({
                x: worldX(site.lng),
                y: worldY(site.lat),
                r: qpWorldLen(r, site.lat),
            }));
        }
    } else if (region.buffer) {
        const { lines, r, fill } = region.buffer;
        shape.lines = qpLinePaths(lines);
        shape.width = 2 * qpWorldLen(r, lat);
        shape.areas = fill.filter((ring) => ring.length >= 3).map(worldPath);
    }
    return shape;
}

// The lines of a data set as world paths – made once per set
const _qpLinePaths = new WeakMap();
function qpLinePaths(lines) {
    let paths = _qpLinePaths.get(lines);
    if (!paths) {
        paths = lines.filter((line) => line.length >= 2).map(worldPath);
        _qpLinePaths.set(lines, paths);
    }
    return paths;
}

// ── The shape of a question, worked out once ──────────────────────────────────
const _qpShapes = new Map(); // record id → { key, shape }

// Called whenever the map data, the stations or the game size change
function qpInvalidate() {
    _qpShapes.clear();
}

function qpShapeOf(record, answer = record.a) {
    const key = JSON.stringify([
        record.k,
        record.at,
        record.from,
        record.m,
        record.line,
        record.len,
        answer,
    ]);
    let entry = _qpShapes.get(record.id);
    if (entry?.key !== key) {
        const world = qWorld();
        const region = qeRegion(record, world, answer, qeSeekerRef(record, world));
        entry = { key, shape: qpPrepare(region, record.at?.[0] ?? 0) };
        _qpShapes.set(record.id, entry);
    }
    return entry.shape;
}

// A question that has no answer yet is drawn as its outline: the answer that
// shows the shape in question
function qpPreviewAnswer(def) {
    switch (def.type) {
        case 'near':
        case 'admin':
        case 'radar':
            return 'yes';
        case 'dist':
        case 'border':
            return 'closer';
        case 'thermo':
            return 'hotter';
        case 'tent':
        case 'tentline':
            return 'none';
        default:
            return null;
    }
}

// The answered questions that are shown on the map → [{ record, shape }]
function qpAnswered() {
    if (!inGame()) return [];
    const list = [];
    for (const record of qRecords) {
        if (!record.a || record.off) continue;
        const shape = qpShapeOf(record);
        if (shape) list.push({ record, shape });
    }
    return list;
}

// The question that is being put together or waiting for its answer
function qpActive() {
    if (!inGame()) return null;
    const record = qActiveRecord();
    const def = record ? qDef(record.k) : null;
    if (!def) return null;
    const answer = qpPreviewAnswer(def);
    return { record, def, shape: answer ? qpShapeOf(record, answer) : null };
}

// ── The shade ─────────────────────────────────────────────────────────────────
const _qpCanvases = {};
function qpCanvasLike(ctx, name, view) {
    const canvas = (_qpCanvases[name] ??= document.createElement('canvas'));
    if (canvas.width !== ctx.canvas.width || canvas.height !== ctx.canvas.height) {
        canvas.width = ctx.canvas.width;
        canvas.height = ctx.canvas.height;
    }
    const ratio = ctx.getTransform().a;
    const g = canvas.getContext('2d');
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.globalCompositeOperation = 'source-over';
    g.globalAlpha = 1;
    g.clearRect(0, 0, view.width, view.height);
    g.fillStyle = QP_SHADE;
    return g;
}

function qpTraceDiscs(ctx, view, discs) {
    const { scale, ox, oy } = view;
    for (const disc of discs) {
        if (
            disc.x + disc.r < view.x0 ||
            disc.x - disc.r > view.x1 ||
            disc.y + disc.r < view.y0 ||
            disc.y - disc.r > view.y1
        ) {
            continue;
        }
        const x = disc.x * scale - ox;
        const y = disc.y * scale - oy;
        const r = disc.r * scale;
        ctx.moveTo(x + r, y);
        ctx.arc(x, y, r, 0, 2 * Math.PI);
    }
}

// Paints everything a 'union' shape covers, solid, in the context's own
// compositing mode
function qpFillUnion(ctx, view, shape) {
    ctx.globalAlpha = 1;
    ctx.fillStyle = QP_SHADE;
    if (shape.rings.length || shape.discs.length) {
        ctx.beginPath();
        canvasTraceRings(ctx, view, shape.rings);
        qpTraceDiscs(ctx, view, shape.discs);
        ctx.fill('nonzero');
    }
    if (shape.areas.length) {
        ctx.beginPath();
        canvasTraceRings(ctx, view, shape.areas);
        ctx.fill('evenodd');
    }
    if (shape.lines.length) {
        const weight = Math.max(1, shape.width * view.scale);
        canvasPaintPaths(ctx, view, shape.lines, {
            color: QP_SHADE,
            weight,
            opacity: 1,
            margin: weight / 2 + MAP_CLIP_MARGIN_PX,
        });
    }
}

// Onto the mask: the part of the map this answer rules out
function qpMaskShape(mask, view, shape, ctx) {
    mask.globalCompositeOperation = 'source-over';
    mask.globalAlpha = 1;
    mask.fillStyle = QP_SHADE;
    if (shape.kind === 'rings') {
        mask.beginPath();
        // the hider is inside: everything else goes dark
        if (shape.allowed === 'in') mask.rect(0, 0, view.width, view.height);
        canvasTraceRings(mask, view, shape.rings);
        mask.fill('evenodd');
        return;
    }
    if (shape.allowed === 'out') {
        qpFillUnion(mask, view, shape);
        return;
    }
    // Inside a union of overlapping shapes: everything dark, the union cut out
    const scratch = qpCanvasLike(ctx, 'scratch', view);
    scratch.fillRect(0, 0, view.width, view.height);
    scratch.globalCompositeOperation = 'destination-out';
    qpFillUnion(scratch, view, shape);
    scratch.globalCompositeOperation = 'source-over';
    mask.drawImage(scratch.canvas, 0, 0, view.width, view.height);
}

function qpShade(ctx, view) {
    const answered = qpAnswered();
    if (!gameZoneActive() && !answered.length) return;
    const mask = qpCanvasLike(ctx, 'mask', view);
    gzMaskOutside(mask, view);
    for (const { shape } of answered) qpMaskShape(mask, view, shape, ctx);
    ctx.globalAlpha = QP_SHADE_ALPHA;
    ctx.drawImage(mask.canvas, 0, 0, view.width, view.height);
    ctx.globalAlpha = 1;
}

// ── Outlines ──────────────────────────────────────────────────────────────────
function qpStrokeDiscs(ctx, view, discs, color) {
    ctx.beginPath();
    qpTraceDiscs(ctx, view, discs);
    ctx.globalAlpha = 0.8;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.globalAlpha = 1;
}

function qpOutlines(ctx, view) {
    // Rivers, coasts, high-speed lines: the kinds of lines that are shown
    for (const kind of qpPlaceKinds()) {
        const set = Q_PLACES[kind].lines ? qDataGet(kind) : null;
        if (!set) continue;
        canvasPaintPaths(ctx, view, qpLinePaths(set.lines), {
            color: QP_PLACE_COLOR,
            weight: 2,
            opacity: 0.9,
        });
    }

    // (the one picked out with "Go to it" stands out from the others)
    for (const { record, shape } of qpAnswered()) {
        const marked = record.id === qMarked;
        canvasPaintPaths(ctx, view, shape.outline, {
            color: Q_COLORS[qDef(record.k).cat],
            weight: marked ? 4 : 2,
            opacity: marked ? 1 : 0.9,
        });
    }

    const active = qpActive();
    if (!active?.shape) return;
    const color = Q_COLORS[active.def.cat];
    const { shape } = active;
    canvasPaintPaths(ctx, view, shape.outline, {
        color,
        weight: 2.5,
        opacity: 1,
        dash: [8, 6],
    });
    if (shape.kind === 'union') {
        if (shape.discs.length) qpStrokeDiscs(ctx, view, shape.discs, color);
        // what the distance is measured to
        canvasPaintPaths(ctx, view, shape.lines, { color, weight: 2.5, opacity: 0.9 });
    }
    ctx.globalAlpha = 1;
}

// ── Above the lines: places, pins, the hiding zone ────────────────────────────
// The kinds of places that are on the map right now: those switched on under
// "Places" and the one the current question is about
function qpPlaceKinds() {
    const kinds = new Set(placesShown);
    if (inGame()) {
        const record = qActiveRecord();
        const place = record ? qDef(record.k)?.place : null;
        if (place) kinds.add(place);
    }
    return kinds;
}

// A place is a small dot from afar and its symbol close up
function qpPlaceStyle(zoom) {
    return zoom >= 14 ? { radius: 11, icon: true } : { radius: zoom >= 11 ? 4 : 3, icon: false };
}

const qpX = (view, x) => x * view.scale - view.ox;
const qpY = (view, y) => y * view.scale - view.oy;

function qpPaintPlaces(ctx, view) {
    const style = qpPlaceStyle(view.zoom);
    const margin = (style.radius + 2) / view.scale;
    for (const kind of qpPlaceKinds()) {
        const set = qDataGet(kind);
        if (!set?.all) continue;
        const icon = Q_PLACES[kind].icon;
        for (const site of set.all) {
            site.x ??= worldX(site.lng);
            site.y ??= worldY(site.lat);
            if (
                site.x < view.x0 - margin ||
                site.x > view.x1 + margin ||
                site.y < view.y0 - margin ||
                site.y > view.y1 + margin
            ) {
                continue;
            }
            const x = qpX(view, site.x);
            const y = qpY(view, site.y);
            ctx.globalAlpha = site.off ? 0.45 : 1;
            ctx.beginPath();
            ctx.arc(x, y, style.radius, 0, 2 * Math.PI);
            ctx.fillStyle = style.icon ? '#ffffff' : site.off ? '#8b949e' : QP_PLACE_COLOR;
            ctx.fill();
            ctx.lineWidth = style.icon ? 2 : 1;
            ctx.strokeStyle = style.icon ? (site.off ? '#8b949e' : QP_PLACE_COLOR) : '#ffffff';
            ctx.stroke();
            if (style.icon) {
                ctx.font = '13px system-ui, sans-serif';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillStyle = '#000000';
                ctx.fillText(icon, x, y + 1);
            }
        }
    }
    ctx.globalAlpha = 1;
}

function qpPaintBadge(ctx, x, y, text, color) {
    ctx.beginPath();
    ctx.arc(x, y, 10, 0, 2 * Math.PI);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    ctx.font = 'bold 11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(text, x, y + 0.5);
}

function qpPaintLink(ctx, view, a, b, color, dash = null) {
    ctx.beginPath();
    ctx.moveTo(qpX(view, worldX(a[1])), qpY(view, worldY(a[0])));
    ctx.lineTo(qpX(view, worldX(b[1])), qpY(view, worldY(b[0])));
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.5;
    ctx.setLineDash(dash ?? []);
    ctx.stroke();
    ctx.setLineDash([]);
}

function qpPaintRing(ctx, view, lat, lng, metres, color, fill = null) {
    const x = qpX(view, worldX(lng));
    const y = qpY(view, worldY(lat));
    const r = qpWorldLen(metres, lat) * view.scale;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 2 * Math.PI);
    if (fill) {
        ctx.fillStyle = fill;
        ctx.fill();
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 5]);
    ctx.stroke();
    ctx.setLineDash([]);
}

// Where the seekers are (or were) for a question
function qpPaintSpot(ctx, view, point, color) {
    const x = qpX(view, worldX(point[1]));
    const y = qpY(view, worldY(point[0]));
    ctx.beginPath();
    ctx.arc(x, y, 7, 0, 2 * Math.PI);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
}

function qpTop(ctx, view) {
    // The hiding zone of the station that is being looked at
    if (stationSelected) {
        const { lat, lng } = stationSelected;
        const radius = qZoneRadius(gameSize);
        qpPaintRing(ctx, view, lat, lng, radius, '#ffffff', 'rgba(63, 185, 80, 0.18)');
        qpPaintRing(ctx, view, lat, lng, radius, '#238636');
    }

    qpPaintPlaces(ctx, view);
    if (!inGame()) return;

    // An answered question is on the map as the line it cut the map with and
    // nothing else. Where it was asked from is shown for one at a time: the
    // one picked out with "Go to it" (qui.js).
    const marked = qMarked ? qRecord(qMarked) : null;
    if (marked?.a && !marked.off && marked.at) {
        const color = Q_COLORS[qDef(marked.k).cat];
        if (marked.from) qpPaintLink(ctx, view, marked.from, marked.at, color);
        if (marked.from) qpPaintSpot(ctx, view, marked.from, color);
        qpPaintBadge(
            ctx,
            qpX(view, worldX(marked.at[1])),
            qpY(view, worldY(marked.at[0])),
            String(qNumber(marked)),
            color,
        );
    }

    const active = qpActive();
    const pos = qPosition();
    if (active) {
        const { record, def } = active;
        const color = Q_COLORS[def.cat];
        const ref = qeSeekerRef(record, qWorld());
        const at = record.at;
        // The place the seekers' own answer is measured to
        if (at && ref.ok && ref.site) {
            qpPaintLink(ctx, view, at, [ref.site.lat, ref.site.lng], color, [3, 5]);
        }
        if (def.type === 'thermo' && record.from) {
            // on the way: the circle to get out of, and the way so far
            if (!record.t0) {
                qpPaintRing(ctx, view, record.from[0], record.from[1], qMetres(record), color);
            }
            if (at) qpPaintLink(ctx, view, record.from, at, color);
            qpPaintSpot(ctx, view, record.from, color);
        }
        if (at) qpPaintSpot(ctx, view, at, color);
    }
    // The pin set by hand, unless the current question already shows it
    if (pos?.src === 'pin' && !active?.record.at) {
        qpPaintSpot(ctx, view, [pos.lat, pos.lng], QP_PIN_COLOR);
    }
}

// ── What is painted, and in which order ───────────────────────────────────────
// Switched on when the app starts (modes.js): the painters need all of it.
function qpInstall() {
    baseCanvasPainters.push(qpShade, gzPaintOutline, busRoutePaintLines, qpOutlines);
    topCanvasPainters.push(busRoutePaintStops, qpTop);
    baseCanvas.redraw();
    topCanvas.redraw();
}

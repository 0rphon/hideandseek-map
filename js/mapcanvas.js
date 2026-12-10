'use strict';

// ── Canvas layers for what there is a lot of on the map ───────────────────────
// The transit lines, their stations and the play area are thousands of line
// segments, dots and border points. As individual map shapes (one SVG element
// each) the browser had to re-project and re-rasterise all of them on every
// zoom step and while panning. Here they are painted onto a canvas instead:
// while the map moves or zooms, the finished picture is only shifted and
// scaled, and it is repainted – in a few milliseconds, from the geometry
// prepared in mapgeom.js – when the movement ends.
//
// A canvas does not know what is under the mouse and takes no clicks. Who
// wants clicks on what they paint works them out themselves (busroutes.js).
//
// Stacking, bottom to top (map.js):  play area (dimming and outline) and
// lines · everything else that is drawn on the map (radii, question shading,
// POI areas) · stations · markers and popups.

// Painted beyond the visible map on each side, as a share of its size, so
// that dragging does not run into blank canvas at once
const MAP_CANVAS_PADDING = 0.3;
// A phone with a 3× display gains nothing visible from 9× the pixels
const MAP_CANVAS_MAX_RATIO = 2;

// paint(ctx, view): draws the content. view = { zoom, width, height, scale,
// ox, oy, x0, y0, x1, y1 } – the canvas is width × height pixels; a world
// coordinate (mapgeom.js) lands on pixel (x * scale − ox, y * scale − oy);
// x0…y1 is the painted area in world coordinates, for leaving out what is
// not in it.
const MapCanvas = L.Layer.extend({
    initialize(pane, paint) {
        L.setOptions(this, { pane });
        this._paint = paint;
    },

    onAdd(map) {
        this._canvas = L.DomUtil.create('canvas', 'hs-map-canvas leaflet-zoom-animated');
        // Takes no clicks – they go to whatever lies below
        this._canvas.style.pointerEvents = 'none';
        this.getPane().appendChild(this._canvas);
        this._ctx = this._canvas.getContext('2d');
        this._zooming = false;
        this._draw();
    },

    onRemove() {
        cancelAnimationFrame(this._frame);
        this._frame = null;
        this._canvas.remove();
    },

    getEvents() {
        const events = {
            viewreset: this._draw,
            moveend: this._onMoveEnd,
            move: this._onMove,
            zoom: this._onZoom,
            resize: this._draw,
        };
        if (this._zoomAnimated) events.zoomanim = this._onZoomAnim;
        return events;
    },

    // Something changed – paint again before the next frame
    redraw() {
        if (!this._map || this._frame) return;
        this._frame = requestAnimationFrame(() => {
            this._frame = null;
            // In the middle of a zoom the picture is being scaled; the end of
            // the zoom repaints anyway
            if (this._map && !this._zooming) this._draw();
        });
    },

    // ── Follow the map while it zooms: scale the finished picture ─────────────
    _onZoomAnim(e) {
        this._zooming = true;
        const scale = this._map.getZoomScale(e.zoom, this._zoom);
        const offset = this._map._latLngToNewLayerPoint(this._topLeft, e.zoom, e.center);
        L.DomUtil.setTransform(this._canvas, offset, scale);
    },

    // Fired continuously while pinching, and once at the end of a zoom
    _onZoom() {
        const map = this._map;
        this._zooming = true;
        const scale = map.getZoomScale(map.getZoom(), this._zoom);
        L.DomUtil.setTransform(this._canvas, map.latLngToLayerPoint(this._topLeft), scale);
    },

    _onMoveEnd() {
        this._zooming = false;
        this._draw();
    },

    // Dragged beyond what is painted: paint the new surroundings right away
    _onMove() {
        if (this._zooming || this._map.getZoom() !== this._zoom) return;
        const min = this._map.containerPointToLayerPoint([0, 0]);
        const max = min.add(this._map.getSize());
        const painted = this._bounds;
        if (
            min.x < painted.min.x ||
            min.y < painted.min.y ||
            max.x > painted.max.x ||
            max.y > painted.max.y
        ) {
            this._draw();
        }
    },

    // ── Paint the visible part of the map, plus the padding around it ─────────
    _draw() {
        const map = this._map;
        const size = map.getSize();
        const pad = size.multiplyBy(MAP_CANVAS_PADDING).round();
        const topLeft = map.containerPointToLayerPoint(pad.multiplyBy(-1)).round();
        const width = size.x + 2 * pad.x;
        const height = size.y + 2 * pad.y;
        const ratio = Math.min(window.devicePixelRatio || 1, MAP_CANVAS_MAX_RATIO);

        const canvas = this._canvas;
        if (canvas.width !== width * ratio || canvas.height !== height * ratio) {
            canvas.width = width * ratio;
            canvas.height = height * ratio;
            canvas.style.width = width + 'px';
            canvas.style.height = height + 'px';
        }
        L.DomUtil.setTransform(canvas, topLeft, 1);
        this._bounds = L.bounds(topLeft, topLeft.add([width, height]));
        this._topLeft = map.layerPointToLatLng(topLeft);
        this._zoom = map.getZoom();

        const scale = map.options.crs.scale(this._zoom);
        const origin = map.getPixelOrigin().add(topLeft);
        const ctx = this._ctx;
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        ctx.clearRect(0, 0, width, height);
        this._paint(ctx, {
            zoom: this._zoom,
            width,
            height,
            scale,
            ox: origin.x,
            oy: origin.y,
            x0: origin.x / scale,
            y0: origin.y / scale,
            x1: (origin.x + width) / scale,
            y1: (origin.y + height) / scale,
        });
    },
});

// ── The two canvases of the map ───────────────────────────────────────────────
// Below everything else that is drawn on the map (radii, question shading,
// POI areas): the play area and the transit lines. Above it: the station
// dots. What is painted on them is added by gamezone.js and busroutes.js, in
// the order the scripts load.
const baseCanvasPainters = [];
const baseCanvas = new MapCanvas('baseCanvas', (ctx, view) => {
    for (const paint of baseCanvasPainters) paint(ctx, view);
}).addTo(map);

const topCanvasPainters = [];
const topCanvas = new MapCanvas('topCanvas', (ctx, view) => {
    for (const paint of topCanvasPainters) paint(ctx, view);
}).addTo(map);

// ── Painting ──────────────────────────────────────────────────────────────────
// How far beyond the canvas (px) shapes are cut off – out of sight even for
// the widest line and its round ends
const MAP_CLIP_MARGIN_PX = 16;

// paths: world paths (mapgeom.js) – all stroked in one go, so where they
// overlap the colour does not add up. Only what lies in the painted area is
// handed to the canvas (zoomed in, that is a small part of a line).
// dash: [on, off, …] in pixels for a dashed line.
function canvasPaintPaths(ctx, view, paths, { color, weight, opacity, dash = null }) {
    const { scale, ox, oy, zoom } = view;
    const margin = MAP_CLIP_MARGIN_PX / scale;
    const box = [view.x0 - margin, view.y0 - margin, view.x1 + margin, view.y1 + margin];
    const [left, top, right, bottom] = box;
    let any = false;
    ctx.beginPath();
    for (const path of paths) {
        const pb = path.box;
        if (pb[2] < left || pb[0] > right || pb[3] < top || pb[1] > bottom) continue;
        const xy = pathAtZoom(path, zoom);
        let ax = xy[0];
        let ay = xy[1];
        let aIn = ax >= left && ax <= right && ay >= top && ay <= bottom;
        let drawing = false; // the pen is down at (ax, ay)
        for (let i = 2; i < xy.length; i += 2) {
            const bx = xy[i];
            const by = xy[i + 1];
            const bIn = bx >= left && bx <= right && by >= top && by <= bottom;
            if (aIn && bIn) {
                if (!drawing) ctx.moveTo(ax * scale - ox, ay * scale - oy);
                ctx.lineTo(bx * scale - ox, by * scale - oy);
                drawing = true;
                any = true;
            } else {
                // leaves, enters or crosses the painted area – or misses it
                const cut = aIn || bIn || !outsideSameSide(ax, ay, bx, by, box);
                const part = cut ? clipSegment(ax, ay, bx, by, box) : null;
                if (part) {
                    if (!drawing || !aIn) ctx.moveTo(part[0] * scale - ox, part[1] * scale - oy);
                    ctx.lineTo(part[2] * scale - ox, part[3] * scale - oy);
                    any = true;
                }
                drawing = !!part && bIn;
            }
            ax = bx;
            ay = by;
            aIn = bIn;
        }
    }
    if (!any) return;
    ctx.globalAlpha = opacity;
    ctx.strokeStyle = color;
    ctx.lineWidth = weight;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.setLineDash(dash ?? []);
    ctx.stroke();
    ctx.setLineDash([]);
}

function outsideSameSide(ax, ay, bx, by, box) {
    return (
        (ax < box[0] && bx < box[0]) ||
        (ax > box[2] && bx > box[2]) ||
        (ay < box[1] && by < box[1]) ||
        (ay > box[3] && by > box[3])
    );
}

// Adds closed rings (world paths) to the current canvas path, cut to the
// painted area. The caller fills.
function canvasTraceRings(ctx, view, rings) {
    const { scale, ox, oy, zoom } = view;
    const margin = MAP_CLIP_MARGIN_PX / scale;
    const box = [view.x0 - margin, view.y0 - margin, view.x1 + margin, view.y1 + margin];
    for (const ring of rings) {
        const rb = ring.box;
        if (rb[2] < box[0] || rb[0] > box[2] || rb[3] < box[1] || rb[1] > box[3]) continue;
        let xy = pathAtZoom(ring, zoom);
        const within = rb[0] >= box[0] && rb[2] <= box[2] && rb[1] >= box[1] && rb[3] <= box[3];
        if (!within) xy = clipRing(xy, box);
        if (xy.length < 6) continue;
        ctx.moveTo(xy[0] * scale - ox, xy[1] * scale - oy);
        for (let i = 2; i < xy.length; i += 2) {
            ctx.lineTo(xy[i] * scale - ox, xy[i + 1] * scale - oy);
        }
        ctx.closePath();
    }
}

// ── Dots ──────────────────────────────────────────────────────────────────────
// A dot is drawn once per look (colour, size) and then stamped onto the map –
// far quicker than outlining and filling over a thousand circles.
const _canvasDotStamps = new Map();

function canvasDotStamp(radius, weight, color, fill, ratio) {
    const key = `${radius}|${weight}|${color}|${fill}|${ratio}`;
    let stamp = _canvasDotStamps.get(key);
    if (!stamp) {
        if (_canvasDotStamps.size > 400) _canvasDotStamps.clear(); // themes and zooms add up
        const half = Math.ceil(radius + weight / 2) + 1;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 2 * half * ratio;
        const ctx = canvas.getContext('2d');
        ctx.scale(ratio, ratio);
        ctx.beginPath();
        ctx.arc(half, half, radius, 0, 2 * Math.PI);
        ctx.fillStyle = fill;
        ctx.fill();
        ctx.strokeStyle = color;
        ctx.lineWidth = weight;
        ctx.stroke();
        stamp = { canvas, half };
        _canvasDotStamps.set(key, stamp);
    }
    return stamp;
}

// dots: [{ x, y }, …] in world coordinates, drawn as filled rings
function canvasPaintDots(ctx, view, dots, { radius, weight, color, fill }) {
    if (!dots.length) return;
    const { scale, ox, oy } = view;
    const ratio = ctx.getTransform().a;
    const { canvas, half } = canvasDotStamp(radius, weight, color, fill, ratio);
    const margin = half / scale;
    const x0 = view.x0 - margin;
    const y0 = view.y0 - margin;
    const x1 = view.x1 + margin;
    const y1 = view.y1 + margin;
    const size = 2 * half;
    ctx.globalAlpha = 1;
    for (const dot of dots) {
        if (dot.x < x0 || dot.x > x1 || dot.y < y0 || dot.y > y1) continue;
        // on whole device pixels, so the stamp stays crisp
        const px = Math.round((dot.x * scale - ox - half) * ratio) / ratio;
        const py = Math.round((dot.y * scale - oy - half) * ratio) / ratio;
        ctx.drawImage(canvas, px, py, size, size);
    }
}

// ── Where on the map is a mouse or touch event? ───────────────────────────────
// → { containerPoint, zoom, x, y, perPixel } with x, y in world coordinates
// and perPixel the world units one screen pixel covers right now.
function mapEventPosition(e) {
    const containerPoint = map.mouseEventToContainerPoint(e);
    const zoom = map.getZoom();
    const scale = map.options.crs.scale(zoom);
    const world = map.getPixelOrigin().add(map.containerPointToLayerPoint(containerPoint));
    return { containerPoint, zoom, x: world.x / scale, y: world.y / scale, perPixel: 1 / scale };
}

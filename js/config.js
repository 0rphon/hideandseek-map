'use strict';

// ── Colours of the transit lines ──────────────────────────────────────────────
// default: strong, distinct colours. colorblind: a palette that stays
// distinguishable with the common forms of colour blindness.
const COLOR_THEMES = {
    default: {
        busRoute: [
            '#3b82f6',
            '#059669',
            '#b45309',
            '#ef4444',
            '#8b5cf6',
            '#ec4899',
            '#0891b2',
            '#4d7c0f',
            '#ea580c',
            '#a855f7',
        ],
    },
    colorblind: {
        busRoute: [
            '#0072B2',
            '#D55E00',
            '#009b71',
            '#b87f00',
            '#ce659f',
            '#332288',
            '#2a7e71',
            '#1090d8',
            '#882255',
            '#AA3377',
        ],
    },
};

let colorMode = localStorage.getItem('colorMode') === 'colorblind' ? 'colorblind' : 'default';

// ── Map styles (Leaflet tile-layer definitions) ───────────────────────────────
const TILE_LAYERS = {
    osm: {
        url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
        attr: '© <a href="https://openstreetmap.org">OpenStreetMap</a> contributors',
        maxZoom: 19,
    },
    positron: {
        url: 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png',
        attr: '© <a href="https://openstreetmap.org">OpenStreetMap</a> contributors © <a href="https://carto.com">CARTO</a>',
        maxZoom: 19,
    },
    dark: {
        url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
        attr: '© <a href="https://openstreetmap.org">OpenStreetMap</a> contributors © <a href="https://carto.com">CARTO</a>',
        maxZoom: 19,
    },
    voyager: {
        url: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
        attr: '© <a href="https://openstreetmap.org">OpenStreetMap</a> contributors © <a href="https://carto.com">CARTO</a>',
        maxZoom: 19,
    },
    satellite: {
        url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        attr: 'Tiles &copy; Esri &mdash; Source: Esri, i-cubed, USDA, USGS, AEX, GeoEye, Getmapping, Aerogrid, IGN, IGP, UPR-EGP, and the GIS User Community',
        maxZoom: 18,
    },
    opnv: {
        url: 'https://tile.memomaps.de/tilegen/{z}/{x}/{y}.png',
        attr: 'Map &copy; <a href="https://memomaps.de/">memomaps.de</a> CC-BY-SA, Kartendaten &copy; <a href="https://openstreetmap.org">OpenStreetMap</a>-Mitwirkende',
        maxZoom: 18,
    },
};

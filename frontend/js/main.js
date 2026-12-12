import { fetchLocations, fetchMapData, getMockLocations, getLoadReport, CATEGORIES } from "./services/locationService.js?v=6";
import { getRoute, setPathData } from "./services/routeService.js?v=6";

// Map engine: MapLibre GL JS (loaded in index.html). It supports tilt, 360° rotation and 3D buildings.
// NOTE: MapLibre uses [longitude, latitude] order; the app's data uses latitude / longitude fields.

// ---------- constants ----------
const CAMPUS_CENTER = [125.5975, 8.9558];          // [lng, lat] Caraga State University, Main Campus
const CAMPUS_RADIUS_M = 1500;                      // ignore OSM features farther than this
const KNOWN_AREA = [[125.5960, 8.9525], [125.5995, 8.9595]]; // [lng, lat] corners covered by export-1.json roads
const SUGGESTED = [/library/i, /student center/i, /admin/i]; // "Suggested Locations" box
const CLUSTER_PX = 46;                             // pins closer than this (on screen) merge into a numbered circle
const NO_CLUSTER_ZOOM = 18.5;                      // zoomed in at least this far: always show single pins
const LOCK_PAD_DEG = 0.008;                        // how far (degrees, about 0.9 km) you can scroll beyond the campus
const TILT_ON = 60;                                // degrees of tilt when 3D is switched on

// White teardrop pin with a crimson dot, as in the wireframe
const PIN_SVG = `<svg viewBox="0 0 24 34" width="28" height="38" aria-hidden="true">
	<path d="M12 1C5.9 1 1 5.8 1 11.8 1 19.8 12 33 12 33s11-13.2 11-21.2C23 5.8 18.1 1 12 1z" fill="#fff" stroke="#555" stroke-width="1.2"/>
	<circle cx="12" cy="11.8" r="4.6" fill="#b01030"/></svg>`;

const EMPTY_LINE = { type: "Feature", geometry: { type: "LineString", coordinates: [] } };

// ---------- state ----------
const state = {
	map: null,
	satellite: true,          // base layer currently shown
	tilted: false,
	pins: [],                 // MapLibre markers currently on the map
	pinList: [],              // locations that should be shown as pins
	routeIds: new Set(),      // start/destination ids while a route is shown
	lockBounds: null,
	pinById: {},
	routeBadges: [],
	locations: [],
	visible: [],
	query: "",
	category: "All",
	fitBounds: null,
	modalStack: []
};

const $ = (id) => document.getElementById(id);

function esc(s) {
	return String(s ?? "").replace(/[&<>"']/g, (c) =>
		({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const catClass = (c) => String(c || "other").toLowerCase().replace(/[^a-z]/g, "");

function haversineMeters(lat1, lon1, lat2, lon2) {
	const R = 6371000;
	const toRad = (d) => d * Math.PI / 180;
	const dLat = toRad(lat2 - lat1);
	const dLon = toRad(lon2 - lon1);
	const a = Math.sin(dLat / 2) ** 2 +
		Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
	return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ---------- startup ----------
async function init() {
	initMap();
	bindUI();

	let list = await fetchLocations();
	let source = list.source;
	const notes = getLoadReport();

	// Keep only features near the campus (the map itself is unrestricted).
	const nearby = list.filter(l =>
		haversineMeters(l.latitude, l.longitude, CAMPUS_CENTER[1], CAMPUS_CENTER[0]) <= CAMPUS_RADIUS_M);
	if (nearby.length) {
		list = nearby;
	} else {
		notes.push("Data loaded, but no places within 1.5 km of the campus center; using mock data.");
		list = getMockLocations();
		source = "mock";
	}

	state.locations = list;
	if (source === "backend") setPathData(await fetchMapData());
	updateDataBadge(source, notes);
	console.info("[CSUniMap] data source: " + source + "\n" + notes.join("\n"));
	fitToCampus(true);
	lockToCampus();
	applyFilters();
	onHashChange();
}

// ---------- map setup ----------
function initMap() {
	if (typeof maplibregl === "undefined") {
		console.error("MapLibre GL failed to load (check your internet connection).");
		return;
	}
	const style = {
		version: 8,
		sources: {
			streets: {
				type: "raster", tileSize: 256, maxzoom: 19,
				tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
				attribution: "© OpenStreetMap contributors"
			},
			satellite: {
				type: "raster", tileSize: 256, maxzoom: 19,
				tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"],
				attribution: "Tiles © Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community"
			},
			// vector tiles, used only for the 3D buildings
			openmaptiles: {
				type: "vector", url: "https://tiles.openfreemap.org/planet",
				attribution: "OpenFreeMap © OpenMapTiles Data from OpenStreetMap"
			}
		},
		layers: [
			{ id: "streets", type: "raster", source: "streets", layout: { visibility: "none" } },
			{ id: "satellite", type: "raster", source: "satellite" },
			{
				id: "buildings-3d", type: "fill-extrusion", source: "openmaptiles", "source-layer": "building",
				minzoom: 15, layout: { visibility: "none" },
				paint: {
					"fill-extrusion-color": "#d9d4cc",
					"fill-extrusion-height": ["coalesce", ["get", "render_height"], 6],
					"fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
					"fill-extrusion-opacity": 0.85
				}
			}
		]
	};

	state.map = new maplibregl.Map({
		container: "map",
		style,
		center: CAMPUS_CENTER,
		zoom: 17,
		minZoom: 2,
		maxZoom: 20,
		maxPitch: 75,
		attributionControl: { compact: true }
	});
        window.csuMap = state.map;

	// zoom + compass (the compass also shows the tilt); right-drag or Ctrl+drag rotates/tilts
	state.map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "bottom-right");

	state.map.on("zoomend", drawPins);
	state.map.on("pitchend", drawPins);
	state.map.on("resize", updateMinZoom);

	state.map.on("load", () => {
		state.map.addSource("route", { type: "geojson", data: EMPTY_LINE });
		state.map.addLayer({ id: "route-casing", type: "line", source: "route",
			layout: { "line-join": "round", "line-cap": "round" },
			paint: { "line-color": "#ffffff", "line-width": 10 } });
		state.map.addLayer({ id: "route-line", type: "line", source: "route",
			layout: { "line-join": "round", "line-cap": "round" },
			paint: { "line-color": "#e8590c", "line-width": 6 } });
	});
}

// Limit panning and zooming to the campus area plus a margin.
function lockToCampus() {
	const b = new maplibregl.LngLatBounds(state.fitBounds.getSouthWest(), state.fitBounds.getNorthEast());
	b.extend([b.getWest() - LOCK_PAD_DEG, b.getSouth() - LOCK_PAD_DEG]);
	b.extend([b.getEast() + LOCK_PAD_DEG, b.getNorth() + LOCK_PAD_DEG]);
	state.lockBounds = b;
	state.map.setMaxBounds(b);
	updateMinZoom();
}

// Smallest zoom at which the screen is still completely covered by the allowed area.
function updateMinZoom() {
	const b = state.lockBounds, map = state.map;
	if (!b || !map) return;
	const canvas = map.getCanvas();
	const lat = (b.getSouth() + b.getNorth()) / 2;
	const widthM = haversineMeters(lat, b.getWest(), lat, b.getEast());
	const heightM = haversineMeters(b.getSouth(), b.getWest(), b.getNorth(), b.getWest());
	const mppNeeded = Math.min(widthM / canvas.clientWidth, heightM / canvas.clientHeight); // metres per pixel
	const z = Math.log2(78271.517 * Math.cos(lat * Math.PI / 180) / mppNeeded);
	map.setMinZoom(Math.min(Math.max(z, 13), 18));
}

function fitToCampus(instant = false) {
	const map = state.map;
	if (!map) return;
	const bounds = new maplibregl.LngLatBounds(KNOWN_AREA[0], KNOWN_AREA[1]);
	state.locations.forEach(l => bounds.extend([l.longitude, l.latitude]));
	state.fitBounds = bounds;
	map.fitBounds(bounds, { padding: 70, bearing: 0, pitch: 0, duration: instant ? 0 : 800, maxZoom: 18 });
	setTilt(false, false);
}

function updateDataBadge(source, notes = []) {
	const badge = $("dataSourceBadge");
	if (!badge) return;
	badge.classList.remove("backend", "mock");
	const isBackend = source === "backend";
	badge.textContent = isBackend ? "Backend data" : "Mock data";
	badge.classList.add(isBackend ? "backend" : "mock");
	badge.title = notes.join("\n");   // hover the badge to see what was tried
}

// 3D mode: tilts the camera and shows 3D buildings
function setTilt(on, animate = true) {
	state.tilted = on;
	const map = state.map;
	if (map) {
		const apply = () => map.setLayoutProperty("buildings-3d", "visibility", on ? "visible" : "none");
		if (map.isStyleLoaded()) apply(); else map.once("load", apply);
		if (animate) map.easeTo({ pitch: on ? TILT_ON : 0, duration: 700 });
	}
	$("tiltBtn")?.setAttribute("aria-pressed", String(on));
}

function setBaseLayer(satellite) {
	state.satellite = satellite;
	const map = state.map;
	const apply = () => {
		map.setLayoutProperty("satellite", "visibility", satellite ? "visible" : "none");
		map.setLayoutProperty("streets", "visibility", satellite ? "none" : "visible");
	};
	if (map.isStyleLoaded()) apply(); else map.once("load", apply);
	$("layerToggle")?.setAttribute("aria-pressed", String(!satellite));
}

// ---------- search + filter state ----------
function applyFilters() {
	const q = state.query.trim().toLowerCase();
	state.visible = state.locations.filter(l => {
		if (state.category !== "All" && l.category !== state.category) return false;
		if (!q) return true;
		return [l.name, l.category, l.detail, l.description].some(t => (t || "").toLowerCase().includes(q));
	});
	renderMarkers(state.visible);
	return state.visible;
}

// ---------- Screen 1: map pins and clusters ----------
function renderMarkers(list) {
	state.pinList = list;
	drawPins();
}

function drawPins() {
	if (!state.map) return;
	state.pins.forEach(m => m.remove());
	state.pins = [];
	state.pinById = {};

	const list = state.pinList;
	// While searching/filtering with a short result list, label the pins (like "Library" in the wireframe)
	const filtering = state.query.trim() !== "" || state.category !== "All";
	const showLabels = filtering && list.length <= 3;
	const routeOn = state.routeIds.size > 0;
	// during a route the START / DESTINATION badges replace those two pins, and the rest are dimmed
	const items = list.filter(l => !state.routeIds.has(l.id));

	const groups = [];
	if (showLabels || state.map.getZoom() >= NO_CLUSTER_ZOOM) {
		items.forEach(l => groups.push([l]));
	} else {
		const pts = items.map(l => ({ l, p: state.map.project([l.longitude, l.latitude]) }));
		const used = new Set();
		pts.forEach((a, i) => {
			if (used.has(i)) return;
			used.add(i);
			const g = [a.l];
			pts.forEach((b, j) => {
				if (!used.has(j) && Math.hypot(a.p.x - b.p.x, a.p.y - b.p.y) < CLUSTER_PX) { used.add(j); g.push(b.l); }
			});
			groups.push(g);
		});
	}
	groups.forEach(g => g.length === 1 ? addPin(g[0], showLabels, routeOn) : addCluster(g, routeOn));
}

function addPin(loc, showLabel, dim) {
	const el = document.createElement("div");
	el.className = "pin-marker" + (showLabel ? " labeled" : "") + (dim ? " dim" : "");
	el.innerHTML = `${PIN_SVG}<span class="pin-label">${esc(loc.name)}</span>`;
	el.tabIndex = 0;
	el.setAttribute("role", "button");
	el.setAttribute("aria-label", loc.name);
	const open = (e) => { e.stopPropagation(); openDetails(loc.id); };
	el.addEventListener("click", open);
	el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(e); } });
	const marker = new maplibregl.Marker({ element: el, anchor: "bottom" })
		.setLngLat([loc.longitude, loc.latitude]).addTo(state.map);
	state.pins.push(marker);
	state.pinById[loc.id] = marker;
}

function addCluster(group, dim) {
	const el = document.createElement("div");
	el.className = "cluster-marker" + (dim ? " dim" : "");
	el.innerHTML = `<div class="cluster${group.length >= 6 ? " big" : ""}">${group.length}</div>`;
	el.tabIndex = 0;
	el.setAttribute("role", "button");
	el.setAttribute("aria-label", `${group.length} places here. Activate to zoom in.`);
	const zoomIn = (e) => {
		e.stopPropagation();
		const first = [group[0].longitude, group[0].latitude];
		const b = group.reduce((bb, l) => bb.extend([l.longitude, l.latitude]), new maplibregl.LngLatBounds(first, first));
		state.map.fitBounds(b, { padding: 140, maxZoom: 19, duration: 600 });
	};
	el.addEventListener("click", zoomIn);
	el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); zoomIn(e); } });
	const lng = group.reduce((t, l) => t + l.longitude, 0) / group.length;
	const lat = group.reduce((t, l) => t + l.latitude, 0) / group.length;
	state.pins.push(new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat([lng, lat]).addTo(state.map));
}

function focusOnLocation(id) {
	const l = state.locations.find(x => x.id === id);
	if (l) state.map.flyTo({ center: [l.longitude, l.latitude], zoom: 18.5, speed: 1.2 });
}

// ---------- modal screens ----------
function renderScreen(screen) {
	const overlay = $("modalOverlay");
	const content = $("modalContent");
	const titleEl = $("modalTitle");
	if (!overlay || !content) return;
	overlay.querySelector(".suggested-box")?.remove();
	if (titleEl) titleEl.textContent = screen.title;
	content.innerHTML = screen.html;
	overlay.classList.remove("hidden");
	overlay.setAttribute("aria-hidden", "false");
	if (screen.suggested) overlay.appendChild(buildSuggestedBox());
	if (screen.mount) screen.mount(content);
	content.querySelector("input, select, button")?.focus();
}

function showScreen(title, html, mount, opts = {}) {
	const screen = { title, html, mount, suggested: !!opts.suggested };
	state.modalStack.push(screen);
	renderScreen(screen);
}

function modalBack() {
	state.modalStack.pop();
	const prev = state.modalStack[state.modalStack.length - 1];
	if (prev) renderScreen(prev);
	else closeModal();
}

function closeModal() {
	state.modalStack = [];
	const overlay = $("modalOverlay");
	if (overlay) {
		overlay.querySelector(".suggested-box")?.remove();
		overlay.classList.add("hidden");
		overlay.setAttribute("aria-hidden", "true");
	}
	const content = $("modalContent");
	if (content) content.innerHTML = "";
	if (["#/route", "#/locations", "#/about"].includes(location.hash)) {
		history.replaceState(null, "", "#/");
	}
}

function isModalOpen() {
	return !$("modalOverlay")?.classList.contains("hidden");
}

function buildSuggestedBox() {
	const picks = [];
	SUGGESTED.forEach(re => {
		const l = state.locations.find(x => re.test(x.name) && !picks.includes(x));
		if (l) picks.push(l);
	});
	state.locations.forEach(l => { if (picks.length < 3 && !picks.includes(l)) picks.push(l); });

	const box = document.createElement("div");
	box.className = "suggested-box";
	box.innerHTML = `<strong>Suggested Locations:</strong><ul>${
		picks.map(l => `<li><button data-id="${esc(l.id)}">• ${esc(l.name)}</button></li>`).join("")}</ul>`;
	box.querySelectorAll("button").forEach(b => b.addEventListener("click", () => openDetails(b.dataset.id)));
	return box;
}

// Screen 2: Search / Filter
function openSearchFilter(prefill = state.query) {
	const options = ["All", ...CATEGORIES]
		.map(c => `<option value="${esc(c)}"${c === state.category ? " selected" : ""}>${esc(c === "All" ? "All Categories" : c)}</option>`)
		.join("");
	const radios = CATEGORIES.map(c =>
		`<label class="radio"><input type="radio" name="sfCat" value="${esc(c)}"${c === state.category ? " checked" : ""}> ${esc(c)}</label>`).join("");
	const html = `<form id="searchForm" class="modal-form">
		<label for="sfQuery">Search</label>
		<input id="sfQuery" type="search" value="${esc(prefill)}" placeholder="e.g. Library">
		<label for="sfCategory">Category</label>
		<select id="sfCategory">${options}</select>
		<div class="radio-row" role="radiogroup" aria-label="Quick category choice">${radios}</div>
		<button type="submit" class="primary">Search</button>
	</form>`;
	showScreen("Search Location", html, (root) => {
		const select = root.querySelector("#sfCategory");
		const radioEls = root.querySelectorAll('input[name="sfCat"]');
		// keep the dropdown and the radio buttons in sync
		radioEls.forEach(r => r.addEventListener("change", () => { select.value = r.value; }));
		select.addEventListener("change", () => {
			radioEls.forEach(r => { r.checked = r.value === select.value; });
		});
		root.querySelector("#searchForm").addEventListener("submit", (ev) => {
			ev.preventDefault();
			state.query = root.querySelector("#sfQuery").value;
			state.category = select.value;
			applyFilters();
			openResults();
		});
	}, { suggested: true });
}

// Screen 3: Search Results
function openResults() {
	const list = state.visible;
	const label = [state.query.trim() && `"${state.query.trim()}"`, state.category !== "All" && state.category]
		.filter(Boolean).join(" in ") || "all locations";
	let html = `<div>Results for: <strong>${esc(label)}</strong></div>
		<div style="margin-top:12px;display:flex;flex-direction:column;gap:12px">`;
	if (!list.length) html += `<div class="muted" role="alert">No location found.</div>`;
	list.forEach(l => {
		html += `<div class="result-card">
			<div class="title">📍 ${esc(l.name)}</div>
			<div class="category"><span class="muted">Category:</span> <span class="chip chip-${catClass(l.category)}">${esc(l.category)}</span></div>
			<button class="view-btn" data-id="${esc(l.id)}">View Details</button>
		</div>`;
	});
	html += "</div>";
	showScreen("Search Results", html, (root) => {
		root.querySelectorAll(".view-btn").forEach(b =>
			b.addEventListener("click", () => openDetails(b.dataset.id)));
	});
}

// Screen 4: Location Details
function openDetails(id) {
	const loc = state.locations.find(l => l.id === id);
	if (!loc) return;
	const categoryLine = loc.detail ? `${loc.category} - ${loc.detail}` : loc.category;
	const html = `<img class="detail-img" src="${esc(loc.image)}" alt="Photo of ${esc(loc.name)}" onerror="this.onerror=null;this.src='images/osm-placeholder.svg'">
		<div class="detail-text">
			<h2 class="detail-name"><span class="sr-only">Location: </span>${esc(loc.name)}</h2>
			<div class="detail-cat"><span class="muted">Category:</span> <span class="chip chip-${catClass(loc.category)}">${esc(loc.category)}</span>${loc.detail ? ` <span class="muted">${esc(loc.detail)}</span>` : ""}</div>
			<p>${esc(loc.description) || "No description available yet."}</p>
			${loc.locationNote ? `<p><strong>Location:</strong> ${esc(loc.locationNote)}</p>` : ""}
			${loc.imageCredit ? `<p class="img-credit">${loc.imageCredit.url ? `<a href="${esc(loc.imageCredit.url)}" target="_blank" rel="noopener noreferrer">${esc(loc.imageCredit.text)}</a>` : esc(loc.imageCredit.text)}</p>` : ""}
		</div>
		<div class="detail-actions">
			<button class="get-route primary">Get Walking Route</button>
			<button class="send-place">Send to Friend</button>
			<button class="back-to-map">← Back to Map</button>
		</div>`;
	showScreen(`Location Details: ${loc.name}`, html, (root) => {
		root.querySelector(".get-route").addEventListener("click", () => openRouteSelection(id));
		root.querySelector(".send-place").addEventListener("click", () => {
			if (typeof window.csuSendPlace === "function") window.csuSendPlace(loc);
			else alert("Log in from the Friends panel to send places to friends.");
		});
		root.querySelector(".back-to-map").addEventListener("click", () => {
			closeModal();
			focusOnLocation(id);
		});
	});
}

// Screen 5: Route Selection
function openRouteSelection(destId = null, startId = null) {
	const gate = state.locations.find(l => /gate|guard house/i.test(l.name));
	let startDefault = startId || gate?.id || "";
	if (startDefault === destId) startDefault = "";
	const options = (selected) => `<option value="">-- choose --</option>` +
		state.locations.map(l =>
			`<option value="${esc(l.id)}"${l.id === selected ? " selected" : ""}>${esc(l.name)}</option>`).join("");
	const html = `<div class="modal-form">
		<label for="routeStart">Starting Point</label>
		<select id="routeStart">${options(startDefault)}</select>
		<label for="routeDest">Destination</label>
		<select id="routeDest">${options(destId || "")}</select>
		<div id="routeMsg" class="muted" role="alert"></div>
		<button id="findRouteBtn" class="primary">Find Route</button>
		<div class="or-divider">or</div>
		<p class="muted" style="margin:0">A suggested walking route will be shown using available campus pathway data.</p>
		<div class="detail-actions"><button class="back-to-map">← Back to Map</button></div>
	</div>`;
	showScreen("Walking Route", html, (root) => {
		root.querySelector(".back-to-map").addEventListener("click", closeModal);
		root.querySelector("#findRouteBtn").addEventListener("click", async () => {
			const msg = root.querySelector("#routeMsg");
			const fromId = root.querySelector("#routeStart").value;
			const toId = root.querySelector("#routeDest").value;
			if (!fromId || !toId) { msg.textContent = "Please choose a starting point and a destination."; return; }
			if (fromId === toId) { msg.textContent = "Starting point and destination are the same."; return; }
			const from = state.locations.find(l => l.id === fromId);
			const to = state.locations.find(l => l.id === toId);
			if (!from || !to) { msg.textContent = "Invalid selection."; return; }
			msg.textContent = "Finding route...";
			await showRoute(from, to);
			closeModal();
		});
	});
}

function openAbout() {
	showScreen("About CSUniMap",
		`<p>CSUniMap helps students, faculty, staff, and visitors find buildings, offices, and facilities at Caraga State University – Main Campus.</p>
		<p class="muted">Prototype. Map data © OpenStreetMap contributors.</p>`);
}

// ---------- Screen 6: Walking Route ----------
function badgeMarker(text, cls, lngLat) {
	const el = document.createElement("div");
	el.innerHTML = `<div class="route-badge ${cls}">${text}</div>`;
	return new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat(lngLat).addTo(state.map);
}

async function showRoute(start, dest) {
	try {
		const route = await getRoute(start, dest);
		clearRoute();
		state.routeIds = new Set([start.id, dest.id]);
		drawPins();
		const coords = route.coords.map(([lat, lon]) => [lon, lat]);   // service gives [lat, lon]
		const map = state.map;
		const draw = () => map.getSource("route")?.setData({ type: "Feature", geometry: { type: "LineString", coordinates: coords } });
		if (map.getSource("route")) draw(); else map.once("load", draw);

		state.routeBadges = [
			badgeMarker("START", "start", [start.longitude, start.latitude]),
			badgeMarker("DESTINATION", "dest", [dest.longitude, dest.latitude])
		];
		const bounds = coords.reduce((b, c) => b.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));
		renderRoutePanel(start, dest, route);
		const cardH = $("routePanel")?.offsetHeight || 200;
		map.fitBounds(bounds, { padding: { top: 110, bottom: cardH + 110, left: 80, right: 100 }, maxZoom: 19, duration: 800 });
	} catch (err) {
		console.error(err);
	}
}

function renderRoutePanel(start, dest, route) {
	const panel = $("routePanel");
	if (!panel) return;
	panel.classList.remove("hidden", "collapsed");
	const minutes = Math.max(1, Math.round(route.durationSeconds / 60));
	const note = route.source === "paths"
		? "Follows the campus paths in the map data."
		: "Illustrative straight line (no path data available).";
	panel.innerHTML = `<div class="modal-header">
			<button id="rpBack" class="modal-back">← Back</button>
			<div id="rpTitle" class="modal-title">Walking Route</div>
			<button id="rpToggle" class="modal-back rp-toggle" aria-label="Minimize route card" aria-expanded="true">–</button>
		</div>
		<div class="rp-body">
			<div><strong>${esc(start.name)}</strong> → <strong>${esc(dest.name)}</strong></div>
			<div>${route.distance} m · about ${minutes} min</div>
			<div class="muted">${note}</div>
			<div class="detail-actions">
				<button id="rpBackToLocation" class="primary">← Back to Location</button>
				<button id="rpClear">Clear Route</button>
			</div>
		</div>`;
	$("rpBack").addEventListener("click", () => { clearRoute(); openRouteSelection(dest.id, start.id); });
	$("rpBackToLocation").addEventListener("click", () => { clearRoute(); openDetails(dest.id); });
	$("rpClear").addEventListener("click", clearRoute);
	$("rpToggle").addEventListener("click", () => {
		const collapsed = panel.classList.toggle("collapsed");
		$("rpTitle").textContent = collapsed ? `${start.name} → ${dest.name} · ${route.distance} m` : "Walking Route";
		$("rpToggle").textContent = collapsed ? "+" : "–";
		$("rpToggle").setAttribute("aria-expanded", String(!collapsed));
	});
}

function clearRoute() {
	state.routeIds.clear();
	drawPins();
	state.map?.getSource("route")?.setData(EMPTY_LINE);
	state.routeBadges.forEach(b => b.remove());
	state.routeBadges = [];
	$("routePanel")?.classList.add("hidden");
}

// ---------- UI wiring ----------
function onHashChange() {
	const h = location.hash;
	if (h === "#/route") openRouteSelection();
	else if (h === "#/locations") openSearchFilter("");
	else if (h === "#/about") openAbout();
	else if ((h === "" || h === "#/") && isModalOpen()) closeModal();
}

function bindUI() {
	// The search bar and both toolbar buttons all open the Search / Filter screen
	const openSearch = () => { if (!isModalOpen()) openSearchFilter(state.query); };
	const bar = $("mapSearchInput");
	bar?.addEventListener("focus", openSearch);
	bar?.addEventListener("click", openSearch);
	$("toolbarSearch")?.addEventListener("click", openSearch);
	$("toolbarFilter")?.addEventListener("click", openSearch);

	// Modal controls
	$("modalBack")?.addEventListener("click", modalBack);
	$("modalOverlay")?.addEventListener("click", (e) => {
		if (e.target.id === "modalOverlay") closeModal();
	});
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape" && isModalOpen()) closeModal();
	});

	// Hamburger menu
	const menuBtn = $("mobileMenuToggle");
	const nav = document.querySelector(".main-nav");
	const setMenu = (open) => {
		nav?.classList.toggle("open", open);
		menuBtn?.setAttribute("aria-expanded", String(open));
	};
	menuBtn?.addEventListener("click", () => setMenu(!nav.classList.contains("open")));
	nav?.querySelectorAll("a").forEach(a => a.addEventListener("click", () => setMenu(false)));

	// Map controls: satellite/streets, 3D tilt, rotate, recenter, fullscreen
	$("layerToggle")?.addEventListener("click", () => setBaseLayer(!state.satellite));
	$("tiltBtn")?.addEventListener("click", () => setTilt(!state.tilted));
	[["rotateLeft", -20], ["rotateRight", 20]].forEach(([id, delta]) => {
		$(id)?.addEventListener("click", () =>
			state.map?.easeTo({ bearing: state.map.getBearing() + delta, duration: 400 }));
	});
	$("recenterBtn")?.addEventListener("click", () => fitToCampus());
	setupFullscreenToggle();

	window.addEventListener("hashchange", onHashChange);
}

function setupFullscreenToggle() {
	const btn = $("toggleMapView");
	if (!btn) return;

	btn.addEventListener("click", async () => {
		const elem = document.querySelector(".map-wrapper");
		if (!elem) return;
		try {
			if (!document.fullscreenElement) await elem.requestFullscreen();
			else await document.exitFullscreen();
		} catch (e) {
			console.warn("Fullscreen toggle failed", e);
		}
	});

	document.addEventListener("fullscreenchange", () => {
		const full = !!document.fullscreenElement;
		btn.setAttribute("aria-pressed", String(full));
		btn.title = full ? "Exit full screen" : "Full screen";
		setTimeout(() => state.map?.resize(), 120);
	});
}

init();

import { mockLocations } from "../data/mockLocations.js";
import { BUILDING_INFO } from "../data/buildingInfo.js";

// Location service.
// Loads the campus map data from the backend (Overpass JSON or GeoJSON), turns named
// features into app locations, and falls back to mock data if the backend is unavailable.

export const CATEGORIES = ["Buildings", "Facilities", "Offices", "Other"];

// Tried in order. The file ones let you test without the server: put map.json in frontend/data/ (or frontend/).
const BACKEND_CANDIDATES = [
	"/api/map", "http://localhost:8080/api/map",
	"data/map.json", "js/data/map.json", "map.json",
	"data/map.geojson", "js/data/map.geojson", "map.geojson"
];
const loadReport = [];
export function getLoadReport() { return loadReport.slice(); }
const PLACEHOLDER_IMAGE = "images/osm-placeholder.svg";

// ---------- helpers ----------

// Map raw OSM tags / names to the worksheet categories.
function categorize(tags) {
	const name = (tags.name || "").toLowerCase();
	if (tags.office || tags.amenity === "townhall" ||
		/\b(office|registrar|administration|admin|commission|president)\b/.test(name) ||
		/^department of\b/.test(name)) return "Offices";

	const facilityAmenities = ["library", "canteen", "cafe", "restaurant", "fast_food", "clinic",
		"hospital", "toilets", "parking", "place_of_worship", "theatre", "community_centre",
		"bank", "post_office"];
	if (facilityAmenities.includes(tags.amenity) || tags.leisure || tags.sport ||
		/\b(gym|gymnasium|library|learning commons|canteen|cafeteria|clinic|chapel|dormitory|laboratory|lab|workshop|processing|oval|court|pool|stadium)\b/.test(name)) {
		return "Facilities";
	}
	if (/\b(gate|guard house|entrance)\b/.test(name)) return "Other";
	if (tags.building && tags.building !== "no") return "Buildings";
	return "Other";
}

// Short factual detail line from tags, e.g. "3 floors".
function detailFrom(tags) {
	const n = parseInt(tags["building:levels"], 10);
	return n > 0 ? `${n} floor${n > 1 ? "s" : ""}` : "";
}

// Only named features that are real places (not roads, boundaries, land areas).
function isLocationCandidate(tags) {
	if (!tags || !tags.name) return false;
	if (tags.highway || tags.boundary || tags.landuse || tags.natural || tags.waterway || tags.route) return false;
	if (["university", "college", "school"].includes(tags.amenity) && !tags.building) return false;
	return true;
}

function buildLocation(id, tags, lat, lon) {
	const info = BUILDING_INFO[tags.name] || {};   // curated description + photo (js/data/buildingInfo.js)
	return {
		id,
		name: tags.name,
		category: categorize(tags),
		detail: detailFrom(tags),
		description: info.description || tags.description || tags.note || "",
		locationNote: "",
		image: info.image || PLACEHOLDER_IMAGE,
		imageCredit: info.imageCredit || null,
		latitude: lat,
		longitude: lon
	};
}

// Center of a bounding box around [{lat, lon}, ...]
function boundsCenter(points) {
	if (!points.length) return null;
	let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
	points.forEach(p => {
		minLat = Math.min(minLat, p.lat); maxLat = Math.max(maxLat, p.lat);
		minLon = Math.min(minLon, p.lon); maxLon = Math.max(maxLon, p.lon);
	});
	return { lat: (minLat + maxLat) / 2, lon: (minLon + maxLon) / 2 };
}

function extractFromOverpass(elements) {
	const out = [];
	elements.forEach(el => {
		if (!isLocationCandidate(el.tags)) return;
		let c = null;
		if (el.type === "node" && el.lat != null) c = { lat: el.lat, lon: el.lon };
		else if (el.center && el.center.lat != null) c = el.center;
		else if (Array.isArray(el.geometry)) c = boundsCenter(el.geometry.filter(g => g.lat != null));
		if (!c) return;
		out.push(buildLocation(`osm-${el.type}-${el.id}`, el.tags, c.lat, c.lon));
	});
	return out;
}

function extractFromGeoJson(features) {
	const out = [];
	features.forEach((f, idx) => {
		const props = f.properties || {};
		const tags = props.tags || props;
		if (!isLocationCandidate(tags) || !f.geometry) return;
		const pts = [];
		const gather = (arr) => {
			if (typeof arr[0] === "number") pts.push({ lon: arr[0], lat: arr[1] });
			else arr.forEach(gather);
		};
		if (Array.isArray(f.geometry.coordinates)) gather(f.geometry.coordinates);
		const c = boundsCenter(pts);
		if (!c) return;
		// "way/123" -> "osm-way-123" (same ids as the Overpass format)
		const rawId = f.id || props["@id"];
		const id = rawId ? `osm-${String(rawId).replace("/", "-")}` : `geo-${idx}`;
		out.push(buildLocation(id, tags, c.lat, c.lon));
	});
	return out;
}

export function extractLocations(data) {
	if (!data) return [];
	let list = [];
	if (Array.isArray(data.elements)) list = extractFromOverpass(data.elements);
	else if (data.type === "FeatureCollection" && Array.isArray(data.features)) list = extractFromGeoJson(data.features);
	const seen = new Set();
	return list.filter(l => !seen.has(l.id) && seen.add(l.id));
}

// ---------- public API ----------

export function getMockLocations() {
	const arr = mockLocations.slice();
	arr.source = "mock";
	return arr;
}

async function loadRaw() {
	for (const url of BACKEND_CANDIDATES) {
		try {
			const resp = await fetch(url);
			if (!resp.ok) { loadReport.push(`${url} → HTTP ${resp.status}`); continue; }
			let data;
			try { data = await resp.json(); }
			catch (e) { loadReport.push(`${url} → file is not valid JSON (cut off or not JSON)`); continue; }
			const n = extractLocations(data).length;
			if (!n) { loadReport.push(`${url} → loaded, but no named places found in it`); continue; }
			loadReport.push(`${url} → OK (${n} places)`);
			return data;
		} catch (e) {
			loadReport.push(`${url} → ${e && e.message ? e.message : "request failed"}`);
		}
	}
	return null;
}

// The raw backend map data (also used to build walking routes). null if unavailable.
let rawCache = null;
export function fetchMapData() {
	if (!rawCache) rawCache = loadRaw();
	return rawCache;
}

export async function fetchLocations() {
	const data = await fetchMapData();
	if (data) {
		const list = extractLocations(data);
		list.source = "backend";
		return list;
	}
	return getMockLocations();
}

export async function fetchLocationById(id) {
	const list = await fetchLocations();
	const loc = list.find(l => l.id === id);
	if (!loc) throw new Error("Location not found");
	return { ...loc };
}

// In-memory only (not persistent). Kept for a future admin feature.
export async function addLocation(location) {
	mockLocations.push(location);
	return location;
}

export async function updateLocation(id, updates) {
	const idx = mockLocations.findIndex(l => l.id === id);
	if (idx === -1) throw new Error("Not found");
	mockLocations[idx] = { ...mockLocations[idx], ...updates };
	return mockLocations[idx];
}

export async function deleteLocation(id) {
	const idx = mockLocations.findIndex(l => l.id === id);
	if (idx === -1) throw new Error("Not found");
	return mockLocations.splice(idx, 1)[0];
}

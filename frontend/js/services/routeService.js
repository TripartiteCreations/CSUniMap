// routeService: walking routes along the campus path network.
// The graph is built from the highway lines (footway, service, steps, ...) in the backend map data.
// Routes come from the C++ backend (/api/route); this file is the offline fallback.
// If no path data is available, or a place is too far from any path, it falls back to a straight line.

const WALK_SPEED = 1.4;     // m/s
const MAX_SNAP_M = 120;     // a place farther than this from a path gets a straight line
let graph = null;           // { nodes: Map(key -> {lat, lon, edges: [{to, d}]}), segs: [{a, b}] }

function haversine(a, b) {
	const R = 6371000, rad = (d) => d * Math.PI / 180;
	const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
	const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
	return 2 * R * Math.asin(Math.sqrt(h));
}

// ---------- build the graph ----------
function extractLines(data) {
	const lines = [];
	if (Array.isArray(data?.elements)) {
		data.elements.forEach(el => {
			if (el.tags?.highway && Array.isArray(el.geometry)) lines.push(el.geometry.map(g => ({ lat: g.lat, lon: g.lon })));
		});
	} else if (Array.isArray(data?.features)) {
		data.features.forEach(f => {
			if (f.properties?.highway && f.geometry?.type === "LineString")
				lines.push(f.geometry.coordinates.map(c => ({ lat: c[1], lon: c[0] })));
		});
	}
	return lines;
}

const keyOf = (p) => `${p.lat.toFixed(7)},${p.lon.toFixed(7)}`;

export function setPathData(data) {
	const nodes = new Map();
	const addNode = (p) => {
		const k = keyOf(p);
		if (!nodes.has(k)) nodes.set(k, { lat: p.lat, lon: p.lon, edges: [] });
		return k;
	};
	extractLines(data).forEach(line => {
		for (let i = 0; i < line.length - 1; i++) {
			const a = addNode(line[i]), b = addNode(line[i + 1]);
			if (a === b) continue;
			const d = haversine(line[i], line[i + 1]);
			nodes.get(a).edges.push({ to: b, d });
			nodes.get(b).edges.push({ to: a, d });
		}
	});

	// keep only the largest connected network so every snapped place can reach every other
	const comp = new Map();
	const sizes = [];
	for (const start of nodes.keys()) {
		if (comp.has(start)) continue;
		const id = sizes.length;
		let size = 0;
		const stack = [start];
		comp.set(start, id);
		while (stack.length) {
			const k = stack.pop(); size++;
			nodes.get(k).edges.forEach(e => { if (!comp.has(e.to)) { comp.set(e.to, id); stack.push(e.to); } });
		}
		sizes.push(size);
	}
	if (!sizes.length) { graph = null; return; }
	const main = sizes.indexOf(Math.max(...sizes));
	const segs = [];
	for (const [k, n] of nodes) {
		if (comp.get(k) !== main) { nodes.delete(k); continue; }
		n.edges.forEach(e => { if (k < e.to) segs.push({ a: k, b: e.to }); });
	}
	graph = { nodes, segs };
}

// ---------- routing ----------
// Nearest point on any path segment to p (planar approximation, fine at campus scale).
function snap(p) {
	let best = null;
	const k = Math.cos(p.lat * Math.PI / 180);
	graph.segs.forEach(({ a, b }) => {
		const A = graph.nodes.get(a), B = graph.nodes.get(b);
		const ax = (A.lon - p.lon) * 111320 * k, ay = (A.lat - p.lat) * 110574;
		const bx = (B.lon - p.lon) * 111320 * k, by = (B.lat - p.lat) * 110574;
		const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
		const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
		const dist = Math.hypot(ax + t * dx, ay + t * dy);
		if (!best || dist < best.dist) {
			best = { dist, a, b, lat: A.lat + t * (B.lat - A.lat), lon: A.lon + t * (B.lon - A.lon) };
		}
	});
	return best;
}

function straightRoute(from, to) {
	const a = { lat: from.latitude, lon: from.longitude }, b = { lat: to.latitude, lon: to.longitude };
	const distance = haversine(a, b);
	return {
		coords: [[a.lat, a.lon], [b.lat, b.lon]],
		distance: Math.round(distance),
		durationSeconds: Math.round(distance / WALK_SPEED),
		source: "straight"
	};
}

function pathRoute(from, to) {
	const P = { lat: from.latitude, lon: from.longitude }, Q = { lat: to.latitude, lon: to.longitude };
	const s = snap(P), t = snap(Q);
	if (!s || !t || s.dist > MAX_SNAP_M || t.dist > MAX_SNAP_M) return null;

	// temporary nodes S and T joined to the ends of the segments they sit on
	const extra = new Map(), coord = new Map();
	const link = (u, v, d) => {
		if (!extra.has(u)) extra.set(u, []);
		if (!extra.has(v)) extra.set(v, []);
		extra.get(u).push({ to: v, d }); extra.get(v).push({ to: u, d });
	};
	const pos = (k) => coord.get(k) || graph.nodes.get(k);
	coord.set("S", { lat: s.lat, lon: s.lon }); coord.set("T", { lat: t.lat, lon: t.lon });
	[["S", s], ["T", t]].forEach(([id, sp]) => {
		link(id, sp.a, haversine(sp, graph.nodes.get(sp.a)));
		link(id, sp.b, haversine(sp, graph.nodes.get(sp.b)));
	});
	if (s.a === t.a && s.b === t.b) link("S", "T", haversine(s, t));

	// Dijkstra (the network is tiny, so a linear scan is fine)
	const dist = new Map([["S", 0]]), prev = new Map(), done = new Set();
	while (true) {
		let u = null;
		for (const [k, d] of dist) if (!done.has(k) && (u === null || d < dist.get(u))) u = k;
		if (u === null || u === "T") break;
		done.add(u);
		[...(graph.nodes.get(u)?.edges || []), ...(extra.get(u) || [])].forEach(e => {
			const nd = dist.get(u) + e.d;
			if (!dist.has(e.to) || nd < dist.get(e.to)) { dist.set(e.to, nd); prev.set(e.to, u); }
		});
	}
	if (!dist.has("T")) return null;

	const keys = [];
	for (let k = "T"; k; k = prev.get(k)) keys.unshift(k);
	const pts = [P, ...keys.map(pos), Q];
	let total = 0;
	for (let i = 0; i < pts.length - 1; i++) total += haversine(pts[i], pts[i + 1]);
	return {
		coords: pts.map(p => [p.lat, p.lon]),
		distance: Math.round(total),
		durationSeconds: Math.round(total / WALK_SPEED),
		source: "paths"
	};
}

// Ask the C++ backend first (A* over the campus paths). Returns null if it is not reachable,
// so the app still works when the page is opened without the server.
async function serverRoute(from, to) {
	try {
		const q = new URLSearchParams({
			from_lat: from.latitude, from_lng: from.longitude, to_lat: to.latitude, to_lng: to.longitude
		});
		const res = await fetch(`/api/route?${q}`);
		if (!res.ok) return null;
		const d = await res.json();
		if (!d.success || !Array.isArray(d.coords)) return null;
		return { coords: d.coords, distance: d.distance, durationSeconds: d.duration_seconds, source: d.source };
	} catch (e) {
		return null;
	}
}

export async function getRoute(fromLocation, toLocation) {
	if (!fromLocation || !toLocation) throw new Error("Missing endpoints");
	return (await serverRoute(fromLocation, toLocation))
		|| (graph && pathRoute(fromLocation, toLocation))
		|| straightRoute(fromLocation, toLocation);
}

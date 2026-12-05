// CSUniMap social layer: login/register, friends, live location sharing, pings.
// MapLibre GL version. Needs the map exposed as window.csuMap (one line in js/main.js).
(function () {
    'use strict';

    const API = '/api';
    const POLL_MS = 5000;        // how often we refresh friends / locations / pings
    const SEND_MIN_MS = 5000;    // max rate of position uploads from GPS updates
    const HEARTBEAT_MS = 15000;  // re-send position while standing still (server drops it after 60 s)

    let token = localStorage.getItem('csu_token') || null;
    let me = null;

    let sharing = false, watchId = null, myPos = null, lastSent = 0;
    let pollTimer = null, heartbeatTimer = null;
    let friends = [], locations = [], pings = [];
    let targetName = null;

    const friendMarkers = new Map();
    const pingMarkers = new Map();
    let myMarker = null;
    const ui = {};

    const getMap = () => window.csuMap;
    const LINE_SRC = 'sp-target', LINE_LAYER = 'sp-target-line';

    // ---------- tiny DOM helper (text is always set as text, never HTML) ----------
    function el(tag, props, ...kids) {
        const n = document.createElement(tag);
        Object.entries(props || {}).forEach(([k, v]) => {
            if (k === 'class') n.className = v;
            else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
            else n.setAttribute(k, v);
        });
        n.append(...kids.flat().filter(k => k != null && k !== false));
        return n;
    }
    const fill = (node, items) => node.replaceChildren(...items.flat().filter(Boolean));
    const btn = (label, onclick, cls) => el('button', { type: 'button', class: cls || '', onclick }, label);

    function setMsg(text, isError) {
        if (!ui.msg) return;
        ui.msg.textContent = text || '';
        ui.msg.className = 'sp-msg' + (isError ? ' error' : '');
    }

    // ---------- API ----------
    async function api(path, method = 'GET', body) {
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = 'Bearer ' + token;
        const res = await fetch(API + path, {
            method, headers, body: body ? JSON.stringify(body) : undefined
        });
        let data = {};
        try { data = await res.json(); } catch (e) { /* non-JSON response */ }
        if (res.status === 401 && token) { logoutLocal('Session expired. Please log in again.'); }
        if (!res.ok) throw new Error(data.error || 'Request failed (' + res.status + ')');
        return data;
    }

    // ---------- panel ----------
    const panel = el('div', { id: 'social-panel' });
    const header = el('button', {
        type: 'button', class: 'sp-toggle',
        onclick: () => panel.classList.toggle('collapsed')
    }, 'Friends');
    const body = el('div', { class: 'sp-body' });
    panel.append(header, body);
    document.body.append(panel);

    // ---------- auth view ----------
    function showAuth(message) {
        stopPolling();
        clearMapLayers();
        panel.classList.remove('collapsed');
        header.textContent = 'Friends';

        const err = el('div', { class: 'sp-msg error' }, message || '');
        const u = el('input', { type: 'text', placeholder: 'Username', autocomplete: 'username', maxlength: '20' });
        const p = el('input', { type: 'password', placeholder: 'Password (8+ characters)', autocomplete: 'current-password' });

        const submit = async (path) => {
            err.textContent = '';
            token = null;
            try {
                const d = await api(path, 'POST', { username: u.value.trim(), password: p.value });
                token = d.token;
                me = d.user;
                localStorage.setItem('csu_token', token);
                showMain();
            } catch (e) {
                err.textContent = e.message;
            }
        };
        p.addEventListener('keydown', e => { if (e.key === 'Enter') submit('/login'); });

        fill(body, [
            el('h3', {}, 'Sign in to see friends on the map'),
            u, p,
            el('div', { class: 'sp-row' },
                btn('Log in', () => submit('/login')),
                btn('Register', () => submit('/register'), 'secondary')),
            err
        ]);
    }

    // ---------- main view ----------
    function showMain() {
        header.textContent = 'Friends · ' + me.username;

        ui.share = el('input', { type: 'checkbox', id: 'sp-share', onchange: e => setSharing(e.target.checked) });
        const addInput = el('input', { type: 'text', placeholder: 'Add friend by username', maxlength: '20' });
        const addFriend = async () => {
            try {
                const d = await api('/friends/request', 'POST', { username: addInput.value.trim() });
                setMsg(d.result === 'accepted' ? 'You are now friends!' : 'Request sent.');
                addInput.value = '';
                await loadFriends();
            } catch (e) { setMsg(e.message, true); }
        };
        addInput.addEventListener('keydown', e => { if (e.key === 'Enter') addFriend(); });

        ui.msg = el('div', { class: 'sp-msg' });
        ui.pings = el('div');
        ui.requests = el('div');
        ui.friends = el('div');

        fill(body, [
            el('div', { class: 'sp-row between' },
                el('label', { class: 'sp-share', for: 'sp-share' }, ui.share, ' Share my location'),
                btn('Log out', logout, 'secondary small')),
            el('div', { class: 'sp-row' }, addInput, btn('Add', addFriend)),
            ui.msg, ui.pings, ui.requests, ui.friends
        ]);

        refreshAll();
        startPolling();
    }

    // ---------- loading ----------
    async function loadFriends() { friends = (await api('/friends')).friends; renderFriends(); }
    async function loadLocations() {
        locations = (await api('/friends/locations')).locations;
        renderMarkers(); renderFriends(); updateTarget(false);
    }
    async function loadPings() { pings = (await api('/pings')).pings; renderPings(); renderPingMarkers(); }

    function refreshAll() {
        return Promise.all([loadFriends(), loadLocations(), loadPings()]).catch(() => { });
    }
    function startPolling() { stopPolling(); pollTimer = setInterval(refreshAll, POLL_MS); }
    function stopPolling() { clearInterval(pollTimer); pollTimer = null; }

    // ---------- friends list ----------
    async function act(path, username) {
        try { await api(path, 'POST', { username }); await loadFriends(); }
        catch (e) { setMsg(e.message, true); }
    }

    function renderFriends() {
        if (!ui.friends) return;
        const online = new Set(locations.map(l => l.username));
        const incoming = friends.filter(f => f.relation === 'incoming');
        const outgoing = friends.filter(f => f.relation === 'outgoing');
        const accepted = friends.filter(f => f.relation === 'friend');

        fill(ui.requests, [
            incoming.length ? el('h4', {}, 'Friend requests') : null,
            incoming.map(f => el('div', { class: 'sp-item' },
                el('span', { class: 'name' }, f.username),
                btn('Accept', () => act('/friends/accept', f.username), 'small'),
                btn('Decline', () => act('/friends/remove', f.username), 'secondary small'))),
            outgoing.length ? el('h4', {}, 'Sent requests') : null,
            outgoing.map(f => el('div', { class: 'sp-item muted' },
                el('span', { class: 'name' }, f.username),
                btn('Cancel', () => act('/friends/remove', f.username), 'secondary small')))
        ]);

        fill(ui.friends, [
            el('h4', {}, 'Friends'),
            accepted.length ? null : el('div', { class: 'sp-empty' }, 'No friends yet.'),
            accepted.map(f => {
                const isOn = online.has(f.username);
                const isTarget = targetName === f.username;
                return el('div', { class: 'sp-item' + (isTarget ? ' targeted' : '') },
                    el('span', { class: 'dot ' + (isOn ? 'on' : 'off'), title: isOn ? 'Sharing location' : 'Not sharing' }),
                    el('span', { class: 'name' }, f.username),
                    isOn ? btn(isTarget ? 'Stop' : 'Point', () => pointAt(f.username), 'small') : null,
                    btn('Ping', () => sendPing(f.username), 'secondary small'),
                    btn('✕', () => { if (confirm('Remove ' + f.username + '?')) act('/friends/remove', f.username); }, 'secondary small'));
            })
        ]);
    }

    // ---------- map markers (MapLibre) ----------
    function pinElement(letter, cls, label) {
        const wrap = document.createElement('div');
        wrap.className = 'sp-marker';
        const pin = document.createElement('div');
        pin.className = cls;
        pin.textContent = letter;
        wrap.append(pin);
        if (label) {
            const t = document.createElement('span');
            t.className = 'sp-label';
            t.textContent = label;           // text only, never HTML
            wrap.append(t);
        }
        return wrap;
    }

    function renderMarkers() {
        const map = getMap();
        if (!map) return;
        const seen = new Set();

        locations.forEach(l => {
            seen.add(l.username);
            let m = friendMarkers.get(l.username);
            if (!m) {
                m = new maplibregl.Marker({ element: pinElement(l.username[0].toUpperCase(), 'friend-pin', l.username) })
                    .setLngLat([l.lng, l.lat]).addTo(map);
                friendMarkers.set(l.username, m);
            } else {
                m.setLngLat([l.lng, l.lat]);
            }
        });
        friendMarkers.forEach((m, name) => {
            if (!seen.has(name)) { m.remove(); friendMarkers.delete(name); }
        });
    }

    // ---------- "Point to friend" (dashed line from you to them) ----------
    function pointAt(username) {
        targetName = targetName === username ? null : username;
        updateTarget(true);
        renderFriends();
    }

    function setLine(coords) {
        const map = getMap();
        const draw = () => {
            const data = { type: 'Feature', geometry: { type: 'LineString', coordinates: coords || [] } };
            if (!map.getSource(LINE_SRC)) {
                map.addSource(LINE_SRC, { type: 'geojson', data });
                map.addLayer({
                    id: LINE_LAYER, type: 'line', source: LINE_SRC,
                    paint: { 'line-color': '#b08d57', 'line-width': 3, 'line-dasharray': [2, 2] }
                });
            } else {
                map.getSource(LINE_SRC).setData(data);
            }
        };
        if (map.isStyleLoaded()) draw(); else map.once('load', draw);
    }

    function updateTarget(fly) {
        const map = getMap();
        if (!map) return;
        if (!targetName) { setLine(null); return; }

        const loc = locations.find(l => l.username === targetName);
        if (!loc) {
            setMsg(targetName + ' stopped sharing.', true);
            targetName = null;
            setLine(null);
            renderFriends();
            return;
        }
        const dest = [loc.lng, loc.lat];
        setLine(myPos ? [[myPos.lng, myPos.lat], dest] : null);
        if (fly) map.flyTo({ center: dest, zoom: Math.max(map.getZoom(), 18) });
    }

    // ---------- pings (temporary meet-up points) ----------
    async function sendPing(username) {
        const map = getMap();
        const c = map.getCenter();
        const pos = myPos ? { lat: myPos.lat, lng: myPos.lng } : { lat: c.lat, lng: c.lng };
        const label = window.prompt('Meet-up label for ' + username + ' (uses your location, or the map centre if you are not sharing):', 'Meet here');
        if (label === null) return;
        try {
            await api('/pings', 'POST', { username, lat: pos.lat, lng: pos.lng, label: label.trim().slice(0, 60) });
            setMsg('Ping sent to ' + username + '.');
        } catch (e) { setMsg(e.message, true); }
    }

    function goToPing(p) {
        const map = getMap();
        // Reuse your existing waypoint feature if you define window.csuSetWaypoint({lat, lng}, label)
        if (typeof window.csuSetWaypoint === 'function') window.csuSetWaypoint({ lat: p.lat, lng: p.lng }, p.from + ': ' + p.label);
        map.flyTo({ center: [p.lng, p.lat], zoom: Math.max(map.getZoom(), 18) });
    }

    async function dismissPing(p) {
        try { await api('/pings/dismiss', 'POST', { id: p.id }); await loadPings(); }
        catch (e) { setMsg(e.message, true); }
    }

    function renderPings() {
        if (!ui.pings) return;
        fill(ui.pings, [
            pings.length ? el('h4', {}, 'Meet-up pings') : null,
            pings.map(p => el('div', { class: 'sp-item ping' },
                el('span', { class: 'name' }, p.from + ': ' + p.label),
                btn('Go', () => goToPing(p), 'small'),
                btn('✕', () => dismissPing(p), 'secondary small')))
        ]);
    }

    function renderPingMarkers() {
        const map = getMap();
        if (!map) return;
        const seen = new Set();
        pings.forEach(p => {
            seen.add(p.id);
            if (pingMarkers.has(p.id)) return;
            const m = new maplibregl.Marker({ element: pinElement('\u{1F4CD}', 'ping-pin', p.from + ': ' + p.label) })
                .setLngLat([p.lng, p.lat]).addTo(map);
            pingMarkers.set(p.id, m);
        });
        pingMarkers.forEach((m, id) => {
            if (!seen.has(id)) { m.remove(); pingMarkers.delete(id); }
        });
    }

    // ---------- sharing my location ----------
    function setSharing(on) {
        if (!on) { stopSharing(true); return; }
        if (!navigator.geolocation) {
            setMsg('This browser has no geolocation.', true);
            ui.share.checked = false;
            return;
        }
        sharing = true;
        watchId = navigator.geolocation.watchPosition(onPos, onPosError,
            { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
        heartbeatTimer = setInterval(() => { if (myPos) sendPosition(); }, HEARTBEAT_MS);
    }

    function stopSharing(notifyServer) {
        sharing = false;
        if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
        clearInterval(heartbeatTimer);
        if (myMarker) myMarker.remove();
        myMarker = null;
        myPos = null;
        if (notifyServer && token) api('/location', 'DELETE').catch(() => { });
    }

    function onPos(p) {
        myPos = { lat: p.coords.latitude, lng: p.coords.longitude };
        const map = getMap();
        if (map) {
            if (!myMarker) {
                const dot = document.createElement('div');
                dot.className = 'sp-me';
                myMarker = new maplibregl.Marker({ element: dot }).setLngLat([myPos.lng, myPos.lat]).addTo(map);
            } else {
                myMarker.setLngLat([myPos.lng, myPos.lat]);
            }
        }
        if (Date.now() - lastSent >= SEND_MIN_MS) sendPosition();
    }

    function onPosError(e) {
        setMsg('Location unavailable: ' + e.message + (location.protocol === 'http:' && location.hostname !== 'localhost'
            ? ' (browsers only allow GPS on https or localhost)' : ''), true);
        if (ui.share) ui.share.checked = false;
        stopSharing(true);
    }

    function sendPosition() {
        lastSent = Date.now();
        api('/location', 'POST', myPos).catch(() => { });
    }

    // ---------- logout / cleanup ----------
    function clearMapLayers() {
        friendMarkers.forEach(m => m.remove()); friendMarkers.clear();
        pingMarkers.forEach(m => m.remove()); pingMarkers.clear();
        targetName = null;
        if (getMap()) setLine(null);
        friends = []; locations = []; pings = [];
    }

    async function logout() {
        stopSharing(false);
        try { await api('/logout', 'POST'); } catch (e) { /* already logged out */ }
        logoutLocal();
    }

    function logoutLocal(message) {
        stopSharing(false);
        token = null; me = null;
        localStorage.removeItem('csu_token');
        showAuth(message);
    }

    // ---------- start (waits until main.js has created the map) ----------
    function start() {
        if (token) api('/me').then(d => { me = d.user; showMain(); }).catch(() => showAuth());
        else showAuth();
    }
    (function waitForMap(tries) {
        if (window.csuMap) start();
        else if (tries > 100) { console.warn('social.js: window.csuMap not found; add it in main.js'); start(); }
        else setTimeout(() => waitForMap(tries + 1), 100);
    })(0);
})();

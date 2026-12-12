// CSUniMap social layer: sign-in (username/password or Google), friends, live location,
// meet-up pings, global chat, friend chats and group chats.
// Lives in a drawer opened from the "Social" button in the header (never covers the header).
// Needs the map exposed as window.csuMap (js/main.js does this).
(function () {
    'use strict';

    const API = '/api';
    const POLL_MS = 5000;        // friends / locations / pings / groups
    const CHAT_POLL_MS = 3000;   // the chat that is currently open
    const SEND_MIN_MS = 5000;    // max rate of position uploads from GPS updates
    const HEARTBEAT_MS = 15000;  // re-send position while standing still (server drops it after 60 s)

    let token = localStorage.getItem('csu_token') || null;
    let me = null;
    let config = { google_client_id: '' };

    let sharing = false, watchId = null, myPos = null, lastSent = 0;
    let pollTimer = null, chatTimer = null, heartbeatTimer = null;
    let friends = [], locations = [], pings = [], groups = [];
    let routedKey = null;
    let view = { tab: 'friends', dm: null, group: null };
    let activeChat = null;
    let creatingGroup = false;

    const friendMarkers = new Map();
    const pingMarkers = new Map();
    let myMarker = null;
    const ui = {};

    const getMap = () => window.csuMap;
    const ROUTE_SRC = 'sp-route', ROUTE_LAYER = 'sp-route-line';

    // ---------- tiny DOM helpers (text is always set as text, never HTML) ----------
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
    const btn = (label, onclick, cls, title) =>
        el('button', { type: 'button', class: cls || '', onclick, ...(title ? { title, 'aria-label': title } : {}) }, label);
    const initial = (name) => (name || '?')[0].toUpperCase();
    const avatar = (name) => el('span', { class: 'sp-avatar', 'aria-hidden': 'true' }, initial(name));
    const timeOf = (sec) => new Date(sec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const accepted = () => friends.filter(f => f.relation === 'friend');
    const isOnline = (name) => locations.some(l => l.username === name);

    let msgTimer = null;
    function setMsg(text, isError) {
        if (!ui.msg) return;
        ui.msg.textContent = text || '';
        ui.msg.className = 'sp-msg' + (text ? ' show' : '') + (isError ? ' error' : '');
        clearTimeout(msgTimer);
        if (text) msgTimer = setTimeout(() => setMsg(''), 6000);
    }

    // ---------- API ----------
    async function api(path, method = 'GET', body) {
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = 'Bearer ' + token;
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 20000);
        let res;
        try {
            res = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctl.signal });
        } catch (e) {
            throw new Error(e.name === 'AbortError'
                ? 'The server took too long to answer. Is it still running?'
                : 'Cannot reach the server. Is it still running?');
        } finally { clearTimeout(timer); }
        let data = {};
        try { data = await res.json(); } catch (e) { /* non-JSON response */ }
        if (res.status === 401 && token) logoutLocal('Session expired. Please sign in again.');
        if (!res.ok) throw new Error(data.error || 'Request failed (' + res.status + ')');
        return data;
    }

    // ---------- shell: header button + drawer ----------
    const socialBtn = el('button', { type: 'button', id: 'socialBtn', class: 'social-btn', 'aria-expanded': 'false', 'aria-controls': 'sp-drawer' },
        el('span', { class: 'social-ico', 'aria-hidden': 'true' }, '\u{1F465}'),
        el('span', { class: 'social-label' }, 'Social'),
        el('span', { class: 'sp-badge hidden', id: 'spBadge' }));
    const header = document.querySelector('.site-header');
    const menuToggle = document.getElementById('mobileMenuToggle');
    if (header) header.insertBefore(socialBtn, menuToggle || null); else document.body.append(socialBtn);

    ui.badge = socialBtn.querySelector('#spBadge');
    ui.title = el('div', { class: 'sp-title' }, 'Social');
    ui.tabs = el('div', { class: 'sp-tabs', role: 'tablist' });
    ui.content = el('div', { class: 'sp-content' });
    ui.msg = el('div', { class: 'sp-msg', role: 'status', 'aria-live': 'polite' });

    const drawer = el('aside', { id: 'sp-drawer', class: 'sp-drawer hidden', 'aria-label': 'Social' },
        el('div', { class: 'sp-head' }, ui.title, btn('\u2715', closeDrawer, 'sp-close', 'Close')),
        ui.tabs, ui.content, ui.msg);
    (document.querySelector('.map-wrapper') || document.body).append(drawer);

    function openDrawer() {
        drawer.classList.remove('hidden');
        socialBtn.setAttribute('aria-expanded', 'true');
        socialBtn.classList.add('active');
        render();
    }
    function closeDrawer() {
        drawer.classList.add('hidden');
        socialBtn.setAttribute('aria-expanded', 'false');
        socialBtn.classList.remove('active');
        stopChat();
    }
    socialBtn.addEventListener('click', () => (drawer.classList.contains('hidden') ? openDrawer() : closeDrawer()));
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && !drawer.classList.contains('hidden')) closeDrawer(); });

    function updateBadge() {
        const n = friends.filter(f => f.relation === 'incoming').length + pings.length;
        ui.badge.textContent = n > 9 ? '9+' : String(n);
        ui.badge.classList.toggle('hidden', n === 0 || !me);
    }

    // ---------- tabs ----------
    const TABS = [
        { id: 'friends', label: 'Friends', icon: '\u{1F464}' },
        { id: 'global', label: 'Global', icon: '\u{1F310}' },
        { id: 'dm', label: 'Friend chat', icon: '\u{1F4AC}' },
        { id: 'groups', label: 'Groups', icon: '\u{1F465}' }
    ];

    function setTab(tab) {
        view = { tab, dm: null, group: null };
        creatingGroup = false;
        render();
    }

    function renderTabs() {
        fill(ui.tabs, TABS.map(t => el('button', {
            type: 'button', role: 'tab', class: 'sp-tab' + (view.tab === t.id ? ' active' : ''),
            'aria-selected': String(view.tab === t.id), onclick: () => setTab(t.id)
        }, el('span', { class: 'ti', 'aria-hidden': 'true' }, t.icon), el('span', {}, t.label))));
    }

    function render() {
        if (drawer.classList.contains('hidden')) return;
        stopChat();
        if (!me) { ui.tabs.classList.add('hidden'); ui.title.textContent = 'Social'; return showAuth(); }
        ui.tabs.classList.remove('hidden');
        ui.title.textContent = me.username;
        renderTabs();
        if (view.tab === 'friends') showFriends();
        else if (view.tab === 'global') showGlobal();
        else if (view.tab === 'dm') showDmTab();
        else showGroupsTab();
    }

    // ---------- Google sign-in ----------
    function loadGoogleScript() {
        return new Promise((resolve, reject) => {
            if (window.google && window.google.accounts && window.google.accounts.id) return resolve();
            const s = document.createElement('script');
            s.src = 'https://accounts.google.com/gsi/client';
            s.async = true;
            s.onload = () => resolve();
            s.onerror = () => reject(new Error('Could not load Google sign-in (check your connection).'));
            document.head.append(s);
        });
    }

    async function mountGoogleButton(holder, onError) {
        try {
            await loadGoogleScript();
            google.accounts.id.initialize({
                client_id: config.google_client_id,
                callback: async (resp) => {
                    try { onLogin(await api('/login/google', 'POST', { credential: resp.credential })); }
                    catch (e) { onError(e.message); }
                }
            });
            google.accounts.id.renderButton(holder, { theme: 'outline', size: 'large', shape: 'pill', text: 'continue_with', width: 280 });
        } catch (e) { onError(e.message); }
    }

    function onLogin(d) {
        token = d.token;
        me = d.user;
        localStorage.setItem('csu_token', token);
        view = { tab: 'friends', dm: null, group: null };
        window.csuSendPlace = sendPlace;
        try {
            render();
            refreshAll();
            startPolling();
        } catch (e) {
            console.error(e);
            setMsg('Signed in, but part of the screen failed to load: ' + e.message, true);
        }
    }

    // ---------- sign-in view ----------
    function showAuth(message) {
        stopPolling();
        clearMapLayers();
        // Errors are shown at the TOP of the card so the phone keyboard never hides them.
        const err = el('div', { class: 'sp-note error', role: 'alert' }, message || '');
        const u = el('input', { type: 'text', placeholder: 'Username', autocomplete: 'username', maxlength: '20', autocapitalize: 'none' });
        const p = el('input', { type: 'password', placeholder: 'Password (8+ characters)', autocomplete: 'current-password' });
        let logBtn, regBtn;

        const showError = (text) => { err.textContent = text; err.scrollIntoView({ block: 'nearest' }); };
        const setBusy = (on, active, text) => {
            [logBtn, regBtn].forEach(x => { x.disabled = on; });
            if (on) active.textContent = text;
            else { logBtn.textContent = 'Log in'; regBtn.textContent = 'Create account'; }
        };

        const submit = async (path) => {
            const name = u.value.trim();
            if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) return showError('Username must be 3-20 characters: letters, numbers or underscore.');
            if (path === '/register' && p.value.length < 8) return showError('Password must be at least 8 characters.');
            if (!p.value) return showError('Enter your password.');
            showError('');
            token = null;
            setBusy(true, path === '/login' ? logBtn : regBtn, path === '/login' ? 'Logging in...' : 'Creating...');
            try { onLogin(await api(path, 'POST', { username: name, password: p.value })); }
            catch (e) { showError(e.message); setBusy(false); }
        };
        p.addEventListener('keydown', e => { if (e.key === 'Enter') submit('/login'); });

        logBtn = btn('Log in', () => submit('/login'), 'primary');
        regBtn = btn('Create account', () => submit('/register'), 'ghost');

        const googleHolder = el('div', { class: 'sp-google' });
        const googleBlock = config.google_client_id
            ? [googleHolder, el('div', { class: 'sp-or' }, el('span', {}, 'or use a username'))]
            : [];

        fill(ui.content, [
            el('div', { class: 'sp-card sp-auth' },
                el('h3', {}, 'Join the campus community'),
                el('p', { class: 'sp-sub' }, 'Sign in to add friends, share meet-up points and chat.'),
                err,
                googleBlock,
                u, p,
                el('div', { class: 'sp-row' }, logBtn, regBtn))
        ]);
        if (config.google_client_id) mountGoogleButton(googleHolder, showError);
    }

    // ---------- loading ----------
    async function loadFriends() { friends = (await api('/friends')).friends; renderFriendLists(); updateBadge(); }
    async function loadLocations() { locations = (await api('/friends/locations')).locations; renderMarkers(); renderFriendLists(); }
    async function loadPings() { pings = (await api('/pings')).pings; renderFriendLists(); renderPingMarkers(); updateBadge(); }
    async function loadGroups() { groups = (await api('/groups')).groups; renderGroupList(); }

    function refreshAll() {
        return Promise.all([loadFriends(), loadLocations(), loadPings(), loadGroups()]).catch(() => { });
    }
    function startPolling() { stopPolling(); pollTimer = setInterval(refreshAll, POLL_MS); }
    function stopPolling() { clearInterval(pollTimer); pollTimer = null; }

    // ---------- chat pane (used by global, friend and group chats) ----------
    // opts: { path(sinceId) -> API path, send(text) -> Promise, showNames, empty }
    function chatPane(opts) {
        const msgs = [];
        let last = 0, busy = false;
        const log = el('div', { class: 'sp-log', 'aria-live': 'polite' });
        const input = el('input', { type: 'text', placeholder: 'Type a message...', maxlength: '300', 'aria-label': 'Message' });

        function draw() {
            const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
            fill(log, msgs.length ? msgs.map(m => {
                const mine = me && m.from === me.username;
                return el('div', { class: 'sp-bubble-row' + (mine ? ' mine' : '') },
                    el('div', { class: 'sp-bubble' },
                        (!mine && opts.showNames) ? el('div', { class: 'who' }, m.from) : null,
                        el('div', { class: 'txt' }, m.text),
                        el('div', { class: 'time' }, timeOf(m.sent_at))));
            }) : [el('div', { class: 'sp-empty' }, opts.empty || 'No messages yet. Say hi!')]);
            if (atBottom || msgs.length <= 1) log.scrollTop = log.scrollHeight;
        }

        async function poll() {
            if (busy) return;
            busy = true;
            try {
                const d = await api(opts.path(last));
                if (d.messages.length) {
                    msgs.push(...d.messages);
                    last = d.messages[d.messages.length - 1].id;
                    draw();
                }
            } catch (e) { /* shown elsewhere; keep polling */ }
            busy = false;
        }

        async function send() {
            const text = input.value.trim();
            if (!text) return;
            try { await opts.send(text); input.value = ''; await poll(); input.focus(); }
            catch (e) { setMsg(e.message, true); }
        }
        input.addEventListener('keydown', e => { if (e.key === 'Enter') send(); });

        draw();
        const node = el('div', { class: 'sp-chat' }, log,
            el('div', { class: 'sp-compose' }, input, btn('Send', send, 'primary small')));
        return { node, poll };
    }

    function startChat(pane) {
        stopChat();
        activeChat = pane;
        pane.poll();
        chatTimer = setInterval(() => pane.poll(), CHAT_POLL_MS);
    }
    function stopChat() { clearInterval(chatTimer); chatTimer = null; activeChat = null; }

    const backBar = (label, onBack, extra) =>
        el('div', { class: 'sp-backbar' }, btn('\u2190', onBack, 'ghost small', 'Back'), el('div', { class: 'sp-backtitle' }, label), extra || null);

    // ---------- Global tab ----------
    function showGlobal() {
        const pane = chatPane({
            path: (since) => '/chat/global?since=' + since,
            send: (text) => api('/chat/global', 'POST', { text }),
            showNames: true,
            empty: 'No one has spoken yet. Say hi to the campus!'
        });
        fill(ui.content, [
            el('div', { class: 'sp-note' }, 'Public: everyone signed in can read this. Keep personal details private.'),
            pane.node
        ]);
        startChat(pane);
    }

    // ---------- Friend chat tab ----------
    function showDmTab() {
        if (!view.dm) {
            ui.dmList = el('div', { class: 'sp-list' });
            fill(ui.content, [ui.dmList]);
            renderDmList();
            return;
        }
        const name = view.dm;
        const pane = chatPane({
            path: (since) => '/chat/dm?with=' + encodeURIComponent(name) + '&since=' + since,
            send: (text) => api('/chat/dm', 'POST', { username: name, text }),
            showNames: false,
            empty: 'Start the conversation with ' + name + '.'
        });
        fill(ui.content, [backBar(name, () => { view.dm = null; render(); }), pane.node]);
        startChat(pane);
    }

    function renderDmList() {
        if (!ui.dmList || view.tab !== 'dm' || view.dm) return;
        const list = accepted();
        fill(ui.dmList, list.length ? list.map(f =>
            el('button', { type: 'button', class: 'sp-row-btn', onclick: () => { view.dm = f.username; render(); } },
                avatar(f.username), el('span', { class: 'name' }, f.username),
                el('span', { class: 'dot ' + (isOnline(f.username) ? 'on' : 'off') }), el('span', { class: 'chev' }, '\u203A')))
            : [el('div', { class: 'sp-empty' }, 'No friends yet. Add friends in the Friends tab to chat privately.')]);
    }

    // ---------- Groups tab ----------
    function showGroupsTab() {
        if (view.group) return showGroupChat();
        ui.groupList = el('div', { class: 'sp-list' });
        ui.groupForm = el('div');
        fill(ui.content, [
            el('div', { class: 'sp-row between' },
                el('h4', { class: 'sp-h' }, 'Your groups'),
                btn(creatingGroup ? 'Cancel' : '+ New group', () => { creatingGroup = !creatingGroup; showGroupsTab(); }, creatingGroup ? 'ghost small' : 'primary small')),
            ui.groupForm, ui.groupList
        ]);
        if (creatingGroup) buildGroupForm();
        renderGroupList();
    }

    function buildGroupForm() {
        const name = el('input', { type: 'text', placeholder: 'Group name', maxlength: '30' });
        const picks = new Set();
        const people = accepted();
        const create = async () => {
            try {
                await api('/groups', 'POST', { name: name.value.trim(), members: [...picks] });
                creatingGroup = false;
                await loadGroups();
                showGroupsTab();
                setMsg('Group created.');
            } catch (e) { setMsg(e.message, true); }
        };
        fill(ui.groupForm, [el('div', { class: 'sp-card' },
            name,
            el('div', { class: 'sp-sub' }, people.length ? 'Pick friends to add:' : 'Add some friends first, then create a group.'),
            el('div', { class: 'sp-checks' }, people.map(f =>
                el('label', { class: 'sp-check' },
                    el('input', { type: 'checkbox', onchange: e => { if (e.target.checked) picks.add(f.username); else picks.delete(f.username); } }),
                    ' ' + f.username))),
            btn('Create group', create, 'primary'))]);
    }

    function renderGroupList() {
        if (!ui.groupList || view.tab !== 'groups' || view.group) return;
        fill(ui.groupList, groups.length ? groups.map(g =>
            el('button', { type: 'button', class: 'sp-row-btn', onclick: () => { view.group = g.id; render(); } },
                avatar(g.name), el('span', { class: 'name' }, g.name),
                el('span', { class: 'sub' }, g.members.length + ' members'), el('span', { class: 'chev' }, '\u203A')))
            : [el('div', { class: 'sp-empty' }, 'No groups yet. Create one to chat with several friends at once.')]);
    }

    function showGroupChat() {
        const g = groups.find(x => x.id === view.group);
        if (!g) { view.group = null; return showGroupsTab(); }

        const addable = accepted().filter(f => !g.members.includes(f.username));
        const pick = el('select', { 'aria-label': 'Add a friend' }, el('option', { value: '' }, 'Add a friend...'),
            addable.map(f => el('option', { value: f.username }, f.username)));
        pick.addEventListener('change', async () => {
            if (!pick.value) return;
            try { await api('/groups/add', 'POST', { group_id: g.id, username: pick.value }); await loadGroups(); showGroupChat(); setMsg('Added.'); }
            catch (e) { setMsg(e.message, true); }
        });
        const leave = async () => {
            if (!confirm('Leave "' + g.name + '"?')) return;
            try { await api('/groups/leave', 'POST', { group_id: g.id }); view.group = null; await loadGroups(); render(); }
            catch (e) { setMsg(e.message, true); }
        };
        const pane = chatPane({
            path: (since) => '/groups/messages?group_id=' + g.id + '&since=' + since,
            send: (text) => api('/groups/messages', 'POST', { group_id: g.id, text }),
            showNames: true,
            empty: 'No messages yet. Say hi to the group!'
        });
        fill(ui.content, [
            backBar(g.name, () => { view.group = null; render(); }, btn('Leave', leave, 'ghost small')),
            el('div', { class: 'sp-members' }, g.members.join(', ')),
            addable.length ? pick : null,
            pane.node
        ]);
        startChat(pane);
    }

    // ---------- Friends tab ----------
    function showFriends() {
        const share = el('input', { type: 'checkbox', id: 'sp-share', onchange: e => setSharing(e.target.checked) });
        share.checked = sharing;
        ui.share = share;
        const add = el('input', { type: 'text', placeholder: 'Add a friend by username', maxlength: '20' });
        const addFriend = async () => {
            try {
                const d = await api('/friends/request', 'POST', { username: add.value.trim() });
                setMsg(d.result === 'accepted' ? 'You are now friends!' : 'Request sent.');
                add.value = '';
                await loadFriends();
            } catch (e) { setMsg(e.message, true); }
        };
        add.addEventListener('keydown', e => { if (e.key === 'Enter') addFriend(); });

        ui.pings = el('div'); ui.requests = el('div'); ui.friendList = el('div');
        ui.account = el('div', { class: 'sp-card sp-account' });
        fill(ui.content, [
            ui.account,
            el('label', { class: 'sp-card sp-share', for: 'sp-share' },
                el('div', {}, el('div', { class: 'sp-strong' }, 'Share my location'),
                    el('div', { class: 'sp-sub' }, 'Friends see you on the map. Switch off any time.')),
                el('span', { class: 'sp-switch' }, share, el('span', { class: 'knob' }))),
            el('div', { class: 'sp-row' }, add, btn('Add', addFriend, 'primary')),
            ui.pings, ui.requests, ui.friendList,
            btn('Log out', logout, 'ghost sp-logout')
        ]);
        renderFriendLists();
    }

    async function friendAct(path, username) {
        try { await api(path, 'POST', { username }); await loadFriends(); }
        catch (e) { setMsg(e.message, true); }
    }

    function renderFriendLists() {
        renderDmList();
        if (!ui.friendList || view.tab !== 'friends') return;
        const incoming = friends.filter(f => f.relation === 'incoming');
        const outgoing = friends.filter(f => f.relation === 'outgoing');
        const list = accepted();
        const onlineList = list.filter(f => isOnline(f.username));
        const offlineList = list.filter(f => !isOnline(f.username));

        if (ui.account && me) {
            const stat = (n, label) => el('div', { class: 'sp-stat' }, el('b', {}, String(n)), el('span', {}, label));
            fill(ui.account, [
                el('div', { class: 'sp-acct-top' },
                    el('span', { class: 'sp-avatar big', 'aria-hidden': 'true' }, initial(me.username)),
                    el('div', {}, el('div', { class: 'sp-acct-name' }, me.username),
                        el('div', { class: 'sp-sub' }, sharing ? 'Sharing your location' : 'Location sharing is off'))),
                el('div', { class: 'sp-stats' },
                    stat(list.length, 'Friends'), stat(onlineList.length, 'Online now'),
                    stat(incoming.length, 'Requests'), stat(groups.length, 'Groups'))
            ]);
        }

        fill(ui.pings, [
            pings.length ? el('h4', { class: 'sp-h' }, 'Meet-up points') : null,
            pings.map(p => el('div', { class: 'sp-item ping' },
                el('span', { class: 'sp-pin', 'aria-hidden': 'true' }, '\u{1F4CD}'),
                el('span', { class: 'name' }, el('b', {}, p.label), el('span', { class: 'sub' }, 'from ' + p.from)),
                btn(routedKey === 'p:' + p.id ? 'Clear' : 'Route', () => routeTo('p:' + p.id, p.lat, p.lng, p.label), 'primary small'),
                btn('Show', () => goToPing(p), 'ghost small'),
                btn('\u2715', () => dismissPing(p), 'ghost small', 'Dismiss')))
        ]);

        fill(ui.requests, [
            incoming.length ? el('h4', { class: 'sp-h' }, 'Friend requests') : null,
            incoming.map(f => el('div', { class: 'sp-item' }, avatar(f.username),
                el('span', { class: 'name' }, f.username),
                btn('Accept', () => friendAct('/friends/accept', f.username), 'primary small'),
                btn('Decline', () => friendAct('/friends/remove', f.username), 'ghost small'))),
            outgoing.length ? el('h4', { class: 'sp-h' }, 'Sent requests') : null,
            outgoing.map(f => el('div', { class: 'sp-item muted' }, avatar(f.username),
                el('span', { class: 'name' }, f.username),
                btn('Cancel', () => friendAct('/friends/remove', f.username), 'ghost small')))
        ]);

        const friendRow = (f) => {
            const on = isOnline(f.username);
            const loc = locations.find(x => x.username === f.username);
            return el('div', { class: 'sp-item' },
                avatar(f.username),
                el('span', { class: 'name' }, f.username,
                    el('span', { class: 'sub' }, on ? 'Sharing location' : 'Not sharing')),
                el('span', { class: 'dot ' + (on ? 'on' : 'off'), title: on ? 'Online' : 'Offline' }),
                on ? btn(routedKey === 'f:' + f.username ? 'Clear' : 'Route', () => routeTo('f:' + f.username, loc.lat, loc.lng, f.username), 'primary small') : null,
                btn('Chat', () => { view = { tab: 'dm', dm: f.username, group: null }; render(); }, 'ghost small'),
                btn('Meet', () => sendPing(f.username), 'ghost small', 'Send a meet-up point'),
                btn('\u2715', () => { if (confirm('Remove ' + f.username + ' from your friends?')) friendAct('/friends/remove', f.username); }, 'ghost small', 'Remove friend'));
        };

        fill(ui.friendList, [
            list.length ? null : [el('h4', { class: 'sp-h' }, 'Friends'),
                el('div', { class: 'sp-empty' }, 'No friends yet. Add someone by username above.')],
            onlineList.length ? el('h4', { class: 'sp-h' }, 'Online now (' + onlineList.length + ')') : null,
            onlineList.map(friendRow),
            offlineList.length ? el('h4', { class: 'sp-h' }, 'Offline (' + offlineList.length + ')') : null,
            offlineList.map(friendRow)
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
                m = new maplibregl.Marker({ element: pinElement(initial(l.username), 'friend-pin', l.username) })
                    .setLngLat([l.lng, l.lat]).addTo(map);
                friendMarkers.set(l.username, m);
            } else {
                m.setLngLat([l.lng, l.lat]);
            }
        });
        friendMarkers.forEach((m, name) => { if (!seen.has(name)) { m.remove(); friendMarkers.delete(name); } });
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
        pingMarkers.forEach((m, id) => { if (!seen.has(id)) { m.remove(); pingMarkers.delete(id); } });
    }

    // ---------- walking route (computed by the C++ backend) ----------
    function setRouteLine(coords) {
        const map = getMap();
        if (!map) return;
        const draw = () => {
            const data = { type: 'Feature', geometry: { type: 'LineString', coordinates: coords || [] } };
            if (!map.getSource(ROUTE_SRC)) {
                map.addSource(ROUTE_SRC, { type: 'geojson', data });
                map.addLayer({ id: ROUTE_LAYER, type: 'line', source: ROUTE_SRC,
                    layout: { 'line-cap': 'round', 'line-join': 'round' },
                    paint: { 'line-color': '#0b4f8a', 'line-width': 5, 'line-opacity': 0.9 } });
            } else {
                map.getSource(ROUTE_SRC).setData(data);
            }
        };
        if (map.isStyleLoaded()) draw(); else map.once('load', draw);
    }

    async function routeTo(key, lat, lng, label) {
        if (routedKey === key) { routedKey = null; setRouteLine(null); setMsg(''); renderFriendLists(); return; }
        if (!myPos) { setMsg('Turn on "Share my location" first, so we know where you are.', true); return; }
        try {
            const q = new URLSearchParams({ from_lat: myPos.lat, from_lng: myPos.lng, to_lat: lat, to_lng: lng });
            const d = await api('/route?' + q);
            const coords = d.coords.map(c => [c[1], c[0]]);
            routedKey = key;
            setRouteLine(coords);
            const mins = Math.max(1, Math.round(d.duration_seconds / 60));
            setMsg(label + ': ' + d.distance + ' m, about ' + mins + ' min walk' +
                (d.source === 'straight' ? ' (straight line, no path nearby)' : '') + '.');
            const b = coords.reduce((bb, c) => bb.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));
            getMap().fitBounds(b, { padding: 80, maxZoom: 19, duration: 800 });
            renderFriendLists();
            if (window.matchMedia('(max-width: 600px)').matches) closeDrawer();   // let the phone user see the map
        } catch (e) { setMsg(e.message, true); }
    }

    // ---------- pings (temporary meet-up points) ----------
    async function sendPing(username) {
        const c = getMap().getCenter();
        const pos = myPos ? { lat: myPos.lat, lng: myPos.lng } : { lat: c.lat, lng: c.lng };
        const label = window.prompt('Meet-up label for ' + username + ' (uses your location, or the map centre if you are not sharing):', 'Meet here');
        if (label === null) return;
        try {
            await api('/pings', 'POST', { username, lat: pos.lat, lng: pos.lng, label: label.trim().slice(0, 60) });
            setMsg('Meet-up point sent to ' + username + '.');
        } catch (e) { setMsg(e.message, true); }
    }

    // Send a campus building (from the location details screen) to a friend.
    async function sendPlace(loc) {
        if (!me) { alert('Sign in from the Social button to send places to friends.'); return; }
        const names = accepted().map(f => f.username);
        if (!names.length) { alert('Add a friend first (Social > Friends).'); return; }
        const name = window.prompt('Send "' + loc.name + '" to which friend?\n' + names.join(', '), names[0]);
        if (!name) return;
        try {
            await api('/pings', 'POST', { username: name.trim(), lat: loc.latitude, lng: loc.longitude, label: loc.name.slice(0, 60) });
            alert('Sent ' + loc.name + ' to ' + name.trim() + '.');
        } catch (e) { alert(e.message); }
    }
    window.csuSendPlace = sendPlace;   // main.js shows "Send to Friend" and calls this

    function goToPing(p) {
        getMap().flyTo({ center: [p.lng, p.lat], zoom: Math.max(getMap().getZoom(), 18) });
        if (window.matchMedia('(max-width: 600px)').matches) closeDrawer();
    }

    async function dismissPing(p) {
        try {
            await api('/pings/dismiss', 'POST', { id: p.id });
            if (routedKey === 'p:' + p.id) { routedKey = null; setRouteLine(null); }
            await loadPings();
        } catch (e) { setMsg(e.message, true); }
    }

    // ---------- sharing my location ----------
    function setSharing(on) {
        if (!on) { stopSharing(true); return; }
        if (!navigator.geolocation) { setMsg('This browser has no geolocation.', true); ui.share.checked = false; return; }
        sharing = true;
        renderFriendLists();
        watchId = navigator.geolocation.watchPosition(onPos, onPosError,
            { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
        heartbeatTimer = setInterval(() => { if (myPos) sendPosition(); }, HEARTBEAT_MS);
    }

    function stopSharing(notifyServer) {
        sharing = false;
        if (me) renderFriendLists();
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

    function sendPosition() { lastSent = Date.now(); api('/location', 'POST', myPos).catch(() => { }); }

    // ---------- logout / cleanup ----------
    function clearMapLayers() {
        friendMarkers.forEach(m => m.remove()); friendMarkers.clear();
        pingMarkers.forEach(m => m.remove()); pingMarkers.clear();
        routedKey = null;
        if (getMap()) setRouteLine(null);
        friends = []; locations = []; pings = []; groups = [];
        updateBadge();
    }

    async function logout() {
        stopSharing(false);
        try { await api('/logout', 'POST'); } catch (e) { /* already logged out */ }
        logoutLocal();
    }

    function logoutLocal(message) {
        stopSharing(false);
        stopChat();
        token = null; me = null;
        localStorage.removeItem('csu_token');
        view = { tab: 'friends', dm: null, group: null };
        stopPolling();
        clearMapLayers();
        if (!drawer.classList.contains('hidden')) { ui.tabs.classList.add('hidden'); showAuth(message); }
    }

    // ---------- start (waits until main.js has created the map) ----------
    async function start() {
        try { config = await api('/config'); } catch (e) { /* server without /api/config: no Google button */ }
        if (!token) return;
        try { me = (await api('/me')).user; refreshAll(); startPolling(); updateBadge(); }
        catch (e) { /* api() already cleared a bad token */ }
    }
    (function waitForMap(tries) {
        if (window.csuMap) start();
        else if (tries > 100) { console.warn('social.js: window.csuMap not found; add it in main.js'); start(); }
        else setTimeout(() => waitForMap(tries + 1), 100);
    })(0);
})();

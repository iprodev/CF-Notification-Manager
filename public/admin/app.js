/* Notification Manager admin panel (Alpine.js component). */
/* global DOMPurify, Quill */
'use strict';

var TOKEN_KEY = 'nm.session';
// Counts are refreshed after live events; this slower poll only picks up channels created elsewhere.
var REFRESH_MS = 5 * 60000;
var HEARTBEAT_MS = 4 * 60000;
var MAX_LIVE_CHANNELS = 50;
var QUILL_TOOLBAR = [
  ['bold', 'italic', 'underline'],
  [{ list: 'ordered' }, { list: 'bullet' }],
  [{ direction: 'rtl' }, { align: [] }],
  ['link', 'clean'],
];

function storageGet(key) {
  try { return sessionStorage.getItem(key); } catch (e) { return null; }
}
function storageSet(key, value) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch (e) { /* ignore */ }
}

/**
 * Quill editors live outside Alpine's reactive state: Alpine wraps stored objects in proxies,
 * which breaks Quill's selection tracking (typed text landing in the wrong place, lost edits).
 */
var EDITORS = { send: null, edit: null };

// eslint-disable-next-line no-unused-vars
function notifApp() {
  return {
    types: ['info', 'success', 'warning', 'error'],

    authenticated: false,
    authToken: null,
    loginForm: { username: '', password: '' },
    loginError: '',
    loginLoading: false,

    darkMode: document.documentElement.classList.contains('dark'),

    channels: [],
    selectedChannel: null,
    notifications: [],
    notifCursor: null,
    notifHasMore: false,
    expandedData: [],

    filterType: '',
    filterOrder: 'desc',
    filterLimit: 20,

    channelsLoading: false,
    notifLoading: false,
    submitLoading: false,
    newChannelLoading: false,

    showSend: false,
    showNewChannel: false,
    showEdit: false,
    showKeys: false,
    showPush: false,
    showScheduled: false,
    showTemplates: false,
    showWebhooks: false,
    showDelivery: false,
    menuOpen: false,

    sendForm: { channels: '', all: false, title: '', type: 'info', ttl: '', url: '', data: '', template: '', vars: {}, when: 'now', sendAt: '', repeat: '', count: '' },
    templates: [],
    tplForm: { editing: false, name: '', description: '', title: '', body: '', format: 'text', type: 'info', url: '' },
    tplBusy: false,
    scheduled: [],
    scheduledLoading: false,
    webhooks: [],
    whForm: { name: '', kind: 'discord', url: '', channels: '*', types: [] },
    whBusy: false,
    whSecret: null, // { name, secret } shown after creating a JSON webhook
    delivery: null,
    deliveryFor: null,
    deliveryLoading: false,
    timeZone: (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'),
    newChannelForm: { name: '', visibility: 'public' },
    editForm: { id: '', title: '', type: 'info', url: '', data: '' },

    // API keys
    keys: [],
    keysLoading: false,
    keySubmitting: false,
    keyForm: { name: '', read: true, publish: false, manage: false, channels: '', expiresInDays: '' },
    createdKey: null, // { name, token } shown once after creation

    // Push
    push: { supported: false, permission: 'default', subscribed: false, channels: [] },
    pushChannels: [],
    pushBusy: false,
    pushStats: null,
    telegram: { enabled: false, botUsername: null, subscriptions: [] },
    tgForm: { channel: '', chatId: '' },
    tgBusy: false,
    isIos: /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1),
    isStandalone: window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true,

    toasts: [],
    deleteConfirm: {},
    _timer: null,

    // Real-time
    liveState: 'off', // off | connecting | live
    _ws: null,
    _wsChannels: '',
    _wsCursor: null,
    _wsRetry: 0,
    _wsTimer: null,
    _wsHeartbeat: null,
    _wsPongTimer: null,
    _countsTimer: null,

    async init() {
      var stored = storageGet(TOKEN_KEY);
      if (stored) {
        this.authToken = stored;
        this.authenticated = true;
        await this.afterLogin();
      }
      var self = this;
      document.addEventListener('visibilitychange', function () {
        if (!self.authenticated) return;
        if (document.visibilityState === 'visible') {
          self.loadChannels();
        } else {
          self.closeLive(); // no open sockets in background tabs
        }
      });
      window.addEventListener('online', function () {
        if (self.authenticated) self.openLive(true);
      });
    },

    // ── HTTP ──────────────────────────────────────────────────────────────

    async api(method, path, body) {
      var headers = {};
      if (this.authToken) headers.Authorization = 'Bearer ' + this.authToken;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      var res = await fetch(path, { method: method, headers: headers, body: body === undefined ? undefined : JSON.stringify(body) });
      var json = null;
      try { json = await res.json(); } catch (e) { /* not JSON */ }
      if (res.status === 401 && this.authenticated) {
        this.endSession();
        this.toast('Session expired. Please sign in again.', 'error');
        throw new Error('unauthorized');
      }
      if (!json || !json.success) {
        var message = json && json.error ? json.error.message : 'Request failed (HTTP ' + res.status + ')';
        var err = new Error(message);
        err.status = res.status;
        throw err;
      }
      return json;
    },

    fail(e, fallback) {
      if (e && e.message === 'unauthorized') return;
      this.toast((e && e.message) || fallback, 'error');
    },

    // ── Auth ──────────────────────────────────────────────────────────────

    async submitLogin() {
      if (this.loginLoading) return;
      this.loginLoading = true;
      this.loginError = '';
      try {
        var json = await this.api('POST', '/auth/login', this.loginForm);
        this.authToken = json.data.token;
        storageSet(TOKEN_KEY, this.authToken);
        this.authenticated = true;
        this.loginForm = { username: '', password: '' };
        await this.afterLogin();
      } catch (e) {
        this.loginError = (e && e.message) || 'Connection error. Please try again.';
      } finally {
        this.loginLoading = false;
      }
    },

    async afterLogin() {
      await this.loadChannels();
      var self = this;
      if (this._timer) clearInterval(this._timer);
      this._timer = setInterval(function () {
        if (document.visibilityState === 'visible') self.loadChannels();
      }, REFRESH_MS);
    },

    async logout() {
      try { await this.api('POST', '/auth/logout'); } catch (e) { /* ignore */ }
      this.endSession();
    },

    endSession() {
      this.closeLive();
      this._wsCursor = null;
      storageSet(TOKEN_KEY, null);
      this.authToken = null;
      this.authenticated = false;
      this.channels = [];
      this.selectedChannel = null;
      this.notifications = [];
      if (this._timer) { clearInterval(this._timer); this._timer = null; }
    },

    toggleTheme() {
      this.darkMode = !this.darkMode;
      document.documentElement.classList.toggle('dark', this.darkMode);
      try { localStorage.setItem('theme', this.darkMode ? 'dark' : 'light'); } catch (e) { /* ignore */ }
    },

    // ── Data ──────────────────────────────────────────────────────────────

    currentChannel() {
      var name = this.selectedChannel;
      return this.channels.find(function (c) { return c.name === name; }) || null;
    },

    async loadChannels() {
      if (this.channelsLoading) return;
      this.channelsLoading = true;
      try {
        this.channels = (await this.api('GET', '/channels')).data;
        this.openLive(false);
      } catch (e) {
        this.fail(e, 'Failed to load channels');
      } finally {
        this.channelsLoading = false;
      }
    },

    async selectChannel(name) {
      this.selectedChannel = name;
      this.filterType = '';
      this.filterOrder = 'desc';
      this.filterLimit = 20;
      this.expandedData = [];
      await this.reloadNotifications();
    },

    async reloadNotifications() {
      this.notifCursor = null;
      this.notifications = [];
      await this.loadNotifications(false);
    },

    async loadNotifications(append) {
      if (!this.selectedChannel) return;
      this.notifLoading = true;
      try {
        var limit = Math.min(Math.max(parseInt(this.filterLimit, 10) || 20, 1), 100);
        var params = new URLSearchParams({ limit: String(limit), order: this.filterOrder });
        if (this.filterType) params.set('type', this.filterType);
        if (append && this.notifCursor) params.set('cursor', this.notifCursor);
        var json = await this.api('GET', '/notifications/' + encodeURIComponent(this.selectedChannel) + '?' + params);
        this.notifications = append ? this.notifications.concat(json.data) : json.data;
        this.notifCursor = json.meta.cursor || null;
        this.notifHasMore = json.meta.hasMore;
      } catch (e) {
        this.fail(e, 'Failed to load notifications');
      } finally {
        this.notifLoading = false;
      }
    },

    // ── Real-time ─────────────────────────────────────────────────────────

    /** Opens (or re-opens when the channel list changed) the WebSocket for all channels. */
    openLive(force) {
      if (typeof WebSocket === 'undefined' || document.visibilityState === 'hidden') return;
      var names = this.channels.map(function (c) { return c.name; }).slice(0, MAX_LIVE_CHANNELS).join(',');
      if (!names) { this.closeLive(); return; }
      if (!force && this._ws && this._wsChannels === names) return;
      if (this._wsChannels !== names) this._wsCursor = null; // a cursor belongs to one channel set
      this.closeLive();
      this._wsChannels = names;

      var url = new URL('/ws', window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('channels', names);
      if (this._wsCursor) url.searchParams.set('since', this._wsCursor);
      // Browsers cannot set headers on WebSockets; the session token lets the panel follow private channels.
      url.searchParams.set('token', this.authToken);

      var self = this;
      var ws = new WebSocket(url.toString());
      this._ws = ws;
      this.liveState = 'connecting';
      var catchingUp = Boolean(this._wsCursor);

      ws.onopen = function () {
        self._wsRetry = 0;
        self.liveState = 'live';
        self._wsHeartbeat = setInterval(function () {
          if (ws.readyState !== 1) return;
          ws.send('ping');
          self._wsPongTimer = setTimeout(function () { ws.close(); }, 15000);
        }, HEARTBEAT_MS);
      };
      ws.onmessage = function (event) {
        if (event.data === 'pong') { clearTimeout(self._wsPongTimer); return; }
        var msg;
        try { msg = JSON.parse(event.data); } catch (e) { return; }
        if (msg.meta && msg.meta.cursor) self._wsCursor = msg.meta.cursor;
        // The first snapshot duplicates what the panel already loaded over HTTP.
        if (msg.type === 'changes' || (msg.type === 'sync' && catchingUp)) self.applyLive(msg.data, msg.meta);
      };
      ws.onclose = function (event) {
        if (self._ws !== ws) return;
        self.cleanupLive();
        if (event.code === 4001) {
          // The session expired or was revoked (logout elsewhere).
          self.endSession();
          self.toast('Session expired. Please sign in again.', 'error');
          return;
        }
        if (!self.authenticated || document.visibilityState === 'hidden') return;
        var delay = Math.min(1000 * Math.pow(2, self._wsRetry++), 60000) + Math.random() * 1000;
        self._wsTimer = setTimeout(function () { self.openLive(true); }, delay);
      };
    },

    cleanupLive() {
      clearInterval(this._wsHeartbeat);
      clearTimeout(this._wsPongTimer);
      this._ws = null;
      this.liveState = 'off';
    },

    closeLive() {
      clearTimeout(this._wsTimer);
      var ws = this._ws;
      this.cleanupLive();
      if (ws) { ws.onclose = null; try { ws.close(1000); } catch (e) { /* ignore */ } }
    },

    /** Applies a live change set to the open channel and schedules a counts refresh. */
    applyLive(data, meta) {
      var sel = this.selectedChannel;
      if (meta && meta.reset && sel) { this.reloadNotifications(); }
      else if (sel) {
        var self = this;
        var cleared = (data.cleared || []).some(function (c) { return c.channel === sel; });
        if (cleared) this.notifications = [];
        var gone = {};
        (data.deleted || []).forEach(function (d) { if (d.channel === sel) gone[d.id] = true; });
        var list = this.notifications.filter(function (n) { return !gone[n.id]; });
        (data.items || []).forEach(function (n) {
          if (n.channel !== sel) return;
          var i = list.findIndex(function (x) { return x.id === n.id; });
          if (i >= 0) { list[i] = n; return; }
          if (self.filterType && n.type !== self.filterType) return;
          if (self.filterOrder === 'desc') list.unshift(n);
          else if (!self.notifHasMore) list.push(n);
        });
        this.notifications = list;
      }
      var me = this;
      clearTimeout(this._countsTimer);
      this._countsTimer = setTimeout(function () { me.loadChannels(); }, 3000);
    },

    // ── Editors ───────────────────────────────────────────────────────────

    makeQuill(id, placeholder) {
      var el = document.getElementById(id);
      if (!el || typeof Quill === 'undefined') return null;
      return new Quill(el, { theme: 'snow', placeholder: placeholder, modules: { toolbar: QUILL_TOOLBAR } });
    },

    /**
     * A new editor every time a modal opens. Reusing one after its modal was hidden loses
     * Quill's selection, and the first typed character then lands at the end of the text.
     */
    freshQuill(id, placeholder) {
      var el = document.getElementById(id);
      if (!el) return null;
      var toolbar = el.previousElementSibling;
      if (toolbar && toolbar.classList.contains('ql-toolbar')) toolbar.remove();
      var clean = document.createElement('div');
      clean.id = id;
      el.replaceWith(clean);
      return this.makeQuill(id, placeholder);
    },

    editorHtml(quill) {
      if (!quill || quill.getText().trim() === '') return '';
      // getSemanticHTML() turns every space into &nbsp;, which stops text from wrapping in clients.
      return quill.getSemanticHTML().replace(/&nbsp;/g, ' ');
    },

    parseData(text) {
      if (!text.trim()) return { ok: true, value: undefined };
      try {
        var value = JSON.parse(text);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
        return { ok: true, value: value };
      } catch (e) {
        this.toast('Data must be a JSON object', 'error');
        return { ok: false };
      }
    },

    // ── Send ──────────────────────────────────────────────────────────────

    closeSend() {
      // Hiding an editor that still has the focus confuses Quill when the modal opens again.
      if (EDITORS.send) EDITORS.send.blur();
      this.showSend = false;
    },

    emptySendForm(channel) {
      return { channels: channel || '', all: false, title: '', type: 'info', ttl: '', url: '', data: '', template: '', vars: {}, when: 'now', sendAt: '', repeat: '', count: '' };
    },

    get sendVarNames() {
      var name = this.sendForm && this.sendForm.template;
      var t = name && this.templates.find(function (x) { return x.name === name; });
      return t ? t.variables : [];
    },

    applyTemplate() {
      var name = this.sendForm.template;
      var t = this.templates.find(function (x) { return x.name === name; });
      this.sendForm.vars = {};
      if (!t) return;
      this.sendForm.title = t.title;
      this.sendForm.type = t.type;
      this.sendForm.url = t.url || '';
      this.sendForm.ttl = t.ttl || '';
      this.sendForm.data = t.data ? JSON.stringify(t.data) : '';
      if (EDITORS.send) {
        EDITORS.send.setContents([]);
        if (t.format === 'html') EDITORS.send.clipboard.dangerouslyPasteHTML(t.body);
        else EDITORS.send.setText(t.body);
      }
    },

    async loadTemplates() {
      try {
        this.templates = (await this.api('GET', '/templates')).data;
      } catch (e) {
        this.templates = [];
      }
    },

    openSendModal(channel) {
      this.sendForm = this.emptySendForm(channel);
      this.loadTemplates();
      this.showSend = true;
      var self = this;
      this.$nextTick(function () {
        EDITORS.send = self.freshQuill('send-body-editor', 'Notification message…');
      });
    },

    async submitSend() {
      if (this.submitLoading) return;
      var body = this.editorHtml(EDITORS.send);
      if (!this.sendForm.title.trim()) return this.toast('Title is required', 'error');
      if (!body) return this.toast('Body is required', 'error');
      var data = this.parseData(this.sendForm.data);
      if (!data.ok) return;

      var channels = this.sendForm.channels.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
      if (!this.sendForm.all && channels.length === 0) return this.toast('Enter at least one channel, or tick "all channels"', 'error');

      var payload = { title: this.sendForm.title, body: body, type: this.sendForm.type };
      if (this.sendForm.all) payload.all = true;
      else payload.channels = channels;
      if (this.sendForm.ttl) payload.ttl = Number(this.sendForm.ttl);
      if (String(this.sendForm.url).trim()) payload.url = String(this.sendForm.url).trim();
      if (data.value !== undefined) payload.data = data.value;
      // Template variables are filled in by the server ({{name}} in title, body and link).
      var vars = {};
      var given = this.sendForm.vars;
      Object.keys(given).forEach(function (k) { if (String(given[k]).trim() !== '') vars[k] = given[k]; });
      if (this.sendVarNames.length) payload.vars = vars;

      var later = this.sendForm.when === 'later';
      if (later) {
        if (!this.sendForm.sendAt) return this.toast('Choose a date and time', 'error');
        payload.sendAt = new Date(this.sendForm.sendAt).getTime();
        if (this.sendForm.repeat) {
          payload.repeat = { every: this.sendForm.repeat, timezone: this.timeZone };
          if (this.sendForm.count) payload.repeat.count = Number(this.sendForm.count);
        }
      }

      this.submitLoading = true;
      try {
        if (later) {
          var scheduledJson = await this.api('POST', '/scheduled', payload);
          this.toast('Scheduled for ' + this.formatTime(scheduledJson.data.sendAt));
          this.closeSend();
          return;
        }
        var json = await this.api('POST', '/broadcast', payload);
        this.toast('Sent to ' + json.data.sent + ' channel(s)');
        this.closeSend();
        await this.loadChannels();
        if (this.selectedChannel) await this.reloadNotifications();
      } catch (e) {
        this.fail(e, 'Failed to send notification');
      } finally {
        this.submitLoading = false;
      }
    },

    // ── Channels ──────────────────────────────────────────────────────────

    async submitNewChannel() {
      if (this.newChannelLoading) return;
      var name = this.newChannelForm.name.trim();
      this.newChannelLoading = true;
      try {
        await this.api('POST', '/channels', { name: name, visibility: this.newChannelForm.visibility });
        this.toast('Channel "' + name + '" created');
        this.showNewChannel = false;
        this.newChannelForm = { name: '', visibility: 'public' };
        await this.loadChannels();
        await this.selectChannel(name);
      } catch (e) {
        this.fail(e, 'Failed to create channel');
      } finally {
        this.newChannelLoading = false;
      }
    },

    async toggleVisibility() {
      var ch = this.currentChannel();
      if (!ch) return;
      var next = ch.visibility === 'private' ? 'public' : 'private';
      try {
        var json = await this.api('PATCH', '/channels/' + encodeURIComponent(ch.name), { visibility: next });
        ch.visibility = json.data.visibility;
        this.toast(next === 'private'
          ? '"' + ch.name + '" is now private: only keys with read access can see it'
          : '"' + ch.name + '" is now public: anyone who knows its name can read it');
      } catch (e) {
        this.fail(e, 'Failed to change visibility');
      }
    },

    // ── Scheduled ─────────────────────────────────────────────────────────

    async openScheduled() {
      this.showScheduled = true;
      this.scheduledLoading = true;
      try {
        this.scheduled = (await this.api('GET', '/scheduled')).data;
      } catch (e) {
        this.fail(e, 'Failed to load scheduled notifications');
      } finally {
        this.scheduledLoading = false;
      }
    },

    async cancelScheduled(id) {
      try {
        await this.api('DELETE', '/scheduled/' + encodeURIComponent(id));
        this.scheduled = this.scheduled.filter(function (s) { return s.id !== id; });
        this.toast('Cancelled');
      } catch (e) {
        this.fail(e, 'Failed to cancel');
      }
    },

    formatTime(ms) {
      try {
        return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
      } catch (e) {
        return new Date(ms).toISOString();
      }
    },

    describeRepeat(s) {
      if (!s.repeat) return 'once';
      var unit = s.repeat.interval > 1 ? s.repeat.interval + ' ' + s.repeat.every + 's' : s.repeat.every;
      var text = 'every ' + unit;
      if (s.repeat.count) text += ', ' + s.sentCount + ' of ' + s.repeat.count + ' sent';
      else if (s.sentCount) text += ', sent ' + s.sentCount + ' time(s)';
      return text + ' (' + s.repeat.timezone + ')';
    },

    // ── Templates ─────────────────────────────────────────────────────────

    resetTemplateForm() {
      this.tplForm = { editing: false, name: '', description: '', title: '', body: '', format: 'text', type: 'info', url: '' };
    },

    async openTemplates() {
      this.resetTemplateForm();
      this.showTemplates = true;
      await this.loadTemplates();
    },

    editTemplate(t) {
      this.tplForm = {
        editing: true,
        name: t.name,
        description: t.description || '',
        title: t.title,
        body: t.body,
        format: t.format,
        type: t.type,
        url: t.url || '',
      };
    },

    async saveTemplate() {
      if (this.tplBusy) return;
      var f = this.tplForm;
      if (!f.name.trim() || !f.title.trim() || !f.body.trim()) return this.toast('Name, title and body are required', 'error');
      var payload = { title: f.title, body: f.body, format: f.format, type: f.type };
      if (f.description.trim()) payload.description = f.description.trim();
      if (f.url.trim()) payload.url = f.url.trim();
      this.tplBusy = true;
      try {
        await this.api('PUT', '/templates/' + encodeURIComponent(f.name.trim()), payload);
        this.toast('Template "' + f.name.trim() + '" saved');
        this.resetTemplateForm();
        await this.loadTemplates();
      } catch (e) {
        this.fail(e, 'Failed to save the template');
      } finally {
        this.tplBusy = false;
      }
    },

    async deleteTemplate(name) {
      try {
        await this.api('DELETE', '/templates/' + encodeURIComponent(name));
        this.toast('Template deleted');
        await this.loadTemplates();
      } catch (e) {
        this.fail(e, 'Failed to delete the template');
      }
    },

    // ── Webhooks ──────────────────────────────────────────────────────────

    async openWebhooks() {
      this.whForm = { name: '', kind: 'discord', url: '', channels: '*', types: [] };
      this.whSecret = null;
      this.showWebhooks = true;
      await this.loadWebhooks();
    },

    async loadWebhooks() {
      try {
        this.webhooks = (await this.api('GET', '/webhooks')).data;
      } catch (e) {
        this.fail(e, 'Failed to load webhooks');
      }
    },

    webhookUrlHint(kind) {
      if (kind === 'discord') return 'https://discord.com/api/webhooks/…';
      if (kind === 'slack') return 'https://hooks.slack.com/services/…';
      return 'https://your-server.example/notifications';
    },

    async createWebhook() {
      if (this.whBusy) return;
      var f = this.whForm;
      var channels = f.channels.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
      if (!f.name.trim() || !f.url.trim() || channels.length === 0) return this.toast('Name, URL and channels are required', 'error');
      var payload = { name: f.name.trim(), kind: f.kind, url: f.url.trim(), channels: channels };
      if (f.types.length > 0 && f.types.length < this.types.length) payload.types = f.types.slice();
      this.whBusy = true;
      try {
        var created = (await this.api('POST', '/webhooks', payload)).data;
        this.toast('Webhook "' + created.name + '" added');
        this.whSecret = created.secret ? { name: created.name, secret: created.secret } : null;
        this.whForm = { name: '', kind: f.kind, url: '', channels: '*', types: [] };
        await this.loadWebhooks();
      } catch (e) {
        this.fail(e, 'Failed to add the webhook');
      } finally {
        this.whBusy = false;
      }
    },

    async toggleWebhook(w) {
      try {
        await this.api('PATCH', '/webhooks/' + encodeURIComponent(w.id), { enabled: !w.enabled });
        await this.loadWebhooks();
      } catch (e) {
        this.fail(e, 'Failed to change the webhook');
      }
    },

    async testWebhook(w) {
      try {
        var r = (await this.api('POST', '/webhooks/' + encodeURIComponent(w.id) + '/test')).data;
        if (r.delivered) this.toast('Test message delivered to "' + w.name + '"');
        else this.toast('Test failed: ' + (r.detail || 'no response'), 'error');
        await this.loadWebhooks();
      } catch (e) {
        this.fail(e, 'Failed to send the test');
      }
    },

    async deleteWebhook(w) {
      try {
        await this.api('DELETE', '/webhooks/' + encodeURIComponent(w.id));
        this.toast('Webhook deleted');
        await this.loadWebhooks();
      } catch (e) {
        this.fail(e, 'Failed to delete the webhook');
      }
    },

    describeWebhook(w) {
      var parts = [w.kind === 'json' ? 'JSON' : w.kind.charAt(0).toUpperCase() + w.kind.slice(1)];
      parts.push(w.channels.join(', '));
      parts.push(w.types ? w.types.join(', ') : 'all types');
      return parts.join(' · ');
    },

    // ── Delivery report ───────────────────────────────────────────────────

    async openDelivery(notif) {
      this.deliveryFor = { channel: notif.channel, id: notif.id, title: notif.title };
      this.delivery = null;
      this.showDelivery = true;
      await this.loadDelivery();
    },

    async loadDelivery() {
      if (!this.deliveryFor) return;
      this.deliveryLoading = true;
      try {
        var path = '/notifications/' + encodeURIComponent(this.deliveryFor.channel) + '/' + encodeURIComponent(this.deliveryFor.id) + '/delivery';
        this.delivery = (await this.api('GET', path)).data;
      } catch (e) {
        this.fail(e, 'Failed to load the delivery report');
      } finally {
        this.deliveryLoading = false;
      }
    },

    deliveryRows() {
      if (!this.delivery) return [];
      var t = this.delivery.transports;
      return [
        { label: 'Browsers (Web Push)', c: t.webPush },
        { label: 'Apps (FCM)', c: t.fcm },
        { label: 'Telegram', c: t.telegram },
        { label: 'Webhooks', c: t.webhooks },
        { label: 'Inbox (opens)', c: t.inbox },
      ];
    },

    // ── Push ──────────────────────────────────────────────────────────────

    async sdkClient() {
      var mod = await import('/sdk/NotificationClient.js');
      // The session token makes this an owner subscription, so private channels are included.
      return new mod.NotificationClient(window.location.origin, { apiKey: this.authToken });
    },

    async openPush() {
      this.showPush = true;
      this.tgForm = { channel: this.selectedChannel || '', chatId: '' };
      await Promise.all([this.loadPushDevice(), this.loadPushServer()]);
    },

    async loadPushDevice() {
      try {
        var client = await this.sdkClient();
        this.push = await client.pushStatus({ serviceWorker: '/sw.js' });
        var names = this.channels.map(function (c) { return c.name; });
        this.pushChannels = this.push.subscribed
          ? this.push.channels.filter(function (c) { return names.indexOf(c) >= 0; })
          : names.slice(0, 50);
      } catch (e) {
        this.push = { supported: false, permission: 'unsupported', subscribed: false, channels: [] };
      }
    },

    async loadPushServer() {
      try {
        var results = await Promise.all([this.api('GET', '/push/stats'), this.api('GET', '/telegram')]);
        this.pushStats = results[0].data;
        this.telegram = results[1].data;
      } catch (e) {
        this.fail(e, 'Failed to load push settings');
      }
    },

    subscriberCount(channel) {
      if (!this.pushStats) return 0;
      var row = this.pushStats.webPush.byChannel.find(function (c) { return c.channel === channel; });
      return row ? row.subscribers : 0;
    },

    async enablePush() {
      if (this.pushBusy) return;
      if (this.pushChannels.length === 0) return this.toast('Choose at least one channel', 'error');
      this.pushBusy = true;
      try {
        var client = await this.sdkClient();
        await client.subscribePush(this.pushChannels.slice(0, 50), { serviceWorker: '/sw.js' });
        this.toast('Push notifications are on for this device');
        await Promise.all([this.loadPushDevice(), this.loadPushServer()]);
      } catch (e) {
        this.toast(e && e.code === 'PERMISSION_DENIED' ? 'Notifications were not allowed' : (e && e.message) || 'Failed', 'error');
      } finally {
        this.pushBusy = false;
      }
    },

    async disablePush() {
      this.pushBusy = true;
      try {
        var client = await this.sdkClient();
        await client.unsubscribePush({ serviceWorker: '/sw.js' });
        this.toast('Push notifications are off for this device');
        await Promise.all([this.loadPushDevice(), this.loadPushServer()]);
      } catch (e) {
        this.fail(e, 'Failed to turn off');
      } finally {
        this.pushBusy = false;
      }
    },

    async setupTelegram() {
      this.tgBusy = true;
      try {
        var json = await this.api('POST', '/telegram/setup');
        this.toast('Bot @' + json.data.botUsername + ' is connected');
        await this.loadPushServer();
      } catch (e) {
        this.fail(e, 'Failed to connect the bot');
      } finally {
        this.tgBusy = false;
      }
    },

    async addTelegram() {
      if (this.tgBusy) return;
      var chatId = this.tgForm.chatId.trim();
      if (!this.tgForm.channel || !chatId) return this.toast('Choose a channel and enter a chat id', 'error');
      this.tgBusy = true;
      try {
        var json = await this.api('POST', '/telegram/subscriptions', { channel: this.tgForm.channel, chatId: chatId });
        this.toast('"' + json.data.channel + '" now goes to ' + (json.data.title || json.data.chatId));
        this.tgForm.chatId = '';
        await this.loadPushServer();
      } catch (e) {
        this.fail(e, 'Failed to link the chat');
      } finally {
        this.tgBusy = false;
      }
    },

    async removeTelegram(sub) {
      try {
        await this.api('DELETE', '/telegram/subscriptions/' + encodeURIComponent(sub.channel) + '/' + encodeURIComponent(sub.chatId));
        this.toast('Removed');
        await this.loadPushServer();
      } catch (e) {
        this.fail(e, 'Failed to remove');
      }
    },

    subscribeLink(channel) {
      return window.location.origin + '/subscribe/?channels=' + encodeURIComponent(channel);
    },

    // ── API keys ──────────────────────────────────────────────────────────

    emptyKeyForm() {
      return { name: '', read: true, publish: false, manage: false, channels: '', expiresInDays: '' };
    },

    async openKeys() {
      this.keyForm = this.emptyKeyForm();
      this.createdKey = null;
      this.showKeys = true;
      await this.loadKeys();
    },

    async loadKeys() {
      this.keysLoading = true;
      try {
        this.keys = (await this.api('GET', '/keys')).data;
      } catch (e) {
        this.fail(e, 'Failed to load keys');
      } finally {
        this.keysLoading = false;
      }
    },

    async submitKey() {
      if (this.keySubmitting) return;
      var f = this.keyForm;
      var scopes = ['read', 'publish', 'manage'].filter(function (s) { return f[s]; });
      var channels = f.channels.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
      if (!f.name.trim()) return this.toast('Name is required', 'error');
      if (scopes.length === 0) return this.toast('Pick at least one permission', 'error');
      if (channels.length === 0) return this.toast('Enter channels, prefixes like "user-*", or "*"', 'error');
      var payload = { name: f.name.trim(), scopes: scopes, channels: channels };
      if (f.expiresInDays) payload.expiresInDays = Number(f.expiresInDays);

      this.keySubmitting = true;
      try {
        var json = await this.api('POST', '/keys', payload);
        this.createdKey = { name: json.data.key.name, token: json.data.token };
        this.keyForm = this.emptyKeyForm();
        await this.loadKeys();
      } catch (e) {
        this.fail(e, 'Failed to create key');
      } finally {
        this.keySubmitting = false;
      }
    },

    async revokeKeyAction(id) {
      try {
        await this.api('DELETE', '/keys/' + encodeURIComponent(id));
        this.toast('Key revoked');
        await this.loadKeys();
      } catch (e) {
        this.fail(e, 'Failed to revoke key');
      }
    },

    async copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        this.toast('Copied');
      } catch (e) {
        this.toast('Copy failed; select the text and copy it manually', 'error');
      }
    },

    keyStatus(k) {
      if (k.revokedAt) return 'revoked';
      if (k.expiresAt && k.expiresAt <= Date.now()) return 'expired';
      return 'active';
    },

    confirmAction(key, action) {
      if (this.deleteConfirm[key]) {
        clearTimeout(this.deleteConfirm[key]);
        delete this.deleteConfirm[key];
        action();
      } else {
        var self = this;
        this.deleteConfirm[key] = setTimeout(function () { delete self.deleteConfirm[key]; }, 3000);
      }
    },

    async deleteNotifAction(id) {
      try {
        await this.api('DELETE', '/notifications/' + encodeURIComponent(this.selectedChannel) + '/' + encodeURIComponent(id));
        this.notifications = this.notifications.filter(function (n) { return n.id !== id; });
        this.toast('Notification deleted');
        await this.loadChannels();
      } catch (e) {
        this.fail(e, 'Failed to delete notification');
      }
    },

    async clearChannelAction() {
      try {
        var json = await this.api('DELETE', '/notifications/' + encodeURIComponent(this.selectedChannel));
        this.notifications = [];
        this.notifCursor = null;
        this.notifHasMore = false;
        this.toast('Cleared ' + json.data.deleted + ' notification(s)');
        await this.loadChannels();
      } catch (e) {
        this.fail(e, 'Failed to clear channel');
      }
    },

    async deleteChannelAction(name) {
      try {
        await this.api('DELETE', '/channels/' + encodeURIComponent(name));
        if (this.selectedChannel === name) this.selectedChannel = null;
        this.toast('Channel "' + name + '" deleted');
        await this.loadChannels();
      } catch (e) {
        this.fail(e, 'Failed to delete channel');
      }
    },

    // ── Edit ──────────────────────────────────────────────────────────────

    openEditModal(notif) {
      this.editForm = {
        id: notif.id,
        title: notif.title,
        type: notif.type,
        url: notif.url || '',
        data: notif.data ? JSON.stringify(notif.data, null, 2) : '',
      };
      this.showEdit = true;
      var self = this;
      this.$nextTick(function () {
        EDITORS.edit = self.freshQuill('edit-body-editor', '');
        if (EDITORS.edit) EDITORS.edit.clipboard.dangerouslyPasteHTML(self.safeHtml(notif.body || ''));
      });
    },

    async submitEdit() {
      if (this.submitLoading) return;
      var body = this.editorHtml(EDITORS.edit);
      if (!this.editForm.title.trim()) return this.toast('Title is required', 'error');
      if (!body) return this.toast('Body is required', 'error');
      var data = this.parseData(this.editForm.data);
      if (!data.ok) return;

      var payload = {
        title: this.editForm.title,
        body: body,
        type: this.editForm.type,
        url: this.editForm.url.trim() ? this.editForm.url.trim() : null,
        data: data.value === undefined ? null : data.value,
      };

      this.submitLoading = true;
      try {
        var json = await this.api(
          'PATCH',
          '/notifications/' + encodeURIComponent(this.selectedChannel) + '/' + encodeURIComponent(this.editForm.id),
          payload,
        );
        var updated = json.data;
        this.notifications = this.notifications.map(function (n) { return n.id === updated.id ? updated : n; });
        this.toast('Notification updated');
        this.showEdit = false;
        await this.loadChannels();
      } catch (e) {
        this.fail(e, 'Failed to update notification');
      } finally {
        this.submitLoading = false;
      }
    },

    // ── View helpers ──────────────────────────────────────────────────────

    /** Bodies are sanitized by the server; DOMPurify is a second layer in the browser. */
    safeHtml(html) {
      if (typeof DOMPurify === 'undefined') return '';
      return DOMPurify.sanitize(html || '', { ADD_ATTR: ['target'], FORBID_TAGS: ['style', 'form'] });
    },

    toggleData(id) {
      var idx = this.expandedData.indexOf(id);
      if (idx >= 0) this.expandedData.splice(idx, 1);
      else this.expandedData.push(id);
    },

    toast(message, type) {
      var id = Date.now() + Math.random();
      this.toasts.push({ id: id, message: message, type: type || 'success' });
      var self = this;
      setTimeout(function () {
        self.toasts = self.toasts.filter(function (x) { return x.id !== id; });
      }, 4000);
    },

    relativeTime(ts) {
      var secs = Math.floor((Date.now() - ts) / 1000);
      if (secs < 60) return 'just now';
      var mins = Math.floor(secs / 60);
      if (mins < 60) return mins + 'm ago';
      var hours = Math.floor(mins / 60);
      if (hours < 24) return hours + 'h ago';
      return Math.floor(hours / 24) + 'd ago';
    },

    relativeExpiry(ts) {
      var diff = ts - Date.now();
      if (diff <= 0) return 'now';
      var secs = Math.floor(diff / 1000);
      if (secs < 60) return 'in ' + secs + 's';
      var mins = Math.floor(secs / 60);
      if (mins < 60) return 'in ' + mins + 'm';
      var hours = Math.floor(mins / 60);
      if (hours < 24) return 'in ' + hours + 'h';
      return 'in ' + Math.floor(hours / 24) + 'd';
    },

    typeBadgeClass(type) {
      var map = {
        info: 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400',
        success: 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400',
        warning: 'bg-yellow-100 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-400',
        error: 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400',
      };
      return map[type] || 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300';
    },
  };
}

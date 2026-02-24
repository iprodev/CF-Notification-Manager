export function renderUI(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Notification Manager</title>
  <script>
    // Apply theme immediately to prevent FOUC (must run before Tailwind loads)
    (function() {
      var stored = localStorage.getItem('theme');
      if (stored === 'dark' || (!stored && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
        document.documentElement.classList.add('dark');
      }
    })();
  </script>
  <script src="https://cdn.tailwindcss.com"></script>
  <script>
    // Configure Tailwind after CDN loads
    tailwind.config = { darkMode: 'class' };
  </script>
  <script defer src="https://cdn.jsdelivr.net/npm/alpinejs@3.14.1/dist/cdn.min.js"></script>
  <link href="https://cdn.jsdelivr.net/npm/quill@2.0.2/dist/quill.snow.css" rel="stylesheet" />
  <script src="https://cdn.jsdelivr.net/npm/quill@2.0.2/dist/quill.js"></script>
  <style>
    [x-cloak] { display: none !important; }
    .line-clamp-2 {
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    pre { white-space: pre-wrap; word-break: break-all; }

    /* ── Quill editor ─────────────────────────────────── */
    .ql-toolbar { border-radius: 0.5rem 0.5rem 0 0 !important; border-color: #d1d5db !important; }
    .ql-container { border-radius: 0 0 0.5rem 0.5rem !important; border-color: #d1d5db !important; font-family: inherit; font-size: 0.875rem; }
    .ql-container .ql-editor { min-height: 80px; max-height: 220px; overflow-y: auto; }
    .ql-editor.ql-blank::before { font-style: normal; color: #9ca3af; }
    /* Dark mode */
    .dark .ql-toolbar { border-color: #4b5563 !important; background: #374151; }
    .dark .ql-toolbar .ql-stroke { stroke: #d1d5db; }
    .dark .ql-toolbar .ql-fill { fill: #d1d5db; }
    .dark .ql-toolbar .ql-picker { color: #d1d5db; }
    .dark .ql-toolbar .ql-picker-options { background: #374151; border-color: #4b5563; }
    .dark .ql-toolbar button:hover .ql-stroke,
    .dark .ql-toolbar .ql-active .ql-stroke { stroke: #818cf8; }
    .dark .ql-container { border-color: #4b5563 !important; background: #374151; color: #f3f4f6; }
    .dark .ql-editor.ql-blank::before { color: #6b7280; }
    /* Focus ring */
    .ql-container:focus-within { outline: none; border-color: #6366f1 !important; box-shadow: 0 0 0 2px rgba(99,102,241,0.3); }
    .dark .ql-container:focus-within { border-color: #818cf8 !important; }
    /* Body HTML rendering in notification cards */
    .notif-body img { max-width: 100%; height: auto; border-radius: 4px; margin: 4px 0; }
    .notif-body a { color: #6366f1; text-decoration: underline; }
    .notif-body ul, .notif-body ol { padding-left: 1.25rem; margin: 0.25rem 0; }
    .notif-body strong { font-weight: 600; }
    .notif-body em { font-style: italic; }
  </style>
</head>
<body x-data="notifApp()" x-init="init()" class="bg-gray-50 dark:bg-gray-900 h-screen flex flex-col overflow-hidden" x-cloak>

  <!-- Toast Container -->
  <div class="fixed top-4 right-4 z-50 space-y-2 pointer-events-none">
    <template x-for="t in toasts" :key="t.id">
      <div x-show="true"
           x-transition:enter="transition ease-out duration-300"
           x-transition:enter-start="opacity-0 -translate-y-2"
           x-transition:enter-end="opacity-100 translate-y-0"
           x-transition:leave="transition ease-in duration-200"
           x-transition:leave-start="opacity-100"
           x-transition:leave-end="opacity-0"
           :class="t.type === 'error' ? 'bg-red-600' : 'bg-green-600'"
           class="text-white px-4 py-3 rounded-lg shadow-xl flex items-center gap-3 min-w-72 max-w-sm pointer-events-auto">
        <span x-text="t.type === 'error' ? '✕' : '✓'" class="font-bold text-base flex-shrink-0 w-5 text-center"></span>
        <span x-text="t.message" class="text-sm flex-1"></span>
      </div>
    </template>
  </div>

  <!-- Login Screen -->
  <div x-show="!authenticated"
       x-cloak
       class="h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-900">
    <div class="bg-white dark:bg-gray-800 rounded-2xl shadow-xl w-full max-w-sm mx-4 overflow-hidden">
      <div class="bg-gray-900 dark:bg-gray-950 px-6 py-5 flex items-center gap-3">
        <div class="w-8 h-8 bg-indigo-500 rounded-lg flex items-center justify-center text-sm font-bold text-white select-none">N</div>
        <h1 class="text-base font-semibold text-white tracking-tight">Notification Manager</h1>
      </div>
      <form @submit.prevent="submitLogin()" class="px-6 py-6 space-y-4">
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Username</label>
          <input x-model="loginForm.username" type="text" required autocomplete="username"
                 class="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent" />
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Password</label>
          <input x-model="loginForm.password" type="password" required autocomplete="current-password"
                 class="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent" />
        </div>
        <template x-if="loginError">
          <p class="text-sm text-red-600 dark:text-red-400" x-text="loginError"></p>
        </template>
        <button type="submit" :disabled="loginLoading"
                class="w-full bg-indigo-600 hover:bg-indigo-700 text-white text-sm px-4 py-2.5 rounded-lg font-medium transition-colors disabled:opacity-50">
          <span x-text="loginLoading ? 'Signing in\u2026' : 'Sign in'"></span>
        </button>
      </form>
    </div>
  </div>

  <!-- Main App -->
  <div x-show="authenticated" x-cloak class="h-screen flex flex-col overflow-hidden">

    <!-- Header -->
    <header class="bg-gray-900 dark:bg-gray-950 text-white px-5 py-3 flex items-center justify-between flex-shrink-0 shadow-lg z-10">
      <div class="flex items-center gap-3">
        <div class="w-7 h-7 bg-indigo-500 rounded-lg flex items-center justify-center text-xs font-bold select-none">N</div>
        <h1 class="text-base font-semibold tracking-tight hidden sm:block">Notification Manager</h1>
      </div>
      <div class="flex items-center gap-2">
        <button @click="openSendModal('')"
                class="bg-indigo-600 hover:bg-indigo-700 active:bg-indigo-800 text-white text-sm px-4 py-1.5 rounded-lg font-medium transition-colors">
          + Send
        </button>
        <!-- Theme Toggle -->
        <button @click="toggleTheme()"
                class="text-gray-400 hover:text-white transition-colors p-1.5 rounded-lg hover:bg-gray-700"
                :title="darkMode ? 'Switch to light mode' : 'Switch to dark mode'">
          <!-- Sun icon (shown in dark mode) -->
          <svg x-show="darkMode" class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                  d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364-6.364l-.707.707M6.343 17.657l-.707.707M17.657 17.657l-.707-.707M6.343 6.343l-.707-.707M12 7a5 5 0 100 10A5 5 0 0012 7z"/>
          </svg>
          <!-- Moon icon (shown in light mode) -->
          <svg x-show="!darkMode" class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                  d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"/>
          </svg>
        </button>
        <button @click="logout()"
                class="bg-gray-700 hover:bg-gray-600 active:bg-gray-500 text-white text-sm px-3 py-1.5 rounded-lg font-medium transition-colors flex items-center gap-1.5"
                title="Logout">
          <svg class="w-4 h-4 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                  d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1"/>
          </svg>
          <span class="hidden sm:inline">Logout</span>
        </button>
      </div>
    </header>

    <!-- Body Layout -->
    <div class="flex flex-1 overflow-hidden">

      <!-- Sidebar (desktop) -->
      <aside class="hidden md:flex md:flex-col md:w-60 bg-white dark:bg-gray-800 border-r border-gray-200 dark:border-gray-700 flex-shrink-0 overflow-hidden">
        <div class="px-4 py-3 border-b border-gray-100 dark:border-gray-700 flex items-center justify-between">
          <span class="text-xs font-semibold text-gray-400 dark:text-gray-500 uppercase tracking-wider">Channels</span>
          <div class="flex items-center gap-1">
            <button @click="showNewChannel = true"
                    class="text-gray-400 hover:text-indigo-500 dark:hover:text-indigo-400 transition-colors"
                    title="New channel">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"/>
              </svg>
            </button>
            <button @click="loadChannels()"
                    :disabled="channelsLoading"
                    class="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors disabled:opacity-40"
                    title="Refresh">
              <svg :class="channelsLoading ? 'animate-spin' : ''" class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                      d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/>
              </svg>
            </button>
          </div>
        </div>

        <nav class="flex-1 overflow-y-auto py-1">
          <template x-if="channels.length === 0 && !channelsLoading">
            <p class="text-center text-gray-400 dark:text-gray-500 text-xs py-8 px-4 leading-relaxed">
              No channels yet.<br>Click + to create one.
            </p>
          </template>
          <template x-for="ch in channels" :key="ch.name">
            <button @click="selectChannel(ch.name)"
                    :class="selectedChannel === ch.name
                      ? 'bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300 border-r-2 border-indigo-500'
                      : 'text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'"
                    class="w-full text-left px-4 py-2.5 text-sm transition-colors flex items-center justify-between">
              <span class="font-medium truncate" x-text="ch.name"></span>
              <span class="text-xs rounded-full px-2 py-0.5 flex-shrink-0 ml-2"
                    :class="selectedChannel === ch.name
                      ? 'bg-indigo-100 dark:bg-indigo-900/50 text-indigo-600 dark:text-indigo-300'
                      : 'bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400'"
                    x-text="(ch.stats ? ch.stats.total : 0)"></span>
            </button>
          </template>
        </nav>
      </aside>

      <!-- Right: mobile nav + main -->
      <div class="flex flex-col flex-1 overflow-hidden">

        <!-- Mobile Channel Nav (hidden on md+) -->
        <div class="md:hidden bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 flex-shrink-0 overflow-x-auto">
          <div class="flex items-center gap-1.5 px-3 py-2">
            <button @click="showNewChannel = true"
                    class="text-xs px-3 py-1.5 rounded-full font-medium whitespace-nowrap transition-colors flex-shrink-0 border border-dashed border-gray-300 dark:border-gray-600 text-gray-500 dark:text-gray-400 hover:border-indigo-400 hover:text-indigo-600 dark:hover:text-indigo-400">
              + New
            </button>
            <button @click="selectedChannel = null"
                    :class="!selectedChannel ? 'bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300' : 'text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700'"
                    class="text-xs px-3 py-1.5 rounded-full font-medium whitespace-nowrap transition-colors flex-shrink-0">
              All
            </button>
            <template x-for="ch in channels" :key="ch.name">
              <button @click="selectChannel(ch.name)"
                      :class="selectedChannel === ch.name ? 'bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300' : 'text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700'"
                      class="text-xs px-3 py-1.5 rounded-full font-medium whitespace-nowrap transition-colors flex-shrink-0 flex items-center gap-1">
                <span x-text="ch.name"></span>
                <span class="opacity-60" x-text="ch.stats ? ch.stats.total : 0"></span>
              </button>
            </template>
          </div>
        </div>

        <!-- Main Panel -->
        <main class="flex-1 overflow-y-auto">

        <!-- Dashboard (no channel selected) -->
        <div x-show="!selectedChannel" class="p-6">
          <h2 class="text-xl font-semibold text-gray-800 dark:text-gray-200 mb-5">Dashboard</h2>

          <template x-if="channels.length === 0 && !channelsLoading">
            <div class="text-center py-24">
              <div class="text-5xl mb-4">&#128276;</div>
              <p class="text-base font-medium text-gray-500 dark:text-gray-400">No channels yet</p>
              <p class="text-sm mt-1 text-gray-400 dark:text-gray-500">Click <strong class="font-semibold">+</strong> in the sidebar to create a channel</p>
            </div>
          </template>

          <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            <template x-for="ch in channels" :key="ch.name">
              <div class="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-5 hover:shadow-md dark:hover:shadow-gray-900 transition-shadow">
                <div class="flex items-start justify-between mb-3">
                  <div class="flex-1 min-w-0 cursor-pointer" @click="selectChannel(ch.name)">
                    <h3 class="font-semibold text-gray-900 dark:text-gray-100 text-sm truncate" x-text="ch.name"></h3>
                    <p class="text-xs text-gray-400 dark:text-gray-500 mt-0.5">
                      Created <span x-text="relativeTime(ch.createdAt)"></span>
                    </p>
                  </div>
                  <button @click.stop="confirmDeleteChannel(ch.name)"
                          :class="deleteConfirm['ch_' + ch.name]
                            ? 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400 hover:bg-red-200 dark:hover:bg-red-900/50'
                            : 'bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-600'"
                          class="text-xs px-2 py-1 rounded-lg transition-colors flex-shrink-0 ml-2 font-medium">
                    <span x-text="deleteConfirm['ch_' + ch.name] ? 'Confirm?' : 'Delete'"></span>
                  </button>
                </div>

                <div class="flex items-center gap-4 mb-3 cursor-pointer" @click="selectChannel(ch.name)">
                  <div class="text-center">
                    <div class="text-2xl font-bold text-gray-900 dark:text-gray-100" x-text="ch.stats ? ch.stats.total : '-'"></div>
                    <div class="text-xs text-gray-500 dark:text-gray-400">Active</div>
                  </div>
                  <div class="text-center">
                    <div class="text-2xl font-bold text-gray-400 dark:text-gray-500" x-text="ch.totalSent"></div>
                    <div class="text-xs text-gray-500 dark:text-gray-400">Total Sent</div>
                  </div>
                </div>

                <template x-if="ch.stats">
                  <div class="flex gap-1.5 flex-wrap">
                    <template x-if="ch.stats.byType.info > 0">
                      <span class="text-xs bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400 px-2 py-0.5 rounded-full">
                        info <span x-text="ch.stats.byType.info"></span>
                      </span>
                    </template>
                    <template x-if="ch.stats.byType.success > 0">
                      <span class="text-xs bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400 px-2 py-0.5 rounded-full">
                        success <span x-text="ch.stats.byType.success"></span>
                      </span>
                    </template>
                    <template x-if="ch.stats.byType.warning > 0">
                      <span class="text-xs bg-yellow-100 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-400 px-2 py-0.5 rounded-full">
                        warning <span x-text="ch.stats.byType.warning"></span>
                      </span>
                    </template>
                    <template x-if="ch.stats.byType.error > 0">
                      <span class="text-xs bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400 px-2 py-0.5 rounded-full">
                        error <span x-text="ch.stats.byType.error"></span>
                      </span>
                    </template>
                    <template x-if="ch.stats.total === 0">
                      <span class="text-xs text-gray-400 dark:text-gray-500 italic">No active notifications</span>
                    </template>
                  </div>
                </template>
              </div>
            </template>
          </div>
        </div>

        <!-- Channel Detail -->
        <div x-show="selectedChannel" class="flex flex-col h-full">

          <!-- Channel Header -->
          <div class="bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 px-6 py-4 flex-shrink-0">
            <div class="flex items-center justify-between mb-3">
              <div class="flex items-center gap-3 min-w-0">
                <button @click="selectedChannel = null"
                        class="text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors flex-shrink-0"
                        title="Back to dashboard">
                  <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7"/>
                  </svg>
                </button>
                <div class="min-w-0">
                  <h2 class="text-lg font-semibold text-gray-900 dark:text-gray-100 truncate" x-text="selectedChannel"></h2>
                  <div class="flex items-center gap-2 flex-wrap mt-0.5" x-show="currentStats !== null">
                    <span class="text-xs text-gray-500 dark:text-gray-400">
                      <span class="font-semibold text-gray-700 dark:text-gray-300" x-text="currentStats ? currentStats.total : 0"></span> active
                    </span>
                    <template x-if="currentStats && currentStats.byType.info > 0">
                      <span class="text-xs bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400 px-1.5 py-0.5 rounded">info <span x-text="currentStats.byType.info"></span></span>
                    </template>
                    <template x-if="currentStats && currentStats.byType.success > 0">
                      <span class="text-xs bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400 px-1.5 py-0.5 rounded">success <span x-text="currentStats.byType.success"></span></span>
                    </template>
                    <template x-if="currentStats && currentStats.byType.warning > 0">
                      <span class="text-xs bg-yellow-100 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-400 px-1.5 py-0.5 rounded">warning <span x-text="currentStats.byType.warning"></span></span>
                    </template>
                    <template x-if="currentStats && currentStats.byType.error > 0">
                      <span class="text-xs bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400 px-1.5 py-0.5 rounded">error <span x-text="currentStats.byType.error"></span></span>
                    </template>
                  </div>
                </div>
              </div>

              <div class="flex items-center gap-2 flex-shrink-0">
                <button @click="openSendModal(selectedChannel)"
                        class="bg-indigo-600 hover:bg-indigo-700 text-white text-xs px-3 py-1.5 rounded-lg font-medium transition-colors">
                  + Send
                </button>
                <button @click="confirmClearChannel()"
                        :class="deleteConfirm['clear_' + selectedChannel]
                          ? 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400 border-red-200 dark:border-red-800 hover:bg-red-200 dark:hover:bg-red-900/50'
                          : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700'"
                        class="border text-xs px-3 py-1.5 rounded-lg font-medium transition-colors">
                  <span x-text="deleteConfirm['clear_' + selectedChannel] ? 'Confirm Clear All?' : 'Clear All'"></span>
                </button>
              </div>
            </div>

            <!-- Filter Bar -->
            <div class="flex items-center gap-2 flex-wrap">
              <select x-model="filterType" @change="reloadNotifications()"
                      class="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2.5 py-1.5 text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-indigo-500">
                <option value="">All Types</option>
                <option value="info">Info</option>
                <option value="success">Success</option>
                <option value="warning">Warning</option>
                <option value="error">Error</option>
              </select>
              <select x-model="filterOrder" @change="reloadNotifications()"
                      class="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2.5 py-1.5 text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-indigo-500">
                <option value="desc">Newest First</option>
                <option value="asc">Oldest First</option>
              </select>
              <div class="flex items-center gap-1.5">
                <input x-model.number="filterLimit" @change="reloadNotifications()"
                       type="number" min="1" max="100"
                       class="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2.5 py-1.5 w-16 text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent">
                <span class="text-xs text-gray-400 dark:text-gray-500">per page</span>
              </div>
            </div>
          </div>

          <!-- Notifications List -->
          <div class="flex-1 overflow-y-auto p-6">

            <!-- Loading Spinner -->
            <template x-if="notifLoading && notifications.length === 0">
              <div class="flex justify-center py-16">
                <svg class="w-8 h-8 animate-spin text-indigo-500" fill="none" viewBox="0 0 24 24">
                  <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
                  <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path>
                </svg>
              </div>
            </template>

            <!-- Empty State -->
            <template x-if="!notifLoading && notifications.length === 0">
              <div class="text-center py-20">
                <div class="text-4xl mb-3">&#128235;</div>
                <p class="text-base font-medium text-gray-500 dark:text-gray-400">No notifications</p>
                <p class="text-sm mt-1 text-gray-400 dark:text-gray-500"
                   x-text="filterType ? 'No ' + filterType + ' notifications in this channel' : 'This channel has no notifications yet'"></p>
              </div>
            </template>

            <!-- Notification Cards -->
            <div class="space-y-3">
              <template x-for="notif in notifications" :key="notif.id">
                <div class="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-4 hover:shadow-sm dark:hover:shadow-gray-900 transition-shadow">
                  <div class="flex items-start gap-3">
                    <div class="flex-1 min-w-0">
                      <div class="flex items-center gap-2 flex-wrap mb-1.5">
                        <span class="text-xs font-semibold px-2 py-0.5 rounded-full"
                              :class="typeBadgeClass(notif.type)"
                              x-text="notif.type"></span>
                        <span class="text-xs text-gray-400 dark:text-gray-500" x-text="relativeTime(notif.createdAt)"></span>
                        <span class="text-xs text-gray-300 dark:text-gray-600">&#183;</span>
                        <span class="text-xs text-gray-400 dark:text-gray-500">expires <span x-text="relativeExpiry(notif.expiresAt)"></span></span>
                      </div>
                      <h3 class="font-semibold text-gray-900 dark:text-gray-100 text-sm truncate" x-text="notif.title"></h3>
                      <div class="notif-body text-sm text-gray-600 dark:text-gray-400 mt-0.5 line-clamp-2" x-html="notif.body"></div>

                      <!-- JSON Data Collapsible -->
                      <template x-if="notif.data && Object.keys(notif.data).length > 0">
                        <div class="mt-2">
                          <button @click="toggleData(notif.id)"
                                  class="text-xs text-indigo-500 hover:text-indigo-700 dark:hover:text-indigo-300 font-medium flex items-center gap-1 transition-colors">
                            <svg class="w-3 h-3 transition-transform duration-200"
                                 :class="expandedData.includes(notif.id) ? 'rotate-90' : ''"
                                 fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"/>
                            </svg>
                            <span x-text="expandedData.includes(notif.id) ? 'Hide data' : 'Show data'"></span>
                          </button>
                          <pre x-show="expandedData.includes(notif.id)"
                               x-transition
                               class="mt-1.5 text-xs bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg p-3 overflow-x-auto text-gray-700 dark:text-gray-300 font-mono"
                               x-text="JSON.stringify(notif.data, null, 2)"></pre>
                        </div>
                      </template>
                    </div>

                    <!-- Actions -->
                    <div class="flex items-center gap-1 flex-shrink-0">
                      <button @click="openEditModal(notif)"
                              class="text-xs px-2 py-1.5 rounded-lg transition-colors font-medium text-gray-300 dark:text-gray-600 hover:text-indigo-500 dark:hover:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-900/20"
                              title="Edit">
                        &#9998;
                      </button>
                      <button @click="confirmDeleteNotif(notif.id)"
                              :class="deleteConfirm['notif_' + notif.id]
                                ? 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400 hover:bg-red-200 dark:hover:bg-red-900/50'
                                : 'text-gray-300 dark:text-gray-600 hover:text-red-500 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20'"
                              class="text-xs px-2 py-1.5 rounded-lg transition-colors font-medium">
                        <span x-text="deleteConfirm['notif_' + notif.id] ? 'Confirm?' : '&#10005;'"></span>
                      </button>
                    </div>
                  </div>

                  <!-- ID Footer -->
                  <div class="mt-2.5 pt-2 border-t border-gray-50 dark:border-gray-700/50">
                    <span class="text-xs text-gray-300 dark:text-gray-600 font-mono select-all" x-text="notif.id"></span>
                  </div>
                </div>
              </template>
            </div>

            <!-- Load More -->
            <template x-if="notifHasMore">
              <div class="text-center mt-4">
                <button @click="loadMore()"
                        :disabled="notifLoading"
                        class="bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 text-sm px-6 py-2 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50 transition-colors">
                  <span x-show="!notifLoading">Load more</span>
                  <span x-show="notifLoading">Loading&#8230;</span>
                </button>
              </div>
            </template>
          </div>
        </div>
        </main>
      </div>
    </div>
  </div>

  <!-- Send Modal -->
  <div x-show="showSend"
       x-cloak
       x-transition:enter="transition ease-out duration-200"
       x-transition:enter-start="opacity-0"
       x-transition:enter-end="opacity-100"
       x-transition:leave="transition ease-in duration-150"
       x-transition:leave-start="opacity-100"
       x-transition:leave-end="opacity-0"
       class="fixed inset-0 bg-black bg-opacity-50 z-40 flex items-center justify-center p-4"
       @click.self="showSend = false">
    <div class="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl w-full max-w-lg"
         x-transition:enter="transition ease-out duration-200"
         x-transition:enter-start="opacity-0 scale-95"
         x-transition:enter-end="opacity-100 scale-100"
         @click.stop>
      <div class="flex items-center justify-between px-6 py-4 border-b border-gray-100 dark:border-gray-700">
        <h2 class="text-base font-semibold text-gray-900 dark:text-gray-100">Send Notification</h2>
        <button @click="showSend = false" class="text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors">
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/>
          </svg>
        </button>
      </div>
      <form @submit.prevent="submitSend()" class="px-6 py-5 space-y-4">
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
            Channels <span class="text-gray-400 dark:text-gray-500 font-normal">(comma-separated; leave empty to send to all)</span>
          </label>
          <input x-model="sendForm.channels" type="text" placeholder="app1, app2 \u2014 or leave empty for all channels"
                 class="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent" />
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Title <span class="text-red-500">*</span></label>
          <input x-model="sendForm.title" type="text" required maxlength="255" placeholder="Notification title"
                 class="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent" />
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Body <span class="text-red-500">*</span></label>
          <div id="send-body-editor"></div>
          <p class="text-xs text-gray-400 dark:text-gray-500 mt-1">Supports <strong>bold</strong>, <em>italic</em>, links, and lists. HTML is stored and rendered as-is.</p>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Type</label>
            <select x-model="sendForm.type"
                    class="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-indigo-500">
              <option value="info">Info</option>
              <option value="success">Success</option>
              <option value="warning">Warning</option>
              <option value="error">Error</option>
            </select>
          </div>
          <div>
            <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">TTL (seconds)</label>
            <input x-model.number="sendForm.ttl" type="number" min="1" placeholder="604800"
                   class="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent" />
          </div>
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
            Data <span class="text-gray-400 dark:text-gray-500 font-normal">(JSON, optional)</span>
          </label>
          <textarea x-model="sendForm.data" rows="2" placeholder='{"key": "value"}'
                    class="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm font-mono bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent resize-none"></textarea>
        </div>
        <div class="flex justify-end gap-3 pt-1">
          <button type="button" @click="showSend = false"
                  class="text-sm px-4 py-2 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors">
            Cancel
          </button>
          <button type="submit" :disabled="submitLoading"
                  class="text-sm px-5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium disabled:opacity-50 transition-colors">
            <span x-text="submitLoading ? 'Sending\u2026' : 'Send'"></span>
          </button>
        </div>
      </form>
    </div>
  </div>

  <!-- New Channel Modal -->
  <div x-show="showNewChannel"
       x-cloak
       x-transition:enter="transition ease-out duration-200"
       x-transition:enter-start="opacity-0"
       x-transition:enter-end="opacity-100"
       x-transition:leave="transition ease-in duration-150"
       x-transition:leave-start="opacity-100"
       x-transition:leave-end="opacity-0"
       class="fixed inset-0 bg-black bg-opacity-50 z-40 flex items-center justify-center p-4"
       @click.self="showNewChannel = false">
    <div class="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl w-full max-w-sm"
         x-transition:enter="transition ease-out duration-200"
         x-transition:enter-start="opacity-0 scale-95"
         x-transition:enter-end="opacity-100 scale-100"
         @click.stop>
      <div class="flex items-center justify-between px-6 py-4 border-b border-gray-100 dark:border-gray-700">
        <h2 class="text-base font-semibold text-gray-900 dark:text-gray-100">New Channel</h2>
        <button @click="showNewChannel = false" class="text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors">
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/>
          </svg>
        </button>
      </div>
      <form @submit.prevent="submitNewChannel()" class="px-6 py-5 space-y-4">
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
            Channel name <span class="text-red-500">*</span>
          </label>
          <input x-model="newChannelForm.name" type="text" required placeholder="my-channel"
                 class="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent" />
          <p class="text-xs text-gray-400 dark:text-gray-500 mt-1">Lowercase letters, numbers, and hyphens</p>
        </div>
        <div class="flex justify-end gap-3 pt-1">
          <button type="button" @click="showNewChannel = false"
                  class="text-sm px-4 py-2 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors">
            Cancel
          </button>
          <button type="submit" :disabled="newChannelLoading"
                  class="text-sm px-5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium disabled:opacity-50 transition-colors">
            <span x-text="newChannelLoading ? 'Creating\u2026' : 'Create'"></span>
          </button>
        </div>
      </form>
    </div>
  </div>

  <!-- Edit Notification Modal -->
  <div x-show="showEdit"
       x-cloak
       x-transition:enter="transition ease-out duration-200"
       x-transition:enter-start="opacity-0"
       x-transition:enter-end="opacity-100"
       x-transition:leave="transition ease-in duration-150"
       x-transition:leave-start="opacity-100"
       x-transition:leave-end="opacity-0"
       class="fixed inset-0 bg-black bg-opacity-50 z-40 flex items-center justify-center p-4"
       @click.self="showEdit = false">
    <div class="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl w-full max-w-lg"
         x-transition:enter="transition ease-out duration-200"
         x-transition:enter-start="opacity-0 scale-95"
         x-transition:enter-end="opacity-100 scale-100"
         @click.stop>
      <div class="flex items-center justify-between px-6 py-4 border-b border-gray-100 dark:border-gray-700">
        <h2 class="text-base font-semibold text-gray-900 dark:text-gray-100">Edit Notification</h2>
        <button @click="showEdit = false" class="text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors">
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/>
          </svg>
        </button>
      </div>
      <form @submit.prevent="submitEdit()" class="px-6 py-5 space-y-4">
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Title <span class="text-red-500">*</span></label>
          <input x-model="editForm.title" type="text" required maxlength="255"
                 class="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent" />
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Body <span class="text-red-500">*</span></label>
          <div id="edit-body-editor"></div>
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Type</label>
          <select x-model="editForm.type"
                  class="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-indigo-500">
            <option value="info">Info</option>
            <option value="success">Success</option>
            <option value="warning">Warning</option>
            <option value="error">Error</option>
          </select>
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
            Data <span class="text-gray-400 dark:text-gray-500 font-normal">(JSON, optional &#8212; clear to remove)</span>
          </label>
          <textarea x-model="editForm.data" rows="2" placeholder='{"key": "value"}'
                    class="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm font-mono bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent resize-none"></textarea>
        </div>
        <div class="flex justify-end gap-3 pt-1">
          <button type="button" @click="showEdit = false"
                  class="text-sm px-4 py-2 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors">
            Cancel
          </button>
          <button type="submit" :disabled="submitLoading"
                  class="text-sm px-5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium disabled:opacity-50 transition-colors">
            <span x-text="submitLoading ? 'Saving\u2026' : 'Save'"></span>
          </button>
        </div>
      </form>
    </div>
  </div>

  <script>
    function notifApp() {
      return {
        // Auth
        authenticated: false,
        authToken: null,
        loginForm: { username: '', password: '' },
        loginError: '',
        loginLoading: false,

        // Theme
        darkMode: false,

        // Data
        channels: [],
        selectedChannel: null,
        notifications: [],
        notifCursor: null,
        notifHasMore: false,
        currentStats: null,
        expandedData: [],

        // Filters
        filterType: '',
        filterOrder: 'desc',
        filterLimit: 20,

        // Loading states
        channelsLoading: false,
        notifLoading: false,
        submitLoading: false,
        newChannelLoading: false,

        // Modal visibility
        showSend: false,
        showNewChannel: false,
        showEdit: false,

        // Forms
        sendForm: { channels: '', title: '', body: '', type: 'info', ttl: '', data: '' },
        newChannelForm: { name: '' },
        editForm: { id: '', title: '', body: '', type: 'info', data: '' },

        toasts: [],
        deleteConfirm: {},
        _timer: null,
        _initialized: false,
        sendQuill: null,
        editQuill: null,

        async init() {
          // Prevent double-initialization (Alpine.js can call init() more than once)
          if (this._initialized) return;
          this._initialized = true;

          // Apply stored theme
          this.darkMode = document.documentElement.classList.contains('dark');

          // Restore session
          var stored = sessionStorage.getItem('authToken');
          if (stored) {
            this.authToken = stored;
            this.authenticated = true;
            await this.loadChannels();
            var self = this;
            this._timer = setInterval(function() { self.loadChannels(); }, 30000);
          }
        },

        toggleTheme() {
          this.darkMode = !this.darkMode;
          localStorage.setItem('theme', this.darkMode ? 'dark' : 'light');
          if (this.darkMode) {
            document.documentElement.classList.add('dark');
          } else {
            document.documentElement.classList.remove('dark');
          }
        },

        authHeader() {
          return { 'Authorization': 'Bearer ' + this.authToken };
        },

        handle401() {
          this.logout();
          this.toast('Session expired. Please sign in again.', 'error');
        },

        async submitLogin() {
          if (this.loginLoading) return;
          this.loginLoading = true;
          this.loginError = '';
          try {
            var res = await fetch('/auth/login', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(this.loginForm)
            });
            var json = await res.json();
            if (json.success) {
              this.authToken = json.data.token;
              sessionStorage.setItem('authToken', this.authToken);
              this.authenticated = true;
              this.loginForm = { username: '', password: '' };
              await this.loadChannels();
              var self = this;
              this._timer = setInterval(function() { self.loadChannels(); }, 30000);
            } else {
              this.loginError = json.error.message || 'Invalid credentials';
            }
          } catch (e) {
            this.loginError = 'Connection error. Please try again.';
          } finally {
            this.loginLoading = false;
          }
        },

        logout() {
          sessionStorage.removeItem('authToken');
          this.authToken = null;
          this.authenticated = false;
          this.channels = [];
          this.selectedChannel = null;
          this.notifications = [];
          if (this._timer) { clearInterval(this._timer); this._timer = null; }
        },

        async loadChannels() {
          if (this.channelsLoading) return; // Prevent concurrent duplicate calls
          this.channelsLoading = true;
          try {
            var res = await fetch('/channels', {
              headers: this.authHeader()
            });
            if (res.status === 401) { this.handle401(); return; }
            var json = await res.json();
            if (json.success) {
              this.channels = json.data;
              if (this.selectedChannel) {
                var sel = this.selectedChannel;
                var ch = this.channels.find(function(c) { return c.name === sel; });
                if (ch && ch.stats) this.currentStats = ch.stats;
              }
            } else {
              this.toast(json.error.message, 'error');
            }
          } catch (e) {
            this.toast('Failed to load channels', 'error');
          } finally {
            this.channelsLoading = false;
          }
        },

        async selectChannel(name) {
          this.selectedChannel = name;
          this.notifications = [];
          this.notifCursor = null;
          this.notifHasMore = false;
          this.filterType = '';
          this.filterOrder = 'desc';
          this.filterLimit = 20;
          this.expandedData = [];
          this.currentStats = null;
          var ch = this.channels.find(function(c) { return c.name === name; });
          if (ch && ch.stats) this.currentStats = ch.stats;
          await this.loadNotifications(false);
        },

        async loadNotifications(append) {
          if (!this.selectedChannel) return;
          this.notifLoading = true;
          try {
            var params = new URLSearchParams({
              limit: String(this.filterLimit || 20),
              order: this.filterOrder
            });
            if (this.filterType) params.set('type', this.filterType);
            if (append && this.notifCursor) params.set('cursor', this.notifCursor);

            var res = await fetch('/notifications/' + this.selectedChannel + '?' + params.toString());
            var json = await res.json();
            if (json.success) {
              this.notifications = append ? this.notifications.concat(json.data) : json.data;
              this.notifCursor = json.meta.cursor || null;
              this.notifHasMore = json.meta.hasMore;
            } else {
              this.toast(json.error.message, 'error');
            }
          } catch (e) {
            this.toast('Failed to load notifications', 'error');
          } finally {
            this.notifLoading = false;
          }
        },

        async reloadNotifications() {
          this.notifCursor = null;
          this.notifications = [];
          await this.loadNotifications(false);
        },

        async loadMore() {
          await this.loadNotifications(true);
        },

        openSendModal(channel) {
          this.sendForm = { channels: channel || '', title: '', body: '', type: 'info', ttl: '', data: '' };
          this.showSend = true;
          this.$nextTick(() => {
            var el = document.getElementById('send-body-editor');
            if (!el) return;
            if (!this.sendQuill) {
              this.sendQuill = new Quill(el, {
                theme: 'snow',
                placeholder: 'Notification message\u2026',
                modules: { toolbar: [
                  ['bold', 'italic', 'underline'],
                  [{ list: 'ordered' }, { list: 'bullet' }],
                  ['link', 'clean']
                ]}
              });
              this.sendQuill.on('text-change', () => {
                this.sendForm.body = this.sendQuill.root.innerHTML;
              });
            } else {
              this.sendQuill.root.innerHTML = '';
            }
          });
        },

        async submitSend() {
          if (this.submitLoading) return;
          // Sync Quill HTML to form body
          if (this.sendQuill) {
            this.sendForm.body = this.sendQuill.root.innerHTML;
          }
          if (!this.sendForm.title.trim()) {
            this.toast('Title is required', 'error'); return;
          }
          if (!this.sendQuill || this.sendQuill.getText().trim() === '') {
            this.toast('Body is required', 'error'); return;
          }
          this.submitLoading = true;
          var parsedData = undefined;
          if (this.sendForm.data.trim()) {
            try { parsedData = JSON.parse(this.sendForm.data); }
            catch (e) {
              this.toast('Invalid JSON in data field', 'error');
              this.submitLoading = false;
              return;
            }
          }
          var channels = this.sendForm.channels.split(',').map(function(s) { return s.trim(); }).filter(function(s) { return s.length > 0; });
          var payload = {
            title: this.sendForm.title,
            body: this.sendForm.body,
            type: this.sendForm.type
          };
          if (channels.length > 0) payload.channels = channels;
          if (this.sendForm.ttl) payload.ttl = Number(this.sendForm.ttl);
          if (parsedData !== undefined) payload.data = parsedData;

          try {
            var res = await fetch('/broadcast', {
              method: 'POST',
              headers: Object.assign({ 'Content-Type': 'application/json' }, this.authHeader()),
              body: JSON.stringify(payload)
            });
            if (res.status === 401) { this.handle401(); return; }
            var json = await res.json();
            if (json.success) {
              this.toast('Sent to ' + json.data.sent + ' channel(s)');
              this.showSend = false;
              await this.loadChannels();
              if (this.selectedChannel) await this.reloadNotifications();
            } else {
              this.toast(json.error.message, 'error');
            }
          } catch (e) {
            this.toast('Failed to send notification', 'error');
          } finally {
            this.submitLoading = false;
          }
        },

        async submitNewChannel() {
          if (this.newChannelLoading) return;
          this.newChannelLoading = true;
          var name = this.newChannelForm.name.trim();
          try {
            var res = await fetch('/channels', {
              method: 'POST',
              headers: Object.assign({ 'Content-Type': 'application/json' }, this.authHeader()),
              body: JSON.stringify({ name: name })
            });
            if (res.status === 401) { this.handle401(); return; }
            var json = await res.json();
            if (json.success) {
              this.toast('Channel "' + name + '" created');
              this.showNewChannel = false;
              this.newChannelForm = { name: '' };
              await this.loadChannels();
              await this.selectChannel(name);
            } else {
              this.toast(json.error.message, 'error');
            }
          } catch (e) {
            this.toast('Failed to create channel', 'error');
          } finally {
            this.newChannelLoading = false;
          }
        },

        confirmDeleteNotif(id) {
          var key = 'notif_' + id;
          if (this.deleteConfirm[key]) {
            clearTimeout(this.deleteConfirm[key]);
            delete this.deleteConfirm[key];
            this.deleteNotifAction(id);
          } else {
            var self = this;
            this.deleteConfirm[key] = setTimeout(function() { delete self.deleteConfirm[key]; }, 3000);
          }
        },

        async deleteNotifAction(id) {
          if (!this.selectedChannel) return;
          try {
            var res = await fetch('/notifications/' + this.selectedChannel + '/' + id, {
              method: 'DELETE',
              headers: this.authHeader()
            });
            if (res.status === 401) { this.handle401(); return; }
            var json = await res.json();
            if (json.success) {
              this.notifications = this.notifications.filter(function(n) { return n.id !== id; });
              this.toast('Notification deleted');
              await this.loadChannels();
            } else {
              this.toast(json.error.message, 'error');
            }
          } catch (e) {
            this.toast('Failed to delete notification', 'error');
          }
        },

        confirmClearChannel() {
          var key = 'clear_' + this.selectedChannel;
          if (this.deleteConfirm[key]) {
            clearTimeout(this.deleteConfirm[key]);
            delete this.deleteConfirm[key];
            this.clearChannelAction();
          } else {
            var self = this;
            this.deleteConfirm[key] = setTimeout(function() { delete self.deleteConfirm[key]; }, 3000);
          }
        },

        async clearChannelAction() {
          if (!this.selectedChannel) return;
          try {
            var res = await fetch('/notifications/' + this.selectedChannel, {
              method: 'DELETE',
              headers: this.authHeader()
            });
            if (res.status === 401) { this.handle401(); return; }
            var json = await res.json();
            if (json.success) {
              this.notifications = [];
              this.notifCursor = null;
              this.notifHasMore = false;
              this.toast('Cleared ' + json.data.deleted + ' notification(s)');
              await this.loadChannels();
            } else {
              this.toast(json.error.message, 'error');
            }
          } catch (e) {
            this.toast('Failed to clear channel', 'error');
          }
        },

        confirmDeleteChannel(name) {
          var key = 'ch_' + name;
          if (this.deleteConfirm[key]) {
            clearTimeout(this.deleteConfirm[key]);
            delete this.deleteConfirm[key];
            this.deleteChannelAction(name);
          } else {
            var self = this;
            this.deleteConfirm[key] = setTimeout(function() { delete self.deleteConfirm[key]; }, 3000);
          }
        },

        async deleteChannelAction(name) {
          try {
            var res = await fetch('/channels/' + name, {
              method: 'DELETE',
              headers: this.authHeader()
            });
            if (res.status === 401) { this.handle401(); return; }
            var json = await res.json();
            if (json.success) {
              if (this.selectedChannel === name) this.selectedChannel = null;
              this.toast('Channel "' + name + '" deleted');
              await this.loadChannels();
            } else {
              this.toast(json.error.message, 'error');
            }
          } catch (e) {
            this.toast('Failed to delete channel', 'error');
          }
        },

        toggleData(id) {
          var idx = this.expandedData.indexOf(id);
          if (idx >= 0) {
            this.expandedData.splice(idx, 1);
          } else {
            this.expandedData.push(id);
          }
        },

        openEditModal(notif) {
          this.editForm = {
            id: notif.id,
            title: notif.title,
            body: notif.body,
            type: notif.type,
            data: notif.data ? JSON.stringify(notif.data, null, 2) : ''
          };
          this.showEdit = true;
          this.$nextTick(() => {
            var el = document.getElementById('edit-body-editor');
            if (!el) return;
            if (!this.editQuill) {
              this.editQuill = new Quill(el, {
                theme: 'snow',
                modules: { toolbar: [
                  ['bold', 'italic', 'underline'],
                  [{ list: 'ordered' }, { list: 'bullet' }],
                  ['link', 'clean']
                ]}
              });
              this.editQuill.on('text-change', () => {
                this.editForm.body = this.editQuill.root.innerHTML;
              });
            }
            // Load existing body HTML into the editor
            this.editQuill.root.innerHTML = notif.body || '';
          });
        },

        async submitEdit() {
          if (this.submitLoading) return;
          // Sync Quill HTML to form body
          if (this.editQuill) {
            this.editForm.body = this.editQuill.root.innerHTML;
          }
          if (!this.editForm.title.trim()) {
            this.toast('Title is required', 'error'); return;
          }
          if (!this.editQuill || this.editQuill.getText().trim() === '') {
            this.toast('Body is required', 'error'); return;
          }
          this.submitLoading = true;
          var parsedData = null;
          if (this.editForm.data.trim()) {
            try { parsedData = JSON.parse(this.editForm.data); }
            catch (e) {
              this.toast('Invalid JSON in data field', 'error');
              this.submitLoading = false;
              return;
            }
          }
          var payload = {
            title: this.editForm.title,
            body: this.editForm.body,
            type: this.editForm.type,
            data: parsedData
          };
          try {
            var res = await fetch('/notifications/' + this.selectedChannel + '/' + this.editForm.id, {
              method: 'PATCH',
              headers: Object.assign({ 'Content-Type': 'application/json' }, this.authHeader()),
              body: JSON.stringify(payload)
            });
            if (res.status === 401) { this.handle401(); return; }
            var json = await res.json();
            if (json.success) {
              var updatedId = json.data.id;
              var updatedNotif = json.data;
              this.notifications = this.notifications.map(function(n) {
                return n.id === updatedId ? updatedNotif : n;
              });
              this.toast('Notification updated');
              this.showEdit = false;
            } else {
              this.toast(json.error.message, 'error');
            }
          } catch (e) {
            this.toast('Failed to update notification', 'error');
          } finally {
            this.submitLoading = false;
          }
        },

        toast(message, type) {
          var t = type || 'success';
          var id = Date.now() + Math.random();
          this.toasts.push({ id: id, message: message, type: t });
          var self = this;
          setTimeout(function() {
            self.toasts = self.toasts.filter(function(x) { return x.id !== id; });
          }, 4000);
        },

        relativeTime(ts) {
          var diff = Date.now() - ts;
          var secs = Math.floor(diff / 1000);
          if (secs < 60) return 'just now';
          var mins = Math.floor(secs / 60);
          if (mins < 60) return mins + 'm ago';
          var hours = Math.floor(mins / 60);
          if (hours < 24) return hours + 'h ago';
          var days = Math.floor(hours / 24);
          return days + 'd ago';
        },

        relativeExpiry(ts) {
          var diff = ts - Date.now();
          if (diff <= 0) return 'expired';
          var secs = Math.floor(diff / 1000);
          if (secs < 60) return 'in ' + secs + 's';
          var mins = Math.floor(secs / 60);
          if (mins < 60) return 'in ' + mins + 'm';
          var hours = Math.floor(mins / 60);
          if (hours < 24) return 'in ' + hours + 'h';
          var days = Math.floor(hours / 24);
          return 'in ' + days + 'd';
        },

        typeBadgeClass(type) {
          var map = {
            info: 'bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400',
            success: 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400',
            warning: 'bg-yellow-100 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-400',
            error: 'bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400'
          };
          return map[type] || 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300';
        }
      };
    }
  </script>
</body>
</html>`;
}

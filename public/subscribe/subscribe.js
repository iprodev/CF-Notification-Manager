// Subscribe page: /subscribe/?channels=a,b turns on push notifications for those channels.
import { NotificationClient } from '/sdk/NotificationClient.js';

const CHANNEL = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const STORE = 'nm.subscribe.channels';
const $ = (id) => document.getElementById(id);
const client = new NotificationClient(location.origin);
const SW = '/sw.js';

function fromQuery() {
  const raw = new URLSearchParams(location.search).get('channels') ?? '';
  return [
    ...new Set(
      raw
        .split(',')
        .map((c) => c.trim().toLowerCase())
        .filter((c) => CHANNEL.test(c)),
    ),
  ].slice(0, 50);
}

function stored() {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? '[]').filter((c) => CHANNEL.test(c));
  } catch {
    return [];
  }
}

// A web app opened from the Home Screen starts at /subscribe/ without the query, so remember it.
let channels = fromQuery();
if (channels.length) localStorage.setItem(STORE, JSON.stringify(channels));
else channels = stored();

function status(text, kind = '') {
  $('status').textContent = text;
  $('status').className = kind;
}

function selected() {
  return [...document.querySelectorAll('input[name=channel]:checked')].map((i) => i.value);
}

function renderChannels(subscribed) {
  const box = $('channels');
  box.replaceChildren();
  for (const ch of channels) {
    const label = document.createElement('label');
    label.className = 'ch';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.name = 'channel';
    input.value = ch;
    input.checked = subscribed.length === 0 || subscribed.includes(ch);
    const name = document.createElement('span');
    name.textContent = ch;
    name.dir = 'auto';
    label.append(input, name);
    box.append(label);
  }
}

async function refresh() {
  const s = await client.pushStatus({ serviceWorker: SW });
  const ios =
    /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  $('ios').hidden = !(ios && !standalone);
  $('unsupported').hidden = s.supported || (ios && !standalone);
  $('enable').disabled = !s.supported;
  $('enable').textContent = s.subscribed ? 'Save channels' : 'Turn on notifications';
  $('disable').hidden = !s.subscribed;
  renderChannels(s.subscribed ? s.channels : []);
  if (s.subscribed) status('Notifications are on for this device.', 'ok');
  else if (s.permission === 'denied')
    status('Notifications are blocked. Allow them in the browser settings for this site.', 'err');
}

$('enable').addEventListener('click', async () => {
  const chosen = selected();
  if (chosen.length === 0) return status('Choose at least one channel.', 'err');
  $('enable').disabled = true;
  status('Turning on…');
  try {
    const res = await client.subscribePush(chosen, { serviceWorker: SW });
    await refresh();
    status(
      res.missing.length
        ? `Notifications are on. Not available yet: ${res.missing.join(', ')}.`
        : 'Notifications are on for this device.',
      'ok',
    );
  } catch (err) {
    status(
      err.code === 'PERMISSION_DENIED' ? 'Notifications were not allowed.' : `Could not turn on: ${err.message}`,
      'err',
    );
  } finally {
    $('enable').disabled = false;
  }
});

$('disable').addEventListener('click', async () => {
  try {
    await client.unsubscribePush({ serviceWorker: SW });
    await refresh();
    status('Notifications are off for this device.');
  } catch (err) {
    status(`Could not turn off: ${err.message}`, 'err');
  }
});

async function telegram() {
  try {
    const { telegram: tg } = await client.pushConfig();
    if (!tg.enabled || !tg.link) return;
    const list = $('tg-links');
    for (const ch of channels) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = `${tg.link}?start=${encodeURIComponent(ch)}`;
      a.rel = 'noopener';
      a.textContent = `${ch} in Telegram →`;
      li.append(a);
      list.append(li);
    }
    $('telegram').hidden = false;
  } catch {
    /* Telegram is optional */
  }
}

if (channels.length === 0) {
  $('none').hidden = false;
  $('example').textContent = `${location.origin}/subscribe/?channels=my-shop,news`;
} else {
  $('push').hidden = false;
  refresh().catch((err) => status(err.message, 'err'));
  telegram();
}

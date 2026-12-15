// Espace salon : connexion, agenda du jour, liste des rendez-vous, fichier clients (salon-clients.js),
// fermetures, fréquentation, et les réglages que la coiffeuse fait elle-même (tarifs, horaires, photos : salon-reglages.js).
// Rien n'est chargé tant que la coiffeuse n'est pas connectée ; ensuite tout arrive en direct.

import {
  h, icon, api, animate, readPageData, debounce, addDays, addMonths, daysInMonth, mondayIndex, formatLong, formatShort,
  formatMonth, capitalize, pad2, fromMinutes, toMinutes, frTime, durationLabel, euros,
} from './lib.js';
import { createSettingsViews, preparePhoto } from './salon-reglages.js';
import { createEventView } from './salon-evenement.js';
import { createClientsView } from './salon-clients.js';
import { createMailsView } from './salon-mails.js';
import { createStaffView } from './salon-equipe.js';

const root = document.querySelector('[data-salon]');
const toastBox = document.querySelector('[data-toasts]');
const config = readPageData();
const BASE_TITLE = document.title;
const ALERTS_KEY = 'salon-alertes';

const state = {
  today: '',
  nowMinutes: 0,
  bookings: [],
  closures: [],
  clients: {}, // notes et « ne plus reprendre », par clé de fiche
  staff: [], // les employées : une ligne chacune dans l'agenda, après celle de la coiffeuse
  holidays: { auto: true, list: [] }, // jours fériés à venir, fermés d'office sauf ceux qu'elle ouvre
  tab: 'day',
  day: '',
  filter: 'upcoming',
  search: '',
  fresh: new Set(), // rendez-vous à mettre en évidence quelques secondes
  alerts: readAlertsPreference(),
};

const refs = {};
// Le compte a-t-il un identifiant ? (Un compte créé avant leur arrivée n'a qu'un mot de passe.)
let accountHasUsername = true;
let source = null;
let clock = null;
let detail = null;
let audio = null;

// ── Petits outils ─────────────────────────────────────────────────────────

/** 0 = dimanche … 6 = samedi, comme les horaires de la configuration. */
const weekday = date => (mondayIndex(date) + 1) % 7;
const isActive = booking => booking.status !== 'cancelled';
const byTime = (a, b) => a.date.localeCompare(b.date) || a.start - b.start;
const bookingsOn = date => state.bookings.filter(b => b.date === date).sort(byTime);
const telHref = phone => `tel:${phone.replace(/[^\d+]/g, '')}`;
const hoursLabel = booking => `${frTime(booking.start)} – ${frTime(booking.start + booking.duration)}`;
const whenLabel = booking => `${capitalize(formatLong(booking.date))} à ${frTime(booking.start)}`;
/** « Les deux rendez-vous auront lieu en même temps, avec Léa Dupont (10h00 – 10h30). » */
function overlapNote(date, time, duration, exceptId = '', staff = '') {
  const start = toMinutes(time);
  const others = state.bookings.filter(b => b.id !== exceptId && isActive(b) && b.date === date && staffIdOf(b) === staff
    && b.start < start + duration && start < b.start + b.duration);
  return `Les deux rendez-vous auront lieu en même temps${others.length ? `, avec ${others.map(b => `${b.name} (${hoursLabel(b)})`).join(', ')}` : ''}.`;
}

/** Les heures libres d'abord, puis celles où il faudrait superposer deux rendez-vous. */
function slotOptions(choices, wanted = '') {
  const options = list => list.map(s => h('option', { value: s.time, selected: s.time === wanted }, frTime(s.time)));
  const free = choices.filter(s => s.available);
  const busy = choices.filter(s => !s.available);
  return [
    free.length && h('optgroup', { label: 'Heures libres' }, ...options(free)),
    busy.length && h('optgroup', { label: 'Superposer à un autre rendez-vous' }, ...options(busy)),
  ].filter(Boolean);
}

/** Un SMS prêt à envoyer au client dont le salon annule le rendez-vous (sms:…?&body= : iPhone et Android). */
const cancelSms = booking => {
  const firstName = booking.name.split(' ')[0];
  const text = `Bonjour ${firstName}, désolée, je dois annuler votre rendez-vous du ${formatLong(booking.date)} à ${frTime(booking.start)}. `
    + `Vous pouvez en reprendre un sur ${location.origin}/reservation. ${config.owner || config.name}`;
  return `sms:${booking.phone.replace(/[^\d+]/g, '')}?&body=${encodeURIComponent(text)}`;
};
/** Le rendez-vous a commencé (son heure est passée). */
const started = booking => booking.date < state.today || (booking.date === state.today && booking.start <= state.nowMinutes);
const plural = (count, one, many) => `${count} ${count > 1 ? many : one}`;

/** La fermeture d'un jour : saisie par la coiffeuse (congés…), ou jour férié fermé d'office. */
function closureOn(date) {
  const saved = state.closures.find(c => c.date === date);
  if (saved) return saved;
  const holiday = state.holidays.list.find(day => day.date === date && !day.open);
  return holiday ? { date, reason: `jour férié (${holiday.name})` } : null;
}

/** Les lignes de l'agenda : la coiffeuse (id « »), puis ses employées. */
const OWNER = config.owner || 'La coiffeuse';
const people = () => [{ id: '', name: OWNER }, ...state.staff];
/** La ligne d'un rendez-vous (une employée supprimée entre-temps : celle de la coiffeuse). */
const staffIdOf = booking => (state.staff.some(p => p.id === booking.staff) ? booking.staff : '');
const staffName = booking => people().find(p => p.id === staffIdOf(booking)).name;

const STATUS = { pending: 'À confirmer', confirmed: 'Confirmé', cancelled: 'Annulé' };
const statusBadge = booking => h('span', { class: `badge badge--${booking.status}` }, STATUS[booking.status]);

function readAlertsPreference() {
  try {
    return localStorage.getItem(ALERTS_KEY) === 'oui';
  } catch {
    return false;
  }
}

function field({ id, label, optional = false, hint = '', control }) {
  control.id = id;
  if (hint) control.setAttribute('aria-describedby', `${id}-aide`);
  return h('div', { class: 'field' },
    h('label', { for: id }, label, optional ? h('span', { class: 'optional' }, ' (facultatif)') : null),
    control,
    hint ? h('p', { class: 'field-hint', id: `${id}-aide` }, hint) : null);
}

/** « 13 € », ou « dès 25 € » quand le prix dépend de la longueur des cheveux. */
const priceText = item => `${item.priceFrom ? 'dès ' : ''}${euros(item.price)}`;

function brand() {
  return h('a', { class: 'brand', href: '/', 'aria-label': `${config.name}, voir le site` }, config.name);
}

/** Appel réservé à une session connectée : une session expirée ramène à la connexion. */
async function call(path, options) {
  try {
    return await api(path, options);
  } catch (err) {
    if (err.status === 401) signedOut('Votre session a expiré. Reconnectez-vous.');
    throw err;
  }
}

// ── Messages ──────────────────────────────────────────────────────────────

function toast(message, { title = '', detail: more = '', action = null, type = '', duration = 6500 } = {}) {
  const box = h('div', { class: `toast${type ? ` toast--${type}` : ''}` });
  const dismiss = () => {
    if (!box.isConnected || box.classList.contains('is-leaving')) return;
    box.classList.add('is-leaving');
    setTimeout(() => box.remove(), 350);
  };
  box.append(...[
    title && h('strong', {}, title),
    h('span', {}, message),
    more && h('span', {}, more),
    action && h('button', { type: 'button', class: 'link', onclick: () => { action.run(); dismiss(); } }, action.label),
  ].filter(Boolean));
  toastBox.append(box);
  setTimeout(dismiss, duration);
}

/** Deux notes brèves, produites par le navigateur (aucun fichier son). */
function chime() {
  try {
    audio ??= new AudioContext();
    if (audio.state === 'suspended') audio.resume();
    const start = audio.currentTime;
    for (const [frequency, at] of [[880, 0], [1174.66, 0.15]]) {
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start + at);
      gain.gain.exponentialRampToValueAtTime(0.18, start + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + at + 0.5);
      oscillator.connect(gain).connect(audio.destination);
      oscillator.start(start + at);
      oscillator.stop(start + at + 0.55);
    }
  } catch {
    // Pas de son disponible : l'alerte visuelle suffit.
  }
}

async function toggleAlerts() {
  state.alerts = !state.alerts;
  try {
    localStorage.setItem(ALERTS_KEY, state.alerts ? 'oui' : 'non');
  } catch {
    // Préférence non mémorisée (navigation privée).
  }
  refs.bell.setAttribute('aria-pressed', String(state.alerts));
  if (!state.alerts) {
    await phoneAlerts(false);
    toast('Appuyez de nouveau sur la cloche pour les remettre.', { title: 'Alertes désactivées' });
    return;
  }
  chime();
  if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission().catch(() => {});
  const phone = await phoneAlerts(true);
  if (phone === true) {
    toast('Une alerte sur cet appareil à chaque nouvelle demande et à chaque annulation, même la page fermée.', {
      title: 'Alertes activées', action: { label: "Envoyer une alerte d'essai", run: testAlert }, duration: 12000,
    });
  } else {
    toast(`${phone} En attendant : un son à chaque nouveau rendez-vous, tant que cette page reste ouverte.`, {
      title: 'Pas d\'alerte sur le téléphone', type: 'error', duration: 15000,
    });
  }
}

/** Envoie une alerte d'essai à tous les appareils abonnés. */
async function testAlert() {
  try {
    const { devices, sent } = await call('/api/salon/push/test', { method: 'POST', body: {} });
    toast(!devices ? "Aucun appareil n'est abonné : appuyez sur la cloche." : sent
      ? `Envoyée à ${sent} appareil${sent > 1 ? 's' : ''}. Elle doit s'afficher dans quelques secondes.`
      : "Le service de notifications l'a refusée : appuyez deux fois sur la cloche pour vous réabonner.",
    { title: "Alerte d'essai", type: sent ? '' : 'error' });
  } catch (err) {
    toast(err.message, { type: 'error' });
  }
}

const fromBase64Url = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));

const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isInstalled = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

/**
 * Les alertes « push » de cet appareil : nouvelle demande, annulation par un client (avec sa raison),
 * même quand l'espace salon est fermé. Renvoie true si l'appareil est abonné, sinon la raison.
 */
async function phoneAlerts(on) {
  if (!config.push?.key) return "Le site n'est pas prêt pour les alertes.";
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return isIos() && !isInstalled()
      ? "Sur iPhone, ouvrez le site dans Safari, touchez Partager puis « Sur l'écran d'accueil », et ouvrez l'espace salon depuis cette icône."
      : 'Ce navigateur ne reçoit pas les alertes : essayez Chrome, ou Safari sur iPhone.';
  }
  try {
    const registration = await navigator.serviceWorker.register(config.push.worker);
    await navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    if (!on) {
      if (subscription) await call('/api/salon/push', { method: 'DELETE', body: { endpoint: subscription.endpoint } });
      return false;
    }
    if (Notification.permission !== 'granted') {
      return Notification.permission === 'denied'
        ? 'Les notifications sont bloquées pour ce site : autorisez-les dans les réglages du téléphone (Notifications), puis appuyez deux fois sur la cloche.'
        : 'Les notifications n\'ont pas été autorisées : appuyez deux fois sur la cloche et choisissez « Autoriser ».';
    }
    subscription ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64Url(config.push.key) });
    await call('/api/salon/push', { method: 'POST', body: { subscription: subscription.toJSON() } });
    return true;
  } catch (err) {
    return `L'abonnement a échoué (${err.message || err.name}).`;
  }
}

/** En ouvrant l'espace salon, cloche allumée : l'appareil se réabonne sans rien demander. */
function renewPhoneAlerts() {
  if (state.alerts && 'Notification' in window && Notification.permission === 'granted') phoneAlerts(true);
}

function announce(booking) {
  toast(`${booking.name} · ${booking.serviceName}`, {
    title: 'Nouveau rendez-vous',
    detail: whenLabel(booking),
    action: { label: 'Voir le rendez-vous', run: () => openDetail(booking.id) },
    duration: 9000,
  });
  if (!state.alerts) return;
  chime();
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try {
      new Notification('Nouveau rendez-vous', { body: `${booking.name} · ${booking.serviceName}\n${whenLabel(booking)}`, tag: booking.id });
    } catch {
      // Certains navigateurs mobiles refusent ce constructeur : le son et le message restent.
    }
  }
}

// ── Connexion ─────────────────────────────────────────────────────────────

/** Où trouver le code de configuration, selon l'endroit où tourne le site. */
const CODE_HINTS = {
  console: 'Il est affiché dans la fenêtre du serveur, au démarrage.',
  secret: "C'est la valeur du secret SETUP_CODE, dans les réglages du site sur Cloudflare.",
};
let codeSource = 'console';

function showAuth(mode, notice = '') {
  disconnect();
  closeSheets();
  document.title = BASE_TITLE;
  const setup = mode === 'setup';
  const error = h('p', { class: 'notice notice--error', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit', class: 'btn btn--accent' },
    h('span', {}, setup ? "Créer l'accès" : 'Se connecter'), icon('arrow-right'));

  const fail = message => {
    error.textContent = message;
    error.hidden = false;
  };

  const withUsername = setup || accountHasUsername;
  const form = h('form', { class: 'auth-form', novalidate: true },
    setup && field({
      id: 'acces-code',
      label: 'Code de configuration',
      hint: CODE_HINTS[codeSource] || CODE_HINTS.console,
      control: h('input', { name: 'code', type: 'text', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', maxlength: '64', required: true }),
    }),
    withUsername
      ? field({
        id: 'acces-identifiant',
        label: setup ? 'Choisissez un identifiant' : 'Identifiant',
        hint: setup ? 'Votre prénom ou votre adresse e-mail, par exemple. Il vous sera demandé à chaque connexion.' : '',
        control: h('input', { name: 'username', type: 'text', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', maxlength: '60', required: true }),
      })
      // Compte ancien, sans identifiant : ce champ caché aide le gestionnaire de mots de passe à s'y retrouver.
      : h('input', { class: 'sr-only', type: 'text', name: 'username', autocomplete: 'username', value: 'salon', tabindex: '-1', 'aria-hidden': 'true', readonly: true }),
    field({
      id: 'acces-mot-de-passe',
      label: setup ? 'Choisissez un mot de passe' : 'Mot de passe',
      hint: setup ? '10 caractères au minimum. Une phrase facile à retenir convient très bien.' : '',
      control: h('input', { name: 'password', type: 'password', autocomplete: setup ? 'new-password' : 'current-password', required: true }),
    }),
    setup && field({
      id: 'acces-confirmation',
      label: 'Confirmez le mot de passe',
      control: h('input', { name: 'confirm', type: 'password', autocomplete: 'new-password', required: true }),
    }),
    error,
    submit);

  form.addEventListener('submit', async event => {
    event.preventDefault();
    error.hidden = true;
    const values = Object.fromEntries(new FormData(form));
    if (withUsername && values.username.trim().length < 3) return fail(setup ? 'Choisissez un identifiant de 3 caractères au moins.' : 'Saisissez votre identifiant.');
    if (setup && values.password.length < 10) return fail('Le mot de passe doit contenir au moins 10 caractères.');
    if (setup && values.password !== values.confirm) return fail('Les deux mots de passe ne sont pas identiques.');
    if (!values.password) return fail('Saisissez votre mot de passe.');
    submit.disabled = true;
    try {
      await api(setup ? '/api/salon/setup' : '/api/salon/login', {
        method: 'POST',
        body: setup ? { code: values.code, username: values.username, password: values.password } : { username: values.username, password: values.password },
      });
      if (setup) accountHasUsername = true;
      await enter();
    } catch (err) {
      fail(err.message);
      submit.disabled = false;
    }
    return undefined;
  });

  root.replaceChildren(h('div', { class: 'auth' },
    h('div', { class: 'auth-card' },
      brand(),
      h('p', { class: 'eyebrow' }, 'Espace salon'),
      h('h1', { class: 'auth-title' }, setup ? 'Première connexion' : `Bonjour${config.owner ? ` ${config.owner}` : ''}`),
      h('p', { class: 'auth-lead' }, setup
        ? "Créez l'identifiant et le mot de passe qui protégeront l'agenda et les coordonnées de vos clients."
        : 'Connectez-vous pour voir vos rendez-vous.'),
      notice && h('p', { class: 'notice' }, notice),
      form,
      h('a', { class: 'link', href: '/' }, 'Retour au site'))));
  form.querySelector('input:not([readonly])').focus();
}

function signedOut(message) {
  if (!state.today) return; // déjà sur l'écran de connexion
  state.today = '';
  showAuth('login', message);
}

async function logout() {
  try {
    await api('/api/salon/logout', { method: 'POST' });
  } catch {
    // Même si le serveur ne répond pas, on quitte l'écran.
  }
  state.today = '';
  showAuth('login');
}

// ── Données et temps réel ─────────────────────────────────────────────────

async function loadData() {
  const data = await call('/api/salon/data');
  const followToday = !state.day || state.day === state.today;
  state.today = data.today;
  state.nowMinutes = data.nowMinutes;
  state.bookings = data.bookings;
  state.closures = data.closures;
  state.clients = data.clients || {};
  state.staff = data.staff || [];
  state.holidays = data.holidays || state.holidays;
  // La carte et les horaires peuvent avoir été modifiés depuis l'ouverture de la page.
  config.services = data.services;
  config.hours = data.hours;
  if (followToday) state.day = data.today;
}

function upsert(booking) {
  const index = state.bookings.findIndex(b => b.id === booking.id);
  if (index === -1) state.bookings.push(booking);
  else state.bookings[index] = booking;
  refresh();
}

function drop(id) {
  state.bookings = state.bookings.filter(b => b.id !== id);
  refresh();
}

function markFresh(id) {
  state.fresh.add(id);
  setTimeout(() => state.fresh.delete(id), 3000);
}

function setLive(live) {
  refs.live?.classList.toggle('is-off', !live);
  if (refs.live) refs.live.lastElementChild.textContent = live ? 'En direct' : 'Reconnexion…';
}

function disconnect() {
  source?.close();
  source = null;
  clearInterval(clock);
}

function connect() {
  disconnect();
  let dropped = false;
  source = new EventSource('/api/salon/events');

  source.addEventListener('open', () => {
    setLive(true);
    if (dropped) loadData().then(refresh).catch(() => {});
    dropped = false;
  });

  source.addEventListener('error', async () => {
    dropped = true;
    setLive(false);
    try {
      const session = await api('/api/salon/session');
      if (!session.authenticated) signedOut('Votre session a expiré. Reconnectez-vous.');
    } catch {
      // Serveur injoignable : EventSource réessaie tout seul.
    }
  });

  source.addEventListener('booking', event => {
    const { kind, booking } = JSON.parse(event.data);
    if (kind === 'deleted') {
      drop(booking.id);
      return;
    }
    const known = state.bookings.find(b => b.id === booking.id);
    const isNew = kind === 'created' && !known;
    // Le client vient d'annuler lui-même, depuis sa page « Votre rendez-vous ».
    const clientCancelled = booking.cancelledBy === 'client' && booking.status === 'cancelled' && known && known.status !== 'cancelled';
    if (isNew) markFresh(booking.id);
    upsert(booking);
    if (isNew && booking.source === 'online') announce(booking);
    if (clientCancelled) {
      if (state.alerts) chime();
      toast(`${booking.name} · ${whenLabel(booking)}`, {
        title: 'Annulé par le client', detail: 'Le créneau est de nouveau proposé en ligne.', duration: 15_000,
        action: { label: 'Voir', run: () => openDetail(booking.id) },
      });
    }
  });

  // Une fiche client modifiée depuis un autre appareil.
  source.addEventListener('clients', event => {
    state.clients = JSON.parse(event.data).clients;
    refresh();
  });

  // Une employée ajoutée ou supprimée depuis un autre appareil.
  source.addEventListener('staff', event => {
    state.staff = JSON.parse(event.data).staff;
    refresh();
  });

  source.addEventListener('closures', event => {
    const data = JSON.parse(event.data);
    state.closures = data.closures;
    state.holidays = data.holidays || state.holidays;
    refresh();
  });

  // L'heure avance : la ligne « maintenant » suit, et les données sont resynchronisées de temps en temps.
  let minutes = 0;
  clock = setInterval(() => {
    minutes += 1;
    state.nowMinutes += 1;
    if (state.nowMinutes >= 1440 || minutes % 10 === 0) loadData().then(refresh).catch(() => {});
    else placeNowLine();
  }, 60_000);
}

async function enter() {
  await loadData();
  mountDashboard();
  connect();
  renewPhoneAlerts();
}

// ── Tableau de bord ───────────────────────────────────────────────────────

const TABS = [
  { key: 'day', label: 'Journée', icon: 'calendar' },
  { key: 'list', label: 'Rendez-vous', icon: 'list' },
  { key: 'clients', label: 'Clients', icon: 'users' },
  { key: 'staff', label: 'Employées', icon: 'scissors' },
  { key: 'closures', label: 'Fermetures', icon: 'ban' },
  { key: 'prices', label: 'Tarifs', icon: 'tag' },
  { key: 'hours', label: 'Horaires', icon: 'clock' },
  { key: 'photos', label: 'Photos', icon: 'image' },
  { key: 'event', label: 'Événement', icon: 'star' },
  { key: 'mails', label: 'E-mails et SMS', icon: 'mail' },
  { key: 'audience', label: 'Fréquentation', icon: 'eye' },
];

// Tarifs, horaires, photos : après un enregistrement, l'agenda relit la carte et les horaires.
const settingsViews = createSettingsViews({
  call, toast, field,
  view: () => refs.view,
  onSaved: async () => {
    await loadData();
    renderStats();
  },
});

// L'événement du mois (soirée Halloween…) : la une, sa page, l'encart d'arrivée.
const eventView = createEventView({ call, toast, field, view: () => refs.view, preparePhoto });

// Le texte des e-mails aux clients.
const mailsView = createMailsView({ call, toast, field, view: () => refs.view, salonName: config.name, phone: config.phone });

// Le fichier clients : une fiche par personne, déduite des rendez-vous.
const clientsView = createClientsView({
  state, call, toast, field, openSheet, openDetail, openNewBooking, statusBadge, priceText, telHref,
  view: () => refs.view,
});

// Les employées : ajouter ou supprimer une ligne de l'agenda.
const staffView = createStaffView({ state, call, toast, field, view: () => refs.view, ownerName: OWNER });

function mountDashboard() {
  refs.live = h('span', { class: 'salon-live' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), h('span', {}, 'En direct'));
  refs.bell = h('button', {
    type: 'button', class: 'icon-btn', 'aria-pressed': String(state.alerts),
    'aria-label': 'Alertes à chaque nouveau rendez-vous', title: 'Alertes à chaque nouveau rendez-vous', onclick: toggleAlerts,
  }, icon('bell'));
  refs.stats = h('section', { class: 'stats', 'aria-label': "En un coup d'œil" });
  refs.pending = h('span', { class: 'count', hidden: true });
  refs.contracts = h('section', { class: 'contract-alerts', 'aria-label': 'Fins de contrat', hidden: true });
  refs.tabs = h('nav', { class: 'views', 'aria-label': 'Vues' }, TABS.map(tab => h('button', {
    type: 'button', class: 'view-tab', dataset: { tab: tab.key }, 'aria-pressed': 'false', onclick: () => setTab(tab.key),
  }, icon(tab.icon), tab.label, tab.key === 'list' ? refs.pending : null)));
  refs.view = h('section', { class: 'view' });

  root.replaceChildren(
    h('header', { class: 'salon-bar' },
      brand(),
      refs.live,
      h('div', { class: 'salon-bar-actions' },
        h('button', { type: 'button', class: 'btn btn--small btn--accent', onclick: () => openNewBooking() }, icon('plus'), h('span', {}, 'Rendez-vous')),
        refs.bell,
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Changer le mot de passe', title: 'Changer le mot de passe', onclick: openPassword }, icon('lock')),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Se déconnecter', title: 'Se déconnecter', onclick: logout }, icon('logout')))),
    h('div', { class: 'salon-body' },
      h('h1', { class: 'sr-only' }, 'Espace salon'),
      refs.stats,
      refs.contracts,
      refs.tabs,
      refs.view));
  staffView.renderAlerts(refs.contracts);

  setTab(state.tab);
  renderStats();
}

function renderStats() {
  const active = state.bookings.filter(isActive);
  const today = active.filter(b => b.date === state.today);
  const weekEnd = addDays(state.today, 6);
  const pending = active.filter(b => b.status === 'pending' && b.date >= state.today).length;
  const cards = [
    { value: today.length, label: "Aujourd'hui" },
    { value: pending, label: 'À confirmer', alert: pending > 0 },
    { value: active.filter(b => b.date >= state.today && b.date <= weekEnd).length, label: 'Sur 7 jours' },
    { value: euros(today.reduce((sum, b) => sum + b.price, 0)), label: "À encaisser aujourd'hui" },
  ];
  refs.stats.replaceChildren(...cards.map(card => h('div', { class: `stat${card.alert ? ' stat--alert' : ''}` },
    h('strong', {}, String(card.value)), h('span', {}, card.label))));

  refs.pending.hidden = pending === 0;
  refs.pending.textContent = String(pending);
  refs.pending.setAttribute('aria-label', `${pending} à confirmer`);
  document.title = `${pending ? `(${pending}) ` : ''}${BASE_TITLE}`;
}

const VIEWS = {
  day: { mount: mountDay, render: renderDay },
  list: { mount: mountList, render: renderList },
  clients: { mount: clientsView.mount, render: () => {} }, // redessiné par refresh(), avec la fiche ouverte
  staff: { mount: staffView.mount, render: staffView.render },
  closures: { mount: mountClosures, render: renderClosures },
  audience: { mount: mountAudience, render: () => {} },
  // Ces vues sont des formulaires : l'arrivée d'un rendez-vous ne doit pas les redessiner.
  prices: { mount: settingsViews.mountPrices, render: () => {} },
  hours: { mount: settingsViews.mountHours, render: () => {} },
  photos: { mount: settingsViews.mountPhotos, render: () => {} },
  mails: { mount: mailsView.mount, render: () => {} },
  event: { mount: eventView.mount, render: () => {} },
};

function setTab(tab) {
  state.tab = tab;
  for (const button of refs.tabs.querySelectorAll('.view-tab')) button.setAttribute('aria-pressed', String(button.dataset.tab === tab));
  VIEWS[tab].mount();
  animate(refs.view, [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { duration: 420 });
}

/** Après tout changement de données : chiffres, vue courante et fiche ouverte. */
function refresh() {
  if (!state.today || !refs.view) return;
  renderStats();
  staffView.renderAlerts();
  VIEWS[state.tab].render();
  clientsView.render();
  refreshDetail();
}

// ── Vue « Journée » ───────────────────────────────────────────────────────

function mountDay() {
  refs.dayTitle = h('h2', { class: 'day-title', 'aria-live': 'polite' });
  refs.todayButton = h('button', { type: 'button', class: 'btn btn--small btn--outline', onclick: () => setDay(state.today) }, h('span', {}, "Aujourd'hui"));
  refs.dayPicker = h('input', {
    type: 'date', class: 'day-picker', 'aria-label': 'Aller à une date',
    onchange: event => { if (event.target.value) setDay(event.target.value); },
  });
  refs.dayBody = h('div', {});
  refs.view.replaceChildren(
    h('div', { class: 'day-nav' },
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Jour précédent', onclick: () => setDay(addDays(state.day, -1)) }, icon('chevron-left')),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Jour suivant', onclick: () => setDay(addDays(state.day, 1)) }, icon('chevron-right')),
      refs.dayTitle,
      refs.todayButton,
      refs.dayPicker),
    refs.dayBody);
  renderDay();
}

function setDay(date) {
  state.day = date;
  renderDay();
  animate(refs.dayBody, [{ opacity: 0 }, { opacity: 1 }], { duration: 300 });
}

function renderDay() {
  const date = state.day;
  refs.dayTitle.textContent = capitalize(formatLong(date));
  refs.todayButton.disabled = date === state.today;
  refs.dayPicker.value = date;

  const closure = closureOn(date);
  const ranges = dayRanges(date);
  const all = bookingsOn(date);
  const active = all.filter(isActive);
  const cancelled = all.filter(b => !isActive(b));
  const parts = [];
  const why = closure?.reason ? ` (${closure.reason})` : '';

  if (closure && !closure.hours) parts.push(h('p', { class: 'banner' }, icon('ban'), `Salon fermé ce jour-là${closure.reason ? ` : ${closure.reason}` : ''}.`));
  else if (closure) parts.push(h('p', { class: 'banner' }, icon('clock'), `Ce jour-là, le salon est ${specialLabel(date, ranges)}${why}.`));
  else if (!ranges.length) parts.push(h('p', { class: 'banner' }, icon('ban'), 'Jour de fermeture habituel.'));

  if (ranges.length || active.length) parts.push(timeline(date, ranges, active));
  else parts.push(h('p', { class: 'empty' }, 'Aucun rendez-vous ce jour-là.'));

  if (cancelled.length) {
    parts.push(h('details', { class: 'cancelled-box' },
      h('summary', {}, plural(cancelled.length, 'rendez-vous annulé', 'rendez-vous annulés')),
      cancelled.map(bookingRow)));
  }
  refs.dayBody.replaceChildren(...parts);
  placeNowLine();
}

function timeline(date, ranges, bookings) {
  const step = config.slotStep;
  // Les heures habituelles restent visibles (hachurées) quand certaines sont bloquées ce jour-là.
  const span = [...ranges, ...usualHours(date)];
  let from = span.length ? Math.min(...span.map(range => range.start)) : 9 * 60;
  let to = span.length ? Math.max(...span.map(range => range.end)) : 18 * 60;
  for (const booking of bookings) {
    from = Math.min(from, Math.floor(booking.start / step) * step);
    to = Math.max(to, Math.ceil((booking.start + booking.duration) / step) * step);
  }

  // Une ligne par personne (la coiffeuse, puis ses employées), côte à côte.
  const lines = people();
  const lineCount = lines.length;
  const rows = [];
  for (let minute = from; minute < to; minute += step) {
    const open = ranges.some(range => minute >= range.start && minute < range.end);
    rows.push(h('div', { class: `timeline-row${open ? '' : ' is-closed'}${minute % 60 === 0 ? ' is-hour' : ''}` },
      h('span', { class: 'timeline-time' }, minute % 60 === 0 ? frTime(minute) : ''),
      h('div', { class: 'timeline-cells' }, lines.map(person => (open && date >= state.today
        ? h('button', {
          type: 'button', class: 'timeline-add',
          'aria-label': `Ajouter un rendez-vous${lineCount > 1 ? ` avec ${person.name}` : ''} à ${frTime(minute)}`,
          onclick: () => openNewBooking({ date, time: fromMinutes(minute), staff: person.id }),
        }, icon('plus'))
        : h('span', { class: 'timeline-cell' }))))));
  }

  // Sur chaque ligne, les rendez-vous superposés se placent côte à côte.
  const columns = new Map();
  for (const person of lines) {
    for (const [id, place] of sideBySide(bookings.filter(b => staffIdOf(b) === person.id))) columns.set(id, place);
  }
  const layer = h('div', { class: 'timeline-layer' }, bookings.map(booking => {
    const { column, count } = columns.get(booking.id);
    const line = lines.findIndex(person => person.id === staffIdOf(booking));
    const block = h('button', {
      type: 'button',
      class: `block block--${booking.status}${state.fresh.has(booking.id) ? ' is-fresh' : ''}`,
      'aria-label': `${booking.name}, ${booking.serviceName}, ${hoursLabel(booking)}, ${STATUS[booking.status]}`,
      onclick: () => openDetail(booking.id),
    },
    h('span', { class: 'block-name' }, booking.name),
    h('span', { class: 'block-meta' }, `${hoursLabel(booking)} · ${booking.serviceName}`),
    booking.status === 'pending' ? statusBadge(booking) : null);
    // Avec des temps de pose, le bloc s'arrête à la première pose : la place est libre pour quelqu'un d'autre…
    const pauses = booking.pauses || (booking.pauseDuration ? [{ after: booking.pauseAfter, duration: booking.pauseDuration }] : []);
    const place = (el, begin, end) => {
      el.style.top = `calc(${(booking.start + begin - from) / step} * var(--row-h))`;
      el.style.height = `calc(${(end - begin) / step} * var(--row-h) - 4px)`;
      // Dans la colonne de sa personne ; deux rendez-vous au même moment (superposés) : côte à côte.
      if (count > 1 || lineCount > 1) {
        const pad = lineCount > 1 ? '.2rem' : '.4rem';
        el.style.left = `calc(${pad} + 100% * ${(line + column / count) / lineCount})`;
        el.style.right = `calc(${pad} + 100% * ${(lineCount - line - 1 + (count - column - 1) / count) / lineCount}${count > 1 ? ' + 3px' : ''})`;
      }
      return el;
    };
    place(block, 0, pauses.length ? pauses[0].after : booking.duration);
    // … et un bloc marque chaque reprise, après une pose.
    return [block, ...pauses.map((pause, i) => {
      const resume = pause.after + pause.duration;
      return place(h('button', {
        type: 'button', class: `block block--${booking.status} block--rest`,
        'aria-label': `${booking.name}, suite après la pose, à ${frTime(booking.start + resume)}`,
        onclick: () => openDetail(booking.id),
      }, h('span', { class: 'block-name' }, booking.name), h('span', { class: 'block-meta' }, `Suite après la pose · ${frTime(booking.start + resume)}`)),
      resume, pauses[i + 1] ? pauses[i + 1].after : booking.duration);
    })];
  }));

  refs.nowLine = null;
  if (date === state.today) {
    refs.nowLine = h('div', { class: 'timeline-now', 'aria-hidden': 'true', hidden: true }, h('span', {}));
    refs.nowLine.dataset.from = String(from);
    refs.nowLine.dataset.to = String(to);
    layer.append(refs.nowLine);
  }
  const grid = h('div', { class: 'timeline' }, rows, layer);
  if (lineCount === 1) return grid;
  // Le nom de chaque ligne, au-dessus de sa colonne.
  const wrap = h('div', { class: 'timeline-wrap' },
    h('div', { class: 'timeline-heads', 'aria-hidden': 'true' },
      h('span', {}), lines.map(person => h('span', { class: 'timeline-head' }, person.name))),
    grid);
  wrap.style.setProperty('--lines', String(lineCount));
  return wrap;
}

/** Les moments où un rendez-vous occupe la coiffeuse (hors temps de pose), en minutes. */
function busyOf(booking) {
  const pauses = booking.pauses || (booking.pauseDuration ? [{ after: booking.pauseAfter, duration: booking.pauseDuration }] : []);
  const parts = [];
  let from = 0;
  for (const pause of pauses) {
    parts.push([booking.start + from, booking.start + pause.after]);
    from = pause.after + pause.duration;
  }
  parts.push([booking.start + from, booking.start + booking.duration]);
  return parts;
}

/**
 * Des rendez-vous qui occupent la coiffeuse au même moment (elle les a superposés) se placent côte à
 * côte : chacun reçoit sa colonne, et le nombre de colonnes autour de lui.
 */
function sideBySide(bookings) {
  const clash = (a, b) => busyOf(a).some(([s1, e1]) => busyOf(b).some(([s2, e2]) => s1 < e2 && s2 < e1));
  const columns = [];
  const column = new Map();
  for (const booking of [...bookings].sort((a, b) => a.start - b.start)) {
    let index = columns.findIndex(list => !list.some(other => clash(other, booking)));
    if (index === -1) index = columns.push([]) - 1;
    columns[index].push(booking);
    column.set(booking.id, index);
  }
  const placed = new Map();
  for (const booking of bookings) {
    const around = bookings.filter(other => other === booking || clash(other, booking)).map(other => column.get(other.id));
    placed.set(booking.id, { column: column.get(booking.id), count: Math.max(...around) + 1 });
  }
  return placed;
}

/** Place (ou cache) le trait doré de l'heure courante sur l'agenda d'aujourd'hui. */
function placeNowLine() {
  const line = refs.nowLine;
  if (!line || !line.isConnected) return;
  const from = Number(line.dataset.from);
  const to = Number(line.dataset.to);
  line.hidden = state.nowMinutes < from || state.nowMinutes > to;
  line.style.top = `calc(${(state.nowMinutes - from) / config.slotStep} * var(--row-h))`;
  line.firstElementChild.textContent = frTime(state.nowMinutes);
}

// ── Vue « Tous les rendez-vous » ──────────────────────────────────────────

const FILTERS = [
  { key: 'upcoming', label: 'À venir', test: b => isActive(b) && b.date >= state.today },
  { key: 'pending', label: 'À confirmer', test: b => b.status === 'pending' && b.date >= state.today },
  { key: 'past', label: 'Passés', test: b => isActive(b) && b.date < state.today, newestFirst: true },
  { key: 'cancelled', label: 'Annulés', test: b => !isActive(b), newestFirst: true },
];

function mountList() {
  refs.chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Filtrer les rendez-vous' }, FILTERS.map(filter => h('button', {
    type: 'button', class: 'chip', dataset: { filter: filter.key }, 'aria-pressed': String(state.filter === filter.key),
    onclick: () => {
      state.filter = filter.key;
      for (const chip of refs.chips.children) chip.setAttribute('aria-pressed', String(chip.dataset.filter === filter.key));
      renderList();
    },
  }, filter.label)));
  const search = h('input', { type: 'search', placeholder: 'Nom ou téléphone', value: state.search, autocomplete: 'off' });
  search.addEventListener('input', debounce(() => {
    state.search = search.value;
    renderList();
  }, 150));
  refs.listBody = h('div', {});
  refs.view.replaceChildren(
    h('div', { class: 'list-tools' },
      refs.chips,
      h('label', { class: 'search' }, icon('search'), h('span', { class: 'sr-only' }, 'Rechercher un client'), search)),
    refs.listBody);
  renderList();
}

function renderList() {
  const filter = FILTERS.find(f => f.key === state.filter);
  const query = state.search.trim().toLowerCase();
  const digits = query.replace(/\D/g, '');
  const matches = booking => !query
    || booking.name.toLowerCase().includes(query)
    || (digits.length >= 2 && booking.phone.replace(/\D/g, '').includes(digits));

  const found = state.bookings.filter(b => filter.test(b) && matches(b)).sort(byTime);
  if (filter.newestFirst) found.reverse();
  if (!found.length) {
    refs.listBody.replaceChildren(h('p', { class: 'empty' }, query ? 'Aucun rendez-vous ne correspond à cette recherche.' : 'Aucun rendez-vous ici pour le moment.'));
    return;
  }

  const nodes = [];
  let current = '';
  for (const booking of found) {
    if (booking.date !== current) {
      current = booking.date;
      const tag = current === state.today ? "Aujourd'hui" : current === addDays(state.today, 1) ? 'Demain' : '';
      nodes.push(h('h2', { class: 'group-title' }, capitalize(formatLong(current)), tag ? h('small', {}, tag) : null));
    }
    nodes.push(bookingRow(booking));
  }
  refs.listBody.replaceChildren(...nodes);
}

function bookingRow(booking) {
  return h('article', { class: `row row--${booking.status}${state.fresh.has(booking.id) ? ' is-fresh' : ''}` },
    h('div', { class: 'row-time' }, h('strong', {}, frTime(booking.start)), h('span', {}, `jusqu'à ${frTime(booking.start + booking.duration)}`)),
    h('div', { class: 'row-main' },
      h('p', { class: 'row-name' }, h('span', {}, booking.name), statusBadge(booking)),
      h('p', { class: 'row-meta' }, `${booking.serviceName} · ${priceText(booking)}`,
        state.staff.length ? ` · avec ${booking.staffName || staffName(booking)}` : null,
        booking.phone ? [' · ', h('a', { class: 'link', href: telHref(booking.phone) }, booking.phone)] : null),
      booking.note ? h('p', { class: 'row-note' }, `« ${booking.note} »`) : null),
    h('div', { class: 'row-actions' },
      booking.status === 'pending'
        ? h('button', { type: 'button', class: 'btn btn--small', 'aria-label': `Confirmer le rendez-vous de ${booking.name}`, onclick: () => quickConfirm(booking.id) }, h('span', {}, 'Confirmer'), icon('check'))
        : null,
      h('button', { type: 'button', class: 'btn btn--small btn--outline', 'aria-label': `Détails du rendez-vous de ${booking.name}`, onclick: () => openDetail(booking.id) }, h('span', {}, 'Détails'))));
}

async function quickConfirm(id) {
  try {
    const { booking } = await call(`/api/salon/bookings/${id}`, { method: 'PATCH', body: { status: 'confirmed' } });
    upsert(booking);
  } catch (err) {
    toast(err.message, { type: 'error' });
  }
}

// ── Vue « Fermetures » ────────────────────────────────────────────────────
// Un calendrier : un clic sur un jour pour le fermer, bloquer quelques heures ou changer ses horaires.
// Un jour particulier remplace les horaires habituels : sans « hours », fermé toute la journée ;
// avec, ouvert seulement pendant ces plages.

function mountClosures() {
  state.closureMonth ||= state.today.slice(0, 7);
  const move = n => {
    state.closureMonth = addMonths(state.closureMonth, n);
    renderClosures();
    animate(refs.closureCalendar, [{ opacity: 0 }, { opacity: 1 }], { duration: 300 });
  };
  refs.closureTitle = h('h2', { class: 'day-title', 'aria-live': 'polite' });
  refs.closurePrev = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Mois précédent', onclick: () => move(-1) }, icon('chevron-left'));
  refs.closureCalendar = h('div', { class: 'cal', role: 'group', 'aria-labelledby': 'mois-fermetures' });
  refs.closureTitle.id = 'mois-fermetures';
  refs.closureList = h('div', {});
  refs.holidayList = h('section', { class: 'holidays', 'aria-labelledby': 'feries-titre' });
  refs.view.replaceChildren(
    h('p', { class: 'view-lead' }, "Touchez un jour pour le fermer, bloquer quelques heures ou changer ses horaires. Ces heures ne sont plus proposées à la réservation, et une fermeture d'une journée ou plus est annoncée sur le site. Les rendez-vous déjà pris restent enregistrés : pensez à prévenir les clients concernés."),
    h('div', { class: 'day-nav' },
      refs.closurePrev,
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Mois suivant', onclick: () => move(1) }, icon('chevron-right')),
      refs.closureTitle),
    refs.closureCalendar,
    h('h3', { class: 'group-title' }, 'À venir'),
    refs.closureList,
    refs.holidayList);
  renderClosures();
}

/**
 * Jours fériés : le salon est fermé ces jours-là sans rien avoir à saisir. La coiffeuse peut en
 * ouvrir un (elle travaille ce jour-là), ou arrêter la fermeture automatique.
 */
function renderHolidays() {
  const { auto, list } = state.holidays;
  const change = async (body, message) => {
    try {
      const { holidays } = await call('/api/salon/holidays', { method: 'PUT', body });
      state.holidays = holidays;
      refresh();
      toast(message);
    } catch (err) {
      toast(err.message, { type: 'error' });
    }
  };
  const toggle = h('input', {
    type: 'checkbox', id: 'feries-auto', checked: auto,
    onchange: event => change({ auto: event.target.checked }, event.target.checked
      ? 'Le salon est fermé les jours fériés. C\'est annoncé sur le site.'
      : 'Les jours fériés sont ouverts comme les autres jours.'),
  });
  refs.holidayList.replaceChildren(
    h('h2', { class: 'group-title', id: 'feries-titre' }, 'Jours fériés'),
    h('label', { class: 'check', for: 'feries-auto' }, toggle, h('span', {}, 'Fermer le salon les jours fériés')),
    h('p', { class: 'view-lead' }, auto
      ? "Ces jours-là sont fermés d'office et annoncés sur le site, sans rien avoir à saisir. Vous travaillez l'un d'eux ? Ouvrez-le : il sera proposé à la réservation, à vos horaires habituels."
      : 'La fermeture automatique est arrêtée : les jours fériés sont ouverts à vos horaires habituels. Pour en fermer un, touchez-le dans le calendrier ci-dessus.'),
    ...list.map(day => {
      const affected = day.open ? 0 : bookingsOn(day.date).filter(isActive).length;
      return h('article', { class: 'row row--closure' },
        h('div', { class: 'row-time' }, h('strong', {}, capitalize(formatShort(day.date))), h('span', {}, day.date.slice(0, 4))),
        h('div', { class: 'row-main' },
          h('p', { class: 'row-name' }, h('span', {}, day.name),
            h('span', { class: `badge ${day.open ? 'badge--confirmed' : 'badge--neutral'}` }, day.open ? 'Ouvert' : 'Fermé'),
            affected ? h('span', { class: 'badge badge--pending' }, `${plural(affected, 'rendez-vous', 'rendez-vous')} à déplacer`) : null)),
        auto ? h('div', { class: 'row-actions' },
          h('button', {
            type: 'button', class: 'btn btn--small btn--outline',
            'aria-label': day.open ? `Refermer le ${formatLong(day.date)}` : `Ouvrir le ${formatLong(day.date)}`,
            onclick: () => change({ date: day.date, open: !day.open }, day.open
              ? `Le salon sera fermé le ${formatLong(day.date)} (${day.name}).`
              : `Le salon sera ouvert le ${formatLong(day.date)} (${day.name}).`),
          }, h('span', {}, day.open ? 'Refermer' : 'Ouvrir ce jour-là'))) : null);
    }),
    ...(list.length ? [] : [h('p', { class: 'empty' }, 'Aucun jour férié ne tombe un jour travaillé dans les douze mois à venir.')]));
}

const usualHours = date => config.hours[weekday(date)] || [];
/** Les plages d'ouverture d'un jour : ses horaires particuliers, sinon les horaires habituels. */
const dayRanges = date => {
  const closure = closureOn(date);
  return closure ? closure.hours || [] : usualHours(date);
};
/** 570 → « 9h30 », 540 → « 9h » */
const shortTime = minutes => `${Math.floor(minutes / 60)}h${minutes % 60 ? pad2(minutes % 60) : ''}`;
const rangeLabel = range => `${shortTime(range.start)} – ${shortTime(range.end)}`;
const rangesLabel = ranges => ranges.map(rangeLabel).join(', ').replace(/, (?=[^,]*$)/, ' et ');

/** Les rendez-vous d'un jour qui tombent en dehors de ces plages d'ouverture. */
const outside = (date, ranges) => bookingsOn(date).filter(isActive)
  .filter(b => !ranges.some(range => b.start >= range.start && b.start + b.duration <= range.end)).length;

/** Les horaires habituels moins quelques heures bloquées. */
const withoutBlock = (ranges, from, to) => ranges.flatMap(range => [
  { start: range.start, end: Math.min(range.end, from) },
  { start: Math.max(range.start, to), end: range.end },
]).filter(range => range.end > range.start);

/** Les heures bloquées d'un jour, si ses horaires sont les habituels moins une seule tranche. */
function blockOf(date, hours) {
  const usual = usualHours(date);
  for (const range of usual) {
    for (let from = range.start; from < range.end; from += config.slotStep) {
      for (let to = from + config.slotStep; to <= range.end; to += config.slotStep) {
        if (JSON.stringify(withoutBlock(usual, from, to)) === JSON.stringify(hours)) return { from, to };
      }
    }
  }
  return null;
}

/** Ce qui change un jour particulier, en clair : « fermé de 9h30 à 11h » ou « ouvert 14h – 16h ». */
function specialLabel(date, hours) {
  const block = blockOf(date, hours);
  return block ? `fermé de ${shortTime(block.from)} à ${shortTime(block.to)}` : `ouvert ${rangesLabel(hours)}`;
}

function renderClosures() {
  const month = state.closureMonth;
  refs.closureTitle.textContent = capitalize(formatMonth(month));
  refs.closurePrev.disabled = month <= state.today.slice(0, 7);
  const days = daysInMonth(month);
  refs.closureCalendar.replaceChildren(
    ...['lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.', 'dim.'].map(name => h('span', { class: 'cal-head', 'aria-hidden': 'true' }, name)),
    ...Array.from({ length: mondayIndex(days[0]) }, () => h('span', { 'aria-hidden': 'true' })),
    ...days.map(calendarDay));
  renderClosureList();
  renderHolidays();
}

function calendarDay(date) {
  const closure = closureOn(date);
  const ranges = dayRanges(date);
  const kind = closure ? (closure.hours ? 'special' : 'closed') : ranges.length ? 'open' : 'off';
  const count = bookingsOn(date).filter(isActive).length;
  const block = kind === 'special' ? blockOf(date, ranges) : null;
  const summary = {
    closed: `fermé${closure?.reason ? ` (${closure.reason})` : ''}`,
    special: kind === 'special' ? specialLabel(date, ranges) : '',
    open: `ouvert, ${rangesLabel(ranges)}`,
    off: "fermé d'habitude",
  }[kind];
  return h('button', {
    type: 'button',
    class: `cal-day cal-day--${kind}${date === state.today ? ' is-today' : ''}`,
    disabled: date < state.today,
    'aria-label': `${capitalize(formatLong(date))} : ${summary}${count ? `, ${plural(count, 'rendez-vous', 'rendez-vous')}` : ''}`,
    onclick: () => openDayHours(date),
  },
  h('span', { class: 'cal-num' }, String(Number(date.slice(8)))),
  kind === 'closed' || kind === 'off' ? h('span', { class: 'cal-note' }, 'Fermé') : null,
  block ? [h('span', { class: 'cal-note' }, 'Fermé'), h('span', { class: 'cal-note' }, `${shortTime(block.from)}–${shortTime(block.to)}`)] : null,
  kind === 'special' && !block ? ranges.map(range => h('span', { class: 'cal-note' }, `${shortTime(range.start)}–${shortTime(range.end)}`)) : null,
  count ? h('span', { class: 'cal-count' }, plural(count, 'rdv', 'rdv')) : null);
}

/** La liste des fermetures et des jours particuliers à venir, sous le calendrier. */
function renderClosureList() {
  const upcoming = state.closures.filter(c => c.date >= state.today);
  const items = [
    ...closurePeriods(upcoming.filter(c => !c.hours)).map(period => ({ date: period.from, period })),
    ...upcoming.filter(c => c.hours).map(closure => ({ date: closure.date, closure })),
  ].sort((a, b) => a.date.localeCompare(b.date));
  if (!items.length) {
    refs.closureList.replaceChildren(h('p', { class: 'empty' }, 'Aucune fermeture ni horaire particulier prévus.'));
    return;
  }
  const restore = (from, to, message) => async () => {
    try {
      const { closures } = await call(`/api/salon/closures/${from}?until=${to}`, { method: 'DELETE' });
      state.closures = closures;
      refresh();
      toast(message);
    } catch (err) {
      toast(err.message, { type: 'error' });
    }
  };
  refs.closureList.replaceChildren(...items.map(({ period, closure }) => {
    if (closure) {
      const moved = outside(closure.date, closure.hours);
      return h('article', { class: 'row row--closure' },
        h('div', { class: 'row-time' }, h('strong', {}, capitalize(formatShort(closure.date)))),
        h('div', { class: 'row-main' },
          h('p', { class: 'row-name' }, h('span', {}, capitalize(specialLabel(closure.date, closure.hours))),
            moved ? h('span', { class: 'badge badge--pending' }, `${plural(moved, 'rendez-vous', 'rendez-vous')} à déplacer`) : null),
          closure.reason ? h('p', { class: 'row-meta' }, closure.reason) : null),
        h('div', { class: 'row-actions' },
          h('button', { type: 'button', class: 'btn btn--small btn--outline', onclick: () => openDayHours(closure.date) }, h('span', {}, 'Modifier')),
          h('button', {
            type: 'button', class: 'btn btn--small btn--outline', 'aria-label': `Horaires habituels le ${formatLong(closure.date)}`,
            onclick: restore(closure.date, closure.date, `Horaires habituels rétablis le ${formatLong(closure.date)}.`),
          }, h('span', {}, 'Horaires habituels'))));
    }
    const single = period.from === period.to;
    const affected = period.dates.reduce((total, day) => total + bookingsOn(day).filter(isActive).length, 0);
    return h('article', { class: 'row row--closure' },
      h('div', { class: 'row-time' },
        h('strong', {}, capitalize(formatShort(period.from))),
        single ? null : h('span', {}, `au ${formatShort(period.to)}`)),
      h('div', { class: 'row-main' },
        h('p', { class: 'row-name' }, h('span', {}, period.reason || 'Salon fermé'),
          single ? null : h('span', { class: 'badge badge--neutral' }, plural(period.dates.length, 'jour', 'jours')),
          affected ? h('span', { class: 'badge badge--pending' }, `${plural(affected, 'rendez-vous', 'rendez-vous')} à déplacer`) : null)),
      h('div', { class: 'row-actions' },
        h('button', {
          type: 'button', class: 'btn btn--small btn--outline', 'aria-label': `Rouvrir ${periodLabel(period)}`,
          onclick: restore(period.from, period.to, `Le salon est de nouveau ouvert ${periodLabel(period)}.`),
        }, h('span', {}, 'Rouvrir'))));
  }));
}

/** « le mardi 20 octobre » ou « du mardi 20 octobre au samedi 31 octobre » */
const periodLabel = period => (period.from === period.to
  ? `le ${formatLong(period.from)}`
  : `du ${formatLong(period.from)} au ${formatLong(period.to)}`);

/**
 * Regroupe les jours fermés en périodes, comme sur le site : même motif, et rien d'autre entre
 * deux jours que des jours de fermeture habituelle.
 */
function closurePeriods(list) {
  const usuallyClosed = day => !closureOn(day) && !usualHours(day).length;
  const periods = [];
  for (const closure of list) {
    const reason = (closure.reason || '').trim();
    const last = periods.at(-1);
    let joins = Boolean(last) && last.reason.toLowerCase() === reason.toLowerCase();
    for (let day = joins ? addDays(last.to, 1) : closure.date; joins && day < closure.date; day = addDays(day, 1)) {
      if (!usuallyClosed(day)) joins = false;
    }
    if (joins) {
      last.to = closure.date;
      last.dates.push(closure.date);
    } else {
      periods.push({ from: closure.date, to: closure.date, reason, dates: [closure.date] });
    }
  }
  return periods;
}

// — Un jour du calendrier : fermé, quelques heures bloquées, ou d'autres horaires —

function openDayHours(date) {
  const usual = usualHours(date);
  const closure = closureOn(date);
  const saved = state.closures.find(c => c.date === date);
  // Un jour férié fermé d'office : revenir aux horaires habituels l'ouvre.
  const holiday = state.holidays.list.find(day => day.date === date);
  const eyebrow = holiday ? `${holiday.name} · ${usual.length ? `d'habitude ${rangesLabel(usual)}` : "fermé d'habitude"}`
    : usual.length ? `D'habitude : ${rangesLabel(usual)}` : "Fermé d'habitude";
  const sheet = openSheet({ eyebrow, title: capitalize(formatLong(date)) });
  const error = h('p', { class: 'notice notice--error', role: 'alert', hidden: true });
  const warning = h('p', { class: 'notice', hidden: true });
  const step = config.slotStep;

  /**
   * Le planning du jour : une ligne par tranche (une demi-heure), ouverte ou fermée. La coiffeuse
   * touche une ligne pour la fermer ou l'ouvrir ; les rendez-vous du jour s'y lisent en face.
   */
  const current = closure ? closure.hours || [] : usual;
  const known = [...usual, ...current];
  const first = Math.min(8 * 60, ...known.map(range => range.start));
  const last = Math.max(20 * 60, ...known.map(range => range.end));
  const isOpenIn = (ranges, minute) => ranges.some(range => minute >= range.start && minute < range.end);
  const open = new Set();
  for (let minute = first; minute < last; minute += step) if (isOpenIn(current, minute)) open.add(minute);
  const dayBookings = bookingsOn(date).filter(isActive);

  /** Les tranches ouvertes, regroupées en plages (9h – 12h, 14h – 18h). */
  function ranges() {
    const result = [];
    for (let minute = first; minute < last; minute += step) {
      if (!open.has(minute)) continue;
      const previous = result.at(-1);
      if (previous && previous.end === minute) previous.end += step;
      else result.push({ start: minute, end: minute + step });
    }
    return result;
  }
  const sameAsUsual = () => JSON.stringify(ranges()) === JSON.stringify(usual);

  const rows = [];
  const plan = h('div', { class: 'day-plan', role: 'group', 'aria-label': 'Planning du jour : touchez une heure pour la fermer ou l\'ouvrir' });
  for (let minute = first; minute < last; minute += step) {
    const here = dayBookings.filter(b => b.start < minute + step && minute < b.start + b.duration);
    const names = here.map(b => (b.start >= minute ? b.name : `${b.name} (suite)`)).join(', ');
    const stateLabel = h('span', { class: 'day-plan-state' });
    const row = h('button', { type: 'button', class: 'day-plan-row', dataset: { minute: String(minute) } },
      h('span', { class: 'day-plan-time' }, shortTime(minute)),
      stateLabel,
      h('span', { class: 'day-plan-who' }, names));
    row.addEventListener('click', () => {
      if (open.has(minute)) open.delete(minute);
      else open.add(minute);
      until.value = '';
      update();
    });
    rows.push({ minute, row, state: stateLabel, usual: isOpenIn(usual, minute), busy: here.length > 0 });
    plan.append(row);
  }

  const until = h('input', { name: 'until', type: 'date', min: date });
  const reason = h('input', { name: 'reason', type: 'text', maxlength: '80', placeholder: 'Congés, formation, rendez-vous…', value: saved?.reason || '' });
  const untilField = field({ id: 'jour-jusqu', label: "Fermé jusqu'au", optional: true, hint: 'Pour des congés : le dernier jour de fermeture.', control: until });
  const reasonField = field({ id: 'jour-motif', label: 'Motif', optional: true, hint: 'Affiché sur le site pour une fermeture.', control: reason });
  const summary = h('p', { class: 'day-plan-summary', role: 'status' });

  const shortcut = (label, run) => h('button', { type: 'button', class: 'btn btn--small btn--outline', onclick: () => { run(); update(); } }, h('span', {}, label));
  const shortcuts = h('div', { class: 'day-plan-shortcuts' },
    shortcut('Fermé toute la journée', () => open.clear()),
    usual.length ? shortcut("Horaires d'habitude", () => {
      open.clear();
      for (const { minute, usual: wasOpen } of rows) if (wasOpen) open.add(minute);
      until.value = '';
    }) : null);

  function update() {
    for (const item of rows) {
      const isOpen = open.has(item.minute);
      item.row.classList.toggle('is-open', isOpen);
      item.row.classList.toggle('is-changed', isOpen !== item.usual);
      item.row.classList.toggle('is-busy', item.busy);
      item.row.setAttribute('aria-pressed', String(isOpen));
      item.state.textContent = isOpen ? 'Ouvert' : 'Fermé';
    }
    const chosen = ranges();
    summary.textContent = !chosen.length ? 'Fermé toute la journée.'
      : `Ouvert ${rangesLabel(chosen)}${sameAsUsual() ? ", comme d'habitude" : ''}.`;
    untilField.hidden = chosen.length > 0;
    reasonField.hidden = sameAsUsual();
    error.hidden = true;
    let moved = outside(date, chosen);
    if (!chosen.length && until.value > date) {
      for (let day = addDays(date, 1); day <= until.value; day = addDays(day, 1)) moved += bookingsOn(day).filter(isActive).length;
    }
    warning.hidden = !moved;
    warning.textContent = `${plural(moved, 'rendez-vous déjà pris tombe', 'rendez-vous déjà pris tombent')} pendant les heures fermées : ils restent enregistrés, pensez à prévenir les clients.`;
  }
  until.addEventListener('change', update);

  const submit = h('button', { type: 'submit', class: 'btn' }, h('span', {}, 'Enregistrer'), icon('check'));
  const form = h('form', { class: 'sheet-form', novalidate: true },
    h('p', { class: 'field-hint' }, 'Touchez une heure pour la fermer ou l\'ouvrir. Seul ce jour change.'),
    shortcuts, plan, summary, untilField, reasonField, warning, error, h('div', { class: 'sheet-actions' }, submit));

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const chosen = ranges();
    if (chosen.length > 8) {
      error.textContent = 'Au plus 8 plages ouvertes dans une journée.';
      error.hidden = false;
      return;
    }
    submit.disabled = true;
    try {
      let closures;
      let message;
      if (sameAsUsual()) {
        if (saved) ({ closures } = await call(`/api/salon/closures/${date}`, { method: 'DELETE' }));
        if (holiday && !holiday.open && usual.length) ({ holidays: state.holidays } = await call('/api/salon/holidays', { method: 'PUT', body: { date, open: true } }));
        message = usual.length ? `Horaires habituels le ${formatLong(date)}.` : `Le ${formatLong(date)} reste fermé, comme d'habitude.`;
      } else if (!chosen.length) {
        const period = { from: date, to: until.value > date ? until.value : date };
        ({ closures } = await call('/api/salon/closures', { method: 'POST', body: { date, until: period.to, reason: reason.value } }));
        message = `Le salon sera fermé ${periodLabel(period)}. C'est annoncé sur le site.`;
      } else {
        const hours = chosen.map(range => ({ start: fromMinutes(range.start), end: fromMinutes(range.end) }));
        ({ closures } = await call('/api/salon/closures', { method: 'POST', body: { date, reason: reason.value, hours } }));
        message = `Le ${formatLong(date)}, le salon sera ${specialLabel(date, chosen)}.`;
      }
      if (closures) state.closures = closures;
      sheet.dialog.close();
      refresh();
      toast(message);
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      submit.disabled = false;
    }
  });

  sheet.body.replaceChildren(form);
  update();
  // Le planning s'ouvre sur la première heure ouverte (ou le début de la journée habituelle).
  const anchor = rows.find(item => open.has(item.minute)) || rows.find(item => item.usual) || rows[0];
  anchor?.row.focus();
}

// ── Vue « Fréquentation » ─────────────────────────────────────────────────
// Les visites du site, comptées par le site lui-même : ni cookie, ni service extérieur.

const PAGE_NAMES = {
  '/': 'La une', '/prestations': 'La carte', '/galerie': 'En images', '/reservation': 'Prendre rendez-vous',
  '/nous-trouver': 'Pratique', '/mentions-legales': 'Mentions légales', '/confidentialite': 'Confidentialité', '/conditions': "Conditions d'utilisation",
};

async function mountAudience() {
  const body = h('div', { class: 'audience' }, h('p', { class: 'empty' }, 'Chargement…'));
  refs.view.replaceChildren(
    h('p', { class: 'view-lead' }, "Les visites du site sur les 30 derniers jours. Le site les compte lui-même, sans cookie : les robots, vos propres visites et les personnes qui refusent d'être suivies ne sont pas comptés."),
    body);

  let data;
  try {
    data = await call('/api/salon/stats?jours=30');
  } catch (err) {
    body.replaceChildren(h('p', { class: 'notice notice--error', role: 'alert' }, err.message));
    return;
  }
  if (state.tab !== 'audience') return;

  const { totals, devices } = data;
  const most = Math.max(1, ...data.days.map(day => day.visitors));
  const phones = devices.mobile + devices.desktop ? Math.round((devices.mobile / (devices.mobile + devices.desktop)) * 100) : 0;
  const cards = [
    { value: totals.visitors, label: 'Visiteurs' },
    { value: totals.views, label: 'Pages vues' },
    { value: totals.bookings, label: 'Réservations en ligne' },
    { value: `${phones} %`, label: 'Sur téléphone' },
  ];
  const ranking = (title, items) => h('section', { class: 'audience-list' },
    h('h2', { class: 'group-title' }, title),
    items.length
      ? h('ol', {}, items.map(item => h('li', {}, h('span', {}, PAGE_NAMES[item.name] || item.name), h('strong', {}, String(item.count)))))
      : h('p', { class: 'empty' }, 'Aucune visite comptée pour le moment.'));

  body.replaceChildren(
    h('div', { class: 'stats' }, cards.map(card => h('div', { class: 'stat' }, h('strong', {}, String(card.value)), h('span', {}, card.label)))),
    h('figure', { class: 'chart' },
      h('figcaption', { class: 'group-title' }, 'Visiteurs par jour'),
      h('div', { class: 'chart-bars', role: 'img', 'aria-label': `Visiteurs par jour depuis le ${formatLong(data.days[0].date)} : ${totals.visitors} au total.` },
        data.days.map(day => {
          const bar = h('span', { class: `chart-bar${day.visitors ? '' : ' is-empty'}`, title: `${capitalize(formatShort(day.date))} : ${plural(day.visitors, 'visiteur', 'visiteurs')}` });
          bar.style.height = `${Math.max(2, (day.visitors / most) * 100)}%`;
          return bar;
        })),
      h('p', { class: 'chart-axis' }, h('span', {}, capitalize(formatShort(data.days[0].date))), h('span', {}, "Aujourd'hui"))),
    h('div', { class: 'audience-cols' },
      ranking('Pages les plus vues', data.pages),
      ranking("D'où viennent les visiteurs", data.sources)));
}

// ── Fenêtres ──────────────────────────────────────────────────────────────

function closeSheets() {
  for (const sheet of document.querySelectorAll('dialog.sheet')) sheet.close();
}

function openSheet({ eyebrow, title, onClose }) {
  closeSheets();
  const heading = h('h2', { id: 'fenetre-titre' }, title);
  const body = h('div', { class: 'sheet-body' });
  const dialog = h('dialog', { class: 'sheet', 'aria-labelledby': 'fenetre-titre' },
    h('div', { class: 'sheet-head' },
      h('div', {}, eyebrow ? h('p', { class: 'eyebrow' }, eyebrow) : null, heading),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Fermer', onclick: () => dialog.close() }, icon('close'))),
    body);
  // Un clic sur le fond (la boîte elle-même, hors de son contenu) ferme la fenêtre.
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    dialog.remove();
    onClose?.();
  });
  document.body.append(dialog);
  dialog.showModal();
  return { dialog, body, heading };
}

// — Fiche d'un rendez-vous —

function openDetail(id) {
  const booking = state.bookings.find(b => b.id === id);
  if (!booking) return;
  const sheet = openSheet({ eyebrow: 'Rendez-vous', title: booking.name });
  const entry = { id, sheet, asking: null, error: '' };
  // La fermeture est signalée après coup : on n'efface la fiche courante que si c'est bien celle-ci.
  sheet.dialog.addEventListener('close', () => {
    if (detail === entry) detail = null;
  });
  detail = entry;
  renderDetail();
}

function refreshDetail() {
  if (!detail) return;
  if (!state.bookings.some(b => b.id === detail.id)) detail.sheet.dialog.close();
  // En plein déplacement, on ne redessine pas : le jour et l'heure en cours de choix seraient perdus.
  else if (detail.asking !== 'move') renderDetail();
}

async function detailAction(run) {
  const current = detail;
  current.error = '';
  current.asking = null;
  try {
    await run();
  } catch (err) {
    current.error = err.message;
  }
  if (detail === current) renderDetail({ focus: true });
}

function renderDetail({ focus = false } = {}) {
  const booking = state.bookings.find(b => b.id === detail.id);
  if (!booking) return; // supprimé entre-temps : la fenêtre est en train de se fermer
  const row = (label, value) => h('div', {}, h('dt', {}, label), h('dd', {}, value));
  const received = new Date(booking.createdAt);
  const setStatus = (status, force = false) => detailAction(async () => {
    try {
      const result = await call(`/api/salon/bookings/${booking.id}`, { method: 'PATCH', body: { status, force } });
      upsert(result.booking);
    } catch (err) {
      if (err.data?.code !== 'slot_taken') throw err;
      // Rétablir un rendez-vous dont la place a été reprise : on demande avant de les superposer.
      detail.asking = 'restore-overlap';
    }
  });
  const ask = question => {
    detail.asking = question;
    renderDetail({ focus: true });
  };
  const button = (label, variant, onclick, iconName) => h('button', { type: 'button', class: `btn btn--small ${variant}`, onclick },
    h('span', {}, label), iconName ? icon(iconName) : null);

  /**
   * De quoi déplacer le rendez-vous : un jour, puis une heure. Les heures déjà prises restent
   * proposées (« superposé ») : la coiffeuse peut prendre deux clientes à la fois si elle le veut.
   * confirming : on valide la demande en même temps (« Confirmer à une autre heure »).
   */
  const moveControls = ({ confirming = false } = {}) => {
    const day = h('input', { type: 'date', min: state.today, required: true });
    day.value = booking.date >= state.today ? booking.date : state.today;
    const slot = h('select', { required: true });
    let taken = new Set();
    const note = h('p', { class: 'field-hint' });
    const label = h('span', {}, '');
    const go = h('button', { type: 'button', class: 'btn btn--small', onclick: () => detailAction(async () => {
      const body = { date: day.value, time: slot.value, force: taken.has(slot.value), ...(confirming && { status: 'confirmed' }) };
      const result = await call(`/api/salon/bookings/${booking.id}`, { method: 'PATCH', body });
      state.day = result.booking.date;
      upsert(result.booking);
      toast(`${result.booking.name} · ${whenLabel(result.booking)}`, {
        title: body.force ? 'Rendez-vous superposé' : confirming ? 'Rendez-vous confirmé' : 'Rendez-vous déplacé',
      });
    }) }, label, icon('check'));
    /** Le bouton dit ce qui va se passer : déplacer, ou superposer à tel rendez-vous. */
    const describe = () => {
      const overlapping = taken.has(slot.value);
      label.textContent = overlapping ? (confirming ? 'Confirmer en superposant' : 'Superposer ici')
        : confirming ? 'Confirmer à cette heure' : 'Déplacer ici';
      note.textContent = overlapping ? overlapNote(day.value, slot.value, booking.duration, booking.id, staffIdOf(booking)) : '';
    };
    slot.addEventListener('change', describe);
    go.disabled = true;
    describe();
    let request = 0;
    const loadTimes = async () => {
      const current = ++request;
      go.disabled = true;
      slot.replaceChildren(h('option', { value: '' }, day.value ? 'Chargement…' : 'Choisissez une date'));
      describe();
      if (!day.value) return;
      try {
        const result = await call(`/api/salon/bookings/${booking.id}/slots?date=${day.value}`);
        if (current !== request) return;
        // Son propre créneau n'est pas proposé : déplacer, c'est aller ailleurs.
        const choices = result.slots.filter(s => !(day.value === booking.date && s.time === booking.time));
        taken = new Set(choices.filter(s => !s.available).map(s => s.time));
        if (!choices.length) {
          slot.replaceChildren(h('option', { value: '' }, result.closed ? 'Salon fermé ce jour-là' : 'Aucune heure possible'));
          return;
        }
        slot.replaceChildren(...slotOptions(choices));
        go.disabled = false;
        describe();
      } catch (err) {
        if (current === request) slot.replaceChildren(h('option', { value: '' }, err.message));
      }
    };
    day.addEventListener('change', loadTimes);
    loadTimes();
    return [
      h('p', { class: 'sheet-question' }, confirming
        ? `Confirmer cette demande (${durationLabel(booking.duration)}) à une autre heure. Le client en est prévenu :`
        : `Déplacer ce rendez-vous (${durationLabel(booking.duration)}) au :`),
      h('div', { class: 'field-row sheet-move' },
        field({ id: 'deplacer-date', label: 'Jour', control: day }),
        field({ id: 'deplacer-heure', label: 'Heure', control: slot })),
      note,
      go,
      button('Ne pas déplacer', 'btn--outline', () => ask(null)),
    ];
  };

  /** Rallonger ou raccourcir : une tranche de plus ou de moins. */
  const resize = (duration, force = false) => detailAction(async () => {
    try {
      const result = await call(`/api/salon/bookings/${booking.id}`, { method: 'PATCH', body: { duration, force } });
      upsert(result.booking);
    } catch (err) {
      if (err.data?.code !== 'slot_taken') throw err;
      // Le rendez-vous rallongé déborde sur un autre : on demande avant de les superposer.
      detail.asking = 'overlap';
      detail.resizeTo = duration;
    }
  });
  const step = config.slotStep;

  /** Confier le rendez-vous à une autre personne : il passe sur sa ligne de l'agenda. */
  const assign = (staff, force = false) => detailAction(async () => {
    try {
      const result = await call(`/api/salon/bookings/${booking.id}`, { method: 'PATCH', body: { staff, force } });
      upsert(result.booking);
      toast(`${booking.name} · ${whenLabel(booking)}`, { title: `Avec ${staffName(result.booking)}` });
    } catch (err) {
      if (err.data?.code !== 'slot_taken') throw err;
      // Elle a déjà quelqu'un à ce moment-là : on demande avant de les superposer.
      detail.asking = 'staff-overlap';
      detail.staffTo = staff;
    }
  });
  let who = null;
  if (state.staff.length && booking.status !== 'cancelled') {
    who = h('select', { 'aria-label': 'Avec', onchange: event => assign(event.target.value) },
      people().map(person => h('option', { value: person.id, selected: person.id === staffIdOf(booking) }, person.name)));
  } else if (state.staff.length || booking.staffName) {
    who = booking.staffName || staffName(booking);
  }

  let actions;
  if (detail.asking === 'move' || detail.asking === 'confirm-move') {
    actions = moveControls({ confirming: detail.asking === 'confirm-move' });
  } else if (detail.asking === 'staff-overlap') {
    const to = people().find(p => p.id === detail.staffTo)?.name || OWNER;
    actions = [
      h('p', { class: 'sheet-question' }, `${to} a déjà un rendez-vous à ce moment-là. Les superposer ?`),
      button('Oui, superposer', '', () => assign(detail.staffTo, true), 'check'),
      button('Non', 'btn--outline', () => ask(null)),
    ];
  } else if (detail.asking === 'overlap') {
    actions = [
      h('p', { class: 'sheet-question' }, `Rallongé à ${durationLabel(detail.resizeTo)}, ce rendez-vous déborde sur un autre. Les superposer ?`),
      button('Oui, superposer', '', () => resize(detail.resizeTo, true), 'check'),
      button('Non', 'btn--outline', () => ask(null)),
    ];
  } else if (detail.asking === 'no-show') {
    actions = [
      h('p', { class: 'sheet-question' }, `Noter que ${booking.name} n'est pas venu(e) ? Sa fiche passera en « Ne plus reprendre » : plus de réservation en ligne avec ce numéro.`),
      button('Oui, pas venu(e)', 'btn--danger', () => detailAction(async () => {
        const result = await call(`/api/salon/bookings/${booking.id}`, { method: 'PATCH', body: { noShow: true } });
        upsert(result.booking);
        toast(`${booking.name} : fiche marquée « Ne plus reprendre ».`, { title: 'Rendez-vous non honoré' });
      }), 'ban'),
      button('Non', 'btn--outline', () => ask(null)),
    ];
  } else if (detail.asking === 'restore-overlap') {
    actions = [
      h('p', { class: 'sheet-question' }, 'Sa place a été reprise par un autre rendez-vous. Le rétablir quand même, en les superposant ?'),
      button('Oui, superposer', '', () => setStatus('confirmed', true), 'check'),
      button('Non', 'btn--outline', () => ask(null)),
    ];
  } else if (detail.asking === 'cancel') {
    actions = [
      h('p', { class: 'sheet-question' }, "Annuler ce rendez-vous ? Le client est prévenu par notification s'il les a acceptées, et sur sa page de rendez-vous. Le créneau sera de nouveau proposé en ligne."),
      button('Oui, annuler', 'btn--danger', () => setStatus('cancelled')),
      button('Non, le garder', 'btn--outline', () => ask(null)),
    ];
  } else if (detail.asking === 'delete') {
    actions = [
      h('p', { class: 'sheet-question' }, 'Supprimer définitivement ce rendez-vous ?'),
      button('Oui, supprimer', 'btn--danger', () => detailAction(async () => {
        await call(`/api/salon/bookings/${booking.id}`, { method: 'DELETE' });
        drop(booking.id);
      })),
      button('Non', 'btn--outline', () => ask(null)),
    ];
  } else if (booking.status === 'cancelled') {
    actions = [
      // Le client sans notifications ne sait pas que le salon a annulé : un SMS tout prêt.
      booking.cancelledBy !== 'client' && booking.phone && booking.date >= state.today
        ? h('a', { class: 'btn btn--small', href: cancelSms(booking) }, h('span', {}, 'Prévenir par SMS'), icon('phone'))
        : null,
      button('Rétablir', '', () => setStatus('confirmed'), 'check'),
      button('Supprimer', 'btn--danger', () => ask('delete'), 'trash'),
    ];
  } else {
    actions = [
      booking.status === 'pending' ? button('Confirmer', '', () => setStatus('confirmed'), 'check') : null,
      booking.status === 'pending' ? button('Confirmer à une autre heure', 'btn--outline', () => ask('confirm-move'), 'clock') : null,
      button('Déplacer', 'btn--outline', () => ask('move'), 'move'),
      // L'heure est passée et la personne n'est pas venue : noté, et sa fiche passe en « Ne plus reprendre ».
      started(booking) && !booking.noShow ? button('Pas venu(e)', 'btn--outline', () => ask('no-show'), 'ban') : null,
      button('Annuler le rendez-vous', 'btn--danger', () => ask('cancel')),
    ];
  }

  const actionBar = h('div', { class: 'sheet-actions' }, actions);
  detail.sheet.heading.textContent = booking.name;
  detail.sheet.body.replaceChildren(...[
    h('p', { class: 'sheet-actions' }, statusBadge(booking),
      booking.status === 'cancelled' && booking.cancelledBy === 'client' ? h('span', { class: 'badge badge--neutral' }, 'Par le client') : null,
      h('span', { class: 'badge badge--neutral' }, booking.source === 'salon' ? 'Saisi au salon' : 'Réservé en ligne'),
      clientsView.isBlocked(booking) ? h('span', { class: 'badge badge--blocked' }, 'Ne plus reprendre') : null),
    h('dl', { class: 'detail-list' },
      who ? row('Avec', who) : null,
      row('Prestation', booking.serviceName),
      row('Date', capitalize(formatLong(booking.date))),
      row('Heure', hoursLabel(booking)),
      row('Durée', h('span', { class: 'duration-edit' },
        booking.status === 'cancelled' ? null : h('button', {
          type: 'button', class: 'icon-btn icon-btn--small', 'aria-label': `Raccourcir de ${step} minutes`,
          disabled: booking.duration <= step, onclick: () => resize(booking.duration - step),
        }, '−'),
        h('span', {}, durationLabel(booking.duration)),
        booking.status === 'cancelled' ? null : h('button', {
          type: 'button', class: 'icon-btn icon-btn--small', 'aria-label': `Rallonger de ${step} minutes`,
          onclick: () => resize(booking.duration + step),
        }, '+'))),
      row('Tarif', priceText(booking)),
      booking.phone ? row('Téléphone', h('a', { class: 'link', href: telHref(booking.phone) }, booking.phone)) : null,
      booking.email ? row('E-mail', h('a', { class: 'link', href: `mailto:${booking.email}` }, booking.email)) : null,
      booking.note ? row('Message', booking.note) : null,
      booking.cancelReason ? row("Raison de l'annulation", booking.cancelReason) : null,
      booking.attending && booking.status !== 'cancelled' && !booking.noShow ? row('Présence', 'Le client a confirmé qu\'il vient') : null,
      booking.noShow ? row('Présence', h('strong', { class: 'text-danger' }, 'Pas venu(e)')) : null,
      booking.lateCancel ? row('Annulation', h('strong', { class: 'text-danger' }, 'De dernière minute')) : null,
      row('Reçu le', `${received.toLocaleDateString('fr-FR')} à ${received.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`),
      row('Fiche client', h('button', { type: 'button', class: 'link', onclick: () => clientsView.openClient(clientsView.clientOf(booking)?.key) }, 'Voir son historique'))),
    detail.error ? h('p', { class: 'notice notice--error', role: 'alert' }, detail.error) : null,
    actionBar,
  ].filter(Boolean));
  if (focus) actionBar.querySelector('button')?.focus();
}

// — Nouveau rendez-vous, saisi par la coiffeuse —

function openNewBooking({ date = '', time = '', name: knownName = '', phone: knownPhone = '', staff: knownStaff = '' } = {}) {
  const sheet = openSheet({ eyebrow: 'Saisie au salon', title: 'Nouveau rendez-vous' });
  const error = h('p', { class: 'notice notice--error', role: 'alert', hidden: true });
  const categories = [...new Set(config.services.map(service => service.category))];
  const service = h('select', { name: 'serviceId', required: true }, categories.map(category => h('optgroup', { label: category },
    config.services.filter(s => s.category === category).map(s => h('option', { value: s.id }, `${s.name} · ${durationLabel(s.duration)} · ${priceText(s)}`)))));
  const day = h('input', { name: 'date', type: 'date', min: state.today, required: true });
  day.value = date || (state.day >= state.today ? state.day : state.today);
  const slot = h('select', { name: 'time', required: true });
  const name = h('input', { name: 'name', type: 'text', maxlength: '60', autocomplete: 'off', required: true });
  const phone = h('input', { name: 'phone', type: 'tel', inputmode: 'tel', maxlength: '30', autocomplete: 'off' });
  // Depuis une fiche client : le nom et le téléphone sont déjà connus.
  name.value = knownName;
  phone.value = knownPhone;
  // Sinon, en tapant le nom (ou le numéro) : les fiches qui existent déjà. En choisir une range le
  // rendez-vous sur cette fiche (même nom, même numéro) au lieu d'en créer une nouvelle.
  const suggestions = h('div', { class: 'client-suggest', hidden: true, 'aria-live': 'polite' });
  let picked = knownName ? { name: knownName, phone: knownPhone } : null;
  const suggestFor = text => {
    if (picked && name.value === picked.name && phone.value === picked.phone) {
      suggestions.replaceChildren(h('p', { class: 'client-suggest-picked' }, icon('check'), `Fiche de ${picked.name}`));
      suggestions.hidden = false;
      return;
    }
    picked = null;
    const found = clientsView.suggest(text);
    suggestions.hidden = !found.length;
    suggestions.replaceChildren(...(found.length ? [
      h('p', { class: 'client-suggest-title' }, 'Déjà cliente ? Touchez sa fiche :'),
      ...found.map(client => h('button', {
        type: 'button', class: 'client-suggest-item',
        onclick: () => {
          name.value = client.name;
          phone.value = client.phone;
          picked = { name: client.name, phone: client.phone };
          suggestFor('');
        },
      }, h('strong', {}, client.name), h('span', {}, [client.phone, client.summary].filter(Boolean).join(' · ')),
      client.note ? h('span', { class: 'client-suggest-note' }, client.note) : null)),
    ] : []));
  };
  name.addEventListener('input', debounce(() => suggestFor(name.value), 120));
  phone.addEventListener('input', debounce(() => { if (!name.value.trim()) suggestFor(phone.value); }, 120));
  if (picked) suggestFor('');
  const note = h('input', { name: 'note', type: 'text', maxlength: '200', autocomplete: 'off' });
  // Avec des employées : sur quelle ligne de l'agenda (la ligne cliquée dans la journée, sinon la coiffeuse).
  const staff = state.staff.length
    ? h('select', { name: 'staff' }, people().map(person => h('option', { value: person.id, selected: person.id === knownStaff }, person.name)))
    : null;
  // Les e-mails aux clients en service : le client avec une adresse reçoit la confirmation et le rappel.
  const email = config.mail ? h('input', { name: 'email', type: 'email', inputmode: 'email', maxlength: '120', autocomplete: 'off' }) : null;
  const submitLabel = h('span', {}, 'Enregistrer');
  const submit = h('button', { type: 'submit', class: 'btn', disabled: true }, submitLabel, icon('check'));
  // Une heure déjà prise reste proposée : la coiffeuse peut prendre deux clientes à la fois.
  let taken = new Set();
  const overlap = h('p', { class: 'field-hint' });
  const durationOf = () => config.services.find(s => s.id === service.value)?.duration || 0;
  const describe = () => {
    const overlapping = taken.has(slot.value);
    submitLabel.textContent = overlapping ? 'Enregistrer en superposant' : 'Enregistrer';
    overlap.textContent = overlapping ? overlapNote(day.value, slot.value, durationOf(), '', staff?.value || '') : '';
  };

  const fail = message => {
    error.textContent = message;
    error.hidden = false;
  };

  let request = 0;
  let wanted = time;
  async function loadTimes() {
    const current = ++request;
    submit.disabled = true;
    taken = new Set();
    describe();
    if (!day.value) {
      slot.replaceChildren(h('option', { value: '' }, 'Choisissez une date'));
      return;
    }
    slot.replaceChildren(h('option', { value: '' }, 'Chargement…'));
    try {
      const who = staff?.value ? `&staff=${encodeURIComponent(staff.value)}` : '';
      const result = await call(`/api/availability?service=${service.value}&date=${day.value}&salon=1${who}`);
      if (current !== request) return;
      if (!result.slots.length) {
        slot.replaceChildren(h('option', { value: '' }, result.closed ? 'Salon fermé ce jour-là' : 'Aucune heure possible'));
        return;
      }
      taken = new Set(result.slots.filter(s => !s.available).map(s => s.time));
      // L'heure choisie dans l'agenda d'abord, sinon la première heure libre.
      const first = result.slots.find(s => s.time === wanted) || result.slots.find(s => s.available) || result.slots[0];
      slot.replaceChildren(...slotOptions(result.slots, first.time));
      slot.value = first.time;
      submit.disabled = false;
      describe();
    } catch (err) {
      if (current === request) fail(err.message);
    }
  }
  slot.addEventListener('change', () => {
    wanted = slot.value;
    describe();
  });
  service.addEventListener('change', loadTimes);
  day.addEventListener('change', loadTimes);
  staff?.addEventListener('change', loadTimes);

  const form = h('form', { class: 'sheet-form', novalidate: true },
    staff ? field({ id: 'nouveau-avec', label: 'Avec', control: staff }) : null,
    field({ id: 'nouveau-prestation', label: 'Prestation', control: service }),
    h('div', { class: 'field-row' },
      field({ id: 'nouveau-date', label: 'Date', control: day }),
      field({ id: 'nouveau-heure', label: 'Heure', control: slot })),
    overlap,
    field({ id: 'nouveau-nom', label: 'Nom du client', control: name }),
    suggestions,
    field({ id: 'nouveau-telephone', label: 'Téléphone', optional: true, control: phone }),
    email ? field({ id: 'nouveau-email', label: 'E-mail', optional: true, hint: 'Le client reçoit la confirmation et un rappel la veille.', control: email }) : null,
    field({ id: 'nouveau-note', label: 'Note', optional: true, control: note }),
    error,
    h('div', { class: 'sheet-actions' }, submit));

  form.addEventListener('submit', async event => {
    event.preventDefault();
    error.hidden = true;
    if (!name.value.trim()) {
      fail('Indiquez le nom du client.');
      name.focus();
      return;
    }
    submit.disabled = true;
    try {
      const { booking } = await call('/api/salon/bookings', {
        method: 'POST',
        body: {
          serviceId: service.value, date: day.value, time: slot.value, name: name.value, phone: phone.value, note: note.value,
          ...(email && { email: email.value }),
          ...(staff && { staff: staff.value }),
          force: taken.has(slot.value),
        },
      });
      markFresh(booking.id);
      state.day = booking.date;
      sheet.dialog.close();
      upsert(booking);
      toast(`${booking.name} · ${whenLabel(booking)}`, { title: taken.has(booking.time) ? 'Rendez-vous superposé' : 'Rendez-vous enregistré' });
    } catch (err) {
      fail(err.data?.fields ? Object.values(err.data.fields).join(' ') : err.message);
      if (err.status === 409) await loadTimes();
      else submit.disabled = false;
    }
  });

  sheet.body.replaceChildren(form);
  loadTimes();
  (knownName ? service : name).focus();
}

// — Mot de passe —

function openPassword() {
  const sheet = openSheet({ eyebrow: 'Sécurité', title: 'Changer le mot de passe' });
  const error = h('p', { class: 'notice notice--error', role: 'alert', hidden: true });
  const current = h('input', { name: 'current', type: 'password', autocomplete: 'current-password', required: true });
  const next = h('input', { name: 'next', type: 'password', autocomplete: 'new-password', required: true });
  const confirm = h('input', { name: 'confirm', type: 'password', autocomplete: 'new-password', required: true });
  const submit = h('button', { type: 'submit', class: 'btn' }, h('span', {}, 'Changer le mot de passe'), icon('lock'));

  const fail = message => {
    error.textContent = message;
    error.hidden = false;
  };

  const form = h('form', { class: 'sheet-form', novalidate: true },
    h('input', { class: 'sr-only', type: 'text', name: 'username', autocomplete: 'username', value: 'salon', tabindex: '-1', 'aria-hidden': 'true', readonly: true }),
    field({ id: 'mdp-actuel', label: 'Mot de passe actuel', control: current }),
    field({ id: 'mdp-nouveau', label: 'Nouveau mot de passe', hint: '10 caractères au minimum.', control: next }),
    field({ id: 'mdp-confirmation', label: 'Confirmez le nouveau mot de passe', control: confirm }),
    error,
    h('div', { class: 'sheet-actions' }, submit));

  form.addEventListener('submit', async event => {
    event.preventDefault();
    error.hidden = true;
    if (next.value.length < 10) return fail('Le nouveau mot de passe doit contenir au moins 10 caractères.');
    if (next.value !== confirm.value) return fail('Les deux mots de passe ne sont pas identiques.');
    submit.disabled = true;
    try {
      await call('/api/salon/password', { method: 'POST', body: { current: current.value, next: next.value } });
      sheet.dialog.close();
      toast('Les autres appareils connectés ont été déconnectés.', { title: 'Mot de passe modifié' });
    } catch (err) {
      fail(err.message);
      submit.disabled = false;
    }
    return undefined;
  });

  sheet.body.replaceChildren(form);
  current.focus();
}

// ── Démarrage ─────────────────────────────────────────────────────────────

async function start() {
  try {
    const session = await api('/api/salon/session');
    codeSource = session.codeSource || codeSource;
    accountHasUsername = !session.configured || session.username;
    if (!session.configured) showAuth('setup');
    else if (!session.authenticated) showAuth('login');
    else await enter();
  } catch (err) {
    root.replaceChildren(h('p', { class: 'notice notice--error', role: 'alert' }, err.message));
  }
}

start();

'use strict';

const { nowInZone, isValidDate, isValidMonth, addDays, daysBetween, formatShort, frTime } = require('./time');
const availability = require('./availability');
const { createBookings, cleanText } = require('./bookings');
const { createReminders } = require('./reminders');
const { createAuth } = require('./auth');
const { createEvents } = require('./events');
const { createLimiter } = require('./ratelimit');
const { createStatic, createVersion } = require('./static');
const { createStats } = require('./stats');
const { createSettings } = require('./settings');
const { createSalonEvent, imagesOf } = require('./salon-event');
const { createHolidays } = require('./holidays');
const { createClients } = require('./clients');
const { createStaff } = require('./staff');
const { createMailer, readEmail } = require('./mail');
const { createMails } = require('./mails');
const { createSms } = require('./sms');
const { HttpError, clientIp, isSecure, sameOrigin, readJson, applySecurityHeaders, send, sendJson, sendHtml } = require('./http');
const views = require('./views');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Le site. Sur l'ordinateur du salon, tout est sur place. En ligne sur Cloudflare (voir
 * cloudflare/worker.js), quelques pièces changent :
 *   setupCode   : le code de première connexion, choisi dans les réglages (sinon tiré au sort) ;
 *   timers      : false, le site ne garde aucun minuteur et se fait réveiller (maintain, rappels) ;
 *   assetVersion: l'empreinte des styles et des scripts, calculée à la publication ;
 *   serveStatic : les fichiers de public/, servis par Cloudflare avant d'arriver ici ;
 *   live        : les réglages du direct (src/events.js).
 *   mail        : { apiKey, from } pour les e-mails aux clients (src/mail.js, Brevo) ; sans clé, pas d'e-mail.
 * sendPush et mailer ne se donnent que dans les tests : de quoi envoyer une notification ou un
 * e-mail sans passer par Internet.
 */
function createApp({
  config: base, store, clock = () => nowInZone(base.timezone),
  setupCode, timers = true, assetVersion = createVersion(base.publicDir), serveStatic = createStatic(base.publicDir), live = {},
  sendPush, mail = {}, mailer: givenMailer, smsGate = {}, smsRequest,
}) {
  // La configuration « vivante » : salon.config.js, plus ce que la coiffeuse a réglé depuis son espace.
  const settings = createSettings({ base, store, keepMedia: () => imagesOf(store.salonEvent.get()) });
  const { config } = settings;
  // Les jours fermés : ceux que la coiffeuse a saisis, et les jours fériés (fermés d'office).
  const holidays = createHolidays({ config, store, clock });
  const clients = createClients({ store });
  const staff = createStaff({ store, clock });
  const salonEvent = createSalonEvent({ store, clock, describe: settings.describe, sweepMedia: settings.sweepMedia });
  const closedDays = () => holidays.closures();
  const mailer = givenMailer || createMailer({
    apiKey: mail.apiKey, from: mail.from || config.contact.email, name: config.name, replyTo: config.contact.email,
  });
  const bookings = createBookings({ config, store, clock, closures: closedDays, acceptEmail: mailer.enabled, isBlocked: clients.isBlocked });
  const reminders = createReminders({ config, store, clock, ...(sendPush && { send: sendPush }) });
  const mails = createMails({ config, store, clock, mailer, pageOf: reminders.pageOf });
  // Le rappel par SMS la veille (src/sms.js) : seulement avec les identifiants de SMS Gateway.
  const sms = createSms({ config, store, clock, ...smsGate, ...(smsRequest && { request: smsRequest }) });
  /**
   * Les nouvelles du salon au client : notification sur ses appareils, e-mail s'il a laissé son
   * adresse. Attendues avant de répondre (sur Cloudflare, un envoi laissé en route peut être
   * coupé) ; un envoi raté ne casse rien.
   */
  const tell = (booking, kind) => Promise.all([
    kind === 'received' ? 0 : reminders.notify(booking, kind).catch(err => console.error('[notifications]', err)),
    mails.notify(booking, kind).catch(err => console.error('[e-mails]', err)),
  ]);
  /**
   * Alerte sur le téléphone de la coiffeuse, même quand son espace est fermé. Attendue avant de
   * répondre : sur Cloudflare, un envoi laissé en route peut être coupé une fois la réponse partie.
   */
  const alertSalon = news => reminders.alertSalon(news).catch(err => {
    console.error('[alertes]', err);
    return 0;
  });
  const whenOf = booking => `${formatShort(booking.date)} à ${frTime(booking.start)}`;
  const auth = createAuth({ store, setupCode });
  const events = createEvents(live);
  const stats = createStats({ store, clock, saveEveryMs: timers ? 30_000 : 0 });

  const limits = {
    api: createLimiter({ max: 300, windowMs: 60_000 }),
    booking: createLimiter({ max: 8, windowMs: 10 * 60_000 }),
    // Toutes adresses confondues : un agenda ne se remplit pas de quarante demandes en une heure.
    bookingGlobal: createLimiter({ max: 40, windowMs: 60 * 60_000 }),
    reminder: createLimiter({ max: 20, windowMs: 10 * 60_000 }),
    // Les pages du client relisent ses rendez-vous en s'ouvrant et en revenant au premier plan.
    mine: createLimiter({ max: 60, windowMs: 10 * 60_000 }),
    login: createLimiter({ max: 5, windowMs: 15 * 60_000 }),
    loginGlobal: createLimiter({ max: 40, windowMs: 15 * 60_000 }),
  };

  // La prestation la plus courte donne le « prochain créneau » (la carte peut changer : on la relit).
  const quickestService = () => config.services.reduce((a, b) => (b.duration < a.duration ? b : a));
  const serviceById = id => config.services.find(s => s.id === id);
  const snapshot = () => ({ config, bookings: store.bookings.all(), closures: closedDays(), now: clock() });

  /** « aujourd'hui à 14h30 », « demain à 9h », « mar. 13 oct. à 9h » */
  function describeSlot(slot, now) {
    if (!slot) return null;
    const offset = daysBetween(now.date, slot.date);
    const day = offset === 0 ? "aujourd'hui" : offset === 1 ? 'demain' : formatShort(slot.date);
    return { date: slot.date, time: slot.time, label: `${day} à ${frTime(slot.start)}` };
  }

  /**
   * Adresse publique du site : celle de salon.config.js une fois le site en ligne, sinon celle
   * par laquelle le visiteur est arrivé (localhost, adresse du Wi-Fi…).
   */
  function originOf(req) {
    if (config.siteUrl) return config.siteUrl;
    const host = /^[a-z0-9.-]+(:\d{1,5})?$/i.test(req.headers.host || '') ? req.headers.host : `localhost:${config.port}`;
    return `${isSecure(req, config.trustProxy) ? 'https' : 'http'}://${host}`;
  }

  function siteContext(pathname, req) {
    const state = snapshot();
    const version = assetVersion();
    return {
      config,
      path: pathname,
      origin: originOf(req),
      // Adresse d'un style ou d'un script, avec son empreinte (voir createVersion).
      asset: file => `${file}?v=${version}`,
      now: state.now,
      event: salonEvent.current(),
      eventPreview: pathname === '/evenement' && auth.readSession(req) ? salonEvent.current({ preview: true }) : null,
      status: availability.openStatus(state),
      next: describeSlot(availability.nextSlot({ ...state, service: quickestService() }), state.now),
      // Congés et fermetures à venir, annoncés dans le bandeau de la une.
      closures: availability.closurePeriods(state),
      // Seule la une affiche l'affichette aux languettes : inutile de calculer ces jours ailleurs.
      nextDays: pathname === '/' ? availability.nextOpenDays({ ...state, service: quickestService() }) : [],
      // Rappels par notification : la clé publique du serveur et les échéances proposées.
      push: { key: reminders.publicKey, leads: reminders.leads, labels: reminders.labels },
      // Les e-mails aux clients sont-ils en service (clé Brevo donnée) ?
      mail: mailer.enabled,
    };
  }

  /** Un rendez-vous avec téléphone : la fiche rangée au nom de la personne passe sur son numéro (notes gardées). */
  function adoptClient(booking) {
    if (clients.adopt(booking)) events.send('salon', 'clients', { clients: clients.all() });
  }

  /** Prévient les pages ouvertes : la journée a changé (public), le détail du rendez-vous (salon). */
  function announce(kind, booking) {
    events.send('public', 'slots', { date: booking.date });
    events.send('salon', 'booking', { kind, booking });
  }

  // ── API ────────────────────────────────────────────────────────────────

  async function api(req, res, url) {
    const { pathname, searchParams } = url;
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const ip = clientIp(req, config.trustProxy);
    const secure = isSecure(req, config.trustProxy);
    const json = (status, data, headers) => sendJson(req, res, status, data, headers);
    const reject = result => json(result.status, { error: result.error, fields: result.fields, code: result.code });
    const tooMany = (limit, error) => json(429, { error, retryAfter: limit.retryAfter }, { 'Retry-After': String(limit.retryAfter) });

    if (!limits.api.take(ip).ok) return json(429, { error: 'Trop de requêtes. Patientez un instant.' });
    if (method !== 'GET' && !sameOrigin(req)) return json(403, { error: 'Requête refusée.' });

    const route = `${method} ${pathname}`;

    // — Public —

    if (route === 'GET /api/events') return events.open('public', req, res, { ip });

    // Sert au lanceur à reconnaître le site quand il tourne déjà sur cet ordinateur.
    if (route === 'GET /api/site') return json(200, { name: config.name });

    if (route === 'GET /api/next-slot') {
      const state = snapshot();
      return json(200, { slot: describeSlot(availability.nextSlot({ ...state, service: quickestService() }), state.now) });
    }

    if (route === 'GET /api/availability') {
      const service = serviceById(searchParams.get('service'));
      const date = searchParams.get('date');
      if (!service || !isValidDate(date)) return json(400, { error: 'Paramètres invalides.' });
      const mode = searchParams.get('salon') === '1' && auth.readSession(req) ? 'salon' : 'public';
      // Au salon : les heures libres sur la ligne de l'employée choisie (sinon, celle de la coiffeuse).
      const person = mode === 'salon' ? searchParams.get('staff') || '' : '';
      const { closed, slots } = availability.daySlots({ ...snapshot(), service, date, mode, staff: person });
      return json(200, { date, closed, slots: slots.map(({ time, available }) => ({ time, available })) });
    }

    if (route === 'GET /api/availability/month') {
      const service = serviceById(searchParams.get('service'));
      const month = searchParams.get('month');
      if (!service || !isValidMonth(month)) return json(400, { error: 'Paramètres invalides.' });
      return json(200, { month, days: availability.monthSummary({ ...snapshot(), service, month }) });
    }

    if (route === 'POST /api/bookings') {
      const limit = [limits.booking.take(ip), limits.bookingGlobal.take('*')].find(state => !state.ok);
      if (limit) return tooMany(limit, 'Trop de demandes de réservation. Réessayez dans quelques minutes ou appelez le salon.');
      const body = await readJson(req);
      // Champ piège invisible : seuls les robots le remplissent.
      if (cleanText(body.website, 50)) return json(400, { error: 'Requête refusée.' });
      const result = bookings.create(body, { mode: 'public', site: originOf(req) });
      if (!result.ok) return reject(result);
      announce('created', result.booking);
      adoptClient(result.booking);
      mails.schedule(result.booking);
      sms.schedule(result.booking);
      await tell(result.booking, 'received');
      await alertSalon({ title: 'Nouvelle demande de rendez-vous', body: `${result.booking.name} · ${result.booking.serviceName} · ${whenOf(result.booking)}`, tag: `demande-${result.booking.id}` });
      stats.booking();
      // « reminder » : la référence qui permet à ce client, et à lui seul, de demander un rappel.
      return json(201, { booking: bookings.publicView(result.booking), reminder: reminders.refFor(result.booking) });
    }

    // Le client annule lui-même son rendez-vous, avec la référence reçue à la réservation.
    if (route === 'POST /api/bookings/cancel') {
      const limit = limits.reminder.take(ip);
      if (!limit.ok) return tooMany(limit, 'Trop de demandes. Réessayez dans quelques minutes.');
      const body = await readJson(req);
      const found = reminders.find(body.ref);
      if (!found) return json(404, { error: 'Rendez-vous introuvable.' });
      const result = bookings.cancelByClient(found.id, body.reason);
      if (!result.ok) return reject(result);
      reminders.forget(result.booking.id);
      announce('updated', result.booking);
      // Annulation de dernière minute : la fiche du client passe en « ne plus reprendre ».
      const late = Boolean(result.booking.lateCancel);
      if (late) events.send('salon', 'clients', { clients: clients.mark(result.booking, `Annulation de dernière minute (${whenOf(result.booking)})`) });
      await alertSalon({
        title: late ? 'Annulation de dernière minute' : 'Rendez-vous annulé par le client',
        body: `${result.booking.name} · ${whenOf(result.booking)} · Raison : ${result.booking.cancelReason}${late ? ' · Fiche marquée « Ne plus reprendre »' : ''}`,
        tag: `annulation-${result.booking.id}`,
      });
      return json(200, { booking: bookings.publicView(result.booking) });
    }

    // Le client confirme qu'il vient, depuis le bouton « Je viens » du rappel.
    if (route === 'POST /api/bookings/attend') {
      const limit = limits.reminder.take(ip);
      if (!limit.ok) return tooMany(limit, 'Trop de demandes. Réessayez dans quelques minutes.');
      const found = reminders.find((await readJson(req)).ref);
      if (!found) return json(404, { error: 'Rendez-vous introuvable.' });
      const result = bookings.attend(found.id);
      if (!result.ok) return reject(result);
      announce('updated', result.booking);
      return json(200, { booking: bookings.publicView(result.booking) });
    }

    // Les rendez-vous gardés sur l'appareil du client : où en sont-ils (confirmé, déplacé, annulé
    // par le salon) ? Un rendez-vous effacé revient sans « booking ».
    if (route === 'POST /api/bookings/mine') {
      const limit = limits.mine.take(ip);
      if (!limit.ok) return tooMany(limit, 'Trop de demandes. Réessayez dans quelques minutes.');
      const refs = [].concat((await readJson(req)).refs || []).slice(0, 5).map(String);
      return json(200, { bookings: refs.map(ref => {
        const found = reminders.find(ref);
        return found ? { ref, booking: bookings.publicView(found) } : { ref };
      }) });
    }

    // Rappel par notification : le client qui vient de réserver l'active (ou le retire) sur son appareil.
    if (route === 'POST /api/reminders' || route === 'DELETE /api/reminders') {
      const limit = limits.reminder.take(ip);
      if (!limit.ok) return tooMany(limit, 'Trop de demandes. Réessayez dans quelques minutes.');
      const body = await readJson(req);
      const result = method === 'POST'
        ? reminders.subscribe(body.ref, body.subscription)
        : reminders.unsubscribe(body.ref, String(body.endpoint || ''));
      if (!result.ok) return reject(result);
      return json(method === 'POST' ? 201 : 200, result);
    }

    // — Accès à l'espace salon —

    if (route === 'GET /api/salon/session') {
      const configured = auth.isConfigured();
      // Pas encore configuré : où trouver le code de configuration (fenêtre du serveur ou Cloudflare).
      return json(200, { configured, authenticated: Boolean(auth.readSession(req)), username: configured && auth.hasUsername(), ...(!configured && { codeSource: auth.codeSource }) });
    }

    if (route === 'POST /api/salon/setup' || route === 'POST /api/salon/login') {
      const blocked = [limits.login.check(ip), limits.loginGlobal.check('*')].find(state => !state.ok);
      if (blocked) return tooMany(blocked, `Trop de tentatives. Réessayez dans ${Math.ceil(blocked.retryAfter / 60)} min.`);
      const body = await readJson(req);
      const result = route.endsWith('setup')
        ? await auth.setup(body.code, body.password, body.username)
        : await auth.login(body.username, body.password);
      if (!result.ok) {
        if (result.status === 401 || result.status === 403) {
          limits.login.hit(ip);
          limits.loginGlobal.hit('*');
          await delay(400); // ralentit les essais en série
        }
        return reject(result);
      }
      limits.login.reset(ip);
      const session = auth.createSession();
      return json(200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(session.token, secure) });
    }

    if (!pathname.startsWith('/api/salon/')) return json(404, { error: 'Adresse inconnue.' });

    // — Espace salon : session obligatoire à partir d'ici —

    const session = auth.readSession(req);
    if (!session) return json(401, { error: 'Session expirée. Reconnectez-vous.' });

    if (route === 'POST /api/salon/logout') {
      auth.destroySession(session.id);
      events.closeSalon(id => id === session.id);
      return json(200, { ok: true }, { 'Set-Cookie': auth.clearedCookie(secure) });
    }

    if (route === 'POST /api/salon/password') {
      const blocked = limits.login.check(ip);
      if (!blocked.ok) return tooMany(blocked, `Trop de tentatives. Réessayez dans ${Math.ceil(blocked.retryAfter / 60)} min.`);
      const body = await readJson(req);
      const result = await auth.changePassword(body.current, body.next);
      if (!result.ok) {
        if (result.status === 403) limits.login.hit(ip);
        return reject(result);
      }
      auth.destroyOtherSessions(session.id);
      events.closeSalon(id => id !== session.id);
      return json(200, { ok: true });
    }

    if (route === 'GET /api/salon/events') return events.open('salon', req, res, { ip, sessionId: session.id });

    // Les alertes sur l'appareil de la coiffeuse (cloche de l'espace salon).
    // Alerte d'essai : la coiffeuse vérifie que ses appareils la reçoivent.
    if (route === 'POST /api/salon/push/test') {
      const devices = reminders.salonDevices();
      const sent = await alertSalon({ title: "Alerte d'essai", body: 'Les alertes du salon arrivent bien sur cet appareil.', tag: 'essai' });
      return json(200, { devices, sent });
    }

    if (route === 'POST /api/salon/push' || route === 'DELETE /api/salon/push') {
      const body = await readJson(req);
      if (method === 'DELETE') {
        reminders.removeSalonDevice(body.endpoint);
        return json(200, { ok: true });
      }
      const result = reminders.addSalonDevice(body.subscription);
      if (!result.ok) return reject(result);
      return json(201, { ok: true });
    }

    // Fréquentation du site sur les 30 derniers jours (ou ?jours=7, 90…).
    if (route === 'GET /api/salon/stats') {
      const span = Math.min(366, Math.max(1, Number(searchParams.get('jours')) || 30));
      return json(200, stats.summary(span));
    }

    if (route === 'GET /api/salon/data') {
      const now = clock();
      // L'espace salon relit ses données en s'ouvrant, puis toutes les dix minutes : c'est le moment
      // de prolonger la session, pour que la coiffeuse n'ait pas à se reconnecter.
      const renewed = auth.renewSession(session, secure);
      return json(200, {
        today: now.date,
        nowMinutes: now.minutes,
        bookings: store.bookings.all(),
        closures: store.closures.all(),
        holidays: holidays.state(),
        clients: clients.all(),
        staff: staff.all(),
        // La carte et les horaires du moment : ils peuvent avoir changé depuis l'ouverture de la page.
        services: config.services.map(({ id, name, duration, price, priceFrom, category }) => ({ id, name, duration, price, priceFrom, category })),
        hours: config.hours,
      }, renewed ? { 'Set-Cookie': renewed } : undefined);
    }

    // Jours fériés : fermeture automatique ou non ({ auto }), ouvrir ou refermer un jour ({ date, open }).
    if (route === 'PUT /api/salon/holidays') {
      const body = await readJson(req);
      if (typeof body.auto === 'boolean') holidays.setAuto(body.auto);
      else if (!isValidDate(body.date) || typeof body.open !== 'boolean' || !holidays.setOpen(body.date, body.open)) {
        return json(400, { error: "Ce jour n'est pas un jour férié à venir." });
      }
      // Les pages de réservation ouvertes relisent ces jours-là.
      for (const day of holidays.upcoming()) events.send('public', 'slots', { date: day.date });
      events.send('salon', 'closures', { closures: store.closures.all(), holidays: holidays.state() });
      return json(200, { holidays: holidays.state() });
    }

    // Fichier clients : la note et le « ne plus reprendre » d'une fiche ({ key, note, blocked }).
    if (route === 'PUT /api/salon/clients') {
      const result = clients.save(await readJson(req));
      if (!result.ok) return json(result.status, { error: result.error });
      events.send('salon', 'clients', { clients: result.clients });
      return json(200, { clients: result.clients });
    }

    // Une fiche créée à la main ({ name, phone, note }), avant tout rendez-vous.
    if (route === 'POST /api/salon/clients') {
      const result = clients.create(await readJson(req));
      if (!result.ok) return json(result.status, { error: result.error, fields: result.fields, code: result.code, key: result.key });
      events.send('salon', 'clients', { clients: result.clients });
      return json(201, { key: result.key, clients: result.clients });
    }

    // Réunir deux fiches de la même personne ({ from: { key, ids }, into: { key, ids } }).
    if (route === 'POST /api/salon/clients/merge') {
      const result = clients.merge(await readJson(req, 128 * 1024));
      if (!result.ok) return reject(result);
      // Les rendez-vous renommés : l'agenda et les listes ouvertes se mettent à jour.
      for (const booking of result.changed) events.send('salon', 'booking', { kind: 'updated', booking });
      events.send('salon', 'clients', { clients: result.clients });
      return json(200, { key: result.key, bookings: result.changed, clients: result.clients });
    }

    // Supprimer une fiche créée à la main, sans rendez-vous ({ key }).
    if (route === 'DELETE /api/salon/clients') {
      const result = clients.remove((await readJson(req)).key);
      if (!result.ok) return reject(result);
      events.send('salon', 'clients', { clients: result.clients });
      return json(200, { clients: result.clients });
    }

    // Les employées : une ligne chacune dans l'agenda ({ name } pour en ajouter une).
    if (route === 'POST /api/salon/staff') {
      const result = staff.add(await readJson(req));
      if (!result.ok) return reject(result);
      events.send('salon', 'staff', { staff: result.staff });
      return json(201, { person: result.person, staff: result.staff });
    }

    const staffRoute = /^\/api\/salon\/staff\/([\w-]{4,40})$/.exec(pathname);
    // Changer son contrat ({ contract, endDate }) : c'est aussi « oui, la garder » en fin de contrat.
    if (staffRoute && method === 'PATCH') {
      const result = staff.update(staffRoute[1], await readJson(req));
      if (!result.ok) return reject(result);
      events.send('salon', 'staff', { staff: result.staff });
      return json(200, { person: result.person, staff: result.staff });
    }
    if (staffRoute && method === 'DELETE') {
      const result = staff.remove(staffRoute[1]);
      if (!result.ok) return reject(result);
      events.send('salon', 'staff', { staff: result.staff });
      // Ses rendez-vous à venir sont revenus sur la ligne de la coiffeuse.
      for (const booking of result.moved) announce('updated', booking);
      return json(200, { staff: result.staff, moved: result.moved.length });
    }

    // — Réglages : ce que la coiffeuse modifie elle-même —

    if (route === 'GET /api/salon/settings') return json(200, settings.snapshot());

    // L'événement du mois (onglet « Événement » de l'espace salon).
    if (route === 'GET /api/salon/event') return json(200, salonEvent.snapshot());
    if (route === 'PUT /api/salon/event') {
      const result = salonEvent.save(await readJson(req, 64 * 1024));
      if (!result.ok) return reject(result);
      return json(200, result.event);
    }

    // Le texte des e-mails aux clients (page « E-mails » de l'espace salon).
    if (route === 'GET /api/salon/mails') return json(200, mails.texts());
    if (route === 'PUT /api/salon/mails') {
      const result = mails.setText(await readJson(req, 64 * 1024));
      if (!result.ok) return reject(result);
      return json(200, mails.texts());
    }
    // Le rappel par SMS : en service ou non, et le texte envoyé (sur un exemple).
    const smsSample = () => ({ name: 'Léa Dupont', serviceName: config.services[0]?.name || 'Coupe', date: addDays(clock().date, 1), start: 10 * 60 });
    if (route === 'GET /api/salon/sms') return json(200, sms.status(smsSample()));
    // Un SMS d'essai, au numéro de la coiffeuse : pour vérifier que le téléphone relais envoie bien.
    if (route === 'POST /api/salon/sms/test') {
      const body = await readJson(req);
      if (!sms.enabled) return json(409, { error: "Les SMS ne sont pas en service : les identifiants de SMS Gateway manquent." });
      const result = await sms.send(body.to, sms.reminderText(smsSample()));
      if (result.status === 'numéro invalide') return json(400, { error: 'Indiquez un numéro valide, par exemple 06 12 34 56 78.' });
      return result.ok ? json(200, { ok: true }) : json(502, { error: `Le SMS n'est pas parti (${result.status}) : le téléphone relais est-il allumé, avec l'application ouverte une fois ?` });
    }

    // Un essai, envoyé à l'adresse de la coiffeuse, avec un client et un rendez-vous d'exemple.
    if (route === 'POST /api/salon/mails/test') {
      const body = await readJson(req);
      const to = readEmail(body.to);
      if (!to) return json(400, { error: 'Indiquez une adresse e-mail valide.' });
      if (!mails.enabled) return json(409, { error: "Les e-mails ne sont pas en service : la clé Brevo manque (voir le README)." });
      const sample = {
        id: 'exemple', name: 'Léa Dupont', email: to, serviceName: config.services[0]?.name || 'Coupe',
        date: addDays(clock().date, 1), start: 10 * 60, site: originOf(req),
      };
      const sent = await mails.notify(sample, String(body.kind || ''));
      return sent ? json(200, { ok: true }) : json(502, { error: "L'e-mail n'est pas parti : regardez dans Brevo, « Transactionnel »." });
    }

    if (route === 'PUT /api/salon/settings') {
      const body = await readJson(req, 256 * 1024);
      const changes = [
        body.services && (() => settings.setServices(body.services)),
        body.hours && (() => settings.setHours(body.hours)),
        body.photos && (() => settings.setPhotos(body.photos)),
      ].filter(Boolean);
      if (!changes.length) return json(400, { error: 'Rien à enregistrer.' });
      for (const change of changes) {
        const result = change();
        if (!result.ok) return reject(result);
      }
      // Les pages de réservation ouvertes relisent leurs créneaux.
      events.send('public', 'slots', { date: clock().date });
      return json(200, settings.snapshot());
    }

    // Une photo, préparée par le navigateur (réduite, en plusieurs largeurs) puis envoyée ici.
    if (route === 'POST /api/salon/photos') {
      const result = settings.addPhoto(await readJson(req, 8 * 1024 * 1024));
      if (!result.ok) return reject(result);
      return json(201, { photo: result.photo });
    }

    if (route === 'POST /api/salon/bookings') {
      const result = bookings.create(await readJson(req), { mode: 'salon', site: originOf(req) });
      if (!result.ok) return reject(result);
      announce('created', result.booking);
      adoptClient(result.booking);
      // Saisi au salon, donc déjà confirmé : le client avec une adresse e-mail le reçoit.
      mails.schedule(result.booking);
      sms.schedule(result.booking);
      await tell(result.booking, 'confirmed');
      return json(201, { booking: result.booking });
    }

    // Les créneaux où un rendez-vous peut être déplacé, pour un jour donné.
    const slotsRoute = /^\/api\/salon\/bookings\/([\w-]{6,40})\/slots$/.exec(pathname);
    if (slotsRoute && method === 'GET') {
      const result = bookings.movableSlots(slotsRoute[1], searchParams.get('date'));
      if (!result.ok) return reject(result);
      return json(200, { date: searchParams.get('date'), closed: result.closed, slots: result.slots });
    }

    const bookingRoute = /^\/api\/salon\/bookings\/([\w-]{6,40})$/.exec(pathname);
    if (bookingRoute && method === 'PATCH') {
      const body = await readJson(req);
      const force = body.force === true;
      // Le client n'est pas venu : noté sur le rendez-vous, et sa fiche passe en « ne plus reprendre ».
      if (body.noShow === true) {
        const result = bookings.markNoShow(bookingRoute[1]);
        if (!result.ok) return reject(result);
        events.send('salon', 'clients', { clients: clients.mark(result.booking, `Rendez-vous non honoré (${whenOf(result.booking)})`) });
        announce('updated', result.booking);
        return json(200, { booking: result.booking });
      }
      // Une autre personne s'en occupe : le rendez-vous change de ligne dans l'agenda.
      if (body.staff !== undefined) {
        const assigned = bookings.assign(bookingRoute[1], body.staff, { force });
        if (!assigned.ok) return reject(assigned);
        announce('updated', assigned.booking);
        return json(200, { booking: assigned.booking });
      }
      // Une nouvelle durée : le rendez-vous est rallongé ou raccourci.
      if (body.duration !== undefined) {
        const resized = bookings.resize(bookingRoute[1], Number(body.duration), { force });
        if (!resized.ok) return reject(resized);
        announce('updated', resized.booking);
        return json(200, { booking: resized.booking });
      }
      // Avec une date et une heure : on déplace le rendez-vous (et on le confirme en même temps,
      // avec « status »). Sinon : on change son statut.
      if (body.date || body.time) {
        const moved = bookings.move(bookingRoute[1], { date: body.date, time: body.time, force });
        if (!moved.ok) return reject(moved);
        reminders.reschedule(moved.booking);
        mails.schedule(moved.booking);
        sms.schedule(moved.booking);
        events.send('public', 'slots', { date: moved.from.date });
        const confirming = body.status === 'confirmed' && moved.booking.status === 'pending';
        const booking = confirming ? bookings.setStatus(moved.booking.id, 'confirmed').booking : moved.booking;
        announce('updated', booking);
        const changed = moved.from.date !== booking.date || moved.from.time !== booking.time;
        if (changed) await tell(booking, 'moved');
        else if (confirming) await tell(booking, 'confirmed');
        return json(200, { booking });
      }
      const result = bookings.setStatus(bookingRoute[1], body.status, { force });
      if (!result.ok) return reject(result);
      announce('updated', result.booking);
      // Le client est prévenu sur son appareil : rendez-vous validé, ou annulé par le salon.
      if (result.booking.status === 'confirmed' && result.previous === 'pending') await tell(result.booking, 'confirmed');
      if (result.booking.status === 'cancelled' && result.previous !== 'cancelled') await tell(result.booking, 'cancelled');
      return json(200, { booking: result.booking });
    }
    if (bookingRoute && method === 'DELETE') {
      const result = bookings.remove(bookingRoute[1]);
      if (!result.ok) return reject(result);
      reminders.forget(result.booking.id);
      announce('deleted', result.booking);
      return json(200, { ok: true });
    }

    // Une fermeture : un jour, ou une période entière (des congés) avec « until ». Avec « hours »,
    // le jour n'est pas fermé : il est ouvert seulement pendant ces plages (heures bloquées, ou
    // horaires particuliers ce jour-là).
    if (route === 'POST /api/salon/closures') {
      const body = await readJson(req);
      if (!isValidDate(body.date) || body.date < clock().date) return json(400, { error: 'Choisissez une date à venir.' });
      const until = body.until || body.date;
      if (!isValidDate(until) || until < body.date) return json(400, { error: 'La date de fin doit suivre la date de début.' });
      if (daysBetween(body.date, until) > 62) return json(400, { error: 'Une fermeture ne peut pas dépasser deux mois. Enregistrez-la en deux fois.' });
      let hours;
      if (body.hours !== undefined && body.hours !== null) {
        if (until !== body.date) return json(400, { error: 'Des horaires particuliers se choisissent jour par jour.' });
        const result = availability.readDayHours(body.hours, config.booking.slotStep);
        if (result.error) return json(400, { error: result.error });
        ({ hours } = result);
      }
      const reason = cleanText(body.reason, 80);
      const added = [];
      for (let date = body.date; date <= until; date = addDays(date, 1)) added.push({ date, reason, ...(hours && { hours }) });
      store.closures.addMany(added);
      for (const closure of added) events.send('public', 'slots', { date: closure.date });
      events.send('salon', 'closures', { closures: store.closures.all(), holidays: holidays.state() });
      return json(201, { closure: added[0], closures: store.closures.all() });
    }

    // Rouvrir un jour, ou toute une période avec ?until=AAAA-MM-JJ.
    const closureRoute = /^\/api\/salon\/closures\/(\d{4}-\d{2}-\d{2})$/.exec(pathname);
    if (closureRoute && method === 'DELETE') {
      const from = closureRoute[1];
      const until = searchParams.get('until') || from;
      if (!isValidDate(from) || !isValidDate(until) || until < from) return json(400, { error: 'Période invalide.' });
      const reopened = store.closures.removeRange(from, until);
      if (!reopened.length) return json(404, { error: 'Fermeture introuvable.' });
      for (const date of reopened) events.send('public', 'slots', { date });
      events.send('salon', 'closures', { closures: store.closures.all(), holidays: holidays.state() });
      return json(200, { ok: true, closures: store.closures.all() });
    }

    return json(404, { error: 'Adresse inconnue.' });
  }

  // ── Pages ──────────────────────────────────────────────────────────────

  function robots(origin) {
    return `${['User-agent: *', 'Allow: /', 'Disallow: /salon', 'Disallow: /api/', '', `Sitemap: ${origin}/sitemap.xml`].join('\n')}\n`;
  }

  /**
   * Fiche « application » : sur téléphone, « Ajouter à l'écran d'accueil » donne une icône
   * qui ouvre directement le site (ou l'espace salon, pour la coiffeuse).
   */
  function manifest(salon) {
    return JSON.stringify({
      name: salon ? `Espace salon · ${config.name}` : config.name,
      short_name: salon ? 'Mes rendez-vous' : config.name,
      lang: 'fr',
      start_url: salon ? '/salon' : '/',
      display: 'standalone',
      background_color: '#f5eee1',
      theme_color: '#f5eee1',
      icons: [
        { src: '/img/icone-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/img/icone-512.png', sizes: '512x512', type: 'image/png' },
        { src: '/img/icone-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    });
  }

  /**
   * Le plan du site pour les moteurs de recherche : les pages du journal, une page par prestation,
   * et les photos de la une et de la galerie (pour la recherche d'images).
   */
  function sitemap(origin) {
    // Dernière mise à jour du contenu : le fichier de configuration du salon, ou le dernier réglage
    // fait depuis l'espace salon s'il est plus récent.
    const edited = settings.updatedAt().slice(0, 10);
    const written = config.updated || clock().date;
    const lastModified = edited > written ? edited : written;
    const escape = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const absolute = src => (src.startsWith('/') ? `${origin}${src}` : src);
    const photos = config.photos.gallery.filter(photo => photo && photo.src)
      .map(photo => `<image:image><image:loc>${escape(absolute(photo.src))}</image:loc></image:image>`).join('');
    const paths = [...views.publicPaths, ...(salonEvent.current() ? ['/evenement'] : []), ...config.services.map(service => `/prestations/${service.id}`)];
    const urls = paths.map(p => `  <url><loc>${origin}${p === '/' ? '/' : p}</loc><lastmod>${lastModified}</lastmod>${p === '/' || p === '/galerie' ? photos : ''}</url>`).join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n${urls}\n</urlset>\n`;
  }

  async function page(req, res, url) {
    let pathname = url.pathname;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(req, res, 405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' }, 'Méthode non autorisée');
    }
    if (pathname.length > 1 && pathname.endsWith('/')) {
      res.writeHead(308, { Location: pathname.replace(/\/+$/, '') + url.search });
      return res.end();
    }
    if (pathname === '/robots.txt') return send(req, res, 200, { 'Content-Type': 'text/plain; charset=utf-8' }, robots(originOf(req)));
    if (pathname === '/sitemap.xml') return send(req, res, 200, { 'Content-Type': 'application/xml; charset=utf-8' }, sitemap(originOf(req)));
    if (pathname === '/site.webmanifest' || pathname === '/salon.webmanifest') {
      return send(req, res, 200, { 'Content-Type': 'application/manifest+json; charset=utf-8' }, manifest(pathname === '/salon.webmanifest'));
    }

    // « Votre rendez-vous » : la page personnelle d'un client, ouverte par sa référence.
    if (pathname === '/rendez-vous') {
      const found = reminders.find(url.searchParams.get('r'));
      const site = siteContext(pathname, req);
      const headers = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' };
      return sendHtml(req, res, found ? 200 : 404, views.appointment(site, found && { ...bookings.publicView(found), ref: url.searchParams.get('r') }), headers);
    }

    // Une page du journal, ou la page d'une prestation (/prestations/balayage).
    const item = /^\/prestations\/[a-z0-9-]+$/.test(pathname) && serviceById(pathname.slice(13));
    // L'événement du mois : sa page n'existe que s'il est affiché (ou en aperçu, pour la coiffeuse).
    if (pathname === '/evenement' && !salonEvent.current({ preview: Boolean(auth.readSession(req)) })) {
      return sendHtml(req, res, 404, views.notFound(siteContext(pathname, req)), { 'X-Robots-Tag': 'noindex' });
    }
    const render = views.pages[pathname] || (item && (site => views.service(site, item)));
    if (render) {
      const salon = pathname === '/salon';
      // Une visite du site (pas de l'espace salon, ni de la coiffeuse connectée) : on la compte.
      if (!salon && req.method === 'GET' && !auth.readSession(req)) {
        stats.view({
          path: pathname,
          referrer: req.headers.referer,
          userAgent: req.headers['user-agent'],
          ip: clientIp(req, config.trustProxy),
          host: req.headers.host,
          // « Ne pas me suivre » demandé par le navigateur, ou page préchargée sans être vue.
          optOut: req.headers.dnt === '1' || req.headers['sec-gpc'] === '1' || /prefetch|prerender/.test(`${req.headers.purpose || ''}${req.headers['sec-purpose'] || ''}`),
        });
      }
      const headers = salon ? { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' } : {};
      return sendHtml(req, res, 200, render(siteContext(pathname, req)), headers);
    }
    // Une photo déposée depuis l'espace salon : elle vient du stockage du salon, pas de public/.
    // Son nom ne resservira jamais pour une autre image : le navigateur peut la garder un an.
    if (pathname.startsWith('/media/')) {
      const photo = settings.readPhoto(pathname.slice(7));
      if (photo) return send(req, res, 200, { 'Content-Type': photo.type, 'Cache-Control': 'public, max-age=31536000, immutable' }, photo.bytes);
    }
    if (await serveStatic(req, res, pathname, { versioned: url.searchParams.has('v') })) return undefined;
    return sendHtml(req, res, 404, views.notFound(siteContext(pathname, req)), { 'X-Robots-Tag': 'noindex' });
  }

  /**
   * En ligne (derrière le serveur frontal qui porte le certificat) : tout passe en HTTPS, et sur
   * une seule adresse, celle de salon.config.js. Sans cela, « http:// » et « www. » feraient
   * exister le site en double pour les moteurs de recherche.
   */
  function canonicalRedirect(req) {
    if (!config.trustProxy) return '';
    const host = req.headers.host || '';
    // Une requête faite sur la machine elle-même (surveillance, lanceur) n'est pas un visiteur.
    if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) return '';
    const wanted = config.siteUrl ? new URL(config.siteUrl) : null;
    const insecure = req.headers['x-forwarded-proto'] === 'http';
    if (wanted && wanted.host !== host) return `${wanted.origin}${req.url}`;
    if (insecure && /^[a-z0-9.-]+(:\d{1,5})?$/i.test(host)) return `https://${host}${req.url}`;
    return '';
  }

  async function handle(req, res) {
    applySecurityHeaders(req, res, config);
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return sendJson(req, res, 400, { error: 'Adresse invalide.' });
    }
    const redirect = canonicalRedirect(req);
    if (redirect) {
      res.writeHead(308, { Location: redirect, 'Cache-Control': 'public, max-age=3600' });
      return res.end();
    }
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      return await page(req, res, url);
    } catch (err) {
      if (res.headersSent) return res.end();
      if (err instanceof HttpError) return sendJson(req, res, err.status, { error: err.message }, { Connection: 'close' });
      console.error(`[erreur] ${req.method} ${url.pathname}`, err);
      if (url.pathname.startsWith('/api/')) return sendJson(req, res, 500, { error: 'Erreur du serveur. Réessayez dans un instant.' });
      return send(req, res, 500, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Erreur du serveur. Réessayez dans un instant.');
    }
  }

  // ── Entretien ──────────────────────────────────────────────────────────

  /** Efface les vieux rendez-vous (et les fiches clients qui n'en ont plus), les sessions expirées et les compteurs des limiteurs. */
  function maintain() {
    bookings.purgeOld();
    clients.reconcile();
    clients.purge();
    // Fin de contrat restée sans réponse : la ligne part toute seule.
    const expired = staff.expire();
    if (expired.length) {
      events.send('salon', 'staff', { staff: staff.all() });
      for (const result of expired) for (const booking of result.moved) announce('updated', booking);
    }
    auth.sweep();
    Object.values(limits).forEach(limiter => limiter.sweep());
  }

  /** Les rappels arrivés à échéance : notifications, puis e-mails de la veille. */
  async function tick() {
    return (await reminders.tick()) + (await mails.tick()) + (await sms.tick());
  }

  /** Dans combien de minutes un rappel (notification ou e-mail) doit partir, ou null. */
  function nextDue() {
    const dues = [reminders.nextDue(), mails.nextDue(), sms.nextDue()].filter(due => due !== null);
    return dues.length ? Math.min(...dues) : null;
  }

  bookings.purgeOld();
  // Toutes les heures : l'entretien. Chaque minute : les rappels arrivés à échéance partent.
  const housekeeping = timers ? setInterval(maintain, 60 * 60_000) : null;
  const reminding = timers ? setInterval(() => {
    tick().catch(err => console.error('[rappels]', err));
  }, 60_000) : null;
  housekeeping?.unref();
  reminding?.unref();

  function close() {
    stats.close();
    clearInterval(housekeeping);
    clearInterval(reminding);
    events.close();
  }

  return { handle, close, maintain, tick, nextDue, auth, events, reminders, mails, stats, settings, holidays, clients, staff, bookings, config };
}

module.exports = { createApp };

'use strict';

const crypto = require('node:crypto');
const { cleanText } = require('./bookings');

// Les employées du salon. La coiffeuse a toujours sa ligne dans l'agenda ; chaque employée ajoutée
// depuis l'espace salon en reçoit une autre, où se notent ses rendez-vous (saisis au salon :
// la réservation en ligne reste chez la coiffeuse).

const MAX_STAFF = 8;
const NAME_RE = /^\p{L}[\p{L}\p{M}'’ .-]{0,39}$/u;

const failure = (status, error) => ({ ok: false, status, error });

// Le contrat : CDI (date de fin facultative), CDD ou stage (date de fin obligatoire). Le lendemain
// de la date de fin, la coiffeuse doit répondre à « la garder ? » ; sans réponse au bout de
// GRACE_DAYS jours, la ligne est retirée toute seule.
const CONTRACTS = { cdi: 'CDI', cdd: 'CDD', stage: 'Stage' };
const GRACE_DAYS = 7;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const addDays = (date, days) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** Lit { contract, endDate } ; renvoie { contract, endDate } ou { error }. */
function readContract(input, today) {
  const contract = input?.contract === undefined || input.contract === '' ? 'cdi' : String(input.contract);
  if (!CONTRACTS[contract]) return { error: 'Choisissez CDI, CDD ou stage.' };
  const endDate = typeof input?.endDate === 'string' ? input.endDate.trim() : '';
  if (!endDate) {
    if (contract !== 'cdi') return { error: `Indiquez la date de fin du ${contract === 'cdd' ? 'CDD' : 'stage'}.` };
    return { contract, endDate: '' };
  }
  if (!DATE_RE.test(endDate) || Number.isNaN(Date.parse(`${endDate}T12:00:00Z`))) return { error: 'Date de fin invalide.' };
  if (endDate < today) return { error: 'La date de fin est déjà passée.' };
  return { contract, endDate };
}

/** Contrat terminé : la date de fin est passée (le dernier jour compte encore). */
const isEnded = (person, today) => Boolean(person.endDate) && person.endDate < today;

function createStaff({ store, clock }) {
  const all = () => store.staff.all();

  function add(input) {
    const name = cleanText(input?.name, 40);
    if (!NAME_RE.test(name)) return failure(400, 'Indiquez son prénom (lettres uniquement).');
    if (all().length >= MAX_STAFF) return failure(400, `Pas plus de ${MAX_STAFF} employées.`);
    const terms = readContract(input, clock().date);
    if (terms.error) return failure(400, terms.error);
    const person = {
      id: crypto.randomBytes(6).toString('base64url'), name, createdAt: new Date().toISOString(),
      contract: terms.contract, endDate: terms.endDate,
    };
    store.staff.set([...all(), person]);
    return { ok: true, person, staff: all() };
  }

  /**
   * Retire une employée. Ses rendez-vous à venir ne sont pas perdus : ils reviennent sur la ligne
   * de la coiffeuse (renvoyés dans « moved » pour prévenir l'espace salon). Les passés gardent
   * la trace de qui s'en est occupé.
   */
  function remove(id) {
    const person = all().find(p => p.id === id);
    if (!person) return failure(404, 'Employée introuvable.');
    store.staff.set(all().filter(p => p.id !== id));
    const today = clock().date;
    const moved = store.bookings.updateWhere(b => b.staff === id && b.date >= today, { staff: '' });
    // Les passés : son nom reste lisible, même une fois sa ligne retirée.
    store.bookings.updateWhere(b => b.staff === id, { staff: '', staffName: person.name });
    return { ok: true, person, moved, staff: all() };
  }

  /** Change le contrat (« la garder » : nouveau contrat, nouvelle date de fin ou plus de date). */
  function update(id, input) {
    const person = all().find(p => p.id === id);
    if (!person) return failure(404, 'Employée introuvable.');
    const terms = readContract(input, clock().date);
    if (terms.error) return failure(400, terms.error);
    const next = { ...person, contract: terms.contract, endDate: terms.endDate };
    store.staff.set(all().map(p => (p.id === id ? next : p)));
    return { ok: true, person: next, staff: all() };
  }

  /** Les contrats terminés depuis plus de GRACE_DAYS jours sans réponse : lignes retirées. */
  function expire() {
    const today = clock().date;
    return all()
      .filter(person => person.endDate && addDays(person.endDate, GRACE_DAYS) < today)
      .map(person => remove(person.id))
      .filter(result => result.ok);
  }

  return { all, add, update, remove, expire };
}

module.exports = { createStaff, MAX_STAFF, CONTRACTS, GRACE_DAYS, isEnded };

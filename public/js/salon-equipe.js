// Espace salon : les employées. La coiffeuse a toujours sa ligne dans l'agenda ; chaque employée
// ajoutée ici en reçoit une autre, où se notent ses rendez-vous. Supprimer une employée retire sa
// ligne : ses rendez-vous à venir reviennent sur celle de la coiffeuse.
// Chaque employée a un contrat : CDI (date de fin facultative), CDD ou stage (date de fin
// obligatoire). Le lendemain de la date de fin, la coiffeuse doit répondre « la garder ? » (en haut
// de l'espace salon) ; sans réponse au bout de 7 jours, la ligne est retirée toute seule.

import { h, icon } from './lib.js';

const plural = (count, one, many) => `${count} ${count > 1 ? many : one}`;

const CONTRACTS = [['cdi', 'CDI'], ['cdd', 'CDD'], ['stage', 'Stage']];
const GRACE_DAYS = 7;
const contractLabel = value => (CONTRACTS.find(([key]) => key === value) || CONTRACTS[0])[1];
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const longDate = date => {
  const [y, m, d] = date.split('-').map(Number);
  return `${d === 1 ? '1er' : d} ${MONTHS[m - 1]} ${y}`;
};
const addDays = (date, days) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
/** « le stage de Julie », « le CDD de Julie ». */
const of = name => (/^[aeiouyhàâäéèêëîïôöùûü]/i.test(name) ? `d’${name}` : `de ${name}`);
const contractOf = person => `le ${person.contract === 'stage' ? 'stage' : contractLabel(person.contract)} ${of(person.name)}`;
export const isEnded = (person, today) => Boolean(person.endDate) && person.endDate < today;

/**
 * Le choix du contrat et de la date de fin. La date est obligatoire pour un CDD ou un stage,
 * facultative pour un CDI. Renvoie { node, read() } ; read() donne { contract, endDate } ou { error }.
 */
function contractFields({ idPrefix, field, today, person = null }) {
  const contract = h('select', { name: 'contract' },
    CONTRACTS.map(([value, label]) => h('option', { value, selected: (person?.contract || 'cdi') === value }, label)));
  const endDate = h('input', { type: 'date', name: 'endDate', min: today, value: person?.endDate && person.endDate >= today ? person.endDate : '' });
  const dateField = field({ id: `${idPrefix}-fin`, label: 'Date de fin', control: endDate });
  const label = dateField.querySelector('label');
  const sync = () => {
    const optional = contract.value === 'cdi';
    label.replaceChildren('Date de fin', ...(optional ? [h('span', { class: 'optional' }, ' (facultatif)')] : []));
    endDate.required = !optional;
  };
  contract.addEventListener('change', sync);
  sync();
  return {
    node: [field({ id: `${idPrefix}-contrat`, label: 'Contrat', control: contract }), dateField],
    read() {
      if (contract.value !== 'cdi' && !endDate.value) {
        endDate.focus();
        return { error: `Indiquez la date de fin du ${contract.value === 'stage' ? 'stage' : 'CDD'}.` };
      }
      return { contract: contract.value, endDate: endDate.value };
    },
  };
}

export function createStaffView({ state, call, toast, field, view, ownerName }) {
  let body = null;
  let asking = ''; // l'employée dont la suppression attend une réponse
  let editing = ''; // l'employée dont le contrat est en train d'être changé
  let alerts = null; // l'encart « fin de contrat » en haut de l'espace salon
  let keeping = ''; // dans l'encart : l'employée qu'on garde (on choisit son nouveau contrat)

  const upcomingOf = id => state.bookings.filter(b => b.staff === id && b.status !== 'cancelled' && b.date >= state.today).length;

  function mount() {
    asking = '';
    editing = '';
    const error = h('p', { class: 'notice notice--error', role: 'alert', hidden: true });
    const name = h('input', { type: 'text', maxlength: '40', autocomplete: 'off', placeholder: 'Prénom', required: true });
    const submit = h('button', { type: 'submit', class: 'btn btn--small' }, icon('plus'), h('span', {}, 'Ajouter une ligne'));
    const terms = contractFields({ idPrefix: 'employee', field, today: state.today });
    const form = h('form', { class: 'staff-add', novalidate: true },
      field({ id: 'employee-nom', label: 'Nouvelle employée', control: name }),
      ...terms.node,
      submit,
      error);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      error.hidden = true;
      if (!name.value.trim()) {
        error.textContent = 'Indiquez son prénom.';
        error.hidden = false;
        name.focus();
        return;
      }
      const chosen = terms.read();
      if (chosen.error) {
        error.textContent = chosen.error;
        error.hidden = false;
        return;
      }
      submit.disabled = true;
      try {
        const result = await call('/api/salon/staff', { method: 'POST', body: { name: name.value, ...chosen } });
        state.staff = result.staff;
        form.reset();
        form.querySelector('select').dispatchEvent(new Event('change'));
        toast(`${result.person.name} a sa ligne dans l'agenda.`, { title: 'Employée ajoutée' });
        render();
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      }
      submit.disabled = false;
    });

    body = h('div', { class: 'staff-list' });
    view().replaceChildren(
      h('p', { class: 'view-lead' }, 'Une ligne par personne dans l’agenda de la journée. Les réservations en ligne vont toujours sur la ligne de la coiffeuse.'),
      body,
      form);
    render();
  }

  async function remove(person) {
    try {
      const result = await call(`/api/salon/staff/${person.id}`, { method: 'DELETE' });
      state.staff = result.staff;
      asking = '';
      editing = '';
      renderAlerts();
      toast(result.moved
        ? `${plural(result.moved, 'rendez-vous à venir est passé', 'rendez-vous à venir sont passés')} sur la ligne de ${ownerName}.`
        : 'Sa ligne est retirée de l’agenda.', { title: `${person.name} supprimée` });
      render();
    } catch (err) {
      toast(err.message, { title: 'Suppression impossible', type: 'error' });
    }
  }

  /** Enregistre le nouveau contrat ; done() une fois fait. */
  async function saveContract(person, terms, error, button) {
    const chosen = terms.read();
    if (chosen.error) {
      error.textContent = chosen.error;
      error.hidden = false;
      return;
    }
    button.disabled = true;
    try {
      const result = await call(`/api/salon/staff/${person.id}`, { method: 'PATCH', body: chosen });
      state.staff = result.staff;
      editing = '';
      keeping = '';
      toast(result.person.endDate
        ? `${contractLabel(result.person.contract)} jusqu'au ${longDate(result.person.endDate)}.`
        : `${contractLabel(result.person.contract)}, sans date de fin.`, { title: `Contrat ${of(person.name)}` });
      render();
      renderAlerts();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      button.disabled = false;
    }
  }

  /** Le petit formulaire « nouveau contrat » (dans la liste ou dans l'encart de fin de contrat). */
  function contractForm(person, { idPrefix, onCancel, saveLabel = 'Enregistrer' }) {
    const error = h('p', { class: 'notice notice--error', role: 'alert', hidden: true });
    const terms = contractFields({ idPrefix, field, today: state.today, person: isEnded(person, state.today) ? { contract: person.contract } : person });
    const save = h('button', { type: 'submit', class: 'btn btn--small' }, icon('check'), h('span', {}, saveLabel));
    const form = h('form', { class: 'staff-contract', novalidate: true },
      ...terms.node,
      h('div', { class: 'row-actions' },
        save,
        h('button', { type: 'button', class: 'btn btn--small btn--outline', onclick: onCancel }, h('span', {}, 'Annuler'))),
      error);
    form.addEventListener('submit', event => {
      event.preventDefault();
      error.hidden = true;
      saveContract(person, terms, error, save);
    });
    return form;
  }

  /** « Fin le 12 décembre 2026 » / « Terminé le … » / « Sans date de fin ». */
  function contractMeta(person) {
    const kind = contractLabel(person.contract);
    if (!person.endDate) return `${kind} · sans date de fin`;
    return isEnded(person, state.today) ? `${kind} · terminé le ${longDate(person.endDate)}` : `${kind} · jusqu'au ${longDate(person.endDate)}`;
  }

  /**
   * L'encart en haut de l'espace salon : un contrat est fini, la garder ou non ? Sans réponse, la
   * ligne part toute seule GRACE_DAYS jours après la fin.
   */
  function renderAlerts(container = alerts) {
    alerts = container;
    if (!alerts) return;
    const ended = state.staff.filter(person => isEnded(person, state.today));
    if (keeping && !ended.some(person => person.id === keeping)) keeping = '';
    alerts.hidden = ended.length === 0;
    alerts.replaceChildren(...ended.map(person => {
      const removal = addDays(person.endDate, GRACE_DAYS + 1);
      const upcoming = upcomingOf(person.id);
      return h('article', { class: 'contract-alert', role: 'alert' },
        h('p', { class: 'contract-alert-title' }, icon('calendar'),
          h('span', {}, `${contractOf(person)[0].toUpperCase()}${contractOf(person).slice(1)} s'est terminé le ${longDate(person.endDate)}. Voulez-vous la garder ?`)),
        h('p', { class: 'field-hint' }, `Sans réponse, sa ligne sera retirée le ${longDate(removal)}.`,
          upcoming ? ` Ses ${plural(upcoming, 'rendez-vous à venir passera', 'rendez-vous à venir passeront')} alors sur la ligne de ${ownerName}.` : ''),
        keeping === person.id
          ? contractForm(person, { idPrefix: `garder-${person.id}`, saveLabel: 'La garder', onCancel: () => { keeping = ''; renderAlerts(); } })
          : h('div', { class: 'row-actions' },
            h('button', { type: 'button', class: 'btn btn--small', onclick: () => { keeping = person.id; renderAlerts(); } }, icon('check'), h('span', {}, 'Oui, la garder')),
            h('button', { type: 'button', class: 'btn btn--small btn--danger', onclick: () => remove(person) }, h('span', {}, 'Non, retirer sa ligne'), icon('trash'))));
    }));
  }

  function render() {
    renderAlerts();
    if (!body?.isConnected) return;
    const row = (person, meta, actions) => h('article', { class: 'row row--staff' },
      h('div', { class: 'row-main' },
        h('p', { class: 'row-name' }, h('span', {}, person.name)),
        h('p', { class: 'row-meta' }, meta)),
      h('div', { class: 'row-actions' }, actions));

    const rows = [row({ name: ownerName }, 'La coiffeuse · réservations en ligne', h('span', { class: 'badge badge--neutral' }, 'Ligne 1'))];
    state.staff.forEach((person, index) => {
      const upcoming = upcomingOf(person.id);
      const meta = `Ligne ${index + 2} · ${contractMeta(person)} · ${upcoming ? plural(upcoming, 'rendez-vous à venir', 'rendez-vous à venir') : 'aucun rendez-vous à venir'}`;
      if (editing === person.id) {
        rows.push(h('article', { class: 'row row--staff row--asking' },
          h('p', { class: 'sheet-question' }, `Contrat ${of(person.name)}`),
          contractForm(person, { idPrefix: `contrat-${person.id}`, onCancel: () => { editing = ''; render(); } })));
        return;
      }
      if (asking === person.id) {
        rows.push(h('article', { class: 'row row--staff row--asking' },
          h('p', { class: 'sheet-question' }, `Supprimer la ligne de ${person.name} ?`,
            upcoming ? h('span', { class: 'field-hint' }, ` Ses ${plural(upcoming, 'rendez-vous à venir passera', 'rendez-vous à venir passeront')} sur la ligne de ${ownerName}.`) : null),
          h('div', { class: 'row-actions' },
            h('button', { type: 'button', class: 'btn btn--small btn--danger', onclick: () => remove(person) }, h('span', {}, 'Oui, supprimer'), icon('trash')),
            h('button', { type: 'button', class: 'btn btn--small btn--outline', onclick: () => { asking = ''; render(); } }, h('span', {}, 'Non')))));
        return;
      }
      rows.push(row(person, meta, [
        h('button', {
          type: 'button', class: 'btn btn--small btn--outline', 'aria-label': `Changer le contrat de ${person.name}`,
          onclick: () => { editing = person.id; asking = ''; render(); },
        }, icon('pen'), h('span', {}, 'Contrat')),
        h('button', {
          type: 'button', class: 'btn btn--small btn--outline', 'aria-label': `Supprimer la ligne de ${person.name}`,
          onclick: () => { asking = person.id; editing = ''; render(); },
        }, icon('trash'), h('span', {}, 'Supprimer'))]));
    });
    body.replaceChildren(...rows);
  }

  return { mount, render, renderAlerts };
}

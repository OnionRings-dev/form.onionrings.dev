'use strict';
// Moduli a più domande descritti con il formato JSON di SurveyJS (https://surveyjs.io, MIT).
// Il browser li disegna con la libreria SurveyJS; qui il server controlla il modello quando lo staff
// lo carica e rivalida ogni risposta, così nel database entrano solo valori ammessi dal modulo.

const TYPES = new Set(['text', 'comment', 'radiogroup', 'dropdown', 'checkbox', 'rating', 'boolean']);
const CHOICE_TYPES = new Set(['radiogroup', 'dropdown', 'checkbox']);
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;
const MAX_QUESTIONS = 60;
const MAX_CHOICES = 60;

class FormError extends Error {}

// I testi SurveyJS possono essere stringhe o oggetti per lingua ({ default, it, ... }).
function text(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') return String(value.it || value.default || Object.values(value)[0] || '');
  return '';
}

function choiceList(q) {
  return (Array.isArray(q.choices) ? q.choices : []).map((c) =>
    c && typeof c === 'object' ? { value: c.value, text: text(c.text) || String(c.value) } : { value: c, text: String(c) });
}

function ratingValues(q) {
  if (Array.isArray(q.rateValues) && q.rateValues.length) {
    return q.rateValues.map((r) => (r && typeof r === 'object' ? { value: r.value, text: text(r.text) || String(r.value) } : { value: r, text: String(r) }));
  }
  const min = Number.isFinite(q.rateMin) ? q.rateMin : 1;
  const step = Number.isFinite(q.rateStep) && q.rateStep > 0 ? q.rateStep : 1;
  const max = Number.isFinite(q.rateCount) ? min + (q.rateCount - 1) * step : Number.isFinite(q.rateMax) ? q.rateMax : 5;
  const out = [];
  for (let v = min; v <= max && out.length < 20; v += step) out.push({ value: v, text: String(v) });
  return out;
}

// Tutte le domande del modello, anche dentro pagine e pannelli.
function questions(model) {
  const out = [];
  const walk = (elements, depth) => {
    if (!Array.isArray(elements)) return;
    for (const e of elements) {
      if (!e || typeof e !== 'object') continue;
      if (e.type === 'panel') {
        if (depth > 3) throw new FormError('Troppi pannelli annidati.');
        walk(e.elements, depth + 1);
      } else if (e.type === 'html' || e.type === 'image' || e.type === 'expression') {
        throw new FormError(`Il tipo di elemento "${e.type}" non è supportato.`);
      } else {
        out.push(e);
      }
    }
  };
  walk(model.elements, 0);
  if (Array.isArray(model.pages)) for (const p of model.pages) walk(p && p.elements, 0);
  return out;
}

// Controlla un modello caricato dallo staff. Restituisce l'elenco delle domande.
function validateModel(model) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) throw new FormError('Il modello deve essere un oggetto JSON.');
  if (!text(model.title).trim()) throw new FormError('Il modello deve avere un "title".');
  const list = questions(model);
  if (!list.length) throw new FormError('Il modello non contiene domande.');
  if (list.length > MAX_QUESTIONS) throw new FormError(`Al massimo ${MAX_QUESTIONS} domande.`);
  const names = new Set();
  for (const q of list) {
    if (!TYPES.has(q.type)) throw new FormError(`Tipo di domanda non supportato: "${q.type}". Usa ${[...TYPES].join(', ')}.`);
    if (typeof q.name !== 'string' || !NAME_RE.test(q.name)) throw new FormError(`Nome di domanda non valido: "${q.name}" (lettere, numeri e _).`);
    if (names.has(q.name)) throw new FormError(`Il nome "${q.name}" è usato due volte.`);
    names.add(q.name);
    if (CHOICE_TYPES.has(q.type)) {
      const choices = choiceList(q);
      if (choices.length < 2 || choices.length > MAX_CHOICES) throw new FormError(`"${q.name}": servono da 2 a ${MAX_CHOICES} scelte.`);
      for (const c of choices) {
        if (typeof c.value !== 'string' && typeof c.value !== 'number') throw new FormError(`"${q.name}": ogni scelta deve avere un valore testuale o numerico.`);
      }
      if (q.choicesByUrl || q.choicesFromQuestion) throw new FormError(`"${q.name}": le scelte devono essere scritte nel modello.`);
    }
    if (q.type === 'rating' && ratingValues(q).length < 2) throw new FormError(`"${q.name}": la scala deve avere almeno 2 valori.`);
  }
  return list;
}

const same = (a, b) => a === b || (typeof a !== typeof b && String(a) === String(b));

// Rivalida una risposta rispetto al modello e restituisce solo i campi ammessi.
function validateResponse(model, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new FormError('Risposte non valide.');
  const clean = {};
  for (const q of questions(model)) {
    const title = text(q.title) || q.name;
    const v = data[q.name];
    const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
    // Una domanda con visibleIf può essere nascosta: in quel caso l'obbligo non si può verificare qui.
    if (empty) {
      if (q.isRequired && !q.visibleIf) throw new FormError(`Rispondi alla domanda "${title}".`);
      continue;
    }
    const bad = () => new FormError(`Risposta non valida per "${title}".`);
    if (q.type === 'text' || q.type === 'comment') {
      if (typeof v !== 'string') throw bad();
      const max = Number.isFinite(q.maxLength) && q.maxLength > 0 ? Math.min(q.maxLength, 5000) : q.type === 'comment' ? 2000 : 300;
      const t = v.trim();
      if (t.length > max) throw new FormError(`"${title}" è troppo lunga (massimo ${max} caratteri).`);
      if (t) clean[q.name] = t;
    } else if (q.type === 'radiogroup' || q.type === 'dropdown') {
      const c = choiceList(q).find((x) => same(x.value, v));
      if (c) clean[q.name] = c.value;
      else if ((q.showOtherItem || q.hasOther) && v === 'other') {
        clean[q.name] = 'other';
        const other = data[`${q.name}-Comment`];
        if (typeof other === 'string' && other.trim()) clean[`${q.name}-Comment`] = other.trim().slice(0, 500);
      } else throw bad();
    } else if (q.type === 'checkbox') {
      if (!Array.isArray(v) || v.length > MAX_CHOICES) throw bad();
      const choices = choiceList(q);
      const picked = [];
      for (const item of v) {
        const c = choices.find((x) => same(x.value, item));
        if (!c) throw bad();
        if (!picked.includes(c.value)) picked.push(c.value);
      }
      clean[q.name] = picked;
    } else if (q.type === 'rating') {
      const r = ratingValues(q).find((x) => same(x.value, v));
      if (!r) throw bad();
      clean[q.name] = r.value;
    } else if (q.type === 'boolean') {
      const yes = q.valueTrue !== undefined ? q.valueTrue : true;
      const no = q.valueFalse !== undefined ? q.valueFalse : false;
      if (same(v, yes)) clean[q.name] = yes;
      else if (same(v, no)) clean[q.name] = no;
      else throw bad();
    }
  }
  return clean;
}

// Etichetta leggibile di un valore salvato.
function labelOf(q, v) {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return v.map((x) => labelOf(q, x)).join(', ');
  if (CHOICE_TYPES.has(q.type)) {
    if (v === 'other') return 'Altro';
    const c = choiceList(q).find((x) => same(x.value, v));
    return c ? c.text : String(v);
  }
  if (q.type === 'rating') {
    const r = ratingValues(q).find((x) => same(x.value, v));
    return r ? r.text : String(v);
  }
  if (q.type === 'boolean') {
    const yes = q.valueTrue !== undefined ? q.valueTrue : true;
    return same(v, yes) ? text(q.labelTrue) || 'Sì' : text(q.labelFalse) || 'No';
  }
  return String(v);
}

// Riepilogo per lo staff: conteggi per le domande a scelta, testi per quelle aperte.
function summarize(model, responses) {
  return questions(model).map((q) => {
    const answers = responses.map((r) => r.data[q.name]).filter((v) => v !== undefined && v !== null && v !== '');
    const base = { name: q.name, type: q.type, title: text(q.title) || q.name, answered: answers.length };
    if (q.type === 'text' || q.type === 'comment') {
      return { ...base, texts: responses.filter((r) => r.data[q.name]).map((r) => ({ text: r.data[q.name], at: r.updatedAt })).reverse() };
    }
    let options;
    if (CHOICE_TYPES.has(q.type)) {
      options = choiceList(q);
      if (q.showOtherItem || q.hasOther) options.push({ value: 'other', text: 'Altro' });
    } else if (q.type === 'rating') {
      options = ratingValues(q);
      const lo = text(q.minRateDescription);
      const hi = text(q.maxRateDescription);
      if (lo) options[0] = { ...options[0], text: `${options[0].text} · ${lo}` };
      if (hi) options[options.length - 1] = { ...options[options.length - 1], text: `${options[options.length - 1].text} · ${hi}` };
    } else {
      options = [
        { value: q.valueTrue !== undefined ? q.valueTrue : true, text: text(q.labelTrue) || 'Sì' },
        { value: q.valueFalse !== undefined ? q.valueFalse : false, text: text(q.labelFalse) || 'No' },
      ];
    }
    const counts = options.map((o) => ({
      label: o.text,
      count: answers.filter((a) => (Array.isArray(a) ? a.some((x) => same(x, o.value)) : same(a, o.value))).length,
    }));
    const out = { ...base, options: counts };
    if (q.type === 'rating' && answers.length && answers.every((a) => typeof a === 'number')) {
      out.average = Math.round((answers.reduce((s, a) => s + a, 0) / answers.length) * 100) / 100;
    }
    return out;
  });
}

// CSV per Excel italiano: separatore ";", BOM UTF-8, celle che iniziano con = + - @ neutralizzate.
function toCsv(model, rows) {
  const qs = questions(model);
  const cell = (v) => {
    let s = String(v === undefined || v === null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ['Data', 'Email', 'Nome', ...qs.map((q) => text(q.title) || q.name)];
  const lines = [header.map(cell).join(';')];
  for (const r of rows) {
    lines.push([r.updatedAt, r.email, r.name, ...qs.map((q) => {
      const v = labelOf(q, r.data[q.name]);
      const other = r.data[`${q.name}-Comment`];
      return other ? `${v}: ${other}` : v;
    })].map(cell).join(';'));
  }
  return `﻿${lines.join('\r\n')}\r\n`;
}

function slugify(s) {
  return text(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'modulo';
}

module.exports = { FormError, text, questions, validateModel, validateResponse, summarize, toCsv, slugify };

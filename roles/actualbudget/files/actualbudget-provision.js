#!/usr/bin/env node
// Managed by Ansible — do not edit on the host
// Options: --dry-run, --pull (print edits made in the app), --overwrite (undo them)
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const isNumber = name => /^[\d\s/]{6,}$/.test(name);
const list = value => (value === undefined ? [] : [].concat(value));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const nameInNotes = notes =>
  (notes || '').replace(/(^|\s)#[\w-]+/g, ' ').split(/\s+/).filter(w => w && !/\d.*\d/.test(w)).join(' ');
const titleCase = text => text.toLowerCase().replace(/(^|[\s&-])([a-z])/g, (_, before, letter) => before + letter.toUpperCase());

function ruleKey(rule) {
  const value = v => (Array.isArray(v) ? [...v].sort() : v);
  return JSON.stringify([
    rule.stage || null,
    rule.conditions.length > 1 ? rule.conditionsOp : 'and',
    rule.conditions.map(c => JSON.stringify([c.field, c.op, value(c.value)])).sort(),
    rule.actions.map(a => JSON.stringify([a.op, a.field || null, a.value])).sort(),
  ]);
}

const when = (field, op, value) => ({ field, op, value });

const matching = m => [
  ...list(m.payee).map(t => when('imported_payee', 'contains', t)),
  ...list(m.payee_is).map(t => when('imported_payee', 'is', t)),
  ...list(m.notes).map(t => when('notes', 'contains', t)),
];

function asConfig(rule, { categoryName, payeeName }) {
  const [action, ...more] = rule.actions;
  const tag = /^ #([\w-]+)$/.exec(action?.op === 'append-notes' ? action.value : '')?.[1];
  const entry = {};
  const put = (key, value) => { entry[key] = [...(entry[key] || []), ...value]; };
  if (!action || more.length || !rule.conditions.length) return null;
  if (tag) {
    const rest = rule.conditions.filter(c => !(c.field === 'notes' && c.op === 'doesNotContain' && c.value === `#${tag}`));
    if (rule.stage !== 'post' || rest.length !== 1 || rule.conditions.length !== 2) return null;
    const [c] = rest;
    if (c.op === 'matches' && c.field === 'imported_payee') put('payee', c.value.split('|'));
    else if (c.op === 'matches' && c.field === 'notes') put('notes', c.value.split('|'));
    else if (c.op === 'oneOf' && c.field === 'category') put('categories', c.value.map(categoryName));
    else return null;
    return { section: 'tags', name: tag, entry };
  }
  const section = { payee: 'payees', category: 'categorise' }[action.op === 'set' ? action.field : ''];
  if (!section || (rule.stage || null) !== (section === 'payees' ? 'pre' : null)) return null;
  if (rule.conditions.length > 1 && rule.conditionsOp !== 'or') return null;
  for (const c of rule.conditions) {
    const key = { 'imported_payee contains': 'payee', 'imported_payee is': 'payee_is', 'notes contains': 'notes' }[`${c.field} ${c.op}`];
    if (!key) return null;
    put(key, [c.value]);
  }
  const name = (section === 'payees' ? payeeName : categoryName)(action.value);
  return name ? { section, name, entry } : null;
}

const covers = (whole, part) => Object.entries(part).every(([key, values]) =>
  values.every(v => list(whole?.[key]).some(w => String(w).toLowerCase() === String(v).toLowerCase())));

const payeeRule = (m, id) => ['pre', 'or', matching(m), [{ op: 'set', field: 'payee', value: id }]];

function wantedRules(config, { category, payee, transferPayee }) {
  const rules = [];
  const add = (stage, conditionsOp, conditions, actions, from) => rules.push({ rule: { stage, conditionsOp, conditions, actions }, from });

  for (const [name, m] of Object.entries(config.payees || {})) {
    add(...payeeRule(m, payee(name)), ['payees', name]);
  }
  const accounts = Object.entries(config.own_accounts || {});
  for (const [here] of accounts) {
    for (const [there, number] of accounts.filter(([id]) => id !== here)) {
      add(null, 'and', [when('account', 'is', here), when('imported_payee', 'is', number)],
        [{ op: 'set', field: 'payee', value: transferPayee(there) }]);
    }
  }
  for (const [name, m] of Object.entries(config.categorise || {})) {
    add(null, 'or', matching(m), [{ op: 'set', field: 'category', value: category(name) }], ['categorise', name]);
  }
  // Appending isn't idempotent.
  for (const [tag, t] of Object.entries(config.tags || {})) {
    const append = condition => add('post', 'and', [...list(condition), when('notes', 'doesNotContain', `#${tag}`)],
      [{ op: 'append-notes', field: 'notes', value: ` #${tag}` }], ['tags', tag]);
    if (t.payee) append(when('imported_payee', 'matches', list(t.payee).join('|')));
    if (t.notes) append(when('notes', 'matches', list(t.notes).join('|')));
    if (t.categories) append(when('category', 'oneOf', list(t.categories).map(category)));
    for (const [name, regex] of Object.entries(t.payee_in || {})) {
      append([when('imported_payee', 'matches', regex), when('category', 'is', category(name))]);
    }
  }
  const later = config.other_accounts;
  if (later) {
    const known = accounts.map(([id]) => id);
    const aside = [later.income, later.spending, ...list(later.leave)].map(category);
    add('post', 'and', [when('account', 'notOneOf', known), when('category', 'notOneOf', aside.concat(category(later.income_from)))],
      [{ op: 'set', field: 'category', value: category(later.spending) }]);
    add('post', 'and', [when('account', 'notOneOf', known), when('category', 'is', category(later.income_from))],
      [{ op: 'set', field: 'category', value: category(later.income) }]);
  }
  return rules;
}

// `alert` goes to Telegram: no payees, texts or account ids.
function fail(message, alert) {
  throw Object.assign(new Error(message), { alert });
}

async function check(api, config, category, month) {
  const accounts = new Set((await api.getAccounts()).map(a => a.id));
  const account = (id, where) => { if (!accounts.has(id)) fail(`${where}: there is no account with id ${id}`); };
  const amount = (value, where) => { if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${where}: ${JSON.stringify(value)} is not an amount`); };
  const oneOf = (value, allowed, where) => { if (!allowed.includes(value)) fail(`${where}: ${JSON.stringify(value)} should be ${allowed.join(', ')}`); };
  const words = (value, where) => list(value).forEach(t => { if (typeof t !== 'string' || !t.trim()) fail(`${where}: ${JSON.stringify(t)} is not text, put it in quotes`); });

  Object.keys(config.own_accounts || {}).forEach(id => account(id, 'own_accounts'));
  words(Object.values(config.own_accounts || {}), 'own_accounts');
  for (const s of config.schedules || []) {
    const where = `schedule "${s.name}"`;
    words([s.name, s.payee], where);
    account(s.account, where);
    amount(s.amount, where);
    oneOf(s.every, ['daily', 'weekly', 'monthly', 'yearly'], `${where}, every`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s.from)) fail(`${where}: from should be a date like "2026-01-31", in quotes`);
    if (s.weekend) oneOf(s.weekend, ['before', 'after'], `${where}, weekend`);
  }
  for (const [name, value] of Object.entries(config.targets || {})) amount(value, `target "${name}"`);

  for (const section of ['payees', 'categorise']) {
    const texts = [];
    for (const [name, m] of Object.entries(config[section] || {})) {
      const where = `${section}, "${name}"`;
      if (!matching(m || {}).length) fail(`${where}: needs payee, payee_is or notes`);
      words([...list(m.payee), ...list(m.payee_is), ...list(m.notes)], where);
      for (const field of ['payee', 'notes']) texts.push(...list(m[field]).map(t => ({ name, field, text: t.toLowerCase() })));
    }
    for (const a of texts) {
      const b = texts.find(x => x.name !== a.name && x.field === a.field && x.text.includes(a.text));
      if (b) fail(`${section}: "${a.text}" of "${a.name}" also matches "${b.text}" of "${b.name}"`);
    }
  }

  const tags = Object.keys(config.tags || {});
  for (const [tag, t] of Object.entries(config.tags || {})) {
    const patterns = [...list(t.payee), ...list(t.notes), ...Object.values(t.payee_in || {})];
    words(patterns, `tag #${tag}`);
    for (const pattern of patterns) {
      try { new RegExp(pattern); } catch { fail(`tag #${tag}: "${pattern}" is not a valid regular expression`); }
    }
    const longer = tags.find(x => x !== tag && x.startsWith(tag));
    if (longer) fail(`tags: #${tag} is the start of #${longer}, so payments with both would miss #${tag}`);
  }

  const later = config.other_accounts;
  if (later && !Object.keys(config.own_accounts || {}).length) fail('other_accounts needs own_accounts');
  if (later) words([later.spending, later.income, later.income_from], 'other_accounts, spending, income and income_from');
  const page = config.monthly_page;
  if (page) {
    words([page.name], 'monthly_page, name');
    if (!api.getDashboardPages) fail('monthly_page needs a newer Actual: raise actualbudget_version to 26.12.0 or later');
  }
  for (const [name, c] of Object.entries(page?.charts || {})) oneOf(c?.by, ['category', 'group', 'payee', 'tag'], `chart "${name}", by`);
  const filters = [...Object.values(page?.totals || {}), ...Object.values(page?.charts || {}), page?.top_payees].filter(Boolean);
  [
    ...Object.keys(config.categorise || {}), ...Object.keys(config.targets || {}), ...list(config.rollover),
    ...Object.values(config.tags || {}).flatMap(t => [...list(t.categories), ...Object.keys(t.payee_in || {})]),
    ...(later ? [later.income, later.spending, later.income_from, ...list(later.leave)] : []),
    ...filters.flatMap(f => [...list(f.categories), ...list(f.except)]),
  ].forEach(category);
  const budget = (await api.getBudgetMonth(month)).categoryGroups.flatMap(g => g.categories);
  for (const name of Object.keys(config.targets || {})) {
    const c = budget.find(x => x.id === category(name));
    if (c?.is_income && !('budgeted' in c)) fail(`target "${name}": income only has targets in a tracking budget`);
  }
}

async function* differences(api, config, state, { today, overwrite, edits, pulled, notices }) {
  const last = state.last;
  // Edited in the app, with the config unchanged.
  const keep = (before, wanted, current) => !overwrite && before !== undefined && same(before, wanted) && !same(current, wanted);
  const edit = (key, text, alert = text) => edits.push({ key: JSON.stringify(key), text, alert });
  const query = async q => (await api.aqlQuery(q)).data;
  const groups = await api.getCategoryGroups();
  const categories = groups.flatMap(g => g.categories);
  const category = name => {
    const found = categories.filter(c => c.name === name);
    if (found.length !== 1) {
      const message = `Expected one category called "${name}", found ${found.length}`;
      fail(message, message);
    }
    return found[0].id;
  };

  await check(api, config, category, today.slice(0, 7));

  let payees = await api.getPayees();
  const plain = text => (text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const has = (text, parts) => list(parts).some(part => (text || '').toLowerCase().includes(part.toLowerCase()));
  const is = (text, parts) => list(parts).some(part => plain(text) === plain(part));
  const known = t => Object.entries(config.payees || {})
    .find(([, m]) => has(t.imported_payee, m.payee) || is(t.imported_payee, m.payee_is) || has(t.notes, m.notes))?.[0];
  const paid = {};
  for (const t of await query(api.q('transactions').filter({ transfer_id: null, starting_balance_flag: false }).select(['payee', 'notes', 'imported_payee']))) {
    if (t.payee) (paid[t.payee] ||= []).push(t);
  }
  const schedulesNow = await api.getSchedules();
  const scheduled = new Set(schedulesNow.map(s => s.payee));
  const resolve = name => payees.find(p => !p.transfer_acct && p.name === name)
    || (overwrite ? undefined : payees.find(p => p.id === last.payees[name]));
  // Not names typed in the app.
  const fromBank = p => isNumber(p.name) || paid[p.id].some(t => plain(t.imported_payee) === plain(p.name));
  const named = [...new Set(Object.keys(config.payees || {}).concat((config.schedules || []).map(s => s.payee)))];
  if (overwrite) {
    for (const [name, id] of Object.entries(last.payees).filter(([x]) => named.includes(x))) {
      const renamed = payees.find(p => p.id === id && p.name !== name);
      const taken = payees.find(p => !p.transfer_acct && p.name === name);
      if (renamed) yield { text: `payee "${name}": name it again`, run: () => (taken ? api.mergePayees(taken.id, [id]) : api.updatePayee(id, { name })) };
    }
    payees = await api.getPayees();
  }
  const rulesNow = await api.getRules();
  const ruleFor = (name, id) => {
    if (!config.payees?.[name]) return undefined;
    const [stage, conditionsOp, conditions, actions] = payeeRule(config.payees[name], id);
    const key = ruleKey({ stage, conditionsOp, conditions, actions });
    return Object.keys(last.rules).find(x => last.rules[x] === key);
  };
  const mergedInto = name => {
    const id = last.payees[name];
    const target = rulesNow.find(x => x.id === ruleFor(name, id))?.actions[0]?.value
      || schedulesNow.find(x => (config.schedules || []).some(c => c.payee === name && last.schedules[c.name]?.id === x.id))?.payee;
    return payees.some(p => p.id === target) ? target : undefined;
  };
  const merged = name => {
    const id = last.payees[name];
    if (overwrite || !id || resolve(name)) return undefined;
    if (config.payees?.[name] && !ruleFor(name, id)) return undefined;
    const mine = (config.schedules || []).filter(c => c.payee === name);
    if (mine.some(c => last.schedules[c.name] && last.schedules[c.name].value.payee !== id)) return undefined;
    return mine.every(c => last.schedules[c.name]) || mergedInto(name) ? id : undefined;
  };
  const byName = {};
  for (const p of payees.filter(x => !x.transfer_acct && paid[x.id] && fromBank(x) && !config.payees?.[x.name])) {
    const names = new Set(paid[p.id].map(t => known(t) || ''));
    const [name] = names;
    if (names.size === 1 && name) (byName[name] ||= []).push(p);
  }
  for (const [name, found] of Object.entries(byName)) {
    const existing = resolve(name);
    if (merged(name)) continue;
    const keep = existing || found.find(p => scheduled.has(p.id)) || found[0];
    const others = found.filter(p => p.id !== keep.id).map(p => p.id);
    if (existing && !others.length) continue;
    yield {
      text: `payee "${name}": ${others.length ? `merge ${others.length + 1} into one` : 'name it'}`,
      run: async () => {
        if (!existing) await api.updatePayee(keep.id, { name });
        if (others.length) await api.mergePayees(keep.id, others);
      },
    };
  }
  // Never merged: a note like "rent" can come from several people.
  payees = await api.getPayees();
  const fromNotes = {};
  for (const p of config.name_number_payees ? payees.filter(x => !x.transfer_acct && paid[x.id] && isNumber(x.name)) : []) {
    const names = new Set(paid[p.id].map(t => (known(t) ? '' : titleCase(nameInNotes(t.notes)))));
    const [name] = names;
    if (names.size === 1 && name) (fromNotes[name] ||= []).push(p);
  }
  for (const [name, found] of Object.entries(fromNotes)) {
    if (found.length > 1 || named.includes(name) || byName[name] || payees.some(p => p.name === name)) notices.push(`payee "${name}" would be the name of more than one: list it under payees to merge them`);
    else yield { text: `payee "${name}": name it`, run: () => api.updatePayee(found[0].id, { name }) };
  }
  payees = await api.getPayees();
  const missing = new Set();
  const payee = name => {
    const found = resolve(name);
    if (merged(name)) return merged(name);
    if (!found && !byName[name]) missing.add(name);
    return found ? found.id : `new:${name}`;
  };
  const transferPayee = id => {
    const found = payees.find(p => p.transfer_acct === id);
    if (!found) throw new Error(`No open account with id ${id}`);
    return found.id;
  };
  named.forEach(payee);
  for (const name of missing) {
    yield { text: `payee "${name}": create`, run: async () => { payees.push({ id: await api.createPayee({ name }), name }); } };
  }

  for (const name of named) {
    const found = resolve(name);
    if (!found && merged(name)) {
      edit(['payee', name], `payee "${name}": merged or deleted in Actual`, 'A payee was merged or deleted');
      pulled.notes.push(`payee "${name}" was merged into another or deleted: do the same here`);
      state.next.payees[name] = last.payees[name];
    }
    if (!found) continue;
    if (found.name !== name) {
      edit(['payee', name, found.name], `payee "${name}" is called "${found.name}" in Actual`, 'A payee was renamed');
      pulled.notes.push(`payee "${name}" is now "${found.name}": rename it here, in schedules too`);
    }
    state.next.payees[name] = found.id;
  }

  const scheduleRules = new Set((await api.getSchedules()).map(s => s.rule));
  const current = (await api.getRules()).filter(r => !scheduleRules.has(r.id));
  const describe = r => {
    const target = r.actions[0]?.value;
    const label = categories.find(c => c.id === target)?.name || payees.find(p => p.id === target)?.name || (r.actions[0]?.field === 'payee' && 'a payee that is gone') || String(target ?? 'nothing').trim();
    return `rule for "${label}" (${r.conditions.length} condition${r.conditions.length === 1 ? '' : 's'})`;
  };
  const names = {
    categoryName: id => categories.find(c => c.id === id)?.name,
    payeeName: id => payees.find(p => p.id === id)?.name,
  };
  const alertName = r => ({ category: `the category ${names.categoryName(r.actions[0]?.value)}`, payee: 'a payee name' }[r.actions[0]?.field]
    || (r.actions[0]?.op === 'append-notes' ? `the tag ${String(r.actions[0].value).trim()}` : 'something else'));
  const before = Array.isArray(last.rules)
    ? Object.fromEntries(current.filter(r => last.rules.includes(r.id)).map(r => [r.id, ruleKey(r)]))
    : last.rules;
  state.before = before;
  const kept = new Set();
  const unmatched = [];
  for (const { rule, from } of wantedRules(config, { category, payee, transferPayee })) {
    const match = current.find(r => !kept.has(r.id) && ruleKey(r) === ruleKey(rule));
    if (match) {
      kept.add(match.id);
      state.next.rules[match.id] = ruleKey(rule);
    } else unmatched.push({ rule, from });
  }
  const changedInApp = new Set();
  for (const { rule, from } of unmatched) {
    const key = ruleKey(rule);
    const id = overwrite ? undefined : Object.keys(before).find(x => before[x] === key && !kept.has(x));
    if (id) {
      const now = current.find(r => r.id === id);
      kept.add(id);
      state.next.rules[id] = key;
      changedInApp.add(JSON.stringify(from));
      edit(['rule', id, now ? ruleKey(now) : null], `${describe(rule)}: ${now ? 'changed' : 'deleted'} in Actual`, `A rule for ${alertName(rule)} was ${now ? 'changed' : 'deleted'}`);
      const parsed = now && asConfig(now, names);
      if (parsed && from && same([parsed.section, parsed.name], from)) {
        const [section, name] = from;
        const entry = { ...(pulled.config[section][name] || config[section][name]) };
        for (const key of Object.keys(asConfig(rule, names)?.entry || {})) delete entry[key];
        pulled.config[section][name] = { ...entry, ...parsed.entry };
      } else {
        pulled.notes.push(now ? `${describe(rule)} was changed into a ${describe(now)}: look at it in Actual` : `${describe(rule)} was deleted: remove it here too`);
      }
      continue;
    }
    yield {
      text: `${describe(rule)}: add`,
      run: async () => {
        const made = (await api.createRule(rule)).id;
        kept.add(made);
        state.next.rules[made] = key;
      },
    };
  }
  for (const rule of current.filter(r => !kept.has(r.id))) {
    const parsed = asConfig(rule, names);
    if (before[rule.id]) {
      yield { text: `${describe(rule)}: remove`, run: () => api.deleteRule(rule.id) };
      delete before[rule.id];
    }
    else if (parsed && !changedInApp.has(JSON.stringify([parsed.section, parsed.name])) && covers(config[parsed.section]?.[parsed.name], parsed.entry)) {
      yield { text: `${describe(rule)}: remove, the config now has it`, run: () => api.deleteRule(rule.id) };
    } else {
      edit(['rule', rule.id, ruleKey(rule)], `${describe(rule)}: only in Actual`, `A rule for ${alertName(rule)} was added`);
      if (parsed) pulled.add(parsed.section, parsed.name, config[parsed.section]?.[parsed.name], parsed.entry);
      else pulled.notes.push(`${describe(rule)} is only in Actual, and this file can't describe it`);
    }
  }

  const tags = await api.getTags();
  for (const [tag, t] of Object.entries(config.tags || {})) {
    const found = tags.find(x => x.tag === tag);
    const keys = ['color', 'description'].filter(k => t[k]);
    const pick = from => Object.fromEntries(keys.map(k => [k, from[k]]));
    const wanted = pick(t);
    const now = found ? pick(found) : null;
    if (keep(last.tags[tag], wanted, now)) {
      state.next.tags[tag] = last.tags[tag];
      edit(['tag', tag, now], `tag #${tag}: ${found ? 'changed' : 'deleted'} in Actual`);
      if (found) pulled.put('tags', tag, { ...t, ...pulled.config.tags[tag], ...now });
      else pulled.notes.push(`tag #${tag} was deleted: remove it here too`);
      continue;
    }
    if (!found) yield { text: `tag #${tag}: add`, run: () => api.createTag({ tag, ...wanted }) };
    else if (!same(now, wanted)) yield { text: `tag #${tag}: update`, run: () => api.updateTag(found.id, wanted) };
    // After the yield, so only once applied.
    state.next.tags[tag] = wanted;
  }
  for (const found of tags.filter(x => !config.tags?.[x.tag])) {
    edit(['tag', found.tag], `tag #${found.tag}: only in Actual`);
    pulled.put('tags', found.tag, { ...pulled.config.tags?.[found.tag], ...Object.fromEntries(['color', 'description'].filter(k => found[k]).map(k => [k, found[k]])) });
  }

  const schedules = await api.getSchedules();
  const reduced = s => ({
    name: s.name, payee: s.payee, account: s.account, amount: s.amount, amountOp: s.amountOp,
    date: typeof s.date === 'object' && s.date
      ? [s.date.frequency, s.date.interval || 1, s.date.start, s.date.patterns || [], s.date.endMode || 'never', s.date.skipWeekend ? s.date.weekendSolveMode : null]
      : s.date,
  });
  const pullSchedule = s => {
    const [every, interval, from, patterns, endMode, weekend] = Array.isArray(reduced(s).date) ? reduced(s).date : [];
    if (interval !== 1 || patterns.length || endMode !== 'never' || !names.payeeName(s.payee) || payees.find(p => p.id === s.payee).transfer_acct || !s.account || typeof s.amount !== 'number') {
      pulled.notes.push(`schedule "${s.name}" has settings this file can't describe`);
      return;
    }
    pulled.config.schedules.push({
      name: s.name, payee: names.payeeName(s.payee), account: s.account, amount: s.amount / 100, every, from,
      ...(weekend ? { weekend } : {}), ...(s.amountOp === 'is' ? { exact: true } : {}),
    });
  };
  const matched = new Set();
  for (const s of config.schedules || []) {
    const before = last.schedules[s.name];
    const found = schedules.find(x => x.name === s.name && !x.completed) || schedules.find(x => x.id === before?.id) || schedules.find(x => x.name === s.name);
    if (found) matched.add(found.id);
    const payeeId = () => (!before && merged(s.payee) ? mergedInto(s.payee) : payee(s.payee));
    const make = () => {
      const weekend = s.weekend ? { skipWeekend: true, weekendSolveMode: s.weekend } : { skipWeekend: false, weekendSolveMode: 'after' };
      return {
        name: s.name, payee: payeeId(), account: s.account, amount: Math.round(s.amount * 100), amountOp: s.exact ? 'is' : 'isapprox',
        date: { frequency: s.every, interval: 1, start: s.from, patterns: [], endMode: 'never', ...weekend },
      };
    };
    // Actual can't reopen one, or make another with the same name.
    if (found?.completed) {
      edit(['schedule', s.name, 'finished'], `schedule "${s.name}": finished in Actual`);
      pulled.notes.push(`schedule "${s.name}" is finished: remove it here too, or delete it in Actual to have it made again`);
      if (before) state.next.schedules[s.name] = before;
      continue;
    }
    const wanted = reduced(make());
    const now = found ? reduced(found) : null;
    if (!found && keep(before && Object.keys(wanted).map(k => before.value[k]), Object.values(wanted), null)) {
      state.next.schedules[s.name] = before;
      edit(['schedule', s.name, null], `schedule "${s.name}": deleted in Actual`);
      pulled.notes.push(`schedule "${s.name}" was deleted: remove it here too`);
      continue;
    }
    const differs = Object.keys(wanted).filter(k => found && !same(now[k], wanted[k]));
    const edited = differs.filter(k => keep(before?.value[k], wanted[k], now[k]));
    const changed = differs.filter(k => !edited.includes(k));
    if (edited.length) {
      edit(['schedule', s.name, edited.map(k => [k, now[k]])], `schedule "${s.name}": ${edited.join(', ')} changed in Actual`);
      pullSchedule({ ...found, ...Object.fromEntries(changed.map(k => [k, make()[k]])) });
      if (edited.includes('name')) pulled.notes.push(`schedule "${s.name}" was renamed to "${found.name}": remove the old one here`);
    }
    let id = found?.id;
    if (!found) {
      yield { text: `schedule "${s.name}": add`, run: async () => { id = await api.createSchedule({ ...make(), posts_transaction: false }); } };
    } else if (changed.length) {
      yield {
        text: `schedule "${s.name}": change ${changed.join(', ')}`,
        run: () => {
          const all = make();
          return api.updateSchedule(id, Object.fromEntries(changed.map(k => [k, all[k]])), changed.includes('date'));
        },
      };
    }
    state.next.schedules[s.name] = { id, value: { ...reduced(make()), payee: payee(s.payee) } };
  }
  for (const found of schedules.filter(x => x.name && !x.completed && !matched.has(x.id))) {
    edit(['schedule', found.id], `schedule "${found.name}": only in Actual`);
    pullSchedule(found);
  }

  const startDay = config.month_start_day || 1;
  const [year, month, day] = today.split('-').map(Number);
  const first = month - 1 + (startDay > 1 && day >= startDay ? 1 : 0);
  const months = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(year, first + i, 1)).toISOString().slice(0, 7));
  const budgets = {};
  for (const m of months) budgets[m] = (await api.getBudgetMonth(m)).categoryGroups.flatMap(g => g.categories);
  const actual = (m, id) => {
    const c = budgets[m].find(x => x.id === id);
    return [c?.budgeted || 0, Boolean(!c?.is_income && c?.carryover)];
  };
  const range = found => (found.length <= 3 ? found.join(', ') : `${found.length} months, ${found[0]} to ${found.at(-1)}`);
  const wasRolling = Object.keys(last.targets).filter(name =>
    config.rollover && Object.values(last.targets[name]).some(([, on]) => on) && categories.filter(c => c.name === name).length === 1);
  const withTarget = [...new Set([...Object.keys(config.targets || {}), ...list(config.rollover), ...wasRolling])];
  for (const name of withTarget) {
    const id = category(name);
    const amount = config.targets?.[name];
    const income = budgets[months[0]].find(c => c.id === id)?.is_income;
    const change = [];
    const mine = {};
    const applied = {};
    const carried = [];
    for (const m of months) {
      const now = actual(m, id);
      const wanted = [amount === undefined ? null : Math.round(amount * 100), config.rollover && !income ? list(config.rollover).includes(name) : null];
      applied[m] = wanted;
      for (const i of [0, 1].filter(x => wanted[x] !== null)) {
        // New months carry on an edit that ran up to them.
        const isNew = Object.keys(last.targets[name] || {}).length && !last.targets[name][m];
        const goal = isNew && carried[i] !== undefined ? carried[i] : wanted[i];
        const kept = goal !== wanted[i] || (now[i] !== wanted[i] && keep(last.targets[name]?.[m]?.[i] ?? undefined, wanted[i], now[i]));
        if (kept) (mine[JSON.stringify([i, isNew ? goal : now[i]])] ||= []).push(m);
        if (kept ? isNew && now[i] !== goal : now[i] !== wanted[i]) change.push([m, i, goal]);
        carried[i] = kept ? (isNew ? goal : now[i]) : undefined;
      }
    }
    for (const [what, found] of Object.entries(mine)) {
      const [i, value] = JSON.parse(what);
      const is = i ? `rollover ${value ? 'on' : 'off'}` : `${value / 100} instead of ${amount}`;
      edit(['target', name, i, value], `target "${name}": ${is} for ${range(found)} in Actual`, `${name} target: ${is}, for ${range(found)}`);
      if (i) pulled.notes.push(`rollover is ${value ? 'on' : 'off'} for "${name}" (${range(found)}): change the rollover list`);
      else pulled.target(name, value / 100, found.length === months.length ? '' : `${value / 100} only for ${range(found)} in Actual, here it means every month`);
    }
    if (change.length) {
      yield {
        text: `${change.some(([, i]) => i === 0) ? `target "${name}": ${[...new Set(change.filter(([, i]) => i === 0).map(([, , value]) => value / 100))].join(' or ')}` : `rollover "${name}": ${list(config.rollover).includes(name) ? 'on' : 'off'}`} for ${range([...new Set(change.map(([m]) => m))])}`,
        run: async () => {
          for (const [m, i, value] of change) await (i ? api.setBudgetCarryover(m, id, value) : api.setBudgetAmount(m, id, value));
        },
      };
    }
    state.next.targets[name] = applied;
  }
  for (const c of categories.filter(x => !(x.name in (config.targets || {})))) {
    const found = months.filter(m => actual(m, c.id)[0]);
    if (!found.length) continue;
    const amounts = [...new Set(found.map(m => actual(m, c.id)[0] / 100))];
    edit(['target', c.name, amounts], `target "${c.name}": only in Actual, ${amounts.join(' or ')} for ${range(found)}`, `${c.name} target: ${amounts.join(' or ')}, for ${range(found)}`);
    pulled.target(c.name, amounts[0], found.length === months.length && amounts.length === 1 ? '' : `${amounts.join(' or ')} for ${range(found)} in Actual`);
  }

  if (config.monthly_page) yield* monthlyPage(api, config, state, { category, year, first, startDay });
}

// Actual only knows calendar months, so the dates are fixed and move on with each run.
async function* monthlyPage(api, config, state, { category, year, first, startDay }) {
  const send = api.internal.send;
  const settings = config.monthly_page;
  const iso = (m, d) => new Date(Date.UTC(year, m, d)).toISOString().slice(0, 10);
  const nice = date => new Date(date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const months = ['this period', 'last period', 'period before'].map((label, back) => {
    const m = first - back - (startDay > 1 ? 1 : 0);
    const to = iso(m + 1, startDay - 1);
    return { label, from: iso(m, startDay), to, wholeFrom: iso(m, 1), wholeTo: iso(Number(to.slice(5, 7)) + 12 * (to.slice(0, 4) - year), 0) };
  });
  const condition = (field, op, value, type) => ({ field, op, value, type });
  const conditions = (what, { from, to }) => [
    ...(what.categories ? [condition('category', 'oneOf', list(what.categories).map(category), 'id')] : []),
    ...(what.except ? [condition('category', 'notOneOf', list(what.except).map(category), 'id')] : []),
    ...(what.tag ? [condition('notes', 'hasTags', `#${what.tag}`, 'string')] : []),
    condition('transfer', 'is', false, 'boolean'),
    ...(config.own_accounts ? [condition('account', 'oneOf', Object.keys(config.own_accounts), 'id')] : []),
    condition('date', 'gte', from, 'date'),
    condition('date', 'lte', to, 'date'),
  ];

  const wanted = [{
    type: 'markdown-card', x: 0, y: 0, width: 12, height: 1,
    meta: { content: months.map((m, i) => `**${['This period', 'Last', 'Before'][i]}:** ${nice(m.from)} to ${nice(m.to)}`).join('  |  ') },
  }];
  let y = 1;
  const totals = Object.entries(settings.totals || {});
  for (const m of totals.length ? months : []) {
    totals.forEach(([name, what], i) => wanted.push({
      type: 'summary-card', x: i * Math.floor(12 / totals.length), y, width: Math.floor(12 / totals.length), height: 2,
      meta: {
        name: `${name}, ${m.label}`, content: JSON.stringify({ type: 'sum', fontSize: 20 }),
        timeFrame: { start: m.wholeFrom, end: m.wholeTo, mode: 'static' }, conditions: conditions(what, m), conditionsOp: 'and',
      },
    }));
    y += 2;
  }
  const chart = (name, groupBy, m, filters) => {
    wanted.push({
      type: 'custom-report', x: 0, y, width: 12, height: 4,
      report: {
        name: `${name}, ${m.label}`, startDate: m.from, endDate: m.to, isDateStatic: true, dateRange: 'All time', mode: 'total', groupBy,
        interval: 'Daily', balanceType: 'Net Payment', sortBy: 'desc', graphType: 'BarGraph', tagScope: { mode: 'all' }, showEmpty: false,
        showOffBudget: false, showHiddenCategories: true, includeCurrentInterval: true, showUncategorized: groupBy !== 'Tag',
        trimIntervals: false, showTrendLines: false, conditions: filters, conditionsOp: 'and',
      },
    });
    y += 4;
  };
  for (const [name, { by, ...what }] of Object.entries(settings.charts || {})) {
    for (const m of months) chart(name, by[0].toUpperCase() + by.slice(1), m, conditions(what, m));
  }
  if (settings.top_payees) {
    const { count = 10, ...what } = settings.top_payees;
    const filters = conditions(what, months[1]);
    const { filters: where } = await send('make-filters-from-conditions', { conditions: filters });
    const spent = {};
    for (const t of (await api.aqlQuery(api.q('transactions').filter({ $and: where }).select(['payee', 'amount']))).data) {
      if (t.payee) spent[t.payee] = (spent[t.payee] || 0) + t.amount;
    }
    const top = Object.keys(spent).filter(id => spent[id] < 0).sort((a, b) => spent[a] - spent[b] || a.localeCompare(b)).slice(0, count);
    chart(`Top ${count} payees`, 'Payee', months[1], [...filters, condition('payee', 'oneOf', top, 'id')]);
  }

  const page = (await api.getDashboardPages()).find(p => p.name === settings.name);
  const reports = await send('report/get');
  const there = page ? await api.getDashboardWidgets(page.id) : [];
  const nameOf = w => (w.type === 'custom-report' ? w.report?.name || reports.find(r => r.id === w.meta.id)?.name : w.meta?.name || (w.type === 'markdown-card' && w.meta?.content?.startsWith('**This period:**') ? 'dates' : w.id || w.type));
  const stale = [];
  for (const { report, ...widget } of wanted) {
    const found = there.find(w => w.type === widget.type && nameOf(w) === nameOf({ ...widget, report }));
    // A chart outlives its card, and its name can't be used twice.
    const old = report && (reports.find(r => r.id === found?.meta.id) || reports.find(r => r.name === report.name));
    if (found) state.next.cards[found.id] = old ? old.id : null;
    const now = report || widget.meta;
    const before = report ? old : found?.meta;
    if (!found || !before || Object.keys(now).some(k => !same(before[k], now[k]))) stale.push({ widget, report, found, old });
  }
  if (stale.length) {
    yield {
      text: `page "${settings.name}": update ${stale.length} of ${wanted.length} cards`,
      run: async () => {
        const pageId = page ? page.id : await api.createDashboardPage(settings.name);
        for (const { widget, report, found, old } of stale) {
          const id = !report ? null : old ? old.id : await send('report/create', report);
          if (old) await send('report/update', { ...old, ...report });
          const meta = report ? { id } : { ...found?.meta, ...widget.meta };
          if (found) await api.updateDashboardWidget({ id: found.id, meta });
          else await api.addDashboardWidget({ ...widget, meta, dashboard_page_id: pageId });
        }
        for (const w of await api.getDashboardWidgets(pageId)) {
          if (!there.some(x => x.id === w.id)) state.next.cards[w.id] = w.type === 'custom-report' ? w.meta.id : null;
        }
      },
    };
  }
  const names = wanted.map(w => w.report?.name);
  const everywhere = await api.getDashboardWidgets();
  const gone = Object.entries(state.last.cards).filter(([id]) => !(id in state.next.cards) && everywhere.some(w => w.id === id));
  if (gone.length) {
    yield {
      text: `page "${settings.name}": remove ${gone.length} old cards`,
      run: async () => {
        for (const [id, report] of gone) {
          await api.removeDashboardWidget(id);
          const saved = report && reports.find(r => r.id === report);
          if (saved && !names.includes(saved.name)) await send('report/delete', report);
        }
      },
    };
  }
}

const empty = () => ({ rules: {}, payees: {}, tags: {}, schedules: {}, targets: {}, cards: {} });

function makePulled() {
  const config = { payees: {}, categorise: {}, tags: {}, schedules: [], targets: {} };
  const comments = {};
  return {
    config, comments, notes: [],
    put: (section, name, entry) => { config[section][name] = entry; },
    add: (section, name, existing, extra) => {
      const entry = { ...existing, ...config[section][name] };
      for (const [key, values] of Object.entries(extra)) entry[key] = [...new Set([...list(entry[key]), ...values])];
      config[section][name] = entry;
    },
    target: (name, amount, comment) => { config.targets[name] = amount; if (comment) comments[name] = [comments[name], comment].filter(Boolean).join('; '); },
  };
}

function toYaml({ config, comments, notes }, base = {}) {
  const text = v => (typeof v === 'string' && !/^[A-Za-z][\w '&.()+-]*\w$/.test(v) ? JSON.stringify(v) : /^(yes|no|on|off|true|false|null|y|n)$/i.test(v) ? JSON.stringify(v) : String(v));
  const flow = v => (Array.isArray(v) ? `[${v.map(flow).join(', ')}]`
    : v && typeof v === 'object' ? `{${Object.entries(v).map(([k, x]) => `${text(k)}: ${flow(x)}`).join(', ')}}` : text(v));
  const lines = notes.map(note => `# ${note}`);
  for (const section of ['payees', 'categorise', 'tags']) {
    for (const [name, entry] of Object.entries(config[section])) {
      const old = base[section]?.[name];
      if (!old) continue;
      for (const key of new Set([...Object.keys(old), ...Object.keys(entry)])) {
        const added = list(entry[key]).filter(v => !list(old[key]).includes(v));
        const removed = list(old[key]).filter(v => !list(entry[key]).includes(v));
        if (added.length) lines.push(`# ${section}, ${name}, ${key}: add ${flow(added)}`);
        if (removed.length) lines.push(`# ${section}, ${name}, ${key}: remove ${flow(removed)}`);
      }
    }
  }
  for (const [section, all] of Object.entries(config)) {
    const isNew = ([name]) => section === 'targets' || !base[section]?.[name];
    const entries = Array.isArray(all) ? all : Object.fromEntries(Object.entries(all).filter(isNew));
    if (!Object.keys(entries).length) continue;
    lines.push(`${section}:`);
    if (Array.isArray(entries)) lines.push(...entries.map(e => `  - ${flow(e)}`));
    else lines.push(...Object.entries(entries).map(([name, e]) => `  ${text(name)}: ${flow(e)}${section === 'targets' && comments[name] ? `    # ${comments[name]}` : ''}`));
  }
  return lines.join('\n');
}

async function provision(api, config, state, { today, budgetId, dryRun, overwrite, beforeFirst = async () => {}, onChange = () => {} }) {
  const changes = [];
  const edits = [];
  const notices = [];
  const pulled = makePulled();
  // A sync reset changes the Sync ID, but not the ids inside.
  if (budgetId && state.budget_id && state.budget_id !== budgetId) {
    const ids = new Set([...await api.getRules(), ...await api.getSchedules()].map(x => x.id));
    const known = [...Object.keys(state.rules || {}), ...Object.values(state.schedules || {}).map(x => x.id)];
    if (!known.some(id => ids.has(id))) Object.assign(state, empty());
  }
  if (budgetId) state.budget_id = budgetId;
  const work = { last: { ...empty(), ...state }, next: empty() };
  try {
    for await (const change of differences(api, config, work, { today, overwrite, edits, pulled, notices })) {
      if (!dryRun) {
        if (!changes.length) await beforeFirst();
        await change.run();
      }
      changes.push(change.text);
      onChange(change.text);
    }
    if (!dryRun) Object.assign(state, work.next);
  } catch (error) {
    if (!dryRun) {
      for (const part of Object.keys(work.next)) {
        if (part === 'rules' && !work.before) continue;
        state[part] = { ...(part === 'rules' && work.before ? work.before : work.last[part]), ...work.next[part] };
      }
    }
    throw error;
  }
  return { changes, edits, pulled, notices };
}

async function backUp(api, directory) {
  const data = Buffer.from(await api.exportBudget());
  if (data.subarray(0, 2).toString() !== 'PK') throw new Error('The backup is not a zip file, so nothing was changed');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  fs.writeFileSync(path.join(directory, `before-provision-${stamp}.zip`), data, { mode: 0o600, flag: 'wx' });
}

// Only after a run that worked, or failing ones would push out the older backups.
function dropOldBackups(directory) {
  const ours = fs.readdirSync(directory).filter(f => /^before-provision-[\dT-]+\.zip$/.test(f)).sort();
  for (const old of ours.slice(0, -10)) fs.unlinkSync(path.join(directory, old));
}

// Not STATE_DIRECTORY: the alerts service has its own.
const STATE = process.env.ACTUAL_PROVISION_STATE || '/var/lib/actualbudget-provision';
const CONFIG = process.env.ACTUAL_PROVISION_CONFIG || '/etc/actualbudget/provision.json';

function readFiles() {
  const file = path.join(STATE, 'state.json');
  const config = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  config.budget.month_start_day = Number(config.month_start_day);
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  return {
    config,
    state: { ...empty(), ...saved },
    today: new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone }).format(new Date()),
  };
}

async function editsInApp(api, budgetId) {
  const { config, state, today } = readFiles();
  if (config.budget_id !== budgetId) return [];
  return (await provision(api, config.budget, state, { today, budgetId, dryRun: true })).edits;
}

async function main(args) {
  const unknown = args.find(a => !['--dry-run', '--pull', '--overwrite'].includes(a));
  if (unknown) throw new Error(`Unknown option ${unknown}`);
  const pull = args.includes('--pull');
  const dryRun = pull || args.includes('--dry-run');
  const { config, state, today } = readFiles();
  process.env.HOME = STATE;
  process.chdir(STATE);

  // The library logs to stdout.
  console.log = console.info = console.warn = () => {};
  const api = require(config.api_path);
  await api.init({ dataDir: process.env.ACTUAL_DATA_DIR || path.join(STATE, 'data'), serverURL: config.server_url, password: config.server_password });
  try {
    await api.downloadBudget(config.budget_id, config.encryption_password ? { password: config.encryption_password } : undefined);
    const save = () => {
      const file = path.join(STATE, 'state.json');
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    };
    const { changes, edits, pulled, notices } = await provision(api, config.budget, state, {
      today, budgetId: config.budget_id, dryRun, overwrite: args.includes('--overwrite'),
      beforeFirst: () => backUp(api, config.backup_dir),
      onChange: text => { if (!pull) process.stdout.write(`changed: ${text}\n`); },
    }).catch(error => {
      if (!dryRun) save();
      throw error;
    });
    if (pull) {
      process.stdout.write(edits.length ? `${toYaml(pulled, config.budget)}\n` : '# Nothing was edited in the app\n');
      return;
    }
    for (const { text } of edits) process.stdout.write(`kept: ${text}\n`);
    for (const text of notices) process.stdout.write(`note: ${text}\n`);
    if (!dryRun) {
      // First, as changes from a failed sync go up with the next run.
      save();
      if (changes.length) await api.sync();
      if (changes.length) dropOldBackups(config.backup_dir);
    }
  } finally {
    await api.shutdown();
  }
}

module.exports = { provision, wantedRules, ruleKey, toYaml, editsInApp };

if (require.main === module) {
  main(process.argv.slice(2)).then(() => process.exit(0), error => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exit(1);
  });
}

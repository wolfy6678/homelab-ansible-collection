#!/usr/bin/env node
// Managed by Ansible — do not edit on the host
// Sends budget alerts to Telegram: spending ahead of the month, yearly bills
// coming up, a weekly summary, and edits that the budget's config doesn't have.
// Read-only as far as the budget goes.
//
//   actualbudget-alerts             check, send what is new, remember it
//   actualbudget-alerts --dry-run   print instead, and remember nothing
//   ... --summary                   include the weekly summary whatever the day
//   ... --today=YYYY-MM-DD          pretend it is another day (dry run only)
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DAY = 86400000;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Dates are YYYY-MM-DD strings throughout, as in Actual, and counted in UTC so
// that daylight saving can't make a day 23 hours long.
const utc = date => Date.parse(`${date}T00:00:00Z`);
const addDays = (date, n) => new Date(utc(date) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (from, to) => Math.round((utc(to) - utc(from)) / DAY);
const shortDate = date => `${Number(date.slice(8))} ${MONTHS[Number(date.slice(5, 7)) - 1]}`;
const html = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The budget month `date` falls in. With startDay 26 it runs from the 26th to
// the 25th and is named after the month it ends in, which is where its target is.
function period(date, startDay) {
  const [year, month, day] = date.split('-').map(Number);
  const first = new Date(Date.UTC(year, month - 1 - (day < startDay ? 1 : 0), startDay));
  const next = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, startDay));
  const start = first.toISOString().slice(0, 10);
  const end = new Date(next - DAY).toISOString().slice(0, 10);
  return { start, end, month: end.slice(0, 7), day: daysBetween(start, date) + 1, length: daysBetween(start, end) + 1 };
}

// Which spending levels (percentages) were reached before that share of the
// month had gone. Returns only levels not in `sent`.
function levelsAhead({ spent, target, day, length, levels, sent }) {
  if (!(target > 0)) return [];
  return levels.filter(level =>
    spent * 100 >= target * level && day * 100 < length * level && !sent.includes(level));
}

function makeMoney(symbol) {
  return (cents, exact = false) => {
    const value = (Math.abs(cents) / 100).toLocaleString('en-GB', {
      minimumFractionDigits: exact ? 2 : 0, maximumFractionDigits: exact ? 2 : 0,
    });
    return `${cents < 0 ? '-' : ''}${symbol}${value}`;
  };
}

// Spending above the month so far: the longer top bar is the one to worry about.
// Rounded down, so 50% spent never looks level with 45% of the month.
function paceBars(pot, p) {
  const bar = (share, block) => {
    const filled = share > 0 ? Math.min(10, Math.max(1, Math.floor(share * 10))) : 0;
    return block.repeat(filled) + '⬜'.repeat(10 - filled);
  };
  const colour = pot.spent > pot.target ? '🟥' : pot.spent * p.length > pot.target * p.day ? '🟧' : '🟩';
  return [`${bar(pot.spent / pot.target, colour)} spent`, `${bar(p.day / p.length, '🟦')} month gone`];
}

// A pot with a pace shows how the month is going. Any other is for occasional
// spending, so it only appears in a week that had some.
function potLines(pot, p, money) {
  const share = pot.target > 0 ? ` (${Math.round((pot.spent / pot.target) * 100)}%)` : '';
  const total = `${money(pot.spent)}${pot.target > 0 ? ` of ${money(pot.target)}` : ''}`;
  if (!pot.paced) {
    if (!pot.week) return [];
    const week = pot.week > 0 ? `${money(pot.week)} spent this week` : `${money(-pot.week)} back this week`;
    // In a month's first days the week began in the last one, and the two don't add up.
    return [`${pot.icon || '💸'} <b>${html(pot.name)}</b>: ${week}${p.day >= 7 ? `, ${total} this month` : ''}`];
  }
  if (!(pot.target > 0)) return [`${pot.icon || '⚪'} <b>${html(pot.name)}</b>: ${total} spent, no target set`];
  const left = pot.target - pot.spent;
  return [
    `<b>${html(pot.name)}</b>: ${total}${share}`,
    ...paceBars(pot, p),
    left > 0 ? `💰 ${money(left)} left, about ${money(left / (p.length - p.day + 1))} a day` : left < 0 ? `💸 ${money(-left)} over` : '💸 Nothing left',
  ];
}

function paceMessage(pot, level, p, money) {
  const left = pot.target - pot.spent;
  const daysLeft = p.length - p.day;
  const title = level >= 100 ? `🚨 <b>${html(pot.name)}: all spent</b>` : `⚠️ <b>${html(pot.name)}: ${level}% spent already</b>`;
  const rest = left > 0
    ? `${money(left)} left, about ${money(left / (daysLeft + 1))} a day until ${shortDate(p.end)}.`
    : `${left < 0 ? `${money(-left)} over, with` : 'Nothing left, with'} ${daysLeft} day${daysLeft === 1 ? '' : 's'} to go.`;
  return [title, ...paceBars(pot, p), `${money(pot.spent)} of ${money(pot.target)} on day ${p.day} of ${p.length}. ${rest}`].join('\n');
}

function billMessage(bill, money) {
  const when = bill.inDays === 0 ? 'today' : bill.inDays === 1 ? 'tomorrow' : `in ${bill.inDays} days`;
  return `📅 <b>${html(bill.name)} due ${when}</b>\n${bill.approximate ? 'About ' : ''}${money(bill.amount)} on ${shortDate(bill.date)}.`;
}

function summaryMessage({ weekday, p, pots, changes, bills, unsorted }, money) {
  const parts = [`📊 <b>${weekday} summary</b>\n🗓️ ${shortDate(p.start)} to ${shortDate(p.end)}, day ${p.day} of ${p.length}`];
  const section = (title, lines) => {
    if (lines.length) parts.push([`<b>${title}</b>`, ...lines.map(line => `• ${line}`)].join('\n'));
  };
  for (const pot of pots) {
    const lines = potLines(pot, p, money);
    if (lines.length) parts.push(lines.join('\n'));
  }
  section('🔁 Bills that changed', changes.map(c => `${html(c.name)}: ${money(c.from, true)} to ${money(c.to, true)}`));
  section('📅 Yearly bills in the next month', bills.map(b => `${html(b.name)}: ${b.approximate ? 'about ' : ''}${money(b.amount)} on ${shortDate(b.date)}`));
  if (unsorted) parts.push(`📥 ${unsorted} payment${unsorted === 1 ? '' : 's'} to sort in Actual`);
  return parts.join('\n\n');
}

// A schedule's amount is a number, or a pair when it is "between" two.
const scheduleAmount = amount =>
  Math.abs(typeof amount === 'object' && amount !== null ? (amount.num1 + amount.num2) / 2 : amount || 0);

async function collect(api, config, today) {
  const p = period(today, config.month_start_day);
  const weekStart = addDays(today, -6);
  const query = async q => (await api.aqlQuery(q)).data;
  const sum = rows => rows.reduce((total, row) => total + row.amount, 0);

  const accounts = (await api.getAccounts()).filter(a => !a.closed && !a.offbudget);
  const onBudget = new Set(accounts.map(a => a.id));
  const month = (await api.getBudgetMonths()).includes(p.month) ? await api.getBudgetMonth(p.month) : { categoryGroups: [] };
  const budgeted = new Map(month.categoryGroups.flatMap(g => g.categories || []).map(c => [c.id, c.budgeted || 0]));

  const categories = await api.getCategories();
  const pots = [];
  for (const name of [...new Set([...config.pace_categories, ...config.summary_categories])]) {
    const found = categories.filter(c => c.name === name);
    if (found.length !== 1) throw new Error(`Expected one category called "${name}", found ${found.length}`);
    const rows = (await query(api.q('transactions')
      .filter({ category: found[0].id, date: [{ $gte: weekStart < p.start ? weekStart : p.start }, { $lte: today }] })
      .select(['amount', 'account', 'date']))).filter(r => onBudget.has(r.account));
    pots.push({
      name,
      icon: config.icons[name],
      paced: config.pace_categories.includes(name),
      target: budgeted.get(found[0].id) || 0,
      spent: -sum(rows.filter(r => r.date >= p.start)) || 0,
      week: -sum(rows.filter(r => r.date >= weekStart)) || 0,
    });
  }

  const schedules = (await api.getSchedules()).filter(s => s.name && !s.completed && s.next_date);
  const bills = schedules
    .filter(s => s.date?.frequency === 'yearly')
    .map(s => ({ id: s.id, name: s.name, date: s.next_date, inDays: daysBetween(today, s.next_date), amount: scheduleAmount(s.amount), approximate: s.amountOp !== 'is' }))
    .filter(b => b.inDays >= 0)
    .sort((a, b) => a.inDays - b.inDays);

  // Compared with a payment at least 20 days older, so two of the same on one
  // day (a plan each for two pets, say) aren't taken for consecutive months.
  const changes = [];
  for (const s of schedules.filter(x => x.date?.frequency === 'monthly' && x.payee && x.account)) {
    const paid = (await query(api.q('transactions')
      .filter({ payee: s.payee, account: s.account, amount: { $lt: 0 }, date: [{ $gte: addDays(today, -75) }, { $lte: today }] })
      .select(['date', 'amount']))).sort((a, b) => (a.date < b.date ? 1 : -1));
    const latest = paid[0];
    const previous = latest && paid.find(t => daysBetween(t.date, latest.date) >= 20);
    if (previous && daysBetween(latest.date, today) <= 10 && Math.abs(latest.amount - previous.amount) >= 50) {
      changes.push({ key: `change:${s.id}:${latest.date}`, name: s.name, from: -previous.amount, to: -latest.amount });
    }
  }

  const sortable = new Set([null, ...categories.filter(c => config.unsorted_categories.includes(c.name)).map(c => c.id)]);
  const unsorted = (await query(api.q('transactions')
    .filter({ transfer_id: null, date: { $lte: today } })
    .select(['category', 'account', 'starting_balance_flag', 'is_parent'])))
    .filter(t => sortable.has(t.category ?? null) && onBudget.has(t.account) && !t.starting_balance_flag && !t.is_parent).length;

  return { p, pots, bills, changes, unsorted };
}

// Everything due today, as {text, remember}. `remember` is applied to the state
// only once the message has been delivered, so a failed send is tried again.
function messagesDue(data, config, state, today, forceSummary) {
  const money = makeMoney(config.currency_symbol);
  const { p, pots } = data;
  const due = [];

  for (const pot of pots.filter(x => config.pace_categories.includes(x.name))) {
    const last = state.pace[pot.name];
    const sent = last?.month === p.month ? last.sent : [];
    const ahead = levelsAhead({ ...pot, ...p, levels: config.pace_levels, sent });
    // One message for the highest: a big payment can pass several at once.
    if (ahead.length && Math.max(...ahead) > Math.max(0, ...sent)) {
      due.push({
        text: paceMessage(pot, Math.max(...ahead), p, money),
        remember: s => { s.pace[pot.name] = { month: p.month, sent: [...sent, ...ahead] }; },
      });
    }
  }

  for (const bill of data.bills.filter(b => b.inDays <= config.yearly_bill_days)) {
    const key = `bill:${bill.id}:${bill.date}`;
    if (!state.sent[key]) due.push({ text: billMessage(bill, money), remember: s => { s.sent[key] = today; } });
  }

  const weekday = WEEKDAYS[new Date(utc(today)).getUTCDay()];
  if (forceSummary || (weekday === config.summary_day && state.summary !== today)) {
    const changes = data.changes.filter(c => !state.sent[c.key]);
    due.push({
      text: summaryMessage({
        ...data, weekday, changes,
        pots: pots.filter(x => config.summary_categories.includes(x.name)),
        bills: data.bills.filter(b => b.inDays <= 30),
      }, money),
      remember: s => { s.summary = today; for (const c of changes) s.sent[c.key] = today; },
    });
  }

  const now = {};
  if (data.edits.length) {
    const fresh = data.edits.filter(e => !state.sent[`edit:${e.key}`]);
    for (const e of data.edits) now[`edit:${e.key}`] = today;
    const lines = [...new Set(fresh.map(e => e.alert))];
    const more = lines.length - 10;
    if (lines.length) {
      due.push({
        text: [`✏️ <b>Changed in Actual, but not in the config</b>`, ...lines.slice(0, 10).map(line => `• ${html(line[0].toUpperCase() + line.slice(1))}`),
          ...(more > 0 ? [`• and ${more} more`] : []), '', 'Kept as they are. Copy them into the config to make them permanent.'].join('\n'),
        remember: s => { for (const e of fresh) s.sent[`edit:${e.key}`] = today; },
      });
    }
  }
  if (data.problem) {
    const key = `problem:${data.problem}`;
    now[key] = today;
    if (!state.sent[key]) due.push({ text: `🛑 <b>The budget config can't be applied</b>\n${html(data.problem)}`, remember: s => { s.sent[key] = today; } });
  }
  // Forget the ones that are gone, so that the same edit made again is reported. A
  // check that failed says nothing about the edits.
  for (const key of Object.keys(state.sent)) if ((data.problem ? /^problem:/ : /^(edit|problem):/).test(key) && !now[key]) delete state.sent[key];
  return due;
}

// Compares the budget with its config, using the script that applies it. A
// problem there is worth a message, and mustn't stop the other alerts.
async function checkConfig(api, { provision_script: script, budget_id: budgetId }) {
  if (!script) return { edits: [] };
  try {
    return { edits: await require(script).editsInApp(api, budgetId) };
  } catch (error) {
    return { edits: [], problem: error.alert || 'Run the playbook to see why.' };
  }
}

async function send(config, text) {
  const response = await fetch(`https://api.telegram.org/bot${config.telegram_bot_token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: config.telegram_chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    const reason = await response.json().then(r => r.description, () => '');
    throw new Error(`Telegram refused the message: ${response.status} ${reason}`);
  }
}

function readState(file, today) {
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const keepFrom = addDays(today, -400);
  return {
    pace: state.pace || {},
    summary: state.summary || '',
    sent: Object.fromEntries(Object.entries(state.sent || {}).filter(([, date]) => date >= keepFrom)),
  };
}

function writeState(file, state) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

async function main(args) {
  const dryRun = args.includes('--dry-run');
  const pretend = args.find(a => a.startsWith('--today='))?.slice(8);
  if (pretend && !dryRun) throw new Error('--today only works with --dry-run');
  const config = JSON.parse(fs.readFileSync(process.env.ACTUAL_ALERTS_CONFIG || '/etc/actualbudget/alerts.json', 'utf8'));
  // Older Ansible writes templated numbers as strings.
  for (const key of ['month_start_day', 'yearly_bill_days']) config[key] = Number(config[key]);
  config.pace_levels = config.pace_levels.map(Number);
  const today = pretend || new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone }).format(new Date());
  const stateFile = path.join(process.env.STATE_DIRECTORY || '/var/lib/actualbudget-alerts', 'state.json');
  const state = readState(stateFile, today);

  // The library narrates every step on stdout.
  console.log = console.info = console.warn = () => {};
  const api = require(config.api_path);
  await api.init({ dataDir: process.env.ACTUAL_DATA_DIR, serverURL: config.server_url, password: config.server_password });
  let data;
  try {
    await api.downloadBudget(config.budget_id, config.encryption_password ? { password: config.encryption_password } : undefined);
    data = { ...await collect(api, config, today), ...await checkConfig(api, config) };
  } finally {
    await api.shutdown();
  }

  const due = messagesDue(data, config, state, today, args.includes('--summary'));
  for (const message of due) {
    if (dryRun) {
      process.stdout.write(`${message.text}\n\n`);
      continue;
    }
    await send(config, message.text);
    message.remember(state);
    writeState(stateFile, state);
  }
  if (!dryRun) writeState(stateFile, state);
  process.stdout.write(`${due.length} message${due.length === 1 ? '' : 's'} ${dryRun ? 'would be ' : ''}sent\n`);
}

module.exports = { period, levelsAhead, messagesDue, summaryMessage, checkConfig };

if (require.main === module) {
  main(process.argv.slice(2)).then(() => process.exit(0), error => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exit(1);
  });
}

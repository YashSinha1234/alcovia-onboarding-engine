// All tunables live in the DB (settings table) and are editable from the admin panel. Nothing here is hard-coded
// at runtime: DEFAULTS only seed the first boot / fill missing keys.
import { q } from './db.js';
import { now } from './clock.js';

export const DEFAULTS = {
  quiet: { startHour: 8, endHour: 20, tzOffsetMin: 330, applyToInitial: true },
  followup: {
    intervalHours: 4,              // spec: every 4 hours
    maxReminders: 6,               // ~2 days of waking hours at ~3 reminders/day, then a human takes over (see PLAN.md)
    postEscalationIntervalHours: 24,
    postEscalationMax: 2,          // two slow, parent-only nudges after escalation, then stop & flag
    reminderEmailEveryN: 3,        // email on reminders 1,4,7.. (phone every time) to avoid inbox spam
    stuckAfterHours: 24,
  },
  tokens: { ttlHours: 72 },
  retry: { backoffMinutes: [1, 5, 15], attemptsPerChannel: 3, lockSeconds: 120 },
  channels: {                      // fallback order per recipient type
    parentPhone: ['whatsapp', 'sms'],
    studentPhone: ['whatsapp', 'sms'],
    cro: ['whatsapp', 'email'],
    lead: ['whatsapp', 'email'],
  },
  stageFollowups: {                // who is reminded while a student waits in each stage
    AWAITING_PARENT_FORM: { recipients: ['parent', 'cro'] },
    AWAITING_APP_INSTALL: { recipients: ['parent', 'student', 'cro'] },
    AWAITING_FIRST_LOGIN: { recipients: ['parent', 'student', 'cro'] },
    ONBOARDING_QUESTIONS: { recipients: ['student'] },
  },
  monitoring: {
    enabled: true,
    logDeadlineHour: 17,           // study log expected by 5 PM IST
    parentNudgeDelayHours: 2,      // student nudged at 5 PM, parent at 7 PM if still missing
    sessionGraceMinutes: 15,
    upcomingReminderMinutes: 60,
    inactivityDays: 3,
    inactivityCooldownDays: 3,
  },
  app: { apkUrl: 'https://example.com/downloads/alcovia.apk', demoOtp: '123456' },
  mock: { transientFailureRate: 0, receiptDelaySeconds: 30, outages: [] },   // outages: ['sms'] -> provider down
};

const T = (subject, body) => ({ subject, body });
export const DEFAULT_TEMPLATES = {
  parent_link: T('Complete {{student}}\'s Alcovia onboarding', 'Hi {{parent}}, welcome to Alcovia! Please complete {{student}}\'s onboarding form (2 min): {{link}} (link expires in {{ttl}}h)'),
  cro_new_student: T('New student in onboarding: {{student}}', 'New student {{student}} ({{source}}) entered onboarding. Parent: {{parent}} {{parentPhone}}. Form link sent.'),
  reminder_form_parent: T('Reminder: finish {{student}}\'s onboarding', 'Hi {{parent}}, a gentle reminder to complete {{student}}\'s Alcovia onboarding form: {{link}} (reminder {{n}})'),
  reminder_form_cro: T('Parent hasn\'t completed form: {{student}}', '{{student}}\'s parent ({{parent}}) still hasn\'t completed the onboarding form. Reminder {{n}} sent to parent. Stuck for {{stuck}}.'),
  app_link_parent: T('Download the Alcovia app for {{student}}', 'Thanks {{parent}}! Download the Alcovia app here: {{apk}} - {{student}} can log in with this number.'),
  app_link_student: T('Download the Alcovia app', 'Hi {{student}}! Download the Alcovia app: {{apk}} and log in with your phone number.'),
  cro_form_done: T('Form completed: {{student}}', '{{student}}\'s parent completed the onboarding form. App link sent. Waiting for install/first login.'),
  reminder_app_parent: T('Reminder: install the Alcovia app', 'Hi {{parent}}, {{student}} hasn\'t opened the Alcovia app yet. Download: {{apk}} (reminder {{n}})'),
  reminder_app_student: T('Reminder: open the Alcovia app', 'Hi {{student}}, you\'re one step away! Install & log in to Alcovia: {{apk}} (reminder {{n}})'),
  reminder_app_cro: T('Student hasn\'t installed app: {{student}}', '{{student}} ({{stage}}) hasn\'t installed/logged in. Reminder {{n}} sent. Stuck for {{stuck}}.'),
  reminder_questions_student: T('Finish your Alcovia setup', 'Hi {{student}}, finish your quick Alcovia setup questions in the app so we can personalise your plan (reminder {{n}}).'),
  escalation_lead: T('ESCALATION: {{student}} unresponsive in {{stage}}', 'Student {{student}} has been stuck in {{stage}} for {{stuck}} despite {{n}} reminders. Assigned CRO: {{cro}}. Parent: {{parent}} {{parentPhone}} {{parentEmail}}. Delivery so far: {{context}}. Please call.'),
  parent_unreachable_cro: T('Could not reach parent: {{student}}', 'We could not deliver "{{kind}}" to {{parent}} on any channel ({{error}}). Please contact them manually and fix their details in the admin panel.'),
  onboarding_done_cro: T('Onboarding complete: {{student}}', '{{student}} finished in-app onboarding. They are now ACTIVE and under engagement monitoring.'),
  log_nudge_student: T('Log your study time', 'Hi {{student}}, you haven\'t logged today\'s study work yet. It takes 1 minute!'),
  log_nudge_parent: T('{{student}} hasn\'t logged today\'s work', 'Hi {{parent}}, {{student}} hasn\'t submitted today\'s study log yet. A nudge from you would help.'),
  session_upcoming_student: T('Session soon: {{title}}', 'Hi {{student}}, your session "{{title}}" starts at {{time}}. Be there!'),
  session_upcoming_parent: T('Session soon: {{title}}', 'Hi {{parent}}, {{student}}\'s session "{{title}}" starts at {{time}}.'),
  session_missed_student: T('You missed: {{title}}', 'Hi {{student}}, you missed "{{title}}". Please reschedule with your mentor.'),
  session_missed_parent: T('{{student}} missed a session', 'Hi {{parent}}, {{student}} missed "{{title}}" scheduled at {{time}}.'),
  session_missed_cro: T('Missed session: {{student}}', '{{student}} missed "{{title}}" ({{time}}). Please follow up.'),
  inactivity_cro: T('Inactive student: {{student}}', '{{student}} has been inactive for {{days}} days. Context: {{context}}'),
};

function merge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over || {})) out[k] = k in base ? merge(base[k], over[k]) : over[k];
  return out;
}

export function getSetting(key, fallback) {
  const r = q.get('SELECT value FROM settings WHERE key=?', key);
  return r ? JSON.parse(r.value) : fallback;
}
export function setSetting(key, value, actor = 'system') {
  q.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value));
  q.run('INSERT INTO config_history(at,key,value,actor) VALUES(?,?,?,?)', now(), key, JSON.stringify(value), actor);
}

export const getConfig = () => merge(DEFAULTS, getSetting('config', {}));
export const getTemplates = () => ({ ...DEFAULT_TEMPLATES, ...getSetting('templates', {}) });

export function validateConfig(c) {
  const errs = [];
  const num = (v, name, min, max) => { if (typeof v !== 'number' || !isFinite(v) || v < min || v > max) errs.push(`${name} must be a number between ${min} and ${max}`); };
  num(c.followup?.intervalHours, 'followup.intervalHours', 0.01, 168);
  num(c.followup?.maxReminders, 'followup.maxReminders', 1, 50);
  num(c.followup?.postEscalationMax, 'followup.postEscalationMax', 0, 20);
  num(c.followup?.postEscalationIntervalHours, 'followup.postEscalationIntervalHours', 1, 336);
  num(c.quiet?.startHour, 'quiet.startHour', 0, 23);
  num(c.quiet?.endHour, 'quiet.endHour', 1, 24);
  if (c.quiet?.startHour >= c.quiet?.endHour) errs.push('quiet.startHour must be before quiet.endHour (window is startHour..endHour)');
  num(c.tokens?.ttlHours, 'tokens.ttlHours', 1, 720);
  num(c.retry?.attemptsPerChannel, 'retry.attemptsPerChannel', 1, 10);
  for (const k of ['parentPhone', 'studentPhone', 'cro', 'lead'])
    if (!Array.isArray(c.channels?.[k]) || !c.channels[k].length || c.channels[k].some((x) => !['whatsapp', 'sms', 'email'].includes(x)))
      errs.push(`channels.${k} must be a non-empty list of whatsapp|sms|email`);
  return errs;
}

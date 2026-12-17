// The pipeline stage is a pure function of the student's recorded facts. Nothing writes "stage = X" anywhere,
// so the admin panel (which calls this) cannot disagree with reality (non-negotiable #5).
export const STAGES = [
  'AWAITING_PARENT_FORM',
  'AWAITING_APP_INSTALL',
  'AWAITING_FIRST_LOGIN',
  'ONBOARDING_QUESTIONS',
  'ACTIVE',
];

export function stageOf(s) {
  if (!s.form_completed_at) return 'AWAITING_PARENT_FORM';
  if (!s.app_installed_at && !s.first_login_at) return 'AWAITING_APP_INSTALL';
  if (!s.first_login_at) return 'AWAITING_FIRST_LOGIN';
  if (!s.onboarding_completed_at) return 'ONBOARDING_QUESTIONS';
  return 'ACTIVE';
}

/** When the student entered their current stage (used for "stuck for X"). */
export function stageEnteredAt(s) {
  switch (stageOf(s)) {
    case 'AWAITING_PARENT_FORM': return s.created_at;
    case 'AWAITING_APP_INSTALL': return s.form_completed_at;
    case 'AWAITING_FIRST_LOGIN': return s.app_installed_at;
    case 'ONBOARDING_QUESTIONS': return s.first_login_at;
    default: return s.onboarding_completed_at;
  }
}

export const humanDuration = (ms) => {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
};

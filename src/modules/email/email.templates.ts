function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

export function renderEmailVerification(params: {
  fullName: string;
  verifyUrl: string;
  expiresHours: number;
}): RenderedEmail {
  const name = escapeHtml(params.fullName);
  const url = escapeHtml(params.verifyUrl);
  return {
    subject: 'Verify your WhatsApp API SaaS email address',
    text: `Hi ${params.fullName},\n\nPlease verify your email address by visiting:\n${params.verifyUrl}\n\nThis link expires in ${params.expiresHours} hour(s).`,
    html: `<p>Hi ${name},</p><p>Please verify your email address by clicking the link below:</p><p><a href="${url}">Verify Email</a></p><p>This link expires in ${params.expiresHours} hour(s).</p>`,
  };
}

export function renderPasswordReset(params: {
  fullName: string;
  resetUrl: string;
  expiresMinutes: number;
}): RenderedEmail {
  const name = escapeHtml(params.fullName);
  const url = escapeHtml(params.resetUrl);
  return {
    subject: 'Reset your WhatsApp API SaaS password',
    text: `Hi ${params.fullName},\n\nWe received a request to reset your password. Use the link below:\n${params.resetUrl}\n\nThis link expires in ${params.expiresMinutes} minute(s). If you did not request this, you can safely ignore this email.`,
    html: `<p>Hi ${name},</p><p>We received a request to reset your password. Click below to set a new password:</p><p><a href="${url}">Reset Password</a></p><p>This link expires in ${params.expiresMinutes} minute(s). If you did not request this, you can safely ignore this email.</p>`,
  };
}

export function renderPasswordChanged(params: {
  fullName: string;
  changedAt: string;
}): RenderedEmail {
  const name = escapeHtml(params.fullName);
  const ts = escapeHtml(params.changedAt);
  return {
    subject: 'Security Alert: Your password was changed',
    text: `Hi ${params.fullName},\n\nYour account password was changed at ${params.changedAt}. If this was not you, revoke all sessions immediately.`,
    html: `<p>Hi ${name},</p><p>Your account password was changed at <strong>${ts}</strong>. If this was not you, revoke all sessions immediately.</p>`,
  };
}

export function renderWorkspaceInvitation(params: {
  inviterName: string;
  workspaceName: string;
  role: string;
  acceptUrl: string;
  expiresDays: number;
}): RenderedEmail {
  const inviter = escapeHtml(params.inviterName);
  const ws = escapeHtml(params.workspaceName);
  const role = escapeHtml(params.role);
  const url = escapeHtml(params.acceptUrl);
  return {
    subject: `You are invited to join ${params.workspaceName}`,
    text: `${params.inviterName} invited you to join "${params.workspaceName}" as ${params.role}.\n\nAccept invitation:\n${params.acceptUrl}\n\nThis invitation expires in ${params.expiresDays} day(s).`,
    html: `<p><strong>${inviter}</strong> invited you to join <strong>${ws}</strong> as <strong>${role}</strong>.</p><p><a href="${url}">Accept Invitation</a></p><p>This invitation expires in ${params.expiresDays} day(s).</p>`,
  };
}

export function renderInvitationAccepted(params: {
  memberEmail: string;
  workspaceName: string;
  role: string;
}): RenderedEmail {
  const email = escapeHtml(params.memberEmail);
  const ws = escapeHtml(params.workspaceName);
  const role = escapeHtml(params.role);
  return {
    subject: `Invitation accepted for ${params.workspaceName}`,
    text: `${params.memberEmail} accepted the invitation to join "${params.workspaceName}" as ${params.role}.`,
    html: `<p><strong>${email}</strong> accepted the invitation to join <strong>${ws}</strong> as <strong>${role}</strong>.</p>`,
  };
}

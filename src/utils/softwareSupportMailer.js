const nodemailer = require('nodemailer');
const path = require('path');
const fs = require('fs');
const { enqueueJob } = require('./backgroundQueue');

const SUPPORT_EMAIL_USER = 'support@simulcast.com.np';
const SUPPORT_EMAIL_PASS = 'support@simulcast';
const SUPPORT_EMAIL_FROM = `"Simulcast Software Support" <${SUPPORT_EMAIL_USER}>`;
const SUPPORT_EMAIL_RECIPIENTS = [
  'karnkalyan@gmail.com',
  'support@simulcast.com.np',
  'bipin@simulcast.com.np',
  'kalyan@simulcast.com.np'
];

function escapeHtml(value = '') {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getTransportCandidates(fallbackHost = null, fallbackPort = null) {
  const candidates = [];
  if (process.env.SUPPORT_SMTP_HOST) {
    const port = Number(process.env.SUPPORT_SMTP_PORT || 465);
    candidates.push({
      host: process.env.SUPPORT_SMTP_HOST,
      port,
      secure: process.env.SUPPORT_SMTP_SECURE !== undefined
        ? String(process.env.SUPPORT_SMTP_SECURE).toLowerCase() === 'true'
        : port === 465
    });
  }
  candidates.push(
    { host: 'mail.simulcast.com.np', port: 465, secure: true },
    { host: 'mail.simulcast.com.np', port: 587, secure: false },
    { host: 'simulcast.com.np', port: 465, secure: true },
    { host: 'simulcast.com.np', port: 587, secure: false }
  );
  if (fallbackHost) {
    const port = Number(fallbackPort || 465);
    candidates.push({
      host: fallbackHost,
      port,
      secure: port === 465
    });
  }
  return candidates;
}

/**
 * Send email using the hardcoded Simulcast support@simulcast.com.np credentials via Nodemailer.
 */
async function sendWithSupportCredentials({ subject, html, text, attachments = [], prisma = null, ispId = null }) {
  let fallbackHost = null;
  let fallbackPort = null;
  if (prisma && ispId) {
    try {
      const smtpSettings = await prisma.iSPSettings.findMany({
        where: { ispId: Number(ispId), key: { in: ['smtpHost', 'smtpPort'] } },
        select: { key: true, value: true }
      });
      const map = Object.fromEntries(smtpSettings.map((s) => [s.key, s.value]));
      fallbackHost = map.smtpHost || null;
      fallbackPort = map.smtpPort || null;
    } catch (_) {
      // Ignore optional fallback lookup failure
    }
  }

  const candidates = getTransportCandidates(fallbackHost, fallbackPort);
  let lastError = null;

  for (const candidate of candidates) {
    try {
      const transporter = nodemailer.createTransport({
        host: candidate.host,
        port: candidate.port,
        secure: candidate.secure,
        auth: {
          user: SUPPORT_EMAIL_USER,
          pass: SUPPORT_EMAIL_PASS
        },
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 15000,
        tls: { rejectUnauthorized: false }
      });

      const info = await transporter.sendMail({
        from: SUPPORT_EMAIL_FROM,
        replyTo: SUPPORT_EMAIL_USER,
        to: SUPPORT_EMAIL_RECIPIENTS.join(', '),
        subject,
        text,
        html,
        attachments
      });

      console.log('[SoftwareSupportMailer] Email dispatched:', {
        host: candidate.host,
        port: candidate.port,
        messageId: info.messageId,
        accepted: info.accepted
      });
      return { success: true, messageId: info.messageId, host: candidate.host };
    } catch (err) {
      lastError = err;
      console.warn(`[SoftwareSupportMailer] Failed via ${candidate.host}:${candidate.port}: ${err.message}`);
    }
  }

  return {
    success: false,
    error: lastError?.message || 'Unable to connect to mail server for support@simulcast.com.np'
  };
}

function buildScreenshotAttachments(screenshots = []) {
  const attachments = [];
  for (const shot of (Array.isArray(screenshots) ? screenshots : [])) {
    const rawUrl = String(shot?.url || '');
    const relPath = rawUrl.replace(/^\/+/, '');
    if (!relPath) continue;
    const diskPath = path.resolve(__dirname, '../../', relPath);
    if (fs.existsSync(diskPath)) {
      attachments.push({
        filename: shot.filename || path.basename(diskPath),
        path: diskPath
      });
    }
  }
  return attachments;
}

/**
 * Queues a Software Support Forum notification email to all designated Simulcast engineering recipients.
 */
function queueSoftwareSupportEmail(prisma, { eventType = 'CREATED', issue, comment = null, actor = null }) {
  if (!issue) return;

  enqueueJob(`software support email ${issue.ticketNumber} (${eventType})`, async () => {
    const screenshots = (() => {
      try {
        return JSON.parse(issue.screenshotsJson || '[]');
      } catch {
        return [];
      }
    })();

    const commentAttachments = (() => {
      try {
        return JSON.parse(comment?.attachmentsJson || '[]');
      } catch {
        return [];
      }
    })();

    const allShots = [...screenshots, ...commentAttachments];
    const attachments = buildScreenshotAttachments(allShots);

    const statusBadge = String(issue.status || 'OPENED').replace(/_/g, ' ');
    const typeBadge = String(issue.issueType || 'CASUAL').replace(/_/g, ' ');
    const actorLabel = actor
      ? `${actor.name || actor.email} (${actor.email})`
      : `${issue.createdBy?.name || issue.createdBy?.email || 'User'}`;
    const orgLabel = issue.isp?.companyName || `ISP #${issue.ispId}`;
    const branchLabel = issue.branch?.name ? ` / ${issue.branch.name}` : '';

    const subjectPrefix = eventType === 'STATUS'
      ? `[Status: ${statusBadge}]`
      : eventType === 'COMMENT'
        ? `[Forum Reply]`
        : `[${typeBadge}]`;

    const subject = `[Software Support ${issue.ticketNumber}] ${subjectPrefix} ${issue.title}`;

    const html = `
      <div style="font-family:Segoe UI,Arial,sans-serif;max-width:680px;margin:0 auto;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;color:#0f172a;">
        <div style="background:#0f172a;color:#ffffff;padding:18px 22px;">
          <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.08em;color:#94a3b8;">Software Support Forum</div>
          <h2 style="margin:6px 0 0;font-size:18px;">${escapeHtml(issue.ticketNumber)} — ${escapeHtml(issue.title)}</h2>
        </div>
        <div style="padding:20px 22px;background:#ffffff;">
          <table style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:16px;">
            <tr><td style="padding:6px 0;color:#64748b;width:150px;"><strong>Issue Type</strong></td><td style="padding:6px 0;"><strong>${escapeHtml(typeBadge)}</strong></td></tr>
            <tr><td style="padding:6px 0;color:#64748b;"><strong>Status</strong></td><td style="padding:6px 0;"><strong>${escapeHtml(statusBadge)}</strong></td></tr>
            ${issue.moduleName ? `<tr><td style="padding:6px 0;color:#64748b;"><strong>Module</strong></td><td style="padding:6px 0;">${escapeHtml(issue.moduleName)}</td></tr>` : ''}
            ${issue.frequency ? `<tr><td style="padding:6px 0;color:#64748b;"><strong>Frequency</strong></td><td style="padding:6px 0;">${escapeHtml(issue.frequency)}</td></tr>` : ''}
            ${issue.referenceContext ? `<tr><td style="padding:6px 0;color:#64748b;"><strong>Reference / ID</strong></td><td style="padding:6px 0;">${escapeHtml(issue.referenceContext)}</td></tr>` : ''}
            <tr><td style="padding:6px 0;color:#64748b;"><strong>Submitted By</strong></td><td style="padding:6px 0;">${escapeHtml(actorLabel)}</td></tr>
            <tr><td style="padding:6px 0;color:#64748b;"><strong>Organization</strong></td><td style="padding:6px 0;">${escapeHtml(orgLabel + branchLabel)}</td></tr>
            ${issue.pageUrl ? `<tr><td style="padding:6px 0;color:#64748b;"><strong>Affected Page</strong></td><td style="padding:6px 0;">${escapeHtml(issue.pageUrl)}</td></tr>` : ''}
          </table>

          ${comment ? `
          <div style="margin-bottom:16px;padding:12px 14px;background:#eff6ff;border-left:4px solid #2563eb;border-radius:6px;">
            <div style="font-size:12px;font-weight:700;color:#1d4ed8;margin-bottom:4px;">Latest Update / Forum Reply</div>
            <div style="white-space:pre-wrap;font-size:13px;">${escapeHtml(comment.comment)}</div>
          </div>` : ''}

          <div style="margin-bottom:14px;">
            <div style="font-size:12px;font-weight:700;color:#475569;text-transform:uppercase;margin-bottom:4px;">Description</div>
            <div style="padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;white-space:pre-wrap;font-size:13px;">${escapeHtml(issue.description)}</div>
          </div>

          ${issue.scenario ? `
          <div style="margin-bottom:14px;">
            <div style="font-size:12px;font-weight:700;color:#475569;text-transform:uppercase;margin-bottom:4px;">Scenario Where Issue Arises</div>
            <div style="padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;white-space:pre-wrap;font-size:13px;">${escapeHtml(issue.scenario)}</div>
          </div>` : ''}

          ${issue.expectedBehavior ? `
          <div style="margin-bottom:14px;">
            <div style="font-size:12px;font-weight:700;color:#475569;text-transform:uppercase;margin-bottom:4px;">Expected Result</div>
            <div style="padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;white-space:pre-wrap;font-size:13px;">${escapeHtml(issue.expectedBehavior)}</div>
          </div>` : ''}

          ${issue.actualBehavior ? `
          <div style="margin-bottom:14px;">
            <div style="font-size:12px;font-weight:700;color:#475569;text-transform:uppercase;margin-bottom:4px;">Actual Result</div>
            <div style="padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;white-space:pre-wrap;font-size:13px;">${escapeHtml(issue.actualBehavior)}</div>
          </div>` : ''}

          <div style="font-size:12px;color:#64748b;margin-top:16px;">
            Attached Screenshots: ${attachments.length} file(s).
          </div>
        </div>
      </div>
    `;

    const text = [
      `Software Support Forum: ${issue.ticketNumber}`,
      `Title: ${issue.title}`,
      `Type: ${typeBadge}`,
      `Status: ${statusBadge}`,
      issue.moduleName ? `Module: ${issue.moduleName}` : '',
      issue.frequency ? `Frequency: ${issue.frequency}` : '',
      issue.referenceContext ? `Reference: ${issue.referenceContext}` : '',
      `By: ${actorLabel}`,
      `Org: ${orgLabel}${branchLabel}`,
      issue.pageUrl ? `Page: ${issue.pageUrl}` : '',
      comment ? `\nLatest Update:\n${comment.comment}` : '',
      `\nDescription:\n${issue.description}`,
      issue.scenario ? `\nScenario:\n${issue.scenario}` : '',
      issue.expectedBehavior ? `\nExpected Result:\n${issue.expectedBehavior}` : '',
      issue.actualBehavior ? `\nActual Result:\n${issue.actualBehavior}` : ''
    ].filter(Boolean).join('\n');

    const res = await sendWithSupportCredentials({
      subject,
      html,
      text,
      attachments,
      prisma,
      ispId: issue.ispId
    });

    if (eventType === 'CREATED' && prisma?.softwareSupportIssue) {
      await prisma.softwareSupportIssue.update({
        where: { id: issue.id },
        data: {
          emailSent: Boolean(res.success),
          emailError: res.success ? null : String(res.error || 'Email delivery failed').slice(0, 1000)
        }
      }).catch(() => {});
    }
  });
}

module.exports = {
  SUPPORT_EMAIL_USER,
  SUPPORT_EMAIL_RECIPIENTS,
  sendWithSupportCredentials,
  queueSoftwareSupportEmail
};

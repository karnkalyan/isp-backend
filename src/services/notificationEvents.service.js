const crypto = require('crypto');
const { ServiceFactory } = require('../lib/clients/ServiceFactory');
const { SERVICE_CODES } = require('../lib/serviceConstants');

let schemaInitialized = false;

async function ensureNotificationEventSchema(prisma) {
  if (schemaInitialized) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS \`notification_event_rules\` (
      \`id\` INT NOT NULL AUTO_INCREMENT,
      \`ispId\` INT NOT NULL,
      \`name\` VARCHAR(120) NOT NULL,
      \`eventKey\` VARCHAR(64) NOT NULL,
      \`daysOffset\` INT NOT NULL DEFAULT 0,
      \`sendSms\` TINYINT(1) NOT NULL DEFAULT 1,
      \`sendEmail\` TINYINT(1) NOT NULL DEFAULT 0,
      \`smsTemplate\` TEXT NULL,
      \`emailSubject\` VARCHAR(200) NULL,
      \`emailTemplate\` TEXT NULL,
      \`isActive\` TINYINT(1) NOT NULL DEFAULT 1,
      \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      \`updatedAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (\`id\`),
      KEY \`idx_notif_rules_isp\` (\`ispId\`, \`eventKey\`, \`isActive\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS \`customer_notification_logs\` (
      \`id\` INT NOT NULL AUTO_INCREMENT,
      \`ispId\` INT NOT NULL,
      \`customerId\` INT NOT NULL,
      \`ruleId\` INT NULL,
      \`eventKey\` VARCHAR(64) NOT NULL,
      \`channel\` VARCHAR(16) NOT NULL,
      \`recipient\` VARCHAR(160) NOT NULL,
      \`subject\` VARCHAR(200) NULL,
      \`message\` TEXT NOT NULL,
      \`dedupKey\` VARCHAR(160) NOT NULL,
      \`status\` VARCHAR(24) NOT NULL DEFAULT 'SENT',
      \`providerResponse\` TEXT NULL,
      \`sentAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (\`id\`),
      UNIQUE KEY \`uniq_cust_notif_dedup\` (\`ispId\`, \`customerId\`, \`channel\`, \`dedupKey\`),
      KEY \`idx_cust_notif_customer\` (\`ispId\`, \`customerId\`, \`sentAt\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  schemaInitialized = true;
}

const DEFAULT_RULES = [
  {
    name: '3 Days Before Expiry',
    eventKey: 'before_expiry',
    daysOffset: 3,
    sendSms: true,
    sendEmail: false,
    smsTemplate: 'Dear {{customerName}}, your {{planName}} internet package expires on {{expiryDate}} (in 3 days). Please renew to avoid interruption.',
    emailSubject: 'Reminder: Your Internet Plan Expires in 3 Days',
    emailTemplate: 'Dear {{customerName}},\n\nYour {{planName}} subscription (ID: {{customerId}}) will expire on {{expiryDate}}. Please renew on time to enjoy uninterrupted service.',
    isActive: false
  },
  {
    name: '1 Day Before Expiry',
    eventKey: 'before_expiry',
    daysOffset: 1,
    sendSms: true,
    sendEmail: false,
    smsTemplate: 'Dear {{customerName}}, your {{planName}} internet expires tomorrow ({{expiryDate}}). Renew today to stay connected.',
    emailSubject: 'Urgent: Your Internet Plan Expires Tomorrow',
    emailTemplate: 'Dear {{customerName}},\n\nYour {{planName}} subscription expires tomorrow ({{expiryDate}}).',
    isActive: false
  },
  {
    name: 'On Subscription Expiry',
    eventKey: 'on_expiry',
    daysOffset: 0,
    sendSms: true,
    sendEmail: false,
    smsTemplate: 'Dear {{customerName}}, your {{planName}} internet subscription expired on {{expiryDate}}. Renew now to restore service.',
    emailSubject: 'Your Internet Subscription Has Expired',
    emailTemplate: 'Dear {{customerName}},\n\nYour {{planName}} subscription expired on {{expiryDate}}. Please renew to restore your internet connection.',
    isActive: false
  },
  {
    name: 'Package Renewed',
    eventKey: 'on_renew',
    daysOffset: 0,
    sendSms: true,
    sendEmail: false,
    smsTemplate: 'Dear {{customerName}}, your {{planName}} has been renewed successfully. New expiry: {{expiryDate}}. Thank you!',
    emailSubject: 'Internet Package Renewed Successfully',
    emailTemplate: 'Dear {{customerName}},\n\nYour {{planName}} has been renewed. New expiry date: {{expiryDate}}.',
    isActive: false
  },
  {
    name: 'New Customer Welcome',
    eventKey: 'new_customer',
    daysOffset: 0,
    sendSms: true,
    sendEmail: false,
    smsTemplate: 'Welcome {{customerName}}! Your internet account (ID: {{customerId}}, Username: {{username}}) is ready.',
    emailSubject: 'Welcome to Our Internet Service',
    emailTemplate: 'Dear {{customerName}},\n\nWelcome! Your account ID is {{customerId}} and username is {{username}}.',
    isActive: false
  },
  {
    name: 'Grace Period Activated',
    eventKey: 'grace_period',
    daysOffset: 0,
    sendSms: true,
    sendEmail: false,
    smsTemplate: 'Dear {{customerName}}, a grace period has been applied. Your service is active until {{expiryDate}}.',
    emailSubject: 'Grace Period Applied to Your Account',
    emailTemplate: 'Dear {{customerName}},\n\nA grace period has been applied. Your service is active until {{expiryDate}}.',
    isActive: false
  }
];

async function seedDefaultRulesIfEmpty(prisma, ispId) {
  await ensureNotificationEventSchema(prisma);
  const existing = await prisma.$queryRawUnsafe(
    'SELECT COUNT(*) AS cnt FROM `notification_event_rules` WHERE ispId = ?',
    Number(ispId)
  );
  if (Number(existing?.[0]?.cnt || 0) > 0) return;

  for (const r of DEFAULT_RULES) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO \`notification_event_rules\`
        (ispId, name, eventKey, daysOffset, sendSms, sendEmail, smsTemplate, emailSubject, emailTemplate, isActive)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      Number(ispId),
      r.name,
      r.eventKey,
      r.daysOffset,
      r.sendSms ? 1 : 0,
      r.sendEmail ? 1 : 0,
      r.smsTemplate,
      r.emailSubject,
      r.emailTemplate,
      r.isActive ? 1 : 0
    );
  }
}

function renderVars(template, vars = {}) {
  return String(template || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key) => {
    const val = vars[key];
    return val !== undefined && val !== null ? String(val) : '';
  });
}

async function resolveActiveSmsClient(prisma, ispId) {
  const services = await prisma.iSPService.findMany({
    where: {
      ispId: Number(ispId),
      service: { code: { in: [SERVICE_CODES.SPARROWSMS, SERVICE_CODES.AAKASHSMS] } },
      isActive: true,
      isEnabled: true,
      isDeleted: false
    },
    include: { service: true }
  });
  if (!services.length) return null;
  const preferred = services.find((s) => s.config && s.config.isDefault === true) || services[0];
  return ServiceFactory.getClient(preferred.service.code, Number(ispId));
}

async function getNotificationChannelFlags(prisma, ispId) {
  const rows = await prisma.iSPSettings.findMany({
    where: {
      ispId: Number(ispId),
      key: { in: ['enableSmsService', 'smsNotifications', 'enableEmailService', 'emailNotifications'] }
    }
  });
  const map = rows.reduce((acc, r) => {
    acc[r.key] = String(r.value || '').trim().toLowerCase();
    return acc;
  }, {});
  return {
    smsAllowed: map.enableSmsService === 'true' && map.smsNotifications === 'true',
    emailAllowed: map.enableEmailService === 'true' && map.emailNotifications === 'true'
  };
}

async function sendAndLogNotification(prisma, {
  ispId,
  customerId,
  ruleId = null,
  eventKey,
  channel,
  recipient,
  subject = null,
  message,
  dedupKey
}) {
  await ensureNotificationEventSchema(prisma);
  const cleanRecipient = String(recipient || '').trim();
  if (!cleanRecipient || !message) return { skipped: true, reason: 'MISSING_RECIPIENT_OR_MESSAGE' };

  const channelUpper = String(channel || '').toUpperCase();
  const flags = await getNotificationChannelFlags(prisma, ispId);
  if (channelUpper === 'SMS' && !flags.smsAllowed) {
    return { skipped: true, reason: 'SMS_NOTIFICATIONS_DISABLED' };
  }
  if (channelUpper === 'EMAIL' && !flags.emailAllowed) {
    return { skipped: true, reason: 'EMAIL_NOTIFICATIONS_DISABLED' };
  }

  const finalDedupKey = String(
    dedupKey ||
    `${eventKey}:${new Date().toISOString().slice(0, 10)}:${crypto.createHash('sha1').update(message).digest('hex').slice(0, 12)}`
  ).slice(0, 155);

  const dup = await prisma.$queryRawUnsafe(
    'SELECT id FROM `customer_notification_logs` WHERE ispId = ? AND customerId = ? AND channel = ? AND dedupKey = ? LIMIT 1',
    Number(ispId),
    Number(customerId),
    String(channel).toUpperCase(),
    finalDedupKey
  );
  if (dup && dup.length > 0) {
    return { skipped: true, reason: 'DUPLICATE_PREVENTED' };
  }

  let status = 'SENT';
  let providerResponse = null;

  try {
    if (String(channel).toUpperCase() === 'SMS') {
      const client = await resolveActiveSmsClient(prisma, ispId);
      if (!client) {
        return { skipped: true, reason: 'SMS_SERVICE_NOT_ENABLED' };
      }
      const res = await client.sendSms(cleanRecipient, message);
      providerResponse = JSON.stringify(res || {});
    } else if (String(channel).toUpperCase() === 'EMAIL') {
      const { sendMail } = require('../utils/mailHelper');
      const res = await sendMail(ispId, {
        to: cleanRecipient,
        subject: subject || 'Notification',
        text: message,
        html: `<p>${String(message).replace(/\n/g, '<br/>')}</p>`
      });
      providerResponse = JSON.stringify(res || { sent: true });
    }
  } catch (err) {
    status = 'FAILED';
    providerResponse = err.message;
  }

  await prisma.$executeRawUnsafe(
    `INSERT IGNORE INTO \`customer_notification_logs\`
      (ispId, customerId, ruleId, eventKey, channel, recipient, subject, message, dedupKey, status, providerResponse)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    Number(ispId),
    Number(customerId),
    ruleId ? Number(ruleId) : null,
    String(eventKey),
    String(channel).toUpperCase(),
    cleanRecipient,
    subject ? String(subject).slice(0, 200) : null,
    message,
    finalDedupKey,
    status,
    providerResponse ? String(providerResponse).slice(0, 2000) : null
  );

  return { sent: status === 'SENT', status, dedupKey: finalDedupKey };
}

async function runScheduledNotificationEvents(prisma, ispId) {
  await seedDefaultRulesIfEmpty(prisma, ispId);
  const flags = await getNotificationChannelFlags(prisma, ispId);
  if (!flags.smsAllowed && !flags.emailAllowed) {
    return { rulesEvaluated: 0, smsSent: 0, emailSent: 0, skipped: 0, reason: 'NOTIFICATIONS_DISABLED' };
  }
  const rules = await prisma.$queryRawUnsafe(
    `SELECT * FROM \`notification_event_rules\`
     WHERE ispId = ? AND isActive = 1 AND eventKey IN ('before_expiry', 'on_expiry', 'after_expiry')`,
    Number(ispId)
  );

  const summary = { rulesEvaluated: rules.length, smsSent: 0, emailSent: 0, skipped: 0 };
  const now = new Date();

  for (const rule of rules) {
    const offset = Number(rule.daysOffset || 0);
    const targetDay = new Date(now);
    if (rule.eventKey === 'before_expiry') targetDay.setDate(targetDay.getDate() + offset);
    else if (rule.eventKey === 'after_expiry') targetDay.setDate(targetDay.getDate() - offset);

    const startOfDay = new Date(targetDay);
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(targetDay);
    endOfDay.setHours(23, 59, 59, 999);

    const subs = await prisma.customerSubscription.findMany({
      where: {
        planEnd: { gte: startOfDay, lte: endOfDay },
        customer: { ispId: Number(ispId), isDeleted: false }
      },
      include: {
        customer: {
          include: {
            lead: { select: { firstName: true, lastName: true, phoneNumber: true, email: true } },
            connectionUsers: { where: { isDeleted: false }, take: 1, select: { username: true } }
          }
        },
        packagePrice: { include: { packagePlanDetails: { select: { planName: true } } } }
      }
    });

    for (const sub of subs) {
      const cust = sub.customer;
      if (!cust) continue;
      const customerName = cust.lead
        ? `${cust.lead.firstName || ''} ${cust.lead.lastName || ''}`.trim()
        : `${cust.firstName || ''} ${cust.lastName || ''}`.trim() || cust.customerUniqueId || `Customer #${cust.id}`;
      const planName = sub.packagePrice?.packagePlanDetails?.planName || sub.packagePrice?.packageName || 'Internet Package';
      const expiryDateStr = sub.planEnd ? new Date(sub.planEnd).toISOString().slice(0, 10) : '';
      const vars = {
        customerName,
        customerId: cust.customerUniqueId || String(cust.id),
        username: cust.connectionUsers?.[0]?.username || '',
        planName,
        expiryDate: expiryDateStr,
        daysRemaining: String(offset)
      };
      const dedupKey = `${rule.eventKey}:rule-${rule.id}:${expiryDateStr}`;

      if (rule.sendSms && rule.smsTemplate) {
        const phone = cust.lead?.phoneNumber || cust.phoneNumber || null;
        if (phone) {
          const r = await sendAndLogNotification(prisma, {
            ispId,
            customerId: cust.id,
            ruleId: rule.id,
            eventKey: rule.eventKey,
            channel: 'SMS',
            recipient: phone,
            message: renderVars(rule.smsTemplate, vars),
            dedupKey
          });
          if (r.sent) summary.smsSent++;
          else summary.skipped++;
        }
      }

      if (rule.sendEmail && rule.emailTemplate) {
        const email = cust.lead?.email || cust.email || null;
        if (email) {
          const r = await sendAndLogNotification(prisma, {
            ispId,
            customerId: cust.id,
            ruleId: rule.id,
            eventKey: rule.eventKey,
            channel: 'EMAIL',
            recipient: email,
            subject: renderVars(rule.emailSubject || rule.name, vars),
            message: renderVars(rule.emailTemplate, vars),
            dedupKey
          });
          if (r.sent) summary.emailSent++;
          else summary.skipped++;
        }
      }
    }
  }

  return summary;
}

module.exports = {
  ensureNotificationEventSchema,
  seedDefaultRulesIfEmpty,
  sendAndLogNotification,
  runScheduledNotificationEvents
};

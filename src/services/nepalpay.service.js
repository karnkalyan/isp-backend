const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const prisma = require('../../prisma/client.js');
const { SERVICE_CODES } = require('../constants/serviceCodes');

function sanitizeAscii(value, maxLen) {
  return String(value || '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function formatTlv(tag, value) {
  const str = String(value || '');
  const len = Buffer.byteLength(str, 'utf8').toString().padStart(2, '0');
  return `${tag}${len}${str}`;
}

function crc16Ccitt(payload) {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      if (crc & 0x8000) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function formatLocalIsoDateTime(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function normalizePemKey(rawPem) {
  if (!rawPem) return '';
  let pem = String(rawPem).trim().replace(/\\n/g, '\n');
  if (!pem.includes('BEGIN ')) {
    pem = `-----BEGIN PRIVATE KEY-----\n${pem}\n-----END PRIVATE KEY-----`;
  }
  return pem;
}

function extractPrivateKeyFromPfx(pfxBase64, pfxPassword) {
  if (!pfxBase64) return '';
  const cleanB64 = String(pfxBase64).replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  const tmpFile = path.join(os.tmpdir(), `npi-${crypto.randomUUID()}.pfx`);
  try {
    fs.writeFileSync(tmpFile, Buffer.from(cleanB64, 'base64'));
    const output = execFileSync(
      'openssl',
      [
        'pkcs12',
        '-in',
        tmpFile,
        '-nocerts',
        '-nodes',
        '-passin',
        `pass:${pfxPassword || ''}`
      ],
      { encoding: 'utf8', timeout: 5000 }
    );
    const match = output.match(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/);
    return match ? match[0] : '';
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore temp cleanup failure
    }
  }
}

class NepalPayQrClient {
  constructor(serviceRecord) {
    this.serviceRecord = serviceRecord;
    this.baseUrl = (serviceRecord?.baseUrl || '').replace(/\/+$/, '');
    this.config = serviceRecord?.config || {};
    const creds = this.config.defaultCredentials || this.config.credentials || this.config;

    this.merchantId = creds.merchant_id || creds.merchantId || '';
    this.merchantName = creds.merchant_name || creds.merchantName || '';
    this.merchantCategoryCode = String(creds.merchant_category_code || creds.merchantCategoryCode || '4814');
    this.merchantCountry = creds.merchant_country || creds.merchantCountry || 'NP';
    this.merchantCity = creds.merchant_city || creds.merchantCity || 'Kathmandu';
    this.merchantPostalCode = String(creds.merchant_postal_code || creds.merchantPostalCode || '44600');
    this.merchantLanguage = creds.merchant_language || creds.merchantLanguage || 'en';
    this.terminalId = creds.terminal_id || creds.terminalId || 'TERM01';
    this.acquirerId = creds.acquirer_id || creds.acquirerId || '';
    this.userId = creds.user_id || creds.userId || creds.username || '';
    this.username = creds.username || '';
    this.password = creds.password || '';
    this.privateKeyPem = creds.private_key_pem || creds.privateKeyPem || '';
    this.pfxBase64 = creds.pfx_base64 || creds.pfxBase64 || '';
    this.pfxPassword = creds.pfx_password || creds.pfxPassword || '';
    this.apiKey = creds.api_key || creds.apiKey || '';
    this.callbackUsername = creds.callback_username || creds.callbackUsername || this.username || '';
    this.callbackPassword = creds.callback_password || creds.callbackPassword || this.password || '';
    this.generateQrPath = creds.generate_qr_path || creds.generateQrPath || '/qr/generateQR/gateway';
    this.statusCheckPath = creds.status_check_path || creds.statusCheckPath || '';
  }

  static async create(ispId) {
    const serviceRecord = await prisma.iSPService.findFirst({
      where: {
        ispId: Number(ispId),
        isActive: true,
        isDeleted: false,
        service: { code: SERVICE_CODES.NEPALPAY_QR }
      },
      include: { service: true }
    });
    if (!serviceRecord) {
      throw new Error('NEPALPAY QR service is not enabled for this ISP.');
    }
    return new NepalPayQrClient(serviceRecord);
  }

  static async getServiceStatus(ispId) {
    const serviceRecord = await prisma.iSPService.findFirst({
      where: {
        ispId: Number(ispId),
        isActive: true,
        isDeleted: false,
        service: { code: SERVICE_CODES.NEPALPAY_QR }
      },
      include: { service: true }
    });
    if (!serviceRecord) {
      return { enabled: false, configured: false };
    }
    const client = new NepalPayQrClient(serviceRecord);
    return {
      enabled: true,
      configured: Boolean(
        client.baseUrl &&
        client.merchantId &&
        client.merchantName &&
        client.username &&
        client.password &&
        (client.privateKeyPem || client.pfxBase64)
      )
    };
  }

  resolvePrivateKeyPem() {
    if (this.privateKeyPem) {
      return normalizePemKey(this.privateKeyPem);
    }
    if (this.pfxBase64) {
      return extractPrivateKeyFromPfx(this.pfxBase64, this.pfxPassword);
    }
    return '';
  }

  /**
   * Gateway_QR.pdf Token Generation:
   * acquirerId+","+merchantId+","+merchantCategoryCode+","+transactionCurrency+","+transactionAmount+","+billNumber+","+userId
   * Signed with SHA256withRSA and base64-encoded.
   */
  signGatewayToken({ transactionCurrency, transactionAmount, billNumber }) {
    const pem = this.resolvePrivateKeyPem();
    if (!pem) {
      throw new Error('NEPALPAY QR RSA private key (private_key_pem or pfx_base64) is not configured.');
    }
    const rawString = [
      this.acquirerId,
      this.merchantId,
      this.merchantCategoryCode,
      String(transactionCurrency),
      String(transactionAmount),
      String(billNumber),
      this.userId
    ].join(',');

    const signer = crypto.createSign('RSA-SHA256');
    signer.update(rawString, 'utf8');
    signer.end();
    return signer.sign(pem, 'base64');
  }

  /**
   * Legacy / generic payload signer kept for backwards compatibility
   */
  signPayload(payloadString) {
    const pem = this.resolvePrivateKeyPem();
    if (!pem) return '';
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(payloadString);
    signer.end();
    return signer.sign(pem, 'base64');
  }

  /**
   * Verify NCHL Payment Posting Callback HTTP Basic Auth and HMAC-SHA256 signature.
   * Gateway_QR.pdf Section 1.2.1:
   * Signature Algorithm: HMAC-SHA256
   * Signature String: txnId + billNumber
   */
  verifyCallbackAuthAndSignature(headers = {}, body = {}) {
    if (this.callbackUsername || this.callbackPassword) {
      const authHeader = String(headers.authorization || headers.Authorization || '');
      if (!authHeader.startsWith('Basic ')) {
        return { ok: false, reason: 'Missing Basic Authorization header.' };
      }
      const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
      const sepIdx = decoded.indexOf(':');
      const user = sepIdx >= 0 ? decoded.slice(0, sepIdx) : decoded;
      const pass = sepIdx >= 0 ? decoded.slice(sepIdx + 1) : '';
      if (user !== this.callbackUsername || pass !== this.callbackPassword) {
        return { ok: false, reason: 'Invalid Basic Auth credentials.' };
      }
    }

    if (this.apiKey) {
      const providedSig = String(body.signature || '').trim();
      if (!providedSig) {
        return { ok: false, reason: 'Missing callback signature.' };
      }
      const txnId = String(body.txnId || '');
      const billNumber = String(body.billNumber || '');
      const sigData = `${txnId}${billNumber}`;
      const expectedHex = crypto.createHmac('sha256', this.apiKey).update(sigData, 'utf8').digest('hex');
      const expectedB64 = crypto.createHmac('sha256', this.apiKey).update(sigData, 'utf8').digest('base64');

      const matchesHex =
        providedSig.length === expectedHex.length &&
        crypto.timingSafeEqual(Buffer.from(providedSig.toLowerCase()), Buffer.from(expectedHex.toLowerCase()));
      const matchesB64 =
        providedSig.length === expectedB64.length &&
        crypto.timingSafeEqual(Buffer.from(providedSig), Buffer.from(expectedB64));

      if (!matchesHex && !matchesB64) {
        return { ok: false, reason: 'Invalid HMAC-SHA256 callback signature.' };
      }
    }

    return { ok: true };
  }

  buildEmvCoDynamicQr({ amount, billNumber, traceId, purpose }) {
    const formattedAmount = Number(amount || 0).toFixed(2);
    const merchantInfo = formatTlv('00', 'NP.NCHL.MERCHANT') + formatTlv('01', this.merchantId);
    const additionalData =
      formatTlv('01', sanitizeAscii(billNumber, 25)) +
      formatTlv('05', sanitizeAscii(traceId, 25)) +
      formatTlv('07', sanitizeAscii(this.terminalId, 25)) +
      (purpose ? formatTlv('08', sanitizeAscii(purpose, 25)) : '');

    const payloadWithoutCrc =
      formatTlv('00', '01') +
      formatTlv('01', '12') +
      formatTlv('29', merchantInfo) +
      formatTlv('52', sanitizeAscii(this.merchantCategoryCode, 4)) +
      formatTlv('53', '524') +
      formatTlv('54', formattedAmount) +
      formatTlv('58', sanitizeAscii(this.merchantCountry || 'NP', 2)) +
      formatTlv('59', sanitizeAscii(this.merchantName, 25)) +
      formatTlv('60', sanitizeAscii(this.merchantCity || 'Kathmandu', 15)) +
      formatTlv('62', additionalData) +
      '6304';

    const crc = crc16Ccitt(payloadWithoutCrc);
    return `${payloadWithoutCrc}${crc}`;
  }

  async generateDynamicQr({ amount, billNumber, referenceLabel, purpose, expiresInMinutes = 15 }) {
    if (!this.baseUrl) {
      throw new Error('NEPALPAY QR Base URL is not configured.');
    }
    if (!this.merchantId || !this.merchantName) {
      throw new Error('NEPALPAY QR merchant_id and merchant_name are required.');
    }
    if (!this.username || !this.password) {
      throw new Error('NEPALPAY QR Basic Auth username and password are required.');
    }

    const numericAmount = Number(Number(amount || 0).toFixed(2));
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      throw new Error('Transaction amount must be greater than 0.');
    }

    const cleanBill = sanitizeAscii(billNumber || `NP${Date.now()}`, 25);
    const cleanRef = sanitizeAscii(referenceLabel || cleanBill, 25);
    const transactionCurrency = 524;
    const amountStr = numericAmount.toFixed(2);
    const expDate = new Date(Date.now() + expiresInMinutes * 60 * 1000);
    const qrExpirationDate = formatLocalIsoDateTime(expDate);

    const token = this.signGatewayToken({
      transactionCurrency,
      transactionAmount: amountStr,
      billNumber: cleanBill
    });

    const requestBody = {
      billNumber: cleanBill,
      referenceLabel: cleanRef,
      qrExpirationDate,
      merchantId: this.merchantId,
      merchantName: sanitizeAscii(this.merchantName, 25),
      merchantCategoryCode: this.merchantCategoryCode,
      merchantCountry: this.merchantCountry,
      merchantCity: this.merchantCity,
      merchantPostalCode: this.merchantPostalCode,
      merchantLanguage: this.merchantLanguage,
      transactionCurrency,
      transactionAmount: numericAmount,
      ...(purpose ? { purposeOfTransaction: sanitizeAscii(purpose, 50) } : {}),
      token
    };

    const url = `${this.baseUrl}${this.generateQrPath}`;
    const basicAuth = Buffer.from(`${this.username}:${this.password}`).toString('base64');

    const response = await axios.post(url, requestBody, {
      timeout: Number(this.config.timeout || 15000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${basicAuth}`
      }
    });

    const resData = response.data || {};
    const ok =
      String(resData.responseCode || '') === '000' ||
      String(resData.responseStatus || '').toUpperCase() === 'SUCCESS';

    if (!ok || !resData.data?.qrString) {
      const msg = resData.responseMessage || resData.message || 'NCHL Gateway QR generation failed.';
      throw new Error(`${msg}${resData.responseCode ? ` (${resData.responseCode})` : ''}`);
    }

    return {
      qrString: resData.data.qrString,
      validationTraceId: resData.data.validationTraceId || cleanRef,
      billNumber: cleanBill,
      referenceLabel: cleanRef,
      qrExpirationDate,
      rawResponse: resData
    };
  }

  async checkTransactionStatus(traceId, billNumber) {
    if (!this.baseUrl || !this.statusCheckPath) {
      return null;
    }

    const url = `${this.baseUrl}${this.statusCheckPath}`;
    const basicAuth = Buffer.from(`${this.username}:${this.password}`).toString('base64');

    const payload = {
      merchantId: this.merchantId,
      validationTraceId: traceId,
      billNumber
    };

    const response = await axios.post(url, payload, {
      timeout: Number(this.config.timeout || 15000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${basicAuth}`
      }
    });

    const data = response.data || {};
    const statusStr = String(data.responseStatus || data.status || data.data?.status || '').toUpperCase();
    const codeStr = String(data.responseCode || '');
    const isPaid =
      ['SUCCESS', 'COMPLETED', 'PAID', 'SETTLED'].includes(statusStr) &&
      (!codeStr || codeStr === '000' || codeStr === '0');

    return {
      paid: isPaid,
      status: statusStr || 'PENDING',
      paymentRef: data.data?.txnId || data.txnId || data.transactionId || traceId,
      rawResponse: data
    };
  }
}

module.exports = NepalPayQrClient;

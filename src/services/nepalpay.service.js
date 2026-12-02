const axios = require('axios');
const crypto = require('crypto');
const QRCode = require('qrcode');
const prisma = require('../../prisma/client');
const { SERVICE_CODES } = require('../lib/serviceConstants');

/**
 * Compute ISO/IEC 13239 CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF)
 * as required by EMVCo / NEPALPAY QR tag 63.
 */
function crc16Ccitt(str) {
    let crc = 0xFFFF;
    for (let i = 0; i < str.length; i++) {
        crc ^= (str.charCodeAt(i) & 0xFF) << 8;
        for (let bit = 0; bit < 8; bit++) {
            if ((crc & 0x8000) !== 0) {
                crc = ((crc << 1) ^ 0x1021) & 0xFFFF;
            } else {
                crc = (crc << 1) & 0xFFFF;
            }
        }
    }
    return crc.toString(16).toUpperCase().padStart(4, '0');
}

function tlv(tag, value) {
    const str = String(value ?? '');
    if (!str) return '';
    const len = String(str.length).padStart(2, '0');
    return `${tag}${len}${str}`;
}

class NepalPayQrClient {
    #config;

    constructor(config) {
        this.#config = config;
    }

    static async create(ispId) {
        if (!ispId) {
            throw new Error('ISP ID is required to create a NEPALPAY QR client.');
        }

        const service = await prisma.iSPService.findFirst({
            where: {
                ispId: Number(ispId),
                service: { code: SERVICE_CODES.NEPALPAY_QR },
                isActive: true,
                isEnabled: true,
                isDeleted: false
            },
            include: {
                service: true,
                credentials: {
                    where: { isActive: true, isDeleted: false },
                    orderBy: { createdAt: 'desc' }
                }
            }
        });

        if (!service) {
            throw new Error(`NEPALPAY QR service is not configured or enabled for ISP ID: ${ispId}`);
        }

        const credentials = {};
        service.credentials.forEach((cred) => {
            credentials[cred.key] = cred.value;
        });

        if (!credentials.merchant_id || !credentials.merchant_name) {
            throw new Error('Missing NEPALPAY QR credentials. Required: merchant_id, merchant_name');
        }

        return new NepalPayQrClient({
            ispId: Number(ispId),
            baseUrl: String(service.baseUrl || credentials.base_url || '').replace(/\/+$/, ''),
            merchantId: String(credentials.merchant_id).trim(),
            merchantName: String(credentials.merchant_name).trim(),
            merchantCategoryCode: String(credentials.merchant_category_code || '4814').trim(),
            merchantCity: String(credentials.merchant_city || 'Kathmandu').trim(),
            merchantPostalCode: String(credentials.merchant_postal_code || '44600').trim(),
            terminalId: String(credentials.terminal_id || 'TERM01').trim(),
            acquirerId: String(credentials.acquirer_id || '').trim(),
            username: String(credentials.username || '').trim(),
            password: String(credentials.password || '').trim(),
            privateKeyPem: String(credentials.private_key_pem || '').trim(),
            generateQrPath: String(credentials.generate_qr_path || '/nQR/v1/merchant-qr').trim(),
            statusCheckPath: String(credentials.status_check_path || '/nQR/v1/check-txn-status').trim(),
        });
    }

    static async getServiceStatus(ispId) {
        try {
            const service = await prisma.iSPService.findFirst({
                where: {
                    ispId: Number(ispId),
                    service: { code: SERVICE_CODES.NEPALPAY_QR },
                    isDeleted: false
                },
                include: {
                    service: true,
                    credentials: {
                        where: { isActive: true, isDeleted: false }
                    }
                }
            });

            if (!service) {
                return { enabled: false, configured: false, message: 'Service not configured' };
            }

            const creds = {};
            service.credentials.forEach((c) => { creds[c.key] = c.value; });
            const configured = Boolean(creds.merchant_id && creds.merchant_name);

            return {
                enabled: Boolean(service.isActive && service.isEnabled),
                configured,
                isActive: service.isActive,
                isEnabled: service.isEnabled,
                hasValidCredentials: configured,
                serviceName: service.service?.name || 'NEPALPAY QR',
                merchantName: creds.merchant_name || null,
                lastUpdated: service.updatedAt
            };
        } catch (error) {
            return { enabled: false, configured: false, error: error.message };
        }
    }

    getMerchantSummary() {
        return {
            merchantId: this.#config.merchantId,
            merchantName: this.#config.merchantName,
            terminalId: this.#config.terminalId,
            hasApiCredentials: Boolean(this.#config.baseUrl && this.#config.username && this.#config.password)
        };
    }

    signPayload(payloadString) {
        if (!this.#config.privateKeyPem) return null;
        try {
            const signer = crypto.createSign('RSA-SHA256');
            signer.update(payloadString);
            signer.end();
            return signer.sign(this.#config.privateKeyPem, 'base64');
        } catch (err) {
            console.warn('[NEPALPAY_QR] RSA sign skipped:', err.message);
            return null;
        }
    }

    /**
     * Build EMVCo / NEPALPAY Dynamic QR payload (Point of Initiation = 12).
     */
    buildEmvCoDynamicQr({ amount, billNumber, traceId, description }) {
        const formattedAmount = Number(amount).toFixed(2);
        const merchantInfo = [
            tlv('00', 'np.com.nchl.nepalpay'),
            tlv('01', this.#config.merchantId),
            this.#config.terminalId ? tlv('02', this.#config.terminalId) : '',
            this.#config.acquirerId ? tlv('03', this.#config.acquirerId) : ''
        ].join('');

        const additionalData = [
            tlv('01', String(billNumber || traceId).slice(0, 25)),
            tlv('05', String(traceId).slice(0, 25)),
            this.#config.terminalId ? tlv('07', this.#config.terminalId.slice(0, 25)) : '',
            description ? tlv('08', String(description).slice(0, 25)) : ''
        ].join('');

        const payloadWithoutCrc = [
            tlv('00', '01'),                                            // Payload Format Indicator
            tlv('01', '12'),                                            // 12 = Dynamic QR
            tlv('26', merchantInfo),                                    // NEPALPAY Merchant Account Info
            tlv('52', this.#config.merchantCategoryCode.slice(0, 4)),   // MCC
            tlv('53', '524'),                                           // Currency NPR (ISO 4217 = 524)
            tlv('54', formattedAmount),                                 // Transaction Amount
            tlv('58', 'NP'),                                            // Country Code
            tlv('59', this.#config.merchantName.slice(0, 25)),          // Merchant Name
            tlv('60', this.#config.merchantCity.slice(0, 15)),          // Merchant City
            this.#config.merchantPostalCode ? tlv('61', this.#config.merchantPostalCode.slice(0, 10)) : '',
            tlv('62', additionalData),                                  // Additional Data (Bill / Trace ID)
            '6304'                                                      // CRC Tag + Length
        ].join('');

        const crc = crc16Ccitt(payloadWithoutCrc);
        return `${payloadWithoutCrc}${crc}`;
    }

    async _getBasicAuthHeader() {
        const token = Buffer.from(`${this.#config.username}:${this.#config.password}`).toString('base64');
        return `Basic ${token}`;
    }

    async testConnection() {
        try {
            const sampleQr = this.buildEmvCoDynamicQr({
                amount: 10,
                billNumber: 'TEST-1001',
                traceId: `TEST-${Date.now()}`,
                description: 'Connection Test'
            });
            const qrImageDataUrl = await QRCode.toDataURL(sampleQr, { width: 240, margin: 1 });
            return {
                connected: true,
                message: 'NEPALPAY Dynamic QR configuration is valid',
                data: {
                    merchantId: this.#config.merchantId,
                    merchantName: this.#config.merchantName,
                    apiConfigured: Boolean(this.#config.baseUrl && this.#config.username && this.#config.password),
                    sampleQrLength: sampleQr.length,
                    hasQrImage: Boolean(qrImageDataUrl)
                }
            };
        } catch (error) {
            return {
                connected: false,
                message: error.message
            };
        }
    }

    /**
     * Generate a Dynamic QR via NCHL API when configured, or EMVCo Dynamic QR payload + PNG DataURL.
     */
    async generateDynamicQr({ amount, billNumber, traceId, description }) {
        const numericAmount = Math.round(Number(amount || 0) * 100) / 100;
        if (!numericAmount || numericAmount <= 0) {
            throw new Error('Valid positive amount is required to generate NEPALPAY Dynamic QR.');
        }

        let qrString = null;
        let qrImageBase64 = null;
        let validationTraceId = traceId;
        let source = 'EMVCO_LOCAL';

        if (this.#config.baseUrl && this.#config.username && this.#config.password) {
            try {
                const endpoint = `${this.#config.baseUrl}${this.#config.generateQrPath.startsWith('/') ? '' : '/'}${this.#config.generateQrPath}`;
                const payload = {
                    merchantId: this.#config.merchantId,
                    merchantName: this.#config.merchantName,
                    merchantCategoryCode: this.#config.merchantCategoryCode,
                    merchantCity: this.#config.merchantCity,
                    merchantPostalCode: this.#config.merchantPostalCode,
                    terminalId: this.#config.terminalId,
                    acquirerId: this.#config.acquirerId || undefined,
                    amount: numericAmount.toFixed(2),
                    currency: 'NPR',
                    pointOfInitialization: 12,
                    merchantBillNo: billNumber,
                    merchantTxnRef: traceId,
                    narration: description || `Payment ${billNumber}`
                };
                const sigInput = `${billNumber},${this.#config.merchantId},${this.#config.merchantName},${traceId},${numericAmount.toFixed(2)}`;
                const signature = this.signPayload(sigInput);
                if (signature) payload.signature = signature;

                const response = await axios.post(endpoint, payload, {
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: await this._getBasicAuthHeader()
                    },
                    timeout: 15000
                });

                const respData = response.data?.data || response.data || {};
                if (respData.qrString || respData.qr_string || respData.qrCode) {
                    qrString = respData.qrString || respData.qr_string || respData.qrCode;
                    source = 'NCHL_API';
                }
                if (respData.qrImage || respData.qrImageBase64) {
                    const rawImg = respData.qrImage || respData.qrImageBase64;
                    qrImageBase64 = rawImg.startsWith('data:image') ? rawImg : `data:image/png;base64,${rawImg}`;
                }
                if (respData.validationTraceId || respData.traceId || respData.request_id) {
                    validationTraceId = String(respData.validationTraceId || respData.traceId || respData.request_id);
                }
            } catch (apiErr) {
                console.warn('[NEPALPAY_QR] Remote NCHL API call failed, using EMVCo dynamic QR fallback:', apiErr.message);
            }
        }

        if (!qrString) {
            qrString = this.buildEmvCoDynamicQr({
                amount: numericAmount,
                billNumber,
                traceId: validationTraceId,
                description
            });
        }

        const qrImageDataUrl = qrImageBase64 || await QRCode.toDataURL(qrString, {
            width: 320,
            margin: 2,
            errorCorrectionLevel: 'M'
        });

        return {
            traceId: validationTraceId,
            billNumber,
            amount: numericAmount,
            currency: 'NPR',
            merchantId: this.#config.merchantId,
            merchantName: this.#config.merchantName,
            qrString,
            qrImageDataUrl,
            source
        };
    }

    async checkTransactionStatus({ traceId, billNumber }) {
        if (!this.#config.baseUrl || !this.#config.username || !this.#config.password) {
            return { checkedRemote: false, status: 'PENDING' };
        }

        try {
            const endpoint = `${this.#config.baseUrl}${this.#config.statusCheckPath.startsWith('/') ? '' : '/'}${this.#config.statusCheckPath}`;
            const response = await axios.post(
                endpoint,
                {
                    merchant_id: this.#config.merchantId,
                    request_id: traceId,
                    merchantBillNo: billNumber,
                    username: this.#config.username
                },
                {
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: await this._getBasicAuthHeader()
                    },
                    timeout: 10000
                }
            );
            const data = response.data?.data || response.data || {};
            const rawStatus = String(data.status || data.txnStatus || data.creditStatus || '').toUpperCase();
            const isPaid = ['SUCCESS', 'COMPLETED', 'PAID', 'APPROVED'].includes(rawStatus);
            return {
                checkedRemote: true,
                status: isPaid ? 'SUCCESS' : (rawStatus || 'PENDING'),
                paymentRef: data.paymentRef || data.transactionId || data.txnId || null,
                raw: data
            };
        } catch (err) {
            return { checkedRemote: false, status: 'PENDING', error: err.message };
        }
    }
}

module.exports = { NepalPayQrClient };

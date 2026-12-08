"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.spnegoUnwrap = spnegoUnwrap;
exports.sendHttp = sendHttp;
const fast_xml_parser_1 = require("fast-xml-parser");
const http = __importStar(require("http"));
const https = __importStar(require("https"));
const ntlm = __importStar(require("./ntlm"));
const logger_1 = require("./logger");
const auth_1 = require("./auth");
const logger = (0, logger_1.createLogger)('http');
// ── SPNEGO unwrapping ───────────────────────────────────────────────
/** Unwrap SPNEGO NegTokenResp to extract raw NTLM token. */
function spnegoUnwrap(token) {
    if (token.length >= 7 && token.toString('ascii', 0, 7) === 'NTLMSSP') {
        return token;
    }
    let pos = 0;
    function readTag() {
        if (pos >= token.length)
            return null;
        const tag = token[pos++];
        let len = token[pos++];
        if (len & 0x80) {
            const numBytes = len & 0x7f;
            len = 0;
            for (let i = 0; i < numBytes; i++) {
                len = (len << 8) | token[pos++];
            }
        }
        return { tag, len, start: pos };
    }
    const outer = readTag();
    if (!outer)
        return token;
    const seq = readTag();
    if (!seq || seq.tag !== 0x30)
        return token;
    const seqEnd = seq.start + seq.len;
    while (pos < seqEnd) {
        const elem = readTag();
        if (!elem)
            break;
        if (elem.tag === 0xa2) {
            const inner = readTag();
            if (inner && inner.tag === 0x04) {
                return token.subarray(inner.start, inner.start + inner.len);
            }
        }
        pos = elem.start + elem.len;
    }
    return token;
}
// ── XML parsing ─────────────────────────────────────────────────────
function parseXmlResponse(dataBuffer) {
    const parser = new fast_xml_parser_1.XMLParser({
        ignoreAttributes: false,
        attributesGroupName: '$',
        textNodeName: '_',
    });
    return parser.parse(dataBuffer);
}
// ── HTTP helpers ────────────────────────────────────────────────────
function sendHttpBasic(data, host, port, path, username, password, timeout, useHttps, rejectUnauthorized, agent) {
    const httpModule = useHttps ? https : http;
    const options = {
        host,
        port,
        path,
        method: 'POST',
        headers: {
            Authorization: (0, auth_1.createBasicAuth)(username, password),
            'Content-Type': 'application/soap+xml;charset=UTF-8',
            'User-Agent': 'NodeJS WinRM Client',
            'Content-Length': Buffer.byteLength(data),
        },
        ...(useHttps && !agent && { rejectUnauthorized: rejectUnauthorized ?? true }),
    };
    logger.debug('Sending HTTP request (Basic)', { host, port, path, useHttps });
    return new Promise((resolve, reject) => {
        let timeoutId;
        const req = httpModule.request({ ...options, agent }, (res) => {
            logger.debug('HTTP response received', {
                statusCode: res.statusCode,
                statusMessage: res.statusMessage,
            });
            if (res.statusCode && (res.statusCode < 200 || res.statusCode > 299)) {
                reject(new Error(`Failed to process the request: ${res.statusCode} ${res.statusMessage || '(no message)'}`));
                return;
            }
            res.setEncoding('utf8');
            let dataBuffer = '';
            res.on('data', (chunk) => {
                dataBuffer += chunk;
            });
            res.on('end', () => {
                if (timeoutId)
                    clearTimeout(timeoutId);
                try {
                    resolve(parseXmlResponse(dataBuffer));
                }
                catch (err) {
                    reject(new Error('Data Parsing error: ' + err.message));
                }
            });
        });
        req.on('error', (err) => {
            logger.debug('HTTP request error', err);
            reject(err);
        });
        req.write(data);
        req.end();
        if (timeout) {
            timeoutId = setTimeout(() => {
                logger.debug('Request timed out');
                req.destroy(new Error('Request timed out'));
            }, timeout);
        }
    });
}
function makeRequest(options, body, agent, httpModule) {
    return new Promise((resolve, reject) => {
        const req = httpModule.request({ ...options, agent }, (res) => {
            res.setEncoding('utf8');
            let data = '';
            res.on('data', (chunk) => (data += chunk));
            res.on('end', () => {
                resolve({
                    statusCode: res.statusCode || 0,
                    headers: res.headers,
                    body: data,
                });
            });
        });
        req.on('error', reject);
        req.write(body);
        req.end();
    });
}
function extractAuthToken(headers) {
    const wwwAuth = headers['www-authenticate'];
    if (!wwwAuth)
        return null;
    const authHeader = Array.isArray(wwwAuth) ? wwwAuth[0] : wwwAuth;
    const match = authHeader.match(/(?:Negotiate|NTLM)\s+([A-Za-z0-9+/=]+)/i);
    return match ? match[1] : null;
}
// ── NTLM handshake ──────────────────────────────────────────────────
async function sendHttpNtlm(data, host, port, path, username, password, timeout, useHttps, rejectUnauthorized, reqAgent) {
    const parsed = (0, auth_1.parseUsername)(username);
    const httpModule = useHttps ? https : http;
    logger.debug('Sending HTTP request (NTLM)', {
        host,
        port,
        path,
        domain: parsed.domain,
        username: parsed.user,
        useHttps,
    });
    const agentOptions = {
        keepAlive: true,
        maxSockets: 1,
        ...(useHttps && !reqAgent && { rejectUnauthorized: rejectUnauthorized ?? true }),
    };
    const ownAgent = !reqAgent;
    const agent = reqAgent || (useHttps
        ? new https.Agent(agentOptions)
        : new http.Agent(agentOptions));
    const baseOptions = {
        host,
        port,
        path,
        method: 'POST',
        timeout,
        headers: {
            'Content-Type': 'application/soap+xml;charset=UTF-8',
            'User-Agent': 'NodeJS WinRM Client',
            Connection: 'keep-alive',
        },
        ...(useHttps && !reqAgent && { rejectUnauthorized: rejectUnauthorized ?? true }),
    };
    try {
        // Step 1: Send Type 1 (raw NTLM with Negotiate scheme)
        const type1Full = ntlm.createType1Message('', parsed.domain);
        const type1Raw = Buffer.from(type1Full.replace(/^NTLM\s+/, ''), 'base64');
        const step1Response = await makeRequest({
            ...baseOptions,
            headers: {
                ...baseOptions.headers,
                Authorization: `Negotiate ${type1Raw.toString('base64')}`,
                'Content-Length': 0,
            },
        }, '', agent, httpModule);
        logger.debug('NTLM Step 1 response', {
            statusCode: step1Response.statusCode,
            wwwAuth: step1Response.headers['www-authenticate'],
        });
        // Step 2: Extract Type 2 challenge
        if (step1Response.statusCode !== 401) {
            if (step1Response.statusCode >= 200 && step1Response.statusCode < 300) {
                return parseXmlResponse(step1Response.body);
            }
            throw new Error(`NTLM Step 1 failed: ${step1Response.statusCode} - expected 401 challenge`);
        }
        const type2Token = extractAuthToken(step1Response.headers);
        if (!type2Token) {
            const wwwAuth = step1Response.headers['www-authenticate'];
            throw new Error(`NTLM Step 2 failed: No challenge token. WWW-Authenticate: ${wwwAuth || '(not present)'}`);
        }
        // Unwrap SPNEGO if the server wrapped the Type 2 response
        const type2Bytes = Buffer.from(type2Token, 'base64');
        const type2Raw = spnegoUnwrap(type2Bytes);
        const type2Message = ntlm.decodeType2Message(type2Raw.toString('base64'));
        logger.debug('NTLM Step 2: Type 2 decoded', {
            targetName: type2Message.targetName,
            domain: type2Message.targetInfo?.parsed['DOMAIN'],
        });
        // Step 3: Send Type 3 authentication
        const type3Full = ntlm.createType3Message(type2Message, parsed.user, password, '', parsed.domain, type1Raw, type2Raw);
        const type3Raw = Buffer.from(type3Full.replace(/^NTLM\s+/, ''), 'base64');
        const step3Response = await makeRequest({
            ...baseOptions,
            headers: {
                ...baseOptions.headers,
                Authorization: `Negotiate ${type3Raw.toString('base64')}`,
                'Content-Length': Buffer.byteLength(data),
            },
        }, data, agent, httpModule);
        logger.debug('NTLM Step 3 response', {
            statusCode: step3Response.statusCode,
        });
        if (step3Response.statusCode < 200 || step3Response.statusCode >= 300) {
            throw new Error(`NTLM authentication failed: ${step3Response.statusCode} ${step3Response.body || '(no message)'}`);
        }
        return parseXmlResponse(step3Response.body);
    }
    finally {
        if (ownAgent)
            agent.destroy();
    }
}
// ── Public API ──────────────────────────────────────────────────────
function sendHttp(data, host, port, path, username, password, authMethod, timeout, useHttps, rejectUnauthorized, agent) {
    if (authMethod === 'ntlm') {
        return sendHttpNtlm(data, host, port, path, username, password, timeout, useHttps, rejectUnauthorized, agent);
    }
    return sendHttpBasic(data, host, port, path, username, password, timeout, useHttps, rejectUnauthorized, agent);
}

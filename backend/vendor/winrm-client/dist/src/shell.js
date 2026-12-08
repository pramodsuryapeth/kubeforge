"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.doCreateShell = doCreateShell;
exports.doDeleteShell = doDeleteShell;
const fast_xml_parser_1 = require("fast-xml-parser");
const base_request_1 = require("./base-request");
const http_1 = require("./utils/http");
const xml_parser_1 = require("./utils/xml-parser");
const logger_1 = require("./utils/logger");
const logger = (0, logger_1.createLogger)('shell');
function buildCreateShellRequest() {
    const res = (0, base_request_1.getSoapHeaderRequest)({
        action: 'http://schemas.xmlsoap.org/ws/2004/09/transfer/Create',
    });
    // WINRS_NOPROFILE: FALSE = load user profile (needed for some PowerShell operations)
    // WINRS_CODEPAGE: 437 = US English, standard for Windows command output
    res['s:Header']['wsman:OptionSet'] = [];
    res['s:Header']['wsman:OptionSet'].push({
        'wsman:Option': [
            {
                '@Name': 'WINRS_NOPROFILE',
                '#': 'FALSE',
            },
            {
                '@Name': 'WINRS_CODEPAGE',
                '#': '437',
            },
        ],
    });
    res['s:Body'] = {
        'rsp:Shell': [
            {
                'rsp:InputStreams': 'stdin',
                'rsp:OutputStreams': 'stderr stdout',
            },
        ],
    };
    const builder = new fast_xml_parser_1.XMLBuilder({
        attributeNamePrefix: '@',
        textNodeName: '#',
        ignoreAttributes: false,
        format: true,
        suppressBooleanAttributes: false,
    });
    return builder.build({ 's:Envelope': res });
}
function buildDeleteShellRequest(params) {
    const res = (0, base_request_1.getSoapHeaderRequest)({
        resource_uri: 'http://schemas.microsoft.com/wbem/wsman/1/windows/shell/cmd',
        action: 'http://schemas.xmlsoap.org/ws/2004/09/transfer/Delete',
        shellId: params.shellId,
    });
    res['s:Body'] = {};
    const builder = new fast_xml_parser_1.XMLBuilder({
        attributeNamePrefix: '@',
        textNodeName: '#',
        ignoreAttributes: false,
        format: true,
        suppressBooleanAttributes: false,
    });
    return builder.build({ 's:Envelope': res });
}
async function doCreateShell(params) {
    logger.debug('Creating shell', {
        host: params.host,
        port: params.port,
        authMethod: params.authMethod,
    });
    const req = buildCreateShellRequest();
    const result = await (0, http_1.sendHttp)(req, params.host, params.port, params.path, params.username, params.password, params.authMethod, undefined, params.useHttps, params.rejectUnauthorized, params.agent);
    const shellId = (0, xml_parser_1.extractShellId)(result);
    logger.debug('Shell created successfully', { shellId });
    return shellId;
}
async function doDeleteShell(params) {
    logger.debug('Deleting shell', {
        shellId: params.shellId,
        host: params.host,
    });
    const req = buildDeleteShellRequest(params);
    const result = await (0, http_1.sendHttp)(req, params.host, params.port, params.path, params.username, params.password, params.authMethod, undefined, params.useHttps, params.rejectUnauthorized, params.agent);
    (0, xml_parser_1.checkForSoapFault)(result);
    logger.debug('Shell deleted successfully', { shellId: params.shellId });
    return 'success';
}

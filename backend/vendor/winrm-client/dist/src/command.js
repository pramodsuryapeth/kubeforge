"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.doExecuteCommand = doExecuteCommand;
exports.doSendInput = doSendInput;
exports.doExecutePowershell = doExecutePowershell;
exports.doReceiveOutput = doReceiveOutput;
exports.doReceiveOutputNonBlocking = doReceiveOutputNonBlocking;
const fast_xml_parser_1 = require("fast-xml-parser");
const base_request_1 = require("./base-request");
const http_1 = require("./utils/http");
const logger_1 = require("./utils/logger");
const xml_parser_1 = require("./utils/xml-parser");
const logger = (0, logger_1.createLogger)('command');
function buildRunCommandRequest(params) {
    const res = (0, base_request_1.getSoapHeaderRequest)({
        action: 'http://schemas.microsoft.com/wbem/wsman/1/windows/shell/Command',
        shellId: params.shellId,
    });
    // WINRS_CONSOLEMODE_STDIN: TRUE = enable stdin for interactive commands
    // WINRS_SKIP_CMD_SHELL: FALSE = run through cmd.exe (needed for shell features like pipes)
    res['s:Header']['wsman:OptionSet'] = [];
    res['s:Header']['wsman:OptionSet'].push({
        'wsman:Option': [
            {
                '@Name': 'WINRS_CONSOLEMODE_STDIN',
                '#': 'TRUE',
            },
            {
                '@Name': 'WINRS_SKIP_CMD_SHELL',
                '#': 'FALSE',
            },
        ],
    });
    res['s:Body'] = {
        'rsp:CommandLine': {
            'rsp:Command': params.command,
        },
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
function buildReceiveOutputRequest(params) {
    const res = (0, base_request_1.getSoapHeaderRequest)({
        action: 'http://schemas.microsoft.com/wbem/wsman/1/windows/shell/Receive',
        shellId: params.shellId,
    });
    res['s:Body'] = {
        'rsp:Receive': {
            'rsp:DesiredStream': {
                '@CommandId': params.commandId,
                '#': 'stdout stderr',
            },
        },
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
function buildSendInputRequest(params) {
    const res = (0, base_request_1.getSoapHeaderRequest)({
        action: 'http://schemas.microsoft.com/wbem/wsman/1/windows/shell/Send',
        shellId: params.shellId,
    });
    const base64Input = Buffer.from(params.input, 'utf8').toString('base64');
    res['s:Body'] = {
        'rsp:Send': {
            'rsp:Stream': {
                '@CommandId': params.commandId,
                '@Name': 'stdin',
                '#': base64Input,
            },
        },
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
async function doExecuteCommand(params) {
    const req = buildRunCommandRequest(params);
    const result = await (0, http_1.sendHttp)(req, params.host, params.port, params.path, params.username, params.password, params.authMethod, params.httpTimeout, params.useHttps, params.rejectUnauthorized, params.agent);
    return (0, xml_parser_1.extractCommandId)(result);
}
async function doSendInput(params) {
    const req = buildSendInputRequest(params);
    const result = await (0, http_1.sendHttp)(req, params.host, params.port, params.path, params.username, params.password, params.authMethod, params.httpTimeout, params.useHttps, params.rejectUnauthorized, params.agent);
    (0, xml_parser_1.extractSendResult)(result);
}
function generatePowershellCommand(params, interactive = false) {
    const args = [];
    args.unshift('powershell.exe', '-NoProfile');
    if (!interactive) {
        args.push('-NonInteractive');
    }
    args.push('-NoLogo', '-ExecutionPolicy', 'Bypass', '-InputFormat', 'Text', '-Command', '"& {', params.command, '}"');
    return args.join(' ');
}
async function doExecutePowershell(params, interactive = false) {
    params.command = generatePowershellCommand(params, interactive);
    return doExecuteCommand(params);
}
async function doReceiveOutput(params) {
    const req = buildReceiveOutputRequest(params);
    const result = await (0, http_1.sendHttp)(req, params.host, params.port, params.path, params.username, params.password, params.authMethod, params.httpTimeout, params.useHttps, params.rejectUnauthorized, params.agent);
    const streams = (0, xml_parser_1.extractStreams)(result);
    let successOutput = '';
    let failedOutput = '';
    const rawStreams = (0, xml_parser_1.extractValue)(result, 's:Envelope.s:Body.rsp:ReceiveResponse.rsp:Stream');
    if (Array.isArray(rawStreams)) {
        rawStreams.forEach((stream, index) => {
            logger.debug(`stream ${index}`, {
                fullStream: JSON.stringify(stream, null, 2),
                dollarSign: stream?.$,
                attributes: Object.keys(stream?.$ || {}),
            });
        });
    }
    for (const stream of streams) {
        if (stream.name === 'stdout' && !stream.end) {
            successOutput += Buffer.from(stream.content, 'base64').toString('ascii');
        }
        if (stream.name === 'stderr' && !stream.end) {
            failedOutput += Buffer.from(stream.content, 'base64').toString('ascii');
        }
    }
    logger.debug('outputs', { successOutput, failedOutput });
    if (successOutput) {
        return successOutput.trim();
    }
    return failedOutput.trim();
}
async function doReceiveOutputNonBlocking(params) {
    const req = buildReceiveOutputRequest(params);
    logger.debug('doReceiveOutputNonBlocking', { req, params });
    const result = await (0, http_1.sendHttp)(req, params.host, params.port, params.path, params.username, params.password, params.authMethod, params.httpTimeout, params.useHttps, params.rejectUnauthorized, params.agent);
    const streams = (0, xml_parser_1.extractStreams)(result);
    let output = '';
    let stderr = '';
    let isComplete = false;
    const streamData = streams.map((stream) => ({
        name: stream.name,
        content: stream.content,
        end: stream.end,
    }));
    for (const stream of streams) {
        if (stream.name === 'stdout') {
            if (stream.end) {
                isComplete = true;
            }
            else if (stream.content) {
                output += Buffer.from(stream.content, 'base64').toString('ascii');
            }
        }
        if (stream.name === 'stderr') {
            if (stream.end) {
                isComplete = true;
            }
            else if (stream.content) {
                stderr += Buffer.from(stream.content, 'base64').toString('ascii');
            }
        }
    }
    return {
        output: output.trim(),
        stderr: stderr.trim(),
        isComplete,
        streams: streamData,
    };
}

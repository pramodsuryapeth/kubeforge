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
exports.monitorCommandOutput = exports.Command = exports.Shell = void 0;
exports.runCommand = runCommand;
exports.runPowershell = runPowershell;
exports.runInteractiveCommand = runInteractiveCommand;
exports.runInteractivePowershell = runInteractivePowershell;
const Shell = __importStar(require("./src/shell"));
exports.Shell = Shell;
const Command = __importStar(require("./src/command"));
exports.Command = Command;
const logger_1 = require("./src/utils/logger");
const interactive_1 = require("./src/interactive");
Object.defineProperty(exports, "monitorCommandOutput", { enumerable: true, get: function () { return interactive_1.monitorCommandOutput; } });
const auth_1 = require("./src/utils/auth");
/**
 * Create WinRM connection parameters with auto-detected authentication.
 */
function createWinRMParams(host, port, username, password, useHttps, rejectUnauthorized, agent) {
    return {
        host,
        port,
        path: '/wsman',
        username,
        password,
        authMethod: (0, auth_1.detectAuthMethod)(username),
        useHttps,
        rejectUnauthorized,
        agent,
    };
}
/**
 * Execute a command on a remote Windows machine via WinRM
 * @param command - Command to execute
 * @param host - Target host address
 * @param username - Username for authentication (supports local, DOMAIN\user, or user@domain.com formats)
 * @param password - Password for authentication
 * @param port - WinRM port (typically 5985 for HTTP, 5986 for HTTPS)
 * @param usePowershell - Whether to use PowerShell (default: false)
 * @param useHttps - Use HTTPS instead of HTTP (default: false)
 * @param rejectUnauthorized - Reject self-signed certificates (default: true)
 * @returns Command output
 */
async function runCommand(command, host, username, password, port, usePowershell = false, useHttps = false, rejectUnauthorized = true, agent) {
    const logger = (0, logger_1.createLogger)('runCommand');
    const params = createWinRMParams(host, port, username, password, useHttps, rejectUnauthorized, agent);
    logger.debug('Using auth method', { authMethod: params.authMethod });
    let shellParams = null;
    try {
        const shellId = await Shell.doCreateShell(params);
        logger.debug('shellId', shellId);
        shellParams = { ...params, shellId };
        const commandParams = { ...shellParams, command };
        const commandId = usePowershell
            ? await Command.doExecutePowershell(commandParams)
            : await Command.doExecuteCommand(commandParams);
        logger.debug('commandId', commandId);
        const receiveParams = { ...commandParams, commandId };
        const output = await Command.doReceiveOutput(receiveParams);
        logger.debug('output', output);
        return output;
    }
    finally {
        if (shellParams) {
            await Shell.doDeleteShell(shellParams);
        }
    }
}
/**
 * Execute a PowerShell command on a remote Windows machine via WinRM
 * @param command - PowerShell command to execute
 * @param host - Target host address
 * @param username - Username for authentication
 * @param password - Password for authentication
 * @param port - WinRM port (typically 5985 for HTTP, 5986 for HTTPS)
 * @param useHttps - Use HTTPS instead of HTTP (default: false)
 * @param rejectUnauthorized - Reject self-signed certificates (default: true)
 * @returns Command output
 */
async function runPowershell(command, host, username, password, port, useHttps = false, rejectUnauthorized = true, agent) {
    return runCommand(command, host, username, password, port, true, useHttps, rejectUnauthorized, agent);
}
/**
 * Execute an interactive command that responds to prompts via WinRM
 * @param command - Command to execute
 * @param host - Target host address
 * @param username - Username for authentication (supports local, DOMAIN\user, or user@domain.com formats)
 * @param password - Password for authentication
 * @param port - WinRM port (typically 5985 for HTTP, 5986 for HTTPS)
 * @param prompts - Array of prompt patterns and responses
 * @param executionTimeout - Overall command timeout in ms (default: 60000)
 * @param httpTimeout - HTTP request timeout in ms
 * @param pollInterval - Output polling interval in ms (default: 500)
 * @param useHttps - Use HTTPS instead of HTTP (default: false)
 * @param rejectUnauthorized - Reject self-signed certificates (default: true)
 * @returns Command output
 */
async function runInteractiveCommand(command, host, username, password, port, prompts, executionTimeout, httpTimeout, pollInterval, useHttps = false, rejectUnauthorized = true) {
    const logger = (0, logger_1.createLogger)('runInteractiveCommand');
    const params = createWinRMParams(host, port, username, password, useHttps, rejectUnauthorized);
    logger.debug('Using auth method', { authMethod: params.authMethod });
    let shellParams = null;
    try {
        const shellId = await Shell.doCreateShell(params);
        logger.debug('shellId', shellId);
        shellParams = { ...params, shellId };
        const commandParams = {
            ...shellParams,
            command,
            httpTimeout,
        };
        const commandId = await Command.doExecuteCommand(commandParams);
        logger.debug('commandId', commandId);
        const interactiveParams = {
            ...commandParams,
            commandId,
            prompts,
            executionTimeout,
            pollInterval,
        };
        const output = await (0, interactive_1.monitorCommandOutput)(interactiveParams);
        logger.debug('output', output);
        return output;
    }
    finally {
        if (shellParams) {
            await Shell.doDeleteShell(shellParams);
        }
    }
}
/**
 * Execute an interactive PowerShell command that responds to prompts via WinRM
 * @param command - PowerShell command to execute
 * @param host - Target host address
 * @param username - Username for authentication (supports local, DOMAIN\user, or user@domain.com formats)
 * @param password - Password for authentication
 * @param port - WinRM port (typically 5985 for HTTP, 5986 for HTTPS)
 * @param prompts - Array of prompt patterns and responses
 * @param executionTimeout - Overall command timeout in ms (default: 60000)
 * @param httpTimeout - HTTP request timeout in ms
 * @param pollInterval - Output polling interval in ms (default: 500)
 * @param useHttps - Use HTTPS instead of HTTP (default: false)
 * @param rejectUnauthorized - Reject self-signed certificates (default: true)
 * @returns Command output
 */
async function runInteractivePowershell(command, host, username, password, port, prompts, executionTimeout, httpTimeout, pollInterval, useHttps = false, rejectUnauthorized = true) {
    const logger = (0, logger_1.createLogger)('runInteractivePowershell');
    const params = createWinRMParams(host, port, username, password, useHttps, rejectUnauthorized);
    logger.debug('Using auth method', { authMethod: params.authMethod });
    let shellParams = null;
    try {
        const shellId = await Shell.doCreateShell(params);
        logger.debug('shellId', shellId);
        shellParams = { ...params, shellId };
        const commandParams = {
            ...shellParams,
            command,
            httpTimeout,
        };
        const commandId = await Command.doExecutePowershell(commandParams, true);
        logger.debug('commandId', commandId);
        const interactiveParams = {
            ...commandParams,
            commandId,
            prompts,
            executionTimeout,
            pollInterval,
        };
        const output = await (0, interactive_1.monitorCommandOutput)(interactiveParams);
        logger.debug('output', output);
        return output;
    }
    finally {
        if (shellParams) {
            await Shell.doDeleteShell(shellParams);
        }
    }
}

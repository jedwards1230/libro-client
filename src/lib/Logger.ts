import { format, transports, createLogger } from "winston";
import path from "path";
import fs from "fs";

import { LOGS_DIR } from "./Directories";
import {
	jsonLogFormat,
	paramNames,
	redactArgs,
	redactFormat,
} from "./LogFormat";
import { registerSecret, registerSecretsIn, scrubString } from "./Security";

if (fs.existsSync(LOGS_DIR)) {
	fs.readdirSync(LOGS_DIR).forEach((file) => {
		fs.unlinkSync(path.join(LOGS_DIR, file));
	});
}

const sillyLogFile = path.join(LOGS_DIR, "silly.log");
const debugLogFile = path.join(LOGS_DIR, "debug.log");

const DEBUG_MODE = process.env.DEBUG === "true";

/** Human-readable console format, used by the interactive CLI. */
function getPrettyFormat() {
	return format.printf(({ timestamp, level, message, fn, ...rest }) => {
		if (!DEBUG_MODE && level.includes("info")) {
			return message;
		}

		const timeStr = timestamp ? `${timestamp} - ` : "";

		let msg = `${timeStr}(${level}) - Uncategorized Log Message | ${JSON.stringify(
			message
		)}\n${JSON.stringify(rest)}}`;

		if (typeof message === "object") {
			const fnStr = message.fn ? ` ${message.fn}` : "";
			msg = `${timeStr}(${level})${fnStr}`;
			// Skip `fn` rather than deleting it: `message` is shared with the
			// other transports, which still need it.
			for (const key in message) {
				if (key === "fn") continue;
				msg += `\n${key}: ${JSON.stringify(message[key], null, 2)}`;
			}
		} else if (message) {
			const fnStr = fn ? ` ${fn}` : "";
			msg = `${timeStr}(${level})${fnStr} | ${message}`;
		} else {
			// no message, try to render fn and rest
			const fnStr = fn ? ` ${fn}` : "";
			msg = `${timeStr}(${level})${fnStr}`;
		}

		for (const key in rest) {
			msg += `\n${key}: ${JSON.stringify(rest[key], null, 2)}`;
		}

		return msg;
	});
}

const MESSAGE = Symbol.for("message");

/**
 * Last step of every transport: registered secrets (`registerSecret`), bearer
 * tokens and signed-URL parameters are cut out of the finished line, wherever
 * they ended up in it (an error message, a URL, a JSON-encoded body).
 */
const scrubOutput = format((info) => {
	const line = (info as any)[MESSAGE];
	if (typeof line === "string") (info as any)[MESSAGE] = scrubString(line);
	return info;
})();

/**
 * First step, on the logger itself: a value logged under a credential-like
 * key (`username`, `password`, `authToken`, ...) is registered as a secret, so
 * `scrubOutput` removes it from this line and from every later one, then
 * `redactFormat` masks by key name.
 */
export const redactionFormat = format.combine(
	format((info) => {
		registerSecretsIn(info);
		return info;
	})(),
	redactFormat
);

/** One JSON line per event; used for the log files and the service console. */
export const jsonFormat = format.combine(
	format.errors({ stack: true }),
	format.splat(),
	format.timestamp(),
	jsonLogFormat,
	scrubOutput
);

const consoleTransport = new transports.Console({
	// Keep stdout clean for piped output (`history --format csv > f`).
	stderrLevels: ["error", "warn"],
	format: format.combine(
		format.errors({ stack: true }),
		format.splat(),
		format.colorize(),
		getPrettyFormat(),
		scrubOutput
	),
});

/**
 * Switch the console to one JSON object per line. The long-running service
 * calls this; the interactive CLI keeps the human-readable default. (Keying
 * this on `stdout.isTTY` would be wrong: `libro check --json | jq` is piped
 * but must not have its output wrapped in log JSON.)
 */
export function useJsonConsole() {
	consoleTransport.format = jsonFormat;
}

const logger = createLogger({
	level: DEBUG_MODE ? "debug" : "info",
	// On the logger, not a transport, so every transport (and any added later)
	// only ever sees masked credentials.
	format: redactionFormat,

	transports: [
		consoleTransport,
		new transports.File({
			format: jsonFormat,
			filename: sillyLogFile,
			options: { flags: "a", mode: 0o600 },
			level: "silly",
		}),
		new transports.File({
			format: jsonFormat,
			filename: debugLogFile,
			options: { flags: "a", mode: 0o600 },
			level: "debug",
		}),
	],
});

type LogMethodOptions = {
	level?: string;
	scope?: string;
	message?: string;
	/** Positions of arguments that hold credentials; they are never logged. */
	secretArgs?: number[];
	[key: string]: any;
};

/**
 * Log a method call.
 * Default level is "silly".
 * */
export function LogMethod(
	{
		level = "silly",
		scope,
		message,
		secretArgs = [],
		...rest
	}: LogMethodOptions = { level: "silly" }
) {
	return function (
		target: any,
		propertyKey: string,
		descriptor: PropertyDescriptor
	) {
		const originalMethod = descriptor.value;
		const argNames = paramNames(originalMethod);

		descriptor.value = function (...args: any[]) {
			for (const index of secretArgs) registerSecret(args[index]);
			const fn = scope || target.constructor.name;
			if (message) {
				logger.verbose(message, {
					...rest,
					fn: `${fn}.${propertyKey}`,
				});
			}
			logger.log(level, {
				// Arguments named like credentials (password, token...) are masked.
				args: redactArgs(args, argNames),
				message,
				...rest,
				fn: `${fn}.${propertyKey}`,
			});

			// call the original method
			const result = originalMethod.apply(this, args);

			return result;
		};

		return descriptor;
	};
}

export default logger;

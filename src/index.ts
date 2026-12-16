/**
 * @chrismessina/raycast-logger
 *
 * A secure, preference-driven logger for Raycast extensions with automatic
 * redaction of sensitive data like passwords and tokens, and of email
 * addresses under strict redaction.
 */

export { Logger, logger, type LoggerConfig, type LoggerPreferences } from "./logger";
export { redactString, sanitizeArgs, type RedactionLevel, type RedactionOptions } from "./redaction";
